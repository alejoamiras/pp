# @pp/web

The web app for the label bridge. It shows a pool balance by label, bridges part of a pool note to
Aztec under the same label, connects an Aztec wallet through the wallet SDK, waits for the bridge and
claims it, lists private balances by label with their allow-list state, sends privately, unshields
and withdraws to Ethereum from one label or from as many as an amount takes (one wallet approval per
transaction; a send packs labels by their notes, and two of them whose notes allow it go in one pair
call; an unshield or a withdrawal takes up to four, two to a pair call while their total fits the
token's amounts, so a withdrawal leaves one ticket per call), shields to this account or another (saying first what a
payment to another address links), leaves to Ethereum by label (ragequit), withdraws the public
balance to Ethereum, and collects exits on Ethereum. A shield's note and a paid request's land among the
account's public notes, apart from its private labels: no private send, withdrawal or ragequit can take
them, and their one action is an unshield back to the public balance.

The private labels and the public notes are listed in the token's first-seen order, 1,024 labels at
first. An account that holds more sees a notice that the list and its total are cut, and Show more,
which reads 1,024 more; a failed one leaves the list as read and says so. Every read of a list
starts again from its first label and covers every batch shown, so its rows and total come from one
read. Each account's list keeps its batches through every refresh, until Forget this device. A pass
costs 65 page reads of the wallet for one batch (the last read tells an exact fit from a cut) and 64
more per further batch, each over all of the account's notes.

Every screen runs on an in-memory fixture world behind the data ports in `src/data/ports.ts`. The
fixture world keeps chain time (it moves only with blocks) and is driven from tests and the browser
console through `window.__ppFixtures`, which fixture builds expose and stack builds cannot contain.

A stack build (`build:local` with `PP_STACK_MANIFEST` from `bun run demo --keep`) reads the local
stack instead through `src/data/adapters/`: Ethereum reads through the stack's RPC and its signatures
and sends through the injected wallet, chain time from both chains, the asset's decimals and symbol
as the manifest pins them and the factory's registration confirms them, the pool notes by label through pool-client with one worker prover
per page, the bridge and its claim through bridge-core's client, the Aztec balances by label, the
public balance and the public notes, the private send, both unshields, the shield, the ragequit and both
withdrawals to Ethereum through the connected wallet, and the exit tickets, their status and their collection
through bridge-core's client. The allow list is the registry's record and its time read at one Aztec
block, with each label checked in one Web Worker against the bot's snapshot of the lists the page's
background load last loaded (see below). A private send, an unshield or a withdrawal from a label
checks its labels again from those lists right before it is built, a transaction's labels all
against one record, and sends nothing for a label the latest list does not hold. Its paths stand
while the record read right before the handoff still holds their root, as its own or, after a post
that only added, as its prior; past a removal or a second post it waits for the next load, then
checks and builds once more. A withdrawal from a
label is the hub's private exit: Ethereum sees the payee and the amount but not the label, and its
public calls do not name the Aztec account. A ragequit shows its label, payee and amount on Aztec as
soon as it lands and on Ethereum when it is collected, so whoever held a note of that label before, and
the allow list's operator, can recognise it, and ragequits of one label can be told to belong together.
Every withdrawal's payee starts empty: an address used
before, such as the one that bridged in, would tie the exit to it. These spends, the shield and the public withdrawal are
paid by the SponsoredFPC. On the local stack
(chain 31337 over a loopback RPC) the build can also send a bridge and collect an exit from anvil's
dev account, so the demo needs no second wallet account. A build whose manifest names the experimental
generation's enclave signer bundles that signer's policy co-signer behind `#exit-cosigner` (see below); of the
others, only the local stack's bundles one there, its in-process enclave. Every other stack build, a testnet build among them, bundles
`exit-cosigner.stub.ts` and reads only. Its header says that it shows balances only, and why; it refuses every
send before any wallet request, the Ethereum step of Bridge to Aztec, the claim and Mint and deposit among them;
its connect request asks for no send and no fee sponsor; and Details lists the actions the build refuses apart
from what the wallet allows. Collect is closed with its own reason. The fixture builds
simulate exits in memory. It is served by `serve`, which also serves
the three proving files of each circuit the app proves, from `PP_CIRCUITS_DIR`, the pool checkout's
circuit builds that the stack's CLI prints; they are never part of a build. Those are `transact_1x1`,
the spend, and `deposit`, which `serve` leaves out for an operator's pool. `serve` refuses to start
unless that is an absolute directory.

