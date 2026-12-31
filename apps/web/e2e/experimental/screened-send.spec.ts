/**
 * A private send and a private withdrawal on the experimental generation: a `full` wallet whose account it holds for
 * the bridge claims two bridged notes of two labels with an S1, and the panel's Send pays the file's other account more
 * than either label holds, from both labels in one transaction. The page reads the ASP's signed record from the bot in
 * the background under its CSP and CORS, never at Send; the send takes the last record read, the wallet builds and
 * seals the labels' `transfer_private_labels` under it, the page relays the sealed request to the stack's enclave
 * signer through the front and its sealed answer back to the wallet, which opens it, checks the S1 and sends the spend
 * once (`sendSealedSpend`); the other account's tab then reads both parts, which its wallet's discovery under the
 * checked hub stores only under that S1. The mined transaction carries the enclave's screened S1, and the same handle
 * again answers the same transaction with nothing more sent. The panel's Withdraw to Ethereum then sends what the send left to a fresh payee in one
 * `exit_private`, which the wallet seals from the page's `screened-exit` intent as it sealed the send; the mined exit
 * carries the enclave's screened S1 for its one message, and the payee holds one ticket for it. First, a record with
 * one signature digit changed, served to the page's background read, stops the send with no seal, consent or send in
 * the wallet. No cheaper layer shows these: the bot's real record read by the bundled page, the SDK's iframe transport
 * carrying both intents and their answers, the enclave's record checks against a real record, and the recipient's
 * wallet keeping both notes under the checked hub. Payer: anvil's dev accounts and the SponsoredFPC. Its own pool user, so the seeded
 * notes other specs pin stay as they are. Measured 2.7 min on CI's local stack (29 Dec 2026) without the withdrawal,
 * the stack's boot aside; the send, with its wait for the page's next background read, took 73 s. The withdrawal waits
 * on no read and is estimated at 40 s more.
 */
import { TxHash } from "@aztec-labs/aztec.js/tx"
import { parseSignedAspLists } from "@pp/bridge-core/asp-record"
import { bridgeNode } from "@pp/bridge-core/node-transport"
import { httpSigner, signerAddress } from "@pp/bridge-core/policy-signer"
import { anvilKey } from "@pp/bridge-core/sandbox"
import { s1In } from "@pp/bridge-core/settle-request"
import { receiptFor } from "@pp/bridge-core/tx-effect"
import { aspLeaf } from "@pp/bridge-spec"
import { readRootRecord } from "@pp/label-paths"
import { expect, test } from "@pp/e2e-kit/fixtures/test.ts"
import { s1Signer } from "@pp/tee-policy/s1"
import type { Page } from "@playwright/test"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { formatAmount, plainAmount } from "../../src/ui/format"
import { ownPoolUser, seededStack } from "../stack"
import {
	addDedicatedAccount,
	amountOf,
	connectWallet,
	inWallet,
	signInToPool,
	stackClient,
	stepLog,
	submitted,
	walletCalls,
	watchPage,
} from "../support"

test.use({ family: "screened-send", cells: 2, spares: 0 })
test.skip(({ run }) => !run.experimental, "only the experimental generation runs an enclave signer a page reaches")

/**
 * `batch` as the bridge spec sizes the two notes' bridge, and the claim's as the ragequit spec sizes it. `listed` bounds
 * the wait for a record that holds both labels, which the pool approved before the bridge: the stack's bot signs one
 * about every 300 s of chain time. `feed` bounds the wait for the page's next background read of the record: it reads
 * every tenth of the stack's 900 s window less the 300 s margin, 60 s, with 30 s for the read itself and a slow tick.
 */
const WAIT = {
	batch: 120_000,
	claimed: 120_000,
	active: 60_000,
	listed: 360_000,
	sent: 120_000,
	read: 60_000,
	feed: 90_000,
}

const step = stepLog("screened-send-spec")

type Seeded = Awaited<ReturnType<typeof seededStack>>

const recordUrl = (s: Seeded) => new URL("/v1/records/latest", s.manifest.bot.url).href

