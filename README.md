<p align="center">
  <img src="https://query.farm/media-kit/products/vgi/vgi-logo.png" alt="Vector Gateway Interface (VGI)" width="320">
</p>

<p align="center"><em>A Query.Farm VGI worker for DuckDB.</em></p>

# Query Live & Historical USGS Earthquakes with SQL in DuckDB

> **vgi-earthquakes** · a [Query.Farm](https://query.farm) VGI worker · written in TypeScript · data from the USGS

[![CI](https://github.com/Query-farm/vgi-earthquakes/actions/workflows/ci.yml/badge.svg)](https://github.com/Query-farm/vgi-earthquakes/actions/workflows/ci.yml)
[![vgi worker: query.farm](https://query.farm/media-kit/shields/vgi-worker.svg)](https://query.farm)
[![Runs on Cloudflare Workers](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com)

Query USGS earthquake data directly from DuckDB — the live 30-day feed and the
full historical catalog (1900 onward), as two ordinary SQL tables with filter pushdown.

A [VGI](https://query.farm) worker in TypeScript that runs on Cloudflare Workers, as a
signed local executable, in a container, or as a Bun subprocess. Requires a VGI extension speaking
protocol **3** (`vgi.v3`) — the Haybarn 2.0 / DuckDB 2.0 `vgi` extension; refresh an old copy with
`FORCE INSTALL vgi FROM community;`.

Explore the [executed USGS catalog notebook](notebooks/README.md) for magnitude selection, depth
populations, and daily counts.


## Quick start

### Attach the hosted demo — nothing to install

This worker runs on Cloudflare Workers at **https://vgi-earthquakes.rusty-bb6.workers.dev**. Attach it from
[Haybarn 2.0](https://pypi.org/project/haybarn-cli/) (`uvx haybarn-cli`):

```sql
INSTALL vgi FROM community; LOAD vgi;
ATTACH 'earthquakes' AS eq (TYPE vgi, LOCATION 'https://vgi-earthquakes.rusty-bb6.workers.dev');

-- the strongest events of the last 30 days
SELECT time, mag, place
FROM eq.main.recent
WHERE mag >= 5
ORDER BY mag DESC;

-- every M7+ since 2020, searched server-side at USGS
SELECT time, mag, place
FROM eq.main.historical
WHERE mag >= 7 AND time >= TIMESTAMPTZ '2020-01-01'
ORDER BY time;
```

Stock **DuckDB 2.0** loads the same extension from the Query.Farm repository:

```sql
SET allow_extension_repositories = 'allowed';
CREATE EXTENSION REPOSITORY IF NOT EXISTS query_farm WITH PREFIX 'https://duckdb-extensions.query.farm';
INSTALL vgi FROM query_farm; LOAD vgi FROM query_farm;
ATTACH 'earthquakes' AS eq (TYPE vgi, LOCATION 'https://vgi-earthquakes.rusty-bb6.workers.dev');
```

### Run it on your own machine

The release ships a signed single-file executable per platform; the `vgi` extension downloads,
verifies and launches it for you:

```sql
ATTACH 'earthquakes' AS eq (TYPE vgi, LOCATION 'github-auto://Query-farm/vgi-earthquakes@v0.1.0');
```

Prebuilt binaries cover macOS (Apple silicon), Linux (x86-64 and arm64) and Windows (x86-64).
`github-auto://` takes a release tag; change `@v0.1.0` to move to a newer release.

### Other ways to run it

- **Manual download.** Download the archive for your platform from the
  [releases page](https://github.com/Query-farm/vgi-earthquakes/releases), verify it against its `.sha256`
  file (a cosign `.cosign.bundle` and a build-provenance attestation are published alongside —
  `gh attestation verify <archive> -R Query-farm/vgi-earthquakes`), unpack it, and set `LOCATION` to the
  extracted worker executable.
- **From source** with [Bun](https://bun.sh) 1.3+:
  ```bash
  git clone https://github.com/Query-farm/vgi-earthquakes.git && cd vgi-earthquakes
  bun install --frozen-lockfile
  ```
  ```sql
  ATTACH 'earthquakes' AS eq (TYPE vgi, LOCATION 'bun run /abs/path/to/vgi-earthquakes/src/bin/worker.ts');
  ```
- **Your own Cloudflare account:** `bunx wrangler deploy` (see below).

## Tables

Both expose the **same 30 columns**, so a query written against one runs against
the other by changing the name — handy for stitching a live window onto a long
baseline with `UNION ALL`.

| | `recent` | `historical` |
|---|---|---|
| Source | USGS `all_month` summary feed | fdsnws-event (ComCat) |
| Coverage | rolling 30 days, all magnitudes | the full catalog, back over a century |
| Filtering | in-worker, after fetching | **pushed to USGS** |

Columns cover event identity and timing (`event_id`, `time`, `updated`),
magnitude (`mag`, `magtype`), location (`place`, `depth`, `latitude`,
`longitude`, and a GeoArrow `geom` point), impact (`alert`, `cdi`, `mmi`,
`felt`, `sig`, `tsunami`), and provenance and solution quality (`net`, `code`,
`ids`, `sources`, `types`, `nst`, `gap`, `dmin`, `rms`).

### Filter pushdown

For `historical`, these become FDSN query parameters, so only matching events
cross the network:

| Column | Pushed as |
|---|---|
| `time` | `starttime` / `endtime` |
| `mag` | `minmagnitude` / `maxmagnitude` |
| `depth` | `mindepth` / `maxdepth` |
| `latitude`, `longitude` | bounding box |
| `sig`, `cdi`, `mmi`, `felt` | `minsig`/`maxsig`, `mincdi`/…, `minfelt` |
| `event_id` = | `eventid` (resolves to a single request) |
| `magtype`, `type`, `alert`, `status` = | `magnitudetype`, `eventtype`, `alertlevel`, `reviewstatus` |

Everything else — `place`, `nst`, `gap`, the list columns — is applied in the
worker after fetching.

**Always give `historical` a closed time range.** Both `time >= …` and
`time < …` matter, because cost tracks the time range the scan walks — *not*
how many rows you keep. A `LIMIT` does not help: DuckDB drains the scan rather
than stopping early, so on the same range `LIMIT 5` and an unlimited scan take
the same time. Unfiltered, the scan starts at 1900 and takes minutes.

## Semantic model

The catalog publishes the semantic identity `farm.query.earthquakes` and models
`recent` and `historical` as separate event entities. Both have grain
`event_id`, default time dimension `time`, all 30 physical columns, and common
measures including `event_count`, `maximum_magnitude`, `average_depth`,
`maximum_depth`, and `total_felt_reports`. The reusable
`magnitude_6_or_greater_event_count` measure owns its `mag >= 6` population
filter, so callers cannot accidentally count a different population while
asking for that metric; the compiler binds the threshold as a parameter.

They are intentionally not connected by a semantic relationship. The recent
feed overlaps the historical catalog and has the same columns, so joining the
two would duplicate data rather than enrich it. Choose `recent` for the rolling
30-day feed and `historical` for bounded catalog analysis.

Their common identifiers, dimensions, and time dimensions declare matching
`conformance_id` values. This lets a multi-fact request explicitly align, for
example, the two `time` members with `branch_members`. Conformance says the
members have the same meaning and type; it does not remove the overlap between
the feeds or imply that their rows should be joined. Callers must still choose
non-overlapping populations when comparing or deriving measures across them.

Physical units are included in result metadata: depths use `km`, coordinates
and angular distances use `deg`, and travel-time residuals use `s`. Magnitude
has no declared unit because rows can use different scales; select `magtype`
when that distinction matters.

The repeated physical dimensions are published through a
`vgi.semantic_members` member template. This keeps the shared dimension
contract in one place while expanding to the same concrete members before
linting and compilation. Neither earthquake source takes function arguments,
so parameter-backed dimensions do not apply here.

For example, a semantic client can request yearly counts without depending on
the catalog's attachment alias:

```json
{
  "measures": [
    {
      "catalog_id": "farm.query.earthquakes",
      "entity_id": "historical",
      "member_id": "event_count",
      "alias": "events"
    }
  ],
  "dimensions": [
    {
      "catalog_id": "farm.query.earthquakes",
      "entity_id": "historical",
      "member_id": "time",
      "granularity": "year",
      "alias": "year"
    }
  ],
  "filters": {
    "and": [
      {"member": "mag", "operator": "gte", "value": 6},
      {"member": "time", "operator": "gte", "value": "2000-01-01T00:00:00Z"},
      {"member": "time", "operator": "lt", "value": "2026-01-01T00:00:00Z"}
    ]
  },
  "order": [{"member": "year", "direction": "asc"}],
  "compile_only": true
}
```

`vgi-agent-tests.yaml` holds private reference queries for the published agent
tasks. Pass it explicitly with `vgi-lint lint --agent-tasks-file` or
`vgi-lint semantic-simulate --agent-tasks-file`; it is never sent to the model.

## Running it

```bash
make install

make worker    # stdio, for a local DuckDB ATTACH
make serve     # Bun HTTP server on :8000
make cf-deploy # Cloudflare Workers
```

```sql
-- as a subprocess, no server needed
ATTACH 'earthquakes' AS eq
  (TYPE vgi, LOCATION 'bun run /path/to/vgi-earthquakes/src/bin/worker.ts');
```

Before the first Cloudflare deploy, set the token key once:

```bash
make cf-secret   # random 32-byte hex -> wrangler secret put VGI_SIGNING_KEY
```

It seals the continuation tokens that carry a scan's cursor between requests. A
stable value is required — Workers isolates share no memory, so a resumed scan
would otherwise fail when it lands elsewhere.

## How large scans work

`historical` is a streaming, resumable scan rather than one big fetch. It walks
forward in adaptive time windows, emitting a batch per window and keeping only a
timestamp cursor between turns. When a response is truncated it resumes at the
last row's second and suppresses the overlap by event id.

The practical effects: memory stays flat no matter how many rows match, and
because each resumption is a fresh Worker invocation, a long scan isn't capped by
any single invocation's subrequest or CPU budget. What it does *not* buy is a
cheap `LIMIT` — see the note above.

## Caching

Upstream responses are cached at the Cloudflare edge (or in-process elsewhere),
honoring USGS's 60-second `max-age`. On top of that, both tables advertise VGI
result-cache metadata, so DuckDB can reuse a result without calling the worker
at all, and revalidate with a conditional request that gets a 0-row
`not_modified` answer when nothing has changed.

## Testing

`./run_tests.sh` runs the SQL suite with uv, matching Haybarn 2.0.1rc3 CLI and
test-runner packages, and the current signed community VGI extension. Set
`VGI_EARTHQUAKES_WORKER` to a URL to test an HTTP deployment. GitHub Actions
gates changes on this suite, unit tests, typechecking, and a Cloudflare bundle
dry run.

```bash
make test-unit   # pure logic — fast, no network or DuckDB needed
make test        # the above plus sqllogictest against the stdio worker
make test-http   # ... against a local HTTP server
make test-cf     # ... against the deployment
```

The SQL suite hits the live USGS API and needs network access. The `make test*` targets
use `TEST_RUNNER` (a DuckDB `unittest` build with the `vgi` extension linked in);
`./run_tests.sh` needs only uv.

## Authorship & License

Written by [Query.Farm](https://query.farm). Released under the [MIT License](LICENSE).

Earthquake data courtesy of the [U.S. Geological Survey](https://earthquake.usgs.gov) (public domain).

Copyright 2026 Query Farm LLC - https://query.farm
