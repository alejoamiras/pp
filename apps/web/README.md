# @pp/web

The web app for the label bridge. It shows a pool balance by label, bridges part of a pool note to
Aztec under the same label, connects an Aztec wallet through the wallet SDK, waits for the bridge and
claims it, lists private balances by label with their allow-list state, sends privately, unshields
and withdraws to Ethereum from one label or from as many as an amount takes (one wallet approval per
transaction; a send packs labels by their notes, and two of them whose notes allow it go in one pair
call; an unshield or a withdrawal takes up to four, two to a pair call while their total fits the
token's amounts, so a withdrawal leaves one ticket per call), shields to this account or another (saying first what a
payment to another address links), leaves to Ethereum by label (ragequit), withdraws the public
balance to Ethereum, and collects exits on Ethereum.

Every screen runs on an in-memory fixture world behind the data ports in `src/data/ports.ts`. The
fixture world keeps chain time (it moves only with blocks) and is driven from tests and the browser
console through `window.__ppFixtures`, which fixture builds expose and stack builds cannot contain.

A stack build (`build:local` with `PP_STACK_MANIFEST` from `bun run demo --keep`) reads the local
stack instead through `src/data/adapters/`: Ethereum reads through the stack's RPC and its signatures
and sends through the injected wallet, chain time from both chains, the asset's decimals and symbol
as the manifest pins them and the factory's registration confirms them, the pool notes by label through pool-client with one worker prover
per page, the bridge and its claim through bridge-core's client, the Aztec balances by label, the
public balance, the private send, the unshield, the shield, the ragequit and both withdrawals to
Ethereum through the connected wallet, and the exit tickets, their status and their collection
through bridge-core's client. The allow list is the registry's record and its time read at one Aztec
block, with each label checked against the bot's snapshot of that record's lists in one Web Worker
(see below). A private send, an unshield or a withdrawal from a label checks its labels again right
before it is built, a transaction's labels all against one record, and sends nothing for a label the
latest list does not hold. Its paths stand while the record read right before the handoff still holds
their root, as its own or, after a post that only added, as its prior; past a removal or a second
post it checks and builds once more. A withdrawal from a
label is the hub's private exit: Ethereum sees the payee and the amount but not the label, and its
public calls do not name the Aztec account. These spends, the shield and the public withdrawal are
paid by the SponsoredFPC. On the local stack
(chain 31337 over a loopback RPC) the build can also send a bridge and collect an exit from anvil's
dev account, so the demo needs no second wallet account. It is served by `serve`, which also serves
the three proving files of each circuit the app proves, from `PP_CIRCUITS_DIR`, the pool checkout's
circuit builds that the stack's CLI prints; they are never part of a build. Those are `transact_1x1`,
the spend, and `deposit`, which `serve` leaves out for an operator's pool. `serve` refuses to start
unless that is an absolute directory.

A stack build registers the hub and the token with the connected wallet. An extension wallet gets the
token without its source-line data, which keeps the registration message small, and the build fails
if those artifacts, serialized as the wallet SDK sends them, exceed the largest size measured to
register. A web wallet, the e2e kit's test wallet among them, gets both as built, so the kit wallet's
failed label check keeps the quoted source line and context by which the page reads a moved label as
nothing sent and tries once more. The page reads that failure so only from a web wallet; the same text
from an extension wallet holds the send as unconfirmed.

A stack build whose target carries a deposit (the local stack, and the own pool on testnet when its
deployment file bounds its mock ASP) offers Mint and deposit to a registered owner: one dialog that
proves the deposit, mints the test token the owner lacks, approves the entrypoint and deposits, one
wallet prompt per step. Before it proves, it checks the amount against the pool's minimum and the
file's maximum and reads that the pool, its token and the bridge on chain agree with the build; it
sends nothing it did not build or check itself, and it never sends a step again on its own.

After a step whose outcome it could not read, Start again first checks whether the deposit landed. When
the page cannot read the deposit's own transaction (the wallet returned no hash, or a speed-up or
cancel replaced it), it starts again only once the pool lacks the deposit, no transaction from the
account is pending at the page's Ethereum endpoint, and the deposit's nonce has been used (by a mined
transaction from the account, or an authorization from it), so the deposit can no longer land. Right
before the deposit goes to the wallet, the page reads that nonce as the larger of the account's mined
count, at a block no lower than any its earlier reads reached, and its pending count; once the wallet
answers, it raises it to the mined count, should a transaction from the account have been mined while
the prompt was open. A read that fails before the handoff sends nothing. Start again reads the pool
and the mined count at one head block and the pending count after them, and opens the form only if
the head has not moved meanwhile. While the deposit is neither in the pool nor pending and the page
has seen nothing mined in its place, the page says it could not confirm what happened. It tells the
person to wait for it or cancel it in the wallet while the wallet shows it pending, and to reload
once the wallet shows no pending or open request for it. The hold lasts one page load and one sign-in: a reload or a sign-out ends it,
and the form can then open while the first deposit can still land, so a second one lands beside it.
Two cases still open the form early. A transaction from the account that the endpoint had not seen at
the read before the handoff, or that was still pending when the wallet answered, gives the deposit
the next nonce, so a transaction mined at the nonce the page read does
not rule it out. And a reorganization, after the check or before it on a backend still serving the
replaced blocks, can still bring in a deposit read as missing.

