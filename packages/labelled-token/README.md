# @pp/labelled-token

The labelled token's artifact and its tooling. The contract lives in
[`contracts/bridge/aztec/labelled_token`](../../contracts/bridge/aztec/labelled_token): an Aztec 6.0.0
token whose every note is private and carries a deposit **label**. Value enters only through the bridge's
mint and leaves only through the bridge's burns; the token has no public balance.
Stage A is the hold-and-leave surface; stage B adds spends checked against the ASP root registry
([`asp_registry`](../../contracts/bridge/aztec/asp_registry)).

| Function | Caller | Effect |
|---|---|---|
| `constructor(name, symbol, decimals, minter, registry)` | deployer | Fixes the metadata and `Config { minter, registry }`; refuses a zero minter. A stage-A generation passes `registry = 0`; checked spends then fail with "registry unset". Sets the instance's class-update delay to about ten years (`asp_registry::update_lock`), which needs the instance published for public execution first, as `register_token` publishes it. |
| `mint_from_bridge(to, amount, label)` | minter only | Writes one note of `amount` under `label` to `to`. Refuses a zero amount, a zero label and an off-curve `to`. The note is delivered unproved under `to`'s own secret, which a stock wallet writes only for an account whose keys it holds (a stock PXE refuses to prove the call otherwise) and a prover given the transaction's witness can write unusably; the hub mints only to its caller, so a claimer must be an account whose wallet holds its keys, as spending the note requires anyway. |
| `burn_for_exit(from, amount, label)` | minter only | Spends at most 8 of `from`'s notes of `label`, largest first, and returns any change under the same label. Fails with "Balance too low" when 8 notes do not cover `amount`. |
| `burn_checked_for_exit(from, amount, label, path)` | minter only | Burns as `burn_for_exit` does, for the bridge's screened exit: `path` proves `label` against a live root of the record at the anchor (`check_label`, as `transfer_private` does, which also sets the expiry to anchor + 600 s), and the public step `finish_checked_burn` (callable only by the token, and given only that root) reverts unless the root it matched is still live (`assert_live`): the record's `root` or `prior_root`. A post that only adds keeps it; a post that removes a leaf, or a second post, retires it. After such a revert the notes stay spendable. The change keeps the label; nothing public names `from`. Refused in the setup phase and for a zero amount; fails with "Balance too low" when 8 notes do not cover `amount`, and on an unset registry or root, a path that proves `label` against neither live root, or a root retired before inclusion. |
| `burn_checked_pair(from, parts)` | minter only | `burn_checked_for_exit` for two of `from`'s labels: each part (`LabelPart { amount, label, path }`) burns as `burn_checked_for_exit` burns its label, both labels prove against the one live root the first matched (`check_labels`), and `finish_checked_burn` runs once for that root. The hub's `exit_private_pair` burns their sum under one message and one ticket. The parts may name the same label; each spends its own notes, since both are covered before either change is written. Refused in the setup phase and for a zero part; the other failures are `burn_checked_for_exit`'s, for either part (the hub refuses a sum past the u128 limit before it calls). |
| `balance_of_private(owner)` | utility | The owner's total over every label. |
| `private_balances_by_label(owner, start)` | utility | `(label, balance)` per distinct label, 16 per page, from the `start`-th. Each page reads every one of the owner's notes. |
| `private_notes_by_label(owner, label, start)` | utility | One label's note values, largest first, 10 per page: the exact chunks a caller can burn. |
| `transfer_private(to, amount, label, path)` | any holder | Proves `label` is under a live root of the record at the anchor, its `root` or, while a post kept it, its `prior_root` (`check_label`; the path runs through either subtree, pool or birth, and then joins the other's root), which also sets the expiry to anchor + 600 s, then spends the caller's `label` notes as `burn_for_exit` does. Writes `(label, amount)` to `to` and the change to the caller. Refuses a zero or off-curve `to` and a zero amount. |
| `transfer_private_labels(to, amounts, labels, paths)` | any holder | Pays `to` from up to `MAX_LABELS` of the caller's labels, all or nothing. Each argument is an array of exactly `MAX_LABELS` slots; slot `i` pays `amounts[i]` of `labels[i]` with `paths[i]` as `transfer_private` does (the same balance, membership and expiry checks), in its own nested call to `pay_label` (callable only by the token), and a zero amount leaves the slot unused, its label and path ignored. A label may fill several slots. Refuses a zero or off-curve `to`, and fails with "zero amount" when every slot is unused. The transaction's own limits apply: on a first contact with `to`, seven slots of eight notes each exceed the nullifier limit (`test/net/batch.test.ts`). |
| `transfer_private_pair(to, parts)` | any holder | Pays `to` from two of the caller's labels in one call: each part pays as `transfer_private` pays its label, and both labels prove against one live root (`check_labels`). Both parts must pay, and both are covered before either change is written, so neither spends the other's change. The notes spent and the two deliveries' sequence nullifiers share the call's 16 nullifiers, whether or not `to` was paid before (on a first contact each delivery opens its own handshake in a nested call, so whoever holds `to`'s address sees two announcements): 8 notes of one label and 6 of the other fit, and more fail with "too many notes" before any change or delivery is written. Refusals otherwise as `transfer_private`'s, for either part. |
| `emit_validity()` | any account | Publishes the S1 left in the unscoped capsule `VALIDITY_PAYLOAD_CAPSULE` (`validity.nr`) as the private logs `validityLogsV1` lays out: a header and up to 15 chunks, all from this one call. Fails with "no validity payload" without the capsule and "empty validity payload" for an empty one, so a client simulates without this call, since no S1 exists before simulation, and adds it to the transaction it proves. It also reads the unscoped capsule `VALIDITY_ANCHOR_CAPSULE`, the block number of the S1's anchor (`@pp/bridge-core`'s `withS1` sets it from the header the S1 was requested at), and publishes nothing unless the header at that number, this transaction's anchor or an earlier block its archive holds, hashes to the payload's `anchorBlockHash` (word `VALIDITY_ANCHOR_INDEX`): it fails with "no validity anchor" without that capsule, "S1 anchor not in this transaction's archive" for any other hash (`test/net/validity.test.ts`), and aztec-nr's archive error for a number past the anchor. For a screened S1 (word `VALIDITY_KIND_INDEX` is `VALIDITY_KIND_SCREENED`) it sets the transaction's expiry to that anchor's time + 600 s (`SPEND_WINDOW`), the latest a later spend of its outputs accepts it as landed (`validityExpiredV1`), so a transaction anchored more than a window after its S1's anchor cannot land; an earlier expiry stays. Checks nothing else it publishes: readers recompute the payload hash and verify the signature. The logs are not encrypted and carry a tag anyone can compute from the token's address, so every S1 is public whole: its token, its link hash, its anchor, its kind (screened, ragequit or claims), its signer key with its registration index, its signature, and the nullifiers, siloed note hashes and exit message hashes it lists. |
| `name()`, `symbol()`, `decimals()` | public view | The metadata the constructor fixed. |

[Delivery](#delivery) says how each kind of note reaches its owner, what that publishes and the caveats
that follow.

## Entries

- `.` ([`src/index.ts`](src/index.ts)): the artifact and its type. Browser-safe; nothing Node-only is
  reachable from it.
- `./testing` ([`test/net/testing.ts`](test/net/testing.ts)): helpers for another package's network
  suite, run under Bun like this package's own: deploy the token with its test minter and a real
  registry, post roots, prove a transaction without sending it and land it later, and read balances by
  label.
- `scripts/gates.ts`: `bun run gates` profiles every private function of the token into
  `bench/gates.json` and of the hub into `bench/hub-gates.json`; `gates:check` fails on drift in either
  or on a function over `bench/budget.json` or `bench/hub-budget.json`; `gates -- --stock` profiles the
  stock aztec-standards Token into `bench/stock-gates.json`. A change that moves a hub circuit
  regenerates `bench/hub-gates.json` with it.
- `scripts/handoff.ts`: `bun run handoff` writes `bench/handoff.json`, the class id and the address a
  hub derives for this token (`deployer = hub`, `salt = erc20`, the factory words as `str<31>`), for
  a zero and a non-zero registry. `test/handoff.test.ts` fails when it is stale.
- `scripts/fixtures.ts`: `bun run fixtures` renders the TXE suite's LeanIMT subtrees (subtree depths 0,
  1, 3 and 18, a promoted leaf, a pool label inside the birth subtree) and their paths to the joined
  root from `@pp/bridge-spec` into the crate's `src/test/paths.nr`; `fixtures:check` fails when that file is stale.
- `scripts/prove.ts`: `bun run bench:prove` boots its own local network and measures, on one proving
  wallet, the whole-tx gates and the client proving time of a 1-note `transfer_private` against the
  stock token's `transfer_private_to_private`, to a recipient the sender has paid before and to a
  fresh one, plus an 8-note spend; the two tokens' proofs alternate, so changing host load hits both
  alike. It writes `bench/proving.json` and fails unless the reused-recipient
  row stays within stock + 60,000 gates and 1.5 × stock's median proving time.

## Tests

| Layer | Command | What it proves |
|---|---|---|
| Unit | `bun run test` | The ABI surface (exactly the declared functions, no event, the storage slots, no parameter named `offset`, which aztec-nr's call stubs shadow); source pins on the Noir code (no way to emit a public log, every check before the first write, the debit's steps, the expiry, `pay_label`'s one caller, the test minter's selectors); the gate budgets; the handoff vector. |
| TXE | `bash contracts/bridge/aztec/scripts/run-txe-tests.sh --crate labelled_token` | The contract's rules, against an artifact the runner rebuilds from source (and those of the test minter and the registry). |
| Network | `bun run test:net` | Every stage across separate devices on a local network: discovery, recovery, a spend proven against one registry record and landing under another, expiry, four label sends in one sponsored transaction (a fifth refused) read whole by a new recipient, `transfer_private_labels` at the nullifier limit as an account's first transaction (the heaviest shape the web app's rule admits lands; on a first contact six labels of eight notes land and seven are refused), change tags shared by spends proven from one state, a private mint that leaves no public trace of the token, and the S1 anchor check. |
| Proving | `bun run bench:prove` | The cost budget against the stock token, with a real prover. |

