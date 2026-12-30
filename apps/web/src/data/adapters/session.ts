/**
 * The owner's session for a stack build, loaded on first sign-in: it carries the pool client, the
 * bridge client and snarkjs, which a page that never signs in does not download. The two sign-in
 * signatures go straight into `openBridgeSession` and are never stored. Until sign-out closes the
 * session or the page unloads, the pool client holds the pool's signature in memory to derive its
 * spend keys, and the bridge session the keys derived from the bridge-keys one, never that signature.
 *
 * Each proof is kept with the frozen attempt it was made under and spent once, only under that
 * attempt. A spend goes out through the guarded Ethereum client pinned to its attempt, and a claim
 * through the Aztec wallet of the connection it is bound to. The journal lives in the page's storage
 * under this app's own prefix, so `forget` can delete it without the session's keys.
 */
import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import type { ExecutionPayload } from "@aztec-labs/aztec.js/tx"
import {
	type BatchItem,
	type BridgeClient,
	type BridgeReceipt,
	type BridgeSession,
	checkPoolSignature,
	type ClientTiming,
	type BridgeRecordView as CoreRecordView,
	createBridgeClient,
	type KeyValueStore,
	openBridgeSession,
	type PreflightWallet,
	type PreparedBridgeSpend,
	parseStackManifest,
	prepareBridgeSpend,
	type SubmitOptions,
	sponsoredFpcAddress,
	withOneOutputSeed,
} from "@pp/bridge-core"
import { bridgeKeysTypedData } from "@pp/bridge-spec"
import { type ArtifactSource, PoolClientError, type PoolClientErrorCode, secretDerivationTypedData } from "@pp/pool-client"
import { createArtifacts } from "@pp/pool-client/circuits"
import {
	type Address,
	getAddress,
	type Hash,
	isAddressEqual,
	type PublicClient,
	TransactionNotFoundError,
	TransactionReceiptNotFoundError,
} from "viem"
import type { DepositTarget, StackManifestJson } from "../../build/target"
import { registeredBy } from "../capabilities"
import { CLAIMS_PER_TX } from "../../target"
import { BridgeFailure, type UiCode } from "../errors"
import { stopForVerdict } from "../signer-verdict"
import { loadOnce } from "../lazy"
import { parseAztecAddress } from "../parse"
import type {
	Attempt,
	BatchOutcome,
	BatchPort,
	ClaimChecked,
	ClaimHooks,
	L1TxState,
	Proved,
	Sent,
	Session,
	SessionPort,
	SubmitHooks,
	Timer,
} from "../ports"
import { type BridgeKey, bridgeKey, type ReceiptId, readsUnclaimed, sameClaim, shows } from "../receipt"
import type { AztecAddress, BridgeRecordView, RecoveredView } from "../stack-types"
import type { HeldWallet } from "../wallet/connector"
import { type AztecDeps, type AztecSend, boundTo, grantedPayload, registerScoped, sendThroughWallet, sponsoredBatch } from "./aztec"
import type { ClaimSealer } from "./claim-s1"
import { PROVED_CIRCUIT } from "./circuit"
import { type DepositDeps, depositPort, depositTerms } from "./deposit"
import type { StackL1 } from "./l1"
import { receiptWithin, sendFromOwner } from "./owner-send"
import { asPageError } from "./page-error"
import { bridgeTiming } from "./timing"
import { type DelegatingProver, delegatingProver, spawnWorker } from "./prover"

// The exits run over the same bridge-core, whose SponsoredFPC artifact the build lets only this chunk carry.
// Through this chunk, so the sealer, and the fee payer's artifact it reaches, stay in the chunk a session loads.
export { claimSealerFor } from "#claim-s1"
export { ragequitS1For } from "#ragequit-s1"
export { screenedS1For } from "#screened-s1"
export { screenedExitS1For } from "#screened-exit-s1"
export { exitClient, stackExits } from "./exits"
export { stackWithdraw } from "./withdraw"

/** Every journal key this app writes starts with this; nothing else in the page's storage does. */
export const JOURNAL_PREFIX = "pp.web.bridge."

export type PageStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">

