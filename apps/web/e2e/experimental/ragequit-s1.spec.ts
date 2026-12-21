/**
 * The ragequit on the experimental generation, from claim to collect: a `full` wallet whose account it holds for the
 * bridge claims a bridged note with an S1, leaves that note to Ethereum, and the page collects the exit to a fresh
 * payee. The wallet builds the ragequit and seals its request, the stack's enclave signer signs it through the front
 * that admits this page's origin alone, the wallet's send-time check passes the payload the page sends with that S1, and
 * the signer's policy co-signs the collect. No cheaper layer shows these: the SDK's real iframe transport carrying
 * `sealSpendRequest` and its answer, the bundled page sending without asking the wallet to simulate, the test wallet's
 * check against a real proof, and the policy co-signing a settle request the page built against what L1 has finalized.
 * Payer: anvil's dev accounts and the SponsoredFPC. Estimated 3 min, the stack's boot aside.
 */
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { WalletSchema } from "@aztec-labs/aztec.js/wallet"
import { anvilKey } from "@pp/bridge-core/sandbox"
import { sender } from "@pp/bridge-core/stack-actors"
import { expect, test } from "@pp/e2e-kit/fixtures/test.ts"
import { createPublicClient, http } from "viem"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { formatAmount, plainAmount } from "../../src/ui/format"
import { approvedNote, seededStack } from "../stack"
import {
	addDedicatedAccount,
	amountOf,
	assetBalance,
	connectWallet,
	exitRow,
	holdNext,
	openForm,
	releaseHeld,
	signInToPool,
	stackClient,
	stepLog,
	submitted,
	walletCalls,
	watchPage,
} from "../support"

test.use({ family: "ragequit-s1", cells: 1, spares: 0 })
test.skip(({ run }) => !run.experimental, "only the experimental generation runs an enclave signer a page reaches")

/**
 * The claim's as the claim spec sizes it; the ragequit adds the wallet's build and the enclave's round trip to the stack
 * ragequit spec's send, and the ticket waits for L1 to finalize its proof as well.
 */
const WAIT = { mined: 45_000, claimable: 15_000, claimed: 120_000, sent: 120_000, ready: 240_000, settled: 60_000 }

const step = stepLog("ragequit-s1-spec")

type Seeded = Awaited<ReturnType<typeof seededStack>>

/** The SDK wallet's one method that runs a transaction without sending it, as its schema names it. */
function simulationMethod(): string {
	const named = Object.keys(WalletSchema).filter((m) => m.startsWith("simulate"))
	const [method] = named
	if (method === undefined || named.length > 1) throw new Error(`the SDK's wallet schema names ${named.length} simulation methods`)
	return method
}

/**
 * Each call mines an Ethereum self-transfer from a funded account of the spec's own: work the stack's heartbeat owes two
 * Aztec blocks for, so an idle stack, which mines nothing, moves both chains on.
 */
async function l1Beat(s: Seeded): Promise<() => Promise<void>> {
	const wallet = await sender(s.manifest)
	const { account, chain } = wallet
	if (!account) throw new Error("the funded sender has no account")
	const reads = createPublicClient({ transport: http(s.manifest.l1Rpc), ccipRead: false })
	return async () => {
		const hash = await wallet.sendTransaction({ account, chain, to: account.address, value: 0n })
		await reads.waitForTransactionReceipt({ hash })
	}
}

