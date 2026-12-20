/**
 * The pinned release of the real wallet, driven through its own windows behind the browser-level
 * fence (run with `bun run --cwd packages/e2e-kit test:real-wallet`). Serial: each test builds on
 * the state the previous one left. The wallet holds two accounts and grants both; every flow runs
 * from the first, the two "pays the other account" tests pay the second, and `requests` runs from the
 * second. Payer: anvil's seeded accounts on L1, the SponsoredFPC on Aztec; the wallet's accounts never
 * hold Fee Juice.
 */
import type { Page } from "@playwright/test"
import { createBridgeClient, type KeyValueStore } from "@pp/bridge-core"
import { MAX_BATCH } from "@pp/bridge-core/batch"
import { anvilKey } from "@pp/bridge-core/sandbox"
import { EXECUTE_APPROVAL_MS } from "@pp/e2e-kit/real-wallet/driver.ts"
import { expect, type RealWallet, refusals, test } from "@pp/e2e-kit/real-wallet/fixture.ts"
import { LOCAL_WALLET_ENV } from "@pp/e2e-kit/real-wallet/local-build.ts"
import type { PoolNoteView } from "@pp/pool-client"
import { createPublicClient, erc20Abi, http } from "viem"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { FIND_CODE_MS } from "../src/features/actions/RequestDialogs"
import { formatAmount, plainAmount } from "../src/ui/format"
import { approvedNote, ownPoolUser, seededStack } from "./stack"
import { amountOf, expectNoAccountInPublic, signInToPool } from "./support"

test.describe.configure({ mode: "serial" })

/** The bridge's L1 leg: proof in the page, then the spend mined and its message claimable. */
const CLAIMABLE_MS = 3 * 60_000
/** The wallet proves in WASM in its offscreen document; the claim also proves its account's constructor. */
const PROVED_MS = 12 * 60_000
/** The ragequit's L2→L1 message waits for its epoch's proof on the local stack. */
const READY_MS = 3 * 60_000
/** The app waits up to two minutes for the collect's receipt on the local chain, then refreshes. */
const SETTLED_MS = 150_000
const CRS_HOST = /^crs\.aztec/
/** The wallet's local Presto prover; refused, so it proves in WASM. */
const PRESTO_PORTS = [59833, 59834]
/** The token observation's wallet steps at their 60 s bounds, with a margin. */
const OBSERVE_MS = 5 * 60_000
/** The label's allow-list check, and the label's change once the wallet has seen it. */
const ACTIVE_MS = 60_000
const READ_MS = 60_000
/** The kit's action timeout: a click waits this long for its button to enable (the bridge's recipient check, the exit's notes). */
const ACTION_MS = 60_000
/** The other account's tab reading a private send through the wallet; measured at about 6 s. */
const DISCOVERED_MS = 2 * 60_000
/** A pool user's registration, deposits and label approvals, sent from Node. */
const SEED_MS = 3 * 60_000
/** `MAX_BATCH` proofs of about 11 s each in the page, then the one send, mined and claimable. */
const BATCH_CLAIMABLE_MS = 5 * 60_000
/** The wallet's window that asks to approve a transaction. */
const EXECUTE_WINDOW = "/src/popup/index.html#/windows/execute"

/**
 * A test's cap: its waits in sequence, plus two minutes for the steps between them. Approval ends
 * before the proof's wait starts, so the two add.
 */
function capOf(...waits: number[]): number {
	return waits.reduce((sum, wait) => sum + wait, 2 * 60_000)
}

/** What `claims` left for `ragequits`: the serial tests share this worker. */
let claimed: { label: bigint; amount: bigint; init: bigint } | undefined
/** What `withdraws` left in the first account for `pays the other account`. */
let left: { label: bigint; amount: bigint } | undefined
/** What `pays the other account` left: the label's change with the first account, its credit with the second. */
let paid: { from: string; to: string; label: bigint; change: bigint; credit: bigint } | undefined
/** What the Send of the rest left with the second account, which `requests` runs from. */
let received: { account: string; label: bigint; amount: bigint } | undefined

/** The account the app has selected; `aztec-account` matches one tab per granted account. */
async function selectedAccount(page: Page): Promise<string> {
	const account = await page.getByTestId("connect-panel").getAttribute("data-account")
	if (!account) throw new Error("the app shows no connected account")
	return account
}

function sendSeq(rw: RealWallet, n: number): number {
	const seq = rw.node.calls().filter((c) => c.name === "sendTx")[n]?.seq
	if (seq === undefined) throw new Error(`the wallet made no send number ${n + 1}`)
	return seq
}

function memoryJournal(): KeyValueStore {
	const m = new Map<string, string>()
	return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) }
}

