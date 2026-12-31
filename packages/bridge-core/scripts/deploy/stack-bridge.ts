/**
 * A local stack's bridge: one generation on a running local network, deployed with entries paused,
 * and opened only once every binding reads back as expected. Node only; the orchestrator's, never a
 * client's. It composes the generation deploy and adds only the registry input and the opening.
 */
import { join } from "node:path"
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { Contract, type ContractBase } from "@aztec-labs/aztec.js/contracts"
import { TxStatus } from "@aztec-labs/aztec.js/tx"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { type Address, type ChainFees, defineChain, type Hex, isAddressEqual, type Transport } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { aspRootRegistryArtifact } from "../../src/asp-registry-artifact"
import { PORTAL_FACTORY_ABI } from "../../src/factory-abi"
import type { L1Ctx } from "../l1-ctx"
import { type ExpectedBindings, NodeMovedError, rollupEndpointsOf } from "../../src/generation-bindings"
import { hubTokenFor } from "../../src/hub-l2"
import { registeredTee } from "../../src/tee-registry"
import type { StackManifest } from "../../src/stack-manifest"
import { openDeployJournal } from "../deploy-manifest"
import {
	type AztecNode,
	deployGeneration,
	type GenerationInputs,
	type GenerationRecord,
	type HubTee,
	type L2Ctx,
	NO_ASP_REGISTRY,
	preCreateToken,
} from "../generation"
import { FEE_CEILING } from "../sandbox/constants"
import { createActor, SANDBOX_ACTOR_SALT, SANDBOX_ACTOR_SECRET } from "../sandbox/l2"
import { createL1Clients, createL2Wallet, createNode } from "../script-bootstrap"
import { missingEvmArtifacts } from "../script-artifacts"
import { registerHub, sponsoredFpcFee } from "../script-l2"
import { checkBeforeOpen, checkStillOpenable, type ExpectedRollup, type OpenContext } from "./open"

export type StackBridgeBlock = NonNullable<StackManifest["bridge"]>

/** The L1 contracts a generation deploys from `forge build` output; the factory creates the implementation itself. */
const DEPLOYED_FROM_FORGE = ["PortalFactory"] as const

/** The forge artifacts a deploy needs that are not built yet, as paths: empty when it can run. */
export const missingDeployArtifacts = (): string[] => missingEvmArtifacts(DEPLOYED_FROM_FORGE)

export type DeployBridgeOptions = {
	l1Rpc: string
	/** Wraps the deployer's L1 wallet transport, such as a resend when a public gateway refuses a send as
	 *  rate-limited; default the plain transport, as on a local network. */
	wrapL1WalletTransport?: (transport: Transport) => Transport
	/** The deployer's L1 chain `fees`, which price every send of it that names no fees; default viem's estimate, as on a local network. */
	l1ChainFees?: ChainFees
	aztecNode: string
	chainId: number
	pool: { poolVault: Address; asset: Address }
	/** The factory's deployer, and its guardian unless `guardian` is given. */
	deployerKey: Hex
	/** The factory's owner, the only key that opens or pauses entries and sweeps a clone's strays; default the deployer. A
	 *  generation with its own guardian opens through `openDeployedEntries`, never `openBridgeEntries`. */
	guardian?: Address
	/**
	 * The ASP registry's operators, and the ASP key, by L1 address, and window in seconds it is deployed with; absent,
	 * the hub and its token get the zero registry.
	 */
	registry?: { poster: Hex; birthIntake: Hex; aspSigner: Address; aspWindowSec: number }
	/** The enclave registry every portal of the generation takes exit co-signatures from. */
	teeRegistry: Address
	/**
	 * Whether `teeRegistry` must already hold a key; default `"required"`. `"optional"` is for a live network, whose
	 * enclave keys live only as long as their instance and register when one co-signs: until then no exit pays.
	 */
	teeKey?: "required" | "optional"
	/** Whether the hub holds `teeRegistry` and its L2 recipient for its tokens' discovery ({@link GenerationInputs.hubTee}). */
	hubTee: GenerationInputs["hubTee"]
	/**
	 * PortalFactory's creation code, as the caller read and checked it: the deploy sends it with its arguments encoded
	 * from the committed constructor and reads no artifact. `builtFactoryBytecode()` is the build as it is, for a caller
	 * that checks no pin.
	 */
	factoryBytecode: Hex
	/** Only an orchestrator passes this, before its heartbeat runs; absent, blocks come from beats. */
	forceBlock?: () => Promise<void>
	/** The deploy journal, and the deployer's PXE store unless `l2Deployer` is given; the caller owns and removes it. */
	dataDir: string
	/** A real L2 deployer account (it becomes the registry's admin). Its PXE store is then an owned
	 *  tmpfs store, never `dataDir`; default the sandbox actor. */
	l2Deployer?: { secret: Hex; salt: bigint }
	/** Default false, as on a local network. */
	proverEnabled?: boolean
	/** "node" leaves gas to the node's estimate; default the sandbox's `FEE_CEILING`. */
	gasSettings?: "node"
	/** The L2 deploy and send waits; default aztec.js's. */
	l2WaitTimeoutSec?: number
	/**
	 * The node's L1 registry and rollup as the caller approved them. Given, every node-info answer the deploy reads is
	 * held to them and to `chainId` ({@link heldNode}), the first before the PXE starts; absent, the node is trusted.
	 */
	expectedRollup?: ExpectedRollup
}

