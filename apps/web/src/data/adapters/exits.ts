/**
 * Exits for a stack build. A ragequit goes out through the connected Aztec wallet the way a claim does;
 * its tickets, their status and their settlement come from the bridge client over the manifest's RPC
 * and node; a settle sends as a bridge spend does, pinned to its sender, behind the guard. Where the enclave signer
 * co-signs exits, a collect runs the page's signer check first, and each co-signature request reaches the page's
 * verdict as a claim's signing step does.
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
import type { SignerTransport } from "@pp/bridge-core/policy-signer"
import type { Address, Hex } from "viem"
import { exitCosigner } from "#exit-cosigner"
import type { StackManifestJson } from "../../build/target"
import { registeredBy } from "../capabilities"
import { BridgeFailure } from "../errors"
import { parseAztecAddress } from "../parse"
import type { AztecPort, Deployment, ExitBody, ExitPort, ExitRow } from "../ports"
import { coalesced, joinedReports, readLimiter } from "../read-limiter"
import type { AztecAddress, ExitTicket } from "../stack-types"
import { type AztecDeps, sendThroughWallet } from "./aztec"
import type { SealerEnclave } from "./claim-s1"
import type { StackL1 } from "./l1"
import { asCollectError } from "./page-error"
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
	/**
	 * The page's enclave signer, where it co-signs exits: its check runs before each collect, and a client made here
	 * sends its co-signature requests through it (`exitClient`).
	 */
	enclave?: Pick<SealerEnclave, "tee" | "signing">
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

/**
 * The enclave signer's front for co-signature requests: each request is a signing step of `e`'s, so a front gone
 * reaches the page's verdict as it would from a seal, and an answer, a refusal included, never does.
 */
export const cosignFront =
	(e: Pick<SealerEnclave, "signing">): SignerTransport =>
	(payload) => {
		const step = e.signing()
		return step.signer(payload).catch((err: unknown) => {
			step.failed(err)
			throw err
		})
	}

/**
 * One bridge client over the manifest that keeps no journal, shared by the exits and both withdrawals. `enclave`, where
 * the build's co-signer is the enclave signer's policy, carries its requests (`cosignFront`).
 */
export function exitClient(json: StackManifestJson, enclave?: Pick<SealerEnclave, "signing">): BridgeClient {
	const manifest = parseStackManifest(json)
	const cosigner = exitCosigner(manifest, enclave && cosignFront(enclave))
	return createBridgeClient({ manifest, journal: NO_JOURNAL, timing: bridgeTiming(manifest), cosigner })
}

/** Reads in flight from the exits list, across every payee, so a long list cannot flood the RPC or the node. */
const READS_IN_FLIGHT = 4
/**
 * Listing reads and status reads take turns in two lanes (`readLimiter`), so a long listing cannot hold back the status
 * of a row already shown, nor a flood of rows a listing. Within a lane a read ranks by its amount's bit length times
 * `AGE`, less how many reads were queued before it: each bit more passes `AGE` more of the reads that came before it,
 * and no read is passed by more than `(128 + FIRST) * AGE` of those that came after it.
 */
const AGE = 256n
/** A row's first status read ranks as if its amount were 2^8 times larger: a row without a status cannot be collected. */
const FIRST = 8n
/** A payee's event scan starts before any transaction read, since a row must be listed to matter. */
const SCAN = 1n << 64n

const bitLength = (v: bigint): bigint => (v > 0n ? BigInt(v.toString(2).length) : 0n)
const largest = (group: readonly TicketEvent[]): bigint => group.reduce((m, e) => (e.body.amount > m ? e.body.amount : m), 0n)

type Collects = Pick<ExitPort, "settle" | "settleBatch" | "settleLimit">

/**
 * Collects send as a bridge spend does, pinned to their sender, behind the guard. Where the enclave signer co-signs,
 * each first runs the page's signer check, which reads the enclave's key against the pin and writes the verdict. The
 * tickets are copied before it, as the client copies them at its call.
 */
function collects(client: BridgeClient, l1: ExitDeps["l1"], enclave: ExitDeps["enclave"]): Collects {
	const checked = async () => {
		await enclave?.tee()
	}
	// `lacks`: the wallet itself answered the send without the method, as the guard heard it.
	return {
		settle: async (given, from, on) => {
			const t = { ...given }
			await checked()
			let lacks = false
			const wallet = l1.settleWallet(
				from,
				() => on.handoff(),
				() => {
					lacks = true
				},
			)
			return client.settle(t, wallet).catch((err: unknown) => {
				throw asCollectError(err, lacks)
			})
		},
		settleBatch: async (given, from, on) => {
			const ts = given.map((t) => ({ ...t }))
			await checked()
			let lacks = false
			const wallet = l1.settleWallet(
				from,
				() => on.handoff(),
				() => {
					lacks = true
				},
			)
			return client
				.settleBatch(ts, wallet, (plan) => on.plan?.(plan))
				.catch((err: unknown) => {
					throw asCollectError(err, lacks)
				})
		},
		// An unread pin leaves Collect all out, never the per-ticket collect.
		settleLimit: () => client.settleLimit().catch(() => 0),
	}
}

