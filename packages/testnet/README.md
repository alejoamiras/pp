# @pp/testnet

The bridge on Sepolia and the public Aztec testnet: one committed deployment file per target, the key file,
and the guarded commands that deploy, open, run the canary and pause. Sepolia only: every command that signs
refuses any other L1 chain, mainnet by name, and any Aztec node but the pinned testnet one. `keys` and
`addresses` read keys but sign nothing and do no network I/O, so neither checks what an endpoint serves.

## Targets

`deployments/testnet-<target>.json` holds a target's `network` (pinned chain, rollup and endpoints), the
`expected` addresses and amounts, and the `pool` and `bridge` sections each run adds. `own` is a pool this
package deploys with pp-env's pinned build and approves through its own mock ASP; operator targets use an
existing pool and the operator's ASP. A run never edits the checkout: it writes a candidate section to
`~/.cache/pp/testnet/<target>/<run>/`, which is checked and committed before the next run. The files of
generations 1 to 4 also record `expected.lifetimeCap`, the per-portal cap their factories were built with;
the factory no longer takes one, nothing reads the field, and `deploy` refuses a file that names it.
`verify-deployment` checks the factory's creation against `creation-codes.json`, the build this checkout
deploys, so a file from an older build (generations 1 to 4) is verified from a checkout of the commit that
deployed it.

The `bridge` section pins the token's `decimals`, `nameWord` and `symbolWord` as the factory registered
them. `bridge.token` commits to all three: `@pp/testnet/token-pins` derives it from the file alone, under
`expected.tokenClassId`, so the answer does not depend on which token class the checkout builds. The web
build refuses a file whose pins do not derive its token, and `src/token-pins.test.ts` checks every
committed file.

A target builds only from a tree whose bridge contracts made it: the commit that deployed it, or any
other whose token and hub artifacts are the same. The page registers the token and hub classes its
own tree builds, so `@pp/testnet/class-pins` refuses a file whose `expected.tokenClassId` is not that
token class, or whose `bridge.hub` is not the hub that tree's classes derive for its factory and
registry. The web build and `serve --deployment` both refuse such a file, and a bot that approves
births refuses at start a token of another class. A tree whose classes moved builds none of the earlier files, and
`src/class-pins.test.ts` lists the committed files this tree builds. The web's testnet fixtures carry
this tree's values; `bun apps/web/scripts/testnet-fixtures.ts` rewrites them after the bridge's Noir
artifacts change.

A redeploy on a target is a new file with `generation: <n>` (2 or more; a file without one is the
first) and its own `botPort`. Its runs go to `~/.cache/pp/testnet/<target>-g<n>/<run>/` and its bot's
run id carries `<target>-g<n>`, so the earlier generation's journal, bot and pause stay its own.
An enclave key registered on a generation's TEE registry is never revoked: the registry has no owner and
a registration does not expire. What that key signs, exits and S1s alike, before or after a pause, is
still accepted in that generation, since a pause stops new entries only; retiring a key takes a new
generation with a new registry.

`network.botListCadenceSec`, at most 900, is the least Aztec chain time between two of the bot's
list-changing posts; absent, each change posts at once. A change that removes a label does not wait
for it (see `@pp/asp-bot`). pool1's generation 4 sets 600 and own generation 4 sets 120.

An own file's optional `mockAsp` block bounds what its mock ASP approves of non-owner deposits under
`asp --any-depositor`, in the asset's base units: `maxValue` per deposit and `valueCap` in total (positive
decimal strings, `maxValue` at most `valueCap`), `labelCap` labels, and `postWindowSec` between two root
post attempts (positive integers). An operator target refuses the block. Own generation 4 sets 1,000 tUSD,
100,000 tUSD, 2,000 labels and 120 s.

An operator target's `operator` block records the pool as it was reviewed, at the block it names: each
contract's proxy and implementation with their code hashes, the vault's deposit and ragequit verifiers
with theirs, its 1x1 transact route and the asset's config. `deploy`, `seed`, `open` and `canary` read
all of it again at the latest block number before reading a key, with the wiring between the four
contracts, the vault's pause and the entrypoint's depositor role, and refuse naming each field that
moved or whose getter reverts; `verify-deployment` and `verify-inputs` make the same read. `canary --settle` does not, since a refusal there would strand burns
already sent. The operator's ASP is its pinned API in a live run and a loopback stand-in in a rehearsal.

A pool's `deployBlock` is where note discovery starts, so it must not follow any of the pool's events, and
the file's L1 endpoint must serve logs from it. The own pool's comes from its deploy script, read before
broadcast. An operator target's is the earliest creation block of its vault, keystore and entrypoint, not
the operator API's `fromBlock`, which can be a later first deposit. `verify-deployment` checks both on the
file's own endpoint. The files pin the keyless Tenderly gateway, which keeps full history; the other pinned
endpoint keeps about 34 hours. `@pp/testnet/schema` exports the file's schema without Node or key-file
imports, for builds that read a deployment file.

A file may also name a standalone TEE registry: a `tee` section (`registry`, `certManager`, `nitroValidator`,
`deployBlock`) that `deploy-tee-registry` writes as its candidate. A bridge deployed beside it pins it (`teeRegistry`,
`pcr0Hash`, `teeL2Recipient`); the schema holds that pin to the section and to `expected`, and refuses a pin without one.
Such a file names in `expected.teeL2Recipient` the L2 recipient its registry's registrations go to, the registry's
`L2_RECIPIENT` immutable: a non-zero field element below BN254's modulus, as the Inbox requires of a message's recipient.

Every L1 send goes to `network.l1SendRpc`, a second pinned endpoint, and every other call to `l1Rpc`:
the Tenderly gateway refuses sends under load. The three commands of the spend ledger (below) read on the send
endpoint too, so every read behind one of their sends comes from where it goes, while `l1Rpc` stays the archive. A live run refuses a file whose send endpoint is missing or
not pinned, and checks that it serves Sepolia before reading a key; a rehearsal's is loopback, or absent,
and then sends go where it reads. The send rules are `@pp/pp-env/send-path`'s, for the viem wallets and,
through a loopback relay, for `deploy-pool`'s Forge script, which gets a max fee of twice the fee
estimate, never below twice the 0.1 gwei floor, and a 0.1 gwei tip. `deploy-pool` refuses to start, before any send, while the pool deployer's budget at
caps priced from the live estimate costs more than its balance, which `fund` tops up to that budget at
its own estimate; after a `fund` under the floor, that is any estimate above it: wait and run it again. Its four sends after Forge's (the
postman grant, the test token, its enabling and its mint) carry no fee cap, so a fee spike cannot strand a
pool Forge deployed; the pool deployer's balance bounds them.

