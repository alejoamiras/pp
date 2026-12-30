import { SPEND_WINDOW } from "@pp/label-paths"
import { getAddress, type Hex } from "viem"
import { describe, expect, test } from "vitest"
import { A20, A32 } from "../../build/fixtures/stack-manifest"
import { served, TIP } from "../../test-utils/asp-record"
import {
	FROM,
	grantOf,
	grantWithout,
	honest,
	inClear,
	outcome,
	type RigOptions,
	refusal,
	SEALED,
	spendRig,
	TARGETS,
	TEE,
	type Tamper,
	walletRefusing,
} from "../../test-utils/screened-spend"
import { REGISTRATION_LEAF } from "../../test-utils/enclave-registration"
import { signerGoneElsewhere } from "../../test-utils/signer"
import type { LabelSend } from "../send-plan"
import { screenedExitS1 } from "./screened-exit-s1"

const PAYEE = getAddress(A20("ee"))
const EXIT = { payee: PAYEE, amount: 50n, label: 2n }

/** The page's private withdrawal over `spendRig`'s fakes: `run` one label to `PAYEE`, `batch` through the batch entry. */
function rig(o: RigOptions = {}) {
	// Stage 2e opens the exits.
	const r = spendRig({ grant: grantOf(TARGETS, "2e"), ...o })
	const { exitPrivate, exitPrivateBatch, forget } = screenedExitS1(r.deps, r.seams)
	const run = (a = EXIT) => r.after(() => exitPrivate(FROM, a, r.on()))
	const batch = (sends: readonly LabelSend[], payee = PAYEE) => r.after(() => exitPrivateBatch(FROM, { payee, sends }, r.on()))
	return { ...r, run, batch, forget }
}

const partsAt = (intent: Record<string, string> | undefined) =>
	(intent?.parts as unknown as { label: string; amount: string }[] | undefined)?.map((p) => [BigInt(p.label), BigInt(p.amount)])

