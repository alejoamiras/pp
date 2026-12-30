/**
 * The fixture bridge session. It keeps the rules the driver depends on (a preflight bound to its
 * recipient for 10 minutes and consumed by a send, a proof spent once and only under the attempt it
 * was made for, at most two internal re-proofs, the journal's
 * `IN_FLIGHT` and `UNCERTAIN` for an earlier attempt, the send going through the guarded wallet so
 * `handoff` runs first, a journal record written before the send and restored on a refusal), and holds
 * the signature it was opened with in its closure only. A batch keeps the same rules for every note it
 * carries, and its notes share one transaction hash.
 */
import { MAX_BATCH, MULTICALL3 } from "@pp/bridge-core/batch"
import { type Address, type Hash, type Hex, isAddressEqual, type TypedDataDefinition } from "viem"
import type { AztecAddress, BridgeRecordView, PoolNoteView, RecoveredView, RegistrationCall, RegistrationStep } from "../stack-types"
import { SPONSORED_CALLS_PER_TX } from "../chunks"
import { BridgeFailure, ProviderError, providerCode, type UiCode } from "../errors"
import { parseAztecAddress } from "../parse"
import type { Attempt, BatchOutcome, BatchPort, ClaimHooks, Proved, Sent, Session, SessionPort, SignStep, SubmitHooks } from "../ports"
import { type Eip1193Provider, guardedProvider } from "../wallet/guarded-provider"
import { fixtureDeposit } from "./deposit"
import { readGate, sendingWallet } from "./faults"
import { ACCOUNTS, FIXTURE_ASSET, type FixtureBridge, type FixtureNote } from "./seed"
import type { World } from "./world"

const PREFLIGHT_MS = 10 * 60_000
const MAX_REPROOFS = 2

const never = <T>() => new Promise<T>(() => {})
const fail = (code: string): never => {
	throw new BridgeFailure(code as UiCode)
}

/** A different pairing per note, so ids and nullifiers never collide. */
export const nullifierOf = (commitment: bigint): bigint => commitment * 7919n + 104_729n
const idOf = (note: bigint) => `fx-${nullifierOf(note).toString(16)}`

/** The fixture world's stand-in for each sign-in payload, one per step as the stack's port asks them. */
function typedData(owner: Address, chainId: number, step: SignStep): TypedDataDefinition {
	return {
		domain: { name: "pp fixtures", version: "1", chainId },
		types: {
			Derive: [
				{ name: "owner", type: "address" },
				{ name: "step", type: "string" },
			],
		},
		primaryType: "Derive",
		message: { owner, step },
	}
}

const SIGNATURE_SHAPE = /^0x[0-9a-fA-F]{128,130}$/

function stepOf(w: World, b: FixtureBridge): BridgeRecordView["step"] {
	if (b.state === "reverted") return { error: "REVERTED" }
	if (b.state === "claimed") return "claimed"
	if (b.state === "pending" || b.state === "sent") return "submitted"
	return minedStep(w, b)
}

/** A mined, unclaimed bridge's step: claimable once Aztec has passed the block its message landed in. */
function minedStep(w: World, b: FixtureBridge): RecoveredView["step"] {
	return w.aztecBlock() > b.minedAtAztecBlock ? "claimable" : "mined"
}

function view(w: World, b: FixtureBridge): BridgeRecordView {
	return {
		id: b.id,
		nullifier: b.nullifier,
		recipient: b.recipient,
		amount: b.amount,
		step: stepOf(w, b),
		...(b.l1TxHash ? { l1TxHash: b.l1TxHash } : {}),
	}
}

interface Ctx {
	w: World
	provider: Eip1193Provider
	owner: Address
	preflights: Map<AztecAddress, number>
	/** The enclave signer's check, where the page has one: at the recipient check, before each spend and each claim. */
	signer: (() => Promise<unknown>) | undefined
}

function upsertBridge(w: World, b: FixtureBridge): void {
	w.update((s) => {
		s.bridges = [...s.bridges.filter((x) => x.id !== b.id), b]
	})
}

/** Puts back the note's record as it stood before a send, or none. */
function restore(w: World, note: bigint, before: FixtureBridge | undefined): void {
	w.update((s) => {
		s.bridges = [...s.bridges.filter((b) => b.id !== idOf(note)), ...(before ? [before] : [])]
	})
}

