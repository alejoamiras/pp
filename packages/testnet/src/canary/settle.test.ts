import { type ExitTicket, PROCESSOR_PORTAL_ABI, ticketExitId } from "@pp/bridge-core"
import { type Address, encodeAbiParameters, encodeEventTopics, type Hex, type Log } from "viem"
import { describe, expect, it, vi } from "vitest"
import { CanaryReport } from "../report"
import { scratchHome } from "../test-support"
import { type ExitContext, unsettledOf } from "./context"
import { settleListed } from "./settle"

const h = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`
const PAYEE: Address = `0x${"77".repeat(20)}`
const PORTAL: Address = `0x${"99".repeat(20)}`

const exitTicket = (tx: number): ExitTicket => ({
	kind: "public",
	token: h(9),
	payee: PAYEE,
	amount: 1n,
	l2TxHash: h(tx),
	messageIndexInTx: 0,
})

/**
 * The chain as `--settle` reads it: the tickets the node shows, and the portal, whose settle of a ticket
 * already paid returns the transaction that paid it (as bridge-core's does), sending nothing new.
 */
function chain() {
	const tickets: ExitTicket[] = []
	const paid = new Map<string, Hex>()
	let sends = 0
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
	const byL1 = new Map<Hex, ExitTicket>()
	const client = {
		exitTickets: async () => [...tickets],
		exitStatus: async (t: ExitTicket) => (paid.has(t.l2TxHash) ? "settled" : "ready"),
		settle: async (t: ExitTicket) => {
			let l1 = paid.get(t.l2TxHash)
			if (!l1) {
				l1 = h(0x1000 + ++sends)
				paid.set(t.l2TxHash, l1)
				byL1.set(l1, t)
			}
			return l1
		},
	}
	return {
		tickets,
		sends: () => sends,
		/** One `--settle` of `listed`, as the CLI builds it; resolves to its error class, or PASS. */
		settle: async (listed: Hex[]): Promise<{ outcome: string; settled: Set<string> }> => {
			const c = {
				d: { bridge: { portal: PORTAL } },
				l1: {
					waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => ({ logs: [settledLog(byL1.get(hash) as ExitTicket)] }),
				},
				node: { getTxReceipt: async () => ({ txEffect: { l2ToL1Msgs: [1n] } }) },
				client,
				sender: {},
				payee: PAYEE,
				report: new CanaryReport(scratchHome(), { command: "canary", target: "own", l1ChainId: 11155111 }),
				burns: listed.map((txHash) => ({ txHash })),
				settled: new Set<string>(),
				epochProofBudgetMs: 60_000,
				log: () => {},
			} as unknown as ExitContext
			const outcome = await settleListed(c).then(
				() => "PASS",
				(e: { errorClass?: string }) => e.errorClass ?? "Error",
			)
			return { outcome, settled: c.settled }
		},
	}
}

describe("canary --settle", () => {
	it("lists the burns not yet settled in their order, matching a settled hash in any letter case", () => {
		const upper = h(10).toUpperCase().replace("0X", "0x") as Hex
		const burns = [{ txHash: h(3) }, { txHash: upper }, { txHash: h(2) }]
		expect(unsettledOf({ burns, settled: new Set([h(10)]) })).toEqual([h(3), h(2)])
	})

	it("names the burns it found tickets for, settles each, then fails naming the burn without one", async () => {
		const ch = chain()
		ch.tickets.push(exitTicket(1))
		const out: string[] = []
		const write = vi.spyOn(process.stdout, "write").mockImplementation((line) => out.push(String(line)) > 0)
		const run = await ch.settle([h(1), h(2)]).finally(() => write.mockRestore())
		expect([run.outcome, [...run.settled], ch.sends()]).toEqual(["TICKET_NOT_FOUND", [h(1)], 1])
		expect(out.filter((l) => l.includes('"event":"tickets"'))).toEqual([`{"event":"tickets","burns":"${h(1)}"}\n`])
	})

	it("ends a later --settle of the same list on the chain's state, whether the missing ticket appeared or not", async () => {
		const ch = chain()
		ch.tickets.push(exitTicket(1))
		await ch.settle([h(1), h(2)])
		// Still missing: the settled burn is taken from the transaction that paid it, and only the other is named.
		const again = await ch.settle([h(1), h(2)])
		expect([again.outcome, [...again.settled], ch.sends()]).toEqual(["TICKET_NOT_FOUND", [h(1)], 1])
		ch.tickets.push(exitTicket(2))
		const last = await ch.settle([h(1), h(2)])
		expect([last.outcome, [...last.settled].sort(), ch.sends()]).toEqual(["PASS", [h(1), h(2)], 2])
	})
})