Every other send, and every fee estimate a command reads, is priced by `@pp/pp-env/l1-fees`: a tip from
the last 20 blocks (the median of each block's 25th-percentile tip, between 1,000,000 wei and 9 gwei) rather than
the endpoint's suggestion, which on Sepolia is 2 wei, and a max fee of twice the next base fee plus that
tip. A command whose max fee would pass its chain's operational cap refuses before signing, rather than sign with its headroom
or tip cut short. The cap is 1 gwei on Sepolia. On the local stack, Aztec's node tips a fifth above the recent tips, its own among them, so
tips there climb from anvil's 1 gwei floor; its cap is 10 gwei, the highest tip offered plus room for the base fee
(`OPS_FEE_CAPS`, `src/cli/wallet.ts`). The refusal is exit 2, as `fees` (`gas` for `open`), naming no rerun, since a command such as `deploy`
may have sent its earlier steps. `seed` and the canary are the exceptions in how it ends: the pool SDK under
`seed` and the canary's own client wrap a failed send, so each reports the refusal inside its own failure
(exit 1; the canary's bridge send as uncertain, since its client takes any failed send as possibly out). `pause` is not
refused at the cap: its estimate is clamped to an estimate ceiling, 9 gwei (the estimate the guardian is funded to replace
a pause through) unless `--estimate-ceiling-gwei <n>` raises it, before its own factor of 2 (4 for a replacement), and when
the endpoint's fee history fails it prices from the next base fee the latest block implies, at the 1,000,000-wei tip. It
prints those limits first (`pause-limits`). Its gas limit is estimated without fee fields, which a node would hold to
the latest base fee and the balance, and is never under the 135,000 a pause that writes the slot afresh takes on live
Sepolia: a node estimates on its latest state, where a pending open has not yet reopened entries. Before each signature,
an automatic resend's too, it reads the next base fee again and refuses, exit 2 with nothing signed (an automatic
resend's refusal ends PAUSE_UNCONFIRMED on the send before it), a pause whose max fee is below it (it could not land), a
replacement whose outbid needs more than four times the ceiling, and one whose gas at its max fee passes the guardian's
confirmed balance (which does not count its other pending sends); each refusal names the numbers and the funding or the
ceiling to rerun with, the one that signs at the market's price, and, under a base fee past the max fee, the least that
lands while it holds. A pause that could still land goes out, though the base fee is past the ceiling. Every pause
it signs carries 16 fresh bytes after its argument, and a run never signs twice at one nonce or goes below its last
send's: counts that name that nonce again get those same bytes again, and once a pause's block was final before entries
reopened, no send goes back to its nonce. So a receipt found by a hash is that pause's own, and `pause` is done only
once a finalized block's history holds the pause's block, with entries paused there and at a newer head. A reorg that
frees the last send's nonce and one below it, the lower never mined again, ends PAUSE_BLOCKED at the lower (see below
for the rerun). Run one guardian command at a time: an `open`
sent while `pause` still runs can leave entries open, while `pause`, reading a head from before that open, ends paused.
`open` signs at exactly the operational fees. Each keyed run logs every send's hash and
nonce to `send-path.jsonl` in its run directory before its bytes leave, and each answer after; `seed`
names that file when it fails after it may have sent. `pause`
sends through the same endpoint, so it needs it up.

## Keys

All keys live in `~/.config/pp/testnet.env`, outside every repository: directory 0700, file 0600,
`NAME=value` lines. `testnet.env.example` lists the names, with no values.

- `keys` creates the file and appends a key for every missing name, drawn from the OS's CSPRNG, and prints
  addresses only. It never rewrites a name.
- A generation whose ASP registry pins a key (`expected.aspSigner`) has a list key of its own, in
  `~/.config/pp/testnet-list-<generation>.key` (for example `testnet-list-own-g8.key`), one `ASP_SIGNER_KEY=`
  line held to the same checks. `gen-list-key <generation>` creates it once, refusing any existing path, and
  prints its address only, which goes into `expected.aspSigner` before `deploy`. Only `bot` reads it, and
  refuses a key whose address is not `bridge.registryArgs.aspSigner`. It signs records off chain; nothing
  funds it or sends from it.
- Each command parses the file itself and keeps only the names it needs. It refuses a file or directory
  another user owns or that group or others can read, a link, and a file with a second hard link. Only
  `deploy-pool`'s Forge child gets a key in its environment, and that child is a private copy of the bytes
  at `PP_FORGE` or `~/.cache/pp/tools/foundry-1.7.1/forge` that hashed to `packages/pp-env/toolchain.json`'s digest, hashed
  before any key is read. `deploy-pool` copies them under the run root (a rehearsal's `PP_TESTNET_RUN_ROOT`,
  else `~/.cache/pp/testnet/`); pp-env checks that copy again and runs its own, under
  `~/.cache/pp/pp-env/checked/`. Both are removed when the run ends. A run killed outright (SIGKILL, a crash)
  leaves them: `forge-*/` under the run root, which is safe to delete, and pp-env's, which the next check
  removes; a passing rehearsal removes its root whole.
- No value is ever formatted into output; every line a command prints is also scrubbed of the values it
  loaded. Every command refuses to run while `SEED` is set, which makes Aztec's randomness predictable.
- One address is funded by hand: the L1 deployer. `fund` tops each other L1 address up to the summed
  gas budgets of the roles it holds (`src/funding.ts`) at twice the fee estimate, never below 0.1 gwei,
  or 1 gwei for the guardian, whose pauses must clear through a fee rise the other roles can wait out.
  The pool deployer is budgeted only while the file has neither a `pool` nor a `bridge` section: its key
  signs `deploy-pool` alone, which refuses a file with either.
  `fund --quote` reads no key and prints what the deployer must hold, the top-ups' own gas included.
  Each top-up reports the seconds until the read endpoint showed it and until its receipt; one not shown
  within 60 s stops the run, and so does a read after it that fails, naming the top-up's hash and the
  error's class. The quote says whether the plan fits the owner's limits (`FUNDING_LIMITS`):
  at most 0.8 ETH spent on top-ups and their gas, or the lower `--max-top-ups <eth>` given for the run,
  and at least 1.0 ETH kept by the deployer. A live run refuses a plan that does not before it reads its
  key, and checks the deployer's live balance against them again before each send, counting what it
  already sent, so a top-up repeated after a wrong "not landed" verdict is refused. A fork run funds fresh keys from the fork's own ETH, so the limits only show in its quote.
  Every balance is read at one block, and the deployer's count there must equal the higher of its
  pending counts on the two endpoints, so a top-up that landed after that block, or is still pending on
  either, is never planned again; otherwise the run is refused, to be run again. Each top-up carries the gas limit and fee caps
  it was checked at, so it cannot cost more than the check allowed, and the nonce its place in the
  plan gives it from the snapshot count, so a transaction that lands after the snapshot makes it fail
  at the send rather than pay twice. None is signed while the next block's base fee, as the latest block
  implies it, is above its max fee (`fees`). A fee that rises after that check can still leave a top-up
  waiting, to land after the run has stopped; it pays at most the caps it was signed with, inside the run's
  limit.
- The budgets are Prague gas, which the rehearsals check, times live Sepolia's measured cost over Prague
  for the role's kind of transaction: 7.67 for creations, 5.01 for fresh storage. Sepolia's fork since
  2026-10-06 reprices state creation, which a rehearsal on anvil 1.7.1 cannot show; a role still short
  fails at the node's gas estimate, before it sends.
- `DEMO_OWNER_KEY` and `DEMO_SENDER_KEY` are the owner's two hand-test accounts, `expected.demoOwner` and
  `expected.demoSender`: the demo owner holds notes, the demo sender sends the bridge transactions. The
  owner reads both values from the key file in their own terminal and imports them into their
  wallet; no command prints, logs or hands over either. A key file made before them gains both from
  `keys`, which `addresses` needs first. Once `expected` names them, `fund` tops each up to 5 M gas,
  `seed --demo` registers the demo owner and deposits for it, and `asp` approves the demo owner's own
  deposits when given its address.

## Commands

`bun packages/testnet/src/cli/<command>.ts <deployment file> [public arguments]`. Argv carries addresses,
hashes and allowlisted URLs only. A guard refusal exits 2 and a failure exits 1. A refusal before the key
read has signed and sent nothing. These refusals can also come after it, and then their line ends
`(after the key read)`: `account`, `balance`, `env`, `fees`, `funds`, `gas`, `journal`, `keys`, `ledger`,
`node`, `simulate`, `spend` and `time`.

The measured image of every keyed command is the PCR0 `enclave/measurements.json` records at HEAD: the
working file is read once, must equal HEAD's, staged or not, and those bytes are the ones parsed; a command
whose file differs, or where git cannot read it at HEAD, fails before any chain read. Rehearsals read their
own fixtures as they are.

- `keys`: a line, name or value of the key file, or a rehearsal's key variable, is not right.
- `account`: a key is for another account than the file's; for `fund-sponsor`, also an L2 deployer that is
  not deployed; for a `canary` run, also a file whose canary sender is its owner, refused before any key.
- `balance` (`seed`), `fees` (`deploy-pool`, any send but `open`'s whose max fee would pass its chain's cap,
  and a `fund` top-up whose max fee the next block's base fee passes) and `gas` (`open`): what the signer holds or would pay. For
  `open`, `gas` also refuses a guardian with unmined transactions or transactions not yet final, or endpoints that
  disagree on its nonce. For
  the spend ledger's three commands, `fees` refuses a latest base fee above 0.15 gwei, and `gas` a deployer with a
  transaction in flight, a send with no canonical receipt 10 blocks after it went out, or after 600 polls whatever
  the endpoint's head does, which stays an obligation, a creation whose gas limit passes the latest block's or whose
  planned address is not the deployer's at its nonce, a gas limit the send endpoint refuses at broadcast, which is
  not retried with less gas and stays reserved, and a read endpoint still behind the run's confirmed sends after 20
  reads, before anything more is reserved.
- `journal`: `deploy`'s journal is already there; the spend ledger holds an earlier `deploy-tee-registry` run's reserve; `fund-sponsor`'s is held by another run, belongs to
  another chain, portal or deployer, holds a claim secret or secret hash that is not lower-case
  0x-prefixed 32-byte hex, or a secret that does not hash to its secret hash (the file changed after a run
  wrote it, and nothing is sent from it), holds another top-up than argv names (landed or not; a landed
  one needs `--new`), gets `--new` before the node shows its claim finalized (or in a `--deposit-only`
  run), holds a deposit whose nonce another send took or that reverted (moved aside as void once that is
  final, kept until then), or held a deposit that left the chain with its nonce free again (dropped from the
  journal, so the rerun sends it again).
- `ledger`: the spend ledger is missing, malformed, not a regular file of this
  user's that only this user can write, or holds a reserved transaction that has not mined, an obligation to resolve
  before any send.
- `node`: an Aztec node answer during `deploy` names another L1 chain, registry, rollup, Inbox, Outbox or rollup
  version than the file's `network`. No L1 send follows a moved answer.
- `simulate`: the transaction about to be signed reverts in an `eth_call` at the latest block, or a creation's returned
  runtime is off its pin.
- `spend`: what the ledger records plus the most the run's remaining transactions can cost would pass the program's
  0.8 ETH cap, or would leave the deployer below its 1.0 ETH floor.
- `time`: `tee-register` starts more than 30 minutes after the attestation, by chain time, or its remaining
  transactions, at 60 s each, would end more than 55 minutes after it; the registry takes an attestation for 60.
- `env`: a canary rehearsal's `PP_TESTNET_EPOCH_PROOF_BUDGET_MS` is not a whole number of milliseconds.
- `funds`: a live `fund` checks its limits (`--max-top-ups` or 0.8 ETH, gas included) again before each
  top-up; `fund-sponsor` refuses while the L1 deployer has transactions waiting, or holds or has approved less than it deposits, and before a deposit
  whose claim the SponsoredFPC cannot pay for (it holds no Fee Juice, which a `--deposit-only` run off a fork
  checks before its key read, or a transaction it pays for from the L2 deployer fails in simulation with fee
  enforcement on) or, under `--pay sender`, the L2 deployer cannot (it holds less than one claim's fee limit,
  or, for a claim to itself, less than two less the amount).

A refusal after the key read can follow transactions the run already sent. For example: `deploy`'s `fees`, after
the L2 transactions and L1 sends it already made, and its `node`, after its L2 transactions (its account, the ASP
registry, missing classes, paid in Fee Juice); a live `fund`'s `funds`, after earlier top-ups; `fund-sponsor`'s
`funds`, after its mints and approval, and its `journal`, after its own deposit when that deposit then leaves the
chain; and the per-send checks of `tee-register`, `deploy-tee-registry` and `cosign-settle`. The run's own lines
(`mined`, `funded`, `minted`, `approved`, `deposited`) and its journal say what was sent. A `deploy` that leaves its
journal is refused on a rerun (`journal`) until the owner resolves it; a `tee-register` rerun on a fresh attestation
skips the certificates already cached, and a `deploy-tee-registry` rerun is refused (`journal`).

| Command | Keys | Does |
|---|---|---|
| `keys` | writes every missing name | creates the key file; prints addresses |
| `addresses` | every name | prints every key's address, for `expected`; no network |
| `gen-list-key <generation>` | writes the list key | creates the generation's list-key file; prints its address; no network |
| `fund [--quote] [--max-top-ups <eth>]` | L1 deployer | tops the other L1 addresses up to their roles' budgets, the pool deployer only while the file has neither a pool nor a bridge; a live run spends at most `--max-top-ups` ETH, or 0.8, on top-ups and their gas |
| `fund-sponsor --to <sponsor \| L2 address> [--mints <n> [--many]] [--pay sponsor\|sender] [--quote] [--deposit-only] [--new]` | L1 deployer; L2 deployer unless `--deposit-only` | credits an L2 address (`sponsor` is the file's SponsoredFPC, checked against the canonical one) with Fee Juice: mints the fee asset the deployer lacks from the rollup's handler (20 mints by default, 20,000 at today's 1,000 per mint; past 100 only with `--many`, never past 1,000), approves the Fee Juice portal, deposits, waits for the message and claims it from the L2 deployer, paid by the SponsoredFPC or, with `--pay sender`, by the L2 deployer. The portal comes from the rollup, the asset from the portal and the handler from the node, each checked against the others. Prints the balances before and after; `--quote` loads no key and sends nothing |
| `verify-inputs` | none | a clean working tree (naming HEAD), frozen lockfile, the pinned Forge binary (`PP_FORGE`, else `~/.cache/pp/tools/foundry-1.7.1/forge`, where `deploy-pool` takes it), and from its checked copy FFI off, a forced bridge build and the pool build against their pins, the pool as `deploy` reads it (below), the canary owner's balance of the pool's asset against one deposit's debit once that debit is held to the asset's config (`canary-funds`: on the own target it fails short of one deposit, and the test token's `mint` is open to any account; on an operator target a shortfall is reported with what must arrive before `seed`, since the asset may arrive after `deploy`; an own file with neither a pool nor a bridge section yet passes both pool lines when its amounts fit the own pool: a note of at least 1, a debit equal to it, and a five-run mint that fits a uint256), L2 class ids, the file's `expected.tokenClassId` against the LabelledToken class this tree builds (the one `deploy` creates), and both endpoints' reads by block hash |
| `deploy-pool` (own) | pool deployer | the pinned pool, built with no key and checked against `pool-creation-codes.json` before its key reaches Forge; the test token minted to the canary owner, the postman role for the ASP key, every contract's runtime code checked against the build. Refused before any key read for a file with a pool or a bridge, or a debit whose five-run mint does not fit a uint256 |
| `asp --owner <address>…` (own) | ASP postman | the mock ASP on its loopback port: approves only the deposits of the owners given, each the canary owner or the demo owner, posts roots, serves reads only |
| `asp --any-depositor [--owner <address>…]` (own) | ASP postman | the same, approving the owners' deposits (zero or more) and anyone else's within the file's `mockAsp` bounds, which no flag overrides; refused before any key without that block; one root post attempt per `postWindowSec`, and a `post_unpaid` line naming the postman when it cannot pay |
| `asp --any-depositor [--owner <address>…] --dry-run --previous <url>` (own) | ASP postman | plans that run against the mock ASP running at the loopback `--previous`, posting nothing and claiming no port: reports `asp-dry-run` with the counts and the new root, and fails unless that ASP serves the same public key, its leaves rebuild the registry's latest root, and every one of them stays in the new set |
| `seed [--no-register \| --recipient <address> \| --demo]` | canary owner; demo owner with `--demo` | registers and makes the canary deposit, refusing before any signature when the owner holds less of the asset than the debit, and before registering when the keystore holds either half under other keys than the owner's signature derives; with `--no-register`, registers nothing and checks the owner's registration instead; with `--recipient`, deposits for that registered address instead; with `--demo`, registers the demo owner's keystore from its own key and gas, then deposits for it |
| `deploy` | L1 deployer, L2 deployer | the bridge generation with entries paused, its ASP registry deployed with `expected.aspSigner` and `expected.aspWindowSec`. Refused before any chain read (`expected`) when either is unset: the owner sets both; so is a file whose `expected.tokenClassId` is not the LabelledToken class this tree builds, which the deploy creates whatever the file names (`class`). Before any key it reads what `verify-deployment` will hold it to: the own pool's code on Sepolia against the build (a mismatch stops the run), the pool's bindings and deploy block (`pool`), and the L1 registry's canonical rollup with that rollup's Inbox, Outbox and version, against the file's `network`, on the read endpoint and, when the file names another, on the send endpoint (`rollup`). The window, which the registry then holds for good, must be longer than both the wallet's 300 s margin (`ASP_RECORD_MARGIN_SEC`) and the time the testnet bot's signing schedule takes (asp-bot's default cadence of 300 s and checkpoint lag of 60 s, plus the 300 s inclusion margin, the one setting `BOT_SCHEDULE` holds: 660 s today), so at least 661 s: the shortest window the wallet and the bot accept. The web page reads the record every tenth of the window less that margin, so between 661 and 699 s it can refuse a private send as too old until its next read. 700 s is computed from that schedule and that read interval, not measured: from there on the refusal should not occur while the bot keeps its schedule and the page's reads succeed and arrive promptly (a missed or slow read adds its delay). Every node answer it derives a binding from is held to the file's `network` (L1 chain, Aztec registry, rollup, Inbox, Outbox and rollup version), the first before its PXE starts, and an answer that moved is refused (`node`). On Sepolia it binds the file's standalone registry, checked before any key on the send endpoint against its code, the file's Inbox, rollup version and `expected.teeL2Recipient`, and the measured image's PCR0; the registry need hold no key yet. A file without a `tee` section or that recipient is refused (`enclave`). Its candidate records the pin and `registryArgs`. The factory it sends is the PortalFactory creation code it held to `creation-codes.json`, as read for that check (`build`), with its arguments encoded from the committed constructor, never the build read again. Each L1 send it signs is held, before any endpoint sees it, to a worst case for the whole run (each nonce's costliest signed gas limit × max fee, summed) of 60 M gas at the chain's operational fee cap, 0.06 ETH on Sepolia (`fees`); the factory creation alone takes about 41 M there, under EIP-8037's state gas. A fork has no Aztec node, so a fork rehearsal reaches only that binding's guard (`rehearse tee`). A `--rehearse` run binds the registry the stack's own generation binds, refuses a file with a `tee` section (`enclave`), and is refused if that registry holds no key |
| `verify-deployment [--pool-only \| --opened] [--bot] [--label <l> --min-sequence <s>]` | none | code, bindings, the deploy block's history, the factory's creation, class ids, paused entries (open ones with `--opened`), the checks before opening, the bot's record and lists (more births than shields and request payments, or a history of either the node does not serve from block 1, fails) |
| `deploy-tee-registry --ledger <file>` | L1 deployer | deploys a standalone TEE registry from the checkout's forge build: CertManager, NitroValidator over it and TeeRegistry over both, at the deployer's next three nonces, pinning the measured image's PCR0, the file's Aztec registry, rollup version and `expected.teeL2Recipient`. Before any key it refuses a file that names a `bridge` or a `tee` (`tee`) or no `expected.teeL2Recipient` (`expected`), a forge build off `creation-codes.json`, checked on the very bytes each creation encodes (`build`), an Aztec registry that names another rollup for the file's version, or a rollup that names another Inbox (`pins`), and a ledger that holds an earlier deploy's reserve (`journal`), checked once the run holds the ledger's lock. Each creation's simulation must return its pinned runtime with the immutables the plan gives it; after the receipts, each created address and the three runtimes at the last receipt's canonical block hash are checked again, a mismatch failing the run (exit 1) with no candidate written, and the `tee` section is written as the run's candidate. Each created address is logged as soon as its receipt confirms. Reports `tee-registry-deployed` |
| `tee-register --attestation <dir> --ledger <file>` | L1 deployer | registers the enclave whose `attestation.cose` and `rpc_result.json` are in `<dir>` on the TeeRegistry the file's portal binds, or the one its `tee` section names: each certificate CertManager has not cached, the attestation's hash and its signature under the document's own leaf certificate, then `registerTee`, one transaction at a time, within 55 minutes of the attestation's time. Deploys nothing. Before any key it refuses an attestation whose `user_data` does not commit to the reply's keys under `pp.bridge.v1`, or that NitroValidator would revert on (a document key or type it does not read, a field outside `validateAttestation`'s bounds, a header other than ES384's, a signature other than 96 bytes) (`attestation`), a PCR0 other than the measured image's or a TEST-ONLY one (`enclave`), and a portal, implementation, TeeRegistry, CertManager or NitroValidator whose runtime code or immutables are off `runtime-pins.json` and the file (`pins`). First settles the ledger's open reserves (one with no receipt refuses, `ledger`); then reports `tee-registered`, sending nothing when the key is registered at the block two below the head, reached by parent hash and read at that block's hash, and after sending reads it at the last confirmed receipt's block hash. That block is at or past the ledger's floor, the plan reads CertManager and NitroValidator at its hash, and the sends wait for a head at or past it |
| `cosign-settle --exit <file> --ledger <file>` | L1 deployer | settles one public exit with the enclave's co-signature. `<file>` is JSON: `portal`, `payee`, `amount`, `epoch`, `numCheckpointsInEpoch`, `leafIndex` (decimal strings), `path` (32-byte words), `cosign` (`checkpointNumber`, `exitId`, 65-byte `signature`) and `rejectionCheckpoint`, a proven checkpoint other than the co-signed one; any other field, or a malformed one, is refused (`exit`). Before any key: every contract on its pin, the same co-signature over `rejectionCheckpoint` reverting `UnregisteredSigner` on a key the registry does not hold, and the real settle not reverting, both by `eth_call`. After the send: its confirmed receipt holds the portal's `ExitSettled` for the payee, amount and exit id and the asset's transfer of exactly `amount` to the payee, `exitPaid` holds at its block hash, and replaying the exit there reverts; only an error viem classifies as a revert counts as one, and any other failed read is no answer |
| `spend-ledger init <file> \| show <file>` | none | creates the spend ledger, mode 600, refusing an existing file; `show` prints what it records |
| `bot` | bot poster, bot intake; the list key when the registry pins one | the ASP-root poster, snapshot server and birth intake, on the file's loopback port; signs records with the list key, for the registry's ASP key, window and rollup version |
| `open --factory <address>` | guardian | opens entries once every check before opening passes, the read and the send endpoint both count the guardian's nonce pending (no unmined transaction, and neither endpoint behind), the read endpoint counts that nonce at its finalized block (every earlier transaction of the guardian's final), and it holds gas for this open and three pauses at its fee caps and, after the most this open can cost (its gas estimate at those caps), for a replacement pause through a 9 gwei estimate (135,000 gas at four times it) |
| `pause --factory <address> [--nonce <n> [--replace --pending <hash>]] [--estimate-ceiling-gwei <n>]` | guardian | pauses entries; done only when finalized |
| `canary --signer 127.0.0.1:<port> [--until <unix s>] --min-sequence <s> --post <txHash>` | canary owner, canary sender | the end-to-end canary, only on a generation whose portal takes exits co-signed by an enclave registry: a file whose generation binds none is refused (`enclave`). `--signer` is the enclave's loopback forward, in its framed protocol. Before any key: the signer's key on the file's pin (a live run refuses one only the local stack's allowances pass) and its registration in the L2 tree an S1 anchor proves in (`enclave`), and a record the bot serves at `/v1/records/latest`, signed by the file's ASP key and fresh with margin at the node's tip (`bot`): a wrong signature, key or list refuses at once, a record only ahead of the tip or stale is read again every 10 s for up to 6 min, said once when the wait starts. Then: bridge, deploy, the claim, a screened private exit of one base unit to the owner over the bot's signed record, and the ragequit of the rest, each carrying the enclave's S1, and both burns settled with its co-signature; each burn's S1 must be signed by `--signer`'s key (`S1_SIGNER`), while the claim's is held to the registry's registration only. Each settle is checked before its send, by `eth_call` (unpaid, the co-signature recovering to `--signer`, the same signature over another checkpoint and a throwaway key's both reverting `UnregisteredSigner`), and after it (paid exactly, `exitPaid`, and a replay refused as a second payment: `Outbox__AlreadyNullified` or `ExitAlreadyPaid`, or `ExceedsReserve` only while the reserve at that block is below the exit's amount, which the report notes; at least one settle per run must meet one of the first two, so settles go smallest first); `settles` in its report names each exit id (for a keyless read of the portal's `exitPaid`), the S1's key, the co-signer and both rejected keys. The burns must carry the bridged amount to the unit and the owner's balance gain their total. Exit 0 means each payout was in a canonical block when read, not a final one: the canary does not wait for finality. Exit 3 when the epoch proof is not seen in time (75 min). `--until`, for a host that stops at a known time: each wait (the registration's 20 min, the preflight's bot record 6, the screened exit's record 12, claimable's 10) is capped at the time left, the epoch-proof wait runs to `--until` less a 5-min reserve for the settles instead of its 75 min, a start with less than 40 min left (10 for `--settle`) is refused (`until`), no bridge is sent unless 35 min remain (25 to the claim, 5 per burn), checked after the preflight before any key is read (`until`, exit 2) and again before the bridge step and at the deposit's own send, the bridge's only L1 send, no approval before it (`DEADLINE`, exit 1), and no screened exit unless 10 min remain for both burns (`DEADLINE`, exit 1); the ragequit is never held back, since refusing it would strand the change. Known limits: inside a wait `--until` caps the budget, not the wait itself (a poll that answers late, absorbed read faults, a send's receipt wait of up to 10 min), so the host's outer timeout ends the canary 5 min after `--until`; the fresh account's secret lives only in the process, so a crash after the bridge and before both burns, or a bridge-to-claim slower than its 25 min that leaves the burns' gate refusing, strands the unburned test value |
| `canary --signer 127.0.0.1:<port> [--until <unix s>] --settle <l2TxHash>…` | canary sender | settles burns an earlier canary left, ragequits and exits alike, with the same enclave checks and settle checks: every one with a ticket, then fails naming any without one, which stay listed unsettled. Its signer may be another registered enclave than the one whose S1s the burns carry. A listed burn the portal already paid at L1's finalized block as the run starts, as by an earlier run stopped between its send and its checks, is named (`paidBefore`, with its amount and exit id) and skipped, and never counts as checked; the others go on, and still need one replay refused as a second payment. Exit 4 (`PAID_BEFORE`) when every listed burn with a ticket was paid before the run. A settle counts as checked only when the transaction that paid it is one this run's checked send returned, and its receipt is that transaction's, not a replacement's; anything else, a payment not yet final at the start included, fails `SETTLED_UNCHECKED` |

`tee-register`, `cosign-settle` and `deploy-tee-registry` share one spend ledger, which `--ledger` names on every run and has no default: a
tab-separated file headed `utc run step kind tx wei`, each row ending in a newline. Before each broadcast the run signs
the transaction, checks the signed bytes, and appends a `reserve` row at its gas limit times the 0.25 gwei fee cap,
synced to disk; once the transaction is two confirmations deep, its block is still the canonical one at its height, and
the header two above it, read by number, descends from it through parent hashes read by hash (a load-balanced endpoint
can serve the receipt and the tip from backends on different forks), a `receipt` row at what it paid. A receipt for another hash, or one using under 21,000 gas or over the signed limit, or
charging other than its block's base fee plus the tip (at most the cap), stops the run, as does a receipt still missing on 20 polls in a row once
the send is 10 blocks old (one missing poll can be a backend behind it). A row the ledger would refuse, such as a
second reserve of a hash, is refused before a byte is written. Spend is every receipt plus every reserve without one. Each send needs spend plus the
run's remaining ceiling within 0.8 ETH, and the deployer's balance less its unreconciled reserves and that ceiling at
least 1.0 ETH. A reserve without a receipt that has since mined gets its receipt at the next run, once confirmed; one
that has not refuses every send until it is resolved, and resolving it (a replacement at its nonce, or showing it never
reached the network) is a separate reviewed action, since no row voids a reserve; a resolution that leaves a receipt
row must name a mined transaction of the deployer, since every run reads its floor from the last one. A call's gas limit is within EIP-7825's
2^24; a creation's may pass it up to the latest block's gas limit, since EIP-8037 charges state gas (code bytes, new
accounts and slots) from a reservoir above 2^24, and an endpoint that refuses such a limit stops the run. Each
broadcast is attempted once: the send endpoint's answer, an error included, is the send's, never retried. Fees are fixed: a 0.1 gwei tip, a
0.25 gwei cap, and no send above a 0.15 gwei base fee, held to a head at or past the checked one, checked again after
signing. Every send of the deployer key goes through the ledger, which sets each run's floor: the block of its last
send and the nonce after it, read from the chain by that transaction's hash (one sent by another address refuses,
`ledger`). The send endpoint keeps recent history only, so once it has read that transaction 20 times without it,
`l1Rpc`, the read pool, is asked for it once, and neither serving it, or an answer naming another hash, refuses
(`ledger`); nothing else is read there. Before each signature the read endpoint must show the floor and every send the run confirmed: a head at or
past its block whose block two parents below, walked by hash, is too, the sender's nonce at that head's hash at least
the floor's (exactly the one after the run's own last send), and a pending count no lower; the nonce at that confirmed
block's hash must meet the floor as well, since a fork can hold the last send at another height. The simulation reads at the
same hash, and the balance floor takes the lower of the balance there and two parents below, so a credit a short
reorganization can take back never pays for a send. A load-balanced backend
behind them is re-read, up to 20 times, so no send is signed at a nonce already used; the deadline and the fee stop are
judged on the fresh head only. A read at a block hash that a backend does not hold yet (block or header not found, not
canonical) is re-read up to 20 times; a revert, a code mismatch or any other answer is final. One run at a time holds the
ledger, through `<file>.lock` (another is refused, `ledger`), and reads and appends it through one descriptor, refusing
a file whose rows change under it or that is no longer the file at its path, as after an editor's save, checked again
after each row is written and before anything is broadcast; the run stops rather than reopen it. The first transaction's checks, the lock and the ledger included, all pass before
the key is read.

