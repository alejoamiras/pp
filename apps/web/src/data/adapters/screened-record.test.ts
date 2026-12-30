import { aspLeaf } from "@pp/bridge-spec"
import { describe, expect, test } from "vitest"
import { OTHER_KEY, RECORD, SIGNED_AT, served, signedBeforeTip, TIP, TRUST } from "../../test-utils/asp-record"
import { virtualTimer } from "../../test-utils/timer"
import { MAX_ASP_RECORD_BYTES } from "@pp/bridge-core/wallet-schema"
import { AllowListError, aspRecordMessageOf, codeOf, failureMessageOf, SPEND_REFUSAL_MESSAGES } from "../errors"
import { beforeHandoffOutcome } from "../tx"
import type { AspRecordTrust } from "../stack-types"
import { checkRecord } from "./record-check"
import { AspRecordRefused, latestRecordText, RECORD_LIMITS, recordOutcome, unlistedBy } from "./screened-record"

/** The worker's check and the page's words for it, on this thread. */
const checkedRecord = (text: string, trust: AspRecordTrust, tipSec: bigint, ...labels: bigint[]) =>
	recordOutcome(checkRecord({ text, trust, tipSec, labels }), trust, tipSec)

const PAGE = { exits: false, privateExits: true, ragequit: true, send: true, unshield: false, requests: false }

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
	test("takes the route's record at the tip and gives the label's path", () => {
		const checked = checkedRecord(served(), TRUST, TIP, 2n)
		expect(checked.paths.get(2n)?.index).toBe(1)
		expect(checked.liveness).toMatchObject({ record: RECORD, signedAt: SIGNED_AT })
	})

	// Fails if a spend from several labels is checked for only one of them, or its refusal names another label than the
	// first the record leaves out: the page would ask the wallet to spend a label the record cannot prove.
	test("gives every label's path from the one record, and names the first label it leaves out", () => {
		const checked = checkedRecord(served(), TRUST, TIP, 1n, 3n)
		expect([...checked.paths.keys()]).toEqual([1n, 3n])
		for (const label of [1n, 3n]) expect(checked.paths.get(label)).toEqual(checkedRecord(served(), TRUST, TIP, label).paths.get(label))
		expect(checkRecord({ text: served(), trust: TRUST, tipSec: TIP, labels: [1n, 9n, 8n] })).toMatchObject({
			refusal: "unlisted",
			label: 9n,
		})
	})

	// Fails if a refusal reads as another row of the page's table: each names what the user can do about it.
	test.each([
		["text that is no JSON", () => "{", { code: "ASP_RECORD_MISSING" }],
		["JSON that is no record", () => JSON.stringify({ version: 1 }), { code: "ASP_RECORD_MISSING" }],
		["a record another key signed", () => served({ key: OTHER_KEY }), { code: "ASP_RECORD_UNTRUSTED" }],
		["another bridge's record", () => served({ binding: { registry: `0x${"0b".repeat(32)}` } }), { code: "ASP_RECORD_UNTRUSTED" }],
		["lists that are not the record's", () => served({ pool: [1n, 2n].map(aspLeaf) }), { code: "ASP_RECORD_UNTRUSTED" }],
		["a record whose root is not its two roots'", () => served({ record: { root: 5n } }), { code: "ASP_RECORD_UNTRUSTED" }],
		// Rounded apart: a second past the limit reads as a minute past it, never as the limit itself.
		["one past the page's margin", () => signedBeforeTip(901n), { code: "ASP_RECORD_STALE", ageMin: 16, limitMin: 15 }],
		["one past the window", () => signedBeforeTip(1500n), { code: "ASP_RECORD_STALE", ageMin: 25, limitMin: 15 }],
		["one signed after the tip", () => served({ signedAt: TIP + 1n }), { code: "ASP_RECORD_UNFIT" }],
		["one read too long before it was signed", () => served({ record: { rootTime: SIGNED_AT - 1801n } }), { code: "ASP_RECORD_UNFIT" }],
	])("refuses %s", (_, text, refusal) => {
		expect(refusalOf(() => checkedRecord(text(), TRUST, TIP, 2n))).toEqual(refusal)
	})

	// Fails if a record signed after a pool removal the registry has not posted yet reads as one the posted list is ahead
	// of ("try again" would not help), or if a record the bot signed before posting a new birth label at the same block
	// reads as leaving the label out, which would send a listed user to leave to Ethereum.
	test("refuses a label the record leaves out, and the posted list and both records' Ethereum blocks say which sentence is true", () => {
		expect(checkRecord({ text: served(), trust: TRUST, tipSec: TIP, labels: [9n] })).toEqual({
			ok: false,
			refusal: "unlisted",
			label: 9n,
			l1Block: RECORD.l1Block,
		})
		expect(refusalOf(() => checkedRecord(served(), TRUST, TIP, 9n))).toEqual({ code: "ASP_LABEL_UNLISTED" })
		const at = RECORD.l1Block
		expect(
			[
				unlistedBy(at, { state: "ABSENT", l1Block: at + 1n }),
				unlistedBy(at, { state: "ACTIVE", l1Block: at + 1n }),
				unlistedBy(at, { state: "ACTIVE", l1Block: at }),
				unlistedBy(at + 1n, { state: "ACTIVE", l1Block: at }),
				unlistedBy(at + 1n, { state: "ABSENT", l1Block: at }),
				unlistedBy(at, { state: "STALE_ROOT", l1Block: at + 1n }),
				unlistedBy(at, null),
			].map(codeOf),
		).toEqual([
			"ASP_LABEL_UNLISTED",
			"ASP_LABEL_BEHIND",
			"ASP_LABEL_BEHIND",
			"ASP_LABEL_UNLISTED",
			"ASP_LABEL_UNLISTED",
			"ASP_LABEL_UNCHECKED",
			"ASP_LABEL_UNCHECKED",
		])
	})

	// Fails if the record's age and the oldest the wallet takes are lost between the refusal and the dialog's sentence.
	test("says a stale record's age and limit, and the label, in the design's words", () => {
		const outcome = beforeHandoffOutcome(refused(() => checkedRecord(signedBeforeTip(1500n), TRUST, TIP, 2n)))
		if (outcome.ok) throw new Error("a stale record was taken")
		expect(failureMessageOf(outcome.code, PAGE, outcome.facts)).toBe(
			"The signed allow list the server sent is 25 min old, and a private send or withdrawal takes one up to 15 min old. Nothing was sent. A new one is signed about every 5 minutes; try again then.",
		)
		expect(aspRecordMessageOf("ASP_LABEL_BEHIND", { label: "0x0000…0009" })).toContain("does not include label 0x0000…0009 yet")
	})

	// Fails if a record with a good signature and lists that are not its own reads as signed for another bridge, or a good
	// record under a bridge window the page's margin fills reads as a bad key or lists: one sentence covers each cause.
	test.each([
		["lists that are not the record's", () => checkedRecord(served({ pool: [1n, 2n].map(aspLeaf) }), TRUST, TIP, 2n)],
		[
			"a bridge window no longer than the page's margin",
			() => checkedRecord(served(), { ...TRUST, windowSec: TRUST.marginSec }, TIP, 2n),
		],
	])("says a record refused for %s in words true of each cause", (_, check) => {
		const outcome = beforeHandoffOutcome(refused(check))
		if (outcome.ok) throw new Error("the record was taken")
		expect(failureMessageOf(outcome.code, PAGE, outcome.facts)).toBe(
			"The signed allow list the server sent did not pass the checks for this bridge, so it was not used. Nothing was sent. Report this to the bridge's operators.",
		)
		// The wallet's and the enclave's refusals of a record the page passed say the same: neither is the page's check.
		expect(SPEND_REFUSAL_MESSAGES.ASP_RECORD_UNTRUSTED).toBe(failureMessageOf(outcome.code, PAGE, outcome.facts))
	})
})

