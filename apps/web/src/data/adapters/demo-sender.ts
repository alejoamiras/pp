/**
 * The local demo's sender. Anvil signs for its unlocked dev accounts, so a local-stack build can bridge
 * from the stack's demo address with no second wallet. It holds an address, never a key; it talks only
 * to the manifest's literal loopback L1 endpoint, with redirects refused; and it sends nothing until
 * its deployment check has passed, then only from its own address: to the portal, or to Multicall3 for
 * a batch of portal bridges or of portal settles once its own check found Multicall3's pinned code.
 */
import { bridgeCalldata, MAX_BATCH, MAX_SETTLES, MULTICALL3, MULTICALL3_ABI, MULTICALL3_CODEHASH } from "@pp/bridge-core/batch"
import {
	type Address,
	decodeFunctionData,
	encodeFunctionData,
	getAddress,
	type Hex,
	isAddress,
	isAddressEqual,
	isHex,
	keccak256,
	parseAbi,
} from "viem"
import { BridgeFailure, ProviderError } from "../errors"
import { type Eip1193Provider, isSendOrSign } from "../wallet/guarded-provider"
import type { DemoSender } from "./l1"

/** In every local-stack bundle and in no other: the bundle check's positive control. */
export const DEMO_SENDER_SENTINEL = "pp-demo-sender:local-stack-only"

const LOOPBACK: ReadonlySet<string> = new Set(["127.0.0.1", "localhost"])

export interface DemoSenderOptions {
	/** The manifest's L1 endpoint, used exactly as written. */
	l1RpcUrl: string
	chainId: number
	portal: Address
	address: Address
	fetch?: typeof fetch
}

/** Hex bytecode with at least one non-zero digit: an empty, zero or garbled answer names no contract. */
const CODE = /^0x[0-9a-fA-F]*[1-9a-fA-F][0-9a-fA-F]*$/

const sameAddress = (value: unknown, expected: Address) => typeof value === "string" && isAddress(value) && isAddressEqual(value, expected)

/** Before anything reaches the node: a caller that keeps a journal restores it, as after a wallet's no. */
const refused = (why: string) => new ProviderError(4001, `${DEMO_SENDER_SENTINEL}: ${why}; nothing was sent`)

function loopbackEndpoint(raw: string): string {
	const url = URL.canParse(raw) ? new URL(raw) : null
	if (url?.protocol !== "http:" || !LOOPBACK.has(url.hostname) || url.username !== "" || url.password !== "")
		throw new Error(`${DEMO_SENDER_SENTINEL}: refuses the endpoint ${raw}`)
	return raw
}

/**
 * The portal's `bridgeFromPool`, which `@pp/bridge-core/batch` encodes but does not export. Every call
 * it decodes must re-encode through `bridgeCalldata` to the same bytes, so a drift from bridge-core's
 * ABI, or any byte the decode skipped, refuses the send.
 */
const BRIDGE_FROM_POOL = parseAbi([
	"function bridgeFromPool((uint256[2] pA, uint256[2][2] pB, uint256[2] pC, uint256[][] pubSignals) proof, (bytes32 hint, bytes data)[] noteData, bytes32 secretHash)",
])

function isBridgeCall(data: Hex): boolean {
	const { args } = decodeFunctionData({ abi: BRIDGE_FROM_POOL, data })
	const [proof, noteData, secretHash] = args
	return bridgeCalldata({ proof, noteData, secretHash }) === data.toLowerCase()
}

/** The portal's two settles. A call must re-encode to its own bytes, so a skipped byte or a drift from the portal's ABI refuses it. */
const SETTLES = parseAbi([
	"struct Cosign { uint256 checkpointNumber; bytes32 exitId; bytes signature; }",
	"function settleRagequit(address payee, uint256 amount, uint256 label, uint256 epoch, uint256 numCheckpointsInEpoch, uint256 leafIndex, bytes32[] path, Cosign cosign)",
	"function settlePublicExit(address payee, uint256 amount, uint256 epoch, uint256 numCheckpointsInEpoch, uint256 leafIndex, bytes32[] path, Cosign cosign)",
])

function isSettleCall(data: Hex): boolean {
	const call = decodeFunctionData({ abi: SETTLES, data })
	return encodeFunctionData({ abi: SETTLES, ...call } as Parameters<typeof encodeFunctionData>[0]) === data.toLowerCase()
}

/** Whether `test` holds of `data`; one that does not decode is a no. */
const decodes = (test: (data: Hex) => boolean, data: Hex): boolean => {
	try {
		return test(data)
	} catch {
		return false
	}
}

type Tx = { from?: unknown; to?: unknown; data?: unknown; input?: unknown; value?: unknown; gas?: unknown }

/** No value, or a hex zero; one that does not parse (`BigInt("0x")` throws) is a value. */
function noValue(value: unknown): boolean {
	if (value === undefined) return true
	try {
		return typeof value === "string" && isHex(value) && BigInt(value) === 0n
	} catch {
		return false
	}
}

type Call3 = { target: Address; allowFailure: boolean; callData: Hex }

/** The calls of a canonical `aggregate3`, or `null`: the decode skips trailing bytes, an address's upper padding and where each offset points; re-encoding does not. */
function aggregateCalls(data: Hex): readonly Call3[] | null {
	try {
		const [calls] = decodeFunctionData({ abi: MULTICALL3_ABI, data }).args
		return encodeFunctionData({ abi: MULTICALL3_ABI, functionName: "aggregate3", args: [calls] }) === data.toLowerCase() ? calls : null
	} catch {
		return null
	}
}

