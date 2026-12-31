# @pp/bridge-core

Framework-agnostic L1↔L2 bridge logic in TypeScript over `viem` (L1) and `aztec.js` (L2), plus the
local-network harness that proves it. No UI framework, no server.

One **generation** per network: an L1 `PortalFactory` (one processor-portal clone per ERC-20, all
bound to one Privacy Pools vault) and one L2 `TokenBridgeHub` that registers a token from the factory's attested words and derives its L2
`LabelledToken`. Every derivable address (portal, hub, L2 token) is a pure function of that pair, and this
package re-derives it rather than trusting a file.

## Entry points

The four most used; `package.json`'s `exports` lists every entry point.

| Import | What |
|---|---|
| `@pp/bridge-core` | `src/index.ts`: the bridge client (`openBridgeSession`, its sign-in checks `checkPoolSignature` and `checkBridgeSignature`, `prepareBridgeSpend`, `createBridgeClient`), hub reads, readiness, hashes, secrets. |
| `@pp/bridge-core/artifacts` | The committed hub and labelled-token artifacts. |
| `@pp/bridge-core/sandbox` | `scripts/sandbox/`: boot a local network, deploy a generation, read its bindings back. Also the generation manifest schema (`manifest-v2`), a per-run handoff. Node only. |
| `@pp/bridge-core/stack-actors` | `scripts/stack-actors.ts`: pool owners with approved notes, senders and Aztec devices on a running local stack, for its scripts, its suite and the web specs. Node only. |

## File map (`src/`)

| File | Purpose |
|---|---|
| `client/` | The bridge client: the session and its keys, the sealed journal, the spend checks, `submit` and `submitBatch` (up to `MAX_BATCH` spends in one Multicall3 `aggregate3`) and their resolver, claims, `records` and `recover`, and exits (`ragequitPayload`, `exitPublicPayload`, `exitPrivatePayload`, `exitTickets`, `exitStatus`, `settle`, and `settleBatch`: up to `MAX_SETTLES` tickets of one payee in one Multicall3 `aggregate3`, each call allowed to fail alone). `createBridgeClient` wires them over the manifest's RPC and node and checks the deployment once. |
| `hub-l2.ts` | Reads of the L2 hub: `hubAt`, an ERC-20's token binding through `token_for` or straight from public storage (`hubBindingAt`), and the portal the hub records for a token (`hubPortalAt`). |
| `l1-receipt.ts` / `l1-to-l2-readiness.ts` | The resilient receipt wait, and when an L1→L2 message becomes consumable. |
| `hub-token.ts` / `portal-address.ts` | The L2 token the hub derives for an ERC-20 under the committed `LabelledToken` class (`deployer = hub`, `salt = erc20`, the hub's ASP registry among its constructor arguments; the derivation is `@pp/bridge-spec/aztec`'s) and the portal clone the factory derives (salt = token). Both pinned against the on-chain derivations. |
| `output-seed.ts` | `outputSeedCapsule(token)`: the fresh seed capsule every call that writes the labelled token's notes carries (`OUTPUT_SEED_SLOT`, pinned against the contract's `OUTPUT_SEED_CAPSULE`); the token refuses a call without one. |
| `claim-secret.ts` | The recipient-committed private-claim secret (Noir ↔ TS, re-exported from `@pp/bridge-spec/claim-secret`). The factory's `register` message, the hub's address and the bridge message key live in `@pp/bridge-spec/aztec`. |
| `factory-abi.ts` / `factory-registry.ts` / `erc20.ts` | Hand-written ABIs pinned against the forge artifacts; the factory's frozen registration; gas-capped ERC-20 metadata reads decoded from the factory's own bytes. |
| `manifest-v2.ts` | Strict schema for the generation manifest; every derivable address is re-derived on parse. Exported through `./sandbox`. |
| `wallet-chain-id.ts` / `artifacts.ts` | `walletChainIdOf`, the hub and labelled-token artifacts. |
| `wallet-schema.ts` | `sealSpendRequest` and `sendSealedSpend`, the methods this repository adds to the wallet SDK's `WalletSchema`: the wallet builds the spend an intent asks for and seals its request itself, so it never seals a request the page drafted; then it opens the enclave's answer the page relays, checks the S1 and sends the spend. `WALLET_REFUSALS` and `SPEND_WALLET_REFUSALS` are the closed lists of why a wallet sealed nothing, `SEALED_SEND_REFUSALS` of why it sent nothing. The one payload a wallet simulates for a page is `preflightPayload`, from `ragequit-payload`, since it loads the fee contract's artifact, which a page carries only once a session opens. The wallet frame and the page each register both with `registerWalletSchema`, which touches no other entry. What a wallet implements: [`WALLET.md`](WALLET.md). |

