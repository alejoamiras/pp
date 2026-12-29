import {
	MAX_L2_TO_L1_MSGS_PER_TX,
	MAX_NOTE_HASHES_PER_TX,
	MAX_NULLIFIERS_PER_TX,
	MAX_PRIVATE_LOGS_PER_CALL,
	PRIVATE_LOG_CIPHERTEXT_LEN,
} from "@aztec-labs/constants"
import { encodeAbiParameters, type Hex, keccak256, sha256, toHex as viemHex } from "viem"
import { privateKeyToAccount, sign } from "viem/accounts"
import { describe, expect, it } from "vitest"
import { BN254_P, type SpecRangeError, toHex, word } from "../fields"
import { tagWord } from "../tags"
import {
	decodeValidityLogsV1,
	decodeValidityPayloadV1,
	encodeValidityPayloadV1,
	VALIDITY_DA_TAG_V1,
	VALIDITY_DA_TAG_V1_ASCII,
	validityLogsV1,
	validityPayloadHashV1,
	validitySiloedTagV1,
} from "./da"
import { validityLogCountV1 } from "../validity-count"
import { LINK_V1, LINK_V1_ASCII, type LinkCore, linkHashV1, linkPreimageV1 } from "./link"
import {
	publishedValidityV1,
	SPEND_WINDOW,
	VALIDITY_KINDS,
	VALIDITY_V1,
	VALIDITY_V1_ASCII,
	type ValidityKind,
	type ValidityV1,
	validityDigestV1,
	validityExpiredV1,
	validityPreimageV1,
} from "./validity"

const f = (s: string): Hex => toHex(word(BigInt(keccak256(viemHex(s))) % BN254_P))
const fields = (s: string, n: number): Hex[] => Array.from({ length: n }, (_, i) => f(`${s}${i}`))
const TOKEN = f("token")

const core: LinkCore = {
	chainId: 11155111n,
	rollupVersion: 2n ** 32n - 1n,
	teeRegistry: "0x00000000000000000000000000000000000000aa",
	teeL2Recipient: f("recipient"),
	hub: f("hub"),
	token: TOKEN,
	portal: "0xffffffffffffffffffffffffffffffffffffffff",
}

const record = (n: readonly [number, number, number], kind: ValidityKind = "screened"): ValidityV1 => ({
	kind,
	linkHash: linkHashV1(core),
	anchorBlockHash: f("anchor"),
	requiredNullifiers: fields("n", n[0]),
	siloedNoteHashes: fields("h", n[1]),
	exitMessageHashes: fields("e", n[2]),
	signerKey: `0x${"ff".repeat(16)}${"00".repeat(15)}01${"7f".repeat(32)}`,
	registrationLeafIndex: 2n ** 64n - 1n,
	signature: `0x${"ff".repeat(64)}1c`,
})

const refused = (code: string, field?: string) => expect.objectContaining({ code, ...(field ? { field } : {}) })

describe("tags", () => {
	it("are their ASCII read as big-endian words", () => {
		for (const [hex, ascii] of [
			[LINK_V1, LINK_V1_ASCII],
			[VALIDITY_V1, VALIDITY_V1_ASCII],
			[VALIDITY_DA_TAG_V1, VALIDITY_DA_TAG_V1_ASCII],
		] as const)
			expect(BigInt(hex)).toBe(tagWord(ascii))
	})
})

describe("linkHashV1", () => {
	it("is the sha256 of abi.encode of the tag and the seven fields", () => {
		const types = ["bytes32", "uint256", "uint256", "address", "bytes32", "bytes32", "bytes32", "address"].map((type) => ({ type }))
		const abi = encodeAbiParameters(types, [
			LINK_V1,
			core.chainId,
			core.rollupVersion,
			core.teeRegistry,
			core.teeL2Recipient,
			core.hub,
			core.token,
			core.portal,
		])
		expect(toHex(linkPreimageV1(core))).toBe(abi)
		expect(linkHashV1(core)).toBe(sha256(abi))
	})

	it("refuses a zero or out-of-field Aztec address, a zero L1 address and chain id 0", () => {
		expect(() => linkHashV1({ ...core, hub: toHex(word(0n)) })).toThrow(refused("InvalidAddress", "hub"))
		expect(() => linkHashV1({ ...core, token: toHex(word(BN254_P)) })).toThrow(refused("FieldOutOfRange", "token"))
		expect(() => linkHashV1({ ...core, portal: `0x${"00".repeat(20)}` })).toThrow(refused("InvalidAddress", "portal"))
		expect(() => linkHashV1({ ...core, chainId: 0n })).toThrow(refused("FieldOutOfRange", "chainId"))
	})
})