/** The bridge form of `commitment`'s row with `amount` typed in. */
async function openForm(page: Page, commitment: bigint, amount: string) {
	await page.locator(`[data-testid="note-row"][data-commitment="${commitment}"]`).getByRole("button", { name: "Bridge to Aztec" }).click()
	const form = page.getByTestId("bridge-form")
	await form.getByLabel(/Amount to bridge/).fill(amount)
	return form
}

/** Needs the pool owner's session open on Balances: it switches to the stack's sender before it opens `note`'s bridge form. */
async function bridgeAndClaimInWallet(rw: RealWallet, s: Awaited<ReturnType<typeof seededStack>>, note: PoolNoteView, amount: bigint) {
	const page = rw.appPage
	await rw.l1.setAccount(anvilKey(s.stack.accounts.sender.index))
	const form = await openForm(page, note.commitment, plainAmount(amount, s.decimals))
	await form.getByRole("button", { name: "Bridge to Aztec" }).click()
	const screen = page.getByTestId("bridge-screen")
	await expect(screen).toHaveAttribute("data-step", "claimable", { timeout: CLAIMABLE_MS })
	const start = Date.now()
	await rw.driver.approveExecute(() => screen.getByRole("button", { name: "Claim on Aztec" }).click())
	await expect(screen).toHaveAttribute("data-step", "claimed", { timeout: PROVED_MS })
	rw.log(`claim approved to claimed in ${((Date.now() - start) / 1000).toFixed(1)} s`)
	return screen
}

test("boot", async ({ realWallet: rw }) => {
	await rw.driver.onboard()
	const id = await rw.driver.addNetwork("pp-local", rw.node.url)
	expect(id, "the wallet chain id the stack's network gets").toBe(rw.expectedChainId)
	await rw.driver.addAccount("Savings")
	await expect
		.poll(() => rw.node.calls().some((c) => c.name === "getNodeInfo"), {
			message: "the wallet reaches the stack through the recording proxy",
			timeout: 60_000,
		})
		.toBe(true)
})

test("connects", async ({ realWallet: rw }) => {
	await rw.appPage.goto(`${rw.appOrigin}/`)
	const grid = await rw.driver.connect(rw.appPage)
	rw.log(`connected; both sides showed ${grid.join("")}`)
	const tabs = rw.appPage.getByTestId("aztec-account")
	await expect(tabs, "one tab per granted account").toHaveCount(2)
	rw.log(`tabs ${JSON.stringify(await tabs.allTextContents())}`)
	expect(await rw.appPage.evaluate(() => crossOriginIsolated), "the app stays cross-origin isolated with the wallet loaded").toBe(true)
})

// Fails if the wallet cannot prove or send the claim from the app, if the claim does not also
// initialize the wallet's account, if anyone but the SponsoredFPC pays, or if proving reached past the seeded points.
test("claims", async ({ realWallet: rw, run }, testInfo) => {
	test.setTimeout(capOf(ACTION_MS, CLAIMABLE_MS, EXECUTE_APPROVAL_MS, PROVED_MS, OBSERVE_MS))
	const began = Date.now()
	const page = rw.appPage
	const s = await seededStack(run)
	const note = await approvedNote(s.pool)
	const amount = (note.value * 7n) / 10n
	const account = await selectedAccount(page)
	expect(await rw.chain.sponsorFeeJuice(), "the SponsoredFPC holds Fee Juice").toBeGreaterThan(0n)
	expect(await rw.chain.feeJuice(account), "the wallet's account holds no Fee Juice").toBe(0n)
	expect(rw.node.sentTxHashes(), "the wallet has sent nothing yet").toEqual([])

	await rw.l1.setAccount(anvilKey(s.stack.accounts.user.index))
	await signInToPool(page)
	const screen = await bridgeAndClaimInWallet(rw, s, note, amount)

	const sent = rw.node.sentTxHashes()
	const sendSeq = rw.node.calls().find((c) => c.name === "sendTx")?.seq ?? Number.POSITIVE_INFINITY
	const queried = rw.node.nullifierQueries().filter((q) => q.answered !== undefined && q.answered < sendSeq)
	const methods = rw.node.calls().flatMap((c) => (c.seq < sendSeq ? [c.name] : []))
	rw.log(`before the send: ${JSON.stringify({ methods, queried })}`)
	expect(sent, "the wallet sent exactly one transaction").toHaveLength(1)
	const tx = await rw.chain.sentTx(sent[0] ?? "")
	const absent = new Set(queried.filter((q) => q.found === false).map((q) => BigInt(q.value)))
	const initialized = tx.nullifiers.filter((n) => absent.has(BigInt(n)))
	const sponsorship = await rw.chain.sponsorship(tx)
	rw.log(`claim: ${JSON.stringify({ tx, initialized, sponsorship }, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`)
	expect(tx.succeeded, "the claim succeeded").toBe(true)
	expect(initialized, "exactly one nullifier the wallet found absent before the send is in the claim's effect").toHaveLength(1)
	expect(await rw.chain.hasWitness(initialized[0] ?? "0x0"), "the initialization nullifier is in the tree").toBe(true)
	expect(sponsorship.written, "the SponsoredFPC's balance dropped by exactly the fee").toBe(sponsorship.before - sponsorship.fee)
	expect(await rw.chain.feeJuice(account), "the wallet's account still holds no Fee Juice").toBe(0n)

	await screen.getByRole("button", { name: "Back to balances" }).last().click()
	const shown = formatAmount(amount, s.decimals)
	await expect(amountOf(page.locator(`[data-testid="label-row"][data-label="${note.label}"]`))).toHaveText(`${shown}${s.symbol}`, {
		timeout: 30_000,
	})
	claimed = { label: note.label, amount, init: BigInt(initialized[0] ?? 0) }
	expect(
		refusals(rw).filter((r) => CRS_HOST.test(r.target)),
		"proving read the seeded points, not the CDN",
	).toEqual([])
	await rw.checkCache()
	expect(
		refusals(rw).some((r) => PRESTO_PORTS.some((p) => r.target === `127.0.0.1:${p}`)),
		"the wallet tried its local prover and reached only the recorder",
	).toBe(true)
	expect(
		rw.owned.filter((p) => PRESTO_PORTS.includes(p)),
		"no owned listener on the local prover's ports",
	).toEqual([])

	// Recorded, not asserted: what the wallet shows for the token is a finding, never a nightly failure,
	// so it runs only when its steps' bounds fit in the test's remaining time.
	const observe = () =>
		rw.driver
			.importToken(s.manifest.bridge.token)
			.then(async (imported) =>
				"added" in imported ? `${await rw.driver.tokenTotal(s.symbol)} ${s.symbol}` : `not imported: ${imported.refused}`,
			)
			.catch((e: Error) => `not observed: ${e.message.split("\n")[0]}`)
	const left = testInfo.timeout - (Date.now() - began)
	const total = testInfo.timeout === 0 || left > OBSERVE_MS ? await observe() : "not observed: too little of the test's time left"
	testInfo.annotations.push({ type: "wallet token total", description: `${total}; the app shows ${shown}` })
	rw.log(`wallet token total ${total}; the app shows ${shown}`)
})

