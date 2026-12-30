/**
 * The bridge on a stack build, against the local stack's seeded pool: a real proof in the page, the
 * spend sent from a separate Ethereum account (the injected wallet switched to the stack's sender, or
 * the build's own demo sender), and the claim sent through the test wallet from a fresh Aztec account,
 * paid by the SponsoredFPC. The tests on the seeded user share the stack's pool, so each picks the first
 * note with value left, and the last of them sends nothing, so the pool spec still finds both labels; the
 * batch test bridges the notes of a pool user of its own. Payer: anvil's dev accounts and the
 * SponsoredFPC. Estimated 4 min, measured 3.5 min on a 192-core host, the actors' setup included.
 */
import type { Page } from "@playwright/test"
import { anvilKey } from "@pp/bridge-core/sandbox"
import { deriveClaimKey, deriveClaimSalt } from "@pp/bridge-spec"
import { expect, test } from "@pp/e2e-kit/fixtures/test.ts"
import { DEMO_SENDER_ADDRESS } from "@pp/local-stack/accounts"
import { messageOf } from "../src/data/errors"
import { formatAmount, plainAmount } from "../src/ui/format"
import { approvedNote, ownPoolUser, seededStack } from "./stack"
import { amountOf, connectWallet, openForm, signInToPool, stepLog, submitted, watchPage } from "./support"

test.use({ family: "bridge", cells: 4, spares: 0 })
test.skip(({ run }) => run.mode !== "stack", "the sandbox build bridges in the fixture world, which the unit suite covers")

/**
 * About five times the slowest step measured on a 192-core host: proving through mined 5.3 to 8.3 s,
 * mined to claimable 1.4 to 1.9 s, the actor's deployment with the claim 10.6 to 18.8 s. A batch of
 * two proves twice before its one send.
 */
const WAIT = { mined: 45_000, claimable: 15_000, claimed: 90_000, batch: 120_000 }

const step = stepLog("bridge-spec")

/** Every value the page's storage holds, keys included, lower-cased. */
const storageText = (page: Page) =>
	page.evaluate(() =>
		Object.entries(localStorage)
			.map(([k, v]) => `${k}=${v}`)
			.join("\n")
			.toLowerCase(),
	)

// Fails if the page's proof, the injected wallet's send, the claim through the Aztec wallet or the
// label's balance breaks in the browser; if a wallet's no reads as anything but a rejection; or if the
// stored record holds a nullifier, a claim salt or either sign-in signature in the clear.
test("bridges a pool note, claims it on Aztec and shows the balance under its label; the stored record holds no secret", async ({
	page,
	run,
	actor,
	l1,
}) => {
	test.setTimeout(240_000)
	const watch = await watchPage(page)
	const s = await seededStack(run)
	const note = await approvedNote(s.pool)
	const amount = (note.value * 7n) / 10n
	const wallet = { profile: "plain", origin: run.testWalletOrigins.plain, account: actor.address } as const
	const screen = page.getByTestId("bridge-screen")

	await page.goto("/")
	await l1.setAccount(anvilKey(s.stack.accounts.user.index))
	await signInToPool(page)
	const frame = await connectWallet(page, wallet)
	await l1.setAccount(anvilKey(s.stack.accounts.sender.index))
	const form = await openForm(page, note.commitment, plainAmount(amount, s.decimals))
	await expect(form.getByLabel(`Amount to bridge (${s.symbol})`)).toBeVisible()
	const before = await storageText(page)
	// The wallet's no reaches the page as a rejection: nothing sent, the record dropped, the form back.
	l1.rejectNext("transaction")
	step("start")
	await form.getByRole("button", { name: "Bridge to Aztec" }).click()
	await expect(form.getByText(messageOf("WALLET_REJECTED"))).toBeVisible({ timeout: WAIT.mined })
	step("declined")
	expect(await storageText(page), "the declined send left no record").toBe(before)
	await form.getByRole("button", { name: "Bridge to Aztec" }).click()
	await expect(screen).toHaveAttribute("data-step", /mined|claimable/, { timeout: WAIT.mined })
	step("mined")

	const stored = await storageText(page)
	expect(stored, "the bridge left a record").not.toBe(before)
	const nullifier = await s.pool.nullifierOf(note.commitment)
	const salt = deriveClaimSalt(deriveClaimKey(s.bridgeSignature, s.owner), note.commitment)
	const secrets = { nullifier, salt }
	for (const [name, v] of Object.entries(secrets)) {
		expect(stored, `${name} in decimal`).not.toContain(v.toString())
		expect(stored, `${name} in hex`).not.toContain(v.toString(16).padStart(64, "0"))
	}
	expect(stored, "the pool's sign-in signature").not.toContain(s.signature.slice(2, 66).toLowerCase())
	expect(stored, "the bridge-keys signature").not.toContain(s.bridgeSignature.slice(2, 66).toLowerCase())

	await expect(screen).toHaveAttribute("data-step", "claimable", { timeout: WAIT.claimable })
	step("claimable")
	await screen.getByRole("button", { name: "Claim on Aztec" }).click()
	await expect(screen).toHaveAttribute("data-step", "claimed", { timeout: WAIT.claimed })
	step("claimed")
	expect(await submitted(frame)).toHaveLength(1)

	await screen.getByRole("button", { name: "Back to balances" }).last().click()
	const labelRow = page.locator(`[data-testid="label-row"][data-label="${note.label}"]`)
	await expect(amountOf(labelRow)).toHaveText(`${formatAmount(amount, s.decimals)}${s.symbol}`, { timeout: 30_000 })
	await watch.clean()
})

