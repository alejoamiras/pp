import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { type Address, encodeAbiParameters, encodePacked, type Hex, hexToBigInt, parseSignature, recoverAddress, sha256 } from "viem"
import { describe, expect, it } from "vitest"
import {
	COSIGN_EXIT_V2,
	COSIGN_EXIT_V2_ASCII,
	type CosignExitV2,
	cosignExitDigestV2,
	cosignExitPreimageV2,
	exitIdOf,
	l2ToL1MessageHash,
	MAX_L2_TO_L1_MSGS_PER_TX,
} from "./cosign"
import { exitContentV1, ragequitContentV1 } from "./encode"
import { SpecRangeError, toHex } from "./fields"
import { tagWord } from "./tags"

/** Written by hand, so a generator that drops a row together with its count still fails. */
const COUNTS = { exitIds: 20, cases: 14, rejections: 7 }
const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n

type ExitIdRow = { l2TxHash: Hex; indexInTx: number; exitId: Hex }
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
		| "l2TxHash"
		| "exitId"
		| "preimage"
		| "digest"
		| "signature",
		Hex
	> & { kind: "exit" | "ragequit"; indexInTx: number }
type Rejection = { fn: "exitIdOf" | "cosignExitDigestV2"; input: Record<string, unknown>; error: string }
type Vectors = {
	tag: { ascii: string; value: Hex }
	exitIds: ExitIdRow[]
	cases: Case[]
	rejections: Rejection[]
	counts: Record<keyof typeof COUNTS, number>
}

const PATH = process.env.BRIDGE_SPEC_COSIGN_VECTORS ?? fileURLToPath(new URL("../vectors/cosign-v2.json", import.meta.url))
const V = JSON.parse(readFileSync(PATH, "utf8")) as Vectors
const n = (h: Hex) => hexToBigInt(h)

const REJECT: Record<Rejection["fn"], (input: Record<string, unknown>) => unknown> = {
	exitIdOf: (i) => exitIdOf(i.l2TxHash as Hex, i.indexInTx as number),
	cosignExitDigestV2: (i) => cosignExitDigestV2(i as CosignExitV2),
}

function codeOf(f: () => unknown): string {
	try {
		f()
	} catch (e) {
		return e instanceof SpecRangeError ? e.code : `unexpected ${String(e)}`
	}
	return "no rejection"
}

/** viem's ABI encoder and sha256, so a shared encoding bug in this package and its generator cannot hide. */
function independent(c: Case): { exitId: Hex; messageHash: bigint; preimage: Hex } {
	const packed = encodePacked(
		["bytes32", "uint256", "address", "uint256", "bytes32"],
		[c.hub, n(c.rollupVersion), c.portal, n(c.chainId), c.content],
	)
	const exitId = sha256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [c.l2TxHash, BigInt(c.indexInTx)]))
	const preimage = encodeAbiParameters(
		[{ type: "bytes32" }, { type: "address" }, { type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }],
		[COSIGN_EXIT_V2, c.teeRegistry, c.archiveRoot, c.messageHash, exitId],
	)
	return { exitId, messageHash: hexToBigInt(sha256(packed)) >> 8n, preimage }
}

async function checkCase(c: Case, at: string): Promise<void> {
	const content =
		c.kind === "exit"
			? exitContentV1({ payee: c.payee, amount: n(c.amount) })
			: ragequitContentV1({ payee: c.payee, amount: n(c.amount), label: n(c.label) })
	expect(content, `${at} content`).toBe(n(c.content))
	const messageHash = l2ToL1MessageHash({
		hub: c.hub,
		rollupVersion: n(c.rollupVersion),
		portal: c.portal,
		chainId: n(c.chainId),
		content,
	})
	expect(messageHash, `${at} messageHash`).toBe(c.messageHash)
	expect(exitIdOf(c.l2TxHash, c.indexInTx), `${at} exitId`).toBe(c.exitId)
	const input = { teeRegistry: c.teeRegistry, archiveRoot: c.archiveRoot, messageHash, exitId: c.exitId }
	expect(toHex(cosignExitPreimageV2(input)), `${at} preimage`).toBe(c.preimage)
	expect(cosignExitDigestV2(input), `${at} digest`).toBe(c.digest)
	const other = independent(c)
	expect(other, `${at} independent encoding`).toEqual({ exitId: c.exitId, messageHash: n(c.messageHash), preimage: c.preimage })
	expect(sha256(other.preimage), `${at} independent digest`).toBe(c.digest)
	const sig = parseSignature(c.signature)
	expect(hexToBigInt(sig.s) <= SECP256K1_HALF_N, `${at} low s`).toBe(true)
	expect(sig.v === 27n || sig.v === 28n, `${at} v`).toBe(true)
	expect(await recoverAddress({ hash: c.digest, signature: c.signature }), `${at} signer`).toBe(c.signer)
}

