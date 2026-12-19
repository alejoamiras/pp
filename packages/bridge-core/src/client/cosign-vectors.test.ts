import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { computeL2ToL1MessageHash } from "@aztec-labs/stdlib/hash"
import { getL2ToL1MessageLeafId } from "@aztec-labs/stdlib/messaging"
import { SiblingPath } from "@aztec-labs/foundation/trees"
import vectors from "@pp/bridge-spec/vectors/cosign-v1.json"
import { describe, expect, it } from "vitest"

/** The SDK-free mirror in bridge-spec must agree with the SDK the client settles through. */
describe("cosign v1 vectors against the Aztec SDK", () => {
	it.each(vectors.cases.map((c, i) => [i, c] as const))("case %i: message hash and leaf id", (_, c) => {
		const hash = computeL2ToL1MessageHash({
			l2Sender: AztecAddress.fromStringUnsafe(c.hub),
			l1Recipient: EthAddress.fromString(c.portal),
			content: Fr.fromHexString(c.content),
			rollupVersion: new Fr(BigInt(c.rollupVersion)),
			chainId: new Fr(BigInt(c.chainId)),
		})
		expect(hash.toString()).toBe(c.messageHash)
		const siblingPath = new SiblingPath(
			c.pathLength,
			Array.from({ length: c.pathLength }, () => Buffer.alloc(32)),
		)
		expect(getL2ToL1MessageLeafId({ leafIndex: BigInt(c.leafIndex), siblingPath })).toBe(BigInt(c.leafId))
	})
})