describe("the latest record's download", () => {
	const LIMITS = { maxBytes: 64, idleMs: 1_000, totalMs: 5_000 }
	const serving = (res: () => Response): typeof fetch => (async () => res()) as typeof fetch
	const read = (fetchFn: typeof fetch) => latestRecordText("http://bot", { fetch: fetchFn, timer: virtualTimer(), limits: LIMITS })

	// Fails if a missing, failed or oversized answer reaches the checks, or if the page's bound on the record is not the
	// wallet's: the page would refuse records the wallet takes, or pass ones the wallet then refuses.
	test("reads the body, and says no record for a 404, a failure or one past the bound", async () => {
		let asked = ""
		const ok: typeof fetch = (async (url: string) => {
			asked = url
			return new Response("{}")
		}) as typeof fetch
		expect([await read(ok), asked]).toEqual(["{}", "http://bot/v1/records/latest"])
		await latestRecordText("http://bot/", { fetch: ok, timer: virtualTimer(), limits: LIMITS })
		expect(asked, "a bot URL with a trailing slash names the same route").toBe("http://bot/v1/records/latest")
		for (const res of [new Response(null, { status: 404 }), new Response("x", { status: 503 }), new Response("x".repeat(65))])
			await expect(read(serving(() => res))).rejects.toMatchObject({ code: "ASP_RECORD_MISSING" })
		expect(RECORD_LIMITS.maxBytes).toBe(MAX_ASP_RECORD_BYTES)
	})
})
