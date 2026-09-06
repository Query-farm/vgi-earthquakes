// The two earthquake table functions.
//
// Both are *multi-turn producers*. VGI calls `process()` repeatedly, carrying a
// small serializable cursor in the function's state, until it calls
// `out.finish()`. Between turns the framework may serialize that cursor into a
// continuation token and hand the scan back to the client, which resumes it on
// a later request — see `vgi-rpc`'s `produceStreamResponse` and
// `vgi/src/protocol/handlers/function.ts` (`state.userState` round-trip).
//
// That shape is what makes a large catalog queryable from an edge worker:
//
//   * only one page is ever materialized, so memory is flat regardless of how
//     many rows the query ultimately matches (a Worker isolate has 128 MB);
//   * the per-invocation subrequest and CPU budgets stop being a ceiling, since
//     every continuation arrives as a *fresh invocation with a fresh budget*.
//
// What it does NOT buy — measured against the deployment, not assumed — is a
// cheap `LIMIT`. DuckDB drains the scan rather than stopping once the limit is
// satisfied, so on an identical range `LIMIT 5` and an unlimited scan cost the
// same (0.67 s vs 0.59 s warm). **Cost tracks the time range walked, not the
// number of rows kept**, which is why a time bound on `historical` matters far
// more than a LIMIT: an unbounded scan walks from 1900 whatever else the query
// says.
//
// The cursor must survive Arrow serialization, which accepts only numbers,
// bigints, strings, booleans, byte arrays and nested plain objects — notably
// **not** arrays, Sets, Maps or Dates (see vgi's `inferFieldType`). Hence
// `skipIds` below is a delimited string rather than the array it wants to be.

import {
  batchFromColumns,
  defineTableFunction,
  emptyBatch,
  type OutputCollector,
  type TableProcessParams,
  type VgiFunction,
} from "vgi/worker-cf";

import { featuresToColumns } from "./parse.js";
import { EVENT_SCHEMA, resultColumnsSchema } from "./schemas.js";
import {
  cacheControlMetadata,
  makeEtag,
  rfc3339,
  STALE_IF_ERROR,
  STALE_WHILE_REVALIDATE,
  type CacheControl,
} from "./result-cache.js";
import { fdsnTime, translateFilters } from "./filters.js";
import {
  DEFAULT_TTL_SEC,
  fdsnQueryUrl,
  fetchFeatures,
  RECENT_FEED_URL,
  UsgsError,
  type UsgsFeature,
} from "./usgs.js";

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

/** Rows per emitted batch. Bounds peak memory and keeps turns short. */
const CHUNK_ROWS = 2_000;

/**
 * Rows requested per fdsnws-event call. The service accepts up to 20000, but a
 * full 20000-event page is ~14 MB of GeoJSON and takes ~10 s — far too much to
 * hold and parse comfortably in a 128 MB isolate. A smaller page costs an extra
 * round trip only when a window is dense, and truncation is self-healing (the
 * cursor just resumes at the last row returned).
 */
const PAGE_LIMIT = 5_000;

const MINUTE = 60;
const DAY = 86_400;

/** Initial, minimum and maximum width of the moving time window. */
const INITIAL_WINDOW_SEC = 7 * DAY;
const MIN_WINDOW_SEC = MINUTE;
const MAX_WINDOW_SEC = 365 * DAY;

/**
 * Upstream calls allowed per producer turn.
 *
 * A turn that emits nothing charges almost no bytes, so the framework's
 * response-budget loop would spin on it. Walking a sparse stretch of the
 * catalog (the early 1900s at a low magnitude threshold) can produce a long run
 * of empty windows, so each turn is allowed a bounded number of fetches to make
 * real progress, and then returns regardless.
 */
const MAX_FETCHES_PER_TURN = 8;

/** ComCat's practical lower bound; earlier events exist but are very sparse. */
const CATALOG_START_SEC = Math.floor(Date.UTC(1900, 0, 1) / 1000);

const nowSec = (): number => Math.floor(Date.now() / 1000);

/**
 * Round an open-ended upper bound up to the next minute.
 *
 * Without this, an unbounded scan would pin `endSec` to the exact current
 * instant, so every scan would produce a different validator and the result
 * cache could never hit. Quantizing means repeated scans within the same minute
 * share an ETag — and the cache entry expires exactly when the window rolls,
 * so the client's copy and ours go stale together instead of drifting.
 */
function quantizeEnd(sec: number): number {
  return Math.ceil((sec + 1) / MINUTE) * MINUTE;
}