## Scripts

| Script | What |
|---|---|
| `bun run test` | vitest on Bun: pure functions, mocked-L1 orchestrations, the deploy journal, the harness's units. |
| `bun run typecheck` | `tsc --noEmit -p tsconfig.scripts.json` (src + scripts + test). |
| `bun run test:integration` | Boots one anvil + `aztec start --local-network`, deploys a generation, and checks its bindings: vault, paused entries, one portal per manifest token. `SANDBOX_L1_RPC` + `SANDBOX_NODE_URL` attach to a network kept up by `sandbox:up`; `PP_SANDBOX_ARTIFACTS` keeps the run's artifacts. |
| `bun run test:hub` | Boots a local network of its own and runs the hub on it, block by block: `register_token` and its publish, a claim from a pool withdrawal, a ragequit and a public exit after an unshield, each consumed on the real Outbox, each refused ragequit and public exit, and the private exit's setup-phase refusal and its whole revert when a root changes before inclusion. Two anvil accounts stand in for the factory and the portal, so it needs no vault and no factory deploy. |
| `bun run test:integration:stack [--experimental] [vitest args]` | The stack suite (`test/integration/stack/`): deploy, bridge, submit, batch, re-proof, journal, the first path, exits, births (a shielded note's birth label through the bot's approval to a checked transfer) and the ragequit CLI, against a stack with its bot: the one `PP_STACK_MANIFEST` names or one `scripts/with-stack.ts` boots and stops. CI runs it in two shards, each under its own stack, with the smoke on the last shard; under `--shard` the suite's sequencer deals whole files by `test/integration/stack/shard-durations.json`, and a `bridge-cases` job then requires every id of `scripts/check-cases.ts`'s `bridge` group across the merged reports. With `--experimental` it boots the experimental generation instead (`demo --experimental`). The suite leaves out the two policy files, whose cases need the policy signer only that generation carries; `--experimental --config vitest.experimental.config.ts <file>` runs one, reaching that stack's own signer through its loopback HTTP front. AP1 sends claims the way a page does, once per attempt, and AP2 checks the registry holds no dev key; CI's `stack-x` job runs `policy.stack.test.ts` and requires the `stack-x` group; `stack-x-labels` runs the eight-label send (`policy-labels.stack.test.ts`) on a stack of its own, for its 43-note setup, and requires that group. |
| `bun run test:integration:recovery [vitest args]` | The policy signer's recovery cases (`test/integration/stack/*.recovery.test.ts`) on the experimental generation's stack, attached or booted as the stack suite's, each case starting and stopping its own out-of-process signers. The `policy-recovery` suite of `bun run nightly` runs it. `nightly.yml` runs `bun run nightly` each night on `main`, on another ref when a manual dispatch names it, and that suite on a pull request into `oxide` whose changes reach its filter there, within the check `nightly-status` a merge into `oxide` requires. |
| `bun run stack:durations <run-id>` | Re-records `test/integration/stack/shard-durations.json` from a green CI run's `bridge-stack-report-*` artifacts (`gh` must be signed in; `<report.json>...` reads local vitest JSON reports instead). Run it after a stack file is added, renamed or much changed: a file the record lacks is priced at the record's average, and a name the suite no longer has fails `test:ci-gating`. |
| `bun run demo:smoke` (root) | On the default local stack `PP_STACK_MANIFEST` names (a manifest that names a signer, as the experimental stack's does, is refused before anything runs): seeds a pool account, bridges 70, claims it with the account's deployment, ragequits it and settles to a fresh payee, printing each step's time. |
| `bun run sandbox:up --artifacts <dir>` | Boot and deploy, write `<dir>/{manifest,handle}.json`, then hold until SIGTERM. |
| `bun run sandbox:smoke` | Boot, deploy, run the generation-binding and hub-registration flows once with timings, tear down. A timing run, not a check of its own: `test:integration`, which CI's sandbox integration job runs, boots and deploys the same way, runs both flows as tests and tears down as strictly. `deploy:sandbox [--smoke] [--keep]` is the same entry; `--keep` leaves the network up and prints how to re-attach. |
| `bun run ragequit` (root) | On the default local stack `PP_STACK_MANIFEST` names (a manifest that names a signer, as the experimental stack's does, is refused before any key is read): burns a label's balance in exact chunks (`--amount`, `--label`, `--payee`), each paid by the SponsoredFPC, waits for each ticket's Outbox root and settles it. `--settle-only --payee <a>` settles that payee's tickets from chain data with `PP_L1_KEY` alone. Refuses a manifest, an L1 RPC or a node on any chain but 31337 before reading `PP_AZTEC_SECRET` or `PP_L1_KEY`, checks both keys' range, keeps the secret's wallet store in a tmpfs `/dev/shm` (refusing to burn without one), and never prints them. Each burn must show its ticket before the settles start. |

Every harness run reads the forge build (`contracts/bridge/evm/out/`, gitignored): in a fresh clone,
install the libs and `forge build` first ([`contracts/bridge/evm/README.md`](../../contracts/bridge/evm/README.md)).

## The bridge client

Before its first action, `createBridgeClient` checks that the L1 RPC and the Aztec node are on the
manifest's chain. It also checks that the portal is the factory's CREATE2 clone for the pool's asset
and the one the factory holds for it, bound to the manifest's hub and vault and to the rollup the
node follows; that the hub binds the asset to the manifest's token and records the manifest's portal
for that token, the portal its claims and exits use; and that the portal was created at or after the
manifest's scan start. The hub's two entries are read at the slots this tree's hub layout names,
and its class is not checked: the answer depends only on the words at those slots, so a hub that
keeps these entries elsewhere reads as a mismatch, and one that stores these words there passes
whatever its code. Reads, and the code at the manifest's addresses, are trusted beyond that.

Fees: every L2 transaction the client builds pays through the SponsoredFPC: the claim, and with it
the recipient's account deployment, which the wallet sends in the same transaction (`preflight`
only simulates the sponsored path), each ragequit burn and each public or private exit. No option takes a fee
or a payment method, so the holder's own Fee Juice never pays: the fee payer is public, and paying
from the account would link it to its bridge or to its exit ticket. This holds only where a
sponsored FPC exists, which today means the local network and the testnet. The node admits a
transaction only when its fee payer holds the fee limit the transaction declares. Before a deposit,
`preflight` and `submit` (right before the Ethereum send) refuse with `SPONSOR_SHORT` while the
SponsoredFPC holds less than a floor: the node's per-transaction gas limits at 1.5 times the worst
predicted minimum fee, the most a wallet declares by default. Wallets that size gas from a simulation
declare less, so after a deposit the floor would refuse claims the node admits: `checkSponsor(feeLimit)`
then checks the claim's own fee limit where the caller has its proven transaction, and only for an
empty sponsor (`0n`) where it does not. A wallet that pads more, or fees that rose since the check,
can make a claim declare more than the floor, and other sponsored sends can spend the sponsor, or hold
it in the node's pool, between any check and the claim's admission: no check closes any of these.
`FEE_PATH_FAILED` is `preflight`'s refusal of a wallet that cannot simulate the sponsored path.

Exits: `exitTickets` reads the hub's `RagequitTicket` and `PublicExitTicket` events for the
manifest's token and matches each to its own Outbox message, so identical exits in one transaction
settle separately. The messages come from the transaction's effect once it is proven, by the node's
witnesses and the client's own hashing, to be in the node's tip or its archive (`./tx-effect`); an
event no message of that effect carries is skipped. A listing reads every ticket the hub ever emitted, for every token
and payee, a page at a time, and keeps only those it asked for: what it holds grows with those, but its time grows
with the hub's whole history, a request per page. A ticket's exit id is `exitIdOf(l2TxHash, messageIndexInTx)` (`@pp/bridge-spec/cosign`),
never its content; the portal pays each id once, at whichever Outbox leaf carries its message.
`exitStatus` reads the portal's `exitPaid` for the ticket's exit id, so of two identical exits each
reports its own status whichever leaf paid it, and `settle` names the `ExitSettled` under that exit id. The portal pays an exit only with a co-signature by a key its
`TEE_REGISTRY` holds, so `createBridgeClient` takes a `cosigner` (an `ExitCosigner`, such as
`@pp/tee-signer`'s `LocalEnclave` on the local stack); each settle has it sign the ticket's cosign v2
digest, over its message and exit id, against the proven checkpoint and archive root read at the
witness's own header, and without one a settle that would
send fails with `COSIGNER_MISSING` before any read. `settleBatch` reads each ticket again and simulates the batch, leaving out what would
fail until exactly the batch it sends passes, then sends with a gas limit from a per-ticket bound
rather than an estimate, which a batch whose calls may fail could pass while an inner settle runs out
of gas. Each ticket's outcome is the portal's `ExitSettled` under its exit id, all read at the receipt's own
block, which must still be canonical; the outer call's status decides nothing, and a sent
ticket it cannot confirm reads `uncertain`, never unpaid. It is refused where Multicall3's pinned code
is missing (`settleLimit()` is then 0). `ragequitPayload` and `exitPublicPayload` build the hub's `ragequit` and `exit_public`
for the holder's wallet to send, from the request as it was at the call, and refuse a payee whose
checksum fails or whom the portal would never pay before building. A deployment with a policy signer
settles only exits that carry an S1. Where the manifest names a signer, or is off chain 31337
(`settlesThroughPolicy`), `exitPublicPayload` answers `EXIT_WITHOUT_S1` before it reads anything; on
chain 31337 a manifest that names no signer counts as the default generation's, as a rehearsal's does. `exitPrivatePayload` builds the
hub's `exit_private`, which spends a label's notes under `unshield`'s registry check (the caller
passes the label's path, for example from `@pp/label-paths`) and publishes a `PublicExitTicket`, so the
three calls above serve it as a public exit (`kind: "public"` names the content, not an account). Paid
through the SponsoredFPC, no public effect of its transaction names the holder; its amount, payee and
timing stay public. It answers `STAGE_UNSUPPORTED`
unless the deployment's hub and token are this commit's classes and the hub has a registry: one
commit serves one generation.

A policy signer co-signs a settle from a `SettleRequestV2` (`@pp/tee-policy/policy-signer`), which
`settleRequestFor` (`./settle-request`) builds from public data at an L1 header: the deployment's link,
the proven checkpoint and its archive root, the transaction's effect proven into that archive with
the ticket's message at its index, the one S1 under the token's validity tag in its private logs,
S1's anchor block in the archive, and the registration message of the key S1 publishes and verifies under,
which the enclave registry records, in the L1→L2 tree of the archive's tip. Every witness the node
gives is folded to its root with the policy's own verifiers before it is used; one that does not fold
is `NODE_INCONSISTENT`. `settlePublicParts` builds the parts that need no S1. Each part that cannot be
built is a `SettleRequestError` naming it; zero S1s under the tag are `S1_MISSING` and two complete
ones are `S1_MANY`. `policyExitCosigner` takes only a co-signature for the ticket's exit at the checkpoint
its request named; any other is `RESPONSE_MISMATCH`. `httpSigner` reaches a signer through its HTTP
front: each call follows no redirect and sends no credentials, and ends as `SignerUnreachable` when its
whole answer has not arrived within `SIGNER_ROUND_TRIP_MS` (45 s) or is longer than
`SIGNER_ANSWER_MAX_BYTES` (1 MiB), the limits the operator's framed client holds too. `bun run record-fixtures` records the policy's
fixtures from fixture accounts on the experimental generation's local stack only, the one `PP_STACK_MANIFEST` names
or else one it boots. `bun scripts/record-fixtures.ts --live`, the nightly `policy-recordings` suite, makes again only
the cases whose shapes no other live suite sends (`scripts/live-cases.ts`): a pair and a three-label transfer, a
one-part `exit_private` and its settle, and another token's S1 in the same transactions. It writes into a fresh folder
under `~/.cache/pp/recordings/`, never into the committed fixtures, and then holds that folder to `fixtures:check`.

## Known limits

- **A copied spend reverts the whole entry batch.** `submitBatch` sends its 2 to `MAX_BATCH` (4)
  spends in one Multicall3 `aggregate3` with `allowFailure: false`, and the portal takes a spend from
  any sender. A copy of one spend's calldata, taken from the Ethereum mempool and mined first, makes
  that call fail inside the batch, so the whole batch reverts and its sender pays its gas. No funds
  are lost: the copy bridges to the sender's own secret hash, so the client reads that spend as
  `bridged` by its nullifier, and the rest go again. Each copy costs its sender a full bridge.
  Revisit when entries carry value on a public mempool at a gas price where a batch's gas matters;
  the change then is `allowFailure: true` with each outcome read from the portal, as `settleBatch`
  does.

## The local network

`scripts/sandbox/local-network.ts` owns its run: ports claimed from `~/.agents/ports.md`, each child
in its own process group, teardown by group. The node takes its store from `DATA_DIRECTORY` and its
temp stores from `TMPDIR`, both under `~/.cache/pp/bridge-sandbox/<run>/`, which teardown removes;
`aztec start --local-network` ignores `--data-directory`. Logs stay in `~/.cache/pp/bridge-sandbox/logs/`.

Fees: every harness transaction is paid by the local network's SponsoredFPC.

The sandbox has no Privacy Pools vault yet: the generation binds a placeholder address
(`SANDBOX_POOL`) and keeps entries paused, so no bridge round trip runs on it.

The generation's ASP registry is the one a validity link's preimage derives under `LOCAL_ASP`'s key
and window, with the sandbox actor as admin, poster and birth intake (`scripts/sandbox/asp-registry.ts`).
A fixed salt and a universal deploy fix its address, and with it the hub's, so a kept chain re-attaches
to the registry it holds. A chain kept from a commit that bound no registry resumes to another hub
address, which its journal refuses: boot a fresh one.

## Key invariants

- **Checks run before the irreversible L1 transaction.** A non-positive amount or a recipient that is
  zero or off the Grumpkin curve is refused before any write.
- **A claim is recipient-committed.** A bridged deposit's stored value is a per-deposit
  `claim_salt`; the hub re-derives the consumption secret from `(claim_salt, claiming account)`
  in-circuit (`deriveTokenClaimSecret` ↔ the Noir `claim_secret` lib, keystone-pinned), so a leaked
  salt lets no other account claim. The salt derives from the claim key and the spent note's
  commitment (`deriveClaimSalt`, `@pp/bridge-spec` § Claim key and salt), so a reload or a fresh device
  derives it again; it must stay unguessable without the key: the secret hash is public on L1 and the
  amount is public, so a weak salt lets an observer brute-force the recipient.
- **Two sign-in signatures, each checked before anything is read.** `openBridgeSession` takes the
  pool's own sign-in signature, which opens the pool client, and the bridge-keys signature
  (`bridgeKeysTypedData`: the chain id and the portal in its domain), the only root of the claim key
  and the journal keys. `checkPoolSignature` and `checkBridgeSignature` refuse a signature that is not
  `l1Address`'s over its payload (`POOL_SIGNATURE_INVALID`, `BRIDGE_SIGNATURE_INVALID`), so a foreign
  or contract-account signature never opens an unrelated, empty key set. A deployment made before the
  bridge-keys signature existed is read by the page built from its own commit.
- **Tests run under vitest, not `bun:test`.** `@aztec-labs/foundation` calls `expect.addEqualityTesters`
  at import, which `bun:test`'s `expect` lacks. A warm Bun transpiler cache hides the failure and every
  CI runner starts cold, so the root gate scripts set `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`.
- **Scripts spawn other programs only through `scripts/run.ts`**: argv arrays, never a shell string.
- **The deploy journal is the resume record.** Every irreversible generation step is appended after its
  receipt, stamped with the chain, rollup and deployer; a re-run skips journalled steps and adopts a
  factory or hub that landed before its line was written only when its bindings agree. A factory's
  bindings are its implementation and hub and the implementation's vault, checked on a fresh
  deploy, an adopted landing and a journalled resume alike. A journal from before a hub or token
  class change is refused by its class-id check, so a sandbox kept across such a change cannot
  resume: boot a fresh one.
