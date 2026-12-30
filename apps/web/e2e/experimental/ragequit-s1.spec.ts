/**
 * The ragequit on the experimental generation, from claim to collect, across two devices: a `full` wallet claims a
 * bridged note with an S1; a second device that holds nothing of the account, whose wallet gets the account from its
 * secret alone, shows the balance, leaves that note to Ethereum, and its page collects the exit to a fresh payee. That
 * wallet finds the note by syncing, builds the ragequit and seals its request, the page relays it to the stack's enclave
 * signer through the front that admits this page's origin alone and the sealed answer back, the wallet opens it, checks
 * the S1 and sends the ragequit once (`sendSealedSpend`) under its send-time check, and the signer's policy co-signs the
 * collect. No cheaper layer shows these: a restored account leaving through the page, the SDK's real iframe transport
 * carrying `sealSpendRequest`, `sendSealedSpend` and their answers, the bundled page sending without asking the wallet
 * to simulate, the test wallet's send-time check against the transaction it proves, and the policy co-signing a settle request the page built against what L1 has finalized. The test wallet
 * reads the notes it spends through the PXE's debug API; no production wallet implements `sealSpendRequest`, so a
 * restored account of a real wallet cannot leave this way yet. From the claiming device, once the account is imported
 * there for the bridge, the ragequit would run the same seal, send and co-sign; leaving from that device is held by the
 * stack ragequit spec and the real-wallet suite, both on builds without the signer.
 * Payer: anvil's dev accounts and the SponsoredFPC. Estimated 3 min, measured 1.7 min on a fresh stack on a 192-core
 * host, the stack's boot aside: the second device took 10 s from a new context to connected, and 16 s more until it
 * showed the balance.
 */
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { WalletSchema } from "@aztec-labs/aztec.js/wallet"
import { type Browser, devices, type Frame, type Locator, type Page } from "@playwright/test"
import { anvilKey } from "@pp/bridge-core/sandbox"
import { sender } from "@pp/bridge-core/stack-actors"
import type { RunEnv } from "@pp/e2e-kit/env.ts"
import { confineEgress } from "@pp/e2e-kit/fixtures/egress.ts"
import { installL1Wallet } from "@pp/e2e-kit/fixtures/l1-wallet.ts"
import { expect, type Network, test } from "@pp/e2e-kit/fixtures/test.ts"
import { parkWalletPanel } from "@pp/e2e-kit/fixtures/wallet-panel.ts"
import { type Address, createPublicClient, http } from "viem"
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
 * ragequit spec's send, and the ticket waits for L1 to finalize its proof as well. `synced`, the second device's wait for
 * the balance once its wallet holds the account, measured 16 s.
 */
const WAIT = { mined: 45_000, claimable: 15_000, claimed: 120_000, synced: 120_000, sent: 120_000, ready: 240_000, settled: 60_000 }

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

/**
 * A second device: a browser context of its own, so its page and wallet frame start with no storage, behind the same
 * egress fence, parked wallet panel and Ethereum wallet as the fixture's context. It installs no seed, so its wallet
 * boots holding no account.
 */
async function secondDevice(browser: Browser, run: RunEnv, network: Network, l1Index: number) {
	const { defaultBrowserType: _, ...desktop } = devices["Desktop Chrome"]
	const context = await browser.newContext({ ...desktop, baseURL: run.appOrigin, viewport: { width: 1440, height: 1000 } })
	try {
		context.setDefaultTimeout(60_000)
		context.setDefaultNavigationTimeout(60_000)
		const egress = await confineEgress(context)
		await parkWalletPanel(context, Object.values(run.testWalletOrigins))
		const { rpcUrl, chainId, privateKey } = network.l1(l1Index)
		const l1 = await installL1Wallet(context, { rpcUrl, privateKey, chainId, appOrigin: run.appOrigin })
		const page = await context.newPage()
		forwardLog(page)
		return { context, egress, l1, page }
	} catch (err) {
		// A close that fails here would hide the error that brought it.
		await context.close().catch(() => {})
		throw err
	}
}

/** The accounts `frame`'s wallet holds. */
function walletAccounts(frame: Frame): Promise<string[]> {
	return frame.evaluate(() => {
		const control = window.__ppTestWallet
		if (!control) throw new Error("the wallet frame exposes no __ppTestWallet")
		return control.accounts()
	})
}

/** The second device's app and wallet log lines, as the fixture forwards the first's. */
function forwardLog(page: Page): void {
	page.on("console", (msg) => {
		const text = msg.text()
		if (text.startsWith("[bridge") || text.startsWith("[test-wallet") || msg.type() === "error")
			console.log(`[device 2] ${text.slice(0, 300)}`)
	})
	page.on("pageerror", (err) => console.log(`[device 2 pageerror] ${err.message.slice(0, 300)}`))
}

