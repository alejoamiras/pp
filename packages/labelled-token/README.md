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
| `balance_of_private(owner)` | utility | The owner's total over every label. |
| `private_balances_by_label(owner, start)` | utility | `(label, balance)` per distinct label, 16 per page, from the `start`-th. Each page reads every one of the owner's notes. |
| `private_notes_by_label(owner, label, start)` | utility | One label's note values, largest first, 10 per page: the exact chunks a caller can burn. |
| `transfer_private(to, amount, label, path)` | any holder | Spends the caller's `label` notes as `burn_for_exit` does, then proves `label` is under the registry's one root at the anchor (`check_label`; the path runs through either subtree, pool or birth, and then joins the other's root), which also sets the expiry to anchor + 1800 s. Writes `(label, amount)` to `to` and the change to the caller. Refuses a zero or off-curve `to` and a zero amount. |
| `unshield(amount, label, path)` | any holder | As `transfer_private`, crediting the caller's public balance instead. Refused in the setup phase. The public step `finish_unshield` (callable only by the token) reverts unless the registry's root is still the one the spend was checked against, so a post that changes either subtree reverts it; after such a revert the notes stay spendable, and until that tx is final any spend that returns change to the caller fails (the change's delivery must follow the dropped one), so it can leave only in exact chunks. |
| `shield(to, amount)` | any holder | Moves `amount` of the caller's public balance into one note for `to` under a new label, `label′ = birth_label(token, payer, amount, secret)` (`pp_hash::birth`; the payer is the caller and the prover draws the secret). Pushes the birth nullifier of the payer and the secret and announces `BirthAnnouncement { label, secret, owner: payer, amount }` to the registry's birth intake, read at the anchor. The public step `debit_for_shield` (callable only by the token) debits the payer and emits `ShieldDebited { birth_id, owner, amount }` naming the payer; only the note goes to `to`. Refused in the setup phase, for a zero or off-curve `to`, for a zero amount, and while the intake is zero (shields paused) or off-curve. Sets the expiry to anchor + 1800 s. The note spends once the birth tree admits `label′`; it can be burnt for exit at any time. A first note from the payer to `to` carries a handshake that `to`'s address tags, in the same transaction as the debit that names the payer, so whoever knows `to` can link the payment to the payer; shielding to yourself and then sending privately in a separate transaction avoids that. A shield over the public balance reverts and leaves no note, announcement or birth nullifier, but until that tx is final the payer's next constrained send to `to` or to the intake fails: another shield to `to`, a payment to `to` (with `to` the payer, any spend that returns change), or a payment to the intake (as after a reverted unshield). Once the birth tree admits `label′`, the label can be linked to this `ShieldDebited` (payer and amount): approvals are published as new leaves of the birth tree, so anyone who later learns the label, as every recipient does, can match it to the debits shielded since the previous approval. Batching approvals widens that set but does not close the link, since amounts can still narrow it; the intake reads the link from the announcement itself. |
| `transfer_public(to, amount)` | any holder | Moves public balance. Refuses a zero or off-curve `to`, the private-side sentinel address and a zero amount. |
| `burn_public_for_exit(from, amount)` | minter only | Burns `from`'s public balance. |
| `balance_of_public(owner)` | public view | The owner's public balance. |

Every balance note and every birth announcement is delivered constrained under a non-interactive
handshake (`balance_set.nr`, `delivery()`), so a recipient finds it from the chain with no registered
sender, unless the pair already shares an interactive handshake (see below).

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
| Network | `bun run test:net` | Every stage across separate devices on a local network: discovery, recovery, spends proven against one registry record and landing under another, expiry, the setup-phase refusals, four label sends in one sponsored transaction (a fifth refused) read whole by a new recipient, `transfer_private_labels` at the web app's nullifier rule as an account's first transaction (its heaviest shapes land, one past it is refused), and births: an intake device started after the shield finds the announcement, the label, `birth_id` and birth nullifier recompute with `@pp/bridge-spec/birth`, an intake move, a shield paid to an account whose device starts after it, and a birth label's approval; and payment requests: one opened on a device and paid from another's public balance, with the anchor and inclusion heights of both, found under the intake's label, a wrong key refused, a reverted payment retried, two payments proved against one code of which exactly one lands, and a fresh PXE with only the recipient's keys that finds every paid note and spends one. |
| Proving | `bun run bench:prove` | The cost budget against the stock token, with a real prover. |

`test:net` boots one anvil and one local network for the run under the run id `tok-<pid>-<time>` and
removes every port row and directory it made.

## Leaving from a restored device

A holder can always leave from a device restored from the account's keys alone, with one exception:
balance notes tagged under an interactive handshake that the holder's wallet signed for that note's
(sender, holder) pair stay hidden until the wallet imports that handshake's ephemeral key
(`eph_pk.x`). A wallet that signs interactive handshakes must back up each key. A wallet that cannot
sign one, such as the embedded test wallet, is not affected.

The exception exists because a handshake belongs to the (sender, recipient) pair across every app.
The token asks for a non-interactive handshake, which is announced on chain, but aztec-nr reuses any
handshake that already exists for the pair. A recipient's sync rediscovers only announced ones, so a
note tagged under a handshake another app opened interactively is invisible to a device that never
saw it signed. The import is a PXE call (`registerTaggingSecretSource({ kind: "handshake", recipient,
ephPk })`); the aztec.js `Wallet` interface has none.

[`test/net/recovery.test.ts`](test/net/recovery.test.ts) shows both halves on a local network. The
embedded wallet cannot open an interactive handshake at all. A test wallet that answers the
registry's signature request ([`test/net/handshake.ts`](test/net/handshake.ts)) reproduces the loss:
a keys-only restore sees no balance and cannot burn until it imports the key, and then it can.
