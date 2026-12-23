import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { lookUpL1ToL2MessageWitness } from "@aztec-labs/stdlib/messaging"
import type { ExecutionPayload } from "@aztec-labs/stdlib/tx"
import { changeCommitment, deriveClaimSalt } from "@pp/bridge-spec"
import { claimNullifier } from "@pp/bridge-spec/aztec"
import { tokenBridgeHubArtifact } from "../artifacts"
import { l1ToL2MessageReadiness, type MessageReadinessNode } from "../l1-to-l2-readiness"
import { guarded } from "./boundary"
import { BridgeClientError } from "./errors"
import { outputSeedCapsule } from "../output-seed"
import { callPayload, sponsored } from "./payload"
import { type SessionPool, useSession } from "./session"
import type { Hex } from "viem"
import type { BridgeReceipt } from "./types"

export type ClaimDeployment = { id: string; hub: string; token: string }

export type ClaimNode = MessageReadinessNode & Pick<AztecNode, "getL1ToL2MessageMembershipWitness" | "findLeavesIndexes">

/** Whether a bridge's message is on the tree unconsumed, not there yet, or consumed by its claim. */
export type ClaimState = "found" | "missing" | "nullified"

export type WaitClaimableOptions = { forceBlock?: () => Promise<void>; signal?: AbortSignal }

const POLL_MS = 1_500

function delay(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason)
		const done = () => {
			clearTimeout(timer)
			reject(signal?.reason)
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", done)
			resolve()
		}, ms)
		signal?.addEventListener("abort", done, { once: true })
	})
}

/** `p`, or the signal's reason as soon as it aborts, so a stalled read cannot outlive a cancel. `p` is always observed. */
export function abortable<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return p
	return new Promise((resolve, reject) => {
		const done = () => reject(signal.reason)
		p.then(resolve, reject).finally(() => signal.removeEventListener("abort", done))
		if (signal.aborted) return done()
		signal.addEventListener("abort", done, { once: true })
	})
}

/**
 * Resolves once the bridge's message can be consumed: the latest block's message tree has passed
 * its leaf. `forceBlock` is for bare harnesses whose chain has no heartbeat.
 * @throws the signal's reason, translated at the boundary, once `o.signal` aborts
 */
export function waitClaimable(node: MessageReadinessNode, r: BridgeReceipt, o: WaitClaimableOptions = {}): Promise<void> {
	return guarded(async () => {
		const { messageKey } = r
		for (;;) {
			o.signal?.throwIfAborted()
			const ready = await abortable(l1ToL2MessageReadiness(node, messageKey), o.signal)
			if (ready && ready.anchor >= ready.checkpoint) return
			if (o.forceBlock) await abortable(o.forceBlock(), o.signal)
			await delay(POLL_MS, o.signal)
		}
	})
}

/**
 * The message's state for `recipient`'s claim, read against the hub-siloed consumption nullifier
 * (`claimNullifier`). No balance fallback: a claimed note later spent would read as unclaimed.
 */
export async function claimState(
	node: ClaimNode,
	hub: string,
	r: Pick<BridgeReceipt, "messageKey">,
	claimSalt: bigint,
	recipient: string,
): Promise<ClaimState> {
	const consumed = await claimNullifier(hub, r.messageKey, claimSalt, recipient)
	return (await lookUpL1ToL2MessageWitness(node as AztecNode, Fr.fromString(r.messageKey), consumed, "latest")).type
}

/** The commitment of the owned note whose nullifier is `nullifier`. */
async function spentCommitmentOf(pool: SessionPool, nullifier: bigint): Promise<bigint> {
	for (const n of await pool.notes()) if ((await pool.nullifierOf(n.commitment)) === nullifier) return n.commitment
	throw new BridgeClientError("NOTE_NOT_FOUND")
}

/**
 * What a claim of `r` commits to, as the hub's `claim_from_pool` takes it and a claims S1 request lists it: the claim
 * salt (secret: never log it), the pool change opening's label and precommitment, and the receipt's nullifier, amount
 * and L1→L2 message. The claim's recipient is the account that sends it.
 */
export type ClaimDraft = {
	claimSalt: bigint
	label: bigint
	changePrecommitment: bigint
	nullifier: bigint
	amount: bigint
	messageKey: Hex
	leafIndex: bigint
}

async function draftOf(d: ClaimDeployment, s: unknown, r: BridgeReceipt): Promise<ClaimDraft> {
	const { session, secrets } = useSession(s, d.id)
	const { nullifier, amount, leafIndex, messageKey, changeCommitment: committed } = r
	const spent = await spentCommitmentOf(session.pool, nullifier)
	// The bridge spends the note in the transaction that emits the receipt's event, so its receipt holds the change.
	const opening = await session.pool.changeOpening(nullifier, r.l1TxHash)
	if (changeCommitment(opening.precommitment, opening.label) !== committed) throw new BridgeClientError("OPENING_MISMATCH")
	const claimSalt = deriveClaimSalt(secrets.claimKey, spent)
	return { claimSalt, label: opening.label, changePrecommitment: opening.precommitment, nullifier, amount, messageKey, leafIndex }
}

/**
 * `r`'s claim as `claimCall` sends it, for the claims S1 request of the transaction that carries it. The claim salt
 * derives inside the session from the spent note, and the change opening comes from the pool, so it works after a
 * reload and from a fresh device.
 * @throws BridgeClientError `NOTE_NOT_FOUND` when no owned note has `r.nullifier`; `OPENING_MISMATCH` when the pool's
 *   change opening does not commit to `r.changeCommitment`
 */
export function claimInputOf(d: ClaimDeployment, s: unknown, r: BridgeReceipt): Promise<ClaimDraft> {
	return guarded(() => draftOf(d, s, r))
}

/**
 * The hub call that claims `r` to the account that sends it, with no fee payment: the caller merges
 * it, alone or beside other claims, with the payment it sends. Its arguments are `claimInputOf`'s. The payload
 * carries the salt: never log it.
 * @throws BridgeClientError as `claimInputOf`
 */
export function claimCall(d: ClaimDeployment, s: unknown, r: BridgeReceipt): Promise<ExecutionPayload> {
	return guarded(async () => {
		const c = await draftOf(d, s, r)
		const token = AztecAddress.fromStringUnsafe(d.token)
		const args = [token, c.amount, c.nullifier, c.changePrecommitment, c.label, c.claimSalt, c.leafIndex]
		const hub = AztecAddress.fromStringUnsafe(d.hub)
		return callPayload(tokenBridgeHubArtifact, hub, "claim_from_pool", args, [outputSeedCapsule(token)])
	})
}

/** `claimCall` paid by the SponsoredFPC, for the recipient's wallet to send alone; it throws as `claimCall` does. */
export function claimPayload(d: ClaimDeployment, s: unknown, r: BridgeReceipt): Promise<ExecutionPayload> {
	return guarded(async () => sponsored(await claimCall(d, s, r)))
}
