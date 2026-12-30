/**
 * The capability request for each deployment stage, built from the deployment's addresses, and the
 * scopes each app action needs. Exact addresses and function names only: the app never asks for `"*"`.
 *
 * Placement follows the wallet's routing: `#[external("utility")]` reads under `simulation.utilities`;
 * public views, and the claim's preflight of the fee contract's `sponsor_unconditionally` alone, under
 * `simulation.transactions`, where the page asks for no send, since it simulates none; sends, and that
 * call, which rides in each of them, under `transaction`. The fee
 * contract is called, never registered, so it stays out of `contracts`. A private-event read asks for its
 * contract under `data`, which aztec.js 6.0.0 scopes per contract, not per event.
 */
import type { BuildCode, PageOffers } from "./errors"
import type { LabelSpends } from "./labels"
import type { AztecAddress } from "./stack-types"
import type { Stage } from "./ports"
import { type ScopeBucket, scopeKey } from "./wallet/grant"

export interface CapabilityTargets {
	readonly hub: AztecAddress
	readonly token: AztecAddress
	readonly sponsoredFpc: AztecAddress
	/**
	 * The deployment's claims publish an S1, which their transaction emits through the token's `emit_validity`; so do
	 * its ragequit's and its private send's.
	 */
	readonly claimS1?: boolean
	/** The wallet's discovery is pinned to S1s: the pin's scopes, and the actions refused for it. */
	readonly pin?: PinPolicy
	/**
	 * The build bundles no exit co-signer, so nothing it sends could leave to Ethereum: it reads only, and refuses every
	 * send before any wallet request.
	 */
	readonly noExitCosigner?: true
}

/** Why the build refuses an action before any wallet request: its pinned discovery, or no exit co-signer. */
export type BuildRefusal = BuildCode

const BUILD_REFUSALS: Record<BuildRefusal, true> = {
	READ_ONLY: true,
	EXITS_UNAVAILABLE: true,
	UNSIGNED_OUTPUTS: true,
	REQUESTS_UNPAYABLE: true,
}

/** Whether `code` is a refusal of the build's own, which no grant changes. */
export const isBuildRefusal = (code: string): code is BuildRefusal => Object.hasOwn(BUILD_REFUSALS, code)

/**
 * A pinned deployment's rules, from `#discovery-pin`. Pinned, the wallet stores a protected output only under an S1 of
 * the pinned link, so a send whose transaction publishes none is refused: its outputs would never show.
 */
export interface PinPolicy {
	/** In this policy and in no build without one: the bundle check's positive control. */
	readonly marker: string
	/** The token's utility functions that write and read the pin; the connect request asks for both. */
	readonly functions: readonly string[]
	readonly refused: Readonly<Partial<Record<AztecAction, BuildRefusal>>>
}

export interface FunctionScope {
	contract: AztecAddress
	function: string
}

export interface DataScope {
	type: "data"
	privateEvents: { contracts: AztecAddress[] }
}

export interface TransactionScope {
	type: "transaction"
	scope: FunctionScope[]
}

export type Capability =
	| { type: "accounts"; canGet: true; canCreateAuthWit: false }
	| { type: "contracts"; contracts: AztecAddress[]; canRegister: true; canGetMetadata: true }
	| { type: "simulation"; transactions: { scope: FunctionScope[] }; utilities: { scope: FunctionScope[] } }
	| TransactionScope
	| DataScope

export interface Manifest {
	version: "1.0"
	metadata: { name: "pp"; version: string }
	/** `transaction` only where the build sends, `data` only from a stage with a private-event read. */
	capabilities: Capability[]
}

/** Everything the app does on Aztec; dispatch refuses an action whose scopes were not all granted. */
export type AztecAction =
	| "balances"
	| "notes"
	| "claim"
	| "ragequit"
	| "publicBalance"
	| "transferPrivate"
	| "transferLabels"
	| "transferPair"
	| "unshield"
	| "unshieldPair"
	| "exitPublic"
	| "exitPrivate"
	| "exitPrivatePair"
	| "shield"
	| "openRequest"
	| "payRequest"
	| "requestCodes"
	| "publicNotes"
	| "publicNoteValues"
	| "unshieldPublicNotes"

/** The app's own contracts, the only ones it registers with the wallet. */
export type AppContract = "hub" | "token"
interface ActionSpec {
	stage: Stage
	/** Where `fn` lives. */
	contract: AppContract
	/** For `events`, the event read: the grant covers every event of `contract`. */
	fn: string
	kind: "utility" | "view" | "send" | "events"
	/** Every contract the call runs, so the wallet must have registered: a hub call that moves the token runs the token too. */
	registers: readonly AppContract[]
}

