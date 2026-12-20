/**
 * A payment request on a stack build, against the local stack, between the wallet's two accounts: one opens
 * a request and reads its code back through the wallet, the other pays it from its public balance, and the
 * first sees the request paid and the paid note among its public notes, offering Unshield alone, which moves
 * it to its public balance. Payer: anvil's dev accounts and the SponsoredFPC. Estimated 100 to 150 s, the
 * actors' setup not counted.
 */
import { createAztecNodeClient } from "@aztec-labs/aztec.js/node"
import { TxHash } from "@aztec-labs/aztec.js/tx"
import { expect, test } from "@pp/e2e-kit/fixtures/test.ts"
import type { PoolNoteView } from "@pp/pool-client"
import { messageOf } from "../src/data/errors"
import { CODE_PRIVACY, FIND_CODE_MS, PAYMENT_PUBLIC } from "../src/features/actions/RequestDialogs"
import { formatAmount, plainAmount } from "../src/ui/format"
import { seededStack } from "./stack"
import { amountOf, bridgeAndClaim, stepLog, submitted, walletCalls, watchPage } from "./support"

test.use({ family: "request", cells: 2, spares: 0 })
test.skip(({ run }) => run.mode !== "stack", "the sandbox build pays requests in the fixture world, which the unit suite covers")

/** The claim's waits are the shield spec's. */
const WAIT = { claimable: 60_000, claimed: 90_000, active: 30_000, sent: 60_000, read: 30_000 }
const step = stepLog("request-spec")

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

