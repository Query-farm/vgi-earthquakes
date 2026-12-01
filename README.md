<p align="center">
  <a href="https://query.farm">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://query.farm/media-kit/logo/wordmark-dark.svg">
      <img src="https://query.farm/media-kit/logo/wordmark-light.svg" alt="Query.Farm" width="300">
    </picture>
  </a>
</p>

<h1 align="center">Query Live & Historical USGS Earthquakes with SQL in DuckDB</h1>

<p align="center">
  <a href="https://github.com/Query-farm/vgi-earthquakes/actions/workflows/ci.yml"><img src="https://github.com/Query-farm/vgi-earthquakes/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://github.com/Query-farm/vgi-earthquakes/releases/latest"><img src="https://img.shields.io/github/v/release/Query-farm/vgi-earthquakes?sort=semver&color=45632F" alt="Latest release"></a>
  <a href="https://query.farm/products/orchard/connectors/earthquakes/"><img src="https://img.shields.io/badge/docs-Orchard-D9A441" alt="Documentation on Orchard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
  <a href="https://query.farm/vgi/"><img src="https://query.farm/media-kit/shields/vgi-worker.svg" alt="vgi worker: query.farm" height="20"></a>
</p>

<p align="center"><b>vgi-earthquakes</b> · a <a href="https://query.farm/vgi/">VGI</a> worker by <a href="https://query.farm">Query.Farm</a></p>

Query USGS earthquake data directly from DuckDB — the live 30-day feed and the
full historical catalog (1900 onward), as two ordinary SQL tables with filter pushdown.

<p align="center">
  <a href="https://query.farm/products/orchard/connectors/earthquakes/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://query.farm/media-kit/products/orchard/orchard-banner-dark.png">
      <img src="https://query.farm/media-kit/products/orchard/orchard-banner-light.png" alt="Documentation and hosting on Orchard: every function and table with runnable examples; run it yourself or let Query.Farm host it" width="640">
    </picture>
  </a>
</p>

## Quick start

```sql
SET allow_extension_repositories = 'allowed';

CREATE EXTENSION REPOSITORY IF NOT EXISTS query_farm
    WITH PREFIX 'https://duckdb-extensions.query.farm';

INSTALL vgi FROM query_farm;
LOAD vgi FROM query_farm;

ATTACH 'earthquakes' AS earthquakes (
  TYPE vgi,
  LOCATION 'https://earthquakes.vgi.query.farm'
);

-- Look up one event by id; resolves to a single upstream request.
SELECT event_id, time, mag, depth, place
FROM earthquakes.main.historical
WHERE event_id = 'us7000m3q7';

-- The strongest earthquakes in the last 30 days.
SELECT time, mag, place
FROM earthquakes.main.recent
WHERE mag >= 5
ORDER BY mag DESC;

-- Recent deep-focus earthquakes, which occur in subducting slabs.
SELECT event_id, time, mag, depth
FROM earthquakes.main.recent
WHERE mag >= 4 AND depth > 300
ORDER BY time DESC;
```

## Documentation

- **[Orchard: Query Live & Historical USGS Earthquakes with SQL](https://query.farm/products/orchard/connectors/earthquakes/)**: every function and table, with examples you can run, and setup for each way to run the worker (release binary, signed Docker image, or your own server).
- [Catalog reference](https://query.farm/products/orchard/connectors/earthquakes/#catalog): the full list of functions and tables with their arguments and columns.
- [Executed notebooks](notebooks/README.md): worked analyses using the published worker.
- [What is VGI?](https://query.farm/vgi/): the protocol that connects workers like this one to DuckDB.

<p align="center">
  <a href="https://query.farm/vgi/"><img src="https://query.farm/media-kit/products/vgi/vgi-logo.png" alt="VGI: Vector Gateway Interface" width="160"></a>
</p>

## Development

```bash
make test-unit   # pure logic — fast, no network or DuckDB needed
make test        # the above plus sqllogictest against the stdio worker
make test-http   # ... against a local HTTP server
make test-cf     # ... against the deployment
```

## License

MIT, see [LICENSE](LICENSE). Written by [Query.Farm](https://query.farm).

Copyright 2026 Query Farm LLC - https://query.farm