export interface SessionDeps {
	/** As the build inlined it; parsed again here with the schema the build parsed it with. */
	manifest: StackManifestJson
	/** As the build inlined it; `null` gives sessions no deposit. */
	deposit: DepositTarget | null
	reads: Pick<
		PublicClient,
		| "getBalance"
		| "getBlockNumber"
		| "getTransaction"
		| "getTransactionReceipt"
		| "waitForTransactionReceipt"
		| "readContract"
		| "request"
	>
	prover: DelegatingProver
	/** Where pool-client fetches the pinned proving files: the page's own server. */
	artifacts: ArtifactSource
	l1: Pick<StackL1, "spendWallet" | "settleWallet">
	aztec: AztecDeps
	storage: PageStorage
	/** Tests pass their own four; otherwise bridge-core's, with one client over the manifest and the journal. */
	open?: typeof openBridgeSession
	checkPool?: typeof checkPoolSignature
	prepare?: typeof prepareBridgeSpend
	client?: BridgeClient
	/** `#claim-s1`'s for the manifest, which seals only where it names the enclave signer; claims publish no S1 without one. */
	sealer?: ClaimSealer
}

/** bridge-core's journal store, inside the app's prefix. */
export function journalStore(storage: PageStorage): KeyValueStore {
	return {
		getItem: (k) => storage.getItem(JOURNAL_PREFIX + k),
		setItem: (k, v) => storage.setItem(JOURNAL_PREFIX + k, v),
		removeItem: (k) => storage.removeItem(JOURNAL_PREFIX + k),
	}
}

function forgetJournal(storage: PageStorage): void {
	const keys: string[] = []
	for (let i = 0; i < storage.length; i++) {
		const k = storage.key(i)
		if (k?.startsWith(JOURNAL_PREFIX)) keys.push(k)
	}
	for (const k of keys) storage.removeItem(k)
}

/** `null` for viem's not-found error, which is an answer here; anything else is an RPC failure. */
const unlessMissing = (err: unknown): null => {
	if (err instanceof TransactionReceiptNotFoundError || err instanceof TransactionNotFoundError) return null
	throw err
}

async function receiptState(reads: SessionDeps["reads"], hash: Hash): Promise<L1TxState | null> {
	const receipt = await reads.getTransactionReceipt({ hash }).catch(unlessMissing)
	return receipt ? (receipt.status === "success" ? "mined" : "reverted") : null
}

export async function l1TxState(reads: SessionDeps["reads"], hash: Hash): Promise<L1TxState> {
	const state = await receiptState(reads, hash)
	if (state) return state
	const tx = await reads.getTransaction({ hash }).catch(unlessMissing)
	if (!tx) return "unknown"
	// A transaction already in a block was mined after its receipt was read, so the receipt is read again.
	return (tx.blockNumber !== null && (await receiptState(reads, hash))) || "pending"
}

const sdk = (a: AztecAddress) => SdkAddress.fromStringUnsafe(a)

function appAddress(value: unknown): AztecAddress {
	const parsed = parseAztecAddress(value)
	if (parsed === null) throw new BridgeFailure("RPC_INCONSISTENT")
	return parsed
}

const appView = (v: CoreRecordView): BridgeRecordView => ({ ...v, recipient: appAddress(v.recipient) })

/**
 * The calls preflight makes, on connection `epoch`'s wallet while it stays live, with a simulation
 * only of functions the grant allows for simulation. The bridge client keeps this object for the
 * send's last check, so a replaced connection fails that check instead of answering from its wallet.
 */
export function preflightWallet(d: Pick<AztecDeps, "current">, epoch: number): PreflightWallet {
	const live = (): HeldWallet => boundTo(d, epoch)
	return {
		getChainInfo: async () => live().wallet.getChainInfo(),
		getAccounts: async () => live().wallet.getAccounts(),
		async simulateTx(exec, opts) {
			const held = live()
			if (!grantedPayload(held, "simulation.transactions", exec)) throw new BridgeFailure("NOT_GRANTED")
			return held.wallet.simulateTx(exec, opts)
		},
	}
}

interface Known {
	receipt: BridgeReceipt
	recipient: AztecAddress
}

