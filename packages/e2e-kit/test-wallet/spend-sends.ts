/**
 * The send-time check of a policy generation. A payload that calls the hub's `ragequit`, or a screened spend's call
 * (the token's `transfer_private` or `transfer_private_labels`, the hub's `exit_private` or `exit_private_pair`), is
 * sent only when it is the payload a kept spend of that kind was built as, plus the S1 the enclave signed for that
 * spend's request, and only when its proof spends that request's notes. The hub's public exit is refused, and so is
 * every other token call that spends a private note, at the payload's top level or as an unshield's public step. Every send holds the wallet's one send slot (`SendSlot`) from its entry until
 * its node transport call settles: stage (a) checks the payload at the entry, stage (b) the proven transaction before
 * it reaches the node, against the slot's holder alone.
 *
 * Stated limits: a hub or token call made from another contract's code is checked only as stage (b) reads the proven
 * transaction, through the public calls it enqueues to the hub and the token and its private logs under the token's
 * tag. One made from another contract's public code shows in neither. A private transfer made from another contract's
 * private code enqueues no call and publishes no S1, so it is sent when no log that may publish a spend's S1 is
 * published alongside.
 */
import { NO_FROM } from "@aztec-labs/aztec.js/account"
import { ExecutionPayloadSchema, type SendOptions } from "@aztec-labs/aztec.js/wallet"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { ExecutionPayload, Tx } from "@aztec-labs/stdlib/tx"
import {
	checkPublishedS1,
	ragequitValidityRequest,
	type SimulatedEffects,
	screenedValidityRequest,
	simulatedEffectsOf,
	VALIDITY_PAYLOAD_SLOT,
	validityFromCapsule,
	type WitnessNode,
	withS1,
} from "@pp/bridge-core/validity-request"
import { SPEND_SEND_MESSAGES, type SpendSendMessage } from "@pp/bridge-core/wallet-schema"
import { encodeValidityPayloadV1 } from "@pp/bridge-spec/aztec/da"
import { type ValidityV1, validityDigestV1 } from "@pp/bridge-spec/aztec/validity"
import type { ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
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

/** What stage (a) reads of a send's options. */
type SendScope = Pick<SendOptions, "from" | "additionalScopes" | "sendMessagesAs" | "authWitnesses" | "capsules">

/** One `sendTx` call: its own holder, the kind of spend its payload makes when it is protected, and the entry it found. */
type Invocation = { holder?: Holder; kind?: KeptSpend["intent"]["kind"]; entry?: KeptSpend }

const refuse = (code: SpendSendMessage = "SPEND_SEND_REFUSED"): never => {
	throw new SendRefusal(code)
}

const SEND_MESSAGES: readonly string[] = SPEND_SEND_MESSAGES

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
 * The error `sendTx` fails with: a refusal's fixed message; for a protected send, whether the node was called, read
 * through its own holder; an ordinary send's own error otherwise, prefixed when its message is exactly a fixed one. A
 * rejection that is no `Error` crosses to the page as `String(e)`, so that is its message.
 */
function edgeError(inv: Invocation, e: unknown): unknown {
	if (e instanceof SendRefusal) return new Error(e.code)
	if (inv.kind) return new Error(inv.holder?.protected?.broadcastStarted ? "SPEND_SEND_UNCERTAIN" : "SPEND_SEND_REFUSED")
	const message = e instanceof Error ? e.message : String(e)
	return SEND_MESSAGES.includes(message) ? new Error(`wallet: ${message}`) : e
}

/** The S1 the payload's one validity capsule carries, in `validityCapsule`'s layout; `undefined` for anything else. */
function capsuleS1(payload: ExecutionPayload): ValidityV1 | undefined {
	const at = payload.capsules.filter((c) => c.storageSlot.equals(VALIDITY_PAYLOAD_SLOT))
	return at.length === 1 ? validityFromCapsule(at[0]!.data) : undefined
}

const none = (v: readonly unknown[] | undefined): boolean => v === undefined || v.length === 0

/** `opts` sends as `account`, and carries no scope, sender, auth witness or capsule of its own. */
const sendsAs = (opts: SendScope, account: string): boolean =>
	opts.from !== NO_FROM &&
	opts.from.toString() === account &&
	none(opts.additionalScopes) &&
	opts.sendMessagesAs === undefined &&
	none(opts.authWitnesses) &&
	none(opts.capsules)

/** `p` as the SDK's `ExecutionPayload` schema writes it back, so two payloads compare field by field. */
const wireOf = async (p: ExecutionPayload): Promise<string> =>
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
	constructor(
		private readonly s: SendSetup,
		readonly slot: SendSlot = new SendSlot(),
	) {}

	/**
	 * `send()`, run while this invocation holds the slot, once its payload passed stage (a). The slot is freed when its
	 * node transport call settles, or when this call settles if it is still the holder; an entry it found is dropped.
	 * @throws Error `SPEND_SEND_REFUSED`, `SPEND_EXIT_UNSUPPORTED` or `SPEND_WALLET_STUCK` for a refusal; for any other
	 *   failure of a protected send, `SPEND_SEND_REFUSED` before the node was called and `SPEND_SEND_UNCERTAIN` after;
	 *   an ordinary send's own error otherwise, as `wallet: <message>` when its message is exactly one of those
	 */
	async send<T>(payload: ExecutionPayload, opts: SendScope, send: () => Promise<T>): Promise<T> {
		const inv: Invocation = {}
		try {
			const holder = await this.slot.acquire()
			inv.holder = holder
			const scope = await payloadScope(payload, this.s.hub, this.s.token)
			if (scope === "exit") refuse("SPEND_EXIT_UNSUPPORTED")
			if (scope === "refused") refuse()
			if (scope === "ragequit" || scope === "screened") inv.kind = scope
			if (inv.kind) await this.#stageA(payload, opts, inv, holder)
			else this.slot.check(holder)
			return await send()
		} catch (e) {
			throw edgeError(inv, e)
		} finally {
			if (inv.holder) this.slot.release(inv.holder)
			if (inv.entry) this.s.kept.take(inv.entry)
		}
	}

	/**
	 * The payload is the kept entry's plus `withS1`'s additions, for an S1 that entry's request was signed. The whole
	 * comparison also holds the payload to its entry's kind.
	 */
	async #stageA(payload: ExecutionPayload, opts: SendScope, inv: Invocation, holder: Holder): Promise<void> {
		const s1 = capsuleS1(payload) ?? refuse()
		const entry = this.s.kept.byDigest(validityDigestV1(s1), this.s.now()) ?? refuse()
		inv.entry = entry
		if (!sendsAs(opts, entry.account)) refuse()
		await checkPublishedS1(this.s.l1(), this.s.teeRegistry, entry.tee, s1, entry.request)
		const expected = await withS1(entry.tx, this.s.token, s1, entry.anchorHeader)
		if ((await wireOf(payload)) !== (await wireOf(expected))) refuse()
		// Nothing awaits from here to the record: the holder and the map are read and changed in one step.
		this.slot.check(holder)
		// The entry may have expired during the L1 read.
		if (!this.#live(entry) || !this.s.kept.take(entry)) refuse()
		holder.protected = { entry, capsuleS1: s1, broadcastStarted: false }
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
