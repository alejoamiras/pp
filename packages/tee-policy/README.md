# @pp/tee-policy

The checks an enclave runs on an L2 transaction before it signs, vendored from Oxide (commit 65a5c813; see the
repository's `NOTICE`): a tx's effects are a leaf of its block's tx effects tree, and that block is the anchor block or
a block of an archive the caller has constrained. Pure TypeScript over aztec.js and zod: no source imports a Node or Bun
module, so the enclave and a wallet run the same code. `scripts/ci-cd/tee-fence.test.ts` holds that line.

| Export | What |
|---|---|
| `./constrained` | `Constrained<T>`, the brand a value carries once it is a public input or checked against one |
| `./membership` | Merkle membership, archive membership and nullifier non-membership against a constrained root |
| `./tx-effect-hint` | the effects a wallet sends, decoded and hashed to their tx effects tree leaf |
| `./verify-and-decode-tx-effects` | `verifyAndDecodeTxEffectsAtAnchor`, `verifyAndDecodeArchivedTxEffects`, `verifyTxEffectInBlock` |
| `./hints` | the hint types and their zod schemas, each array and buffer bounded before it is parsed |
| `./policy-signer` | `PolicySigner` and the request and answer types of its two methods |
| `./requests` | the zod schemas `ValidityRequestV1` and `SettleRequestV2` are parsed with, shape and size only; the Aztec schemas they reuse bound no string, so the transport bounds a request's size |
| `./settle` | `checkSettle`: the S2 checks over a `SettleRequestV2`, from public data alone |
| `./validity` | `checkValidity`: the S1 checks over a `ValidityRequestV1`, and the body an enclave signs once they hold, for claims, ragequit and screened requests |
| `./s1` | `oneS1` and `s1Signer`: the one S1 among a tx's logs, and the key that signed it |
| `./refusals` | the code of each check the policy refuses a settle or validity request at; a screened S1 whose transaction lands past its spend window is `S2_EXPIRED` |
| `./fixtures` | the recording schema, the list of recordings with the scenario each name claims, the ones still pending, the fixture accounts, `fixtures:check`'s offline checks (`fileProblems`, `canonicalText`, `foreignKeys`, `listProblems`, `settledProblems`) and `FIXTURES_DIR`, where the recordings sit |
| `./fixtures/synthetic` | Merkle trees and `register_signer` leaves built as the chain builds them, for tests whose requests must fold |

The brand certifies TypeScript-side checks only and says nothing about a Noir circuit. Outside `src/constrained.ts`,
`scripts/ci-cd/constrained-casts.test.ts` refuses any cast whose type names `Constrained` and any import, export or type
alias that renames it or builds on it, so `publicInput`, `markConstrained` and `derive` are the only casts that name it.
It reads syntax, not types: a cast to a type that carries the brand without naming it (an interface, a type parameter,
`never`) gets past it.

`src/conservation.ts` checks a validity request's per-label conservation: within each label, spent notes and claims
equal created notes plus exit parts. Each input carries the nullifier that consumes it, and the nullifiers are distinct,
so no input counts twice; output hashes are distinct, an exit message has one or two parts, labels are in 1..p−1 and
amounts in 1..2^128−1.

`src/validity.ts` runs a validity request's checks in order and derives the S1 body from what they checked, never from
the request's word. It signs claims, ragequit and screened requests; a screened request also passes
`src/screened.ts`'s token-class and ASP checks. `src/link.ts` derives `core.hub` from the hub's preimage under the
hub's fixed constructor selector, derives the ASP registry the hub names from the registry's preimage and reads from
it the ASP key, a non-zero L1 address, and the window, a non-zero u32 of seconds, proves the factory's `register`
message for the ERC-20, its metadata and `core.portal` in the anchor's L1→L2 tree, and derives `core.token` from that
message as the hub does. `src/claims.ts` rebuilds each claim's bridge message from `core.portal` to `core.hub` under
the secret its recipient derives and proves it in the same tree; each claim then spends the hub-siloed message
nullifier and mints one note to its recipient, in order. The body lists those nullifiers, the mints' siloed note
hashes in `private_balances`, and no exit. The anchor itself is the request's: S1 binds its hash, and every reader
proves it into an archive L1 holds. The enclave's `signValidity` runs it.

Each answer of the policy is conditional on the anchor, or for a settle the archive root, that the request names; it
says nothing about who asked or who paid. A front that serves the public needs its own admission rule.

A ragequit spends notes of one owner and returns the change to them. `src/binder.ts` holds each spend's `nhkM` to
the `npkMHash` its owner's address commits to, and derives the nullifier the token emits for it. `src/provenance.ts`
proves where each spent note came from, in order:
- its creating transaction is in the anchor block or a block of its archive;
- that transaction carries exactly one S1 for the token, signed canonically for this request's link;
- the signer's `register_signer` leaf is in the L1→L2 tree of a block of the archive;
- the S1 lists the note's siloed hash once, and the transaction holds its unique hash at exactly one index;
- the S1's required nullifiers are all among the transaction's;
- `creation.s1Anchor` is the S1's anchor block, in the anchor's archive;
- a screened S1's transaction landed within its window (`S1_INPUT_EXPIRED`), as S2 holds the transaction it settles.

`src/exits.ts` makes each exit's message as the hub sends it, and refuses a zero payee or the portal. Conservation per
label holds each exit's label to the burned notes' label.

`src/settle.ts` is S2, the check before the enclave co-signs an exit. Every value it reads is proven under the archive
root the request names, which the portal holds to `archiveAt(checkpointNumber)` before it pays. The exit's transaction
is in that archive and carries one S1 for the link, signed by a registered key; it spends every nullifier that S1
requires, lands within the S1's window, and sends the exit's message no more often than the S1 lists it. So S2 states
that the inputs the S1 names were consumed in this transaction and that this exit was authorized. It does not state
which burned note paid for the exit, nor that every output the S1 lists exists.

`src/asp.ts` checks a screened request's ASP part (D7 (b), timed): the record is one the registry's ASP key signed at
Aztec time `signedAt`, bound to the chain, the rollup version and the registry; `signedAt` is at most the registry's
window before the anchor and not after it; the record's `rootTime` is at most `MAX_OBSERVATION_LAG` before `signedAt`
and not after it; `root` is the lists' root; and every member's label proves, by a path of depth 1 or more, against
the root the first member matched, the record's `root` or a non-zero `priorRoot`, as the token's `check_labels` does.
The key and the window are the caller's, from the registry's preimage. A ragequit never calls it:
`scripts/ci-cd/asp-reach.test.ts` keeps it out of the reach of every policy and enclave source but its one gateway,
`src/screened.ts`, which, of those sources, only `src/validity.ts` imports, for the screened path; and
`src/asp-calls.test.ts` shows that a ragequit, a claim or a settle makes no call into it. It is exported as
`@pp/tee-policy/asp` for the client, which runs its record half, `checkAspRecord`, before it sends a screened request,
so a record the policy would refuse is refused there first, with the same code.

Test: `bun run --cwd packages/tee-policy test` (Vitest on Bun; real Barretenberg hashes, no network). The nightly
`tee-policy-properties` suite runs the conservation, settle and validity properties at ten times their pull-request runs.

**Fixtures.** `fixtures/<name>.json` holds one recording: a request a local stack produced and the verdict the
policy must give it (`accepted`, or `refused` with a code from `./refusals`). `RECORDINGS` lists every one, and
`PENDING` the ones not made yet, each waiting for a call the stack's kits cannot build yet.
`bun run --cwd packages/tee-policy fixtures:check` (part of `test`) checks offline that each file is the canonical
form of a recording that parses, matches its listed method and verdict, carries the scenario its name claims
(`fixtures/scenarios.ts`: three labels, a complete S1 under another tag, the second of two identical exits, and so on,
so a file filed under another recording's name fails), is of the local chain 31337, and whose spends' `binder.nhkM`
are fixture accounts' keys (derived from public seeds); that a settle request's effect, anchor and registration
headers fold to the archive root it names, and each spend's creating effect to its anchor; that the S1 each settle's
transaction publishes is the one the policy derives from the validity recording it settles (`settledProblems`); and
that every listed recording is a file or pending, never both. A refused `cosignSettle` recording may break only the
hint its rule names; every hint of a `signValidity` recording must hold. No other value is scanned for keys,
`asp.liveness` included: a recording must be of the local chain, and is made with fixture accounts. It then replays
each recording through the policy itself, `checkValidity` or `checkSettle` by its method, which must give the
recorded verdict and code, so S1's contents and the L1→L2 leaves are checked too. `bun run --cwd packages/bridge-core
record-fixtures` makes the recordings on the experimental generation's local stack, and writes a file only once this
check finds no problem in it.
