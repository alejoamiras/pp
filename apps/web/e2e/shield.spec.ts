/**
 * The shield on a stack build, against the local stack, through the bot's approval, a private send from
 * one label, and one Send that pays from both labels in one transaction. Payer: anvil's dev accounts and
 * the SponsoredFPC. Estimated 110 to 140 s; measured 1.9 min alone on a 192-core host, the actors' setup
 * not counted, of which the two-label Send and the other tab's read of it take 14 s.
 */
import { createAztecNodeClient } from "@aztec-labs/aztec.js/node"
import { TxHash } from "@aztec-labs/aztec.js/tx"
import { expect, test } from "@pp/e2e-kit/fixtures/test.ts"
import type { PoolNoteView } from "@pp/pool-client"
import { formatAmount, plainAmount } from "../src/ui/format"
import { ownPoolUser, poolRootPosted, seededStack } from "./stack"
import { amountOf, bridgeAndClaim, holdNext, releaseHeld, stepLog, submitted, walletCalls, watchPage } from "./support"

test.use({ family: "shield", cells: 2, spares: 0 })
test.skip(({ run }) => run.mode !== "stack", "the sandbox build shields in the fixture world, which the unit suite covers")

/**
 * The claim's waits are the unshield spec's. `approved` is the stack births case's bound: the bot ticks
 * on each Aztec block and at least every 30 s. Measured alone on a 192-core host: the shield 14 s, its
 * approval read on the page 13 s, the transfer 10 s; the shield to the other account 19 s beside another stack.
 */
const WAIT = { claimable: 60_000, claimed: 90_000, active: 30_000, sent: 60_000, read: 30_000, approved: 180_000 }
const step = stepLog("shield-spec")

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

