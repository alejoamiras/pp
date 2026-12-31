import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import type { ExecutionPayload } from "@aztec-labs/aztec.js/tx"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { parseSignedAspLists, verifiedAspRecord } from "@pp/bridge-core/asp-record"
import { screenedTransferCalls } from "@pp/bridge-core/transfer-payload"
import { SealSpendResultSchema } from "@pp/bridge-core/wallet-schema"
import { type LabelState, pathFor, SPEND_WINDOW } from "@pp/label-paths"
import type { Hex, PublicClient } from "viem"
import { describe, expect, test, vi } from "vitest"
import { A32 } from "../../build/fixtures/stack-manifest"
import { MARGIN, OTHER_KEY, RECORD, SIGNED_AT, served, signedBeforeTip, TIP, TRUST } from "../../test-utils/asp-record"
import { REGISTRATION_LEAF, registryReads } from "../../test-utils/enclave-registration"
import { signerGoneElsewhere } from "../../test-utils/signer"
import {
	CIPHERTEXT,
	clear,
	FROM,
	fronting,
	grantOf,
	grantWithout,
	HANDLE,
	honest,
	inClear,
	listing,
	outcome,
	PIN,
	type RigOptions,
	refusal,
	SEALED,
	spendRig,
	TARGETS,
	TEE,
	type Tamper,
	walletRefusing,
	word,
} from "../../test-utils/screened-spend"
import { messageOf } from "../errors"
import type { LabelSend } from "../send-plan"
import type { AztecAddress } from "../stack-types"
import { screenedS1 } from "./screened-s1"

/** On the curve: the generator's x. */
const TO = word(1n)
const SEND = { to: TO, amount: 50n, label: 2n }

/** The page's private send over `spendRig`'s fakes: `run` a one-label send, `batch` one through the batch entry, to `TO`. */
function rig(o: RigOptions = {}) {
	const r = spendRig(o)
	const { transferPrivate, transferBatch, forget } = screenedS1(r.deps, r.seams)
	const run = (a = SEND) => r.after(() => transferPrivate(FROM, a, r.on()))
	const batch = (sends: readonly LabelSend[]) => r.after(() => transferBatch(FROM, { to: TO, sends }, r.on()))
	return { ...r, run, batch, forget }
}

const STEPS = [
	"epoch",
	"signer",
	"link",
	"epoch",
	"tip",
	"epoch",
	"register",
	"sponsor",
	"notes",
	"epoch",
	"seal",
	"anchor",
	"relay",
	"epoch",
	"page-handoff",
	"send",
	"wallet-send",
]

