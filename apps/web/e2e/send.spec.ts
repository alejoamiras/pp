/**
 * A private send on a stack build, against the local stack: a checked send from the bridged label to the other
 * account while the allow list moves under it, then one Send of the rest from the panel, and the other account's
 * tab reads the two as one balance under the bridged label. Payer: anvil's dev accounts and the SponsoredFPC.
 * Estimated 2 min; measured 2.2 min inside the suite on a 192-core host under a load of about 165, the actors'
 * setup not counted, 50 s of it the two allow-list moves under the held send.
 */
import { createAztecNodeClient } from "@aztec-labs/aztec.js/node"
import { TxHash } from "@aztec-labs/aztec.js/tx"
import { expect, test } from "@pp/e2e-kit/fixtures/test.ts"
import type { PoolNoteView } from "@pp/pool-client"
import { formatAmount, labelHex, plainAmount } from "../src/ui/format"
import { ownPoolUser, poolRootPosted, seededStack } from "./stack"
import { amountOf, bridgeAndClaim, holdNext, releaseHeld, stepLog, submitted, walletCalls, watchPage } from "./support"

test.use({ family: "send", cells: 2, spares: 0 })
test.skip(({ run }) => run.mode !== "stack", "the sandbox build sends in the fixture world, which the unit suite covers")

/**
 * The claim's waits are the withdraw spec's; `approved` bounds the deposits' posts, as the stack's bot ticks on each
 * Aztec block and at least every 30 s. A transfer measured 10 s alone on a 192-core host.
 */
const WAIT = { claimable: 60_000, claimed: 90_000, active: 30_000, sent: 60_000, read: 30_000, approved: 180_000 }
const step = stepLog("send-spec")

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

// Fails if the token refuses the pool-tree path the page's worker read in a checked private transfer, or the page
// does not tell the wallet's failed label check from other failures and send again on a fresh path once the list
// moved twice under it; if one Send of the rest takes more than the bridged label or more than one approval; or if
// the other account's tab does not read both transfers' notes through the wallet. The unit suite fakes every one;
// the test wallet does not prove, so real proving is the real-wallet tier's.
test("sends from the bridged label privately while the list moves, sends the rest in one Send, and the other account's tab reads their sum", async ({
	page,
	run,
	actor,
	pool,
	l1,
}) => {
	test.setTimeout(300_000)
	const watch = await watchPage(page)
	const s = await seededStack(run)
	// The largest approved note, so the specs that bridge ahead of this file leave it enough to halve.
	const note = (await s.pool.notes())
		.filter((n) => n.status === "approved" && n.value > 0n)
		.reduce<PoolNoteView | undefined>((best, n) => (best && best.value >= n.value ? best : n), undefined)
	if (!note) throw new Error("the stack holds no approved note with value left")
	// Every amount here is below 100 base units, so it has at most two significant digits, which the page prints in
	// full: each balance it shows is the exact amount.
	const shown = (v: bigint) => new RegExp(`^${literal(formatAmount(v, s.decimals))}\\s*${literal(s.symbol)}$`)
	const amount = (note.value * 7n) / 10n
	const sent = amount / 2n
	expect(sent, "the bridged amount splits in two").toBeGreaterThan(0n)
	const other = pool.take()
	const wallet = { profile: "plain", origin: run.testWalletOrigins.plain, account: actor.address } as const
	const { frame, row } = await bridgeAndClaim(page, { s, note, amount, wallet, l1, step, wait: WAIT })
	// The page acts as the first account the grant lists; the other one receives.
	const actors = [actor.address, other.address].map((a) => a.toLowerCase())
	const sender = await page.getByTestId("aztec-account").first().getAttribute("data-address")
	expect(actors, "the page acts as one of the file's two accounts").toContain(sender)
	const recipient = actors.find((a) => a !== sender)

	const dialog = page.getByTestId("action-dialog")
	const labelRows = page.getByTestId("label-row")
	await expect(row).toHaveAttribute("data-state", "ACTIVE", { timeout: WAIT.active })
	await row.getByRole("button", { name: "Send from this label" }).click()
	// The grant shares both of the file's accounts, so the other one is a one-tap recipient.
	await dialog.locator(`[data-testid="own-recipient"][data-address="${recipient}"]`).click()
	await expect(dialog.getByLabel("Recipient on Aztec")).toHaveValue(recipient ?? "")
	await dialog.getByLabel(/Amount/).fill(plainAmount(sent, s.decimals))
	// The wallet holds the send past its handoff while two pool deposits move the allow list. The first post keeps
	// the root the page's path was read from as its prior and the second retires it, so the proof fails the label
	// check before anything exists to broadcast; the page then reads a fresh path and sends once more.
	const asked = await walletCalls(frame, "sendTx")
	const handed = (await submitted(frame)).length
	await holdNext(frame, "sendTx")
	step("start")
	await dialog.getByRole("button", { name: "Send", exact: true }).click()
	await expect.poll(() => walletCalls(frame, "sendTx"), { timeout: WAIT.sent }).toBe(asked + 1)
	// The stack's bot posts each list change on the next block, and the page retries a checked send once, so no
	// other post may land under this send. Each deposit waits until the record carries the pool's root with its
	// approval in it; a post landing later would move the list under the second try too.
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
	await expect(amountOf(row)).toHaveText(shown(amount - sent), { timeout: WAIT.read })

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

	const txs = await submitted(frame)
	expect(txs, "the claim, the transfer and the Send, each once: a failed label check reaches no node").toHaveLength(3)
	expect(new Set(txs.map((tx) => tx.hash)).size, "three distinct transactions").toBe(3)
	const node = createAztecNodeClient(s.manifest.aztecNode)
	for (const tx of txs) expect((await node.getTxReceipt(TxHash.fromString(tx.hash))).hasExecutionSucceeded(), tx.hash).toBe(true)

	// The recipient's tab reads its own notes through the wallet: both transfers under the bridged label's row.
	await page.locator(`[data-testid="aztec-account"][data-address="${recipient}"]`).click()
	await expect(page.getByTestId("connect-panel")).toHaveAttribute("data-account", recipient ?? "")
	const bridged = page.locator(`[data-testid="label-row"][data-label="${note.label}"]`)
	await expect(amountOf(bridged)).toHaveText(shown(amount), { timeout: WAIT.read })
	await expect(labelRows).toHaveCount(1)
	step("arrivals read on the recipient's tab")
	await watch.clean()
})
