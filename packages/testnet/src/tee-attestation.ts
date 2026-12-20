/**
 * An AWS Nitro attestation as `TeeRegistry` stages and registers it: the COSE_Sign1 document an enclave returns from
 * `getAttestation`, read by a strict CBOR reader so this code and the on-chain parser cannot read two values for one
 * field, and the four keys the enclave's reply names, checked against the document's `user_data` commitment.
 */
import { createHash } from "node:crypto"
import { type Address, getAddress, type Hex, isHex, keccak256, toHex } from "viem"
import { GuardError } from "./errors"

/**
 * `TEERegistrationLib.ATTESTATION_USER_DATA_DOMAIN`: the 12 bytes the enclave and the deployed registry commit the
 * keys under. `tee-attestation.test.ts` checks it against the contract's source.
 */
export const ATTESTATION_USER_DATA_DOMAIN = "pp.bridge.v1"

export type Cbor = number | Uint8Array | string | boolean | null | Cbor[] | Map<Cbor, Cbor>

const refuse = (why: string): never => {
	throw new GuardError("attestation", why)
}

/** Arrays and maps {@link readCbor} read with an indefinite length, which NitroValidator takes for the document only. */
const INDEFINITE = new WeakSet<object>()

/**
 * CBOR (RFC 8949) as an NSM attestation uses it, read strictly: a map key is a text string or an integer and appears
 * once; the only tag is COSE_Sign1's (18), and only on the outermost item when `cose`; text keeps a leading byte-order
 * mark, so a key spelled with one never reads as the plain key; indefinite-length strings, floats and other simple
 * values are refused, as are trailing bytes.
 * @throws GuardError `attestation`
 */
export function readCbor(bytes: Uint8Array, cose: boolean): Cbor {
	let at = 0
	const take = (n: number) => {
		if (n > bytes.length - at) refuse("cbor: truncated")
		at += n
		return bytes.subarray(at - n, at)
	}
	const argument = (info: number): number => {
		if (info < 24) return info
		const width = ({ 24: 1, 25: 2, 26: 4, 27: 8 } as Record<number, number>)[info] ?? refuse(`cbor: unsupported length ${info}`)
		const value = take(width).reduce((v, b) => (v << 8n) | BigInt(b), 0n)
		if (value > BigInt(Number.MAX_SAFE_INTEGER)) refuse("cbor: integer too large")
		return Number(value)
	}
	const entries = (pairs: [Cbor, Cbor][]) => {
		const map = new Map<Cbor, Cbor>()
		for (const [key, value] of pairs) {
			if (typeof key !== "string" && typeof key !== "number") refuse("cbor: a map key is not a text string or an integer")
			if (map.has(key)) refuse(`cbor: duplicate map key ${String(key)}`)
			map.set(key, value)
		}
		return map
	}
	const simple = (info: number): Cbor => {
		const values: Record<number, Cbor> = { 20: false, 21: true, 22: null }
		return info in values ? (values[info] as Cbor) : refuse(`cbor: unsupported simple value ${info}`)
	}
	const indefinite = (major: number): Cbor => {
		const items: Cbor[] = []
		while ((bytes[at] ?? refuse("cbor: truncated")) !== 0xff) items.push(item())
		at++
		if (items.length % 2 && major === 5) refuse("cbor: odd map")
		const value =
			major === 4
				? items
				: entries(Array.from({ length: items.length / 2 }, (_, k) => [items[2 * k], items[2 * k + 1]] as [Cbor, Cbor]))
		INDEFINITE.add(value)
		return value
	}
	const definite = (major: number, n: number, outermost: boolean): Cbor => {
		switch (major) {
			case 0:
				return n
			case 1:
				return -1 - n
			case 2:
				return take(n)
			case 3:
				return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(take(n))
			case 6:
				return outermost && n === 18 ? item() : refuse(`cbor: unexpected tag ${n}`)
		}
		if (n > bytes.length - at) refuse("cbor: truncated")
		if (major === 4) return Array.from({ length: n }, () => item())
		return entries(Array.from({ length: n }, () => [item(), item()] as [Cbor, Cbor]))
	}
	function item(outermost = false): Cbor {
		const head = take(1)[0] as number
		const [major, info] = [head >> 5, head & 31]
		if (major === 7) return simple(info)
		if (info === 31 && (major === 4 || major === 5)) return indefinite(major)
		return definite(major, argument(info), outermost)
	}
	const value = item(cose)
	if (at !== bytes.length) refuse("cbor: trailing bytes")
	return value
}

