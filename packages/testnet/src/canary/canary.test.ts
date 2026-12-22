import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { type ExitTicket, PROCESSOR_PORTAL_ABI, ticketExitId } from "@pp/bridge-core"
import { type Address, encodeAbiParameters, encodeEventTopics, type Hex, type Log } from "viem"
import { describe, expect, it } from "vitest"
import { GuardError } from "../guards"
import { scratchHome } from "../test-support"
import { assertBridgeAmount, EXIT_AMOUNT } from "./amounts"
import { canaryArgs } from "./args"
import { MAX_FAULTS } from "./poll"
import {
	EPOCH_PROOF_BUDGET_MS,
	epochProofBudgetMs,
	type ExitIo,
	nextPoll,
	type Observation,
	paysTicket,
	settleEach,
	ticketsOf,
	waitEpochProof,
} from "./exits"

const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex
const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address
const LIVE = { kind: "live" } as const
const SIGNER = "127.0.0.1:7001"

describe("canary arguments", () => {
	it("takes the signer's port with a run's sequence and post, or with --settle's burn hashes", () => {
		expect(canaryArgs(LIVE, { signer: SIGNER, "min-sequence": "7", post: h(1) }, [])).toEqual({
			kind: "run",
			minSequence: 7n,
			post: h(1),
			signerPort: 7001,
		})
		expect(canaryArgs(LIVE, { signer: "127.0.0.1:65535", settle: true }, [h(2), h(3)])).toEqual({
			kind: "settle",
			burns: [h(2), h(3)],
			signerPort: 65_535,
		})
	})

	it("refuses a --signer that is missing or is not 127.0.0.1:<port in 1..65535>, for a run and for --settle", () => {
		const bad = [undefined, true, "", "127.0.0.1", "127.0.0.1:0", "127.0.0.1:65536", "127.0.0.1:070", "localhost:7001"]
		for (const signer of [...bad, "127.0.0.2:7001", "signer.example:7001", " 127.0.0.1:7001", "[::1]:7001"])
			for (const [values, rest] of [
				[{ "min-sequence": "7", post: h(1) }, []],
				[{ settle: true }, [h(2)]],
			] as const)
				expect(() => canaryArgs(LIVE, { ...values, signer }, rest), String(signer)).toThrow(
					expect.objectContaining({ guard: "argv", message: expect.stringMatching(/^argv: --signer takes 127\.0\.0\.1:<port>/) }),
				)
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
			const run = () => canaryArgs((mode ?? LIVE) as never, { ...values, signer: SIGNER }, rest)
			expect(run).toThrow(GuardError)
			expect(run).not.toThrow(/SENTINEL|0x1234/)
		}
	})

	it("refuses bad arguments before it loads the file or reads a key", async () => {
		const cli = fileURLToPath(new URL("../cli/canary.ts", import.meta.url))
		const home = scratchHome()
		const out = await new Promise<{ code: number | null; text: string }>((resolve, reject) => {
			const child = spawn(process.execPath, [cli, "missing.json", "--signer", SIGNER, "--settle", "SENTINEL-NOT-A-HASH"], {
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

	// No unit drives the command to its key read (it needs an enclave and a bot), so its source is held instead.
	it("reads a run's keys only in the function it hands attachKeyless, after the bot's record and the deadline", () => {
		const cli = readFileSync(fileURLToPath(new URL("../cli/canary.ts", import.meta.url)), "utf8")
		expect(cli.match(/readKeys\(/g)).toHaveLength(2)
		expect(cli).toMatch(/attachKeyless\(\{[^{}]*\}, \(\) =>\s*readKeys\(RUN_KEYS\.canary,/)
		const at = ["screenable(", "refuseShortBridge(", "attachKeyless("].map((s) => cli.indexOf(s))
		expect(
			at.every((i, n) => i > 0 && (n === 0 || i > (at[n - 1] ?? 0))),
			String(at),
		).toBe(true)
	})

	it("lists --settle's burns when the file cannot load, before any report exists", async () => {
		const cli = fileURLToPath(new URL("../cli/canary.ts", import.meta.url))
		const out = await new Promise<{ code: number | null; text: string }>((resolve, reject) => {
			const child = spawn(process.execPath, [cli, "missing.json", "--signer", SIGNER, "--settle", h(2), h(3)], {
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
	it("refuses a bridged amount that leaves the ragequit nothing after the screened exit", () => {
		expect(() => assertBridgeAmount({ bridge: EXIT_AMOUNT + 1n })).not.toThrow()
		expect(() => assertBridgeAmount({ bridge: EXIT_AMOUNT })).toThrow(
			expect.objectContaining({ guard: "amounts", message: expect.stringMatching(/amounts\.bridge must exceed 1/) }),
		)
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

	it("fails SETTLED_EVENT on a settling transaction with no ExitSettled for the ticket, before the after-settle checks", async () => {
		const handed: Hex[] = []
		const io = { settle: async () => h(0xe1), receipt: async () => ({ logs: [] }) as never }
		const run = settleEach(io, a(0x99), [ticket(1)], async (_, tx) => void handed.push(tx))
		await expect(run).rejects.toMatchObject({ errorClass: "SETTLED_EVENT" })
		expect(handed).toEqual([])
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