const TOKEN = ["token"] as const
const BOTH = ["hub", "token"] as const

/** In request order. */
const ACTIONS: Record<AztecAction, ActionSpec> = {
	balances: { stage: "2a", contract: "token", fn: "private_balances_by_label", kind: "utility", registers: TOKEN },
	notes: { stage: "2a", contract: "token", fn: "private_notes_by_label", kind: "utility", registers: TOKEN },
	claim: { stage: "2a", contract: "hub", fn: "claim_from_pool", kind: "send", registers: BOTH },
	ragequit: { stage: "2a", contract: "hub", fn: "ragequit", kind: "send", registers: BOTH },
	publicBalance: { stage: "2b", contract: "token", fn: "balance_of_public", kind: "view", registers: TOKEN },
	transferPrivate: { stage: "2b", contract: "token", fn: "transfer_private", kind: "send", registers: TOKEN },
	transferLabels: { stage: "2b", contract: "token", fn: "transfer_private_labels", kind: "send", registers: TOKEN },
	transferPair: { stage: "2b", contract: "token", fn: "transfer_private_pair", kind: "send", registers: TOKEN },
	unshield: { stage: "2b", contract: "token", fn: "unshield", kind: "send", registers: TOKEN },
	unshieldPair: { stage: "2b", contract: "token", fn: "unshield_pair", kind: "send", registers: TOKEN },
	shield: { stage: "2c", contract: "token", fn: "shield", kind: "send", registers: TOKEN },
	openRequest: { stage: "2c", contract: "token", fn: "open_request", kind: "send", registers: TOKEN },
	payRequest: { stage: "2c", contract: "token", fn: "pay_request", kind: "send", registers: TOKEN },
	requestCodes: { stage: "2c", contract: "token", fn: "RequestOpened", kind: "events", registers: TOKEN },
	publicNotes: { stage: "2c", contract: "token", fn: "public_note_balances_by_label", kind: "utility", registers: TOKEN },
	publicNoteValues: { stage: "2c", contract: "token", fn: "public_notes_by_label", kind: "utility", registers: TOKEN },
	unshieldPublicNotes: { stage: "2c", contract: "token", fn: "unshield_public_notes", kind: "send", registers: TOKEN },
	exitPublic: { stage: "2d", contract: "hub", fn: "exit_public", kind: "send", registers: BOTH },
	exitPrivate: { stage: "2e", contract: "hub", fn: "exit_private", kind: "send", registers: BOTH },
	exitPrivatePair: { stage: "2e", contract: "hub", fn: "exit_private_pair", kind: "send", registers: BOTH },
}

const STAGE_ORDER: Record<Stage, number> = { "2a": 0, "2b": 1, "2c": 2, "2d": 3, "2e": 4 }
const SPONSOR = "sponsor_unconditionally"
/** The token's call that publishes a transaction's S1, after its own calls; a send like the action it rides in. */
const EMIT_S1 = "emit_validity"

/** The sends whose transaction publishes an S1 where claims publish one. */
const WITH_S1: ReadonlySet<AztecAction> = new Set([
	"claim",
	"ragequit",
	"transferPrivate",
	"transferLabels",
	"exitPrivate",
	"exitPrivatePair",
])

/**
 * The spends a pin lets out only where the wallet seals them, which needs claims that publish an S1, each with the
 * refusal it reads as elsewhere: a private send's outputs would never show, and a private exit would find no
 * co-signature at its collect.
 */
const SEALED_SPENDS: ReadonlyMap<AztecAction, BuildRefusal> = new Map([
	["transferPrivate", "UNSIGNED_OUTPUTS"],
	["transferLabels", "UNSIGNED_OUTPUTS"],
	["exitPrivate", "EXITS_UNAVAILABLE"],
	["exitPrivatePair", "EXITS_UNAVAILABLE"],
])

/** The token calls `action`'s send adds beside its own: `emit_validity` for one of `WITH_S1` where claims publish an S1. */
const ridersOf = (action: AztecAction, t: CapabilityTargets): FunctionScope[] =>
	WITH_S1.has(action) && t.claimS1 === true ? [{ contract: t.token, function: EMIT_S1 }] : []

export const inStage = (action: AztecAction, stage: Stage): boolean => STAGE_ORDER[ACTIONS[action].stage] <= STAGE_ORDER[stage]

/**
 * Why the build refuses `action` outright, whatever the wallet grants; `undefined` when it does not. Without an exit
 * co-signer it refuses every send. A pin lets a private send or a private exit out only where the wallet seals it,
 * which needs claims that publish an S1.
 */
