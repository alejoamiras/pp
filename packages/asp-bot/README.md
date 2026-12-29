# @pp/asp-bot

Posts the pool's ASP root to the ASP registry on Aztec and serves the snapshots that let a client
build a label path. Demo grade: snapshots live in memory, and a restart serves only what it posts next.

## What a tick does

1. Reads the checkpointed Aztec tip, its number, hash and checkpoint from one `getChainTips` answer,
   and the registry's record at that hash, and selects the newest Ethereum block whose time is not
   after the tip's and whose number is not past the block that carried the tip's checkpoint (see
   Trusted inputs): from `latest` in the standalone, from the configured tag under `startBot`.
2. Reads `latestASPRoot()` at that block and, for a root it has not matched yet, the ASP API's root
   and then its leaves (see The ASP API). It refuses leaves that do not hash to the block's root. For
   the root it matched last, it asks the API's root alone, on the same floor (see Trusted inputs).
3. Builds the approved birth set from the verdicts it kept since its last pin and the blocks after it
   (see Births), and halts with `births_pending` while a birth is still unjudged or the payment
   windows are short of the pin. A scan that throws
   fails the tick (`tick_failed`), and so does a list longer than one tree holds. In either case a
   pool change that drops a leaf of the record's pool list still posts, with the record's own birth
   list, and logs `births_pending` with `removal: true`.
   That needs the bot to know the record's lists, or the record's birth root to be zero. **Known
   limit:** over a record whose lists it does not know and whose birth root is not zero, as after a
   restart, an Aztec rewind or a dropped send that landed, a removal waits until the scan judges every
   birth and stops throwing.
4. Halts with `size_mismatch` when the record holds one of these roots with a list of another length.
   One root has one honest list, so one of the two lists is collapsed, and the feed must not replace
   the length on chain. It drops the list it fetched and downloads the feed again on a later tick, no
   sooner than its request floor (see The ASP API), and the halt clears once the lengths agree. The
   log line names the list, both lengths and what to do: compare both lists with the ASP's published
   list; if the feed is wrong, fix it; if the posted length is wrong, fix the feed first, then the
   admin calls `set_poster`, which clears the record at the next sequence. A post the bot prepared
   before the reset then fails instead of putting the old list back, and the bot fetches the feed
   again before it posts. Fix the feed first: a collapsed list still hashes to the Ethereum root, so
   the bot would post it again. Two resets in flight land in either order; each advances the
   sequence, and the one that executes last sets the poster.
5. Posts when the pool root or the birth root changed, with the length of each list, naming the
   record's root as the prior to keep when it knows the record's lists and neither list dropped a leaf
   of them, and 0 otherwise, which retires every earlier root. Unchanged roots post only when
   `postNow` asks, at a newer Ethereum block: no record ages out, so nothing needs a heartbeat.
   Before sending, it checks the registry's `post_root` assertions itself (sequence, non-zero root,
   monotonic block and time, observation lag ≤ 1800 s, lengths) and the bound on the block number (see Trusted inputs), so a refused post is a logged
   skip, not a failed transaction. The lag counts the tick's own time since it read the tip, and is
   checked again once the snapshot body is built, just before the send; a late post is skipped with
   `lag` and changes nothing the bot serves.

Each length is the one the bot built its root from, so the record commits the list the bot saw: a
feed that lied when the bot posted is not caught by any client (see `@pp/label-paths`).

Every line the tick writes carries `tickMs`, the tick's time so far, and once the births are read their
counts: `births` and `requests` judged, `fresh` receipts read, `pending`, `unresolved`, `refused` (logged
or not), `contested`, `paidEvents`, `paidThrough` (the last block every payment window has read, see Page
limit), `rescan` (`none`, `rollback` or `full`), `cap` (`below`, `held` or `full`, see Full list) and
`syncMs`, the PXE sync. A tick that takes more than `tickWarnSec` (default
300) to decide writes `tick_slow`; the wait for a post's inclusion does not
count. `births_stalled` warns once when the pending count has not fallen for `pendingStallTicks` ticks
(default 10), and `births_unresolved` once when some births have stayed unresolved that long. A tick that
throws writes `tick_failed` with `error` and the `step` it stopped at: `tip`, `record`, `poster`,
`l1Ceiling` (the Aztec node's Ethereum block for the tip's checkpoint), `l1Block`, `aspRootAt`, `aspApi`
(the ASP API's root or leaves), `births`, `sign` (the ASP record's signature) or `post`. Once the stop signal is set, neither runner starts a
tick. In the standalone, whose teardown stops the wallet and the reads under a running tick, a tick whose
failure first surfaces after the signal writes `tick_abandoned` with the same fields instead, and asks the
ASP API nothing more; one whose failure surfaced before the signal stays `tick_failed`, even if the signal
comes while the tick still waits on the API's root.

