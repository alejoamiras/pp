import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { aspLeaf, BN254_P, buildLeanImt, combineRoots, type LabelPath } from "@pp/bridge-spec"
import {
	type AspRecordBindingV1,
	type AspRecordV1,
	aspRecordDigestV1,
	MAX_OBSERVATION_LAG,
	type SignedAspRecordV1,
} from "@pp/bridge-spec/aztec/asp-record"
import { MAX_LEAVES, pathFor } from "@pp/label-paths"
import { claimsWorld, withEveryPart } from "@pp/tee-policy/fixtures/claims-world"
import { SYNTHETIC_CORE as CORE, seededSigner } from "@pp/tee-policy/fixtures/synthetic"
import { describe, expect, it } from "vitest"
// The enclave's own check, reached by path: tee-policy exports no `./asp`, and adding one would change the enclave image.
import { checkAspLiveness } from "../../../../tee-policy/src/asp"
import { publicInput } from "../../../../tee-policy/src/constrained"
import { ValidityRefusedError } from "../../../../tee-policy/src/refusals"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "../../artifacts"
import { type AspRecordTrust, parseSignedAspLists, type SignedAspLists, serializeSignedAspLists, verifiedAspRecord } from "./asp-record"
import { ValidityRequestError } from "./errors"

type Hex = `0x${string}`

const ASP_KEY = seededSigner("pp.fixture.asp.signer.v1")
const OTHER_KEY = seededSigner("pp.fixture.asp.other.v1")
const REGISTRY: Hex = `0x${"0a".repeat(31)}01`
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const WINDOW = 600n
const MARGIN = 60n
const ROOT_TIME = 1_800_000_000n
const SIGNED_AT = ROOT_TIME + 60n
const ANCHOR_TIME = SIGNED_AT + 120n

const ascending = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0)
const POOL = [1n, 2n, 3n, 4n, 5n].map(aspLeaf)
const BIRTH = [11n, 12n].map(aspLeaf).sort(ascending)
const POOL_ROOT = buildLeanImt(POOL).root
const BIRTH_ROOT = buildLeanImt(BIRTH).root
const RECORD: AspRecordV1 = {
	sequence: 7n,
	poolRoot: POOL_ROOT,
	birthRoot: BIRTH_ROOT,
	l1Block: 100n,
	rootTime: ROOT_TIME,
	root: combineRoots(POOL_ROOT, BIRTH_ROOT),
	priorRoot: 0n,
}
const BINDING: AspRecordBindingV1 = { chainId: CORE.chainId, rollupVersion: CORE.rollupVersion, registry: REGISTRY }
const TRUST: AspRecordTrust = { signer: ASP_KEY.address, windowSec: WINDOW, binding: BINDING, marginSec: MARGIN }

type Signing = { record?: Partial<AspRecordV1>; signedAt?: bigint; binding?: Partial<AspRecordBindingV1>; key?: typeof ASP_KEY }
function signed(s: Signing = {}): SignedAspRecordV1 {
	const record = { ...RECORD, ...s.record }
	const signedAt = s.signedAt ?? SIGNED_AT
	return { record, signedAt, signature: (s.key ?? ASP_KEY).sign(aspRecordDigestV1({ ...BINDING, ...s.binding }, record, signedAt)) }
}
const served = (s: Signing = {}, lists = { pool: POOL, birth: BIRTH }): SignedAspLists => ({ signed: signed(s), lists })

/** The same signature with `s` replaced by `n − s` and `v` flipped: it recovers the same key. */
function highS(sig: Hex): Hex {
	const s = BigInt(`0x${sig.slice(66, 130)}`)
	const v = sig.slice(130) === "1b" ? "1c" : "1b"
	return `${sig.slice(0, 66)}${(SECP256K1_N - s).toString(16).padStart(64, "0")}${v}` as Hex
}

const member = (label: bigint, p: LabelPath) => ({
	label: new Fr(label),
	path: { index: p.index, depth: p.depth, siblings: p.siblings.map((s) => new Fr(s)) },
})
/** A label of `RECORD`'s pool list and its path, which the enclave proves after its record checks. */
const POOL_MEMBER = member(2n, pathFor({ ...RECORD, poolLeaves: POOL, birthLeaves: BIRTH }, 2n) as LabelPath)

