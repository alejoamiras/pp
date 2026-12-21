// verify-deployment <deployment file> [--pool-only | --opened] [--bot] [--label <decimal> --min-sequence <n>] [--rehearse <manifest> | --rehearse-fork <url>]
// Read-only. --pool-only: the pool's code (the own pool's against the build, an operator's against its
// `operator` block), its bindings, roles and asset config.
// Otherwise also the bridge: the factory's creation transaction, the token class, the registry roles,
// entries paused (open with --opened, which refuses paused ones), `checkBeforeOpen` and, for a bridge pinned to a
// standalone TEE registry, that registry on its pins; with --bot, the
// record against the registry's root and its block, the bot's snapshot of it with any leaf in both
// lists, the declared births against the shields that landed and the birth headroom; with --label,
// that label ACTIVE in the bot's latest snapshot at or after --min-sequence.
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import { checkBeforeOpen } from "@pp/bridge-core/deploy"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { labelState, parseAspSnapshot, readRootRecord, SnapshotError } from "@pp/label-paths"
import { GuardError } from "../guards"
import { loopback, SEPOLIA } from "../network"
import { checkOperator } from "../operator"
import type { TestnetDeployment } from "../schema"
import { checkedTeePin } from "../tee-targets"
import {
	checkDeployBlock,
	checkEntries,
	checkFactoryCreation,
	checkHeadKept,
	checkPoolBindings,
	checkRecordRoot,
	latestHead,
	OWN_ASSET,
	VerifyError,
} from "../verify"
import { birthShortfall, liveBirthLogs, stillCanonical, watchFields, watchLists } from "../watch"
import { openContextOf } from "./context"
import { cliArgs, guarded, main, report } from "./common"

type WithPool = TestnetDeployment & Required<Pick<TestnetDeployment, "expected" | "pool">>
type Full = TestnetDeployment & Required<Pick<TestnetDeployment, "expected" | "pool" | "bridge">>

