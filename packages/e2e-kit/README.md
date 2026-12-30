# @pp/e2e-kit

The Playwright kit the web app in `apps/web` is driven with: a real Chromium against a real local
network, with a wallet that is not a product wallet. It holds an `@aztec-labs/wallets` embedded
wallet behind `@aztec-labs/wallet-sdk`'s iframe handler (`test-wallet/`) and an injected EIP-1193 L1
wallet answered from Node (`fixtures/l1-wallet.ts`). The specs live in `apps/web/e2e`;
`bun run --cwd apps/web e2e` runs this kit.

```bash
bun run --cwd packages/e2e-kit test:browser                    # everything, one sandbox
PP_E2E_MODE=stack bun run --cwd packages/e2e-kit test:browser  # everything, one local stack
bun run --cwd packages/e2e-kit test:browser -- --shard=1/2     # a shard (each boots its own network)
bun run --cwd packages/e2e-kit test:browser reap               # stop networks this checkout left behind
```

`scripts/e2e/agent.sh` is the whole run:

1. Claim three ports from `~/.agents/ports.md`: the app and one wallet origin per profile.
2. Boot the network. `sandbox` mode (the default): `sandbox:up` from `packages/bridge-core`
   (anvil, `aztec start --local-network`, a bridge generation). `stack` mode: `scripts/e2e/stack.ts
   up`, which starts `@pp/local-stack`'s CLI (`demo --keep`) as its own process group and waits for
   its manifest.
3. `build:test-wallet` with the run's node and app origin baked in.
4. The app's `build:local` with the wallet URLs and either the sandbox artifacts (the fixture world)
   or the stack's `PP_STACK_MANIFEST`, then a check that both bundles name the node, then
   Playwright with one server per build: `vite preview` for a fixture build, the app's own `serve`
   for a stack build.
5. Reap. A run whose tests passed still exits 1 when a stop or a port release fails.

State lives under `.e2e-state/<run>/` (gitignored), or `PP_E2E_STATE_DIR` when set: ports, the
network's artifacts, both builds, logs, traces. `PP_E2E_KEEP=1` keeps the network and prints the line that reattaches to it
(`PP_E2E_ATTACH=<state dir>`, with `PP_E2E_REBUILD=1` to rebuild); a network whose boot failed or was interrupted is never kept.

## Stack mode

`bun run --cwd apps/web e2e` runs this mode; it needs what `bun run demo` needs (`bun run
demo:prepare` once per worktree, Foundry 1.7.1 or `FORGE` pointing at it). `stack.ts up` writes
`<state>/stack.json` (the CLI's process group, the manifest path, the circuits directory the CLI
printed, the anvil indices of the stack's seeded pool user and bridge sender; never a key) and
`<state>/wallet/handle.json`, the node, chain and rollup version the test wallet builds from, with the L1 RPC
and the enclave pin it checks before it seals anything, the manifest fields a validity request's link derives from
(`link`) and whether the generation names a policy signer (`policy`). The
app's own server gets that circuits directory as `PP_CIRCUITS_DIR`, and `up` fails at a ready line
the circuits line did not precede. From the spawn on, `<state>/stack.pid` records the
group and its leader's start time. `stack.ts down` stops that group (SIGTERM to the CLI that leads
it, the rest once it has gone) only while its leader still has that start time and runs the CLI or has
exited and awaits reaping, or, once that leader has been reaped, while a member of the group still runs
(a member holding the number keeps the kernel from handing it out again), and waits up to three minutes before SIGKILL, and as long again after it for the group to go: the CLI tears
down every group it started itself, which SIGKILL would orphan. A live group led by anything else
is left alone, and so is its record. Once the stack is ready, `up` writes `<state>/stack-owned.json`:
every port claimed by a registry owner on one of the ports the handle and manifest name, with its
listeners then. Once the group is gone, `down` fails if the CLI logged a failed teardown, or if any
of those ports still keeps a listener of the stack's or a row of its owners after 45 s (a service's
watcher ends its group and releases its rows after the CLI dies); it also fails on a `stack.pid` it
cannot resolve to this state's group, and signals nothing then. `stack.pid` stays until the check
passes, holding `gone` once the group is, so a later `down` checks the ports again without
resolving a pid; the CLI's report fails only the first. `reap` runs `down` for every stack state under `.e2e-state/`
and under `PP_E2E_STATE_DIR`, and exits 1 if any stop, check or release failed; a state's ports go
back to the registry only once its `stack.pid` is gone. `reap` takes every recorded stack in the
checkout, a live run's included, so run it only when no run of this checkout is active.