An `error` on any line (`tick_failed`, `tick_abandoned`, `births_pending`, `asp_root_unconfirmed`,
`teardown_step`, `fatal`) is fixed words. The bot's own errors, the record reader's and the ASP request's are
logged whole. Any other error, from the Aztec node client, viem, the wallet or the runtime, is logged as
`client <class>`, with its numeric code when it has one (`client Error, code -32702`) or a connection
failure's code from a fixed list (`ECONNREFUSED`, `ETIMEDOUT`, …). The Aztec client puts the host's URL and
the answer's body into its text, and viem the URL and the request, and a URL can carry a key. A rejection
that is not an Error is logged as `a rejection that is not an Error`. `births_pending` carries `error` only
when a read failed or the scan threw; pending reads alone carry none.

The Aztec SDK's own lines are not the bot's: its node client writes a warning with the failed call's error,
URL included, which `LOG_LEVEL` at `error` would hide only with every other SDK warning, and it takes no
logger the bot could filter. Point the bot at a node URL that carries no key, or keep the SDK's lines out
of shared logs.

### The list cadence

A post that only adds keeps the root before it live, so one such post between a client's path read and
its spend's landing costs nothing; a second one fails that spend, as a removal does at once. The
standalone's `listCadenceSec` (0 by default, and always 0 under `startBot`) spaces additions:

- A change waits until that much Aztec chain time has passed since the read of this process's last
  list-changing post, then posts with every change the bot can match by then. A post whose send
  failed but which landed counts, once the record shows its roots at its sequence. After `set_poster` clears the record, the
  first post goes at once. The bot remembers such sends once per pair of lists at a sequence, with the latest read of the
  pair, at most 4 pairs, as the snapshot book does, and 8 in all. A fifth drops the oldest and keeps only its
  sequence and read: the cadence moves for it only when a record at that sequence holds roots no remembered
  send has, and starts then from the latest read dropped there. A `postNow` re-post of the bot's that lands
  there counts too, which holds the next change longer, never sooner. Outstanding sends survive a feed size
  mismatch and are forgotten at a reset or once the record passes their sequence, so a prune that later
  replaces a landed send with another one at that sequence is not seen, and the cadence counts from the
  first.
- `postNow` posts a waiting change at once.
- When an attempt at the ASP API finds no set matching the selected block, as while the operator's
  root moves faster than that block's lag, the bot posts the last set it matched, at the newest block
  where it matched: a due change, or a `postNow` re-post of the posted lists. It first reads that block's root
  again with `requireCanonical` and posts nothing until that read succeeds (`matched_block_unconfirmed`):
  a reorged block stays unposted, a dropped request is retried on a later tick. An approval newer than
  that block waits for a later post. A deferred attempt waits for its floor
  instead, since the next attempt may match a newer set to batch.
- A change that drops a label from either list the record holds does not wait for the cadence: it
  posts on the first tick that matches it and passes the posting checks, with every change matched by
  then. A removal is a revocation, and holding it would leave the label spendable for up to the cadence
  longer. When a later attempt at the ASP API waits for its floor, a pool removal already matched goes
  out at the block it matched, once that block's root reads again. The bot knows the record's lists
  from its own post, from a send that failed but landed, or from the lists it builds when their roots
  and lengths are the record's, and a zero birth root is a known empty birth list. **Known limit:**
  over a record whose lists it does not know, as a send dropped at its bound that landed, or an older
  record an Aztec rewind brought back, a removal reads as an addition and waits for the cadence, at
  most that long from the latest read the cadence counts from; its post keeps no prior, so it retires
  the record's root as a removal does.
- The hold lives in memory, so after a restart the first change posts at once.

Holding a change therefore delays only additions: a removal posts at once, and no record needs a post
to stay spendable. A bot without a cadence posts each change at once.

**Known limit: Ethereum reorgs.** The standalone does not wait for finality, so a root reaches Aztec
minutes after the operator publishes it, and a reorg can still undo it on Ethereum. The bot reads the
root at the selected block's hash with `requireCanonical`, so the tick fails on a node that has seen
that block reorged out. The root then passes the same leaf and posting checks as any other, but its
block's canonicality is never checked again: the record keeps the root, naming a block that may no
longer be canonical, until a later post replaces it. If the reorg drops the operator's update for
good, the labels it added stay usable as under any posted root: private sends anchored to that record
land until their expiry, 600 s after their anchor, and an unshield or a screened exit lands while the
root it proved against is still live. After a
reorg at or below the record's block, `post_root` takes only a block that is not below the record's
and not before its time, and at the record's own height only one at the same time; the bot checks
the same rule before every post.

### Signing its observations

