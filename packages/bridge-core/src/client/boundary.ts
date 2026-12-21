import { OutboxAbi } from "@aztec-foundation/l1-artifacts/OutboxAbi"
import { SpecRangeError } from "@pp/bridge-spec"
import { POOL_VAULT_ERRORS_ABI, PoolClientError, spendRevertCode } from "@pp/pool-client"
import { decodeErrorResult, type Hex } from "viem"
import { PORTAL_FACTORY_ABI, PROCESSOR_PORTAL_ABI } from "../factory-abi"
import { BridgeClientError, isSpendCheckName, rebuildError, type StaleRootCode } from "./errors"
import { PolicySignerRefused } from "./policy-signer"
import { isSettleRequestFailure, SettleRequestError } from "./settle-request-error"

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

const identifier = (v: unknown): string | undefined => (typeof v === "string" && IDENTIFIER.test(v) ? v : undefined)

function fromPool(e: PoolClientError): BridgeClientError {
	const code = e.code
	switch (code) {
		case "STATE_ROOT_STALE":
		case "KEYSTORE_ROOT_STALE":
		case "ASP_ROOT_STALE":
			return new BridgeClientError("STALE", { stale: code })
		case "SPEND_CHECK_FAILED":
			return new BridgeClientError("SPEND_MISMATCH", isSpendCheckName(e.check) ? { check: e.check } : { source: code })
		case "NOTE_NOT_FOUND":
		case "NULLIFIER_NOT_FOUND":
			return new BridgeClientError("NOTE_NOT_FOUND")
		case "CHAIN_MISMATCH":
			return new BridgeClientError("CHAIN_MISMATCH")
		case "KEYSTORE_MISMATCH":
			return new BridgeClientError("DEPLOYMENT_MISMATCH")
		case "REGISTERED_TO_OTHER_KEYS":
		case "SIGNATURE_INVALID":
		case "ARTIFACT_MISMATCH":
		case "ASSET_MISMATCH":
		case "NOTE_NOT_APPROVED":
		case "AMOUNT_OUT_OF_RANGE":
		case "ASSET_NOT_ENABLED":
		case "DEPOSIT_CHECK_FAILED":
			return new BridgeClientError("SPEND_MISMATCH", { source: code })
		default: {
			const unhandled: never = code
			return new BridgeClientError("RPC_FAILED", { source: identifier(unhandled) ?? "PoolClientError" })
		}
	}
}

/**
 * `e` and the errors in its cause chain, outermost first, for matching by shape: a caller's wallet
 * client or pool-client can bring its own copy of viem, whose error classes `instanceof` misses.
 * Stops at a cycle, at a throwing `cause`, and after 32 links.
 */
function causeChain(e: unknown): object[] {
	const chain: object[] = []
	for (let x = e; typeof x === "object" && x !== null && !chain.includes(x) && chain.length < 32; ) {
		chain.push(x)
		try {
			x = (x as { cause?: unknown }).cause
		} catch {
			break
		}
	}
	return chain
}

const field = (x: object, key: string): unknown => {
	try {
		return (x as Record<string, unknown>)[key]
	} catch {
		return undefined
	}
}

/**
 * The innermost error in `e`'s chain that names its kind, as `source`: under viem's send wrappers that
 * is the class the send failed with (`InsufficientFundsError`, `ChainMismatchError`). Only the name.
 */
export function innermostSource(e: unknown): { source?: string } {
	for (const x of causeChain(e).reverse()) {
		const name = kindOf(x)
		if (name !== undefined) return { source: name }
	}
	return {}
}

/** Hex digits alone, the way every key, salt, signature and opening here is written; no error's name. */
const HEX_RUN = /^[0-9a-f]{16,}$/i

/**
 * The kind `x` names: its `name` field, else its class's name; `Error` names none. The field comes
 * first because a minifier renames classes but never the `name` an error sets. A `name` can carry
 * data, so a hex run is refused rather than taken for a kind.
 */
function kindOf(x: object): string | undefined {
	const named = (v: unknown) => {
		const name = identifier(v)
		return name === "Error" || (name !== undefined && HEX_RUN.test(name)) ? undefined : name
	}
	const ctor = field(x, "constructor")
	// A subclass that never sets `name` keeps `Error` there; its class still names it.
	return named(field(x, "name")) ?? (typeof ctor === "function" ? named(field(ctor, "name")) : undefined)
}

/** The error names a decoded revert may carry out: those of the contracts the client calls through viem. */
const REVERT_NAMES: ReadonlySet<string> = new Set(
	[...PROCESSOR_PORTAL_ABI, ...PORTAL_FACTORY_ABI, ...OutboxAbi].flatMap((i) => (i.type === "error" ? [i.name] : [])),
)

/**
 * A contract revert anywhere in an error chain, as opposed to a transport failure: viem's
 * `ContractFunctionRevertedError`, found by name in one walk. `revert` is its decoded error name
 * when that names an error of a contract the client calls.
 */
export function contractRevert(e: unknown): { revert?: string } | null {
	const found = causeChain(e).find((x) => field(x, "name") === "ContractFunctionRevertedError")
	if (!found) return null
	const data = field(found, "data")
	const name = typeof data === "object" && data !== null ? field(data, "errorName") : undefined
	return typeof name === "string" && REVERT_NAMES.has(name) ? { revert: name } : {}
}

const RETURN_ERRORS = [...PROCESSOR_PORTAL_ABI, ...PORTAL_FACTORY_ABI, ...POOL_VAULT_ERRORS_ABI].filter((i) => i.type === "error")
// viem also decodes `Error(string)` and `Panic(uint256)`, which name no error of ours.
const RETURN_NAMES: ReadonlySet<string> = new Set(RETURN_ERRORS.map((i) => i.name))

