/**
 * The test-token deposit for a stack build. Nothing it sends comes from outside: the mint is built here
 * from the build's token and the owner alone, the approvals and the deposit are pool-client's checked
 * `PreparedDeposit`, and each goes out from the owner through the guarded wallet only as the next
 * unfinished step of an intent this port holds. A step is done once the chain shows what it is for.
 *
 * The asset binding only catches a deployment file that disagrees with the chain; that the token is the
 * test token is the release gate's check of its code.
 */
import { ERC20_ABI, PROCESSOR_PORTAL_ABI } from "@pp/bridge-core"
import {
	type DepositCall,
	freshHead,
	type PoolClient,
	PoolClientError,
	type PoolClientErrorCode,
	type PreparedDeposit,
} from "@pp/pool-client"
import {
	type Address,
	decodeFunctionData,
	encodeFunctionData,
	getAddress,
	type Hash,
	type Hex,
	hexToBigInt,
	hexToNumber,
	isAddress,
	isAddressEqual,
	numberToHex,
	type PublicClient,
} from "viem"
import type { DepositTarget, ListCaps } from "../../build/target"
import { BridgeFailure, isWalletRefusal, type UiCode } from "../errors"
import type { DepositIntent, DepositPort, DepositQuote, DepositSeen, DepositStep, DepositStepOutcome } from "../ports"
import type { StackL1 } from "./l1"
import { type MinedReceipt, receiptWithin, sendFromOwner } from "./owner-send"

