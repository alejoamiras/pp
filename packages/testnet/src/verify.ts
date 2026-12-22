/**
 * The read-only checks `verify-deployment` and `seed` run. Each returns what it compared, or throws a
 * `VerifyError` naming the first disagreement; none signs or writes.
 */
import { L1_LOG_WINDOW } from "@pp/l1-http"
import { verifiedCheckout } from "@pp/pp-env/verified-checkout"
import {
	type Address,
	decodeAbiParameters,
	type Hex,
	isAddressEqual,
	keccak256,
	maxUint256,
	parseAbi,
	parseAbiItem,
	type PublicClient,
	size,
	slice,
	toBytes,
} from "viem"
import { CREATION_CODES, creationCodeHash } from "./creation"
import { firstLine } from "./errors"
import { SEPOLIA } from "./network"
import { checkOperator } from "./operator"
import type { TestnetDeployment } from "./schema"

export class VerifyError extends Error {
	override readonly name = "VerifyError"
	constructor(
		readonly check: string,
		detail: string,
	) {
		super(`${check}: ${detail}`)
	}
}

const POOL_ABI = parseAbi([
	"function poolVault() view returns (address)",
	"function assets(address asset) view returns ((bool enabled, uint256 minAmount, uint256 vettingFeeBPS, uint256 maxRelayFee))",
	"function aspRegistry() view returns (address)",
	"function keystore() view returns (address)",
	"function hasRole(bytes32 role, address account) view returns (bool)",
	"function latestASPRoot() view returns (uint256)",
])
const FACTORY_ABI = parseAbi(["function entriesPaused() view returns (bool)"])
const POSTMAN_ROLE = keccak256(toBytes("POSTMAN_ROLE"))

const sameAddress = (check: string, got: Address, want: Address) => {
	if (!isAddressEqual(got, want)) throw new VerifyError(check, `${got}, the file names ${want}`)
}

export type PoolBindings = {
	poolVault: Address
	entrypoint: Address
	aspRegistry: Address
	keystore: Address
	asset: Address
	accessRouter?: Address
}

/** An enabled asset's configuration; `maxRelayFee` is checked only when given. */
export type AssetExpectation = { minAmount: bigint; vettingFeeBps: bigint; maxRelayFee?: bigint }

/** What the own pool's deploy sets: minimum 1, no vetting fee, no relay-fee cap. */
export const OWN_ASSET: AssetExpectation = { minAmount: 1n, vettingFeeBps: 0n, maxRelayFee: maxUint256 }

/**
 * The entrypoint routes to the file's vault, the vault to its registry and keystore, `postman` holds
 * the postman role, and the asset is enabled at `asset`.
 */
export async function checkPoolBindings(
	l1: PublicClient,
	p: PoolBindings,
	postman: Address | undefined,
	asset: AssetExpectation,
): Promise<void> {
	const read = <F extends "poolVault" | "aspRegistry" | "keystore">(address: Address, functionName: F) =>
		l1.readContract({ address, abi: POOL_ABI, functionName }) as Promise<Address>
	sameAddress("entrypoint.poolVault", await read(p.entrypoint, "poolVault"), p.poolVault)
	sameAddress("vault.aspRegistry", await read(p.poolVault, "aspRegistry"), p.aspRegistry)
	sameAddress("vault.keystore", await read(p.poolVault, "keystore"), p.keystore)
	if (postman && p.accessRouter) {
		const holds = await l1.readContract({
			address: p.accessRouter,
			abi: POOL_ABI,
			functionName: "hasRole",
			args: [POSTMAN_ROLE, postman],
		})
		if (!holds) throw new VerifyError("postman role", `${postman} does not hold it`)
	}
	const config = await l1.readContract({ address: p.entrypoint, abi: POOL_ABI, functionName: "assets", args: [p.asset] })
	const relayFee = asset.maxRelayFee === undefined || config.maxRelayFee === asset.maxRelayFee
	if (!config.enabled || config.minAmount !== asset.minAmount || config.vettingFeeBPS !== asset.vettingFeeBps || !relayFee)
		throw new VerifyError(
			"asset config",
			`${p.asset}: enabled ${config.enabled}, minimum ${config.minAmount}, vetting fee ${config.vettingFeeBPS} bps, relay-fee cap ${config.maxRelayFee}`,
		)
}