// Fails if the wallet's execution refuses the stage's grant or the shield's payload, if the bot never
// approves the birth or the page's refetch does not show it without a reload, or if the token refuses
// the birth-tree path the page's worker read in a checked private transfer, or if the other account's
// tab does not read that transfer's note through the wallet, or if a shield to that account adds a row
// to this tab or never reaches that one. Then fails if the two-label Send goes out as anything but one
// `transfer_private_pair` call, if the wallet refuses that transaction behind the sponsored payment,
// through the grant, or
// if the other tab does not read both labels' notes. The unit suite fakes
// every one; the test wallet does not prove, so real proving is the real-wallet tier's.
test("shields part of the public balance into a new label that turns Enabled once approved, sends from the label privately to the other account, pays both labels to it in one Send, shields to it, and that tab shows them all", async ({
	page,
	run,
	actor,
	pool,
	l1,
}) => {
	test.setTimeout(420_000)
	const watch = await watchPage(page)
	const s = await seededStack(run)
	// The stack seeds two notes of 100 base units, and the other specs bridge 70% of the first approved
	// note at a time: after the three bridges ahead of this file the largest still holds 30 or more, and
	// halving its 70% three times needs 12.
	const note = (await s.pool.notes())
		.filter((n) => n.status === "approved" && n.value > 0n)
		.reduce<PoolNoteView | undefined>((best, n) => (best && best.value >= n.value ? best : n), undefined)
	if (!note) throw new Error("the stack holds no approved note with value left")
	// Every amount here is below 100 base units, so it has at most two significant digits, which the page
	// prints in full: each balance it shows is the exact amount.
	const shown = (v: bigint) => new RegExp(`^${literal(formatAmount(v, s.decimals))}\\s*${literal(s.symbol)}$`)
	const amount = (note.value * 7n) / 10n
	const unshielded = amount / 2n
	const shielded = unshielded / 2n
	const sent = shielded / 2n
	const gift = sent
	expect(sent, "the note splits in half three times").toBeGreaterThan(0n)
	const other = pool.take()
	const wallet = { profile: "plain", origin: run.testWalletOrigins.plain, account: actor.address } as const
	const { frame, row } = await bridgeAndClaim(page, { s, note, amount, wallet, l1, step, wait: WAIT })
	// The page acts as the first account the grant lists; the other one receives.
	const actors = [actor.address, other.address].map((a) => a.toLowerCase())
	const sender = await page.getByTestId("aztec-account").first().getAttribute("data-address")
	expect(actors, "the page acts as one of the file's two accounts").toContain(sender)
	const recipient = actors.find((a) => a !== sender)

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

	await publicRow.getByRole("button", { name: "Shield", exact: true }).click()
	await dialog.getByLabel(/Amount/).fill(plainAmount(shielded, s.decimals))
	step("start")
	await dialog.getByRole("button", { name: "Shield", exact: true }).click()
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: WAIT.sent })
	step("shield sent")
	await dialog.getByRole("button", { name: "Close" }).click()
	const birth = page.locator(`[data-testid="label-row"]:not([data-label="${note.label}"])`)
	await expect(birth).toHaveCount(1, { timeout: WAIT.read })
	await expect(amountOf(birth)).toHaveText(shown(shielded))

	// The bot may approve before the page's first read, so a correct build can skip "Not enabled yet".
	const seen = new Set<string | null>()
	await expect
		.poll(
			async () => {
				const state = await birth.getAttribute("data-state")
				seen.add(state)
				return state
			},
			{ timeout: WAIT.approved, intervals: [250] },
		)
		.toBe("ACTIVE")
	await expect(birth).toContainText("Enabled")
	step(`birth enabled, states seen: ${[...seen].join(" → ")}`)
	// Read now: once the two-label Send empties both labels, no row on this tab names it.
	const born = await birth.getAttribute("data-label")

	await birth.getByRole("button", { name: "Send from this label" }).click()
	// The grant shares both of the file's accounts, so the other one is a one-tap recipient.
	await dialog.locator(`[data-testid="own-recipient"][data-address="${recipient}"]`).click()
	await expect(dialog.getByLabel("Recipient on Aztec")).toHaveValue(recipient ?? "")
	await dialog.getByLabel(/Amount/).fill(plainAmount(sent, s.decimals))
	// The wallet holds the send past its handoff while two pool deposits move the allow list. The first post
	// keeps the root the page's path was read from as its prior and the second retires it, so the proof fails
	// the label check before anything exists to broadcast; the page then reads a fresh path and sends once more.
	const asked = await walletCalls(frame, "sendTx")
	const handed = (await submitted(frame)).length
	await holdNext(frame, "sendTx")
	step("start")
	await dialog.getByRole("button", { name: "Send", exact: true }).click()
	await expect.poll(() => walletCalls(frame, "sendTx"), { timeout: WAIT.sent }).toBe(asked + 1)
	// The stack's bot posts each list change on the next block, and the page retries a checked send once,
	// so no other post may land under this send: the only birth so far is Enabled, and the shield to the
	// other account comes after both sends. Each deposit waits until the record carries the pool's root with
	// its approval in it; a post landing later would move the list under the second try too.
	for (let deposit = 0; deposit < 2; deposit++) {
		await ownPoolUser(s, [10n ** BigInt(s.decimals)])
		await expect.poll(() => poolRootPosted(s), { timeout: WAIT.approved, intervals: [500] }).toBe(true)
	}
	step("allow list moved twice under the held send")
	expect(await releaseHeld(frame)).toBe(1)
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: WAIT.sent })
	expect(await walletCalls(frame, "sendTx"), "the send failed its label check once, then went out on a fresh path").toBe(asked + 2)
	expect((await submitted(frame)).length, "only the second reached the node").toBe(handed + 1)
	step("transfer sent")

	await dialog.getByRole("button", { name: "Close" }).click()
	await expect(amountOf(publicRow)).toHaveText(shown(unshielded - shielded), { timeout: WAIT.read })
	await expect(amountOf(birth)).toHaveText(shown(shielded - sent), { timeout: WAIT.read })
	await expect(amountOf(row)).toHaveText(shown(amount - unshielded), { timeout: WAIT.read })
	step("balances read")

	// Everything both labels hold is more than either holds, so the plan takes both, in one transaction.
	await page.getByTestId("connect-panel").getByRole("button", { name: "Send", exact: true }).click()
	await dialog.locator(`[data-testid="own-recipient"][data-address="${recipient}"]`).click()
	await dialog.getByRole("button", { name: "All" }).click()
	const preview = dialog.getByTestId("send-preview")
	await expect(preview).toContainText("1 approval in your wallet")
	await expect(preview.locator("[data-label]")).toHaveCount(2)
	// The wallet parks the send only if its payload names the pair; both labels hold few notes, so it must.
	const pairAsked = await walletCalls(frame, "sendTx")
	await holdNext(frame, "sendTx", "transfer_private_pair")
	step("start")
	await dialog.getByRole("button", { name: "Send", exact: true }).click()
	await expect.poll(() => walletCalls(frame, "sendTx"), { timeout: WAIT.sent }).toBe(pairAsked + 1)
	expect(await releaseHeld(frame), "the send went out as one transfer_private_pair").toBe(1)
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: WAIT.sent })
	step("two-label send sent")
	await dialog.getByRole("button", { name: "Close" }).click()
	await expect(page.getByTestId("label-row")).toHaveCount(0, { timeout: WAIT.read })

	await publicRow.getByRole("button", { name: "Shield", exact: true }).click()
	await dialog.locator(`[data-testid="own-recipient"][data-address="${recipient}"]`).click()
	await expect(dialog.getByLabel("To on Aztec")).toHaveValue(recipient ?? "")
	await expect(dialog.getByText("This payment can be linked to this account")).toBeVisible()
	await dialog.getByLabel(/Amount/).fill(plainAmount(gift, s.decimals))
	step("start")
	await dialog.getByRole("button", { name: "Shield", exact: true }).click()
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: WAIT.sent })
	step("shield to the other account sent")
	await dialog.getByRole("button", { name: "Close" }).click()
	await expect(amountOf(publicRow)).toHaveText(shown(unshielded - shielded - gift), { timeout: WAIT.read })
	await expect(page.getByTestId("label-row")).toHaveCount(0)

	const txs = await submitted(frame)
	expect(txs, "the claim, the unshield, both shields and both transfers, each once: a failed label check reaches no node").toHaveLength(6)
	expect(new Set(txs.map((tx) => tx.hash)).size, "six distinct transactions").toBe(6)
	const node = createAztecNodeClient(s.manifest.aztecNode)
	for (const tx of txs) expect((await node.getTxReceipt(TxHash.fromString(tx.hash))).hasExecutionSucceeded(), tx.hash).toBe(true)

	// The recipient's tab reads its own notes through the wallet: each label arrives under its own row.
	await page.locator(`[data-testid="aztec-account"][data-address="${recipient}"]`).click()
	await expect(page.getByTestId("connect-panel")).toHaveAttribute("data-account", recipient ?? "")
	const arrived = page.locator(`[data-testid="label-row"][data-label="${born}"]`)
	await expect(amountOf(arrived)).toHaveText(shown(shielded), { timeout: WAIT.read })
	const bridged = page.locator(`[data-testid="label-row"][data-label="${note.label}"]`)
	await expect(amountOf(bridged)).toHaveText(shown(amount - unshielded), { timeout: WAIT.read })
	const given = page.locator(`[data-testid="label-row"]:not([data-label="${born}"]):not([data-label="${note.label}"])`)
	await expect(amountOf(given)).toHaveText(shown(gift), { timeout: WAIT.read })
	step("arrivals read on the recipient's tab")
	await watch.clean()
})
