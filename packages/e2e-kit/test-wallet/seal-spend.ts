/**
 * `sealSpendRequest`, wallet side. The page sends a ragequit intent and the enclave's L1 address; the wallet builds the
 * hub's sponsored `ragequit` itself, simulates it, finds the notes it spends among its own, builds the validity request
 * and seals it to the enclave's registered key. It never takes the payload, the link, the notes or `nhkM` from the page.
 * Its checks run in the closed list's order, none before consent reading the wallet's accounts, and every failure
 * inside is a code from that list: no error's text ever reaches the page.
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
import { receiptFor } from "@pp/bridge-core/tx-effect"
import {
	outputsOf,
	ragequitValidityRequest,
	type SimulatedEffects,
	sealForEnclave,
	type ValidityLink,
} from "@pp/bridge-core/validity-request"
import { type SealSpendResult, type SpendIntentV1, SpendIntentV1Schema, type SpendWalletRefusal } from "@pp/bridge-core/wallet-schema"
import { noteHashNonce, uniqueNoteHash } from "@pp/bridge-spec/aztec/notes"
import { validityDigestV1 } from "@pp/bridge-spec/aztec/validity"
import { spendNullifier } from "@pp/tee-policy/binder"
import { siloedLabelledNote } from "@pp/tee-policy/notes"
import type { ExitEntry, SpentNote, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { checkValidity } from "@pp/tee-policy/validity"
import type { P256Point, SealedRequest } from "@pp/tee-seal"
import { type Address, bytesToHex, getAddress, type Hex, isAddress } from "viem"
import type { HeldNote } from "./debug-notes"
import type { ConsentRequest } from "./seal-validity"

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
	/** The link of every validity request on the deployment (`validityLinkOf`). */
	link(rollupVersion: bigint): Promise<ValidityLink>
	/** A spent note's creation hints at `anchor` (`creationOf`). */
	creation(core: ValidityRequestV1["core"], t0: TxHash, anchor: BlockHeader): Promise<SpentNote["creation"]>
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
	node: Pick<AztecNode, "getTxReceipt" | "getL1ToL2MessageMembershipWitness">
	seal(recipient: P256Point, plaintext: Uint8Array): Promise<SealedRequest>
	/** Milliseconds, as `Date.now`. */
	now(): number
}

type SealedSpend = Extract<SealSpendResult, { ok: true }>

/**
 * An enclave and its encryption key as one pin read found them, and the L1 block it read: the address checksummed, the
 * key lower-case.
 */
type Recipient = { tee: Address; encKey: string; at: bigint }

const sameRecipient = (a: Pick<Recipient, "tee" | "encKey">, b: Pick<Recipient, "tee" | "encKey">): boolean =>
	a.tee === b.tee && a.encKey === b.encKey

/** A spend the wallet built and sealed, kept in memory for a replay and for the send that publishes its S1. */
export type KeptSpend = {
	/** The account, the exit and the seed (`slotOf`): at most one entry each. */
	slot: string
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
	/** When the entry dies, as `SealSpendDeps.now` counts. */
	expires: number
}

const KEPT_SPENDS = 16
export const KEPT_SPEND_MS = 10 * 60_000