interface Ctx {
	s: BridgeSession
	deps: SessionDeps
	client: BridgeClient
	portal: `0x${string}`
	/** The pool asset the manifest's bridge carries. */
	asset: Address
	/** What a session's deposit is bound to; `null` where the build offers none. */
	deposit: Pick<DepositDeps, "manifest" | "terms"> | null
	/** Receipts by bridge and receipt: one id can carry receipts of several messages of its note. */
	known: Map<BridgeKey, Known>
	proofs: WeakMap<Proved, { spend: PreparedBridgeSpend; attempt: Attempt }>
	timing: ClientTiming
	warm: () => Promise<void>
	/** Present exactly where the build's claims publish an S1. */
	sealer: ClaimSealer | undefined
	registrationFloor: RegistrationFloor
}

/**
 * Per owner, for the page's life: the highest block a registration call the owner sent from this page mined at. A step
 * read below it can answer from before that call and ask for it again, which would revert and still cost gas. Only a
 * hash this page sent for the owner, answered by a receipt from the owner (a replacement included), raises it.
 */
export function registrationFloor() {
	const sent = new Map<string, string>()
	const mined = new Map<string, bigint>()
	return {
		sent(owner: Address, hash: Hash) {
			sent.set(hash.toLowerCase(), owner.toLowerCase())
		},
		/** Whether `receipt` is of a call the owner sent from this page; only then it raises the owner's floor. */
		mined(owner: Address, asked: Hash, receipt: { blockNumber: bigint; from?: Address }): boolean {
			const key = owner.toLowerCase()
			if (sent.get(asked.toLowerCase()) !== key || receipt.from?.toLowerCase() !== key) return false
			const floor = mined.get(key)
			if (floor === undefined || receipt.blockNumber > floor) mined.set(key, receipt.blockNumber)
			return true
		},
		/** `after`, raised to the owner's floor. */
		at(owner: Address, after: bigint | undefined): bigint | undefined {
			const floor = mined.get(owner.toLowerCase())
			return floor !== undefined && (after === undefined || after < floor) ? floor : after
		},
	}
}

type RegistrationFloor = ReturnType<typeof registrationFloor>

/** The pool client's refusals of a keystore this app cannot register in, in the page's codes. */
const REGISTRATION_CODES: Partial<Record<PoolClientErrorCode, UiCode>> = {
	KEYSTORE_MISMATCH: "KEYSTORE_MISMATCH",
	REGISTERED_TO_OTHER_KEYS: "KEYS_REGISTERED_ELSEWHERE",
}

/** Registration's calls go out from the owner through the injected wallet, never the demo sender. */
function registration(
	c: Ctx,
	live: () => void,
	open: () => boolean,
): Pick<Session, "registrationStep" | "sendRegistration" | "registrationReceipt"> {
	const { s, deps, timing } = c
	return {
		async registrationStep(after) {
			live()
			return s.pool.registrationStep(c.registrationFloor.at(s.l1Address, after)).catch((err: unknown) => {
				const code = err instanceof PoolClientError ? REGISTRATION_CODES[err.code] : undefined
				throw code ? new BridgeFailure(code) : err
			})
		},
		async sendRegistration(call, handoff) {
			live()
			if (!isAddressEqual(call.from, s.l1Address)) throw new BridgeFailure("REGISTER_FROM_OWNER")
			const hash = await sendFromOwner(deps.l1, s.l1Address, call, handoff, open)
			c.registrationFloor.sent(s.l1Address, hash)
			return hash
		},
		async registrationReceipt(hash) {
			const receipt = await receiptWithin(deps.reads, timing, hash)
			return receipt && c.registrationFloor.mined(s.l1Address, hash, receipt) ? receipt : null
		},
	}
}

const knownKey = (id: string, receipt: ReceiptId): BridgeKey => bridgeKey({ id, receipt })

async function records(c: Ctx): Promise<BridgeRecordView[]> {
	const views = (await c.client.records(c.s)).map(appView)
	for (const v of views) if (v.receipt) c.known.set(knownKey(v.id, v.receipt), { receipt: v.receipt, recipient: v.recipient })
	return views
}

