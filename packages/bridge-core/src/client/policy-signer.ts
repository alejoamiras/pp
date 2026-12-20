/**
 * A client of an enclave signer reached over HTTP: the experimental local generation's front, which forwards each JSON
 * payload to the enclave unchanged. A validity request travels sealed only (`@pp/tee-seal`), whoever sealed it, and its
 * answer opens only with that request's own response key; a settle request travels in the clear, since every part of
 * it is public data.
 */
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import type { SettleRequestV2, SignedValidityV1 } from "@pp/tee-policy/policy-signer"
import { SettleV2Schema } from "@pp/tee-policy/requests"
import { openResponse } from "@pp/tee-seal"
import { type Address, type Hex, keccak256 } from "viem"
import type { Cosign } from "./exits-chain"
import type { ExitPin } from "./exits"
import type { ExitTicket } from "./types"

/** What the signer answered: its result, or the code it, or its host, refused with. */
export type SignerAnswer<T> = { ok: true; result: T } | { ok: false; error: string }

/** One request's JSON payload in, the signer's JSON answer out. */
export type SignerTransport = (payload: string) => Promise<string>

/** The signer could not be asked: its front refused the call with `status`, or did not answer at all. */
export class SignerUnreachable extends Error {
	constructor(readonly status?: number) {
		super(
			status === undefined
				? "the enclave signer did not answer; check that the local stack is running"
				: `the enclave signer's front refused the call (HTTP ${status})`,
		)
		this.name = "SignerUnreachable"
	}
}

/** Plain words for the refusals a user can act on; any other code is named as it is. */
const REFUSAL_WORDS: Record<string, string> = {
	ARCHIVE_UNPROVEN: "the exit's checkpoint is proven but not yet final on Ethereum; try again in a minute",
	BUSY: "the enclave signer is busy; try again in a moment",
	UNAVAILABLE: "the enclave signer could not reach its chain; try again in a moment",
}

/** The signer refused a request; `code` is the enclave's or its host's. */
export class PolicySignerRefused extends Error {
	constructor(readonly code: string) {
		super(`the enclave signer refused: ${REFUSAL_WORDS[code] ?? code}`)
		this.name = "PolicySignerRefused"
	}
}

/**
 * The transport of the front at `url`: a JSON POST to `/rpc`. A page's browser sets its own Origin; a caller outside a
 * browser names the page origin the front answers as `origin`.
 */
export function httpSigner(url: string, o: { origin?: string; fetch?: typeof fetch } = {}): SignerTransport {
	const endpoint = new URL("/rpc", url).href
	const send = o.fetch ?? fetch
	const headers = { "content-type": "application/json", ...(o.origin ? { origin: o.origin } : {}) }
	return async (payload) => {
		let response: Response
		try {
			response = await send(endpoint, { method: "POST", headers, body: payload })
		} catch {
			throw new SignerUnreachable()
		}
		if (!response.ok) throw new SignerUnreachable(response.status)
		return response.text()
	}
}

/** Integers go out as the host's own JSON writes them: `JSON.stringify` throws on a bigint. */
const ask = async (t: SignerTransport, body: object): Promise<SignerAnswer<unknown> & Record<string, unknown>> =>
	JSON.parse(await t(jsonStringify(body)))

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
 */
export async function signValiditySealed(
	t: SignerTransport,
	sealed: SealedValidity,
	open: (responseKey: Uint8Array, ciphertext: Uint8Array) => Promise<Uint8Array> = openResponse,
): Promise<SignerAnswer<SignedValidityV1>> {
	const answer = await ask(t, { method: "encrypted", payload: toBase64(sealed.payload) })
	if (!answer.ok) return { ok: false, error: answer.error }
	if (typeof answer.ciphertext !== "string") return { ok: false, error: "RESPONSE_MALFORMED" }
	let ciphertext: Uint8Array
	try {
		ciphertext = fromBase64(answer.ciphertext)
	} catch {
		return { ok: false, error: "RESPONSE_MALFORMED" }
	}
	const inner = await open(sealed.responseKey, ciphertext)
	return JSON.parse(new TextDecoder().decode(inner))
}

/** The co-signature for `req`, or the refusal; an answer that is no co-signature is `RESPONSE_MALFORMED`. */
export async function cosignSettle(t: SignerTransport, req: SettleRequestV2): Promise<SignerAnswer<Cosign>> {
	const answer = await ask(t, { method: "cosignSettle", params: req })
	if (!answer.ok) return { ok: false, error: answer.error }
	const parsed = await SettleV2Schema.safeParseAsync(answer.result)
	return parsed.success ? { ok: true, result: parsed.data } : { ok: false, error: "RESPONSE_MALFORMED" }
}

/** A co-signer that has the policy check each exit: it builds the settle request from public data and sends it. */
export type PolicyExitCosigner = { cosignTicket(t: ExitTicket, at: ExitPin): Promise<Cosign> }

/**
 * The policy co-signer behind `t`. `settleRequest` builds the request for a ticket at the pinned L1 block
 * (`settleRequestFor` with the client's node, reader and deployment).
 * @throws PolicySignerRefused with the enclave's or host's code, or when the answer is not the request's exit
 */
export function policyExitCosigner(
	t: SignerTransport,
	settleRequest: (ticket: ExitTicket, at: ExitPin) => Promise<SettleRequestV2>,
): PolicyExitCosigner {
	return {
		async cosignTicket(ticket, at) {
			const answer = await cosignSettle(t, await settleRequest(ticket, at))
			if (!answer.ok) throw new PolicySignerRefused(answer.error)
			return answer.result
		},
	}
}
