/**
 * The shield on a stack build, against the local stack: a shield's note lands among the public notes, which
 * offer Unshield alone, never as a private label; a checked private send from the bridged label while the
 * allow list moves under it; one Send of the rest; the public note's unshield back to the public balance;
 * and a shield to the other account, which that tab reads among its public notes. Payer: anvil's dev accounts
 * and the SponsoredFPC. Estimated 100 to 140 s, the actors' setup not counted; not yet measured in this shape.
 */
import { createAztecNodeClient } from "@aztec-labs/aztec.js/node"
import { TxHash } from "@aztec-labs/aztec.js/tx"
import { expect, test } from "@pp/e2e-kit/fixtures/test.ts"
import type { PoolNoteView } from "@pp/pool-client"
import { formatAmount, labelHex, plainAmount } from "../src/ui/format"
import { ownPoolUser, poolRootPosted, seededStack } from "./stack"
import { amountOf, bridgeAndClaim, holdNext, releaseHeld, stepLog, submitted, walletCalls, watchPage } from "./support"

test.use({ family: "shield", cells: 2, spares: 0 })
test.skip(({ run }) => run.mode !== "stack", "the sandbox build shields in the fixture world, which the unit suite covers")

/**
 * The claim's waits are the unshield spec's; `approved` bounds the deposits' posts, as the stack's bot ticks on
 * each Aztec block and at least every 30 s. Measured alone on a 192-core host before public notes: a shield 14 s,
 * a transfer 10 s; the shield to the other account 19 s beside another stack.
 */
const WAIT = { claimable: 60_000, claimed: 90_000, active: 30_000, sent: 60_000, read: 30_000, approved: 180_000 }
const step = stepLog("shield-spec")

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