// One test per section, each naming the row it checks, so a flipped row fails its own section alone.
describe(`cosign v2 vectors (${PATH.endsWith("vectors/cosign-v2.json") ? "committed" : "override"})`, () => {
	it("counts", () => {
		expect(V.tag).toEqual({ ascii: COSIGN_EXIT_V2_ASCII, value: COSIGN_EXIT_V2 })
		expect(tagWord(COSIGN_EXIT_V2_ASCII)).toBe(n(COSIGN_EXIT_V2))
		for (const [section, count] of Object.entries(COUNTS)) {
			expect(V.counts[section as keyof typeof COUNTS], `${section} count`).toBe(count)
			expect(V[section as keyof typeof COUNTS], `${section} length`).toHaveLength(count)
		}
	})

	it("exitIds", () => {
		for (const [i, r] of V.exitIds.entries()) {
			const at = `exitIds[${i}]`
			expect(exitIdOf(r.l2TxHash, r.indexInTx), at).toBe(r.exitId)
			expect(sha256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [r.l2TxHash, BigInt(r.indexInTx)])), at).toBe(
				r.exitId,
			)
		}
		const indices = new Set(V.exitIds.map((r) => r.indexInTx))
		for (let i = 0; i < MAX_L2_TO_L1_MSGS_PER_TX; i++) expect(indices.has(i), `index ${i} covered`).toBe(true)
	})

	it("cases", async () => {
		for (const [i, c] of V.cases.entries()) await checkCase(c, `cases[${i}]`)
	})

	it("rejections", () => {
		for (const [i, r] of V.rejections.entries())
			expect(
				codeOf(() => REJECT[r.fn](r.input)),
				`rejections[${i}] ${r.fn}`,
			).toBe(r.error)
	})
})

describe("cosign v2 inputs", () => {
	const base: CosignExitV2 = {
		teeRegistry: `0x${"11".repeat(20)}`,
		archiveRoot: `0x${"22".repeat(32)}`,
		messageHash: `0x${"33".repeat(32)}`,
		exitId: `0x${"44".repeat(32)}`,
	}

	it("changes the digest when any bound word changes", () => {
		const d = cosignExitDigestV2(base)
		const variants: CosignExitV2[] = [
			{ ...base, teeRegistry: `0x${"12".repeat(20)}` },
			{ ...base, archiveRoot: `0x${"23".repeat(32)}` },
			{ ...base, messageHash: `0x${"34".repeat(32)}` },
			{ ...base, exitId: `0x${"45".repeat(32)}` },
		]
		for (const v of variants) expect(cosignExitDigestV2(v)).not.toBe(d)
	})

	it("gives each message of a tx, and each tx, its own exit id", () => {
		const tx = `0x${"01".repeat(32)}` as Hex
		const ids = Array.from({ length: MAX_L2_TO_L1_MSGS_PER_TX }, (_, i) => exitIdOf(tx, i))
		expect(new Set([...ids, exitIdOf(`0x${"02".repeat(32)}`, 0)]).size).toBe(MAX_L2_TO_L1_MSGS_PER_TX + 1)
		expect(() => exitIdOf(tx, 1.5)).toThrow(expect.objectContaining({ code: "IndexOutOfRange" }))
	})

	it("refuses a message the Outbox could not hold", () => {
		const code = (c: string) => expect.objectContaining({ code: c })
		const m = { hub: base.archiveRoot, rollupVersion: 1n, portal: base.teeRegistry, chainId: 1n, content: 1n }
		expect(() => l2ToL1MessageHash({ ...m, portal: `0x${"00".repeat(20)}` })).toThrow(code("InvalidAddress"))
		expect(() => l2ToL1MessageHash({ ...m, chainId: 0n })).toThrow(code("FieldOutOfRange"))
		expect(() => l2ToL1MessageHash({ ...m, hub: "0x22" })).toThrow(code("FieldOutOfRange"))
		expect(() => l2ToL1MessageHash({ ...m, content: 1n << 256n })).toThrow(code("FieldOutOfRange"))
	})
})