Code and proving files load on first use, which is a stated limit. Each feature's code, the prover's
worker included, loads the first time a page load uses it, and `serve` has the browser revalidate every
file on every load (`no-cache`). The proving files stay in the browser's Cache Storage, checked against
their pins, and are fetched again whenever that store cannot give them back. The page's server, and
anything in front of it, therefore sees when a page load first loads a feature's code or the prover's
worker, and when a browser fetches proving files it lacks, which can show a bridge or a deposit being
prepared. `serve --deployment` binds 127.0.0.1 only; revisit this before the page is hosted publicly.

A stack build registers the hub and the token with the connected wallet. An extension wallet gets the
token without its source-line data, which keeps the registration message small, and the build fails
if those artifacts, serialized as the wallet SDK sends them, exceed the largest size measured to
register. A web wallet, the e2e kit's test wallet among them, gets both as built, so the kit wallet's
failed label check keeps the quoted source line and context by which the page reads a moved label as
nothing sent and tries once more. The page reads that failure so only from a web wallet; the same text
from an extension wallet holds the send as unconfirmed.

A stack build whose manifest names the experimental generation's enclave signer (`bun run demo
--experimental --page-origin <the page's origin>`) publishes an S1 with every claim. The page anchors
the request two blocks behind the node's tip, reads the enclave's encryption key from the generation's
pin on L1, seals the request to it in the browser, has the enclave sign it through the signer's front,
and adds the token's `emit_validity` after the claims. Before the Ethereum spend, at the recipient check
and again right before the send, the page asks the signer's front for the enclave's key and reads it
against the pin, as a seal does; a front that is down, or that admits another page origin than this one,
stops the bridge there with nothing sent. Each check is a plaintext `getAttestation` to the front; the
repository's README says what the host in front of the enclave sees from these, and what a front that
serves the public needs instead. Every one of these checks, the seal's included, is one check
at a time, with a 20 s deadline, and writes the page's verdict on the signer, kept in memory for the
page's life: not trusted (a pin refusal), not the pinned one, or unreachable (not answering, or a check
past its deadline, which spans the node and L1 reads too). While a verdict stands,
every screen that sends or claims through the signer says so once, with Check again, and offers none of
those actions; a check that passes clears it, and only that. An unreachable signer is checked again by
the page itself, 30 s, 1 min and 2 min after, then every 5 min, while the page is shown and
someone is signed in; a pin refusal waits for Check again. The verdict only withholds what screens
offer: every spend and seal still runs its own check. The connect request asks for `emit_validity` too,
and a sponsored claim batch holds three claims, not four. The page keeps a claim's seed and anchor until a
send of it lands, so a repeat asks the enclave for the same body, which it answers without counting
another of the claim's few signing attempts; it draws them again only once the node no longer holds the
claim's messages at that anchor, or once that anchor's L1→L2 tree does not hold the enclave key's
registration yet. The page checks the latter before the enclave is asked, so it costs no signing attempt,
and says the key is still reaching Aztec. A web wallet behind the anchor fails the claim with nothing sent; from
any other wallet the same failure holds the claim as pending. Every other build bundles
`claim-s1.stub.ts` behind `#claim-s1`.