const ENTRYPOINT_VIEWS = [
	{ type: "function", name: "poolVault", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
	{
		type: "function",
		name: "assets",
		stateMutability: "view",
		inputs: [{ name: "_asset", type: "address" }],
		outputs: [
			{
				name: "_config",
				type: "tuple",
				components: [
					{ name: "enabled", type: "bool" },
					{ name: "minAmount", type: "uint256" },
					{ name: "vettingFeeBPS", type: "uint256" },
					{ name: "maxRelayFee", type: "uint256" },
				],
			},
		],
	},
] as const

const VAULT_VIEWS = [
	{
		type: "function",
		name: "commitments",
		stateMutability: "view",
		inputs: [{ name: "_commitmentHash", type: "uint256" }],
		outputs: [{ name: "_createdAt", type: "uint256" }],
	},
] as const

/** The test token's open mint. */
const MINT_ABI = [
	{
		type: "function",
		name: "mint",
		stateMutability: "nonpayable",
		inputs: [
			{ name: "to", type: "address" },
			{ name: "amount", type: "uint256" },
		],
		outputs: [],
	},
] as const

/** `FeeCalculator.MAX_FEE_BPS`; the entrypoint rounds the fee down. */
const MAX_FEE_BPS = 10_000n

export interface DepositTerms {
	readonly token: Address
	readonly maxValue: bigint | null
	readonly listCaps: DepositPort["listCaps"]
}

/** `v` as a base-unit amount when it is a positive decimal string; `undefined` for anything else. */
const amountOf = (v: unknown): bigint | undefined => (typeof v === "string" && /^[1-9][0-9]*$/.test(v) ? BigInt(v) : undefined)

/** `c` when it is a test list's caps as a build carries them; `undefined` when it is malformed or missing. */
function listCapsOf(c: ListCaps | undefined): NonNullable<DepositPort["listCaps"]> | undefined {
	const valueCap = amountOf(c?.valueCap)
	const labelCap = c?.labelCap
	return valueCap !== undefined && typeof labelCap === "number" && Number.isSafeInteger(labelCap) && labelCap > 0
		? { valueCap, labelCap }
		: undefined
}

/**
 * The build's deposit, parsed as strictly as the manifest is.
 * @throws `DEPLOYMENT_MISMATCH` for a token that is no address, a bound or a cap that is no positive decimal or
 *   integer, caps missing or without a bound on each deposit, or a bound above the value cap
 */
export function depositTerms(t: DepositTarget | null): DepositTerms | null {
	if (t === null) return null
	const maxValue = t.maxValue === null ? null : amountOf(t.maxValue)
	const listCaps = t.listCaps === null ? null : listCapsOf(t.listCaps)
	if (!isAddress(t.token, { strict: false }) || maxValue === undefined || listCaps === undefined)
		throw new BridgeFailure("DEPLOYMENT_MISMATCH")
	// The list bounds each deposit within its total, so it never names caps without a bound, or a bound past them.
	if (listCaps !== null && (maxValue === null || maxValue > listCaps.valueCap)) throw new BridgeFailure("DEPLOYMENT_MISMATCH")
	return { token: getAddress(t.token), maxValue, listCaps }
}

export interface DepositDeps {
	owner: Address
	pool: Pick<PoolClient, "prepareDeposit">
	reads: Pick<PublicClient, "readContract" | "getTransactionReceipt" | "waitForTransactionReceipt" | "request">
	l1: Pick<StackL1, "settleWallet">
	timing: Parameters<typeof receiptWithin>[1]
	/** The manifest's pool and bridge. */
	manifest: { asset: Address; entrypoint: Address; poolVault: Address; portal: Address }
	terms: DepositTerms
	/** Whether the owner's session is still open; nothing is read or sent once it is not. */
	open: () => boolean
}

type Call = { readonly to: Address; readonly data: Hex }

interface Planned {
	readonly step: DepositStep
	readonly call: Call
	/**
	 * Whether the chain shows what the step is for in block `at`, its receipt's, read by hash as canonical:
	 * a node that lacks that block, or holds it off the canonical chain, throws.
	 */
	effect(at: Hash): Promise<boolean>
}

interface Intent {
	readonly plan: readonly Planned[]
	readonly debit: bigint
	/** The deposit's note commitment, which the vault records once the deposit lands. */
	readonly commitment: bigint
	next: number
	state: "open" | "running" | "ended"
	/**
	 * The highest block the page read for this deposit (its plan, a step's receipt, the allowance check, a nonce read, a
	 * look for it), or an earlier deposit of the page did. The allowance and nonce reads, this deposit's and a later
	 * one's, never go below it; `seek` and `landed` read at the head or receipt they are given.
	 */
	after: bigint
	/** The highest count of the owner's transactions the page saw around the deposit's handoff ({@link nonceBefore}, {@link nonceAfter}). */
	nonce?: number
}

const fail = (code: UiCode) => new BridgeFailure(code)

const raise = (intent: Intent, block: bigint) => {
	if (block > intent.after) intent.after = block
}

function live(d: DepositDeps): void {
	if (!d.open()) throw fail("SESSION_CLOSED")
}

/** Pins a read to one block, by hash and only while canonical; without a hash it reads the latest, as the planning reads do. */
const inBlock = (blockHash?: Hash) => (blockHash ? { blockHash, requireCanonical: true } : {})

const balanceOf = (d: DepositDeps, at?: Hash) =>
	d.reads.readContract({ address: d.terms.token, abi: ERC20_ABI, functionName: "balanceOf", args: [d.owner], ...inBlock(at) })

const allowance = (d: DepositDeps, at: Hash) =>
	d.reads.readContract({
		address: d.terms.token,
		abi: ERC20_ABI,
		functionName: "allowance",
		args: [d.owner, d.manifest.entrypoint],
		...inBlock(at),
	})

const inVault = async (d: DepositDeps, commitment: bigint, at?: Hash) =>
	(await d.reads.readContract({
		address: d.manifest.poolVault,
		abi: VAULT_VIEWS,
		functionName: "commitments",
		args: [commitment],
		...inBlock(at),
	})) !== 0n

/** The session's pool asset is the build's token, and the entrypoint's vault, its asset config and the portal's underlying all agree. */
async function assetConfig(d: DepositDeps) {
	const { token } = d.terms
	const { entrypoint, poolVault, asset, portal } = d.manifest
	if (!isAddressEqual(asset, token)) throw fail("DEPOSIT_ASSET_MISMATCH")
	const [vault, config, underlying] = await Promise.all([
		d.reads.readContract({ address: entrypoint, abi: ENTRYPOINT_VIEWS, functionName: "poolVault" }),
		d.reads.readContract({ address: entrypoint, abi: ENTRYPOINT_VIEWS, functionName: "assets", args: [token] }),
		d.reads.readContract({ address: portal, abi: PROCESSOR_PORTAL_ABI, functionName: "underlying" }),
	])
	if (!isAddressEqual(vault, poolVault) || !config.enabled || !isAddressEqual(underlying, token)) throw fail("DEPOSIT_ASSET_MISMATCH")
	return config
}

async function checked(d: DepositDeps, value: bigint) {
	live(d)
	if (typeof value !== "bigint" || value <= 0n) throw fail("DEPOSIT_AMOUNT_INVALID")
	if (d.terms.maxValue !== null && value > d.terms.maxValue) throw fail("DEPOSIT_ABOVE_MAXIMUM")
	const config = await assetConfig(d)
	if (value < config.minAmount) throw fail("DEPOSIT_BELOW_MINIMUM")
	return config
}

async function quote(d: DepositDeps, value: bigint): Promise<DepositQuote> {
	const config = await checked(d, value)
	const fee = (value * config.vettingFeeBPS) / MAX_FEE_BPS
	const debit = value + fee
	const balance = await balanceOf(d)
	return { value, fee, debit, balance, shortfall: debit > balance ? debit - balance : 0n }
}

const PREPARE_CODES: Partial<Record<PoolClientErrorCode, UiCode>> = {
	ARTIFACT_MISMATCH: "PROVING_FILES_FAILED",
	ASSET_NOT_ENABLED: "DEPOSIT_ASSET_MISMATCH",
	AMOUNT_OUT_OF_RANGE: "DEPOSIT_BELOW_MINIMUM",
	DEPOSIT_CHECK_FAILED: "DEPOSIT_CHECK_FAILED",
}

function prepareError(err: unknown): unknown {
	const code = err instanceof PoolClientError ? PREPARE_CODES[err.code] : undefined
	return code ? fail(code) : err
}

type Draft = Omit<Planned, "step"> & Omit<DepositStep, "id">

function mintDraft(d: DepositDeps, debit: bigint, shortfall: bigint): Draft {
	const data = encodeFunctionData({ abi: MINT_ABI, functionName: "mint", args: [d.owner, shortfall] })
	return { kind: "mint", amount: shortfall, call: { to: d.terms.token, data }, effect: async (at) => (await balanceOf(d, at)) >= debit }
}

const sameAddress = (a: string, b: Address) => isAddress(a, { strict: false }) && isAddressEqual(a, b)

function approveArgs(data: Hex): readonly [Address, bigint] {
	try {
		const decoded = decodeFunctionData({ abi: ERC20_ABI, data })
		if (decoded.functionName === "approve") return decoded.args
	} catch {}
	throw fail("DEPOSIT_CHECK_FAILED")
}

/** A prepared call, refused unless it is the owner's approval of the entrypoint on the token, or its deposit at the entrypoint. */
function preparedDraft(d: DepositDeps, p: PreparedDeposit, c: DepositCall): Draft {
	if (!sameAddress(c.from, d.owner)) throw fail("DEPOSIT_CHECK_FAILED")
	if (c.kind === "deposit") {
		if (!sameAddress(c.to, d.manifest.entrypoint)) throw fail("DEPOSIT_CHECK_FAILED")
		return { kind: "deposit", amount: p.value, call: c, effect: (at) => inVault(d, p.commitment, at) }
	}
	if (!sameAddress(c.to, d.terms.token)) throw fail("DEPOSIT_CHECK_FAILED")
	const [spender, amount] = approveArgs(c.data)
	if (!isAddressEqual(spender, d.manifest.entrypoint)) throw fail("DEPOSIT_CHECK_FAILED")
	return { kind: "approve", amount, call: c, effect: async (at) => (await allowance(d, at)) === amount }
}

/** Hardening, the last check before the wallet: approvals are none, the debit, or a zero reset then the debit. */
function exactShape(drafts: readonly Draft[], debit: bigint): boolean {
	const a = drafts.filter((x) => x.kind === "approve").map((x) => x.amount)
	return a.length === 0 || (a.length === 1 && a[0] === debit) || (a.length === 2 && a[0] === 0n && a[1] === debit)
}

/** 128 random bits: an intent id no page script can guess. */
function randomId(): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("")
}