Two rules hold in every build. A collect first shows the account it is sent from and the payee, and
says when that transaction links the two in public; it refuses the signed-in pool owner's address
unless the user accepts that link for it. Collect all does the same for up to 16 ready exits of one
payee in one Ethereum transaction to Multicall3, offered only where Multicall3's pinned code is. Its
review lists every exit and the total and shows Multicall3's address in full, since the wallet shows
a call to it, not to the portal; the user's acceptance of the owner's address covers exactly the
exits listed. While the wallet asks, the dialog says which of them the transaction carries, since
exits found already collected or bound to fail are left out first. An exit whose collect may still pay,
whether or not the page knows its transaction, joins no further Collect all. A collect the wallet or
its node refused before sending (insufficient funds, a wallet without the send method) holds nothing.
Three limits stand; none pays an exit twice, since the portal pays it once, but a second collect
costs gas and, from another account, shows that account next to the payee in public. After Ethereum
replaces the block that collected an exit, the exit can read collectable again, and if both collects
then land, the later one fails inside its transaction. An endpoint whose backends disagree can label
an exit a batch paid Already collected. And an exit is held while it is collected in its own tab only,
so another tab can collect it at the same time. An Aztec send whose outcome the page could not read, or
one the node dropped, holds its account's sends until a Refresh reads that transaction included,
reverted, or unknown to the node past its own deadline (see When a send is done); one whose wallet call
failed after it was handed over holds until the page reloads. A send with no public step (a private
send, opening a request) cannot revert, so a reverted answer for one holds the same way and only a read
of it included, or unknown past its deadline, releases it.

### Ethereum for a local demo by hand

The page signs in with the account that owns the pool notes, so a human needs an injected
Ethereum wallet holding the demo's pool user. It takes two minutes:

1. Boot the stack with `bun run demo --keep`. It prints `SANDBOX_L1_RPC=<url>`; the port changes
   from run to run.
2. In the wallet, add a network with that URL as its RPC and chain ID 31337.
3. Import anvil's account 13, the demo's pool user, which holds two approved notes of 100:
   `cast wallet private-key "test test test test test test test test test test test junk" 13`
   prints its key, and the account is `0x1CBd3b2770909D4e10f157cABC84C7264073C9Ec`. It is one of
   anvil's public test keys: never send real funds to it.
4. Choose "Sign in with Ethereum". A bridge sent from the owner's own address is refused, so choose
   "Send from the local dev account": the bridge, and a collect on the Exits screen afterwards,
   then send from anvil's account 12 with no wallet prompt. A wallet switch or a sign-out ends that
   choice.

## When a send is done

The page shows an Aztec send as done at the first block that includes it. The send is settled only
once that block is checkpointed on Ethereum. If the network replaces the block and the transaction
is not included again, nothing was sent, though the page said done. What the user then sees:

- No funds are lost. The notes the send spent are spendable again, and balances are right on the
  next read.
- A recipient may be unpaid without the sender being told.
- In a send of several steps, that step counts as paid.
- A withdrawal to Ethereum never shows its ticket.
- A claim is offered again on the next visit, once its account is connected.

When a shield reverts, the page holds private sends, unshields, withdrawals from a label, shields,
request openings and claims, for every account, until the node marks that revert final. When an
unshield or a withdrawal from a label reverts, the page holds only unshields and withdrawals from a
label, and after a withdrawal from a label also withdrawals from the public balance, for every
account, until the node marks that revert final or the transaction's deadline has passed. A checked spend's proof expires 10 minutes after its anchor block, which is no later
than the block it reverted in, so the deadline is that block's timestamp plus 10 minutes and one
slot. It has passed once the node, asked in a single request, puts a checkpointed block past it and
still reads the transaction reverted or unknown, and the node answers the next such request, asked
after that one returned, the same way. When the node cannot answer that request, the page reads the
transaction alone, as after a shield. When a withdrawal from the public balance reverts, the page
holds withdrawals from that account's public balance until the node marks that revert final: the
transaction sets no deadline of its own short of the network's 24-hour limit. Withdrawals from a
label stay open meanwhile, and their dialog says that the earlier withdrawal may still land and that
paying the same address again could pay it twice. A ragequit is never held, and its dialog says the
same after a withdrawal from that account's public balance or from any label reverts. When a request
payment reverts, the page holds payments from that account's public balance the same way, until the
node marks that revert final: a payment sets no deadline of its own either. A payment into the same
request again could not land beside it, but one into a request opened again for the same debt, as a
change of the deployment's intake can force while the new intake stays, could, and so could pay
twice. Other sends, and payments from other accounts, stay open. Every hold lives in the page's memory:
another tab, a reload or another device does not keep it, and both dialogs say to pay no new code for
that debt from elsewhere meanwhile. The page reads the transaction again before it
ends any hold. If it reads included, the page shows it as done by the same rule, in the dialog that sent it
too, and ends the hold. A transaction the node still lists as pending keeps the hold, past the
deadline too. Without the transaction's own deadline (below) and without the reverted block's
timestamp, which the page reads only by that block's hash, there is no deadline, and a transaction
never read again as included or final keeps the hold until the page reloads. The page assumes one server answers each such request: an endpoint whose
servers answer one request's calls separately, or two requests from servers that are each catching
up, can end the hold early. That, and an Ethereum reorganisation deep enough to replace checkpoints
from before that slot, are stated limits.