// Fails if the wallet cannot prove or send the hub's ragequit from the app, if it initializes its
// account again, or if the ticket does not collect to the payee on Ethereum for exactly the claim.
test("ragequits", async ({ realWallet: rw, run }) => {
	test.setTimeout(capOf(EXECUTE_APPROVAL_MS, PROVED_MS, READY_MS, SETTLED_MS))
	if (!claimed) throw new Error("claims left no label to leave")
	const { label, amount, init } = claimed
	const page = rw.appPage
	const s = await seededStack(run)
	const payee = privateKeyToAccount(generatePrivateKey()).address
	expect(rw.node.sentTxHashes(), "the claim is the wallet's only send so far").toHaveLength(1)
	const begun = rw.node.calls().at(-1)?.seq ?? -1

	const row = page.locator(`[data-testid="label-row"][data-label="${label}"]`)
	await row.getByRole("button", { name: "Leave to Ethereum (ragequit)" }).click()
	const dialog = page.getByTestId("action-dialog")
	await dialog.getByRole("radio", { name: /Your largest note/ }).check()
	await dialog.getByLabel("Payee on Ethereum").fill(payee)
	await dialog.getByRole("button", { name: "Review" }).click()
	const start = Date.now()
	await rw.driver.approveExecute(() =>
		dialog
			.getByTestId("exit-review")
			.getByRole("button", { name: /^Leave to Ethereum/ })
			.click(),
	)
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: PROVED_MS })
	rw.log(`ragequit approved to sent in ${((Date.now() - start) / 1000).toFixed(1)} s`)

	const sent = rw.node.sentTxHashes()
	expect(sent, "the wallet sent exactly one more transaction").toHaveLength(2)
	const tx = await rw.chain.sentTx(sent[1] ?? "")
	const ragequitSeq = sendSeq(rw, 1)
	// The wallet's lookup counts only when made during this flow and answered before it sent.
	const initReads = rw.node
		.nullifierQueries()
		.filter((q) => q.seq > begun && q.answered !== undefined && q.answered < ragequitSeq && BigInt(q.value) === init)
	rw.log(`ragequit: ${JSON.stringify({ hash: tx.hash, succeeded: tx.succeeded, initReads })}`)
	expect(tx.succeeded, "the ragequit succeeded").toBe(true)
	expect(
		initReads.some((q) => q.found === true),
		"before the ragequit the wallet found its account's initialization nullifier",
	).toBe(true)
	expect(tx.nullifiers.map(BigInt), "the ragequit does not initialize the account again").not.toContain(init)

	const client = createBridgeClient({ manifest: s.manifest, journal: memoryJournal() })
	const [ticket, ...none] = await client.exitTickets({ payee })
	expect(none, "one ticket to the payee").toEqual([])
	expect(ticket).toMatchObject({ kind: "ragequit", payee, amount, label })
	if (!ticket) throw new Error("no ticket")
	expect(ticket.l2TxHash.toLowerCase(), "the ticket comes from the ragequit the wallet sent").toBe(tx.hash.toLowerCase())
	await dialog.getByRole("button", { name: "Close" }).click()
	await page.getByRole("button", { name: "Exits" }).click()
	const deployment = `${s.manifest.chainId}:${s.manifest.bridge.portal}:${s.manifest.bridge.hub}`.toLowerCase()
	const exit = page.locator(`[data-testid="exit-row"][data-key="${deployment}:${ticket.l2TxHash}:${ticket.messageIndexInTx}"]`)
	await expect(exit).toHaveAttribute("data-status", "ready", { timeout: READY_MS })
	await rw.l1.setAccount(anvilKey(s.stack.accounts.sender.index))
	const l1Sends = rw.l1.calls("eth_sendTransaction")
	await exit.getByRole("button", { name: "Collect on Ethereum" }).click()
	await page.getByTestId("collect-review").getByRole("button", { name: "Collect", exact: true }).click()
	await expect(exit).toHaveAttribute("data-status", "settled", { timeout: SETTLED_MS })
	const reads = createPublicClient({ transport: http(s.manifest.l1Rpc) })
	const paid = await reads.readContract({ address: s.manifest.pool.asset, abi: erc20Abi, functionName: "balanceOf", args: [payee] })
	expect(paid, "the payee holds exactly the claimed amount").toBe(amount)
	expect(rw.l1.calls("eth_sendTransaction") - l1Sends, "the collect went out once, from the injected wallet").toBe(1)
	expect(rw.node.sentTxHashes(), "the wallet sent nothing after the ragequit").toHaveLength(2)
	expect(
		rw.context.pages().filter((p) => p.url().includes("/src/popup/index.html#/windows/execute")),
		"no second execute window waits",
	).toEqual([])
})

