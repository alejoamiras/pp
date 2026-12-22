/**
 * The labelled token's screened `transfer_private` call, with no error translation: a wallet builds it from this entry
 * without bundling the client's error boundary and the pool client behind it, and a page builds the same payload to
 * check the wallet's.
 */
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { ExecutionPayload } from "@aztec-labs/stdlib/tx"
import type { LabelPath } from "@pp/bridge-spec"
import { labelledTokenArtifact } from "../artifacts"
import { outputSeedCapsule } from "../output-seed"
import type { ClientDeployment } from "./deployment"
import { callPayload, sponsored } from "./payload"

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
	const path = { index: a.path.index, depth: a.path.depth, siblings: [...a.path.siblings] }
	const call = callPayload(
		labelledTokenArtifact,
		token,
		"transfer_private",
		[a.to, a.amount, new Fr(a.label), path],
		[outputSeedCapsule(token)],
	)
	return sponsored(await call)
}