/** The node-info fields a deploy derives its L1 bindings from. */
interface NodeIdentitySource {
	getNodeInfo(): Promise<{
		l1ChainId: number
		rollupVersion: number
		l1ContractAddresses: Record<"registryAddress" | "rollupAddress" | "inboxAddress" | "outboxAddress", { toString(): string }>
	}>
}

/**
 * `node`, with each `getNodeInfo` answer held to `chainId` and `approved`: one naming another L1 chain, registry,
 * rollup, Inbox, Outbox or rollup version rejects with {@link NodeMovedError}, so nothing derived from it is sent.
 * Every other member is `node`'s own.
 */
export function heldNode<N extends NodeIdentitySource>(node: N, chainId: number, approved: ExpectedRollup): N {
	const getNodeInfo = async () => {
		const info = await node.getNodeInfo()
		const a = info.l1ContractAddresses
		const fields: [string, string, string][] = [
			["L1 chain", String(info.l1ChainId), String(chainId)],
			["registry", lc(a.registryAddress.toString()), lc(approved.l1Registry)],
			["rollup", lc(a.rollupAddress.toString()), lc(approved.rollup)],
			["inbox", lc(a.inboxAddress.toString()), lc(approved.inbox)],
			["outbox", lc(a.outboxAddress.toString()), lc(approved.outbox)],
			["rollup version", String(info.rollupVersion), String(approved.rollupVersion)],
		]
		for (const [field, seen, want] of fields)
			if (seen !== want) throw new NodeMovedError(`the node's ${field} ${seen} is not the approved ${want}`)
		return info
	}
	return new Proxy(node, {
		get(target, prop) {
			if (prop === "getNodeInfo") return getNodeInfo
			const v = Reflect.get(target, prop, target)
			return typeof v === "function" ? v.bind(target) : v
		},
	})
}

/** A deployed generation whose entries are still paused. */
export interface UnopenedBridge {
	readonly block: StackBridgeBlock
	readonly expected: ExpectedBindings
	/** Stops the deployer's PXE. Idempotent. */
	stop(): Promise<void>
	/** True once `stop()` has been called. */
	readonly stopped: boolean
}

type Internals = {
	chainId: number
	l1: L1Ctx
	wallet: Wallet
	node: AztecNode
	from: AztecAddress
	gen: GenerationRecord
	asset: Address
	registry?: ContractBase
}

const internals = new WeakMap<UnopenedBridge, Internals>()

const lc = (a: string) => a.toLowerCase() as Hex

/** The deployer's L1 chain, its sends priced by `l1ChainFees` when given. */
export const deployerChain = (o: Pick<DeployBridgeOptions, "chainId" | "l1Rpc" | "l1ChainFees">) =>
	defineChain({
		id: o.chainId,
		name: "stack",
		nativeCurrency: { decimals: 18, name: "Ether", symbol: "ETH" },
		rpcUrls: { default: { http: [o.l1Rpc] } },
		...(o.l1ChainFees && { fees: o.l1ChainFees }),
	})

function l1For(o: DeployBridgeOptions): L1Ctx {
	const chain = deployerChain(o)
	const account = privateKeyToAccount(o.deployerKey)
	const l1 = createL1Clients({ chain, rpcUrl: o.l1Rpc, account, wrapWalletTransport: o.wrapL1WalletTransport })
	return { ...l1, account } as unknown as L1Ctx
}

