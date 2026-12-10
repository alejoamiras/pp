/**
 * A payment request's code as its recipient hands it out: `ppreq2:<token>:<commitment>:<key>:<E.x>`, each
 * part a 0x-prefixed field, `E.x` the x-coordinate of the opening's ephemeral key. Whoever holds the code
 * can pay the request, so the page renders it as text only and keeps it out of pending records and logs.
 */
import type { Hex } from "viem"
import { BridgeFailure } from "./errors"
import { BN254_P, parseAztecAddress, parseField } from "./parse"
import type { AztecAddress } from "./stack-types"

export const REQUEST_CODE_PREFIX = "ppreq2"
/** The prefix of generations 6 and earlier, whose requests no generation 7 token holds. */
export const GEN6_REQUEST_CODE_PREFIX = "ppreq1"

/** What a payer needs: the request's commitment, its payment key and its ephemeral key's x-coordinate. */
export interface RequestCode {
	readonly commitment: bigint
	readonly key: bigint
	readonly ephX: bigint
}

/** A request as its recipient's wallet holds it: its code and the hash of the send that opened it. */
export interface OpenedRequest extends RequestCode {
	readonly txHash: Hex
}

export type RequestCodeRefusal = "generation" | "prefix" | "format" | "field" | "token"

/** A field part or a transaction hash: exactly 32 bytes of hex. */
const HEX32 = /^0x[0-9a-fA-F]{64}$/

const fieldHex = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`

/** The code's one spelling: lower-case, every part 64 hex digits. `code`'s parts must be fields. */
export function formatRequestCode(token: AztecAddress, code: RequestCode): string {
	return [REQUEST_CODE_PREFIX, token, fieldHex(code.commitment), fieldHex(code.key), fieldHex(code.ephX)].join(":")
}

/**
 * A pasted code, surrounding whitespace ignored. Refused: an earlier generation's prefix (`generation`), any other
 * prefix (`prefix`), anything but four parts of exactly 64 hex digits after it (`format`), a part at or
 * above the field modulus (`field`), and a code for any token but `token` (`token`), which could only pay a
 * request that token never opened.
 */
export function parseRequestCode(
	text: string,
	token: AztecAddress,
): { ok: true; code: RequestCode } | { ok: false; reason: RequestCodeRefusal } {
	const parts = text.trim().split(":")
	if (parts[0] === GEN6_REQUEST_CODE_PREFIX) return { ok: false, reason: "generation" }
	if (parts[0] !== REQUEST_CODE_PREFIX) return { ok: false, reason: "prefix" }
	const fields = parts.slice(1)
	if (fields.length !== 4 || !fields.every((p) => HEX32.test(p))) return { ok: false, reason: "format" }
	const [codeToken, commitment, key, ephX] = fields.map(BigInt) as [bigint, bigint, bigint, bigint]
	if ([codeToken, commitment, key, ephX].some((v) => v >= BN254_P)) return { ok: false, reason: "field" }
	if (parseAztecAddress(fields[0] ?? "") !== token) return { ok: false, reason: "token" }
	return { ok: true, code: { commitment, key, ephX } }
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

/** A `RequestOpened` event's commitment and the opening it carries: the note's label and randomness. */
export interface RequestOpening {
	readonly commitment: bigint
	readonly label: bigint
	readonly randomness: bigint
}

/**
 * Whether `opening` recomputes to its commitment for the account being read. A rejection is a failed
 * computation, not a `false`.
 */
export type OpensForReader = (opening: RequestOpening) => Promise<boolean>

type Listed = OpenedRequest & { readonly opening: RequestOpening }

function listedOf(entry: unknown): Listed | null {
	const { event, metadata } = (entry ?? {}) as { event?: Record<string, unknown>; metadata?: { txHash?: unknown } }
	const commitment = parseField(event?.commitment)
	const key = parseField(event?.key)
	const label = parseField(event?.label)
	const randomness = parseField(event?.randomness)
	const ephX = parseField(event?.eph_x)
	const txHash = txHashOf(metadata?.txHash)
	if (commitment === null || key === null || label === null || randomness === null || ephX === null || txHash === null) return null
	return { commitment, key, ephX, txHash, opening: { commitment, label, randomness } }
}

/**
 * `RequestOpened` events as a wallet lists them, read as untrusted. An entry is dropped when its
 * commitment, key, label, randomness or `eph_x` is not a field, when it has no transaction hash, or when `opens`
 * answers anything but `true` for it. Each commitment then keeps its first remaining entry. The label
 * and randomness go to `opens` alone and never into the result.
 *
 * @param found the wallet's answer; anything but an array lists nothing
 * @param opens asked once per well-formed entry, before any entry is dropped as a repeat
 * @throws what `opens` rejects with: a failed check rejects the whole read rather than drop its entry
 */
export async function parseOpenedRequests(found: unknown, opens: OpensForReader): Promise<OpenedRequest[]> {
	if (!Array.isArray(found)) return []
	const listed = found.map(listedOf).filter((r): r is Listed => r !== null)
	const verdicts = await Promise.all(listed.map((r) => opens(r.opening)))
	const out: OpenedRequest[] = []
	for (const [i, { commitment, key, ephX, txHash }] of listed.entries()) {
		if (verdicts[i] !== true || out.some((r) => r.commitment === commitment)) continue
		out.push({ commitment, key, ephX, txHash })
	}
	return out
}

/**
 * What `pay_request` can take: three field elements and a u128 above zero. Both payment ports check it first.
 * @throws `RangeError` for a code part outside the field, which a parsed code never has, then
 *   `PAYMENT_AMOUNT_INVALID` for an amount outside 1 to 2^128 - 1
 */
export function assertPayment({ code, amount }: { code: RequestCode; amount: bigint }): void {
	const field = (n: bigint) => n >= 0n && n < BN254_P
	if (![code.commitment, code.key, code.ephX].every(field)) throw new RangeError("a payment names a field commitment, key and eph_x")
	if (amount <= 0n || amount >= 1n << 128n) throw new BridgeFailure("PAYMENT_AMOUNT_INVALID")
}
