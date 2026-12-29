# Bridge L1 contracts (Foundry)

L1 contracts for the ERC-20 bridge. Aztec L1 interfaces resolve to the installed
`@aztec-foundation/l1-artifacts` sources via the `@aztec/` remapping in `foundry.toml`, at the version
`packages/bridge-core` pins; no `aztec-contracts` submodule.

## Dependencies (not committed)

Foundry **1.7.1** and halmos **0.3.3** (`halmos.version`). A newer Foundry routes test-contract
creation through a cheatcode halmos 0.3.3 lacks, and every proof fails. CI installs halmos and every
package it needs from `halmos-requirements.txt` with `pip --require-hashes`, wheels only;
`bash scripts/ci-cd/halmos-pins.sh` (from the repository root, with uv) rewrites it from
`halmos.version`, from releases at least seven days old. `lib/` is gitignored; install it at the
commits CI pins. OpenZeppelin 5.7.0 provides `Clones.cloneDeterministicWithImmutableArgs`
and `ReentrancyGuardTransient`.

```bash
bash scripts/install-libs.sh
```

## Build / test

The `@aztec/` remap resolves through `packages/bridge-core`'s installed `@aztec-foundation/l1-artifacts`.
Under the repository's isolated linker that package is not at the root `node_modules` the static
`foundry.toml` remap assumes, so generate the override file first (gitignored). CI and the sandbox's
forge step generate it too. It remaps to a link at `node_modules/` here rather than to the package's
own path: solc hashes the remappings and source names into each contract's bytecode, and forge names
a source outside this root by its absolute path, which would make the bytecode differ per checkout.

```bash
# from the repository root:
bun packages/bridge-core/scripts/gen-remappings.ts        # writes remappings.txt and the node_modules/ link
(cd contracts/bridge/evm && forge build)
bash contracts/bridge/evm/scripts/check-hermetic.sh       # the hermetic tests as CI runs them, its count pinned
bun packages/bridge-core/scripts/check-l1-metadata.ts      # no artifact's metadata names this checkout
bun packages/bridge-core/scripts/check-contract-sizes.ts   # deployable runtime under EIP-170, creation code under EIP-3860
bash contracts/bridge/evm/scripts/check-gas.sh             # .gas-snapshot within 2%, every case ran
bash contracts/bridge/evm/scripts/check-halmos.sh          # every proof, by name, and the harness check
bash contracts/bridge/evm/scripts/check-invariant.sh       # invariant campaigns, with their reach checked
bash contracts/bridge/evm/scripts/nightly.sh               # the nightly profile: deep fuzz and invariants
```

## Contracts

- **`PortalFactory`** creates one **processor-portal clone per ERC-20** (OZ `Clones` with the token
  as an immutable arg, salt = the token address) and sends the L2 hub a `register` message carrying
  `(token, portal, nameWord, symbolWord, decimals)`. Idempotent and permissionless; the factory is
  the message's L1 sender. One generation binds one Privacy Pools vault. Its owner is the
  **guardian**, behind `Ownable2Step`, renounce disabled. It has two powers: one entry pause (a delay,
  never a transfer of funds), and the clones' sweep of strays (below). Entries start paused: a sweep
  refuses a clone's own token and reverts if that token's balance moves, so a spend
  accepted by a generation bound to the wrong hub or vault would be stuck for good, and the guardian
  opens entries only once the bindings check out (bridge-core's `assertGenerationBindings`, with the
  rollup endpoints from `rollupEndpointsOf`) **and** the hub at `L2_HUB` is deployed from the v1 hub
  artifact. A hub that claims only the legacy messages cannot credit a v1 bridge, so its spend would
  be stuck the same way.
- **`ProcessorPortalImpl`** is the implementation every clone delegates to: the vault and the Aztec
  Inbox, Outbox and version are its immutables, and each clone's only storage is two counters,
  `grossAccepted` and `totalPaid`, and the write-once set `exitPaid`. `bridgeFromPool` spends one pool
  note into the clone (1×1 shape, this token, exact receipt) and sends its value to the hub; nothing
  bounds what a clone accepts in total. `settleRagequit` and `settlePublicExit` pay a proven exit
  co-signed by a registered enclave key (`CosignV2`, which binds the exit's id, derived by the enclave
  from the L2 transaction), never more than `grossAccepted − totalPaid`, each exit id once at whichever
  leaf carries it, in any pause state. Payloads come from `BridgeMessageV1`.
  `sweep(asset, to, amount)` and `sweepNative(to, amount)` let the guardian (the factory's current
  owner; a pending owner cannot) send another ERC-20, or ether that only a forced send can bring, out
  of a clone, in any pause state. They refuse the clone's own token by address, write no storage, and
  revert (`UnderlyingMoved`) if that token's balance moves at all during the call. That last check
  refuses a stray that is a second address of the clone's token.
  `IPrivacyPoolVault` declares the vault's `transact`, its selector pinned to the pool's build.
