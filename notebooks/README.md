# Earthquake catalog notebooks

[01 · One month, several earthquake populations](01_catalog_populations.ipynb) asks how a reported magnitude threshold changes the spatial, depth and daily population in a bounded USGS historical catalog window. It uses a pinned TypeScript worker through VGI, Haybarn and visible JupySQL. Saved outputs are real public API results, with retrieval times and a catalog fingerprint. There is no replay or synthetic fallback.

The default is global **2024-01-01 00:00 UTC ≤ origin time < 2024-02-01 00:00 UTC**, `type='earthquake'`, reported magnitude ≥4.0 for retrieval and ≥4.5 for analysis. All subsequent SQL uses ordinary in-memory tables; plots do not make new requests. These are catalog observations, not a risk estimate or a proof of complete detection. Magnitude types remain visible throughout.

## Install and run

Copy/download this notebook directory with its companion files. Install
[Bun](https://bun.sh/), Git and [uv](https://docs.astral.sh/uv/), then run
**inside this directory**:

```sh
uv sync --locked
uv run --locked python execute.py
```

The notebook environment pins **Haybarn 2.0.0rc11**. No worker checkout or root
`node_modules` is required. The visible SQL starts this literal command:

```text
bun run github_worker.ts Query-farm/vgi-earthquakes 85af5f94591d577425f2bfc4a09044918f7023a6 src/bin/worker.ts
```

There are no GitHub release assets for this worker, and its package has no published
executable entrypoint. The small `github_worker.ts` companion fetches the full remote
commit, verifies its SHA, installs dependencies using the release's frozen Bun
lockfile, and runs `src/bin/worker.ts`. Git/Bun setup output goes to stderr so the
worker's Arrow stream stays intact. The cache is keyed by repository, revision and
Bun version under `~/.cache/vgi-notebook-workers` (or `$XDG_CACHE_HOME`). Concurrent
installs use a lock; partial installs are not reused. The pin corresponds to the
repository's v0.2.0 protocol migration. Upgrade the literal SHA only after rechecking
both notebook cases and supported VGI protocol compatibility.

Initial Git, package and signed VGI extension downloads need public network access;
every execution also reads the live USGS service. No credentials or deployment are
needed. `FORCE INSTALL vgi FROM community` avoids a stale protocol client. The
notebook helper performs parameter validation and presentation only.

Select this directory's `.venv/bin/python` as an interactive kernel; no global kernel
registration is needed. Set kernel cwd to this directory, edit parameters, and
**Restart Kernel → Run All**. The runner creates a temporary kernel for its own
interpreter and explicitly sets this notebook-directory cwd. Setup, plotting and
cleanup sources are folded; parameters, connection SQL, analytical SQL and useful
outputs stay visible. See the [standard](STANDARD.md).

## Repeat the experiment

Change only the selected magnitude floor, holding retrieval dates and the M4.0 retrieval floor fixed:

```sh
uv run --locked python execute.py \
  --parameters '{"MIN_MAGNITUDE":5.5}' \
  --output-dir artifacts/magnitude-5_5
```

Compare selected count, depth shares, magnitude types and peak UTC day. The count cannot increase on an unchanged catalog; composition can change in either direction. Reset `MIN_MAGNITUDE=4.5`. This tests selection sensitivity, not an energy conversion or future earthquake probability. A fresh execution reads the live historical service again; compare the printed SHA-256 before attributing differences solely to the threshold.

Overrides require a separate destination and cannot replace canonical notebooks. The runner executes a fresh kernel in memory, validates success and atomically replaces the destination. A failed run leaves the last successful notebook intact. Experiment destinations receive local branding, this README, the standard and environment/helper companions. The Bun launcher and environment/helper companions are included, so a copied directory can run independently of the worker checkout.

Generated charts, public catalog CSV, provenance JSON and experiment copies live under Git-ignored `artifacts/`. The default uses `artifacts/default/`; experiment charts and catalog artifacts use the experiment's `charts/` directory. Embedded outputs remain in the main notebook. Missing values stay distinct from zeros; an empty required sample or upstream failure is explicit and never replaced.

## Boundaries and provenance

Parameters accept whole UTC days, a 7–31 day interval beginning in 2000 or later and ending in the past, and an analysis threshold from 4.0 to 7.0. Every `historical` retrieval has both `time >=` and `time <`. `LIMIT` is not a request bound in this worker. Retrieval is materialized once per run; the worker can make several adaptive USGS requests, so the result is not an atomic upstream snapshot. `updated` describes event revisions, not retrieval time. Historical rows can change on later runs.

[USGS service parameters](https://earthquake.usgs.gov/fdsnws/event/1/), [GeoJSON fields](https://earthquake.usgs.gov/earthquakes/feed/v1.0/geojson.php), [magnitude types](https://www.usgs.gov/programs/earthquake-hazards/magnitude-types), and [NEIC reporting/completeness context](https://www.usgs.gov/programs/earthquake-hazards/national-earthquake-information-center-neic) explain the source semantics. The global completeness goal is not a guarantee that this month or every location is complete. Map coordinates are a longitude/latitude scatter, not equal-area density; depth bins are descriptive choices. Counts include dependent earthquake sequences and do not support hazard or loss estimates.

## Repository verification

```sh
make test-unit
make typecheck
make bundle-check
./run_tests.sh
make test-http HTTP_PORT=8137 TEST_RUNNER='uvx --prerelease=allow --from haybarn-unittest==2.0.0rc11 haybarn-unittest --keep-home'
```

`run_tests.sh` installs matching published CLI/unittest packages and refreshes required extensions. No engine build or deployment is required. Avoid `make test-cf-local` in a shared environment: its existing recipe broadly stops Wrangler processes. A scoped local workerd check can be run separately without changing the worker.
