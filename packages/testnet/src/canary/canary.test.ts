import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { type ExitTicket, PROCESSOR_PORTAL_ABI, ticketExitId } from "@pp/bridge-core"
import { type Address, encodeAbiParameters, encodeEventTopics, type Hex, type Log } from "viem"
import { describe, expect, it } from "vitest"
import { GuardError } from "../guards"
import { scratchHome } from "../test-support"
import { REQUEST_AMOUNT, shieldOf } from "./amounts"
import { canaryArgs } from "./args"
import { MAX_FAULTS } from "./poll"
import { type PaidLog, requestProblems } from "./request"
import {
	EPOCH_PROOF_BUDGET_MS,
	epochProofBudgetMs,
	type ExitIo,
	nextPoll,
	type Observation,
	paysTicket,
	ticketsOf,
	waitEpochProof,
} from "./exits"

const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex
const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address
const LIVE = { kind: "live" } as const

describe("canary arguments", () => {
	it("takes a run's sequence and post, or --settle's burn hashes", () => {
		expect(canaryArgs(LIVE, { "min-sequence": "7", post: h(1) }, [])).toEqual({ kind: "run", minSequence: 7n, post: h(1) })
		expect(canaryArgs(LIVE, { settle: true }, [h(2), h(3)])).toEqual({ kind: "settle", burns: [h(2), h(3)] })
	})

	it("refuses, without echoing a value, every malformed or mixed form and a fork", () => {
		const refused: [Parameters<typeof canaryArgs>[1], string[], { kind: string; url?: string }?][] = [
			[{ post: h(1) }, []],
			[{ "min-sequence": "0", post: h(1) }, []],
			[{ "min-sequence": "7", post: "0x1234" }, []],
			[{ "min-sequence": "7", post: `x${h(1)}` }, []],
			[{ "min-sequence": "7", post: `${h(1)}0` }, []],
			[{ "min-sequence": "7", post: [h(1)] }, []],
			[{ "min-sequence": "07", post: h(1) }, []],
			[{ "min-sequence": "7x", post: h(1) }, []],
			[{ "min-sequence": 7, post: h(1) }, []],
			[{ "min-sequence": "7", post: h(1) }, [h(2)]],
			[{ settle: true }, []],
			[{ settle: true, post: h(1) }, [h(2)]],
			[{ settle: true, "min-sequence": "7" }, [h(2)]],
			[{ settle: true }, ["SENTINEL-NOT-A-HASH"]],
			[{ settle: true }, [h(2), h(2).toUpperCase().replace("0X", "0x")]],
			[{ "min-sequence": "7", post: h(1) }, [], { kind: "rehearse-fork", url: "http://127.0.0.1:9545" }],
		]
		for (const [values, rest, mode] of refused) {
			const run = () => canaryArgs((mode ?? LIVE) as never, values, rest)
			expect(run).toThrow(GuardError)
			expect(run).not.toThrow(/SENTINEL|0x1234/)
		}
	})

	it("refuses bad arguments before it loads the file or reads a key", async () => {
		const cli = fileURLToPath(new URL("../cli/canary.ts", import.meta.url))
		const home = scratchHome()
		const out = await new Promise<{ code: number | null; text: string }>((resolve, reject) => {
			const child = spawn(process.execPath, [cli, "missing.json", "--settle", "SENTINEL-NOT-A-HASH"], {
				env: { PATH: process.env.PATH, HOME: home },
				stdio: ["ignore", "pipe", "pipe"],
			})
			let text = ""
			child.stdout.on("data", (b) => (text += b))
			child.stderr.on("data", (b) => (text += b))
			child.on("error", reject)
			child.on("close", (code) => resolve({ code, text }))
		})
		expect([out.code, /refused: argv: burn hash 1/.test(out.text), out.text.includes("SENTINEL")]).toEqual([2, true, false])
	}, 60_000)

	it("lists --settle's burns when the file cannot load, before any report exists", async () => {
		const cli = fileURLToPath(new URL("../cli/canary.ts", import.meta.url))
		const out = await new Promise<{ code: number | null; text: string }>((resolve, reject) => {
			const child = spawn(process.execPath, [cli, "missing.json", "--settle", h(2), h(3)], {
				env: { PATH: process.env.PATH, HOME: scratchHome() },
				stdio: ["ignore", "pipe", "pipe"],
			})
			let text = ""
			child.stdout.on("data", (b) => (text += b))
			child.stderr.on("data", (b) => (text += b))
			child.on("error", reject)
			child.on("close", (code) => resolve({ code, text }))
		})
		expect(out.code).toBe(1)
		expect(out.text).toContain(`"event":"unsettled","burns":"${h(2)} ${h(3)}"`)
	}, 60_000)
})