// After the ragequit, on a note of its own: in the pinned wallet, a ragequit requested after a private exit never opens.
// Fails if the wallet refuses, cannot simulate or cannot prove the hub's private exit from the app, if
// anyone but the SponsoredFPC pays, if its public effects name the account, if no ticket to the payee
// comes from the exit the wallet sent, or if the wallet does not see its own change.
test("withdraws", async ({ realWallet: rw, run }) => {
	test.setTimeout(
		capOf(ACTION_MS, CLAIMABLE_MS, EXECUTE_APPROVAL_MS, PROVED_MS, ACTIVE_MS, ACTION_MS, EXECUTE_APPROVAL_MS, PROVED_MS, READ_MS),
	)
	if (!claimed) throw new Error("claims left no label")
	const emptied = claimed.label
	const page = rw.appPage
	const s = await seededStack(run)
	const note = (await s.pool.notes()).find((n) => n.value > 0n && n.status === "approved" && n.label !== emptied)
	if (!note) throw new Error("the stack holds no approved note under another label")
	const amount = (note.value * 7n) / 10n
	const withdrawn = amount / 2n
	const payee = privateKeyToAccount(generatePrivateKey()).address
	await page.getByRole("button", { name: "Balances" }).click()
	const account = await selectedAccount(page)

	expect(rw.node.sentTxHashes(), "the claim and the ragequit are the wallet's only sends so far").toHaveLength(2)
	const screen = await bridgeAndClaimInWallet(rw, s, note, amount)
	expect(rw.node.sentTxHashes(), "the second claim went out once").toHaveLength(3)
	await screen.getByRole("button", { name: "Back to balances" }).last().click()
	const row = page.locator(`[data-testid="label-row"][data-label="${note.label}"]`)
	await expect(row).toHaveAttribute("data-state", "ACTIVE", { timeout: ACTIVE_MS })
	await row.getByRole("button", { name: "Withdraw to Ethereum" }).click()
	const dialog = page.getByTestId("action-dialog")
	await dialog.getByLabel(/Amount/).fill(plainAmount(withdrawn, s.decimals))
	await dialog.getByLabel("Payee on Ethereum").fill(payee)
	await dialog.getByRole("button", { name: "Review" }).click()
	const start = Date.now()
	await rw.driver.approveExecute(() => dialog.getByTestId("exit-review").getByRole("button", { name: "Withdraw to Ethereum" }).click())
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: PROVED_MS })
	rw.log(`private exit approved to sent in ${((Date.now() - start) / 1000).toFixed(1)} s`)

	const sent = rw.node.sentTxHashes()
	expect(sent, "the wallet sent exactly one more transaction").toHaveLength(4)
	const tx = await rw.chain.sentTx(sent[3] ?? "")
	const sponsorship = await rw.chain.sponsorship(tx)
	rw.log(
		`private exit: ${JSON.stringify({ hash: tx.hash, succeeded: tx.succeeded, sponsorship }, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`,
	)
	expect(tx.succeeded, "the private exit succeeded").toBe(true)
	expect(sponsorship.written, "the SponsoredFPC's balance dropped by exactly the fee").toBe(sponsorship.before - sponsorship.fee)
	await expectNoAccountInPublic(rw.chain.node, tx.hash, s.manifest.bridge.hub, account)

	const client = createBridgeClient({ manifest: s.manifest, journal: memoryJournal() })
	const [ticket, ...none] = await client.exitTickets({ payee })
	expect(none, "one ticket to the payee").toEqual([])
	expect(ticket).toMatchObject({ kind: "public", payee, amount: withdrawn })
	expect(ticket?.l2TxHash.toLowerCase(), "the ticket comes from the exit the wallet sent").toBe(tx.hash.toLowerCase())
	await dialog.getByRole("button", { name: "Close" }).click()
	await expect(amountOf(row)).toHaveText(`${formatAmount(amount - withdrawn, s.decimals)}${s.symbol}`, {
		timeout: READ_MS,
	})
	expect(rw.node.sentTxHashes(), "the wallet sent nothing after the exit").toHaveLength(4)
	left = { label: note.label, amount: amount - withdrawn }
})

