import { SponsoredFeePaymentMethod } from "@aztec-labs/aztec.js/fee"
import { SPONSORED_FPC_SALT } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { SponsoredFPCContract } from "@aztec-labs/noir-contracts.js/SponsoredFPC"
import {
	type ContractArtifact,
	encodeArguments,
	FunctionCall,
	FunctionSelector,
	getAllFunctionAbis,
	getFunctionReturnType,
} from "@aztec-labs/stdlib/abi"
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { getContractInstanceFromInstantiationParams } from "@aztec-labs/stdlib/contract"
import { type Capsule, ExecutionPayload, mergeExecutionPayloads } from "@aztec-labs/stdlib/tx"
import { onceFulfilled } from "./once"

/** The canonical SponsoredFPC's address, derived from its artifact and salt as the local network and testnet deploy it. */
export const sponsoredFpcAddress: () => Promise<AztecAddress> = onceFulfilled(async () => {
	const instance = await getContractInstanceFromInstantiationParams(SponsoredFPCContract.artifact, { salt: new Fr(SPONSORED_FPC_SALT) })
	return instance.address
})

/**
 * `p` with the SponsoredFPC's payment merged in. A wallet takes the fee payer from the payload, so
 * whichever wallet sends it, the FPC pays: the payer is public, and a holder paying their own fee
 * would link the account to what it sends. Holds only where a SponsoredFPC is deployed.
 */
export async function sponsored(p: ExecutionPayload): Promise<ExecutionPayload> {
	const fee = await new SponsoredFeePaymentMethod(await sponsoredFpcAddress()).getExecutionPayload()
	return mergeExecutionPayloads([fee, p])
}

/**
 * The one payload a wallet simulates for a page: the preflight's, the canonical SponsoredFPC's `sponsor_unconditionally`
 * and nothing else. A simulation's answer carries what the spend's calls asked of the account's keys, so a page that
 * could simulate a spend would learn its notes' nullifiers before any send.
 */
export const preflightPayload = (): Promise<ExecutionPayload> => sponsored(new ExecutionPayload([], [], []))

/**
 * One call to `name` on `to`, its arguments encoded against `artifact`, as aztec.js would build it without a wallet,
 * with `capsules` for its execution.
 * @throws Error `Unknown function <name>` when the artifact has no such private, utility or public function
 */
export async function callPayload(
	artifact: ContractArtifact,
	to: AztecAddress,
	name: string,
	args: unknown[],
	capsules: Capsule[] = [],
): Promise<ExecutionPayload> {
	// A public function sits in `functions` only behind `public_dispatch`; its own ABI is in the non-dispatch list.
	const fn = getAllFunctionAbis(artifact).find((f) => f.name === name)
	if (!fn) throw new Error(`Unknown function ${name}`)
	const call = FunctionCall.from({
		name: fn.name,
		to,
		selector: await FunctionSelector.fromNameAndParameters(fn.name, fn.parameters),
		type: fn.functionType,
		hideMsgSender: false,
		isStatic: fn.isStatic,
		args: encodeArguments(fn, args),
		returnType: getFunctionReturnType(fn),
	})
	return new ExecutionPayload([call], [], capsules)
}