`fund-sponsor` journals each top-up in
`~/.cache/pp/testnet/fund-sponsor/<chain id>-<portal>-<L1 deployer>/journal.json`, one per chain, portal and
deployer whatever generation file names them, mode 600, synced to disk before each send: the claim secret
and the nonce its deposit takes, written before the deposit is sent, then the deposit's message and the
claim; never a key. One run at a time holds it, through `journal.json.lock`. The secret lets anyone claim
that deposit for its recipient and nothing else, so the file is sensitive until the claim lands and may be
deleted once a run reports it `already-claimed` with `state: finalized`. Deleting it earlier loses the claim,
and a run after that starts a new top-up. A rerun finishes the journal's top-up: it never deposits again
once that deposit is on chain (it looks for the deployer's own transaction at the journal's nonce, and
again while the message is missing, in case a reorganization moved or dropped it), re-sends one that never
went out at the same nonce with the same secret, waits on a claim the node still holds or has only in a
proposed block instead of proving another, and once the node shows the claim consumed at a checkpointed
block sends nothing and says so. A claim the node no longer shows consumed, as after a pruned block, is
claimed again. `--new` moves a journal aside and starts the next only once the node shows its claim
finalized; without it, a run naming another recipient or mint count than a landed journal is refused. On a
fork it runs `--deposit-only`, with the handler named by `--fee-asset-handler` and checked on chain;
elsewhere `--deposit-only` still reads the handler from the node, and checks only that the SponsoredFPC
holds some Fee Juice, not that it holds enough for the claim a later run makes.

