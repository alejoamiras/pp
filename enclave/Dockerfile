# SPDX-License-Identifier: Apache-2.0
# Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, enclave/Dockerfile.
# Changed: the runtime is Bun 1.4.2 running the TypeScript sources of @pp/tee-enclave and @pp/tee-policy; the
# install is Bun's filtered production install; the secp256k1 addon is compiled from source with Debian's
# node-gyp; no CRS is fetched or baked (the workers skip SRS initialisation); Bun stages use a trixie
# snapshot.
#
# Build context: the repository's tracked files only (scripts/enclave/build-enclave.sh exports them), so no
# host node_modules or untracked file reaches a COPY. Every file mode is normalised there too: a checkout's
# umask would otherwise reach the image.
#
# Three stages:
#   1. nsm-attest-builder: the Rust NSM helpers as static musl binaries.
#   2. builder: the filtered production install and the secp256k1 addon built from source.
#   3. runtime: Bun, the two workspaces' sources, their dependency closure, the NSM helpers and a socat bridge
#      from VSOCK to TCP loopback. No outbound network.

# ---------- Stage 1: nsm-attest builder (Rust → static musl binary) ----------
FROM rust:1.83-slim-bookworm@sha256:0f0dc99eb74e410d9420149cbb2b9be84abe00e8dbed6a4201a591a2c81844df AS nsm-attest-builder
WORKDIR /build
COPY enclave/debian-bookworm.sources /etc/apt/sources.list.d/debian.sources
ARG SOURCE_DATE_EPOCH=0
ENV SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH} \
    CARGO_NET_OFFLINE=false \
    CARGO_TERM_COLOR=never