/** Emit `columns` as a batch, attaching cache metadata when it is the first. */
function emitChunk(
  out: OutputCollector,
  params: TableProcessParams<any>,
  columns: Record<string, any[]>,
  metadata: Map<string, string> | undefined,
): void {
  out.emit(batchFromColumns(columns, params.outputSchema), metadata);
}

/** Answer a conditional request with a 0-row `not_modified` batch. */
function emitNotModified(
  out: OutputCollector,
  params: TableProcessParams<any>,
  cc: CacheControl,
): void {
  out.emit(
    emptyBatch(params.outputSchema),
    cacheControlMetadata({ ...cc, notModified: true }),
  );
  out.finish();
}

// ===========================================================================
// recent — the USGS 30-day summary feed
// ===========================================================================

interface RecentState {
  /** Index of the next feature to emit. */
  offset: bigint;
}

export const RECENT_DOC_LLM =
  "Every earthquake USGS has recorded in the past 30 days, at all magnitudes — a live rolling " +
  "window refreshed about once a minute, roughly 11,000 events at any given time. This is the " +
  "right table for 'what has happened recently' questions. It is a fixed feed rather than a " +
  "query, so filters are applied after fetching: cheap, but it cannot look further back than 30 " +
  "days. For anything older, or for a targeted search across the full catalog, use `historical`, " +
  "which pushes filters to the USGS query API instead. Note that most events are small — filter " +
  "with `WHERE mag >= 4` or similar unless you genuinely want the whole feed.";

export const RECENT_DOC_MD = [
  "## recent",
  "",
  "Every earthquake recorded worldwide in the **past 30 days**, at all magnitudes, from the USGS",
  "`all_month` summary feed. The feed is regenerated about once a minute and holds ~11,000 events.",
  "",
  "Use this for recent activity. Because it is a fixed feed rather than a query, a `WHERE` clause",
  "filters rows *after* the fetch — there is no way to narrow what USGS sends. That is fine at this",
  "size, but it means the 30-day horizon is hard: for older events, or to search the full catalog",
  "efficiently, use `historical`, whose filters are pushed upstream.",
  "",
  "The overwhelming majority of events are below M2.5, so an unqualified scan is mostly noise —",
  "filter on `mag` unless you want the complete feed.",
].join("\n");

export const RECENT_EXAMPLES = [
  {
    sql: "SELECT time, mag, place FROM earthquakes.main.recent WHERE mag >= 5 ORDER BY mag DESC",
    description: "Significant earthquakes in the last 30 days, strongest first.",
  },
  {
    sql: "SELECT event_id, time, mag, depth FROM earthquakes.main.recent WHERE mag >= 4 AND depth > 300 ORDER BY time DESC",
    description: "Recent deep-focus earthquakes, which occur in subducting slabs.",
  },
  {
    sql: "SELECT date_trunc('day', time) AS day, count(*) AS events, max(mag) AS strongest FROM earthquakes.main.recent GROUP BY 1 ORDER BY 1",
    description: "Daily event count and strongest event over the 30-day window.",
  },
  {
    sql: "SELECT time, mag, place FROM earthquakes.main.recent WHERE list_contains(types, 'shakemap') ORDER BY time DESC",
    description: "Recent events that have a ShakeMap product, i.e. felt strongly enough to model.",
  },
];