- `MintableERC20` / `TestUsdc` are capped-mint test tokens; the local network deploys
  `MintableERC20` (see INFO-1).

## Tests

Hermetic forge tests (`bash contracts/bridge/evm/scripts/check-hermetic.sh`), **16 halmos proofs**
(`FormalFactoryTest 2 · FormalProcessorPortalTest 14`; each guard-shaped proof carries a forge canary
showing the property fails without the guard), and a committed `.gas-snapshot` for `createPortal` on
a fresh token, `bridgeFromPool` and both settles. Fuzz runs 256 times and invariant campaigns run 256
runs at depth 100 by default; the `nightly` profile raises fuzz to 5,000 runs and depth to 500.

halmos cannot run sha256, so the portal proofs drive `ProcessorPortalHarness`, whose content hash is
keccak. Three things keep it honest: `PortalVectors` checks the production hash against the shared
vectors, `HarnessParity` fuzzes the same calls into a production and a harness clone and requires
identical outcomes, and `scripts/check-harness.py` (run by `check-halmos.sh`) requires equal selectors
and storage and a harness that declares nothing but a forwarding constructor, `_contentHash` and
`_verifyCosign`; every other settle check, `exitPaid` included, stays in `_settle`, which both share.

| Layer | Suites |
|---|---|
| unit | `PortalFactory`, `ProcessorPortal`, `ExitPaths` (every entry point of the portal's ABI is a settle or a call that, fuzzed from any caller with hostile arguments and in the guardian's landed sweeps, makes no state-changing call into the clone's own token, and the ABI has no fallback or receive), `ProcessorPortalSweep` (who may sweep through an ownership handoff, every refusal moving nothing, either pause state, a second address of the clone's token refused where a canary without the check drains, callbacks into the same clone refused by the lock, callbacks into another clone following that clone's rules), `SettleRealOutbox` (both settles against Aztec's real `Outbox`: one payment per `(epoch, leafId)` and per exit id, replay across a longer proof, identical exits paying once per exit id and refused at unspent leaves under a paid one, tag and clone separation, reverting and surcharging payouts, each settle's gas under a bound), `HarnessParity` (bridges, settles including a paid exit id, and sweeps), `Cosign` (exits against the real `TeeRegistry`: every word the signature binds, the exit id included), `PortalVectors` (the clone's wire envelope against the shared vectors), `BridgeMessageV1` (the v1 wire format against `packages/bridge-spec/vectors/v1.json`), `CosignV2` (the co-signature against `packages/bridge-spec/vectors/cosign-v2.json`), `Keystone` (3-way vectors with Noir and TS), `NitroRealFixture` (a recorded AWS Nitro attestation of a TEST-ONLY image, registered through the vendored `src/tee/nitro/` verifier at its recorded time; an altered document or signature, another PCR0, keys other than the attested ones, an attestation past its hour and an expired leaf certificate are refused; a signature staged under another certificate of the leaf's key, before or after the document's own, leaves registration within `tee-register`'s gas limit; recorded under an earlier domain tag, it registers on a test registry bound to that tag, and the deployed registry refuses it and recomputes the user-data vector the enclave and `tee-signer` pin), `MintableERC20`, `TestUsdc` |
| fuzz | `PortalFactoryFuzz`, `ProcessorPortalFuzz` (every refusal over its input range, with nothing moved; any sweep caller but the owner refused; a sweep moves exactly what is held) |
| invariant | `PortalFactoryInvariant` (creates, pauses and ownership handoffs from the owner, the pending owner and strangers), `ProcessorPortalInvariant` (two clones on the real `Outbox` with the handler as rollup: honest, forged and replayed exits, paid exits published again at a fresh leaf under their exit id, every vault mode including reentry, donations, pause flips, strays and ether sent in and swept, sweeps of the clone's own token, of its second address (clone 1's token has one) and by strangers; payouts checked per payee, strays and ether per clone, each exit id paid at most once and `exitPaid` holding exactly the paid ones; `check-invariant.sh` requires non-zero campaign counts of Outbox-refused replays, landed forged payouts, reserve hits, guard hits, landed sweeps, sweeps refused for the clone's own token, for `UnderlyingMoved` and for the caller, and `ExitAlreadyPaid` refusals, and of factory handoffs, pauses by a new owner and refused transfers, accepts and renounces, and both gate scripts clear every `FOUNDRY_*` and legacy `DAPP_*` variable but `FOUNDRY_PROFILE` and require every `invariant_` and `testFuzz` under `test/` to have run) |
| symbolic | `FormalFactory`, `FormalProcessorPortal` (on a keccak harness); see each header for what halmos can and cannot model (it has no sha256, so `createPortal` itself is forge-only) |
| adversarial | `BlackhatFactory` (F-1…F-10; F-7, F-9 and F-10 against the processor portal) |
| gas | `PortalGas` |

## Threat model: the factory-bound portal

What a clone trusts: the factory it was cloned from (immutable `FACTORY = msg.sender`, whose entry
pause it reads, and whose owner it reads as the only caller of its sweep), the Aztec registry the factory bound at construction (Inbox, Outbox and version are
implementation immutables), and its own token (an immutable arg in its bytecode: nothing to
repoint, no initializer to front-run). What the factory reads from a token is sampled once,
gas-capped and bounded: a hostile `name()`/`symbol()` can only poison the two cosmetic words
(sanitized to printable ASCII, frozen at creation, never trusted for anything but display), a
missing `decimals()` refuses the portal, and a front-runner creating a token's portal first produces
the byte-identical portal, registration and message the honest caller would have (`BlackhatFactory`
F-1…F-8). Every exit trusts the bound Outbox: a forged message can take at most
`grossAccepted − totalPaid`, what the clone holds for the bridge, and since inflow is unbounded that
is everything bridged through it and not yet exited. Every exit also trusts the enclave keys
`TEE_REGISTRY` holds: a co-signature binds the message, a proven archive root and the exit's id, and an
exit id pays once, so copies of one exit's message at other leaves pay nothing more; the id's uniqueness
rests on L2 transaction hashes being unique. The co-signature names no leaf, so whoever sends a settle
picks the leaf among those carrying its message: identical exits can pay at each other's leaves, each
still once and to its message's payee. Only the two settles pay the clone's own token (`ExitPaths`).
The registry is fixed when the implementation deploys, and every exit needs its co-signature,
`settleRagequit` included, which no pause blocks: no exit of a generation pays until an enclave of the
registry's pinned image holds a registered key and signs, and if every such enclave stops signing, every
exit waits until another registers. Anyone may register an attested key, in steps that each fit one
transaction, and no caller's step undoes another's: `NitroValidator` records each verified attestation
signature per (document, leaf certificate) pair. A local stack's deploy, and testnet's rehearsal on one, refuse a
registry that holds no key (`registeredTee` in `@pp/bridge-core`). A deploy on Sepolia or a fork of it binds
a fresh registry before any key is registered, by design, so its exits wait until an enclave registers one.
Every settle also trusts the token's issuer: a
blacklist on the clone, a fee charged to it on transfer, or an upgrade that refuses its transfers makes
settles revert (the token's own error or `InexactTransfer`), and the clone's whole holding stays stuck.
The remaining trust is the guardian. The entry pause is unbounded in time by design and can keep
entries closed indefinitely, but it never moves funds and never blocks an exit. The sweep moves
value: the guardian can take every stray token and all ether in a clone (no user is owed either, but
its key now handles funds). A successful sweep leaves the swept clone's balance of its own token equal
to what it was before the call (a before-and-after comparison, so the token's address and any address
that shares its balance are both refused), and it writes none of that clone's counters, so none of its
exits can be refused because of the sweep. Callbacks during a sweep (a stray's hook, an ether
recipient) can still act on other clones as anyone can, under each clone's own rules.

Sweep limits:
- The balance check proves only that no balance of the clone's token moved during the call. A token
  whose other address, called by the clone, changes something other than its balance (an allowance, an
  operator, a freeze, a lock, a stake) passes it. Such a token is outside the plain-ERC-20 model below.
  The guardian reads an unknown `asset`'s code before sweeping it, and sweeps nothing related to the
  token's issuer.
- The guardian can make a clone call `transfer(address,uint256)` on any address. The bound vault,
  the Inbox, the Outbox and the factory have no such function.
- Strays and ether sent to the implementation itself stay stuck (its `underlying()` reverts). So does
  any token or ether sent to `predictPortal(token)` for a token that can never get a portal.
- A clone of an earlier generation runs its own implementation, which has no sweep.

## Value-token hard-blockers (must clear before any deployment with value)

- **INFO-1: `MintableERC20` / `TestUsdc` are not value tokens.** `mint` is permissionless (capped per
  tx), and `MintableERC20` additionally treats every holder as having granted the canonical Permit2
  address an infinite allowance (`TestUsdc` does not). A value deployment must use a token with
  access-controlled mint and no forced allowance.
- **Only plain ERC-20s are supported**: the clone's reserve accounting assumes exact transfers both
  ways and a static balance, so rebasing and fee-on-transfer tokens are out. The token must also move
  exactly the amount transferred, and no address other than the token itself, called by the clone, may
  change the clone's balance, allowances, operators or transfer eligibility (the sweep relies on it).