function journalled(c: Ctx, a: Attempt, note: FixtureNote, state: FixtureBridge["state"], l1TxHash?: Hex): FixtureBridge {
	return {
		id: idOf(a.note),
		owner: c.owner,
		note: a.note,
		nullifier: nullifierOf(a.note),
		recipient: a.recipient,
		label: note.label,
		amount: a.amount,
		...(l1TxHash ? { l1TxHash } : {}),
		state,
		minedAtAztecBlock: c.w.aztecBlock(),
	}
}

interface Spend {
	a: Attempt
	note: FixtureNote
}

/** Mines `spends` in one Ethereum block under one hash. */
function mineAll(c: Ctx, spends: readonly Spend[], l1TxHash: Hex): FixtureBridge[] {
	const bridges = spends.map(({ a, note }) => journalled(c, a, note, "mined", l1TxHash))
	const changes = spends.map(() => BigInt(c.w.nextHex(31)))
	c.w.update((s) => {
		s.l1Block++
		spends.forEach(({ a, note }, i) => {
			note.status = "spent"
			// The change keeps the label and its approval; a whole-note bridge leaves it at 0.
			s.notes.push({ commitment: changes[i] as bigint, label: note.label, value: note.value - a.amount, status: "approved" })
		})
	})
	for (const b of bridges) upsertBridge(c.w, b)
	return bridges
}

const mine = (c: Ctx, a: Attempt, note: FixtureNote, l1TxHash: Hex): FixtureBridge =>
	mineAll(c, [{ a, note }], l1TxHash)[0] as FixtureBridge

/** The journal's answer for an earlier attempt of the note. */
function checkPrior(w: World, a: Attempt, o?: { acceptUncertain?: true }): void {
	const prior = w.s.bridges.find((b) => b.id === idOf(a.note))
	if (prior?.state === "sent") fail("IN_FLIGHT")
	if (prior?.state === "pending" && !o?.acceptUncertain) fail("UNCERTAIN")
}

function checkSubmit(c: Ctx, a: Attempt, o?: { acceptUncertain?: true }): void {
	const { w } = c
	if (w.s.walletChain !== a.chainId) fail("CHAIN_MISMATCH")
	if (a.deployment !== w.deployment.id) fail("DEPLOYMENT_MISMATCH")
	if (isAddressEqual(a.sender, c.owner)) fail("SENDER_IS_OWNER")
	if ((c.preflights.get(a.recipient) ?? -1) < w.timer.now()) fail("PREFLIGHT_REQUIRED")
	const fault = w.takeFault("submit")
	const note = w.s.notes.find((n) => n.commitment === a.note)
	// The journal's answer for an earlier attempt that left no hash, so the page reads it back the same way.
	if (fault === "UNCERTAIN" && note) upsertBridge(w, journalled(c, a, note, "pending"))
	if (fault !== null) fail(fault)
	checkPrior(w, a, o)
}

async function reprove(w: World, on: SubmitHooks): Promise<void> {
	for (let i = 0; ; i++) {
		const stale = w.takeReprove()
		if (stale === null) return
		if (i === MAX_REPROOFS) throw new BridgeFailure("STALE", { stale })
		on.reproving(stale)
		// The re-proof yields, so a wallet change can land while it is held.
		await Promise.resolve()
	}
}