describe("the page's private send through the wallet's seal", () => {
	// Fails if a step runs out of the order that keeps each one before anything it could spend, if the wallet is asked
	// before the page took the record, or if a refusal lets a later step run: the record's own refusals ask the wallet
	// nothing, and nothing before the signing request spends one of the enclave's few signatures for these notes.
	test.each([
		["passes every step", "sent", {}, STEPS],
		["a recipient off the curve", "RECIPIENT_INVALID", { to: word(3n) }, STEPS.slice(0, 1)],
		["an enclave the pin does not trust", "SIGNER_UNTRUSTED", { pin: { ok: false, refusal: "PCR0_REFUSED" } }, STEPS.slice(0, 2)],
		["a grant without the S1's emit_validity", "NOT_GRANTED", { grant: grantOf({ ...TARGETS, claimS1: false }) }, STEPS.slice(0, 4)],
		["no record from the bot", "ASP_RECORD_MISSING", { record: () => new Response(null, { status: 404 }) }, STEPS.slice(0, 4)],
		["a window no record can meet past the margin", "ASP_RECORD_UNTRUSTED", { windowSec: MARGIN }, STEPS.slice(0, 4)],
		["a tip the page cannot read", "LIST_UNAVAILABLE", { tips: [null] }, STEPS.slice(0, 5)],
		[
			"a record another key signed",
			"ASP_RECORD_UNTRUSTED",
			{ record: () => new Response(served({ key: OTHER_KEY })) },
			STEPS.slice(0, 5),
		],
		["a record past the page's margin", "ASP_RECORD_STALE", { record: () => new Response(signedBeforeTip(901n)) }, STEPS.slice(0, 5)],
		["a record whose root the registry does not hold", "ASP_RECORD_UNFIT", { postedRoot: 999n, postedPrior: 998n }, STEPS.slice(0, 5)],
		["a record whose root the registry holds as its prior", "sent", { postedRoot: 999n, postedPrior: RECORD.root }, STEPS],
		["notes that cannot pay it in one transaction", "OVER_NOTE_CAP", { notes: [10n] }, STEPS.slice(0, 9)],
		["an anchor the page's node holds another block at", "RPC_INCONSISTENT", { anchorHash: A32("0f") as Hex }, STEPS.slice(0, 12)],
		["an anchor before the enclave key reached Aztec", "SIGNER_KEY_PENDING", { treeNext: REGISTRATION_LEAF }, STEPS.slice(0, 12)],
	] as [string, string, RigOptions & { to?: string }, readonly string[]][])("%s: %s", async (_, code, o, steps) => {
		const r = rig(o)
		expect(await outcome(r.run({ ...SEND, to: (o.to ?? TO) as AztecAddress }))).toBe(code)
		expect(r.events).toEqual(steps)
	})

	// Fails if a send reads the bot at all: its record route or, through the posted list's check, its snapshots. Whoever
	// runs the bot would see when each send starts, and from where.
	test("a send that succeeds asks the bot nothing: no record, no snapshot", async () => {
		const r = rig()
		expect(await outcome(r.run())).toBe("sent")
		expect(r.events).toEqual(STEPS)
		expect(r.events.filter((e) => e === "record" || e === "posted")).toEqual([])
	})

	// Fails if the wallet is asked for anything but the transfer, the kept seed and the record exactly as the bot served
	// it, or if the page's own build of the payload differs from the wallet's on the record's path: then every honest send
	// would read as `SPEND_MISMATCH`, or a wallet's other transfer would pass.
	test("asks the wallet for the transfer under the record as served, and checks its payload on the record's path", async () => {
		const r = rig()
		expect(await outcome(r.run())).toBe("sent")
		const [intent] = r.intents()
		expect(intent).toMatchObject({ v: 1, kind: "screened", from: FROM, to: TO, amount: "50", record: served() })
		expect(BigInt(intent?.label ?? 0)).toBe(SEND.label)
		expect(r.wallet.sealSpendRequest.mock.calls[0]?.[1]).toBe(TEE)
		const another = async (i: string) => {
			const answer = (await honest(i)) as { tx: ExecutionPayload }
			const { snapshot } = verifiedAspRecord(parseSignedAspLists(JSON.parse(served())), TRUST, TIP)
			const path = pathFor(snapshot, 1n)
			if (path === null) throw new Error("the fixture lists label 1")
			const { calls } = await screenedTransferCalls(TARGETS, { to: SdkAddress.fromStringUnsafe(TO), amount: 50n, label: 2n, path })
			return { ...answer, tx: { ...answer.tx, calls } }
		}
		expect(await outcome(rig({ seal: another }).run())).toBe("SPEND_MISMATCH")
	})

	// Fails if the page asks the front for anything but the wallet's sealed request, hands the wallet anything but the
	// front's answer as written under the seal's handle, or reads a reply key: the answer is the wallet's alone to open.
	test("relays the wallet's sealed request, and hands the wallet the front's answer unopened under the seal's handle", async () => {
		const relayed: string[] = []
		let keyReads = 0
		const r = rig({
			front: async (payload) => {
				if (payload.includes('"encrypted"')) relayed.push(payload)
				return fronting()(payload)
			},
		})
		r.wallet.sealSpendRequest.mockImplementation(async (intent: string) => {
			const sealed = await SealSpendResultSchema.parseAsync(JSON.parse(jsonStringify(await honest(intent))))
			return Object.defineProperty(sealed, "responseKey", { enumerable: true, get: () => ++keyReads })
		})
		expect(await outcome(r.run())).toBe("sent")
		const payload = Buffer.from("ab".repeat(80), "hex").toString("base64")
		expect(relayed.map((p) => JSON.parse(p))).toEqual([{ method: "encrypted", payload }])
		expect(r.wallet.sendSealedSpend.mock.calls).toEqual([[HANDLE, CIPHERTEXT]])
		expect(keyReads).toBe(0)
	})

	// Fails if a label the record leaves out reads as one sentence whatever the posted list says and whichever record is
	// newer, or if the wallet is asked to build a send the page knows the enclave refuses.
	test.each([
		["not on the posted list either", async () => "ABSENT" as const, "ASP_LABEL_UNLISTED"],
		["already on a posted list newer than the record", async () => "ACTIVE" as const, "ASP_LABEL_BEHIND"],
		["on a posted list at the record's own block", async () => "ACTIVE" as const, "ASP_LABEL_BEHIND", RECORD.l1Block],
		["still on a posted list older than the record", async () => "ACTIVE" as const, "ASP_LABEL_UNLISTED", RECORD.l1Block - 1n],
		["with no answer from the posted list", () => Promise.reject(new Error("offline")), "ASP_LABEL_UNCHECKED"],
	] as [string, () => Promise<LabelState>, string, bigint?][])(
		"a label the record leaves out, %s: %s",
		async (_, posted, code, postedL1Block) => {
			const r = rig({ posted, ...(postedL1Block === undefined ? {} : { postedL1Block }) })
			expect(await outcome(r.run({ ...SEND, label: 9n }))).toBe(code)
			expect(r.events).toEqual([...STEPS.slice(0, 5), "posted"])
		},
	)

	// Fails if a refusal of the record by the wallet or by the enclave loses what the page's sentence says: the record's
	// age where it was checked and the oldest one taken, or the enclave's limit for these notes; the enclave's other
	// refusals of a record read as the record's. The enclave's reach the page in the wallet's answer, as nothing sent.
	test.each([
		[
			"the wallet's too old, its age read at the tip then",
			{ tips: [TIP, TIP + 900n], seal: async () => ({ ok: false, refusal: "ASP_RECORD_STALE" }) },
			{ code: "ASP_RECORD_STALE", ageMin: 17, limitMin: 15 },
		],
		[
			"the wallet's too old, where the page's tip does not find it so",
			{ seal: async () => ({ ok: false, refusal: "ASP_RECORD_STALE" }) },
			{ code: "ASP_RECORD_STALE" },
		],
		[
			"the wallet's too old, with the page's tip behind the record's signing",
			{ tips: [TIP, SIGNED_AT - 10n], seal: async () => ({ ok: false, refusal: "ASP_RECORD_STALE" }) },
			"ASP_RECORD_STALE",
		],
		[
			"the enclave's too old, its age read at the anchor",
			{ anchorSec: SIGNED_AT + 1260n, ...walletRefusing("S1_ASP_STALE") },
			{ nothingSent: { code: "ASP_RECORD_STALE", ageMin: 21, limitMin: 15 } },
		],
		["the enclave's bad signature", walletRefusing("S1_ASP_SIGNATURE"), { nothingSent: { code: "ASP_RECORD_UNTRUSTED" } }],
		["the enclave's malformed record", walletRefusing("S1_ASP_RECORD"), { nothingSent: { code: "ASP_RECORD_UNTRUSTED" } }],
		["the enclave's limit for these notes", walletRefusing("CAP_REACHED"), { nothingSent: "SEND_CAP_REACHED" }],
		["another of the enclave's refusals", walletRefusing("S1_UNBALANCED"), { nothingSent: "SIGNER_REFUSED" }],
	] as [string, RigOptions, unknown][])("%s", async (_, o, said) => {
		expect(await refusal(rig(o).run())).toEqual(said)
	})

	// Fails if the wallet's refusal of a label the page's own check found on this record is said through the posted list,
	// as a label left out: the wallet checked the same record text, so the two disagree, whatever the posted list holds.
	test.each([
		["on the posted list", { posted: async () => "ACTIVE" }],
		["still on a posted list older than the record", { posted: async () => "ACTIVE", postedL1Block: RECORD.l1Block - 1n }],
		["with no posted list to read", { tips: [TIP, null] }],
	] as [string, RigOptions][])("the wallet's label left out, %s, reads as the wallet and the page disagreeing", async (_, o) => {
		const r = rig({ ...o, seal: async () => ({ ok: false, refusal: "ASP_LABEL_UNLISTED" }) })
		expect(await refusal(r.run())).toEqual({ code: "WALLET_LABEL_REFUSED", label: "0x0000…0002" })
		expect(r.events).not.toContain("posted")
		expect(r.events.filter((e) => e === "tip")).toHaveLength(1)
	})

	// Fails if the enclave's refusal of a label the page's own check found on this record is said through the posted list,
	// as a label left out: the request's members and spends differ, or its path proves neither root, which is the signer's.
	test.each(["S1_ASP_NOT_MEMBER", "S1_ASP_LABELS"] as const)(
		"the enclave's %s reads as the signer's refusal, with no posted-list read",
		async (code) => {
			const r = rig({ posted: async () => "ACTIVE", postedL1Block: RECORD.l1Block - 1n, ...walletRefusing(code) })
			expect(await outcome(r.run())).toBe("nothing sent: SIGNER_REFUSED")
			expect(r.events).not.toContain("posted")
			expect(r.events.filter((e) => e === "tip")).toHaveLength(1)
		},
	)

	// Fails if a drop of the intent while the send waits for the record's read lets the attempt ask the wallet to seal, or one during
	// the relay lets it be handed to the wallet or reach the page's own hand-off hook: the page would send an intent it
	// dropped, or hold the account for a send that never left.
	test.each([
		["while the send waits for the record's read", "record", STEPS.slice(0, 4)],
		["during the relay", "relay", STEPS.slice(0, 14)],
	])("an attempt a drop overtook %s sends nothing", async (_, at, steps) => {
		let forget = () => {}
		const dropAt = (step: string) => {
			if (at === step) forget()
		}
		const r = rig({
			readUnderWay: at === "record",
			record: () => {
				dropAt("record")
				return new Response(served())
			},
			sealedAnswer: async () => {
				dropAt("relay")
				return SEALED
			},
		})
		forget = r.forget
		expect(await outcome(r.run())).toBe("CONTEXT_CHANGED")
		expect(r.events.filter((e) => e !== "record")).toEqual(steps)
		expect(r.wallet.sealSpendRequest).toHaveBeenCalledTimes(at === "record" ? 0 : 1)
		expect(r.wallet.sendSealedSpend).not.toHaveBeenCalled()
	})

	// Fails if a record the page refuses outranks a drop made while the send waited for its read, or the page checks it at all: the page
	// would say why a send it already dropped will not do, instead of that it was dropped, or read the tip and the lists for it.
	test.each([
		["a root the registry does not hold", { postedRoot: 999n, postedPrior: 998n }, SEND.label],
		["a record past the page's margin", { body: signedBeforeTip(901n) }, SEND.label],
		["a label the record leaves out", {}, 9n],
	] as [string, RigOptions & { body?: string }, bigint][])(
		"a drop while the send waits for the record's read outranks %s",
		async (_, o, label) => {
			let forget = () => {}
			const r = rig({
				...o,
				readUnderWay: true,
				record: () => {
					forget()
					return new Response(o.body ?? served())
				},
			})
			forget = r.forget
			expect(await outcome(r.run({ ...SEND, label }))).toBe("CONTEXT_CHANGED")
			expect(r.events.filter((e) => e === "tip" || e === "posted")).toEqual([])
			expect(r.wallet.sealSpendRequest).not.toHaveBeenCalled()
		},
	)

	// Fails if the wallet's or the enclave's answer outranks a drop made while it was asked: the page would say why a send
	// it already dropped did not go, instead of that it was dropped, and a dropped stale refusal would read the tip again.
	test.each([
		[
			"a Stop during the seal, then the wallet's label refusal",
			"seal",
			(drop: () => void): RigOptions => ({
				seal: async () => {
					drop()
					return { ok: false, refusal: "ASP_LABEL_UNLISTED" }
				},
			}),
		],
		[
			"a Stop during the seal, then the wallet's too old",
			"seal",
			(drop: () => void): RigOptions => ({
				seal: async () => {
					drop()
					return { ok: false, refusal: "ASP_RECORD_STALE" }
				},
			}),
		],
		[
			"a Stop during the seal, then a failed seal call",
			"seal",
			(drop: () => void): RigOptions => ({
				seal: async () => {
					drop()
					throw new Error("transport")
				},
			}),
		],
		[
			"a forget during the enclave's request, then the front's refusal in the clear",
			"relay",
			(drop: () => void): RigOptions => ({
				sealedAnswer: async () => {
					drop()
					return clear("UNAVAILABLE")
				},
			}),
		],
	] as [string, string, (drop: () => void) => RigOptions][])("%s reads as dropped", async (name, at, options) => {
		let live = true
		let forget = () => {}
		const drop = () => {
			if (name.includes("forget")) forget()
			else live = false
		}
		const r = rig({ live: () => live, ...options(drop) })
		forget = r.forget
		expect(await outcome(r.run())).toBe("CONTEXT_CHANGED")
		expect(r.events.at(-1)).toBe(at)
		expect(r.events.filter((e) => e === "tip")).toHaveLength(1)
	})

	// Fails if an attempt dropped while it reads the enclave's registration goes on to the enclave, names what the read
	// found, or drops the seed a newer attempt keeps: the page would spend a signature on a send it dropped, or give the
	// newer send a new seed.
	test.each([
		["the registered leaf", (answer: readonly [Hex, bigint]) => answer],
		[
			"a failed read",
			() => {
				throw new Error("the L1 node did not answer")
			},
		],
		["a leaf the anchor's tree does not hold yet", ([key]: readonly [Hex, bigint]) => [key, REGISTRATION_LEAF + 1n]],
	] as [string, (answer: readonly [Hex, bigint]) => unknown][])(
		"a drop while the registration is read outranks %s",
		async (_, settle) => {
			const registry = registryReads(PIN.teeRegistry, TEE)
			let reach = () => {}
			const reached = new Promise<void>((r) => (reach = r))
			let release = () => {}
			const gate = new Promise<void>((r) => (release = r))
			let reads = 0
			const held: Pick<PublicClient, "readContract"> = {
				readContract: (async (call: Parameters<PublicClient["readContract"]>[0]) => {
					const answer = (await registry.readContract(call)) as readonly [Hex, bigint]
					if (reads++ > 0) return answer
					reach()
					await gate
					return settle(answer)
				}) as never,
			}
			const sealedAnswer = vi.fn(async () => clear("BUSY"))
			const r = rig({ reads: held, sealedAnswer })
			const dropped = outcome(r.run())
			await reached
			r.forget()
			expect(await outcome(r.run())).toBe("SIGNER_BUSY")
			release()
			expect(await dropped).toBe("CONTEXT_CHANGED")
			expect(sealedAnswer).toHaveBeenCalledTimes(1)
			await outcome(r.run())
			const [, newer, next] = r.intents().map((i) => i.outputSeed)
			expect(next).toBe(newer)
		},
	)

	// Fails if a seal call that throws before it returns a promise escapes the seal's own failure, or the check of a drop
	// made meanwhile: the page would name an unknown error.
	test("a seal call that throws at once reads as a failed seal, or as dropped after a Stop", async () => {
		let live = true
		const r = rig({ live: () => live })
		const throwing = (stop: boolean) => () => {
			if (stop) live = false
			throw new TypeError("wallet.sealSpendRequest is not a function")
		}
		r.wallet.sealSpendRequest.mockImplementation(throwing(false))
		expect(await outcome(r.run())).toBe("SPEND_SEAL_FAILED")
		r.wallet.sealSpendRequest.mockImplementation(throwing(true))
		expect(await outcome(r.run())).toBe("CONTEXT_CHANGED")
	})

	// Fails if an attempt the page ended (a Stop, a closed dialog) still asks the wallet to seal it or the enclave to sign
	// it: either would spend the user's consent, or one of the enclave's few signatures for these notes, on a dropped send.
	test.each([
		["before the seal", "record", 0, STEPS.slice(0, 4)],
		["during the registrations, before the notes", "register", 0, STEPS.slice(0, 8)],
		["during the seal, before the signing", "seal", 1, STEPS.slice(0, 11)],
	])("an attempt the page ends %s asks nothing more", async (_, at, seals, steps) => {
		let live = true
		const r = rig({
			live: () => live,
			readUnderWay: at === "record",
			record: () => {
				if (at === "record") live = false
				return new Response(served())
			},
			register: () => {
				if (at === "register") live = false
			},
			seal: async (intent) => {
				if (at === "seal") live = false
				return honest(intent)
			},
		})
		expect(await outcome(r.run())).toBe("CONTEXT_CHANGED")
		expect(r.events.filter((e) => e !== "record")).toEqual(steps)
		expect(r.wallet.sealSpendRequest).toHaveBeenCalledTimes(seals)
	})

	// Fails if a stale anchor keeps the seed: the repeat would get the wallet's kept answer on the same stale anchor.
	test("drops the seed on a stale anchor, so the repeat draws a new one", async () => {
		const r = rig({ anchorHash: A32("0f") as Hex })
		expect(await outcome(r.run())).toBe("RPC_INCONSISTENT")
		await outcome(r.run())
		const [first, repeat] = r.intents().map((i) => i.outputSeed)
		expect(repeat).not.toBe(first)
	})

	// Fails if the send's own deadline does not reach the page's hold: an unmined send would keep its account closed,
	// leaving to Ethereum included, until a reload.
	test("hands the send's own deadline to the caller", async () => {
		const unconfirmed = { status: "unconfirmed" as const, txHash: A32("dd") as Hex, expiresAt: 1_700_000_600n }
		await expect(rig({ send: async () => unconfirmed }).run()).resolves.toEqual(unconfirmed)
	})

	// Fails if a send whose deadline the pool never listed holds its account until a reload: the token makes a screened
	// S1's transaction expire the window after its anchor, so no block past that carries it.
	test("gives a send the pool listed no deadline for its S1 anchor's time plus the window", async () => {
		const unconfirmed = { status: "unconfirmed" as const, txHash: A32("dd") as Hex }
		const anchorSec = TIP - 30n
		await expect(rig({ anchorSec, send: async () => unconfirmed }).run()).resolves.toEqual({
			...unconfirmed,
			expiresAt: anchorSec + SPEND_WINDOW,
		})
	})

	// Fails if a send handed to the wallet keeps its seed: the next one of the same transfer would reuse it.
	test("draws a new seed for the next send once one is handed to the wallet", async () => {
		const r = rig()
		expect([await outcome(r.run()), await outcome(r.run())]).toEqual(["sent", "sent"])
		const [first, next] = r.intents().map((i) => i.outputSeed)
		expect(next).not.toBe(first)
	})

	// Fails if a verdict on the signer that another step wrote after this send's own check lets the send's relayed request
	// reach the enclave, or the send reach the wallet, while the page says it sends nothing more through the signer; or if
	// that refusal drops the seed, which the page's other refusals before the handoff keep.
	test("a verdict written while the wallet seals stops the send's relay, and keeps its seed", async () => {
		let elsewhere = async () => {}
		const requests: string[] = []
		const r = rig({
			front: async (payload) => {
				requests.push(payload)
				return fronting()(payload)
			},
			seal: async (intent) => {
				await elsewhere()
				return honest(intent)
			},
		})
		elsewhere = () => signerGoneElsewhere(r.sealer.enclave)
		expect(await outcome(r.run())).toBe("SIGNER_UNREACHABLE")
		expect(r.events).toEqual(STEPS.slice(0, 13))
		// The other step's own request alone: the send's left nothing.
		expect(requests.filter((p) => p === "{}")).toHaveLength(1)
		expect(requests.filter((p) => p.includes('"encrypted"'))).toEqual([])
		elsewhere = async () => {}
		await r.sealer.watch.check()
		expect(await outcome(r.run())).toBe("sent")
		const [first, retry] = r.intents().map((i) => i.outputSeed)
		expect(retry).toBe(first)
	})

	// Fails if a send refused at an anchor that predates its enclave key's registration on Aztec keeps its output seed: the
	// retry would be the same intent, which a wallet may answer from the spend it sealed at that anchor.
	test("draws a new seed once the wallet's anchor predates the enclave key's registration on Aztec", async () => {
		const r = rig({ treeNext: REGISTRATION_LEAF })
		expect(await outcome(r.run())).toBe("SIGNER_KEY_PENDING")
		await outcome(r.run())
		const [first, retry] = r.intents().map((i) => i.outputSeed)
		expect(retry).not.toBe(first)
	})

	// Fails if a repeat of the same transfer draws a new seed, so the wallet builds and seals again, or if the page's drop
	// leaves the next attempt on the old one.
	test("keeps one seed per transfer until the page drops it", async () => {
		const r = rig(inClear("BUSY"))
		expect(await outcome(r.run())).toBe("SIGNER_BUSY")
		await outcome(r.run())
		r.forget()
		await outcome(r.run())
		const [first, repeat, after] = r.intents().map((i) => i.outputSeed)
		expect([repeat === first, after === first]).toEqual([true, false])
	})
})