/** FeeCalculator.MAX_FEE_BPS. */
const MAX_FEE_BPS = 10_000n

/**
 * A deposit of a note worth `amounts.note` is accepted and debits exactly `amounts.debit`.
 * `Entrypoint.deposit` refuses a disabled asset or a value below `minAmount`, then pulls the value
 * plus `FeeCalculator.calcFee(value, vettingFeeBPS)`, which is `value * bps / 10_000` rounded down.
 * @throws VerifyError `deposit amounts` when the asset config refuses the note or debits another amount
 */
export async function checkDepositDebit(
	l1: PublicClient,
	entrypoint: Address,
	asset: Address,
	amounts: { note: bigint; debit: bigint },
): Promise<void> {
	const c = await l1.readContract({ address: entrypoint, abi: POOL_ABI, functionName: "assets", args: [asset] })
	const pulled = amounts.note + (amounts.note * c.vettingFeeBPS) / MAX_FEE_BPS
	if (!c.enabled || amounts.note < c.minAmount || pulled !== amounts.debit)
		throw new VerifyError(
			"deposit amounts",
			`a note of ${amounts.note} debits ${pulled} at ${c.vettingFeeBPS} bps (enabled ${c.enabled}, minimum ${c.minAmount}); the file expects ${amounts.debit}`,
		)
}

/** Canary runs `deploy-pool`'s one test-token mint covers; the token's mint is open, so more can be minted later. */
export const MINTED_RUNS = 5n

/** Why `deploy-pool`'s mint of `debit` × {@link MINTED_RUNS} cannot be encoded, or `undefined` when it can. */
export const mintOverflow = (debit: bigint): string | undefined =>
	debit * MINTED_RUNS > maxUint256 ? `deploy-pool mints ${MINTED_RUNS} × the debit ${debit}, past a uint256` : undefined

/**
 * Why the own pool cannot take `amounts`, or `undefined`: pp-env's `enableAsset` sets the test token's minimum to 1
 * and its fee to 0, so a note's debit is the note itself.
 */
export function ownAmountsProblem(amounts: { note: bigint; debit: bigint }): string | undefined {
	const { note, debit } = amounts
	if (note < 1n) return `a note of ${note} is below the own pool's minimum of 1`
	if (debit !== note) return `the own pool charges no fee, so a note of ${note} debits ${note}; the file expects ${debit}`
	return mintOverflow(debit)
}

/** Why `held` cannot pay one deposit's `debit`, or `undefined` when it can. */
export const depositShortfall = (owner: Address, asset: Address, held: bigint, debit: bigint): string | undefined =>
	held < debit ? `${owner} holds ${held} of ${asset}, ${debit - held} short of the deposit's debit ${debit}` : undefined

const INITIALIZED = parseAbiItem("event Initialized(uint64 version)")
/** How far from the deploy block the vault's `Initialized` log is looked for. */
const INITIALIZED_SPAN = 10_000n

/**
 * Discovery starts at `deployBlock`, so no pool event may precede it and the endpoint must serve logs
 * from it. None of vault, keystore and entrypoint has code at `deployBlock − 1`, so none can have
 * emitted an event before it; the vault's `Initialized` log comes back within {@link INITIALIZED_SPAN} blocks
 * of it, read one log window at a time, so the endpoint holds that history and answers it rather than an
 * empty list.
 * @returns the block of the vault's first `Initialized` log
 */
