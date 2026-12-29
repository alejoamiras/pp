/**
 * The screened spends' calls, with no error translation: a wallet builds a screened intent's payload from this entry
 * without bundling the client's error boundary and the pool client behind it, and a page builds the same payload to
 * check the wallet's. The intent's kind and part count fix the call, and the parts' order, the unused slots and each
 * label's path are fixed here, so both sides build the same bytes.
 */
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { ExecutionPayload } from "@aztec-labs/stdlib/tx"
import { exitContentV1, type LabelPath, MAX_DEPTH } from "@pp/bridge-spec"
import { type AspSnapshot, pathFor } from "@pp/label-paths"
import type { Address } from "viem"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "../artifacts"
import { outputSeedCapsule } from "../output-seed"
import { MAX_SEND_LABELS, type SpendIntentV1 } from "../wallet-schema"
import type { ClientDeployment } from "./deployment"
import { callPayload, sponsored } from "./payload"
import { assertExitPayee } from "./ragequit-payload"

/** An intent the ASP's record screens: a transfer from one label or several, or an exit. */
export type ScreenedIntent = Exclude<SpendIntentV1, { kind: "ragequit" }>

/** Each label's path in the record's tree, keyed by label. */
export type LabelPaths = ReadonlyMap<bigint, LabelPath>

/**
 * `parts` in ascending label order, the one order an intent carries and a payload is built in.
 * @throws Error `repeated label` when two parts share a label
 */
export function ascendingParts<P extends { label: bigint }>(parts: readonly P[]): P[] {
	const sorted = [...parts].sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0))
	if (sorted.some((p, i) => i > 0 && p.label === sorted[i - 1]!.label)) throw new Error("repeated label")
	return sorted
}

/** The labels `intent` spends, in its order. */
export const labelsOf = (intent: ScreenedIntent): bigint[] =>
	intent.kind === "screened" ? [BigInt(intent.label)] : intent.parts.map((p) => BigInt(p.label))

/** Each of `labels`' path in `snapshot` (label-paths' `pathFor`): all from one tree; `undefined` if one is unlisted. */
export function labelPathsIn(snapshot: AspSnapshot, labels: readonly bigint[]): LabelPaths | undefined {
	const paths = new Map<bigint, LabelPath>()
	for (const label of labels) {
		const path = pathFor(snapshot, label)
		if (!path) return undefined
		paths.set(label, path)
	}
	return paths
}

const pathArg = (p: LabelPath) => ({ index: p.index, depth: p.depth, siblings: [...p.siblings] })

const pathOf = (paths: LabelPaths, label: bigint): LabelPath => {
	const path = paths.get(label)
	if (!path) throw new Error("no path for a label")
	return path
}

/**
 * The token's `transfer_private` of `amount` under `label` to `to`, checked against `path` (label-paths' `pathFor` in
 * the record the S1 carries), paid by the SponsoredFPC, with a fresh output seed that `withOneOutputSeed` replaces.
 * @throws as the artifact's encoder, for an argument out of its ABI range or a path of other than `MAX_DEPTH` siblings
 */
export async function screenedTransferCalls(
	d: Pick<ClientDeployment, "token">,
	a: { to: AztecAddress; amount: bigint; label: bigint; path: LabelPath },
): Promise<ExecutionPayload> {
	const token = AztecAddress.fromStringUnsafe(d.token)
	const call = callPayload(
		labelledTokenArtifact,
		token,
		"transfer_private",
		[a.to, a.amount, new Fr(a.label), pathArg(a.path)],
		[outputSeedCapsule(token)],
	)
	return sponsored(await call)
}

/**
 * The token's `transfer_private_labels` of each part to `to`, slot `i` paying the `i`-th part in ascending label order
 * along its label's path; each slot past the parts carries a zero amount, which the token skips, a zero label and a
 * zero path. Sponsored, with a fresh output seed.
 * @throws Error for a repeated label, more parts than slots, or a label with no path; as the artifact's encoder
 */
