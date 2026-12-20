import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { BufferReader } from "@aztec-labs/foundation/serialize"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { PublicKeys } from "@aztec-labs/stdlib/keys"
import { ragequitWorld } from "@pp/tee-policy/fixtures/ragequit-world"
import { describe, expect, it } from "vitest"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "../../artifacts"
import { errorOf, linkOf, nodeOver } from "../../test/spend-world"
import { claimsValidityRequest } from "./claims"
import { ValidityRequestError } from "./errors"
import { copyOf, type ValidityLink } from "./link"

const CLASSES = { hub: tokenBridgeHubArtifact, token: labelledTokenArtifact }

/** Every object reachable from `v` through its own enumerable properties. */
function objectsIn(v: unknown, seen = new Set<object>()): Set<object> {
	if (typeof v === "object" && v !== null && !seen.has(v)) {
		seen.add(v)
		for (const x of Object.values(v)) objectsIn(x, seen)
	}
	return seen
}

describe("copyOf", () => {
	it("takes the register message's key and index once, as fresh values, whatever the caller changes later", async () => {
		const link = await linkOf(await ragequitWorld(CLASSES))
		const key = link.registerKey.toBigInt()
		const copied = copyOf(link)
		;(link.registerKey as unknown as { asBigInt: bigint }).asBigInt = 1n
		expect([copied.registerKey.toBigInt(), copied.registerIndex]).toEqual([key, link.registerIndex])
	})

	it("keeps no object of the caller's, a field or address standing in for one included", async () => {
		const link = await linkOf(await ragequitWorld(CLASSES))
		const leak = () => {
			throw new Error("caller")
		}
		const standIn = (f: { toBigInt(): bigint }) => ({ toBigInt: () => f.toBigInt(), toJSON: leak, toString: leak })
		const h = link.proof.hubPreimage
		const given: ValidityLink = {
			...link,
			proof: {
				...link.proof,
				hubPreimage: {
					...h,
					salt: standIn(h.salt) as unknown as Fr,
					deployer: standIn(h.deployer) as unknown as AztecAddress,
					constructorArgs: h.constructorArgs.map((a) => standIn(a) as unknown as Fr),
				},
			},
			registerKey: standIn(link.registerKey) as unknown as Fr,
		}
		const copied = copyOf(given)
		const theirs = objectsIn(given)
		expect([...objectsIn(copied)].filter((o) => theirs.has(o))).toEqual([])
		expect(jsonStringify(copied)).toEqual(jsonStringify(link))
	})

	it("refuses a key or index that is not one, or a read that throws, as a fresh INPUT_INVALID naming nothing, for every builder", async () => {
		const w = await ragequitWorld(CLASSES)
		const link = await linkOf(w)
		const secret = "5ec2e7"
		const { metadata: m, hubPreimage: h } = link.proof
		const leak = () => {
			throw Object.assign(new ValidityRequestError("NODE_INCONSISTENT"), { message: secret })
		}
		const links: ValidityLink[] = [
			{ ...link, registerKey: { toBigInt: leak } as unknown as Fr },
			{ ...link, registerKey: { toBigInt: () => ({ toString: leak }) } as unknown as Fr },
			{ ...link, registerIndex: { valueOf: leak } as unknown as bigint },
			{ ...link, registerIndex: 2n ** 64n },
			{ ...link, core: { ...link.core, hub: { toString: leak, toJSON: leak } as unknown as ValidityLink["core"]["hub"] } },
			{ ...link, proof: { ...link.proof, metadata: { ...m, decimals: Object(m.decimals) } } },
			{ ...link, proof: { ...link.proof, hubPreimage: { ...h, salt: { toBigInt: leak } as unknown as Fr } } },
			{
				...link,
				proof: { ...link.proof, hubPreimage: { ...h, deployer: { toBigInt: () => Fr.MODULUS } as unknown as AztecAddress } },
			},
			{ ...link, proof: { ...link.proof, hubPreimage: { ...h, constructorArgs: [{ toBigInt: leak } as unknown as Fr] } } },
			{
				...link,
				proof: {
					...link.proof,
					hubPreimage: {
						...h,
						publicKeys: { toBuffer: () => BufferReader.asReader(h.publicKeys.toBuffer()) } as unknown as PublicKeys,
					},
				},
			},
			{
				...link,
				proof: {
					...link.proof,
					hubPreimage: {
						...h,
						publicKeys: { toBuffer: () => new Uint8Array(h.publicKeys.toBuffer()) } as unknown as PublicKeys,
					},
				},
			},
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