`--pay sender` has the L2 deployer pay for the claim instead of the SponsoredFPC; a run never switches
payer by itself, and refuses `--pay sender` with `--deposit-only`, which makes no claim. A claim to the L2
deployer pays for itself out of the amount it claims; any other is paid from the deployer's Fee Juice. The
payer is chosen per run, so a rerun may change it: a claim the deployer cannot pay for waits for the next
run, whichever pays. The checks before the deposit use one claim's fee limit, the most one transaction may
be charged at the padded minimum fees, which is more than a claim declares. A deposit whose claim neither
payer can pay when its message arrives, because fees rose or the deployer spent its Fee Juice meanwhile,
waits in the journal until one of them is funded by other means, and the journal refuses another top-up
until then. With the sponsor empty and the deployer holding nothing, run in this order:

1. `fund-sponsor <file> --to <L2 deployer> --pay sender --mints 1`;
2. once a rerun of step 1 reports `already-claimed` with `state: finalized`,
   `fund-sponsor <file> --to sponsor --pay sender --new`.

`--new` starts a top-up. Retry a step that has started without it: once that step's claim is finalized,
`--new` would start another.

`pause` prints a `pause-failed` line with a code and the nonce to act on. PAUSE_UNCONFIRMED also
carries the last send's hash and a `reason` in fixed words, and, when the run gives up after its sends,
`signed`: every hash the run signed, in order, separated by spaces, unless it was a late receipt's own
confirmation that failed, which names that pause. PAUSE_STALLED and PAUSE_UNFINALIZED
carry the hash; PAUSE_BLOCKED, whose nonce is the gap, and a resend's PAUSE_NONCE_OCCUPIED carry
neither. Before giving up after a last send it counted as taken by another transaction, `pause` reads
that send's receipt again, up to 30 times one poll apart (about 2 minutes), since an endpoint's receipt
reads can lag its nonce counts, unless a count it read showed a later nonce mined; one that shows is
confirmed as any pause is, and the run ends `paused`. Every
signed hash is on an earlier `pause-signed` line, with its gas limit, fee fields and estimate ceiling.
A refusal before signing (exit 2, `fees`) names the `--estimate-ceiling-gwei` to rerun with, the same
arguments otherwise; when it refuses an automatic resend, the run ends PAUSE_UNCONFIRMED on the last
hash with the refusal as its reason, and the rerun it names drops `--nonce`, `--replace` and
`--pending`, since the resend went to a fresh nonce. After PAUSE_BLOCKED, run `pause --nonce <n>`.
After PAUSE_STALLED, run `pause --nonce <n> --replace --pending <hash>`, passing the hash on that line.
After PAUSE_NONCE_OCCUPIED, wait for the pending transaction, or replace it the same way with its hash
(an open's is in `open`'s log). After PAUSE_UNCONFIRMED, look the printed hash, and each in `signed`,
up on a block explorer before running `pause` again: another run sends a new transaction. A replacement
reads that transaction from every pinned endpoint, refuses one that is not the guardian's at that
nonce, and outbids each of its fee fields by a quarter, paying at least four times the estimate.