async function prepare(d: DepositDeps, intents: Map<string, Intent>, value: bigint): Promise<DepositIntent> {
	await checked(d, value)
	const p = await d.pool.prepareDeposit(value).catch((err: unknown) => {
		throw prepareError(err)
	})
	const deposits = p.calls.filter((c) => c.kind === "deposit")
	if (p.value !== value || !isAddressEqual(p.asset, d.terms.token) || deposits.length !== 1 || p.calls.at(-1) !== deposits[0])
		throw fail("DEPOSIT_CHECK_FAILED")
	const balance = await balanceOf(d)
	const drafts = [...(balance < p.debit ? [mintDraft(d, p.debit, p.debit - balance)] : []), ...p.calls.map((c) => preparedDraft(d, p, c))]
	if (!exactShape(drafts, p.debit)) throw fail("DEPOSIT_CHECK_FAILED")
	const id = randomId()
	const plan = drafts.map(({ kind, amount, call, effect }, i): Planned => ({ step: { id: `${id}.${i}`, kind, amount }, call, effect }))
	// Never below a block an earlier intent of this page reached, so a backend behind its steps cannot answer for this one.
	const after = [...intents.values()].reduce((floor, i) => (i.after > floor ? i.after : floor), p.readAt)
	intents.set(id, { plan, debit: p.debit, commitment: p.commitment, next: 0, state: "open", after })
	return { id, value: p.value, fee: p.fee, debit: p.debit, steps: plan.map((s) => ({ ...s.step })) }
}

