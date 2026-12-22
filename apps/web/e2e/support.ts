/**
 * What the web specs share: the watch every test ends on (zero CSP violations, zero page errors), the
 * wallet frame and its control hook, the connect flow, the pool sign-in and a bridge claimed to the
 * connected account, exit tickets read apart from the page and their rows, a payee's asset on Ethereum,
 * and what a landed private exit may make public. A function passed to `evaluate` runs in the page, so
 * each one reaches its hook on its own.
 */
import type { AztecNode } from "@aztec-labs/aztec.js/node"
import { TxHash } from "@aztec-labs/aztec.js/tx"
import { computeFeePayerBalanceLeafSlot } from "@aztec-labs/protocol-contracts/fee-juice"
import type { Frame, Locator, Page } from "@playwright/test"
import { type BridgeClient, createBridgeClient, type ExitTicket, sponsoredFpcAddress } from "@pp/bridge-core"
import { exitCosigner } from "../src/data/adapters/exit-cosigner"
import { anvilKey } from "@pp/bridge-core/sandbox"
import type { L1WalletControl } from "@pp/e2e-kit/fixtures/l1-wallet.ts"
import { expect } from "@pp/e2e-kit/fixtures/test.ts"
import type { TestWalletControl } from "@pp/e2e-kit/test-wallet/globals"
import type { PoolNoteView } from "@pp/pool-client"
import { type Address, createPublicClient, erc20Abi, http } from "viem"
import { formatAmount, plainAmount } from "../src/ui/format"
import type { seededStack } from "./stack"

type Seeded = Awaited<ReturnType<typeof seededStack>>

declare global {
	interface Window {
		__ppCspViolations?: string[]
	}
}

export type Profile = "plain" | "full"

export interface Watch {
	/** Expects no violation since the last navigation and no page error since the watch began. */
	clean(): Promise<void>
}

/** Collects every policy violation each document reports from its first script on, and every page error. */
export async function watchPage(page: Page): Promise<Watch> {
	await page.addInitScript(() => {
		window.__ppCspViolations = []
		document.addEventListener("securitypolicyviolation", (e) => {
			window.__ppCspViolations?.push(`${e.effectiveDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}`)
		})
	})
	const errors: string[] = []
	page.on("pageerror", (err) => errors.push(err.message))
	return {
		async clean() {
			expect(await page.evaluate(() => window.__ppCspViolations), "CSP violations").toEqual([])
			expect(errors, "page errors").toEqual([])
		},
	}
}

/** The wallet document at `origin`. Discovery probes leave once answered, so the last one is the session's. */
export function walletFrame(page: Page, origin: string): Frame {
	const frame = page
		.frames()
		.filter((f) => f.url().startsWith(`${origin}/`))
		.at(-1)
	if (!frame) throw new Error(`no frame at ${origin}; frames: ${page.frames().map((f) => f.url())}`)
	return frame
}

/** Every transaction the wallet in `frame` handed the node since it booted. */
export function submitted(frame: Frame): ReturnType<TestWalletControl["submitted"]> {
	return frame.evaluate(() => {
		const control = window.__ppTestWallet
		if (!control) throw new Error("the wallet frame exposes no __ppTestWallet")
		return control.submitted()
	})
}

/** How many times `frame`'s wallet was asked for `method` since it loaded. */
export function walletCalls(frame: Frame, method: string): Promise<number> {
	return frame.evaluate((m) => {
		const control = window.__ppTestWallet
		if (!control) throw new Error("the wallet frame exposes no __ppTestWallet")
		return control.calls()[m] ?? 0
	}, method)
}

/**
 * Arms `frame`'s wallet: its next `method` call parks unanswered until `releaseHeld`, or with `pattern` its next one
 * whose serialized arguments contain it; a call that does not match runs as usual.
 */
export function holdNext(frame: Frame, method: string, pattern?: string): Promise<void> {
	return frame.evaluate(
		([m, p]) => {
			const control = window.__ppTestWallet
			if (!control) throw new Error("the wallet frame exposes no __ppTestWallet")
			control.holdNext(m, p)
		},
		[method, pattern] as const,
	)
}

/** Runs every call `frame`'s wallet holds as if it had never been held; how many there were. */
export function releaseHeld(frame: Frame): Promise<number> {
	return frame.evaluate(() => {
		const control = window.__ppTestWallet
		if (!control) throw new Error("the wallet frame exposes no __ppTestWallet")
		return control.release()
	})
}