When `open` exits on a lagging read, or on two counts of the guardian's nonce disagreeing, run it
again; when it exits on the guardian's transactions not being final yet, run it again once they are.

`deploy-pool`, `asp`, `seed` and every rehearsal part but `pause` check pp-env's fetched checkout against
its fetch before they load any of its code, as do `deploy`, `verify-inputs` and `verify-deployment` before the own
pool's code check on Sepolia, and refuse one that changed since, naming the file. Delete
the directory the refusal names, run `bun run --cwd packages/pp-env fetch`, then the command again.
The check detects drift; it does not protect against another program running as the same user.

Run order for the own target: `keys`, `addresses` (commit `expected`, the demo accounts included), `fund`,
`verify-inputs` (with no pool section yet, its pool lines pass as "no pool yet" when the amounts fit the own pool), `deploy-pool`,
`verify-deployment --pool-only`, `verify-inputs` again once the pool section is committed (now on the pool and on
the canary owner's funds, which `seed` and `seed --demo` each debit once), `asp` with an `--owner` for the canary
owner and one for the demo owner, `seed`, `seed --demo`, `deploy`, `verify-deployment`, `bot`, `open`,
`canary`, `pause`. Then the owner imports the two demo keys into their wallet, from the key file, and
hand-tests.

Run order for an operator target: `fund --quote`, `fund`, `verify-inputs` (it passes before the asset arrives,
its `canary-funds` line naming what must reach the canary owner before `seed`), `deploy`, `verify-deployment`,
`bot`, then `seed` once the asset reaches the canary owner from its faucet, the operator's approval of
that deposit, `open`, `canary`, `pause`. Nothing here transfers the asset: `seed` names any shortfall.
To wait for the approval, run `verify-deployment --bot --label <label> --min-sequence <s>`. The label is
the one on `seed`'s `seeded` line, and `<s>` is the bot's sequence when `seed` ran. It passes once the
bot's latest snapshot, at that sequence or later, holds the label ACTIVE, and until then it fails naming
the label's state. It reads only Sepolia and the bot, never the operator's API, so it can run as often
as you like. The bot does not wait for Sepolia finality, so it should post the approval within about
10 minutes of the operator's last root update; while updates come faster than the selected block's
lag of a minute or two, it can wait until they pause.

After `open`, check a deployment with `verify-deployment --opened` (and `--bot`, `--label` as before).
It runs every check of the full verify with the entries required open, and fails on paused ones.
Without `--opened`, an opened deployment fails at `entries`, so no mode accepts both states. Every
condition of the checks before opening still applies once entries are open, since none reads the pause:
both chain ids, the L1 registry's canonical rollup and its Inbox, Outbox and version against the node's,
every factory, implementation and portal binding, the hub and its v1 class, the L2 token's binding,
the portal the hub records for it and the token's class, the registry's class and roles, and no
pending owner. None stops applying. Three of them can
change without a deploy: the canonical rollup moves when Aztec upgrades, the guardian can start an
ownership transfer, and the registry's admin can rotate its poster or birth intake. On an opened
deployment a failure there means the chain moved under open entries. Every entries read is at one L1
head, which must still be canonical once the checks before opening are done. The checks before opening
read at their own head a few seconds later, so the two are not one block, and an ownership change made
between them together with a pause (or, without `--opened`, an open) can pass both. `--pool-only` checks
the pool alone, and is refused with `--opened`, `--bot` or `--label`; so is `--min-sequence` without
`--label`, and any further positional argument (a bare word, or anything after `--`).

`reports/` keeps each live canary's `report.json` as it wrote it, as `testnet-<target>-canary-<date>.json`.

The key file is the only place a key rests on disk. `deploy`'s L2 deployer, `bot` and `canary`'s fresh
account keep their wallet stores in RAM, as `/dev/shm/pp-<label>-…` directories (0700), and remove them on
exit or on a signal. `deploy`'s run directory keeps only its journal (0600): addresses, the hub's salt and
hashes. A run killed outright (SIGKILL, out of memory, a crash) leaves its store in RAM until the next store
of that label is made, which removes those whose owner is gone, or the host reboots. After such a run,
`ls -ld /dev/shm/pp-*` and remove each store whose name carries a pid no longer running.

| Flag | Runs a command |
|---|---|
| `--rehearse <stack manifest>` | against the local stack, at exactly that manifest's L1 and node URLs, with sandbox keys from `PP_REHEARSE_<name>` (L1 keys must be anvil's, except the list key `PP_REHEARSE_ASP_SIGNER_KEY`); it never opens a key file |
| `--rehearse-fork <url>` | L1 commands only (a fork has no Aztec node of its own) against a loopback anvil fork of Sepolia, once the URL answers as the pinned anvil; it reads there and sends there. Its key files are the ones under `PP_TESTNET_SCRATCH_HOME`, which must be set and must be neither `$HOME`'s, which a live run reads, nor that of this account's home in the password database; a key file that is a link is refused. Never put a copy of the live key file in a rehearsal's scratch home: a fork signs with Sepolia's chain id, so a transaction it signs with a live key can be sent to Sepolia until that key's nonce moves past it |
| `--rehearse-fork-send <url>` | with `--rehearse-fork` only, refused alone: sends go to this loopback endpoint in front of the fork instead, which must be the file's `l1SendRpc` and answer as the pinned anvil too. The command line names it; the file alone cannot move where a fork run sends |

