# @pp/labelled-token

The labelled token's artifact and its tooling. The contract lives in
[`contracts/bridge/aztec/labelled_token`](../../contracts/bridge/aztec/labelled_token): an Aztec 6.0.0
token whose every private note carries a deposit **label**.
Stage A is the hold-and-leave surface; stage B adds spends checked against the ASP root registry
([`asp_registry`](../../contracts/bridge/aztec/asp_registry)) and a public balance; stage C adds
shields, which create labels born on Aztec.

| Function | Caller | Effect |
|---|---|---|
| `constructor(name, symbol, decimals, minter, registry)` | deployer | Fixes the metadata and `Config { minter, registry }`; refuses a zero minter. A stage-A generation passes `registry = 0`; checked spends and shields then fail with "registry unset". |
| `mint_from_bridge(to, amount, label)` | minter only | Writes one note of `amount` under `label` to `to`. Refuses a zero amount, a zero label and an off-curve `to`. |
| `burn_for_exit(from, amount, label)` | minter only | Spends at most 8 of `from`'s notes of `label`, largest first, and returns any change under the same label. Fails with "Balance too low" when 8 notes do not cover `amount`. |
| `burn_checked_for_exit(from, amount, label, path)` | minter only | Burns as `burn_for_exit` does, for the bridge's screened exit, under `unshield`'s check: `path` proves `label` against the registry's root at the anchor (`check_label`, as `transfer_private` does, which also sets the expiry to anchor + 1800 s), and the public step `finish_checked_burn` (callable only by the token) reverts unless that root is still current and at most 3600 s old. The change keeps the label; nothing public names `from`. Refused in the setup phase and for a zero amount; fails with "Balance too low" when 8 notes do not cover `amount`, and on an unset registry or root, a stale root or a path that does not prove `label`. |
| `balance_of_private(owner)` | utility | The owner's total over every label. |
| `private_balances_by_label(owner, start)` | utility | `(label, balance)` per distinct label, 16 per page, from the `start`-th. Each page reads every one of the owner's notes. |
| `private_notes_by_label(owner, label, start)` | utility | One label's note values, largest first, 10 per page: the exact chunks a caller can burn. |
| `transfer_private(to, amount, label, path)` | any holder | Spends the caller's `label` notes as `burn_for_exit` does, then proves `label` is under the registry's one root at the anchor (`check_label`; the path runs through either subtree, pool or birth, and then joins the other's root), which also sets the expiry to anchor + 1800 s. Writes `(label, amount)` to `to` and the change to the caller. Refuses a zero or off-curve `to` and a zero amount. |
| `transfer_private_labels(to, amounts, labels, paths)` | any holder | Pays `to` from up to `MAX_LABELS` of the caller's labels, all or nothing. Each argument is an array of exactly `MAX_LABELS` slots; slot `i` pays `amounts[i]` of `labels[i]` with `paths[i]` as `transfer_private` does (the same balance, membership, freshness and expiry checks), in its own nested call to `pay_label` (callable only by the token), and a zero amount leaves the slot unused, its label and path ignored. A label may fill several slots. Refuses a zero or off-curve `to`, and fails with "zero amount" when every slot is unused. The transaction's own limits apply: on a first contact with `to`, seven slots of eight notes each exceed the nullifier limit (`test/net/batch.test.ts`). |
| `unshield(amount, label, path)` | any holder | As `transfer_private`, crediting the caller's public balance instead. Refused in the setup phase. The public step `finish_unshield` (callable only by the token) reverts unless the registry's root is still the one the spend was checked against, so a post that changes either subtree reverts it; after such a revert the notes stay spendable. |
| `shield(to, amount)` | any holder | Moves `amount` of the caller's public balance into one note for `to` under a new label, `label′ = birth_label(token, payer, amount, secret)` (`pp_hash::birth`; the payer is the caller and the prover draws the secret). Pushes the birth nullifier of the payer and the secret and announces `BirthAnnouncement { label, secret, owner: payer, amount }` to the registry's birth intake, read at the anchor. The public step `debit_for_shield` (callable only by the token) debits the payer and emits `ShieldDebited { birth_id, owner, amount }` naming the payer; only the note goes to `to`. Refused in the setup phase, for a zero or off-curve `to`, for a zero amount, and while the intake is zero (shields paused) or off-curve. Sets the expiry to anchor + 1800 s. The note spends once the birth tree admits `label′`; it can be burnt for exit at any time. A first note from the payer to `to` carries a handshake that `to`'s address tags, in the same transaction as the debit that names the payer, so whoever knows `to` can link the payment to the payer; shielding to yourself and then sending privately in a separate transaction avoids that. A shield over the public balance reverts and leaves no note, announcement or birth nullifier, but until that tx is final the payer's next constrained send to `to` or to the intake fails: another shield to `to`, a payment to `to` (with `to` the payer, a send to oneself), or a payment to the intake. Once the birth tree admits `label′`, the label can be linked to this `ShieldDebited` (payer and amount): approvals are published as new leaves of the birth tree, so anyone who later learns the label, as every recipient does, can match it to the debits shielded since the previous approval. Batching approvals widens that set but does not close the link, since amounts can still narrow it; the intake reads the link from the announcement itself. |
| `open_request()` | any account | Opens a request to pay the caller: a partial note whose owner (the caller) and new birth label are fixed now and whose value its payer sets later. Pushes the request's birth nullifier and a validity nullifier binding the commitment, the payment key's hash and the registry's birth intake at the anchor; delivers `RequestAnnouncement { label, secret, key_hash, commitment }` to that intake and `RequestOpened { commitment, key, label }` to the caller. Returns the commitment; a wallet reads the code a payer needs, the commitment and the key, from `RequestOpened`. The code alone reveals neither the caller nor the label; the intake, which receives the label, can match it to the payment by its commitment. The label spends in checked transfers once the registry's root admits it. Refused in the setup phase, for a zero label, an off-curve caller, an unset registry, and while the intake is zero or off-curve. Sets the expiry to anchor + 1800 s. |
| `pay_request(commitment, key, amount)` | any holder | Pays `amount` of the caller's public balance into the request `commitment`, given its payment `key`. The private step proves the request's validity nullifier for the commitment, the key's hash and the intake at the anchor, settled before this transaction, and pushes its completion nullifier, so a request is paid at most once; it sets no expiry. The key stays private: the public step `finish_pay_request` (callable only by the token) takes the commitment, the payer, the amount and that intake; it reverts with "intake changed" if the registry's intake differs when it runs, completes the note (writing its completion log), debits the payer ("Balance too low" when short) and emits `RequestPaid { commitment, payer, amount }` and a `Transfer` from the payer to the private-balance sentinel. A reverted payment leaves the request payable. Refused in the setup phase, for a zero amount, for an unset registry and while the intake is zero. |
| `transfer_public(to, amount)` | any holder | Moves public balance. Refuses a zero or off-curve `to`, the private-side sentinel address and a zero amount. |
| `burn_public_for_exit(from, amount)` | minter only | Burns `from`'s public balance. |
| `balance_of_public(owner)` | public view | The owner's public balance. |
| `name()`, `symbol()`, `decimals()` | public view | The metadata the constructor fixed. |

Every note to a recipient and every birth announcement is delivered constrained under a non-interactive
handshake (`balance_set.nr`, `delivery()`), so a recipient finds it from the chain with no registered
sender, unless the pair already shares an interactive handshake (see below). A spend's change goes back to
its owner unconstrained under an address-derived secret (`add_change`): a device with the owner's keys
finds it with nothing else, and it opens no handshake for the owner's own pair; its log is not proved.

## Entries

- `.` ([`src/index.ts`](src/index.ts)): the artifact and its type. Browser-safe; nothing Node-only is
  reachable from it.
- `./testing` ([`test/net/testing.ts`](test/net/testing.ts)): helpers for another package's network
  suite, run under Bun like this package's own: deploy the token with its test minter and a real
  registry, post roots, move the birth intake, shield, and read the announcement, the `ShieldDebited`
  log and a tx's nullifiers.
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
| Unit | `bun run test` | The ABI surface (no parameter named `offset`, which aztec-nr's call stubs shadow), the gate budgets, the handoff vector. |
| TXE | `bash contracts/bridge/aztec/scripts/run-txe-tests.sh --crate labelled_token` | The contract's rules, against an artifact the runner rebuilds from source (and those of the test minter and the registry). |
| Network | `bun run test:net` | Every stage across separate devices on a local network: discovery, recovery, spends proven against one registry record and landing under another, expiry, the setup-phase refusals, four label sends in one sponsored transaction (a fifth refused) read whole by a new recipient, `transfer_private_labels` at the nullifier limit as an account's first transaction (the heaviest shape the web app's rule admits lands; on a first contact six labels of eight notes land and seven are refused), and births: an intake device started after the shield finds the announcement, the label, `birth_id` and birth nullifier recompute with `@pp/bridge-spec/birth`, an intake move, a shield paid to an account whose device starts after it, and a birth label's approval; and payment requests: one opened on a device and paid from another's public balance, with the anchor and inclusion heights of both, found under the intake's label, a wrong key refused, a reverted payment retried, two payments proved against one code of which exactly one lands, and a fresh PXE with only the recipient's keys that finds every paid note and spends one. |
| Proving | `bun run bench:prove` | The cost budget against the stock token, with a real prover. |

`test:net` boots one anvil and one local network for the run under the run id `tok-<pid>-<time>` and
removes every port row and directory it made.

## Leaving from a restored device

A holder can always leave from a device restored from the account's keys alone, with two exceptions:
balance notes tagged under an interactive handshake that the holder's wallet signed for that note's
(sender, holder) pair stay hidden until the wallet imports that handshake's ephemeral key
(`eph_pk.x`); and change whose log was withheld by the device that built the spend, which only a
device holding the account's keys can do (shared keys, delegated proving); such change is lost unless
that device still has it. A wallet that signs
interactive handshakes must back up each key. A wallet that cannot sign one, such as the embedded
test wallet, is not affected by the first.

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

The second is the price of `add_change`: the change's log is not proved, so the device that builds a
spend can leave it out, and then neither another device nor the keys can rebuild the note: its
randomness reaches the chain only inside that log. [`test/net/change.test.ts`](test/net/change.test.ts) proves two spends from one
state before sending either; the owner's device and a keys-only restore each find both changes, and
the restore leaves with them.

Change and request openings go out on one tag sequence per owner. Two of them proven from the same
state, the second before the first is in the node's pool or mined (two devices, or a restore while a
send is pending), take the same index, so their transactions carry one tag in common: anyone can see
that the two share a sender's sequence, though not whose. One proven after the other has landed takes
the next index. `test/net/change.test.ts` pins both cases.