The same build's hub is checked (`#checked-hub`): the token's discovery reads a TEE registry and its L2
recipient from the hub, and under a hub that holds them a wallet keeps a protected note only under an S1
of the link they name, and only one a later spend can use: its transaction holds it once, the S1's anchor
is a block of the PXE's own chain, and a screened S1's transaction landed within its window. Every build
that sends reads that pair from the hub through the node before the wallet first learns the token, and
refuses a hub whose pair is not the one the build expects, the manifest's `teeRegistry` and `teeL2Recipient`
here and zero on every other build, as a deployment mismatch with nothing registered. A build without an exit
co-signer sends nothing, so it takes a hub of either kind and shows what the wallet keeps under it. The token is registered at
the bridge's preflight, after its own checks, and again at the spend, so a build facing a hub of the
other kind spends nothing on Ethereum. A spend whose notes no S1 covers (an
unshield) would leave notes the wallet never shows, so it is closed before any wallet
request, with the reason in words, and so is the withdrawal from the public balance, which spends such notes too;
the connect request leaves them out. A private send, from one label or from several in one transaction, and a
withdrawal from a label, from one label or two in one transaction, publish an S1, and stay open (below). That leaves nothing on the page that funds a public balance, which is
what pays a payment request, so Request a payment is closed the same way. Every other build bundles
`checked-hub.stub.ts`, which closes nothing: where it sends, its hub is unchecked, so the token stores every
protected output as a standard note; a build that sends nothing takes a hub of either kind, as above.

The same build's ragequit goes out through the enclave (`#ragequit-s1`). The wallet builds the hub's
sponsored ragequit for the page's intent (payee, amount, label and an output seed the page draws) and
seals its validity request to the enclave (`sealSpendRequest`). The page checks that the payload is
exactly the one its intent makes, that its own node holds the wallet's anchor block, and that the
anchor's L1→L2 tree holds the enclave key's registration (else it draws a new output seed, so the retry
is built at a new anchor), relays the sealed request through the signer's front, and hands the enclave's
still sealed answer back to the wallet (`sendSealedSpend`), which opens it, checks the S1 against its own
request and sends the spend once. The page never holds the key to that answer, and simulates no spend.
What the wallet does is in [`packages/bridge-core/WALLET.md`](../../packages/bridge-core/WALLET.md). A
wallet without these methods stops the ragequit there, with nothing sent and the reason in words. Collect and Collect all check the signer first, then ask its
policy to co-sign each exit from a settle request built over the bridge client's checked deployment. An
exit reads ready only once Ethereum has finalized its proof, since the policy co-signs nothing else, and
Collect all leaves out an exit the policy refuses, or one whose own settle request cannot be built yet,
and sends the rest; the dialog marks it Left out, still listed, and that row's Collect says why. A
signer that is unreachable, busy or at its limit, or a node that contradicts itself, still sends
nothing. Each Collect all takes the largest exits first, and those an earlier one left out after the
others, until the page reloads. The Exits screen shows a payee's last complete list of exits and, as
a listing reads them, the rows it has not shown yet; a transaction's read rows take the place of its
unread ones, a row the last list shows stays until a listing ends without it, and a listing that
fails leaves the last list. Status reads take turns with the listing's. Once the first reads have
taken the free slots, three reads in four go to the largest exit waiting and the fourth to the
oldest: an exit is passed only by larger or older ones, and starts within four of its lane's reads
for each older one waiting, plus four. Every other build bundles `ragequit-s1.stub.ts`, and its
ragequit goes out through the exits adapter.

The same build's private send goes out through the enclave as well (`#screened-s1`), packed as any other
build packs it, up to eight labels to a transaction; a transaction of one label goes as a one-label send. While
an Aztec wallet is connected, the page reads the ASP bot's latest signed record (`/v1/records/latest`,
within the wallet's size bound) in the background, every tenth of the oldest age a send takes, at the same
pace whether the tab shows or not. A send reads nothing from the bot itself: one the page refuses
because the record leaves its label out checks that label against the lists the background load holds,
and says nothing of the posted list while those are not loaded. Before any wallet request it takes the
last record read and checks it at its own tip with the enclave's record checks, so it can say why a
record will not do with nothing sent, and every label of a transaction is checked against that one record.
The wallet then builds the sponsored `transfer_private`, or `transfer_private_labels` for several labels, under
that record, checks the record again itself, and seals the validity request (`sealSpendRequest`); the
page checks and relays it as it does a ragequit. The S1 dates the transaction out ten minutes after its anchor,
which the preview says before the wallet asks; a send the node lists no deadline for is held until that time.
Every other build bundles `screened-s1.stub.ts`, and its send goes out through the token sends.