## Stopping the bot

The bot hashes through bb.js's native sync server, a `bb` process in the bot's own process group. A
signal that reaches `bb` while the bot still hashes leaves the bot blocked for good, so the bot alone
gets the stop:

1. Find its pid in its row of `~/.agents/ports.md`, whose owner is `pp-testnet-bot-<target>-<pid>`, and
   check that `ps -o args= -p <pid>` shows `…/cli/bot.ts <deployment file>`.
2. Send that pid one SIGTERM (`kill -TERM <pid>`). Never signal its group, and never press Ctrl-C, which
   signals the terminal's whole foreground group, `bb` included.
3. Wait for `bot-stopped`. A post under way gets up to 10 s to settle once the bot's wallet has stopped;
   the log's `drain` step says whether it did.

A supervisor starts bun on `bot.ts` directly and signals the main process only. systemd's
`KillMode=mixed` does this: SIGTERM to the main process alone, then SIGKILL to whatever of the unit
still runs once it has exited, or to all of it at the stop timeout. `apps/web/TESTNET.md` runs pool1's
bot this way.

A bot killed outright (SIGKILL, out of memory, a crash) leaves three things. Remove each only while
`kill -0 <pid>` fails with "No such process" (a failure with "Operation not permitted" means the pid
is alive, and `ps` can hide a live one), and only on a host where no container shares `/dev/shm`: a
reused pid's files belong to its new owner, and another pid namespace can hold the same number.

