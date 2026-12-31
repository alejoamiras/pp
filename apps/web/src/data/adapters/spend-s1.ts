import { Fr } from "@aztec-labs/aztec.js/fields"
import { type ExecutionPayload, TxHash } from "@aztec-labs/aztec.js/tx"
import { ExecutionPayloadSchema, type Wallet } from "@aztec-labs/aztec.js/wallet"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { PolicySignerRefused, type SignerTransport } from "@pp/bridge-core/policy-signer"
import { type AnchorNode, signerInAnchor, type ValidityLink, ValidityRequestError } from "@pp/bridge-core/validity-request"
import {
	ENCLAVE_SEALED_REFUSALS,
	type SealedSendRefusal,
	type SealSpendResult,
	type SendSealedSpendResult,
	SPEND_SEAL_REQUEST,
	SPEND_SEND_SEALED,
	TRANSIENT_SEALED_SEND_REFUSALS,
} from "@pp/bridge-core/wallet-schema"
import { SPEND_WINDOW } from "@pp/label-paths"
import { type Address, type Hex, hexToBytes, type PublicClient } from "viem"
import type { AppContract } from "../capabilities"
import { BridgeFailure, jsonString, NothingSent, type SpendCode, spendRefusalCode } from "../errors"
import type { IntentHooks, Sent } from "../ports"
import type { AztecAddress } from "../stack-types"
import { type AztecDeps, boundTo, sendThroughWallet } from "./aztec"
import { stopForVerdict } from "../signer-verdict"
import type { SealerEnclave } from "./claim-s1"

/**
 * One attempt at a spend of the intent `key` names: `live` while neither the page (its `IntentHooks.live`) nor the
 * keeper (`clear`) has dropped the intent since the attempt began.
 */
export interface SpendAttempt {
	/** @throws BridgeFailure `CONTEXT_CHANGED` once the attempt is no longer live: it keeps no seed and asks nothing more */
	check(): void
	/**
	 * The intent's kept output seed, drawn and kept if none is.
	 * @throws BridgeFailure `CONTEXT_CHANGED` as `check`
	 */
	seed(): Fr
	/** Drops the intent's kept seed if it is still the one this attempt drew, whether or not the attempt is live. */
	drop(): void
	/**
	 * Keeps the seed this attempt drew again, after a send that sent nothing and left the wallet's spend kept, while the
	 * attempt is live and no other seed is kept.
	 */
	restore(): void
}

/**
 * One intent's output seed at a time, kept until a send of it is handed to the wallet, a stale anchor, another intent, or
 * the page's `clear`, which also ends every attempt begun before it.
 */
export function seedKeeper() {
	let kept: { key: string; seed: Fr } | undefined
	let generation = 0
	return {
		/** An attempt at `key`'s intent, begun now, which also ends once `page` reads false. */
		attempt(key: string, page: () => boolean): SpendAttempt {
			const begun = generation
			let drawn: Fr | undefined
			const live = () => begun === generation && page()
			const check = () => {
				if (!live()) throw new BridgeFailure("CONTEXT_CHANGED")
			}
			return {
				check,
				seed() {
					check()
					if (kept?.key !== key) kept = { key, seed: Fr.random() }
					drawn = kept.seed
					return kept.seed
				},
				drop() {
					if (drawn !== undefined && kept?.key === key && kept.seed.equals(drawn)) kept = undefined
				},
				restore() {
					if (drawn !== undefined && kept === undefined && live()) kept = { key, seed: drawn }
				},
			}
		},
		clear() {
			kept = undefined
			generation++
		},
	}
}

/** `v` as the intent's 32-byte lower-case word. */
export const word = (v: bigint): Hex => `0x${v.toString(16).padStart(64, "0")}`

/** The wallet's answer to a seal it made. */
export type SealedSpend = Extract<SealSpendResult, { ok: true }>
type Header = NonNullable<Awaited<ReturnType<AnchorNode["getBlockData"]>>>["header"]

/** Tests replace the relay of the sealed request. */
export type SpendSeams = { relay?: typeof relaySealed }

/** A wallet that answers the methods `registerWalletSchema` adds; the SDK's proxy checks each answer against its schema. */
type SpendSealing = {
	sealSpendRequest(intent: string, tee: string): Promise<SealSpendResult>
	sendSealedSpend(handle: string, answer: string): Promise<SendSealedSpendResult>
}

/** What a wallet without a method answers, decoded: the SDK's iframe handler's, and the kit's `plain` wallet's. */
const missing = (method: string): string[] => [`Unknown wallet method: ${method}`, `Unsupported wallet method: ${method}`]
const MISSING: ReadonlySet<string> = new Set(missing(SPEND_SEAL_REQUEST))
const MISSING_SEND: ReadonlySet<string> = new Set(missing(SPEND_SEND_SEALED))