export async function checkDeployBlock(l1: PublicClient, p: PoolBindings & { deployBlock: bigint }): Promise<bigint> {
	if (p.deployBlock === 0n) throw new VerifyError("deploy block", "0, so discovery would scan from genesis")
	const before = p.deployBlock - 1n
	const contracts = { vault: p.poolVault, keystore: p.keystore, entrypoint: p.entrypoint }
	for (const [name, address] of Object.entries(contracts)) {
		const code = await l1.getCode({ address, blockNumber: before }).catch((e: unknown) => {
			throw new VerifyError("deploy block", `the endpoint serves no state at block ${before}: ${firstLine(e)}`)
		})
		if (code !== undefined && code !== "0x") throw new VerifyError("deploy block", `the ${name} ${address} has code at block ${before}`)
	}
	const head = await l1.getBlockNumber()
	const last = p.deployBlock + INITIALIZED_SPAN - 1n < head ? p.deployBlock + INITIALIZED_SPAN - 1n : head
	for (let fromBlock = p.deployBlock; fromBlock <= last; fromBlock += L1_LOG_WINDOW) {
		const toBlock = fromBlock + L1_LOG_WINDOW - 1n < last ? fromBlock + L1_LOG_WINDOW - 1n : last
		const logs = await l1.getLogs({ address: p.poolVault, event: INITIALIZED, fromBlock, toBlock }).catch((e: unknown) => {
			throw new VerifyError("deploy block", `the endpoint serves no logs from block ${fromBlock}: ${firstLine(e)}`)
		})
		if (logs.length === 0) continue
		const at = logs[0]?.blockNumber
		if (at === undefined || at === null)
			throw new VerifyError("deploy block", `the vault has no Initialized log in blocks ${p.deployBlock} to ${toBlock}`)
		return at
	}
	throw new VerifyError("deploy block", `the vault has no Initialized log in blocks ${p.deployBlock} to ${last}`)
}

export type WithPool = TestnetDeployment & Required<Pick<TestnetDeployment, "expected" | "pool">>
type Report = (event: string, fields: Record<string, string | number | bigint | boolean>) => void

/**
 * What `verify-deployment` holds a file's pool to, and so what `deploy` checks before it spends: the own pool's code on
 * Sepolia against the build, an operator's pool against its `operator` block, the pool's bindings and its deploy block.
 * Each check that passes is reported through `report`.
 * @throws VerifyError, or GuardError `operator`, naming the first that fails; Error for a fetched checkout that changed
 */
export async function checkPool(d: WithPool, l1: PublicClient, report: Report): Promise<void> {
	const p = d.pool
	if (d.target === "own" && d.network.l1ChainId === SEPOLIA) {
		if (!p.accessRouter || !p.relay) throw new VerifyError("pool", "the own pool's section names no access router or relay")
		const deployment = { ...p, pool: p.poolVault, accessRouter: p.accessRouter, relay: p.relay }
		// The Sepolia entry evaluates fetched code as it loads, and `deploy` reads its keys in this process after.
		await verifiedCheckout()
		const { verifyPoolCode } = await import("@pp/pp-env/sepolia")
		// The own target's test token predates the reproducible fixture build.
		const matched = await verifyPoolCode({ rpcUrl: d.network.l1Rpc, chainId: SEPOLIA, deployment, legacyTestToken: true })
		report("pool-code", { matched: matched.length })
	}
	const read = await checkOperator(l1, d)
	if (read !== undefined && d.operator) report("operator", { block: read, reviewedAt: d.operator.evidence.forkBlock })
	const o = d.operator?.asset
	const asset = o ? { minAmount: o.minDeposit, vettingFeeBps: BigInt(o.vettingFeeBps) } : OWN_ASSET
	await checkPoolBindings(l1, p, d.expected.aspPostman, asset)
	report("pool-bindings", { entrypoint: p.entrypoint, asset: p.asset })
	report("deploy-block", { deployBlock: p.deployBlock, initializedAt: await checkDeployBlock(l1, p) })
}

const FACTORY_ARGS = [
	{ type: "address", name: "registry" },
	{ type: "bytes32", name: "l2Hub" },
	{ type: "address", name: "pool" },
	{ type: "address", name: "teeRegistry" },
	{ type: "address", name: "guardian" },
] as const
const FACTORY_ARGS_BYTES = 32 * FACTORY_ARGS.length

export type FactoryExpectation = {
	deployer: Address
	registry: Address
	hub: Hex
	pool: Address
	guardian: Address
	/** The bridge section's `deployBlock`, where discovery starts reading `PortalCreated`. */
	deployBlock: bigint
	/** The TEE registry a bridge pins (`bridge.teeRegistry`); a bridge that pins none leaves the argument unchecked. */
	teeRegistry?: Address
}

/**
 * The factory's creation transaction came from `deployer`, created `factory` no earlier than
 * `deployBlock`, carries the committed creation code (metadata aside) at its pinned size, and exactly the
 * expected constructor arguments after it, where the constructor reads them.
 */
