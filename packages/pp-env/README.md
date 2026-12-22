# @pp/pp-env

Privacy Pools v2 on a local anvil, for tests and local development. It fetches the pool at a pinned upstream commit, deploys it with the upstream Forge script, runs the upstream mock ASP, and gives typed helpers that prove and submit a spend bound to a processor contract.

The pool's code is fetched and verified, never vendored. Only anvil's well-known test keys are used.

## Use

```sh
bun run --cwd packages/pp-env fetch   # once, networked: fetch, verify, build (about 3.5 min cold)
bun run --cwd packages/pp-env up      # a local env; prints its addresses as JSON
```

```ts
import { startPoolEnv, USER_INDEX } from "@pp/pp-env"

const env = await startPoolEnv()                 // or { rpcUrl } to attach to a loopback anvil
const user = await env.createUser({ accountIndex: USER_INDEX })
const stub = await env.deployStub()
// deposit, approve the label with env.asp.approveLabel, sync, then:
const spend = await user.prepareSpend({ processor: stub, data: "0x", asset: env.asset, amountOut: 70n })
await env.submitViaStub(stub, spend, 12)
await env.stop()
```

`startPoolEnv({ autoApprove: true })`, which `bun run demo` passes, approves every deposit of the pool's asset as it lands, with no bound, so no `approveLabel` call is needed. Its roots post from a key of its own on the mnemonic's second account path, one per deployer index, funded and granted the postman role at start, so they never race the deployer's sends, or another env's on a shared anvil, for a nonce, and `env.asp.approveLabel` still works beside it. This env's own client runs the pool checkout's SDK, without the patch `@pp/pool-client` carries, so a note it has already synced as pending stays pending after its approval, since the mock ASP's event snapshot names no deposit: wait for the approval before the user's first sync after the deposit.

`@pp/pp-env/client` holds the user-side helpers alone (key derivation from a wallet signature, the SDK wiring for registration, deposits and note discovery), with no dependency on the environment. Spends are proved and checked by `@pp/pool-client`. `ClientConfig.circuitBundle` names one of pool-client's pinned bundles (default `ceremony`); deposits read their circuit files through pool-client too, hashed against that bundle.

`@pp/pp-env/fork` serves a fork of a live chain that the caller owns. `attachForkPoolEnv` refuses any node but an anvil on 127.0.0.1 (not `localhost` or `[::1]`), on a port registered to the caller's `runId`, reporting the exact `clientVersion` and chain the caller names. It then starts a mock ASP that publishes as the registry's real postman through anvil impersonation, and returns a `ClientConfig` for `createPoolUser`. It starts no anvil and holds no key. Its `stop()` closes the ASP and releases only the `<runId>:pool` port row.

`@pp/pp-env/sepolia` deploys and serves a pool on chain 11155111, and refuses every other chain id, whether passed or served. It takes keys as values and holds no other key.

`@pp/pp-env/sepolia` evaluates the fetched SDKs as it loads, so a process holding a key loads it only once `verifiedCheckout()` (`@pp/pp-env/verified-checkout`, which loads no fetched code) has checked the checkout against its fetch. `deployPoolOn` is also at `@pp/pp-env/sepolia/deploy`, which loads none and makes that check itself. Under the test preload `@pp/pp-env/no-fetched-code`, no fetched code loads in that process and the check always refuses, so a test can tell which the process did first; a worker or child it starts runs without the preload.