const recent = defineTableFunction<Record<string, never>, RecentState>({
  name: "recent",
  description:
    "Earthquakes worldwide from the past 30 days, all magnitudes (live USGS summary feed).",
  projectionPushdown: true,
  filterPushdown: true,
  autoApplyFilters: true,
  supportedExpressionFilters: ["list_contains", "starts_with", "contains"],
  categories: ["seismology", "live"],
  tags: {
    "vgi.title": "Recent Earthquakes (30 days)",
    "vgi.category": "live",
    "vgi.doc_llm": RECENT_DOC_LLM,
    "vgi.doc_md": RECENT_DOC_MD,
    "vgi.keywords": JSON.stringify([
      "earthquake", "seismicity", "recent", "live feed", "30 days", "magnitude", "usgs",
    ]),
    "vgi.example_queries": JSON.stringify(RECENT_EXAMPLES),
    "vgi.result_columns_schema": resultColumnsSchema(EVENT_SCHEMA),
  },
  onBind: () => ({ outputSchema: EVENT_SCHEMA }),
  cardinality: () => ({ estimate: 11_000, max: null }),
  initialState: () => ({ offset: 0n }),
  process: async (params, state, out) => {
    const feed = await fetchFeatures(RECENT_FEED_URL, DEFAULT_TTL_SEC);
    const features = feed.features;

    // `metadata.generated` is the feed's own build timestamp, which changes
    // exactly when its contents do — a far better validator than a digest of
    // the response body, and it costs nothing to retain.
    const generated = feed.metadata?.generated ?? 0;
    const count = feed.metadata?.count ?? features.length;
    const etag = await makeEtag("recent", generated, count);

    // Expire in step with the feed itself, so the client stops reusing its copy
    // at the moment we would refetch rather than drifting out of sync.
    const ageSec = generated > 0 ? Math.max(0, (Date.now() - generated) / 1000) : DEFAULT_TTL_SEC;
    const cc: CacheControl = {
      ttl: Math.max(0, Math.round(DEFAULT_TTL_SEC - ageSec)),
      etag,
      lastModified: generated > 0 ? rfc3339(generated) : undefined,
      revalidatable: true,
      staleWhileRevalidate: STALE_WHILE_REVALIDATE,
      staleIfError: STALE_IF_ERROR,
    };

    const first = state.offset === 0n;

    if (first && params.ifNoneMatch !== undefined && params.ifNoneMatch === etag) {
      emitNotModified(out, params, cc);
      return;
    }

    const offset = Number(state.offset);
    const { columns, rowCount } = featuresToColumns(features, offset, CHUNK_ROWS);
    const consumed = Math.min(CHUNK_ROWS, Math.max(0, features.length - offset));

    // A first turn with nothing to emit still has to advertise cacheability,
    // so an empty feed emits one 0-row batch rather than returning silently.
    if (rowCount > 0 || first) {
      emitChunk(out, params, columns, first ? cacheControlMetadata(cc) : undefined);
    }

    state.offset = BigInt(offset + consumed);
    if (state.offset >= BigInt(features.length)) out.finish();
  },
  examples: RECENT_EXAMPLES,
});

// ===========================================================================
// historical — the full ComCat catalog via fdsnws-event
// ===========================================================================

interface HistoricalState {
  /** Next window's inclusive lower bound, epoch seconds. */
  cursorSec: bigint;
  /** Exclusive upper bound for the whole scan, pinned once so it is stable. */
  endSec: bigint;
  /** Current window width in seconds; adapts to event density. */
  windowSec: bigint;
  /**
   * Event ids already emitted from the second `cursorSec` points at.
   *
   * fdsnws-event truncates its time bounds to whole seconds and treats
   * `starttime` as inclusive, so resuming at the last row's second re-delivers
   * every event sharing that second. Comma-delimited because state cannot hold
   * arrays. In a dense M1.0+ sample only ~0.9% of events shared a second, and
   * never more than two, so this stays tiny.
   */
  skipIds: string;
  /** Set once the first batch has carried the cache-control metadata. */
  started: boolean;
}

export const HISTORICAL_DOC_LLM =
  "The complete USGS ComCat earthquake catalog, reaching back over a century, queried live through " +
  "the FDSN event web service. Unlike `recent`, filters on time, magnitude, depth, latitude/longitude " +
  "and event_id are pushed upstream, so USGS does the searching and only matching events are " +
  "transferred — always constrain the query. Results stream back incrementally as the scan walks " +
  "forward in time. What determines cost is the TIME RANGE walked, not how many rows the query keeps: " +
  "a LIMIT does not make an unbounded query cheap, because the scan is drained rather than stopped. " +
  "So always give a closed time range with both lower and upper bounds. An " +
  "unconstrained scan is legal but walks the catalog from 1900 and takes minutes. Use `recent` " +
  "instead for the last 30 days, which is a single cheap fetch.";

export const HISTORICAL_DOC_MD = [
  "## historical",
  "",
  "The full **USGS ComCat catalog**, queried live through the",
  "[FDSN event service](https://earthquake.usgs.gov/fdsnws/event/1/). Coverage runs from the early",
  "twentieth century to the present; completeness improves sharply after about 1970.",
  "",
  "### Push your filters down",
  "",
  "Filters on `time`, `mag`, `depth`, `latitude`, `longitude`, `sig`, `cdi`, `mmi`, `felt`, and equality",
  "on `event_id`, `magtype`, `type`, `alert` and `status` are translated into FDSN query parameters, so",
  "USGS filters server-side and only matching rows cross the network. Anything else (`place`, `nst`,",
  "`gap`, the list columns) is applied here, after fetching.",
  "",
  "### How it scans",
  "",
  "The scan walks forward in time in adaptive windows, streaming a batch per window, so memory stays",
  "flat however many rows match. Cost tracks the **time range walked**, not the number of rows kept —",
  "DuckDB drains the scan, so a `LIMIT` on an unbounded query does not make it cheap. Always supply a",
  "closed interval such as `time >= ... AND time < ...`; without it the scan can take minutes.",
].join("\n");