const EIGHT_LABELS = [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n]
const partsOf = (labels: readonly bigint[], amount = 5n): LabelSend[] => labels.map((label) => ({ label, amount }))
const partsAt = (intent: Record<string, string> | undefined) =>
	(intent?.parts as unknown as { label: string; amount: string }[] | undefined)?.map((p) => [BigInt(p.label), BigInt(p.amount)])

describe("the page's send of several labels in one sealed transaction", () => {
	// Fails if a transaction of several labels goes out as anything but one intent under one record, one seal and one
	// signing request, or if its parts reach the wallet in another order than the one the token's slots pay, an amount
	// apart from its label included.
	test.each([
		["2 labels", [3n, 1n]],
		["8 labels", [...EIGHT_LABELS].reverse()],
	])("sends %s in one transaction, the parts ascending at the wallet", async (_, labels) => {
		const r = rig({ listed: EIGHT_LABELS })
		// Amounts fall as labels rise, so no sort of labels alone, or of amounts alone, keeps each part whole.
		const amountOf = (label: bigint) => 20n - label
		expect(await outcome(r.batch(labels.map((label) => ({ label, amount: amountOf(label) }))))).toBe("sent")
		const [intent, ...more] = r.intents()
		expect(more).toEqual([])
		expect(intent).toMatchObject({ kind: "screened-labels", from: FROM, to: TO, record: listing(EIGHT_LABELS).text })
		expect(partsAt(intent)).toEqual([...labels].sort((a, b) => (a < b ? -1 : 1)).map((label) => [label, amountOf(label)]))
		expect(r.events.filter((e) => e === "notes")).toHaveLength(labels.length)
		expect(r.events.filter((e) => ["seal", "relay", "send", "wallet-send"].includes(e))).toEqual([
			"seal",
			"relay",
			"send",
			"wallet-send",
		])
	})

	// Fails if the page takes a payload of the same labels with an amount or a path in another label's slot: the token
	// would pay a part from another label, or check a label on another label's path.
	test.each<[string, Tamper]>([
		[
			"two parts' amounts swapped",
			(i, paths) => {
				if (i.kind !== "screened-labels") throw new Error("a send of two labels")
				const [a, b] = i.parts as [(typeof i.parts)[number], (typeof i.parts)[number]]
				return [
					{
						...i,
						parts: [
							{ ...a, amount: b.amount },
							{ ...b, amount: a.amount },
						],
					},
					paths,
				]
			},
		],
		["two labels' paths swapped", (i, paths) => [i, new Map([...paths].map(([label], k, all) => [label, all[1 - k]![1]]))]],
	])("refuses %s as SPEND_MISMATCH, before the relay", async (_, tamper) => {
		const r = rig({ seal: (intent) => honest(intent, tamper) })
		expect(
			await outcome(
				r.batch([
					{ label: 1n, amount: 5n },
					{ label: 2n, amount: 7n },
				]),
			),
		).toBe("SPEND_MISMATCH")
		expect(r.events).not.toContain("relay")
	})

	// Fails if notes spent since the plan (in another tab) reach the wallet's seal: it would build a transaction the
	// token refuses, after the user's approval.
	test.each<[string, RigOptions, LabelSend[], string]>([
		["a label short of its part", { notesOf: (l) => (l === 2n ? [1n] : [5n]) }, partsOf([1n, 2n]), "OVER_NOTE_CAP"],
		[
			"eight labels past the nullifier rule",
			{ listed: EIGHT_LABELS, notes: Array(6).fill(1n) },
			partsOf(EIGHT_LABELS, 6n),
			"OVER_TX_LIMIT",
		],
	])("refuses %s before the seal: %s", async (_, o, sends, code) => {
		const r = rig(o)
		expect(await outcome(r.batch(sends))).toBe(code)
		expect(r.wallet.sealSpendRequest).not.toHaveBeenCalled()
	})

	// Fails if a grant without the multi-label call reaches the wallet, which would refuse it only after its prompt, or if
	// the page holds a one-label send to that call's scopes.
	test("a grant without transfer_private_labels alone refuses several labels before the wallet is asked, and sends one", async () => {
		const r = rig({ grant: grantWithout("transfer_private_labels") })
		expect(await outcome(r.batch(partsOf([1n, 2n])))).toBe("NOT_GRANTED")
		expect(r.wallet.sealSpendRequest).not.toHaveBeenCalled()
		expect(await outcome(r.batch([{ label: 2n, amount: 50n }]))).toBe("sent")
	})

	// Fails if the wallet's refusal of one label among several reads as the page's own label sentence, or names a label:
	// the wallet names none.
	test("the wallet's refusal of a label among several names none", async () => {
		const r = rig({ seal: async () => ({ ok: false, refusal: "ASP_LABEL_UNLISTED" }) })
		expect(await refusal(r.batch(partsOf([1n, 2n])))).toEqual({ code: "WALLET_LABEL_REFUSED" })
		expect(messageOf("WALLET_LABEL_REFUSED")).toMatch(/^Your wallet and this page disagree about one of these labels:/)
	})

	// Fails if a send dropped while one label's notes are read goes on to read the next: a wallet read the user no longer
	// waits for.
	test("a send dropped during one label's note read reads no other label's, and asks the wallet nothing", async () => {
		let live = true
		const notesOf = (label: bigint) => {
			if (label === 1n) live = false
			return [50n]
		}
		const r = rig({ live: () => live, notesOf })
		expect(await outcome(r.batch(partsOf([1n, 2n])))).toBe("CONTEXT_CHANGED")
		expect(r.events.filter((e) => e === "notes")).toHaveLength(1)
		expect(r.wallet.sealSpendRequest).not.toHaveBeenCalled()
	})

	// Fails if a list the port refuses reaches the wallet from a caller past the port's own check: no row asks for no
	// label, and a label twice races for its own notes.
	test.each<[string, LabelSend[]]>([
		["no row", []],
		[
			"a label twice",
			[
				{ label: 1n, amount: 5n },
				{ label: 1n, amount: 5n },
			],
		],
		["nine labels", partsOf([...EIGHT_LABELS, 9n])],
	])("refuses %s before anything is read or asked", async (_, sends) => {
		const r = rig()
		await expect(r.batch(sends)).rejects.toThrow(RangeError)
		expect(r.events).toEqual([])
	})

	// Fails if one row asks for the multi-label intent, which the wallet's schema refuses under two parts.
	test("sends one row as a one-label send", async () => {
		const r = rig()
		expect(await outcome(r.batch([{ label: 2n, amount: 50n }]))).toBe("sent")
		const [intent] = r.intents()
		expect(intent).toMatchObject({ kind: "screened", amount: "50" })
		expect(BigInt(intent?.label ?? 0)).toBe(2n)
	})

	// Fails if a label the record leaves out goes unnamed, or the label named is one it lists.
	test("names the label the record leaves out past those it lists, and asks the wallet nothing", async () => {
		const r = rig()
		expect(await refusal(r.batch(partsOf([1n, 9n])))).toEqual({ code: "ASP_LABEL_UNLISTED", label: "0x0000…0009" })
		expect(r.wallet.sealSpendRequest).not.toHaveBeenCalled()
	})
})
