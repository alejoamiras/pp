# AGENTS.md

How to work in this repository, for people and agents. [`README.md`](README.md) says what it is.

## Layout

| Path | What it is |
|---|---|
| [`apps/web`](apps/web/README.md) | `@pp/web`: the label bridge's React app; fixture builds for the UI alone, local-stack and testnet builds through the adapters in `src/data/adapters/`; `e2e/` holds its browser specs. |
| [`contracts/bridge/evm`](contracts/bridge/evm/README.md) | L1 contracts (Foundry): `PortalFactory` and the per-token `ProcessorPortalImpl` clones, each a Privacy Pools processor that holds bridged funds. |
| [`contracts/bridge/aztec`](contracts/bridge/aztec/README.md) | L2 contracts (Noir): `TokenBridgeHub`, the labelled token and its test minter, the hashing libraries and the TXE runner. |
| [`contracts/crates.json`](contracts/crates.json) | Every Noir crate, the gates it runs (parity, nargo tests, TXE) and the commit each git dependency tag must resolve to; `scripts/ci-cd/crates.ts` reads it. |
| [`packages/bridge-core`](packages/bridge-core/README.md) | `@pp/bridge-core`: claim, exit and readiness logic over viem and aztec.js, and the local-network harness (`scripts/sandbox/`). |
| [`packages/bridge-spec`](packages/bridge-spec/README.md) | `@pp/bridge-spec`: the normative v1 wire format and hashes in TS, and the vectors that bind `BridgeMessageV1` (Solidity) and `bridge_message`/`pp_hash` (Noir) to it. |
| [`packages/e2e-kit`](packages/e2e-kit/README.md) | `@pp/e2e-kit`: the Playwright kit `apps/web` runs on (test wallet, injected Ethereum wallet, egress fence, runner). |
| [`packages/l1-http`](packages/l1-http/README.md) | `@pp/l1-http`: viem's `http` with every wait on an Ethereum answer bounded, its body included; every L1 reader of pool-client, bridge-core, the web app, the ASP bot and the testnet operator CLIs is built on it. |
| [`packages/label-paths`](packages/label-paths/README.md) | `@pp/label-paths`: browser-safe ASP snapshots, label paths, `labelState`, and a keyless reader of the registry's record. |
| [`packages/labelled-token`](packages/labelled-token/README.md) | `@pp/labelled-token`: the labelled token's artifact (browser-safe root), the token's and the hub's gate budgets, the hub's derivation vector and its two-device network suite. |
| [`packages/local-stack`](packages/local-stack/README.md) | `@pp/local-stack`: `bun run demo`, one anvil carrying the Aztec local network and the pool, with its manifest and heartbeat. |
| [`packages/asp-bot`](packages/asp-bot/README.md) | `@pp/asp-bot`: posts the ASP root to the Aztec registry and serves the snapshots, as a child process group. |
| [`packages/pool-client`](packages/pool-client/README.md) | `@pp/pool-client`: Privacy Pools v2 notes and a checked one-input spend to a processor, in Node, Bun and the browser; never submits. `@pp/pool-client/testing` seeds a running `pp-env up`. |
| [`packages/run-isolation`](packages/run-isolation/README.md) | `@pp/run-isolation`: the primitives a local run uses to own its ports and processes: the host port registry and its lock, group-leader children that end with the process that spawned them and their teardown, `./process-group`, which tells a running group from one of unreaped zombies, and `./aztec-toolchain`, where every local run finds the Aztec toolchain. Node-only, no dependencies. |
| [`packages/sepolia-fork`](packages/sepolia-fork/README.md) | `@pp/sepolia-fork`: the bridge's Ethereum side against the real Sepolia pool and Aztec testnet Inbox, on an anvil fork it owns at a pinned block, with the pins checked on the fork and live. |
| [`packages/tee-enclave`](packages/tee-enclave/README.md) | `@pp/tee-enclave`: the Nitro enclave runtime, vendored from Oxide: framed RPC, HPKE-sealed requests and responses, the boot attestation, the worker pool over the enclave keys, the libsecp256k1 signer and its budget. It answers only `getAttestation`; no other workspace may depend on it. |
| [`packages/tee-policy`](packages/tee-policy/README.md) | `@pp/tee-policy`: the enclave's verification set, vendored from Oxide: Merkle membership, tx-effect hints and their proof against a constrained anchor or archive root. No Node or Bun import, so an enclave and a wallet run the same code. |
| [`packages/testnet`](packages/testnet/README.md) | `@pp/testnet`: the bridge on Sepolia and the Aztec testnet: deployment files per target, the key file outside the repository, and the guarded commands from `keys` to `canary` and `pause`. `@pp/testnet/schema` imports only zod, so a browser build can read a deployment file and refuse unpinned endpoints. |
| [`enclave`](enclave/README.md) | The Nitro enclave image that runs `@pp/tee-enclave`, its pinned builder, and `measurements.json`, the PCR0..2 this tree builds; `enclave.yml` fails on any drift. |
| [`scripts/`](scripts) | CI-gating tests (`scripts/ci-cd/`), the complexity baseline, the absolute-path guard, and `shard-plan.ts`, which the browser suite and the bridge stack suite both shard by. |
| [`.github/`](.github) | PR workflows, each with a `changes` filter and an exact-state aggregator. |