/** The decoded message of a wallet call's failure, as `sealCallFailure` reads it; `null` for none. */
const messageOf = (err: unknown): string | null =>
	typeof err === "object" && err !== null ? jsonString((err as { message?: unknown }).message) : null

/**
 * A failed `sealSpendRequest` call as the page names it: `SPEND_SEAL_MISSING` when the wallet lacks the method, else
 * `SPEND_SEAL_FAILED`; nothing was sent either way. wallet-sdk 6.0.0's iframe and extension transports both throw
 * `new Error(jsonStringify(error))` over what the wallet answered, so the absence is matched exactly on that decoded
 * text, whichever transport carried it.
 */
export function sealCallFailure(err: unknown): BridgeFailure {
	const message = messageOf(err)
	return new BridgeFailure(message !== null && MISSING.has(message) ? "SPEND_SEAL_MISSING" : "SPEND_SEAL_FAILED")
}

/**
 * `sendThroughWallet`'s `unsent` for a sealed spend: a wallet without `sendSealedSpend` was asked nothing it could send,
 * so it sent nothing. Any other failure of the call may have gone out.
 */
export async function sealedUnsent(err: unknown): Promise<BridgeFailure | undefined> {
	const message = messageOf(err)
	return message !== null && MISSING_SEND.has(message) ? new BridgeFailure("SPEND_SEAL_MISSING") : undefined
}

/** The page's node holds another block at the wallet's anchor, or none: the request was built on a chain it does not see. */
export class AnchorStale extends BridgeFailure {
	constructor() {
		super("RPC_INCONSISTENT")
		this.name = "AnchorStale"
	}
}

/** `p` as the SDK's `ExecutionPayload` schema writes it back, so two payloads compare field by field. */
export const wireOf = async (p: ExecutionPayload): Promise<string> =>
	jsonStringify(await ExecutionPayloadSchema.parseAsync(JSON.parse(jsonStringify(p))))

/**
 * The header at the wallet's anchor, from the page's node, once it hashes to the anchor's hash.
 * @throws BridgeFailure `RPC_FAILED` for a failed read; `AnchorStale` for another block there, or none
 */
export async function anchorHeader(node: AnchorNode, anchor: SealedSpend["anchor"]): Promise<Header> {
	const read = await node
		.getBlockData({ number: BlockNumber(anchor.number) })
		.catch(() => Promise.reject(new BridgeFailure("RPC_FAILED")))
	const header = read?.header
	if (header?.getBlockNumber() !== anchor.number || (await header.hash()).toString() !== anchor.hash) throw new AnchorStale()
	return header
}

/** Base64 without `Buffer`, which a page has no global for. */
const base64Of = (bytes: Uint8Array): string => {
	let binary = ""
	for (const b of bytes) binary += String.fromCharCode(b)
	return btoa(binary)
}

/**
 * The enclave's answer to the sealed request `payload`, still sealed: the `ciphertext` its front returns, as the front
 * wrote it, which only the wallet can open.
 * @throws PolicySignerRefused with the front's code when it refuses in the clear; `RESPONSE_MALFORMED` when its answer
 *   is not JSON, not an answer, or carries no ciphertext; the transport's failure as it is
 */
export async function relaySealed(t: SignerTransport, payload: Hex): Promise<string> {
	const text = await t(jsonStringify({ method: "encrypted", payload: base64Of(hexToBytes(payload)) }))
	let answer: { ok?: unknown; error?: unknown; ciphertext?: unknown }
	try {
		answer = JSON.parse(text)
	} catch {
		throw new PolicySignerRefused("RESPONSE_MALFORMED")
	}
	if (typeof answer !== "object" || answer === null) throw new PolicySignerRefused("RESPONSE_MALFORMED")
	if (answer.ok === false && typeof answer.error === "string" && answer.error !== "") throw new PolicySignerRefused(answer.error)
	if (answer.ok !== true || typeof answer.ciphertext !== "string") throw new PolicySignerRefused("RESPONSE_MALFORMED")
	return answer.ciphertext
}

/** The enclave's sealed answer to a spend, and the signing step's verdict writer for the failure the wallet reports. */
type Relayed = { answer: string; failed(err: unknown): void }