async function submit(c: Ctx, a: Attempt, on: SubmitHooks, o?: { acceptUncertain?: true }): Promise<BridgeRecordView> {
	const { w } = c
	checkSubmit(c, a, o)
	await reprove(w, on)
	if ((c.preflights.get(a.recipient) ?? -1) < w.timer.now()) fail("PREFLIGHT_REQUIRED")
	c.preflights.delete(a.recipient)
	const note = w.s.notes.find((n) => n.commitment === a.note)
	if (note?.status !== "approved" || note.value < a.amount) return fail("CONSUMED_ELSEWHERE")
	const sendFault = w.takeFault("send")
	const wallet = guardedProvider(sendingWallet(c.provider, sendFault, w.takeHang("send")), on.handoff)
	const before = w.s.bridges.find((b) => b.id === idOf(a.note))
	// Journalled before the wallet is asked, so a reload mid-send still knows a bridge may be out.
	upsertBridge(w, journalled(c, a, note, "pending"))
	let hash: Hex
	try {
		hash = (await wallet.request({ method: "eth_sendTransaction", params: [{ from: a.sender, to: w.deployment.portal }] })) as Hex
	} catch (err) {
		// A refusal before broadcast leaves the journal as it was; any other failure may have sent.
		if (providerCode(err) === 4001) restore(w, a.note, before)
		throw err
	}
	// The journal gains the hash when the wallet returns it; the receipt comes after.
	upsertBridge(w, journalled(c, a, note, "sent", hash))
	on.sent(hash)
	// bridge-core waits for the receipt, which this transaction never gets.
	if (sendFault === "PENDING") return never()
	if (sendFault === "REVERTED") {
		// A revert settles this send only: an unconfirmed earlier one may still land, so its record stays
		// the note's, and later submits still need the override until the chain shows the event.
		if (before?.state === "pending") restore(w, a.note, before)
		else upsertBridge(w, journalled(c, a, note, "reverted", hash))
		w.update((s) => void s.l1Block++)
		throw new BridgeFailure("REVERTED", { l1TxHash: hash, stale: null })
	}
	return view(w, mine(c, a, note, hash))
}

const bridgeOf = (w: World, a: Attempt): FixtureBridge => w.s.bridges.find((b) => b.id === idOf(a.note)) as FixtureBridge

/** Each note of a batch once its one transaction may be out, as bridge-core reports it. */
function settleBatch(c: Ctx, spends: readonly Spend[], hash: Hex, fault: string | null): BatchOutcome[] {
	const { w } = c
	const unsure = ({ a }: Spend): BatchOutcome => ({
		note: a.note,
		outcome: "uncertain",
		code: "UNCERTAIN",
		l1TxHash: hash,
		record: view(w, bridgeOf(w, a)),
	})
	// bridge-core's receipt wait ends, and each note stays uncertain with the hash.
	if (fault === "PENDING") return spends.map(unsure)
	if (fault !== "REVERTED" && fault !== "COPIED")
		return mineAll(c, spends, hash).map((b, i) => ({ note: (spends[i] as Spend).a.note, outcome: "bridged", record: view(w, b) }))
	// A copier lands the first spend alone, under its own hash, before the batch, which then reverts whole.
	const copied = fault === "COPIED" ? mineAll(c, spends.slice(0, 1), w.nextHex(32)) : []
	const rest = spends.slice(copied.length)
	for (const { a, note } of rest) upsertBridge(w, journalled(c, a, note, "reverted", hash))
	w.update((s) => void s.l1Block++)
	return [
		...copied.map((b): BatchOutcome => ({ note: b.note, outcome: "bridged", record: view(w, b) })),
		...rest.map(({ a }): BatchOutcome => {
			const record = view(w, bridgeOf(w, a))
			return { note: a.note, outcome: "open", code: "REVERTED", l1TxHash: hash, stale: null, record }
		}),
	]
}

/** As `submit`, for 2 to `MAX_BATCH` notes in one Multicall3 transaction: each note checked and journalled, one wallet request. */
async function submitBatch(c: Ctx, attempts: readonly Attempt[], on: SubmitHooks): Promise<BatchOutcome[]> {
	const { w } = c
	const [first] = attempts
	if (!first || attempts.length < 2 || attempts.length > MAX_BATCH) return fail("SPEND_MISMATCH")
	checkSubmit(c, first)
	for (const a of attempts.slice(1)) checkPrior(w, a)
	await reprove(w, on)
	if ((c.preflights.get(first.recipient) ?? -1) < w.timer.now()) fail("PREFLIGHT_REQUIRED")
	c.preflights.delete(first.recipient)
	const spends = attempts.map((a): Spend => {
		const note = w.s.notes.find((n) => n.commitment === a.note)
		return note?.status === "approved" && note.value >= a.amount ? { a, note } : fail("CONSUMED_ELSEWHERE")
	})
	const fault = w.takeFault("send")
	const wallet = guardedProvider(sendingWallet(c.provider, fault, w.takeHang("send")), on.handoff)
	const before = attempts.map((a) => w.s.bridges.find((b) => b.id === idOf(a.note)))
	for (const { a, note } of spends) upsertBridge(w, journalled(c, a, note, "pending"))
	let hash: Hex
	try {
		hash = (await wallet.request({ method: "eth_sendTransaction", params: [{ from: first.sender, to: MULTICALL3 }] })) as Hex
	} catch (err) {
		// bridge-core restores every record only on the wallet's no; any other failure may have sent, so each stays hashless.
		if (providerCode(err) !== 4001)
			return spends.map(({ a }) => ({ note: a.note, outcome: "uncertain", code: "UNCERTAIN", record: view(w, bridgeOf(w, a)) }))
		for (const [i, a] of attempts.entries()) restore(w, a.note, before[i])
		throw err
	}
	for (const { a, note } of spends) upsertBridge(w, journalled(c, a, note, "sent", hash))
	on.sent(hash)
	return settleBatch(c, spends, hash, fault)
}