Every workspace is private; nothing is published. Plans and audit records are kept outside this
repository.

## Toolchain

- **Bun 1.4.2** (`package.json#packageManager`, the `setup-bun` action). `bun.lock` is lockfile v3, which the
  scoped `overrides` entry needs.
- **Aztec 6.0.0.** `@aztec-labs/*` and `@aztec-foundation/*` are exact-pinned; the CLI lives at
  `~/.aztec/versions/6.0.0/`, or wherever `AZTEC_HOME` points. Find it through
  [`@pp/run-isolation/aztec-toolchain`](packages/run-isolation/README.md), never `~/.aztec/current`,
  which other tools repoint. [`UPDATE.md`](UPDATE.md) lists what a bump touches.
- **Foundry 1.7.1 and halmos 0.3.3** for the L1 suites. Newer Foundry fails every halmos proof
  (setUp goes through a cheatcode halmos 0.3.3 lacks), so keep these two on your `PATH` for
  `contracts/bridge/evm`. The forge that Aztec bundles is used only to build the sandbox's
  deploy artifacts. CI installs Foundry through
  [`setup-foundry`](.github/actions/setup-foundry/install.sh), which checks the release archive
  against a committed SHA-256 and never runs `foundryup`. Every forge and Foundry anvil that pp-env,
  `@pp/sepolia-fork` and `@pp/testnet` run is checked against
  [`packages/pp-env/toolchain.json`](packages/pp-env/toolchain.json), whose README says how to install
  the pinned release by hand and what is not checked; a bump changes the version and the hashes in both files.

## Fast loop

Run from the repository root. Times are wall-clock on a fresh worktree of a 192-core Linux host,
with warm package and toolchain caches.

