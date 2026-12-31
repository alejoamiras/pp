/**
 * What the stack specs read in Node, from the run's manifest: the seeded user's pool client, under the
 * same keys the page derives at sign-in, the asset as the factory registered it, and pool users of a
 * spec's own.
 */
import { readFileSync } from "node:fs"
import { parseStackManifest, readRegistration, requireBlocks } from "@pp/bridge-core"
import { fromWord } from "@pp/bridge-spec/aztec"
import { type RunEnv, stackRun } from "@pp/e2e-kit/env.ts"
import { readRootRecord } from "@pp/label-paths"
import { openPoolClient, type PoolNoteView } from "@pp/pool-client"
import { type Owner, owner, seedOf } from "@pp/bridge-core/stack-actors"
import { bridgeKeysTypedData } from "@pp/bridge-spec"
import { anvilAccount, circuitsDir, derivationSignature } from "@pp/pool-client/testing"
import { createPublicClient, http, parseAbi } from "viem"

export async function seededStack(run: RunEnv) {
	const stack = stackRun(run)
	const manifest = requireBlocks(parseStackManifest(JSON.parse(readFileSync(stack.manifestPath, "utf8"))), ["bridge", "bot"])
	const { index } = stack.accounts.user
	const owner = anvilAccount(index).address
	const signature = await derivationSignature(index)
	const keys = bridgeKeysTypedData({ l1Address: owner, chainId: manifest.chainId, portal: manifest.bridge.portal })
	const bridgeSignature = await anvilAccount(index).signTypedData(keys)
	const pool = await openPoolClient({
		pool: { chainId: manifest.chainId, l1Rpc: manifest.l1Rpc, ...manifest.pool },
		l1Address: owner,
		signature,
		artifacts: { kind: "dir", path: circuitsDir() },
	})
	const reads = createPublicClient({ transport: http(manifest.l1Rpc), ccipRead: false })
	const registration = await readRegistration(reads, manifest.bridge.factory, manifest.pool.asset)
	if (!registration) throw new Error("the stack's factory registers no portal for the pool's asset")
	return {
		stack,
		manifest,
		pool,
		owner,
		signature,
		bridgeSignature,
		decimals: registration.decimals,
		symbol: fromWord(registration.symbolWord),
	}
}

/**
 * A pool user of the spec's own, at a fresh funded index, holding one approved note per value under a
 * label each, since other specs pin the seeded user's notes. Returns once the pool client reads every
 * note approved, as the page will at sign-in.
 */
export async function ownPoolUser(s: Awaited<ReturnType<typeof seededStack>>, values: readonly bigint[]): Promise<Owner> {
	const m = s.manifest
	const own = await owner(m, seedOf(m), values)
	const pool = await openPoolClient({
		pool: { chainId: m.chainId, l1Rpc: m.l1Rpc, ...m.pool },
		l1Address: own.address,
		signature: own.signature,
		artifacts: { kind: "dir", path: circuitsDir() },
	})
	const approved = async () => (await pool.notes()).filter((n) => n.status === "approved" && n.value > 0n).length
	for (let tries = 0; (await approved()) < values.length; tries++) {
		if (tries === 60) throw new Error(`the ASP approved fewer than ${values.length} of the own user's labels within a minute`)
		await new Promise((r) => setTimeout(r, 1_000))
	}
	return own
}

const ASP_ROOT = parseAbi(["function latestASPRoot() view returns (uint256)"])

/**
 * Whether the registry's record carries the pool's association-set root on Ethereum now, which the
 * allow-list bot copies into it: once it does, every pool approval made so far has posted.
 */
export async function poolRootPosted(s: Awaited<ReturnType<typeof seededStack>>): Promise<boolean> {
	const l1 = createPublicClient({ transport: http(s.manifest.l1Rpc), ccipRead: false })
	const [onL1, record] = await Promise.all([
		l1.readContract({ address: s.manifest.pool.aspRegistry, abi: ASP_ROOT, functionName: "latestASPRoot" }),
		readRootRecord({ aztecNode: s.manifest.aztecNode, registry: s.manifest.bridge.registry }),
	])
	return record.poolRoot === onL1
}

/** The seeded user's first approved note with value left; a bridged note's change counts. */
export async function approvedNote(pool: { notes(): Promise<PoolNoteView[]> }): Promise<PoolNoteView> {
	const note = (await pool.notes()).find((n) => n.value > 0n && n.status === "approved")
	if (!note) throw new Error("the stack holds no approved note with value left")
	return note
}
