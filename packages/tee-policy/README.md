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

The brand certifies TypeScript-side checks only and says nothing about a Noir circuit. Nothing here enforces that only
`publicInput`, `markConstrained` and `derive` create one.

Test: `bun run --cwd packages/tee-policy test` (Vitest on Bun; real Barretenberg hashes, no network).
