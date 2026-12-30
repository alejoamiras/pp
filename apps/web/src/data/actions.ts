/**
 * The action layer: an Aztec call goes out only when the stage's request named it and the wallet's
 * answer granted every scope it needs. A refusal throws before the port is called.
 */
import {
	type AztecAction,
	type BuildRefusal,
	buildRefusal,
	type CapabilityTargets,
	inStage,
	isBuildRefusal,
	pinScopes,
	registeredBy,
	requiredEvents,
	requiredScopes,
} from "./capabilities"
import { BridgeFailure } from "./errors"
import type { AztecPort, Stage } from "./ports"
import type { Grant } from "./wallet/types"

export class NotGrantedError extends Error {
	readonly code = "NOT_GRANTED"
	constructor(readonly action: AztecAction) {
		super(`the wallet did not grant ${action}`)
		this.name = "NotGrantedError"
	}
}

/**
 * Whether `action` may be dispatched. A `Grant` holds only requested scopes, so this is "requested and
 * granted"; the stage check keeps an action the stage never requests closed even under an odd grant.
 */
export function canDispatch(grant: Grant | null, action: AztecAction, stage: Stage, t: CapabilityTargets): boolean {
	if (grant === null || !inStage(action, stage) || buildRefusal(action, t) !== undefined) return false
	if (!registeredBy(action).every((c) => grant.contracts.includes(t[c]))) return false
	if (!requiredEvents(action, t).every((c) => grant.privateEvents.includes(c))) return false
	// Every action registers the token, which a pinned deployment pins first.
	return [...requiredScopes(action, t), ...pinScopes(t)].every((k) => grant.scopes.has(k))
}

/**
 * Why an action cannot be dispatched: the stage never requests it, the build refuses it (its pinned discovery, or no
 * exit co-signer), no Aztec wallet is connected, or its grant leaves it out.
 */
export type Refusal = "STAGE_UNSUPPORTED" | BuildRefusal | "AZTEC_NOT_CONNECTED" | "NOT_GRANTED"

/** Why `action` cannot be dispatched, for the disabled button's reason; `null` when it can. `grant` is `null` with no connection. */
export function dispatchRefusal(grant: Grant | null, action: AztecAction, stage: Stage, t: CapabilityTargets): Refusal | null {
	if (!inStage(action, stage)) return "STAGE_UNSUPPORTED"
	const refused = buildRefusal(action, t)
	if (refused !== undefined) return refused
	if (grant === null) return "AZTEC_NOT_CONNECTED"
	return canDispatch(grant, action, stage, t) ? null : "NOT_GRANTED"
}

/**
 * The actions each port member runs, the reads it makes before its handoff included; a member needs
 * every one, so a partial grant refuses here rather than in the wallet's simulation.
 */
const PORT_ACTIONS: Record<keyof AztecPort, readonly AztecAction[]> = {
	balancesByLabel: ["balances"],
	notesByLabel: ["notes"],
	publicBalance: ["publicBalance"],
	transferPrivate: ["transferPrivate", "notes"],
	// A batch sends through its single or its pair function, by the parts and their notes at the send.
	transferBatch: ["transferLabels", "transferPair", "notes"],
	unshield: ["unshield", "notes"],
	unshieldBatch: ["unshield", "unshieldPair", "notes"],
	shield: ["shield", "publicBalance"],
	ragequit: ["ragequit", "notes"],
	exitPublic: ["exitPublic", "publicBalance"],
	exitPrivate: ["exitPrivate", "notes"],
	exitPrivateBatch: ["exitPrivate", "exitPrivatePair", "notes"],
	// Its code comes back only as a private event, so without that read the page could never show it.
	openRequest: ["openRequest", "requestCodes"],
	payRequest: ["payRequest", "publicBalance"],
	requestCodes: ["requestCodes"],
	publicNotesByLabel: ["publicNotes"],
	publicNoteValues: ["publicNoteValues"],
	unshieldPublicNotes: ["unshieldPublicNotes", "publicNoteValues"],
}

/**
 * What a batch runs where the wallet seals it: `transfer_private_labels`, or `transfer_private` for one row; never the
 * pair, which such a build refuses (`sendNeedsSpendWallet`).
 */
const SEALED_BATCH: readonly AztecAction[] = ["transferLabels", "transferPrivate", "notes"]

/**
 * `port` behind the dispatch check; `refusal` is read at each call, so a new grant applies at once. A refusal of the
 * build rejects with its own code, any other with `NotGrantedError`. `sealedSends` is the build's
 * `sendNeedsSpendWallet`.
 */
export function guardAztec(port: AztecPort, refusal: (action: AztecAction) => Refusal | null, sealedSends = false): AztecPort {
	const actionsOf = (name: keyof AztecPort) => (sealedSends && name === "transferBatch" ? SEALED_BATCH : PORT_ACTIONS[name])
	const guard = <K extends keyof AztecPort>(name: K): AztecPort[K] =>
		((...args: unknown[]) => {
			for (const a of actionsOf(name)) {
				const why = refusal(a)
				if (why !== null && isBuildRefusal(why)) return Promise.reject(new BridgeFailure(why))
				if (why !== null) return Promise.reject(new NotGrantedError(a))
			}
			return (port[name] as (...a: unknown[]) => Promise<unknown>).apply(port, args)
		}) as AztecPort[K]
	return {
		balancesByLabel: guard("balancesByLabel"),
		notesByLabel: guard("notesByLabel"),
		publicBalance: guard("publicBalance"),
		transferPrivate: guard("transferPrivate"),
		transferBatch: guard("transferBatch"),
		unshield: guard("unshield"),
		unshieldBatch: guard("unshieldBatch"),
		shield: guard("shield"),
		ragequit: guard("ragequit"),
		exitPublic: guard("exitPublic"),
		exitPrivate: guard("exitPrivate"),
		exitPrivateBatch: guard("exitPrivateBatch"),
		openRequest: guard("openRequest"),
		payRequest: guard("payRequest"),
		requestCodes: guard("requestCodes"),
		publicNotesByLabel: guard("publicNotesByLabel"),
		publicNoteValues: guard("publicNoteValues"),
		unshieldPublicNotes: guard("unshieldPublicNotes"),
	}
}