async function recover(c: Ctx, recipient: AztecAddress): Promise<RecoveredView[]> {
	return (await c.client.recover(c.s, sdk(recipient))).map(({ id, step, ...receipt }) => {
		c.known.set(knownKey(id, receipt), { receipt, recipient })
		const { nullifier, amount, l1TxHash } = receipt
		return { id, nullifier, recipient, amount, l1TxHash, step, receipt }
	})
}

/** The record a verified receipt belongs to, from the journal, else from the chain; `undefined` when neither names its nullifier. */
async function viewOf(c: Ctx, receipt: BridgeReceipt, recipient: AztecAddress): Promise<BridgeRecordView | undefined> {
	const journal = await records(c)
	return bridgedView(c, receipt, journal, recipient) ?? bridgedView(c, receipt, [...journal, ...(await recover(c, recipient))], recipient)
}

/**
 * The receipt `shown` under record `id`, as the caller's row showed it, never another a read since cached under
 * the id; with none shown, the journal's, read now.
 */
async function knownOrRead(c: Ctx, id: string, shown: ReceiptId | undefined): Promise<Known> {
	const k = shown
		? (c.known.get(knownKey(id, shown)) ?? (await records(c).then(() => c.known.get(knownKey(id, shown)))))
		: (await records(c)).find((v): v is BridgeRecordView & Known => v.id === id && v.receipt !== undefined)
	if (!k) throw new BridgeFailure("NOT_CLAIMABLE")
	return { receipt: k.receipt, recipient: k.recipient }
}

async function prove(c: Ctx, a: Attempt): Promise<Proved> {
	const recipient = sdk(a.recipient)
	const spend = await (c.deps.prepare ?? prepareBridgeSpend)(c.s, { note: a.note, amount: a.amount, portal: c.portal, recipient }).catch(
		(err: unknown) => {
			throw asPageError(err)
		},
	)
	const proved = Object.freeze({ note: a.note, label: spend.change.label, amount: spend.amount, change: spend.change.value }) as Proved
	c.proofs.set(proved, { spend, attempt: a })
	return proved
}

/** Whether a spend waits on `beforeSpend`; with neither a sealer nor a pin, nothing is awaited before the take. */
const checksBeforeSpend = (c: Ctx): boolean => c.sealer !== undefined || c.deps.aztec.pin !== undefined

/**
 * Before anything is spent, whatever the client's preflight recorded: where claims need the enclave's S1, checks the
 * signer, since one that refuses this page would refuse the claim the spend pays for; then, where discovery is pinned,
 * pins the spend's wallet on connection `a.epoch`, a cached registration once the preflight pinned it. Called only for
 * proofs the spend would take, and before any is taken, so a failure, or a connection replaced while it ran, spends
 * nothing and keeps them.
 */
async function beforeSpend(c: Ctx, a: Attempt): Promise<void> {
	await c.sealer?.ready()
	if (!c.deps.aztec.pin) return
	await registerScoped(c.deps.aztec, boundTo(c.deps.aztec, a.epoch), ["token"])
	boundTo(c.deps.aztec, a.epoch)
}

/** Refuses a proof made under another attempt, or spent already, before anything reaches the bridge client. */
async function submit(c: Ctx, p: Proved, a: Attempt, on: SubmitHooks, o?: { acceptUncertain?: true }): Promise<BridgeRecordView> {
	// A proof the spend refuses is refused before any check.
	if (checksBeforeSpend(c) && c.proofs.get(p)?.attempt === a) await beforeSpend(c, a)
	const bound = c.proofs.get(p)
	c.proofs.delete(p)
	if (bound?.attempt !== a) throw new BridgeFailure("SPEND_MISMATCH")
	const wallet = c.deps.l1.spendWallet(a, on.handoff, on)
	const options: SubmitOptions = { onReprove: (code) => on.reproving(code), ...(o?.acceptUncertain ? { acceptUncertain: true } : {}) }
	const receipt = await c.client.submit(bound.spend, wallet, c.s, options).catch((err: unknown) => {
		throw asPageError(err)
	})
	// The receipt is a verified bridge event: a record not found, or not read, must not read as a step that sent nothing.
	const view = await viewOf(c, receipt, a.recipient).catch(() => undefined)
	if (!view) throw new BridgeFailure("MINED_UNREAD", { l1TxHash: receipt.l1TxHash })
	return view
}

