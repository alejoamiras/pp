# What a wallet implements for this bridge

These are the rules a wallet follows to serve this bridge's two methods, `sealSpendRequest` and `sendSealedSpend`,
with the test wallet in this repository as the reference implementation. It is not yet a specification an outside
wallet can build from: that needs the methods' wire format, the seal and test vectors first.

The wallet keeps the account's keys, and everything that recognises its notes: where received ones came from, and the
nullifiers of spends that were not broadcast. It gives them only to the enclave it checked itself. It builds, asks
about and sends every spend. The page says what the user wants and carries sealed messages; it sees amounts, labels,
the notes its own transactions create, and what was broadcast.

The methods this adds to the Aztec wallet SDK's `WalletSchema` are in [`src/wallet-schema.ts`](src/wallet-schema.ts).
The kit's test wallet ([`packages/e2e-kit/test-wallet`](../e2e-kit/test-wallet)) is the reference; the end of this
page lists where it departs from what a real wallet does.

## Who does what

| Step | Page | Wallet |
|---|---|---|
| Connect | Asks for the accounts, contracts and scopes it uses | Grants what the user picks; enforces it on every call |
| Read balances | Calls the token's label reads | Answers them for granted accounts, values only |
| Claim | Builds and sends the claim | Simulates the preflight's payload; sends the claim |
| Spend (send, withdrawal, ragequit) | Sends an intent; checks the payload against it and the anchor against its own node; relays the sealed request and the sealed answer | Builds, simulates, seals to the enclave it checked; opens the answer, checks the S1, sends once |
| After the send | Reads the transaction from its node | Remembers the outcome for the handle |

## Calls a wallet answers a page

1. Serve one origin and one app id; refuse other app ids and chains.
2. Grant only the accounts the user picks, and enforce the grant on every call, each call inside a `batch` included.
   `sealSpendRequest` and `sendSealedSpend` serve only a spend whose every call, the fee sponsor's included, is in the
   granted `transaction` scope.
3. Answer the token's `private_balances_by_label` and `private_notes_by_label` for granted accounts.
4. Answer a page's `simulateTx` only for the preflight's payload, exactly (`preflightPayload` in
   `@pp/bridge-core/ragequit-payload`: the SponsoredFPC's `sponsor_unconditionally` alone), from a granted account,
   with no other option set. Refuse every other simulation, and every `profileTx`; refuse, never answer in part. The
   wallet's own simulations of the spends it builds are its own and never reach the page.

## `sealSpendRequest(intent, tee)`

5. Bound the intent's length (`MAX_INTENT_CHARS`, 41,955,328 characters: twice `MAX_ASP_RECORD_BYTES` plus 4 KiB,
   since a screened intent carries the ASP record as a JSON string), then parse it yourself: a malformed intent is
   `INVALID_REQUEST`, not a transport error. Refuse an off-curve recipient, a payee with a bad checksum, and the portal
   as payee.
6. Read and check the enclave pin on L1 yourself (code, PCR0, registration, key), and seal only to that key. Track the
   latest key by L1 block and never roll it back.
7. For a screened spend, check the ASP record under trust derived from your own read of the link: at the tip before
   consent, the label's membership included, and again at the simulated anchor, its root on the registry.
8. Ask consent on every call, a replay included, before any lookup that depends on your accounts. Show the account,
   the network, the token, the recipient or payee, each label and its amount, the enclave, who pays the fee, and that
   approving sends the transaction once, within a stated time of the approval. A request for a spend already kept
   when its consent opens shows the time left and never extends it; if that spend ends while the consent is open (it
   is sent or being sent, refused or replaced, or runs out), refuse (`SPEND_ENDED`) and build nothing. One whose
   consent opened before that spend was kept shows the full time and gets the same spend, which may end sooner than
   shown, never later, since its time runs from the earliest approval among them.
9. Seal only for an account you hold that was imported for the bridge. Keep its nullifier key in memory; it leaves
   only inside sealed plaintext.
10. Build the payload yourself from the intent; never take a payload, request, link or notes from the page. Put the
    page's output seed in as the payload's one output-seed capsule.
11. Simulate exactly that payload, from that account, and anchor the request at the simulation's anchor header.
12. Identify the spent notes from the simulation's nullifiers, with each note's randomness and creating transaction.
13. Build the request with the shared builders, which run the enclave's policy before they return. Pad it to its
    bucket, then seal it.
14. Keep each sealed spend in memory, bounded, until a fixed time after the approval: its payload, anchor header,
    request, link, digest and the key that opens the enclave's answer. That key never leaves the wallet. Allow one
    build at a time, with two waiting; past that, `SPEND_BUSY`, which the page shows as a request to try again in a
    moment, keeping the spend's seed. The time is at most 10 minutes (the test wallet's
    `KEPT_SPEND_MS`), an upper bound a wallet may shorten once it has measured its own prover: it must cover the
    approval to a proven transaction, since a spend that expires after its proof needs a new seal. In the test
    wallet every step of that but the proof took under 10 s; a browser prover's time was not measured. A screened
    spend's transaction also expires on chain 600 s after its anchor (`SPEND_WINDOW`).
15. Answer the strict result, with a fresh random `handle` for the kept spend, or one code from the closed list; no
    free text.

## `sendSealedSpend(handle, answer)`