const ticket = (tx: number, o: Partial<{ payee: Address; amount: bigint; label: bigint }> = {}): ExitTicket => ({
	kind: "ragequit",
	token: h(9),
	payee: o.payee ?? a(7),
	amount: o.amount ?? 50n,
	label: o.label ?? 11n,
	l2TxHash: h(tx),
	messageIndexInTx: 0,
})

/** A public exit's ticket, which a private exit's also is. */
const exitTicket = (tx: number, amount = 1n): ExitTicket => ({
	kind: "public",
	token: h(9),
	payee: a(7),
	amount,
	l2TxHash: h(tx),
	messageIndexInTx: 0,
})

describe("the run's amounts", () => {
	it("takes a shield only when the bridged amount also funds the request and both exits", () => {
		expect([shieldOf({ bridge: 5n, shield: 2n }), shieldOf({ bridge: 4n })]).toEqual([2n, 1n])
		for (const amounts of [{ bridge: 4n, shield: 2n }, { bridge: 3n }, { bridge: 10n, shield: 0n }])
			expect(() => shieldOf(amounts)).toThrow(GuardError)
	})
})

describe("the self-paid request", () => {
	const code = { commitment: 11n, key: 12n, ephX: 13n, label: 14n, txHash: h(15) }
	const paid = { commitment: 11n, payer: 21n, amount: REQUEST_AMOUNT, ephX: 13n, intake: 22n }
	const run = (o: { offsets?: { opening: bigint; payment: bigint }; logs?: PaidLog[] }) =>
		requestProblems({
			code,
			holder: 21n,
			intake: 22n,
			offsets: o.offsets ?? { opening: 82_800n, payment: 82_800n },
			logs: o.logs ?? [paid],
		})

	it("passes one RequestPaid for the code, the holder, the amount and the intake, at a payment's expiry offset", () => {
		expect(run({})).toEqual([])
	})

	it("names an opening that expires apart from a payment, each field the log got wrong, and a count other than one", () => {
		const wrong = { commitment: 1n, payer: 2n, amount: REQUEST_AMOUNT + 1n, ephX: 3n, intake: 4n }
		expect(run({ offsets: { opening: 1_800n, payment: 82_800n }, logs: [wrong] })).toEqual([
			"the opening expires 1800 s after its anchor, the payment 82800 s",
			...["commitment", "payer", "amount", "ephX", "intake"].map((k) => expect.stringMatching(new RegExp(`^RequestPaid's ${k} `))),
		])
		expect([run({ logs: [] }), run({ logs: [paid, paid] })]).toEqual([
			["the payment logged 0 RequestPaid events"],
			["the payment logged 2 RequestPaid events"],
		])
	})
})

