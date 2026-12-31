/**
 * `sealSpendRequest`, wallet side. The page sends an intent, a ragequit or a screened spend (a transfer from one label
 * or several, or an exit), and the enclave's L1 address; the wallet builds the hub's sponsored `ragequit` or the
 * screened spend's call (`screenedSpendCalls`) itself, simulates it, finds the notes it spends among its own, builds
 * the validity request and seals it to the enclave's registered key. It keeps the key that opens the enclave's answer,
 * and gives the page a handle to the spend instead (`sendSealedSpend`, `spend-sends.ts`).
 * It never takes the payload, the link, the notes or `nhkM` from the page. A screened spend's ASP record it does take,
 * and checks under the trust its own link derives: before consent at the tip, and again at the simulation's anchor.
 * Its checks run in the closed list's order but for the record's, which follow the pin's read; none before consent
 * reads the wallet's accounts, and every failure inside is a code from that list: no error's text ever reaches the page.
 */
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import type { GrumpkinScalar } from "@aztec-labs/foundation/curves/grumpkin"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { CompleteAddress } from "@aztec-labs/stdlib/contract"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import type { BlockHeader, ExecutionPayload, OffchainEffect, TxHash } from "@aztec-labs/stdlib/tx"
import { assertExitPayee, ragequitCalls } from "@pp/bridge-core/ragequit-payload"
import { withOneOutputSeed } from "@pp/bridge-core/artifacts"
import type { RollupEndpoints, TeeKey, TeePinInput, TeePinResult } from "@pp/bridge-core/tee-pin"
import { type LabelPaths, labelPathsIn, labelsOf, type ScreenedIntent, screenedSpendCalls } from "@pp/bridge-core/transfer-payload"
import { receiptFor } from "@pp/bridge-core/tx-effect"
import {
	aspTrustOf,
	outputsOf,
	parseSignedAspLists,
	ragequitValidityRequest,
	type ScreenedRequestInput,
	type SignedAspLists,
	type SimulatedEffects,
	screenedValidityRequest,
	sealForEnclave,
	serializeSignedAspLists,
	type ValidityLink,
	ValidityRequestError,
	type ValidityRequestFailure,
	verifiedAspRecord,
} from "@pp/bridge-core/validity-request"
import {
	MAX_ASP_RECORD_BYTES,
	type SealSpendResult,
	type SpendIntentV1,
	SpendIntentV1Schema,
	type SpendWalletRefusal,
} from "@pp/bridge-core/wallet-schema"
import { noteHashNonce, uniqueNoteHash } from "@pp/bridge-spec/aztec/notes"
import { validityDigestV1 } from "@pp/bridge-spec/aztec/validity"
import { provesAgainst, type RootRecord } from "@pp/label-paths"
import { spendNullifier } from "@pp/tee-policy/binder"
import { siloedLabelledNote } from "@pp/tee-policy/notes"
import type { ExitEntry, SpentNote, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import type { ValidityRefusal } from "@pp/tee-policy/refusals"
import { checkValidity } from "@pp/tee-policy/validity"
import type { P256Point, SealedRequest } from "@pp/tee-seal"
import { type Address, bytesToHex, getAddress, type Hex, isAddress, sha256, stringToBytes } from "viem"
import type { HeldNote } from "./debug-notes"
import type { ConsentRequest } from "./consent"

/** What a simulation of the payload the wallet built reports, as the builder reads it. */
export type SpendSimulation = {
	/** The header the simulation ran at: the request and its S1 are anchored there. */
	anchor: BlockHeader
	effects: SimulatedEffects
	offchainEffects: readonly OffchainEffect[]
}

/** The run's deployment, as a spend reads it. */
export type SpendSetup = {
	pin: Omit<TeePinInput, "endpoints">
	bridge: { hub: Hex; token: Hex; portal: Address }
	/** The SponsoredFPC every spend's payload names as fee payer. */
	feePayer: Hex
	/** The link of every validity request on the deployment (`validityLinkOf`). */
	link(rollupVersion: bigint): Promise<ValidityLink>
	/** A spent note's creation hints at `anchor` (`creationOf`). */
	creation(core: ValidityRequestV1["core"], t0: TxHash, anchor: BlockHeader): Promise<SpentNote["creation"]>
	/** The deployment's ASP registry's record at the L2 block of hash `at` (label-paths' `readRootRecord`). */
	rootRecord(at: Hex): Promise<RootRecord>
}

export interface SealSpendDeps {
	/** `null` when the run pins no enclave, deploys no bridge or names no L1 RPC: every well-formed intent refuses `PIN_MISSING`. */
	setup: SpendSetup | null
	endpoints(): Promise<RollupEndpoints>
	readPin(i: TeePinInput, tee: Address): Promise<TeePinResult>
	consent(c: ConsentRequest): Promise<boolean>
	/** Every account the wallet holds, as `AztecAddress.toString()` writes it. */
	held(): Promise<string[]>
	nhkOf(account: string): GrumpkinScalar | undefined
	completeAddressOf(account: AztecAddress): Promise<CompleteAddress>
	/** `payload` simulated from `from`, once the wallet's PXE holds the bridge's hub and token. */
	simulate(payload: ExecutionPayload, from: AztecAddress, bridge: SpendSetup["bridge"]): Promise<SpendSimulation>
	/** The notes `owner` holds of `token`, each with its creating transaction. */
	notes(token: AztecAddress, owner: AztecAddress): Promise<HeldNote[]>
	node: Pick<AztecNode, "getTxReceipt" | "getL1ToL2MessageMembershipWitness" | "getBlockData">
	seal(recipient: P256Point, plaintext: Uint8Array): Promise<SealedRequest>
	/** Milliseconds, as `Date.now`. */
	now(): number
	/** 16 random bytes, a new spend's handle. */
	handle(): Uint8Array
}

type SealedSpend = Extract<SealSpendResult, { ok: true }>

/**
 * An enclave and its encryption key as one pin read found them, and the L1 block it read: the address checksummed, the
 * key lower-case.
 */
export type Recipient = { tee: Address; encKey: string; at: bigint }

export const sameRecipient = (a: Pick<Recipient, "tee" | "encKey">, b: Pick<Recipient, "tee" | "encKey">): boolean =>
	a.tee === b.tee && a.encKey === b.encKey

/** A spend the wallet built and sealed, kept in memory for a replay and for the send that publishes its S1. */
export type KeptSpend = {
	/** What the intent asks, its seed included (`slotOf`): at most one entry each. */
	slot: string
	/** The answer's handle, which names this entry to `sendSealedSpend`. */
	handle: Hex
	/** The key that alone opens the enclave's answer to this request; it never leaves the wallet. */
	responseKey: Uint8Array
	account: string
	intent: SpendIntentV1
	tee: Address
	encKey: string
	tx: ExecutionPayload
	anchorHeader: BlockHeader
	request: ValidityRequestV1
	/** The link `request` was built under, which the send builds it again from against the proof's effects. */
	link: ValidityLink
	/** `validityDigestV1` of the body the policy signs for `request`, which the S1 answering it signs. */
	digest: Hex
	answer: SealedSpend
	/**
	 * When the entry dies, as `SealSpendDeps.now` counts: `KEPT_SPEND_MS` after the earliest approval among the calls it
	 * answered (`sharedWith`).
	 */
	expires: number
}

const KEPT_SPENDS = 16
/** How long after the user's approval the wallet may still send the spend. */
export const KEPT_SPEND_MS = 10 * 60_000

/**
 * The kept spends, oldest first, keyed by their body's digest: a send finds its entry by its handle, and takes it only
 * if the map still holds that same object. A ragequit that leaves no change writes no output, so its body does
 * not depend on its seed and two seeds can share a digest; the newer entry replaces the older.
 */
export class KeptSpends {
	readonly #byDigest = new Map<Hex, KeptSpend>()

	/** The live entry for `slot` sealed to `to`. */
	find(slot: string, to: Pick<Recipient, "tee" | "encKey">, now: number): KeptSpend | undefined {
		this.#expire(now)
		for (const e of this.#byDigest.values()) if (e.slot === slot && sameRecipient(e, to)) return e
		return undefined
	}

	/** The live entry whose answer carries `handle`. */
	byHandle(handle: string, now: number): KeptSpend | undefined {
		this.#expire(now)
		for (const e of this.#byDigest.values()) if (e.handle === handle) return e
		return undefined
	}

	/** Removes `e` if the map still holds that same object under its digest; whether it did. */
	take(e: KeptSpend): boolean {
		if (this.#byDigest.get(e.digest) !== e) return false
		this.#byDigest.delete(e.digest)
		return true
	}

	/** Deletes every entry sealed to another recipient than `to`. */
	keepOnlyFor(to: Pick<Recipient, "tee" | "encKey">): void {
		for (const [digest, e] of this.#byDigest) if (!sameRecipient(e, to)) this.#byDigest.delete(digest)
	}

	/** Keeps `e` as the newest, in place of any entry for its slot or of its digest; past the bound, the oldest go. */
	keep(e: KeptSpend, now: number): void {
		this.#expire(now)
		for (const [digest, old] of this.#byDigest) if (old.slot === e.slot) this.#byDigest.delete(digest)
		this.#byDigest.delete(e.digest)
		this.#byDigest.set(e.digest, e)
		for (const digest of this.#byDigest.keys()) {
			if (this.#byDigest.size <= KEPT_SPENDS) break
			this.#byDigest.delete(digest)
		}
	}

	#expire(now: number): void {
		for (const [digest, e] of this.#byDigest) if (e.expires <= now) this.#byDigest.delete(digest)
	}
}

const WAITING = 2

/** One build runs at a time and at most two wait, each in arrival order. */
class Admission {
	#running = false
	readonly #waiting: (() => void)[] = []

	/**
	 * `run`'s result once its turn comes, told whether it waited for it; `undefined` when one build runs and two wait.
	 * `run` must not throw.
	 */
	admit<T>(run: (waited: boolean) => Promise<T>): Promise<T> | undefined {
		if (!this.#running) {
			this.#running = true
			return this.#turn(run, false)
		}
		if (this.#waiting.length >= WAITING) return undefined
		return new Promise<void>((go) => this.#waiting.push(go)).then(() => this.#turn(run, true))
	}

	async #turn<T>(run: (waited: boolean) => Promise<T>, waited: boolean): Promise<T> {
		try {
			return await run(waited)
		} finally {
			const next = this.#waiting.shift()
			if (next) next()
			else this.#running = false
		}
	}
}

/** What one wallet keeps across `sealSpendRequest` calls, in memory only. */
export class SpendSeals {
	/** The latest recipient a pin read observed; only a read at its block or later replaces it. */
	recipient: Recipient | undefined
	readonly kept = new KeptSpends()
	/** Builds under way, by `replayKey`: an identical request shares one. */
	readonly building = new Map<string, Promise<SealSpendResult>>()
	readonly admission = new Admission()
}

/** A refusal the method answers with; its message is the code alone. */
class Refusal extends Error {
	constructor(readonly code: SpendWalletRefusal) {
		super(code)
	}
}
const refusal = (code: SpendWalletRefusal): never => {
	throw new Refusal(code)
}
const refuse = (code: SpendWalletRefusal): SealSpendResult => ({ ok: false, refusal: code })
const refusalOf = (e: unknown): SealSpendResult => refuse(e instanceof Refusal ? e.code : "SPEND_NOT_BUILT")

/** `f`'s result; any throw, sync or async, is `code`. */
async function step<T>(code: SpendWalletRefusal, f: () => Promise<T>): Promise<T> {
	try {
		return await f()
	} catch {
		return refusal(code)
	}
}

type Ragequit = { kind: "ragequit"; intent: Extract<SpendIntentV1, { kind: "ragequit" }> }
/** A screened spend, its record read once: `kind` is its validity request's. */
type Screened = { kind: "screened"; intent: ScreenedIntent; record: SignedAspLists }
/** A screened spend past its checks before consent: each label's path in its record's tree, which its call carries. */
type ListedScreened = Screened & { paths: LabelPaths }

/** The record rides inside the intent as a JSON string, whose escapes at most double it. */
export const MAX_INTENT_CHARS = 2 * MAX_ASP_RECORD_BYTES + 4096

/**
 * The intent `SpendIntentV1Schema` takes from `json`, bounded before it is parsed, with a screened spend's record read
 * by `parseSignedAspLists`; `undefined` for anything else.
 */
function intentOf(json: string): Ragequit | Screened | undefined {
	if (json.length > MAX_INTENT_CHARS) return undefined
	try {
		const parsed = SpendIntentV1Schema.safeParse(JSON.parse(json))
		if (!parsed.success) return undefined
		const intent = parsed.data
		if (intent.kind === "ragequit") return { kind: intent.kind, intent }
		return { kind: "screened", intent, record: parseSignedAspLists(JSON.parse(intent.record)) }
	} catch {
		return undefined
	}
}

/** Whether a transfer's recipient is an address a note can be delivered to: the x of a point on Grumpkin. */
async function deliverable(a: Ragequit | Screened): Promise<boolean> {
	if (a.kind === "ragequit" || a.intent.kind === "screened-exit") return true
	try {
		return await AztecAddress.fromStringUnsafe(a.intent.to).isValid()
	} catch {
		return false
	}
}

const payeeAllowed = (portal: Address, payee: Address): boolean => {
	try {
		assertExitPayee(portal, payee)
		return true
	} catch {
		return false
	}
}

/** An exit's payee, which the hub refuses as the portal; `undefined` for a transfer. */
const payeeOf = (a: Ragequit | Screened): Address | undefined =>
	a.kind === "ragequit" ? a.intent.exits[0].payee : a.intent.kind === "screened-exit" ? a.intent.payee : undefined

/**
 * The account, the exit and the seed; for a screened spend, its kind, token and every word, each part in order, and the
 * hash of its record's wire form.
 */
const slotOf = (a: Ragequit | Screened, token: Hex): string => {
	if (a.kind === "ragequit") {
		const { from, exits, outputSeed } = a.intent
		return [from, exits[0].payee.toLowerCase(), exits[0].amount, exits[0].label, outputSeed].join(":")
	}
	const i = a.intent
	const record = sha256(stringToBytes(serializeSignedAspLists(a.record)))
	const words =
		i.kind === "screened"
			? [i.to, i.amount, i.label]
			: [i.kind === "screened-exit" ? i.payee.toLowerCase() : i.to, ...i.parts.flatMap((p) => [p.label, p.amount])]
	return [i.kind, token.toLowerCase(), i.from, ...words, i.outputSeed, record].join(":")
}
const replayKey = (slot: string, r: Recipient): string => `${slot}:${r.tee}:${r.encKey}`

type PinRead = { key: TeeKey; recipient: Recipient; endpoints: RollupEndpoints }
/** What a build takes from the checks before it. */
type Build = (Ragequit | ListedScreened) & {
	slot: string
	enclave: Address
	nhkM: GrumpkinScalar
	setup: SpendSetup
	/** When the user approved this spend, as `SealSpendDeps.now` counts. */
	approvedAt: number
	/** The handle of the kept spend a replay's consent showed the time left of; only that spend may answer it. */
	replays?: string
}

/**
 * Takes `r` as the latest recipient when it was read at the latest one's block or later, and deletes every kept entry
 * sealed to another. An earlier read never rolls the recipient back: it passes only when it names the latest one.
 */
function observe(s: SpendSeals, r: Recipient): boolean {
	const latest = s.recipient
	if (latest && r.at < latest.at) return sameRecipient(latest, r)
	s.recipient = r
	s.kept.keepOnlyFor(r)
	return true
}

/** The pin's key for `tee`, read through the node's endpoints and observed (`observe`); a refusal otherwise. */
async function pinRead(d: SealSpendDeps, pin: SpendSetup["pin"], tee: Address, s: SpendSeals): Promise<PinRead> {
	const endpoints = await step("L1_UNAVAILABLE", () => d.endpoints())
	const read = await step("L1_UNAVAILABLE", () => d.readPin({ ...pin, endpoints }, tee))
	if (!read.ok) return refusal(read.refusal)
	const { ok: _, ...key } = read
	const recipient = { tee, encKey: `${key.encKey.x}:${key.encKey.y}`.toLowerCase(), at: key.at.number }
	if (!observe(s, recipient)) refusal("SPEND_NOT_BUILT")
	return { key, recipient, endpoints }
}

/**
 * The intent's checks up to the account's key, in the closed list's order but for a screened spend's record checks,
 * which follow the pin's read; the build's context, or a refusal.
 */
async function checked(json: string, tee: string, d: SealSpendDeps, s: SpendSeals): Promise<{ build: Build; read: PinRead }> {
	const asked = intentOf(json)
	// A mixed-case address must pass its checksum, as `getAddress` requires.
	if (!asked || !isAddress(tee) || !(await deliverable(asked))) return refusal("INVALID_REQUEST")
	const setup = d.setup ?? refusal("PIN_MISSING")
	const payee = payeeOf(asked)
	if (payee !== undefined && !payeeAllowed(setup.bridge.portal, payee)) refusal("INVALID_REQUEST")
	const enclave = getAddress(tee)
	const read = await pinRead(d, setup.pin, enclave, s)
	const spend = asked.kind === "ragequit" ? asked : { ...asked, paths: await listedPaths(asked, setup, read, d) }
	const slot = slotOf(spend, setup.bridge.token)
	// A replay sends the spend already kept, whose time runs from its first approval.
	const shown = s.kept.find(slot, read.recipient, d.now())
	const asks = consentOf(spend, enclave, setup, read.endpoints.rollupVersion, shown?.expires)
	if (!(await step("CONSENT_DENIED", () => d.consent(asks)))) refusal("CONSENT_DENIED")
	const approvedAt = d.now()
	const { from } = spend.intent
	if (!(await d.held()).includes(from)) refusal("ACCOUNT_NOT_HELD")
	const nhkM = d.nhkOf(from) ?? refusal("ACCOUNT_NOT_DEDICATED")
	return { build: { ...spend, slot, enclave, nhkM, setup, approvedAt, replays: shown?.handle }, read }
}

/**
 * What the user is asked to allow: the exit, or the screened spend with every part, sent once from the account on this
 * network, its fee paid by the sponsor, within `KEPT_SPEND_MS` of the approval, or by `until` for a spend already kept.
 */
function consentOf(a: Ragequit | Screened, tee: Address, setup: SpendSetup, rollupVersion: bigint, until?: number): ConsentRequest {
	const accounts = [a.intent.from]
	const { token } = setup.bridge
	const on = {
		accounts,
		tee,
		operation: "sealAndSend",
		network: { l1ChainId: setup.pin.deployment.chainId, rollupVersion: rollupVersion.toString() },
		token,
		feePayer: setup.feePayer,
		sends: until === undefined ? ({ once: true, withinMs: KEPT_SPEND_MS } as const) : ({ once: true, until } as const),
	} as const
	if (a.kind === "ragequit") {
		const [{ payee, amount, label }] = a.intent.exits
		return { ...on, exit: { payee, amount: amount.toString(), label } }
	}
	const i = a.intent
	if (i.kind === "screened") return { ...on, transfer: { to: i.to, amount: i.amount.toString(), label: i.label } }
	const parts = i.parts.map((p) => ({ label: p.label, amount: p.amount.toString() }))
	if (i.kind === "screened-labels") return { ...on, transferLabels: { to: i.to, parts } }
	return { ...on, exitLabels: { payee: i.payee, parts } }
}

/**
 * Each of the spend's labels' path in its record's tree, once the record passes at the tip under the trust the wallet's
 * own link derives (`aspTrustOf`); a refusal otherwise.
 */
async function listedPaths(t: Screened, setup: SpendSetup, read: PinRead, d: SealSpendDeps): Promise<LabelPaths> {
	const link = await step("SPEND_NOT_BUILT", () => setup.link(read.endpoints.rollupVersion))
	const tip = await step("SPEND_NOT_BUILT", async () => {
		const head = await d.node.getBlockData("latest")
		return head?.header.globalVariables.timestamp ?? refusal("SPEND_NOT_BUILT")
	})
	const { snapshot } = recordAt(t.record, link, tip)
	return labelPathsIn(snapshot, labelsOf(t.intent)) ?? refusal("ASP_LABEL_UNLISTED")
}

/** `verifiedAspRecord` of `record` at `time`, under the trust `link` derives; its failure, the wallet's refusal for it. */
function recordAt(record: SignedAspLists, link: ValidityLink, time: bigint): ReturnType<typeof verifiedAspRecord> {
	try {
		return verifiedAspRecord(record, aspTrustOf(link), time)
	} catch (e) {
		return refusal(recordRefusal(e, record.signed.signedAt > time))
	}
}

const RECORD_REFUSALS: Partial<Record<ValidityRequestFailure | ValidityRefusal, SpendWalletRefusal>> = {
	ASP_RECORD_MARGIN: "ASP_RECORD_STALE",
	S1_ASP_OBSERVATION: "ASP_RECORD_UNFIT",
	S1_ASP_RECORD: "ASP_RECORD_UNTRUSTED",
	S1_ASP_SIGNATURE: "ASP_RECORD_UNTRUSTED",
	ASP_LISTS_MISMATCH: "ASP_RECORD_UNTRUSTED",
}

/**
 * The refusal for a record check's failure `e`: the enclave's `S1_ASP_STALE` covers both a record past its window and
 * one signed after the time it is checked at, which `early` tells apart. Any other failure, the link's trust out of its
 * bounds included, builds nothing.
 */
function recordRefusal(e: unknown, early: boolean): SpendWalletRefusal {
	if (!(e instanceof ValidityRequestError)) return "SPEND_NOT_BUILT"
	const code = e.code === "POLICY_REFUSED" ? e.refusal : e.code
	if (code === "S1_ASP_STALE") return early ? "ASP_RECORD_UNFIT" : "ASP_RECORD_STALE"
	return (code && RECORD_REFUSALS[code]) ?? "SPEND_NOT_BUILT"
}

/**
 * Seals the ragequit or screened spend `intent` asks for, built by the wallet, to the key `tee` registered under the
 * wallet's pin, with the payload and the anchor it was built at; or refuses with the code of the first check that fails.
 * An intent a kept entry answers gets that entry's answer again; an identical one already building shares that build.
 * Either way the entry ends no later than this call's consent showed (`sharedWith`).
 * @returns never a rejection for a failure inside: a dependency's throw is a refusal, its text dropped
 */
export async function sealSpend(intent: string, tee: string, d: SealSpendDeps, s: SpendSeals): Promise<SealSpendResult> {
	try {
		const { build, read } = await checked(intent, tee, d, s)
		const kept = s.kept.find(build.slot, read.recipient, d.now())
		// A consent that showed a kept spend's time left never leads to another spend: that one answers, or none does.
		if (build.replays !== undefined) return kept?.handle === build.replays ? kept.answer : refuse("SPEND_ENDED")
		if (kept) return sharedWith(kept.answer, build.approvedAt, d, s)
		const key = replayKey(build.slot, read.recipient)
		const shared = s.building.get(key)
		if (shared) return sharedWith(await shared, build.approvedAt, d, s)
		const admitted = s.admission.admit((waited) => turn(build, waited ? undefined : read, d, s))
		if (!admitted) return refuse("SPEND_BUSY")
		s.building.set(key, admitted)
		const done = () => {
			if (s.building.get(key) === admitted) s.building.delete(key)
		}
		admitted.then(done, done)
		return await admitted
	} catch (e) {
		return refusalOf(e)
	}
}

/**
 * `r`, the answer of an entry another call kept, for a call the user approved at `approvedAt`: the entry's expiry drops
 * to that approval's window where it ends sooner, and never rises, so the spend never outlives what either consent
 * showed. Nothing else about the entry changes.
 */
function sharedWith(r: SealSpendResult, approvedAt: number, d: Pick<SealSpendDeps, "now">, s: SpendSeals): SealSpendResult {
	const e = r.ok ? s.kept.byHandle(r.handle, d.now()) : undefined
	if (e) e.expires = Math.min(e.expires, approvedAt + KEPT_SPEND_MS)
	return r
}

/** One admitted build. A build that waited reads the pin again, and is answered by an entry kept under that read. */
async function turn(b: Build, first: PinRead | undefined, d: SealSpendDeps, s: SpendSeals): Promise<SealSpendResult> {
	try {
		const read = first ?? (await pinRead(d, b.setup.pin, b.enclave, s))
		if (!first) {
			const kept = s.kept.find(b.slot, read.recipient, d.now())
			if (kept) return sharedWith(kept.answer, b.approvedAt, d, s)
		}
		return await built(b, read, d, s)
	} catch (e) {
		return refusalOf(e)
	}
}

/**
 * The hub's sponsored `ragequit` of the intent's exit, or the screened spend's call along the paths checked before
 * consent, carrying the intent's seed as its one output seed.
 */
async function payloadOf(b: Build): Promise<ExecutionPayload> {
	const { bridge } = b.setup
	const payload =
		b.kind === "ragequit"
			? await ragequitCalls(bridge, { ...b.intent.exits[0], label: BigInt(b.intent.exits[0].label) })
			: await screenedSpendCalls(bridge, b.intent, b.paths)
	return withOneOutputSeed(payload, AztecAddress.fromStringUnsafe(bridge.token), Fr.fromHexString(b.intent.outputSeed))
}

/**
 * A screened spend's ASP part, once its record passes again at the simulation's anchor and the registry there still
 * proves the record's root, as its current root or its prior, which is what the token's label check takes.
 */
async function anchoredAsp(b: ListedScreened & Pick<Build, "setup">, link: ValidityLink, anchor: BlockHeader) {
	const { liveness } = recordAt(b.record, link, anchor.globalVariables.timestamp)
	const registry = await step("SPEND_NOT_BUILT", async () => b.setup.rootRecord((await anchor.hash()).toString() as Hex))
	if (!provesAgainst(registry, liveness.record.root)) refusal("ASP_RECORD_UNFIT")
	return { liveness, paths: b.paths }
}

/**
 * Builds, simulates, requests and seals, then keeps the answer if the recipient it was sealed to is still the latest:
 * from that check to the return nothing awaits, so no newer pin read can come between them.
 */
async function built(b: Build, read: PinRead, d: SealSpendDeps, s: SpendSeals): Promise<SealSpendResult> {
	const tx = await step("SPEND_NOT_BUILT", () => payloadOf(b))
	const from = AztecAddress.fromStringUnsafe(b.intent.from)
	const { simulation, anchor } = await step("SIMULATION_FAILED", async () => {
		const simulation = await d.simulate(tx, from, b.setup.bridge)
		const header = simulation.anchor
		return { simulation, anchor: { number: Number(header.getBlockNumber()), hash: (await header.hash()).toString() as Hex } }
	})
	const link = await step("SPEND_NOT_BUILT", () => b.setup.link(read.endpoints.rollupVersion))
	// Its own refusals, so a record the chain moved past is told apart from a request that could not be built.
	const asp = b.kind === "screened" ? await anchoredAsp(b, link, simulation.anchor) : undefined
	const { request, digest, sealed } = await step("SPEND_NOT_BUILT", async () => {
		const request = await requestOf(b, simulation, link, asp, d)
		const digest = validityDigestV1(await checkValidity(request))
		return { request, digest, sealed: await sealForEnclave(read.key.encKey, request, d.seal) }
	})
	if (!s.recipient || !sameRecipient(s.recipient, read.recipient)) return refuse("SPEND_NOT_BUILT")
	const { payload, responseKey } = sealed
	const handle = bytesToHex(d.handle())
	// The SDK's result schema types `feePayer` as a key always present, which `ExecutionPayload` declares optional.
	const answer: SealedSpend = { ok: true, payload: bytesToHex(payload), handle, anchor, tx: { ...tx, feePayer: tx.feePayer } }
	const { tee, encKey } = read.recipient
	const { intent, slot } = b
	const expires = b.approvedAt + KEPT_SPEND_MS
	const anchorHeader = simulation.anchor
	const kept = {
		slot,
		handle,
		responseKey,
		account: intent.from,
		intent,
		tee,
		encKey,
		tx,
		anchorHeader,
		request,
		link,
		digest,
		answer,
		expires,
	}
	s.kept.keep(kept, d.now())
	return answer
}

/**
 * The validity request for the simulated spend: its notes among the wallet's, their creations, its outputs, its exit,
 * and for a screened spend the ASP part checked at its anchor.
 */
async function requestOf(
	b: Build,
	sim: SpendSimulation,
	link: ValidityLink,
	asp: ScreenedRequestInput["asp"] | undefined,
	d: SealSpendDeps,
): Promise<ValidityRequestV1> {
	const token = AztecAddress.fromStringUnsafe(b.setup.bridge.token)
	const notes = await spentNotes(b, sim, token, d)
	const owner = await d.completeAddressOf(AztecAddress.fromStringUnsafe(b.intent.from))
	const binder = { kind: "masterNhk" as const, nhkM: b.nhkM }
	const spends = await Promise.all(
		notes.map(async ({ note, t0 }) => ({ ...note, owner, binder, creation: await b.setup.creation(link.core, t0, sim.anchor) })),
	)
	const simulated = { outputs: outputsOf(sim, token), anchor: sim.anchor, simulated: sim.effects }
	if (b.kind === "screened") {
		const exits = b.intent.kind === "screened-exit" ? [screenedExitOf(b.intent)] : []
		return screenedValidityRequest(d.node, link, spends, { ...simulated, exits, asp: asp ?? refusal("SPEND_NOT_BUILT") })
	}
	const [exit] = b.intent.exits
	const exits: ExitEntry[] = [
		{
			kind: "ragequit",
			payee: exit.payee.toLowerCase() as Address,
			parts: [{ label: Fr.fromHexString(exit.label), amount: exit.amount }],
		},
	]
	return ragequitValidityRequest(d.node, link, spends, { ...simulated, exits })
}

/** A screened exit's one message, for its parts' sum to its payee, as the hub sends it. */
const screenedExitOf = (i: Extract<ScreenedIntent, { kind: "screened-exit" }>): ExitEntry => ({
	kind: "screened",
	payee: i.payee.toLowerCase() as Address,
	parts: i.parts.map((p) => ({ label: Fr.fromHexString(p.label), amount: p.amount })),
})

/**
 * The held notes of the spend's labels that the simulation spends, at least one, or nothing is built. A ragequit burns
 * only its label's notes, so each nullifier it made past its own first must be one such note's under the account's
 * `nhkM`, and no note is read once every one is answered. A screened spend may also make nullifiers of no note (a
 * delivery sequence, a first contact's handshake), so it takes each note whose nullifier is among them. A note whose creation
 * cannot be read answers none, so only a note the spend needs can fail it.
 */
async function spentNotes(b: Build, sim: SpendSimulation, token: AztecAddress, d: SealSpendDeps): Promise<HeldNote[]> {
	const unanswered = new Set(sim.effects.nullifiers.slice(1).map((n) => n.toBigInt()))
	const every = b.kind === "ragequit"
	const labels = new Set(every ? [BigInt(b.intent.exits[0].label)] : labelsOf(b.intent))
	const spent: HeldNote[] = []
	for (const held of await d.notes(token, AztecAddress.fromStringUnsafe(b.intent.from))) {
		if (unanswered.size === 0) break
		if (!labels.has(held.note.label.toBigInt())) continue
		const unique = await uniqueIn(d.node, held, token).catch(() => undefined)
		if (unique !== undefined && unanswered.delete(await spendNullifier(b.nhkM, token, unique))) spent.push(held)
	}
	if ((every && unanswered.size > 0) || spent.length === 0) refusal("SPEND_NOT_BUILT")
	return spent
}

/**
 * `held`'s unique hash: the one index of its creating transaction's note hashes that holds it under its nonce;
 * `undefined` when that transaction's effect names none. A failed node read throws as the node does.
 */
async function uniqueIn(node: SealSpendDeps["node"], held: HeldNote, token: AztecAddress): Promise<bigint | undefined> {
	const effect = (await receiptFor(node, held.t0))?.txEffect
	const first = effect?.nullifiers[0]?.toBigInt()
	if (!effect || first === undefined) return undefined
	const { owner, label, value, randomness } = held.note
	const siloedNoteHash = await siloedLabelledNote({ owner, label: label.toBigInt(), value, randomness: randomness.toBigInt() }, token)
	for (const [noteIndex, h] of effect.noteHashes.entries()) {
		const unique = await uniqueNoteHash({ noteNonce: await noteHashNonce({ firstNullifier: first, noteIndex }), siloedNoteHash })
		if (unique === h.toBigInt()) return unique
	}
	return undefined
}