export async function screenedLabelsCalls(
	d: Pick<ClientDeployment, "token">,
	a: { to: AztecAddress; parts: readonly { label: bigint; amount: bigint }[]; paths: LabelPaths },
): Promise<ExecutionPayload> {
	const parts = ascendingParts(a.parts)
	if (parts.length > MAX_SEND_LABELS) throw new Error("more parts than slots")
	const unused = { index: 0, depth: 0, siblings: Array<bigint>(MAX_DEPTH).fill(0n) }
	const slots = <T>(of: (p: (typeof parts)[number]) => T, empty: T): T[] =>
		Array.from({ length: MAX_SEND_LABELS }, (_, i) => (parts[i] ? of(parts[i]) : empty))
	const amounts = slots((p) => p.amount, 0n)
	const labels = slots((p) => new Fr(p.label), Fr.ZERO)
	const paths = slots((p) => pathArg(pathOf(a.paths, p.label)), unused)
	const token = AztecAddress.fromStringUnsafe(d.token)
	const call = callPayload(
		labelledTokenArtifact,
		token,
		"transfer_private_labels",
		[a.to, amounts, labels, paths],
		[outputSeedCapsule(token)],
	)
	return sponsored(await call)
}

/**
 * The hub's `exit_private` of one part or `exit_private_pair` of two, in ascending label order along each label's path,
 * whose sum the hub sends to `payee`. Sponsored, with a fresh output seed.
 * @throws SpecRangeError for a sum or payee `exitContentV1` refuses; as `assertExitPayee`; Error for no part, more than
 *   two, a repeated label or a label with no path; as the artifact's encoder
 */
export async function screenedExitCalls(
	d: Pick<ClientDeployment, "hub" | "token" | "portal">,
	a: { payee: Address; parts: readonly { label: bigint; amount: bigint }[]; paths: LabelPaths },
): Promise<ExecutionPayload> {
	const parts = ascendingParts(a.parts)
	if (parts.length < 1 || parts.length > 2) throw new Error("an exit burns one label or two")
	exitContentV1({ payee: a.payee, amount: parts.reduce((sum, p) => sum + p.amount, 0n) })
	assertExitPayee(d.portal, a.payee)
	const token = AztecAddress.fromStringUnsafe(d.token)
	const head = [token, EthAddress.fromString(a.payee)]
	const part = (p: (typeof parts)[number]) => ({ amount: p.amount, label: new Fr(p.label), path: pathArg(pathOf(a.paths, p.label)) })
	const [one, two] = parts.map(part)
	const call = two
		? callPayload(
				tokenBridgeHubArtifact,
				AztecAddress.fromStringUnsafe(d.hub),
				"exit_private_pair",
				[...head, [one, two]],
				[outputSeedCapsule(token)],
			)
		: callPayload(
				tokenBridgeHubArtifact,
				AztecAddress.fromStringUnsafe(d.hub),
				"exit_private",
				[...head, one!.amount, one!.label, one!.path],
				[outputSeedCapsule(token)],
			)
	return sponsored(await call)
}

/**
 * The payload `intent` asks for, its call fixed by its kind and part count, each label along its path in `paths`:
 * `transfer_private`, `transfer_private_labels`, or `exit_private` or `exit_private_pair`. Sponsored, with a fresh
 * output seed that `withOneOutputSeed` replaces with the intent's.
 * @throws as `screenedTransferCalls`, `screenedLabelsCalls` or `screenedExitCalls`
 */
export function screenedSpendCalls(
	d: Pick<ClientDeployment, "hub" | "token" | "portal">,
	intent: ScreenedIntent,
	paths: LabelPaths,
): Promise<ExecutionPayload> {
	if (intent.kind === "screened") {
		const label = BigInt(intent.label)
		const to = AztecAddress.fromStringUnsafe(intent.to)
		return screenedTransferCalls(d, { to, amount: intent.amount, label, path: pathOf(paths, label) })
	}
	const parts = intent.parts.map((p) => ({ label: BigInt(p.label), amount: p.amount }))
	if (intent.kind === "screened-labels") return screenedLabelsCalls(d, { to: AztecAddress.fromStringUnsafe(intent.to), parts, paths })
	return screenedExitCalls(d, { payee: intent.payee, parts, paths })
}