- `deployPoolOn` runs the same `DeployE2ELocal` forge path as the local env, without cheat codes, so the canonical Poseidon libraries must already hold their published code. The pool is built first with no key in forge's environment, and must not recompile; the caller's `checkBuild` then compares the artifacts with its pins, and only after it returns does the key reach forge's script. The caller names a forge (`forge`); its bytes must hash to the pin (`@pp/pp-env/toolchain`), and only a private copy of them runs. Before any read, the fetched checkout must still match its fetch (`verifyFetched`): forge runs the deploy script, which no creation-code pin covers, with the key. `scrub`, when given, is applied to forge's script log once the script's process group is gone, on SIGINT and SIGTERM too; a run killed outright leaves the log as forge wrote it. It then grants `postman` the postman role, deploys, enables and mints the test token, and runs `verifyPoolCode`. Its script takes each gas limit from the node's estimate (`--skip-simulation`), not forge's own replay, which prices the pool's `prague` and underprices Sepolia's later fork. The script talks to the chain through a loopback send relay (`src/send-relay.ts`, started by `src/env/relayed-script.ts`) that listens only while it runs: forge 1.7.1 under `--skip-simulation` re-sends a failed send without its gas limit, so the relay owns every re-send. On Sepolia the caller passes explicit fee caps, which reach forge as `--with-gas-price` and `--priority-gas-price`; forge's process group is ended after 10 minutes without a new receipt, and nothing restarts or resumes it.
- `verifyPoolCode` compares the runtime code with the fetched build, at one block, for every proxy and its implementation, the relay, the access router, all 27 verifiers and every linked library, and the test token with pp-env's build. Immutables are masked in that comparison, then each is read through its getter and must hold the access router, vault or entrypoint passed in, the canonical ERC-5564 announcer, or the implementation's own address. Each transact route must call its verifier's own `verifyProof` selector. By default the test token is compared like every other contract, in `deployPoolOn`'s check too. `legacyTestToken` exists for a token deployed before the fixture build was reproducible, and `@pp/testnet`'s `verify-deployment` passes it only for the own target: the token's solc metadata must then still parse at the build's bytes, but the 32-byte digest of its content hash is not compared. Every other byte is, the multihash header and the rest of the metadata included.
- `startMockAsp` approves only the deposits of `owners`, a non-empty list (an empty topic filter would match every depositor). It decrypts each deposit's ASP ciphertext and accepts the label only if it rebuilds the commitment the vault inserted, one deposit per transaction, then posts the set's root. It serves `GET` read routes only (root, leaves, public key, event snapshot); `/admin/*` answers 404. Its X25519 key derives from the postman key, so a restart rebuilds the same set from the chain without stored state. It is Bun only.
- With `anyDepositor`, it reads every deposit of `anyDepositor.asset` and approves the owners' (zero or more) whatever their value, and anyone else's within three bounds on non-owner deposits, approved and queued alike: a note value of at most `maxValue`, at most `labelCap` labels, and at most `valueCap` in total. A deposit past a bound is left out from its log alone, with no receipt read, and a smaller later one can still fit. Each decision depends only on earlier deposits, so the set is a pure function of the chain and these settings, in chain order. Once the label cap is reached it reads only the owners' deposits. A root post attempt waits until `postWindowMs` has passed since the last attempt, failed or not; a post the postman cannot pay logs one `post_unpaid <postman>` line per attempt. One refused at its gas estimate never reaches the send path and is posted afresh; one the send endpoint refuses holds its nonce and is stranded, so it gets one receipt wait (10 minutes) with no attempt, and after a top-up it goes out at the next attempt. `scanned()` advances only when nothing is queued. A post whose receipt wait fails is stranded, and so is one whose send ended unadmitted after any attempt got an answer other than a refusal (it may be out), or that an endpoint took though the send log refused its answer, which is first waited for as an admitted post is; a send every attempt of which was refused is not, and the next attempt posts afresh at that nonce. The next attempts settle it before anything else is posted, rather than queue a post behind it: once its nonce is mined, its set is served if the registry holds its root; after a failed wait it is waited for again; after one that ran out of time (10 minutes) it is sent again at its nonce, the same call strictly outbidding every fee that may be out there but that of a repricing answered final or whose answer the send log refused (1.25 times plus 1 wei, or the fresh price when higher, under the 1 gwei cap). A repricing that fails before it can be out raises nothing, and neither does one answered final or whose answer the send log refused, though it may still land: its hash is kept, once, so a post it lands is named, and the next repricing may bid under it, which only delays the post. When outbidding would pass the cap, the transaction holding the nonce is sent again, past any final answer it got before, and waited for, and the log names the nonce and every hash sent there. A post logs the hash that landed, and a stranded post whose nonce was mined without the registry holding its root is logged as dropped. Its set is served once it lands, and a grown set goes in a later attempt. A post stranded by an earlier process is not repriced: a restarted ASP's next post queues behind it. To clear one, stop the ASP, send a replacement from the postman key at the stranded nonce (the same call, both fees at least 1.25 times the stranded ones), and start the ASP again once it lands; its first tick re-reads the registry's root and posts only if the set still differs.
- `planMockAsp` takes the same options with `previous`, the running mock ASP's loopback URL, in place of the port: it scans to the head for the set a restart would post first, posts nothing and binds no port, and refuses unless the running ASP serves the same public key, its leaves rebuild the registry's latest root, and every one of them is in the new set. It returns the counts and the new root.
- `sepoliaPoolUser` builds a pool user from an L1 key, with the checkout's circuits, so a caller on another viem copy passes only plain data.
- Every L1 send on Sepolia follows one set of rules, `@pp/pp-env/send-path`: `eth_sendRawTransaction` goes to the send endpoint (`sendRpcUrl`) and every other call to the read endpoint, both with redirects refused. The envelope is decoded first: a type other than 0, 1 or 2, another chain, an address the caller did not name, or a second transaction at a nonce this path already sent is refused before it leaves, the last naming the send it waits on. The one exception is a repricing the caller released with `reprice(hash)`, where `hash` holds the nonce: one transaction making the same call (to, data and value) at a strictly higher max fee and tip may go out, and holds the nonce once admitted, when the replaced transaction's watch ends. Only the received bytes go out. Success is an allow-list: the endpoint answered the hash computed here, or exactly "already known" or "transaction already imported" in any case, or a lookup answered HTTP 200 with that hash. A refusal (HTTP 429, a connection refused, or a limit among the errors alloy-json-rpc 2.0.1's `is_retry_err` repeats, rule for rule, that being the alloy forge 1.7.1 carries: rate, credits or concurrent requests) or an ambiguous answer (a timeout, a reset, any other HTTP 5xx, the other errors alloy repeats, "upstream error", "too busy" and "header not found", which a gateway may give after it forwarded the bytes, or an unreadable body) sends the same bytes again inside one 35 s budget, under forge's 45 s request timeout, the last attempt just before it ends. "nonce too low" and "replacement (transaction) underpriced" count as admitted only when a lookup finds the hash, and otherwise stop with the hash and nonce; so does a budget that ends with neither endpoint knowing it. Each such end says whether any attempt got an answer other than a refusal and so may be out; a budget or a stop that ends with none frees its nonce for another transaction. `resend(hash)` sends the bytes that hold a nonce again. Every other answer, however worded, is admitted when a lookup finds the hash and otherwise passes through as the endpoint gave it; the same bytes sent again get that answer without leaving, and bytes sent while a send of them is under way join it. A message that is not a string is read as no words: only its code counts. An admitted hash the read endpoint does not show within 30 s is pushed again, until an answer other than an admission or a refusal. Each attempt is a line in the caller's send log, with its hash and nonce, before its bytes can leave, and its answer is another after, so the log holds every send that could have reached an endpoint; an attempt the log does not take is never sent, and a log that refuses an entry ends the send as `journal` with its error as `cause`: a send an endpoint took already counts as sent, and one no attempt of which may have left frees its nonce (`journalTo`, from the Node-only `@pp/pp-env/send-log`, so the send path's own entry needs no Node types; long hex cut to its length). Every wallet `@pp/pp-env/sepolia` builds is routed this way, and prices a send that names no fees with `@pp/pp-env/l1-fees`: a tip from the last 20 blocks (the median of each block's 25th-percentile tip, between 1,000,000 wei and 9 gwei) rather than the endpoint's suggestion, 2 wei on Sepolia, and a max fee of twice the next base fee plus that tip, and a send whose max fee would pass the cap (1 gwei unless the caller names its own) is refused before it is signed, rather than signed with its headroom or tip cut short. The pool deploy's sends after forge's lift the cap alone and keep that tip. A caller that clamps at its cap instead (the guardian's pause) prices from the next base fee the latest block implies (EIP-1559's rule over its base fee, gas used and gas limit) at the 1,000,000-wei tip when the fee history fails. `l1Quote` returns the fees with the next base fee they were priced against, so a caller can check what it signs against a fresh reading. `sendThrough` wraps any viem transport, so a caller on another viem copy routes its own; it also never answers a sender's latest or pending count below one past its last admitted send, and answers `eth_fillTransaction` as not found, so viem takes its nonce from that count rather than from the endpoint's fill.
- The send relay puts those rules in front of a client that cannot wrap its transport, from a loopback port claimed in the host registry, with a 4 MiB body cap and a 60 s idle timeout, so a request it holds for its budget keeps its connection. It also keeps the read side from looking older than what it served: a sender's latest or pending nonce is never answered below one past its last transaction with a served receipt (one naming that hash and a hex block number), an `eth_estimateGas` error within 30 s of such a receipt is asked again and answered as it came if it persists, and a null receipt of a transaction it sent is asked again, since forge gives up on a receipt that reads null three times in a row once it has seen the transaction in a block. A read that is refused or answered ambiguously is asked again inside the request's budget. Whatever the relay gives up on answers -32000 with the endpoint's words in `data`, which neither alloy's nor viem's retries repeat. It can share a caller's send path, as `deployPoolOn` does for the wallet that sends after forge, and closes only a path it made; stopping ends the sends and watches it started before it awaits anything, so none forwards during its port's release. Forge is spawned directly, so it alone holds its key, in a process group of its own that is ended on SIGINT, SIGTERM or the no-receipt deadline; a command killed outright takes the relay with it, and forge, left with nothing to reach, ends by itself.

How `prepareSpend` refuses:

- With no active note of the asset (or none with the given `input`): a plain `Error`, before `@pp/pool-client` is reached.
- With a malformed request (such as `data` that is not hex of whole bytes): a `TypeError`.
- Otherwise, pool-client's `PoolClientError` with its code:
  - `NOTE_NOT_FOUND` when pool-client's own discovery has not seen the note, or `NOTE_NOT_APPROVED` when it is not approved;
  - for a note that is found and approved, `AMOUNT_OUT_OF_RANGE` for an amount of zero or above the note, and `ARTIFACT_MISMATCH` for a circuit file that fails its pin.

A zero spend is always refused.

The `.`, `client` and `fork` entries load under Bun and under native Node with type stripping on by default (22.18+ or 23.6+), since the SDK resolves through `package.json#imports` (`#ppv2/*`) rather than tsconfig paths. Proving and `startPoolEnv` still call Bun's APIs, so they run under Bun only.

Everything after `fetch` runs offline. Each start re-verifies the fetched tree against its pins.

## Foundry

Every forge and Foundry anvil that pp-env, `@pp/sepolia-fork` and `@pp/testnet` run is Foundry 1.7.1 as
`toolchain.json` pins it: the release archive's SHA-256 and each binary's, for linux-x64 and darwin-arm64.
Nothing in the repository installs it; install it by hand:

1. Download `foundry_v1.7.1_linux_amd64.tar.gz` or `foundry_v1.7.1_darwin_arm64.tar.gz` from the
   [v1.7.1 release](https://github.com/foundry-rs/foundry/releases/tag/v1.7.1).
2. `sha256sum` (or `shasum -a 256`) must print that platform's `archiveSha256`.
3. Unpack `forge` and `anvil` into `~/.cache/pp/tools/foundry-1.7.1/`, or set `PP_FORGE` to that forge.

`checkedForge()` (`@pp/pp-env/toolchain`) takes forge from `PP_FORGE`, else that directory;
`@pp/sepolia-fork` takes anvil and its own forge from `PATH`, then that directory. Each binary is hashed
once per process before anything runs it, and runs only from a private copy of those bytes: mode 0500, in
a 0700 directory under `~/.cache/pp/pp-env/checked/`, removed when the process exits (a `bun test` run, whose
runner runs no exit listener, removes them through its preload). One killed outright
leaves its copy, and the next process that checks a tool removes it. A binary off the pin, one that cannot
be read, and any platform the file pins nothing for are refused, naming the steps above. On the
development host (192 cores, load about 115) the check costs each process about 150 ms for forge and
70 ms for anvil, and the copies hold 85 MB and 44 MB of disk while it runs. `@pp/testnet`'s `deploy-pool`
hashes forge before it reads a key and keeps its own copy under its run root; `deployPoolOn` checks that
copy again and runs only its own.

Not checked here: the forge and anvil Aztec bundles in `@pp/run-isolation/aztec-toolchain`'s root (the
local stack's `aztec-anvil`, another binary, and the sandbox's deploy builds), which the Aztec version
pins; the solc forge installs into `~/.svm`; and the bridge's own keyless builds, which take forge from
`PATH`: the `contracts/bridge/evm` suites, `bun run demo:prepare` (or its `FORGE`) and the sandbox's build where
Aztec's forge is missing.

## Layout

- `src/env/fetch/`: the pinned fetch. It checks the tarball's sha256, verifies git-LFS objects against `CEREMONY.md`, runs a frozen pnpm install, and writes a manifest of every file a later step consumes.
- `src/env/`: anvil (started or attached), the deploy, the mock ASP, `startPoolEnv`, and the fork attach (`fork.ts`).
- `src/env/harness/`: anvil and the JSON-RPC readiness helpers. Ports, locks and process groups come from `@pp/run-isolation`.
- `src/sepolia/`: the Sepolia entry: deploy, code check, the mock ASP's read-only front, its approver and label recovery.
- `src/client/`: user-side helpers. `types/` holds the hand-written public types, which need no checkout.
- `contracts/`: the `StubProcessor` and `TestToken` fixtures. The build links each dependency at `contracts/node_modules/<pkg>` (git-ignored) and remaps it there, so every source name its metadata records is root-relative and the bytecode is the same in every checkout. `test:smoke` requires TestToken's creation code to equal its pin in `@pp/testnet`'s `pool-creation-codes.json`, which `deploy-pool` checks before it deploys. Run forge on them through `bun run forge:fixtures <build|test> …`.

## Tests

| Script | Needs the checkout | What |
|---|---|---|
| `test`, `typecheck` | no | unit tests; public types through the export map |
| `typecheck:full`, `test:smoke` | yes | the implementation against the SDK; proving under Bun; all three entries under native Node; the fixture build without machine paths and against TestToken's pin |
| `test:vitest` | yes | the client under vite's module runner, as a vitest consumer loads it |
| `test:contracts` | no (Forge) | fixture tests, fuzzed |
| `test:integration` | yes | parallel envs, attach, teardown; a full spend through the stub and the pool's rejections; spend refusals; the Sepolia entry on a chain-11155111 anvil (deploy, owner-only approval, restart, a tampered contract) |

CI (`.github/workflows/pp-env.yml`) fetches once through `.github/actions/ppv2-fetch`, then runs every post-fetch suite in a network namespace with loopback only.