/** The S1 the bridge token publishes in mined transaction `hash`. */
async function s1Of(s: Seeded, hash: string) {
	const effect = (await receiptFor(bridgeNode(s.manifest.aztecNode), TxHash.fromString(hash)))?.txEffect
	if (!effect) throw new Error(`the node has no effect for transaction ${hash}`)
	return s1In(effect, s.manifest.bridge.token)
}

const ascending = (a: bigint, b: bigint) => (a < b ? -1 : 1)

/** The bot's latest signed record and lists, as it serves them. */
async function latestRecord(s: Seeded): Promise<string> {
	const res = await fetch(recordUrl(s))
	if (!res.ok) throw new Error(`the bot answered ${res.status} for its latest record`)
	return res.text()
}

/** Whether `text`'s lists hold `label`, on the pool's list or the births'. */
function holds(text: string, label: bigint): boolean {
	const { lists } = parseSignedAspLists(JSON.parse(text))
	const leaf = aspLeaf(label)
	return lists.pool.includes(leaf) || lists.birth.includes(leaf)
}

/**
 * Whether `text`'s signed root is the registry's current root. The page also takes the prior root, but a post that
 * removes a label clears the prior, so a record already behind the current one can be retired before Send.
 */
async function current(s: Seeded, text: string): Promise<boolean> {
	const record = await readRootRecord({ aztecNode: s.manifest.aztecNode, registry: s.manifest.bridge.registry })
	return record.root !== 0n && record.root === parseSignedAspLists(JSON.parse(text)).signed.record.root
}

/**
 * The bot's latest record as the page reads it, with the app's own request options: under the page's CSP and the bot's
 * CORS, which a fulfilled route no longer proves, since Playwright adds CORS headers a fulfilled response lacks.
 */
function recordInPage(page: Page, s: Seeded): Promise<string> {
	return page.evaluate(async (url) => {
		const res = await fetch(url, { cache: "no-store", redirect: "error", credentials: "omit" })
		if (!res.ok) throw new Error(`the bot answered ${res.status} for its latest record`)
		return res.text()
	}, recordUrl(s))
}

/** `text` with one hex digit of its signature changed, so the ASP's key no longer signs it; still a well-formed record. */
function withChangedSignature(text: string): string {
	const record = JSON.parse(text) as { signed: { signature: string } }
	const sig = record.signed.signature
	const at = 10
	record.signed.signature = `${sig.slice(0, at)}${sig[at] === "0" ? "1" : "0"}${sig.slice(at + 1)}`
	return JSON.stringify(record)
}

/**
 * Serves `text` to the page as the bot's latest record, with the bot's own headers, until the returned unroute, and waits
 * until the route has answered one of the page's reads with it. Only a read that began under the route reaches its
 * handler: a read already under way answers with the bot's own record, and the spec's own reads (`recordInPage`) all come
 * while no route is on. A refused answer does not count, since the page's read discards it. The handler sets the flag
 * because the browser's copy of a body the page has read can be gone before `Response.text()` asks for it. A send waits
 * for a read under way, so a Send after this one goes under `text`.
 */
async function serveRecord(page: Page, s: Seeded, text: string): Promise<() => Promise<void>> {
	const url = recordUrl(s)
	let answered = false
	await page.route(url, async (route) => {
		const response = await route.fetch()
		await route.fulfill({ response, body: text })
		if (response.ok()) answered = true
	})
	await expect.poll(() => answered, { message: "the page's read is answered with the served record", timeout: WAIT.feed }).toBe(true)
	return () => page.unroute(url)
}