/** The enclave's code for `liveness` and `members` at `anchorTime`, or undefined when it takes them. */
function enclaveCode(liveness: SignedAspRecordV1, t: AspRecordTrust, anchorTime: bigint, members = [POOL_MEMBER]) {
	const trust = {
		signer: publicInput(t.signer, "test trust"),
		windowSec: publicInput(t.windowSec, "test trust"),
		binding: publicInput(t.binding, "test trust"),
		anchorTime: publicInput(anchorTime, "test trust"),
	}
	try {
		checkAspLiveness({ liveness, members }, trust)
		return undefined
	} catch (e) {
		if (e instanceof ValidityRefusedError) return e.code
		throw e
	}
}

/**
 * The client's code for `f`: the policy's own code when it reports one under `POLICY_REFUSED`, else its failure;
 * undefined when `f` returns.
 */
function clientCode(f: () => unknown): string | undefined {
	try {
		f()
		return undefined
	} catch (e) {
		if (!(e instanceof ValidityRequestError)) throw e
		if (e.refusal === undefined) return e.code
		return e.code === "POLICY_REFUSED" ? e.refusal : `${e.code} with ${e.refusal}`
	}
}
const verified = (x: SignedAspLists, t: Partial<AspRecordTrust> = {}, anchorTime = ANCHOR_TIME) =>
	clientCode(() => verifiedAspRecord(x, { ...TRUST, ...t }, anchorTime))

