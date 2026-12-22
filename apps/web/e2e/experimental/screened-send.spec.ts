/**
 * A private send on the experimental generation: a `full` wallet whose account it holds for the bridge claims a bridged
 * note with an S1, and the page sends part of it to the file's other account. The page reads the ASP's signed record from
 * the bot in the background under its CSP and CORS, never at Send; the send takes the last record read, the wallet builds
 * and seals the label's `transfer_private` under it, the stack's enclave signer signs it through the front, and the page
 * sends the wallet's payload with the S1; the other account's tab then reads the note, which its pinned wallet stores
 * only under that S1. The mined transaction carries the enclave's screened S1, and the kit's wallet refuses the same
 * payload a second time. First, a record with one signature digit changed, served to the page's background read, stops
 * the send with no seal, consent or send in the wallet. No cheaper layer shows these: the bot's real record read by the
 * bundled page, the SDK's iframe transport carrying the screened intent and its answer, the enclave's record checks
 * against a real record, and the recipient's pinned wallet keeping the note. Payer: anvil's dev accounts and the
 * SponsoredFPC. Measured 1.0 min on a local stack (22 Dec 2026), the stack's boot aside.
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
import { formatAmount, plainAmount } from "../../src/ui/format"
import { approvedNote, seededStack } from "../stack"
import {
	addDedicatedAccount,
	amountOf,
	connectWallet,
	inWallet,
	openForm,
	signInToPool,
	stepLog,
	submitted,
	walletCalls,
	watchPage,
} from "../support"

test.use({ family: "screened-send", cells: 2, spares: 0 })
test.skip(({ run }) => !run.experimental, "only the experimental generation runs an enclave signer a page reaches")

/**
 * The claim's as the ragequit spec sizes it. `listed` bounds the wait for a record that holds the seeded label, which the
 * pool approved at seeding: the stack's bot signs one about every 300 s of chain time. `feed` bounds the wait for the
 * page's next background read of the record: it reads every tenth of the stack's 900 s window less the 300 s margin,
 * 60 s, with 30 s for the read itself and a slow tick.
 */
