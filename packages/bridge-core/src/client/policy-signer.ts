/**
 * A client of an enclave signer reached over HTTP: the experimental local generation's front, which forwards each JSON
 * payload to the enclave unchanged. A validity request travels sealed only (`@pp/tee-seal`), whoever sealed it, and its
 * answer opens only with that request's own response key; a settle request travels in the clear, since every part of
 * it is public data.
 */
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { exitIdOf } from "@pp/bridge-spec/cosign"
import type { SettleRequestV2, SignedValidityV1 } from "@pp/tee-policy/policy-signer"
import { SettleV2Schema } from "@pp/tee-policy/requests"
import { openResponse } from "@pp/tee-seal"
import { type Address, type Hex, keccak256 } from "viem"
import type { Cosign } from "./exits-chain"
import type { ExitPin } from "./exits"
import type { ExitTicket } from "./types"

/**
 * What the signer answered: its result, or the code it, or its host, refused with. An answer that is neither throws
 * `PolicySignerRefused` `RESPONSE_MALFORMED` instead.
 */
export type SignerAnswer<T> = { ok: true; result: T } | { ok: false; error: string }

/** One request's JSON payload in, the signer's JSON answer out. */
export type SignerTransport = (payload: string) => Promise<string>

/**
 * The signer could not be asked: its front refused the call with `status`, or did not answer in full. A browser reports
 * a front that refuses its page origin as no answer at all, so both name that cause beside a stack that is not running.
 */
export class SignerUnreachable extends Error {
	constructor(readonly status?: number) {
		super(
			status === undefined
				? "the enclave signer did not answer: the local stack may not be running, or was started for another page origin than this one"
				: `the enclave signer's front refused the call (HTTP ${status}): it answers the one page origin the local stack was started for, which may not be this one`,
		)
		this.name = "SignerUnreachable"
	}
}

const REFUSAL_WORDS: Record<string, string> = {
	ARCHIVE_UNPROVEN: "the exit's checkpoint is proven but not yet final on Ethereum; try again in a minute",
	BUSY: "the enclave signer is busy; try again in a moment",
	UNAVAILABLE: "the enclave signer could not reach its chain; try again in a moment",
	CAP_REACHED: "the signing service reported a limit for this request, so nothing was sent by this attempt. Try again in an hour",
}

/**
 * Plain words for a refusal code a user can act on, saying what they can still do; any other code as it is. A page
 * reads the code from `PolicySignerRefused.code`, or from a bridge client error's `source`.
 */
export const refusalWords = (code: string): string => (Object.hasOwn(REFUSAL_WORDS, code) ? (REFUSAL_WORDS[code] as string) : code)

/** The signer refused a request; `code` is the enclave's or its host's, or `RESPONSE_MALFORMED` / `RESPONSE_MISMATCH`. */
export class PolicySignerRefused extends Error {
	constructor(readonly code: string) {
		super(`the enclave signer refused: ${refusalWords(code)}`)
		this.name = "PolicySignerRefused"
	}
}

/**
 * The most bytes one answer of the enclave may hold. Its largest, an attestation for a 16 KiB document or a sealed
 * answer padded to 24 KiB, is under 40 KB; anything past this is not an enclave's answer.
 */
export const SIGNER_ANSWER_MAX_BYTES = 1024 * 1024
/**
 * The longest one call may take, headers and body together, not an idle gap: a front that trickles bytes must not hold
 * the caller. The stand-in's host alone allows 30 s.
 */
export const SIGNER_ROUND_TRIP_MS = 45_000

/** The whole body of `response` as text. @throws when it is longer than `cap` bytes, announced or read, or `signal` ends it */
async function boundedText(response: Response, cap: number, signal: AbortSignal): Promise<string> {
	const body = response.body
	if (body === null) return ""
	if (Number(response.headers.get("content-length") ?? 0) > cap) {
		await body.cancel().catch(() => {})
		throw new Error("the answer announces more than the limit")
	}
	const reader = body.getReader()
	// A runtime may leave the body open on abort; cancelling the read itself is what makes the deadline hold.
	const stop = () => void reader.cancel().catch(() => {})
	signal.addEventListener("abort", stop, { once: true })
	const chunks: Uint8Array[] = []
	let size = 0
	let finished = false
	try {
		for (;;) {
			signal.throwIfAborted()
			const { done, value } = await reader.read()
			signal.throwIfAborted()
			if (done) {
				finished = true
				break
			}
			size += value.byteLength
			if (size > cap) throw new Error("the answer is longer than the limit")
			chunks.push(value)
		}
	} finally {
		signal.removeEventListener("abort", stop)
		// A signal that ended before the listener was added never calls it, so a read cut short is cancelled here.
		if (!finished) stop()
	}
	const decoder = new TextDecoder()
	return chunks.map((c) => decoder.decode(c, { stream: true })).join("") + decoder.decode()
}

