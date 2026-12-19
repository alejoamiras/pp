import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { encodeAbiParameters, type Hex, recoverAddress, sha256 } from "viem"
import { describe, expect, it } from "vitest"
import { SpecRangeError, toHex } from "../fields"
import { tagWord } from "../tags"
import {
	ASP_RECORD_V1,
	ASP_RECORD_V1_ASCII,
	type AspRecordBindingV1,
	type AspRecordV1,
	aspRecordDigestV1,
	aspRecordPreimageV1,
} from "./asp-record"

/** Written by hand, so a generator that drops a row together with its count still fails. */
const COUNTS = { cases: 6, rejections: 15 }

type Words = Record<keyof AspRecordV1 | "chainId" | "rollupVersion" | "signedAt", string>
type Case = Words & { registry: Hex; preimage: Hex; digest: Hex; signer: Hex; signature: Hex }
type Rejection = { why: string; field: string; code: string; input: Words & { registry: Hex } }
const vectors = JSON.parse(readFileSync(fileURLToPath(new URL("../../vectors/asp-record-v1.json", import.meta.url)), "utf8")) as {
	tag: Hex
	ascii: string
	cases: Case[]
	rejections: Rejection[]
}

const parse = (w: Words & { registry: Hex }) => ({
	binding: { chainId: BigInt(w.chainId), rollupVersion: BigInt(w.rollupVersion), registry: w.registry } satisfies AspRecordBindingV1,
	record: {
		sequence: BigInt(w.sequence),
		poolRoot: BigInt(w.poolRoot),
		birthRoot: BigInt(w.birthRoot),
		l1Block: BigInt(w.l1Block),
		rootTime: BigInt(w.rootTime),
		root: BigInt(w.root),
		priorRoot: BigInt(w.priorRoot),
	} satisfies AspRecordV1,
	signedAt: BigInt(w.signedAt),
})

/** The same words through viem's ABI encoder: a second encoder, so the field order is not checked against itself. */
const abiPreimage = (c: ReturnType<typeof parse>): Hex =>
	encodeAbiParameters(
		Array.from({ length: 12 }, () => ({ type: "uint256" })),
		[
			BigInt(ASP_RECORD_V1),
			c.binding.chainId,
			c.binding.rollupVersion,
			BigInt(c.binding.registry),
			c.record.sequence,
			c.record.poolRoot,
			c.record.birthRoot,
			c.record.l1Block,
			c.record.rootTime,
			c.record.root,
			c.record.priorRoot,
			c.signedAt,
		],
	)

describe("ASP record v1 digest", () => {
	it("pins the tag as its ASCII string's big-endian word", () => {
		expect(BigInt(ASP_RECORD_V1)).toBe(tagWord(ASP_RECORD_V1_ASCII))
		expect([vectors.tag, vectors.ascii]).toEqual([ASP_RECORD_V1, ASP_RECORD_V1_ASCII])
	})

	it("each case's preimage is the ABI encoding of its twelve words, and its signature recovers its signer", async () => {
		expect(vectors.cases).toHaveLength(COUNTS.cases)
		for (const c of vectors.cases) {
			const parsed = parse(c)
			const preimage = toHex(aspRecordPreimageV1(parsed.binding, parsed.record, parsed.signedAt))
			expect(preimage).toBe(abiPreimage(parsed))
			expect(preimage).toBe(c.preimage)
			expect(aspRecordDigestV1(parsed.binding, parsed.record, parsed.signedAt)).toBe(sha256(c.preimage))
			expect(sha256(c.preimage)).toBe(c.digest)
			expect((await recoverAddress({ hash: c.digest, signature: c.signature })).toLowerCase()).toBe(c.signer)
		}
	})

	it("each rejection throws its code for its field", () => {
		expect(vectors.rejections).toHaveLength(COUNTS.rejections)
		for (const r of vectors.rejections) {
			const p = parse(r.input)
			let thrown: unknown
			try {
				aspRecordPreimageV1(p.binding, p.record, p.signedAt)
			} catch (e) {
				thrown = e
			}
			expect(thrown, r.why).toBeInstanceOf(SpecRangeError)
			expect([(thrown as SpecRangeError).code, (thrown as SpecRangeError).field], r.why).toEqual([r.code, r.field])
		}
	})

	it("the rejections cover every word but the tag: chain id from 1, the registry and the roots, the u64 words", () => {
		const keys: (keyof Words | "registry")[] = [
			"chainId",
			"rollupVersion",
			"registry",
			"sequence",
			"poolRoot",
			"birthRoot",
			"l1Block",
			"rootTime",
			"root",
			"priorRoot",
			"signedAt",
		]
		expect(new Set(vectors.rejections.map((r) => r.field))).toEqual(new Set(keys))
	})
})