// Fails if a second device that holds nothing of the account cannot show its balance once its wallet has the account's
// secret alone; if its page cannot have that wallet build and seal the ragequit through the SDK's transport, asks the
// wallet to simulate anything that calls the hub, or sends anything the wallet's send-time check refuses; if the hub's
// ticket for the payee never reads ready once L1 has finalized its proof; or if Collect does not pay the payee through
// the enclave signer's policy.
test("claims with an S1, then a second device given the account's secret alone leaves the note to Ethereum through the enclave signer and collects it to a fresh payee under its policy", async ({
	page,
	run,
	actor,
	l1,
	browser,
	network,
	l1Index,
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
	// This device only claims, and a claim spends no note: its wallet keeps the account as the seed imported it, without
	// the account's bridge key (`nhkM`) that a spend request carries.
	const frame = await connectWallet(page, { profile: "full", origin: run.testWalletOrigins.full, account: actor.address })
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
	expect(await submitted(frame), "the first device sent the claim alone").toHaveLength(1)

	// The second device: a fresh context, so no storage of the page or the wallet, and no seed, so a wallet with no account.
	step("start")
	const device = await secondDevice(browser, run, network, l1Index)
	let first: { err: unknown } | undefined
	try {
		const otherWatch = await watchPage(device.page)
		await device.page.goto("/")
		const other = await connectWallet(device.page, {
			profile: "full",
			origin: run.testWalletOrigins.full,
			account: actor.address,
			// Before the grant: the wallet holds no account until it imports the secret, then exactly that one.
			whileVerifying: async (f) => {
				expect(await walletAccounts(f), "the second device's wallet holds no account").toEqual([])
				expect(await addDedicatedAccount(f, actor.seed.secret)).toBe(actor.address)
				expect(await walletAccounts(f)).toEqual([actor.address])
			},
		})
		step("second device connected")
		// Read before any other action here: the balance can come only from this wallet's own sync.
		const otherRow = device.page.locator(`[data-testid="label-row"][data-label="${note.label}"]`)
		await expect(amountOf(otherRow), "the second device shows the claimed balance").toHaveText(
			`${formatAmount(amount, s.decimals)}${s.symbol}`,
			{ timeout: WAIT.synced },
		)
		step("second device synced")
		await device.l1.setAccount(anvilKey(s.stack.accounts.sender.index))
		await leaveAndCollect(device.page, other, s, { hub, row: otherRow, payee, amount, label: note.label })
		expect(
			{
				seals: await walletCalls(frame, "sealSpendRequest"),
				sealed: await walletCalls(frame, "sendSealedSpend"),
				submitted: (await submitted(frame)).length,
			},
			"the first device built no ragequit and sent the claim alone",
		).toEqual({ seals: 0, sealed: 0, submitted: 1 })
		await otherWatch.clean()
	} catch (err) {
		first = { err }
	}
	const stayed = "every request of the second device stayed on loopback"
	// Read before the close. Soft beside the run's own failure, so an attempted request off loopback shows with it.
	const blocked = [...device.egress.blocked]
	if (first) expect.soft(blocked, stayed).toEqual([])
	const closing = await device.context.close().then(
		() => undefined,
		(err: unknown) => ({ err }),
	)
	// The run's own error first, then a request off loopback, then the close's, logged when one of the others is thrown.
	if (closing && (first || blocked.length > 0)) console.log(`[device 2 close] ${String(closing.err)}`)
	if (first) throw first.err
	expect(blocked, stayed).toEqual([])
	if (closing) throw closing.err
	await watch.clean()
})

/** From `page`'s balances: leaves `o.row`'s note to Ethereum through `frame`'s wallet, then collects the exit to `o.payee`. */
async function leaveAndCollect(
	page: Page,
	frame: Frame,
	s: Seeded,
	o: { hub: string; row: Locator; payee: Address; amount: bigint; label: bigint },
): Promise<void> {
	const { hub, payee, amount } = o
	const labelRow = o.row
	// Armed before the dialog opens, so it covers every step of the ragequit. The page reads its public balance through
	// the same method, so the hold takes only a call naming the hub; one the page made would park the ragequit, and the
	// release counts it.
	await holdNext(frame, simulationMethod(), hub)
	await labelRow.getByRole("button", { name: "Leave to Ethereum (ragequit)" }).click()
	const dialog = page.getByTestId("action-dialog")
	await dialog.getByRole("radio", { name: /Your largest note/ }).check()
	await dialog.getByLabel("Payee on Ethereum").fill(payee)
	await dialog.getByRole("button", { name: "Review" }).click()
	const sends = { sendTx: await walletCalls(frame, "sendTx"), sealed: await walletCalls(frame, "sendSealedSpend") }
	step("start")
	await dialog
		.getByTestId("exit-review")
		.getByRole("button", { name: /^Leave to Ethereum/ })
		.click()
	await expect(dialog, "sent, with no call parked by the hold").toHaveAttribute("data-state", "done", { timeout: WAIT.sent })
	step("ragequit sent")
	expect(await releaseHeld(frame), "the page asked the wallet to simulate nothing that calls the hub").toBe(0)
	expect(
		{
			seals: await walletCalls(frame, "sealSpendRequest"),
			sendTx: await walletCalls(frame, "sendTx"),
			sealed: await walletCalls(frame, "sendSealedSpend"),
		},
		"the wallet built the ragequit once and was asked to send it once, sealed, never as a payload of the page's",
	).toEqual({ seals: 1, sendTx: sends.sendTx, sealed: sends.sealed + 1 })
	const [ragequit, ...more] = await submitted(frame)
	expect(more, "the ragequit, once").toEqual([])

	const client = stackClient(s)
	const [ticket, ...none] = await client.exitTickets({ payee })
	expect(none, "one ticket to the payee").toEqual([])
	expect(ticket).toMatchObject({ kind: "ragequit", payee, amount, label: o.label })
	if (!ticket || !ragequit) throw new Error("no ticket or no ragequit")
	expect(ticket.l2TxHash.toLowerCase(), "the ticket is this wallet's ragequit").toBe(ragequit.hash.toLowerCase())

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
}