The same build's withdrawal from a label goes out through the enclave too (`#screened-exit-s1`), one label or two to
a transaction while their total fits the token's amounts, so each transaction leaves one ticket. The wallet builds the
hub's sponsored `exit_private`, or `exit_private_pair` for two labels, for the page's `screened-exit` intent under the
last record read, checked as a send's, and the page checks and relays it as it does a ragequit. Its review says the
transaction's window, that a second withdrawal from other notes pays the payee again while the first may still land,
so its payee is worth a look on Exits first, and that each ticket is collected once Ethereum has finalized its
epoch's proof. Every other build bundles `screened-exit-s1.stub.ts`, and its withdrawal goes out through the
withdraw adapter.

A stack build whose target carries a deposit (the local stack; a testnet build, whose own pool carries one
when its deployment file bounds its mock ASP, reads only) offers Mint and deposit to a registered owner: one dialog that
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
says when that transaction links the two in public, naming the pool owner's address when it is the
payee. A payee collecting its own exit, the owner included, adds no link and is asked nothing; the
signed-in pool owner's address paying another payee is refused, in the review and again at the
hand-off, unless the user accepts that link for it. Every review, whoever sends it, also says that an
account which ever sent a bridge in ties that bridge to the exit when it collects; the page knows only
the bridges it sent itself, so it checks no history and never calls a sender clear of one. Collect all
does the same for up to 16 ready exits of one payee in one Ethereum transaction to Multicall3,
offered only where Multicall3's pinned code is. Its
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
of it included, or unknown past its deadline, releases it. Such a send holds no other account: a second
payment may be meant. Every dialog that pays someone says another account has one, by its name while
the connection shares it, and the held texts say that switching accounts does not show that it failed.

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
   choice. This demo sends both from that one account, which ties the bridge to the exit in public;
   anywhere else, collect from an account that sent no bridge.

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
payment reverts, the page holds request payments, for every account, until the node marks that revert
final or reads it included: paying the same code again can never land beside it, but paying a new code
can, and its call sets no deadline. Until then the page says it can still land and asks for no new
code. Exits, sends and claims stay open. The page reads the transaction again before it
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

## The allow-list check

A snapshot is untrusted input from the bot, so it is parsed and hashed only in the worker, and only
as far as a check needs:

- Only the page's background load asks the bot for a snapshot: from the moment an Aztec wallet
  connects, at the page's 6 s poll, in a background tab too, and never on focus or when the network
  comes back. A load reads the record and, unless its lists are loaded already, downloads their
  snapshot; those reads run outside the worker's queue, so no check delays them, and the poll waits
  for them alone. Only the worker's load of the snapshot waits its turn there, so a check that holds
  the worker moves neither a request nor the next poll. A label row, a send, Refresh and a screen
  that mounts check against the lists loaded and download nothing, so no request to the bot follows
  what the user does. A send whose record the lists loaded no longer prove waits for the next load,
  says "Waiting for the approval list to load" and can be stopped; it never brings a load forward. A
  batch's labels are all checked against one load's lists, or checked again.
- The page keeps the newest snapshot it fetched, in memory only (at most 40 MiB, both lists full),
  until the worker refuses it. A load compares the record with it, never with the lists the worker
  holds, so what the page asks the bot for never depends on how far the worker got. A new worker
  after a Cancel or a crash loads it, verified again, without asking the bot, and so does the next
  load after a snapshot that only waited behind a cancelled check. Of the snapshots downloaded while
  the worker is busy, only the newest goes in. Lists that fail to load leave the ones before loaded
  again, from their text, while the record still proves against them. A disconnect and a sign-out
  drop it all, and a load under way then.