`test:net` boots one anvil and one local network for the run under the run id `tok-<pid>-<time>` and
removes every port row and directory it made.

## Delivery

| Note | Delivery | Published, and who finds it |
|---|---|---|
| To a recipient (`transfer_private`, `transfer_private_pair`, `pay_label`) | Constrained, under a non-interactive handshake (`balance_set.nr`, `delivery()`). A handshake the pair already has, of either kind, is reused. | A log the recipient finds from the chain with no registered sender. The pair's first one also announces the handshake under a tag computed from the recipient's address alone. |
| A spend's change (`add_own`) | Unconstrained, under the address-derived secret of the (owner, owner) pair (`note.nr`, `self_delivery`). | A log on the owner's own tag sequence, which any device holding the owner's keys finds. No handshake, and no tag computable from the address. The log is not proved. |
| The claim's mint (`mint_from_bridge`; the hub mints only to its own caller) | As change (`add_own`): the claimer proves the mint and delivers it to itself. | As change, on the same tag sequence. |
| A send to oneself (`to` = the caller) | As a note to a recipient. | As a note to a recipient. |

- **Output randomness.** Every note a private call of the token writes to `private_balances` takes its
  randomness from a seed the client leaves in the unscoped capsule `OUTPUT_SEED_CAPSULE` (`outputs.nr`;
  `@pp/bridge-core`'s `outputSeedCapsule`), drawn fresh for each transaction: its k-th such note, counted
  across every call frame of the token in the transaction, takes `poseidon2([seed, k], "pvr1")`. A call
  without the seed, or with a zero seed, fails in the client that proves it. The seed is read through an oracle,
  so the proof does not bind it: the S1 that lists the outputs' hashes does. These notes travel under the token's own message type,
  which its handler (`discovery.nr`) stores only as a `LabelledNote` in `private_balances`.
- **Standard messages.** The contract defines sync's compute functions for standard and partial note messages
  itself, and they store nothing: a note enters `private_balances` only through the output handler, under its
  checks, whatever type id and slot a sender names.
- **Public state.** The token's public functions are the constructor, `finish_checked_burn`, which takes only the
  root a checked burn proved against, and the three metadata views. It declares no event and emits no public log.
- **First contact.** A handshake opens at a (sender, recipient) pair's first constrained delivery and
  serves that pair in every app. Its announcement lets anyone who knows the recipient's address find that
  one transaction; the pair's later deliveries publish nothing computable from either address. Change
  and the claim's mint never open one. A send to oneself opens the account's own pair if nothing has
  before: it ties the address to that transaction and its time, with no amount, ticket or L2-to-L1
  message public in it.
- **Shared tags.** Change and claims take consecutive indexes of one tag sequence per account and
  token. Two of them take the same index, so their transactions share a tag, when the second is
  proven before its device knows of the first: on the device that proved the first, until the node it
  asks holds it in its pool or a block; on any other device holding the account's keys, a restore
  included, until the first is in a block at that device's anchor. That covers one device proving both
  before sending either, two devices at once, a restore while a send is pending and, not reproduced, a
  sent transaction the node reports as dropped that still lands. An observer infers that one account
  built both, not which, and whatever either makes public (an exit ticket) attaches to the other; when
  one of them names its account in public (a fee paid from the account's own balance), the shared tag
  attributes the other to that account. A log can copy a tag, so the inference is not a proof. A wallet
  avoids it by proving the next spend or claim only once the previous one is in a block at its anchor,
  or, on the device that proved it, once the node it asks holds it; one proven after the previous one
  landed takes the next index.
  [`test/net/change.test.ts`](test/net/change.test.ts) pins the shared tag for one device and for two
  devices, and the next index after a landing; the hub's network suite
  ([`hub.network.test.ts`](../bridge-core/test/integration/hub/hub.network.test.ts)) pins it for a claim
  beside a ragequit.
- **Lost self-delivered notes.** A device holding the account's keys (shared keys, delegated proving) can
  build a spend or a claim and leave its self-delivered log out or write it unusably. Neither another
  device nor the keys can then rebuild the note, whose randomness reaches the chain only inside that log,
  so it is lost unless that device still has it: a claim's bridge message is consumed with it, so the
  claim cannot be made again. A log under a wrong tag is on chain but hidden
  from any wallet that does not scan that tag. `test/net/change.test.ts` proves two spends from one state
  before sending either: the owner's device and a keys-only restore each find both changes, and the
  restore leaves with them. The hub's suite has a keys-only restore find three claims, two of them made
  in one transaction.
- **Restore from keys alone.** A restored device finds every note above, handshake ones through their
  announcements and self-delivered ones by scanning the account as its own sender, except lost
  self-delivered notes and notes under an interactive handshake
  ([below](#leaving-from-a-restored-device)).
- **Why change and claims are self-delivered.** Delivered constrained, either would open the account's
  own pair if nothing had before: at the first claim, tying the address to that transaction and its time,
  or at the first spend that leaves change, beside that spend's exit ticket. Going
  back on either alone brings the announcement back at that one's first use: constrained claims put it in
  the first claim; constrained change, with claims self-delivered, puts it beside a bridged holder's
  first ticket. Going back would bring a proved log (no lost note) and the note off the shared
  sequence, at a price: a sequence nullifier per note, so of two spends or claims proven from the same
  state only one lands, and on the device that proved a spend whose public step reverted the next one
  fails until that revert is final; about 22,000 more gates in each function that writes change and about
  21,000 in the mint (`bench/gates.json`); one more nullifier and read per note; and a nested call to the
  handshake registry while the pair is unopened.

## Leaving from a restored device

A holder can always leave from a device restored from the account's keys alone, with two exceptions:
balance notes tagged under an interactive handshake that the holder's wallet signed for that note's
(sender, holder) pair stay hidden until the wallet imports that handshake's ephemeral key (`eph_pk.x`);
and a self-delivered note lost as [Delivery](#delivery) describes. A wallet that signs interactive
handshakes must back up each key. A wallet that cannot sign one, such as the embedded test wallet, is
not affected by the first unless the account signed one in another wallet.

The first exception exists because a handshake belongs to the (sender, recipient) pair across every app.
The token asks for a non-interactive handshake, which is announced on chain, but aztec-nr reuses any
handshake that already exists for the pair. A recipient's sync rediscovers only announced ones, so a
note tagged under a handshake another app opened interactively is invisible to a device that never
saw it signed. The import is a PXE call (`registerTaggingSecretSource({ kind: "handshake", recipient,
ephPk })`); the aztec.js `Wallet` interface has none.

[`test/net/recovery.test.ts`](test/net/recovery.test.ts) shows both halves on a local network. The
embedded wallet cannot open an interactive handshake at all. A test wallet that answers the
registry's signature request ([`test/net/handshake.ts`](test/net/handshake.ts)) reproduces the loss:
a keys-only restore sees no balance and cannot burn until it imports the key, and then it can.