// The only check of the wallet's discovery across its own accounts. Fails if the wallet cannot prove
// or send a private transfer to its other account from the app, or if that account's tab does not
// read the note through the wallet rather than keep the sender's row.
test("pays the other account", async ({ realWallet: rw, run }) => {
	test.setTimeout(capOf(ACTIVE_MS, EXECUTE_APPROVAL_MS, PROVED_MS, READ_MS, DISCOVERED_MS))
	if (!left) throw new Error("withdraws left no balance to send")
	const page = rw.appPage
	const s = await seededStack(run)
	const from = await selectedAccount(page)
	const tabs = await page.getByTestId("aztec-account").evaluateAll((els) => els.map((e) => e.getAttribute("data-address") ?? ""))
	const to = tabs.find((a) => a !== "" && a !== from)
	if (!to) throw new Error(`no second account among the tabs ${JSON.stringify(tabs)}`)
	const sent = left.amount / 2n
	const change = `${formatAmount(left.amount - sent, s.decimals)}${s.symbol}`
	const credit = `${formatAmount(sent, s.decimals)}${s.symbol}`
	expect(credit, "the credit renders unlike the change, so a stale sender row fails").not.toBe(change)

	const row = page.locator(`[data-testid="label-row"][data-label="${left.label}"]`)
	await expect(row).toHaveAttribute("data-state", "ACTIVE", { timeout: ACTIVE_MS })
	await row.getByRole("button", { name: "Send from this label" }).click()
	const dialog = page.getByTestId("action-dialog")
	await dialog.locator(`[data-testid="own-recipient"][data-address="${to}"]`).click()
	await dialog.getByLabel(/Amount/).fill(plainAmount(sent, s.decimals))
	const start = Date.now()
	await rw.driver.approveExecute(() => dialog.getByRole("button", { name: "Send", exact: true }).click())
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: PROVED_MS })
	rw.log(`private send approved to sent in ${((Date.now() - start) / 1000).toFixed(1)} s`)
	expect(rw.node.sentTxHashes(), "the wallet sent exactly one more transaction").toHaveLength(5)
	await dialog.getByRole("button", { name: "Close" }).click()
	await expect(amountOf(row)).toHaveText(change, { timeout: READ_MS })

	await page.locator(`[data-testid="aztec-account"][data-address="${to}"]`).click()
	await expect(page.getByTestId("connect-panel")).toHaveAttribute("data-account", to)
	const switched = Date.now()
	await expect(amountOf(row)).toHaveText(credit, { timeout: DISCOVERED_MS })
	rw.log(`the other account's tab read the note ${((Date.now() - switched) / 1000).toFixed(1)} s after the switch`)
	expect(rw.node.sentTxHashes(), "the wallet sent nothing after the transfer").toHaveLength(5)
	paid = { from, to, label: left.label, change: left.amount - sent, credit: sent }
})

/**
 * Unshields `amount` of `label` and shields all of it back, each approved in the wallet; returns the public note
 * the shield made, once it shows offering Unshield alone and no private label beside `label`'s.
 */