| Layer | Command | Time |
|---|---|---|
| Install | `bun install --frozen-lockfile` | 4 s |
| Lint (Biome + complexity) | `bun run lint` | < 1 s |
| Typecheck | `bun run typecheck:all` | 23 s |
| Unit (every workspace, one at a time) | `bun run test:all` | 2.5 min |
| CI-gating tests | `bun run test:ci-gating` | < 1 s |
| Nightly suite counts (lists each bounded suite, runs none) | `bun scripts/nightly.ts --counts` | 4 s |
| Workflow lint | `bun run lint:actions` | < 1 s |
| Quality and Web build without the pool checkout | `bun run test:unfetched` | 3 min |
| L1 build + hermetic tests | `forge build` in `contracts/bridge/evm`, then `bash contracts/bridge/evm/scripts/check-hermetic.sh` | 2 min |
| L1 artifact metadata (no checkout path, so builds reproduce) | `bun packages/bridge-core/scripts/check-l1-metadata.ts` after `forge build` | < 1 s |
| L1 contract sizes (every deployable contract: runtime under EIP-170, creation code under EIP-3860) | `bun packages/bridge-core/scripts/check-contract-sizes.ts` after `forge build` | < 1 s |
| L1 deployed-code pins | `bun packages/bridge-core/scripts/expected-code.ts --check` after `forge build`; without `--check` it rewrites `packages/bridge-core/src/client/expected-code.json` | < 1 s |
| Wallet's TEE pin against anvil | `bun run --cwd packages/bridge-core test -- tee-pin` after `forge build` (skips without `out/` or anvil) | 12 s |
| L1 gas snapshot | `bash contracts/bridge/evm/scripts/check-gas.sh` | 1 s |
| L1 symbolic proofs | `bash contracts/bridge/evm/scripts/check-halmos.sh` | 67 s |
| L1 invariant campaigns, reach checked | `bash contracts/bridge/evm/scripts/check-invariant.sh` | 42 s |
| L1 nightly profile (deep fuzz + invariants) | `bash contracts/bridge/evm/scripts/nightly.sh` | 3 min |
| L2 artifact parity | `bash contracts/bridge/aztec/scripts/compile.sh --check` | 76 s |
| L2 TXE suite, the hub | `bash contracts/bridge/aztec/scripts/run-txe-tests.sh` (without `--crate` it runs `token_bridge_hub` alone; CI runs every crate with a `txe` gate in `contracts/crates.json`) | 3.5 min |
| ASP registry TXE | `bash contracts/bridge/aztec/scripts/run-txe-tests.sh --crate asp_registry`, then `--crate asp_registry_probe` | 1 min 45 s · 1.5 min |
| L2 nargo tests + pinned commits | `bun scripts/ci-cd/crates.ts nargo-test && bun scripts/ci-cd/crates.ts check-pins` (keystone requires every v1 test by name) | 52 s |
| Labelled token TXE | `bash contracts/bridge/aztec/scripts/run-txe-tests.sh --crate labelled_token` | 3 min |
| Labelled token and hub gates | `bun run --cwd packages/labelled-token gates:check` | 6 s |
| Labelled token fixtures | `bun run --cwd packages/labelled-token fixtures:check` | 27 s |
| Wire-format vectors | `bun run --cwd packages/bridge-spec vectors:check`, then `vectors:mutate -- --suite ts\|sol\|nr` | < 1 s, then 3 s · 5 s · 45 s |
| Sole consumer | `bash contracts/bridge/aztec/scripts/check-sole-consumer.sh` | < 1 s |
| No class update | `bash contracts/bridge/aztec/scripts/check-no-class-update.sh` (and `--self-test`) | < 1 s |
| Policy fixtures | `bun run --cwd packages/tee-policy fixtures:check` (also part of the package's `test`) | 2 s |
| Integration (local network) | `bun run --cwd packages/bridge-core test:integration` | 10 min |
| Hub network suite | `bun run --cwd packages/bridge-core test:hub` | 2.5 min |
| Sandbox smoke (a timed one-shot of what CI's sandbox integration job checks) | `bun run --cwd packages/bridge-core sandbox:smoke` | 7.5 min |
| Labelled token, two devices | `bun run --cwd packages/labelled-token test:net` | 6.5 min |
| Labelled token proving bench | `bun run --cwd packages/labelled-token bench:prove` (real prover; run it alone on the host) | 5 min |
| ASP bot tick bench (the pool half of a tick that posts, the pool root and the snapshot body, at 1,000 and 2^18 leaves; `--leaves`, `--ticks`) | `bun run --cwd packages/asp-bot bench:tick` | 2 min |
| Local stack prerequisites | `bun run demo:prepare`, once per worktree before any integration suite: it links pp-env's pool checkout, installs the forge libraries and builds the bridge contracts, all gitignored and per worktree | 15 s once the host has built the pool (about 3.5 min cold) |
| Local stack | `bun run demo` (`--keep` holds it up) | 1 min 45 s (ready in 97 s) |
| Local stack integration | `bun run --cwd packages/local-stack test:integration` | imports 4 s · bridge 1.5 min · bot 3 min · teardown 5 min · shared-anvil 6 min · heartbeat 7 min |
| Bridge stack suite | `bun run --cwd packages/bridge-core test:integration:stack` (boots its own stack unless `PP_STACK_MANIFEST` is set; `-- deploy` runs one file in 2.5 min). It leaves out the two policy files, whose cases need the signer only the experimental stack carries: run them with `--experimental --config vitest.experimental.config.ts test/integration/stack/policy.stack.test.ts`, and the eight-label send (8 min) with `--experimental --config vitest.experimental.config.ts test/integration/stack/policy-labels.stack.test.ts` | 18 min (boot 2.5 min, cases 15 min, stop 1 min) |
| First-path smoke | `bun run demo:smoke` against a kept stack (`PP_STACK_MANIFEST`) | 30 s |
| E2E kit build | `bun run --cwd packages/e2e-kit build:test-wallet` (see its README for inputs) | 15 s |
| Enclave image (needs a Docker daemon that may run `--privileged` containers, and about 6 GB of disk) | `bash scripts/enclave/build-enclave.sh --check ~/.cache/pp/enclave-build` | 3 min |
| Pool client, unit | `bun run --cwd packages/pool-client test` and `test:node` | 10 s |
| Web server headers (preview and `serve`) | `bun run --cwd apps/web test:headers` (after `build`) | 12 s |
| Web stack-build guard | `bun run --cwd apps/web check:stack-build` | 1 min |
| Web testnet fixtures (this tree's token class, hub and token; without `--check` it rewrites them) | `bun apps/web/scripts/testnet-fixtures.ts --check` | < 1 s |
| Web testnet build (fixture file) | `PP_DEPLOYMENT=$PWD/apps/web/src/build/fixtures/testnet-own.json bun run --cwd apps/web build --mode testnet --outDir dist-testnet` | 21 s |
| Web testnet server | `PP_CIRCUITS_DIR=<the pool checkout's circuit builds> bun run --cwd apps/web test:headers -- --target src/build/fixtures/testnet-own.json` (after the testnet build and pp-env's `fetch`) | 12 s |
| Web testnet, pool1 (the operator's ASP, counted at a fake proxy) | the build and server rows with `testnet-pool1.json` and `--outDir dist-testnet-pool1` on both | 21 s · 12 s |
| Web testnet smoke | `bun run --cwd apps/web test:testnet-smoke -- --target src/build/fixtures/testnet-own.json --no-upstreams` (after the testnet build; the page reads the public testnet node and Sepolia RPC) | 5 s |
| Web e2e (local stack, both builds, Playwright) | `bun run --cwd apps/web e2e` (after `bun run demo:prepare`) | 11 min (8.5 min of tests) |
| Web e2e on the sandbox (fixture build) | `bun run --cwd packages/e2e-kit test:browser` | 5 min |
| Real-wallet tier (the wallet's pinned release, local stack, Playwright) | `bun run --cwd packages/e2e-kit test:real-wallet` or `bun run nightly real-wallet`, either after `bun run demo:prepare` | 9 min (5.9 min of tests) |
| Pool client, against a local pool | `bun run --cwd packages/pool-client test:integration:node`, `test:browser`, `test:browser:integration` (after pp-env's `fetch`) | 35 s · 45 s · 30 s |
| Sepolia fork, unit | `bun run --cwd packages/sepolia-fork test` | 4 s |
| Testnet, unit (spawns each key-reading command against a fake loopback L1) | `bun run --cwd packages/testnet test` | 24 s |
| Testnet own target on a Sepolia fork (keys generated into a scratch home) | `bun run --cwd packages/testnet rehearse fork` (after pp-env's `fetch`; Foundry 1.7.1 on `PATH`, and the pinned forge at `PP_FORGE` or `~/.cache/pp/tools/foundry-1.7.1/forge`) | 50 s |
| Testnet send path through injected faults (Sepolia fork, keyless reads) | `bun run --cwd packages/testnet rehearse send-faults` (after pp-env's `fetch`; Foundry 1.7.1 on `PATH`, and the pinned forge at `PP_FORGE` or `~/.cache/pp/tools/foundry-1.7.1/forge`) | 100 s |
| Testnet stack parts, `stack` then `canary-failures` on one local stack (anvil keys, real proofs) | `bun run --cwd packages/testnet rehearse stack canary-failures` (after `bun run demo:prepare`) | 27 min |
| Testnet operator target, pool1 (Sepolia fork; its ASP requests recorded at a stand-in) | `bun run --cwd packages/testnet rehearse pool1` (after pp-env's `fetch`; Foundry 1.7.1 on `PATH`) | 28 s |
| Testnet inputs, live (keyless reads of the pinned endpoints; forced bridge build) | `bun packages/testnet/src/cli/verify-inputs.ts <the file of the generation about to deploy>` (the pinned forge at `PP_FORGE` or `~/.cache/pp/tools/foundry-1.7.1/forge`, after pp-env's `fetch` and the L2 artifacts; a file whose token class this tree no longer builds fails its `token-class` check, and one an earlier tree made is refused as it loads) | 57 s |
| Sepolia fork, against Sepolia | `SEPOLIA_RPC_URL=<public endpoint with archive state> bun run --cwd packages/sepolia-fork test:net`, then `run` after `forge build` in `contracts/bridge/evm` (`run --prepare-only` stops before Forge) | 14 s · 5 min 15 s (the pool user's sync 4 min 15 s) |

After any change: lint, typecheck and the unit tests of the touched package. Before a PR: every row
the change can reach. CI runs the same commands in `pr-quick.yml`, `bridge-contracts.yml`,
`pool-client.yml`, `pp-env.yml`, `enclave.yml`, `local-stack.yml`, `actionlint.yml`, `web.yml` and `nightly.yml`,
except sepolia-fork's `test:net`, the testnet inputs and the web testnet smoke, which read live endpoints, and the
two benches and `sandbox:smoke`; all of these run by hand.

Quality's jobs and Web's build job never fetch the pool checkout, so a worktree that ran pp-env's
`fetch` resolves `#ppv2` where CI cannot. Before a PR whose code can reach `@pp/pp-env`, run
`bun run test:unfetched`: it runs those jobs' steps with this worktree's checkout link moved aside,
so run one at a time per worktree.

Suites too slow for `main`'s required checks go in `SUITES` in [`scripts/nightly.ts`](scripts/nightly.ts)
(`bun run nightly`), each naming the tools it needs, and in one job of its `JOBS` or `ADVISORY_JOBS`. `nightly.yml` runs it
every day on `main`, each job on a runner of its own and all at once, set up with only its suites'
tools; dispatch the workflow with a `ref` to test another branch, such as one that adds a suite, and
with `suites` (names separated by spaces) to run only those. A pull request into `oxide` runs, on its
head commit, the suites whose filter in `nightly.yml` its changes reach (every suite when a changed path
is one no PR filter names); a newer push cancels the older run. There the check `nightly-status` counts
the legs of `JOBS`, and a merge into `oxide` requires it; a scheduled or dispatched run reports the same
count as `nightly`, which nothing requires. `nightly advisory` counts the legs of `ADVISORY_JOBS`, which
neither waits for, and nothing requires it. The three advisory suites are advisory because each waits
on a real clock past 20 minutes, never because one was red. Whoever merges next into `oxide` reads the
last `nightly advisory` check first, and finds the cause of a red one before merging; `main`'s daily
run fails on them as before. A new suite needs a filter there named as the suite. A suite that passes no test fails, and so does one that passes any number but its `expected`. Every pull request's unit job
runs `bun scripts/nightly.ts --counts`, which lists each bounded suite's tests without running them
and fails at a count that differs from `expected`, naming the line to change; a bounded suite that
cannot be listed is refused when the file loads. A failed run keeps the real-wallet tier's reports
and logs as an artifact for three days. The L1 fuzz and invariant suites are
`contracts/bridge/evm/scripts/nightly.sh` at that package's `nightly` Foundry profile; local-stack's
32-minute idle case is its `test:integration:long`; the Sepolia fork suite is sepolia-fork's `run`,
against the keyless public endpoint committed in that file; testnet's fork, send-faults and pool1
rehearsals are its `rehearse fork`, `rehearse send-faults` and `rehearse pool1`, its stack
rehearsal is `rehearse stack`, `rehearse canary-failures-a` and `rehearse canary-failures-b`, each on a
stack of its own, whose steps `src/rehearse/steps.ts` and `src/rehearse/operator-steps.ts` list, its
pause rehearsal is `rehearse pause-finality` and `rehearse pause-rest`, and its tee rehearsal is
`rehearse tee`; the real-wallet tier is e2e-kit's `test:real-wallet`; the
labelled token's network suite is its `test:net`, in the two sets of files `LABELLED_TOKEN_NET_SHARDS` names. Every `*.property.test.ts` file runs there at ten
times its pull-request runs, under a drawn `FC_SEED` that its suite prints before it starts and again
when it fails; `scripts/ci-cd/nightly.test.ts` fails on a tracked one that no suite runs at that scale.

## Working in this repo

- **Noir builds take the committed artifacts away while they run.** `compile.sh`, with or without
  `--check`, and `run-txe-tests.sh`, which calls it, move each crate's `target/*.json` aside and
  rebuild it in place. Until the build ends, the artifacts that bridge-core and labelled-token import,
  and that label-paths' tests read, are missing, so a typecheck, unit or integration suite run in the
  same worktree at the same time fails. Run them one after the other, or in another worktree.

- **The linker is `isolated`** (`bunfig.toml`). A workspace resolves only what its `package.json`
  declares; an undeclared import can still resolve locally through the store's hoist fallback and
  then fail on CI's fresh runner. Declare every package a workspace imports, type-only imports
  included. Never walk `node_modules` by hand: `@nulo-sh/resolve-asset` resolves from the caller.
  [`packages/bridge-core/scripts/layout-identity.test.ts`](packages/bridge-core/scripts/layout-identity.test.ts)
  is the executable guarantee.
- **Unit tests run on Bun** (`bun --bun vitest run`). Every vitest config spreads `sharedTest` from
  [`vitest.base.ts`](vitest.base.ts); its `deps.interopDefault: false` is a stopgap for vitest 4
  mistaking Bun's ES-module namespaces for CommonJS. `bun:test` is for files that load no
  `@aztec-labs/*` package, directly or through a workspace: on a cold transpiler cache, which every CI
  runner has, it breaks `@aztec-labs/foundation` at import. `test:all`, `test:ci-gating` and the kit's
  runner set `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0` so a local run starts cold too. `test:all` runs one
  workspace at a time: each vitest pool sizes itself to the machine's cores, and two at once on a
  4-core runner push jsdom tests past their timeouts. It takes no arguments (Bun reads them as more
  script names); to filter, run one workspace's `test`.
- **Biome** lints and formats. `noExplicitAny` is an error: use `unknown` and narrow.
- **Commits** are Conventional Commits with a lower-case subject, checked by the commit-msg hook and
  in CI. The pre-commit hook runs Biome on staged files, the absolute-path guard and the complexity
  baseline; `bun install` installs the hooks.
- **Complexity budgets** are Biome errors: cognitive complexity ≤ 15, ≤ 80 non-blank lines per
  production function. [`scripts/complexity-baseline/manifest.json`](scripts/complexity-baseline/manifest.json)
  holds the accepted exceptions (none today); the list only shrinks, and only
  `bun run baseline:complexity` writes it. On a pull request CI compares it with the base branch's
  (`scripts/complexity-baseline/ratchet.ts`); moving an accepted function needs the
  `baseline:move-approved` label, except as part of a Biome upgrade that changes its score.
- **Local services are parallel-safe.** The sandbox claims its ports from the host registry
  `~/.agents/ports.md`, runs each child in its own process group, keeps data under `~/.cache/pp/`
  and tears down only what it started. Never stop a service by name. Process-group liveness and
  teardown come from `@pp/run-isolation`, not a new `process.kill` on a negative pid. A command
  stops through `killGroup` or `endGroup`, which signal its group only once it has gone: a graceful
  signal to the whole group reaches helpers it still calls, and bb.js's sync server, which Aztec
  starts in the caller's group, leaves the caller blocked for good. Elsewhere a group gets only
  SIGKILL or the probe 0; `scripts/ci-cd/group-signals.test.ts` holds this. Teardown is
  registered in hooks (`afterAll`, `onTestFinished`) or global setup, never only in a test body's
  `finally`, which vitest skips when it kills a timed-out worker.

## Branching and merging

- `main` is the only long-lived branch. Work lands through squash-merged pull requests; the PR
  title becomes the commit subject, so write it as a Conventional Commit of at most 93 characters.
  `commit-messages-status` lints "<title> (#<number>)" and the PR's own commits, never main's (a sync
  carries those), and re-runs on a title edit or a retarget. It fails on a base change, GitHub's own
  after a lower stacked pull request merges included, and after it while a pull-request run on the
  head predates the change, until a new commit: merge the new base and push, or push an empty commit
  when the branch already holds it.
- A required check belongs to a commit, not to a pull request. Before a merge, no other pull
  request, open or closed, may have run its checks on the same head commit with another base; if
  one has, close it and push a new commit.
- Pull-request workflows other than `nightly.yml` have no `branches:` filter, so CI runs whatever
  the base: `main`, an integration branch or a lower PR in a stack. All but `commit-messages.yml`
  also run on every push to `main`, keyed by commit so that run and a pull request's never cancel
  each other.
  `scripts/ci-cd/behavior-gating.test.ts` pins both.
- Each job starts on the files it reads. A heavy gate leaves out workspace unit test files, since the
  unit job runs them on every pull request; a unit file a job runs itself, by name or by config, has a
  filter of its own. The guard test holds each job to what it loads and to what its runners collect
  (vitest configs and CLI filters, Playwright, Forge, the trees a script walks), so a new runner or a
  script that starts one is declared there. A changed path that no PR filter names starts every gate
  (`.github/known-paths.yml`); the guard asks for each new pattern there too. A command, glob, flag or
  config form the guard does not read fails it by name.
- The guard does not follow a load built at run time: a spawn, `import(x)`, a computed `new URL`, a
  directory a path is joined onto. The guard pins how many sit in the files PR gates read, per
  workspace: a net change in a workspace's count fails it, so check each new load's target and its
  gate before the count moves.
  A file reached only that way can still be missed by a pull request's gates, and by the push to
  `main` that merges it, which runs the same filters. The miss shows on the next run of that gate:
  a later pull request that starts it, a manual dispatch (which runs every gate), or, for a nightly
  suite, the night's run of every suite.
- The required checks are what each branch's protection on GitHub lists, and that list is the
  record: `gh api 'repos/{owner}/{repo}/branches/<branch>/protection' --jq
  '[.required_status_checks.checks[].context]'` prints it. On 2026-12-21 `main` required
  `quality-status`, `bridge-contracts-status`, `actionlint-status`, `pp-env-status`,
  `local-stack-status`, `commit-messages-status`, `pool-client-status` and `web-status`, and `oxide`
  those and `enclave-status`. Each is an exact-state aggregator's check but `commit-messages-status`,
  which one job produces directly. Since 2026-12-22 both branches also require signed commits:
  `gh api 'repos/{owner}/{repo}/branches/<branch>/protection/required_signatures' --jq .enabled`
  prints `true`. `oxide` also requires `nightly-status`, the slow suites' check on a
  pull request (`.github/workflows/nightly.yml`), which counts its legs through the API, not `needs`.
  It starts when a pull request into `oxide` is opened, reopened, pushed or marked ready for review,
  and on nothing else. After a retarget (GitHub's own when a lower stacked pull request merges
  included), merge the new base and push, or push an empty commit when the branch already holds it.
  After a push by a workflow's token, push again, close and reopen it, or mark a draft ready for
  review; after a head commit that carries `[skip ci]`, push a commit without it. Otherwise
  `nightly-status` never reports and the merge waits; a merge conflict also keeps it from starting.
  If a cancelled run leaves `nightly-status` red or cancelled, re-run it or start another: a push,
  a reopen, or a draft marked ready for review. The check waits for the plan and the blocking legs
  alone, so it can report before the advisory legs end, and right after the plan when the pull
  request reaches only advisory suites; once it has reported, cancelling the run leaves it as it
  was.
  A head that lacks a suite `oxide` has since added fails it at the plan when that suite's filter
  reaches its changes: merge `oxide` in, since a re-run tests the same head. If its changes also
  reach a path no filter names, it plans every suite the head knows instead, and can pass without
  the new one. `nightly advisory` stays out of the required set.
- Renaming an aggregator blocks every merge until the protection follows it. Record the old → new
  pair in `RENAMES` (`scripts/ci-cd/required-checks.ts`), run
  `scripts/ci-cd/required-checks.sh print --branch main --json > <file>` and review it, then
  `scripts/ci-cd/required-checks.sh --apply --branch main --expect <file>` right before the merge.
  `scripts/ci-cd/behavior-gating.test.ts` pins each workflow's aggregator name.
- A red check is a flake to re-run or a break to fix. It is never made advisory, skipped, or removed
  from the required set to get a merge through.

## Architecture walkthrough

An architecture walkthrough of the bridge is kept outside this repository. When a pull request
changes what it describes, add a line "Architecture walkthrough: <what changed>" to the PR body.
That covers contract behavior, the bridge flow, a known limit, a trust assumption, a deployed
address and a new generation.

## Dependency policy

- **7-day minimum release age** (`bunfig.toml`). A CVE fix newer than the gate goes in through a
  temporary `minimumReleaseAgeExcludes` entry that leaves in the same PR. The Nulo wallet's
  `@nulo-sh/*` packages are standing exemptions; no other name becomes one without the owner's
  decision. Details: [`SECURITY.md`](SECURITY.md).
- **The Aztec line is exact-pinned and bumped by hand** ([`UPDATE.md`](UPDATE.md)).
- **A dependency two workspaces share lives in a root catalog** (top-level, beside an array
  `workspaces`), and each workspace names it `catalog:`. The named `pool` catalog holds what must
  match the pool SDK checkout (its viem), for `catalog:pool`. The Aztec packages stay exact in each
  manifest.
  `scripts/ci-cd/aztec-line.test.ts` holds both rules.
- **The Aztec line's zod range predates GHSA-mrhx-c7xc-m3w5's fix**, so the root overrides zod to the
  catalog's version under each `@aztec-labs/*` package that declares it. Delete those overrides at the
  bump whose Aztec zod ranges all admit the catalog's version; `scripts/ci-cd/aztec-zod.test.ts` fails
  until you do, and also on a new declaring package or a value that drifts from the catalog.
- **Advisory overrides** lift a vulnerable package past the exact version its parent pins
  (systeminformation under `@opentelemetry/host-metrics`, underscore under `jsonpath`).
  `scripts/ci-cd/advisory-overrides.test.ts` lists each with the version that fixes it, and fails
  once the parent pins that version or declares anything but an exact pin: delete the override then,
  or re-check it.
- `bun audit` runs in CI as an advisory step. No Renovate: dependency bumps are manual PRs.

## Security

Treat every change as attack surface. A content hash, a secret derivation, a salt or an authwit
scope is protocol, and a change to one is reviewed as such. No key is needed to develop here: local
runs sign with anvil's well-known keys. Never commit a key, a `.env` with values or an absolute
local path. Security reports go through GitHub's private advisories ([`SECURITY.md`](SECURITY.md)).

Every viem client built outside tests passes `ccipRead: false` in the object literal it is built from,
so no RPC endpoint or contract can make it fetch a URL (EIP-3668). A test file is one by name
(`.test.ts`, `.test.tsx`, `.spec.ts`, `.pw.ts`); helpers and setup under `test/` or `e2e/` count.
`createTestClient` cannot take the flag, so the files that build one are listed; viem's other client
factories are refused. [`scripts/ci-cd/ccip-read.test.ts`](scripts/ci-cd/ccip-read.test.ts)
holds this.

## Code comments

Say what the code cannot: invariants, constraints, non-obvious reasons, external quirks. Never
narrate what a line does, and never cite a plan, phase, PR or review; git history carries
provenance. Public APIs get a TSDoc contract (parameters, invariants, failure modes) without filler.
