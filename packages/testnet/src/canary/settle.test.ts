import { BridgeClientError, type ExitTicket, PROCESSOR_PORTAL_ABI, ticketExitId } from "@pp/bridge-core"
import { readFileSync } from "node:fs"
import { type Address, encodeAbiParameters, encodeEventTopics, type Hex, type Log } from "viem"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { CanaryError, CanaryReport } from "../report"
import { scratchHome } from "../test-support"
import { type ExitContext, unsettledOf } from "./context"
import type { CosignSeen } from "./cosign-checks"
import { SETTLE_RESERVE_MS } from "./deadline"
import { epochThenSettle, settleListed } from "./settle"

const S1_SIGNER: Address = `0x${"51".repeat(20)}`
/** Node faults the next effect reads throw before one answers. */
const effectFaults = vi.hoisted(() => ({ left: 0 }))
vi.mock("@pp/bridge-core/tx-effect", async (actual) => ({
	...(await actual<typeof import("@pp/bridge-core/tx-effect")>()),
	receiptFor: async () => {
		if (effectFaults.left-- > 0) throw new Error("fetch failed")
		return { txEffect: {} }
	},
}))
vi.mock("@pp/bridge-core/settle-request", async (actual) => ({
	...(await actual<typeof import("@pp/bridge-core/settle-request")>()),
	s1In: async () => ({}),
}))
vi.mock("@pp/bridge-core/validity-request", async (actual) => ({
	...(await actual<typeof import("@pp/bridge-core/validity-request")>()),
	s1Signer: () => ({ address: `0x${"51".repeat(20)}` }),
}))
/** Each settle's replay, in settle order; `ExitAlreadyPaid` once these run out. */
const replays = vi.hoisted(() => [] as string[])
vi.mock("./cosign-checks", async (actual) => ({
	...(await actual<typeof import("./cosign-checks")>()),
	checkAfterSettle: async () => ({ replay: replays.shift() ?? "ExitAlreadyPaid" }),
}))

/** Each epoch-proof wait's deadline, in order. */
const deadlines = vi.hoisted(() => [] as number[])
vi.mock("./exits", async (actual) => {
	const real = await actual<typeof import("./exits")>()
	return {
		...real,
		waitEpochProof: (io: unknown, t: unknown, o: { deadline: number }) => {
			deadlines.push(o.deadline)
			return real.waitEpochProof(io as never, t as never, o as never)
		},
	}
})

