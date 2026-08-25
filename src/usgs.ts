// USGS earthquake API client.
//
// Two upstreams, both returning the same GeoJSON FeatureCollection shape:
//
//   * the summary feeds  (earthquake.usgs.gov/earthquakes/feed/v1.0/summary/…)
//     — static, CDN-backed files on fixed windows; backs `recent`.
//   * fdsnws-event       (earthquake.usgs.gov/fdsnws/event/1/query)
//     — the queryable ComCat catalog; backs `historical`.
//
// Both send `Cache-Control: public, max-age=60` and a `Last-Modified`, but
// **no ETag** — so the result-cache validators we hand DuckDB are derived from
// the payload itself (see result-cache.ts), never proxied from upstream.
//
// Responses are cached in front of the network so a repeat scan (or a scan that
// resumes through a continuation token) doesn't re-pay for the fetch. On
// Cloudflare that's the edge Cache API, which is shared across isolates and
// colos; everywhere else it's a per-process TTL map. The in-memory tier is
// nearly useless on Workers on its own — isolates are ephemeral and
// unshared — which is exactly why the Cache API tier exists.

const REQUEST_TIMEOUT_MS = 30_000;

/** Default freshness for a cached upstream response, matching USGS's max-age. */
export const DEFAULT_TTL_SEC = 60;

export class UsgsError extends Error {
  constructor(
    readonly url: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "UsgsError";
  }
}

/** A GeoJSON FeatureCollection as returned by both USGS endpoints. */
export interface FeatureCollection {
  type: string;
  metadata?: {
    generated?: number;
    url?: string;
    title?: string;
    status?: number;
    api?: string;
    count?: number;
  };
  features: UsgsFeature[];
}

export interface UsgsFeature {
  type: string;
  id: string;
  geometry: { type: string; coordinates: [number, number, number] } | null;
  properties: Record<string, any>;
}

// ---------------------------------------------------------------------------
// Response cache
// ---------------------------------------------------------------------------

interface MemoEntry {
  data: FeatureCollection;
  expiresAt: number;
}

// Per-process memo. On Bun/Node this is the whole cache; on Workers it is a
// same-isolate fast path in front of the Cache API, which matters because a
// multi-turn scan calls back into the same isolate repeatedly and re-parsing
// an 8 MB feed each turn would dominate the CPU budget.
const _memo = new Map<string, MemoEntry>();

/** The Workers edge cache, when running on workerd. Undefined elsewhere. */
function edgeCache(): Cache | undefined {
  const c = (globalThis as { caches?: { default?: Cache } }).caches;
  return c?.default;
}

/**
 * Coerce a response into a FeatureCollection.
 *
 * Every fdsnws-event query returns a collection *except* one pinned to a single
 * `eventid`, which returns a bare Feature with no `features` array. Without
 * this the single-event fast path would silently yield zero rows.
 */
function normalize(body: FeatureCollection | UsgsFeature): FeatureCollection {
  if (body && (body as UsgsFeature).type === "Feature") {
    return { type: "FeatureCollection", features: [body as UsgsFeature] };
  }
  const fc = body as FeatureCollection;
  return { ...fc, features: Array.isArray(fc?.features) ? fc.features : [] };
}

async function httpGetJson(url: string): Promise<FeatureCollection> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const resp = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    // A query pinned to an `eventid` that doesn't exist answers 404. In SQL
    // terms `WHERE event_id = 'bogus'` is an empty result, not a failure, so
    // this is normalized to zero features rather than raised.
    if (resp.status === 404) {
      return { type: "FeatureCollection", features: [] };
    }
    if (!resp.ok) {
      // FDSN error bodies are plain text and genuinely useful ("706691
      // matching events exceeds search limit of 20000", "Bad limit value").
      // Surface the first line rather than a bare status code.
      let detail = `HTTP ${resp.status}`;
      try {
        const body = (await resp.text()).trim();
        const first = body.split("\n").find((l) => l.trim().length > 0);
        if (first) detail = `${detail}: ${first.trim()}`;
      } catch {
        // non-text body — keep the status-only message
      }
      throw new UsgsError(url, resp.status, `USGS request failed — ${detail}`);
    }
    return normalize((await resp.json()) as FeatureCollection | UsgsFeature);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GET a USGS endpoint and return the parsed FeatureCollection, served from
 * cache when a fresh copy is available.
 *
 * We deliberately do **not** retain the raw response bytes. The obvious way to
 * build a cache validator is to digest them, but that means holding an 8 MB
 * buffer alongside the ~16 MB string and the parsed objects it decodes to —
 * uncomfortable against a Worker's 128 MB isolate. Both payloads carry a
 * cheaper version marker instead (see result-cache.ts), so the bytes can be
 * released as soon as they are parsed.
 */
export async function fetchFeatures(
  url: string,
  ttlSec: number = DEFAULT_TTL_SEC,
): Promise<FeatureCollection> {
  const now = Date.now();

  const memo = _memo.get(url);
  if (memo && now < memo.expiresAt) return memo.data;

  const cache = edgeCache();
  if (cache) {
    const hit = await cache.match(url);
    if (hit) {
      const data = (await hit.json()) as FeatureCollection;
      _memo.set(url, { data, expiresAt: now + ttlSec * 1000 });
      return data;
    }
  }

  const data = await httpGetJson(url);

  if (cache) {
    // Store a response we control rather than the upstream one: the Cache API
    // rejects some upstream shapes outright, and this pins our own TTL instead
    // of inheriting whatever USGS advertised. Failures here are non-fatal —
    // a cache miss is a slow request, not a wrong answer.
    try {
      await cache.put(
        url,
        new Response(JSON.stringify(data), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": `public, max-age=${ttlSec}`,
          },
        }),
      );
    } catch {
      // ignore
    }
  }

  _memo.set(url, { data, expiresAt: now + ttlSec * 1000 });
  return data;
}

// ---------------------------------------------------------------------------
// URL construction
// ---------------------------------------------------------------------------

export const FEED_BASE = "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary";
export const FDSN_BASE = "https://earthquake.usgs.gov/fdsnws/event/1";

/** The summary feed backing `recent`: every event of the past 30 days. */
export const RECENT_FEED_URL = `${FEED_BASE}/all_month.geojson`;

export type FdsnQuery = Record<string, string | number | undefined>;

/**
 * Build an fdsnws-event query URL. Keys are emitted in sorted order so the same
 * logical query always produces the same string — the URL doubles as a cache
 * key and feeds the result-cache validator, both of which need stability.
 */
export function fdsnQueryUrl(params: FdsnQuery): string {
  const search = new URLSearchParams();
  search.set("format", "geojson");
  for (const key of Object.keys(params).sort()) {
    const value = params[key];
    if (value === undefined || value === "") continue;
    search.set(key, String(value));
  }
  return `${FDSN_BASE}/query?${search.toString()}`;
}

/** Test-only helper: drop the per-process memo between cases. */
export function _resetCaches(): void {
  _memo.clear();
}