/** A definite-length CBOR head, shortest form, as `NitroValidator` encodes the Sig_structure. */
function head(major: number, n: number): number[] {
	if (n < 24) return [(major << 5) | n]
	if (n < 0x100) return [(major << 5) | 24, n]
	if (n < 0x10000) return [(major << 5) | 25, n >> 8, n & 0xff]
	return [(major << 5) | 26, (n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]
}

const bstr = (b: Uint8Array) => [...head(2, b.length), ...b]

/** COSE's Sig_structure for a COSE_Sign1 with no external data: `["Signature1", protected, h'', payload]`. */
export function sigStructure(protectedHeader: Uint8Array, payload: Uint8Array): Uint8Array {
	const context = new TextEncoder().encode("Signature1")
	return new Uint8Array([
		...head(4, 4),
		...head(3, context.length),
		...context,
		...bstr(protectedHeader),
		...bstr(new Uint8Array()),
		...bstr(payload),
	])
}

export type NitroAttestation = {
	moduleId: string
	timestampMs: number
	/** PCR0, PCR1 and PCR2, 48 bytes each. */
	pcrs: { PCR0: Hex; PCR1: Hex; PCR2: Hex }
	/** The leaf certificate, then the bundle from the Nitro root down. */
	certificate: Hex
	cabundle: Hex[]
	userData: Hex
	/** What `registerTee` takes: the Sig_structure the signature covers, and the signature. */
	tbs: Hex
	signature: Hex
}

const asBytes = (v: Cbor | undefined, what: string): Uint8Array => (v instanceof Uint8Array ? v : refuse(`${what} is not a byte string`))

/** `NitroValidator.ATTESTATION_TBS_PREFIX`'s preimage: the Sig_structure's head and context, ES384's protected header, no AAD. */
export const ATTESTATION_TBS_PREFIX: Hex = "0x846a5369676e61747572653144a101382240"

const bytesIn = (v: Cbor, min: number, max: number) => v instanceof Uint8Array && v.length >= min && v.length <= max
const nullOr = (v: Cbor, min: number, max: number) => v === null || bytesIn(v, min, max)
const PCR_LENGTHS = new Set([32, 48, 64])
const isPcrs = (v: Cbor) =>
	v instanceof Map &&
	!INDEFINITE.has(v) &&
	v.size >= 1 &&
	v.size <= 32 &&
	[...v].every(([k, b], i) => k === i && b instanceof Uint8Array && PCR_LENGTHS.has(b.length))

/**
 * The document's keys NitroValidator reads, each with the type and the bounds `validateAttestation` requires; any other
 * key reverts there. A map, so a key such as `constructor` finds nothing.
 */
const DOCUMENT_KEYS: ReadonlyMap<string, (v: Cbor) => boolean> = new Map([
	["module_id", (v: Cbor) => typeof v === "string"],
	["digest", (v: Cbor) => typeof v === "string"],
	["timestamp", (v: Cbor) => typeof v === "number"],
	["certificate", (v: Cbor) => v instanceof Uint8Array],
	["public_key", (v: Cbor) => nullOr(v, 1, 1024)],
	["user_data", (v: Cbor) => nullOr(v, 0, 512)],
	["nonce", (v: Cbor) => nullOr(v, 0, 512)],
	["cabundle", (v: Cbor) => Array.isArray(v) && !INDEFINITE.has(v) && v.every((c) => bytesIn(c, 1, 1024))],
	["pcrs", isPcrs],
])

/**
 * The document as NitroValidator parses it on chain: only its keys, each of its type and within its bounds, a definite
 * cabundle of 1..1024-byte certificates, and a definite pcrs map of 1..32 entries keyed 0, 1, 2… in order, each 32, 48 or
 * 64 bytes. A document it would revert on is refused before any gas.
 */
function assertDocumentProfile(doc: Map<Cbor, Cbor>): void {
	for (const [k, v] of doc) {
		const check = typeof k === "string" ? DOCUMENT_KEYS.get(k) : undefined
		if (!check) refuse(`the document has the key ${String(k)}, which NitroValidator refuses`)
		else if (!check(v)) refuse(`the document's ${String(k)} is not of the form NitroValidator reads`)
	}
}

/**
 * The document's fields and what `registerTee` takes, read without verifying the signature; the registry verifies it.
 * @throws GuardError `attestation` for anything but a COSE_Sign1 over an NSM document with PCR0..2, a certificate, a
 * non-empty cabundle and a 32-byte user_data
 */
export function parseAttestation(cose: Uint8Array): NitroAttestation {
	const sign1 = readCbor(cose, true)
	if (!Array.isArray(sign1) || sign1.length !== 4) refuse("the attestation is not a COSE_Sign1")
	const [protectedHeader, unprotectedHeader, payload, signature] = sign1 as Cbor[]
	const prot = asBytes(protectedHeader, "the protected header")
	if (!(unprotectedHeader instanceof Map)) refuse("the unprotected header is not a map")
	const body = asBytes(payload, "the payload")
	const doc = readCbor(body, false)
	if (!(doc instanceof Map)) refuse("the attestation's payload is not a map")
	assertDocumentProfile(doc as Map<Cbor, Cbor>)
	const get = (k: string) => (doc as Map<Cbor, Cbor>).get(k)
	const moduleId = get("module_id")
	const timestamp = get("timestamp")
	if (typeof moduleId !== "string" || moduleId.length === 0) refuse("module_id is missing")
	if (get("digest") !== "SHA384") refuse("digest is not SHA384")
	if (typeof timestamp !== "number" || timestamp <= 0) refuse("timestamp is missing")
	const pcrs = get("pcrs")
	if (!(pcrs instanceof Map)) refuse("pcrs is not a map")
	const pcr = (i: number) => {
		const v = asBytes((pcrs as Map<Cbor, Cbor>).get(i), `PCR${i}`)
		return v.length === 48 ? toHex(v) : refuse(`PCR${i} is not 48 bytes`)
	}
	const bundle = get("cabundle")
	if (!Array.isArray(bundle) || bundle.length === 0) refuse("cabundle is missing or empty")
	const userData = asBytes(get("user_data"), "user_data")
	if (userData.length !== 32) refuse("user_data is not 32 bytes")
	const tbs = toHex(sigStructure(prot, body))
	if (!tbs.startsWith(ATTESTATION_TBS_PREFIX)) refuse("the protected header is not ES384's alone, which NitroValidator requires")
	const sig = asBytes(signature, "the signature")
	if (sig.length !== 96) refuse(`the signature is ${sig.length} bytes, not ES384's 96`)
	return {
		moduleId: moduleId as string,
		timestampMs: timestamp as number,
		pcrs: { PCR0: pcr(0), PCR1: pcr(1), PCR2: pcr(2) },
		certificate: toHex(asBytes(get("certificate"), "certificate")),
		cabundle: (bundle as Cbor[]).map((c, i) => toHex(asBytes(c, `cabundle[${i}]`))),
		userData: toHex(userData),
		tbs,
		signature: toHex(sig),
	}
}

export type EnclaveKeys = { publicKeyX: Hex; publicKeyY: Hex; encPubKeyX: Hex; encPubKeyY: Hex }

const KEY_NAMES = ["publicKeyX", "publicKeyY", "encPubKeyX", "encPubKeyY"] as const
const isWord = (v: unknown): v is Hex => typeof v === "string" && isHex(v) && v.length === 66

/** sha256(domain ‖ X ‖ Y ‖ encX ‖ encY), the registry's `user_data` commitment. */
export function userDataOf(keys: EnclaveKeys, domain: string = ATTESTATION_USER_DATA_DOMAIN): Hex {
	const parts = [Buffer.from(domain, "ascii"), ...KEY_NAMES.map((k) => Buffer.from(keys[k].slice(2), "hex"))]
	return `0x${createHash("sha256").update(Buffer.concat(parts)).digest("hex")}`
}

/** The signer address `registerTee` records for the secp256k1 key: keccak256(X ‖ Y)'s last 20 bytes. */
export const teeOf = (keys: EnclaveKeys): Address =>
	getAddress(`0x${keccak256(`0x${keys.publicKeyX.slice(2)}${keys.publicKeyY.slice(2)}`).slice(-40)}`)

export type AttestedEnclave = { attestation: NitroAttestation; keys: EnclaveKeys; tee: Address }

/**
 * An enclave's `getAttestation` result, `{ attestation: base64, userData: keys }`, and the raw COSE bytes recorded
 * beside it: the two attestations are the same bytes, and the document's `user_data` commits to the reply's keys.
 * @throws GuardError `attestation`
 */
export function attestedEnclave(rpcResult: unknown, cose: Uint8Array): AttestedEnclave {
	const r = (typeof rpcResult === "object" && rpcResult !== null ? rpcResult : {}) as {
		attestation?: unknown
		userData?: Record<string, unknown>
	}
	const b64 = r.attestation
	if (typeof b64 !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) refuse("the reply's attestation is not base64")
	if (!Buffer.from(b64 as string, "base64").equals(Buffer.from(cose))) refuse("the reply's attestation is not the recorded COSE document")
	const userData = typeof r.userData === "object" && r.userData !== null ? r.userData : {}
	const keys = Object.fromEntries(
		KEY_NAMES.map((k) => {
			const v = userData[k]
			return [k, isWord(v) ? (v as Hex).toLowerCase() : refuse(`the reply's ${k} is not a 32-byte word`)]
		}),
	) as EnclaveKeys
	const attestation = parseAttestation(cose)
	if (attestation.userData.toLowerCase() !== userDataOf(keys))
		refuse(`user_data does not commit to the reply's keys under ${ATTESTATION_USER_DATA_DOMAIN}`)
	return { attestation, keys, tee: teeOf(keys) }
}