/**
 * The transport of the front at `url`: a JSON POST to `/rpc`. A page's browser sets its own Origin; a caller outside a
 * browser names the page origin the front answers as `origin`. Each call follows no redirect, uses no cache and sends
 * no credentials, and ends as `SignerUnreachable` when its whole answer has not arrived within `deadlineMs` or is
 * longer than `SIGNER_ANSWER_MAX_BYTES`.
 */
export function httpSigner(url: string, o: { origin?: string; fetch?: typeof fetch; deadlineMs?: number } = {}): SignerTransport {
	const endpoint = new URL("/rpc", url).href
	const send = o.fetch ?? fetch
	const headers = { "content-type": "application/json", ...(o.origin ? { origin: o.origin } : {}) }
	const deadlineMs = o.deadlineMs ?? SIGNER_ROUND_TRIP_MS
	return async (payload) => {
		const deadline = new AbortController()
		const timer = setTimeout(() => deadline.abort(), deadlineMs)
		try {
			let response: Response
			try {
				response = await send(endpoint, {
					method: "POST",
					headers,
					body: payload,
					signal: deadline.signal,
					redirect: "error",
					cache: "no-store",
					credentials: "omit",
				})
			} catch {
				throw new SignerUnreachable()
			}
			if (!response.ok) {
				await response.body?.cancel().catch(() => {})
				throw new SignerUnreachable(response.status)
			}
			try {
				return await boundedText(response, SIGNER_ANSWER_MAX_BYTES, deadline.signal)
			} catch {
				throw new SignerUnreachable()
			}
		} finally {
			clearTimeout(timer)
		}
	}
}

type Answer = SignerAnswer<unknown> & Record<string, unknown>

/** An object whose `ok` is a boolean and, when false, whose `error` is a code: a refusal must name one to be shown. */
const isAnswer = (v: unknown): v is Answer => {
	if (typeof v !== "object" || v === null || Array.isArray(v)) return false
	const { ok, error } = v as { ok?: unknown; error?: unknown }
	return ok === true || (ok === false && typeof error === "string" && error !== "")
}

/** `text` as a signer answer. @throws PolicySignerRefused `RESPONSE_MALFORMED` when it is not JSON or not an answer */
function parsed(text: string): Answer {
	let v: unknown
	try {
		v = JSON.parse(text)
	} catch {
		throw new PolicySignerRefused("RESPONSE_MALFORMED")
	}
	if (!isAnswer(v)) throw new PolicySignerRefused("RESPONSE_MALFORMED")
	return v
}

/** Integers go out as the host's own JSON writes them: `JSON.stringify` throws on a bigint. */
const ask = async (t: SignerTransport, body: object): Promise<Answer> => parsed(await t(jsonStringify(body)))

/** Base64 both ways without `Buffer`, which a page has no global for. */
const toBase64 = (bytes: Uint8Array): string => {
	let binary = ""
	for (const b of bytes) binary += String.fromCharCode(b)
	return btoa(binary)
}
const fromBase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), (c) => c.charCodeAt(0))

const word = (v: unknown): Hex | undefined => (typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v) ? (v.toLowerCase() as Hex) : undefined)

/**
 * The signing address of the enclave behind `t`, from the key it attests. It is only a name: the encryption key a
 * request is sealed to comes from that address's registration, checked against the pinned registry (`readTeePin`).
 * @throws PolicySignerRefused when it refuses, or attests no key
 */
