# @pp/bridge-spec

The v1 wire format of the bridge between the pool on Ethereum and Aztec, and the hashes both sides
recompute. This package is the reference implementation and the generator of the shared vectors;
Solidity (`contracts/bridge/evm/src/libraries/BridgeMessageV1.sol`) and Noir
(`contracts/bridge/aztec/bridge_message`, `contracts/bridge/aztec/pp_hash`) are checked against
those vectors, never against each other. **This README is normative.** A change to any rule below is
a new version (§ Adding v2), never an edit of v1.

## Entry points

| Import | What | Loads Barretenberg |
|---|---|---|
| `@pp/bridge-spec` | `TAGS`, `BN254_P`, `U128_MAX`, `MAX_DEPTH`, `MAX_SUBTREE_DEPTH`, `POOL_SIDE`, `BIRTH_SIDE`, `sha256ToField`, `bridgeDataV1`, `bridgeContentV1`, `exitContentV1`, `ragequitContentV1`, `circomPoseidon1/2`, `changeCommitment`, `aspLeaf`, `buildLeanImt`, `leanImtRoot`, `assertLeanImtMember`, `combineRoots`, `combinedPath`, `bridgeKeysTypedData`, `BRIDGE_KEYS_TEXT`, `deriveClaimKey`, `deriveClaimSalt`, `claimSecretHash`, `SpecRangeError` | no (`claimSecretHash` imports the mirror lazily) |
| `@pp/bridge-spec/cosign` | the exit co-signature digest and exit id (`cosignExitDigestV2`, `cosignExitPreimageV2`, `exitIdOf`, `l2ToL1MessageHash`, `COSIGN_EXIT_V2`, `MAX_L2_TO_L1_MSGS_PER_TX`), also on the root entry | no |
| `@pp/bridge-spec/aztec/asp-record` | the ASP record and its signature's digest (`aspRecordPreimageV1`, `aspRecordDigestV1`, `ASP_RECORD_V1`, `MAX_OBSERVATION_LAG`; § The ASP record signature) | no |
| `@pp/bridge-spec/claim-secret` | the claim-secret mirror of Noir `claim_secret_lib` (`deriveTokenClaimSecret`, `tokenClaimSecretHash`) | yes |
| `@pp/bridge-spec/birth` | `birthLabel`, `birthNullifier`, `siloedBirthNullifier`, `birthId` | yes |
| `@pp/bridge-spec/note-commitment` | `noteCommitment`, `DOM_SEP__PARTIAL_NOTE_COMMITMENT` (§ Birth hashes) | on the first call (async Poseidon) |
| `@pp/bridge-spec/aztec` | the Aztec-side derivations over `@aztec-labs/*`: the hub instance for a factory (`hubInstance`, `hubSalt`), the token instance a hub derives for an ERC-20 (`hubTokenInstance`, `hubTokenConstructorArgs`, `hubTokenSalt`), the factory's `register` message and its words (`registerContentHash`, `registerSecretHash`, `REGISTER_SELECTOR`, `toWord`, `fromWord`, `wordToNoirString`), the Inbox message key of a bridge (`bridgeMessageKey`) and the nullifier its claim emits (`claimNullifier`); the note and message hashes, `linkHashV1`, `validityDigestV1` and the S1 DA codec (§ Aztec hashes and the validity signature) | yes |
| `@pp/bridge-spec/aztec/hub-address`, `@pp/bridge-spec/aztec/hub-token-address` | the two address derivations alone, with extension-carrying imports, for callers Node loads as they are (the web build's testnet pin checks) | yes |

`src/import-guard.test.ts` fails if anything reachable from the root entry imports `@aztec-labs/*`,
or if `./note-commitment` imports more of it than the async Poseidon and the field type.

## Words and hashing

Every preimage is a sequence of 32-byte big-endian words (`abi.encode` of static types).
`H(x) = sha256ToField(x)`: the first 31 bytes of `sha256(x)` read as an integer
(`uint256(sha256(x)) >> 8`), so always below the BN254 scalar field modulus `p`.

Tags are ASCII strings read as big-endian integers, below 2^248 and so also fields. A right-padded
`bytes32("…")` would exceed `p` and match nothing on Aztec.

| Tag | ASCII | Word |
|---|---|---|
| `PP_BRIDGE_DATA_V1` | `pp.bridge.data.v1` | `0x00000000000000000000000000000070702e6272696467652e646174612e7631` |
| `PP_BRIDGE_IN_V1` | `pp.bridge.in.v1` | `0x000000000000000000000000000000000070702e6272696467652e696e2e7631` |
| `PP_BRIDGE_OUT_V1` | `pp.bridge.out.v1` | `0x0000000000000000000000000000000070702e6272696467652e6f75742e7631` |
| `PP_BRIDGE_RAGEQUIT_V1` | `pp.bridge.ragequit.v1` | `0x000000000000000000000070702e6272696467652e72616765717569742e7631` |

| Payload | Words | Bytes | Built by |
|---|---|---|---|
| `TransactParams.data` | `DATA_V1, secretHash` | 64 | Solidity, TS |
| Inbox content | `H(IN_V1, nullifier, changeCommitment, amount)` | 128 | Solidity, TS, Noir |
| Screened public-exit content | `H(OUT_V1, payee, amount)` | 96 | Solidity, TS, Noir |
| Ragequit content | `H(RAGEQUIT_V1, payee, amount, label)` | 128 | Solidity, TS, Noir |

The two exit contents differ in tag and length; each settle function rebuilds its own. Label 0 is
refused in the ragequit content, so an `ExitSettled` label of 0 always means the public exit.

## Widths and rejection names

Every encoder refuses a value outside its width wherever its type can hold the value, under one name
in all three languages: the Solidity custom error, the TS `SpecRangeError.code` and the Noir assert
message. Checks run in argument order.

| Rule | Name | TS | Solidity | Noir |
|---|---|---|---|---|
| `0 < secretHash < p` (TS: also exactly 32 bytes) | `SecretHashOutOfRange` | ✓ | ✓ | does not build data |
| `nullifier`, `changeCommitment` `< p` | `FieldOutOfRange` | ✓ | ✓ | `Field` holds no more |
| `1 ≤ amount ≤ 2^128 − 1` | `AmountOutOfRange` | ✓ | ✓ | `amount != 0`; `u128` holds the cap |
| `payee ≠ 0` | `ZeroPayee` | ✓ | ✓ | ✓ |
| payee word `< 2^160` (TS: exactly 20 bytes) | `PayeeOutOfRange` | ✓ | `address` holds no more | ✓ |
| `0 < label < p` | `LabelOutOfRange` | ✓ | ✓ | `label != 0` |
| `depth ≤ 19` (`MAX_DEPTH`) | `DepthOutOfRange` | ✓ | — | ✓ |
| `index < 2^depth` | `IndexOutOfRange` | ✓ | — | ✓ |
| siblings past `depth` are 0 (TS: exactly 19 siblings) | `SiblingOutOfRange` | ✓ | — | ✓ |
| `root ≠ 0` | `ZeroRoot` | ✓ | — | ✓ |
| `combinedPath`: the subtree path's `depth ≤ 18` (`MAX_SUBTREE_DEPTH`) | `DepthOutOfRange` | ✓ | — | — |
| `combinedPath`: `side` is `POOL_SIDE` (0) or `BIRTH_SIDE` (1) | `SideOutOfRange` | ✓ | — | — |
| `combineRoots`: pool root `≠ 0`; `combinedPath`: a birth-side label's pool root `≠ 0` | `ZeroRoot` | ✓ | — | — |
| the path's root equals `root` | `NotMember` | ✓ | — | ✓ |

TS also refuses any hash or tree input `≥ p` (`FieldOutOfRange`; `poseidon-lite` would reduce it
silently), a tree leaf of 0 (`FieldOutOfRange`; zk-kit treats a zero right child as absent), a tree above
2^18 leaves (`TreeTooLarge`), a path into an empty tree (`EmptyTree`), and a
malformed signature, address or claim key (`InvalidSignature`, `InvalidAddress`, `InvalidKey`). For
a secret input (signature, claim key, claim salt, spent commitment, birth secret) the error carries
its code and field name only: no value, and no input bytes in its message or cause.

Noir's `EthAddress` defers its 160-bit check to the kernel tail, which never sees a payee inside a
content hash; `bridge_message` therefore asserts the payee width itself.

## Checks these libraries cannot make

| Check | Owner |
|---|---|
| `payee ≠ portal` | the portal's `settleRagequit` and `settlePublicExit`; the hub's `ragequit`, `exit_public`, `exit_private` and `exit_private_pair` |
| the claim's recipient | the portal builds `TransactParams`; the hub derives the claim secret from its caller |
| the record's live roots and every label under the one root it matched | the registry's `check_label` and `check_labels`, the token |
| signer and payload of the claim-key signature | `@pp/bridge-core`'s `openBridgeSession` (§ Claim key and salt) |
| at most 2^18 leaves per tree | the bot, which builds the snapshots |

## Claim key and salt

- **Bridge-keys signature**: EIP-712, `bridgeKeysTypedData({ l1Address, chainId, portal })`. Domain
  `{ name: "Label bridge", version: "1", chainId, verifyingContract: portal }`, primary type
  `BridgeKeys { string purpose, string scope, string cost, string warning, address account, address portal }`,
  the four strings being `BRIDGE_KEYS_TEXT`. The chain id and the portal give each deployment its own
  key; the pool's own sign-in signature roots no bridge key. Every byte of the text is part of the
  key. The key lets its holder test whether a guessed Aztec account received one of the account's
  bridges, from the public pool leaves and secret hashes; it claims nothing.
- **Claim key**: `HKDF-SHA256(ikm = r, salt = the 20 raw address bytes, info = "pp.bridge/claim-key/v2", 32 bytes)`,
  where `r` is bytes 0–32 of the 64-byte (EIP-2098) or 65-byte (`v ∈ {0, 1, 27, 28}`, `r ≠ 0`)
  bridge-keys signature.
- **Claim salt**: `OS2IP(HKDF-SHA256(ikm = claim key, salt = "pp.bridge/claim-salt/v1", info = be32(spentCommitment), 64 bytes)) mod p`.
  Deterministic, yet unpredictable without the key: the secret hash is public on Ethereum and the
  amount is public, so a guessable salt would let an observer test candidate recipients.
- **Secret hash**: `compute_secret_hash([derive_claim_secret(salt, recipient)])`; `claimSecretHash`
  computes it through the claim-secret mirror.
- **Authentication is the caller's.** `deriveClaimKey` is a KDF only: `openBridgeSession` checks that
  the signature is `l1Address`'s over the bridge-keys payload before it derives anything, since a
  wrong one derives a key the user cannot reproduce. **A change to that payload, or to either
  derivation, is a new key version** (a new `domain.version` and info label), never a regeneration.
- This package never logs or persists `r`, the key or the salt.

## Birth hashes

Aztec Poseidon2 with frozen `u32` separators, in TS (`@pp/bridge-spec/birth`) and Noir
(`pp_hash::birth`); Solidity never computes them.

| Value | Inputs | Separator |
|---|---|---|
| `label′` | `[token, owner, amount, birth_secret]` | `0x70626c31` (`pbl1`) |
| inner birth nullifier | `[owner, birth_secret]` | `0x70626e31` (`pbn1`) |
| birth id | `[label′, birth_secret]` | `0x70626931` (`pbi1`) |
| request label | `[token, birth_secret]` | `0x70726c31` (`prl1`) |
| inner request nullifier | `[birth_secret]` | `0x70726e31` (`prn1`) |
| request key hash | `[key]` | `0x70726b31` (`prk1`) |
| inner request validity nullifier | `[commitment, key_hash, intake]` | `0x70727631` (`prv1`) |
| inner request completion nullifier | `[commitment]` | `0x70726331` (`prc1`) |
| sealed request secret | `[shared]` | `0x70727331` (`prs1`) |
| inner sealed request validity nullifier | `[commitment, key_hash, intake, eph_x]` | `0x70727632` (`prv2`) |
| inner request ephemeral nullifier | `[eph_x]` | `0x70726531` (`pre1`) |

The first three are a shield's birth; the rest are a payment request's, in their own domains so a
request's label is never a shield's. A sealed request's `birth_secret` is `requestSecret(shared)`, where
`shared` is aztec's app-siloed ECDH secret between the opening's ephemeral key `E` and the birth intake's
address, which the intake recomputes from `E.x`; its opening pushes `prv2` and its payment `prc1` and
`pre1`. `prn1` and `prv1` belong to the earlier request, whose opening announced the secret to the
intake. The protocol silos each inner nullifier by the token's address; `siloedBirthNullifier`,
`siloedRequestNullifier`, `siloedRequestValidity`, `siloedRequestSealedValidity`,
`siloedRequestCompletion` and `siloedRequestEphemeralNullifier` return the values that appear on chain.

Every labelled note's first hash round is its commitment,
`poseidon2_hash_with_separator([owner, label, randomness], 568912195)` under aztec-nr's
`DOM_SEP__PARTIAL_NOTE_COMMITMENT` (Noir `pp_hash::birth::note_commitment`, TS
`@pp/bridge-spec/note-commitment`). A request's `RequestOpened` event carries the commitment with its
label and randomness, so a reader recomputes it for an address. Zero is accepted for every input, and
an out-of-range randomness is refused without its value.

## Label paths

`LabelPath { index, depth, siblings[19] }` is `@zk-kit/lean-imt`'s proof format: `depth` counts
siblings (a lone left child is promoted unhashed, so it is not the tree height), bit `i` of `index`
is 1 when the node is the right child at level `i`, and siblings past `depth` are 0. Nodes are
`circomPoseidon2(left, right)` and leaves are `aspLeaf(label) = circomPoseidon1(label)`; an empty
tree's root is 0 and admits nothing. Noir loops over all 19 levels, orders each pair by its index
bit, hashes once and keeps the parent only below `depth`; its cost is in `pp_hash/README.md`.

The registry's root is `combineRoots(poolRoot, birthRoot)`, the two lists' roots hashed as one
pair. `combinedPath` extends a path inside one list (depth at most `MAX_SUBTREE_DEPTH`) by that
level: the other list's root is the sibling at `depth` and `side` is the direction bit, so one path
of depth at most 19 proves a label in either list against the one root.

Known limits:

- **A path proves membership, not position.** Equal siblings leave that level's direction bit free.
  Nothing derives a position or a nullifier from a path, and callers hash `hash_1([label])`
  themselves. Revisit if a caller needs an authenticated position or accepts a prover-chosen leaf.
- **Trees above 2^18 leaves are refused**, since an old leaf could then need depth 19. Revisit before
  either tree nears the cap; raising it changes circuit cost and the witness.

## Exit co-signature (cosign v2)

A settle pays only when a key registered in the generation's `TeeRegistry` signed this digest for that
exact message and exit (`./cosign`, also exported from the root):

`digest = sha256(abi.encode(COSIGN_EXIT_V2, teeRegistry, archiveRoot, messageHash, exitId))`, 160 bytes,
the full `sha256` (not `sha256ToField`).

| Word | Value |
|---|---|
| `COSIGN_EXIT_V2` | `pp.bridge.cosign.exit.v2` = `0x000000000000000070702e6272696467652e636f7369676e2e657869742e7632` |
| `teeRegistry` | the registry the portal names, left-padded |
| `archiveRoot` | `archiveAt(checkpointNumber)`, where `0 < checkpointNumber ≤ getProvenCheckpointNumber()` and the root is non-zero (checkpoint 0 holds the genesis archive) |
| `messageHash` | Aztec's `sha256ToField(hub ‖ rollupVersion ‖ portal ‖ chainId ‖ content)`, packed 32 + 32 + 20 + 32 + 32 bytes (`l2ToL1MessageHash`) |
| `exitId` | `sha256(abi.encode(l2TxHash, indexInTx))` (`exitIdOf`): the exit's L2 tx hash, a field element, and the message's index among the tx's L2→L1 messages, below `MAX_L2_TO_L1_MSGS_PER_TX` (8) |

The signature is 65 bytes `r ‖ s ‖ v` over the raw digest (no EIP-191 prefix), `v ∈ {27, 28}` and
`s ≤ n/2`; the portal recovers it with OpenZeppelin `ECDSA.recover`. No Outbox leaf is bound: the portal
records `exitPaid[exitId]`, so one exit pays at most once, at whichever leaf carries its message. A tx hash
commits to the tx's nullifiers, so no two txs share one. `messageHash` binds the hub, rollup version,
portal, chain id, payee, amount and label. The enclave, not L1, proves the exit's transaction is in
`archive(checkpointNumber)` and derives `exitId` from it; L1 does not relate the checkpoint to the Outbox
epoch, since the rollup's checkpoint-to-epoch log is circular and would void a signature kept for later.

`vectors/cosign-gen.ts` writes `vectors/cosign-v2.json` (`vectors:cosign`, `vectors:cosign:check`):
- `exitIds`: the tx hash at 0 and at p − 1, every message index, then seeded rows;
- `cases`: two edge rows and twelve seeded, each signed with viem's RFC 6979 and carrying its signer, never its key;
- `rejections`: inputs every implementation refuses, with the error code.

Row `i` of a section draws `sha256(seed ‖ be32(j))`, `seed = sha256("pp.bridge.vectors.cosign.v2." ‖ section ‖ be32(i))`.
Read by `src/cosign.test.ts`, bridge-core's `src/client/cosign-vectors.test.ts` (against the Aztec SDK),
`tee-signer` and `contracts/bridge/evm/test/CosignV2.t.sol`. `vectors:mutate -- --suite cosign-ts` and
`--suite cosign-sol` flip one row per section and require exactly that section's test to fail, naming it.

## Aztec hashes and the validity signature

`@pp/bridge-spec/aztec` mirrors the protocol and aztec-nr hashes a labelled note and a claim go through, in the
order a transaction applies them: `labelledNoteHash` (the note commitment, then `compute_note_hash(slot,
[commitment, value])`), `siloedNoteHash`, `noteHashNonce` (the tx's first nullifier and the note's index),
`uniqueNoteHash`, `noteNullifier` (`[uniqueNoteHash, nhkApp]`), `siloedNullifier`, `messageNullifier` (an L1→L2
message's, one-field secret), `noteCompletionLogTag` and `siloedPrivateLogTag`. Keystone binds each to the
pinned aztec-nr through the `noteHash`, `messageNullifier` and `logTag` vectors.

A validity signature (S1) covers one transaction and token. Both digests are full `sha256` over 32-byte words:

- `linkHashV1 = sha256(abi.encode(LINK_V1, chainId, rollupVersion, teeRegistry, teeL2Recipient, hub, token,
  portal))`. The three Aztec addresses are nonzero field elements; `chainId` starts at 1.
- `validityDigestV1 = sha256(abi.encode(VALIDITY_V1, kind, linkHash, anchorBlockHash, H(requiredNullifiers),
  H(siloedNoteHashes), H(exitMessageHashes)))`. `kind` is the transaction's kind as one word: screened 1,
  ragequit 2, claims 3 (`VALIDITY_KINDS`). `H` is the `sha256` of a list's words, `sha256("")` when empty.
  The lists hold field elements: 1 to 64 nullifiers, up to 64 note hashes and up to 8 exit message hashes.
- The enclave signs the digest raw, 65 bytes `r ‖ s ‖ v`, as it signs an exit. The published record carries the
  signing key's 64 bytes `x ‖ y` in place of its address; `publishedValidityV1` builds it from the enclave's answer
  and refuses a signature that does not recover to the named signer.
- Only a screened S1 expires: its transaction must land by `anchor.timestamp + SPEND_WINDOW` (600 s, inclusive,
  as the protocol checks a transaction's expiry), which `validityExpiredV1` states once for every reader.

The token publishes an S1 as private logs under the raw tag `pp.bridge.validity.da.v1`, which the protocol
silos by the token (`validitySiloedTagV1`). In effect order, the logs under that tag are a header and then
the payload's chunks:

- The header is `[tag, VALIDITY_V1, chunkCount, payloadLength, payloadHash]`, where `payloadHash` is
  `poseidon2(payload)` under the separator `"pvp1"`.
- Each chunk holds up to 15 payload fields, at most 15 chunks per call.
- The payload is `linkHash` as high and low 128 bits, `anchorBlockHash`, the kind's word, the signer key's four
  128-bit halves (`x` then `y`, high first), `registrationLeafIndex`, `r` high and low, `s` high and low, `v`, then
  each list as its length followed by its items: 18 fields for the smallest S1 (3 logs), 153 for the largest (12).

`decodeValidityLogsV1` refuses the transaction (`DaMalformed`) unless every log under the tag is that header
and exactly its chunks, with exact lengths and a matching hash, and unless the payload decodes to one record.
`validityLogCountV1` (the package root, which loads nothing that loads `@aztec-labs/*`, so a page can import it at startup)
gives the number of logs from the lists' sizes alone. Keystone's `validity` vectors bind
`pp_hash::validity_da`, the layout the token's `emit_validity` publishes, to the header and chunks here, its
payload hash included, and `pp_hash::validity`'s decoder to each payload's record, digest and signature.

## The ASP record signature

An ASP key signs what it observed, laid out as the ASP root registry's `RootRecord` and bound to one
deployment (`@pp/bridge-spec/aztec/asp-record`). The digest is the full `sha256` of a 384-byte preimage, twelve 32-byte
words in this order, each value big-endian in its word as `abi.encode` lays out a `uint256`:

| Word | Value | Range |
|---|---|---|
| 0 | `ASP_RECORD_V1`: the ASCII `pp.bridge.asp.record.v1` read as a big-endian integer | fixed |
| 1 | `chainId`, the L1 chain | 1 to 2²⁵⁶ − 1 |
| 2 | `rollupVersion` | 0 to 2²⁵⁶ − 1 |
| 3 | `registry`, the registry's Aztec address, as its 32 bytes | 1 to p − 1 |
| 4 | `sequence` | 0 to 2⁶⁴ − 1 |
| 5 | `poolRoot` | 1 to p − 1 |
| 6 | `birthRoot` | 0 to p − 1 |
| 7 | `l1Block`, the Ethereum block the pool's root was read at | 0 to 2⁶⁴ − 1 |
| 8 | `rootTime`, that block's time | 0 to 2⁶⁴ − 1 |
| 9 | `root` | 1 to p − 1 |
| 10 | `priorRoot`, a replaced root still live, or 0 | 0 to p − 1 |
| 11 | `signedAt`, the Aztec time of the signature | 0 to 2⁶⁴ − 1 |

Words 4 to 10 follow the registry's `RootRecord`, field for field and in its storage order. The digest
refuses a value outside its range and checks no relation between words: what makes a record live, `root =
combineRoots(poolRoot, birthRoot)` included, is the verifier's rule. The signature is 65 bytes `r ‖ s ‖ v`
over the raw digest (no EIP-191 prefix), `v ∈ {27, 28}` and `s ≤ n/2`; a verifier refuses any other form.

`vectors/asp-record-gen.ts` writes `vectors/asp-record-v1.json` (`vectors:asp`, `vectors:asp:check`):
- `cases`: every word at its smallest, then at its largest, then four drawn records, each with its preimage,
  digest, signer and signature (viem's RFC 6979);
- `rejections`: the smallest record with one word past one bound per row, with the error code.

Read by `src/aztec/asp-record.test.ts`, bridge-core's `src/client/validity-request/asp-record.test.ts`, and
`contracts/bridge/evm/test/AspRecordV1.t.sol`, which builds each case's preimage from the words and this
section's layout, then checks the digest with the `sha256` precompile, the signature's form, and the signer
with `ecrecover`. The TypeScript test also rebuilds each preimage with viem's ABI encoder.

## Vectors

`vectors/gen.ts` builds one deterministic corpus and renders it twice: `vectors/v1.json` and the
keystone's `contracts/bridge/aztec/keystone/src/vectors_v1.nr`. Seeded cases come from
`sha256("pp.bridge.vectors.v1" ‖ section ‖ be32(i))`; signatures use viem's RFC 6979 signing.
`vectors/spike.ts` holds independent anchors (circomlibjs and zk-kit outputs, including two paths
from a 131,073-leaf tree) copied into the corpus.

| Section | Vectors | Read by |
|---|---|---|
| `tags` | 4 | TS, Solidity, Noir (no data tag) |
| `data` | 66 | TS, Solidity |
| `in`, `out`, `ragequit` | 73, 69, 71 | TS, Solidity, Noir |
| `rejections` | 50, each tagged with the languages whose types hold its input | TS, Solidity, Noir |
| `hash1`, `hash2`, `commitment`, `aspLeaf` | 20, 19, 17, 17 | TS, Noir |
| `leanImt` | 31: every leaf of 1-, 2-, 3-, 4-, 5- and 7-leaf trees, two of 11, the anchor paths | TS, Noir |
| `combinedRoot` | 16 | TS, Noir |
| `bridgeKeys` | 6: chain ids 1 and 2^53 − 1, then drawn accounts and deployments, each with its EIP-712 digest | TS |
| `claimKey`, `claimSalt` | 7 (one bridge-keys signature in three forms, each row with its signer and deployment), 8 | TS |
| `claimSecretHash` | 8 | TS, Noir |
| `birth` | 12 | TS, Noir (the siloed nullifier through the protocol's silo helper) |
| `request` | 12: a request's label, nullifier, key hash, validity and completion, plain and siloed; birth secret and key at 1 and p − 1, eight drawn | TS, Noir |
| `sealedRequest` | 14: a sealed request's secret, label, key hash, validity and ephemeral nullifier, plain and siloed; the shared secret and the ephemeral x at 0, 1 and p − 1, eight drawn | TS, Noir |
| `registerSigner` | 12: `register_signer` leaves; the first is the key of the real Nitro attestation as `NitroRealFixture`'s registry sends it, then the largest chain id, rollup version, registry, recipient and index Aztec's actors hold, then drawn keys | TS, Solidity (the first, through `TeeRegistry`), Noir |
| `noteCommitment` | 18: 0, 1 and p − 1 for each input, a small fixed row, eight drawn | TS, Noir |
| `noteHash` | 18: the anchor (labelled_token's frozen note), 0, 1 and the maximum for slot, value and note index, p − 1 for contract, first nullifier and nhkApp, five drawn | TS, Noir |
| `messageNullifier` | 14: 0, 1 and p − 1 for the message hash and the secret, contract p − 1, six drawn | TS, Noir |
| `logTag` | 14: 0, 1 and p − 1 for the tag and the contract, seven drawn | TS, Noir |
| `linkHash` | 16: a fixed row, the bounds of each word with the chain id and rollup version inside the field, five drawn | TS, Noir |
| `linkHashWide` | 4: a chain id and a rollup version at p and at 2^256 − 1, which L1 allows and no Aztec reader holds | TS |
| `validity` | 18: the smallest and largest lists, two-chunk and three-chunk payload edges, every kind, extreme anchors, link hashes and leaf indices, three drawn; each signed, with its signer key, DA payload and header | TS, Noir (the header and chunks, then the decoded record, digest and signature) |
| `validitySignature` | 10: an S1's `r ‖ s`, each verified under the published key without recovering it, and each payload re-encoded to itself | TS, Noir |
| `validityDiscovery` | 37: a transaction's S1 logs and effect as discovery reads them, with the reader's view of the S1's anchor and of the block that carries the transaction, check by check in its order, each with its first refusal, 0 when taken, or 0xff when a registration witness the reader's node returns does not hold, which fails the read (Noir runs those rows as tests of their own) | TS, Noir |
| `blockHeader` | 5: block headers and their `hash()`, which an S1's `anchorBlockHash` is | TS, Noir |

Plus `counts` and `noirTests` (the generated Noir test names). Each suite writes its required
sections, sizes and rejection names by hand, so a generator that drops a vector together with its
count still fails:

- TS: `src/vectors.test.ts` (one test per section; `BRIDGE_SPEC_VECTORS` points it at another copy).
- Solidity: `contracts/bridge/evm/test/BridgeMessageV1.t.sol`, through a read-only `fs_permissions`
  grant on `packages/bridge-spec/vectors`.
- Noir: `vectors:nargo` runs keystone once and requires every v1 test by name.

`vectors:mutate -- --suite ts|sol|nr` runs a suite against a control copy, which must pass, then
against a copy with one expected value flipped per section (one rejection name swapped), where every
section's test must fail naming that vector. The TS run reads each failure by its error's message
(`vectors/vitest-messages.ts`), never by its stack: Bun can write an unread error's stack during a
garbage collection without the message, and `vectors/mutate.test.ts` reproduces that. The unit tests also hold frozen known answers computed
by independent code (RFC 5869, WebCrypto HKDF, viem `encodeAbiParameters`); those never regenerate.

| Command (`bun run --cwd packages/bridge-spec …`) | CI job |
|---|---|
| `vectors` | — (writes both files; commit both) |
| `vectors:check` | unit tests (both files equal a fresh generation, byte for byte) |
| `vectors:cosign:check` | unit tests (`cosign-v2.json` equals a fresh generation) |
| `vectors:asp:check` | unit tests (`asp-record-v1.json` equals a fresh generation) |
| `vectors:mutate -- --suite ts`, `-- --suite cosign-ts` | unit tests |
| `vectors:mutate -- --suite sol`, `-- --suite cosign-sol` | forge (needs Foundry 1.7.1 on `PATH`) |
| `vectors:nargo`, `vectors:mutate -- --suite nr` | nargo (needs the Aztec toolchain: `AZTEC_HOME`, else `~/.aztec/versions/<pin>`) |

Each night, `bun packages/bridge-spec/vectors/fresh.ts` builds corpora from four consecutive seeds
(`FC_SEED`, `FC_RUNS_SCALE=4`), which redraw the seeded rows and the fixed edge rows' other fields,
and the Solidity and Noir suites must pass each one. Every seed is printed with its replay command.

Regenerating is for new vectors only. If a v1 output changes, an implementation changed, and that
is a bug or a v2.

## Adding v2

New tags (`pp.bridge.….v2`), new functions beside the v1 ones (`…V2` in TS and Solidity, `*_v2` in
Noir), a new `vectors/v2.json` with its own hand-written requirements in each suite, and new info
labels for any changed key derivation. v1's tags, functions and vectors stay as they are while any
deployed contract can still produce or consume a v1 message.
