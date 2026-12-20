import { sha256, sha384 } from "@noble/hashes/sha2"
import vectors from "@pp/bridge-spec/vectors/cosign-v2.json"
import { cosignExitDigestV2 } from "@pp/bridge-spec/cosign"
import { type Address, bytesToHex, type Hex, hexToBigInt, parseSignature, recoverAddress, size, slice } from "viem"
import { privateKeyToAddress } from "viem/accounts"
import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"
import { attestationUserData, DEV_ENCLAVE_ENC_POINT, DEV_ENCLAVE_KEY, LOCAL_PCR0, LocalEnclave, mockAttestation } from "./index"

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const inputOf = (c: (typeof vectors.cases)[number]) => ({
	teeRegistry: c.teeRegistry as Address,
	archiveRoot: c.archiveRoot as Hex,
	messageHash: c.messageHash as Hex,
	exitId: c.exitId as Hex,
})
const utf8 = (s: string) => new TextEncoder().encode(s)

// A real Nitro recording's keys, and sha256(`pp.bridge.v1` ‖ them); `NitroRealFixture.t.sol` and the enclave pin it too.
const RECORDING = new URL("../../../contracts/bridge/evm/test/fixtures/nitro-run2.TEST-ONLY-PCR0.json", import.meta.url)
const DEPLOYED_DOMAIN_VECTOR = "0xe4241a4f0006a81ea91e6b2b63c0a823e8e25e497f1b93c11c82a8201bb9c9a2"

describe("LocalEnclave", () => {
	const enclave = new LocalEnclave(DEV_ENCLAVE_KEY)

	it("pins the dev key and the local PCR0 to their public derivations", () => {
		expect(hexToBigInt(DEV_ENCLAVE_KEY)).toBe(
			(hexToBigInt(bytesToHex(sha256(utf8("pp.tee-signer.dev-enclave-key.v1")))) % (N - 1n)) + 1n,
		)
		expect(LOCAL_PCR0).toBe(bytesToHex(sha384(utf8("pp.tee-signer.local-pcr0.v1"))))
	})

	it("registers an encryption key that is a P-256 point, hashed to the curve from a public tag", async () => {
		const P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn
		const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn
		const pow = (base: bigint, e: bigint) => {
			let r = 1n
			for (let b = base % P, k = e; k > 0n; k >>= 1n, b = (b * b) % P) if (k & 1n) r = (r * b) % P
			return r
		}
		// Try-and-increment: the first counter whose hashed x has a square right-hand side, then the even root.
		const tag = utf8("pp.tee-signer.dev-enclave-enc-point.v1")
		const rhsOf = (x: bigint) => (((x * x * x - 3n * x + B) % P) + P) % P
		const counter = [...Array(256).keys()].find((c) => {
			const x = hexToBigInt(bytesToHex(sha256(new Uint8Array([...tag, c])))) % P
			return pow(rhsOf(x), (P - 1n) / 2n) === 1n
		})!
		const x = hexToBigInt(bytesToHex(sha256(new Uint8Array([...tag, counter])))) % P
		const root = pow(rhsOf(x), (P + 1n) / 4n)
		const y = root % 2n === 0n ? root : P - root
		expect([hexToBigInt(DEV_ENCLAVE_ENC_POINT.x), hexToBigInt(DEV_ENCLAVE_ENC_POINT.y)]).toEqual([x, y])
		expect([enclave.keys.encPubKeyX, enclave.keys.encPubKeyY]).toEqual([DEV_ENCLAVE_ENC_POINT.x, DEV_ENCLAVE_ENC_POINT.y])
		const raw = new Uint8Array([
			4,
			...Buffer.from(enclave.keys.encPubKeyX.slice(2), "hex"),
			...Buffer.from(enclave.keys.encPubKeyY.slice(2), "hex"),
		])
		await expect(crypto.subtle.importKey("raw", raw, { name: "ECDH", namedCurve: "P-256" }, true, [])).resolves.toBeDefined()
	})

	it.each(vectors.cases.map((c, i) => [i, c] as const))(
		"signs vector %i's digest so that the signer recovers, low-s and deterministic",
		async (_, c) => {
			const input = inputOf(c)
			expect(cosignExitDigestV2(input)).toBe(c.digest)
			const signature = await enclave.signExit(input)
			expect(size(signature)).toBe(65)
			const { s, v } = parseSignature(signature)
			expect(hexToBigInt(s) <= N / 2n).toBe(true)
			expect(v === 27n || v === 28n).toBe(true)
			expect(await recoverAddress({ hash: c.digest as Hex, signature })).toBe(enclave.address)
			expect(await enclave.signExit(input)).toBe(signature)
		},
	)

	it("signs with the key it was given", async () => {
		const other = "0x0000000000000000000000000000000000000000000000000000000000000001" as const
		const c = vectors.cases[2]!
		const input = inputOf(c)
		const signer = new LocalEnclave(other)
		expect(signer.address).toBe(privateKeyToAddress(other))
		expect(await recoverAddress({ hash: c.digest as Hex, signature: await signer.signExit(input) })).toBe(signer.address)
	})

	it("refuses a key, key words and a PCR0 of the wrong size or shape", () => {
		expect(() => attestationUserData({ ...enclave.keys, pubKeyY: "0x01" })).toThrow(/pubKeyY is 32 bytes/)
		expect(() => mockAttestation(enclave.keys, `${LOCAL_PCR0}00`)).toThrow(/PCR0 is 48 bytes/)
		expect(() => mockAttestation(enclave.keys, LOCAL_PCR0.slice(0, -1) as Hex)).toThrow(/PCR0 is 48 bytes/)
		expect(() => new LocalEnclave(`${DEV_ENCLAVE_KEY.slice(2)}00` as Hex)).toThrow(/privateKey is 32 bytes/)
	})

	it("binds its keys into the attestation user data over the 140-byte packed preimage the registry hashes", () => {
		const k = enclave.keys
		const preimage = new Uint8Array([
			...utf8("pp.bridge.v1"),
			...[k.pubKeyX, k.pubKeyY, k.encPubKeyX, k.encPubKeyY].flatMap((w) => [...Buffer.from(w.slice(2), "hex")]),
		])
		expect(preimage.length).toBe(140)
		expect(attestationUserData(k)).toBe(bytesToHex(sha256(preimage)))
	})

	it("binds a real recording's keys to the vector the registry and the enclave pin", () => {
		const { userData } = JSON.parse(readFileSync(RECORDING, "utf8")).attestation
		const keys = {
			pubKeyX: userData.publicKeyX,
			pubKeyY: userData.publicKeyY,
			encPubKeyX: userData.encPubKeyX,
			encPubKeyY: userData.encPubKeyY,
		}
		expect(attestationUserData(keys)).toBe(DEPLOYED_DOMAIN_VECTOR)
	})

	it("lays the mock attestation out as PCR0 then user data, at the offsets the mock validator is given", () => {
		const a = mockAttestation(enclave.keys)
		expect(size(a.attestationTbs)).toBe(80)
		expect(slice(a.attestationTbs, a.pcr0Start, a.pcr0Start + 48)).toBe(LOCAL_PCR0)
		expect(slice(a.attestationTbs, a.userDataStart, a.userDataStart + 32)).toBe(attestationUserData(enclave.keys))
	})
})