const STEPS = [
	"epoch",
	"signer",
	"link",
	"epoch",
	"tip",
	"epoch",
	"register",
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

describe("the page's private withdrawal through the wallet's seal", () => {
	// Fails if the wallet is asked for anything but the exit, its seed and the record as served, or if a step runs out of
	// the order that keeps it before anything it could spend.
	test("asks for the exit under the record as served, each step before what it could spend", async () => {
		const r = rig()
		expect(await outcome(r.run())).toBe("sent")
		expect(r.events).toEqual(STEPS)
		const [intent, ...more] = r.intents()
		expect(more).toEqual([])
		expect(intent).toMatchObject({ v: 1, kind: "screened-exit", from: FROM, payee: PAYEE, record: served() })
		expect(partsAt(intent)).toEqual([[2n, 50n]])
		expect(r.wallet.sealSpendRequest.mock.calls[0]?.[1]).toBe(TEE)
	})

	// Fails if a pair reaches the wallet in another order than the pair call's, an amount apart from its label, or as
	// more than one intent.
	test("sends two labels as one pair, the parts whole and ascending", async () => {
		const r = rig()
		const sends = [
			{ label: 3n, amount: 7n },
			{ label: 1n, amount: 9n },
		]
		expect(await outcome(r.batch(sends))).toBe("sent")
		const [intent, ...more] = r.intents()
		expect(more).toEqual([])
		expect(intent).toMatchObject({ kind: "screened-exit", payee: PAYEE })
		expect(partsAt(intent)).toEqual([
			[1n, 9n],
			[3n, 7n],
		])
		expect(r.events.filter((e) => ["notes", "seal", "relay", "send"].includes(e))).toEqual(["notes", "notes", "seal", "relay", "send"])
	})

	// Fails if the page takes a payload other than the intent's: the hub would pay another payee or amount, or burn one
	// label where two were asked, and the S1 the enclave signed for the intent would not match what the wallet sends.
	test.each<[string, RigOptions["seal"]]>([
		["for another payee", (i) => honest(i, (x, paths) => [{ ...x, payee: getAddress(A20("ef")) } as typeof x, paths])],
		[
			"with the two parts' amounts swapped",
			(i) =>
				honest(i, ((x, paths) => {
					if (x.kind !== "screened-exit" || x.parts.length !== 2) throw new Error("a pair")
					const [a, b] = x.parts as [(typeof x.parts)[number], (typeof x.parts)[number]]
					return [
						{
							...x,
							parts: [
								{ ...a, amount: b.amount },
								{ ...b, amount: a.amount },
							],
						},
						paths,
					]
				}) as Tamper),
		],
		[
			"of one label where two were asked",
			(i) =>
				honest(i, ((x, paths) => {
					if (x.kind !== "screened-exit") throw new Error("an exit")
					return [{ ...x, parts: x.parts.slice(0, 1) }, paths]
				}) as Tamper),
		],
		[
			"with a capsule more",
			async (i) => {
				const answer = (await honest(i)) as { tx: { capsules: unknown[] } }
				return { ...answer, tx: { ...answer.tx, capsules: [...answer.tx.capsules, ...answer.tx.capsules] } }
			},
		],
	])("refuses a payload %s as SPEND_MISMATCH, before the relay", async (_, seal) => {
		const r = rig({ seal })
		const sends = [
			{ label: 1n, amount: 5n },
			{ label: 2n, amount: 7n },
		]
		expect(await outcome(r.batch(sends))).toBe("SPEND_MISMATCH")
		expect(r.events).not.toContain("relay")
	})

	// Fails if a refusal lets a later step run: none of these may reach the wallet's seal, or the signing request.
	test.each<[string, RigOptions & { a?: typeof EXIT }, string, number]>([
		["a payee that is the portal", { a: { ...EXIT, payee: getAddress(TARGETS.portal) } }, "PAYEE_INVALID", 1],
		["a zero payee", { a: { ...EXIT, payee: getAddress(A20("00")) } }, "PAYEE_INVALID", 1],
		["a payee without its checksum", { a: { ...EXIT, payee: PAYEE.toLowerCase() as typeof PAYEE } }, "PAYEE_INVALID", 1],
		["a payee with spaces around it", { a: { ...EXIT, payee: ` ${PAYEE} ` as typeof PAYEE } }, "PAYEE_INVALID", 1],
		["a label its notes cannot pay", { notes: [10n] }, "OVER_NOTE_CAP", 10],
		["an intent the page dropped", { live: () => false }, "CONTEXT_CHANGED", 4],
		["a grant without the hub's exit_private", { grant: grantWithout("exit_private", "2e") }, "NOT_GRANTED", 4],
	])("%s: %s, before the seal", async (_, o, code, steps) => {
		const r = rig(o)
		expect(await outcome(r.run(o.a))).toBe(code)
		expect(r.events).toEqual(STEPS.slice(0, steps))
	})

	// Fails if a verdict on the signer that another step wrote while the enclave answered lets the withdrawal reach the
	// wallet, while the page says it sends nothing more through the signer.
	test("a verdict written while the enclave answers stops the withdrawal before the wallet has it", async () => {
		let elsewhere = async () => {}
		const r = rig({
			sealedAnswer: async () => {
				await elsewhere()
				return SEALED
			},
		})
		elsewhere = () => signerGoneElsewhere(r.sealer.enclave)
		expect(await outcome(r.run())).toBe("SIGNER_UNREACHABLE")
		expect(r.events).toEqual(STEPS.slice(0, 15))
	})

	// Fails if a withdrawal whose anchor predates the enclave key's registration on Aztec asks the enclave for its S1.
	test("an anchor before the enclave key reached Aztec: SIGNER_KEY_PENDING, before the relay", async () => {
		const r = rig({ treeNext: REGISTRATION_LEAF })
		expect(await outcome(r.run())).toBe("SIGNER_KEY_PENDING")
		expect(r.events).toEqual(STEPS.slice(0, 13))
	})

	// Fails if a grant without the pair call reaches the wallet with a pair, which would refuse it only after its prompt,
	// or if the page holds a one-label exit to the pair's scopes.
	test("a grant without exit_private_pair alone refuses two labels before the wallet is asked, and withdraws one", async () => {
		const r = rig({ grant: grantWithout("exit_private_pair", "2e") })
		const sends = [
			{ label: 1n, amount: 5n },
			{ label: 2n, amount: 7n },
		]
		expect(await outcome(r.batch(sends))).toBe("NOT_GRANTED")
		expect(r.wallet.sealSpendRequest).not.toHaveBeenCalled()
		expect(await outcome(r.run())).toBe("sent")
	})

	// Fails if a list the pair call cannot take reaches the wallet: three labels, a label twice, or parts whose total
	// overflows the call's u128 sum.
	test.each<[string, LabelSend[]]>([
		["three labels", [1n, 2n, 3n].map((label) => ({ label, amount: 5n }))],
		[
			"a label twice",
			[
				{ label: 1n, amount: 5n },
				{ label: 1n, amount: 5n },
			],
		],
		[
			"parts that total 2^128",
			[
				{ label: 1n, amount: 1n << 127n },
				{ label: 2n, amount: 1n << 127n },
			],
		],
	])("refuses %s before anything is read or asked", async (_, sends) => {
		const r = rig()
		await expect(r.batch(sends)).rejects.toThrow(RangeError)
		expect(r.events).toEqual([])
	})

	// Fails if a label the record leaves out goes unnamed in a pair: the user could not tell which of the two to wait for.
	test("names the label of a pair the record leaves out, and asks the wallet nothing", async () => {
		const r = rig()
		const sends = [
			{ label: 1n, amount: 5n },
			{ label: 9n, amount: 5n },
		]
		expect(await refusal(r.batch(sends))).toEqual({ code: "ASP_LABEL_UNLISTED", label: "0x0000…0009" })
		expect(r.wallet.sealSpendRequest).not.toHaveBeenCalled()
	})

	// Fails if the enclave's answers, as the wallet opens them, read as a send's: its limit for these notes must say no
	// withdrawal went out, and an S1 that fails the wallet's check (another exit, or none) is the signer's refusal.
	test.each<[string, string, RigOptions]>([
		["the enclave's limit for these notes", "nothing sent: EXIT_CAP_REACHED", walletRefusing("CAP_REACHED")],
		["an S1 that names another exit", "nothing sent: SIGNER_REFUSED", walletRefusing("S1_INVALID")],
	])("%s reads as %s", async (_, code, o) => {
		const r = rig(o)
		expect(await outcome(r.run())).toBe(code)
		expect(r.events).toEqual(STEPS)
	})

	// Fails if an exit whose deadline the pool never listed holds its account until a reload: its S1 is screened, so the
	// token makes the transaction expire the window after its anchor.
	test("gives an exit the pool listed no deadline for its S1 anchor's time plus the window", async () => {
		const unconfirmed = { status: "unconfirmed" as const, txHash: A32("dd") as Hex }
		const anchorSec = TIP - 30n
		await expect(rig({ anchorSec, send: async () => unconfirmed }).run()).resolves.toEqual({
			...unconfirmed,
			expiresAt: anchorSec + SPEND_WINDOW,
		})
	})

	// Fails if a repeat of the same exit draws a new seed, so the wallet seals again and the enclave counts another of
	// the few signatures these notes have; or if a stale anchor or the page's drop keeps the old seed.
	test("keeps one seed per exit until a stale anchor or the page drops it", async () => {
		const r = rig(inClear("BUSY"))
		await outcome(r.run())
		await outcome(r.run())
		r.forget()
		await outcome(r.run())
		const [first, repeat, after] = r.intents().map((i) => i.outputSeed)
		expect([repeat === first, after === first]).toEqual([true, false])
		const stale = rig({ anchorHash: A32("0f") as Hex })
		expect(await outcome(stale.run())).toBe("RPC_INCONSISTENT")
		await outcome(stale.run())
		const [once, again] = stale.intents().map((i) => i.outputSeed)
		expect(again).not.toBe(once)
	})

	// Fails if the seed's key leaves out the payee or a part, so an exit that pays someone else, another amount or
	// another label goes out under the seed a different exit was sealed with.
	test.each([
		["another payee", { ...EXIT, payee: getAddress(A20("dd")) }],
		["another amount", { ...EXIT, amount: 49n }],
		["another label", { ...EXIT, label: 1n }],
	])("right after an exit, one to %s draws its own seed", async (_, other) => {
		const r = rig(inClear("BUSY"))
		await outcome(r.run(EXIT))
		await outcome(r.run(other))
		const [kept, drawn] = r.intents().map((i) => i.outputSeed)
		expect(drawn).not.toBe(kept)
	})
})