async function l2For(o: DeployBridgeOptions, wallet: Wallet, node: AztecNode): Promise<L2Ctx> {
	const { fee: sponsored } = await sponsoredFpcFee(wallet)
	const fee = o.gasSettings === "node" ? sponsored : { ...sponsored, gasSettings: FEE_CEILING }
	const { secret, salt } = o.l2Deployer ?? { secret: SANDBOX_ACTOR_SECRET, salt: SANDBOX_ACTOR_SALT }
	const actor = await createActor(wallet, node, fee, secret, salt, (line) => console.log(`[bridge] ${line}`))
	const from = actor.address
	const timeout = o.l2WaitTimeoutSec === undefined ? {} : { timeout: o.l2WaitTimeoutSec }
	return {
		wallet,
		node,
		from,
		deployOpts: { from, fee, wait: { waitForStatus: TxStatus.CHECKPOINTED, ...timeout } } as never,
		sendOpts: { from, fee, wait: { waitForStatus: TxStatus.PROPOSED, ...timeout } } as never,
		...(o.forceBlock ? { forceBlock: o.forceBlock } : {}),
	}
}

/**
 * The deployer is the registry's admin; poster and intake come from the caller (the bot's accounts). Returns the
 * constructor arguments too, which the manifest records: the registry's own views read the current roles.
 */
async function deployRegistry(l2: L2Ctx, r: NonNullable<DeployBridgeOptions["registry"]>) {
	const args = {
		admin: lc(l2.from.toString()),
		poster: lc(r.poster),
		birthIntake: lc(r.birthIntake),
		aspSigner: lc(r.aspSigner),
		aspWindowSec: r.aspWindowSec,
	}
	const roles = [args.admin, args.poster, args.birthIntake].map((a) => AztecAddress.fromStringUnsafe(a))
	const encoded = [...roles, EthAddress.fromString(args.aspSigner), args.aspWindowSec]
	const sent = await Contract.deploy(l2.wallet, aspRootRegistryArtifact, encoded).send(l2.deployOpts as never)
	return { contract: (sent as unknown as { contract: ContractBase }).contract, args }
}

/**
 * The fields of the bridge block a generation deploy writes; the enclave pin is added by whoever pins the enclave. Every
 * record of a deploy (the testnet candidate's allowlist among them) must take each of them.
 */
export const DEPLOYED_BRIDGE_FIELDS = [
	"factory",
	"portal",
	"hub",
	"token",
	"registry",
	"registryArgs",
	"deployBlock",
	"decimals",
	"nameWord",
	"symbolWord",
] as const satisfies readonly (keyof StackBridgeBlock)[]

type DeployedBridgeBlock = Pick<StackBridgeBlock, (typeof DEPLOYED_BRIDGE_FIELDS)[number]>

/** `b`, refused by the compiler when it has a top-level key `DEPLOYED_BRIDGE_FIELDS` lacks, a spread one included. */
const deployedBlock = <T extends DeployedBridgeBlock>(
	b: T & (Exclude<keyof T, (typeof DEPLOYED_BRIDGE_FIELDS)[number]> extends never ? unknown : never),
): DeployedBridgeBlock => b

type Deployed = { gen: GenerationRecord; block: DeployedBridgeBlock; registry?: ContractBase }

async function deployOnto(o: DeployBridgeOptions, l1: L1Ctx, l2: L2Ctx): Promise<Deployed> {
	const info = await l2.node.getNodeInfo()
	const registryL1 = lc(info.l1ContractAddresses.registryAddress.toString())
	const deployBlock = await l1.pub.getBlockNumber()
	const deployed = o.registry ? await deployRegistry(l2, o.registry) : undefined
	const registry = deployed?.contract
	const aspRegistry = registry ? lc(registry.address.toString()) : (NO_ASP_REGISTRY as Hex)
	const journal = openDeployJournal(join(o.dataDir, "journal.jsonl"), {
		l1ChainId: o.chainId,
		rollupVersion: Number(info.rollupVersion),
		deployer: lc(l1.account.address),
		registry: registryL1,
	})
	const inputs = {
		registry: registryL1,
		pool: o.pool.poolVault,
		guardianL1: o.guardian ?? l1.account.address,
		aspRegistry,
		teeRegistry: o.teeRegistry,
		teeKey: o.teeKey,
		hubTee: o.hubTee,
		factoryBytecode: o.factoryBytecode,
	}
	const gen = await deployGeneration(l1, l2, inputs, journal)
	const token = await preCreateToken(l1, l2, gen, o.pool.asset, journal)
	const block = deployedBlock({
		factory: gen.l1.factory,
		portal: token.portal as Address,
		hub: lc(gen.l2.hub.address),
		token: lc(token.l2Token),
		registry: aspRegistry,
		...(deployed ? { registryArgs: deployed.args } : {}),
		deployBlock,
		decimals: token.decimals,
		nameWord: token.nameWord as Hex,
		symbolWord: token.symbolWord as Hex,
	})
	return { gen, block, ...(registry ? { registry } : {}) }
}

