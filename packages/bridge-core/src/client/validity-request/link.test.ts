import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { ragequitWorld } from "@pp/tee-policy/fixtures/ragequit-world"
import { describe, expect, it } from "vitest"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "../../artifacts"
import { errorOf, linkOf, nodeOver } from "../../test/spend-world"
import { claimsValidityRequest } from "./claims"
import { ValidityRequestError } from "./errors"
import { copyOf, type ValidityLink } from "./link"

const CLASSES = { hub: tokenBridgeHubArtifact, token: labelledTokenArtifact }

describe("copyOf", () => {
	it("takes the register message's key and index once, as fresh values, whatever the caller changes later", async () => {
		const link = await linkOf(await ragequitWorld(CLASSES))
		const key = link.registerKey.toBigInt()
		const copied = copyOf(link)
		;(link.registerKey as unknown as { asBigInt: bigint }).asBigInt = 1n
		expect([copied.registerKey.toBigInt(), copied.registerIndex]).toEqual([key, link.registerIndex])
	})

	it("refuses a key or index that is not one, or a read that throws, as a fresh INPUT_INVALID naming nothing, for every builder", async () => {
		const w = await ragequitWorld(CLASSES)
		const link = await linkOf(w)
		const secret = "5ec2e7"
		const leak = () => {
			throw Object.assign(new ValidityRequestError("NODE_INCONSISTENT"), { message: secret })
		}
		const links: ValidityLink[] = [
			{ ...link, registerKey: { toBigInt: leak } as unknown as Fr },
			{ ...link, registerKey: { toBigInt: () => ({ toString: leak }) } as unknown as Fr },
			{ ...link, registerIndex: { valueOf: leak } as unknown as bigint },
			{ ...link, registerIndex: 2n ** 64n },
			{
				...link,
				core: {
					...link.core,
					get hub(): string {
						return leak()
					},
				} as ValidityLink["core"],
			},
		]
		const options = { recipient: AztecAddress.fromStringUnsafe(`0x${"0e".repeat(31)}01`), seed: Fr.random(), anchor: w.anchor }
		for (const l of links) {
			for (const e of [
				await errorOf(Promise.resolve().then(() => copyOf(l))),
				await errorOf(claimsValidityRequest(nodeOver(w), l, [], options)),
			]) {
				expect([e instanceof ValidityRequestError && e.code, String(e).includes(secret)]).toEqual(["INPUT_INVALID", false])
			}
		}
	})
})