const h = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`
const PAYEE: Address = `0x${"77".repeat(20)}`
const PORTAL: Address = `0x${"99".repeat(20)}`
const SENDER: Address = `0x${"88".repeat(20)}`

const exitTicket = (tx: number, amount = 1n): ExitTicket => ({
	kind: "public",
	token: h(9),
	payee: PAYEE,
	amount,
	l2TxHash: h(tx),
	messageIndexInTx: 0,
})

const settledLog = (t: ExitTicket): Log =>
	({
		address: PORTAL,
		topics: encodeEventTopics({
			abi: PROCESSOR_PORTAL_ABI,
			eventName: "ExitSettled",
			args: { payee: t.payee, label: 0n, exitId: ticketExitId(t) },
		}),
		data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [t.amount, 3n, 4n]),
	}) as unknown as Log

/**
 * The chain as `--settle` reads it: the tickets the node shows, the owner's balance, and the portal, whose settle of a
 * ticket already paid returns the transaction that paid it (as bridge-core's does), sending nothing new. A new send goes
 * through the run's checking sender, which records what its checks saw and the hash its send returned. For a ticket in
 * `raced` the send threw and another payer's settle landed; in `stolen` this run's send went out but the client returns
 * another payer's transaction; in `refusedCheck` the checks failed, and the client reports the wallet's error as
 * `UNCERTAIN`; in `replaced` the receipt the wait returns is a replacement's. `credit` is what the owner receives per
 * settle.
 */
function chain(o: { credit?: (t: ExitTicket) => bigint; raced?: Hex[]; stolen?: Hex[]; refusedCheck?: Hex[]; replaced?: Hex[] } = {}) {
	const credit = o.credit ?? ((t: ExitTicket) => t.amount)
	const tickets: ExitTicket[] = []
	const paid = new Map<string, Hex>()
	const byL1 = new Map<Hex, ExitTicket>()
	let balance = 0n
	let sends = 0
	const order: Hex[] = []
	let seen = new Map<string, CosignSeen>()
	let refused = new Map<string, unknown>()
	const paidReads: string[] = []
	const client = {
		exitTickets: async () => [...tickets],
		exitStatus: async (t: ExitTicket) => (paid.has(t.l2TxHash) ? "settled" : "ready"),
		settle: async (t: ExitTicket) => {
			const done = paid.get(t.l2TxHash)
			if (done) return done
			const exitId = ticketExitId(t)
			if (o.refusedCheck?.includes(t.l2TxHash)) {
				refused.set(exitId.toLowerCase(), new CanaryError("FAILED", "COSIGN_CHECK", "the co-signature recovers another key"))
				throw new BridgeClientError("UNCERTAIN")
			}
			const l1 = h(0x1000 + sends + 1)
			const sent = o.stolen?.includes(t.l2TxHash) ? h(0xbeef) : l1
			if (!o.raced?.includes(t.l2TxHash))
				seen.set(exitId.toLowerCase(), { exitId, checkpoint: 14n, cosigner: S1_SIGNER, sent: [sent] } as CosignSeen)
			order.push(t.l2TxHash)
			sends += 1
			paid.set(t.l2TxHash, l1)
			byL1.set(l1, t)
			balance += credit(t)
			return l1
		},
	}
	return {
		tickets,
		/** The block each paid-before read named. */
		paidReads,
		sends: () => sends,
		order,
		/** One `--settle` of `listed`, as the CLI builds it; resolves to its error class, or PASS. */
		/** As a run settles its burns, holding each S1 to `s1From`, when that is given. */
		settle: async (
			listed: Hex[],
			until?: number,
			s1From?: Address,
		): Promise<{
			outcome: string
			exitClass?: string
			settled: Set<string>
			message?: string
			report: () => Record<string, unknown>
		}> => {
			seen = new Map()
			refused = new Map()
			const c = {
				d: { bridge: { portal: PORTAL, token: h(9) }, pool: { asset: `0x${"ab".repeat(20)}` } },
				l1: {
					readContract: async (r: { functionName: string; args?: readonly Hex[]; blockTag?: string }) => {
						if (r.functionName !== "exitPaid") return balance
						paidReads.push(r.blockTag ?? "latest")
						return [...byL1.values()].some((t) => ticketExitId(t) === r.args?.[0])
					},
					waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
						const t = byL1.get(hash) as ExitTicket
						return { transactionHash: o.replaced?.includes(t.l2TxHash) ? h(0xcafe) : hash, logs: [settledLog(t)] }
					},
				},
				node: { getTxReceipt: async () => ({ txEffect: { l2ToL1Msgs: [1n] } }) },
				client,
				sender: { account: { address: SENDER } },
				seen,
				refused,
				payee: PAYEE,
				report: new CanaryReport(scratchHome(), { command: "canary", target: "own", l1ChainId: 11155111 }),
				burns: listed.map((txHash) => ({ txHash })),
				settled: new Set<string>(),
				epochProofBudgetMs: 60_000,
				until,
				log: () => {},
			} as unknown as ExitContext
			const run = s1From
				? epochThenSettle(
						c,
						tickets.filter((t) => listed.includes(t.l2TxHash)),
						s1From,
					)
				: settleListed(c)
			const failure = await run.then(
				() => undefined,
				(e: { errorClass?: string; exitClass?: string; message?: string }) => e,
			)
			return {
				outcome: failure?.errorClass ?? (failure ? "Error" : "PASS"),
				exitClass: failure?.exitClass,
				settled: c.settled,
				message: failure?.message,
				report: () => JSON.parse(readFileSync(c.report.flush(), "utf8")),
			}
		},
	}
}

/** Collects what the run prints to stdout until the test ends. */
function printed(): string[] {
	const out: string[] = []
	const write = vi.spyOn(process.stdout, "write").mockImplementation((line) => out.push(String(line)) > 0)
	onTestFinished(() => write.mockRestore())
	return out
}

describe("canary --settle", () => {
	it("lists the burns not yet settled in their order, matching a settled hash in any letter case", () => {
		const upper = h(10).toUpperCase().replace("0X", "0x") as Hex
		const burns = [{ txHash: h(3) }, { txHash: upper }, { txHash: h(2) }]
		expect(unsettledOf({ burns, settled: new Set([h(10)]) })).toEqual([h(3), h(2)])
	})

	it("names the burns it found tickets for, settles each, then fails naming the burn without one", async () => {
		const out = printed()
		const ch = chain()
		ch.tickets.push(exitTicket(1))
		const run = await ch.settle([h(1), h(2)])
		expect([run.outcome, [...run.settled], ch.sends()]).toEqual(["TICKET_NOT_FOUND", [h(1)], 1])
		expect(out.filter((l) => l.includes('"event":"tickets"'))).toEqual([`{"event":"tickets","burns":"${h(1)}"}\n`])
	})

	it("names a listed burn paid before this run with its amount and exit id and skips it, apart from the settles it checks", async () => {
		const out = printed()
		const ch = chain()
		ch.tickets.push(exitTicket(1, 5n))
		expect((await ch.settle([h(1)])).outcome).toBe("PASS")
		ch.tickets.push(exitTicket(2, 3n))
		const run = await ch.settle([h(1), h(2)])
		expect([run.outcome, [...run.settled].sort(), ch.sends()]).toEqual(["PASS", [h(1), h(2)], 2])
		const report = run.report()
		const settles = (report.settles as { l2TxHash: Hex; exitId: Hex }[]).map(({ l2TxHash, exitId }) => ({ l2TxHash, exitId }))
		// A keyless reader asks the portal whether each exit id is paid.
		expect([report.paidBefore, settles, report.balanceDelta]).toEqual([
			[{ l2TxHash: h(1), amount: "5", exitId: ticketExitId(exitTicket(1, 5n)) }],
			[{ l2TxHash: h(2), exitId: ticketExitId(exitTicket(2, 3n)) }],
			"3",
		])
		// Final, so no reorg can unpay a burn this run skipped.
		expect(new Set(ch.paidReads)).toEqual(new Set(["finalized"]))
		expect(out.filter((l) => l.includes('"event":"paidBefore"'))).toEqual([
			`{"event":"paidBefore","l2TxHash":"${h(1)}","amount":"5"}\n`,
		])
	})

	it("ends PAID_BEFORE, not as a pass, when every listed burn with a ticket was paid before it, and TICKET_NOT_FOUND over that", async () => {
		printed()
		const ch = chain()
		ch.tickets.push(exitTicket(1))
		expect((await ch.settle([h(1)])).outcome).toBe("PASS")
		const again = await ch.settle([h(1)])
		expect([again.outcome, again.exitClass, again.message, ch.sends()]).toEqual([
			"PAID_BEFORE",
			"PAID_BEFORE",
			`PAID_BEFORE: every listed burn with a ticket was paid before this run, so none was settled and checked here: ${h(1)}`,
			1,
		])
		expect((await ch.settle([h(1), h(5)])).outcome).toBe("TICKET_NOT_FOUND")
	})

	it("still fails SETTLED_UNCHECKED for a ticket open at its start that it settled without its checks", async () => {
		printed()
		const ch = chain({ raced: [h(2)] })
		ch.tickets.push(exitTicket(1))
		expect((await ch.settle([h(1)])).outcome).toBe("PASS")
		ch.tickets.push(exitTicket(2))
		const run = await ch.settle([h(1), h(2)])
		expect(run.outcome).toBe("SETTLED_UNCHECKED")
		expect(run.message).toMatch(new RegExp(`L2 tx ${h(2)} settled in 0x0+1002 without this run's checks`))
	})

	it("fails SETTLED_UNCHECKED when the transaction that paid is not one this run's checked send returned", async () => {
		printed()
		const ch = chain({ stolen: [h(1)] })
		ch.tickets.push(exitTicket(1))
		const run = await ch.settle([h(1)])
		expect([run.outcome, run.settled.size]).toEqual(["SETTLED_UNCHECKED", 0])
	})

	it("fails SETTLED_UNCHECKED when the receipt the wait returns is a replacement's, not the checked send's", async () => {
		printed()
		const ch = chain({ replaced: [h(1)] })
		ch.tickets.push(exitTicket(1))
		const run = await ch.settle([h(1)])
		expect([run.outcome, run.settled.size]).toEqual(["SETTLED_UNCHECKED", 0])
	})

	it("fails with the settle's own check, not the client's UNCERTAIN, when a check refused the send", async () => {
		printed()
		const ch = chain({ refusedCheck: [h(1)] })
		ch.tickets.push(exitTicket(1))
		const run = await ch.settle([h(1)])
		expect([run.outcome, run.message, ch.sends()]).toEqual(["COSIGN_CHECK", "COSIGN_CHECK: the co-signature recovers another key", 0])
	})

	it("absorbs a node fault reading a burn's S1 before its epoch-proof wait", async () => {
		printed()
		const ch = chain()
		ch.tickets.push(exitTicket(1))
		effectFaults.left = 1
		expect((await ch.settle([h(1)])).outcome).toBe("PASS")
	})

	it("in a run, fails S1_SIGNER before any wait or settle when another key than --signer's signed a burn's S1", async () => {
		printed()
		const ch = chain()
		ch.tickets.push(exitTicket(1))
		expect((await ch.settle([h(1)], undefined, S1_SIGNER)).outcome).toBe("PASS")
		ch.tickets.push(exitTicket(2))
		deadlines.length = 0
		const other = await ch.settle([h(2)], undefined, `0x${"52".repeat(20)}`)
		expect([other.outcome, other.message, ch.sends()]).toEqual([
			"S1_SIGNER",
			`S1_SIGNER: L2 tx ${h(2)}'s S1 was signed by ${S1_SIGNER}, not by --signer's 0x${"52".repeat(20)}`,
			1,
		])
		expect(deadlines, "no epoch-proof wait started").toEqual([])
	})

	it("settles the smallest burn first, and fails COSIGN_CHECK when no settle's replay was refused as a second payment", async () => {
		printed()
		const ch = chain()
		ch.tickets.push(exitTicket(1, 9n), exitTicket(2, 1n))
		expect([(await ch.settle([h(1), h(2)])).outcome, ch.order]).toEqual(["PASS", [h(2), h(1)]])
		ch.tickets.push(exitTicket(3), exitTicket(4))
		replays.push("ExceedsReserve", "ExceedsReserve")
		const run = await ch.settle([h(3), h(4)])
		expect([run.outcome, run.settled.size, run.message]).toEqual([
			"COSIGN_CHECK",
			2,
			"COSIGN_CHECK: no settle's replay met the Outbox's or the portal's refusal of a second payment",
		])
	})

	it("waits for the epoch proof up to --until less the settles' reserve, past its own budget", async () => {
		printed()
		const ch = chain()
		ch.tickets.push(exitTicket(1))
		deadlines.length = 0
		const until = Date.now() + 3 * 60 * 60_000
		expect((await ch.settle([h(1)], until)).outcome).toBe("PASS")
		expect(deadlines).toEqual([until - SETTLE_RESERVE_MS])
	})

	it("fails BALANCE_DELTA when the owner's balance moved by other than what the settles paid", async () => {
		printed()
		const ch = chain({ credit: () => 0n })
		ch.tickets.push(exitTicket(1), exitTicket(2))
		const run = await ch.settle([h(1), h(2)])
		expect([run.outcome, run.settled.size, run.message]).toEqual([
			"BALANCE_DELTA",
			2,
			"BALANCE_DELTA: the owner received 0, the settles paid 2",
		])
	})
})
