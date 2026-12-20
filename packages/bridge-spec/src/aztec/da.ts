import { MAX_PRIVATE_LOGS_PER_CALL, PRIVATE_LOG_SIZE_IN_FIELDS } from "@aztec-labs/constants"
import { poseidon2HashWithSeparator } from "@aztec-labs/foundation/crypto/poseidon"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { computeSiloedPrivateLogFirstField } from "@aztec-labs/stdlib/hash"
import type { Hex } from "viem"
import { assertField, BN254_P, bytes32, bytesToBigInt, hexBytes, SpecRangeError, toHex, word } from "../fields"
import { aztecAddressBytes } from "./link"
import {
	fieldBytes,
	VALIDITY_KINDS,
	VALIDITY_LISTS,
	VALIDITY_V1,
	type ValidityKind,
	type ValidityV1,
	validityKindWord,
	validityList,
} from "./validity"

/** `pp.bridge.validity.da.v1` read as a big-endian integer: the raw tag the token emits every S1 log under. */
export const VALIDITY_DA_TAG_V1: Hex = "0x000000000000000070702e6272696467652e76616c69646974792e64612e7631"
export const VALIDITY_DA_TAG_V1_ASCII = "pp.bridge.validity.da.v1"

/** Frozen separator of the payload hash: the ASCII word "pvp1". */
export const DOM_SEP__PP_VALIDITY_PAYLOAD = 0x70767031

/** Payload fields per log: a private log's first field is its tag. */
export const VALIDITY_FIELDS_PER_LOG = PRIVATE_LOG_SIZE_IN_FIELDS - 1

const HALF = 1n << 128n
const U64_LIMIT = 1n << 64n
const FIXED = 14
const HEADER_LENGTH = 5

/** `signerKey`'s 64 bytes as its four 128-bit halves `x` high, `x` low, `y` high, `y` low; the zero key is refused. */
function keyHalves(signerKey: Hex): bigint[] {
	const key = hexBytes(signerKey, 64)
	if (key === undefined || key.every((b) => b === 0)) throw new SpecRangeError("InvalidKey", "signerKey")
	return [0, 16, 32, 48].map((at) => bytesToBigInt(key.subarray(at, at + 16)))
}

/**
 * The payload's fields, in order: `linkHash` as its high and low 128 bits, `anchorBlockHash`, the kind's word, the
 * signer key's four 128-bit halves (`x` then `y`, high first), `registrationLeafIndex`, `r` high and low, `s` high and
 * low, `v`, then each list of `VALIDITY_LISTS` as its length followed by its items. Every value fits its field exactly
 * once, so a payload decodes to one record and back.
 */
export function encodeValidityPayloadV1(v: ValidityV1): bigint[] {
	const sig = hexBytes(v.signature, 65)
	if (sig === undefined) throw new SpecRangeError("InvalidSignature", "signature")
	const linkHash = bytesToBigInt(bytes32(v.linkHash, "linkHash"))
	const r = bytesToBigInt(sig.subarray(0, 32))
	const s = bytesToBigInt(sig.subarray(32, 64))
	const index = v.registrationLeafIndex
	if (typeof index !== "bigint" || index < 0n || index >= U64_LIMIT)
		throw new SpecRangeError("IndexOutOfRange", "registrationLeafIndex", String(index))
	const fixed = [
		linkHash / HALF,
		linkHash % HALF,
		bytesToBigInt(fieldBytes(v.anchorBlockHash, "anchorBlockHash")),
		validityKindWord(v.kind),
		...keyHalves(v.signerKey),
		index,
		r / HALF,
		r % HALF,
		s / HALF,
		s % HALF,
		BigInt(sig[64] as number),
	]
	const lists = VALIDITY_LISTS.flatMap((l) => {
		const items = validityList(v, l)
		return [BigInt(items.length), ...items.map(bytesToBigInt)]
	})
	return [...fixed, ...lists]
}

function below(v: bigint | undefined, limit: bigint, what: string): bigint {
	if (typeof v !== "bigint" || v < 0n || v >= limit) throw new SpecRangeError("DaMalformed", what)
	return v
}

const hexWord = (v: bigint): Hex => toHex(word(v))

const KIND_OF = new Map<bigint, ValidityKind>(Object.entries(VALIDITY_KINDS).map(([k, w]) => [w, k as ValidityKind]))

/** Reads one length-prefixed list at `at`, returning its items and the next position. */
function readList(p: readonly bigint[], at: number, l: (typeof VALIDITY_LISTS)[number]): [Hex[], number] {
	const n = Number(below(p[at], BigInt(l.max) + 1n, l.key))
	if (n < l.min || at + 1 + n > p.length) throw new SpecRangeError("DaMalformed", l.key)
	return [p.slice(at + 1, at + 1 + n).map((x) => hexWord(below(x, BN254_P, l.key))), at + 1 + n]
}

