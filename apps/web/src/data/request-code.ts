/**
 * A payment request's code as its recipient hands it out: `ppreq1:<token>:<commitment>:<key>`, each part
 * a 0x-prefixed field. Whoever holds the code can pay the request, so the page renders it as text only
 * and keeps it out of pending records and logs.
 */
import type { Hex } from "viem"
import { BridgeFailure } from "./errors"
import { BN254_P, parseAztecAddress, parseField } from "./parse"
import type { AztecAddress } from "./stack-types"

export const REQUEST_CODE_PREFIX = "ppreq1"

/** What a payer needs: the request's commitment and its payment key. */
export interface RequestCode {
	readonly commitment: bigint
	readonly key: bigint
}

/** A request as its recipient's wallet holds it: its code and the hash of the send that opened it. */
export interface OpenedRequest extends RequestCode {
	readonly txHash: Hex
}

export type RequestCodeRefusal = "prefix" | "format" | "field" | "token"

/** A field part or a transaction hash: exactly 32 bytes of hex. */
const HEX32 = /^0x[0-9a-fA-F]{64}$/

const fieldHex = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`

/** The code's one spelling: lower-case, every part 64 hex digits. `code`'s parts must be fields. */
export function formatRequestCode(token: AztecAddress, code: RequestCode): string {
	return [REQUEST_CODE_PREFIX, token, fieldHex(code.commitment), fieldHex(code.key)].join(":")
}

/**
 * A pasted code, surrounding whitespace ignored. Refused: another prefix (`prefix`), anything but three
 * parts of exactly 64 hex digits after it (`format`), a part at or above the field modulus (`field`), and
 * a code for any token but `token` (`token`), which could only pay a request that token never opened.
 */
export function parseRequestCode(
	text: string,
	token: AztecAddress,
): { ok: true; code: RequestCode } | { ok: false; reason: RequestCodeRefusal } {
	const parts = text.trim().split(":")
	if (parts[0] !== REQUEST_CODE_PREFIX) return { ok: false, reason: "prefix" }
	const [, at = "", commitment = "", key = ""] = parts
	if (parts.length !== 4 || ![at, commitment, key].every((p) => HEX32.test(p))) return { ok: false, reason: "format" }
	const [codeToken, c, k] = [at, commitment, key].map(BigInt) as [bigint, bigint, bigint]
	if (codeToken >= BN254_P || c >= BN254_P || k >= BN254_P) return { ok: false, reason: "field" }
	if (parseAztecAddress(at) !== token) return { ok: false, reason: "token" }
	return { ok: true, code: { commitment: c, key: k } }
}

/** A hash as text or as aztec.js's `TxHash`, whose text is the hash; one whose `toString` throws is none. */
function txHashOf(value: unknown): Hex | null {
	try {
		const text = typeof value === "string" || (typeof value === "object" && value !== null) ? String(value) : ""
		return HEX32.test(text) ? (text.toLowerCase() as Hex) : null
	} catch {
		return null
	}
}

/**
 * `RequestOpened` events as a wallet lists them, read as untrusted: an entry without a field commitment
 * and key, or without its transaction's hash, is dropped, and each commitment keeps its first entry.
 */
export function parseOpenedRequests(found: unknown): OpenedRequest[] {
	if (!Array.isArray(found)) return []
	const out: OpenedRequest[] = []
	for (const entry of found) {
		const { event, metadata } = (entry ?? {}) as { event?: { commitment?: unknown; key?: unknown }; metadata?: { txHash?: unknown } }
		const commitment = parseField(event?.commitment)
		const key = parseField(event?.key)
		const txHash = txHashOf(metadata?.txHash)
		if (commitment === null || key === null || txHash === null || out.some((r) => r.commitment === commitment)) continue
		out.push({ commitment, key, txHash })
	}
	return out
}

/**
 * What `pay_request` can take: two field elements and a u128 above zero. Both payment ports check it first.
 * @throws `RangeError` for a code part outside the field, which a parsed code never has, then
 *   `PAYMENT_AMOUNT_INVALID` for an amount outside 1 to 2^128 - 1
 */
export function assertPayment({ code, amount }: { code: RequestCode; amount: bigint }): void {
	const field = (n: bigint) => n >= 0n && n < BN254_P
	if (!field(code.commitment) || !field(code.key)) throw new RangeError("a payment names a field commitment and key")
	if (amount <= 0n || amount >= 1n << 128n) throw new BridgeFailure("PAYMENT_AMOUNT_INVALID")
}