const oneRun = (a: Attempt, b: Attempt) =>
	a.owner === b.owner &&
	a.sender === b.sender &&
	a.demo === b.demo &&
	a.recipient === b.recipient &&
	a.deployment === b.deployment &&
	a.chainId === b.chainId &&
	a.epoch === b.epoch

/** Whether `boundSpends` would take these proofs, read without taking any. */
const takeable = (c: Ctx, ps: readonly Proved[], attempts: readonly Attempt[]): boolean => {
	const [first] = attempts
	return (
		first !== undefined &&
		ps.length === attempts.length &&
		new Set(ps).size === ps.length &&
		attempts.every((a) => oneRun(a, first)) &&
		ps.every((p, i) => c.proofs.get(p)?.attempt === attempts[i])
	)
}

/** Each proof's spend, refused unless every proof answers for its own attempt, once, and the attempts are one run's. */
function boundSpends(c: Ctx, ps: readonly Proved[], attempts: readonly Attempt[]): PreparedBridgeSpend[] {
	const [first] = attempts
	if (!first || ps.length !== attempts.length || attempts.some((a) => !oneRun(a, first))) throw new BridgeFailure("SPEND_MISMATCH")
	return ps.map((p, i) => {
		const bound = c.proofs.get(p)
		c.proofs.delete(p)
		if (bound?.attempt !== attempts[i]) throw new BridgeFailure("SPEND_MISMATCH")
		return bound.spend
	})
}

function outcomeOf(item: BatchItem, note: bigint, view: BridgeRecordView | undefined): BatchOutcome {
	if (item.outcome === "bridged")
		return view
			? { note, outcome: "bridged", record: view }
			: { note, outcome: "uncertain", code: "MINED_UNREAD", l1TxHash: item.receipt.l1TxHash }
	const { outcome, code, l1TxHash, stale, revert } = item
	return {
		note,
		outcome,
		code,
		...(view ? { record: view } : {}),
		...(l1TxHash ? { l1TxHash } : {}),
		...(stale !== undefined ? { stale } : {}),
		...(revert ? { reason: revert } : {}),
	}
}

/**
 * A bridged item's record, from core's verified receipt: a view of the journal or `recover` that already
 * carries it (its amount and message, `shows`) as it stands, else one built from the receipt and the run's
 * `recipient` under the id they give the nullifier, registered as `records` registers one.
 * A journal view without it can be an earlier attempt's, of another amount or recipient. `undefined`
 * when no view names the nullifier.
 */
function bridgedView(c: Ctx, r: BridgeReceipt, views: readonly BridgeRecordView[], recipient: AztecAddress): BridgeRecordView | undefined {
	const mine = views.filter((v) => v.nullifier === r.nullifier)
	const carried = mine.find((v) => v.amount === r.amount && shows(r, v.receipt))
	const id = mine[0]?.id
	if (carried || id === undefined) return carried
	c.known.set(knownKey(id, r), { receipt: r, recipient })
	return { id, nullifier: r.nullifier, recipient, amount: r.amount, l1TxHash: r.l1TxHash, step: "mined", receipt: r }
}

/**
 * Each item with its note and record. Nothing past the send may throw, since the items already say what
 * happened: a bridged item whose record cannot be read is reported uncertain, which Check again places.
 */
async function outcomesOf(c: Ctx, items: readonly BatchItem[], notes: ReadonlyMap<bigint, bigint>, recipient: AztecAddress) {
	const views = await records(c).catch((): BridgeRecordView[] => [])
	const unread = items.some((i) => i.outcome === "bridged" && !views.some((v) => v.nullifier === i.nullifier))
	const all = unread ? [...views, ...(await recover(c, recipient).catch((): BridgeRecordView[] => []))] : views
	return items.map((item) =>
		outcomeOf(
			item,
			notes.get(item.nullifier) as bigint,
			item.outcome === "bridged" ? bridgedView(c, item.receipt, all, recipient) : all.find((v) => v.nullifier === item.nullifier),
		),
	)
}

