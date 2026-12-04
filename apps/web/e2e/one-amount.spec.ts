/**
 * One amount across labels on a stack build, against the local stack: an own pool user's three notes,
 * bridged in one Ethereum transaction and claimed in one Aztec transaction, put three Enabled labels on
 * a fresh Aztec account; the panel's Unshield takes one amount from two of them in one approval, as one
 * `unshield_pair`, then its Withdraw to Ethereum takes the rest from all three in one approval, as one
 * `exit_private_pair` and one `exit_private`: two tickets to a fresh payee that Exits lists and Collect
 * all pays in one Multicall3 transaction. Payer: anvil's dev accounts and
 * the SponsoredFPC. Estimated 2 to 3 min; measured 2.1 min alone and 2.3 min inside the suite on a
 * 192-core host under a load of about 200, the actor's setup not counted. The collect added 1.2 s
 * (1.9 min alone), since both tickets were ready by the time Exits listed them.
 */
import { createAztecNodeClient } from "@aztec-labs/aztec.js/node"
import { TxHash } from "@aztec-labs/aztec.js/tx"
import { anvilKey } from "@pp/bridge-core/sandbox"
import { expect, test } from "@pp/e2e-kit/fixtures/test.ts"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { formatAmount, labelHex, plainAmount } from "../src/ui/format"
import { ownPoolUser, seededStack } from "./stack"
import {
	amountOf,
	assetBalance,
	connectWallet,
	exitRow,
	expectNoAccountInPublic,
	holdNext,
	releaseHeld,
	signInToPool,
	stackClient,
	stepLog,
	submitted,
	walletCalls,
	watchPage,
} from "./support"

test.use({ family: "one-amount", cells: 1, spares: 0 })
test.skip(({ run }) => run.mode !== "stack", "the sandbox build spends in the fixture world, which the unit suite covers")

/** The batch's waits are the bridge spec's; the label's check and each send are the unshield spec's; the tickets' are the withdraw spec's. */
const WAIT = {
	batch: 90_000,
	claimable: 60_000,
	claimed: 90_000,
	active: 30_000,
	sent: 60_000,
	read: 30_000,
	ready: 180_000,
	settled: 30_000,
}
const step = stepLog("one-amount-spec")