export const buildRefusal = (
	action: AztecAction,
	t: Pick<CapabilityTargets, "pin" | "noExitCosigner" | "claimS1">,
): BuildRefusal | undefined =>
	(t.noExitCosigner && ACTIONS[action].kind === "send" ? "READ_ONLY" : undefined) ??
	t.pin?.refused[action] ??
	(t.pin && t.claimS1 !== true ? SEALED_SPENDS.get(action) : undefined)

/**
 * Whether the build only reads: one without an exit co-signer could let no money out, so it takes none in. It refuses
 * every send (`buildRefusal`), and with them the bridge's claim, which closes the bridge itself, and the pool deposit.
 */
export const readsOnly = (t: Pick<CapabilityTargets, "noExitCosigner">): boolean => t.noExitCosigner === true

/**
 * Which spends a label's allow-list state opens the build offers: a pin refuses Unshield, and Send and the private
 * withdrawal unless the wallet seals them under the ASP's signed record.
 */
export const labelSpendsOf = (t: Pick<CapabilityTargets, "pin" | "noExitCosigner" | "claimS1">): LabelSpends => ({
	send: buildRefusal("transferPrivate", t) === undefined,
	unshield: buildRefusal("unshield", t) === undefined,
	exit: offersPrivateExits(t),
})

/**
 * Whether the build's private send goes out only through a wallet that builds and seals each of its transactions
 * (`sealSpendRequest`): where its claims publish an S1.
 */
export const sendNeedsSpendWallet = (t: Pick<CapabilityTargets, "claimS1" | "pin" | "noExitCosigner">): boolean =>
	t.claimS1 === true && labelSpendsOf(t).send

/** What the build's page offers of the actions its sentences name (`pageMessageOf`). */
export function pageOffers(t: Pick<CapabilityTargets, "pin" | "noExitCosigner" | "claimS1">): PageOffers {
	const { send, unshield, exit } = labelSpendsOf(t)
	return {
		exits: offersExits(t),
		privateExits: exit,
		ragequit: offersRagequit(t),
		send,
		unshield,
		requests: buildRefusal("openRequest", t) === undefined,
	}
}

/**
 * What the grant must allow for `action`'s button to open, first refusal first: its own action, and for Request a
 * payment the read of its codes too, a private event read a wallet can withhold alone.
 */
export const grantNeeds = (action: AztecAction): readonly AztecAction[] =>
	action === "openRequest" ? ["openRequest", "requestCodes"] : [action]

/**
 * Whether the build offers the withdrawal from a public balance, and with it, where no pin stands, the private ones:
 * without an exit co-signer it refuses every exit, and a pin refuses this one alone (`offersPrivateExits`). The
 * ragequit is `offersRagequit`'s.
 */
export const offersExits = (t: Pick<CapabilityTargets, "pin" | "noExitCosigner">): boolean => buildRefusal("exitPublic", t) === undefined

/**
 * Whether the build offers the private withdrawals from a label, one label or a pair: a pin lets them out only where
 * the wallet seals them, as a private send.
 */
export const offersPrivateExits = (t: Pick<CapabilityTargets, "pin" | "noExitCosigner" | "claimS1">): boolean =>
	buildRefusal("exitPrivate", t) === undefined

/**
 * Whether the build's private withdrawals go out only through a wallet that builds and seals each (`sealSpendRequest`):
 * where its claims publish an S1.
 */
export const exitNeedsSpendWallet = (t: Pick<CapabilityTargets, "claimS1" | "pin" | "noExitCosigner">): boolean =>
	t.claimS1 === true && offersPrivateExits(t)

/** Whether the build offers the ragequit: a pin that refuses the withdrawals can still let it through. */
export const offersRagequit = (t: Pick<CapabilityTargets, "pin" | "noExitCosigner">): boolean => buildRefusal("ragequit", t) === undefined

/**
 * Whether the build's ragequit goes out only through a wallet that builds and seals it (`sealSpendRequest`), from an
 * account the wallet holds for the bridge: where its claims publish an S1.
 */
export const ragequitNeedsSpendWallet = (t: Pick<CapabilityTargets, "claimS1" | "pin" | "noExitCosigner">): boolean =>
	t.claimS1 === true && offersRagequit(t)

/** Whether the build collects exits on Ethereum: wherever it offers one, since every exit it offers settles there. */
export const offersCollect = (t: Pick<CapabilityTargets, "pin" | "noExitCosigner" | "claimS1">): boolean =>
	offersExits(t) || offersPrivateExits(t) || offersRagequit(t)