/** One Aztec transaction claiming every record in `ids`; each must be claimable. */
async function claimAll(c: Ctx, ids: readonly string[], on: ClaimHooks): Promise<Sent> {
	const { w } = c
	const bridges = ids.map((id) => w.s.bridges.find((x) => x.id === id && x.owner === c.owner))
	if (bridges.some((b) => !b || stepOf(w, b) !== "claimable")) return fail("NOT_CLAIMABLE")
	await c.signer?.()
	const fault = w.takeFault("claim")
	await Promise.resolve()
	on.handoff()
	if (w.takeHang("claim")) return never()
	if (fault === "REJECTED") throw new ProviderError(4001, "Transaction rejected by user")
	const txHash = w.nextHex(32)
	w.update((s) => void s.sent.aztec++)
	if (fault === "DROPPED") return { txHash, status: "dropped" }
	if (fault === "UNCONFIRMED") return { txHash, status: "unconfirmed" }
	if (fault === "REVERTED")
		return { txHash, status: "reverted", block: w.aztecBlock(), reason: "claim_from_pool: message already consumed" }
	w.update((s) => {
		for (const b of bridges as FixtureBridge[]) {
			b.state = "claimed"
			s.aztecNotes.push({ owner: b.recipient, label: b.label, value: b.amount })
		}
	})
	return { txHash, status: "success" }
}

const claim = (c: Ctx, id: string, on: ClaimHooks): Promise<Sent> => claimAll(c, [id], on)

function batchPort(c: Ctx, proofs: WeakMap<Proved, Attempt>, live: () => void): BatchPort {
	const { w } = c
	return {
		async limits() {
			live()
			return { asset: FIXTURE_ASSET, maxBatch: MAX_BATCH }
		},
		async submit(ps, attempts, on) {
			live()
			if (ps.length === attempts.length && ps.every((p, i) => proofs.get(p) === attempts[i])) await c.signer?.()
			const bound = ps.map((p) => {
				const a = proofs.get(p)
				proofs.delete(p)
				return a
			})
			const [first] = attempts
			const oneRun = attempts.every((a) => a.sender === first?.sender && a.recipient === first.recipient)
			if (ps.length !== attempts.length || !oneRun || bound.some((a, i) => a !== attempts[i])) fail("SPEND_MISMATCH")
			return submitBatch(c, attempts, on)
		},
		async claim(ids, on, { from, amounts }) {
			live()
			if (ids.length === 0 || ids.length > SPONSORED_CALLS_PER_TX || new Set(ids).size !== ids.length)
				throw new RangeError(`a claim batch carries 1 to ${SPONSORED_CALLS_PER_TX} distinct records`)
			const bridges = ids.map((id) => w.s.bridges.find((b) => b.id === id))
			if (new Set(bridges.map((b) => b?.recipient)).size !== 1) throw new RangeError("a claim batch claims to one recipient")
			if (bridges.some((b, i) => b?.recipient !== from || b.amount !== amounts[i])) throw new BridgeFailure("NOT_CLAIMABLE")
			// As the stack's check before the wallet: one journal read, whose claimed records the refusal names.
			const views = journal(c)
			const claimed = ids.filter((id) => views.some((v) => v.id === id && v.step === "claimed"))
			if (claimed.length > 0) throw new BridgeFailure("NOT_CLAIMABLE", { claimed })
			return claimAll(c, ids, on)
		},
	}
}