describe("validityDigestV1", () => {
	it("hashes each list as the sha256 of its words, the empty list as sha256 of nothing", () => {
		const r = record([2, 0, 1])
		const list = (xs: readonly Hex[]) => sha256(xs.length ? `0x${xs.map((x) => x.slice(2)).join("")}` : "0x")
		const abi = encodeAbiParameters(
			Array.from({ length: 7 }, () => ({ type: "bytes32" })),
			[
				VALIDITY_V1,
				toHex(word(1n)),
				r.linkHash,
				r.anchorBlockHash,
				list(r.requiredNullifiers),
				list(r.siloedNoteHashes),
				list(r.exitMessageHashes),
			],
		)
		expect(toHex(validityPreimageV1(r))).toBe(abi)
		expect(validityDigestV1(r)).toBe(sha256(abi))
	})

	it("signs the kind as its own word, so the same lists under another kind are another digest", () => {
		expect(VALIDITY_KINDS).toEqual({ screened: 1n, ragequit: 2n, claims: 3n })
		const words = (["screened", "ragequit", "claims"] as const).map((k) => validityPreimageV1(record([1, 0, 0], k)).subarray(32, 64))
		expect(words.map((w) => toHex(w))).toEqual([1n, 2n, 3n].map((k) => toHex(word(k))))
		expect(new Set((["screened", "ragequit", "claims"] as const).map((k) => validityDigestV1(record([1, 0, 0], k)))).size).toBe(3)
		for (const kind of ["exit", ["screened"], { toString: () => "screened" }])
			expect(() => validityDigestV1({ ...record([1, 0, 0]), kind: kind as never }), String(kind)).toThrow(
				refused("FieldOutOfRange", "kind"),
			)
	})

	it("refuses an empty or oversized list and an item outside the field", () => {
		expect(() => validityDigestV1(record([0, 0, 0]))).toThrow(refused("LengthOutOfRange", "requiredNullifiers"))
		expect(() => validityDigestV1(record([1, 65, 0]))).toThrow(refused("LengthOutOfRange", "siloedNoteHashes"))
		expect(() => validityDigestV1(record([1, 0, 9]))).toThrow(refused("LengthOutOfRange", "exitMessageHashes"))
		const r = { ...record([1, 0, 0]), requiredNullifiers: [toHex(word(BN254_P))] }
		expect(() => validityDigestV1(r)).toThrow(refused("FieldOutOfRange", "requiredNullifiers[0]"))
	})
})

/** The logs as a transaction's effect shows them: the token's tag siloed, among other contracts' logs. */
async function effect(r: ValidityV1): Promise<bigint[][]> {
	const tag = await validitySiloedTagV1(TOKEN)
	const logs = (await validityLogsV1(r)).map((l) => [tag, ...l.slice(1)])
	return [[BigInt(VALIDITY_DA_TAG_V1), 1n], ...logs, [tag - 1n, 7n]]
}

