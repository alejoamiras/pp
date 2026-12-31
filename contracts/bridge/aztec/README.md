# Bridge L2 contracts (Noir)

L2 contracts for the any-ERC-20 bridge: `token_bridge_hub` — one hub per generation, bound
at construction to `[token_class_id, l1_factory, registry, tee_registry, tee_l2_recipient]`. A checked
hub names an enclave registry and its L2 recipient, and its tokens' discovery takes a protected output
only under an S1 of the link they name; an unchecked hub holds zero for both, and its tokens store every
protected output as a note. It consumes the factory's `register`
message (sender-keyed to the factory, the portal inside the content), derives and publishes the
token's L2 `LabelledToken` (`deployer = hub`, `salt = erc20`, minter = hub, the hub's ASP registry
in its constructor) and mints into it from a pool withdrawal's bridge message (`claim_from_pool`:
the claiming account is the recipient, the note keeps the pool's label, and the token delivers it
under the claimer's own secret). `ragequit` burns a
label's notes and sends the portal the message that pays an Ethereum address, with a public
`RagequitTicket` that names no Aztec account; every refusal comes before the burn. A transaction's
fee payer is public, so a ragequit paid from the holder's own Fee Juice names the holder: pay it
through a fee-paying contract. `exit_public` burns the caller's public balance, which the token's
checked `unshield` fills, and sends the portal the label-0 exit message with a public
`PublicExitTicket`; its refusals also come before the burn, and the burn names the caller. On a
generation with a policy signer a public exit carries no S1, so the enclave refuses to co-sign its
settle and it is never paid. The client (`@pp/bridge-core`) builds none where its manifest names a
signer or is off chain 31337.
`exit_private` sends the same message and ticket from the caller's notes in one private call: the
token's `burn_checked_for_exit` applies `unshield`'s registry check, and its public steps run as the
token and the hub, so a transaction paid through a fee-paying contract names no Aztec account.
`exit_private_pair` does the same for two of the caller's labels: the token's `burn_checked_pair`
checks both against one root read, and one message and one ticket carry their sum, so no public call
names either part. The transaction's landed note hashes and nullifiers are public, as for any
transaction: for a pair alone in its transaction their counts can show it is a pair (more than 8
notes spent, or two changes) and, with outside knowledge of the notes, narrow the split.
`register_token` is the hub's only registration entrypoint; its consume and publish run on the
local network (`test:hub`), since the TXE cannot publish. `claim_secret` and `register_hash` are the shared derivation libraries; `keystone` pins
them against their TypeScript and Solidity mirrors. `bridge_message` (the v1 bridge contents)
and `pp_hash` (circom Poseidon, label paths, birth hashes, the S1's DA layout) implement the wire format that
[`packages/bridge-spec`](../../../packages/bridge-spec/README.md) specifies; keystone runs its
generated `src/vectors_v1.nr` against them.

Each hub, token and ASP registry constructor sets its instance's class-update delay to about ten years
(`asp_registry::update_lock`). Only an instance can schedule its own class update, and none of these
contracts has a call that does: `scripts/check-no-class-update.sh` refuses any source that names the
protocol's instance registry, except `update_lock`'s `set_update_delay` call and the three lock tests'
read of the delay. The generation deploy and the
guardian's open check refuse a hub, or a non-zero ASP registry, without the lock or with an update
scheduled (`@pp/bridge-core`'s `classLockFault`); the deploy also refuses a registry of any class but the
committed one.

`labelled_token` is the token every note of which carries a deposit label; its
surface, budgets and network suite are described in [`@pp/labelled-token`](../../../packages/labelled-token/README.md).
`bridge_stub` is its test-only minter: the TXE suite and the network suite deploy it in the hub's
place. The TXE runner rebuilds a crate, and the artifacts it stages, before running its suite. An
artifact a suite reads in place by path is not rebuilt (the hub's tests read `labelled_token` and
`asp_registry` this way), so compile that crate after editing it.

## Toolchain — the pinned 6.0.0 nargo

The crates pin aztec-nr and `compressed_string` (`aztec-labs-eng/aztec-nr`) at the `v6.0.0` tag: the `@aztec-labs/*` version, which the
local network runs (the `@aztec-foundation/*` packages carry their own number). Every
manifest names aztec-nr by the identical URL, with no trailing slash: a different spelling makes
Nargo build a second `aztec` crate. A mismatched toolchain fails with a flood of macro errors
(`cannot find self`, `Could not resolve 'at'`). Always compile via `scripts/compile.sh`, which
selects it:

```bash
scripts/compile.sh            # AZTEC_HOME defaults to ~/.aztec/versions/<the @aztec-labs/aztec.js pin>
scripts/compile.sh --check    # CI: a rebuild must reproduce the committed class id (program hash) and ABI
```

The committed `token_bridge_hub/target/*.json` is a build input for `@pp/bridge-core`
(`src/artifacts.ts`) and the local-network harness; a class-id shift there is a new generation,
never a re-pin of a deployed hub.

## Tests

- **TXE**: `scripts/run-txe-tests.sh` rebuilds the crate (the suite deploys the contract from its
  `target/` artifact), runs its Nargo suite against a TXE server whose dependencies are the
  committed mini-project `txe-server/` (frozen lockfile — never an ad-hoc `bun add`), and requires
  every test named in `token_bridge_hub/txe-manifest.txt` to have passed. `token_bridge_hub/txe-ts-map.md` maps every cross-boundary
  property to its L1 / TS counterpart. The TXE cannot run the protocol registry publish
  (`publish_contract_instance_for_public_execution`) and a TXE block carries no L2→L1 message, so
  the hub network suite (`bun run --cwd packages/bridge-core test:hub`) is the gate for both.
- **Sole-consumer invariant** (two consume sites, `_bind` and `claim_from_pool`, none in a path
  dependency; no nullifier push in the hub or a path dependency but the labelled-token pushes the
  script exempts, each pinned by its function header and statement: those in private entrypoints,
  which run as the token, and one in a TXE test; the claim's recipient, portal, commitment, secret
  and content are pinned), checked by `scripts/check-sole-consumer.sh`. The script is a static
  tripwire over the source text, not a proof: the TXE cases prove the semantics, and it pins the
  dataflow they rely on.
- **Keystone**: the register hash (Solidity ↔ Noir ↔ TS) is pinned in
  `contracts/bridge/evm/test/Keystone.t.sol`, the `keystone` crate and
  `packages/bridge-spec/src/aztec/register-hash.test.ts`; the claim secret (Noir ↔ TS) in the `keystone`
  crate and `packages/bridge-spec/src/claim-secret.test.ts`. The v1 bridge, exit and ragequit
  contents are bound by `packages/bridge-spec`'s vectors.

## ASP root registry — `asp_registry`

`AspRootRegistry` holds the latest ASP roots on Aztec in one record: `pool_root` (Ethereum's ASP root
at `l1_block`, comparable there by anyone), `birth_root` (labels born on Aztec), `root =
hash_2([pool_root, birth_root])`, which `post_root` computes, `root_time`, the timestamp of the
Ethereum block the poster read, and `prior_root`, the root of the record this one replaced while it is
still live. A token checks a label with one private call, `label_check::check_label`: it reads the
record at the transaction's anchor, sets the expiry, and proves `hash_1([label])` is under `root` or
`prior_root` with `pp_hash`'s LeanIMT path: up to 18 levels inside either list's tree, then the level
that joins it to the other list's root. A depth-0 path joins nothing and is refused. An unshield then
re-checks in public, with `assert_live`, that the root it matched is still the record's `root` or
`prior_root`.

The constructor takes the admin, the poster, the birth intake, the ASP key that signs the registry's
records (`asp_signer`, an L1 address) and its window in seconds (`asp_window`). It refuses a zero key, a
key wider than 160 bits and a zero window, and stores neither: the registry's address binds both through
its initialization hash, and a verifier reads them from the address's preimage.

Beside the record, `post_root` stores the length of each list (`ListSizes`, read with `get_sizes`),
in a fixed slot outside the declared storage: the token, hub and probe artifacts embed the registry's
storage layout, which their class ids hash. A LeanIMT root does not fix its list's length, so a client
needs the length to refuse a list collapsed into inner nodes; no contract reads it.

Posting rules: exactly the next `sequence`; `pool_root != 0`; `l1_block` and `root_time` never go
back; a repeated `l1_block` keeps its `root_time`; `root_time <= now`; `now - root_time <= 1800 s`;
`pool_size != 0`; `birth_size` is 0 exactly when `birth_root` is; neither length exceeds 2^18; a list
keeps its length while its root stays the same as the current record's. A root replaced and then
restored is compared with nothing, so it may return at another length.

The prior: `post_root` takes `keep_prior`, and keeps the current `root` as the new record's
`prior_root` only when `keep_prior` equals it and neither list is shorter. Otherwise `prior_root` is 0
and the post retires every earlier root at once; a shorter list dropped a leaf, so it retires whatever
`keep_prior` says. A re-post of the same lists that keeps carries the live prior forward instead of
naming itself. So one post that only adds leaves keeps the root before it, a second post drops that
one, and a post that removes a leaf leaves only its own root. The bot keeps exactly when neither list
dropped a leaf of the record.
The repeated-block rule catches a bot bug, not a dishonest poster, which can raise the block instead.
It also means block 0 can never be posted, first or after a reset, and that after an Ethereum reorg
the replacement block must still carry a time no earlier than the last post's.

What each key can do:

- **Poster.** Post records within those rules. It can approve any Aztec-born label (`birth_root`),
  post a `pool_root` that differs from Ethereum's (visible to anyone who compares), post a length
  other than its list's (a collapsed list then passes the client's check), restore an earlier root at
  another length, keep a prior after a post that drops one label and adds another (the lengths hold,
  so the dropped label stays spendable against the prior until a post that does not keep it), or stop
  posting, which leaves both roots spendable. It cannot change the poster, the admin or the birth
  intake, and nothing here can mint, burn, move notes or block a claim or a ragequit.
- **Admin.** Replace the poster and set the birth intake (zero pauses shields). Replacing the poster
  clears both roots, the lengths, the block and the time for later anchors, at the sequence after the
  record it replaces, so a post prepared against that record can no longer land. Two resets in flight
  land in either order; each advances the sequence, and the one that executes last sets the poster.
  A new or zero intake
  applies to shields anchored after it: a shield anchored earlier still announces to the old intake
  until its transaction expires. It cannot post unless it makes itself poster, and nobody can change
  the admin.

Events: `post_root` emits `RootPosted` (`RootRecord`'s fields in order, then `ListSizes`'), `set_poster` emits
`PosterChanged` (the cleared record's sequence and the new poster) and `set_birth_intake` emits
`BirthIntakeChanged`. They keep the order of several updates in one block for a watcher; storage
stays the authority, and nothing on chain reads them.

Time: a checked spend expires `SPEND_WINDOW` (600 s) after its anchor; a shield, which reads the birth
intake, `INTAKE_WINDOW` (1800 s) after its own. A request opening reads the intake too but announces
nothing, so it keeps the wallet's default expiry; its payment reverts unless that intake is still the
registry's. No record ages out: `root_time`
bounds only how late a post may land, and if posts stop, both roots of the last record stay spendable.
Claims and ragequits never read the registry.

Known limits:

- No age limit, so the registry fails open: if posts stop, a label revoked on Ethereum since the last
  post stays spendable here, for as long as no post lands. Ethereum's pool accepts exactly its latest
  root and has no age limit either; only that missing limit is shared, and accepting two roots is
  this registry's own choice.
- Two live roots: a checked spend proven before a post that only adds still lands, against the prior.
  A label dropped by a post stops proving at once, since that post retires the prior; the poster's
  keep is trusted only as far as the lengths, as above.
- `birth_root` has no Ethereum counterpart, so no watcher can compare it: the registry takes the
  poster's value. Only `pool_root` can be compared, with `root_time`, against Ethereum at `l1_block`.
- An unshield reverts if its root, when it executes, is neither the record's `root` nor its
  `prior_root`, whichever list holds its label: after a post that removes a leaf, or two posts since
  its proof. A root that was replaced and then restored, even across a poster rotation, passes again.
  Its public step names the root it matched, so it shows whether its proof used the prior.
- A checked spend's published expiry is exactly `anchor + 600`: below the PXE's 1800 s expiry step,
  it survives exactly, and marks the transaction as a checked spend of this token to anyone who reads
  it, unless another bound in the same transaction is earlier. Shields use one of the PXE's steps, so
  they share their offset with every transaction whose expiry is 30 to under 60 minutes away.
- Either list admits any label, so the poster can admit a label the Ethereum ASP revoked by putting
  it in the birth list, and the ASP a birth label by putting it in its own.
- A lost or stolen admin key cannot be replaced on chain; recovery is a new registry and a new token
  generation.
- While one tree's root is zero, a successful checked spend shows which tree it used.

Tests: `scripts/run-txe-tests.sh --crate asp_registry` and `--crate asp_registry_probe` run the names
in each crate's `txe-manifest.txt`. `asp_registry_probe` is a test-only contract that calls the
library the way a token does.
