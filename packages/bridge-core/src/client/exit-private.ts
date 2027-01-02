import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import type { ExecutionPayload } from "@aztec-labs/stdlib/tx"
import { aspLeaf, BN254_P, exitContentV1, type LabelPath, leanImtRoot, SpecRangeError } from "@pp/bridge-spec"
import { REGISTRY_CLASS_ID } from "@pp/label-paths"
import type { Address } from "viem"
import { tokenBridgeHubArtifact } from "../artifacts"
import { committedClassIds } from "../committed-classes"
import { hubRegistryAt } from "../hub-l2"
import { guarded } from "./boundary"
import type { ClientDeployment } from "./deployment"
import { BridgeClientError } from "./errors"
import { assertExitPayee } from "./exits-chain"
import { outputSeedCapsule } from "../output-seed"
import { callPayload, sponsored } from "./payload"

export type ExitPrivateNode = Pick<AztecNode, "getContract" | "getPublicStorageAt">

export type ExitPrivateRequest = { payee: Address; amount: bigint; label: bigint; path: LabelPath }

/**
 * A deployment builds the private exit only with this commit's hub and token, neither of which can be
 * upgraded, and a registry of the class the token's check reads: an older generation's hub has no
 * `exit_private`, a hub built over another token class calls a token without the checked burn, and a
 * registry of another class lays its record out otherwise.
 */
async function assertPrivateExitStage(d: ClientDeployment, node: ExitPrivateNode): Promise<void> {
	const [hub, token] = await Promise.all([
		node.getContract(AztecAddress.fromStringUnsafe(d.hub)),
		node.getContract(AztecAddress.fromStringUnsafe(d.token)),
	])
	if (!hub || !token) throw new BridgeClientError("DEPLOYMENT_MISMATCH")
	const want = await committedClassIds()
	if (hub.currentContractClassId.toString() !== want.hub) throw new BridgeClientError("STAGE_UNSUPPORTED", { source: "HubClass" })
	if (token.currentContractClassId.toString() !== want.token) throw new BridgeClientError("STAGE_UNSUPPORTED", { source: "TokenClass" })
	// The hub's class fixes its layout, so only now does the slot name its registry.
	const registry = await hubRegistryAt(node, d.hub)
	const instance = registry.isZero() ? undefined : await node.getContract(AztecAddress.fromFieldUnsafe(registry))
	if (!instance) throw new BridgeClientError("STAGE_UNSUPPORTED", { source: "NoRegistry" })
	if (instance.currentContractClassId.toString() !== REGISTRY_CLASS_ID)
		throw new BridgeClientError("STAGE_UNSUPPORTED", { source: "RegistryClass" })
}

/**
 * The hub's `exit_private` of `amount` of the sender's `label` notes to `payee`, checked against
 * `path` to the registry's root (through the pool tree, then the registry's top level), paid
 * by the SponsoredFPC, for the holder's wallet to send. The hub sends the v1 exit content and its
 * ticket, which `exitTickets` reads and `settle` pays. At most 8 notes of the label are spent; the
 * change keeps the label. `a` must be the caller's copy: it is read after the awaits.
 * @throws BridgeClientError `SPEND_MISMATCH` naming the refused field in `source`: a payee that is
 * zero, wider than 160 bits, mixed-case with a failing checksum, or the portal (which the hub
 * refuses), an amount of zero or of 2^128 or more, a label outside [1, p), a path the circuit's
 * format rejects;
 * `STAGE_UNSUPPORTED` (`HubClass`, `TokenClass`, `NoRegistry`, `RegistryClass`); `DEPLOYMENT_MISMATCH` for a missing
 * instance
 */
export function exitPrivatePayload(
	c: { deployment: ClientDeployment; node: ExitPrivateNode },
	a: ExitPrivateRequest,
): Promise<ExecutionPayload> {
	return guarded(async () => {
		const d = c.deployment
		exitContentV1(a)
		assertExitPayee(d.portal, a.payee)
		if (typeof a.label !== "bigint" || a.label < 1n || a.label >= BN254_P)
			throw new SpecRangeError("LabelOutOfRange", "label", String(a.label))
		// Format only; whether the label is in the root is the circuit's to prove. A depth-0 path proves a
		// leaf equal to the root, so `check_label` refuses it.
		leanImtRoot(aspLeaf(a.label), a.path)
		if (a.path.depth === 0) throw new SpecRangeError("DepthOutOfRange", "depth", "0")
		await assertPrivateExitStage(d, c.node)
		const path = { index: a.path.index, depth: a.path.depth, siblings: [...a.path.siblings] }
		const token = AztecAddress.fromStringUnsafe(d.token)
		const args = [token, EthAddress.fromString(a.payee), a.amount, new Fr(a.label), path]
		const call = callPayload(tokenBridgeHubArtifact, AztecAddress.fromStringUnsafe(d.hub), "exit_private", args, [
			outputSeedCapsule(token),
		])
		return sponsored(await call)
	})
}
