/**
 * The hub's `ragequit` call, the payee check every exit shares and the preflight's payload (`preflightPayload`), with no
 * error translation: a wallet builds each from this entry without bundling the client's error boundary and the pool
 * client behind it.
 */
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { ExecutionPayload } from "@aztec-labs/stdlib/tx"
import { ragequitContentV1 } from "@pp/bridge-spec"
import { type Address, isAddressEqual } from "viem"
import { tokenBridgeHubArtifact } from "../artifacts"
import { outputSeedCapsule } from "../output-seed"
import type { ClientDeployment } from "./deployment"
import { BridgeClientError } from "./errors"
import { callPayload, sponsored } from "./payload"

export { preflightPayload } from "./payload"

/**
 * Refuses an exit payee before anything is built: a mixed-case address whose checksum fails, by
 * the predicate of the parser that encodes it (which accepts all-lowercase and all-uppercase hex),
 * and the portal, which the hub refuses because the portal never pays itself.
 * @throws BridgeClientError `SPEND_MISMATCH` with source `PayeeChecksum` or `PayeeIsPortal`
 */
export function assertExitPayee(portal: Address, payee: Address): void {
	if (!EthAddress.isAddress(payee)) throw new BridgeClientError("SPEND_MISMATCH", { source: "PayeeChecksum" })
	if (isAddressEqual(payee, portal)) throw new BridgeClientError("SPEND_MISMATCH", { source: "PayeeIsPortal" })
}

/**
 * The hub's `ragequit` of `amount` under `label` to `payee`, paid by the SponsoredFPC, with a fresh output seed.
 * @throws SpecRangeError for an amount or label `ragequitContentV1` refuses; as `assertExitPayee`; untranslated, unlike
 *   the client's `ragequitPayload`
 */
export async function ragequitCalls(
	d: Pick<ClientDeployment, "hub" | "token" | "portal">,
	a: { payee: Address; amount: bigint; label: bigint },
): Promise<ExecutionPayload> {
	ragequitContentV1(a)
	assertExitPayee(d.portal, a.payee)
	const token = AztecAddress.fromStringUnsafe(d.token)
	const args = [token, EthAddress.fromString(a.payee), a.amount, new Fr(a.label)]
	const call = callPayload(tokenBridgeHubArtifact, AztecAddress.fromStringUnsafe(d.hub), "ragequit", args, [outputSeedCapsule(token)])
	return sponsored(await call)
}