describe("validity DA", () => {
	it("round-trips the smallest and the largest S1 within one call's log budget", async () => {
		for (const [n, logs] of [
			[[1, 0, 0], 3],
			[[64, 64, 8], 12],
		] as const) {
			const r = record(n)
			expect(decodeValidityPayloadV1(encodeValidityPayloadV1(r))).toEqual(r)
			const emitted = await validityLogsV1(r)
			expect(emitted).toHaveLength(logs)
			expect(emitted.length).toBeLessThanOrEqual(MAX_PRIVATE_LOGS_PER_CALL)
			expect(emitted.every((l) => l.length <= 16)).toBe(true)
			expect(await decodeValidityLogsV1(await effect(r), TOKEN)).toEqual(r)
		}
	})

	it("counts the logs an S1 publishes from its list sizes alone, at every payload length the lists allow", async () => {
		// One more listed item is one more payload field, so this walks every chunk boundary up to the largest S1.
		for (let total = 1; total <= MAX_NULLIFIERS_PER_TX + MAX_NOTE_HASHES_PER_TX + MAX_L2_TO_L1_MSGS_PER_TX; total++) {
			const nullifiers = Math.min(MAX_NULLIFIERS_PER_TX, total)
			const hashes = Math.min(MAX_NOTE_HASHES_PER_TX, total - nullifiers)
			const counts = { requiredNullifiers: nullifiers, siloedNoteHashes: hashes, exitMessageHashes: total - nullifiers - hashes }
			const logs = (await validityLogsV1(record([nullifiers, hashes, total - nullifiers - hashes]))).length
			expect(validityLogCountV1(counts), String(total)).toBe(logs)
		}
	})

	it("refuses logs under the tag that are not exactly one header and its chunks, and ignores other logs", async () => {
		const logs = await effect(record([20, 3, 1]))
		const tagged = logs.slice(1, -1)
		const [h, c0, c1, c2] = tagged as [bigint[], bigint[], bigint[], bigint[]]
		const header = (i: number, v: bigint) => [h.map((x, j) => (j === i ? v : x)), c0, c1, c2]
		const cases: [string, bigint[][], string][] = [
			["missing", [], "header"],
			["wrong version", header(1, (h[1] as bigint) + 1n), "header"],
			["long header", [[...h, 0n], c0, c1, c2], "header"],
			["no chunks", [h.map((x, j) => (j === 2 || j === 3 ? 0n : x))], "chunkCount"],
			["length off its count", header(3, 15n), "chunkCount"],
			["hash outside the field", [h.map((x, j) => (j === 4 ? BN254_P : x)), c0.slice(0, -1), c1, c2], "payloadHash"],
			["extra", [...tagged, c1], "chunkCount"],
			["second header", [h, h, c0, c1], "chunk[0]"],
			["reordered", [h, c1, c0, c2], "payloadHash"],
			["short", [h, c0, c1.slice(0, -1), c2], "chunk[1]"],
			["long chunk", [h, [...c0, 0n], c1, c2], "chunk[0]"],
			["item outside the field", [h, c0.map((x, j) => (j === 3 ? BN254_P : x)), c1, c2], "chunk[0]"],
			["forged", header(4, 1n), "payloadHash"],
		]
		for (const [what, l, field] of cases)
			await expect(decodeValidityLogsV1(l, TOKEN), what).rejects.toThrow(refused("DaMalformed", field))
		const foreign = [h, c0, [1n, 2n], c1, c2]
		expect(await decodeValidityLogsV1(foreign, TOKEN)).toEqual(record([20, 3, 1]))
	})

	it("refuses a message log under the tag, before or after the header, whose length no header has", async () => {
		// aztec-nr delivers every message as its tag and one ciphertext of PRIVATE_LOG_CIPHERTEXT_LEN fields. A full chunk
		// has that length too, so only the header's length and the exact log count keep a message log out of an S1.
		const message = 1 + PRIVATE_LOG_CIPHERTEXT_LEN
		const [h, ...chunks] = (await effect(record([20, 3, 1]))).slice(1, -1) as [bigint[], ...bigint[][]]
		expect(h.length).not.toBe(message)
		expect([h.length, chunks[0]?.length]).toEqual([5, message])
		const delivered = [h[0] as bigint, ...fields("m", message - 1).map(BigInt)]
		await expect(decodeValidityLogsV1([delivered, h, ...chunks], TOKEN)).rejects.toThrow(refused("DaMalformed", "header"))
		await expect(decodeValidityLogsV1([h, delivered, ...chunks], TOKEN)).rejects.toThrow(refused("DaMalformed", "chunkCount"))
		// The header's own words at a message log's length: only the length check refuses it.
		const padded = [...h, ...Array<bigint>(message - h.length).fill(0n)]
		await expect(decodeValidityLogsV1([padded, ...chunks], TOKEN)).rejects.toThrow(refused("DaMalformed", "header"))
	})

	it("refuses a payload that no record encodes to", () => {
		const p = encodeValidityPayloadV1(record([1, 0, 0]))
		const swap = (i: number, v: bigint) => p.map((x, j) => (j === i ? v : x))
		for (const [bad, field] of [
			[swap(0, 2n ** 128n), "linkHash"],
			[swap(2, BN254_P), "anchorBlockHash"],
			[swap(3, 0n), "kind"],
			[swap(3, 4n), "kind"],
			[swap(4, 2n ** 128n), "signerKey"],
			[swap(7, 2n ** 128n), "signerKey"],
			[[...p.slice(0, 4), 0n, 0n, 0n, 0n, ...p.slice(8)], "signerKey"],
			[swap(8, 2n ** 64n), "registrationLeafIndex"],
			[swap(9, 2n ** 128n), "r"],
			[swap(12, 2n ** 128n), "s"],
			[swap(13, 256n), "v"],
			[swap(14, 0n), "requiredNullifiers"],
			[swap(14, 65n), "requiredNullifiers"],
			[swap(15, BN254_P), "requiredNullifiers"],
			[swap(16, 65n), "siloedNoteHashes"],
			[swap(17, 9n), "exitMessageHashes"],
			[p.slice(0, 16), "payload"],
			[[...p, 0n], "payload"],
		] as const)
			expect(() => decodeValidityPayloadV1(bad), field).toThrow(refused("DaMalformed", field))
	})

	it("refuses a payload in the earlier layout, whose fourth field held the signer's address", () => {
		const r = record([2, 1, 1])
		const now = encodeValidityPayloadV1(r)
		const address = BigInt(keccak256(r.signerKey).slice(-40).padStart(40, "0").replace(/^/, "0x"))
		const earlier = [...now.slice(0, 3), address, now[8]!, ...now.slice(9)]
		expect(() => decodeValidityPayloadV1(earlier)).toThrow(refused("DaMalformed", "kind"))
	})

	it("refuses an unencodable record and an out-of-field hash input without echoing the value", async () => {
		const sig = `0x${"ab".repeat(64)}` as const
		const err = (() => {
			try {
				encodeValidityPayloadV1({ ...record([1, 0, 0]), signature: sig })
			} catch (e) {
				return e as SpecRangeError
			}
		})()
		expect(err).toEqual(refused("InvalidSignature", "signature"))
		expect(err?.value).toBeUndefined()
		expect(err?.message).not.toContain("abab")
		expect(() => encodeValidityPayloadV1({ ...record([1, 0, 0]), registrationLeafIndex: 2n ** 64n })).toThrow(
			refused("IndexOutOfRange", "registrationLeafIndex"),
		)
		for (const signerKey of [`0x${"11".repeat(63)}`, `0x${"00".repeat(64)}`] as const)
			expect(() => encodeValidityPayloadV1({ ...record([1, 0, 0]), signerKey })).toThrow(refused("InvalidKey", "signerKey"))
		const hashErr = await validityPayloadHashV1([1n, BN254_P]).catch((e: SpecRangeError) => e)
		expect(hashErr).toEqual(refused("FieldOutOfRange", "payload[1]"))
		expect((hashErr as SpecRangeError).value).toBeUndefined()
	})
})