// Fails if the page cannot have the wallet build and seal the ragequit through the SDK's transport, asks the wallet to
// simulate anything that calls the hub, or sends anything the wallet's send-time check refuses; if the hub's ticket for
// the payee never reads ready once L1 has finalized its proof; or if Collect does not pay the payee through the enclave
// signer's policy.
test("claims with an S1, leaves the note to Ethereum through the enclave signer and collects it to a fresh payee under its policy", async ({
	page,
	run,
	actor,
	l1,
}) => {
	test.setTimeout(540_000)
	const watch = await watchPage(page)
	const s = await seededStack(run)
	const note = await approvedNote(s.pool)
	const amount = note.value / 2n
	const payee = privateKeyToAccount(generatePrivateKey()).address
	const screen = page.getByTestId("bridge-screen")
	// The wallet's hold matches a call by its arguments as JSON, where a call's target serializes as this hex.
	const hub = AztecAddress.fromStringUnsafe(s.manifest.bridge.hub).toString()

	await page.goto("/")
	await l1.setAccount(anvilKey(s.stack.accounts.user.index))
	await signInToPool(page)
	const frame = await connectWallet(page, { profile: "full", origin: run.testWalletOrigins.full, account: actor.address })
	// Imported again for the bridge: only then does the wallet keep the key a ragequit's request is sealed with.
	expect(await addDedicatedAccount(frame, actor.seed.secret)).toBe(actor.address)
	await l1.setAccount(anvilKey(s.stack.accounts.sender.index))
	const form = await openForm(page, note.commitment, plainAmount(amount, s.decimals))
	step("start")
	await form.getByRole("button", { name: "Bridge to Aztec" }).click()
	await expect(screen).toHaveAttribute("data-step", "claimable", { timeout: WAIT.mined + WAIT.claimable })
	step("claimable")
	// The claim's send calls the hub, in the same payload schema a simulation takes: the hold must take it, or the hold on
	// the ragequit's simulations below could pass while matching nothing.
	await holdNext(frame, "sendTx", hub)
	const beforeClaim = await walletCalls(frame, "sendTx")
	await screen.getByRole("button", { name: "Claim on Aztec" }).click()
	await expect.poll(() => walletCalls(frame, "sendTx"), { timeout: WAIT.claimed }).toBeGreaterThan(beforeClaim)
	expect(await releaseHeld(frame), "the claim's send, held by the hub's address").toBe(1)
	await expect(screen).toHaveAttribute("data-step", "claimed", { timeout: WAIT.claimed })
	step("claimed")
	await screen.getByRole("button", { name: "Back to balances" }).last().click()
	const labelRow = page.locator(`[data-testid="label-row"][data-label="${note.label}"]`)
	await expect(amountOf(labelRow)).toHaveText(`${formatAmount(amount, s.decimals)}${s.symbol}`, { timeout: 30_000 })

	// Armed before the dialog opens, so it covers every step of the ragequit. The page reads its public balance through
	// the same method, so the hold takes only a call naming the hub; one the page made would park the ragequit, and the
	// release counts it.
	await holdNext(frame, simulationMethod(), hub)
	await labelRow.getByRole("button", { name: "Leave to Ethereum (ragequit)" }).click()
	const dialog = page.getByTestId("action-dialog")
	await dialog.getByRole("radio", { name: /Your largest note/ }).check()
	await dialog.getByLabel("Payee on Ethereum").fill(payee)
	await dialog.getByRole("button", { name: "Review" }).click()
	const sends = await walletCalls(frame, "sendTx")
	step("start")
	await dialog
		.getByTestId("exit-review")
		.getByRole("button", { name: /^Leave to Ethereum/ })
		.click()
	await expect(dialog, "sent, with no call parked by the hold").toHaveAttribute("data-state", "done", { timeout: WAIT.sent })
	step("ragequit sent")
	expect(await releaseHeld(frame), "the page asked the wallet to simulate nothing that calls the hub").toBe(0)
	expect(
		{ seals: await walletCalls(frame, "sealSpendRequest"), sends: await walletCalls(frame, "sendTx") },
		"the wallet built the ragequit once and was asked to send once",
	).toEqual({ seals: 1, sends: sends + 1 })
	expect(await submitted(frame), "the claim and the ragequit, each once").toHaveLength(2)

	const client = stackClient(s)
	const [ticket, ...none] = await client.exitTickets({ payee })
	expect(none, "one ticket to the payee").toEqual([])
	expect(ticket).toMatchObject({ kind: "ragequit", payee, amount, label: note.label })
	if (!ticket) throw new Error("no ticket")

	await dialog.getByRole("button", { name: "Close" }).click()
	await page.getByRole("button", { name: "Exits" }).click()
	const row = exitRow(page, s, ticket)
	// The policy co-signs only an archive L1 has finalized, two blocks behind its head, and an idle stack mines nothing.
	const beat = await l1Beat(s)
	await expect(async () => {
		await beat()
		await expect(row).toHaveAttribute("data-status", "ready", { timeout: 10_000 })
	}).toPass({ timeout: WAIT.ready, intervals: [2_000] })
	step("ticket ready")
	await row.getByRole("button", { name: "Collect on Ethereum" }).click()
	await page.getByTestId("collect-review").getByRole("button", { name: "Collect", exact: true }).click()
	await expect(row).toHaveAttribute("data-status", "settled", { timeout: WAIT.settled })
	step("collected")

	expect(await client.exitStatus(ticket)).toBe("settled")
	expect(await assetBalance(s, payee), "the payee holds exactly the exit").toBe(amount)
	await watch.clean()
})