export const HISTORICAL_EXAMPLES = [
  {
    sql: "SELECT time, mag, place FROM earthquakes.main.historical WHERE mag >= 7 AND time >= TIMESTAMPTZ '2020-01-01T00:00:00Z' AND time < TIMESTAMPTZ '2024-01-01T00:00:00Z' ORDER BY mag DESC",
    description: "Major (M7+) earthquakes from 2020 through 2023 — filters are pushed to USGS.",
  },
  {
    sql: "SELECT event_id, time, mag, depth, place FROM earthquakes.main.historical WHERE event_id = 'us7000m3q7'",
    description: "Look up one event by id; resolves to a single upstream request.",
  },
  {
    sql: "SELECT year(time) AS yr, count(*) AS events FROM earthquakes.main.historical WHERE mag >= 6 AND time >= TIMESTAMPTZ '2000-01-01T00:00:00Z' AND time < TIMESTAMPTZ '2026-01-01T00:00:00Z' GROUP BY 1 ORDER BY 1",
    description: "Annual count of M6+ earthquakes from 2000 through 2025.",
  },
  {
    sql: "SELECT time, mag, place FROM earthquakes.main.historical WHERE time >= '2011-03-11' AND time < '2011-03-12' AND latitude BETWEEN 35 AND 40 AND longitude BETWEEN 140 AND 145 ORDER BY time",
    description: "The Tohoku sequence: a bounding box and a one-day window, both pushed upstream.",
  },
];

/**
 * Cacheability for a historical window.
 *
 * A window that closed at least a day ago is effectively immutable — its events
 * are reviewed and settled — so it earns a long lifetime. A window running up
 * to the present is still being revised (and gaining events), so it expires when
 * the quantized window rolls over.
 */
function historicalCacheControl(
  etag: string,
  endSec: number,
  now: number,
): CacheControl {
  const settled = endSec <= now - DAY;
  return {
    ttl: settled ? 3600 : Math.max(0, endSec - now),
    etag,
    revalidatable: true,
    staleWhileRevalidate: STALE_WHILE_REVALIDATE,
    staleIfError: STALE_IF_ERROR,
  };
}