describe("verifiedAspRecord: the signed ASP record and lists a client checks before building a screened request", () => {
	it("returns a copy of the record and its lists, as a snapshot whose paths the enclave proves", () => {
		const x = served({}, { pool: [...POOL], birth: [...BIRTH] })
		const { liveness, snapshot } = verifiedAspRecord(x, TRUST, ANCHOR_TIME)
		expect(liveness).toEqual(x.signed)
		const path = pathFor(snapshot, 12n)
		expect(path).not.toBeNull()
		expect(enclaveCode(liveness, TRUST, ANCHOR_TIME, [member(12n, path as LabelPath)])).toBeUndefined()
		Object.assign(x.signed.record, { poolRoot: 1n })
		Object.assign(x.signed, { signedAt: 1n })
		;(x.lists.pool as bigint[]).push(1n)
		expect([liveness, snapshot.poolLeaves]).toEqual([signed(), POOL])
		// The seven fields read one by one: inherited ones count, and nothing else is carried.
		const inherited = { ...signed(), record: Object.assign(Object.create(signed().record), { metadata: { mutable: true } }) }
		expect(verifiedAspRecord({ signed: inherited, lists: { pool: POOL, birth: BIRTH } }, TRUST, ANCHOR_TIME).liveness).toEqual(signed())
	})

	it("refuses every record the enclave's record check refuses, with the enclave's code, and takes its bounds' end points", () => {
		const early = ANCHOR_TIME - WINDOW - 1n
		const full = ANCHOR_TIME - WINDOW
		const mixed = `0x${[...ASP_KEY.address.slice(2)].map((c, i) => (i % 2 ? c.toUpperCase() : c.toLowerCase())).join("")}` as Hex
		const cases: [string, SignedAspLists, Partial<AspRecordTrust>, string | undefined][] = [
			["signed at the anchor", served({ signedAt: ANCHOR_TIME }), {}, undefined],
			[
				"signed a full window before the anchor, with no margin",
				served({ signedAt: full, record: { rootTime: full } }),
				{ marginSec: 0n },
				undefined,
			],
			["read a full lag before it was signed", served({ record: { rootTime: SIGNED_AT - MAX_OBSERVATION_LAG } }), {}, undefined],
			["the signer's address in mixed case", served(), { signer: mixed }, undefined],
			[
				"a one-second window, with no margin",
				served({ signedAt: ANCHOR_TIME - 1n, record: { rootTime: ANCHOR_TIME - 1n } }),
				{ windowSec: 1n, marginSec: 0n },
				undefined,
			],
			["the widest window", served(), { windowSec: (1n << 32n) - 1n }, undefined],
			["a zero window", served(), { windowSec: 0n }, "S1_ASP_WINDOW"],
			["a window past u32", served(), { windowSec: 1n << 32n }, "S1_ASP_WINDOW"],
			["a root that is not its lists' roots combined", served({ record: { root: RECORD.poolRoot } }), {}, "S1_ASP_RECORD"],
			["a pool root at p", { ...served(), signed: { ...signed(), record: { ...RECORD, poolRoot: BN254_P } } }, {}, "S1_ASP_RECORD"],
			["another key", served({ key: OTHER_KEY }), {}, "S1_ASP_SIGNATURE"],
			[
				"the high-s twin of its signature",
				{ ...served(), signed: { ...signed(), signature: highS(signed().signature) } },
				{},
				"S1_ASP_SIGNATURE",
			],
			["a signature over another registry", served({ binding: { registry: `0x${"0b".repeat(32)}` } }), {}, "S1_ASP_SIGNATURE"],
			["signed after the anchor", served({ signedAt: ANCHOR_TIME + 1n }), {}, "S1_ASP_STALE"],
			["signed more than a window before the anchor", served({ signedAt: early, record: { rootTime: early } }), {}, "S1_ASP_STALE"],
			["read after it was signed", served({ record: { rootTime: SIGNED_AT + 1n } }), {}, "S1_ASP_OBSERVATION"],
			[
				"read more than the lag before it was signed",
				served({ record: { rootTime: SIGNED_AT - MAX_OBSERVATION_LAG - 1n } }),
				{},
				"S1_ASP_OBSERVATION",
			],
			// Two checks failing at once: the earlier one in the enclave's order names the refusal.
			[
				"a zero window over a root that is not its lists' combined",
				served({ record: { root: RECORD.poolRoot } }),
				{ windowSec: 0n },
				"S1_ASP_WINDOW",
			],
			[
				"a root not combined, signed by another key",
				served({ record: { root: RECORD.poolRoot }, key: OTHER_KEY }),
				{},
				"S1_ASP_RECORD",
			],
			["another key, signed after the anchor", served({ key: OTHER_KEY, signedAt: ANCHOR_TIME + 1n }), {}, "S1_ASP_SIGNATURE"],
			[
				"signed after the anchor, and read after it was signed",
				served({ signedAt: ANCHOR_TIME + 1n, record: { rootTime: ANCHOR_TIME + 2n } }),
				{},
				"S1_ASP_STALE",
			],
		]
		const codes = cases.map(([why, x, t]) => [why, enclaveCode(x.signed, { ...TRUST, ...t }, ANCHOR_TIME), verified(x, t)])
		expect(codes).toEqual(cases.map(([why, , , code]) => [why, code, code]))
	})

	it("refuses lists that do not rebuild the record's roots, and a list past MAX_LEAVES before reading its leaves", () => {
		expect(verified(served({}, { pool: POOL.slice(1), birth: BIRTH }))).toBe("ASP_LISTS_MISMATCH")
		expect(verified(served({}, { pool: POOL, birth: BIRTH.slice(1) }))).toBe("ASP_LISTS_MISMATCH")
		const unread = new Proxy(Array<bigint>(MAX_LEAVES + 1), {
			get: (t, k) => (k === "length" ? Reflect.get(t, k) : expect.fail(`read ${String(k)}`)),
		})
		const long = served({}, { pool: unread, birth: BIRTH })
		expect([verified(long), verified(long, { windowSec: 0n })]).toEqual(["ASP_RECORD_MALFORMED", "S1_ASP_WINDOW"])
	})

	it("refuses a record the enclave still takes once less than the caller's margin is left of its window", () => {
		const last = ANCHOR_TIME - (WINDOW - MARGIN)
		expect(verified(served({ signedAt: last, record: { rootTime: last } }))).toBeUndefined()
		const late = served({ signedAt: last - 1n, record: { rootTime: last - 1n } })
		expect([verified(late), enclaveCode(late.signed, TRUST, ANCHOR_TIME)]).toEqual(["ASP_RECORD_MARGIN", undefined])
		const lastSecond = served({ signedAt: ANCHOR_TIME - 1n, record: { rootTime: ANCHOR_TIME - 1n } })
		expect(verified(lastSecond, { marginSec: WINDOW - 1n })).toBeUndefined()
		expect([verified(served(), { marginSec: WINDOW }), verified(served(), { marginSec: -1n })]).toEqual([
			"INPUT_INVALID",
			"INPUT_INVALID",
		])
	})
})

