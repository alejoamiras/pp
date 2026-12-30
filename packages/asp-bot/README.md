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
3. Halts with `size_mismatch` when the record holds one of these roots with a list of another length.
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
4. Posts when the pool root or the birth root changed, with the length of each list, naming the
   record's root as the prior to keep when it knows the record's lists and neither list dropped a leaf
   of them, and 0 otherwise, which retires every earlier root. The birth list is always empty (see
   Births). Unchanged roots post only when `postNow` asks, at a newer Ethereum block: no record ages
   out, so nothing needs a heartbeat.
   Before sending, it checks the registry's `post_root` assertions itself (sequence, non-zero root,
   monotonic block and time, observation lag ≤ 1800 s, lengths) and the bound on the block number (see Trusted inputs), so a refused post is a logged
   skip, not a failed transaction. The lag counts the tick's own time since it read the tip, and is
   checked again once the snapshot body is built, just before the send; a late post is skipped with
   `lag` and changes nothing the bot serves.

Each length is the one the bot built its root from, so the record commits the list the bot saw: a
feed that lied when the bot posted is not caught by any client (see `@pp/label-paths`).

Every line the tick writes carries `tickMs`, the tick's time so far. A tick that takes more than
`tickWarnSec` (default 300) to decide writes `tick_slow`; the wait for a post's inclusion does not
count. A tick that throws writes `tick_failed` with `error` and the `step` it stopped at: `tip`, `record`,
`poster`, `l1Ceiling` (the Aztec node's Ethereum block for the tip's checkpoint), `l1Block`, `aspRootAt`,
`aspApi` (the ASP API's root or leaves), `sign` (the ASP record's signature) or `post`. Once the stop signal is set, neither runner starts a
tick. In the standalone, whose teardown stops the wallet and the reads under a running tick, a tick whose
failure first surfaces after the signal writes `tick_abandoned` with the same fields instead, and asks the
ASP API nothing more; one whose failure surfaced before the signal stays `tick_failed`, even if the signal
comes while the tick still waits on the API's root.

An `error` on any line (`tick_failed`, `tick_abandoned`, `asp_root_unconfirmed`, `teardown_step`,
`fatal`) is fixed words. The bot's own errors, the record reader's and the ASP request's are
logged whole. Any other error, from the Aztec node client, viem, the wallet or the runtime, is logged as
`client <class>`, with its numeric code when it has one (`client Error, code -32702`) or a connection
failure's code from a fixed list (`ECONNREFUSED`, `ETIMEDOUT`, …). The Aztec client puts the host's URL and
the answer's body into its text, and viem the URL and the request, and a URL can carry a key. A rejection
that is not an Error is logged as `a rejection that is not an Error`.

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
- A change that drops a label from a list the record holds does not wait for the cadence: it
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
  record names at that tip, which it holds only under a zero birth root: the empty list.
- It signs nothing while the registry's birth root is not zero, as another poster can leave it, and logs
  `record_unsigned {reason: "births_unheld", birthRoot, l1Block}`. As the poster, its next post names the
  empty list, and the tick that reads that record signs again.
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

The bot approves no births: every post names the empty birth list, birth root 0 and length 0. The
registry's record still carries a birth root and its length, and another poster can leave a non-zero
one. The bot's next post replaces it with the empty list and keeps no prior, since it does not know the
record's lists, so that record's root is retired; until then the bot signs no record (see Signing its
observations).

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

- It is serialized when signed and replaced by each later signature. A restart, or another bot instance
  started in the same process, serves nothing until its own first one.
- Its pool list does not wait for a post: a bot that holds an addition for `listCadenceSec`, or that is
  not the poster, serves what it signed. So it can show a pool removal before the post of that removal
  lands. That removal is already public, in the ASP's root on Ethereum and in a set its API served for
  that root. Its birth list is the empty one the registry's record named at the tip the bot observed.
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
SDK logs the PXE's decrypted events and notes at verbose and debug.

Either runner also refuses to start when the configured registry is not a whole Aztec address (`registry:
not an Aztec address`, without echoing it), when the node answers another address for it, or when the
registry's instance does not run the class of the artifact the bot was built with (`registry <address>
runs class …`). The PXE registers a mismatched artifact without complaint, and the bot then fails every tick:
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
the labels folded into its nodes: senders with only those labels read as unlisted. Once such a list is
posted, its length stays with that root, so the right list for the same root needs the admin's reset
(step 3 of What a tick does); another root from the ASP needs none.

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

The bot reads the registry and the chain's tips through one Aztec node URL, which can be one node or a
pool of replicas behind one address.

- **Anchored reads.** The record's slots name the block they read as of by number and hash; the poster
  check names it by hash alone. An Aztec 6.0.0 node holds such a read briefly when it has not seen that
  block, for a replica that is a block behind, and then refuses it ("Reference block … not found"; about
  6 s on the testnet endpoint). A replica that is behind therefore fails the tick rather than answer as
  of another block.
- **The checkpoint read.** The ceiling step's checkpoint read is not anchored, and a node does not hold
  it. A replica that has not yet seen the tip's checkpoint on Ethereum fails that one tick at
  `l1Ceiling`, and the next block's tick reads it again.

### Resetting the record

The admin's `set_poster` clears the record at the next sequence; the bot then fetches the feed again
on its floor and posts the current root, cadence or not (see step 3 of What a tick does). It is how an
operator moves past a post the bot cannot follow:

- `record_ahead` on every tick for minutes while Ethereum advances: the record names a block number
  the selected block does not reach;
- a record root other than `latestASPRoot()` at the record's block, read from another Ethereum endpoint.

Fix the cause first, by replacing the Ethereum endpoint or fixing the feed, then reset; a reset alone
lets the bot post what it posted before.

## Tests

- Unit: `bun run --cwd packages/asp-bot test`.
- Tick cost: `bun run --cwd packages/asp-bot bench:tick` times the pool half of a tick that posts, the
  pool root over a downloaded set and the snapshot body, at 1,000 leaves and at a full list of 2^18, and
  exits 1 when one passes 120 s. A full list took about 100 s on the host behind the repository's
  fast-loop times.
- Against the local stack (after `bun run demo:prepare` once per worktree):
  `bun run --cwd packages/asp-bot test:integration` boots `bun run demo`, deploys a registry per
  suite and runs them end to end. `bot` checks the first post.
