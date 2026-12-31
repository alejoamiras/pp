/**
 * The capability request for each deployment stage, built from the deployment's addresses, and the
 * scopes each app action needs. Exact addresses and function names only: the app never asks for `"*"`.
 *
 * Placement follows the wallet's routing: `#[external("utility")]` reads under `simulation.utilities`;
 * the claim's preflight of the fee contract's `sponsor_unconditionally` alone under `simulation.transactions`, where
 * the page asks for no send, since it simulates none; sends, and that call, which rides in each of them, under
 * `transaction`. The fee contract is called, never registered, so it stays out of `contracts`.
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
	/** The hub is checked, so the token's discovery stores a protected output only under an S1: the actions refused for it. */
	readonly checkedHub?: CheckedHubPolicy
	/**
	 * The build bundles no exit co-signer, so nothing it sends could leave to Ethereum: it reads only, and refuses every
	 * send before any wallet request.
	 */
	readonly noExitCosigner?: true
}

/** Why the build refuses an action before any wallet request: its checked hub, or no exit co-signer. */
export type BuildRefusal = BuildCode

const BUILD_REFUSALS: Record<BuildRefusal, true> = {
	READ_ONLY: true,
	EXITS_UNAVAILABLE: true,
	UNSIGNED_OUTPUTS: true,
}

/** Whether `code` is a refusal of the build's own, which no grant changes. */
export const isBuildRefusal = (code: string): code is BuildRefusal => Object.hasOwn(BUILD_REFUSALS, code)

/**
 * A checked hub's rules, from `#checked-hub`. Its token's discovery stores a protected output only under an S1 of the
 * link the hub names, so a send whose transaction publishes none is refused: its outputs would never show.
 */
export interface CheckedHubPolicy {
	/** In this policy and in no build without one: the bundle check's positive control. */
	readonly marker: string
	readonly refused: Readonly<Partial<Record<AztecAction, BuildRefusal>>>
}

export interface FunctionScope {
	contract: AztecAddress
	function: string
}

export interface TransactionScope {
	type: "transaction"
	scope: FunctionScope[]
}

export type Capability =
	| { type: "accounts"; canGet: true; canCreateAuthWit: false }
	| { type: "contracts"; contracts: AztecAddress[]; canRegister: true; canGetMetadata: true }
	| { type: "simulation"; transactions?: { scope: FunctionScope[] }; utilities: { scope: FunctionScope[] } }
	| TransactionScope

export interface Manifest {
	version: "1.0"
	metadata: { name: "pp"; version: string }
	/** `transaction` and `simulation.transactions` only where the build sends. */
	capabilities: Capability[]
}

/** Everything the app does on Aztec; dispatch refuses an action whose scopes were not all granted. */
export type AztecAction =
	| "balances"
	| "notes"
	| "claim"
	| "ragequit"
	| "transferPrivate"
	| "transferLabels"
	| "transferPair"
	| "exitPrivate"
	| "exitPrivatePair"

/** The app's own contracts, the only ones it registers with the wallet. */
export type AppContract = "hub" | "token"
interface ActionSpec {
	stage: Stage
	/** Where `fn` lives. */
	contract: AppContract
	fn: string
	kind: "utility" | "send"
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
	transferPrivate: { stage: "2b", contract: "token", fn: "transfer_private", kind: "send", registers: TOKEN },
	transferLabels: { stage: "2b", contract: "token", fn: "transfer_private_labels", kind: "send", registers: TOKEN },
	transferPair: { stage: "2b", contract: "token", fn: "transfer_private_pair", kind: "send", registers: TOKEN },
	exitPrivate: { stage: "2e", contract: "hub", fn: "exit_private", kind: "send", registers: BOTH },
	exitPrivatePair: { stage: "2e", contract: "hub", fn: "exit_private_pair", kind: "send", registers: BOTH },
}

const STAGE_ORDER: Record<Stage, number> = { "2a": 0, "2b": 1, "2e": 4 }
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
 * The spends a checked hub lets out only where the wallet seals them, which needs claims that publish an S1, each with the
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
 * co-signer it refuses every send. A checked hub lets a private send or a private exit out only where the wallet seals it,
 * which needs claims that publish an S1.
 */
export const buildRefusal = (
	action: AztecAction,
	t: Pick<CapabilityTargets, "checkedHub" | "noExitCosigner" | "claimS1">,
): BuildRefusal | undefined =>
	(t.noExitCosigner && ACTIONS[action].kind === "send" ? "READ_ONLY" : undefined) ??
	t.checkedHub?.refused[action] ??
	(t.checkedHub && t.claimS1 !== true ? SEALED_SPENDS.get(action) : undefined)

/**
 * Whether the build only reads: one without an exit co-signer could let no money out, so it takes none in. It refuses
 * every send (`buildRefusal`), and with them the bridge's claim, which closes the bridge itself, and the pool deposit.
 */
export const readsOnly = (t: Pick<CapabilityTargets, "noExitCosigner">): boolean => t.noExitCosigner === true

/**
 * Which spends a label's allow-list state opens the build offers: a checked hub refuses Send and the private
 * withdrawal unless the wallet seals them under the ASP's signed record.
 */