/**
 * The cause in one call's raw revert data, as `aggregate3` with `allowFailure: true` returns it:
 * `stale` when the pool refused a proof's root (a hint to re-prove, matched by selector), and
 * `revert` naming the portal, factory or pool error when the data decodes to one.
 */
export function decodeReturnError(data: Hex): { stale: StaleRootCode | null; revert?: string } {
	const stale = spendRevertCode(data)
	try {
		const { errorName } = decodeErrorResult({ abi: RETURN_ERRORS, data })
		return RETURN_NAMES.has(errorName) ? { stale, revert: errorName } : { stale }
	} catch {
		return { stale }
	}
}

/** viem's wrappers around a send's error: they add context and say nothing about whether it was broadcast. */
const SEND_WRAPPERS: ReadonlySet<unknown> = new Set(["ContractFunctionExecutionError", "TransactionExecutionError"])

/**
 * Whether the user refused the request: an EIP-1193 4001 with only viem's send wrappers above it.
 * Anything else above a 4001, such as a timeout, may follow a broadcast, so it is not a refusal.
 */
export function isUserRejection(e: unknown): boolean {
	for (const x of causeChain(e)) {
		if (field(x, "code") === 4001) return true
		if (!SEND_WRAPPERS.has(field(x, "name"))) return false
	}
	return false
}

/**
 * The error a wallet send the user refused ends in: `RPC_FAILED` with source
 * `UserRejectedRequestError`; `null` for any other failure, which may follow a broadcast.
 *
 * Contract: a refusal as `isUserRejection` reads it is taken as proof the wallet sent nothing, so a
 * caller treats the send as never made. A wallet that broadcasts and then answers 4001 breaks it; a
 * later send of the same note or ticket then reverts, at the cost of its gas.
 */
export function walletRefusal(e: unknown): BridgeClientError | null {
	return isUserRejection(e) ? new BridgeClientError("RPC_FAILED", { source: "UserRejectedRequestError" }) : null
}

/**
 * viem's errors for a send that reached no node: a wallet without the send method (-32601, -32004,
 * 4200), and a node's refusal for want of funds, which admits nothing to its pool.
 */
const NEVER_SENT: ReadonlySet<unknown> = new Set([
	"MethodNotFoundRpcError",
	"MethodNotSupportedRpcError",
	"UnsupportedProviderMethodError",
	"InsufficientFundsError",
])

/**
 * The error a wallet send that went nowhere ends in, read like `isUserRejection`: the first error below
 * viem's send wrappers names it. `CHAIN_MISMATCH` for viem's chain check before the request, `RPC_FAILED`
 * with the class as source for `NEVER_SENT`, `null` for anything else, which may follow a broadcast.
 *
 * Only for a send whose repeat cannot move value twice. viem names insufficient funds from any error's
 * text, so it counts only over a node's refusal (-32000); a wallet that broadcast through one node and
 * reports another's refusal still breaks it. The reading assumes a transport that sends to one endpoint:
 * one that tries several in turn, such as viem's `fallback`, voids it.
 */
export function neverSent(e: unknown): BridgeClientError | null {
	const chain = causeChain(e)
	const at = chain.findIndex((x) => !SEND_WRAPPERS.has(field(x, "name")))
	const name = at < 0 ? undefined : field(chain[at] as object, "name")
	if (name === "ChainMismatchError") return new BridgeClientError("CHAIN_MISMATCH")
	const below = chain[at + 1]
	if (name === "InsufficientFundsError" && (below === undefined || field(below, "code") !== -32000)) return null
	return typeof name === "string" && NEVER_SENT.has(name) ? new BridgeClientError("RPC_FAILED", { source: name }) : null
}

/**
 * Maps any thrown value to a `BridgeClientError` built from allow-listed identifiers only. It never
 * keeps a cause, a lower message, arguments, calldata or a serialized transaction, so whatever the
 * lower layers put in their messages (amounts, openings, signatures) stops here.
 */
export function translate(e: unknown): BridgeClientError {
	try {
		return translateOrThrow(e)
	} catch {
		// A detail the error type refuses (say, a check name pool-client added later) still maps.
		return new BridgeClientError("RPC_FAILED", { source: "TranslationFailed" })
	}
}

function translateOrThrow(e: unknown): BridgeClientError {
	// Rebuilt, never passed through: a caller's callback can throw one carrying a cause or extra fields.
	if (e instanceof BridgeClientError) return rebuildError(e)
	if (e instanceof PoolClientError) return fromPool(e)
	if (e instanceof SpecRangeError) return new BridgeClientError("SPEND_MISMATCH", { source: identifier(e.code) ?? "SpecRangeError" })
	// The refusal's code, which `refusalWords` turns into plain words for the page.
	if (e instanceof PolicySignerRefused)
		return new BridgeClientError("RPC_FAILED", { source: identifier(e.code) ?? "PolicySignerRefused" })
	// Its code names the part of a ticket's settle request the chains could not give, a failure of that ticket alone.
	if (e instanceof SettleRequestError)
		return new BridgeClientError("RPC_FAILED", { source: isSettleRequestFailure(e.code) ? e.code : "SettleRequestError" })
	const reverted = contractRevert(e)
	if (reverted) return new BridgeClientError("SIMULATION_REVERTED", reverted)
	const name = e instanceof Error ? kindOf(e) : undefined
	return new BridgeClientError("RPC_FAILED", name ? { source: name } : {})
}

/** Runs `f`, translating whatever it throws. Every exported client function goes through this. */
export async function guarded<T>(f: () => Promise<T>): Promise<T> {
	try {
		return await f()
	} catch (e) {
		throw translate(e)
	}
}
