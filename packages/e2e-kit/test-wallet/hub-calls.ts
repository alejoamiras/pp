/**
 * The hub's calls in what a send carries, identified by the configured hub's address and the ABI selector: the payload's
 * top-level calls before the proof, and every public call the proven transaction enqueues after it.
 */
import {
	countArgumentsSize,
	decodeEachFromAbi,
	type FunctionAbi,
	FunctionSelector,
	FunctionType,
	getAllFunctionAbis,
} from "@aztec-labs/stdlib/abi"
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { computeCalldataHash } from "@aztec-labs/stdlib/hash"
import type { ExecutionPayload, PublicCallRequestWithCalldata } from "@aztec-labs/stdlib/tx"
import { tokenBridgeHubArtifact } from "@pp/bridge-core/artifacts"

/** The hub's exits this wallet does not send on a policy generation. */
const EXITS = ["exit_private", "exit_private_pair", "exit_public"]
/** The hub's public functions that settle an exit this wallet does not send. */
export const ENQUEUED_EXITS = ["exit_public", "_exit_ticket"]

const SELECTOR_LIMIT = 1n << 32n

/** Each hub function by its selector, as a field. */
const hubFunctions: Promise<Map<bigint, FunctionAbi>> = (async () => {
	const fns = getAllFunctionAbis(tokenBridgeHubArtifact)
	const keyed = await Promise.all(
		fns.map(async (f) => [(await FunctionSelector.fromNameAndParameters(f.name, f.parameters)).toField().toBigInt(), f] as const),
	)
	return new Map(keyed)
})()

/** What a payload asks of the hub at its top level: an exit this wallet does not send, a ragequit, or neither. */
export type PayloadScope = "exit" | "ragequit" | "other"

/** `payload`'s scope: an exit wins over a ragequit, whatever else the payload calls. */
export async function payloadScope(payload: ExecutionPayload, hub: AztecAddress): Promise<PayloadScope> {
	const fns = await hubFunctions
	const names = payload.calls.filter((c) => c.to.equals(hub)).map((c) => fns.get(c.selector.toField().toBigInt())?.name)
	if (names.some((n) => n !== undefined && EXITS.includes(n))) return "exit"
	return names.includes("ragequit") ? "ragequit" : "other"
}

/**
 * The hub public function `call` runs, once its calldata decodes: it matches its committed hash, starts with a selector
 * below 2^32 of one of the hub's public functions, and its arguments are exactly that function's ABI shape, decoded
 * under the SDK's rules (an address argument keeps its low 160 bits). The SDK hands an empty calldata for a hash it
 * holds none for, which never decodes. `undefined` for anything else.
 */
export async function hubPublicCall(call: PublicCallRequestWithCalldata): Promise<string | undefined> {
	const { request, calldata } = call
	const [selector, ...args] = calldata
	if (!selector || selector.toBigInt() >= SELECTOR_LIMIT) return undefined
	if (!(await computeCalldataHash(calldata)).equals(request.calldataHash)) return undefined
	const fn = (await hubFunctions).get(selector.toBigInt())
	if (!fn || fn.functionType !== FunctionType.PUBLIC || fn.name === "public_dispatch" || args.length !== countArgumentsSize(fn))
		return undefined
	try {
		decodeEachFromAbi(
			fn.parameters.map((p) => p.type),
			args,
		)
		return fn.name
	} catch {
		return undefined
	}
}