/**
 * The enclave's still sealed answer to `ready.sealed`, asked only once the L1→L2 tree at the wallet's anchor holds its
 * key's registration (`signerInAnchor`); until then the attempt drops the intent's seed, so a retry is sealed again at a
 * new anchor, and a failed read of the registry is `RPC_FAILED`, as a failed read of the anchor is. A signer gone at the
 * signing step reaches the page's verdict as a claim's does, and a verdict another step wrote since the spend's own
 * check stops the request as it leaves (`SealerEnclave.signing`), so the enclave is asked nothing.
 */
async function relayed(
	e: SealerEnclave,
	ready: SealedReady,
	reads: Pick<PublicClient, "readContract">,
	attempt: Pick<SpendAttempt, "check" | "drop">,
	o: SpendSeams,
): Promise<Relayed> {
	attempt.check()
	await signerInAnchor(reads, ready.link.core.teeRegistry, ready.tee, ready.header).catch((err: unknown) => {
		attempt.check()
		if (!(err instanceof ValidityRequestError)) throw new BridgeFailure("RPC_FAILED")
		if (err.code === "SIGNER_NOT_IN_ANCHOR") attempt.drop()
		throw err
	})
	// The checks between the seal and here await; a drop of the intent meanwhile must not cost one of these signatures.
	attempt.check()
	const step = e.signing()
	try {
		return { answer: await (o.relay ?? relaySealed)(step.signer, ready.sealed.payload as Hex), failed: step.failed }
	} catch (err) {
		step.failed(err)
		// A code the front named in the clear ends the attempt as a sealed one does, unless it is transient. The page's own
		// `RESPONSE_MALFORMED` keeps the seed: the retry asks the same sealed request again, which costs the enclave no new
		// digest. The spend a refusal leaves kept can send only with an S1 for its own request, which this enclave
		// refused, and ends at its deadline.
		if (err instanceof PolicySignerRefused && !keepsSeed(err.code)) attempt.drop()
		// A drop while the enclave was asked outranks its answer, which would explain a send already dropped.
		attempt.check()
		throw err
	}
}

/** A sealed spend the page has checked up to the relay. */
export type SealedReady = {
	sealed: SealedSpend
	/** The wallet's payload, once it is exactly the intent's: the wallet sends it with the enclave's S1 published. */
	built: ExecutionPayload
	/** The header at the wallet's anchor, as the page's node holds it (`anchorHeader`). */
	header: Header
	link: ValidityLink
	/** The enclave's L1 address the request was sealed to. */
	tee: Address
	kind: "ragequit" | "screened"
}

/** Where a sealed spend goes and how its failures read. */
export type SealedSendTo = {
	epoch: number
	from: AztecAddress
	/** The contracts the payload's calls run: its action's `registeredBy`. */
	contracts: readonly AppContract[]
	on: Pick<IntentHooks, "handoff" | "sent">
	/** A failure that sent nothing, the enclave's refusals among them, as the page names it. */
	refused(err: unknown): unknown
}

/** Tests replace the relay and the send. */
export type SendSeams = SpendSeams & { send?: typeof sendThroughWallet }

/** What the enclave's hourly limit for a spend's notes reads as, by the kind of spend. */
export type CapCode = "RAGEQUIT_CAP_REACHED" | "SEND_CAP_REACHED" | "EXIT_CAP_REACHED"

/** The enclave's hourly limit for these notes, which every kind of spend shares, as `code`; any other failure as it is. */
export const cappedAs = (err: unknown, code: CapCode): unknown =>
	err instanceof PolicySignerRefused && err.code === "CAP_REACHED" ? new BridgeFailure(code) : err

const ENCLAVE_CODES: ReadonlySet<string> = new Set<SealedSendRefusal>([...ENCLAVE_SEALED_REFUSALS, "ENCLAVE_REFUSED", "RESPONSE_MALFORMED"])
const S1_CHECKS: ReadonlySet<string> = new Set<SealedSendRefusal>([
	"S1_INVALID",
	"SIGNER_UNREGISTERED",
	"SIGNER_NOT_IN_ANCHOR",
	"NODE_INCONSISTENT",
])
const TRANSIENT: ReadonlySet<SealedSendRefusal> = new Set(TRANSIENT_SEALED_SEND_REFUSALS)
/** Whether a clear `PolicySignerRefused` of `code` leaves the seed for a retry: a transient code, or no front's at all. */
const keepsSeed = (code: string): boolean => code === "RESPONSE_MALFORMED" || TRANSIENT.has(code as SealedSendRefusal)

/**
 * The wallet's refusal of a sealed send as the failure the page met before the wallet opened the enclave's answer: the
 * enclave's codes as its signer's refusal, the S1's checks as the validity check's, a failed registry read as
 * `RPC_FAILED`, and the rest as the page's own codes.
 */