describe("parseSignedAspLists: the version-1 wire form", () => {
	const wire = () => JSON.parse(serializeSignedAspLists(served()))

	it("refuses anything but the version-1 form, its words in range and its lists within bounds", () => {
		const changed = (f: (o: ReturnType<typeof wire>) => void) => {
			const o = wire()
			f(o)
			return o
		}
		const cases: [string, unknown][] = [
			["no object", [wire()]],
			["version 2", changed((o) => (o.version = 2))],
			["an unknown key", changed((o) => (o.extra = 1))],
			["no lists", (({ lists: _, ...o }) => o)(wire())],
			["an unknown key in the signed record", changed((o) => (o.signed.extra = "1"))],
			["an unknown key in the record", changed((o) => (o.signed.record.extra = "1"))],
			["an unknown key in the lists", changed((o) => (o.lists.extra = []))],
			["the lists' two keys as one", changed((o) => (o.lists = { "birth,pool": [] }))],
			["a number that is no string", changed((o) => (o.signed.signedAt = 1))],
			["a leading zero", changed((o) => (o.signed.record.sequence = "07"))],
			["a sequence past u64", changed((o) => (o.signed.record.sequence = (1n << 64n).toString()))],
			["a sequence of 0", changed((o) => (o.signed.record.sequence = "0"))],
			["a root at p", changed((o) => (o.signed.record.root = BN254_P.toString()))],
			["a 64-byte signature", changed((o) => (o.signed.signature = o.signed.signature.slice(0, -2)))],
			["a leaf of 0", changed((o) => (o.lists.pool[0] = "0"))],
			["birth leaves out of order", changed((o) => o.lists.birth.reverse())],
			["a birth leaf twice", changed((o) => (o.lists.birth = [o.lists.birth[0], o.lists.birth[0]]))],
			["an own __proto__ key", JSON.parse(serializeSignedAspLists(served()).replace("{", '{"__proto__":{},'))],
			["a list past MAX_LEAVES", changed((o) => (o.lists.pool = Array(MAX_LEAVES + 1).fill("1")))],
		]
		expect(cases.map(([why, json]) => [why, clientCode(() => parseSignedAspLists(json))])).toEqual(
			cases.map(([why]) => [why, "ASP_RECORD_MALFORMED"]),
		)
	})

	it("reads back the committed record vectors and the claims-world fixture's record, and the vectors' signatures pass", async () => {
		const path = fileURLToPath(new URL("../../../../bridge-spec/vectors/asp-record-v1.json", import.meta.url))
		const vectors = (JSON.parse(readFileSync(path, "utf8")) as { cases: Record<string, string>[] }).cases.filter(
			(c) => c.sequence !== "0",
		)
		const fixture = (await withEveryPart(await claimsWorld({ hub: tokenBridgeHubArtifact, token: labelledTokenArtifact }))).asp
			?.liveness
		expect(vectors.length).toBeGreaterThan(0)
		const fromVector = (c: Record<string, string>): SignedAspLists => ({
			signed: {
				record: {
					sequence: BigInt(c.sequence as string),
					poolRoot: BigInt(c.poolRoot as string),
					birthRoot: BigInt(c.birthRoot as string),
					l1Block: BigInt(c.l1Block as string),
					rootTime: BigInt(c.rootTime as string),
					root: BigInt(c.root as string),
					priorRoot: BigInt(c.priorRoot as string),
				},
				signedAt: BigInt(c.signedAt as string),
				signature: c.signature as Hex,
			},
			lists: { pool: POOL, birth: BIRTH },
		})
		for (const x of [...vectors.map(fromVector), { signed: fixture as SignedAspRecordV1, lists: { pool: POOL, birth: BIRTH } }])
			expect(parseSignedAspLists(JSON.parse(serializeSignedAspLists(x)))).toEqual(x)
		// The cases a poster builds, whose root is their roots combined; the others pin the digest's ranges, not a record.
		const posted = vectors.filter(
			(c) => BigInt(c.root as string) === combineRoots(BigInt(c.poolRoot as string), BigInt(c.birthRoot as string)),
		)
		expect(posted.length).toBe(4)
		// Every record check passes on the vector's own binding and signer, so only its lists, which it has none of, refuse.
		const checked = posted.map((c) => {
			const binding = {
				chainId: BigInt(c.chainId as string),
				rollupVersion: BigInt(c.rollupVersion as string),
				registry: c.registry as Hex,
			}
			const t = { signer: c.signer as Hex, windowSec: 1n, binding, marginSec: 0n }
			return clientCode(() => verifiedAspRecord(fromVector(c), t, BigInt(c.signedAt as string)))
		})
		expect(checked).toEqual(posted.map(() => "ASP_LISTS_MISMATCH"))
	})
})
