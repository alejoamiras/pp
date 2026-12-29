/** Fixture exit tickets: proving until two Aztec blocks after the burn (the epoch proof), then ready, then settled. */
import { MAX_SETTLES } from "@pp/bridge-core/batch"
import { type Address, type Hash, isAddressEqual } from "viem"
import type { ExitStatus, ExitTicket, SettleOutcome, SettlePlan } from "../stack-types"
import { BridgeFailure, ProviderError, type UiCode } from "../errors"
import type { ExitPort, ExitRow } from "../ports"
import { selectedAccount } from "./l1"
import type { FixtureExit } from "./seed"
import type { World } from "./world"
import { readGate } from "./faults"

function ticketOf(w: World, e: FixtureExit): ExitTicket {
	const base = { token: w.deployment.token, payee: e.payee, amount: e.amount, l2TxHash: e.l2TxHash, messageIndexInTx: e.messageIndexInTx }
	return e.kind === "ragequit" ? { kind: "ragequit", ...base, label: e.label } : { kind: "public", ...base }
}

const statusOf = (w: World, e: FixtureExit): ExitStatus =>
	e.settledTx ? "settled" : w.aztecBlock() >= e.readyAtAztecBlock ? "ready" : "proving"

function rowOf(w: World, e: FixtureExit): ExitRow {
	const ticket = ticketOf(w, e)
	const { l2TxHash: _, messageIndexInTx: __, ...body } = ticket
	return { key: { deployment: e.deployment, l2TxHash: e.l2TxHash, messageIndexInTx: e.messageIndexInTx }, body, ticket }
}

const exitOf = (w: World, t: Pick<ExitTicket, "l2TxHash" | "messageIndexInTx">) =>
	w.s.exits.find((x) => x.l2TxHash === t.l2TxHash && x.messageIndexInTx === t.messageIndexInTx)

export function fixtureExits(w: World): ExitPort {
	return {
		// The fixture world keeps nothing between reads.
		forget() {},
		async tickets(payee: Address) {
			await readGate(w, "tickets")
			return w.s.exits.filter((e) => isAddressEqual(e.payee, payee)).map((e) => rowOf(w, e))
		},
		async status(t) {
			await readGate(w, "tickets")
			const e = exitOf(w, t)
			if (!e) throw new BridgeFailure("TICKET_NOT_FOUND")
			return statusOf(w, e)
		},
		async settle(t, from, on) {
			const fault = w.takeFault("settle")
			if (fault !== null) throw new BridgeFailure(fault as UiCode)
			// The fixture world has no demo sender, so a demo choice names no account it would sign for.
			if (from.demo || !isAddressEqual(from.sender, selectedAccount(w))) throw new ProviderError(4100, "not the selected account")
			const e = exitOf(w, t)
			if (!e) throw new BridgeFailure("TICKET_NOT_FOUND")
			if (e.settledTx) return e.settledTx
			if (statusOf(w, e) !== "ready") throw new BridgeFailure("EXIT_NOT_READY")
			on.handoff()
			if (w.takeHang("settle")) return new Promise<never>(() => {})
			const tx: Hash = w.nextHex(32)
			w.update((s) => {
				e.settledTx = tx
				s.l1Block++
			})
			return tx
		},
		async settleBatch(ts, from, on) {
			const fault = w.takeFault("settle")
			if (fault !== null) throw new BridgeFailure(fault as UiCode)
			if (from.demo || !isAddressEqual(from.sender, selectedAccount(w))) throw new ProviderError(4100, "not the selected account")
			const exits = ts.map((t) => exitOf(w, t))
			if (exits.some((e) => e === undefined)) throw new BridgeFailure("TICKET_NOT_FOUND")
			const found = exits as FixtureExit[]
			// As the real batch: an exit still proving is left out, and nothing is sent when none is left to pay.
			const before = found.map((e): Exclude<SettlePlan, { kind: "sending" }> | undefined => {
				if (e.settledTx) return { kind: "already", tx: e.settledTx }
				return statusOf(w, e) === "ready" ? undefined : { kind: "refused" }
			})
			if (before.every((o) => o !== undefined)) return before as SettleOutcome[]
			on.plan?.(before.map((o) => o ?? { kind: "sending" }))
			on.handoff()
			if (w.takeHang("settle")) return new Promise<never>(() => {})
			const tx: Hash = w.nextHex(32)
			w.update((s) => {
				found.forEach((e, i) => {
					if (before[i] === undefined) e.settledTx = tx
				})
				s.l1Block++
			})
			return before.map((o) => o ?? { kind: "collected", tx })
		},
		settleLimit: async () => MAX_SETTLES,
	}
}