async function submitBatch(c: Ctx, ps: readonly Proved[], attempts: readonly Attempt[], on: SubmitHooks): Promise<BatchOutcome[]> {
	if (checksBeforeSpend(c) && takeable(c, ps, attempts)) await beforeSpend(c, attempts[0] as Attempt)
	const spends = boundSpends(c, ps, attempts)
	const first = attempts[0] as Attempt
	const wallet = c.deps.l1.spendWallet(first, on.handoff, on)
	const items = await c.client.submitBatch(spends, wallet, c.s, { onReprove: (code) => on.reproving(code) }).catch((err: unknown) => {
		throw asPageError(err)
	})
	const notes = new Map(spends.map((s, i) => [s.nullifier, (attempts[i] as Attempt).note]))
	return outcomesOf(c, items, notes, first.recipient)
}

/**
 * A chunk, or a single claim, with a claimed record fails the wallet's simulation past the handoff, where the page
 * cannot tell it from a send, so each record must read unclaimed now with the receipt being claimed: claimable in the
 * journal, or among `recover`'s unclaimed bridges. The latter holds over a journal record
 * of an earlier attempt under the same id, which core reads against that attempt's amount and
 * recipient. A journal record read claimed refuses the chunk, since core drops it on that read, even
 * when `recover` failed, and the refusal names it only when it is this message's claim (the checked
 * recipient and amount, `sameClaim`); otherwise either read failing refuses it.
 */
async function assertUnclaimed(c: Ctx, chunk: readonly { id: string; receipt: BridgeReceipt }[], recipient: AztecAddress) {
	const [read, listed] = await Promise.allSettled([records(c), recover(c, recipient)])
	const views = read.status === "fulfilled" ? read.value : []
	const step = (id: string) => views.find((v) => v.id === id)?.step
	// Named claimed only as this message's claim: an earlier attempt under the id can name another recipient or amount.
	const same = ({ id, receipt: r }: (typeof chunk)[number]) =>
		views.some((v) => v.id === id && v.recipient === recipient && v.amount === r.amount && sameClaim(r, v.receipt))
	const claimed = chunk.filter((k) => step(k.id) === "claimed" && same(k)).map((k) => k.id)
	if (chunk.some((k) => step(k.id) === "claimed")) throw new BridgeFailure("NOT_CLAIMABLE", { claimed })
	for (const r of [read, listed]) if (r.status === "rejected") throw r.reason
	const open = listed.status === "fulfilled" ? listed.value : []
	if (chunk.some((k) => !readsUnclaimed(views, open, { ...k, recipient, amount: k.receipt.amount })))
		throw new BridgeFailure("NOT_CLAIMABLE", { claimed })
}

async function claimBatch(
	c: Ctx,
	ids: readonly string[],
	on: ClaimHooks,
	{ from, amounts, receipts: shown }: ClaimChecked,
	live: () => void,
): Promise<Sent> {
	if (ids.length === 0 || ids.length > CLAIMS_PER_TX || new Set(ids).size !== ids.length)
		throw new RangeError(`a claim batch carries 1 to ${CLAIMS_PER_TX} distinct records`)
	const known = await Promise.all(ids.map((id, i) => knownOrRead(c, id, shown[i])))
	const to = (known[0] as Known).recipient
	if (known.some((k) => k.recipient !== to)) throw new RangeError("a claim batch claims to one recipient")
	// A read since the caller's check can have replaced a cached receipt; the claim goes only as checked.
	if (to !== from || known.some((k, i) => k.receipt.amount !== amounts[i])) throw new BridgeFailure("NOT_CLAIMABLE")
	await assertUnclaimed(
		c,
		ids.map((id, i) => ({ id, receipt: (known[i] as Known).receipt })),
		from,
	)
	// Before the wallet sees it, an empty SponsoredFPC fails here rather than as a send that may be out. The fee
	// limit the wallet will declare is unknown until it builds the transaction, so only an empty sponsor is refused.
	await c.client.checkSponsor(0n)
	const parts = await Promise.all(known.map((k) => c.client.claimCall(c.s, k.receipt)))
	// The SponsoredFPC a single claim pays through, from bridge-core's own derivation. Each claim brought its own
	// output seed; the transaction carries one.
	const batch = await sponsoredBatch(appAddress((await sponsoredFpcAddress()).toString()), parts)
	const receipts = known.map((k) => k.receipt)
	// A session closed while the claim was prepared, as Forget this device closes it, asks the enclave nothing.
	live()
	const payload = c.sealer
		? await c.sealer.seal({ client: c.client, session: c.s, receipts, recipient: from, claims: batch })
		: withOneOutputSeed(batch, SdkAddress.fromStringUnsafe(c.deps.aztec.deployment.token))
	return sendClaims(c, on, from, receipts, payload)
}