With `secrets.aspSigner`, a 32-byte secp256k1 key whose address is `deployment.aspSigner`, the bot signs
an ASP record v1 (`@pp/bridge-spec/aztec/asp-record`) on its ticks and hands it, with the two lists behind
its root, to `onSigned`, and serves the latest at `GET /v1/records/latest` (see [Snapshots](#snapshots)).
Every screened request the enclave's policy accepts has passed its record check (`checkAspLiveness`,
`@pp/tee-policy/asp`): a record signed by that key no longer than the registry's window
(`deployment.aspWindowSec`) before the request's anchor.

- It signs the pool set the tick itself matched at the selected Ethereum block, at the pinned Aztec
  block's time, never the last set an earlier tick matched. It signs it with the birth list the registry's
  record names at that tip. A birth change reaches a signature only once the registry holds it. A pending
  judgment does not prevent signing a pool change when the registered birth list matches the signer's
  cached registry, posted, or last-built list, or when the registered birth root is zero; it then signs
  before the birth scan, so a slow scan does not delay the signature. A zero birth root is the empty list.
- It signs nothing while it holds no list for the registry's birth root at the registry's length, as after
  a restart with other tokens configured, and logs `record_unsigned {reason: "births_unheld", birthRoot, l1Block}`.
  If another poster restores an older birth list the bot no longer holds, the bot skips signing while that
  list is unavailable. It becomes eligible to sign again when its scan recovers the registered list or the
  registry names a list it holds.
  It also signs nothing over a pool list that builds to the registry's pool root at another length
  (`size_mismatch`, as for a post). Besides those roots and lengths, the registry's stored record feeds it
  only the sequence; it signs whether or not this account is the poster.
- A record names as its prior this process's last signed root, while both new lists keep every leaf of
  that root's lists; otherwise, and after a restart, it names none.
- It signs a new root at once, and unchanged roots again once `signCadenceSec` (300 by default) of Aztec
  chain time has passed. It never moves back in Ethereum block, block time or Aztec time.
- It refuses to start unless `signCadenceSec + inclusionMarginSec + checkpointLagSec` (lag 60 by default)
  is below the window, and skips a signature that the tick's own run time would leave too late.

## Births

A label born on Aztec, by a labelled token's `shield` or by a paid payment request, joins the birth
root once the bot approves it. For each token in `config.tokens`, the bot's PXE holds the intake's
keys and decrypts the `BirthAnnouncement { label, secret, owner, amount }` events the token sends the
registry's birth intake. For a shield, `owner` is the payer, whoever the note went to. Every
announcement one account sends the intake rides that pair's one reused handshake, so the intake links
one account's shields to each other. A request's opening sends the intake nothing, and its payment
names the payer, not the opener (see Payment requests). It approves a shield's birth only when the
announcement's own transaction proves it:

- the transaction succeeded, in a block at or below the tick's checkpointed block that is that block
  or in its archive, with an effect that is a leaf of the block's tx-effects tree (the node's witnesses,
  verified by the bot), and in the block where the PXE found the announcement;
- `label` equals `birthLabel(token, owner, amount, secret)` (`@pp/bridge-spec/birth`);
- the same transaction's verified effect carries the token's public `ShieldDebited { birth_id, owner,
  amount }` with `birth_id = birthId(label, secret)`, and the siloed birth nullifier.

The birth set is the sorted `hash_1(label)` of every approved birth, up to one tree's worth (see Full
list). While the PXE is behind the checkpointed block, the tick posts nothing: a partial set would drop
births from the root. Logs name
a refused birth by its transaction hash and a reason, never by an announced field.

### What a tick reads

A verdict proven against the pin, a receipt anchored at or below it whose status agrees with itself
and, for an announcement, sits in the block the PXE found the event in, is a fact about the pin's chain.
The bot keeps such verdicts in memory with the pin they were read at, and a later tick reuses them
when its own pin links to that one: the same block, or a later one whose archive proves it. Each tick
still reads every event from the PXE, which is local, but reads receipts only for events it has not
judged, and `RequestPaid` events only past the last block its payment windows read whole. A tick costs
what changed since the last one, not the whole history.

- **Reorg.** When the last pin does not link, the tick rolls back to the node's proven tip, kept with the
  pin once its archive proved it: verdicts at or below that block stay, and the tick reads again above
  it, its payment windows from that block or from where they had reached, whichever is lower. Without
  such a block it scans in full. A rollback or rescan logs `birth_rescan`.
- **Failed reads.** A failed read that finds events (the PXE, the payment query, the link check), a
  payment page that places a payment outside the blocks it was asked for or a payment whose verdict is
  kept in a new block, or a pin that changes during the tick fails the tick, keeping nothing. A node that
  keeps re-reporting such a kept payment fails every tick: nothing is posted until
  its answers agree again or the bot restarts. A failed receipt read leaves its
  event pending: the tick keeps what it judged, stops starting reads (at most `readConcurrency` at
  once, default 8), waits for those in flight, and posts nothing until a later tick has judged them all
  (at the cap, only those that could enter ahead of the cutoff; see Full list).
- **Page limit.** The payment scan asks each page for the payments after the last one before, at the
  node's own page size, and reads on until a page comes back empty: a short page is not the end, since
  nodes serve different sizes. It fails the tick at step `births` when an answer has no page, or any
  payment on a page does not come after the one before it or lies outside the blocks asked for. Each
  tick reads one window: once it holds `PAYMENT_WINDOW`, 100,000 payments, it ends at the last block it
  read whole, and the next tick reads on from there, the progress kept in memory with the kept facts.
  Until the windows reach the pin the tick posts no birth list (`paidThrough`, below the pin), as for a
  pending birth, so a full scan of more payments takes one tick per window, with no limit on the total.
  A block that alone holds that many payments fails the tick the same way; no block can hold so many.