Right after the wallet returns a transaction's hash, the page reads the transaction's own deadline from
the node's pool, a few times while the pool does not list it yet. It keeps the deadline only from a
transaction whose hash, rebuilt from its data, is the wallet's. With that deadline, a reverted checked
spend's hold uses it instead of its block's timestamp plus 10 minutes, and a send that holds its
account ends differently: a Refresh that reads it unknown to the node asks the node twice more in the
single request above, the second time after the first returned. If both put a checkpointed block more
than one slot past the deadline and still read the transaction unknown, it can no longer land: the page
ends the hold and says, until dismissed, that that transaction expired and moved nothing. The same
stated limits apply. Like every release of a hold here, it trusts the node's answers: a node that
reports a later tip, or a transaction it still holds as unknown, ends the hold early, and a send made
again then can pay twice from other funds. Without the deadline, such a send holds its account until a
Refresh reads it included, or reverted when it has a public step, or until the page reloads. For a ragequit the page does not
read a reverted transaction again, so one included after its block was replaced is
not shown.

## Public amounts

A bridge's picks, an unshield's credits and a withdrawal's tickets are public amounts. None takes all,
or nearly all, of a note or a label wherever the amount allows:

- Each note and label has a room: its value (a label's: what one call can take from it) less a
  margin, rounded down to its leading 3 digits (to the base unit when it has no more). The margin is
  a share of the value drawn uniformly from 1% to 5%, plus, for a pool note, the pool's minimum
  deposit, so the change is a note the pool accepts. A fixed share could be inverted (a part divided
  by 0.99 gives the value back), and so could a fixed floor standing in for it (a part plus the
  floor); a drawn share, cut to 3 digits of the part's own size, leaves no low digit of the value in
  the part, for any asset's decimals and price.
- A note's margin is drawn once per page load, and a label's once per balance it holds, so a plan made
  again splits alike, while two parts taken from one label at different balances never share a
  margin whose ratio would give it away.
- The fewest notes or labels whose room covers the amount share it evenly, each up to its room.
- Past what their room covers, the fewest parts go past their room, by the least: the others pay
  their room, and those past it share the rest evenly up to their values.
- An unshield or a withdrawal puts each part past its room in a pair call beside one that leaves
  change while one is left, so its credit or ticket shows a sum. That does not hide it: the other
  part's share can show elsewhere, and subtraction gives the part back.
- So before the send, the form says how many notes or labels the amount takes all, or nearly all, of,
  paired or not, and offers the most that leaves change as one click. One note's own bridge form and
  one label's own Unshield and Withdraw to Ethereum do the same against its room. Nothing refuses:
  bridging every note, withdrawing everything and a ragequit stay possible.

Stated limits:

- A part capped at its room sits 1% to 5% below the value (and the minimum deposit, for a note), so a
  search over deposits with that tolerance still narrows them; the margin hides the exact value, not
  its size.
- A capped part has 3 significant digits and an even share need not, so a part with 3 hints that it
  was capped.
- The cut to 3 digits adds up to 1% of change on top of the margin.
- Inside a label, whose notes a part spends largest first, a part can still equal the sum of whole
  notes. A pair of two parts past their room matches the sum of two balances.
- The margins hold until the page reloads, which draws them again.
- Change a part leaves can be worth less than moving it later costs, and moving it is then a whole
  balance.

## The allow-list check

A snapshot is untrusted input from the bot, so it is parsed and hashed only in the worker, and only
as far as a check needs:

- The download is bounded by its bytes, counted as they arrive (the canonical largest list plus 1
  KiB; a Content-Length is never trusted), by 30 s of silence and by 300 s in all. Hashing has no
  deadline: one would refuse a legal list on a slow device.
- The snapshot's declared roots and its lists' lengths must be the record's before anything is
  hashed. A check builds each non-empty list's tree once: `ACTIVE` comes only from a tree built to
  its list's posted root, `ABSENT` only once every non-empty list's tree is, and every other label
  reuses those trees. An empty list (root 0) holds no label.
- Work is keyed by the record's lists, both roots and both lengths, never the sequence: a root does
  not fix its list's length, and a re-post (the same lists under a new sequence) costs no
  download and no tree build. A 404 reads the latest record and, when it keeps the lists, fetches its
  sequence once.
- Every page that reads the record (one with an Aztec account connected) starts the worker and
  downloads the snapshot, once per lists key, whether or not the wallet has a label to check. A check
  uses that download and its outcome, and only the next record read tries a failed download again.
  Work only a check started would tell the bot, and the page's own server, which visitors hold a
  label. Only Cancel and Check again, which a page shows only while checking, still fetch on a
  holder's action. The cost is that every such page downloads the snapshot, about 80 bytes per leaf:
  about 0.5 MB on pool1, which had 6,220 leaves on 4 December 2026. Past 1 MB (about 13,000 leaves)
  this choice is to be revisited.
- A list that timed out, does not match the chain, is too large, or whose check was cancelled fails
  at once, with no work, until Check again. After a cancel, Check again opens at once. After the
  others it waits 5 s, then twice as long each time, up to 5 minutes. One check runs at a time; the
  page shows its progress and can cancel it, which ends the worker. Such a failure closes a label the
  same list showed active before, once that label's own check answers.
- A record with no list, before the first post or once the registry's poster is replaced (which
  clears it until the next post), downloads nothing. Its labels read as not checkable; a private
  send, an unshield and a withdrawal from a label are refused as on a stale list (a ragequit never
  reads the list); and the next post is read on the next refresh.

