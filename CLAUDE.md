# CLAUDE.md

A TypeScript VGI worker exposing **USGS earthquake data** as two DuckDB tables.
Built on `@query-farm/vgi` (+ `@query-farm/vgi-rpc`), aliased to the bare `vgi` /
`vgi-rpc` specifiers via `npm:` in `package.json`. Deploys to **Cloudflare
Workers**; also runs as a stdio subprocess and a Bun HTTP server.

Adapted from the `earthquakes` schema of `~/Development/vgi-volcanos` (Python,
DuckDB-backed) and structured after `~/Development/vgi-open-meteo` (the closest
TypeScript + Cloudflare precedent). Unlike vgi-volcanos there is **no OAuth** and
no bundled database file.

## Quick reference

```bash
make install        # bun install
make typecheck      # tsc --noEmit
make bundle-check   # build the CF bundle without deploying

make worker         # stdio worker (DuckDB ATTACH ... LOCATION 'bun run .../worker.ts')
make serve          # Bun HTTP server on $VGI_HTTP_PORT (default 8000)

make test           # test-unit + test-stdio
make test-unit      # fast: pure logic, no network / DuckDB / vgi extension
make test-http      # boot a local HTTP server, run the SQL suite, stop it
make test-cf-local  # run the SQL suite against a local workerd (wrangler dev)
make test-cf        # run the SQL suite against the deployed Worker
make test-all       # unit + stdio + http

make cf-deploy      # wrangler deploy
make cf-secret      # set VGI_SIGNING_KEY (once, before the first deploy)
```

Deployed at `https://vgi-earthquakes.rusty-bb6.workers.dev` (the Makefile's
`WORKER_CF`). `make test-cf` runs the full suite against it.

```sql
ATTACH 'earthquakes' AS eq (TYPE vgi, LOCATION 'http://localhost:8000');
SELECT time, mag, place FROM eq.main.recent WHERE mag >= 5 ORDER BY mag DESC;
SELECT time, mag, place FROM eq.main.historical
  WHERE mag >= 7 AND time >= TIMESTAMPTZ '2020-01-01';
```

The catalog is named `earthquakes` — the first string in `ATTACH '<name>'` must
match it, or you get "No worker handles catalog '<name>'".

## The two tables

Both return the **same 30 columns** (`src/schemas.ts`), because both upstreams
are USGS GeoJSON with an identical property set. That is the main simplification
over vgi-volcanos, where the two lived in different storage tiers and drifted.

| | `recent` | `historical` |
|---|---|---|
| Source | `all_month.geojson` summary feed | fdsnws-event (ComCat) |
| Coverage | rolling 30 days, all magnitudes | the full catalog, back over a century |
| Size | ~11,000 events, 7.9 MB | unbounded |
| Filters | applied in-worker after fetching | **pushed upstream** as FDSN parameters |

## fdsnws-event: what it actually does

Measured against the live service; all of this is load-bearing.

- **The 20,000 cap is on the *matching* set, not the returned set.** Omitting
  `limit` on an over-cap query gives a clean `400`. Supplying `limit` gets you
  past that, but at extreme breadth (~700k matches) the service exhausts its own
  MySQL temp space and returns a deterministic `503`
  (`SQLSTATE[HY000]: 1114 ... is full`). So every request needs a bounded window.
- **Deep offset is O(n)** — `offset=1` is 0.4 s, `offset=150000` is ~10 s — and
  is unstable while the catalog mutates. This is why the scan pages by
  *timestamp cursor*, not `offset`.
- **Time bounds are truncated to whole seconds** and the window is half-open:
  `starttime <= t < endtime`. Passing `…:21.025` still matches an event at
  `…:21.024`. Event times keep millisecond precision.
- Ordering: default is time-descending; `orderby=time-asc` is ascending and
  strictly monotonic.
- **No `ETag`** upstream — only `Cache-Control: public, max-age=60` and
  `Last-Modified`. Result-cache validators must therefore be derived locally.
- `eventid=` returns a bare **Feature**, not a FeatureCollection, and answers
  **404** for an unknown id (normalized to zero rows in `src/usgs.ts`).
- `format=csv` is 3.7× smaller than GeoJSON but omits
  `felt`/`cdi`/`mmi`/`alert`/`tsunami`/`sig`/`ids`/`sources`/`types`. Not used —
  a projection-aware format switch is a possible future optimization.

## How `historical` scans

`process()` is a **multi-turn producer**: VGI calls it repeatedly, carrying a
cursor in the function's state, until it calls `out.finish()`. Between turns the
framework may serialize that cursor into a continuation token and hand the scan
back to the client, which resumes it on a later request.

Each turn fetches one adaptive window `[cursor, cursor+Δ)` with
`orderby=time-asc&limit=5000`, emits it as one Arrow batch, and advances:

- window consumed whole → `cursor = winEnd`, `Δ *= 2` (capped at 365 d);
- response truncated at the page limit → resume at the last row's **second**,
  remembering that second's ids in `skipIds` so the re-delivered overlap is
  suppressed (second-resolution bounds make the overlap unavoidable);