const WAIT = {
	mined: 45_000,
	claimable: 15_000,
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
 * Serves `text` to the page as the bot's latest record, with the bot's own headers, until `unroute`. `requested` turns true
 * in the route's own handler, once the page has asked for the record under it: the spec's own reads (`recordInPage`) all come
 * before a route goes on, so only the page's background read sets it.
 */
async function serveRecord(page: Page, s: Seeded, text: string): Promise<{ requested: () => boolean; unroute: () => Promise<void> }> {
	const url = recordUrl(s)
	let requested = false
	await page.route(url, async (route) => {
		requested = true
		await route.fulfill({ response: await route.fetch(), body: text })
	})
	return { requested: () => requested, unroute: () => page.unroute(url) }
}

/**
 * Waits until the page's background read has asked for the record under `served`'s route. A send waits for a read under
 * way and then takes its record, so a Send after this one sends under the record served.
 */
async function readByThePage(served: { requested: () => boolean }): Promise<void> {
	await expect.poll(served.requested, { message: "the page's background read asks for the record", timeout: WAIT.feed }).toBe(true)
}

// Fails if the page cannot read the bot's record under its CSP and CORS, has the wallet seal, approve or send anything
// under a record the ASP's key did not sign, cannot have the wallet build and seal a screened transfer through the SDK's
// transport, sends the transfer more than once, publishes an S1 other than the enclave's screened one for the transfer,
// or if the recipient's pinned wallet does not keep the note.
test("sends part of a bridged label to the other account under the ASP's signed record, after a record the ASP did not sign stopped it", async ({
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
	const note = await approvedNote(s.pool)
	const amount = note.value / 2n
	const sent = amount / 2n
	const other = pool.take()
	const shown = (v: bigint) => `${formatAmount(v, s.decimals)}${s.symbol}`

	await page.goto("/")
	await l1.setAccount(anvilKey(s.stack.accounts.user.index))
	await signInToPool(page)
	const frame = await connectWallet(page, { profile: "full", origin: run.testWalletOrigins.full, account: actor.address })
	// The page acts as the first account the grant lists; the other one receives.
	const from = (await page.getByTestId("aztec-account").first().getAttribute("data-address")) ?? ""
	const [sender, recipient] = actor.address.toLowerCase() === from ? [actor, other] : [other, actor]
	expect(sender.address.toLowerCase(), "the page acts as one of the file's two accounts").toBe(from)
	// Imported again for the bridge: only then does the wallet keep the key a send's request is sealed with.
	expect((await addDedicatedAccount(frame, sender.seed.secret)).toLowerCase()).toBe(from)
	await l1.setAccount(anvilKey(s.stack.accounts.sender.index))
	const form = await openForm(page, note.commitment, plainAmount(amount, s.decimals))
	const screen = page.getByTestId("bridge-screen")
	step("start")
	await form.getByRole("button", { name: "Bridge to Aztec" }).click()
	await expect(screen).toHaveAttribute("data-step", "claimable", { timeout: WAIT.mined + WAIT.claimable })
	await screen.getByRole("button", { name: "Claim on Aztec" }).click()
	await expect(screen).toHaveAttribute("data-step", "claimed", { timeout: WAIT.claimed })
	step("claimed")
	await screen.getByRole("button", { name: "Back to balances" }).last().click()
	const row = page.locator(`[data-testid="label-row"][data-label="${note.label}"]`)
	await expect(amountOf(row)).toHaveText(shown(amount), { timeout: WAIT.read })
	await expect(row).toHaveAttribute("data-state", "ACTIVE", { timeout: WAIT.active })

	const dialog = page.getByTestId("action-dialog")
	const sendFromLabel = async () => {
		await row.getByRole("button", { name: "Send from this label" }).click()
		await dialog.locator(`[data-testid="own-recipient"][data-address="${recipient.address.toLowerCase()}"]`).click()
		await dialog.getByLabel(/Amount/).fill(plainAmount(sent, s.decimals))
		await dialog.getByRole("button", { name: "Send", exact: true }).click()
	}
	const asked = async () => ({
		seals: await walletCalls(frame, "sealSpendRequest"),
		consents: (await inWallet(frame, "consents")).length,
		sent: (await submitted(frame)).length,
	})
	const claimedOnly = await asked()

	// The page reads the record in the background, never at Send, so the altered record must reach its next read first.
	// The page checks the signature before the record's age or lists, so this refusal waits on no bot tick. A record behind
	// the posted list is not served here: once a deposit is active the bot has signed a list that holds it, and an earlier
	// record soon passes the page's age limit. The page's component tests cover that case.
	const altered = await serveRecord(page, s, withChangedSignature(await latestRecord(s)))
	await readByThePage(altered)
	await sendFromLabel()
	await expect(dialog).toHaveAttribute("data-state", "failed", { timeout: WAIT.sent })
	await expect(dialog).toContainText("did not pass the checks for this bridge")
	expect(await asked(), "a record the ASP did not sign reaches no seal, consent or send in the wallet").toEqual(claimedOnly)
	await altered.unroute()
	step("refused under a record the ASP did not sign")

	// The refused dialog keeps its form, so the user's retry is a second Send from it, under the bot's live record.
	// The bot signs a root before its post lands, and the page refuses one the registry does not hold yet.
	let live = ""
	const ready = async () => {
		const text = await recordInPage(page, s)
		if (!holds(text, note.label) || !(await current(s, text))) return false
		live = text
		return true
	}
	await expect.poll(ready, { timeout: WAIT.listed, intervals: [5_000] }).toBe(true)
	step("record holds the label, and its root is posted")
	// The bot may sign a new root before the page's next background read: the record served to that read is the one the
	// poll read in the page with the registry's current root, and the send takes it. A newer root posted before Send leaves
	// it the prior, unless that post removes a label: then the page refuses it as unposted and the spec fails, never passes
	// falsely.
	const served = await serveRecord(page, s, live)
	await readByThePage(served)
	await dialog.getByRole("button", { name: "Send", exact: true }).click()
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: WAIT.sent })
	await served.unroute()
	step("screened send sent")
	expect(await asked(), "the wallet built, approved and sent the transfer once").toEqual({
		seals: claimedOnly.seals + 1,
		consents: claimedOnly.consents + 1,
		sent: claimedOnly.sent + 1,
	})
	// The mined send carries the enclave's S1 for this transfer: screened, with no exit, signed by the stack's enclave.
	const hash = (await submitted(frame)).at(-1)?.hash ?? ""
	const effect = (await receiptFor(bridgeNode(s.manifest.aztecNode), TxHash.fromString(hash)))?.txEffect
	if (!effect) throw new Error("the node has no effect for the send's transaction")
	const s1 = await s1In(effect, s.manifest.bridge.token)
	expect([s1.kind, s1.exitMessageHashes]).toEqual(["screened", []])
	expect(s1Signer(s1)?.address).toBe((await signerAddress(httpSigner(front, { origin: run.appOrigin }))).toLowerCase())
	// The kit's wallet, not the page, refuses the same payload and S1 again before they reach the node: this drives its
	// test-only `sendAgain`, so it holds whatever the page does. The page's one send is the count above.
	const once = { sent: (await submitted(frame)).length, sendTx: await walletCalls(frame, "sendTx") }
	expect(await inWallet(frame, "sendAgain")).toContain("SPEND_SEND_REFUSED")
	expect({ sent: (await submitted(frame)).length, sendTx: await walletCalls(frame, "sendTx") }).toEqual({
		...once,
		sendTx: once.sendTx + 1,
	})
	step("consumed payload refused")
	await dialog.getByRole("button", { name: "Close" }).click()
	await expect(amountOf(row)).toHaveText(shown(amount - sent), { timeout: WAIT.read })

	// The recipient's tab reads its own notes through the wallet, which stores one only under the S1 that vouches for it.
	await page.locator(`[data-testid="aztec-account"][data-address="${recipient.address.toLowerCase()}"]`).click()
	await expect(page.getByTestId("connect-panel")).toHaveAttribute("data-account", recipient.address.toLowerCase())
	await expect(amountOf(row)).toHaveText(shown(sent), { timeout: WAIT.read })
	step("arrival read on the recipient's tab")
	await watch.clean()
})
