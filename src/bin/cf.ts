// Cloudflare Workers entry point.
//
// Same catalog and registry as the stdio and Bun HTTP entries, in the
// `export default { fetch }` shape the Workers runtime expects. `createVgiFetch`
// comes from `vgi/worker-cf`, whose workerd export condition resolves the
// flechette Arrow backend at build time, so no arrow-js reaches the edge.
//
// The Worker holds no state between requests: a scan's cursor round-trips
// through an AEAD-sealed continuation token keyed off VGI_SIGNING_KEY. A stable
// key is therefore *required* — isolates don't share memory, so without one a
// multi-turn scan would fail the moment it resumed on a different isolate.

import { CompositeCatalogInterface, createVgiFetch, FunctionRegistry } from "vgi/worker-cf";

import { buildRegistry, DATA_VERSION, earthquakesCatalog, makeCatalogInterface } from "../catalog.js";
import { setBuildId } from "../result-cache.js";

export interface Env {
  /** Stable secret, SHA-256'd to the 32-byte state-token key.
   *  Set with `wrangler secret put VGI_SIGNING_KEY`. */
  VGI_SIGNING_KEY?: string;
  /** Continuation-token TTL in seconds (default 3600). A scan that pauses
   *  longer than this cannot resume, so keep it comfortably above the time a
   *  large historical scan takes. */
  VGI_TOKEN_TTL?: string;
  /** CORS origins, if the worker should answer browser clients. */
  VGI_CORS_ORIGINS?: string;
  /** Populated by the `version_metadata` binding in wrangler.toml. Its `id`
   *  changes on every deploy, which is what makes result-cache validators
   *  turn over exactly when the code that produces rows does. */
  CF_VERSION_METADATA?: { id: string; tag?: string; timestamp?: string };
}

async function sha256Key(secret: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return new Uint8Array(digest);
}

// One handler per isolate, rebuilt only if the signing key changes.
let cached: { key: string; handler: (req: Request) => Promise<Response> } | null = null;

async function getHandler(env: Env): Promise<(req: Request) => Promise<Response>> {
  const keyMaterial = env.VGI_SIGNING_KEY ?? "";
  if (cached && cached.key === keyMaterial) return cached.handler;

  setBuildId(env.CF_VERSION_METADATA?.id);

  const signingKey =
    keyMaterial.length > 0
      ? await sha256Key(keyMaterial)
      : crypto.getRandomValues(new Uint8Array(32));

  const registry = buildRegistry(new FunctionRegistry());
  const catalogInterface = new CompositeCatalogInterface([makeCatalogInterface(registry)]);

  const handler = createVgiFetch({
    protocol: { registry, catalogInterface },
    signingKey,
    tokenTtl: env.VGI_TOKEN_TTL ? Number(env.VGI_TOKEN_TTL) : 3600,
    // Serve RPC (and GET /health) at the root, matching the Bun deployment.
    prefix: "",
    serverId: "vgi-earthquakes",
    corsOrigins: env.VGI_CORS_ORIGINS,
    repositoryUrl: "https://github.com/Query-farm/vgi-earthquakes",
    landingInfo: {
      name: earthquakesCatalog.name,
      doc: earthquakesCatalog.comment,
      version: DATA_VERSION,
    },
  });
  cached = { key: keyMaterial, handler };
  return handler;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const handler = await getHandler(env);
    return handler(request);
  },
};