RUN apt-get update && apt-get install -y --no-install-recommends musl-tools \
    && rm -rf /var/lib/apt/lists/* \
    && rustup target add x86_64-unknown-linux-musl

COPY enclave/nsm-attest /build/

# --locked refuses any resolution other than Cargo.lock's; crates.io serves the locked versions, checked
# against the lockfile's checksums.
RUN cargo build --release --target x86_64-unknown-linux-musl --locked

# ---------- Stage 2: builder (Bun install, native addon) ----------
# oven/bun's slim image is debian:trixie-slim plus the Bun binary. Pinned by index digest; to rotate, take the
# `Digest:` of `docker buildx imagetools inspect oven/bun:<version>-slim` and remeasure.
FROM oven/bun:1.4.2-slim@sha256:cb3bbbb08e13a4a2ff400f24c7a2a1d5efa83f6ef8544d52d95a519631e2fc61 AS builder
WORKDIR /app
COPY enclave/debian-trixie.sources /etc/apt/sources.list.d/debian.sources

ARG SOURCE_DATE_EPOCH=0
ENV SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH} \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=UTC \
    PYTHONDONTWRITEBYTECODE=1

# node-gyp from the snapshot builds against Debian's Node headers (/usr/include/nodejs), so it downloads none.
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 make g++ node-gyp \
    && rm -rf /var/lib/apt/lists/*

# Every workspace manifest, so the frozen install checks the whole lockfile; only the two enclave workspaces'
# sources. A workspace added to the repository needs its line here, or the frozen install fails.
COPY package.json bun.lock bunfig.toml /app/
COPY patches /app/patches
COPY apps/web/package.json /app/apps/web/package.json
COPY packages/asp-bot/package.json /app/packages/asp-bot/package.json
COPY packages/bridge-core/package.json /app/packages/bridge-core/package.json
COPY packages/bridge-spec/package.json /app/packages/bridge-spec/package.json
COPY packages/e2e-kit/package.json /app/packages/e2e-kit/package.json
COPY packages/l1-http/package.json /app/packages/l1-http/package.json
COPY packages/label-paths/package.json /app/packages/label-paths/package.json
COPY packages/labelled-token/package.json /app/packages/labelled-token/package.json
COPY packages/local-stack/package.json /app/packages/local-stack/package.json
COPY packages/pool-client/package.json /app/packages/pool-client/package.json
COPY packages/pp-env/package.json /app/packages/pp-env/package.json
COPY packages/run-isolation/package.json /app/packages/run-isolation/package.json
COPY packages/sepolia-fork/package.json /app/packages/sepolia-fork/package.json
COPY packages/tee-signer/package.json /app/packages/tee-signer/package.json
COPY packages/tee-seal/package.json /app/packages/tee-seal/package.json
COPY packages/testnet/package.json /app/packages/testnet/package.json
COPY packages/tee-policy/package.json /app/packages/tee-policy/package.json
COPY packages/tee-policy/src /app/packages/tee-policy/src
# The bridge-spec files the policy loads, each by name (SPEC_FILES, scripts/ci-cd/enclave-closure.ts), so an edit to
# any other bridge-spec file leaves the image's bytes alone.
COPY packages/bridge-spec/src/aztec/asp-record.ts /app/packages/bridge-spec/src/aztec/asp-record.ts
COPY packages/bridge-spec/src/aztec/da.ts /app/packages/bridge-spec/src/aztec/da.ts
COPY packages/bridge-spec/src/aztec/link.ts /app/packages/bridge-spec/src/aztec/link.ts
COPY packages/bridge-spec/src/aztec/notes.ts /app/packages/bridge-spec/src/aztec/notes.ts
COPY packages/bridge-spec/src/aztec/register-hash.ts /app/packages/bridge-spec/src/aztec/register-hash.ts
COPY packages/bridge-spec/src/aztec/register-signer.ts /app/packages/bridge-spec/src/aztec/register-signer.ts
COPY packages/bridge-spec/src/aztec/validity.ts /app/packages/bridge-spec/src/aztec/validity.ts
COPY packages/bridge-spec/src/claim-secret.ts /app/packages/bridge-spec/src/claim-secret.ts
COPY packages/bridge-spec/src/cosign.ts /app/packages/bridge-spec/src/cosign.ts
COPY packages/bridge-spec/src/encode.ts /app/packages/bridge-spec/src/encode.ts
COPY packages/bridge-spec/src/fields.ts /app/packages/bridge-spec/src/fields.ts
COPY packages/bridge-spec/src/hash.ts /app/packages/bridge-spec/src/hash.ts
COPY packages/bridge-spec/src/lean-imt-path.ts /app/packages/bridge-spec/src/lean-imt-path.ts
COPY packages/bridge-spec/src/note-commitment.ts /app/packages/bridge-spec/src/note-commitment.ts
COPY packages/bridge-spec/src/spend-window.ts /app/packages/bridge-spec/src/spend-window.ts
COPY packages/bridge-spec/src/tags.ts /app/packages/bridge-spec/src/tags.ts
COPY packages/tee-enclave/package.json /app/packages/tee-enclave/package.json
COPY packages/tee-enclave/src /app/packages/tee-enclave/src

# The production closure of @pp/tee-enclave (and through it @pp/tee-policy), nothing of the root or any other
# workspace. No lifecycle script runs: the closure's three (leveldown, msgpackr-extract, secp256k1) only probe
# for a loadable prebuild, and secp256k1 is built from source below.
RUN bun install --frozen-lockfile --production --filter @pp/tee-enclave --ignore-scripts

# Compile libsecp256k1's addon from the package's own sources, with no network, and keep only the module
# node-gyp-build loads (build/Release/*.node; with prebuilds/ gone nothing else matches). Debian's addon.gypi
# links every addon against its shared libnode, which the runtime lacks; without that line the Node-API
# symbols resolve from the loading process, Bun, as upstream node-gyp builds them.
RUN --network=none set -eu; \
    sed -i "/^ *'-lnode'\$/d" /usr/share/nodejs/node-gyp/addon.gypi; \
    if grep -F -- '-lnode' /usr/share/nodejs/node-gyp/addon.gypi; then exit 1; fi; \
    cd node_modules/.bun/secp256k1@5.0.1/node_modules/secp256k1; \
    rm -rf prebuilds build; \
    node-gyp rebuild; \
    if readelf -d build/Release/addon.node | grep -F libnode; then exit 1; fi; \
    mv build/Release/addon.node /tmp/addon.node; \
    rm -rf build; \
    mkdir -p build/Release; \
    mv /tmp/addon.node build/Release/addon.node

# bb.js runs WASM only: delete the native `bb` binaries and NAPI modules so no code path can reach them.
# Test files and test workers stay out of the image.
RUN find node_modules/.bun -path '*/bb.js/build/*' \( -name bb -o -name nodejs_module.node \) -type f -delete && \
    if find node_modules/.bun \( -path '*/bb.js/build/*' -type f \) -o -name nodejs_module.node | grep .; then \
      echo 'native bb.js files remain' >&2; exit 1; \
    fi && \
    find packages -name '*.test.ts' -delete && \
    rm -rf packages/tee-enclave/src/testing

# Packages the production install brings in that no file the image runs loads (enclave/load-trace.txt): delete them,
# every link to them anywhere under /app (a workspace's own node_modules included) and their emptied scope directories. PRUNED in scripts/ci-cd/enclave-closure.ts lists them.
RUN --network=none set -eu; \
    cd node_modules/.bun; \
    rm -rf @zk-kit+* ethers@* viem@* ws@*; \
    if ls -d @zk-kit+* ethers@* viem@* ws@* 2>/dev/null | grep .; then echo 'pruned store entries remain' >&2; exit 1; fi; \
    set -f; \
    links="-path */node_modules/@zk-kit/* -o -path */node_modules/ethers -o -path */node_modules/viem -o -path */node_modules/ws"; \
    scopes="-path */node_modules/@zk-kit"; \
    find /app -xtype l \( $links \) -delete; \
    find /app -type d -empty \( $scopes \) -delete; \
    if find /app \( $scopes -o $links \) | grep .; then echo 'pruned links remain' >&2; exit 1; fi