- `400`/`503` → the window is too wide for the service: `Δ /= 4` and retry.

Why this shape matters:

- Only one page is materialized, so memory is flat against a Worker's 128 MB.
- The per-invocation subrequest (~1,000) and CPU budgets stop being a ceiling,
  because each continuation is a **fresh invocation with a fresh budget**.

**`LIMIT` does not make a query cheap.** This was assumed during design and is
false — measured against the deployment, on an identical range `LIMIT 5` costs
0.67 s and an unlimited scan 0.59 s. DuckDB drains the scan rather than stopping
once the limit is satisfied, so **cost tracks the time range walked, not the rows
kept**. The same unbounded query with `LIMIT 10` took 17 s purely because it
walked 2015→present. A time bound is the only thing that makes `historical`
fast.

Two constraints on the cursor:

1. **State must be Arrow-serializable.** vgi's `inferFieldType` accepts numbers,
   bigints, strings, booleans, byte arrays and nested plain objects — and throws
   on **arrays, `Set`, `Map`, `Date`**. Hence `skipIds` is a delimited string.
2. **A turn that emits nothing barely charges bytes**, so the framework's
   response-budget loop would spin on it. `MAX_FETCHES_PER_TURN` bounds the
   upstream calls per turn so a sparse stretch of catalog still makes progress
   and yields.

### Unfiltered scans

With no time filter, `historical` starts at 1900 and walks forward at up to a
365-day window per request — roughly 126 requests, minutes of wall clock. Since
`LIMIT` does not stop the scan (above), **there is currently no cheap way to
browse `historical` without a time filter**, which also makes the pushdown wiring
below correctness-critical rather than merely an optimization.

This is unresolved by choice, not oversight: the two fixes both change observable
behaviour, and which is right is a product call.

- Default the lower bound (say, 30 days) when no time filter is present. Fast and
  never errors, but silently returns a subset of what the SQL asked for.
- Declare `requiredFilters` so a bare scan fails at bind time with a message
  naming the missing bound. Never wrong, but `SELECT *` stops working.

## Two catalog-wiring traps

Both cost real debugging time; neither is obvious from the types.

1. **Table functions must be advertised in `schema.functions`, not just
   registered.** DuckDB learns pushdown capability from the schema's function
   list. Omit it and `params.pushdownFilters` is `undefined` on every call — at
   which point `historical` ignores `WHERE event_id = …` and walks from 1900
   instead of making one request. (vgi-volcanos' comment about deliberately not
   publishing generators as standalone functions does **not** transfer here.)

2. **A function-backed table must not also declare `columns`.**
   `ReadOnlyCatalogInterface` only inlines `scan_function` when `columns` is
   absent; declaring both drops the table onto a legacy path that never conveys
   pushdown. The cost is that descriptor-level `columnComments`, `primaryKey` and
   `notNull` are lost — comments survive anyway as Arrow field metadata on the
   bind schema (asserted in `test/sql/catalog.test`), and the constraints were
   decorative.

## Caching

Two independent layers, mirroring vgi-volcanos' design.

**Upstream responses** (`src/usgs.ts`) — the Cloudflare edge Cache API when
running on workerd, a per-process TTL map otherwise, honoring USGS's 60 s
`max-age`. The in-memory tier alone is nearly useless on Workers (isolates are
ephemeral and unshared), which is why the Cache API tier exists; the memo still
earns its keep as a same-isolate fast path, since a multi-turn scan re-enters the
same isolate and re-parsing an 8 MB feed per turn would dominate the CPU budget.

**Result cache** (`src/result-cache.ts`) — `vgi.cache.*` metadata on the first
emitted batch, so the DuckDB extension can skip the worker entirely on a repeat
scan and get a 0-row `not_modified` batch on revalidation.

| | `recent` | `historical` |
|---|---|---|
| Validator from | the feed's `metadata.generated` + count | the pinned query parameters + window |
| TTL | what remains of the feed's 60 s window | 3600 s if the window closed >1 day ago, else until the window rolls |
| Grace | `stale_while_revalidate` 30 s, `stale_if_error` 3600 s | same |

Two deliberate deviations from vgi-volcanos:

- **Validators are not digests of the response bytes.** Digesting would mean
  holding an 8 MB buffer plus its ~16 MB string decode alongside the parsed
  objects. Both payloads carry a cheaper version marker, so the bytes are
  released at parse.
- **The salt is a stable deployment id, not a random per-process value.**
  vgi-volcanos regenerates a salt per process so a redeploy invalidates client
  copies. On Workers that backfires: isolates churn constantly, so a random salt
  would change the validator every few requests and revalidation would never
  succeed. `wrangler.toml`'s `version_metadata` binding supplies an id that is
  stable within a deployment and distinct between them — which gets the
  invalidation property *and* lets instances agree with each other.

`historical`'s open-ended upper bound is quantized up to the next minute
(`quantizeEnd`) for the same reason: pinning it to the exact instant would give
every scan a unique validator and the cache could never hit.

## Cloudflare specifics