export const labelSpendsOf = (t: Pick<CapabilityTargets, "checkedHub" | "noExitCosigner" | "claimS1">): LabelSpends => ({
	send: buildRefusal("transferPrivate", t) === undefined,
	exit: offersPrivateExits(t),
})

/**
 * Whether the build's private send goes out only through a wallet that builds and seals each of its transactions
 * (`sealSpendRequest`): where its claims publish an S1.
 */
export const sendNeedsSpendWallet = (t: Pick<CapabilityTargets, "claimS1" | "checkedHub" | "noExitCosigner">): boolean =>
	t.claimS1 === true && labelSpendsOf(t).send

/** What the build's page offers of the actions its sentences name (`pageMessageOf`). */
export function pageOffers(t: Pick<CapabilityTargets, "checkedHub" | "noExitCosigner" | "claimS1">): PageOffers {
	const { send, exit } = labelSpendsOf(t)
	return {
		privateExits: exit,
		ragequit: offersRagequit(t),
		send,
	}
}

/**
 * Whether the build offers the private withdrawals from a label, one label or a pair: a checked hub lets them out only where
 * the wallet seals them, as a private send.
 */
export const offersPrivateExits = (t: Pick<CapabilityTargets, "checkedHub" | "noExitCosigner" | "claimS1">): boolean =>
	buildRefusal("exitPrivate", t) === undefined

/**
 * Whether the build's private withdrawals go out only through a wallet that builds and seals each (`sealSpendRequest`):
 * where its claims publish an S1.
 */
export const exitNeedsSpendWallet = (t: Pick<CapabilityTargets, "claimS1" | "checkedHub" | "noExitCosigner">): boolean =>
	t.claimS1 === true && offersPrivateExits(t)

/** Whether the build offers the ragequit: a checked hub that refuses the withdrawals can still let it through. */
export const offersRagequit = (t: Pick<CapabilityTargets, "checkedHub" | "noExitCosigner">): boolean =>
	buildRefusal("ragequit", t) === undefined

/**
 * Whether the build's ragequit goes out only through a wallet that builds and seals it (`sealSpendRequest`), from an
 * account the wallet holds for the bridge: where its claims publish an S1.
 */
export const ragequitNeedsSpendWallet = (t: Pick<CapabilityTargets, "claimS1" | "checkedHub" | "noExitCosigner">): boolean =>
	t.claimS1 === true && offersRagequit(t)

/** Whether the build collects exits on Ethereum: wherever it offers one, since every exit it offers settles there. */
export const offersCollect = (t: Pick<CapabilityTargets, "checkedHub" | "noExitCosigner" | "claimS1">): boolean =>
	offersPrivateExits(t) || offersRagequit(t)

/**
 * Whether the build's collects wait until Ethereum has finalized each exit's proof: where its claims publish an S1, its
 * co-signer is the enclave signer's policy, which co-signs only an archive L1 has finalized.
 */
export const collectsAfterFinality = (t: Pick<CapabilityTargets, "claimS1" | "checkedHub" | "noExitCosigner">): boolean =>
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
	if (kind === "utility") return [scopeKey("simulation.utilities", at, fn)]
	const sent = (c: AztecAddress, f: string): string => scopeKey("transaction", c, f)
	const preflight = action === "claim" ? [scopeKey("simulation.transactions", t.sponsoredFpc, SPONSOR)] : []
	return [sent(at, fn), ...ridersOf(action, t).map((r) => sent(r.contract, r.function)), sent(t.sponsoredFpc, SPONSOR), ...preflight]
}

/** The contracts `action`'s call registers: its send registers exactly these, and the granted `contracts` must list every one. */
export const registeredBy = (action: AztecAction): readonly AppContract[] => ACTIONS[action].registers

const inBucket = (bucket: ScopeBucket, kind: ActionSpec["kind"]): boolean =>
	bucket === "simulation.utilities" ? kind === "utility" : bucket === "transaction" && kind === "send"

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
	// The sponsor rides in each send, and only the claim's preflight simulates its call, alone.
	const sponsors =
		bucket === "transaction"
			? asked.some((a) => ACTIONS[a].kind === "send")
			: bucket === "simulation.transactions" && asked.includes("claim")
	if (sponsors) out.push({ contract: t.sponsoredFpc, function: SPONSOR })
	return out
}

/** The request a wallet sees at connect for `stage`. */
export function stageManifest(stage: Stage, t: CapabilityTargets): Manifest {
	const sends = scopesIn("transaction", stage, t)
	const simulated = scopesIn("simulation.transactions", stage, t)
	return {
		version: "1.0",
		metadata: { name: "pp", version: "0.1.0" },
		capabilities: [
			{ type: "accounts", canGet: true, canCreateAuthWit: false },
			{ type: "contracts", contracts: [t.hub, t.token], canRegister: true, canGetMetadata: true },
			{
				type: "simulation",
				...(simulated.length === 0 ? {} : { transactions: { scope: simulated } }),
				utilities: { scope: scopesIn("simulation.utilities", stage, t) },
			},
			// A build that sends nothing asks for no transaction or dry run at all: what an empty scope allows is the wallet's reading.
			...(sends.length === 0 ? [] : [{ type: "transaction", scope: sends } as const]),
		],
	}
}