function refusalError(r: Exclude<SealedSendRefusal, "SPEND_SEND_UNCERTAIN">): unknown {
	if (ENCLAVE_CODES.has(r)) return new PolicySignerRefused(r)
	if (S1_CHECKS.has(r)) return new ValidityRequestError(r as ValidityRequestError["code"])
	if (r === "L1_UNAVAILABLE") return new BridgeFailure("RPC_FAILED")
	return new BridgeFailure(r as SpendCode)
}

/**
 * The wallet's send of the sealed spend `handle` with the enclave's answer: its hash; for every refusal but
 * `SPEND_SEND_UNCERTAIN`, `NothingSent` over the page's name for it, once the signing step's verdict writer has it and,
 * for a transient one, the attempt's seed is kept again, since the wallet keeps its spend.
 */
async function sentSealed(wallet: Wallet, handle: string, r: Relayed, to: SealedSendTo, attempt: SpendAttempt): Promise<TxHash> {
	const answer = await (wallet as unknown as SpendSealing).sendSealedSpend(handle, r.answer)
	if (answer.ok) return TxHash.fromString(answer.txHash)
	if (answer.refusal === "SPEND_SEND_UNCERTAIN") throw new Error(answer.refusal)
	const err = refusalError(answer.refusal)
	r.failed(err)
	if (TRANSIENT.has(answer.refusal)) attempt.restore()
	throw new NothingSent(to.refused(err))
}

/**
 * The one place the page relays a sealed spend: once the L1→L2 tree at `ready.header` holds the enclave key's
 * registration, `e`'s front answers `ready.sealed`'s request, and the wallet opens that answer, checks its S1 and sends
 * the spend (`sendSealedSpend`). The seed is dropped at the handoff, and kept again only after a transient refusal. The
 * token makes a screened S1's transaction expire `SPEND_WINDOW` after its anchor, so that bound stands in for the
 * deadline the node's pool did not give; a ragequit's S1 sets none.
 * @throws before the handoff, `to.refused` of the signing step's failure, and at it, the code of a verdict on the signer
 *   written since the spend's own check (`stopForVerdict`), which sends nothing; past it, as `sendThroughWallet`, with
 *   `NothingSent` over every refusal of the wallet's but `SPEND_SEND_UNCERTAIN`
 */
export async function sendSealed(
	d: { aztec: AztecDeps; reads: Pick<PublicClient, "readContract"> },
	e: SealerEnclave,
	ready: SealedReady,
	to: SealedSendTo,
	attempt: SpendAttempt,
	o: SendSeams,
): Promise<Sent> {
	const relay = await relayed(e, ready, d.reads, attempt, o).catch((err: unknown) => Promise.reject(to.refused(err)))
	const sent = await (o.send ?? sendThroughWallet)(d.aztec, {
		epoch: to.epoch,
		from: to.from,
		payload: ready.built,
		contracts: to.contracts,
		handoff() {
			// Before the page's own hook, so an attempt dropped after its signing request, or a verdict on the signer written
			// since, reads as nothing sent.
			attempt.check()
			stopForVerdict(e)
			to.on.handoff()
			attempt.drop()
		},
		sent: () => to.on.sent?.(),
		submit: (wallet) => sentSealed(wallet, ready.sealed.handle, relay, to, attempt),
		unsent: sealedUnsent,
	})
	if (sent.expiresAt !== undefined || ready.kind !== "screened") return sent
	return { ...sent, expiresAt: ready.header.globalVariables.timestamp + SPEND_WINDOW }
}

/** The wallet's build and seal of `intent` to `tee`, through connection `epoch`'s wallet. */
export async function sealedSpend(
	d: AztecDeps,
	epoch: number,
	intent: string,
	tee: Address,
	attempt: Pick<SpendAttempt, "check" | "drop">,
): Promise<SealedSpend> {
	const wallet = boundTo(d, epoch).wallet as unknown as SpendSealing
	let answer: SealSpendResult | BridgeFailure
	try {
		answer = await wallet.sealSpendRequest(intent, tee)
	} catch (err) {
		// A throw before the call returns a promise included, as a wallet without the method makes.
		answer = sealCallFailure(err)
	}
	// The spend the seed was kept for ended in the wallet, so a retry is a new spend with a new seed.
	if (!(answer instanceof BridgeFailure) && !answer.ok && answer.refusal === "SPEND_ENDED") attempt.drop()
	// The seal can wait on the wallet's user; a drop of the intent meanwhile ends the attempt here, whatever it answered.
	attempt.check()
	if (answer instanceof BridgeFailure) throw answer
	if (!answer.ok) throw new BridgeFailure(spendRefusalCode(answer.refusal))
	return answer
}