/** 1 to `MAX_BATCH` portal bridges, none allowed to fail alone. */
const bridges = (calls: readonly Call3[]) =>
	calls.length <= MAX_BATCH && calls.every((c) => !c.allowFailure && decodes(isBridgeCall, c.callData))

/** A canonical settle's payee, lower-cased, or `null`. */
const settlePayee = (data: Hex): string | null =>
	decodes(isSettleCall, data) ? (decodeFunctionData({ abi: SETTLES, data }).args[0] as Address).toLowerCase() : null

/**
 * 1 to `MAX_SETTLES` portal settles of one payee, each allowed to fail alone, so one another payer
 * settled first leaves the rest; one sender paying two payees would link them in public.
 */
function settles(calls: readonly Call3[]): boolean {
	const payees = new Set(calls.map((c) => settlePayee(c.callData)))
	return calls.length <= MAX_SETTLES && calls.every((c) => c.allowFailure) && payees.size === 1 && !payees.has(null)
}

/**
 * Why a send to Multicall3 is refused, or `null` for `aggregate3` to this deployment's portal alone, with no
 * value, of `bridges` or of `settles`, the latter with a gas limit of its own. `input` is refused outright: a
 * node may run it instead of `data`.
 */
function batchRefusal(tx: Tx, portal: Address): string | null {
	if (tx.input !== undefined) return "a batch carries its calls in data only"
	if (!noValue(tx.value)) return "a batch carries no value"
	if (typeof tx.data !== "string" || !isHex(tx.data)) return "a batch needs its calls"
	const calls = aggregateCalls(tx.data)
	const toPortal = calls !== null && calls.length >= 1 && calls.every((c) => isAddressEqual(c.target, portal))
	if (toPortal && bridges(calls)) return null
	if (!toPortal || !settles(calls))
		return "a batch carries only portal bridges that cannot fail alone, or portal settles of one payee that can"
	// Each settle may fail alone, so a limit the node estimates could starve one while the batch succeeds.
	return typeof tx.gas === "string" && isHex(tx.gas) && tx.gas !== "0x" && BigInt(tx.gas) > 0n
		? null
		: "a settle batch names its gas limit"
}

/** Whether Multicall3's address holds the pinned runtime; a failed read is a no until the next batch reads it again. */
async function pinnedMulticall(rpc: ReturnType<typeof rpcOver>): Promise<boolean> {
	try {
		const code = await rpc("eth_getCode", [MULTICALL3, "latest"])
		return typeof code === "string" && isHex(code) && keccak256(code) === MULTICALL3_CODEHASH
	} catch {
		return false
	}
}

type RpcError = { code: number; message: string; data?: unknown }

function rpcOver(endpoint: string, doFetch: typeof fetch) {
	let id = 0
	return async (method: string, params: unknown): Promise<unknown> => {
		const res = await doFetch(endpoint, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: params ?? [] }),
			redirect: "error",
			credentials: "omit",
			cache: "no-store",
		})
		if (!res.ok) throw new Error(`${DEMO_SENDER_SENTINEL}: the node answered HTTP ${res.status}`)
		const body = (await res.json()) as { result?: unknown; error?: RpcError }
		if (body.error) throw Object.assign(new Error(body.error.message), { code: body.error.code, data: body.error.data })
		return body.result
	}
}

export function demoSender(o: DemoSenderOptions): DemoSender {
	const rpc = rpcOver(loopbackEndpoint(o.l1RpcUrl), o.fetch ?? fetch)
	const address = getAddress(o.address)
	let checked: Promise<void> | undefined
	let passed = false
	let batches = false
	const check = async () => {
		if (Number(await rpc("eth_chainId", [])) !== o.chainId) throw new BridgeFailure("CHAIN_MISMATCH")
		const code = await rpc("eth_getCode", [o.portal, "latest"])
		if (typeof code !== "string" || !CODE.test(code)) throw new BridgeFailure("DEPLOYMENT_MISMATCH")
		batches = await pinnedMulticall(rpc)
		passed = true
	}
	const ready = () =>
		(checked ??= check().catch((err: unknown) => {
			checked = undefined
			throw err
		}))
	async function send(params: unknown): Promise<unknown> {
		const tx = (Array.isArray(params) ? params[0] : undefined) as Tx | undefined
		if (!passed) throw refused("the deployment is not checked yet")
		if (!sameAddress(tx?.from, address)) throw refused("it sends only from its own address")
		if (sameAddress(tx?.to, o.portal)) return rpc("eth_sendTransaction", [tx])
		if (!sameAddress(tx?.to, MULTICALL3)) throw refused("it sends only to the portal or to Multicall3")
		batches ||= await pinnedMulticall(rpc)
		if (!batches) throw refused("Multicall3 does not hold its pinned code here")
		const why = batchRefusal(tx as Tx, o.portal)
		if (why !== null) throw refused(why)
		return rpc("eth_sendTransaction", [tx])
	}
	const provider: Eip1193Provider = {
		async request({ method, params }) {
			if (method === "eth_accounts" || method === "eth_requestAccounts") return [address]
			if (method === "eth_sendTransaction") return send(params)
			if (isSendOrSign(method)) throw new ProviderError(4200, `${DEMO_SENDER_SENTINEL}: ${method} is not supported`)
			return rpc(method, params)
		},
	}
	return { address, ready, provider }
}
