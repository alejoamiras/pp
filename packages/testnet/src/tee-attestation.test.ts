import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { keccak256 } from "viem"
import { describe, expect, it } from "vitest"
import { GuardError } from "./errors"
import {
	ATTESTATION_TBS_PREFIX,
	ATTESTATION_USER_DATA_DOMAIN,
	attestedEnclave,
	type Cbor,
	parseAttestation,
	readCbor,
	userDataOf,
} from "./tee-attestation"

const fixture = (name: string) => {
	const rpc = JSON.parse(readFileSync(fileURLToPath(new URL(`../fixtures/${name}.rpc-result.json`, import.meta.url)), "utf8"))
	return { rpc, cose: new Uint8Array(Buffer.from(rpc.attestation, "base64")) }
}

describe("a real attestation", () => {
	// Production image ae3ca689, N3a run 3. Each hash below is what the vendored contracts computed from these bytes
	// on a throwaway anvil: NitroValidator.decodeAttestationTbs, CertManager's pinned root and the staged leaf.
	it("reads what registerTee takes, and the keys the document commits to", () => {
		const { rpc, cose } = fixture("nitro-run3")
		const { attestation: a, tee } = attestedEnclave(rpc, cose)
		expect(a.pcrs.PCR0).toBe("0xd996ddde637abb58264e820b755e4e7682ff52f352fe0ed6a9ba51a63bd8e27b4f2c6315d54af2f3ee85924794f5cae0")
		expect(keccak256(a.tbs)).toBe("0xc6b4f79808d02718d88180989a96c069f3b7bcee7a02890e4c528fbf1ef9f877")
		expect(keccak256(a.cabundle[0]!)).toBe("0x311d96fcd5c5e0ccf72ef548e2ea7d4c0cd53ad7c4cc49e67471aed41d61f185")
		expect(keccak256(a.certificate)).toBe("0x8644b54b5b0427790aca12806ba3d122a7f393fb8dbbef422164b351b3de9c0b")
		expect(a.cabundle).toHaveLength(4)
		expect(a.timestampMs).toBe(1797775974444)
		expect(tee).toBe("0xB6b60207FDf8820934e6aD8EaEf6a8021eD31a66")
	})

	it("refuses a recording whose user_data commits under another domain", () => {
		// The TEST-ONLY image of N3a run 2, built before the bridge's own domain.
		const { rpc, cose } = fixture("nitro-run2.TEST-ONLY-PCR0")
		expect(() => attestedEnclave(rpc, cose)).toThrow(/user_data does not commit/)
		const a = parseAttestation(cose)
		expect(a.userData).toBe(userDataOf(rpc.userData, "oxide-tee/v1"))
	})

	it("refuses a reply whose attestation is not the recorded document", () => {
		const { rpc, cose } = fixture("nitro-run3")
		const other = fixture("nitro-run2.TEST-ONLY-PCR0").cose
		expect(() => attestedEnclave(rpc, other)).toThrow(/not the recorded COSE document/)
		expect(() => attestedEnclave({ ...rpc, userData: { ...rpc.userData, publicKeyX: `0x${"11".repeat(32)}` } }, cose)).toThrow(
			/user_data does not commit/,
		)
	})

	describe("refuses what NitroValidator would revert on, before any gas", () => {
		const { cose } = fixture("nitro-run3")
		const [prot, , payload, sig] = readCbor(cose, true) as [Uint8Array, unknown, Uint8Array, Uint8Array]
		const head = (major: number, n: number) =>
			n < 24 ? [(major << 5) | n] : n < 256 ? [(major << 5) | 24, n] : [(major << 5) | 25, n >> 8, n & 0xff]
		const bstr = (b: Uint8Array) => [...head(2, b.length), ...b]
		const sign1 = (p = prot, body = payload, s = sig) => new Uint8Array([0xd2, 0x84, ...bstr(p), 0xa0, ...bstr(body), ...bstr(s)])
		const pcrsAt = Buffer.from(payload).indexOf(Buffer.from("dpcrs", "latin1")) + 5
		const reKeyed = Uint8Array.from(payload)
		reKeyed[pcrsAt + 1 + 1 + 2 + 48] = 0x11
		it.each([
			["the recording as it is", sign1(), undefined],
			[
				"a document key it does not read",
				new Uint8Array([...sign1(prot, new Uint8Array([...payload.subarray(0, -1), 0x64, ...Buffer.from("xtra"), 0xf6, 0xff]))]),
				/key xtra/,
			],
			["pcrs keyed out of order", sign1(prot, reKeyed), /pcrs is not of the form/],
			["another protected header", sign1(new Uint8Array([0xa1, 0x01, 0x26])), /not ES384's alone/],
			["a 95-byte signature", sign1(prot, payload, sig.subarray(1)), /95 bytes, not ES384's 96/],
		] as const)("%s", (_, doc, why) => {
			if (why) expect(() => parseAttestation(doc)).toThrow(why)
			else expect(parseAttestation(doc).tbs.startsWith(ATTESTATION_TBS_PREFIX)).toBe(true)
		})
	})

	describe("holds validateAttestation's bounds, each at its edge and one past it", () => {
		const { cose } = fixture("nitro-run3")
		const [prot, , payload, sig] = readCbor(cose, true) as [Uint8Array, unknown, Uint8Array, Uint8Array]
		const doc = readCbor(payload, false) as Map<Cbor, Cbor>
		const head = (major: number, n: number): number[] => {
			if (n < 24) return [(major << 5) | n]
			const width = n < 2 ** 8 ? 1 : n < 2 ** 16 ? 2 : n < 2 ** 32 ? 4 : 8
			const bytes = [...Array(width)].map((_, i) => Number((BigInt(n) >> BigInt(8 * (width - 1 - i))) & 0xffn))
			return [(major << 5) | (24 + Math.log2(width)), ...bytes]
		}
		const atom = (v: Cbor): number[] => {
			if (v === null) return [0xf6]
			if (typeof v === "number") return head(0, v)
			if (typeof v === "string") return [...head(3, Buffer.byteLength(v)), ...Buffer.from(v)]
			if (v instanceof Uint8Array) return [...head(2, v.length), ...v]
			throw new Error(`no encoding for ${String(v)}`)
		}
		const encode = (v: Cbor): number[] => {
			if (Array.isArray(v)) return [...head(4, v.length), ...v.flatMap(encode)]
			if (v instanceof Map) return [...head(5, v.size), ...[...v].flatMap(([k, x]) => [...encode(k), ...encode(x)])]
			return atom(v)
		}
		const zeros = (n: number) => new Uint8Array(n)
		const pcrs = doc.get("pcrs") as Map<Cbor, Cbor>
		const withPcrs = (count: number, extra = 48) =>
			new Map([...Array(count)].map((_, i) => [i, i < 3 ? (pcrs.get(i) as Uint8Array) : zeros(extra)] as [Cbor, Cbor]))
		const bundle = doc.get("cabundle") as Uint8Array[]
		const parse = (key: string, value: Cbor) => {
			const body = new Uint8Array(encode(new Map([...doc, [key, value]])))
			const sign1 = [0xd2, 0x84, ...encode(prot), 0xa0, ...encode(body), ...encode(sig)]
			return () => parseAttestation(new Uint8Array(sign1))
		}
		const refused = /not of the form NitroValidator reads/
		// NitroValidator.validateAttestation: pcrs 1..32 entries of 32, 48 or 64 bytes; public_key null or 1..1024 bytes;
		// user_data and nonce null or at most 512; each cabundle certificate 1..1024 bytes.
		it.each([
			["32 pcrs", "pcrs", withPcrs(32), undefined],
			["33 pcrs", "pcrs", withPcrs(33), refused],
			["a 32-byte PCR3", "pcrs", withPcrs(4, 32), undefined],
			["a 31-byte PCR3", "pcrs", withPcrs(4, 31), refused],
			["a 33-byte PCR3", "pcrs", withPcrs(4, 33), refused],
			["a 64-byte PCR3", "pcrs", withPcrs(4, 64), undefined],
			["a 65-byte PCR3", "pcrs", withPcrs(4, 65), refused],
			["no public_key", "public_key", null, undefined],
			["a 1-byte public_key", "public_key", zeros(1), undefined],
			["an empty public_key", "public_key", zeros(0), refused],
			["a 1024-byte public_key", "public_key", zeros(1024), undefined],
			["a 1025-byte public_key", "public_key", zeros(1025), refused],
			["a 512-byte nonce", "nonce", zeros(512), undefined],
			["a 513-byte nonce", "nonce", zeros(513), refused],
			["a 512-byte user_data, then the commitment's 32", "user_data", zeros(512), /user_data is not 32 bytes/],
			["a 513-byte user_data", "user_data", zeros(513), refused],
			["a 1-byte certificate in the cabundle", "cabundle", [zeros(1), ...bundle.slice(1)], undefined],
			["an empty certificate in the cabundle", "cabundle", [zeros(0), ...bundle.slice(1)], refused],
			["a 1024-byte certificate in the cabundle", "cabundle", [zeros(1024), ...bundle.slice(1)], undefined],
			["a 1025-byte certificate in the cabundle", "cabundle", [zeros(1025), ...bundle.slice(1)], refused],
			["the key constructor", "constructor", 1, /key constructor/],
			["the key __proto__", "__proto__", 1, /key __proto__/],
		] as const)("%s", (_, key, value, why) => {
			if (why) expect(parse(key, value as Cbor)).toThrow(why)
			else expect(parse(key, value as Cbor)().tbs.startsWith(ATTESTATION_TBS_PREFIX)).toBe(true)
		})
	})

	it("binds the contract's domain", () => {
		const lib = readFileSync(
			fileURLToPath(new URL("../../../contracts/bridge/evm/src/tee/TEERegistrationLib.sol", import.meta.url)),
			"utf8",
		)
		expect(lib).toMatch(
			new RegExp(`ATTESTATION_USER_DATA_DOMAIN = bytes12\\("${ATTESTATION_USER_DATA_DOMAIN.replace(/\./g, "\\.")}"\\)`),
		)
	})

	it("binds NitroValidator's Sig_structure prefix", () => {
		const validator = readFileSync(
			fileURLToPath(new URL("../../../contracts/bridge/evm/src/tee/nitro/NitroValidator.sol", import.meta.url)),
			"utf8",
		)
		expect(validator).toContain(`ATTESTATION_TBS_PREFIX = ${keccak256(ATTESTATION_TBS_PREFIX)};`)
	})
})

describe("readCbor", () => {
	const text = (s: string) => {
		const b = new TextEncoder().encode(s)
		return [0x60 | b.length, ...b]
	}
	const map = (...pairs: number[][]) => new Uint8Array([0xa0 | (pairs.length / 2), ...pairs.flat()])
	const refusals: [string, Uint8Array, boolean, RegExp][] = [
		["a duplicate key", map(text("pcrs"), [0x01], text("pcrs"), [0x02]), false, /duplicate map key pcrs/],
		["a byte-string key", map([0x41, 0x01], [0x01]), false, /not a text string or an integer/],
		["a tag on the payload", new Uint8Array([0xd8, 0x18, ...map(text("a"), [0x01])]), false, /unexpected tag 24/],
		["a tag 18 below the outermost item", new Uint8Array([0x81, 0xd2, 0x80]), true, /unexpected tag 18/],
		["a float", new Uint8Array([0xf9, 0x3c, 0x00]), false, /unsupported simple value 25/],
		["trailing bytes", new Uint8Array([0x01, 0x02]), false, /trailing bytes/],
		["a truncated string", new Uint8Array([0x45, 0x01]), false, /truncated/],
		["an indefinite text string", new Uint8Array([0x7f, 0x61, 0x61, 0xff]), false, /unsupported length 31/],
	]
	it.each(refusals)("refuses %s", (_name, bytes, cose, why) => {
		expect(() => readCbor(bytes, cose)).toThrow(GuardError)
		expect(() => readCbor(bytes, cose)).toThrow(why)
	})

	it("keeps a byte-order mark, so a key spelled with one is not the plain key", () => {
		const bom = [0xef, 0xbb, 0xbf]
		const keyed = readCbor(map([0x67, ...bom, ...new TextEncoder().encode("pcrs")], [0x01]), false) as Map<unknown, unknown>
		expect(keyed.has("pcrs")).toBe(false)
		expect(keyed.has("﻿pcrs")).toBe(true)
	})
})
