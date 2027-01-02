import { createHash } from "node:crypto"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { aspLeaf, BN254_P, buildLeanImt, circomPoseidon2, type LabelPath, registryPath, registryRoot } from "@pp/bridge-spec"
import { type AspRecordBindingV2, type AspRecordV2, aspRecordDigestV2, MAX_OBSERVATION_LAG } from "@pp/bridge-spec/aztec/asp-record"
import { describe, expect, it } from "vitest"
import { SYNTHETIC_CORE as CORE, seededSigner } from "../fixtures/synthetic"
import { type AspTrust, checkAspLiveness } from "./asp"
import { publicInput } from "./constrained"
import type { AspMembership, ValidityRequestV1 } from "./policy-signer"
import { ASP_REFUSALS, ValidityRefusedError } from "./refusals"

type Trust = Parameters<typeof checkAspLiveness>[1]
type Hex = `0x${string}`
type Asp = NonNullable<ValidityRequestV1["asp"]>

const ASP_KEY = seededSigner("pp.fixture.asp.signer.v1")
const OTHER_KEY = seededSigner("pp.fixture.asp.other.v1")
const REGISTRY: Hex = `0x${"0a".repeat(31)}01`
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const WINDOW = 600n
const ROOT_TIME = 1_800_000_000n
const SIGNED_AT = ROOT_TIME + 60n
const ANCHOR_TIME = SIGNED_AT + 120n

// The pool list grew by label 5 since the prior record, which the new list still holds whole.
const pool = buildLeanImt([1n, 2n, 3n, 4n, 5n].map(aspLeaf))
const priorPool = buildLeanImt([1n, 2n, 3n, 4n].map(aspLeaf))
const ROOT = registryRoot(pool.root)
const PRIOR = registryRoot(priorPool.root)
const RECORD: AspRecordV2 = {
	sequence: 7n,
	poolRoot: pool.root,
	l1Block: 100n,
	rootTime: ROOT_TIME,
	root: ROOT,
	priorRoot: PRIOR,
}
const BINDING: AspRecordBindingV2 = { chainId: CORE.chainId, rollupVersion: CORE.rollupVersion, registry: REGISTRY }

const member = (label: bigint, path: LabelPath): AspMembership => ({
	label: new Fr(label),
	path: { index: path.index, depth: path.depth, siblings: path.siblings.map((s) => new Fr(s)) },
})
/** A pool label's path in `ROOT`'s tree and in the prior's. */
const inPool = (label: bigint) => member(label, registryPath(pool.path(Number(label) - 1)))
const inPrior = (label: bigint) => member(label, registryPath(priorPool.path(Number(label) - 1)))
/** Label 1 as the right child at the top level, beside the pool root: where `ROOT` holds 0. */
const rightOfPool = () => {
	const siblings = Array<bigint>(19).fill(0n)
	siblings[0] = pool.root
	return member(1n, { index: 1, depth: 1, siblings })
}

type Signed = { record?: Partial<AspRecordV2>; signedAt?: bigint; binding?: Partial<AspRecordBindingV2>; key?: typeof ASP_KEY }
function signed(s: Signed = {}): Asp["liveness"] {
	const record = { ...RECORD, ...s.record }
	const signedAt = s.signedAt ?? SIGNED_AT
	const digest = aspRecordDigestV2({ ...BINDING, ...s.binding }, record, signedAt)
	return { record, signedAt, signature: (s.key ?? ASP_KEY).sign(digest) }
}

/**
 * The record signed as the earlier, version 1 layout lays it out: its own tag, and a birth root (0) between the pool
 * root and the block. A key that signed that layout signed nothing this policy reads.
 */
function signedV1(): Asp["liveness"] {
	const words = [
		BigInt(`0x${Buffer.from("pp.bridge.asp.record.v1").toString("hex")}`),
		BINDING.chainId,
		BINDING.rollupVersion,
		BigInt(BINDING.registry),
		RECORD.sequence,
		RECORD.poolRoot,
		0n,
		RECORD.l1Block,
		RECORD.rootTime,
		RECORD.root,
		RECORD.priorRoot,
		SIGNED_AT,
	]
	const preimage = Buffer.concat(words.map((w) => Buffer.from(w.toString(16).padStart(64, "0"), "hex")))
	const digest = `0x${createHash("sha256").update(preimage).digest("hex")}` as Hex
	return { record: RECORD, signedAt: SIGNED_AT, signature: ASP_KEY.sign(digest) }
}

const trust = (t: Partial<AspTrust> = {}): Trust => ({
	signer: publicInput(t.signer ?? ASP_KEY.address, "the registry's preimage"),
	windowSec: publicInput(t.windowSec ?? WINDOW, "the registry's preimage"),
	binding: publicInput(t.binding ?? BINDING, "core and the registry's preimage"),
	anchorTime: publicInput(t.anchorTime ?? ANCHOR_TIME, "the anchor header"),
})