/**
 * One claim transaction through the wallet. Where it publishes an S1, a wallet that cannot prove its anchor sent
 * nothing, and a landed one frees the claims' kept seed and anchor.
 */
async function sendClaims(
	c: Ctx,
	on: ClaimHooks,
	from: AztecAddress,
	receipts: readonly BridgeReceipt[],
	payload: ExecutionPayload,
): Promise<Sent> {
	const sealer = c.sealer
	const handoff = () => {
		// The seal's signing request awaited: a verdict on the signer written since stops the claim before the wallet has it.
		if (sealer) stopForVerdict(sealer.watch)
		on.handoff()
	}
	const send: AztecSend = { epoch: on.epoch, from, payload, contracts: registeredBy("claim"), handoff }
	const sent = await sendThroughWallet(c.deps.aztec, sealer ? { ...send, unsent: (err, kind) => sealer.unsent(err, kind) } : send)
	if (sent.status === "success") sealer?.landed(from, receipts)
	return sent
}

function batchPort(c: Ctx, live: () => void): BatchPort {
	return {
		async limits() {
			const { maxBatch } = await c.client.batchLimits()
			return { asset: c.asset, maxBatch }
		},
		async submit(ps, attempts, on) {
			live()
			return submitBatch(c, ps, attempts, on)
		},
		async claim(ids, on, checked) {
			live()
			return claimBatch(c, ids, on, checked, live)
		},
	}
}

const sendDeps = (c: Ctx): Pick<DepositDeps, "owner" | "pool" | "reads" | "l1" | "timing"> => ({
	owner: c.s.l1Address,
	pool: c.s.pool,
	reads: c.deps.reads,
	l1: c.deps.l1,
	timing: c.timing,
})

function stackSession(c: Ctx): Session {
	const { s, deps } = c
	let open = true
	const live = () => {
		if (!open) throw new BridgeFailure("SESSION_CLOSED")
	}
	return {
		owner: s.l1Address,
		...registration(c, live, () => open),
		notes: () => s.pool.notes(),
		nullifierOf: (commitment) => s.pool.nullifierOf(commitment),
		async preflight(recipient, epoch) {
			live()
			await c.client.preflight({ recipient: sdk(recipient), wallet: preflightWallet(deps.aztec, epoch) })
			// Before the Ethereum spend, since a claim needs both: a signer that answers this page, and a wallet pinned to
			// show the claim. The pin comes after the client's checks, so a wallet they refuse (another network, a missing
			// account) is never pinned.
			await c.sealer?.ready()
			if (deps.aztec.pin) await registerScoped(deps.aztec, boundTo(deps.aztec, epoch), ["token"])
		},
		warmUp: c.warm,
		async prove(a) {
			live()
			return prove(c, a)
		},
		cancelProve: () => deps.prover.cancel(),
		async submit(p, a, on, o) {
			live()
			return submit(c, p, a, on, o)
		},
		async waitClaimable({ id, receipt }, signal) {
			await c.client.waitClaimable((await knownOrRead(c, id, receipt)).receipt, { signal })
		},
		async claim(id, on, { from, amounts, receipts: shown }) {
			live()
			const { receipt, recipient } = await knownOrRead(c, id, shown[0])
			// A read since the record was shown (the pool's own poll) can replace the receipt cached for its transaction.
			if (recipient !== from || receipt.amount !== amounts[0]) throw new BridgeFailure("NOT_CLAIMABLE")
			await assertUnclaimed(c, [{ id, receipt }], from)
			// As in a batch: only an empty sponsor is sure to refuse the fee limit the wallet will declare.
			await c.client.checkSponsor(0n)
			const claims = await c.client.claimPayload(s, receipt)
			const receipts = [receipt]
			// As in a batch: a session closed meanwhile asks the enclave nothing.
			live()
			const payload = c.sealer ? await c.sealer.seal({ client: c.client, session: s, receipts, recipient, claims }) : claims
			return sendClaims(c, on, recipient, receipts, payload)
		},
		records: () => records(c),
		recover: (recipient) => recover(c, recipient),
		l1TxState: (hash) => l1TxState(deps.reads, hash),
		async ethBalance(after = 0n) {
			live()
			const head = await deps.reads.getBlockNumber()
			const at = head > after ? head : after
			return { wei: await deps.reads.getBalance({ address: s.l1Address, blockNumber: at }), at }
		},
		batch: batchPort(c, live),
		...(c.deposit ? { deposit: depositPort({ ...c.deposit, ...sendDeps(c), open: () => open }) } : {}),
		close() {
			open = false
			c.proofs = new WeakMap()
			c.known.clear()
		},
	}
}