A testnet build (`build --mode testnet` with `PP_DEPLOYMENT`, a testnet deployment file, into
`dist-testnet/`) targets the own pool, or the operator's `pool1`, on Sepolia and the public Aztec
testnet. Its ASP and bot are the page's own `/asp` and `/bot`, which `serve --deployment` proxies:
the bot and the own pool's mock ASP on the file's loopback ports, and pool1's ASP at the operator's
pinned API within the limits the operator set for automated clients (`scripts/asp-allowance.ts`),
kept per server process.
[`TESTNET.md`](TESTNET.md) is the runbook.

## Scripts

Run from the repository root with `bun run --cwd apps/web <script>`.

| Script | What it does |
|---|---|
| `dev` | Vite dev server on fixtures and the fixture wallet, on a port claimed from the host registry |
| `build` | Production build on fixtures and the fixture wallet, plus `dist/security-headers.json` |
| `build:local` | The build the e2e kit runs, with the real wallet connector: against a stack manifest (`PP_STACK_MANIFEST`), or fixtures from a sandbox run's artifacts (`PP_SANDBOX_ARTIFACTS`) |
| `check:stack-build` | Builds against a synthetic local and remote stack manifest, the testnet fixture file and fixtures; fails on any fixture or build-only module or bot account in a stack build, on an `expected` value in the testnet build or any origin beyond its node and L1 RPC, and unless the demo sender is in the local stack build alone, with no build holding its key |
| `preview` | Serves a fixture build with its security headers |
| `serve` | Serves a build with its security headers and the proving files of `transact_1x1` and, except for an operator's pool, `deposit` at `/<cid>`, read from `PP_CIRCUITS_DIR`; with `--deployment <file>`, a testnet build on 127.0.0.1 with `/asp` and `/bot` proxied |
| `typecheck` | `tsc --noEmit` |
| `test` | Unit and component tests (Vitest on Bun, jsdom for components) |
| `test:headers` | Checks both servers' headers the way the e2e kit starts them; `-- --target <file>` checks `serve --deployment` over that file's testnet build instead |
| `test:testnet-smoke` | `-- --target <file> [--no-upstreams]`: the testnet build in Chromium behind `serve --deployment`, reading the node and the L1 RPC from the page |
| `e2e` | Runs the e2e kit in stack mode: the local stack, the test wallet and Playwright against `build:local` |

## Recovery

A holder can always leave from a device restored from the account's keys alone, with two exceptions: balance notes tagged under an interactive handshake that the holder's wallet signed for that note's (sender, holder) pair stay hidden until the wallet imports that handshake's ephemeral key (`eph_pk.x`); and change, a claim or a paid payment request whose log the device that built it withheld or wrote unusably, which only a device holding the account's keys can do (shared keys, delegated proving); such a note is lost unless that device still has it. A wallet that signs interactive handshakes must back up each key. A wallet that cannot sign one, such as the embedded test wallet, is not affected by the first unless the account signed one in another wallet.