async function checkPool(d: WithPool, l1: Parameters<typeof checkPoolBindings>[0]): Promise<void> {
	const p = d.pool
	if (d.target === "own" && d.network.l1ChainId === SEPOLIA) {
		if (!p.accessRouter || !p.relay) throw new VerifyError("pool", "the own pool's section names no access router or relay")
		const deployment = { ...p, pool: p.poolVault, accessRouter: p.accessRouter, relay: p.relay }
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

async function checkBridge(d: Full, l1: Parameters<typeof checkPoolBindings>[0], node: unknown, entries: "paused" | "open"): Promise<void> {
	const b = d.bridge
	await checkFactoryCreation(l1, b.factoryTx, b.factory, {
		deployer: d.expected.l1Deployer,
		registry: d.network.l1Registry,
		hub: b.hub,
		pool: d.pool.poolVault,
		guardian: d.expected.guardian,
		deployBlock: b.deployBlock,
		...(b.teeRegistry ? { teeRegistry: b.teeRegistry } : {}),
	})
	const n = node as { getContract(a: AztecAddress): Promise<{ currentContractClassId: { toString(): string } } | undefined> }
	const token = await n.getContract(AztecAddress.fromStringUnsafe(b.token))
	if (BigInt(token?.currentContractClassId.toString() ?? 0) !== BigInt(d.expected.tokenClassId))
		throw new VerifyError("token class", `${token?.currentContractClassId ?? "no contract"}, the file names ${d.expected.tokenClassId}`)
	const head = await latestHead(l1)
	await checkEntries(l1, b.factory, entries, head)
	await checkBeforeOpen(openContextOf(d, l1, node))
	const tee = await checkedTeePin(l1, d)
	if (tee) report("tee-pin", tee)
	await checkHeadKept(l1, head)
	report("bridge", { factory: b.factory, token: b.token, paused: entries === "paused" })
}

type BotNode = Pick<AztecNode, "getBlockNumber" | "getBlockData" | "getPublicLogsByTags">

async function snapshotAt(d: Full, at: bigint) {
	const res = await fetch(`${loopback(d.network.botPort)}/v1/snapshots/${at}`, { signal: AbortSignal.timeout(10_000) })
	if (!res.ok) throw new VerifyError("bot snapshot", `HTTP ${res.status} for ${at}`)
	return parseAspSnapshot(await res.json())
}

type At = { number: number; hash: `0x${string}` }

/**
 * Both list checks at the tip's record; more births declared than shields and request payments landed
 * fails, and so does a history of either the node did not serve whole. Returns the record's snapshot, verified against it.
 */
async function checkLists(d: Full, node: BotNode, record: Awaited<ReturnType<typeof readRootRecord>>, at: At) {
	const snapshot = await snapshotAt(d, record.sequence)
	const w = await watchLists(liveBirthLogs(node, d.bridge.token, at), record, at.number, snapshot).catch((e: unknown) => {
		throw e instanceof SnapshotError ? new VerifyError("bot snapshot", e.message) : e
	})
	report("bot-lists", watchFields(record, w))
	const short = birthShortfall(record, w, at.number)
	if (short) throw new VerifyError(short.kind === "over" ? "birth size" : "birth history", short.message)
	return snapshot
}

async function checkBot(
	d: Full,
	l1: Parameters<typeof checkPoolBindings>[0],
	node: BotNode,
	label?: bigint,
	minSequence?: bigint,
): Promise<void> {
	const number = Number(await node.getBlockNumber())
	const data = await node.getBlockData(BlockNumber(number))
	if (!data) throw new VerifyError("bot record", `the node serves no block ${number}`)
	// The record, its snapshot and the shield logs all at one block hash, so no reorg mixes two histories.
	const at: At = { number, hash: data.blockHash.toString() as At["hash"] }
	const record = await readRootRecord({ aztecNode: d.network.aztecNode, registry: d.bridge.registry, at: at.hash })
	await checkRecordRoot(l1, d.pool.aspRegistry, record)
	report("bot-record", { sequence: record.sequence, l1Block: record.l1Block })
	const snapshot = await checkLists(d, node, record, at)
	// A reorg during the reads leaves the verdicts on a discarded block, so the block is checked again
	// once every read is done.
	if (!(await stillCanonical(node, at)))
		throw new VerifyError("bot record", `block ${at.number} was replaced during the check: run it again`)
	if (label === undefined) return
	if (minSequence !== undefined && record.sequence < minSequence)
		throw new VerifyError("record sequence", `${record.sequence}, below --min-sequence ${minSequence}`)
	// The record's own snapshot, not the latest: a post since the record read cannot stale the check.
	const state = labelState(record, snapshot, label)
	if (state !== "ACTIVE") throw new VerifyError("label", `${label} is ${state} at sequence ${record.sequence}`)
	report("label", { label, state, sequence: record.sequence })
}

const decimalArg = (name: string, v: unknown): bigint | undefined => {
	if (v === undefined) return undefined
	if (typeof v !== "string" || !/^(0|[1-9][0-9]*)$/.test(v)) throw new GuardError("argv", `--${name} takes a decimal`)
	return BigInt(v)
}

await main(async () => {
	const { file, mode, values, rest } = cliArgs(process.argv.slice(2), {
		"pool-only": { type: "boolean" },
		opened: { type: "boolean" },
		bot: { type: "boolean" },
		label: { type: "string" },
		"min-sequence": { type: "string" },
	})
	if (rest.length > 0) throw new GuardError("argv", "verify-deployment takes the deployment file alone, then its flags")
	const label = decimalArg("label", values.label)
	const minSequence = decimalArg("min-sequence", values["min-sequence"])
	if (label !== undefined && !values.bot) throw new GuardError("argv", "--label reads the bot's snapshot: pass --bot too")
	if (minSequence !== undefined && label === undefined)
		throw new GuardError("argv", "--min-sequence bounds the --label check: pass --label too")
	if (values["pool-only"] && (values.opened || values.bot))
		throw new GuardError("argv", "--pool-only checks the pool alone: drop --opened, --bot and --label")
	if (values["pool-only"]) {
		const { d, l1 } = await guarded(file, mode, ["expected", "pool"], false)
		await checkPool(d, l1)
		return 0
	}
	const { d, l1, node } = await guarded(file, mode, ["expected", "pool", "bridge"], true)
	await checkPool(d, l1)
	await checkBridge(d, l1, node, values.opened ? "open" : "paused")
	if (values.bot) await checkBot(d, l1, node as BotNode, label, minSequence)
	report("verified", { target: d.target })
	return 0
})