export function stackExits(d: ExitDeps): Pick<AztecPort, "ragequit"> & ExitPort {
	const client = d.client ?? exitClient(d.manifest, d.enclave)
	const pool = readLimiter(READS_IN_FLIGHT)
	// What the node has finalized cannot change, so it is kept for the session and never read again:
	// each payee's ticket events up to the finalized block, and each transaction's tickets from inside it.
	// A transaction's tickets are kept per payee: its group, and so its read, holds only that payee's events.
	const finalEvents = new Map<string, { from?: bigint; events: TicketEvent[] }>()
	const finalTx = new Map<string, CoreExitTicket[]>()
	const attempted = new Set<string>()
	let queued = 0n
	const byAmount = (amount: bigint, bonus = 0n) => {
		queued++
		return (bitLength(amount) + bonus) * AGE - queued
	}
	// Bumped by `forget`; a read started under an older one writes nothing back.
	let generation = 0
	const keyOf = (tx: Hex, i: number) => ({ deployment: d.deployment.id, l2TxHash: tx, messageIndexInTx: i })
	/** A transaction's rows; one whose read fails lists its events without tickets, and leaves every other row alone. */
	const rowsOf = async (payee: Address, tx: Hex, group: TicketEvent[], finalized: number, gen: number): Promise<ExitRow[]> => {
		const kept = `${payee}:${tx}`
		try {
			const read = finalTx.get(kept) ?? (await pool("list", byAmount(largest(group)), () => client.exitTicketsInTx(tx, group)))
			const rows = read.map((t): ExitRow => {
				const ticket = appTicket(t)
				const { l2TxHash: _, messageIndexInTx: __, ...body } = ticket
				return { key: keyOf(tx, t.messageIndexInTx), body, ticket }
			})
			if (gen === generation && group.every((e) => e.block <= finalized)) finalTx.set(kept, read)
			return rows
		} catch {
			return group.map(
				(e, i): ExitRow => ({
					key: { ...keyOf(tx, i), unread: payee },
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
		tickets: joinedReports(
			// A call after `forget` never joins a read started before it.
			(payee: Address) => `${generation}:${payee.toLowerCase()}`,
			async (payee: Address, report: (rows: readonly ExitRow[]) => void): Promise<ExitRow[]> => {
				const p = payee.toLowerCase() as Address
				const gen = generation
				const kept = finalEvents.get(p) ?? { events: [] }
				const read = await pool("list", SCAN, () => client.exitTicketEvents({ payee, fromBlock: kept.from }))
				const { finalized } = read
				// Hardening: an event below the cursor is one already kept, and listing it twice would break its transaction's indices.
				const events = kept.from === undefined ? read.events : read.events.filter((e) => BigInt(e.block) >= (kept.from as bigint))
				const from = BigInt(finalized) + 1n
				// Each write is its own snapshot plus what it read, so a poll that ends late only moves the cursor back.
				if (gen === generation)
					finalEvents.set(p, {
						from: kept.from !== undefined && kept.from > from ? kept.from : from,
						events: [...kept.events, ...events.filter((e) => e.block <= finalized)],
					})
				const groups = byTransaction([...kept.events, ...events])
				const heard = (rows: ExitRow[]) => {
					if (gen === generation) report(rows)
					return rows
				}
				return (await Promise.all(groups.map(([tx, group]) => rowsOf(p, tx, group, finalized, gen).then(heard)))).flat()
			},
		),
		status: coalesced(
			(t: ExitTicket) => `${generation}:${t.l2TxHash}:${t.messageIndexInTx}`,
			(t: ExitTicket) => {
				const key = `${t.l2TxHash}:${t.messageIndexInTx}`
				// Its first attempt, answered or not, is the only one that ranks as a first read.
				const rank = byAmount(t.amount, attempted.has(key) ? 0n : FIRST)
				attempted.add(key)
				return pool("status", rank, () => client.exitStatus(t))
			},
		),
		...collects(client, d.l1, d.enclave),
		forget() {
			generation++
			finalEvents.clear()
			finalTx.clear()
			attempted.clear()
		},
	}
}
