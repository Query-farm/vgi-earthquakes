// stdio + AF_UNIX launcher entry point.
//
// This is what DuckDB spawns for
//   ATTACH 'earthquakes' AS eq (TYPE vgi, LOCATION 'bun run …/src/bin/worker.ts');
// and what the local sqllogictest suite runs against, since it avoids standing
// up an HTTP server per test.
//
// Unlike the HTTP entries this one is a single long-lived process, so a scan's
// state never has to leave memory — the multi-turn producers work identically,
// just without the continuation-token round trip.

import { FunctionRegistry, Worker } from "vgi";

import { buildRegistry, earthquakesCatalog } from "../catalog.js";
import { setBuildId } from "../result-cache.js";

setBuildId(process.env.VGI_EARTHQUAKES_BUILD_ID);

// The registry MUST be handed to the Worker rather than only to a catalog
// interface we build ourselves. `Worker` falls back to its own registry when
// none is passed, and it only auto-registers `schema.functions` — our scan
// functions reach the catalog through `table.function`, so a separately-built
// interface would index them on one registry while the protocol resolved binds
// against another, and every scan would fail with "Unknown function 'recent'".
// Passing it here lets the Worker construct the ReadOnlyCatalogInterface over
// the same instance `buildRegistry` populated.
const registry = buildRegistry(new FunctionRegistry());

const worker = new Worker({ catalog: earthquakesCatalog, registry });
worker.run();