- The lists loaded answer for a later record while their root is its own or its prior. A label they
  leave out under a record that has moved past them reads as loading, not as left out, and so does
  a label whose earlier state came from lists no longer loaded.
- The download is bounded by its bytes, counted as they arrive (the canonical largest list plus 1
  KiB; a Content-Length is never trusted), by 30 s of silence and by 300 s in all. Hashing has no
  deadline: one would refuse a legal list on a slow device.
- The snapshot's declared roots and its lists' lengths must be the record's before anything is
  hashed. A load builds each non-empty list's tree once: `ACTIVE` comes only from a tree built to
  its list's posted root, `ABSENT` only once every non-empty list's tree is, and every other label
  reuses those trees. An empty list (root 0) holds no label.
- Work is keyed by the record's lists, both roots and both lengths, never the sequence: a root does
  not fix its list's length, and a re-post (the same lists under a new sequence) costs no
  download and no tree build. A 404 reads the latest record and, when it keeps the lists, fetches its
  sequence once.
- A list that timed out is loaded again by a later load once 5 s have passed since its download, and
  one that does not match the chain or is too large once a minute has, then twice as long each time,
  up to 5 minutes; until then its labels say so, and that the page tries again shortly. The wait
  runs from the download, never from when the worker found the list bad, so the bot sees no check
  through it but one that held the worker longer than the wait. One that could not be read says so
  and is tried at the next load. A failure is held on the fetch it came from, and only while that
  fetch is the newest, so a refusal or a stop of lists a newer fetch replaced holds nothing. One
  whose load or check was cancelled waits for Check again, which lets the next load try it. One
  worker job runs at a time; the page shows a load's or a long check's progress and can cancel it,
  which ends the worker. Such a failure closes a label the same list showed active before, once that
  label's own check answers.
- A record with no list, before the first post or once the registry's poster is replaced (which
  clears it until the next post), downloads nothing. Its labels read as not checkable; a private
  send, an unshield and a withdrawal from a label are refused as on a stale list (a ragequit never
  reads the list); and the next post is read by the next load.

A testnet build (`build --mode testnet` with `PP_DEPLOYMENT`, a testnet deployment file, into
`dist-testnet/`) targets the own pool, or the operator's `pool1`, on Sepolia and the public Aztec
testnet. Its ASP and bot are the page's own `/asp` and `/bot`, which `serve --deployment` proxies:
the bot and the own pool's mock ASP on the file's loopback ports, and pool1's ASP at the operator's
pinned API within the limits the operator set for automated clients (`scripts/asp-allowance.ts`),
kept per server process.
[`TESTNET.md`](TESTNET.md) is the runbook.

## Known limits

- **A batch bridge is claimed in one Aztec transaction.** A bridge of 2 to 4 notes goes out in one
  Ethereum transaction, and the page claims it in one sponsored Aztec transaction once every message
  is ready, or 120 s after the first one is. At low traffic, someone watching both chains can match
  the two: the Ethereum sender and amounts to one Aztec transaction with one claim per note. The
  recipient stays hidden behind each claim's salt. Claiming together after a reload does the same for
  bridges to one recipient sent in separate Ethereum transactions, up to four to an Aztec
  transaction, and so shows that they share a recipient. Revisit if a claim transaction ever names
  its recipient.
- **A wallet must sign each sign-in payload the same way every time.** Sign-in asks for two
  signatures, the pool's own and a second that opens the bridge's own keys, and each derives keys
  from its `r`. A wallet whose signatures of one payload differ between sign-ins (a threshold or MPC
  signer with random nonces) gets other keys each time: a bridge sent under one cannot be claimed
  under the next, and its funds stay in the portal. The pool keystore's registration shows a changed
  first signature at the next sign-in; nothing checks the second before a bridge. Revisit before real
  money, or before such wallets are supported.