export async function checkFactoryCreation(l1: PublicClient, txHash: Hex, factory: Address, want: FactoryExpectation): Promise<void> {
	const [tx, receipt] = await Promise.all([l1.getTransaction({ hash: txHash }), l1.getTransactionReceipt({ hash: txHash })])
	sameAddress("factory creator", tx.from, want.deployer)
	if (tx.to !== null || !receipt.contractAddress) throw new VerifyError("factory creation", `${txHash} is not a contract creation`)
	sameAddress("factory address", receipt.contractAddress, factory)
	if (want.deployBlock > receipt.blockNumber)
		throw new VerifyError("bridge deploy block", `${want.deployBlock} follows the factory's creation in block ${receipt.blockNumber}`)
	const pin = CREATION_CODES.PortalFactory
	if (size(tx.input) !== pin.size + FACTORY_ARGS_BYTES)
		throw new VerifyError(
			"factory creation",
			`the input is ${size(tx.input)} bytes, not the pinned code's ${pin.size} and ${FACTORY_ARGS_BYTES} of arguments`,
		)
	const code = creationCodeHash(slice(tx.input, 0, pin.size))
	if (code !== pin.hash) throw new VerifyError("factory creation code", `${code}, committed ${pin.hash}`)
	const [registry, l2Hub, pool, teeRegistry, guardian] = decodeAbiParameters(FACTORY_ARGS, slice(tx.input, pin.size))
	sameAddress("factory registry", registry, want.registry)
	if (BigInt(l2Hub) !== BigInt(want.hub)) throw new VerifyError("factory hub", `${l2Hub}, the file names ${want.hub}`)
	sameAddress("factory pool", pool, want.pool)
	if (want.teeRegistry) sameAddress("factory tee registry", teeRegistry, want.teeRegistry)
	sameAddress("factory guardian", guardian, want.guardian)
}

/** An L1 block by number and hash, for reads that must hold on the canonical chain. */
export type Head = { number: bigint; hash: Hex }

export async function latestHead(l1: PublicClient): Promise<Head> {
	const b = await l1.getBlock({ blockTag: "latest" })
	return { number: b.number, hash: b.hash }
}

/**
 * `head` is still the canonical block at its height: a read at its hash did not see a reorged-out state.
 * @throws VerifyError `l1 head` when another block is at that height; the read's own error when none is
 */
export async function checkHeadKept(l1: PublicClient, head: Head): Promise<void> {
	if ((await l1.getBlock({ blockNumber: head.number })).hash !== head.hash)
		throw new VerifyError("l1 head", `block ${head.number} was reorged during the check`)
}

/**
 * The factory's entries are `want` at `head`: paused until `open`, and open when verified with
 * `--opened` after it. Holds only once {@link checkHeadKept} passes for the same head.
 */
export async function checkEntries(l1: PublicClient, factory: Address, want: "paused" | "open", head: Head): Promise<void> {
	const paused = await l1.readContract({ address: factory, abi: FACTORY_ABI, functionName: "entriesPaused", blockHash: head.hash })
	if (paused && want === "open") throw new VerifyError("entries", "paused: `--opened` verifies a deployment after `open`")
	if (!paused && want === "paused")
		throw new VerifyError("entries", "open: a deployment is verified paused until `open`, and with `--opened` after it")
}

/** The record's pool root is the registry's latest root at the record's L1 block, and its time that block's. */
export async function checkRecordRoot(
	l1: PublicClient,
	aspRegistry: Address,
	r: { poolRoot: bigint; l1Block: bigint; rootTime: bigint },
): Promise<void> {
	const [root, block] = await Promise.all([
		l1.readContract({ address: aspRegistry, abi: POOL_ABI, functionName: "latestASPRoot", blockNumber: r.l1Block }),
		l1.getBlock({ blockNumber: r.l1Block }),
	])
	if (root !== r.poolRoot)
		throw new VerifyError("record root", `pool_root ${r.poolRoot}, the registry held ${root} at block ${r.l1Block}`)
	if (block.timestamp !== r.rootTime)
		throw new VerifyError("record time", `root_time ${r.rootTime}, block ${r.l1Block} is at ${block.timestamp}`)
}