/** A real deployer's store is an owned tmpfs store (`createL2Wallet` refuses disk for real keys); the sandbox actor's sits in `dataDir`. */
export function deployerWalletOptions(o: Pick<DeployBridgeOptions, "aztecNode" | "dataDir" | "l2Deployer" | "proverEnabled">) {
	const proverEnabled = o.proverEnabled ?? false
	return o.l2Deployer
		? { nodeUrl: o.aztecNode, proverEnabled, sandboxKeysOnly: false }
		: { nodeUrl: o.aztecNode, proverEnabled, sandboxKeysOnly: true, dataDirectory: join(o.dataDir, "pxe") }
}

/**
 * Deploys a generation and pre-creates the pool asset's portal, with entries paused. The deployer's
 * PXE is stopped before this rejects; on success the caller owns `stop()` from the moment it returns.
 * @throws Error before the PXE starts and before any send when `teeRegistry` holds no registered key ({@link registeredTee})
 *   and `teeKey` is not `"optional"`
 * @throws NodeMovedError when a node answer leaves `expectedRollup`: before the PXE starts for the first, and for a later
 *   one before any send derived from it; no `getNodeInfo` answer is read after the first L1 send
 */
export async function deployBridgeGeneration(o: DeployBridgeOptions): Promise<UnopenedBridge> {
	const l1 = l1For(o)
	// Before the PXE starts and before any send, the deployer's account and the ASP registry included.
	if (o.teeKey !== "optional") await registeredTee(l1.pub, o.teeRegistry)
	const node = o.expectedRollup ? heldNode(createNode(o.aztecNode), o.chainId, o.expectedRollup) : createNode(o.aztecNode)
	// The bindings' rollup, read once and first: held, it refuses a moved node before the PXE starts, and no read that
	// could refuse one follows an L1 send.
	const rollup = await rollupEndpointsOf(node)
	const wallet = (await createL2Wallet(deployerWalletOptions(o))) as unknown as Wallet
	let stopped: Promise<void> | undefined
	const stop = () => {
		stopped ??= (wallet as unknown as { stop(): Promise<void> }).stop()
		return stopped
	}
	try {
		const l2 = await l2For(o, wallet, node)
		const { gen, block, registry } = await deployOnto(o, l1, l2)
		const expected: ExpectedBindings = {
			factory: gen.l1.factory,
			implementation: gen.l1.implementation,
			hub: block.hub,
			guardian: lc(o.guardian ?? l1.account.address),
			...rollup,
			pool: lc(o.pool.poolVault),
			teeRegistry: lc(o.teeRegistry),
			portals: [{ token: lc(o.pool.asset), portal: lc(block.portal) }],
		}
		const u: UnopenedBridge = Object.freeze({
			block: Object.freeze(block),
			expected: Object.freeze(expected),
			stop,
			get stopped() {
				return stopped !== undefined
			},
		})
		internals.set(u, {
			chainId: o.chainId,
			l1,
			wallet,
			node,
			from: l2.from,
			gen,
			asset: o.pool.asset,
			...(registry ? { registry } : {}),
		})
		return u
	} catch (e) {
		await stop().catch(() => {})
		throw e
	}
}

/** The checks read `expected` and the opening writes to the handle's factory, so both must be one generation. */
function assertOwnGeneration(h: Internals, block: StackBridgeBlock, e: ExpectedBindings): void {
	const own =
		isAddressEqual(e.factory, block.factory) &&
		isAddressEqual(e.implementation, h.gen.l1.implementation) &&
		e.hub.toLowerCase() === block.hub &&
		e.portals.some((p) => isAddressEqual(p.token, h.asset) && isAddressEqual(p.portal, block.portal))
	if (!own) throw new Error("the expected bindings name another generation than the one this handle deployed")
}

async function readBack(h: Internals, block: StackBridgeBlock): Promise<void> {
	const read = (functionName: "portalOf" | "predictPortal") =>
		h.l1.pub.readContract({ address: block.factory, abi: PORTAL_FACTORY_ABI, functionName, args: [h.asset] })
	const [portal, predicted] = await Promise.all([read("portalOf"), read("predictPortal")])
	if (!isAddressEqual(portal, predicted) || !isAddressEqual(portal, block.portal))
		throw new Error(`factory.portalOf(asset) ${portal} is not predictPortal(asset) ${predicted} or the deployed ${block.portal}`)
	const hub = await registerHub(h.wallet, h.gen.l2.hub)
	const token = await hubTokenFor(hub, h.asset, h.from.toString())
	if (token?.toLowerCase() !== block.token) throw new Error(`hub.token_for(asset) is ${token}, not the deployed ${block.token}`)
}