// Fails if the unshield goes out as anything but one unshield_pair call; if the wallet refuses that
// transaction, or one of an exit_private_pair and an exit_private call, behind the sponsored payment and
// through the grant; if the token refuses any
// label's checked path in one transaction; if the exit's transaction publishes any public log but the
// hub's two tickets, a pair's total and a lone label's, or
// names the account in one; if Exits does not list both tickets from the chain; or if Collect all through
// the browser wallet does not leave both read back as collected and the payee holding exactly the
// withdrawal. The unit suite fakes the wallet, the token and the chain; the bridge stack suite's batch,
// which checks the gas limit sent, skips the page and the wallet.
test("unshields one amount from two labels in one approval, then withdraws the rest from three labels in one approval as two tickets that Exits lists and collects in one transaction", async ({
	page,
	run,
	actor,
	l1,
}) => {
	test.setTimeout(600_000)
	const watch = await watchPage(page)
	const s = await seededStack(run)
	const unit = 10n ** BigInt(s.decimals)
	const own = await ownPoolUser(s, [4n * unit, 3n * unit, 3n * unit])
	const total = own.notes.reduce((sum, n) => sum + n.value, 0n)
	const wallet = { profile: "plain", origin: run.testWalletOrigins.plain, account: actor.address } as const
	const screen = page.getByTestId("bridge-screen")
	const shown = (v: bigint) => `${formatAmount(v, s.decimals)}${s.symbol}`
	step("seeded")

	await page.goto("/")
	await l1.setAccount(anvilKey(own.index))
	await signInToPool(page)
	const frame = await connectWallet(page, wallet)
	await l1.setAccount(anvilKey(s.stack.accounts.sender.index))
	const main = page.getByTestId("bridge-main")
	await expect(main.getByTestId("bridgeable")).toContainText(`Bridge at most ${plainAmount(total, s.decimals)} ${s.symbol} (`, {
		timeout: 60_000,
	})
	await main.getByRole("button", { name: "Bridge to Aztec" }).click()
	await page
		.getByTestId("bridge-form")
		.getByLabel(/Amount to bridge/)
		.fill(plainAmount(total, s.decimals))
	step("start")
	await page.getByTestId("bridge-form").getByRole("button", { name: "Bridge to Aztec" }).click()
	await expect(screen).toHaveAttribute("data-batch", "claimable", { timeout: WAIT.batch })
	step("claimable")
	await screen.getByRole("button", { name: "Claim on Aztec" }).click()
	await expect(screen).toHaveAttribute("data-batch", "claimed", { timeout: WAIT.claimed })
	step("claimed")
	await screen.getByRole("button", { name: "Back to balances" }).last().click()
	const rowOf = (label: bigint) => page.locator(`[data-testid="label-row"][data-label="${label}"]`)
	for (const n of own.notes) await expect(rowOf(n.label)).toHaveAttribute("data-state", "ACTIVE", { timeout: WAIT.active })
	step("labels active")

	// The fewest labels whose room (each keeps a drawn 1% to 5%) covers 5, in even shares: 2.5 from the 4 and 2.5 from
	// the 3 that drew the smaller margin, which only the preview tells; then all that is left, the other 3, the 4's 1.5
	// and that 3's 0.5, in that order, the first two as one pair.
	const four = own.notes.find((n) => n.value === 4n * unit)
	const threes = own.notes.filter((n) => n.value === 3n * unit)
	if (!four || threes.length !== 2) throw new Error("the own pool user holds fewer than three notes")
	const dialog = page.getByTestId("action-dialog")
	const actions = page.getByTestId("labels-actions")
	const preview = dialog.getByTestId("send-preview")

	await actions.getByRole("button", { name: "Unshield" }).click()
	await dialog.getByLabel(/Amount/).fill(plainAmount(5n * unit, s.decimals))
	await expect(preview).toContainText("1 approval in your wallet")
	await expect(preview.locator("[data-label]")).toHaveCount(2)
	const paying = await preview.locator("[data-label]").evaluateAll((chips) => chips.map((c) => c.getAttribute("data-label")))
	const [first, second] = [...threes].sort(
		(a, b) => Number(paying.includes(labelHex(b.label))) - Number(paying.includes(labelHex(a.label))),
	)
	if (!first || !second || !paying.includes(labelHex(four.label)) || !paying.includes(labelHex(first.label)))
		throw new Error(`the unshield's preview names ${paying.join(", ")}, not the 4 and one 3`)
	// The wallet parks the send only if its payload names the pair, so one release is the pair's one credit.
	const asked = await walletCalls(frame, "sendTx")
	await holdNext(frame, "sendTx", "unshield_pair")
	step("start")
	await dialog.getByRole("button", { name: "Unshield", exact: true }).click()
	await expect.poll(() => walletCalls(frame, "sendTx"), { timeout: WAIT.sent }).toBe(asked + 1)
	expect(await releaseHeld(frame), "the unshield went out as one unshield_pair").toBe(1)
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: WAIT.sent })
	step("unshield sent")
	await dialog.getByRole("button", { name: "Close" }).click()
	await expect(amountOf(page.getByTestId("public-row"))).toHaveText(shown(5n * unit), { timeout: WAIT.read })
	await expect(amountOf(rowOf(four.label))).toHaveText(shown((3n * unit) / 2n), { timeout: WAIT.read })
	await expect(amountOf(rowOf(first.label))).toHaveText(shown(unit / 2n), { timeout: WAIT.read })
	step("unshield read")

	const payee = privateKeyToAccount(generatePrivateKey()).address
	await actions.getByRole("button", { name: "Withdraw to Ethereum" }).click()
	await dialog.getByLabel(/Amount/).fill(plainAmount(5n * unit, s.decimals))
	await dialog.getByLabel("Payee on Ethereum").fill(payee)
	await dialog.getByRole("button", { name: "Review" }).click()
	const review = dialog.getByTestId("exit-review")
	await expect(review).toContainText("2, for 3 labels")
	await expect(review.getByTestId("send-preview")).toContainText("1 approval in your wallet")
	step("start")
	await review.getByRole("button", { name: "Withdraw to Ethereum" }).click()
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: WAIT.sent })
	step("withdrawal sent")

	const sent = await submitted(frame)
	expect(sent, "the claim, the unshield and the withdrawal, each once").toHaveLength(3)
	const node = createAztecNodeClient(s.manifest.aztecNode)
	for (const tx of sent.slice(1))
		expect((await node.getTxReceipt(TxHash.fromString(tx.hash))).hasExecutionSucceeded(), tx.hash).toBe(true)
	const hash = sent[2]?.hash ?? ""
	await expectNoAccountInPublic(node, hash, s.manifest.bridge.hub, actor.address, 2)
	const tickets = await stackClient(s).exitTickets({ payee })
	expect(
		tickets.map((t) => [t.l2TxHash.toLowerCase(), t.messageIndexInTx, t.amount]).sort((a, b) => Number(a[1]) - Number(b[1])),
		"the pair's total, then the lone label's, both from the withdrawal",
	).toEqual([
		[hash.toLowerCase(), 0, (9n * unit) / 2n],
		[hash.toLowerCase(), 1, unit / 2n],
	])

	await dialog.getByRole("button", { name: "Close" }).click()
	for (const n of [four, first, second]) await expect(rowOf(n.label)).toHaveCount(0, { timeout: WAIT.read })
	await page.getByRole("button", { name: "Exits" }).click()
	for (const t of tickets) await expect(exitRow(page, s, t)).toBeVisible({ timeout: WAIT.read })
	step("both tickets listed")

	for (const t of tickets) await expect(exitRow(page, s, t)).toHaveAttribute("data-status", "ready", { timeout: WAIT.ready })
	step("both tickets ready")
	await page.getByTestId("collect-all").click()
	const all = page.getByTestId("collect-all-review")
	await expect(all.getByTestId("collect-all-ticket")).toHaveCount(2)
	await all.getByRole("button", { name: "Collect all 2" }).click()
	await expect(all).toContainText("All 2 exits are collected", { timeout: WAIT.settled })
	await expect(all.locator('[data-testid="collect-all-ticket"][data-state="collected"]')).toHaveCount(2)
	for (const t of tickets) await expect(exitRow(page, s, t)).toHaveAttribute("data-status", "settled", { timeout: WAIT.read })
	step("collected together")
	expect(await assetBalance(s, payee), "the payee holds exactly the withdrawal").toBe(5n * unit)
	await watch.clean()
})