/**
 * Fetches and checks the proved circuit's files, so the first proof does not wait on them. pool-client
 * reports a file that failed to load and one that broke its pin alike, as `ARTIFACT_MISMATCH`.
 */
async function warmUp(artifacts: ArtifactSource): Promise<void> {
	try {
		await createArtifacts(artifacts).ensure(PROVED_CIRCUIT)
	} catch (err) {
		throw err instanceof PoolClientError && err.code === "ARTIFACT_MISMATCH" ? new BridgeFailure("PROVING_FILES_FAILED") : err
	}
}

export function stackSessions(deps: SessionDeps): SessionPort {
	const open = deps.open ?? openBridgeSession
	const checkPool = deps.checkPool ?? checkPoolSignature
	const manifest = parseStackManifest(deps.manifest)
	const bridge = manifest.bridge
	if (!bridge) throw new BridgeFailure("DEPLOYMENT_MISMATCH")
	const timing = bridgeTiming(manifest)
	const client = deps.client ?? createBridgeClient({ manifest, journal: journalStore(deps.storage), timing })
	const terms = depositTerms(deps.deposit)
	const { asset, entrypoint, poolVault } = manifest.pool
	const deposit = terms && { terms, manifest: { asset: getAddress(asset), entrypoint, poolVault, portal: bridge.portal } }
	// Once per port, which the page makes once: every sign-in shares the files' first check.
	const warm = loadOnce(() => warmUp(deps.artifacts))
	// One per page: the kept seeds and anchors outlive a sign-out, as the claims they belong to do.
	const sealer = deps.sealer
	const floor = registrationFloor()
	return {
		async open({ owner, sign }) {
			const signature = await sign(secretDerivationTypedData(owner), "pool")
			// Before the second prompt: an account that cannot make the first signature is asked once, not twice.
			await checkPool(owner, signature)
			const keys = bridgeKeysTypedData({ l1Address: owner, chainId: manifest.chainId, portal: bridge.portal })
			const bridgeSignature = await sign(keys, "bridge")
			const s = await open({ manifest, l1Address: owner, signature, bridgeSignature, artifacts: deps.artifacts, prover: deps.prover })
			return stackSession({
				s,
				deps,
				client,
				portal: bridge.portal,
				asset: getAddress(asset),
				deposit,
				known: new Map(),
				proofs: new WeakMap(),
				timing,
				warm,
				registrationFloor: floor,
				sealer,
			})
		},
		// A mined bridge stays recoverable from the bridge-keys signature and the chain; an unmined record goes with the journal, and
		// every kept seed and anchor with them.
		forget: async () => {
			sealer?.forget()
			return forgetJournal(deps.storage)
		},
	}
}

let pageProver: DelegatingProver | undefined

/** The page's one prover; its worker starts on the first proof. */
export function proverFor(timer: Timer): DelegatingProver {
	pageProver ??= delegatingProver(
		spawnWorker(() => new Worker(new URL("./prover.worker.ts", import.meta.url), { type: "module" })),
		timer,
	)
	return pageProver
}