// Fails if the wallet refuses the stage's data grant or either send, if the page cannot read the new code
// back through the wallet's private events and match it to its opening, if the code another account pastes
// does not pay that request from its public balance, if the recipient's list does not read the payment and
// its exact amount from the node, if a second payment of the paid code is not refused as paid before anything
// is sent, if the recipient's wallet never finds the completed note among its public notes, if that note
// shows as a private label or offers any action but Unshield, or if its unshield does not reach the public
// balance. The unit suite fakes the wallet and the node, and the token's network suite drives no page or grant.
test("one account requests a payment, the other pays the code from its public balance, and the first sees it paid among its public notes and unshields it to its public balance", async ({
	page,
	run,
	actor,
	pool,
	l1,
}) => {
	test.setTimeout(420_000)
	const watch = await watchPage(page)
	const s = await seededStack(run)
	// A small bridge from the largest approved note, so the other files' halvings keep their margins.
	const note = (await s.pool.notes())
		.filter((n) => n.status === "approved" && n.value > 0n)
		.reduce<PoolNoteView | undefined>((best, n) => (best && best.value >= n.value ? best : n), undefined)
	const amount = 8n
	if (!note || note.value < amount) throw new Error(`the stack holds no approved note of ${amount} or more`)
	const unshielded = 6n
	const paid = 3n
	const shown = (v: bigint) => new RegExp(`^${literal(formatAmount(v, s.decimals))}\\s*${literal(s.symbol)}$`)
	const other = pool.take()
	const wallet = { profile: "plain", origin: run.testWalletOrigins.plain, account: actor.address } as const
	const { frame, row } = await bridgeAndClaim(page, { s, note, amount, wallet, l1, step, wait: WAIT })
	// The page acts as the first account the grant lists, which holds the claim and pays; the other requests.
	const actors = [actor.address, other.address].map((a) => a.toLowerCase())
	const payer = await page.getByTestId("aztec-account").first().getAttribute("data-address")
	expect(actors, "the page acts as one of the file's two accounts").toContain(payer)
	const recipient = actors.find((a) => a !== payer) ?? ""
	const switchTo = async (account: string) => {
		await page.locator(`[data-testid="aztec-account"][data-address="${account}"]`).click()
		await expect(page.getByTestId("connect-panel")).toHaveAttribute("data-account", account)
	}

	const dialog = page.getByTestId("action-dialog")
	const publicRow = page.getByTestId("public-row")
	await expect(row).toHaveAttribute("data-state", "ACTIVE", { timeout: WAIT.active })
	await row.getByRole("button", { name: "Unshield" }).click()
	await dialog.getByLabel(/Amount/).fill(plainAmount(unshielded, s.decimals))
	step("start")
	await dialog.getByRole("button", { name: "Unshield" }).click()
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: WAIT.sent })
	step("unshield sent")
	await dialog.getByRole("button", { name: "Close" }).click()
	await expect(amountOf(publicRow)).toHaveText(shown(unshielded), { timeout: WAIT.read })

	// The page's own reads of the token's payment logs: a status poll, or a payment's history scan.
	const token = s.manifest.bridge.token.toLowerCase().slice(2)
	let logReads = 0
	page.on("request", (request) => {
		let own = false
		try {
			own = request.frame() === page.mainFrame()
		} catch {}
		const body = request.postData()?.toLowerCase() ?? ""
		if (own && body.includes("getpubliclogsbytags") && body.includes(token)) logReads++
	})

	await switchTo(recipient)
	const requests = page.getByRole("list", { name: "Requests" })
	await expect(page.getByText("No payment requests yet")).toBeVisible({ timeout: WAIT.read })
	await page.getByTestId("connect-panel").getByRole("button", { name: "Request a payment" }).click()
	const request = page.getByRole("dialog", { name: "Request a payment" })
	step("start")
	await request.getByRole("button", { name: "Create the code" }).click()
	await expect(request).toHaveAttribute("data-state", "done", { timeout: WAIT.sent })
	step("request opened")
	// The code shows once the wallet lists the opening's event, which the dialog polls for.
	await expect(request.getByTestId("request-code")).toBeVisible({ timeout: FIND_CODE_MS })
	await expect(request.getByText(CODE_PRIVACY)).toBeVisible()
	const code = (await request.getByTestId("request-code").innerText()).trim()
	step("code read back through the wallet")
	expect(code).toMatch(new RegExp(`^ppreq2:${literal(s.manifest.bridge.token.toLowerCase())}(?::0x[0-9a-f]{64}){3}$`))
	await request.getByRole("button", { name: "Close" }).click()
	const requestRow = requests.getByTestId("request-row")
	await expect(requestRow).toHaveCount(1, { timeout: WAIT.read })
	await expect(requestRow).toHaveAttribute("data-status", "waiting", { timeout: WAIT.read })
	await expect(requestRow).toContainText("Waiting for payment")
	expect(logReads, "the row's status was read from the page, where the second payment's reads are counted").toBeGreaterThan(0)
	await expect(page.getByTestId("label-row"), "an open request holds no note yet").toHaveCount(0)
	await expect(page.getByTestId("public-note-row"), "nor any public note").toHaveCount(0)

	await switchTo(payer ?? "")
	await publicRow.getByRole("button", { name: "Pay a request" }).click()
	const pay = page.getByRole("dialog", { name: "Pay a request" })
	await expect(pay.getByText(PAYMENT_PUBLIC)).toBeVisible()
	await pay.getByLabel("Request code").fill(code)
	await pay.getByLabel(/Amount/).fill(plainAmount(paid, s.decimals))
	step("start")
	await pay.getByRole("button", { name: "Pay", exact: true }).click()
	await expect(pay).toHaveAttribute("data-state", "done", { timeout: WAIT.sent })
	step("request paid")
	await pay.getByRole("button", { name: "Close" }).click()
	await expect(amountOf(publicRow)).toHaveText(shown(unshielded - paid), { timeout: WAIT.read })
	// Long after the switch's own read settled, so the list the payer cached before the opening cannot pass for it.
	await expect(page.getByText("No payment requests yet"), "the payer lists none of the recipient's requests").toBeVisible()

	// Paying the paid code again: the dry run refuses it as already paid, before the wallet is asked to send.
	await publicRow.getByRole("button", { name: "Pay a request" }).click()
	await pay.getByLabel("Request code").fill(code)
	await pay.getByLabel(/Amount/).fill(plainAmount(1n, s.decimals))
	const before = { reads: logReads, sends: await walletCalls(frame, "sendTx") }
	step("start")
	await pay.getByRole("button", { name: "Pay", exact: true }).click()
	await expect(pay.getByText(messageOf("REQUEST_PAID"))).toBeVisible({ timeout: WAIT.sent })
	step("second payment refused as paid")
	expect(
		{ reads: logReads, sends: await walletCalls(frame, "sendTx") },
		"refused by the dry run itself: no history scan ran, and the wallet was never asked to send",
	).toEqual(before)
	await pay.getByRole("button", { name: "Cancel" }).click()
	await expect(amountOf(publicRow), "the refused payment moved nothing").toHaveText(shown(unshielded - paid))

	const txs = await submitted(frame)
	expect(txs, "the claim, the unshield, the opening and the payment, each once; the refused payment sent nothing").toHaveLength(4)
	const node = createAztecNodeClient(s.manifest.aztecNode)
	for (const tx of txs) expect((await node.getTxReceipt(TxHash.fromString(tx.hash))).hasExecutionSucceeded(), tx.hash).toBe(true)

	await switchTo(recipient)
	await expect(requestRow).toHaveAttribute("data-status", "paid", { timeout: WAIT.read })
	await expect(requestRow).toContainText("Paid")
	await expect(amountOf(requestRow), "the exact amount the payment logged").toHaveText(
		new RegExp(`^${literal(plainAmount(paid, s.decimals))}\\s*${literal(s.symbol)}$`),
	)
	const born = page.getByTestId("public-note-row")
	await expect(born).toHaveCount(1, { timeout: WAIT.read })
	await expect(amountOf(born)).toHaveText(shown(paid))
	await expect(born.getByRole("button"), "a paid note offers no private spend").toHaveText(["Unshield"])
	await expect(page.getByTestId("label-row"), "the payment adds no private label").toHaveCount(0)
	step("payment read on the recipient's tab")

	await born.getByRole("button", { name: "Unshield" }).click()
	await dialog.getByRole("button", { name: "All" }).click()
	step("start")
	await dialog.getByRole("button", { name: "Unshield", exact: true }).click()
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: WAIT.sent })
	step("paid note unshielded")
	await dialog.getByRole("button", { name: "Close" }).click()
	await expect(amountOf(publicRow), "the recipient's public balance holds the payment").toHaveText(shown(paid), { timeout: WAIT.read })
	await expect(born).toHaveCount(0, { timeout: WAIT.read })
	const all = await submitted(frame)
	expect(all, "the recipient's unshield went out once more").toHaveLength(5)
	expect((await node.getTxReceipt(TxHash.fromString(all[4]?.hash ?? ""))).hasExecutionSucceeded(), "the unshield succeeded").toBe(true)
	await watch.clean()
})
