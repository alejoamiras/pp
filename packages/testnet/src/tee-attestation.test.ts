import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { keccak256 } from "viem"
import { describe, expect, it } from "vitest"
import { GuardError } from "./errors"
import {
	ATTESTATION_TBS_PREFIX,
	ATTESTATION_USER_DATA_DOMAIN,
	attestedEnclave,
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