describe("validityExpiredV1", () => {
	const ANCHOR = 1_700_000_000n
	it("expires a screened S1 past anchor + SPEND_WINDOW, as the protocol's inclusive bound, and no other kind", () => {
		expect(SPEND_WINDOW).toBe(600n)
		expect(validityExpiredV1("screened", ANCHOR, ANCHOR + SPEND_WINDOW)).toBe(false)
		expect(validityExpiredV1("screened", ANCHOR, ANCHOR + SPEND_WINDOW + 1n)).toBe(true)
		for (const kind of ["ragequit", "claims"] as const) expect(validityExpiredV1(kind, ANCHOR, ANCHOR + 10n ** 9n), kind).toBe(false)
	})
})

describe("publishedValidityV1", () => {
	const account = privateKeyToAccount(`0x${"42".repeat(32)}`)
	const signed = async (kind: ValidityKind) => {
		const { signerKey: _, registrationLeafIndex: __, signature: ___, ...body } = record([2, 1, 1], kind)
		return {
			...body,
			signer: account.address,
			signature: await sign({ hash: validityDigestV1(body), privateKey: `0x${"42".repeat(32)}`, to: "hex" }),
		}
	}

	it("puts the key that signed the body in the record, with the registration index", async () => {
		const s = await signed("ragequit")
		const r = publishedValidityV1(s, 9n)
		expect(r.signerKey).toBe(`0x${account.publicKey.slice(4)}`)
		expect(r).toEqual({ ...s, signer: undefined, signerKey: r.signerKey, registrationLeafIndex: 9n } as unknown as ValidityV1)
		expect(Object.keys(r)).not.toContain("signer")
		expect(decodeValidityPayloadV1(encodeValidityPayloadV1(r))).toEqual(r)
	})

	it("refuses a signature in a form readers refuse, whose key is not the named signer's, or that signs another body", async () => {
		const s = await signed("screened")
		const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
		const sig = s.signature
		const malleated =
			`${sig.slice(0, 66)}${(N - BigInt(`0x${sig.slice(66, 130)}`)).toString(16).padStart(64, "0")}${sig.endsWith("1b") ? "1c" : "1b"}` as Hex
		for (const bad of [
			{ ...s, signer: "0x1234567890abcdef1234567890abcdef12345678" as const },
			{ ...s, kind: "claims" as const },
			{ ...s, signature: malleated },
			{ ...s, signature: `${sig.slice(0, 130)}0${Number.parseInt(sig.slice(130), 16) - 27}` as Hex },
		])
			expect(() => publishedValidityV1(bad, 9n)).toThrow(refused("InvalidSignature", "signature"))
	})

	it("refuses an index the payload cannot carry, and names a malformed body's own field rather than the signature", async () => {
		const s = await signed("screened")
		for (const index of [-1n, 2n ** 64n])
			expect(() => publishedValidityV1(s, index), String(index)).toThrow(refused("IndexOutOfRange", "registrationLeafIndex"))
		expect(() => publishedValidityV1({ ...s, kind: "exit" as never }, 9n)).toThrow(refused("FieldOutOfRange", "kind"))
		expect(() => publishedValidityV1({ ...s, requiredNullifiers: [] }, 9n)).toThrow(refused("LengthOutOfRange", "requiredNullifiers"))
	})
})