On the stack, `Network.l1(0)` is the seeded pool user and `l1(1)` its sender, the stack runs its own
block heartbeat, and actors are sponsor-deployed through bridge-core's `connectL2` and
`createActor`. A spec reads `run.mode` to skip what one mode cannot show.

## Layout

| Path | Role |
|---|---|
| `playwright.config.ts` | Chromium, `workers: 1`, the app and wallet servers, traces on failure; specs come from `apps/web/e2e` or `PP_E2E_SPECS` |
| `env.ts` | the run's coordinates from the `PP_*` variables the runner sets, its mode, and the stack run record |
| `global-setup.ts` | the handle or the stack manifest names chain 31337 |
| `fixtures/test.ts` | the `test` every spec uses: network access, an actor pool per file, a fresh actor per test, the L1 shim, the egress fence, the parked wallet panel |
| `fixtures/network.ts` | the run's network for either mode: `newActor()`, the L1 account by index, the sandbox's block nudge |
| `fixtures/sandbox.ts` | the sandbox's Node side: `openSandbox` on the handle, `newActor()` (sponsor-deployed, with its own flow context) |
| `fixtures/l1-wallet.ts` | `window.ethereum` → `exposeFunction` → viem over anvil: `setChainId`, `setAccount`, `rejectNext`, `holdNext(kind, { to })`, per-method `calls` |
| `fixtures/egress.ts` | aborts every non-loopback request; the record must be empty at teardown |
| `fixtures/wallet-panel.ts` | parks the SDK's floating session panel in a corner so it covers no test id |
| `fixtures/build-artifacts/handle.json` | placeholder handle for the build-only CI job; names no live network and holds no key |
| `test-wallet/` | the wallet page: `profile.ts`, `wallet.ts` (embedded wallet, grant, wallet-specific RPCs), `main.ts` (the handler and the control hook `window.__ppTestWallet`), its own `vite.config.mts`, which bakes in the handle as `identity.ts` checks it |
| `shard-reporter.ts` | under `--shard`, deals whole spec files by recorded duration instead of test count, through the repository's shared `scripts/shard-plan.ts` |
| `shard-durations.json`, `scripts/e2e/shard-plan.ts` | the record the reporter reads (from green browser-suite run 46309137207) and the log reader that writes it; re-record it from a green run with `gh run view <run-id> --log \| bun scripts/e2e/record-shard-durations.ts` |
| `scripts/e2e/resolve-ports.ts` | claims and releases the run's ports in the host registry |
| `scripts/e2e/stack.ts` | stack mode's `up` and `down` for the local stack's CLI process group |

## Accounts

Actors are created in Node before the browser opens, `cells + 2` per file, capped at 16 per grant.
A context init script sets `window.__ppTestWalletSeeds` on the wallet origins only, so the app page
never sees a seed. The wallet imports every seed before it answers `requestCapabilities`. A test
takes the next unused actor, a retry takes a spare, and no actor is reused.

## Profiles

- `plain`: a stock wallet-sdk wallet. Wallet-specific RPCs answer `Unknown wallet method`.
- `full`: loads `@nulo-sh/wallet-sdk-schema-patch` and answers `registerToken` and
  `isTokenRegistered`, then registers `@pp/bridge-core/wallet-schema` and answers `sealSpendRequest` and
  `sendSealedSpend`, building and sealing a ragequit or a screened spend itself: `transfer_private`,
  `transfer_private_labels`, or `exit_private` or `exit_private_pair`, through `@pp/bridge-core/transfer-payload`'s `screenedSpendCalls`. A screened
  spend's ASP record it checks under its own link's trust, before consent at the tip and again at the
  simulation's anchor. The notes it spends come from the PXE's
  debug note read (`test-wallet/debug-notes.ts`), which is test-only, and no production wallet implements
  the method. The account may be one it got from its secret alone, on a device that held nothing of it:
  `apps/web/e2e/experimental/ragequit-s1.spec.ts` leaves that way. It seals the request with the spend's
  `nhkM`, padded to its bucket (`padValidityRequest`, `@pp/tee-seal`), and only an account imported with
  `dedicated` keeps an `nhkM`, in memory only. It never seals a request the page drafted, and keeps the
  key that opens the enclave's answer. It answers a page's `simulateTx` only for the preflight's payload
  and no `profileTx` (`test-wallet/page-calls.ts`). It is the reference for
  [`packages/bridge-core/WALLET.md`](../bridge-core/WALLET.md), which says where it departs from a real wallet.