async function publicNoteFrom(rw: RealWallet, label: bigint, amount: bigint, decimals: number) {
	const page = rw.appPage
	const dialog = page.getByTestId("action-dialog")
	await page.locator(`[data-testid="label-row"][data-label="${label}"]`).getByRole("button", { name: "Unshield" }).click()
	await dialog.getByLabel(/Amount/).fill(plainAmount(amount, decimals))
	await rw.driver.approveExecute(() => dialog.getByRole("button", { name: "Unshield" }).click())
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: PROVED_MS })
	await dialog.getByRole("button", { name: "Close" }).click()
	await page.getByTestId("public-row").getByRole("button", { name: "Shield", exact: true }).click()
	await expect(dialog.getByLabel(/Amount/)).toBeVisible()
	await dialog.getByRole("button", { name: "All" }).click()
	await rw.driver.approveExecute(() => dialog.getByRole("button", { name: "Shield", exact: true }).click())
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: PROVED_MS })
	await dialog.getByRole("button", { name: "Close" }).click()
	const birth = page.getByTestId("public-note-row")
	await expect(birth).toHaveCount(1, { timeout: READ_MS })
	await expect(birth.getByRole("button"), "a public note offers no private spend").toHaveText(["Unshield"])
	await expect(page.getByTestId("label-row"), "the shield adds no private label").toHaveCount(1)
	return birth
}

// Fails if the wallet refuses, cannot prove or cannot send the shield or the public notes' unshield behind
// the sponsored payment; if a shield's note shows as a private label or a Send takes it; or if the other
// account's tab does not read the Send's note.
test("shields into a public note that no Send takes, pays the other account the bridged label's rest, and unshields the note back", async ({
	realWallet: rw,
	run,
}) => {
	test.setTimeout(
		capOf(
			EXECUTE_APPROVAL_MS,
			PROVED_MS,
			EXECUTE_APPROVAL_MS,
			PROVED_MS,
			EXECUTE_APPROVAL_MS,
			PROVED_MS,
			EXECUTE_APPROVAL_MS,
			PROVED_MS,
			READ_MS,
		),
	)
	if (!paid) throw new Error("pays the other account left nothing to send")
	const { from, to, label, change, credit } = paid
	const page = rw.appPage
	const s = await seededStack(run)
	const shown = (v: bigint) => `${formatAmount(v, s.decimals)}${s.symbol}`
	const moved = change / 2n
	expect(moved, "the change splits between a public note and the label").toBeGreaterThan(0n)
	await page.locator(`[data-testid="aztec-account"][data-address="${from}"]`).click()
	await expect(page.getByTestId("connect-panel")).toHaveAttribute("data-account", from)
	const row = page.locator(`[data-testid="label-row"][data-label="${label}"]`)
	await expect(amountOf(row)).toHaveText(shown(change), { timeout: READ_MS })
	const birth = await publicNoteFrom(rw, label, moved, s.decimals)
	await expect(amountOf(birth)).toHaveText(shown(moved))
	expect(rw.node.sentTxHashes(), "the unshield and the shield went out once each").toHaveLength(7)

	// Everything the panel's Send can take is the label's rest: the public note is no label it reads.
	const dialog = page.getByTestId("action-dialog")
	await page.getByTestId("connect-panel").getByRole("button", { name: "Send", exact: true }).click()
	await dialog.locator(`[data-testid="own-recipient"][data-address="${to}"]`).click()
	await dialog.getByRole("button", { name: "All" }).click()
	const preview = dialog.getByTestId("send-preview")
	await expect(preview).toContainText("1 approval in your wallet")
	await expect(preview.locator("[data-label]")).toHaveCount(1)
	const start = Date.now()
	await rw.driver.approveExecute(() => dialog.getByRole("button", { name: "Send", exact: true }).click())
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: PROVED_MS })
	rw.log(`send of the rest approved to sent in ${((Date.now() - start) / 1000).toFixed(1)} s`)
	const sent = rw.node.sentTxHashes()
	expect(sent, "one approval sent exactly one more transaction").toHaveLength(8)
	const tx = await rw.chain.sentTx(sent[7] ?? "")
	const sponsorship = await rw.chain.sponsorship(tx)
	expect(tx.succeeded, "the send succeeded").toBe(true)
	expect(sponsorship.written, "the SponsoredFPC paid the fee").toBe(sponsorship.before - sponsorship.fee)
	await dialog.getByRole("button", { name: "Close" }).click()
	await expect(page.getByTestId("label-row")).toHaveCount(0, { timeout: READ_MS })
	await expect(amountOf(birth), "the Send left the public note as it was").toHaveText(shown(moved))

	const publicRow = page.getByTestId("public-row")
	await birth.getByRole("button", { name: "Unshield" }).click()
	await dialog.getByRole("button", { name: "All" }).click()
	const unshielding = Date.now()
	await rw.driver.approveExecute(() => dialog.getByRole("button", { name: "Unshield", exact: true }).click())
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: PROVED_MS })
	rw.log(`public notes' unshield approved to sent in ${((Date.now() - unshielding) / 1000).toFixed(1)} s`)
	const all = rw.node.sentTxHashes()
	expect(all, "one approval sent exactly one more transaction").toHaveLength(9)
	const unshield = await rw.chain.sentTx(all[8] ?? "")
	expect(unshield.succeeded, "the public notes' unshield succeeded").toBe(true)
	await dialog.getByRole("button", { name: "Close" }).click()
	await expect(amountOf(publicRow), "the shield's value is back in the public balance").toHaveText(shown(moved), { timeout: READ_MS })
	await expect(birth).toHaveCount(0, { timeout: READ_MS })

	await page.locator(`[data-testid="aztec-account"][data-address="${to}"]`).click()
	await expect(page.getByTestId("connect-panel")).toHaveAttribute("data-account", to)
	await expect(amountOf(row)).toHaveText(shown(credit + change - moved), { timeout: DISCOVERED_MS })
	await expect(page.getByTestId("public-note-row"), "nothing of the shield reached the other account").toHaveCount(0)
	expect(rw.node.sentTxHashes(), "the wallet sent nothing after the unshield").toHaveLength(9)
	received = { account: to, label, amount: credit + change - moved }
})