16. Bound the answer's length (`MAX_SEALED_ANSWER_CHARS`, 65,536 characters) and alphabet (standard base64, padded)
    before decoding it. Find the live kept spend
    for the handle, sealed to the latest key; otherwise `SPEND_UNKNOWN`.
17. Open the answer with the spend's key. An enclave refusal is returned as its code (`ENCLAVE_SEALED_REFUSALS`, or
    `ENCLAVE_REFUSED` for a code not among them). An S1 is checked against your own request: the key's registration
    in the anchor's L1→L2 tree (`signerInAnchor`), the body the policy signs for that request (`publishedS1`), and
    the registration leaf that key's (`checkPublishedS1`).
18. Publish the S1 into the payload you built (`withS1`) and send it under the send-time check below, once.
19. Remember each handle's outcome while the wallet runs: the same handle again, at once or later, answers the same
    transaction hash, `SPEND_SEND_UNCERTAIN`, or the same refusal. Keep a hash or `SPEND_SEND_UNCERTAIN` for the
    session; past a bound, forget only refusals, which ended their spend, and never a send still running. A handle
    with no live spend and no outcome is `SPEND_UNKNOWN` and takes no place in this memory. Only
    `TRANSIENT_SEALED_SEND_REFUSALS` keep the spend for a new answer; every other refusal drops it, and a new attempt
    is a new seal. A reload loses this memory, as it loses the kept spends: after one, `SPEND_UNKNOWN` says only that
    this call sent nothing, so a page sends a handle again only after a transient refusal, which sent nothing.
20. Answer only the strict result (`SendSealedSpendResultSchema`): the hash or one code, `SPEND_SEND_UNCERTAIN` once the
    node was called. No SDK or PXE error text and no offchain output.

## `sendTx`

21. On a deployment with a policy signer, refuse every spend the page sends through `sendTx`: a ragequit, a screened
    transfer or exit, and every other top-level token call but `emit_validity`.
22. Run every send, a sealed one included, under one send slot with a deadline (`SEND_DEADLINE_MS`, 10 minutes). Past
    it, the overdue send is refused (`SPEND_SEND_REFUSED`) at its next check, and every other send is
    `SPEND_WALLET_STUCK` until the overdue one settles or the wallet reloads. Before a proven spend reaches the node,
    check its enqueued calls and the S1 it logs, rebuild the request from the proof's effects and require it to equal
    the kept one.
23. Refuse a send with `SPEND_SEND_REFUSED` or `SPEND_WALLET_STUCK` only. An ordinary send that fails fails with its
    own error, prefixed `wallet: ` when its text is one of the send codes (`SPEND_SEND_MESSAGES`, `SPEND_SEND_UNCERTAIN`
    included).

## Refusals, and what survives them

Each code of `SPEND_WALLET_REFUSALS` (seal) and `SEALED_SEND_REFUSALS` (send) falls in one row, and a test holds the
rows to those lists. The seed is the page's output seed for the spend; the kept spend is the wallet's (item 14).

| Call | Codes | What it means | Kept spend | Seed | The page then |
|---|---|---|---|---|---|
| seal | `SPEND_BUSY` | One build runs and two wait | unchanged | kept | asks the user to try again in a moment |
| seal | `SPEND_ENDED` | A replay's kept spend ended while its consent was open | ended | dropped | asks the user to check the wallet's activity first |
| seal | every other code | Nothing was sealed | unchanged | kept | shows the code's message; nothing reached the enclave, so no signature was spent |
| send | `UNAVAILABLE`, `BUSY`, `L1_UNAVAILABLE` | The enclave's sealed answer said busy or unavailable, or the wallet's own L1 read failed | kept | kept | lets the user try again: after a new consent the wallet answers the same sealed spend, so the enclave signs this request at most once |
| send | `SPEND_SEND_UNCERTAIN` | The node was called; the spend may be out | taken | dropped | reads the send as unconfirmed and asks the user to check the wallet's activity |
| send | `SPEND_UNKNOWN` | No live kept spend for the handle: it expired or ended, or the wallet stopped | none | dropped | says nothing was sent; the next try asks for approval again |
| send | every other code | The wallet or the enclave refused; nothing was sent | ended | dropped | shows the code's message; the next try is a new seal, one of the enclave's four new signatures an hour for each spent note (`MAX_DIGESTS_PER_NULLIFIER`) |

## When the wallet stops

A wallet that is stopped, by a reload or by the browser ending an extension's background worker, forgets its kept
spends and outcomes: a `sendSealedSpend` it receives afterwards answers `SPEND_UNKNOWN`, which the page shows as
nothing sent with a request to approve again, and one it was running when it stopped reads to the page as unconfirmed.
A kept spend holds the request's secrets and the key that opens the enclave's answer, so it is never written to disk.

## Where the test wallet departs from a real one

It approves every consent and discovery itself, proves nothing (`proverEnabled: false`), and grants exactly the scopes a
page asks for, with every account it holds. It checks no grant on later calls, the `transaction` scope its two
methods' spends need included. What it enforces of item 2 is its own rules: on its `full` profile, a page's simulation
only for the preflight from an account it holds and no profile; on a deployment with a policy signer, no spend through
`sendTx`; and its two methods for accounts it holds. It reads notes through the PXE's debug
API and exposes fault hooks on `window.__ppTestWallet`. None of these belong in a real wallet.