On a generation whose manifest names a policy signer (`policy`), every `sendTx` runs a send-time check
(`test-wallet/spend-sends.ts`): sends hold one slot in turn, with a 10-minute deadline. A hub `ragequit`,
`exit_private` or `exit_private_pair`, or a token `transfer_private` or `transfer_private_labels`, is never
sent through `sendTx`: it goes out only through `sendSealedSpend`, as the payload a kept `sealSpendRequest`
entry was built as, with the S1 the enclave's answer carries for it, once, and only when its proof spends
that request's notes and enqueues exactly its kind's hub and token calls (a ragequit its
ticket, an exit its ticket and the token's checked burn, a transfer none); the entry must still be live and
sealed to the latest enclave key when the transaction goes to the node. `exit_public` is refused, and so is
every other token call that spends a private note: the token's top-level calls are an explicit list
(`test-wallet/hub-calls.ts`), and an unshield's public step is refused in the proof. Not covered: a hub or
token call made from another contract's code. For it the check reads only the proven transaction: the
public calls it enqueues to the hub and the token, and its private logs under the token's tag. It is
refused for such a public call it cannot decode, the public exit, an unshield's public step, or a
ragequit's or an exit's public call or logs that may publish a spend's S1, unless they are the send's own.
A call made from another contract's public code shows in neither: such code can burn a public balance the
contract holds through `exit_public`, with no S1, including one the holder moved to it with `transfer_public`.
A private transfer made from another contract's private code is sent when no such log is published
alongside. A refused send fails with one of `SPEND_SEND_MESSAGES` (`@pp/bridge-core/wallet-schema`) and
nothing else.

A proof is held to its S1 by the request builder's rules, and a screened builder admits nullifiers and note
hashes beyond the request's (`spendsAmong`, `outputsHeldOnce`). A stock PXE picks a label's notes largest
first until the amount is covered, so its proof spends either the notes the simulation spent or a set that
misses one of them, which the check refuses. A wallet whose prover picks notes another way should require
the proof's note nullifiers and outputs to equal the request's.

Each profile is served on its own loopback origin from the same build. The SDK's discovery probe
tells wallet frames apart by origin alone, so same-origin profiles answer each other's probe.

The wallet accepts only the app id `pp` and the sandbox's chain. Only the app origin may frame it
(CSP `frame-ancestors` and the handler's `allowedOrigins`).

## Control hook

`window.__ppTestWallet` on the wallet origin: `addAccount` (`dedicated` for the bridge), `calls`, `submitted`,
`failNext`, `holdNext` (park until `release`), `swallowNext` (run, never answer), `dropNextSubmission` (record
the transaction at the node hand-off, never forward it), `declineNextGrant`, `denyNextConsent`, `consents`,
`sealSpendRequest`, `sendSealedSpend`, `sendAgain` (the last send again, as the page asked it) and `utility` (a utility call with no scopes, outside `calls`, so a spec reads what the PXE
holds without syncing). The seal reaches the wallet through the `getWallet` the SDK's handler holds
(`endpoint.ts`), so it runs the method an app's call runs.

## Blocks come on demand

The local network builds a block only when a transaction arrives, so a claim driven from the UI
would wait forever on an L1→L2 message. On the sandbox the `test` fixture keeps a heartbeat for the
worker's life, the same nudge the integration harness uses; the local stack keeps its own. This is
the one place the suite differs from a real network.

`PP_E2E_EXPERIMENTAL=1` (`PP_E2E_EXPERIMENTAL=1 bun run --cwd apps/web e2e`) boots the experimental
generation instead (`stack.ts up <state> --page-origin <app origin>`), whose enclave signer's front
admits the run's app origin alone, and runs the specs under `apps/web/e2e/experimental`, which no
other run lists.

## CI

`pr-quick.yml` builds the test wallet against `fixtures/build-artifacts` on every change the kit can
see. `web.yml` runs the browser suite in stack mode on every change the app or the kit can see, in two
shards balanced by `shard-durations.json`, each with its own local stack; shard 1 also runs the testnet
server checks. Beside them, a job of its own runs the experimental specs on the experimental generation.

## Real wallet

`bun run --cwd packages/e2e-kit test:real-wallet [-- <playwright args>]` runs
`apps/web/e2e/real-wallet.pw.ts` against the pinned public release of the wallet, approving in its
own windows. `real-wallet/run.ts` gives the run a fresh state directory (a `mkdtemp` child of
`PP_E2E_STATE_DIR`, else of `.e2e-state/`), runs `agent.sh` on the local stack (`PP_E2E_MODE=stack`,
so `bun run demo:prepare` first) with `PP_E2E_WALLET=real`, then fails if a listener, a port row, a
browser process or the `real-wallet/` directory of the run survives. Playwright's output ends with
`real-wallet: 8/8 passed as expected`, or `real-wallet: N passed, expected 8` when the count differs,
which `bun run nightly real-wallet` (the suite in `scripts/nightly.ts`) requires at 8/8: boot, connects,
claims, ragequits, withdraws, pays the other
account, shields into a public note that no Send takes and unshields it back, and a bridge of four
notes claimed with one approval. The Aztec side is the
wallet, approved in its own windows; the Ethereum side is the kit's injected wallet, signing as the
stack's seeded accounts.

- **Local wallet build.** `PP_REAL_WALLET_EXTENSION_DIR=<dir>` runs the unpacked wallet build in
  `<dir>` (its `manifest.json` at the root) in place of the pinned release. For local runs only: the
  build is neither hashed nor attested, and a run with `CI` set refuses the variable. The `requests`
  test needs a wallet that answers `getPrivateEvents` with decoded events, which the pinned 1.3.0 does
  not, so it runs only with this variable set and is skipped otherwise; a skip never counts toward
  the total.
- **Pins.** `real-wallet/wallet-pin.json` (zip URL, size, sha256, provenance) and
  `real-wallet/crs-pin.json` (the proving points' compressed ranges and the decompressed G1). Bump
  the wallet with `bun real-wallet/pin-wallet.ts <tag>`, which needs `gh`, refuses a prerelease or a
  release under seven days old, and checks the build attestation against the tag's commit.
  Re-measure the points with `bun real-wallet/crs.ts --pin` when bb.js changes.
- **Fence.** Chromium's proxy is a recorder that refuses everything; only the run's own
  `127.0.0.1` ports bypass it. The proxy and resolver rules are in force from process start. The
  canaries are the fixture's first action on each launch, before it drives the app page or any
  wallet page; they check the fence, they do not establish it: a remote host and an unowned
  loopback port both reach the recorder, that port's listener sees nothing, an owned probe answers.
  Every refused host must be listed in `real-wallet/declared-refusals.json`, and listed hosts stay
  refused; any other host fails the test that tried it. A new profile starts on Mainnet, so the
  wallet's first requests go to the Mainnet node and its relay, which the fence refuses. The
  wallet's local Presto prover ports, `127.0.0.1:59833` and `:59834`, are refused too: a proving
  service on a shared host must never take over the wallet's proving, and the refusal is what makes
  the run prove in WASM. The claim asserts the wallet tried one of them and reached only the recorder.
- **Proving points.** Node downloads the exact pinned ranges from the Aztec CDN, checks them,
  decompresses G1 with bb.js's WASM backend and checks the result. A launch of its own writes them
  into the wallet's IndexedDB; the test launch reads them back at their pinned hashes before onboarding.
- **Secrets.** The wallet's password is random per run and never written; its recovery phrase is
  the wallet's own, made per run. A trace of a wallet window may show either. Both are worthless
  outside the run, and the profile is deleted at teardown.

Known limits:

- Chromium's sandbox needs unprivileged user namespaces. Where AppArmor restricts them (Ubuntu
  23.10 and later with `kernel.apparmor_restrict_unprivileged_userns=1`, as on the agents' Linux
  host) the suite runs without it, after the canaries pass; no host setting is changed to get it.
- A Playwright worker killed with SIGKILL can leave Chromium running: a persistent context exposes
  no pid. `run.ts` reports it; nothing kills by name.

## Rules

- Selectors are `data-testid` only, narrowed by `data-*` attributes on the same element where an id
  repeats.
- Every test states its expected payer and its balance or note postconditions, read from the chain
  through the harness; the UI's text is never the authority.
- Nothing here boots a network or picks a port by hand; the runner owns both. Two runs on one
  machine are two networks on two port sets.