const historical = defineTableFunction<Record<string, never>, HistoricalState>({
  name: "historical",
  description:
    "The full USGS ComCat earthquake catalog, searched live via FDSN. Always filter by time and/or magnitude.",
  projectionPushdown: true,
  filterPushdown: true,
  autoApplyFilters: true,
  supportedExpressionFilters: ["list_contains", "starts_with", "contains"],
  categories: ["seismology", "catalog"],
  tags: {
    "vgi.title": "Historical Earthquake Catalog (ComCat)",
    "vgi.category": "catalog",
    "vgi.doc_llm": HISTORICAL_DOC_LLM,
    "vgi.doc_md": HISTORICAL_DOC_MD,
    "vgi.keywords": JSON.stringify([
      "earthquake", "historical", "catalog", "comcat", "fdsn", "seismicity", "magnitude", "usgs",
    ]),
    "vgi.example_queries": JSON.stringify(HISTORICAL_EXAMPLES),
    "vgi.result_columns_schema": resultColumnsSchema(EVENT_SCHEMA),
  },
  onBind: () => ({ outputSchema: EVENT_SCHEMA }),
  // Unknowable up front — the estimate exists only to stop the optimizer
  // treating this as a tiny relation and choosing it as a join build side.
  cardinality: () => ({ estimate: 250_000, max: null }),
  initialState: (params) => {
    const t = translateFilters(params.pushdownFilters);
    const now = nowSec();
    return {
      cursorSec: BigInt(t.startSec ?? CATALOG_START_SEC),
      endSec: BigInt(t.endSec ?? quantizeEnd(now)),
      windowSec: BigInt(INITIAL_WINDOW_SEC),
      skipIds: "",
      started: false,
    };
  },
  process: async (params, state, out) => {
    const t = translateFilters(params.pushdownFilters);
    const now = nowSec();
    const endSec = Number(state.endSec);

    const etag = await makeEtag(
      "historical",
      JSON.stringify(t.params),
      Number(state.cursorSec),
      endSec,
    );
    const cc = historicalCacheControl(etag, endSec, now);

    if (!state.started && params.ifNoneMatch !== undefined && params.ifNoneMatch === etag) {
      emitNotModified(out, params, cc);
      return;
    }

    // A pinned event_id is a single lookup — no windowing, one request, done.
    if (t.eventId) {
      const feed = await fetchFeatures(fdsnQueryUrl(t.params), DEFAULT_TTL_SEC);
      const { columns } = featuresToColumns(feed.features);
      emitChunk(out, params, columns, cacheControlMetadata(cc));
      out.finish();
      return;
    }

    for (let attempt = 0; attempt < MAX_FETCHES_PER_TURN; attempt++) {
      const cursor = Number(state.cursorSec);
      if (cursor >= endSec) {
        // Nothing emitted this whole turn and the scan is over: the first batch
        // never went out, so emit an empty one to carry the cache metadata.
        if (!state.started) {
          emitChunk(out, params, featuresToColumns([]).columns, cacheControlMetadata(cc));
          state.started = true;
        }
        out.finish();
        return;
      }

      const winEnd = Math.min(cursor + Number(state.windowSec), endSec);
      const url = fdsnQueryUrl({
        ...t.params,
        starttime: fdsnTime(cursor),
        endtime: fdsnTime(winEnd),
        orderby: "time-asc",
        limit: PAGE_LIMIT,
      });

      let features: UsgsFeature[];
      try {
        features = (await fetchFeatures(url, DEFAULT_TTL_SEC)).features;
      } catch (err) {
        // 400 means the matching set blew the service's 20000-event ceiling;
        // 503 means it exhausted its own temp space trying. Both say the same
        // thing — this window is too wide — and both are fixed by narrowing.
        const status = err instanceof UsgsError ? err.status : 0;
        const narrowable = (status === 400 || status === 503) && Number(state.windowSec) > MIN_WINDOW_SEC;
        if (!narrowable) throw err;
        state.windowSec = BigInt(Math.max(MIN_WINDOW_SEC, Math.floor(Number(state.windowSec) / 4)));
        continue;
      }

      // Drop the events already emitted from the boundary second.
      const skip = state.skipIds.length > 0 ? state.skipIds.split(",") : [];
      const fresh = skip.length > 0 ? features.filter((f) => !skip.includes(f.id)) : features;

      const truncated = features.length >= PAGE_LIMIT;
      if (truncated) {
        // Resume at the last row's second and remember what we already sent
        // from it. The window width is left alone: hitting our own page limit
        // says nothing about whether the *window* is too wide for the service.
        const lastMs = features[features.length - 1]?.properties?.time;
        const lastSec = typeof lastMs === "number" ? Math.floor(lastMs / 1000) : winEnd;
        const boundary = features
          .filter((f) => Math.floor((f.properties?.time ?? 0) / 1000) === lastSec)
          .map((f) => f.id);
        // Guard against a page that is entirely one second, which would leave
        // the cursor stationary and spin forever.
        if (lastSec <= cursor && boundary.length >= features.length) {
          state.cursorSec = BigInt(cursor + 1);
          state.skipIds = "";
        } else {
          state.cursorSec = BigInt(lastSec);
          state.skipIds = boundary.join(",");
        }
      } else {
        state.cursorSec = BigInt(winEnd);
        state.skipIds = "";
        // The window was consumed whole, so it is safe to reach further next
        // time. Growth is what keeps sparse stretches from costing a request
        // per week of catalog.
        state.windowSec = BigInt(Math.min(MAX_WINDOW_SEC, Number(state.windowSec) * 2));
      }

      if (fresh.length > 0) {
        const { columns } = featuresToColumns(fresh);
        emitChunk(out, params, columns, state.started ? undefined : cacheControlMetadata(cc));
        state.started = true;
        return;
      }
      // Empty window — keep walking within this turn's fetch budget.
    }

    // Fetch budget spent without finding rows. Returning without finishing
    // hands control back so the framework can checkpoint, then resume.
    if (!state.started) {
      emitChunk(out, params, featuresToColumns([]).columns, cacheControlMetadata(cc));
      state.started = true;
    }
  },
  examples: HISTORICAL_EXAMPLES,
});

export const allFunctions: VgiFunction[] = [recent, historical];
export { recent, historical };