/** The journal as bridge-core reads it: a claimed record is reported by the read that sees it, then dropped. */
function journal(c: Ctx): BridgeRecordView[] {
	const { w } = c
	const mine = w.s.bridges.filter((b) => b.owner === c.owner && !b.forgotten)
	const views = mine.map((b) => view(w, b))
	const claimed = new Set(mine.filter((b) => b.state === "claimed"))
	if (claimed.size > 0)
		w.update((s) => {
			s.bridges = s.bridges.map((b) => (claimed.has(b) ? { ...b, forgotten: true } : b))
		})
	return views
}

function waitClaimable(c: Ctx, id: string, signal: AbortSignal): Promise<void> {
	const { w } = c
	return new Promise<void>((resolve, reject) => {
		const b = w.s.bridges.find((x) => x.id === id && x.owner === c.owner && (x.state === "mined" || x.state === "claimed"))
		if (!b) return reject(new BridgeFailure("NOT_CLAIMABLE"))
		signal.addEventListener("abort", () => reject(signal.reason), { once: true })
		void w.until(() => stepOf(w, b) !== "mined", signal).then(resolve)
	})
}

function notes(c: Ctx): PoolNoteView[] {
	if (!isAddressEqual(c.owner, ACCOUNTS.owner)) return []
	return c.w.s.notes.map((n) => ({ ...n, asset: FIXTURE_ASSET }))
}

/** The fixture pool's keystore; its calldata is opaque here, only the call's function moves the world. */
export const FIXTURE_KEYSTORE: Address = "0x000000000000000000000000000000000000c0de"
const REGISTERED = { authPolicy: true, viewingKey: true } as const
const CALL_DATA: Record<RegistrationCall["function"], Hex> = { setAuthPolicy: "0x7a1e0001", setViewingKey: "0x7a1e0002" }

function registration(
	c: Ctx,
	live: () => void,
): Pick<Session, "registrationStep" | "sendRegistration" | "registrationReceipt" | "ethBalance"> {
	const { w } = c
	const sent = new Map<Hash, { fn: RegistrationCall["function"]; fault: string | null }>()
	return {
		async ethBalance(after = 0n) {
			live()
			const head = BigInt(w.s.l1Block)
			return { wei: w.s.ethBalance?.[c.owner.toLowerCase()] ?? 10n ** 18n, at: head > after ? head : after }
		},
		async registrationStep(): Promise<RegistrationStep> {
			live()
			const fault = w.takeFault("register")
			if (fault !== null) fail(fault)
			if (w.takeHang("register")) await new Promise<never>(() => {})
			const k = w.s.keystore?.[c.owner.toLowerCase()] ?? REGISTERED
			if (k.authPolicy && k.viewingKey) return { status: "registered" }
			const fn = k.authPolicy ? "setViewingKey" : "setAuthPolicy"
			return {
				status: "send",
				call: Object.freeze({ function: fn, from: c.owner, to: FIXTURE_KEYSTORE, data: CALL_DATA[fn], value: 0n }),
			}
		},
		async sendRegistration(call, handoff) {
			live()
			if (!isAddressEqual(call.from, c.owner)) fail("REGISTER_FROM_OWNER")
			const fault = w.takeFault("send")
			const wallet = guardedProvider(sendingWallet(c.provider, fault, w.takeHang("send")), handoff)
			const hash = (await wallet.request({
				method: "eth_sendTransaction",
				params: [{ from: call.from, to: call.to, data: call.data }],
			})) as Hash
			sent.set(hash, { fn: call.function, fault })
			return hash
		},
		async registrationReceipt(hash) {
			const s = sent.get(hash)
			if (s === undefined || s.fault === "PENDING") return null
			sent.delete(hash)
			const key = s.fn === "setAuthPolicy" ? "authPolicy" : "viewingKey"
			w.update((st) => {
				st.l1Block++
				const owner = c.owner.toLowerCase()
				if (s.fault !== "REVERTED")
					st.keystore = { ...st.keystore, [owner]: { ...(st.keystore?.[owner] ?? REGISTERED), [key]: true } }
			})
			return { status: s.fault === "REVERTED" ? "reverted" : "success", blockNumber: BigInt(w.s.l1Block), hash }
		},
	}
}