describe("burns and their tickets", () => {
	it("finds each burn's one ticket to the payee by hash, ragequit or exit, and lists burns without one", () => {
		const tickets = [ticket(1), ticket(2, { payee: a(8) }), exitTicket(3), exitTicket(4), ticket(5)]
		const burns = [
			{ txHash: h(1), kind: "ragequit" as const, amount: 50n, label: 11n },
			{ txHash: h(2) },
			{ txHash: h(3), kind: "public" as const, amount: 1n },
		]
		expect(ticketsOf(burns, tickets, a(7))).toEqual({ found: [ticket(1), exitTicket(3)], missing: [h(2)] })
		// `--settle` knows only the hashes: either kind is the burn's.
		expect(ticketsOf([{ txHash: h(4) }, { txHash: h(5) }], tickets, a(7)).found).toEqual([exitTicket(4), ticket(5)])
	})

	it("refuses a burn whose transaction shows another kind, amount or label, or two tickets", () => {
		const ragequit = { txHash: h(1), kind: "ragequit" as const, amount: 50n, label: 11n }
		const exit = { txHash: h(1), kind: "public" as const, amount: 1n }
		const cases: [typeof ragequit | typeof exit, ExitTicket[]][] = [
			[ragequit, [ticket(1, { amount: 49n })]],
			[ragequit, [ticket(1, { label: 12n })]],
			[ragequit, [ticket(1), ticket(1)]],
			[ragequit, [exitTicket(1, 50n)]],
			[exit, [ticket(1, { amount: 1n })]],
			[exit, [exitTicket(1, 2n)]],
		]
		for (const [burn, tickets] of cases) expect(() => ticketsOf([burn], tickets, a(7))).toThrow(/RPC_INCONSISTENT/)
	})

	it("accepts a settle only when the portal's ExitSettled under the ticket's exit id pays its payee, amount and label", () => {
		const portal = a(0x99)
		const log = (o: { address?: Address; exitId?: Hex; payee?: Address; amount?: bigint; label?: bigint }): Log =>
			({
				address: o.address ?? portal,
				topics: encodeEventTopics({
					abi: PROCESSOR_PORTAL_ABI,
					eventName: "ExitSettled",
					args: { payee: o.payee ?? a(7), label: o.label ?? 11n, exitId: o.exitId ?? ticketExitId(ticket(1)) },
				}),
				data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [o.amount ?? 50n, 3n, 4n]),
			}) as unknown as Log
		expect(paysTicket([log({})], portal, ticket(1))).toBe(true)
		const another = ticketExitId({ ...ticket(1), messageIndexInTx: 1 })
		for (const wrong of [{ address: a(0x98) }, { exitId: another }, { payee: a(8) }, { amount: 49n }, { label: 12n }])
			expect(paysTicket([log(wrong)], portal, ticket(1))).toBe(false)
		// An exit's settle carries label 0.
		expect(paysTicket([log({ amount: 1n, label: 0n })], portal, exitTicket(1))).toBe(true)
		expect(paysTicket([log({ amount: 1n })], portal, exitTicket(1))).toBe(false)
	})
})

describe("the epoch-proof wait", () => {
	it("times out only on a proving read, and ends after more than MAX_FAULTS failed polls in a row", () => {
		let s = { deadline: 100, faults: 0 }
		const step = (o: Observation, now: number) => {
			const r = nextPoll(s, o, now)
			s = r.state
			return r.verdict
		}
		expect([step("fault", 200), step("missing-effect", 200), step("proving", 50), step("proving", 100)]).toEqual([
			"poll",
			"poll",
			"poll",
			"timeout",
		])
		s = { deadline: 100, faults: 0 }
		const faults = Array.from({ length: MAX_FAULTS + 1 }, () => step("fault", 0))
		expect([faults.slice(0, MAX_FAULTS).every((v) => v === "poll"), faults.at(-1), step("ready", 0)]).toEqual([true, "faults", "ready"])
	})

	it("names a missing effect RPC_EVIDENCE_MISSING and a thrown read READ_FAULT when they end it", async () => {
		const io = (effect: () => Promise<boolean>): ExitIo => ({ effect, status: async () => "proving" })
		const wait = (x: ExitIo) => waitEpochProof(x, ticket(1), { deadline: Date.now() + 60_000, pollMs: 0, log: () => {} })
		await expect(wait(io(async () => false))).rejects.toThrow(/^RPC_EVIDENCE_MISSING/)
		await expect(wait(io(() => Promise.reject(new Error("503"))))).rejects.toThrow(/^READ_FAULT/)
		const ready: ExitIo = { effect: async () => true, status: async () => "ready" }
		await expect(wait(ready)).resolves.toBe("ready")
	})

	it("lasts 75 min live whatever the environment; only a rehearsal shortens it, and never to a malformed value", () => {
		const rehearse = { kind: "rehearse", manifest: "m.json" } as const
		const env = { PP_TESTNET_EPOCH_PROOF_BUDGET_MS: "40000" }
		expect([epochProofBudgetMs(LIVE, env), epochProofBudgetMs(rehearse, env), epochProofBudgetMs(rehearse, {})]).toEqual([
			EPOCH_PROOF_BUDGET_MS,
			40_000,
			EPOCH_PROOF_BUDGET_MS,
		])
		expect([EPOCH_PROOF_BUDGET_MS, epochProofBudgetMs(rehearse, { PP_TESTNET_EPOCH_PROOF_BUDGET_MS: "" })]).toEqual([
			4_500_000, 4_500_000,
		])
		for (const bad of ["0", "-1", "1e5", "40s"])
			expect(() => epochProofBudgetMs(rehearse, { PP_TESTNET_EPOCH_PROOF_BUDGET_MS: bad })).toThrow(GuardError)
	})
})
