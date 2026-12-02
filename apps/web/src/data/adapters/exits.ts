/**
 * Exits for a stack build. A ragequit goes out through the connected Aztec wallet the way a claim does;
 * its tickets, their status and their settlement come from the bridge client over the manifest's RPC
 * and node; a settle sends as a bridge spend does, pinned to its sender, behind the guard.
 */
import {
	type BridgeClient,
	byTransaction,
	type ExitTicket as CoreExitTicket,
	createBridgeClient,
	type KeyValueStore,
	parseStackManifest,
	ragequitChunks,
	type TicketEvent,
} from "@pp/bridge-core"
import type { Hex } from "viem"
import type { StackManifestJson } from "../../build/target"
import { registeredBy } from "../capabilities"
import { BridgeFailure } from "../errors"
import { parseAztecAddress } from "../parse"
import type { AztecPort, Deployment, ExitBody, ExitPort, ExitRow } from "../ports"
import { readLimiter } from "../read-limiter"
import type { AztecAddress, ExitTicket } from "../stack-types"
import { type AztecDeps, sendThroughWallet } from "./aztec"
import type { StackL1 } from "./l1"
import { asPageError } from "./page-error"
import { bridgeTiming } from "./timing"

export interface ExitDeps {
	/** As the build inlined it; parsed again here with the schema the build parsed it with. */
	manifest: StackManifestJson
	deployment: Pick<Deployment, "id">
	aztec: AztecDeps
	/** A label's note values as the connected wallet reports them when called. */
	notes: AztecPort["notesByLabel"]
	l1: Pick<StackL1, "settleWallet">
	/** Tests pass their own; otherwise one over the manifest. */
	client?: BridgeClient
}

/** The exits client reads and settles tickets and never writes a bridge record. */
const NO_JOURNAL: KeyValueStore = {
	getItem: () => null,
	setItem: () => {
		throw new Error("the exits client keeps no journal")
	},
	removeItem: () => {},
}

function appTicket(t: CoreExitTicket): ExitTicket {
	const token = parseAztecAddress(t.token)
	if (token === null) throw new BridgeFailure("RPC_INCONSISTENT")
	return { ...t, token }
}

/** An event's body under the deployment's token, which the client matched every listed event against. */
const bodyUnder = (token: AztecAddress, b: TicketEvent["body"]): ExitBody => ({ ...b, token })

/** One bridge client over the manifest that keeps no journal, shared by the exits and both withdrawals. */
export function exitClient(json: StackManifestJson): BridgeClient {
	const manifest = parseStackManifest(json)
	return createBridgeClient({ manifest, journal: NO_JOURNAL, timing: bridgeTiming(manifest) })
}

/** Reads in flight from the exits list, across every payee, so a long list cannot flood the RPC or the node. */
const READS_IN_FLIGHT = 4
/** Above every u128 amount: a row must be listed before any status read matters. */
const LISTING_RANK = 1n << 128n

export function stackExits(d: ExitDeps): Pick<AztecPort, "ragequit"> & ExitPort {
	const client = d.client ?? exitClient(d.manifest)
	const pool = readLimiter(READS_IN_FLIGHT)
	// What the node has finalized cannot change, so it is kept for the session and never read again:
	// each payee's ticket events up to the finalized block, and each transaction's tickets from inside it.
	const finalEvents = new Map<string, { from?: bigint; events: TicketEvent[] }>()
	const finalTx = new Map<Hex, CoreExitTicket[]>()
	const keyOf = (tx: Hex, i: number) => ({ deployment: d.deployment.id, l2TxHash: tx, messageIndexInTx: i })
	/** A transaction's rows; one whose read fails lists its events without tickets, and leaves every other row alone. */
	const rowsOf = async (tx: Hex, group: TicketEvent[], finalized: number): Promise<ExitRow[]> => {
		try {
			const read = finalTx.get(tx) ?? (await pool(LISTING_RANK, () => client.exitTicketsInTx(tx, group)))
			const rows = read.map((t): ExitRow => {
				const ticket = appTicket(t)
				const { l2TxHash: _, messageIndexInTx: __, ...body } = ticket
				return { key: keyOf(tx, t.messageIndexInTx), body, ticket }
			})
			if (group.every((e) => e.block <= finalized)) finalTx.set(tx, read)
			return rows
		} catch {
			return group.map(
				(e, i): ExitRow => ({
					key: { ...keyOf(tx, i), unread: true },
					body: bodyUnder(d.aztec.deployment.token, e.body),
					ticket: null,
				}),
			)
		}
	}
	return {
		async ragequit(from, { payee, label, amount }, on) {
			// The burn takes the label's largest notes until the amount, so only a descending prefix of the
			// notes as they are now burns with no change.
			const [chunk, ...more] = ragequitChunks(await d.notes(from, label), amount)
			if (chunk === undefined || more.length > 0) throw new BridgeFailure("NO_EXACT_CHUNKS")
			const payload = await client.ragequitPayload({ payee, amount: chunk, label })
			return sendThroughWallet(d.aztec, {
				epoch: on.epoch,
				from,
				payload,
				contracts: registeredBy("ragequit"),
				handoff: () => on.handoff(),
				sent: () => on.sent?.(),
			})
		},
		async tickets(payee) {
			const kept = finalEvents.get(payee.toLowerCase()) ?? { events: [] }
			const { events, finalized } = await client.exitTicketEvents({ payee, fromBlock: kept.from })
			const from = BigInt(finalized) + 1n
			finalEvents.set(payee.toLowerCase(), {
				from: kept.from !== undefined && kept.from > from ? kept.from : from,
				events: [...kept.events, ...events.filter((e) => e.block <= finalized)],
			})
			const groups = byTransaction([...kept.events, ...events])
			return (await Promise.all(groups.map(([tx, group]) => rowsOf(tx, group, finalized)))).flat()
		},
		status: (t) => pool(t.amount, () => client.exitStatus(t)),
		settle: (t, from, on) =>
			client
				.settle(
					t,
					d.l1.settleWallet(from, () => on.handoff()),
				)
				.catch((err: unknown) => {
					throw asPageError(err)
				}),
	}
}
