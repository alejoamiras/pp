# @pp/label-paths

Browser-safe helpers for checking a label against the ASP registry on Aztec. The package imports
only `@pp/bridge-spec`'s root entry: no Aztec package, no viem, no `node:` module.

## What a client does

1. Read the record at the block the proof will anchor to:
   `readRootRecord({ aztecNode, registry, at: anchorBlock })`. `registry` is the address's
   `AztecAddress.toString()` (`0x` and 64 lower-case hex digits). `readRootRecord` refuses a
   registry of any class but `REGISTRY_CLASS_ID` before reading a slot: it asks the node for the
   contract at the anchor block and throws `RegistryClassError` (`found` is the class id, or null
   when the address holds no contract). The record carries the pool list's root, the root spends
   prove against (`registryRoot(poolRoot)`), the prior root a post kept (`priorRoot`, 0 once
   retired) and the list's length, all read at one block's height and hash, so a reorg during the
   read throws rather than mixing two blocks. A record whose fields the registry could not have
   written together throws `SnapshotError("RootMismatch")`. A request that fails in transport, as on
   a kept-alive connection the node closed, is tried twice more, after 250 ms and then 1 s, at the
   same block and asking for a fresh connection; a timeout, an HTTP status or a node error is not.
   Pass `signal` to abort the read, waits included, with its reason. A failed request's error names
   the JSON-RPC method, why in fixed words (an HTTP status, a JSON-RPC error code or a runtime's
   error code) and the attempts made; no error quotes the node's URL or a server's text.
2. Fetch `GET <bot>/v1/snapshots/<record.sequence>`. A 404 means the server does not hold that
   sequence: read the latest record and retry. A cleared record (`poolRoot` 0, after the admin's
   `set_poster`) names no posted list: wait for the next post instead of fetching.
3. `parseAspSnapshotUnverified(await res.json())` checks every field and builds no tree. Compare its
   root and length with the record's, then call `cache.verify(snapshot)`: it builds the list's tree,
   or reuses the one kept for its root, before any label is looked up, and throws
   `SnapshotError("RootMismatch")` for a list that does not build to its root.
4. `cache.check(record, snapshot, label)` on one long-lived
   `new LabelPathCache({ onProgress })`, by the same rules as the registry's `check_label`:
   - The snapshot's root is compared with the record's. A mismatch is `{ state: "STALE_ROOT" }`:
     fetch the record's own sequence.
   - No record ages out. A path built for `record.root` proves while that root is live: it is the
     record's root, or a later record's `priorRoot` after a post that only added. Ask a later record
     with `provesAgainst(later, root)`; a post that removes a leaf, or a second post, retires it.
   - The list's length is compared with the record's. A list of another length throws
     `SnapshotError("SizeMismatch")` before anything is hashed.
   - The list's tree is built, or taken from the cache, before the label's leaf is looked up; after
     `verify` that builds no tree. A hit is `ACTIVE` with the path to pass to the contract: the path
     in the pool tree, then the registry's top level. A miss is `ABSENT`. A list that does not build
     to its root throws `SnapshotError("RootMismatch")`, whatever the label.
   - The cache keeps one tree, the last one verified, by its root. A later snapshot with the same
     root and the same list (a re-post) costs no rebuild. The tree is dropped once the record's
     root, or a verified snapshot's, moves on.
5. `onProgress(hashed, total)` reports each build's hashes against its exact total; a Web Worker can
   forward it. It runs inside the build, so it must not call `check` or `verify`.

`registryRoot(poolRoot)` is `hash_2([poolRoot, 0])`. In every path the pool root is the left child
and its sibling is 0, a node no label path ends at, so a path that puts a label right of the pool
root proves nothing.

## What `ABSENT` means

`ABSENT` means the label is not in the list the record commits to, by root and length. A root alone
does not fix its list: a list collapsed into inner nodes builds to the same root and hides labels.
Its length differs, so it is refused. The same root and length mean the same list, unless the hash
(circom Poseidon over two inputs) has a collision, or an inner node is 0, which needs a preimage
of 0.

The record commits the length the poster saw. A server that only hands out snapshots cannot hide a
label. The poster is still trusted: if the ASP feed it reads lied when it posted, the record holds
that list's length and the client cannot tell. The client also trusts the Aztec node it reads the
record from. In production the ASP itself posts.

## With a verified snapshot

`parseAspSnapshot(json)` builds the tree and checks the root. On its result,
`labelState(record, snapshot, label)` gives `ACTIVE`, `ABSENT` or `STALE_ROOT` by the
same rules, the length included, and `pathFor(snapshot, label)` gives the path. Each builds the tree
again on every call, a found label's included: a caller that holds a verified snapshot pays one
list's build per lookup.

## Wire format

A snapshot is a JSON object with exactly `sequence`, `poolRoot` and `poolLeaves`, every number a
decimal string. Leaves are tree leaves, `hash_1(label)`, in the ASP's order.

## Tests

`bun run --cwd packages/label-paths test`. `test/fixtures/mock-asp.json` comes from the pool's mock
ASP: `bun run --cwd packages/label-paths fixture <privacy-pools checkout>/packages/mock-asp`.
