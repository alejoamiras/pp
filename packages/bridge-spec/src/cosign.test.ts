import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { type Address, encodeAbiParameters, encodePacked, type Hex, hexToBigInt, parseSignature, recoverAddress, sha256 } from "viem"
import { describe, expect, it } from "vitest"
import { COSIGN_EXIT_V1, COSIGN_EXIT_V1_ASCII, cosignExitDigestV1, cosignExitPreimageV1, l2ToL1MessageHash, outboxLeafId } from "./cosign"
import { exitContentV1, ragequitContentV1 } from "./encode"
import { toHex } from "./fields"
import { tagWord } from "./tags"

/** Written by hand, so a generator that drops a case together with its count still fails. */
const CASES = 14
const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n

type Case = Record<"payee" | "portal" | "teeRegistry" | "signer", Address> &
	Record<
		| "amount"
		| "label"
		| "content"
		| "hub"
		| "rollupVersion"
		| "chainId"
		| "messageHash"
		| "archiveRoot"
		| "epoch"
		| "leafIndex"
		| "leafId"
		| "preimage"
		| "digest"
		| "signature",
		Hex
	> & {
		kind: "exit" | "ragequit"
		pathLength: number
	}

const path = fileURLToPath(new URL("../vectors/cosign-v1.json", import.meta.url))
const file = JSON.parse(readFileSync(path, "utf8")) as { tag: { ascii: string; value: Hex }; cases: Case[]; counts: { cases: number } }
const n = (h: Hex) => hexToBigInt(h)

describe("cosign v1 vectors", () => {
	it("pins the tag and the case count", () => {
		expect(file.tag).toEqual({ ascii: COSIGN_EXIT_V1_ASCII, value: COSIGN_EXIT_V1 })
		expect(tagWord(COSIGN_EXIT_V1_ASCII)).toBe(n(COSIGN_EXIT_V1))
		expect(file.counts.cases).toBe(CASES)
		expect(file.cases).toHaveLength(CASES)
	})

	it.each(file.cases.map((c, i) => [i, c] as const))(
		"case %i: content, message hash, leaf id, preimage, digest and signer",
		async (_, c) => {
			const content =
				c.kind === "exit"
					? exitContentV1({ payee: c.payee, amount: n(c.amount) })
					: ragequitContentV1({ payee: c.payee, amount: n(c.amount), label: n(c.label) })
			expect(content).toBe(n(c.content))
			const messageHash = l2ToL1MessageHash({
				hub: c.hub,
				rollupVersion: n(c.rollupVersion),
				portal: c.portal,
				chainId: n(c.chainId),
				content,
			})
			expect(messageHash).toBe(c.messageHash)
			const leafId = outboxLeafId(c.pathLength, n(c.leafIndex))
			expect(leafId).toBe(n(c.leafId))
			const input = { teeRegistry: c.teeRegistry, archiveRoot: c.archiveRoot, messageHash, epoch: n(c.epoch), leafId }
			expect(toHex(cosignExitPreimageV1(input))).toBe(c.preimage)
			expect(cosignExitDigestV1(input)).toBe(c.digest)
			const sig = parseSignature(c.signature)
			expect(hexToBigInt(sig.s) <= SECP256K1_HALF_N).toBe(true)
			expect(sig.v === 27n || sig.v === 28n).toBe(true)
			expect(await recoverAddress({ hash: c.digest, signature: c.signature })).toBe(c.signer)
		},
	)
})

describe("cosign v1 against an independent encoding", () => {
	// viem's ABI encoders and sha256, so a shared encoding bug in this package and its generator cannot hide.
	it.each(file.cases.map((c, i) => [i, c] as const))("case %i", (_, c) => {
		const packed = encodePacked(
			["bytes32", "uint256", "address", "uint256", "bytes32"],
			[c.hub, n(c.rollupVersion), c.portal, n(c.chainId), c.content],
		)
		expect(hexToBigInt(sha256(packed)) >> 8n).toBe(n(c.messageHash))
		const words = encodeAbiParameters(
			[{ type: "bytes32" }, { type: "address" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "uint256" }],
			[COSIGN_EXIT_V1, c.teeRegistry, c.archiveRoot, c.messageHash, n(c.epoch), (1n << BigInt(c.pathLength)) + n(c.leafIndex)],
		)
		expect(words).toBe(c.preimage)
		expect(sha256(words)).toBe(c.digest)
	})
})

describe("cosign v1 inputs", () => {
	const base = {
		teeRegistry: `0x${"11".repeat(20)}` as Address,
		archiveRoot: `0x${"22".repeat(32)}` as Hex,
		messageHash: `0x${"33".repeat(32)}` as Hex,
		epoch: 7n,
		leafId: 9n,
	}

	it("changes the digest when any bound word changes", () => {
		const d = cosignExitDigestV1(base)
		const variants = [
			{ ...base, teeRegistry: `0x${"12".repeat(20)}` as Address },
			{ ...base, archiveRoot: `0x${"23".repeat(32)}` as Hex },
			{ ...base, messageHash: `0x${"34".repeat(32)}` as Hex },
			{ ...base, epoch: 8n },
			{ ...base, leafId: 10n },
		]
		for (const v of variants) expect(cosignExitDigestV1(v)).not.toBe(d)
	})

	const code = (c: string) => expect.objectContaining({ code: c })

	it("refuses a zero registry or root, a short word and a zero leaf id", () => {
		expect(() => cosignExitDigestV1({ ...base, teeRegistry: `0x${"00".repeat(20)}` })).toThrow(code("InvalidAddress"))
		expect(() => cosignExitDigestV1({ ...base, archiveRoot: `0x${"00".repeat(32)}` })).toThrow(code("ZeroRoot"))
		expect(() => cosignExitDigestV1({ ...base, archiveRoot: "0x22" })).toThrow(code("FieldOutOfRange"))
		expect(() => cosignExitDigestV1({ ...base, leafId: 0n })).toThrow(code("FieldOutOfRange"))
	})

	it("refuses a message the Outbox could not hold", () => {
		const m = { hub: base.archiveRoot, rollupVersion: 1n, portal: base.teeRegistry, chainId: 1n, content: 1n }
		expect(() => l2ToL1MessageHash({ ...m, portal: `0x${"00".repeat(20)}` })).toThrow(code("InvalidAddress"))
		expect(() => l2ToL1MessageHash({ ...m, chainId: 0n })).toThrow(code("FieldOutOfRange"))
		expect(() => l2ToL1MessageHash({ ...m, hub: "0x22" })).toThrow(code("FieldOutOfRange"))
		expect(() => l2ToL1MessageHash({ ...m, content: 1n << 256n })).toThrow(code("FieldOutOfRange"))
	})

	it("bounds the leaf id by the path", () => {
		expect(outboxLeafId(3, 7n)).toBe(15n)
		expect(outboxLeafId(255, (1n << 255n) - 1n)).toBe((1n << 256n) - 1n)
		expect(() => outboxLeafId(3, 8n)).toThrow(code("IndexOutOfRange"))
		expect(() => outboxLeafId(3, -1n)).toThrow(code("IndexOutOfRange"))
		expect(() => outboxLeafId(256, 0n)).toThrow(code("DepthOutOfRange"))
		expect(() => outboxLeafId(1.5, 0n)).toThrow(code("DepthOutOfRange"))
	})
})
