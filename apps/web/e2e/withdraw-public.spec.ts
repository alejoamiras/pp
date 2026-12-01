/**
 * The public row's withdrawal on a stack build, against the local stack: a bridge sent from the build's
 * demo sender and claimed through the test wallet puts one note under the pool note's label on a fresh
 * Aztec account, and the page unshields half of it into the public balance. The public row's dialog
 * refuses one base unit more than that balance, then withdraws all of it to a fresh payee through the
 * hub's public exit in the same wallet; the page lists the ticket from the chain and collects it from
 * the injected wallet's separate sender. Payer: anvil's dev accounts and the SponsoredFPC. Estimated
 * 60–120 s, measured 55 s alone on a 192-core host, the actor's setup not counted.
 */
import { createAztecNodeClient } from "@aztec-labs/aztec.js/node"
import { TxHash } from "@aztec-labs/aztec.js/tx"
import { anvilKey } from "@pp/bridge-core/sandbox"
import { expect, test } from "@pp/e2e-kit/fixtures/test.ts"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { formatAmount, plainAmount } from "../src/ui/format"
import { approvedNote, seededStack } from "./stack"
import { amountOf, assetBalance, bridgeAndClaim, exitRow, stackClient, stepLog, submitted, watchPage } from "./support"

test.use({ family: "withdraw-public", cells: 1, spares: 0 })
test.skip(({ run }) => run.mode !== "stack", "the sandbox build withdraws in the fixture world, which the unit suite covers")

/** The private withdrawal spec's waits: the same bridge, claim, send, ticket and collect. */
const WAIT = { claimable: 60_000, claimed: 90_000, active: 30_000, sent: 60_000, read: 30_000, ready: 180_000, settled: 30_000 }
const step = stepLog("withdraw-public-spec")

// Fails if the public row's dialog does not cap the amount at the public balance the page read through
// the wallet's grant, if the page's public exit (the sponsor, then the hub's exit_public, checked against
// the payload bridge-core built and against the public balance read again) does not go through the
// wallet SDK and the test wallet, if it is not the public balance that pays it, or if its ticket does not
// settle on the real portal through Exits. The unit suite checks each against fakes only.
test("withdraws the whole public balance, refused one unit more, to a fresh payee through the public exit and collects it on Ethereum", async ({
	page,
	run,
	actor,
	l1,
}) => {
	test.setTimeout(420_000)
	const watch = await watchPage(page)
	const s = await seededStack(run)
	const note = await approvedNote(s.pool)
	const amount = (note.value * 7n) / 10n
	const unshielded = amount / 2n
	expect(unshielded, "the bridged amount leaves a public balance").toBeGreaterThan(0n)
	const shown = (v: bigint) => `${formatAmount(v, s.decimals, 2)}${s.symbol}`
	const payee = privateKeyToAccount(generatePrivateKey()).address
	const wallet = { profile: "plain", origin: run.testWalletOrigins.plain, account: actor.address } as const
	const { frame, row } = await bridgeAndClaim(page, { s, note, amount, wallet, l1, step, wait: WAIT })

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
	step("public balance read")

	await publicRow.getByRole("button", { name: "Withdraw to Ethereum" }).click()
	await expect(dialog).toContainText("Leaves your public balance to Ethereum. It carries no label, so none is shown there.")
	await dialog.getByLabel("Payee on Ethereum").fill(payee)
	const field = dialog.getByLabel(/Amount/)
	await field.fill(plainAmount(unshielded + 1n, s.decimals))
	await expect(dialog).toContainText(`Enter an amount above zero and at most ${plainAmount(unshielded, s.decimals)} ${s.symbol}.`)
	await expect(dialog.getByRole("button", { name: "Enter a valid amount" })).toBeDisabled()
	await dialog.getByRole("button", { name: "All", exact: true }).click()
	await expect(field).toHaveValue(plainAmount(unshielded, s.decimals))
	await dialog.getByRole("button", { name: "Review" }).click()
	const review = dialog.getByTestId("exit-review")
	await expect(review).toContainText(payee)
	await expect(review).toContainText(`${plainAmount(unshielded, s.decimals)} ${s.symbol}`)
	// The public balance carries no label, so the review shows no label chip.
	await expect(review.locator("[data-label]")).toHaveCount(0)
	await expect(review.getByTestId("exit-public")).toHaveText("Public: your Aztec account, the payee and the amount.")
	step("start")
	await review.getByRole("button", { name: "Withdraw to Ethereum" }).click()
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: WAIT.sent })
	await expect(dialog).toContainText("Collect it on Ethereum from Exits once its epoch is proven.")
	step("withdrawal sent")
	const sent = await submitted(frame)
	expect(sent, "the claim, the unshield and the withdrawal, each once").toHaveLength(3)
	const hash = sent[2]?.hash ?? ""
	const receipt = await createAztecNodeClient(s.manifest.aztecNode).getTxReceipt(TxHash.fromString(hash))
	expect(receipt.hasExecutionSucceeded(), "the exit's public burn ran").toBe(true)

	const client = stackClient(s)
	const [ticket, ...none] = await client.exitTickets({ payee })
	expect(none, "one ticket to the payee").toEqual([])
	expect(ticket).toMatchObject({ kind: "public", payee, amount: unshielded })
	if (!ticket) throw new Error("no ticket")
	expect(ticket.l2TxHash.toLowerCase(), "the ticket is the withdrawal's").toBe(hash.toLowerCase())

	await dialog.getByRole("button", { name: "Close" }).click()
	// The public balance paid, not the label: one reads empty, the other keeps what the unshield left.
	await expect(amountOf(publicRow)).toHaveText(shown(0n), { timeout: WAIT.read })
	await expect(publicRow).toContainText("Your public balance is empty.")
	await expect(amountOf(row)).toHaveText(shown(amount - unshielded), { timeout: WAIT.read })
	step("balances read")

	await page.getByRole("button", { name: "Exits" }).click()
	const exit = exitRow(page, s, ticket)
	await expect(exit).toContainText("Withdraw to Ethereum")
	await expect(exit.locator("[data-label]")).toHaveCount(0)
	await expect(exit).toHaveAttribute("data-status", "ready", { timeout: WAIT.ready })
	await expect(exit).toContainText("Ready to collect")
	step("ticket ready")
	await l1.setAccount(anvilKey(s.stack.accounts.sender.index))
	await exit.getByRole("button", { name: "Collect on Ethereum" }).click()
	const collect = page.getByTestId("collect-review")
	await expect(collect).toContainText(payee)
	await collect.getByRole("button", { name: "Collect", exact: true }).click()
	await expect(exit).toHaveAttribute("data-status", "settled", { timeout: WAIT.settled })
	await expect(exit).toContainText("Collected")
	step("collected")

	expect(await client.exitStatus(ticket)).toBe("settled")
	expect(await assetBalance(s, payee), "the payee holds exactly the public balance").toBe(unshielded)
	await watch.clean()
})
