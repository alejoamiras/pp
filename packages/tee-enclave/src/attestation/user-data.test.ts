import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { computeAttestationUserData, userDataSchema } from "./user-data"

// A real Nitro attestation, recorded under the domain tag of its day; `NitroRealFixture.t.sol` registers it on L1.
const FIXTURE = new URL("../../../../contracts/bridge/evm/test/fixtures/nitro-run2.TEST-ONLY-PCR0.json", import.meta.url)
const RECORDED_DOMAIN = Buffer.from("oxide-tee/v1", "ascii")
/** sha256(`pp.bridge.v1` ‖ the recording's four key words); `NitroRealFixture.t.sol` and tee-signer pin it too. */
const DEPLOYED_DOMAIN_VECTOR = "e4241a4f0006a81ea91e6b2b63c0a823e8e25e497f1b93c11c82a8201bb9c9a2"

/** The `user_data` byte string of the attestation document inside a COSE Sig_structure, found by its CBOR key. */
function documentUserData(tbs: Buffer): Buffer {
	const key = Buffer.concat([Buffer.from([0x69]), Buffer.from("user_data", "ascii"), Buffer.from([0x58, 0x20])])
	const at = tbs.indexOf(key)
	expect(at).toBeGreaterThan(0)
	expect(tbs.indexOf(key, at + 1)).toBe(-1)
	return tbs.subarray(at + key.length, at + key.length + 32)
}

describe("attestation user data", () => {
	it("is the commitment a real Nitro document carries for its keys", () => {
		const { attestation } = JSON.parse(readFileSync(FIXTURE, "utf8"))
		const keys = userDataSchema.parse(attestation.userData)
		const committed = documentUserData(Buffer.from(attestation.attestationTbs.slice(2), "hex"))
		expect(computeAttestationUserData(keys, RECORDED_DOMAIN).equals(committed)).toBe(true)
	})

	it("commits under the deployed domain by default, as the registry and the local signer do", () => {
		const keys = userDataSchema.parse(JSON.parse(readFileSync(FIXTURE, "utf8")).attestation.userData)
		expect(computeAttestationUserData(keys).toString("hex")).toBe(DEPLOYED_DOMAIN_VECTOR)
	})
})