- **Answers that disagree.** A receipt the node cannot place in the pin's chain, a status that
  contradicts itself, or an event the PXE reports in another block than its receipt is refused for
  the tick, never kept, and read again on the next (`unresolved`). A kept verdict whose event the PXE
  no longer returns, or reports in another block, stands and counts as unresolved. `contested` counts
  the unresolved items that share an `E.x`, a label or a commitment with another payment.
- **Full list.** One tree holds 2^18 births (`MAX_BIRTHS`). Past that, the set is the first 2^18 in
  chain order, by block, then the transaction's position in it, then the leaf; the rest are left out,
  and `births_full` says once how many. A restart builds the same set from the chain, so the bot signs
  over the registry's list again. The cutoff counts only births in blocks below the lowest one a
  judgment that is not final sits in; a commitment with an unjudged payment counts from its oldest
  payment, since it may stand on that one. Until the cap is reached there, a list that births not yet
  final could push past the cap waits (`cap: "held"`), as a pending birth does, so a later admission
  never pushes out a birth already posted. A judgment not final counts from the lower of the blocks its
  finder and its receipt name, and only a receipt that names the transaction's position in its block is
  final; the bot takes that position from its node. A commitment already in the list takes no second
  place while another of its payments is open, and a payment refused for good holds no cutoff. At a full
  list, an event the node or PXE reports late or above its own block can swap one birth for another (a
  PXE that keeps placing a birth high while its receipt read fails lets a later birth post first); the
  bot then posts and signs its own list.
- **Restart.** The kept verdicts live in memory only, so a restart, like a reorg below the proven tip,
  costs one full scan. At 2^18 births, 135 ms per node call and 8 reads in flight, that is about 17
  minutes when shields come 21 to a transaction, and hours when every birth is its own transaction.

Limits of an inconsistent node, all cleared by the next tick whose answers agree:

- after a restart or a rollback, one post can omit a label an earlier post had;
- in a conflict group (an `E.x` that payments of more than one commitment name, or a commitment with
  more than one candidate payment), one post can admit a label the rules refuse, as a full scan of the
  same answers would. `contested` shows it when the hidden member was judged; a member the PXE never
  returned is not counted.

The bot reads each block's `RequestPaid` events once, so it trusts an anchored page to be complete. A
payment the node leaves out of the page for its block stays unknown, and one it places in another
block than its receipt stays refused and counted as `unresolved`, until a restart, or a rollback that
reads its block again. `paidEvents` on every tick line shows a difference across a restart. What makes
an honest node's page complete, and what is left to trust, is under The Aztec node in Trusted inputs.

### Payment requests

A request's label takes two transactions. The opening (A) draws a fresh key pair `(e, E)`, takes
`secret = requestSecret(app-siloed ECDH(e, intake))` and fixes `requestLabel(token, secret)` in a
partial note; it logs `RequestOpened` to its owner and sends the intake nothing. A payment (B), by any
holder of the code (commitment, payment key and `E.x`), logs
`RequestPaid { commitment, payer, amount, eph_x, intake }` in public, where `intake` is the registry's
intake that B checked. Against the tick's pin:

1. The bot pages the token's `RequestPaid` events past the last block its windows read whole, one
   window a tick (see Page limit), each page anchored at the pin's hash, so the node answers as of
   that block or refuses, and keeps them as candidate payments by commitment. An unpaid request is
   not seen and costs nothing.
2. Each candidate B must have succeeded at or below the pin, in a block that is the pin or in the
   pin's archive, with an effect that is a leaf of that block's tx-effects tree (the node's
   witnesses, verified by the bot), and carry the commitment's completion nullifier. Its fields come
   from B's own `RequestPaid` log for that commitment, never from the event endpoint; an `eph_x`
   outside the scalar field is refused (`invalid_fields`).
3. A log that names another intake is skipped: no leaf, no refusal, no derivation. A log that names
   the bot's intake must come with the siloed ephemeral nullifier of its `eph_x` (`no_ephemeral`).
4. The bot asks the intake's PXE for the label of `eph_x` (`request_label_of`, which reads aztec's
   app-siloed shared secret through the PXE's own oracle), so the intake's address secret never
   leaves the PXE.
5. Two standing payments refuse the request (`double_paid`); a payment above the pin leaves it
   pending, and one the log query places in another block than its receipt is refused
   (`inconsistent`) until that block's page is read again. Among the payments that stand, a label
   that more than one commitment derives is refused (`duplicate`); an exact repeat of one event
   counts once.

`payment_refused` names a candidate B, with a reason. The payer and amount are what a policy would
screen; today the bot admits every request that stands.

