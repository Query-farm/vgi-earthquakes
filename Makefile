SHELL := /bin/bash

.PHONY: install typecheck build worker serve \
        cf-dev cf-deploy cf-secret \
        test test-all test-unit test-stdio test-http test-cf-local test-cf test-cloud

install:
	bun install

typecheck build:
	bunx tsc -p tsconfig.json --noEmit

# Build the Cloudflare bundle without deploying — the fastest way to catch an
# accidental import from the `vgi` package root, which pulls in the Node-only
# stdio Worker and fails the edge build outright.
.PHONY: bundle-check
bundle-check:
	bunx bun build src/bin/cf.ts --target=browser --format=esm \
		--conditions workerd --minify --outfile=/dev/null

# ---------------------------------------------------------------------------
# Local run targets
# ---------------------------------------------------------------------------

# stdio worker, for DuckDB: ATTACH ... (TYPE vgi, LOCATION 'bun run .../worker.ts')
worker:
	bun run src/bin/worker.ts

# HTTP server, for DuckDB: ATTACH ... (TYPE vgi, LOCATION 'http://localhost:8000')
# VGI_SIGNING_KEY must be exactly 64 hex chars — serveVgiWorker parses it as a
# 32-byte key rather than hashing an arbitrary string.
DEV_SIGNING_KEY ?= deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef

serve:
	VGI_SIGNING_KEY=$${VGI_SIGNING_KEY:-$(DEV_SIGNING_KEY)} bun run src/bin/serve.ts

# ---------------------------------------------------------------------------
# SQL integration tests (sqllogictest).
#
# The .test files are transport-agnostic: VGI_EARTHQUAKES_WORKER is the ATTACH
# LOCATION, so the same suite runs against the stdio worker, a local HTTP
# server, or a deployment. They hit the live USGS API and need network access.
#
# TEST_RUNNER must be a DuckDB unittest build with the vgi extension linked in.
# Note it does NOT carry ICU, so the tests avoid TIMESTAMPTZ arithmetic and
# compare against literals instead.
# ---------------------------------------------------------------------------
TEST_RUNNER  ?= $(HOME)/Development/vgi/build/release/test/unittest
TEST_PATTERN ?= test/sql/*
HTTP_PORT    ?= 8000
WORKER_STDIO ?= bun run $(CURDIR)/src/bin/worker.ts
WORKER_HTTP  ?= http://localhost:$(HTTP_PORT)
WORKER_CF    ?= https://vgi-earthquakes.rusty-bb6.workers.dev

test: test-unit test-stdio

# Both transports. Worth running before a release: the HTTP lane is the only one
# that exercises the continuation-token round trip, since the stdio worker is a
# single long-lived process and keeps a scan's cursor in memory.
test-all: test-unit test-stdio test-http

# Fast lane: pure conversion + filter-translation logic. No network, no DuckDB,
# no vgi extension — run this while iterating, and the SQL suite to confirm.
test-unit:
	bun test test/unit/

test-stdio:
	VGI_EARTHQUAKES_WORKER="$(WORKER_STDIO)" \
		$(TEST_RUNNER) --test-dir $(CURDIR) "$(TEST_PATTERN)"

# Boots a local HTTP server, runs the suite against it, stops it.
test-http:
	@VGI_SIGNING_KEY=$(DEV_SIGNING_KEY) VGI_HTTP_PORT=$(HTTP_PORT) bun run src/bin/serve.ts & \
		SERVER_PID=$$!; \
		for i in $$(seq 1 20); do \
			curl -fsS http://localhost:$(HTTP_PORT)/health >/dev/null 2>&1 && break; sleep 0.5; \
		done; \
		VGI_EARTHQUAKES_WORKER="$(WORKER_HTTP)" \
			$(TEST_RUNNER) --test-dir $(CURDIR) "$(TEST_PATTERN)"; \
		TEST_EXIT=$$?; \
		kill $$SERVER_PID 2>/dev/null; wait $$SERVER_PID 2>/dev/null; \
		exit $$TEST_EXIT

# Run the suite against a LOCAL workerd via `wrangler dev` — the only lane that
# exercises the flechette Arrow backend and the edge Cache API before deploying.
# Needs a .dev.vars with VGI_SIGNING_KEY (any string; cf.ts hashes it).
CF_DEV_PORT ?= 8799
test-cf-local:
	@pkill -f "wrangler dev" 2>/dev/null; sleep 1; \
		bunx wrangler dev --port $(CF_DEV_PORT) --local >/tmp/vgi-eq-wrangler.log 2>&1 & \
		for i in $$(seq 1 40); do \
			curl -fsS -m2 http://localhost:$(CF_DEV_PORT)/health >/dev/null 2>&1 && break; sleep 2; \
		done; \
		VGI_EARTHQUAKES_WORKER="http://localhost:$(CF_DEV_PORT)" \
			$(TEST_RUNNER) --test-dir $(CURDIR) "$(TEST_PATTERN)"; \
		TEST_EXIT=$$?; \
		pkill -f "wrangler dev" 2>/dev/null; \
		exit $$TEST_EXIT

# Run the suite against the deployed Cloudflare Worker.
test-cf test-cloud:
	VGI_EARTHQUAKES_WORKER="$(WORKER_CF)" \
		$(TEST_RUNNER) --test-dir $(CURDIR) "$(TEST_PATTERN)"

# ---------------------------------------------------------------------------
# Cloudflare Workers
# ---------------------------------------------------------------------------

cf-dev:
	bunx wrangler dev

cf-deploy:
	bunx wrangler deploy

# Set the continuation-token key once, before the first real deploy.
cf-secret:
	@openssl rand -hex 32 | bunx wrangler secret put VGI_SIGNING_KEY