export async function signerAddress(t: SignerTransport): Promise<Address> {
	const answer = await ask(t, { method: "getAttestation" })
	if (!answer.ok) throw new PolicySignerRefused(answer.error)
	const u = (answer.result as { userData?: Record<string, unknown> } | undefined)?.userData ?? {}
	const [x, y] = [word(u.publicKeyX), word(u.publicKeyY)]
	if (!x || !y) throw new PolicySignerRefused("ATTESTATION_MALFORMED")
	return `0x${keccak256(`0x${x.slice(2)}${y.slice(2)}`).slice(-40)}` as Address
}

/** A validity request sealed to the enclave's registered key, and the key that alone opens its answer. */
export type SealedValidity = { payload: Uint8Array; responseKey: Uint8Array }

/**
 * The S1 for a sealed validity request, or the refusal: the host's in the clear, the enclave's opened with the
 * request's response key. `open` is the envelope's opener; tests replace it.
 * @throws PolicySignerRefused `RESPONSE_MALFORMED` when the answer is not an answer, its ciphertext does not open, or
 *   what it opens to is not an answer or its result is not an object
 */
export async function signValiditySealed(
	t: SignerTransport,
	sealed: SealedValidity,
	open: (responseKey: Uint8Array, ciphertext: Uint8Array) => Promise<Uint8Array> = openResponse,
): Promise<SignerAnswer<SignedValidityV1>> {
	const answer = await ask(t, { method: "encrypted", payload: toBase64(sealed.payload) })
	if (!answer.ok) return { ok: false, error: answer.error }
	if (typeof answer.ciphertext !== "string") throw new PolicySignerRefused("RESPONSE_MALFORMED")
	let inner: Uint8Array
	try {
		inner = await open(sealed.responseKey, fromBase64(answer.ciphertext))
	} catch {
		throw new PolicySignerRefused("RESPONSE_MALFORMED")
	}
	const opened = parsed(new TextDecoder().decode(inner))
	if (!opened.ok) return { ok: false, error: opened.error }
	const { result } = opened
	if (typeof result !== "object" || result === null || Array.isArray(result)) throw new PolicySignerRefused("RESPONSE_MALFORMED")
	return { ok: true, result: result as SignedValidityV1 }
}

/**
 * The co-signature for `req`, or the refusal.
 * @throws PolicySignerRefused `RESPONSE_MALFORMED` when the answer is no co-signature
 */
export async function cosignSettle(t: SignerTransport, req: SettleRequestV2): Promise<SignerAnswer<Cosign>> {
	const answer = await ask(t, { method: "cosignSettle", params: req })
	if (!answer.ok) return { ok: false, error: answer.error }
	const cosign = await SettleV2Schema.safeParseAsync(answer.result)
	if (!cosign.success) throw new PolicySignerRefused("RESPONSE_MALFORMED")
	return { ok: true, result: cosign.data }
}

/** A co-signer that has the policy check each exit: it builds the settle request from public data and sends it. */
export type PolicyExitCosigner = { cosignTicket(t: ExitTicket, at: ExitPin): Promise<Cosign> }

/**
 * The policy co-signer behind `t`. `settleRequest` builds the request for a ticket at the pinned L1 block, which the
 * client takes at L1's finalized header, where the signer's host checks the archive (`settleRequestFor` with the
 * client's node, reader and deployment). The enclave answers each request with a co-signature at that request's own
 * checkpoint, and signs again for a new archive root, so the answer must be the ticket's exit at exactly the request's
 * checkpoint: the portal checks a co-signature against the archive of the checkpoint it names, and one at any other
 * was made for another request, over an archive root this request did not name.
 * @throws PolicySignerRefused with the enclave's or host's code; `RESPONSE_MISMATCH` when the answer is another exit's or
 *   another checkpoint's
 */
export function policyExitCosigner(
	t: SignerTransport,
	settleRequest: (ticket: ExitTicket, at: ExitPin) => Promise<SettleRequestV2>,
): PolicyExitCosigner {
	return {
		async cosignTicket(ticket, at) {
			const req = await settleRequest(ticket, at)
			const answer = await cosignSettle(t, req)
			if (!answer.ok) throw new PolicySignerRefused(answer.error)
			const exitId = exitIdOf(ticket.l2TxHash, ticket.messageIndexInTx)
			if (answer.result.exitId.toLowerCase() !== exitId.toLowerCase() || answer.result.checkpointNumber !== req.checkpointNumber)
				throw new PolicySignerRefused("RESPONSE_MISMATCH")
			return answer.result
		},
	}
}