// Fails if the wallet refuses the data grant or either send, cannot prove `open_request` or `pay_request`,
// or answers `getPrivateEvents` in a shape the SDK refuses, so the page never shows the code; or if the
// payment does not reach the account's list as paid and its wallet as a public note, offering Unshield alone.
test("requests", async ({ realWallet: rw, run }) => {
	test.skip(
		!process.env[LOCAL_WALLET_ENV],
		"needs a wallet that answers getPrivateEvents with decoded events, which the pinned 1.3.0 does not",
	)
	test.setTimeout(
		capOf(
			EXECUTE_APPROVAL_MS,
			PROVED_MS,
			READ_MS,
			EXECUTE_APPROVAL_MS,
			PROVED_MS,
			FIND_CODE_MS,
			EXECUTE_APPROVAL_MS,
			PROVED_MS,
			READ_MS,
		),
	)
	if (!received) throw new Error("the Send of the rest left nothing with the second account")
	const { account, label, amount } = received
	const page = rw.appPage
	const s = await seededStack(run)
	const shown = (v: bigint) => `${formatAmount(v, s.decimals)}${s.symbol}`
	const unshielded = amount / 2n
	const requested = unshielded / 2n
	expect(requested, "the unshielded part pays a request").toBeGreaterThan(0n)
	await expect(page.getByTestId("connect-panel")).toHaveAttribute("data-account", account)

	const dialog = page.getByTestId("action-dialog")
	const publicRow = page.getByTestId("public-row")
	await page.locator(`[data-testid="label-row"][data-label="${label}"]`).getByRole("button", { name: "Unshield" }).click()
	await dialog.getByLabel(/Amount/).fill(plainAmount(unshielded, s.decimals))
	await rw.driver.approveExecute(() => dialog.getByRole("button", { name: "Unshield" }).click())
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: PROVED_MS })
	await dialog.getByRole("button", { name: "Close" }).click()
	await expect(amountOf(publicRow)).toHaveText(shown(unshielded), { timeout: READ_MS })

	await page.getByTestId("connect-panel").getByRole("button", { name: "Request a payment" }).click()
	const request = page.getByRole("dialog", { name: "Request a payment" })
	const opened = Date.now()
	await rw.driver.approveExecute(() => request.getByRole("button", { name: "Create the code" }).click())
	await expect(request).toHaveAttribute("data-state", "done", { timeout: PROVED_MS })
	await expect(request.getByTestId("request-code")).toBeVisible({ timeout: FIND_CODE_MS })
	rw.log(`request approved to its code shown in ${((Date.now() - opened) / 1000).toFixed(1)} s`)
	const code = (await request.getByTestId("request-code").innerText()).trim()
	expect(code).toMatch(/^ppreq2(?::0x[0-9a-f]{64}){4}$/)
	await request.getByRole("button", { name: "Close" }).click()
	const requestRow = page.getByRole("list", { name: "Requests" }).getByTestId("request-row")
	await expect(requestRow).toHaveAttribute("data-status", "waiting", { timeout: READ_MS })

	await publicRow.getByRole("button", { name: "Pay a request" }).click()
	const pay = page.getByRole("dialog", { name: "Pay a request" })
	await pay.getByLabel("Request code").fill(code)
	await pay.getByLabel(/Amount/).fill(plainAmount(requested, s.decimals))
	const paying = Date.now()
	await rw.driver.approveExecute(() => pay.getByRole("button", { name: "Pay", exact: true }).click())
	await expect(pay).toHaveAttribute("data-state", "done", { timeout: PROVED_MS })
	rw.log(`payment approved to sent in ${((Date.now() - paying) / 1000).toFixed(1)} s`)
	const sent = rw.node.sentTxHashes()
	expect(sent, "the unshield, the opening and the payment went out once each").toHaveLength(12)
	expect((await rw.chain.sentTx(sent[11] ?? "")).succeeded, "the payment succeeded").toBe(true)
	await pay.getByRole("button", { name: "Close" }).click()
	await expect(amountOf(publicRow)).toHaveText(shown(unshielded - requested), { timeout: READ_MS })

	await expect(requestRow).toHaveAttribute("data-status", "paid", { timeout: READ_MS })
	const credited = page.getByTestId("public-note-row")
	await expect(credited).toHaveCount(1, { timeout: DISCOVERED_MS })
	await expect(amountOf(credited)).toHaveText(shown(requested))
	await expect(credited.getByRole("button"), "a paid note offers no private spend").toHaveText(["Unshield"])
	await expect(page.getByTestId("label-row"), "the payment adds no private label").toHaveCount(1)
	expect(rw.node.sentTxHashes(), "the wallet sent nothing after the payment").toHaveLength(12)
})

