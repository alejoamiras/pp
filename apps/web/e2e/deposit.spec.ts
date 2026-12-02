/**
 * Mint and deposit on a stack build, as an owner no other spec knows: it registers, mints what it
 * lacks, approves and deposits from the page through the injected wallet, sees the note bridgeable
 * without a reload once the stack's own auto-approval lands, and bridges part of it. A first read may
 * already be approved, so the pending-to-approved turn is the unit suites' to prove. Payer: anvil, at two fresh
 * funded indices, the owner and the spend's sender. Estimated 90 s, measured 29 s on a 192-core host
 * (51 s with the worker's setup).
 */
import { anvilKey } from "@pp/bridge-core/sandbox"
import { fundedIndex } from "@pp/bridge-core/stack-actors"
import { expect, test } from "@pp/e2e-kit/fixtures/test.ts"
import { plainAmount } from "../src/ui/format"
import { seededStack } from "./stack"
import { connectWallet, openForm, stepLog, watchPage } from "./support"

test.use({ family: "deposit", cells: 1, spares: 0 })
test.skip(({ run }) => run.mode !== "stack", "the sandbox build deposits in the fixture world, which the unit suite covers")

/**
 * About five times each step measured on a 192-core host: registered 2.8 s, proved and deposited 2.9 s,
 * approved and bridgeable 6.6 s, then the Aztec wallet, the proof and the mined spend 15.4 s.
 */
const WAIT = { registered: 15_000, deposited: 15_000, approved: 35_000, mined: 80_000 }

const step = stepLog("deposit-spec")

// Fails if the page cannot register a fresh owner, mint its shortfall, approve and deposit through the
// injected wallet as one checked run; if the note never turns bridgeable without a reload once the ASP
// approves it; or if the bridge cannot spend it.
test("a fresh owner registers, mints and deposits from the page, sees the note turn bridgeable without a reload, and bridges part of it", async ({
	page,
	run,
	actor,
	l1,
}) => {
	test.setTimeout(180_000)
	const watch = await watchPage(page)
	const s = await seededStack(run)
	const unit = 10n ** BigInt(s.decimals)
	const ownerIndex = await fundedIndex(s.manifest)
	const senderIndex = await fundedIndex(s.manifest)
	const wallet = { profile: "plain", origin: run.testWalletOrigins.plain, account: actor.address } as const

	await page.goto("/")
	await l1.setAccount(anvilKey(ownerIndex))
	step("start")
	await page.getByTestId("eth-sign-in").click()
	await page.getByTestId("register-step").getByRole("button", { name: "Register" }).click()
	const entry = page.getByRole("button", { name: "Mint and deposit" })
	await expect(entry).toBeVisible({ timeout: WAIT.registered })
	step("registered")

	await entry.click()
	const dialog = page.getByTestId("deposit-dialog")
	await dialog.getByLabel(`Amount (${s.symbol})`).fill(plainAmount(5n * unit, s.decimals))
	await dialog.getByRole("button", { name: "Review" }).click()
	await dialog.getByRole("button", { name: "Mint and deposit" }).click()
	await expect(dialog).toHaveAttribute("data-state", "done", { timeout: WAIT.deposited })
	step("deposited")
	await dialog.getByRole("button", { name: "Close" }).click()

	const row = page.getByTestId("note-row")
	await expect(row).toHaveCount(1)
	const commitment = BigInt((await row.getAttribute("data-commitment")) ?? "")
	await expect(row.getByRole("button", { name: "Bridge to Aztec" })).toBeVisible({ timeout: WAIT.approved })
	step("approved")

	await connectWallet(page, wallet)
	await l1.setAccount(anvilKey(senderIndex))
	const form = await openForm(page, commitment, plainAmount(2n * unit, s.decimals))
	await form.getByRole("button", { name: "Bridge to Aztec" }).click()
	await expect(page.getByTestId("bridge-screen")).toHaveAttribute("data-step", /mined|claimable/, { timeout: WAIT.mined })
	step("mined")
	await watch.clean()
})