/** Imports into `frame`'s wallet the account `secret` derives at salt 1, for the bridge; its address. */
export function addDedicatedAccount(frame: Frame, secret: `0x${string}`): Promise<string> {
	return frame.evaluate((s) => {
		const control = window.__ppTestWallet
		if (!control) throw new Error("the wallet frame exposes no __ppTestWallet")
		return control.addAccount(s, "1", true)
	}, secret)
}

/** Runs `method` of `frame`'s wallet control hook with `args`, all of them JSON. */
export function inWallet<
	M extends "completeAddress" | "sealValidityRequest" | "openResponse" | "consents" | "denyNextConsent" | "utility" | "sendAgain",
>(frame: Frame, method: M, ...args: Parameters<TestWalletControl[M]>): Promise<Awaited<ReturnType<TestWalletControl[M]>>> {
	return frame.evaluate(
		([m, a]) => {
			const control = window.__ppTestWallet
			if (!control) throw new Error("the wallet frame exposes no __ppTestWallet")
			return (control[m] as (...x: unknown[]) => unknown)(...a)
		},
		[method, args] as const,
	) as Promise<Awaited<ReturnType<TestWalletControl[M]>>>
}

/** Arms the session frame's wallet: its next grant leaves out the contract scope. */
export function declineNextGrant(frame: Frame): Promise<void> {
	return frame.evaluate(() => {
		const control = window.__ppTestWallet
		if (!control) throw new Error("the wallet frame exposes no __ppTestWallet")
		return control.declineNextGrant()
	})
}

export interface WalletChoice {
	profile: Profile
	origin: string
	/** An account the grant must list. */
	account: string
	/** Runs while the emoji grid shows: the session frame exists and has not been asked for its grant. */
	whileVerifying?: (frame: Frame) => Promise<void>
}

export const walletOption = (page: Page, profile: Profile) =>
	page.locator(`[data-testid="wallet-option"][data-wallet-id="test-wallet-${profile}"]`)

/** Opens the connect dialog and connects `o.profile`; returns the session frame. */
export async function connectWallet(page: Page, o: WalletChoice): Promise<Frame> {
	await page.getByTestId("connect-button").click()
	return chooseWallet(page, o)
}

/** From the open dialog: the secure channel, the emoji check, then the granted account. */
export async function chooseWallet(page: Page, o: WalletChoice): Promise<Frame> {
	await walletOption(page, o.profile).click()
	await expect(page.getByTestId("emoji-cell")).toHaveCount(9)
	const frame = walletFrame(page, o.origin)
	await o.whileVerifying?.(frame)
	await page.getByTestId("emoji-confirm").click()
	await expect(page.locator(`[data-testid="aztec-account"][data-address="${o.account.toLowerCase()}"]`)).toBeVisible()
	return frame
}

/** The bridge form of `commitment`'s row with `amount` typed in. */
export async function openForm(page: Page, commitment: bigint, amount: string) {
	await page.locator(`[data-testid="note-row"][data-commitment="${commitment}"]`).getByRole("button", { name: "Bridge to Aztec" }).click()
	const form = page.getByTestId("bridge-form")
	await form.getByLabel(/Amount to bridge/).fill(amount)
	return form
}

/** Signs in to the pool as the Ethereum wallet's selected account, its owner, and waits for a note. */
export async function signInToPool(page: Page): Promise<void> {
	await page.getByTestId("eth-sign-in").click()
	await expect(page.getByTestId("note-row").first()).toBeVisible()
}

/** A row's amount, which `Amount` renders as the figure followed by the symbol in a `small`. */
export const amountOf = (row: Locator) => row.locator("span:has(> small)")

/** Logs how long each step took since the previous one (`start` resets), so a spec's waits stay sized from measurements. */
export function stepLog(spec: string): (name: string) => void {
	let last = Date.now()
	return (name) => {
		const now = Date.now()
		if (name !== "start") console.log(`[${spec}] ${name}: ${((now - last) / 1000).toFixed(2)} s`)
		last = now
	}
}

export interface ClaimedLabel {
	/** The connected wallet's session frame. */
	frame: Frame
	/** The bridged label's row, once it shows the claimed amount. */
	row: Locator
}