# ---------- Stage 3: runtime ----------
FROM oven/bun:1.4.2-slim@sha256:cb3bbbb08e13a4a2ff400f24c7a2a1d5efa83f6ef8544d52d95a519631e2fc61 AS runtime
WORKDIR /app
COPY enclave/debian-trixie.sources /etc/apt/sources.list.d/debian.sources

ARG SOURCE_DATE_EPOCH=0
ENV SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH} \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=UTC

# apt/dpkg logs embed wall-clock timestamps; disable them before any apt layer.
RUN echo 'log /dev/null' >> /etc/dpkg/dpkg.cfg && \
    printf 'Dir::Log::History "";\nDir::Log::Terminal "";\nDir::Log::Planner "";\n' > /etc/apt/apt.conf.d/no-log

# iproute2: start.sh brings loopback up with `ip`; without it the VSOCK bridge cannot reach the app.
RUN apt-get update && apt-get install -y --no-install-recommends socat iproute2 \
    && rm -rf /var/lib/apt/lists/* && rm -f /var/cache/ldconfig/aux-cache

# nsm-attest: the attestation document for user_data on stdin. nsm-describe-pcrs: start.sh's check that
# PCRs 0..2 are locked.
COPY --from=nsm-attest-builder /build/target/x86_64-unknown-linux-musl/release/nsm-attest /usr/bin/nsm-attest
COPY --from=nsm-attest-builder /build/target/x86_64-unknown-linux-musl/release/nsm-describe-pcrs /usr/bin/nsm-describe-pcrs

COPY --from=builder /app/node_modules /app/node_modules
COPY --from=builder /app/packages/tee-policy /app/packages/tee-policy
COPY --from=builder /app/packages/bridge-spec /app/packages/bridge-spec
COPY --from=builder /app/packages/tee-enclave /app/packages/tee-enclave

ENV HARDWARE_CONCURRENCY=1 \
    OXIDE_TEE_LISTEN_PORT=5001 \
    OXIDE_TEE_VSOCK_LISTEN_PORT=5000

# Smoke tests against the filesystem the enclave boots, with no network: the addon is the one compiled above
# (secp256k1's install script ends in `|| exit 0`, and its prebuilds would otherwise load silently), bb.js
# boots its WASM backend the way the workers do, with no SRS, and every module but the two entries (which start
# the enclave or a worker on import) loads its static imports, so none of them names a pruned package.
RUN --network=none set -eu; \
    secp=/app/node_modules/.bun/secp256k1@5.0.1/node_modules/secp256k1; \
    test ! -e "$secp/prebuilds"; \
    test "$(find "$secp" -name '*.node')" = "$secp/build/Release/addon.node"; \
    cd /app/packages/tee-enclave; \
    bun -e "require('secp256k1/bindings.js').publicKeyCreate(Buffer.alloc(32, 1), false); console.log('libsecp256k1 native binding OK')"; \
    bun -e "const { Barretenberg, BarretenbergSync, BackendType } = await import('@aztec-foundation/bb.js'); const bb = await Barretenberg.new({ backend: BackendType.Wasm, threads: 1, skipSrsInit: true }); await BarretenbergSync.initSingleton({ backend: BackendType.Wasm }); await bb.destroy(); console.log('bb.js WASM OK')"; \
    bun -e "const g = new Bun.Glob('**/*.ts'); const entries = ['/app/packages/tee-enclave/src/main.ts', '/app/packages/tee-enclave/src/worker-entry.ts']; for (const dir of ['/app/packages/tee-enclave/src', '/app/packages/tee-policy/src']) for (const f of g.scanSync(dir)) if (!entries.includes(dir + '/' + f)) await import(dir + '/' + f); console.log('module graph OK without the pruned packages')"

COPY --chmod=755 enclave/start.sh /app/start.sh
ENTRYPOINT []
CMD ["/app/start.sh"]