// Fails if the page cannot read the bot's record under its CSP and CORS, has the wallet seal, approve or send anything
// under a record the ASP's key did not sign, cannot have the wallet build and seal a screened transfer or a screened
// exit through the SDK's transport, sends either more than once, publishes an S1 other than the enclave's screened one
// for either, pays the payee other than one ticket for the exit, or if the recipient's wallet does not keep the note
// under the checked hub.
test("sends from two bridged labels in one transaction to the other account under the ASP's signed record, after a record the ASP did not sign stopped it, then withdraws the rest", async ({
	page,
	run,
	actor,
	pool,
	l1,
}) => {
	test.setTimeout(900_000)
	const watch = await watchPage(page)
	const s = await seededStack(run)
	const front = s.manifest.bridge.signer?.url
	if (!front) throw new Error("the experimental stack's manifest names no enclave signer")
	const unit = 10n ** BigInt(s.decimals)
	const own = await ownPoolUser(s, [3n * unit, 2n * unit])
	const total = own.notes.reduce((sum, n) => sum + n.value, 0n)
	// More than either label holds, so the plan pays from both, in one transaction: all of the larger, then from the
	// smaller, whose rest is the withdrawal's.
	const sent = 4n * unit
	const other = pool.take()
	const shown = (v: bigint) => `${formatAmount(v, s.decimals)}${s.symbol}`

	await page.goto("/")
	await l1.setAccount(anvilKey(own.index))
	await signInToPool(page)
	const frame = await connectWallet(page, { profile: "full", origin: run.testWalletOrigins.full, account: actor.address })
	// The page acts as the first account the grant lists; the other one receives.
	const from = (await page.getByTestId("aztec-account").first().getAttribute("data-address")) ?? ""
	const [sender, recipient] = actor.address.toLowerCase() === from ? [actor, other] : [other, actor]
	expect(sender.address.toLowerCase(), "the page acts as one of the file's two accounts").toBe(from)
	// Imported again for the bridge: only then does the wallet keep the key a send's request is sealed with.
	expect((await addDedicatedAccount(frame, sender.seed.secret)).toLowerCase()).toBe(from)
	await l1.setAccount(anvilKey(s.stack.accounts.sender.index))
	const main = page.getByTestId("bridge-main")
	await expect(main.getByTestId("bridgeable")).toContainText(`Bridge at most ${plainAmount(total, s.decimals)} ${s.symbol} (`, {
		timeout: 60_000,
	})
	await main.getByRole("button", { name: "Bridge to Aztec" }).click()
	const form = page.getByTestId("bridge-form")
	await form.getByLabel(/Amount to bridge/).fill(plainAmount(total, s.decimals))
	await expect(form.getByTestId("linkage")).toContainText("These 2 notes go in one Ethereum transaction")
	const screen = page.getByTestId("bridge-screen")
	step("start")
	await form.getByRole("button", { name: "Bridge to Aztec" }).click()
	await expect(screen).toHaveAttribute("data-batch", "claimable", { timeout: WAIT.batch })
	await screen.getByRole("button", { name: "Claim on Aztec" }).click()
	await expect(screen).toHaveAttribute("data-batch", "claimed", { timeout: WAIT.claimed })
	step("claimed")
	await screen.getByRole("button", { name: "Back to balances" }).last().click()
	const rowOf = (label: bigint) => page.locator(`[data-testid="label-row"][data-label="${label}"]`)
	for (const n of own.notes) {
		await expect(amountOf(rowOf(n.label))).toHaveText(shown(n.value), { timeout: WAIT.read })
		await expect(rowOf(n.label)).toHaveAttribute("data-state", "ACTIVE", { timeout: WAIT.active })
	}

	const dialog = page.getByTestId("action-dialog")
	await page.getByTestId("connect-panel").getByRole("button", { name: "Send", exact: true }).click()
	await dialog.locator(`[data-testid="own-recipient"][data-address="${recipient.address.toLowerCase()}"]`).click()
	await dialog.getByLabel(/Amount/).fill(plainAmount(sent, s.decimals))
	const preview = dialog.getByTestId("send-preview")
	await expect(preview).toContainText("1 approval in your wallet")
	await expect(preview.locator("[data-label]"), "one transaction pays from both labels").toHaveCount(2)
	const asked = async () => ({
		seals: await walletCalls(frame, "sealSpendRequest"),
		consents: (await inWallet(frame, "consents")).length,
		sealedSends: await walletCalls(frame, "sendSealedSpend"),
		sent: (await submitted(frame)).length,
	})
	const claimedOnly = await asked()

	// The page reads the record in the background, never at Send, so the altered record must reach its next read first.
	// The page checks the signature before the record's age or lists, so this refusal waits on no bot tick. A record behind
	// the posted list is not served here: once a deposit is active the bot has signed a list that holds it, and an earlier
	// record soon passes the page's age limit. The page's component tests cover that case.
	const unroute = await serveRecord(page, s, withChangedSignature(await latestRecord(s)))
	await dialog.getByRole("button", { name: "Send", exact: true }).click()
	await expect(dialog).toHaveAttribute("data-state", "failed", { timeout: WAIT.sent })
	await expect(dialog).toContainText("did not pass the checks for this bridge")
	expect(await asked(), "a record the ASP did not sign reaches no seal, consent or send in the wallet").toEqual(claimedOnly)
	await unroute()
	step("refused under a record the ASP did not sign")

	// The refused dialog keeps its form, so the user's retry is a second Send from it, under the bot's live record.
	// The bot signs a root before its post lands, and the page refuses one the registry does not hold yet.
	let live = ""
	const ready = async () => {
		const text = await recordInPage(page, s)
		if (!own.notes.every((n) => holds(text, n.label)) || !(await current(s, text))) return false
		live = text
		return true
	}
	await expect.poll(ready, { timeout: WAIT.listed, intervals: [5_000] }).toBe(true)
	step("record holds both labels, and its root is posted")
	// The bot may sign a new root before the page's next background read: the record served to that read is the one the
	// poll read in the page with the registry's current root, and the send takes it. A newer root posted before Send leaves
	// it the prior, unless that post removes a label: then the page refuses it as unposted and the spec fails, never passes
	// falsely.
	const unrouteLive = await serveRecord(page, s, live)
	await dialog.getByRole("button", { name: "Send", exact: true }).click()
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: WAIT.sent })
	await unrouteLive()
	step("screened send sent")
	expect(await asked(), "the wallet built, approved and sent the transfer once").toEqual({
		seals: claimedOnly.seals + 1,
		consents: claimedOnly.consents + 1,
		sealedSends: claimedOnly.sealedSends + 1,
		sent: claimedOnly.sent + 1,
	})
	// The one consent is for both labels' parts, ascending, to the recipient: the multi-label intent.
	const consent = (await inWallet(frame, "consents")).at(-1)
	if (!consent || !("transferLabels" in consent)) throw new Error("the wallet's last consent is no multi-label send")
	expect(consent.transferLabels.to.toLowerCase()).toBe(recipient.address.toLowerCase())
	const paid = consent.transferLabels.parts.map((p) => ({ label: BigInt(p.label), amount: BigInt(p.amount) }))
	expect(paid.map((p) => p.label)).toEqual(own.notes.map((n) => n.label).sort(ascending))
	expect(paid.reduce((sum, p) => sum + p.amount, 0n)).toBe(sent)
	// The mined send carries the enclave's S1 for this transfer: screened, with no exit, signed by the stack's enclave.
	const enclave = (await signerAddress(httpSigner(front, { origin: run.appOrigin }))).toLowerCase()
	const s1 = await s1Of(s, (await submitted(frame)).at(-1)?.hash ?? "")
	expect([s1.kind, s1.exitMessageHashes]).toEqual(["screened", []])
	expect(s1Signer(s1)?.address).toBe(enclave)
	// The kit's wallet answers the same handle and answer again with the transaction it sent, and sends nothing more: this
	// drives its test-only `sendAgain`, so it holds whatever the page does. The page's one send is the count above.
	const once = { sent: (await submitted(frame)).length, sealedSends: await walletCalls(frame, "sendSealedSpend") }
	expect(await inWallet(frame, "sendAgain")).toEqual({ txHash: (await submitted(frame)).at(-1)?.hash })
	expect({ sent: (await submitted(frame)).length, sealedSends: await walletCalls(frame, "sendSealedSpend") }).toEqual({
		...once,
		sealedSends: once.sealedSends + 1,
	})
	step("the same handle answers the same transaction")
	await dialog.getByRole("button", { name: "Close" }).click()
	const left = own.notes
		.map((n) => ({ label: n.label, amount: n.value - (paid.find((p) => p.label === n.label)?.amount ?? 0n) }))
		.filter((l) => l.amount > 0n)
	expect(
		left.map((l) => l.amount),
		"the send left one unit in the smaller label",
	).toEqual([unit])
	const drained = own.notes.filter((n) => !left.some((l) => l.label === n.label))
	for (const n of drained) await expect(rowOf(n.label)).toHaveCount(0, { timeout: WAIT.read })
	for (const l of left) await expect(amountOf(rowOf(l.label))).toHaveText(shown(l.amount), { timeout: WAIT.read })

	// The rest goes to a fresh payee in one exit_private, under the page's last background read.
	const withdrawn = left.reduce((sum, l) => sum + l.amount, 0n)
	const payee = privateKeyToAccount(generatePrivateKey()).address
	await page.getByTestId("labels-actions").getByRole("button", { name: "Withdraw to Ethereum" }).click()
	await dialog.getByLabel(/Amount/).fill(plainAmount(withdrawn, s.decimals))
	await dialog.getByLabel("Payee on Ethereum").fill(payee)
	await dialog.getByRole("button", { name: "Review" }).click()
	const review = dialog.getByTestId("exit-review")
	await expect(review.getByTestId("send-preview")).toContainText("1 approval in your wallet")
	await expect(review.getByTestId("send-preview").locator("[data-label]")).toHaveCount(1)
	await expect(review.getByTestId("exit-sealed-notes")).toContainText("Ethereum has finalized that proof")
	const sentOnly = await asked()
	await review.getByRole("button", { name: "Withdraw to Ethereum" }).click()
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: WAIT.sent })
	step("screened exit sent")
	expect(await asked(), "the wallet built, approved and sent the exit once").toEqual({
		seals: sentOnly.seals + 1,
		consents: sentOnly.consents + 1,
		sealedSends: sentOnly.sealedSends + 1,
		sent: sentOnly.sent + 1,
	})
	const exitConsent = (await inWallet(frame, "consents")).at(-1)
	if (!exitConsent || !("exitLabels" in exitConsent)) throw new Error("the wallet's last consent is no exit of labels")
	expect(exitConsent.exitLabels.payee).toBe(payee)
	expect(exitConsent.exitLabels.parts.map((p) => ({ label: BigInt(p.label), amount: BigInt(p.amount) }))).toEqual(left)
	const exitHash = (await submitted(frame)).at(-1)?.hash ?? ""
	const exitS1 = await s1Of(s, exitHash)
	expect([exitS1.kind, exitS1.exitMessageHashes.length]).toEqual(["screened", 1])
	expect(s1Signer(exitS1)?.address).toBe(enclave)
	const tickets = await stackClient(s).exitTickets({ payee })
	expect(tickets.map((t) => [t.l2TxHash.toLowerCase(), t.amount])).toEqual([[exitHash.toLowerCase(), withdrawn]])
	await dialog.getByRole("button", { name: "Close" }).click()
	for (const l of left) await expect(rowOf(l.label)).toHaveCount(0, { timeout: WAIT.read })
	step("exit's ticket read")

	// The recipient's tab reads its own notes through the wallet, which stores one only under the S1 that vouches for it.
	await page.locator(`[data-testid="aztec-account"][data-address="${recipient.address.toLowerCase()}"]`).click()
	await expect(page.getByTestId("connect-panel")).toHaveAttribute("data-account", recipient.address.toLowerCase())
	for (const p of paid) await expect(amountOf(rowOf(p.label))).toHaveText(shown(p.amount), { timeout: WAIT.read })
	step("arrival read on the recipient's tab")
	await watch.clean()
})