/** The record a payload encodes; refuses any payload `encodeValidityPayloadV1` would not produce. */
export function decodeValidityPayloadV1(p: readonly bigint[]): ValidityV1 {
	if (p.length < FIXED + VALIDITY_LISTS.length) throw new SpecRangeError("DaMalformed", "payload")
	const half = (i: number, what: string) => below(p[i], HALF, what)
	const kind = KIND_OF.get(p[3] as bigint)
	if (kind === undefined) throw new SpecRangeError("DaMalformed", "kind")
	const key = [4, 5, 6, 7].map((i) => half(i, "signerKey"))
	if (key.every((h) => h === 0n)) throw new SpecRangeError("DaMalformed", "signerKey")
	const lists: Hex[][] = []
	let at = FIXED
	for (const l of VALIDITY_LISTS) {
		const [items, next] = readList(p, at, l)
		lists.push(items)
		at = next
	}
	if (at !== p.length) throw new SpecRangeError("DaMalformed", "payload")
	const sig = [half(9, "r") * HALF + half(10, "r"), half(11, "s") * HALF + half(12, "s")]
	return {
		kind,
		linkHash: hexWord(half(0, "linkHash") * HALF + half(1, "linkHash")),
		anchorBlockHash: hexWord(below(p[2], BN254_P, "anchorBlockHash")),
		signerKey: `0x${key.map((h) => h.toString(16).padStart(32, "0")).join("")}`,
		registrationLeafIndex: below(p[8], U64_LIMIT, "registrationLeafIndex"),
		signature: `${hexWord(sig[0] as bigint)}${hexWord(sig[1] as bigint).slice(2)}${below(p[13], 256n, "v").toString(16).padStart(2, "0")}`,
		requiredNullifiers: lists[0] as Hex[],
		siloedNoteHashes: lists[1] as Hex[],
		exitMessageHashes: lists[2] as Hex[],
	}
}

/**
 * The header's payload hash: poseidon2 of the payload fields under `DOM_SEP__PP_VALIDITY_PAYLOAD`. A field outside
 * [0, p) is `FieldOutOfRange` naming its position, without its value.
 */
export const validityPayloadHashV1 = async (payload: readonly bigint[]): Promise<bigint> =>
	(
		await poseidon2HashWithSeparator(
			payload.map((v, i) => assertField(v, `payload[${i}]`, true)),
			DOM_SEP__PP_VALIDITY_PAYLOAD,
		)
	).toBigInt()

/**
 * The logs the token emits for one S1, each its emitted fields with the raw tag first: a header
 * `[tag, VALIDITY_V1, chunkCount, payloadLength, payloadHash]`, then the payload in chunks of
 * `VALIDITY_FIELDS_PER_LOG`, all in one call (at most `MAX_PRIVATE_LOGS_PER_CALL` logs).
 */
export async function validityLogsV1(v: ValidityV1): Promise<bigint[][]> {
	const payload = encodeValidityPayloadV1(v)
	const tag = BigInt(VALIDITY_DA_TAG_V1)
	const chunks: bigint[][] = []
	for (let i = 0; i < payload.length; i += VALIDITY_FIELDS_PER_LOG) chunks.push([tag, ...payload.slice(i, i + VALIDITY_FIELDS_PER_LOG)])
	if (chunks.length + 1 > MAX_PRIVATE_LOGS_PER_CALL) throw new SpecRangeError("LengthOutOfRange", "payload")
	const header = [tag, BigInt(VALIDITY_V1), BigInt(chunks.length), BigInt(payload.length), await validityPayloadHashV1(payload)]
	return [header, ...chunks]
}

/**
 * The tag every S1 log of `token` carries in a transaction's effect, once the protocol silos it. Siloing hashes the
 * address as a field, so the curve-point check the `Unsafe` constructor skips does not apply.
 */
export async function validitySiloedTagV1(token: Hex): Promise<bigint> {
	const contract = AztecAddress.fromBigIntUnsafe(bytesToBigInt(aztecAddressBytes(token, "token")))
	return (await computeSiloedPrivateLogFirstField(contract, new Fr(BigInt(VALIDITY_DA_TAG_V1)))).toBigInt()
}

/** Checks the header's shape and returns its chunk count, payload length and payload hash. */
function readHeader(under: readonly (readonly bigint[])[]): { count: number; length: number; hash: bigint } {
	const h = under[0]
	if (h === undefined || h.length !== HEADER_LENGTH || h[1] !== BigInt(VALIDITY_V1)) throw new SpecRangeError("DaMalformed", "header")
	const count = Number(below(h[2], BigInt(MAX_PRIVATE_LOGS_PER_CALL), "chunkCount"))
	const length = Number(below(h[3], BigInt(count * VALIDITY_FIELDS_PER_LOG + 1), "payloadLength"))
	if (count < 1 || count !== Math.ceil(length / VALIDITY_FIELDS_PER_LOG) || under.length !== 1 + count)
		throw new SpecRangeError("DaMalformed", "chunkCount")
	return { count, length, hash: below(h[4], BN254_P, "payloadHash") }
}

/**
 * The S1 a transaction published for `token`, from its private logs (each its emitted fields, first the siloed
 * tag, in effect order). Every log under the token's S1 tag must belong to the one header and its chunks, with
 * exact lengths and the header's hash, or the transaction is refused. A missing header is refused too.
 */
export async function decodeValidityLogsV1(logs: readonly (readonly bigint[])[], token: Hex): Promise<ValidityV1> {
	const tag = await validitySiloedTagV1(token)
	const under = logs.filter((l) => l[0] === tag)
	const { count, length, hash } = readHeader(under)
	const payload: bigint[] = []
	for (let i = 1; i <= count; i++) {
		const chunk = under[i] as readonly bigint[]
		if (chunk.length !== 1 + Math.min(VALIDITY_FIELDS_PER_LOG, length - payload.length))
			throw new SpecRangeError("DaMalformed", `chunk[${i - 1}]`)
		for (const x of chunk.slice(1)) payload.push(below(x, BN254_P, `chunk[${i - 1}]`))
	}
	if ((await validityPayloadHashV1(payload)) !== hash) throw new SpecRangeError("DaMalformed", "payloadHash")
	return decodeValidityPayloadV1(payload)
}