/** What a mined step came to: done only once its effect shows, which also accepts a replacement that did the same. */
async function settled(sent: Hash, receipt: MinedReceipt, p: Planned): Promise<DepositStepOutcome> {
	const txHash = receipt.hash
	if (receipt.status !== "success") return { status: "failed", code: "DEPOSIT_STEP_REVERTED", txHash }
	const shows = await p.effect(receipt.blockHash).catch(() => null)
	if (shows === null) return { status: "uncertain", txHash }
	if (shows) return { status: "done", txHash }
	const replaced = txHash.toLowerCase() !== sent.toLowerCase()
	return { status: "failed", code: replaced ? "DEPOSIT_STEP_REPLACED" : "DEPOSIT_EFFECT_FAILED", txHash }
}

/**
 * Hardening before the deposit step: the allowance must still be exactly the debit. It is read at the head, from a
 * request of its own, and never below `intent.after`, so a backend still behind the plan's or an approval's block
 * cannot answer from before it; the block it reads at becomes the floor of the reads after it.
 */
async function allowanceHolds(d: DepositDeps, intent: Intent): Promise<void> {
	const head = await freshHead(d.reads)
	const blockNumber = intent.after > head ? intent.after : head
	const args = [d.owner, d.manifest.entrypoint] as const
	const now = await d.reads.readContract({ address: d.terms.token, abi: ERC20_ABI, functionName: "allowance", args, blockNumber })
	raise(intent, blockNumber)
	if (now !== intent.debit) throw fail("DEPOSIT_ALLOWANCE_CHANGED")
}

const txCount = async (d: DepositDeps, at: Hex | "pending" | "latest") =>
	hexToNumber(await d.reads.request({ method: "eth_getTransactionCount", params: [d.owner, at] }))

/**
 * The nonce the deposit takes, as high as the endpoint shows it: the larger of the owner's mined count, read at the head and
 * never below `intent.after` so a backend behind the last approval cannot answer from before it, and the pending count.
 * A count too high only keeps Start again closed longer; one too low, from a transaction of the account the endpoint
 * has not seen, is the rule's stated limit.
 */
async function nonceBefore(d: DepositDeps, intent: Intent): Promise<number> {
	const [mined, pending] = await Promise.all([minedFromFloor(d, intent), txCount(d, "pending")])
	return Math.max(mined, pending)
}

/** The owner's mined count at the head, never below `intent.after`, which rises to the block read. */
async function minedFromFloor(d: DepositDeps, intent: Intent): Promise<number> {
	const head = await freshHead(d.reads)
	const at = intent.after > head ? intent.after : head
	const mined = await txCount(d, numberToHex(at))
	raise(intent, at)
	return mined
}

/**
 * Once the wallet has answered for the deposit: a transaction of the owner mined while its prompt was open (another
 * send, an EIP-7702 authorization) moved the nonce the deposit took up. The deposit itself, or a cancel of it, mined
 * before a late answer counts too, which only holds Start again until another transaction or a reload. Best effort,
 * since the deposit may be out: a failed read keeps the earlier nonce.
 */
async function nonceAfter(d: DepositDeps, intent: Intent): Promise<void> {
	// The latest count misses nothing its backend holds, even behind a lagging head; the floored one raises the floor.
	const counts = await Promise.all([txCount(d, "latest"), minedFromFloor(d, intent)].map((read) => read.catch(() => 0)))
	const mined = Math.max(...counts)
	if (intent.nonce !== undefined && mined > intent.nonce) intent.nonce = mined
}

type Sent = { outcome: DepositStepOutcome; block?: bigint }

/** One step's send, receipt and effect. Throws only while nothing can be out: before the handoff, at its refusal, or on the wallet's no. */
async function sendStep(d: DepositDeps, p: Planned, handoff: () => void, answered: () => Promise<void>): Promise<Sent> {
	const at = { handedOff: false, refused: false, refusal: undefined as unknown }
	let hash: Hash
	try {
		const guard = () => {
			try {
				handoff()
			} catch (err) {
				at.refused = true
				at.refusal = err
				throw err
			}
			at.handedOff = true
		}
		hash = await sendFromOwner(d.l1, d.owner, p.call, guard, d.open)
	} catch (err) {
		if (at.refused) throw at.refusal
		if (!at.handedOff || isWalletRefusal(err)) throw err
		await answered()
		return { outcome: { status: "uncertain" } }
	}
	await answered()
	const receipt = await receiptWithin(d.reads, d.timing, hash)
	if (receipt === null) return { outcome: { status: "uncertain", txHash: hash } }
	return { outcome: await settled(hash, receipt, p), block: receipt.blockNumber }
}