/**
 * From a fresh page: signs in as the stack's user, connects `o.wallet`, bridges `o.amount` of `o.note`
 * from the build's demo sender and claims it to the wallet's account.
 */
export async function bridgeAndClaim(
	page: Page,
	o: {
		s: Seeded
		note: PoolNoteView
		amount: bigint
		wallet: WalletChoice
		l1: Pick<L1WalletControl, "setAccount">
		step(name: string): void
		wait: { claimable: number; claimed: number }
	},
): Promise<ClaimedLabel> {
	const screen = page.getByTestId("bridge-screen")
	await page.goto("/")
	await o.l1.setAccount(anvilKey(o.s.stack.accounts.user.index))
	await signInToPool(page)
	const frame = await connectWallet(page, o.wallet)
	const form = await openForm(page, o.note.commitment, plainAmount(o.amount, o.s.decimals))
	await form.getByRole("button", { name: "Send from the local dev account" }).click()
	o.step("start")
	await form.getByRole("button", { name: "Bridge to Aztec" }).click()
	await expect(screen).toHaveAttribute("data-step", "claimable", { timeout: o.wait.claimable })
	o.step("claimable")
	await screen.getByRole("button", { name: "Claim on Aztec" }).click()
	await expect(screen).toHaveAttribute("data-step", "claimed", { timeout: o.wait.claimed })
	o.step("claimed")
	await screen.getByRole("button", { name: "Back to balances" }).last().click()
	const row = page.locator(`[data-testid="label-row"][data-label="${o.note.label}"]`)
	await expect(amountOf(row)).toHaveText(`${formatAmount(o.amount, o.s.decimals)}${o.s.symbol}`, { timeout: 30_000 })
	return { frame, row }
}

/** Bridge-core's client on the stack, reading tickets from the chain apart from the page; its journal lives as long as the test. */
export function stackClient(s: Seeded): BridgeClient {
	const m = new Map<string, string>()
	const journal = {
		getItem: (k: string) => m.get(k) ?? null,
		setItem: (k: string, v: string) => void m.set(k, v),
		removeItem: (k: string) => void m.delete(k),
	}
	return createBridgeClient({ manifest: s.manifest, journal, cosigner: exitCosigner(s.manifest) })
}

/** The Exits screen's row for `ticket`, keyed as the screen keys it: deployment, transaction, message index. */
export function exitRow(page: Page, s: Seeded, ticket: ExitTicket): Locator {
	const deployment = `${s.manifest.chainId}:${s.manifest.bridge.portal}:${s.manifest.bridge.hub}`.toLowerCase()
	return page.locator(`[data-testid="exit-row"][data-key="${deployment}:${ticket.l2TxHash}:${ticket.messageIndexInTx}"]`)
}

/** What `holder` holds of the pool's asset on Ethereum. */
export function assetBalance(s: Seeded, holder: Address): Promise<bigint> {
	const reads = createPublicClient({ transport: http(s.manifest.l1Rpc), ccipRead: false })
	return reads.readContract({ address: s.manifest.pool.asset, abi: erc20Abi, functionName: "balanceOf", args: [holder] })
}

/**
 * Fails unless the landed private exit `hash` published no public log but the hub's `tickets` tickets,
 * named `account` in none, and wrote no public data but the SponsoredFPC's fee balance.
 */
export async function expectNoAccountInPublic(node: AztecNode, hash: string, hub: string, account: string, tickets = 1): Promise<void> {
	const effect = await node.getTxEffect(TxHash.fromString(hash))
	if (!effect) throw new Error(`the node has no effect for ${hash}`)
	const logs = effect.data.publicLogs
	expect(
		logs.map((l) => l.contractAddress.toString().toLowerCase()),
		"the hub's tickets are the only public logs",
	).toEqual(Array.from({ length: tickets }, () => hub.toLowerCase()))
	for (const l of logs)
		expect(
			l.fields.map((f) => f.toBigInt()),
			"no public log names the account",
		).not.toContain(BigInt(account))
	const feeLeaf = await computeFeePayerBalanceLeafSlot(await sponsoredFpcAddress())
	const writes = effect.data.publicDataWrites
	expect(writes.length, "the sponsor's fee is written").toBeGreaterThan(0)
	expect(
		writes.every((w) => w.leafSlot.equals(feeLeaf)),
		"the sponsor's fee balance is the only public write",
	).toBe(true)
}