// Fails if the main form cannot send two notes in one Ethereum transaction from one request to the
// injected wallet, which signs without asking; if after a reload the two records, read back from the
// journal and the chain, are not claimed together by one Aztec transaction; or if either label's balance
// on Aztec is not its whole note. Its own pool user, so the seeded notes other specs pin stay as they are.
test("bridges two pool notes in one Ethereum transaction from one wallet request and, after a reload, claims both in one Aztec transaction", async ({
	page,
	run,
	actor,
	l1,
}) => {
	test.setTimeout(300_000)
	const watch = await watchPage(page)
	const s = await seededStack(run)
	const unit = 10n ** BigInt(s.decimals)
	const own = await ownPoolUser(s, [3n * unit, 2n * unit])
	const total = own.notes.reduce((sum, n) => sum + n.value, 0n)
	const wallet = { profile: "plain", origin: run.testWalletOrigins.plain, account: actor.address } as const
	const screen = page.getByTestId("bridge-screen")
	step("seeded")

	await page.goto("/")
	await l1.setAccount(anvilKey(own.index))
	await signInToPool(page)
	await connectWallet(page, wallet)
	await l1.setAccount(anvilKey(s.stack.accounts.sender.index))
	const main = page.getByTestId("bridge-main")
	await expect(main.getByTestId("bridgeable")).toContainText(`Bridge at most ${plainAmount(total, s.decimals)} ${s.symbol} (`, {
		timeout: 60_000,
	})
	await main.getByRole("button", { name: "Bridge to Aztec" }).click()
	const form = page.getByTestId("bridge-form")
	await form.getByLabel(/Amount to bridge/).fill(plainAmount(total, s.decimals))
	await expect(form.getByTestId("linkage")).toContainText("These 2 notes go in one Ethereum transaction")
	const sends = l1.calls("eth_sendTransaction")
	step("start")
	await form.getByRole("button", { name: "Bridge to Aztec" }).click()
	await expect(screen).toHaveAttribute("data-batch", "claimable", { timeout: WAIT.batch })
	step("claimable")
	expect(l1.calls("eth_sendTransaction") - sends, "one wallet request sent both notes").toBe(1)

	// The list of bridges in progress reads both as ready, before the reload and after it.
	const rows = page.getByTestId("bridge-record")
	const ready = rows.filter({ hasText: "Ready to claim" })
	await page.getByRole("button", { name: "Balances", exact: true }).click()
	await expect(rows).toHaveCount(2, { timeout: 30_000 })
	await expect(ready, "both rows read ready before the reload").toHaveCount(2)

	await page.reload()
	await l1.setAccount(anvilKey(own.index))
	// Both notes went whole, so no note row is left to wait for.
	await page.getByTestId("eth-sign-in").click()
	const frame = await connectWallet(page, wallet)
	await expect(rows).toHaveCount(2, { timeout: 60_000 })
	await expect(ready, "both rows read ready after the reload").toHaveCount(2)
	await page.getByRole("button", { name: "Claim 2 together" }).click()
	await expect(screen).toHaveAttribute("data-batch", "claimable", { timeout: WAIT.claimable })
	step("claimable after reload")
	await screen.getByRole("button", { name: "Claim on Aztec" }).click()
	await expect(screen).toHaveAttribute("data-batch", "claimed", { timeout: WAIT.claimed })
	step("claimed")
	expect(await submitted(frame), "one Aztec transaction claimed both").toHaveLength(1)

	await screen.getByRole("button", { name: "Back to balances" }).last().click()
	for (const n of own.notes)
		await expect(amountOf(page.locator(`[data-testid="label-row"][data-label="${n.label}"]`))).toHaveText(
			`${formatAmount(n.value, s.decimals)}${s.symbol}`,
			{ timeout: 30_000 },
		)
	await watch.clean()
})

