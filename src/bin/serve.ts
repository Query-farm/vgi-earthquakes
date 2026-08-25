// Bun HTTP entry point (container / Fly / Cloud Run, and the `test-http` lane).
//
// `serveVgiWorker` assembles the protocol, the state-token key, CORS and the
// landing surface in one call. Hand-rolling `buildVgiProtocol` +
// `createHttpHandler` is the documented trap here: the handler's option is
// `tokenKey`, not `signingKey`, so a hand-wired server type-checks while
// minting continuation tokens under a key the protocol can't recover them with.
//
// No auth is wired: this worker serves public USGS data and, unlike
// vgi-volcanos, deliberately has no OAuth stack.

import { FunctionRegistry } from "vgi";
import { serveVgiWorker } from "vgi/serve";

import { buildRegistry, makeCatalogInterface } from "../catalog.js";
import { DATA_VERSION } from "../catalog.js";
import { setBuildId } from "../result-cache.js";

setBuildId(process.env.VGI_EARTHQUAKES_BUILD_ID);

const registry = buildRegistry(new FunctionRegistry());

const server = serveVgiWorker({
  name: "earthquakes",
  doc: "Live and historical earthquake data from the USGS (summary feeds + ComCat/FDSN).",
  version: DATA_VERSION,
  registry,
  catalogInterface: makeCatalogInterface(registry),
  repositoryUrl: "https://github.com/Query-farm/vgi-earthquakes",
  port: Number(process.env.VGI_HTTP_PORT ?? process.env.PORT ?? 8000),
  prefix: process.env.VGI_HTTP_PREFIX ?? "",
  serverId: "vgi-earthquakes",
});

// The Makefile's test-http target reads this line to discover the port.
console.log(`PORT:${server.port}`);