`make cf-deploy` ships `src/bin/cf.ts`. The flechette Arrow backend is selected
automatically by the `workerd` export condition — no arrow-js at the edge
(~712 KiB gzip). Set the token key once with `make cf-secret`: a **stable**
`VGI_SIGNING_KEY` is required, because a resumed scan whose continuation token
was sealed by a different isolate would otherwise fail.

**Never import a *value* from the `vgi` package root in shared modules.** The
root re-exports the Node-only stdio `Worker` → `serveUnix`/`serveTcp`, which
don't exist in vgi-rpc's workerd build, and the bundle fails outright. Use
`vgi/worker-cf`. Two things it does *not* re-export are needed anyway:

- `ComparisonOp` — the six operator strings are spelled out in `src/filters.ts`.
- `cacheControlMetadata` — reimplemented in `src/result-cache.ts`. The
  `vgi.cache.*` keys are a documented string contract read by the C++ extension,
  so keep them in sync with vgi's `src/cache-control.ts`.

Type-only imports from `"vgi"` are fine — they're erased. `make bundle-check`
catches a regression here in about a second.

## File structure

| File | Purpose |
|---|---|
| `src/usgs.ts` | HTTP client, edge/in-memory response cache, URL building, Feature/404 normalization |
| `src/schemas.ts` | The shared 30-column Arrow schema, GeoArrow `geom`, column comments |
| `src/parse.ts` | GeoJSON → Arrow column arrays; WKB point encoding |
| `src/filters.ts` | Pushdown filters → FDSN query parameters (widening only) |
| `src/result-cache.ts` | Validators, cache-control rendering, deployment id |
| `src/functions.ts` | The two multi-turn producers |
| `src/catalog.ts` | Catalog descriptor, registry, `vgi.*` documentation tags |
| `src/bin/{cf,worker,serve}.ts` | Cloudflare / stdio / Bun HTTP entries |

## Testing

Two lanes. **Reach for `make test-unit` first when iterating** — it runs in
milliseconds and covers the logic where mistakes are silent, whereas the SQL
suite needs the network, a vgi-linked DuckDB build, and minutes.

`test/unit/*.test.ts` (bun test) — WKB ordinate order, timestamp units, list
splitting, null handling, chunk slicing, and the filter-translation widening
rules. No network, no DuckDB.

`test/sql/*.test` are transport-agnostic sqllogictest files; the worker is
injected via `VGI_EARTHQUAKES_WORKER`. They hit the **live USGS API**.

- `catalog.test` — catalog shape, 30-column parity, comment survival.
- `recent.test` — multi-turn chunking with no duplicates or losses, column
  types, physical ranges, list splitting, WKB size, filter application.
- `historical.test` — pushdown correctness (bounds honored exactly, strict
  inequalities not widened), single-event lookup, unknown id → empty,
  multi-window paging, and the **Ridgecrest** sequence (~11,900 events in one
  7-day window) which forces page truncation and same-second boundary dedup.

Each `.test` file opens with four lines that are all load-bearing:

```
require vgi
require httpfs                      # the vgi extension refuses an http:// LOCATION without it
require-env VGI_EARTHQUAKES_WORKER  # registers ${VGI_EARTHQUAKES_WORKER} for substitution
set ignore_error_messages           # clears DuckDB's default skip list
```

- **`require-env` is what makes `${VAR}` expand.** Without it the placeholder is
  passed through literally, and the stdio lane still works *by accident* —
  the extension hands a non-http location to `sh`, which expands the variable
  itself. The HTTP lane then fails, because `IsHttpTransport` tests the raw
  string for an `http://` prefix and sees `${…}`.
- **`set ignore_error_messages` is not optional.** DuckDB's default skip list
  contains `"HTTP"`, so *any* error mentioning it silently converts the test to a
  skip — and the runner reports "All tests were skipped" as a successful exit.
  A broken HTTP transport reads as a green run. Clearing the list makes those
  failures visible.

Runner caveats: the unittest binary has **no ICU**, so tests compare against
TIMESTAMPTZ literals instead of doing timestamp arithmetic; **spatial is not
loaded**, so `geom` is reported as `GEOMETRY` but the `ST_` functions are
unavailable (its contents are asserted in the unit tests instead); and
function-backed tables have no `rowid`.

`make test-http` needs `VGI_SIGNING_KEY` to be **exactly 64 hex characters** —
`serveVgiWorker` parses it as a 32-byte key rather than hashing an arbitrary
string, unlike the hand-rolled `serve.ts` in vgi-open-meteo. The Makefile's
`DEV_SIGNING_KEY` supplies one. (`src/bin/cf.ts` *does* hash, so `.dev.vars` can
hold any string.)

Which lane proves what:

| Lane | Adds |
|---|---|
| `test-unit` | the pure conversion and translation logic |
| `test-stdio` | the whole worker, but with scan state held in memory |
| `test-http` | **continuation tokens** — the cursor surviving Arrow serialization |
| `test-cf-local` | the **flechette** Arrow backend and the edge Cache API, on real workerd |

All four SQL lanes (stdio, HTTP, local workerd, deployed) currently pass at 71
assertions each.
