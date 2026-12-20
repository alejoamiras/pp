// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/oxide-lib-tee/src/codec.ts.
// Changed: file name, imports and formatting; the method table holds getAttestation, cosignSettle and signValidity,
// each with a request size cap, so decoding refuses every other method name; the envelopes carry no portal link or
// disclosed domain; an error response carries one code from a closed set, never a message, and every response is padded
// to a floor, a sealed one to a higher floor.

import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { type SettleRefusal, type ValidityRefusal, ValidityRefusedError } from "@pp/tee-policy/refusals"
import { SettleRequestV2Schema, SettleV2Schema, ValidityRequestV1Schema } from "@pp/tee-policy/requests"
import { SettleRefusedError } from "@pp/tee-policy/settle"

import { z } from "zod"

import { AttestationDataSchema } from "./attestation/attestation-data"
import { SignedValidityV1Schema } from "./policy-signer"

/** Every request a settle can legally be, its largest under 94 KB, fits; a test builds that largest one. */
export const SETTLE_REQUEST_MAX_BYTES = 128 * 1024

/**
 * Every request a wallet writes fits: its largest, as `jsonStringify` encodes it, is just over 6 MiB. The schema also
 * takes keys it drops and other encodings of a witness, which this cap and the structural one bound without fitting.
 * Sealed and base64-encoded, a request at this cap still fits one frame. A test builds that largest request, and fails
 * when the schema outgrows the cap.
 */
export const VALIDITY_REQUEST_MAX_BYTES = (13 * 1024 * 1024) / 2

/**
 * Per-method param + result schemas, and the most bytes a request frame for the method may hold. The dispatcher on
 * the enclave side re-parses params with the method-specific schema (envelope keeps params as `unknown` so we can
 * route first), and only once the frame is within the method's cap.
 *
 * Deny by default: `decodeRequest` refuses any method this table does not own.
 */
export const RPC_METHODS = {
	getAttestation: { params: z.undefined(), result: AttestationDataSchema, maxBytes: 1024 },
	cosignSettle: { params: SettleRequestV2Schema, result: SettleV2Schema, maxBytes: SETTLE_REQUEST_MAX_BYTES },
	signValidity: { params: ValidityRequestV1Schema, result: SignedValidityV1Schema, maxBytes: VALIDITY_REQUEST_MAX_BYTES },
} as const

/**
 * What an error response can say besides a policy refusal: the request is not one the table parses, names no method
 * it may call on that channel, met a full enclave, met a fault of the enclave's own, or asks for a validity body whose
 * nullifier has its fill of signed bodies (a limit of the enclave's, not a verdict on the request).
 */
export const RPC_ERRORS = ["REQUEST_MALFORMED", "METHOD_REFUSED", "BUSY", "UNAVAILABLE", "CAP_REACHED"] as const

export type RpcErrorCode = (typeof RPC_ERRORS)[number]
export type ResponseError = RpcErrorCode | SettleRefusal | ValidityRefusal

/** An error whose code is all a response says about it. */
export class RpcError extends Error {
	constructor(readonly code: RpcErrorCode) {
		super(code)
		this.name = "RpcError"
	}
}

/** The one code a response gives for `err`; anything not raised as a code is the enclave's own fault. */
export function errorCode(err: unknown): ResponseError {
	if (err instanceof RpcError || err instanceof SettleRefusedError || err instanceof ValidityRefusedError) return err.code
	return "UNAVAILABLE"
}

export type RpcMethod = keyof typeof RPC_METHODS

// Use output (post-parse) types so callers pass real runtime instances (Fr, EthAddress, ...),
// not the permissive wire-form unions Zod's coercion schemas accept on input.
export type RpcParams<M extends RpcMethod> = z.output<(typeof RPC_METHODS)[M]["params"]>

/**
 * Outer envelope. `getAttestation` (the public attestation a client verifies before encrypting anything) and
 * `cosignSettle` (whose inputs and answer are public) go plaintext. A method with private inputs (`signValidity`) ships under
 * `{ method: "encrypted", payload: <base64> }`: the inner request and response are HPKE-sealed to the enclave's
 * P-256 key, so the operator only ever sees ciphertext.
 */
export const ENCRYPTED_OUTER_METHOD = "encrypted"

const RpcRequestEnvelopeSchema = z.union([
	z.object({
		method: z.literal(ENCRYPTED_OUTER_METHOD),
		payload: z.string(),
	}),
	z.object({ method: z.string(), params: z.unknown().optional() }),
])

export type DecodedRequest = { kind: "plaintext"; method: RpcMethod; params: unknown } | { kind: "encrypted"; payload: Buffer }

// Async-parse path: some sub-schemas (e.g. CompleteAddress) hydrate via async transforms,
// so the whole pipeline must use `parseAsync`. The transport layer is already async.
export async function decodeRequest(json: string): Promise<DecodedRequest> {
	let env: z.output<typeof RpcRequestEnvelopeSchema>
	try {
		env = await RpcRequestEnvelopeSchema.parseAsync(JSON.parse(json))
	} catch {
		throw new RpcError("REQUEST_MALFORMED")
	}
	if (env.method === ENCRYPTED_OUTER_METHOD && "payload" in env) {
		return { kind: "encrypted", payload: Buffer.from(env.payload, "base64") }
	}
	if (!Object.hasOwn(RPC_METHODS, env.method)) {
		throw new RpcError("METHOD_REFUSED")
	}
	// Which channel admits which method is the dispatcher's to decide.
	return {
		kind: "plaintext",
		method: env.method as RpcMethod,
		params: "params" in env ? env.params : undefined,
	}
}

/**
 * Every response shorter than this is padded to it with JSON whitespace, so a co-signature and each refusal are one
 * size; the largest of them is under 400 bytes.
 */
export const RESPONSE_FLOOR_BYTES = 512

/**
 * The floor of a sealed response's inner JSON, so the ciphertext's length does not show the host what was answered: above
 * the largest validity answer (every list full, under 10 KB) and an attestation answer for a document up to 16 KiB.
 */
export const SEALED_RESPONSE_FLOOR_BYTES = 24 * 1024

const padded = (json: string, floor = RESPONSE_FLOOR_BYTES): string => json.padEnd(floor, " ")

export function encodeOkResponse(result: unknown, floor = RESPONSE_FLOOR_BYTES): string {
	return padded(jsonStringify({ ok: true, result }), floor)
}

export function encodeEncryptedResponse(ciphertext: Buffer): string {
	return padded(jsonStringify({ ok: true, ciphertext: ciphertext.toString("base64") }))
}

/** The error response for `error`: its code alone, so no request byte or enclave detail reaches the caller. */
export function encodeErrorResponse(error: unknown, floor = RESPONSE_FLOOR_BYTES): string {
	return padded(jsonStringify({ ok: false, error: errorCode(error) }), floor)
}

// Re-parse the params blob with the method-specific schema (the request envelope leaves params
// as `unknown` so dispatch can pick the right schema).
export async function parseParams<M extends RpcMethod>(method: M, params: unknown): Promise<RpcParams<M>> {
	try {
		return (await RPC_METHODS[method].params.parseAsync(params)) as RpcParams<M>
	} catch {
		throw new RpcError("REQUEST_MALFORMED")
	}
}
