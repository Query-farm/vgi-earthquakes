#!/usr/bin/env bash
# Portable SQLLogic runner using a matched Haybarn CLI/unittest pair and the
# current signed VGI extension. Override VGI_EARTHQUAKES_WORKER with a URL to
# exercise the same suite over HTTP or against the deployed Cloudflare Worker.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$REPO_ROOT"

HAYBARN_VERSION="${HAYBARN_VERSION:-2.0.0rc11}"
CLI=(uvx --prerelease=allow --from "haybarn-cli==$HAYBARN_VERSION" haybarn-cli)
# --keep-home: Haybarn 2.0 isolates $HOME per run, hiding the installed extensions.
UNITTEST=(uvx --prerelease=allow --from "haybarn-unittest==$HAYBARN_VERSION" haybarn-unittest --keep-home)
if [[ -n "${VGI_UNITTEST:-}" ]]; then
    UNITTEST=("$VGI_UNITTEST")
fi

# Refresh cached extensions as well: SDK 0.50 requires the protocol-3.3 (vgi.v3) client.
echo "FORCE INSTALL vgi FROM community; INSTALL httpfs; INSTALL json;" | "${CLI[@]}"

export VGI_EARTHQUAKES_WORKER="${VGI_EARTHQUAKES_WORKER:-bun run $REPO_ROOT/src/bin/worker.ts}"
"${UNITTEST[@]}" --test-dir "$REPO_ROOT" "${1:-test/sql/*}"