// Fails if a bridge sent before a reload is not found again from the journal and the chain, or cannot be
// claimed from the new page; or if the demo sender's spend reaches the injected wallet.
test("a reload mid-bridge picks the bridge up again and claims it; the local dev account sent it, not the wallet", async ({
	page,
	run,
	actor,
	l1,
}) => {
	test.setTimeout(240_000)
	const watch = await watchPage(page)
	const s = await seededStack(run)
	const note = await approvedNote(s.pool)
	const amount = (note.value * 7n) / 10n
	const wallet = { profile: "plain", origin: run.testWalletOrigins.plain, account: actor.address } as const
	const screen = page.getByTestId("bridge-screen")

	await page.goto("/")
	await l1.setAccount(anvilKey(s.stack.accounts.user.index))
	await signInToPool(page)
	await connectWallet(page, wallet)
	const form = await openForm(page, note.commitment, plainAmount(amount, s.decimals))
	await form.getByRole("button", { name: "Send from the local dev account" }).click()
	await expect(form.getByTestId("demo-sender")).toContainText(DEMO_SENDER_ADDRESS)
	const walletSends = l1.calls("eth_sendTransaction")
	step("start")
	await form.getByRole("button", { name: "Bridge to Aztec" }).click()
	await expect(screen).toHaveAttribute("data-step", /submitted|mined|claimable/, { timeout: WAIT.mined })
	step("sent")
	expect(l1.calls("eth_sendTransaction"), "the injected wallet was asked to send").toBe(walletSends)

	await page.reload()
	await signInToPool(page)
	const frame = await connectWallet(page, wallet)
	const record = page.getByTestId("bridge-record").filter({ hasText: formatAmount(amount, s.decimals) })
	await record.getByRole("button", { name: "Open" }).click()
	await expect(screen).toHaveAttribute("data-step", "claimable", { timeout: WAIT.claimable })
	step("claimable after reload")
	await screen.getByRole("button", { name: "Claim on Aztec" }).click()
	await expect(screen).toHaveAttribute("data-step", "claimed", { timeout: WAIT.claimed })
	step("claimed")
	expect(await submitted(frame)).toHaveLength(1)
	await watch.clean()
})

// Fails if a send the wallet never answered, with no hash in the journal, comes back after a reload as
// anything but the uncertain state, or offers a fresh Bridge beside Check again and Send again.
test("a reload while the wallet holds the send unanswered offers only Check again or Send again on the note", async ({
	page,
	run,
	actor,
	l1,
}) => {
	test.setTimeout(180_000)
	const watch = await watchPage(page)
	const s = await seededStack(run)
	const note = await approvedNote(s.pool)
	const wallet = { profile: "plain", origin: run.testWalletOrigins.plain, account: actor.address } as const

	await page.goto("/")
	await l1.setAccount(anvilKey(s.stack.accounts.user.index))
	await signInToPool(page)
	await connectWallet(page, wallet)
	await l1.setAccount(anvilKey(s.stack.accounts.sender.index))
	const form = await openForm(page, note.commitment, plainAmount((note.value * 7n) / 10n, s.decimals))
	l1.holdNext("transaction")
	step("start")
	await form.getByRole("button", { name: "Bridge to Aztec" }).click()
	await expect.poll(() => l1.holdsArmed(), { timeout: WAIT.mined }).toBe(0)
	step("held")

	await page.reload()
	await l1.setAccount(anvilKey(s.stack.accounts.user.index))
	await signInToPool(page)
	await connectWallet(page, wallet)
	await l1.setAccount(anvilKey(s.stack.accounts.sender.index))
	const row = page.locator(`[data-testid="note-row"][data-commitment="${note.commitment}"]`)
	await expect(row.getByText("We can't see your transaction yet")).toBeVisible({ timeout: 30_000 })
	await expect(row.getByRole("button")).toHaveText(["Check again", "Send again"])
	await watch.clean()
})
