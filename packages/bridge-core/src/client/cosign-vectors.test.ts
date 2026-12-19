import { MAX_L2_TO_L1_MSGS_PER_TX as SDK_MAX_L2_TO_L1_MSGS_PER_TX } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { computeL2ToL1MessageHash } from "@aztec-labs/stdlib/hash"
import { exitIdOf, MAX_L2_TO_L1_MSGS_PER_TX } from "@pp/bridge-spec/cosign"
import vectors from "@pp/bridge-spec/vectors/cosign-v2.json"
import { describe, expect, it } from "vitest"

/** The SDK-free mirror in bridge-spec must agree with the SDK the client settles through. */
describe("cosign v2 vectors against the Aztec SDK", () => {
	it("bounds a message's index in its transaction as the SDK does", () => {
		expect(MAX_L2_TO_L1_MSGS_PER_TX).toBe(SDK_MAX_L2_TO_L1_MSGS_PER_TX)
	})

	it.each(vectors.cases.map((c, i) => [i, c] as const))("case %i: message hash and exit id", (_, c) => {
		const hash = computeL2ToL1MessageHash({
			l2Sender: AztecAddress.fromStringUnsafe(c.hub),
			l1Recipient: EthAddress.fromString(c.portal),
			content: Fr.fromHexString(c.content),
			rollupVersion: new Fr(BigInt(c.rollupVersion)),
			chainId: new Fr(BigInt(c.chainId)),
		})
		expect(hash.toString()).toBe(c.messageHash)
		expect(exitIdOf(c.l2TxHash as `0x${string}`, c.indexInTx)).toBe(c.exitId)
	})
})