async function run(d: DepositDeps, intents: Map<string, Intent>, intentId: string, stepId: string, handoff: () => void) {
	live(d)
	const intent = intents.get(intentId)
	const p = intent?.state === "open" ? intent.plan[intent.next] : undefined
	if (intent === undefined || p === undefined || p.step.id !== stepId) throw fail("DEPOSIT_STEP_REFUSED")
	intent.state = "running"
	// Whatever the step ends in, a throw included, ends the intent for good; only a done step reopens it for the next.
	let sent: Sent
	try {
		if (p.step.kind === "deposit") {
			await allowanceHolds(d, intent)
			intent.nonce = await nonceBefore(d, intent)
		}
		sent = await sendStep(d, p, handoff, p.step.kind === "deposit" ? () => nonceAfter(d, intent) : async () => {})
	} finally {
		intent.state = "ended"
	}
	if (sent.block !== undefined) raise(intent, sent.block)
	if (sent.outcome.status === "done" && ++intent.next < intent.plan.length) intent.state = "open"
	return sent.outcome
}

function prepared(d: DepositDeps, intents: Map<string, Intent>, intentId: string): Intent {
	live(d)
	const intent = intents.get(intentId)
	if (intent === undefined) throw fail("DEPOSIT_STEP_REFUSED")
	return intent
}

async function landed(d: DepositDeps, intents: Map<string, Intent>, intentId: string, minedIn: Hash): Promise<boolean> {
	const intent = prepared(d, intents, intentId)
	// A receipt this endpoint lacks rejects: its node is behind a block another node already served.
	const { blockHash, blockNumber } = await d.reads.getTransactionReceipt({ hash: minedIn })
	if (typeof blockNumber === "bigint") raise(intent, blockNumber)
	return inVault(d, intent.commitment, blockHash)
}

async function readHead(d: DepositDeps): Promise<{ hash: Hash; number: bigint }> {
	const head = await d.reads.request({ method: "eth_getBlockByNumber", params: ["latest", false] })
	if (!head?.hash || !head.number) throw fail("RPC_FAILED")
	return { hash: head.hash, number: hexToBigInt(head.number) }
}

/**
 * The vault and the owner's mined count are read at block `at`, so a node behind it throws instead of answering from
 * before it, and the pending count after them, so a transaction mined since reads waiting, never absent. With nothing
 * waiting, the deposit is absent only once a mined transaction has used its nonce, so it can no longer land.
 */
async function seekAt(d: DepositDeps, intent: Intent, at: Hash): Promise<DepositSeen> {
	if (await inVault(d, intent.commitment, at)) return "landed"
	const pinned = { blockHash: at, requireCanonical: true }
	const mined = hexToNumber(await d.reads.request({ method: "eth_getTransactionCount", params: [d.owner, pinned] }))
	const pending = await txCount(d, "pending")
	if (pending < mined) throw fail("RPC_FAILED")
	if (pending > mined) return "waiting"
	return intent.nonce !== undefined && mined > intent.nonce ? "absent" : "unmined"
}

/**
 * `absent` stands only while the head is still the block it was read at once the pending count is in: a block mined or
 * replaced during the reads, which may hold the deposit or drop what hid it, is read again at the new head, once. A
 * lower head comes from a node behind the one that named the first, and reading there could miss the deposit.
 */
async function seek(d: DepositDeps, intents: Map<string, Intent>, intentId: string): Promise<DepositSeen> {
	const intent = prepared(d, intents, intentId)
	let at = await readHead(d)
	for (let tries = 0; tries < 2; tries++) {
		raise(intent, at.number)
		const seen = await seekAt(d, intent, at.hash)
		if (seen !== "absent") return seen
		const now = await readHead(d)
		if (now.hash === at.hash) return "absent"
		if (now.number < at.number) break
		at = now
	}
	throw fail("RPC_FAILED")
}

/** One port per session: its intents are this session's alone. */
export function depositPort(d: DepositDeps): DepositPort {
	const intents = new Map<string, Intent>()
	return {
		token: d.terms.token,
		maxValue: d.terms.maxValue,
		listCaps: d.terms.listCaps,
		quote: (value) => quote(d, value),
		prepare: (value) => prepare(d, intents, value),
		run: (intentId, stepId, handoff) => run(d, intents, intentId, stepId, handoff),
		landed: (intentId, minedIn) => landed(d, intents, intentId, minedIn),
		seek: (intentId) => seek(d, intents, intentId),
	}
}