// Fails if the wallet's execution refuses the stage's grant, the shield's payload or the public notes'
// unshield; if a shield's note shows as a private label, or its row offers any action but Unshield; if the
// token refuses the pool-tree path the page's worker read in a checked private transfer, or the page does
// not send it again on a fresh path once the list moved twice under it; if one Send of the rest takes the
// public note; if the unshield does not move the note's value to the public balance; or if the other
// account's tab does not read the transfers' notes and the shield's public note through the wallet. The unit
// suite fakes every one; the test wallet does not prove, so real proving is the real-wallet tier's.
test("shields part of the public balance into a public note that offers only Unshield, sends from the bridged label privately while the list moves, sends the rest in one Send, unshields the public note back, shields to the other account, and that tab shows them all", async ({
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
	const labelRows = page.getByTestId("label-row")
	const noteRows = page.getByTestId("public-note-row")
	await expect(row).toHaveAttribute("data-state", "ACTIVE", { timeout: WAIT.active })
	await row.getByRole("button", { name: "Unshield" }).click()
	await dialog.getByLabel(/Amount/).fill(plainAmount(unshielded, s.decimals))
	step("start")
	await dialog.getByRole("button", { name: "Unshield" }).click()
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: WAIT.sent })
	step("unshield sent")
	await dialog.getByRole("button", { name: "Close" }).click()
	await expect(amountOf(publicRow)).toHaveText(shown(unshielded), { timeout: WAIT.read })

	// Before any shield: a birth the bot has yet to post would move the list under this send a third time.
	await row.getByRole("button", { name: "Send from this label" }).click()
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
	// so no other post may land under this send: nothing is shielded yet. Each deposit waits until the record
	// carries the pool's root with its approval in it; a post landing later would move the list under the
	// second try too.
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
	await expect(amountOf(row)).toHaveText(shown(amount - unshielded - sent), { timeout: WAIT.read })

	await publicRow.getByRole("button", { name: "Shield", exact: true }).click()
	await dialog.getByLabel(/Amount/).fill(plainAmount(shielded, s.decimals))
	step("start")
	await dialog.getByRole("button", { name: "Shield", exact: true }).click()
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: WAIT.sent })
	step("shield sent")
	await dialog.getByRole("button", { name: "Close" }).click()
	await expect(noteRows).toHaveCount(1, { timeout: WAIT.read })
	await expect(amountOf(noteRows)).toHaveText(shown(shielded))
	const born = await noteRows.getAttribute("data-label")
	await expect(noteRows.getByRole("button"), "a public note offers no private spend").toHaveText(["Unshield"])
	await expect(labelRows, "the shield adds no private label").toHaveCount(1)
	await expect(amountOf(publicRow)).toHaveText(shown(unshielded - shielded), { timeout: WAIT.read })

	// Everything the panel's Send can take is the bridged label's rest: the public note is no label it reads.
	await page.getByTestId("connect-panel").getByRole("button", { name: "Send", exact: true }).click()
	await dialog.locator(`[data-testid="own-recipient"][data-address="${recipient}"]`).click()
	await dialog.getByRole("button", { name: "All" }).click()
	const preview = dialog.getByTestId("send-preview")
	await expect(preview).toContainText("1 approval in your wallet")
	await expect(preview.locator("[data-label]")).toHaveCount(1)
	await expect(preview.locator(`[data-label="${labelHex(note.label)}"]`), "the one label is the bridged one").toHaveCount(1)
	step("start")
	await dialog.getByRole("button", { name: "Send", exact: true }).click()
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: WAIT.sent })
	step("send of the rest sent")
	await dialog.getByRole("button", { name: "Close" }).click()
	await expect(labelRows).toHaveCount(0, { timeout: WAIT.read })
	await expect(amountOf(noteRows), "the Send left the public note as it was").toHaveText(shown(shielded))

	await noteRows.getByRole("button", { name: "Unshield" }).click()
	await dialog.getByRole("button", { name: "All" }).click()
	step("start")
	await dialog.getByRole("button", { name: "Unshield", exact: true }).click()
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: WAIT.sent })
	step("public note unshielded")
	await dialog.getByRole("button", { name: "Close" }).click()
	await expect(amountOf(publicRow)).toHaveText(shown(unshielded), { timeout: WAIT.read })
	await expect(noteRows).toHaveCount(0, { timeout: WAIT.read })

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
	await expect(amountOf(publicRow)).toHaveText(shown(unshielded - gift), { timeout: WAIT.read })
	await expect(labelRows).toHaveCount(0)
	await expect(noteRows).toHaveCount(0)

	const txs = await submitted(frame)
	expect(
		txs,
		"the claim, the unshield, the transfer, the shield, the Send, the public note's unshield and the shield to the other account, each once: a failed label check reaches no node",
	).toHaveLength(7)
	expect(new Set(txs.map((tx) => tx.hash)).size, "seven distinct transactions").toBe(7)
	const node = createAztecNodeClient(s.manifest.aztecNode)
	for (const tx of txs) expect((await node.getTxReceipt(TxHash.fromString(tx.hash))).hasExecutionSucceeded(), tx.hash).toBe(true)

	// The recipient's tab reads its own notes through the wallet: the bridged label's two transfers under its
	// row, and the shield among its public notes, offering Unshield alone.
	await page.locator(`[data-testid="aztec-account"][data-address="${recipient}"]`).click()
	await expect(page.getByTestId("connect-panel")).toHaveAttribute("data-account", recipient ?? "")
	const bridged = page.locator(`[data-testid="label-row"][data-label="${note.label}"]`)
	await expect(amountOf(bridged)).toHaveText(shown(amount - unshielded), { timeout: WAIT.read })
	await expect(labelRows).toHaveCount(1)
	await expect(noteRows).toHaveCount(1, { timeout: WAIT.read })
	await expect(amountOf(noteRows)).toHaveText(shown(gift))
	await expect(noteRows).not.toHaveAttribute("data-label", born ?? "")
	await expect(noteRows.getByRole("button")).toHaveText(["Unshield"])
	step("arrivals read on the recipient's tab")
	await watch.clean()
})
