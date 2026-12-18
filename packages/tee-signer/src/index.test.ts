import { sha256, sha384 } from "@noble/hashes/sha2"
import vectors from "@pp/bridge-spec/vectors/cosign-v1.json"
import { cosignExitDigestV1 } from "@pp/bridge-spec/cosign"
import { type Address, bytesToHex, type Hex, hexToBigInt, parseSignature, recoverAddress, size, slice } from "viem"
import { privateKeyToAddress } from "viem/accounts"
import { describe, expect, it } from "vitest"
import { attestationUserData, DEV_ENCLAVE_KEY, LOCAL_PCR0, LocalEnclave, mockAttestation } from "./index"

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const utf8 = (s: string) => new TextEncoder().encode(s)

describe("LocalEnclave", () => {
	const enclave = new LocalEnclave(DEV_ENCLAVE_KEY)

	it("pins the dev key and the local PCR0 to their public derivations", () => {
		expect(hexToBigInt(DEV_ENCLAVE_KEY)).toBe(
			(hexToBigInt(bytesToHex(sha256(utf8("pp.tee-signer.dev-enclave-key.v1")))) % (N - 1n)) + 1n,
		)
		expect(LOCAL_PCR0).toBe(bytesToHex(sha384(utf8("pp.tee-signer.local-pcr0.v1"))))
	})

	it.each(vectors.cases.map((c, i) => [i, c] as const))(
		"signs vector %i's digest so that the signer recovers, low-s and deterministic",
		async (_, c) => {
			const input = {
				teeRegistry: c.teeRegistry as Address,
				archiveRoot: c.archiveRoot as Hex,
				messageHash: c.messageHash as Hex,
				epoch: BigInt(c.epoch),
				leafId: BigInt(c.leafId),
			}
			expect(cosignExitDigestV1(input)).toBe(c.digest)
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
		const input = {
			teeRegistry: c.teeRegistry as Address,
			archiveRoot: c.archiveRoot as Hex,
			messageHash: c.messageHash as Hex,
			epoch: BigInt(c.epoch),
			leafId: BigInt(c.leafId),
		}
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
			...utf8("oxide-tee/v1"),
			...[k.pubKeyX, k.pubKeyY, k.encPubKeyX, k.encPubKeyY].flatMap((w) => [...Buffer.from(w.slice(2), "hex")]),
		])
		expect(preimage.length).toBe(140)
		expect(attestationUserData(k)).toBe(bytesToHex(sha256(preimage)))
	})

	it("lays the mock attestation out as PCR0 then user data, at the offsets the mock validator is given", () => {
		const a = mockAttestation(enclave.keys)
		expect(size(a.attestationTbs)).toBe(80)
		expect(slice(a.attestationTbs, a.pcr0Start, a.pcr0Start + 48)).toBe(LOCAL_PCR0)
		expect(slice(a.attestationTbs, a.userDataStart, a.userDataStart + 32)).toBe(attestationUserData(enclave.keys))
	})
})
