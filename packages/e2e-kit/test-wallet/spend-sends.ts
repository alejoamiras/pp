/**
 * The send-time check of a policy generation. A spend, the hub's `ragequit` or a screened spend's call (the token's
 * `transfer_private` or `transfer_private_labels`, the hub's `exit_private` or `exit_private_pair`), goes out only
 * through `sendSealed`: the wallet opens the enclave's answer to a kept spend's request, checks its S1 against that
 * request, publishes it into the payload it built and sends that, once, and only when its proof spends that request's
 * notes. The page's `sendTx` refuses every such payload, the hub's public exit, and every other token call that spends a
 * private note, at the payload's top level or as an unshield's public step. Every send holds the wallet's one send slot
 * (`SendSlot`) from its entry until its node transport call settles: stage (a) checks the payload at the entry, stage
 * (b) the proven transaction before it reaches the node, against the slot's holder alone.
 *
 * Stated limits: a hub or token call made from another contract's code is checked only as stage (b) reads the proven
 * transaction, through the public calls it enqueues to the hub and the token and its private logs under the token's
 * tag. One made from another contract's public code shows in neither. A private transfer made from another contract's
 * private code enqueues no call and publishes no S1, so it is sent when no log that may publish a spend's S1 is
 * published alongside.
 */
import { ExecutionPayloadSchema } from "@aztec-labs/aztec.js/wallet"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { ExecutionPayload, Tx, TxHash } from "@aztec-labs/stdlib/tx"
import { signValiditySealed } from "@pp/bridge-core/policy-signer"
import {
	checkPublishedS1,
	publishedS1,
	ragequitValidityRequest,
	type SimulatedEffects,
	screenedValidityRequest,
	signerInAnchor,
	simulatedEffectsOf,
	ValidityRequestError,
	type WitnessNode,
	withS1,
} from "@pp/bridge-core/validity-request"
import {
	ENCLAVE_SEALED_REFUSALS,
	MAX_SEALED_ANSWER_CHARS,
	type SealedSendRefusal,
	type SendSealedSpendResult,
	SPEND_SEND_MESSAGES,
	type SpendSendMessage,
	TRANSIENT_SEALED_SEND_REFUSALS,
} from "@pp/bridge-core/wallet-schema"
import { encodeValidityPayloadV1 } from "@pp/bridge-spec/aztec/da"
import type { ValidityV1 } from "@pp/bridge-spec/aztec/validity"
import type { SignedValidityV1, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { type OneS1, oneS1 } from "@pp/tee-policy/s1"
import type { Address, Hex, PublicClient } from "viem"
import { ENQUEUED_EXITS, ENQUEUED_UNSHIELDS, hubPublicCall, payloadScope, tokenPublicCall } from "./hub-calls"
import { type KeptSpend, type KeptSpends, type Recipient, sameRecipient } from "./seal-spend"
import { type Holder, type ProtectedSend, SendRefusal, SendSlot } from "./send-slot"

/** What the check reads of the wallet's deployment and state. */
export type SendSetup = {
	hub: AztecAddress
	token: AztecAddress
	/** The registry an S1's signer must be registered on. */
	teeRegistry: Address
	l1(): Pick<PublicClient, "readContract">
	/** Where the request is built again from, against the proof's effects. */
	node: WitnessNode
	kept: KeptSpends
	/** The enclave and key the wallet's latest pin read observed; a kept spend sealed to another is not sent. */
	recipient(): Pick<Recipient, "tee" | "encKey"> | undefined
	/** Milliseconds, as `KeptSpend.expires` counts. */
	now(): number
}

/** One `sendSealed` call: its own holder, the entry its handle named, and whether it took that entry to send it. */
type Invocation = { holder?: Holder; found?: KeptSpend; taken?: boolean }

/** Sends the payload the wallet composed, as the account, and gives its hash once the node took it. */
export type SendBuilt = (payload: ExecutionPayload, from: AztecAddress) => Promise<TxHash>

const refuse = (code: SpendSendMessage = "SPEND_SEND_REFUSED"): never => {
	throw new SendRefusal(code)
}

const SEND_MESSAGES: readonly string[] = SPEND_SEND_MESSAGES
const ENCLAVE_CODES: ReadonlySet<string> = new Set(ENCLAVE_SEALED_REFUSALS)
const TRANSIENT: ReadonlySet<SealedSendRefusal> = new Set(TRANSIENT_SEALED_SEND_REFUSALS)
const S1_CHECKS: ReadonlySet<string> = new Set<SealedSendRefusal>([
	"S1_INVALID",
	"SIGNER_UNREGISTERED",
	"SIGNER_NOT_IN_ANCHOR",
	"NODE_INCONSISTENT",
])
/** Standard base64, padded, as the enclave's front writes a sealed answer. */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
/**
 * How many handles' refusals the wallet remembers; past the bound, the oldest go. A refusal ended its entry, so a
 * forgotten handle reads `SPEND_UNKNOWN`, which stays true: nothing was sent.
 */
export const SEALED_OUTCOMES = 64

const refused = (refusal: SealedSendRefusal): SendSealedSpendResult => ({ ok: false, refusal })

/**
 * The enclave's signed answer that `answer` opens to under `entry`'s key, read as the page's sealed signing reads it
 * (`signValiditySealed`); the code it names when it signed nothing, `ENCLAVE_REFUSED` for a code not the enclave's.
 * The length and the alphabet are checked before anything is decoded.
 */
async function opened(entry: KeptSpend, answer: string): Promise<SignedValidityV1 | SealedSendRefusal> {
	if (answer.length > MAX_SEALED_ANSWER_CHARS || !BASE64.test(answer)) return "RESPONSE_MALFORMED"
	try {
		// The front has already answered; this transport hands its answer back as the front wrote it.
		const relayed = async () => jsonStringify({ ok: true, ciphertext: answer })
		const read = await signValiditySealed(relayed, { payload: new Uint8Array(), responseKey: entry.responseKey })
		if (read.ok) return read.result
		return ENCLAVE_CODES.has(read.error) ? (read.error as SealedSendRefusal) : "ENCLAVE_REFUSED"
	} catch {
		return "RESPONSE_MALFORMED"
	}
}

/**
 * `signed` as the transaction publishes it, once it answers `entry`'s own request; the code of the check that failed
 * otherwise, and `L1_UNAVAILABLE` for a read that failed. `signerInAnchor` gives the registration's index and proves
 * the anchor's L1→L2 tree holds it; `publishedS1` proves the signature is `entry.tee`'s and the body the one the policy
 * signs for the request, and sets that index. Only `checkPublishedS1` proves the registry's message at the index is the
 * `register_signer` leaf of the S1's own key for the request's link; its repeat of the anchor and policy checks costs
 * one registry read and one policy run per send.
 */
async function checkedS1(s: SendSetup, entry: KeptSpend, signed: SignedValidityV1): Promise<ValidityV1 | SealedSendRefusal> {
	try {
		const leaf = await signerInAnchor(s.l1(), s.teeRegistry, entry.tee, entry.anchorHeader)
		const s1 = await publishedS1(leaf, signed, entry.request)
		await checkPublishedS1(s.l1(), s.teeRegistry, entry.tee, s1, entry.request)
		return s1
	} catch (e) {
		if (!(e instanceof ValidityRequestError)) return "L1_UNAVAILABLE"
		return S1_CHECKS.has(e.code) ? (e.code as SealedSendRefusal) : "S1_INVALID"
	}
}

/** A public call a proven transaction enqueues to the hub or the token, as `<contract>:<function>`. */
type Enqueued = `${"hub" | "token"}:${string}`

/** The calls only a ragequit or an exit enqueues: a transaction that makes one takes the protected path. */
const SPEND_CALLS: readonly Enqueued[] = ["hub:_ragequit_ticket", "hub:_exit_ticket", "token:finish_checked_burn"]

/** What each kind's proven transaction enqueues to the hub and the token: exactly these, in any order. */
const ENQUEUED_BY_KIND: Readonly<Record<KeptSpend["intent"]["kind"], readonly Enqueued[]>> = {
	ragequit: ["hub:_ragequit_ticket"],
	screened: [],
	"screened-labels": [],
	"screened-exit": ["hub:_exit_ticket", "token:finish_checked_burn"],
}

const sameCalls = (a: readonly Enqueued[], b: readonly Enqueued[]): boolean =>
	a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n")

/**
 * The error the page's `sendTx` fails with: a refusal's fixed message; the send's own error otherwise, prefixed when its
 * message is exactly a fixed one. A rejection that is no `Error` crosses to the page as `String(e)`, so that is its
 * message.
 */
function edgeError(e: unknown): unknown {
	if (e instanceof SendRefusal) return new Error(e.code)
	const message = e instanceof Error ? e.message : String(e)
	return SEND_MESSAGES.includes(message) ? new Error(`wallet: ${message}`) : e
}

/** `p` as the SDK's `ExecutionPayload` schema writes it back, so two payloads compare field by field. */
export const wireOf = async (p: ExecutionPayload): Promise<string> =>
	jsonStringify(await ExecutionPayloadSchema.parseAsync(JSON.parse(jsonStringify(p))))

const sameS1 = (a: ValidityV1, b: ValidityV1): boolean => {
	try {
		return encodeValidityPayloadV1(a).join() === encodeValidityPayloadV1(b).join()
	} catch {
		return false
	}
}

/** Logs under the token's tag that are one claims S1, or none: anything else may publish a spend's S1. */
const ordinaryS1 = (found: OneS1): boolean => ("s1" in found ? found.s1.kind === "claims" : found.problem === "missing")

/** `entry`'s request built again, by its kind's builder, from `simulated`. */
function requestAgain(node: WitnessNode, entry: KeptSpend, simulated: SimulatedEffects): Promise<ValidityRequestV1> {
	const { kind, spends, outputs, exits, asp } = entry.request
	const at = { outputs, exits, anchor: entry.anchorHeader, simulated }
	if (kind === "ragequit") return ragequitValidityRequest(node, entry.link, spends, at)
	if (kind !== "screened" || !asp) return refuse()
	const paths = new Map(asp.members.map((m) => [m.label.toBigInt(), { ...m.path, siblings: m.path.siblings.map((s) => s.toBigInt()) }]))
	return screenedValidityRequest(node, entry.link, spends, { ...at, asp: { liveness: asp.liveness, paths } })
}

export class SpendSends {
	/**
	 * Each known handle's send while it runs, then its outcome. A hash or `SPEND_SEND_UNCERTAIN` stays for the session:
	 * one per send the user approved, and forgetting it would read as nothing sent.
	 */
	readonly #outcomes = new Map<string, Promise<SendSealedSpendResult>>()
	/** The handles whose outcome is a refusal the map remembers, oldest first; only these are ever evicted. */
	readonly #refusals = new Set<string>()

	constructor(
		private readonly s: SendSetup,
		readonly slot: SendSlot = new SendSlot(),
	) {}

	/**
	 * The page's `sendTx`: `send()`, run while this invocation holds the slot, once stage (a) found its payload makes no
	 * spend. The slot is freed when its node transport call settles, or when this call settles if it is still the holder.
	 * @throws Error `SPEND_SEND_REFUSED` for a spend or another call that spends a private note, `SPEND_EXIT_UNSUPPORTED`
	 *   for the hub's public exit, `SPEND_WALLET_STUCK` while a dead send holds the slot; the send's own error otherwise,
	 *   as `wallet: <message>` when its message is exactly one of those
	 */
	async send<T>(payload: ExecutionPayload, send: () => Promise<T>): Promise<T> {
		let holder: Holder | undefined
		try {
			holder = await this.slot.acquire()
			const scope = await payloadScope(payload, this.s.hub, this.s.token)
			if (scope === "exit") refuse("SPEND_EXIT_UNSUPPORTED")
			if (scope !== "other") refuse()
			this.slot.check(holder)
			return await send()
		} catch (e) {
			throw edgeError(e)
		} finally {
			if (holder) this.slot.release(holder)
		}
	}

	/**
	 * Sends the kept spend `handle` names once `answer`, the enclave's sealed answer to its request, opens to an S1 for
	 * that request: the payload it was built as, with that S1 published (`withS1`), through stage (b). The same handle
	 * again, at once or later, answers the same outcome while the wallet runs, unless it was one of
	 * `TRANSIENT_SEALED_SEND_REFUSALS`, after which the entry stays and a new answer may be sent; every other refusal
	 * drops the entry. A handle the wallet holds no live spend or outcome for is `SPEND_UNKNOWN` and is not remembered.
	 * @returns never a rejection: every failure is a code, and none carries a dependency's text
	 */
	sendSealed(handle: string, answer: string, send: SendBuilt): Promise<SendSealedSpendResult> {
		const known = this.#outcomes.get(handle)
		if (known) return known
		// Looked up before the map, in the same step, so an unknown handle never takes a place in it.
		const entry = this.s.kept.byHandle(handle, this.s.now())
		if (!entry || !this.#live(entry)) return Promise.resolve(refused("SPEND_UNKNOWN"))
		const run = this.#sealed(entry, answer, send)
		this.#outcomes.set(handle, run)
		void run.then((r) => this.#settled(handle, r))
		return run
	}

	/** Forgets a transient or `SPEND_UNKNOWN` outcome, and keeps a refusal among the last `SEALED_OUTCOMES`. */
	#settled(handle: string, r: SendSealedSpendResult): void {
		if (r.ok || r.refusal === "SPEND_SEND_UNCERTAIN") return
		if (TRANSIENT.has(r.refusal) || r.refusal === "SPEND_UNKNOWN") {
			this.#outcomes.delete(handle)
			return
		}
		this.#refusals.add(handle)
		for (const h of this.#refusals) {
			if (this.#refusals.size <= SEALED_OUTCOMES) break
			this.#refusals.delete(h)
			this.#outcomes.delete(h)
		}
	}

	async #sealed(entry: KeptSpend, answer: string, send: SendBuilt): Promise<SendSealedSpendResult> {
		const inv: Invocation = { found: entry }
		try {
			const holder = await this.slot.acquire()
			inv.holder = holder
			const signed = await opened(entry, answer)
			if (typeof signed === "string") return this.#ended(entry, signed)
			const s1 = await checkedS1(this.s, entry, signed)
			if (typeof s1 === "string") return this.#ended(entry, s1)
			const payload = await withS1(entry.tx, this.s.token, s1, entry.anchorHeader)
			// Nothing awaits from here to the record: the holder and the map are read and changed in one step.
			this.slot.check(holder)
			// The entry may have expired, or the enclave's key rotated, during the L1 reads.
			if (!this.#live(entry) || !this.s.kept.take(entry)) return refused("SPEND_UNKNOWN")
			inv.taken = true
			holder.protected = { entry, capsuleS1: s1, broadcastStarted: false }
			const txHash = await send(payload, AztecAddress.fromStringUnsafe(entry.account))
			return { ok: true, txHash: txHash.toString() as Hex }
		} catch (e) {
			return this.#failed(inv, e)
		} finally {
			if (inv.holder) this.slot.release(inv.holder)
		}
	}

	/** The outcome of an invocation that threw `e`: uncertain once the node was called, else nothing sent and its entry ended. */
	#failed(inv: Invocation, e: unknown): SendSealedSpendResult {
		if (inv.holder?.protected?.broadcastStarted) return refused("SPEND_SEND_UNCERTAIN")
		if (inv.found && !inv.taken) this.s.kept.take(inv.found)
		return refused(e instanceof SendRefusal ? e.code : "SPEND_SEND_REFUSED")
	}

	/** `code` as the outcome for `entry`, which it drops unless the code is transient. */
	#ended(entry: KeptSpend, code: SealedSendRefusal): SendSealedSpendResult {
		if (!TRANSIENT.has(code)) this.s.kept.take(entry)
		return refused(code)
	}

	/**
	 * Stage (b): `forward`, which hands `tx` to the node, once the proven transaction passed the check against the slot's
	 * holder. The slot is freed once `forward` settles, unless the holder died meanwhile.
	 * @throws SendRefusal for a transaction the check refuses, with no call to `forward`
	 */
	async submit(tx: Tx, forward: () => Promise<void>): Promise<void> {
		const holder = this.slot.live()
		const record = await this.#branch(tx, holder)
		this.slot.check(holder)
		// The proof may have taken longer than the entry lives, or the enclave's key rotated meanwhile.
		if (record && !this.#live(record.entry)) refuse()
		if (record) record.broadcastStarted = true
		try {
			await forward()
		} finally {
			if (!holder.dead) this.slot.release(holder)
		}
	}

	/**
	 * The protected record `tx` answers, or `null` on the ordinary path: a transaction that enqueues a ragequit's or an
	 * exit's call (`SPEND_CALLS`), whoever made it, or may publish a spend's S1 takes the protected path, and a protected
	 * holder takes no other. There it enqueues exactly its kind's hub and token calls.
	 */
	async #branch(tx: Tx, holder: Holder): Promise<ProtectedSend | null> {
		const enqueued = await this.#enqueuedCalls(tx)
		const found = await oneS1(tx.data.getNonEmptyPrivateLogs(), this.s.token.toString() as Hex)
		if (!enqueued.some((c) => SPEND_CALLS.includes(c)) && ordinaryS1(found)) return holder.protected === null ? null : refuse()
		const record = holder.protected ?? refuse()
		if (!("s1" in found) || !sameS1(found.s1, record.capsuleS1)) refuse()
		const { entry } = record
		if (!sameCalls(enqueued, ENQUEUED_BY_KIND[entry.intent.kind])) refuse()
		// The proof picks its notes again: built again from its effects, the request must be the one the S1 answers. A
		// screened builder admits effects beyond the request's (`spendsAmong`, `outputsHeldOnce`).
		const again = await requestAgain(this.s.node, entry, simulatedEffectsOf(tx.data))
			.then(jsonStringify)
			.catch(() => undefined)
		if (again !== jsonStringify(entry.request)) refuse()
		return record
	}

	/**
	 * The name of each hub and token call `tx` enqueues; a refusal for one that does not decode, an exit this wallet does
	 * not send, or an unshield's public step.
	 */
	async #enqueuedCalls(tx: Tx): Promise<Enqueued[]> {
		const names: Enqueued[] = []
		for (const call of tx.getPublicCallRequestsWithCalldata()) {
			const at = call.request.contractAddress
			if (at.equals(this.s.hub)) {
				const name = (await hubPublicCall(call)) ?? refuse()
				if (ENQUEUED_EXITS.includes(name)) refuse("SPEND_EXIT_UNSUPPORTED")
				names.push(`hub:${name}`)
			} else if (at.equals(this.s.token)) {
				const name = (await tokenPublicCall(call)) ?? refuse()
				if (ENQUEUED_UNSHIELDS.includes(name)) refuse()
				names.push(`token:${name}`)
			}
		}
		return names
	}

	/** Whether `e` has not expired and is sealed to the latest recipient. */
	#live(e: KeptSpend): boolean {
		const latest = this.s.recipient()
		return e.expires > this.s.now() && latest !== undefined && sameRecipient(latest, e)
	}
}
