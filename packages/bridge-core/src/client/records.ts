import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { claimSecretHash, deriveClaimSalt } from "@pp/bridge-spec"
import { bridgeMessageKey } from "@pp/bridge-spec/aztec"
import { latestMined, observe, pendingStep } from "./attempts"
import { guarded } from "./boundary"
import { type ClaimNode, type ClaimState, claimState } from "./claim"
import type { FinalWindows } from "./final-windows"
import { Journal, type JournalRecord, type KeyValueStore } from "./journal"
import { bridgedReceipts, type ResolverClient, type ResolverDeployment, resolveNullifier } from "./resolve"
import { type SessionPool, type SessionSecrets, useSession } from "./session"
import type { BridgeReceipt, BridgeRecordView, BridgeStep } from "./types"

export type RecordsContext = {
	deployment: ResolverDeployment & { id: string; hub: string }
	reader: ResolverClient
	node: ClaimNode
	store: KeyValueStore
	/** The client's finalized portal windows, which each record's resolve reads above. */
	windows?: FinalWindows
}

type Ctx = RecordsContext & { journal: Journal; secrets: SessionSecrets }

const lastHash = (r: JournalRecord) => {
	const hash = r.attempts.findLast((a) => a.l1TxHash)?.l1TxHash
	return hash ? { l1TxHash: hash } : {}
}

const STEP_OF_CLAIM = { found: "claimable", missing: "mined", nullified: "claimed" } as const

type Unclaimed = Exclude<ClaimState, "nullified">

/** An unclaimed bridge `recover` found: `mined` until its message can be consumed on Aztec, then `claimable`. */
export type RecoveredBridge = BridgeReceipt & { id: string; step: (typeof STEP_OF_CLAIM)[Unclaimed] }

async function viewOf(c: Ctx, record: JournalRecord, spentCommitment: bigint): Promise<BridgeRecordView> {
	const claimSalt = deriveClaimSalt(c.secrets.claimKey, spentCommitment)
	const secretHash = await claimSecretHash(claimSalt, AztecAddress.fromStringUnsafe(record.recipient))
	const observed = await Promise.all(record.attempts.map((a) => observe(c.reader, a)))
	const mined = latestMined(observed)
	const intent = { nullifier: record.nullifier, amount: record.amount, secretHash }
	const r = await resolveNullifier(c.reader, c.deployment, intent, mined !== undefined, mined?.block, c.windows)
	const base = {
		id: await c.journal.id(record.nullifier),
		nullifier: record.nullifier,
		recipient: AztecAddress.fromStringUnsafe(record.recipient),
		amount: record.amount,
	}
	// The resolver answers `inconsistent` only after an attempt of ours succeeded: that one went through, unread.
	if (r.kind === "inconsistent" && mined) return { ...base, l1TxHash: mined.hash, step: { error: "MINED_UNREAD" } }
	if (r.kind !== "bridged") {
		const step: BridgeStep =
			r.kind === "open"
				? pendingStep(
						record,
						observed.map((o) => o.state),
					)
				: { error: r.kind === "elsewhere" ? "CONSUMED_ELSEWHERE" : "RPC_INCONSISTENT" }
		return { ...base, ...lastHash(record), step }
	}
	const state = await claimState(c.node, c.deployment.hub, r.receipt, claimSalt, record.recipient)
	return { ...base, l1TxHash: r.receipt.l1TxHash, step: STEP_OF_CLAIM[state], receipt: r.receipt }
}

/**
 * The session's journal records, pending ones included, each with its step derived from the chain:
 * `submitted`, `mined`, `claimable`, `claimed` (then deleted; a failed delete reports it again), or
 * an error. A reload reads these before offering a bridge, so it never offers a second bridge of a
 * note already sent. A record that no longer opens is skipped and kept.
 */
export function records(ctx: RecordsContext, s: unknown): Promise<BridgeRecordView[]> {
	return guarded(async () => {
		const { session, secrets } = useSession(s, ctx.deployment.id)
		const c: Ctx = { ...ctx, secrets, journal: new Journal(ctx.store, secrets.journal, ctx.deployment.id) }
		const views: BridgeRecordView[] = []
		for (const note of await session.pool.notes()) {
			const { record } = await c.journal.read(await session.pool.nullifierOf(note.commitment))
			if (record) views.push(await viewOf(c, record, note.commitment))
		}
		// After every read, and a failed delete only keeps the record, so no claim is dropped unreported.
		for (const v of views) if (v.step === "claimed") await c.journal.remove(v.nullifier).catch(() => {})
		return views
	})
}

/** The claim state of `r` when it is `who`'s bridge of the note with `commitment` and not yet claimed; else undefined. */
async function unclaimedState(
	ctx: RecordsContext,
	claimKey: Uint8Array,
	who: AztecAddress,
	r: BridgeReceipt,
	commitment: bigint,
): Promise<Unclaimed | undefined> {
	const claimSalt = deriveClaimSalt(claimKey, commitment)
	const expected = await bridgeMessageKey(ctx.deployment, r, await claimSecretHash(claimSalt, who))
	if (expected.toLowerCase() !== r.messageKey.toLowerCase()) return undefined
	const state = await claimState(ctx.node, ctx.deployment.hub, r, claimSalt, who.toString())
	return state === "nullified" ? undefined : state
}

async function spentNotes(pool: SessionPool): Promise<Map<bigint, bigint>> {
	const spent = new Map<bigint, bigint>()
	for (const n of await pool.notes()) if (n.status === "spent") spent.set(await pool.nullifierOf(n.commitment), n.commitment)
	return spent
}

/**
 * `recipient`'s unclaimed bridges of the session's spent notes, from chain data and the signature
 * alone: each portal event whose message, under the session's salt for that note and `recipient`,
 * is the event's own. Ids equal `records()`'s for the same nullifier, and each step is the one `records()`
 * gives a journal record in the same claim state.
 */
export function recover(ctx: RecordsContext, s: unknown, recipient: AztecAddress): Promise<RecoveredBridge[]> {
	return guarded(async () => {
		const { session, secrets } = useSession(s, ctx.deployment.id)
		const who = AztecAddress.fromStringUnsafe(String(recipient.toString()))
		const journal = new Journal(ctx.store, secrets.journal, ctx.deployment.id)
		const spent = await spentNotes(session.pool)
		const found: RecoveredBridge[] = []
		for (const r of await bridgedReceipts(ctx.reader, ctx.deployment, [...spent.keys()])) {
			const commitment = spent.get(r.nullifier)
			const state = commitment === undefined ? undefined : await unclaimedState(ctx, secrets.claimKey, who, r, commitment)
			if (state) found.push({ ...r, id: await journal.id(r.nullifier), step: STEP_OF_CLAIM[state] })
		}
		return found
	})
}