- **Configured web-wallet frames are not sandboxed.** The wallet SDK mounts each web wallet in an
  iframe without a `sandbox` attribute, so after a click inside its frame the wallet's page can
  navigate the top window, for example to a lookalike that asks the Ethereum wallet for the signature
  that derives the user's pool keys. Only a local build (`--mode sandbox`) takes web wallets, from
  `PP_WEB_WALLETS`; every other build lists none, and a testnet build refuses the variable. Revisit
  before any public build offers a web wallet: its frames then need `sandbox` without top
  navigation.

## Scripts

Run from the repository root with `bun run --cwd apps/web <script>`.

| Script | What it does |
|---|---|
| `dev` | Vite dev server on fixtures and the fixture wallet, on a port claimed from the host registry |
| `build` | Production build on fixtures and the fixture wallet, plus `dist/security-headers.json` |
| `build:local` | The build the e2e kit runs, with the real wallet connector: against a stack manifest (`PP_STACK_MANIFEST`), or fixtures from a sandbox run's artifacts (`PP_SANDBOX_ARTIFACTS`) |
| `check:stack-build` | Builds against a synthetic local stack manifest, the same manifest naming the enclave signer, a synthetic remote one, the testnet fixture file and fixtures; fails on any fixture or build-only module or bot account in a stack build, on an `expected` value in the testnet build or any origin beyond its node and L1 RPC, unless the demo sender is in both local stack builds alone, the in-process enclave's co-signer and key in the local one without the signer alone, and the policy co-signer, the sealing of the claims S1's, the ragequit, the private send and the private withdrawal, and the checked hub's policy in the one naming the signer alone, and if any build holds the demo sender's key |
| `preview` | Serves a fixture build with its security headers |
| `serve` | Serves a build with its security headers and the proving files of `transact_1x1` and, except for an operator's pool, `deposit` at `/<cid>`, read from `PP_CIRCUITS_DIR`; with `--deployment <file>`, a testnet build on 127.0.0.1 with `/asp` and `/bot` proxied |
| `typecheck` | `tsc --noEmit` |
| `test` | Unit and component tests (Vitest on Bun, jsdom for components) |
| `test:headers` | Checks both servers' headers the way the e2e kit starts them; `-- --target <file>` checks `serve --deployment` over that file's testnet build instead |
| `test:testnet-smoke` | `-- --target <file> [--no-upstreams]`: the testnet build in Chromium behind `serve --deployment`, reading the node and the L1 RPC from the page |
| `e2e` | Runs the e2e kit in stack mode: the local stack, the test wallet and Playwright against `build:local`; with `PP_E2E_EXPERIMENTAL=1`, on the experimental generation and the specs under `e2e/experimental` alone |

## Recovery

A holder can always leave from a device restored from the account's keys alone, with two exceptions: balance notes tagged under an interactive handshake that the holder's wallet signed for that note's (sender, holder) pair stay hidden until the wallet imports that handshake's ephemeral key (`eph_pk.x`); and change, a claim or a paid payment request whose log the device that built it withheld or wrote unusably, which only a device holding the account's keys can do (shared keys, delegated proving); such a note is lost unless that device still has it. A wallet that signs interactive handshakes must back up each key. A wallet that cannot sign one, such as the embedded test wallet, is not affected by the first unless the account signed one in another wallet. On a build whose manifest names the enclave signer, that leaving takes a wallet that builds and sends spend requests (`sealSpendRequest`, `sendSealedSpend`), with the account added to it for the bridge. Only the test wallet builds them, from the notes the PXE's debug API lists; no production wallet implements the method, so on such a build an account restored in a real wallet cannot leave through this page yet. `e2e/experimental/ragequit-s1.spec.ts` leaves from a second device whose wallet got the account from its secret alone.