- **Its wallet store**, `/dev/shm/pp-aspbot-<tag>-<pid>-<start>-*` (0700). The next bot's start removes
  it. To remove it sooner, delete the one whose tag matches this host's other stores. A store named
  without a pid (`pp-aspbot-XXXXXX`) comes from a host where `/proc` was unreadable; tell it from the
  bot's log.
- **bb's rings**, `/dev/shm/bb-sync-<pid>-*`.
- **Its port row.** The next bot on that port drops it when it claims the port, once its pid is gone
  as above (a zombie not yet reaped still counts as alive) and a TCP listener can open on
  `127.0.0.1:<port>`. Until then the registry keeps it, as it keeps every row it cannot prove free.
  To free the port for anything else first, under the same conditions, release that one row by its
  port, service and owner:

  ```sh
  cd packages/testnet && bun -e 'import { releaseNamed } from "@pp/run-isolation/ports"; const [port, owner] = process.argv.slice(1); console.log(await releaseNamed([{ port: Number(port), service: "asp-bot", owner }]))' <port> pp-testnet-bot-<target>-<pid>
  ```

  It prints `true` once that row is gone, and touches no other row.

## Tests

| Script | What |
|---|---|
| `test` | unit tests, including the key-reading commands spawned with sentinel keys, those that reach L1 against a fake loopback one |
| `pins`, `pins:check` | rewrite or compare the pool creation codes and class ids (needs pp-env's fetch and the L2 artifacts) |
| `pins:runtime` | rewrite `runtime-pins.json`, the runtime code `deploy-tee-registry`, `tee-register` and `cosign-settle` hold the TeeRegistry, CertManager, NitroValidator and portal implementation to, from bridge-core's `expected-code.json`, read as a file since it also lists the local stack's mocks; `src/tee-pins.test.ts` holds the copy equal to it |
| `rehearse fork` | the own target on an anvil fork of Sepolia, with keys generated into a scratch home: `keys`, `fund`, `deploy-pool`, `verify-deployment --pool-only`, the mock ASP for both owners (one port, its admin route answering 404), `seed` and `seed --recipient` approved while a stranger's own deposit stays pending, `seed --demo` approved, the ASP stopping clean, then each L1 key's gas against its budget, `fund-sponsor --deposit-only` to the sponsor with the handler the live Aztec node names, then two reruns, one from its journal and one with the deposit taken out of the journal so it finds it on chain, neither moving the deployer's nonce, and no key value in any output or run file. About 70 s (needs pp-env's fetch) |
| `rehearse send-faults` | `fund` and `deploy-pool` on an anvil fork of Sepolia, reading and sending through fronts that inject faults: 429s in a row, a lost answer whose re-send anvil answers "transaction already imported", a stale nonce and null receipt after each of two writes, a reverted estimate, one read error, and a stale count at forge's last nonce, past which the wallet's sends must go on at the next nonces; each must fire, each stale entry on its own, and every transaction lands once (one hash per nonce in the send log) before `verify-deployment --pool-only`. First, each from its own snapshot after `fund`, two negative cases: a send refused past the budget must stop `deploy-pool` naming its hash, nonce and the transactions landed, its refusals spanning at least 33 s; and `deploy-pool` killed outright mid-deploy must leave forge to end by itself (about 10 s), with every transaction the pool deployer landed in the dead command's send log and its forge copy under the rehearsal's run root. About 100 s (needs pp-env's fetch) |
| `rehearse pool1` | the operator target on an anvil fork of Sepolia, depositing a 101 note whose 1% fee rounds differently down than up (the committed amounts are checked by read): `fund`, `verify-deployment --pool-only`, `seed` refused with none of the asset, `seed --no-register` failing for an owner with no registration, `seed`, `seed --no-register`, and `seed` refused on a file whose vault implementation hash moved, none of the stopped runs sending or moving the asset; every request to the operator's ASP passes a loopback recording front to a stand-in, the bot's leaves request included, and is printed. About 30 s (needs pp-env's fetch) |
| `rehearse stack` | on a local stack (the one at `PP_STACK_MANIFEST`, else one bridge-core's with-stack boots, stops and checks for residue), with `--rehearse` and anvil's well-known keys: `addresses`, `deploy` (bound to the stack generation's enclave registry), `verify-deployment` with `--opened` refused while paused, the bot stopped and restarted, `verify-deployment --bot`, `open`, `verify-deployment` refused and `--opened --bot` passing on the open entries; then a second generation on the same target while the first bot runs (`deploy`, `verify-deployment`, its own bot beside the first, `verify-deployment --bot`, `open`, `--opened --bot`), a stand-in enclave (bridge-core's, behind its framed host, run as `stand-in-signer.ts` in a process group of its own, which the local-tee fence requires) registered on that registry from anvil account 7, the L2 deployer building blocks until the canary's own signer check passes on it, then the canary on it with `--signer` at the stand-in, `--until` two hours out, and real proofs, its claim, screened exit and ragequit, each settle co-signed, every `settles` entry naming the stand-in as both S1 key and co-signer and two other keys as the rejected ones, and the owner's balance gaining the burns' total, `pause` of the first generation while the second stays open, and `verify-deployment --opened --bot` on the second reading both birth histories whole (the canary makes no birth, so a reader that finds nothing passes), then `fund-sponsor` to the L2 deployer, its claim paid by the SponsoredFPC while the L2 deployer keeps blocks coming and its Fee Juice gaining exactly the amount, and its rerun sending nothing from the L1 deployer and running no L2 wallet (the first run's output shows one); every request the bots and the canary make to the ASP passes a recording front and must carry no named account; then each generation's gas against the budgets; last, births with no bridge and no bot, on a registry and stub token of the part's own whose admin posts a one-label pool and is the intake: a mint, an unshield, two shields and a request opened and paid, which the watch's readers count exactly, each read anchored at its own block: one shield at the first shield's block and at the block before the second, two shields and no payment at the block before the payment, two shields and the payment at the payment's block and at the tip, none for another contract, and nothing from a read anchored at a hash the node never had; `birthShortfall` passes three declared births and names a fourth. About 5 min on a kept stack (needs `bun run demo:prepare`) |
| `rehearse canary-failures` | on such a stack, each case staged behind a loopback proxy, with two stand-in enclaves, each its own key registered as in `rehearse stack`: the first, started with the part, signs every canary's S1s and co-signs; the second starts for the exit-3 case's `--settle`. An approval the bot posts while its `finalized` is held below it, a screened exit the node refuses (exit 1, that exit listed unsettled, since the canary records a burn before its broadcast), an Outbox with no root (exit 3, then `canary --settle` over every burn, co-signed by the second stand-in while each S1 stays the first's), a canary interrupted once its screened exit landed (then `canary --settle` over its burns), and a canary interrupted once its ragequit landed followed by `pause`; each `--settle` held to the same settle checks as `rehearse stack`. About 19 min. `rehearse stack canary-failures` runs both in turn on one stack: about 27 min with its boot and stop |
| `rehearse canary-failures-a`, `rehearse canary-failures-b` | `canary-failures` in two parts, each with its own setup, `bot stops` and `no key left`: the approval, the refused exit and exit 3 in `-a`; the two interrupted canaries in `-b`, the pause last (`CANARY_FAILURES_SHARDS`). The nightly runs each on a stack of its own |
| `rehearse pause` | the guardian's failure and recovery cases (a pending open with a lost send, a nonce gap, an occupied nonce and both manual branches, a finality time-out, a pause stalled by a base fee ten times its cap and recovered with a raised estimate ceiling, the refusal before signing under a base fee past what the default ceiling signs at) and `deploy`'s refusals of a stale build and of a file that keeps an older generation's token class (made from the newest own file in `deployments/` whose class this tree does not build), through the real CLIs with real sends, each on a bare local anvil; about 33 min, since the CLI's own 10- and 30-minute budgets run in full (needs `contracts/bridge/evm/out` at the committed build) |
| `rehearse pause-finality`, `rehearse pause-rest` | `pause` in two parts (`PAUSE_SHARDS`): the finality time-out alone, about 31 min, and the other seven cases at once, about 11 min |
| `rehearse tee` | `deploy-tee-registry`, `tee-register` and `cosign-settle` through their command bodies on a bare anvil at Sepolia's chain id and a 60M block gas limit, each reading `l1Rpc` through a recording front and sending to the anvil itself, the front serving them only the guards' chain checks, with genesis at the time of the enclave attestation recorded in `fixtures/nitro-run3.rpc-result.json`, over the real TeeRegistry, CertManager and NitroValidator and the forge test fakes, signing with anvil's well-known keys from a scratch key file: that attestation refused under the committed `enclave/measurements.json`, which no longer names its image, and registered in seven transactions under `fixtures/nitro-run3.measurements.json`, its rerun sending nothing; an attestation committing to another domain refused; a standalone registry deployed in three creations, its candidate promoted into a file without a bridge, `deploy`'s guard binding it before any registration with no key held, run 3 registered there, and a second deploy refused (`journal`); anvil caps no transaction at 2^24, so admission past it is not shown; then a settle refused under the committed image and paid under the recorded one, co-signed by an anvil key the case plants as registered (only an enclave holds a registered key), its replay reverting `ExitAlreadyPaid`; then a second portal generation bound to the standalone registry as `deploy` binds it (`deploy`'s guard returning the pin, then the factory; `deploy`'s L2 half needs an Aztec node, and `bridge-core`'s unit tests cover its keyless path), `verify-deployment`'s pin check, `tee-register` through the bound portal sending nothing for the registered key, a settle paid through it, and refusals of a registry pinning another image or recipient, a file with no tee section, no pin or a pin naming another registry, `tee-register` and `cosign-settle` through a portal binding another registry than the file's, and a pin naming another image (`verify-deployment` and `cosign-settle`); and the bot's list key read from the scratch home as `bot` reads it, its signer signing a record that recovers to the registry's `aspSigner`, another registry's `aspSigner` refused. The bot's poster does not run, so posting on L2 is not shown. The measured image is a parameter of each command's body, which the commands bind to the committed file; no flag overrides it. About 160 s (needs `contracts/bridge/evm/out` at the committed build) |

`bun run nightly` runs `rehearse fork`, `rehearse send-faults` and `rehearse pool1` as bounded suites, and
`rehearse stack`, `rehearse canary-failures-a` and `rehearse canary-failures-b`, each on a stack of its own, `rehearse pause-finality`,
`rehearse pause-rest` and `rehearse tee` as unbounded suites. `nightly.yml` runs it each
night on `main`, and on another branch or commit only when a manual dispatch names that ref, or a pull request into `oxide`
reaches the suite's filter. Each part but the pause parts and `tee`
fails unless it ran exactly the steps it lists (`src/rehearse/steps.ts`, `src/rehearse/operator-steps.ts`), and every pull
request checks those counts with `rehearse <part> --list`. The commands a fork part runs get `PATH`, `HOME`, its scratch home and run root, and `PP_FORGE`
when it is set, since pp-env never takes forge from `PATH`. Each pause suite fails unless its part ran
every case it holds (`PAUSE_SHARDS` in `src/rehearse/steps.ts`). The `tee` part lists no cases; its suite fails unless the part
printed its outcome line, which it prints only once every case passed, with the 41 lines its cases write.