const refusal = (asp: Asp | undefined, t: Trust = trust()): string | undefined => {
	try {
		checkAspLiveness(asp, t)
		return undefined
	} catch (e) {
		if (e instanceof ValidityRefusedError) return e.code
		throw e
	}
}

/** The same signature with `s` replaced by `n − s` and `v` flipped: it recovers the same key. */
function highS(sig: Hex): Hex {
	const s = BigInt(`0x${sig.slice(66, 130)}`)
	const v = sig.slice(130) === "1b" ? "1c" : "1b"
	return `${sig.slice(0, 66)}${(SECP256K1_N - s).toString(16).padStart(64, "0")}${v}` as Hex
}

describe("checkAspLiveness: a record its ASP key signed within the window, and labels proven against one of its roots", () => {
	it("returns the root the members proved and their labels, for the record's root and for a live prior", () => {
		const live = checkAspLiveness({ liveness: signed(), members: [inPool(2n), inPool(3n), inPool(5n)] }, trust())
		expect([live.root, [...live.labels]]).toEqual([ROOT, [2n, 3n, 5n]])
		const prior = checkAspLiveness({ liveness: signed(), members: [inPrior(2n), inPrior(4n)] }, trust())
		expect(prior.root).toBe(PRIOR)
	})

	it("takes the time bounds' end points: signed at the anchor, a full window before it, a full lag after the read", () => {
		const members = [inPool(1n)]
		expect(refusal({ liveness: signed({ signedAt: ANCHOR_TIME }), members })).toBeUndefined()
		const early = ANCHOR_TIME - WINDOW
		expect(refusal({ liveness: signed({ signedAt: early, record: { rootTime: early } }), members })).toBeUndefined()
		const lagged = signed({ signedAt: ANCHOR_TIME, record: { rootTime: ANCHOR_TIME - MAX_OBSERVATION_LAG } })
		expect(refusal({ liveness: lagged, members })).toBeUndefined()
		// The window's own ends, 1 and 2^32 − 1.
		const last = signed({ signedAt: ANCHOR_TIME - 1n })
		expect(refusal({ liveness: last, members }, trust({ windowSec: 1n }))).toBeUndefined()
		expect(refusal({ liveness: signed(), members }, trust({ windowSec: (1n << 32n) - 1n }))).toBeUndefined()
	})

	it("takes the trusted signer's address in any letter case", () => {
		const mixed = `0x${[...ASP_KEY.address.slice(2)].map((c, i) => (i % 2 ? c.toUpperCase() : c.toLowerCase())).join("")}` as Hex
		expect(mixed).not.toBe(ASP_KEY.address.toLowerCase())
		expect(refusal({ liveness: signed(), members: [inPool(1n)] }, trust({ signer: mixed }))).toBeUndefined()
	})

	it("refuses each failing check with its own code", () => {
		const one = [inPool(1n)]
		const sig = signed().signature
		const cases: [string, Asp | undefined, Trust | undefined, string][] = [
			["no ASP part", undefined, undefined, "S1_ASP_MISSING"],
			["a zero window", { liveness: signed(), members: one }, trust({ windowSec: 0n }), "S1_ASP_WINDOW"],
			["a window past u32", { liveness: signed(), members: one }, trust({ windowSec: 1n << 32n }), "S1_ASP_WINDOW"],
			[
				"a root that is not the pool's registry root",
				{ liveness: signed({ record: { root: PRIOR } }), members: one },
				undefined,
				"S1_ASP_RECORD",
			],
			[
				"a root over the pool root and a nonzero sibling",
				{ liveness: signed({ record: { root: circomPoseidon2(pool.root, 1n) } }), members: one },
				undefined,
				"S1_ASP_RECORD",
			],
			[
				"a zero window, over a zero root too",
				{ liveness: { ...signed(), record: { ...RECORD, root: 0n } }, members: one },
				trust({ windowSec: 0n }),
				"S1_ASP_WINDOW",
			],
			["a zero root", { liveness: { ...signed(), record: { ...RECORD, root: 0n } }, members: one }, undefined, "S1_ASP_RECORD"],
			[
				"a pool root at p",
				{ liveness: { ...signed(), record: { ...RECORD, poolRoot: BN254_P } }, members: one },
				undefined,
				"S1_ASP_RECORD",
			],
			["another key", { liveness: signed({ key: OTHER_KEY }), members: one }, undefined, "S1_ASP_SIGNATURE"],
			["the same record signed as version 1 lays it out", { liveness: signedV1(), members: one }, undefined, "S1_ASP_SIGNATURE"],
			[
				"another key, signed after the anchor too",
				{ liveness: signed({ key: OTHER_KEY, signedAt: ANCHOR_TIME + 1n }), members: one },
				undefined,
				"S1_ASP_SIGNATURE",
			],
			[
				"another registry",
				{ liveness: signed({ binding: { registry: `0x${"0b".repeat(32)}` } }), members: one },
				undefined,
				"S1_ASP_SIGNATURE",
			],
			[
				"another chain",
				{ liveness: signed({ binding: { chainId: BINDING.chainId + 1n } }), members: one },
				undefined,
				"S1_ASP_SIGNATURE",
			],
			[
				"another rollup version",
				{ liveness: signed({ binding: { rollupVersion: BINDING.rollupVersion + 1n } }), members: one },
				undefined,
				"S1_ASP_SIGNATURE",
			],
			[
				"a signing time it did not sign",
				{ liveness: { ...signed(), signedAt: SIGNED_AT + 1n }, members: one },
				undefined,
				"S1_ASP_SIGNATURE",
			],
			["the high-s twin", { liveness: { ...signed(), signature: highS(sig) }, members: one }, undefined, "S1_ASP_SIGNATURE"],
			[
				"the 0/1 parity form",
				{ liveness: { ...signed(), signature: `${sig.slice(0, 130)}00` as Hex }, members: one },
				undefined,
				"S1_ASP_SIGNATURE",
			],
			["signed after the anchor", { liveness: signed({ signedAt: ANCHOR_TIME + 1n }), members: one }, undefined, "S1_ASP_STALE"],
			[
				"signed after the anchor, over a read after its signing too",
				{ liveness: signed({ signedAt: ANCHOR_TIME + 1n, record: { rootTime: ANCHOR_TIME + 2n } }), members: one },
				undefined,
				"S1_ASP_STALE",
			],
			[
				"signed a window and a second before it",
				{ liveness: signed({ signedAt: ANCHOR_TIME - WINDOW - 1n }), members: one },
				undefined,
				"S1_ASP_STALE",
			],
			[
				"a read after its signing",
				{ liveness: signed({ record: { rootTime: SIGNED_AT + 1n } }), members: one },
				undefined,
				"S1_ASP_OBSERVATION",
			],
			[
				"a read past the lag",
				{ liveness: signed({ record: { rootTime: SIGNED_AT - MAX_OBSERVATION_LAG - 1n } }), members: one },
				undefined,
				"S1_ASP_OBSERVATION",
			],
			["no member", { liveness: signed(), members: [] }, undefined, "S1_ASP_NO_MEMBER"],
			["a zero label", { liveness: signed(), members: [{ ...inPool(1n), label: Fr.ZERO }] }, undefined, "S1_ASP_LABEL"],
			[
				"a zero label after a proven one",
				{ liveness: signed(), members: [inPool(1n), { ...inPool(2n), label: Fr.ZERO }] },
				undefined,
				"S1_ASP_LABEL",
			],
			[
				"a depth-0 path after a proven one",
				{
					liveness: signed(),
					members: [inPool(1n), { ...inPool(2n), path: { index: 0, depth: 0, siblings: Array(19).fill(Fr.ZERO) } }],
				},
				undefined,
				"S1_ASP_PATH",
			],
			[
				"a short path after a proven one",
				{
					liveness: signed(),
					members: [inPool(1n), { ...inPool(2n), path: { ...inPool(2n).path, siblings: inPool(2n).path.siblings.slice(0, -1) } }],
				},
				undefined,
				"S1_ASP_PATH",
			],
			[
				"a depth-0 path, well formed",
				{ liveness: signed(), members: [{ ...inPool(1n), path: { index: 0, depth: 0, siblings: Array(19).fill(Fr.ZERO) } }] },
				undefined,
				"S1_ASP_PATH",
			],
			[
				"a path shorter than the circuit's",
				{
					liveness: signed(),
					members: [{ ...inPool(1n), path: { ...inPool(1n).path, siblings: inPool(1n).path.siblings.slice(0, -1) } }],
				},
				undefined,
				"S1_ASP_PATH",
			],
			[
				"a label in neither tree",
				{ liveness: signed(), members: [{ ...inPool(1n), label: new Fr(9n) }] },
				undefined,
				"S1_ASP_NOT_MEMBER",
			],
			[
				"a label placed right of the pool root, where the registry root holds 0",
				{ liveness: signed(), members: [rightOfPool()] },
				undefined,
				"S1_ASP_NOT_MEMBER",
			],
			[
				"a retired prior",
				{ liveness: signed({ record: { priorRoot: 0n } }), members: [inPrior(2n)] },
				undefined,
				"S1_ASP_NOT_MEMBER",
			],
			["a pair across the two roots", { liveness: signed(), members: [inPool(5n), inPrior(2n)] }, undefined, "S1_ASP_NOT_MEMBER"],
			[
				"a pair across the two roots, prior first",
				{ liveness: signed(), members: [inPrior(2n), inPool(5n)] },
				undefined,
				"S1_ASP_NOT_MEMBER",
			],
		]
		for (const [why, asp, t, code] of cases) expect(refusal(asp, t), why).toBe(code)
		expect(new Set(cases.map(([, , , code]) => code))).toEqual(new Set(ASP_REFUSALS))
	})
})