/** The pair the deploy fixed for the hub before sending it. */
const hubTeeOfRecord = (gen: GenerationRecord): HubTee => {
	const [, , , teeRegistry, teeL2Recipient] = gen.l2.hub.constructorArgs
	return { teeRegistry, teeL2Recipient }
}

/** `checkBeforeOpen`'s context for the handle: `given`'s rollup and enclave registry, and the generation's L1 registry. */
function openContextOf(h: Internals, block: StackBridgeBlock, e: ExpectedBindings): OpenContext {
	return {
		chainId: h.chainId,
		l1: h.l1.pub as never,
		node: h.node as never,
		factory: block.factory,
		portals: e.portals.map((p) => ({
			asset: p.token,
			portal: p.portal,
			...(isAddressEqual(p.token, h.asset) ? { l2Token: block.token } : {}),
		})),
		hub: block.hub,
		registry: block.registry,
		registryArgs: block.registryArgs,
		expected: {
			guardian: e.guardian,
			pool: e.pool,
			rollup: {
				l1Registry: h.gen.l1.registry,
				rollup: e.rollup,
				inbox: e.inbox,
				outbox: e.outbox,
				rollupVersion: e.rollupVersion,
			},
			teeRegistry: e.teeRegistry,
			hubTee: hubTeeOfRecord(h.gen),
		},
	}
}

/**
 * Opens entries once the deployment reads back as `expected`: portal and token lookups, then
 * {@link checkBeforeOpen} (every factory and implementation binding, the rollup, a v1 hub: a legacy
 * hub would strand every bridge behind a message nothing can claim). Any mismatch throws with entries
 * still paused.
 * @throws BindingMismatchError, LegacyHubError, OpenRefusedError, or Error naming the read that disagreed
 */
export async function openBridgeEntries(u: UnopenedBridge, given: ExpectedBindings): Promise<StackBridgeBlock> {
	const h = internals.get(u)
	if (!h) throw new Error("openBridgeEntries takes the value deployBridgeGeneration returned")
	// Copied before any await: what is checked against the chain must be what was checked as this generation's.
	const expected = structuredClone(given)
	assertOwnGeneration(h, u.block, expected)
	if (!isAddressEqual(h.gen.l1.guardian, h.l1.account.address))
		throw new Error("this generation has its own guardian: open it with openDeployedEntries")
	await readBack(h, u.block)
	const ctx = openContextOf(h, u.block, expected)
	await checkBeforeOpen(ctx)
	await checkStillOpenable(ctx)
	const factory = { address: u.block.factory, abi: PORTAL_FACTORY_ABI } as const
	const hash = await h.l1.wallet.writeContract({
		...factory,
		functionName: "setEntriesPaused",
		args: [false],
		account: h.l1.account,
		chain: h.l1.wallet.chain,
	})
	if ((await h.l1.pub.waitForTransactionReceipt({ hash })).status !== "success")
		throw new Error(`setEntriesPaused(false) reverted (${hash})`)
	if (await h.l1.pub.readContract({ ...factory, functionName: "entriesPaused" })) throw new Error("entries still paused after opening")
	return u.block
}

/** The generation's L1 owner reads, for a caller checking that entries stayed paused. */
export async function entriesPaused(u: UnopenedBridge): Promise<boolean> {
	const h = internals.get(u)
	if (!h) throw new Error("entriesPaused takes the value deployBridgeGeneration returned")
	return h.l1.pub.readContract({ address: u.block.factory, abi: PORTAL_FACTORY_ABI, functionName: "entriesPaused" })
}

/** The registry's admin, poster and birth intake as the deployed contract reports them. */
export async function registryViews(u: UnopenedBridge): Promise<{ admin: Hex; poster: Hex; birthIntake: Hex }> {
	const h = internals.get(u)
	if (!h?.registry) throw new Error("registryViews takes a generation deployed with registry inputs")
	const registry = h.registry
	const read = async (name: "get_admin" | "get_poster" | "get_birth_intake") => {
		const r = (await registry.methods[name]().simulate({ from: h.from } as never)) as { result?: unknown }
		return lc(String(r.result ?? r))
	}
	return { admin: await read("get_admin"), poster: await read("get_poster"), birthIntake: await read("get_birth_intake") }
}
