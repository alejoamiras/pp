# The app on testnet

This runbook opens the app in your own browser against Sepolia and the public Aztec testnet, on the
own pool's deployment or the operator's pool1 ("The operator's pool" below). Everything runs on one
host. Your laptop reaches it through one forwarded port.

The app and its build need no key: the build reads only the deployment file, which holds public
addresses and URLs. The operator's commands named here (`bot`, `asp`, `seed`, `open` and `pause`) each
read their keys from the key file inside the command; none takes a key as an argument or prints one. A
key never goes on a command line, into a log or a message, or into any file but the key file. The only
keys you handle are the two you read yourself from the key file and import into MetaMask ("What you
need").

## What you need

- **On the host:** this repository with `bun install` done. Fetch the pool checkout with
  `bun run --cwd packages/pp-env fetch`. The browser check (step 3) needs Playwright's Chromium:
  `apps/web/node_modules/.bin/playwright install chromium` (add `--with-deps` once on a fresh
  machine; it installs system packages and needs root).
- **The deployment file:** the own pool's is `packages/testnet/deployments/testnet-own-g7.json` and
  pool1's is `packages/testnet/deployments/testnet-pool1-g7.json`, each with its `pool` and `bridge`
  sections. Use a file only if `verify-deployment` passed on it before the factory was opened with
  `open`. Once it is open, `verify-deployment --opened --bot` runs the same checks with the entries
  required open; without `--opened` it refuses an opened deployment.
- **The testnet services:** the deployment's operator runs `bot` on the host, and for the own pool
  also `asp --any-depositor --owner <canary owner> --owner <demo owner>`. The mock ASP always approves
  the deposits of the owners it is given, each the file's canary owner (`expected.canaryOwner`, the
  canary's account) or demo owner (`expected.demoOwner`, the hand test's owner), and anyone else's
  within the file's `mockAsp` bounds (`testnet-own-g7.json`: 1,000 tUSD per deposit, 100,000 tUSD and
  2,000 labels in total, one root post per 120 s). A change to the owners or to `mockAsp` restarts the
  ASP only once the same command with `--dry-run --previous <the running ASP's loopback URL>` has passed;
  if it refuses, keep the running ASP. The running ASP can still post between the dry run and its stop,
  and a post whose receipt it stopped waiting for can mine later. So right after stopping it, check two
  keyless reads (`cast`): the postman's pending nonce equals its latest nonce, so nothing it sent is still
  in flight, and the registry's `latestASPRoot()` still equals the dry run's `previousRoot`. Start the new
  ASP only if both hold; otherwise start the old one again, wait, and repeat the dry run. A refusal naming
  leaves that would drop out need not come from your change. To tell, run the dry run again with the
  running ASP's own owners and file. If that refuses too, your change is not the cause: the chain no
  longer yields those leaves, a reorg being the likely reason, and the refusal does not say which deposit.
  No command clears that case: restart the ASP with its current settings, which rebuilds the set from
  the chain without those leaves, then dry-run your change again. These and the other commands
  named here (`verify-deployment`, `open`, `seed`) are `@pp/testnet`'s:
  `bun packages/testnet/src/cli/<command>.ts <deployment file>`; see `packages/testnet/README.md`.
  On pool1 a bridge also needs the entries open, which the operator does ("Entries", under "The
  operator's pool").
- **On your laptop:** Chrome with two extensions.
  - **MetaMask** on Sepolia, with two accounts:
    - the **owner**, who holds the pool note;
    - a **sender**, funded with Sepolia ETH, which pays for the bridge.
    The bridge refuses the owner as the sender: that would link the owner to the bridge.
    Where a build offers Collect, collect from a third account: collecting from the sender ties its
    bridge to the exit in public.
    For the hand test these are the file's demo owner and demo sender. You read their keys,
    `DEMO_OWNER_KEY` and `DEMO_SENDER_KEY`, from the key file in your own terminal and import them into
    MetaMask; no command prints or hands over either ([Keys](../../packages/testnet/README.md#keys)).
  - **Nulo** v1.3.0, switched to its built-in **Testnet** network (Settings → Networks → Switch).

## Start the app on the host

If the deployment's operator already runs the app and its services, skip this section and the unit
commands under "The operator's pool": go straight to "Open it on your laptop", on the port the operator
gives you (this guide uses 28600 for the own pool and 28601 for pool1). Never stop a `serve` or a unit
you did not start.

Run every command from the repository's root. `bun run --cwd apps/web` runs in `apps/web`, so every
file path it is given is absolute.

1. Point `DEPLOYMENT` at the deployment file by its absolute path, and `PP_CIRCUITS_DIR` at the
   fetched pool checkout's circuit builds:

   ```sh
   export DEPLOYMENT=<absolute path of the deployment file>
   export PP_CIRCUITS_DIR=$(bun -e 'import { checkout } from "./packages/pp-env/src/env/checkout.ts"; console.log(checkout().circuits)')
   ```

2. Build the app. A build refuses a deployment file whose token class or hub this checkout's bridge
   contracts did not make ([Targets](../../packages/testnet/README.md#targets)); then use a checkout
   whose contracts made it. So if a `serve` you started runs, first build into another directory while
   it keeps running (the command below with `--outDir dist-testnet-check`, deleted afterwards), and
   stop the `serve` only once that build passed: it holds the headers it loaded at start.

   ```sh
   PP_DEPLOYMENT="$DEPLOYMENT" \
     bun run --cwd apps/web build --mode testnet --outDir dist-testnet
   ```

3. Check the build (20 s). The first command checks the server against fake services, the proving
   files and the build's receipt. The second opens the build in a headless Chromium against the
   real services, on a port of its own.

   ```sh
   bun run --cwd apps/web test:headers -- --target "$DEPLOYMENT"
   bun run --cwd apps/web test:testnet-smoke -- --target "$DEPLOYMENT"
   ```

   For pool1, run the smoke offline instead. A live smoke runs a server of its own, which would ask the
   operator again within the 5 minutes that pool1's running app server also counts:

   ```sh
   bun run --cwd apps/web test:testnet-smoke -- --target "$DEPLOYMENT" --no-upstreams
   ```

   Each ends with a `passed` line. In the smoke, a `502` on a `GET /bot/…` or `GET /asp/…` line means
   that service gave no usable answer, and the error ends with `serve`'s log, which names why. A `404`
   on `GET /bot/v1/snapshots/latest` means the bot holds no snapshot for the registry's current
   record, before its first post or after the record changed: wait for its next post.

4. Start the server on port 28600:

   ```sh
   bun run --cwd apps/web serve -- --outDir dist-testnet \
     --deployment "$DEPLOYMENT" --host 127.0.0.1 --port 28600 --claim
   ```

   `--deployment` takes the whole file the build read, its `expected` section included. It claims port
   28600 in `~/.agents/ports.md` and prints the run id it claimed it under. It refuses to start when:
   - the file fails the build's own checks, its token class and hub among them (serve from the
     checkout that built it);
   - the build is not the one for this file (rebuild);
   - the port is bound, or claimed by anything but a `serve` whose process is gone (see "Stopping";
     pick another number, the same at both ends of the forward);
   - `PP_CIRCUITS_DIR` is not an absolute directory.

5. Check the two services through the app's own server:

   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: localhost:28600' http://127.0.0.1:28600/bot/v1/snapshots/latest
   curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: localhost:28600' \
     'http://127.0.0.1:28600/asp/association-set/root?chainId=11155111&entrypoint=<pool.entrypoint>'
   ```

   `<pool.entrypoint>` is that value in the deployment file. Both must print `200`. A `502` means
   that service gave no usable answer: it is down, or `serve`'s log names what it sent instead. On
   another port (pool1's app is on 28601), put that port in both the `Host` header and the URL: a
   `Host` naming another port is answered `421`.

## Open it on your laptop

1. Forward the port. Leave this running:

   ```sh
   ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:28600:127.0.0.1:28600 <host>
   ```

2. Open `http://localhost:28600` in Chrome. Always use this exact address. Your wallets' permissions
   and the page's saved bridge progress belong to it. Another port or `127.0.0.1` is a new site to both.
3. In MetaMask, select the owner account, then press **Sign in with Ethereum** on the page. MetaMask
   asks to connect this site, then to sign.
4. Press **Connect Aztec wallet** and choose Nulo. The page shows nine symbols: press **They match** only
   if Nulo shows the same nine, in the same order, and **They differ** otherwise.

## Get a test balance

A balance needs two things:
- **The owner registered in the pool's keystore.** After sign-in, an unregistered owner sees
  **Register with the pool** on Balances, in place of its pool notes. **Register** sends two
  Sepolia transactions from the owner, paid in its ETH, one MetaMask prompt each: the key that
  authorises its spends, then the key senders encrypt its notes to. The notes show once both have
  mined.
- **A pool note deposited for the owner.** On the own pool, a registered owner presses **Mint and
  deposit** on Balances and enters at most 1,000 tUSD. The page proves the deposit, then sends from
  the owner, one MetaMask prompt each: a mint of the test token it lacks, the entrypoint's approval
  (a reset to 0 first when an old allowance is left) and the deposit. The mock ASP approves the note
  within about 3 minutes (a 12 s scan, one post per 120 s, then a Sepolia block), until others' approved deposits reach the file's totals; the owners' are
  always approved. The dialog states both totals: past either, a deposit still lands in the pool and
  is never approved, and the page cannot tell how much of either is left. pool1 has no such button:
  the operator's ASP decides its approvals.
  The operator can also deposit: for the demo owner, `seed --demo` registers it (paid by its own key)
  and deposits for it; for any other registered owner, `seed --recipient <owner address>`;
  `--recipient` refuses the canary owner. Do not sign in as the
  canary owner: its notes (`seed` without a flag) are the canary's. Each canary run takes the first
  approved note of at least the file's `amounts.bridge` whose label is active, and bridges that amount
  of it, which in both committed deployment files is the whole note.

A note deposited while the page is open reads "Not approved yet" until the ASP approves it, then
"Approved", with **Bridge to Aztec**, without a reload: the page reads its notes again every few
seconds. If the page failed to read the deposit's time from Sepolia, which is rare, the note can stay
missing or unapproved; reload the page and sign in again.

## The operator's pool (pool1)

The same steps serve the operator's poolId 1 from a `pool1` deployment file. Only the ASP and the
entries differ:

- The entries are paused unless the deployment's operator has opened them, and a bridge needs them
  open ("Entries" below).
- The host runs `bot` only. There is no mock ASP and no `asp --owner`: deposits are approved by the
  operator's ASP.
- `serve` asks the operator's ASP API (`https://api-dev.0xbow.io`) itself, within the limits the
  operator set for automated clients:
  - each ASP request goes out at most once every 5 minutes, the public key included, whatever its
    answer, and every tab shares that answer;
  - once their 5 minutes are up, asking for the leaves first asks for the root (within the root's own
    5 minutes), and the leaves held are kept only if they were fetched under the last root `serve`
    accepted from a well-formed `200` (an answer that differs only in the root's spelling or its other
    fields names the same root); otherwise they are asked for again. So a failed root request alone
    keeps them, and a changed root or a failed leaves request asks again;
  - note events are never asked of it; the page reads them from Sepolia;
  - the limits are kept per `serve` process: a restart starts them over.
- So a deposit shows as approved only once `serve` has fetched a new root and then the leaves under it:
  up to about 10 minutes after the operator approves it. A `502` on an `/asp/` route lasts until that
  route's next request, up to 5 minutes.
- The bot posts the root the operator's API serves as soon as a recent Sepolia block holds it, without
  waiting for finality, and asks the API at most once every 5 minutes. A root the API serves before
  that block holds it waits for the next ask, so expect a post within about 10 minutes of the
  operator's last root update (an estimate; no canary run has timed it yet). An ask posts only when
  the selected block, a minute or two old, already holds the root the API serves, so while the
  operator updates its root faster than that, the post can wait until the updates pause.
- pool1's bot also aims to post list changes at most once every 10 minutes (`botListCadenceSec: 600`
  in its deployment file), each post carrying every change it can match by then. A label approved or
  shielded just after a change post waits up to about 10 minutes for the next, usually overlapping the
  wait for the ask; a shield's label, which needs no ask, takes up to about 10 minutes instead of about
  30 seconds. A change that drops a label posts at once when the bot knows the lists behind the
  current record. **Known limit:** over lists it does not know, such as those of a send that landed
  after the bot stopped tracking it, or of a record an Aztec rewind brought back, a removal waits for
  the cadence like an addition, up to about 10 minutes. No list ages out, so the bot sends no
  heartbeat and posts nothing while the lists stay the same. While the operator's root moves faster
  than the bot can match, a due change goes out with the last root it matched, which can leave a newer
  approval for a later post. Until that post, a deposit approved since the last one shows as "Not found in the latest list",
  and Send and Unshield stay closed for it.
- The own pool's bot batches the same way, at most once every 2 minutes of Aztec chain time
  (`botListCadenceSec: 120` in `testnet-own-g7.json`): a label approved or shielded within 2 minutes of
  its last change post waits for the next. Chain time moves in 72-second slots, so a shield's label
  takes up to about 3 minutes instead of about 30 seconds. A change that drops a label posts at once
  when the bot knows the lists behind the current record; otherwise it waits for the 2-minute cadence,
  the same known limit as pool1's.

### Entries

pool1's entries stay paused until the deployment's operator opens them: ask the operator to run `open`
before you bridge, and `pause` once you are done. Opening and pausing each take the guardian's key from
the key file. The operator runs them from the repository's root, with `<factory>` the file's
`bridge.factory`. To open:

```sh
bun packages/testnet/src/cli/open.ts packages/testnet/deployments/testnet-pool1-g7.json --factory <factory>
```

To pause:

```sh
bun packages/testnet/src/cli/pause.ts packages/testnet/deployments/testnet-pool1-g7.json --factory <factory>
```

`pause` exits 0 only once the pause is final. After a `pause-failed` line, follow
`packages/testnet/README.md`.

While the entries are open, check the deployment with
`bun packages/testnet/src/cli/verify-deployment.ts packages/testnet/deployments/testnet-pool1-g7.json --opened --bot`.
It reads only, and fails if the entries are paused. Once they are paused again, drop `--opened`.

### pool1's bot and app as user units

On the host, pool1's bot and app run as transient units of your systemd user manager, so they keep
running after the shell that started them ends. They have no restart policy: a unit that stops stays
stopped until you start it again. Linger is off, so your user manager, and the units with it, stop when
your last session on the host ends; each unit stops the way `stop` below does.

Start both from the root of a checkout of their own (`git worktree add --detach <dir> <commit>`, then
`bun install --frozen-lockfile`), which nothing rebuilds or switches while they run. Each unit's
environment is `PATH` alone (and `PP_CIRCUITS_DIR` for the app), and each appends its output to a log
under `~/.cache/pp/testnet/pool1/serve/`. If `systemctl --user` answers "No medium found", run
`export XDG_RUNTIME_DIR=/run/user/$(id -u)` first.

The bot, on the file's loopback port, which it claims in `~/.agents/ports.md`:

```sh
mkdir -p ~/.cache/pp/testnet/pool1/serve
systemd-run --user --unit=pp-pool1-bot --description="pp pool1 ASP bot" \
  -p KillMode=mixed -p TimeoutStopSec=90 -p Restart=no \
  -p StandardOutput=append:"$HOME/.cache/pp/testnet/pool1/serve/bot.log" \
  -p StandardError=append:"$HOME/.cache/pp/testnet/pool1/serve/bot.log" \
  --working-directory="$PWD" \
  /usr/bin/env -i PATH="$HOME/.bun/bin:/usr/bin:/bin" "$HOME/.bun/bin/bun" \
  packages/testnet/src/cli/bot.ts packages/testnet/deployments/testnet-pool1-g7.json
```

It is ready at its first post, when `bot.log` shows `bot-ready`. With no `HOME` in its environment, the
prover keeps its 16 MB of setup files in `.bb-crs/` in that checkout.

The app: build and check it with steps 1 to 3 above, with three changes:
- `DEPLOYMENT` names the pool1 file;
- step 2 uses `--outDir dist-testnet-pool1` in place of `dist-testnet`;
- step 3's two checks each get `--outDir dist-testnet-pool1`, and the smoke runs offline.

Then, in the same shell, with `PP_CIRCUITS_DIR` set by step 1:

```sh
systemd-run --user --unit=pp-pool1-app --description="pp pool1 app server" \
  -p KillMode=mixed -p TimeoutStopSec=90 -p Restart=no \
  -p StandardOutput=append:"$HOME/.cache/pp/testnet/pool1/serve/serve.log" \
  -p StandardError=append:"$HOME/.cache/pp/testnet/pool1/serve/serve.log" \
  --working-directory="$PWD/apps/web" \
  /usr/bin/env -i PATH="$HOME/.bun/bin:/usr/bin:/bin" PP_CIRCUITS_DIR="$PP_CIRCUITS_DIR" \
  "$HOME/.bun/bin/bun" scripts/serve.ts --outDir dist-testnet-pool1 \
  --deployment "$PWD/packages/testnet/deployments/testnet-pool1-g7.json" \
  --host 127.0.0.1 --port 28601 --claim
```

It claims port 28601, beside the own pool's 28600, and refuses to start for the reasons in step 4.
Forward and open `localhost:28601` the way "Open it on your laptop" does for 28600. It is a different
site to your wallets and to the page's saved progress.

To see either one, run `systemctl --user status pp-pool1-bot` (or `pp-pool1-app`): it shows the
state and the main pid. Then read the end of its log (`serve.log` for the app):

```sh
tail -n 20 ~/.cache/pp/testnet/pool1/serve/bot.log
```

To stop either one:

```sh
systemctl --user stop pp-pool1-bot
```

This sends SIGTERM to the main process alone, and SIGKILL to whatever of the unit still runs once it
has exited. The bot stops its prover, removes its store in `/dev/shm` and releases its port row, then
logs `bot-stopped`. The app releases its port row. Never stop the bot by signalling its process group:
that stops the prover under it, and the bot then hangs instead of exiting. After a clean stop the unit
is gone, and the start command above starts it again. A unit whose process exits non-zero, a refusal
at start included, stays as `failed`, with the reason at the end of its log. Run
`systemctl --user reset-failed pp-pool1-bot` (or `pp-pool1-app`) before starting it again.

A restart costs this:
- **The bot** keeps nothing but its log. It rebuilds its births and its record from the chain, and serves
  the registry's current snapshot once it has, before its first post; earlier sequences' snapshots
  answer `404`. It posts once Sepolia has a block newer than the record's, a few minutes after the
  start. That first post asks the operator's API for the root and the leaves, however recently
  the stopped bot asked, so leave 5 minutes between restarts.
- **The app** forgets its request windows, so the first request of each kind that a page makes goes to
  the operator straight away. Leave 5 minutes between restarts here too.

## Leave the pool

A page built from this repository offers no exit on testnet. Its testnet build bundles no exit
co-signer, and an exit's burn on Aztec would land with nothing to co-sign its settle on Ethereum. So
**Withdraw to Ethereum** and **Leave to Ethereum (ragequit)** stay disabled and say why before any
wallet request, and your funds stay in your Aztec wallet. The connect request leaves both out.
**Collect on Ethereum** stays disabled too, for an exit made elsewhere, which the page leaves
unchanged. Before **Bridge to Aztec**, the form says that this page can't move the funds back to
Ethereum.

## What to expect

The times below come from three sources:
- two canary runs per pool, on 2026-11-28 and 2026-11-29
  (`packages/testnet/reports/testnet-own-canary-2026-11-28.json`,
  `testnet-own-canary-2026-11-29.json`, `testnet-pool1-canary-2026-11-28.json` and
  `testnet-pool1-canary-2026-11-29.json`); only the 2026-11-29 runs also withdrew to Ethereum, once
  from the public balance and once from a label;
- each registry's posts on Aztec over 2026-11-28, and for pool1 the operator's root updates on
  Sepolia over the same day;
- for the wait after an exit, the rollup's epoch length as the public Aztec node gives it, and for
  each canary run the slots its exits went into and when the root covering them landed on Sepolia.

A canary row gives each run's time, 2026-11-28's first. Two runs give no worst case; the one
exception is pool1's shield, whose first run waited through a burst of root updates. The canary
collects its exits one after another, 2 in the first run and 4 in the second, so a collect's time is
the run's total divided by that count. The canary runs in Node and makes every proof itself; in the
browser, Nulo proves the claim (the page offers no exit on testnet), and no browser run has been
timed. None of the rows counts the time you spend in your wallets.

One wait is the allow list on Aztec. Until the bot posts a root that holds a newly approved label,
Send and Unshield stay closed for it, and it reads "Not found in the latest list". The allow-list rows below were measured while the bot waited for Sepolia finality:
about 18 minutes after an approval, longer on pool1 while the operator's root kept changing. The bot
no longer waits, and should post within about 10 minutes of the operator's last root update (an
estimate; no canary run has timed it yet); while updates come faster than the selected block's lag
of a minute or two, it can wait until they pause. Since 2026-12-01 pool1's bot also posts list changes
at most once every 10 minutes, so a label approved or shielded just after a change post waits up to
10 minutes for the next one; the own pool's bot does the same at most once every 2 minutes, a wait of up to about 2.5 minutes. No approval came on the own pool on 2026-11-28, so its figure is what that day's posts give for
one, not a timed approval.

Every run below predates the two live roots. The page then read a label as "List out of date" once
the posted root was more than 25 minutes old, and with the finality wait the root was 14 to 21 minutes
old while the bot posted, about every 6 minutes. Now no list ages out: "List out of date" means only
that the list the page read is not the posted one, and it clears once the page reads the posted list.
A gap in posts or a burst of root updates no longer closes Send and Unshield for a label already
enabled.

The exit figures below are the canary's own, from its 2026-11-28 and 2026-11-29 runs, which collected
their exits; the page offers none on testnet ("Leave the pool"). The other long wait comes after an
exit, **Withdraw to Ethereum** or **Leave to Ethereum**: "Ready to collect" comes only once the proof of the exit's epoch lands on Sepolia. An epoch is 32 slots of
72 seconds, 38.4 minutes. In each of the four canary runs, the epoch of its exits got a single root,
over the whole epoch, 4.8 to 5.6 minutes after the epoch ended. So an exit waits for the rest of its
epoch and about 5 minutes more: about 5 minutes from an epoch's last slot, about 44 minutes from its
first. The 2026-11-28 runs exited in slots 28 to 30 of 32 and waited 8.6 and 10.0 minutes after
their last exit; the 2026-11-29 runs exited in slots 4 to 9 and waited 34.3 and 36.9 minutes. A
later proof is possible, though none was seen: the rollup takes an epoch's proof until the next
epoch ends, so at most about 77 minutes after an exit in an epoch's first slot.

How soon the page shows a deposit as approved is in "Get a test balance" and in the pool1 section.

### The own pool

| Step | Typical | Worst seen |
|---|---|---|
| **Bridge to Aztec**: the proof, then the Sepolia transaction until mined | 34 s, then 27 s | — |
| From mined to "Ready to claim" | 7 s, then 9 s | — |
| **Claim on Aztec**, until the claim is checkpointed | 1.7 min, then 1.4 min | — |
| A newly approved label becomes usable on Aztec | about 18 min (15 to 21 min) | 90 min, around a 76-minute gap in posts |
| A usable label reads "List out of date" | not while the bot posts | 65 min once, in that gap |
| After a shield, until the new label reads "Enabled" | 32 s, then 16 s (it waits for the bot's next post) | — |
| **Withdraw to Ethereum**, until the exit is checkpointed | 1.2 min, from the public balance or a label (second run only) | — |
| After an exit, until "Ready to collect" (the epoch proof) | 8.6 min, then 34.3 min; 5 to 44 min by where the exit falls in its epoch | — |
| **Collect on Ethereum** | 12 s, then 23 s | — |

The three exit rows are the canary's; the page offers no exit on testnet ("Leave the pool"). These
own-pool rows predate its bot's 2-minute cadence for list changes: a new label, approved or
shielded, can now wait up to about 2.5 minutes more for its post. They also predate the two live
roots, so the "List out of date" row, which followed the gap in posts, would not recur.

### pool1

| Step | Typical | Worst seen |
|---|---|---|
| **Bridge to Aztec**: the proof, then the Sepolia transaction until mined | 53 s, then 51 s | — |
| From mined to "Ready to claim" | under 1 s, then 2 s | — |
| **Claim on Aztec**, until the claim is checkpointed | 2.0 min, then 1.3 min | — |
| A newly approved label becomes usable on Aztec | about 18 min while the operator's root is quiet; 25 min (median) after 12 root updates measured on 2026-11-28, all in bursts | 41 min, in a burst of 9 root updates |
| A usable label reads "List out of date" | not while the operator's root is quiet | 22 min, during a 26-minute burst of root updates |
| After a shield, until the new label reads "Enabled" | 33 s (second run) | 24.5 min, during a burst (first run) |
| **Withdraw to Ethereum**, until the exit is checkpointed | 1.2 min, from the public balance or a label (second run only) | — |
| After an exit, until "Ready to collect" (the epoch proof) | 10.0 min, then 36.9 min; 5 to 44 min by where the exit falls in its epoch | — |
| **Collect on Ethereum** | 16 s, both runs | — |

The three exit rows are the canary's; the page offers no exit on testnet ("Leave the pool"). These
pool1 rows predate its bot's 10-minute cadence for list changes: a new label, approved or
shielded, can now wait up to about 10 minutes more for its post. They also predate the two live
roots: the bot no longer posts on a heartbeat, and the "List out of date" row, which followed the
burst of root updates, would not recur.

## When something fails

| You see | It means | Do this |
|---|---|---|
| The page does not load | The forward is down, or `serve` stopped | Restart the `ssh` line; check `serve` on the host, or ask its operator |
| "Connect your Ethereum wallet first." | MetaMask has shared no account with this site | Press **Sign in with Ethereum** and approve MetaMask's request ("Open it on your laptop", step 3) |
| "Your Ethereum wallet is on another network. …" | MetaMask is not on Sepolia | Switch MetaMask to Sepolia |
| "The bridge would fail on Ethereum, so nothing was sent." | The bridge's check on Sepolia failed after the proof; paused entries give this | Ask the deployment's operator whether the entries are open ("Entries"), then bridge again |
| "Switch your Ethereum wallet to a separate account: …" | The owner is selected to pay for a bridge | Select the sender account in MetaMask |
| "Select your signed-in account in your Ethereum wallet: the keystore registers …" | Another account is selected while registering | Select the owner account in MetaMask, then press **Register** |
| "The pool's keystore holds other keys for this account, …" | The owner registered with another app's keys | Sign in with an owner this app registered, or a fresh one |
| A note still shows "Not approved yet" well after its approval | On pool1 the page can lag (next row); rarely, the page failed to read the deposit's time from Sepolia | Reload the page and sign in again |
| On pool1, a deposit the operator approved still shows as unapproved | `serve` asks the operator's ASP for the root and the leaves at most once every 5 minutes each | Wait up to 10 minutes, then press Refresh |
| "Allow list #… being reset: wait for its next post" | The registry's poster was replaced, which clears the list until the new poster posts | Wait for the next post, then press Refresh |
| **Withdraw to Ethereum**, **Leave to Ethereum** and **Collect on Ethereum** are disabled, each with its reason (`EXITS_UNAVAILABLE`, `COSIGNER_MISSING`) | A testnet build bundles no exit co-signer, so it offers no exit and collects none ("Leave the pool") | Nothing on this page: your funds stay in your Aztec wallet, which this page can't move back to Ethereum, and an exit made elsewhere is unchanged |
| "The Aztec node does not answer. …" | The public testnet node is unreachable | Wait, then try again |
| "The Aztec node serves L1 chain …; this app is built for …" | The node is on another network or rollup | Report it: the deployment file is out of date |
| "That wallet is no longer available. Search again." | The wallet you chose is not in the page's latest search | Open Nulo, unlock it, search again |
| "The wallet has not authorized this app. Unlock it, then try again." | The wallet refused the request as unauthorized | Unlock Nulo, then connect again |
| "The wallet disconnected. Open it, then try again." | The wallet reported that it disconnected | Open Nulo, then connect again |
| "Connect your Aztec wallet first." | No Aztec wallet is connected to the page: none was, or Nulo disconnected or locked during a bridge | Open Nulo and press **Connect Aztec wallet**, then press the button again |
| "A network request failed, and this step sent nothing. Try again." | A request to the node, Sepolia or the services failed | Run the two `curl` checks ("Start the app on the host", step 5); a `502` names the service, and `serve`'s log says why. The public node and RPC also rate-limit: wait a minute |
| "Your transaction went through, but the page could not read its result yet. …" | The transaction mined with success, then reading what it did from Sepolia failed or came back incomplete | Do not send it again; wait a minute, then reload |
| "The bridge stopped. The proving files did not load or did not match what this app expects, …" | `serve` could not verify the proving files: it answers them `503 proving files unavailable` and logs `serve: <cid>: <reason>` | Check `PP_CIRCUITS_DIR`, and run `fetch` again |

## Stopping

Stop a `serve` you started with Ctrl-C, which releases its port claim; leave one you did not start to
its operator. After a hard kill the claim stays until the
next `serve --claim` on that port drops it, once `kill -0 <pid>` fails with "No such process" (a
zombie not yet reaped still counts as alive) and a TCP listener can open on `127.0.0.1:<port>`. To
release it sooner, under the same conditions, use the run id `serve` printed. A failure with
"Operation not permitted" means the pid is alive, and `ps` can hide a live one.

```sh
cd apps/web && bun -e 'import { releaseRows } from "@pp/run-isolation/ports"; console.log(await releaseRows(process.argv[1]))' <run id>
```

It prints `true` once the rows owned by that run id are gone, and touches no other row.
