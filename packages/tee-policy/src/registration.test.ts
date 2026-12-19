import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { sha256ToField } from "@aztec-labs/foundation/crypto/sha256"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { L1Actor, L1ToL2Message, L2Actor } from "@aztec-labs/stdlib/messaging"
import { registerSecretHash } from "@pp/bridge-spec/aztec"
import { describe, expect, it } from "vitest"
import { SYNTHETIC_CORE as CORE, seededSigner } from "../fixtures/synthetic"
import { registrationLeaf } from "./registration"

describe("registration leaf", () => {
	it("is the message bridge-spec's permissionless secret hash, the registry's selector and the key make, at its index", async () => {
		const key = seededSigner("pp.fixture.registration.v1").publicKey
		// `cast sig "register_signer(bytes32,bytes32)"`, the selector `TeeRegistry._recordTee` encodes with.
		const selector = Buffer.from("958a7681", "hex")
		const message = new L1ToL2Message(
			new L1Actor(EthAddress.fromString(CORE.teeRegistry), Number(CORE.chainId)),
			new L2Actor(AztecAddress.fromStringUnsafe(CORE.teeL2Recipient), Number(CORE.rollupVersion)),
			sha256ToField([Buffer.concat([selector, key])]),
			await registerSecretHash(),
			new Fr(9n),
		)
		expect(await registrationLeaf(CORE, key, 9n)).toEqual(message.hash())
		await expect(registrationLeaf(CORE, key.subarray(1), 9n)).rejects.toThrow(RangeError)
	})
})