// On a pool user of its own, from the first account, which "claims" initialized: the cap's claims on a warm account.
// Fails if the main form cannot send `MAX_BATCH` notes under as many labels in one Ethereum transaction
// from one request to the injected Ethereum wallet, if the Aztec wallet needs more than one approval or
// one transaction to claim them all, or if any label's balance on Aztec is not its whole note.
test("bridges the most notes one bridge takes, then claims them with one approval", async ({ realWallet: rw, run }) => {
	test.setTimeout(capOf(SEED_MS, ACTION_MS, BATCH_CLAIMABLE_MS, EXECUTE_APPROVAL_MS, PROVED_MS, READ_MS))
	const page = rw.appPage
	const s = await seededStack(run)
	const unit = 10n ** BigInt(s.decimals)
	const own = await ownPoolUser(
		s,
		Array.from({ length: MAX_BATCH }, (_, i) => BigInt(i + 1) * unit),
	)
	const total = own.notes.reduce((sum, n) => sum + n.value, 0n)
	const warm = await page.getByTestId("aztec-account").first().getAttribute("data-address")
	if (!warm) throw new Error("the app lists no account")
	await page.locator(`[data-testid="aztec-account"][data-address="${warm}"]`).click()
	await expect(page.getByTestId("connect-panel")).toHaveAttribute("data-account", warm)
	await page.getByTestId("pool-panel").getByRole("button", { name: "Sign out" }).click()
	await rw.l1.setAccount(anvilKey(own.index))
	await signInToPool(page)
	const main = page.getByTestId("bridge-main")
	await expect(main.getByTestId("bridgeable")).toContainText(`Bridge at most ${plainAmount(total, s.decimals)} ${s.symbol} (`, {
		timeout: READ_MS,
	})
	await rw.l1.setAccount(anvilKey(s.stack.accounts.sender.index))
	await main.getByRole("button", { name: "Bridge to Aztec" }).click()
	const form = page.getByTestId("bridge-form")
	await form.getByLabel(/Amount to bridge/).fill(plainAmount(total, s.decimals))
	await expect(form.getByTestId("linkage")).toContainText(`These ${MAX_BATCH} notes go in one Ethereum transaction`)
	const l1Sends = rw.l1.calls("eth_sendTransaction")
	const walletSends = rw.node.sentTxHashes().length
	const start = Date.now()
	await form.getByRole("button", { name: "Bridge to Aztec" }).click()
	const screen = page.getByTestId("bridge-screen")
	await expect(screen).toHaveAttribute("data-batch", "claimable", { timeout: BATCH_CLAIMABLE_MS })
	rw.log(`${MAX_BATCH} notes proved, sent and claimable in ${((Date.now() - start) / 1000).toFixed(1)} s`)
	expect(rw.l1.calls("eth_sendTransaction") - l1Sends, "one wallet request sent every note").toBe(1)

	const executes: string[] = []
	const onPage = (p: Page) => {
		if (p.url().includes(EXECUTE_WINDOW)) executes.push(p.url())
	}
	rw.context.on("page", onPage)
	try {
		const claimed = Date.now()
		await rw.driver.approveExecute(() => screen.getByRole("button", { name: "Claim on Aztec" }).click())
		await expect(screen).toHaveAttribute("data-batch", "claimed", { timeout: PROVED_MS })
		rw.log(`${MAX_BATCH} claims approved to claimed in ${((Date.now() - claimed) / 1000).toFixed(1)} s`)
	} finally {
		rw.context.off("page", onPage)
	}
	expect(executes, "one approval window for every claim").toHaveLength(1)
	const sent = rw.node.sentTxHashes()
	expect(sent, "the wallet sent exactly one more transaction").toHaveLength(walletSends + 1)
	expect((await rw.chain.sentTx(sent.at(-1) ?? "")).succeeded, "the claim succeeded").toBe(true)

	await screen.getByRole("button", { name: "Back to balances" }).last().click()
	for (const n of own.notes) {
		const row = page.locator(`[data-testid="label-row"][data-label="${n.label}"]`)
		await expect(amountOf(row)).toHaveText(`${formatAmount(n.value, s.decimals)}${s.symbol}`, { timeout: READ_MS })
	}
	expect(rw.node.sentTxHashes(), "the wallet sent nothing after the claim").toHaveLength(walletSends + 1)
})
