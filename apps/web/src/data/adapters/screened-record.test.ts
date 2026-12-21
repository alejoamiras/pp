import { type AspRecordTrust, serializeSignedAspLists } from "@pp/bridge-core/asp-record"
import { aspLeaf, buildLeanImt, combineRoots } from "@pp/bridge-spec"
import { type AspRecordBindingV1, type AspRecordV1, aspRecordDigestV1 } from "@pp/bridge-spec/aztec/asp-record"
import { SYNTHETIC_CORE as CORE, seededSigner } from "@pp/tee-policy/fixtures/synthetic"
import { describe, expect, test } from "vitest"
import { virtualTimer } from "../../test-utils/timer"
import { AllowListError, aspRecordMessageOf, codeOf, failureMessageOf } from "../errors"
import { beforeHandoffOutcome } from "../tx"
import { AspRecordRefused, checkedRecord, latestRecordText, unlistedBy } from "./screened-record"

const ASP_KEY = seededSigner("pp.fixture.asp.signer.v1")
const OTHER_KEY = seededSigner("pp.fixture.asp.other.v1")
const REGISTRY = `0x${"0a".repeat(31)}01` as const
const WINDOW = 1200n
const MARGIN = 300n
const ROOT_TIME = 1_800_000_000n
const SIGNED_AT = ROOT_TIME + 60n
const TIP = SIGNED_AT + 120n

const ascending = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0)
const POOL_LABELS = [1n, 2n, 3n]
const POOL = POOL_LABELS.map(aspLeaf)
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

type Served = {
	record?: Partial<AspRecordV1>
	signedAt?: bigint
	binding?: Partial<AspRecordBindingV1>
	key?: typeof ASP_KEY
	pool?: bigint[]
}

/** The route's answer for a record signed as `s` says. */
function served(s: Served = {}): string {
	const record = { ...RECORD, ...s.record }
	const signedAt = s.signedAt ?? SIGNED_AT
	const signature = (s.key ?? ASP_KEY).sign(aspRecordDigestV1({ ...BINDING, ...s.binding }, record, signedAt))
	return serializeSignedAspLists({ signed: { record, signedAt, signature }, lists: { pool: s.pool ?? POOL, birth: BIRTH } })
}

/** A record signed `ageSec` before the tip, a minute after its root. */
const signedBeforeTip = (ageSec: bigint) => served({ signedAt: TIP - ageSec, record: { rootTime: TIP - ageSec - 60n } })

const PAGE = { exits: false, ragequit: true, sends: true, requests: false }

/** What `f` threw. */
const refused = (f: () => unknown): unknown => {
	try {
		f()
	} catch (e) {
		return e
	}
	throw new Error("nothing was thrown")
}

const refusalOf = (f: () => unknown) => {
	try {
		f()
		return "taken"
	} catch (e) {
		return e instanceof AspRecordRefused ? { code: codeOf(e), ...e.facts } : e
	}
}

describe("the ASP record a private send checks first", () => {
	// Hand-built until the route lands: the accepted case then reads an answer recorded from the bot's route handler.
	test("takes the route's record at the tip and gives the label's path", () => {
		const checked = checkedRecord(served(), TRUST, TIP, 2n)
		expect(checked.path.index).toBe(1)
		expect(checked.liveness).toMatchObject({ record: RECORD, signedAt: SIGNED_AT })
	})

	// Fails if a refusal reads as another row of the page's table: each names what the user can do about it.
	test.each([
		["text that is no JSON", () => "{", { code: "ASP_RECORD_MISSING" }],
		["JSON that is no record", () => JSON.stringify({ version: 1 }), { code: "ASP_RECORD_MISSING" }],
		["a record another key signed", () => served({ key: OTHER_KEY }), { code: "ASP_RECORD_UNTRUSTED" }],
		["another bridge's record", () => served({ binding: { registry: `0x${"0b".repeat(32)}` } }), { code: "ASP_RECORD_UNTRUSTED" }],
		["lists that are not the record's", () => served({ pool: [1n, 2n].map(aspLeaf) }), { code: "ASP_RECORD_UNTRUSTED" }],
		["one past the page's margin", () => signedBeforeTip(901n), { code: "ASP_RECORD_STALE", ageMin: 15, limitMin: 15 }],
		["one past the window", () => signedBeforeTip(1500n), { code: "ASP_RECORD_STALE", ageMin: 25, limitMin: 15 }],
		["one signed after the tip", () => served({ signedAt: TIP + 1n }), { code: "ASP_RECORD_UNFIT" }],
		["one read too long before it was signed", () => served({ record: { rootTime: SIGNED_AT - 1801n } }), { code: "ASP_RECORD_UNFIT" }],
	])("refuses %s", (_, text, refusal) => {
		expect(refusalOf(() => checkedRecord(text(), TRUST, TIP, 2n))).toEqual(refusal)
	})

	test("refuses a label the record leaves out, and the posted list says which sentence is true", () => {
		expect(refusalOf(() => checkedRecord(served(), TRUST, TIP, 9n))).toEqual({ code: "ASP_LABEL_UNLISTED" })
		expect([unlistedBy("ABSENT"), unlistedBy("ACTIVE"), unlistedBy("STALE_ROOT"), unlistedBy(null)].map(codeOf)).toEqual([
			"ASP_LABEL_UNLISTED",
			"ASP_LABEL_BEHIND",
			"ASP_LABEL_UNCHECKED",
			"ASP_LABEL_UNCHECKED",
		])
	})

	// Fails if the record's age and the oldest the wallet takes are lost between the refusal and the dialog's sentence.
	test("says a stale record's age and limit, and the label, in the design's words", () => {
		const outcome = beforeHandoffOutcome(refused(() => checkedRecord(signedBeforeTip(1500n), TRUST, TIP, 2n)))
		if (outcome.ok) throw new Error("a stale record was taken")
		expect(failureMessageOf(outcome.code, PAGE, outcome.facts)).toBe(
			"The signed allow list the server sent is 25 min old, and the enclave takes one up to 15 min old. Nothing was sent. A new one is signed about every 5 minutes; try again then.",
		)
		expect(aspRecordMessageOf("ASP_LABEL_BEHIND", { label: "0x0000…0009" })).toContain("does not include label 0x0000…0009 yet")
	})
})

describe("the latest record's download", () => {
	const LIMITS = { maxBytes: 64, idleMs: 1_000, totalMs: 5_000 }
	const serving = (res: () => Response): typeof fetch => (async () => res()) as typeof fetch
	const read = (fetchFn: typeof fetch, signal?: AbortSignal) =>
		latestRecordText("http://bot", { fetch: fetchFn, timer: virtualTimer(), limits: LIMITS, ...(signal ? { signal } : {}) })

	// Fails if a missing, failed or oversized answer reaches the checks, or a Cancel reads as a missing record.
	test("reads the body, and says no record for a 404, a failure or one past the bound", async () => {
		let asked = ""
		const ok: typeof fetch = (async (url: string) => {
			asked = url
			return new Response("{}")
		}) as typeof fetch
		expect([await read(ok), asked]).toEqual(["{}", "http://bot/v1/records/latest"])
		for (const res of [new Response(null, { status: 404 }), new Response("x", { status: 503 }), new Response("x".repeat(65))])
			await expect(read(serving(() => res))).rejects.toMatchObject({ code: "ASP_RECORD_MISSING" })
		await expect(read(ok, AbortSignal.abort())).rejects.toEqual(new AllowListError("LIST_CANCELLED"))
	})
})