/**
 * Whether the build's collects wait until Ethereum has finalized each exit's proof: where its claims publish an S1, its
 * co-signer is the enclave signer's policy, which co-signs only an archive L1 has finalized.
 */
export const collectsAfterFinality = (t: Pick<CapabilityTargets, "claimS1" | "pin" | "noExitCosigner">): boolean =>
	t.claimS1 === true && offersCollect(t)

function actionsOf(stage: Stage): AztecAction[] {
	return (Object.keys(ACTIONS) as AztecAction[]).filter((a) => inStage(a, stage))
}

/**
 * The function scopes one action needs, each as `scopeKey`; a send also needs the sponsor's call, and the claim also
 * its simulation alone, which its preflight runs (`preflightPayload`).
 */
export function requiredScopes(action: AztecAction, t: CapabilityTargets): string[] {
	const { contract, fn, kind } = ACTIONS[action]
	const at = t[contract]
	if (kind === "events") return []
	if (kind === "utility") return [scopeKey("simulation.utilities", at, fn)]
	if (kind === "view") return [scopeKey("simulation.transactions", at, fn)]
	const sent = (c: AztecAddress, f: string): string => scopeKey("transaction", c, f)
	const preflight = action === "claim" ? [scopeKey("simulation.transactions", t.sponsoredFpc, SPONSOR)] : []
	return [sent(at, fn), ...ridersOf(action, t).map((r) => sent(r.contract, r.function)), sent(t.sponsoredFpc, SPONSOR), ...preflight]
}

/** The contracts whose private events `action` reads, which the grant's `privateEvents` must list. */
export function requiredEvents(action: AztecAction, t: CapabilityTargets): AztecAddress[] {
	const { contract, kind } = ACTIONS[action]
	return kind === "events" ? [t[contract]] : []
}

/** The contracts `action`'s call registers: its send registers exactly these, and the granted `contracts` must list every one. */
export const registeredBy = (action: AztecAction): readonly AppContract[] => ACTIONS[action].registers

const inBucket = (bucket: ScopeBucket, kind: ActionSpec["kind"]): boolean =>
	bucket === "simulation.utilities" ? kind === "utility" : bucket === "transaction" ? kind === "send" : kind === "view"

function scopesIn(bucket: ScopeBucket, stage: Stage, t: CapabilityTargets): FunctionScope[] {
	const out: FunctionScope[] = []
	// The build refuses some actions outright, so it never asks for them.
	const asked = actionsOf(stage).filter((a) => buildRefusal(a, t) === undefined)
	for (const a of asked) {
		const { contract, fn, kind } = ACTIONS[a]
		if (!inBucket(bucket, kind)) continue
		out.push({ contract: t[contract], function: fn })
		// A rider two sends share is asked for once.
		if (kind === "send")
			out.push(...ridersOf(a, t).filter((r) => !out.some((s) => s.contract === r.contract && s.function === r.function)))
	}
	if (bucket === "simulation.utilities") out.push(...(t.pin?.functions ?? []).map((f) => ({ contract: t.token, function: f })))
	// The sponsor rides in each send, and the claim's preflight simulates its call alone, so a build that asks for no
	// send asks for it neither.
	else if (asked.some((a) => ACTIONS[a].kind === "send")) out.push({ contract: t.sponsoredFpc, function: SPONSOR })
	return out
}

/** The scope keys the discovery pin's calls need, each as `scopeKey`; none where nothing is pinned. */
export const pinScopes = (t: Pick<CapabilityTargets, "token" | "pin">): string[] =>
	(t.pin?.functions ?? []).map((f) => scopeKey("simulation.utilities", t.token, f))

/** The request a wallet sees at connect for `stage`. */
export function stageManifest(stage: Stage, t: CapabilityTargets): Manifest {
	const sends = scopesIn("transaction", stage, t)
	const events = [...new Set(actionsOf(stage).flatMap((a) => requiredEvents(a, t)))]
	return {
		version: "1.0",
		metadata: { name: "pp", version: "0.1.0" },
		capabilities: [
			{ type: "accounts", canGet: true, canCreateAuthWit: false },
			{ type: "contracts", contracts: [t.hub, t.token], canRegister: true, canGetMetadata: true },
			{
				type: "simulation",
				transactions: { scope: scopesIn("simulation.transactions", stage, t) },
				utilities: { scope: scopesIn("simulation.utilities", stage, t) },
			},
			// A build that sends nothing asks for no transaction at all: what an empty scope allows is the wallet's reading.
			...(sends.length === 0 ? [] : [{ type: "transaction", scope: sends } as const]),
			...(events.length === 0 ? [] : [{ type: "data", privateEvents: { contracts: events } } as const]),
		],
	}
}