function makeSession(c: Ctx, signature: Hex): Session {
	const { w } = c
	// The only copy of the signature; nothing reads it back out.
	let held: Hex | null = signature
	let cancel: ((e: Error) => void) | null = null
	const live = () => {
		if (held === null) fail("FORGED_SESSION")
	}
	// Each proof answers for the attempt it was made under, once.
	const proofs = new WeakMap<Proved, Attempt>()
	return {
		owner: c.owner,
		...registration(c, live),
		async notes() {
			live()
			await readGate(c.w, "notes")
			return notes(c)
		},
		async nullifierOf(commitment) {
			live()
			return nullifierOf(commitment)
		},
		async preflight(recipient) {
			live()
			if (w.takeHang("preflight")) await never()
			const fault = w.takeFault("preflight")
			if (fault !== null) fail(fault)
			if (parseAztecAddress(recipient) === null) fail("RECIPIENT_INVALID")
			await c.signer?.()
			c.preflights.set(recipient, w.timer.now() + PREFLIGHT_MS)
		},
		async warmUp() {
			live()
			if (w.takeHang("warmUp")) await never()
		},
		async prove(a) {
			live()
			if (w.takeHang("prove"))
				return new Promise<Proved>((_, reject) => {
					cancel = reject
				})
			const fault = w.takeFault("prove")
			if (fault !== null) fail(fault)
			const note = w.s.notes.find((n) => n.commitment === a.note && n.status === "approved" && n.value >= a.amount)
			if (!note) return fail("NOTE_NOT_FOUND")
			const proved = { note: a.note, label: note.label, amount: a.amount, change: note.value - a.amount } as Proved
			proofs.set(proved, a)
			return proved
		},
		cancelProve() {
			cancel?.(new BridgeFailure("RPC_FAILED"))
			cancel = null
		},
		async submit(p, a, on, o) {
			live()
			// As the stack's: a proof the spend would take is checked for, and kept, before it is taken.
			if (proofs.get(p) === a) await c.signer?.()
			const bound = proofs.get(p)
			proofs.delete(p)
			if (bound !== a) fail("SPEND_MISMATCH")
			return submit(c, a, on, o)
		},
		waitClaimable: ({ id }, signal) => waitClaimable(c, id, signal),
		async claim(id, on, { from, amounts }) {
			live()
			const b = w.s.bridges.find((x) => x.id === id)
			if (b && (b.recipient !== from || b.amount !== amounts[0])) throw new BridgeFailure("NOT_CLAIMABLE")
			return claim(c, id, on)
		},
		async records() {
			live()
			return journal(c)
		},
		async recover(recipient) {
			live()
			const mined = w.s.bridges.filter((b) => b.owner === c.owner && b.recipient === recipient && b.state === "mined")
			return mined.map((b) => ({ ...view(w, b), step: minedStep(w, b) }))
		},
		async l1TxState(hash) {
			live()
			const b = w.s.bridges.find((x) => x.l1TxHash === hash)
			if (b === undefined) return w.s.pendingTxs?.includes(hash) ? "pending" : "unknown"
			return b.state === "sent" ? "pending" : b.state === "reverted" ? "reverted" : "mined"
		},
		...sendPorts(c, proofs, live),
		close() {
			held = null
		},
	}
}

/** The batch port, and the deposit port unless the world is an operator's pool. */
function sendPorts(c: Ctx, proofs: WeakMap<Proved, Attempt>, live: () => void): Pick<Session, "batch" | "deposit"> {
	return { batch: batchPort(c, proofs, live), ...(c.w.s.operator ? {} : { deposit: fixtureDeposit(c, live) }) }
}

export function fixtureSessions(w: World, provider: Eip1193Provider, signer?: () => Promise<unknown>): SessionPort {
	return {
		async open({ owner, sign }) {
			const fault = w.takeFault("open")
			if (fault !== null) fail(fault)
			const signature = await sign(typedData(owner, w.s.chainId, "pool"), "pool")
			if (!SIGNATURE_SHAPE.test(signature)) fail("POOL_SIGNATURE_INVALID")
			const bridgeSignature = await sign(typedData(owner, w.s.chainId, "bridge"), "bridge")
			if (!SIGNATURE_SHAPE.test(bridgeSignature)) fail("BRIDGE_SIGNATURE_INVALID")
			return makeSession({ w, provider, owner, preflights: new Map(), signer }, signature)
		},
		async forget() {
			// Only a mined bridge is on chain for `recover`; every other record lived in this journal alone.
			w.update((s) => {
				s.bridges = s.bridges.filter((b) => b.state !== "pending" && b.state !== "sent").map((b) => ({ ...b, forgotten: true }))
			})
		},
	}
}
