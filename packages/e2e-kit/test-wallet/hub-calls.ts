/**
 * The hub's and the token's calls in what a send carries, identified by the configured address and the ABI selector:
 * the payload's top-level calls before the proof, and every public call the proven transaction enqueues after it.
 */
import {
	type ContractArtifact,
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
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "@pp/bridge-core/artifacts"

/** The hub's exit this wallet does not send on a policy generation: it burns a public balance, with no S1. */
const EXITS = ["exit_public"]
/** The hub's public functions that settle an exit this wallet does not send. */
export const ENQUEUED_EXITS = ["exit_public"]
/** The hub's exits a kept screened spend protects. */
const SCREENED_EXITS = ["exit_private", "exit_private_pair"]
/** The token's transfers a kept screened spend protects. */
const SCREENED_SENDS = ["transfer_private", "transfer_private_labels"]
/**
 * The token's functions a payload may call at its top level on a policy generation besides `SCREENED_SENDS`, which a
 * kept spend protects: none spends a private note. Every other function and every unknown selector is refused.
 */
const TOKEN_SENDS = ["emit_validity", "shield", "open_request", "pay_request", "transfer_public"]
/** The token's public functions that finish an unshield, which spends private notes this wallet does not protect. */
export const ENQUEUED_UNSHIELDS = ["finish_unshield", "finish_unshield_public_notes"]

const SELECTOR_LIMIT = 1n << 32n

/** Each function of `artifact` by its selector, as a field. */
const functionsOf = async (artifact: ContractArtifact): Promise<Map<bigint, FunctionAbi>> => {
	const keyed = await Promise.all(
		getAllFunctionAbis(artifact).map(
			async (f) => [(await FunctionSelector.fromNameAndParameters(f.name, f.parameters)).toField().toBigInt(), f] as const,
		),
	)
	return new Map(keyed)
}
const hubFunctions = functionsOf(tokenBridgeHubArtifact)
const tokenFunctions = functionsOf(labelledTokenArtifact)

/**
 * What a payload asks at its top level: a hub exit this wallet does not send, a token call it does not send, a
 * protected spend (the hub's `ragequit`, or a screened spend: `SCREENED_SENDS` or `SCREENED_EXITS`), or none of these.
 */
export type PayloadScope = "exit" | "refused" | "ragequit" | "screened" | "other"

/** `payload`'s scope: an exit wins, then a refused token call, then a protected spend. */
export async function payloadScope(payload: ExecutionPayload, hub: AztecAddress, token: AztecAddress): Promise<PayloadScope> {
	const named = (to: AztecAddress, fns: Map<bigint, FunctionAbi>) =>
		payload.calls.filter((c) => c.to.equals(to)).map((c) => fns.get(c.selector.toField().toBigInt())?.name)
	const atHub = named(hub, await hubFunctions)
	const atToken = named(token, await tokenFunctions)
	if (atHub.some((n) => n !== undefined && EXITS.includes(n))) return "exit"
	if (atToken.some((n) => !SCREENED_SENDS.includes(n ?? "") && !TOKEN_SENDS.includes(n ?? ""))) return "refused"
	if (atHub.includes("ragequit")) return "ragequit"
	const screened = atToken.some((n) => SCREENED_SENDS.includes(n ?? "")) || atHub.some((n) => SCREENED_EXITS.includes(n ?? ""))
	return screened ? "screened" : "other"
}

/**
 * The hub public function `call` runs, once its calldata decodes: it matches its committed hash, starts with a selector
 * below 2^32 of one of the hub's public functions, and its arguments are exactly that function's ABI shape, decoded
 * under the SDK's rules (an address argument keeps its low 160 bits). The SDK hands an empty calldata for a hash it
 * holds none for, which never decodes. `undefined` for anything else.
 */
export const hubPublicCall = async (call: PublicCallRequestWithCalldata) => publicCall(call, await hubFunctions)

/** The token public function `call` runs, as `hubPublicCall` decodes it against the token's functions. */
export const tokenPublicCall = async (call: PublicCallRequestWithCalldata) => publicCall(call, await tokenFunctions)

async function publicCall(call: PublicCallRequestWithCalldata, fns: Map<bigint, FunctionAbi>): Promise<string | undefined> {
	const { request, calldata } = call
	const [selector, ...args] = calldata
	if (!selector || selector.toBigInt() >= SELECTOR_LIMIT) return undefined
	if (!(await computeCalldataHash(calldata)).equals(request.calldataHash)) return undefined
	const fn = fns.get(selector.toBigInt())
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
