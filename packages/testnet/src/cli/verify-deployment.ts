// verify-deployment <deployment file> [--pool-only | --opened] [--bot] [--label <decimal> --min-sequence <n>] [--rehearse <manifest> | --rehearse-fork <url>]
// Read-only. --pool-only: the pool's code (the own pool's against the build, an operator's against its
// `operator` block), its bindings, roles and asset config.
// Otherwise also the bridge: the factory's creation transaction, the token class, the registry roles,
// entries paused (open with --opened, which refuses paused ones), `checkBeforeOpen` and, for a bridge pinned to a
// standalone TEE registry, that registry on its pins; with --bot, the
// record against the registry's root and its block, the bot's snapshot of it, and no birth list, on a
// file of this tree's classes only; with --label, that label ACTIVE in the bot's latest snapshot at or
// after --min-sequence.
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import { checkBeforeOpen } from "@pp/bridge-core/deploy"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { labelState, parseAspSnapshot, readRootRecord, SnapshotError } from "@pp/label-paths"
import { GuardError } from "../guards"
import { loopback } from "../network"
import type { TestnetDeployment } from "../schema"
import { checkedTeePin } from "../tee-targets"
import {
	checkEntries,
	checkFactoryCreation,
	checkHeadKept,
	checkPool,
	type checkPoolBindings,
	checkRecordRoot,
	latestHead,
	VerifyError,
} from "../verify"
import { olderGeneration, stillCanonical, watchFields, watchLists } from "../watch"
import { openContextOf } from "./context"
import { cliArgs, guarded, main, report } from "./common"

type Full = TestnetDeployment & Required<Pick<TestnetDeployment, "expected" | "pool" | "bridge">>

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

type BotNode = Pick<AztecNode, "getBlockNumber" | "getBlockData">

async function snapshotAt(d: Full, at: bigint) {
	const res = await fetch(`${loopback(d.network.botPort)}/v1/snapshots/${at}`, { signal: AbortSignal.timeout(10_000) })
	if (!res.ok) throw new VerifyError("bot snapshot", `HTTP ${res.status} for ${at}`)
	return parseAspSnapshot(await res.json())
}

type At = { number: number; hash: `0x${string}` }

/** The list watch at the tip's record: a declared birth list fails. Returns the record's snapshot, verified against it. */
async function checkLists(d: Full, record: Awaited<ReturnType<typeof readRootRecord>>) {
	const snapshot = await snapshotAt(d, record.sequence)
	let alarm: string | undefined
	try {
		alarm = watchLists(record, snapshot)
	} catch (e) {
		throw e instanceof SnapshotError ? new VerifyError("bot snapshot", e.message) : e
	}
	report("bot-lists", watchFields(record))
	if (alarm) throw new VerifyError("birth list", alarm)
	return snapshot
}

async function checkBot(
	d: Full,
	l1: Parameters<typeof checkPoolBindings>[0],
	node: BotNode,
	label?: bigint,
	minSequence?: bigint,
): Promise<void> {
	const older = await olderGeneration(d)
	if (older) throw new VerifyError("bot lists", older)
	const number = Number(await node.getBlockNumber())
	const data = await node.getBlockData(BlockNumber(number))
	if (!data) throw new VerifyError("bot record", `the node serves no block ${number}`)
	// The record and the roots it names at one block hash, so no reorg mixes two histories.
	const at: At = { number, hash: data.blockHash.toString() as At["hash"] }
	const record = await readRootRecord({ aztecNode: d.network.aztecNode, registry: d.bridge.registry, at: at.hash })
	await checkRecordRoot(l1, d.pool.aspRegistry, record)
	report("bot-record", { sequence: record.sequence, l1Block: record.l1Block })
	const snapshot = await checkLists(d, record)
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
		await checkPool(d, l1, report)
		return 0
	}
	const { d, l1, node } = await guarded(file, mode, ["expected", "pool", "bridge"], true)
	await checkPool(d, l1, report)
	await checkBridge(d, l1, node, values.opened ? "open" : "paused")
	if (values.bot) await checkBot(d, l1, node as BotNode, label, minSequence)
	report("verified", { target: d.target })
	return 0
})