/**
 * The kept spends, oldest first, keyed by their body's digest: a send finds its entry from the S1 it carries, and takes
 * it only if the map still holds that same object. A ragequit that leaves no change writes no output, so its body does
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

	/** The live entry whose body has `digest`. */
	byDigest(digest: Hex, now: number): KeptSpend | undefined {
		this.#expire(now)
		return this.#byDigest.get(digest)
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

type RagequitIntent = Extract<SpendIntentV1, { kind: "ragequit" }>

/** The ragequit intent `SpendIntentV1Schema` takes from `json`; `undefined` for anything else. */
function intentOf(json: string): RagequitIntent | undefined {
	try {
		const parsed = SpendIntentV1Schema.safeParse(JSON.parse(json))
		return parsed.success && parsed.data.kind === "ragequit" ? parsed.data : undefined
	} catch {
		return undefined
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

/** The account, the exit and the seed. */
const slotOf = (i: RagequitIntent): string => {
	const [e] = i.exits
	return [i.from, e.payee.toLowerCase(), e.amount, e.label, i.outputSeed].join(":")
}
const replayKey = (slot: string, r: Recipient): string => `${slot}:${r.tee}:${r.encKey}`

type PinRead = { key: TeeKey; recipient: Recipient; endpoints: RollupEndpoints }
/** What a build takes from the checks before it. */
type Build = { intent: RagequitIntent; slot: string; enclave: Address; nhkM: GrumpkinScalar; setup: SpendSetup }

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

/** The intent's checks up to the account's key, in the closed list's order; the build's context, or a refusal. */
async function checked(json: string, tee: string, d: SealSpendDeps, s: SpendSeals): Promise<{ build: Build; read: PinRead }> {
	const intent = intentOf(json)
	// A mixed-case address must pass its checksum, as `getAddress` requires.
	if (!intent || !isAddress(tee)) return refusal("INVALID_REQUEST")
	const setup = d.setup ?? refusal("PIN_MISSING")
	const [exit] = intent.exits
	if (!payeeAllowed(setup.bridge.portal, exit.payee)) refusal("INVALID_REQUEST")
	const enclave = getAddress(tee)
	const read = await pinRead(d, setup.pin, enclave, s)
	const shown = { payee: exit.payee, amount: exit.amount.toString(), label: exit.label }
	const consent: ConsentRequest = { accounts: [intent.from], tee: enclave, operation: "sealSpend", exit: shown }
	if (!(await step("CONSENT_DENIED", () => d.consent(consent)))) refusal("CONSENT_DENIED")
	if (!(await d.held()).includes(intent.from)) refusal("ACCOUNT_NOT_HELD")
	const nhkM = d.nhkOf(intent.from) ?? refusal("ACCOUNT_NOT_DEDICATED")
	return { build: { intent, slot: slotOf(intent), enclave, nhkM, setup }, read }
}

/**
 * Seals the ragequit `intent` asks for, built by the wallet, to the key `tee` registered under the wallet's pin, with
 * the payload and the anchor it was built at; or refuses with the code of the first check that fails. An intent a kept
 * entry answers gets that entry's answer again; an identical one already building shares that build.
 * @returns never a rejection for a failure inside: a dependency's throw is a refusal, its text dropped
 */
export async function sealSpend(intent: string, tee: string, d: SealSpendDeps, s: SpendSeals): Promise<SealSpendResult> {
	try {
		const { build, read } = await checked(intent, tee, d, s)
		const kept = s.kept.find(build.slot, read.recipient, d.now())
		if (kept) return kept.answer
		const key = replayKey(build.slot, read.recipient)
		const shared = s.building.get(key)
		if (shared) return await shared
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

/** One admitted build. A build that waited reads the pin again, and is answered by an entry kept under that read. */
async function turn(b: Build, first: PinRead | undefined, d: SealSpendDeps, s: SpendSeals): Promise<SealSpendResult> {
	try {
		const read = first ?? (await pinRead(d, b.setup.pin, b.enclave, s))
		if (!first) {
			const kept = s.kept.find(b.slot, read.recipient, d.now())
			if (kept) return kept.answer
		}
		return await built(b, read, d, s)
	} catch (e) {
		return refusalOf(e)
	}
}

/** The hub's sponsored `ragequit` of the intent's exit, carrying the intent's seed as its one output seed. */
async function payloadOf(b: Build): Promise<ExecutionPayload> {
	const [exit] = b.intent.exits
	const payload = await ragequitCalls(b.setup.bridge, { payee: exit.payee, amount: exit.amount, label: BigInt(exit.label) })
	return withOneOutputSeed(payload, AztecAddress.fromStringUnsafe(b.setup.bridge.token), Fr.fromHexString(b.intent.outputSeed))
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
	const { request, link, digest, sealed } = await step("SPEND_NOT_BUILT", async () => {
		const { request, link } = await requestOf(b, simulation, read, d)
		const digest = validityDigestV1(await checkValidity(request))
		return { request, link, digest, sealed: await sealForEnclave(read.key.encKey, request, d.seal) }
	})
	if (!s.recipient || !sameRecipient(s.recipient, read.recipient)) return refuse("SPEND_NOT_BUILT")
	const { payload, responseKey } = sealed
	// The SDK's result schema types `feePayer` as a key always present, which `ExecutionPayload` declares optional.
	const answer: SealedSpend = {
		ok: true,
		payload: bytesToHex(payload),
		responseKey: bytesToHex(responseKey),
		anchor,
		tx: { ...tx, feePayer: tx.feePayer },
	}
	const { tee, encKey } = read.recipient
	const { intent, slot } = b
	const expires = d.now() + KEPT_SPEND_MS
	s.kept.keep(
		{ slot, account: intent.from, intent, tee, encKey, tx, anchorHeader: simulation.anchor, request, link, digest, answer, expires },
		d.now(),
	)
	return answer
}

/**
 * The validity request for the simulated spend, and the link it was built under: its notes among the wallet's, their
 * creations, its change and its exit.
 */
async function requestOf(b: Build, sim: SpendSimulation, read: PinRead, d: SealSpendDeps) {
	const token = AztecAddress.fromStringUnsafe(b.setup.bridge.token)
	const notes = await spentNotes(b, sim, token, d)
	const link = await b.setup.link(read.endpoints.rollupVersion)
	const owner = await d.completeAddressOf(AztecAddress.fromStringUnsafe(b.intent.from))
	const binder = { kind: "masterNhk" as const, nhkM: b.nhkM }
	const spends = await Promise.all(
		notes.map(async ({ note, t0 }) => ({ ...note, owner, binder, creation: await b.setup.creation(link.core, t0, sim.anchor) })),
	)
	const [exit] = b.intent.exits
	const exits: ExitEntry[] = [
		{
			kind: "ragequit",
			payee: exit.payee.toLowerCase() as Address,
			parts: [{ label: Fr.fromHexString(exit.label), amount: exit.amount }],
		},
	]
	const outputs = outputsOf(sim, token)
	const request = await ragequitValidityRequest(d.node, link, spends, { outputs, exits, anchor: sim.anchor, simulated: sim.effects })
	return { request, link }
}

/**
 * The held notes the simulation spends: each nullifier it made past its own first must be one a note of the exit's
 * label derives under the account's `nhkM`, or nothing is built. No note is read once every nullifier is answered, and
 * a note whose creation cannot be read answers none, so only a note the spend needs can fail it.
 */
async function spentNotes(b: Build, sim: SpendSimulation, token: AztecAddress, d: SealSpendDeps): Promise<HeldNote[]> {
	const unanswered = new Set(sim.effects.nullifiers.slice(1).map((n) => n.toBigInt()))
	const label = BigInt(b.intent.exits[0].label)
	const spent: HeldNote[] = []
	// A ragequit burns only its label's notes.
	for (const held of await d.notes(token, AztecAddress.fromStringUnsafe(b.intent.from))) {
		if (unanswered.size === 0) break
		if (held.note.label.toBigInt() !== label) continue
		const unique = await uniqueIn(d.node, held, token).catch(() => undefined)
		if (unique !== undefined && unanswered.delete(await spendNullifier(b.nhkM, token, unique))) spent.push(held)
	}
	if (unanswered.size > 0 || spent.length === 0) refusal("SPEND_NOT_BUILT")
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