The intake learns, per paid request, the label, commitment, payer, amount and block, as anyone reading
`RequestPaid` learns all but the label. It does not see an unpaid request through the chain, but a
payer's dry run sends the public step's arguments, `E.x` included, to the node that simulates it, so
an intake that runs that node can derive the label of a payment never sent. What stays visible: a
transaction's fee payer (the app sponsors openings and payments, so their fees name no account, but
an opener that pays its own fee is named to anyone holding the code), a holder of the code finding the
opening from its validity nullifier, a tag the opening shares with another send of its owner (Shared
tags, under Delivery in the token's README), and the timing of the opening, the payment and the root
that admits the label.

Each refusal (`birth_refused`, `payment_refused`) is logged once per process, up to
10,000 distinct ones (`REFUSAL_LOG_LIMIT`). Every tick presents every refusal it holds again, so the reader
cannot forget old ones to make room without logging them again on each tick. Past the limit it writes one
`refusals_unlogged {limit}` and logs no more refusals until a restart, and those births and payments
stay refused; every line's `refused` count still says how many the tick holds. Anyone can cause a
refusal for the price of a transaction.

The pin is the checkpointed block, not the proven one. A prune of unproven blocks can drop B after a
root admitting its label is posted, and another code holder can then pay the request with a payer
and amount the bot never saw; nothing the bot decides depends on them today.

### Pausing, resuming and rotating the intake

The bot reads one intake, the one its intake secret derives.

- **Pause and resume.** `set_birth_intake(0)` refuses shields, openings and payments anchored after it
  ("birth intake unset"). A shield anchored before the pause still lands until its expiry,
  `INTAKE_WINDOW` (30 minutes) after its anchor, and announces to the paused intake; an opening
  anchored before it lands within the wallet's default expiry, sealed to the paused intake. A payment
  anchored before the pause and executed after it reverts with "intake changed", which leaves its
  request payable. Labels already admitted stay in the root. `set_birth_intake(<the same intake>)`
  resumes, and every code opened before the pause is payable again. Do not restart a standalone bot
  during the pause: it refuses to start while the registry names another intake.
- **Rotation.** Do not move to another intake while balances are outstanding. The bot restarted
  with the new intake's secret reads only the new intake's births and the payments that name it, so
  its next root drops every label admitted under the old one, shields included. A paid request not
  yet admitted strands. An unpaid code can no longer be paid, since its label and its validity
  nullifier name the old intake: a payment proved before the switch and included after it reverts
  with "intake changed", and one proved after it fails "reading an unknown nullifier", as a code
  whose opening has not landed yet or a mistyped code does. Either way the payer asks the recipient
  for a new code. Holders keep the ragequit exit. A rotation with outstanding balances needs the old
  intake's keys and the handoff below.

### Handing the intake to the pool operator

The registry's admin calls `set_birth_intake(<their address>)`. Their script reads
`BirthAnnouncement` with their intake key, derives each paid request's label from its `eph_x`
through their PXE, runs the checks above, and posts the sorted
`hash_1(label)` set as `birth_root`. Only the poster posts, so the full handoff is
`set_birth_intake` plus `set_poster` to their accounts. Only the previous intake's key reads the
births announced before the switch and derives the labels of the requests paid under it, and
`set_poster` clears the record. So the previous holder
hands over its approved set first, and their first post carries that set plus every birth they have
read. A shield proven against an older anchor still delivers to the previous intake for up to
1800 s after the switch, so the previous holder also reads that window and passes those births on.

## Snapshots

| Route | Answer |
|---|---|
| `GET /v1/snapshots/latest` | The snapshot of the record the registry holds. |
| `GET /v1/snapshots/<sequence>` | That sequence, while held; else 404. |
| `GET /v1/records/latest` | The record this bot instance signed last, with the lists behind its root; 404 before its first signature or without a key. |

Snapshot bodies are the `@pp/label-paths` wire format. Every answer is `cache-control: no-store` with no ETag,
because a sequence the bot no longer holds must never be served from a cache. Any method but `GET`
gets 405. The handler ignores the query string, so a label a caller puts there reaches nothing. `@pp/label-paths`
checks each list's length and root against the registry's record, so the server can neither forge a path nor
leave a label out.

The record route serves the record this bot instance signed last, in `@pp/bridge-core/asp-record`'s
signed-lists wire form. A client parses it with `parseSignedAspLists` and must check it with
`verifiedAspRecord`, under the binding it pins from its own deployment. `version` is the number 1; every
other number is a decimal string, and the leaves are those of the pool and birth lists:

```json
{ "version": 1,
  "signed": { "record": { "sequence": "…", "poolRoot": "…", "birthRoot": "…", "l1Block": "…",
                          "rootTime": "…", "root": "…", "priorRoot": "…" },
              "signedAt": "…", "signature": "0x…" },
  "lists": { "pool": ["…"], "birth": ["…"] } }
```

- It is serialized when signed and replaced by each later signature, a change of births alone included. A
  restart, or another bot instance started in the same process, serves nothing until its own first one.
- Its pool list does not wait for a post: a bot that holds an addition for `listCadenceSec`, or that is
  not the poster, serves what it signed. So it can show a pool removal before the post of that removal
  lands. That removal is already public, in the ASP's root on Ethereum and in a set its API served for
  that root. Its birth list is the one the registry's record named at the tip the bot observed, so it shows
  no birth change the registry did not hold then.
- `sequence` is the registry's at the tip the bot observed, which `set_poster` can move before any post. It
  names no snapshot, and the lists need none: `verifiedAspRecord` rebuilds both roots from them and checks
  each list's bounds. The signed record carries no list length.
- A 200 can already be too old for the client's anchor. The enclave takes a record signed at most
  `deployment.aspWindowSec` before it, and the client may want a margin on top. `verifiedAspRecord` refuses
  such a record with `code: "POLICY_REFUSED"` and `refusal: "S1_ASP_STALE"`, or with
  `code: "ASP_RECORD_MARGIN"` for the margin. A new record comes only with a later signature, and none has a
  deadline: a bot that cannot sign (a failed read, lag, or no list for the registry's birth root) serves the
  same 200. A record signed after the client's anchor (`S1_ASP_STALE` too) needs a newer anchor, not
  another read.

A post's sequence is served from the moment the node acknowledges its transaction, when the wallet
returns the hash it computed, because the record names it as soon as the post is in a proposed block.
A send that fails before then holds nothing, even one the node took whose acknowledgement was lost: if
it lands, its sequence has no body here until a tick finds the same lists or the next post lands. Each
tick that finds the record naming lists this process holds no body for, as the poster, logs
`record_unheld {sequence, poolRoot, birthRoot}`. After a start, the first tick logs it too, then holds
the record's body if its own lists are the record's. `/latest` moves at the checkpoint. A 404 means
this process does not hold that sequence, or holds more than one send there not yet resolved.

The bot keeps the body of each outstanding post until its sequence resolves. A send whose wait timed out
may still land after a later post at the same sequence with other lists, so each keeps its body, and
whichever lands is served once the bot reads the record. While two or more are outstanding at one
sequence, that sequence answers 404 until a record read resolves it: the first tick after one of them
is checkpointed. If the record moves past that sequence before such a read, as when `set_poster` clears
it at the next one, all of them are dropped, the one that landed included, and that sequence answers
404. At
most 4 distinct pairs of lists are kept per sequence; a fifth drops the oldest and logs `body_dropped
{sequence, poolRoot, birthRoot}`, and if that send lands after all its record has no body here until
the next post.

A sequence is held while a spend can still prove against it, at any age: each tick, and each send
once it reads the landed record, keeps below the record one body per live root (the record's root or
its prior), the newest sequence that posted it, and drops the rest, so a post that retires the prior
drops its bodies at once. A root the record's own body already serves keeps no older body. The
current record's body, which `/latest` serves, and those of sends not yet checkpointed stay. That is
at most two bodies below the record, and up to 4 more while sends at the next sequence are
outstanding.

## Running it

`startBot(config)` starts the bot in its own process group and resolves once `/latest` serves. The
handle's `postNow()` asks for a post at once, and `stop()` closes the bot's stdin and sends SIGTERM to
the bot alone, then to the rest of its group (the PXE's bb helpers) once it has gone, SIGKILL past
`killAfterMs`. The bot exits once the tick in flight ends; a record read in it that retries a dropped
connection can hold that up to about 64 s longer (three requests in turn, each up to 1.25 s of waits
and two more 10 s attempts), so a stop can reach SIGKILL at the default `killAfterMs` of 30 s. The ASP
API's root, asked after a matched tick decides, can add up to its 10 s timeout. It then
releases the bot's port row and, with `removeDataOnStop`, deletes its wallet
store. On the local network, the poster and
intake accounts derive from the stack's run id (`localBotAccounts`), so no key is configured.

The bot needs its Aztec node to serve a checkpoint with its Ethereum publish data (`getCheckpoint`
with `includeL1PublishInfo`): against a node that does not, every tick fails at step `l1Ceiling` and
nothing is posted. Before a bot starts against a node it has not run on, ask that node once, without a
key, for the checkpointed tip's checkpoint with that data, and check that it names a published
Ethereum block.

Either runner refuses to start while the Aztec logger (`LOG_LEVEL`) is below info for any module: the
bot's PXE decrypts the intake's births, and the SDK logs decrypted events and notes at verbose and debug.

Either runner also refuses to start when the configured registry is not a whole Aztec address (`registry:
not an Aztec address`, without echoing it), when the node answers another address for it, when the
registry's instance does not run the class of the artifact the bot was built with (`registry <address>
runs class …`), and when a token's instance does not run the labelled token's class, now or at its
deployment. The PXE registers a mismatched artifact without complaint, and the bot then fails every tick:
a bot built from another tree must not get that far. The registry has no upgrade path, so its current
class is the one it was deployed with.

## The ASP API

The bot reads the API's root from `GET /association-set/root` and the pool's leaves from
`GET /association-set/leaves`. The standalone always scopes both queries by `chainId` and `entrypoint`,
since one chain can host several pools. It treats every answer as untrusted:
- every request carries the User-Agent `pp-aztec-bridge-bot/<version>`; the standalone's `userAgent` may
  add a version or comments after that product token, never replace it;
- one call is one request: it follows no redirect and opens a fresh connection, so a dropped one is
  never resent;
- it asks for an unencoded answer and inflates gzip, deflate or br itself, refusing any other encoding;
- the deadline is 10 s for the whole body;
- the answer is capped at 24 MiB, before and after inflating;
- before parsing, an answer with more commas outside its strings than 2^18 entries allow (the registry's
  list limit), or with more than 16 containers, is refused; after parsing, more than 2^18 leaves, or a
  leaf outside [1, p), is refused;
- no error quotes the answer or the URL.

Every post carries the root the ASP registry holds on Ethereum at the selected block, with that
block's time and a set that hashes to that root; the API cannot make the bot post anything else.
The root endpoint names the API's current set and signals that its leaves changed: a set counts as
current when it was downloaded in this attempt, or when the root answer the attempt uses names its root.

The operator's terms for its API: the root at most once every 5 minutes, the leaves only when the root
changes. The standalone asks the root at most once every 5 minutes and downloads the leaves at most once
in those 5 minutes. An attempt asks the API's root, and downloads the leaves in the same attempt when that
root is not the root of the set it holds; the steady state below is the one other case. The 5 minutes
count from the start of each root request, so a failed or timed-out one uses the allowance too.
- **Steady state.** While Ethereum's root is the one the bot last matched, an attempt, made after the
  tick decides, asks the API's root alone and compares it (see Trusted inputs). A change of Ethereum's
  root within the 5 minutes that ask started, or the recovery after a reset or a size mismatch, takes
  that ask's answer and asks no root again. It downloads the leaves when that answer is not the held
  set's root, and also when it is the matched root, which Ethereum's has left since and the API may
  have too. So an ask that got an answer delays no change. The cost: when Ethereum leads the API, that
  download returns the unchanged list, once for such a change. It does not repeat in later floors while
  Ethereum's root stays unmatched, since only a matched tick's ask lends its answer. If it fails, the
  held set stays dropped, so the next attempt downloads again. A second change in the same 5 minutes, or
  a change after an ask that got no answer, waits for the next attempt.
- **Root changes and mismatches.** When Ethereum's root changes, after an admin's reset or after a list
  fails a check, the bot makes an attempt. It keeps the set it downloads, matched or not, and downloads
  again only when the API's root is not that set's root, or once as in the steady state above. When that
  set does not hash to Ethereum's root, the bot posts nothing new, keeps serving a snapshot it holds, and
  asks the API's root again after the 5 minutes, downloading nothing until that root changes. The
  `asp_root_mismatch` line says whether the attempt downloaded (`fetched`); its `apiRoot` is the root
  answer the attempt used, in the steady-state case the matched tick's, which can trail the set just
  downloaded (`aspRoot`).
- **Known limits.** A root endpoint that keeps answering a root other than that of the set its last
  download returned (one that lags leaves that keep changing) gets a download on every attempt, one per
  floor. A root request that fails or times out, a matched tick's included, ends the attempt: nothing is
  downloaded and no new root is posted until the next attempt, 300 s after the failed one started; a
  root already matched can still be posted from memory.
- **Resets and size mismatches.** When the bot reads a new cleared sequence, or a posted root comes with
  a list of another length, it drops every set it holds, so its next attempt downloads the leaves even
  if the API's root has not changed. A set downloaded since a reset is reused while Ethereum's root
  stays the same.
- **One process per pool.** The floor and the sets live in the process's memory, so a restart or a
  second process for the same pool asks the root and downloads the leaves at once. Run one process per
  pool, and do not restart it in a loop.
- **The local stack.** Its child bot has no floor.

## Trusted inputs

The Ethereum endpoint is trusted: the bot takes its blocks, and the registry's root at them, as given.
Two checks bound what it takes.

- **The block number.** The Aztec node names the Ethereum block that carried the tip's checkpoint, by
  its own view of Ethereum, from the checkpoint whose hash the tips answer gave. Selection starts at or
  below that block, however many blocks follow it, so an endpoint on the node's chain is never refused,
  and never returns a block past it: a block the endpoint answers at another height than the one asked
  for fails the tick. A block a held change matched on an earlier tick can be past it once the node's
  block moves back; more than 32 past, it is refused before it is posted. A node that cannot name that
  block fails the tick, so no post goes out without the bound.
- **The API's root.** While Ethereum's root is the one the bot last matched, each attempt asks the
  API's root (above), after the tick has decided, and compares. A difference is logged and the bot
  keeps posting, so the Ethereum endpoint is still trusted for a root that stays unchanged. A halt on a
  lasting difference comes once a run on the testnet has measured how long an honest API and the
  registry differ.

The ASP API's leaves are trusted as well. For a root the registry does not already hold at another
length, the bot signs, and as poster can post, any list from the API that rebuilds the root Ethereum names.
Such a list that is not the ASP's leaves, as the root alone or an inner level of its tree, leaves out
the labels folded into its nodes: senders with only those labels read as unlisted, while the birth
list's senders stay listed. Once such a list is posted, its length stays with that root, so the right
list for the same root needs the admin's reset (step 4 of What a tick does); another root from the ASP
needs none.

What the lines mean to an operator. The last two are observations made on ticks where Ethereum's root is
the matched one, whether or not that tick posts:

- `l1_block_ahead {sequence, l1Block, l1Hash, l1Ceiling}`: the block a held change matched on an
  earlier tick, `l1Hash` at number `l1Block`, is more than 32 past `l1Ceiling`, the block the Aztec node
  now says carried the tip's checkpoint, and nothing was posted on that tick. Selection never goes past
  that block, so the node's block moved back: the Aztec chain rewound, or the bot's Aztec node is behind
  the one it read before, as after a restart onto another node. It clears when a newer block matches
  or the node's block comes back within 32 of `l1Block`. Compare the node's tips with another Aztec node's.
- `asp_root_differs {chainRoot, l1Block, l1Hash, apiRoot, sinceSec}`: the API names a root other than
  `chainRoot`, the registry's root at block `l1Hash` (number `l1Block`) by the bot's Ethereum endpoint;
  the bot keeps posting `chainRoot`. `sinceSec` is the Aztec chain time since the API last named
  `chainRoot`, or since the bot matched it, and 0 if the chain's time went back. A few lines around an
  operator update are expected, since the selected block trails Ethereum's head. If `sinceSec` keeps
  growing, first settle which block is canonical: ask a second Ethereum endpoint for its block at
  `l1Block`, finalized if it can say. If its hash is not `l1Hash` and its block is final, the bot's
  endpoint follows another chain or misreports, so replace it. If the hashes match, read
  `latestASPRoot()` at that block there: a root other than `chainRoot` means the bot's endpoint
  misreports the registry; `chainRoot` means the API serves another root than the registry holds, a
  question for the API's operator. Two endpoints on different unfinalized forks can both be honest.
- `asp_root_unconfirmed {chainRoot, l1Block, l1Hash, sinceSec, error}`: the ask failed or its answer was
  refused, so nothing confirmed `chainRoot`. Lines on every attempt mean the API is unreachable from
  the bot or answers something it cannot read.

### The Aztec node

The bot reads the registry, the payments and the receipts through one Aztec node URL, which can be one
node or a pool of replicas behind one address.

- **Anchored reads.** The payment pages and the record's slots name the block they read as of by
  number and hash; the poster check names it by hash alone. An Aztec 6.0.0 node holds such a read briefly when it has not seen that block, for a
  replica that is a block behind, and then refuses it ("Reference block … not found"; about 6 s on the
  testnet endpoint). A node writes a block and its logs in one transaction, so one that holds the pin
  holds every payment at or below it. A replica that is behind therefore fails the tick; it never
  answers short. What stays trusted is that a replica that answers does not lie: one that drops a payment
  from a well-formed page is not caught (above).
- **Page size.** The scan takes the node's own page size and ends only at an empty page, so it does not
  depend on how many logs a node serves a page. A node that served fewer than 20 used to end every scan
  after its first page, with no line; asking for 20 would be refused by a node whose cap is lower.
- **The checkpoint read.** The ceiling step's checkpoint read is not anchored, and a node does not hold
  it. A replica that has not yet seen the tip's checkpoint on Ethereum fails that one tick at
  `l1Ceiling`, and the next block's tick reads it again.
- **What the node learns.** Besides which contracts the bot reads, the node sees the receipts it asks
  for: each shield's, and each payment's that names a commitment. The bot never reads an opening's
  receipt, and derives a label in its own PXE, so its reads tie no payment to the opening it pays.

### Resetting the record

The admin's `set_poster` clears the record at the next sequence; the bot then fetches the feed again
on its floor and posts the current root, cadence or not (see step 4 of What a tick does). It is how an
operator moves past a post the bot cannot follow:

- `record_ahead` on every tick for minutes while Ethereum advances: the record names a block number
  the selected block does not reach;
- a record root other than `latestASPRoot()` at the record's block, read from another Ethereum endpoint.

Fix the cause first, by replacing the Ethereum endpoint or fixing the feed, then reset; a reset alone
lets the bot post what it posted before.

## Tests

- Unit: `bun run --cwd packages/asp-bot test`. `src/births/incremental.property.test.ts` replays random
  histories (reorgs, restarts, failed and contradictory reads) against a chain model and checks every
  set the reader returns against a full scan of the same chain at the same pin.
- Tick cost: `bun run --cwd packages/asp-bot bench:tick` times the birth half of a tick against a fake
  node that sleeps 135 ms per call: the old full scan against the new tick, then about 2^18 kept births
  with the network's most arrivals between ticks, and the kept state's memory.
- Against the local stack (after `bun run demo:prepare` once per worktree):
  `bun run --cwd packages/asp-bot test:integration` boots `bun run demo`, deploys a registry per
  suite and runs them end to end. `bot` checks the first post. `births` checks a shield's birth, a
  paid request's birth next to an unpaid one, the bot's outputs, that unpaid requests add no read
  and no label derivation to the birth scan, a shield paid to another account, and a revocation after which a path fetched before it fails
  `check_label`.
