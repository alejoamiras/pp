import { type Hex, readRootRecord } from "@pp/label-paths"
import { type Address, createPublicClient, http, parseAbi, type PublicClient } from "viem"
import { afterAll, describe, expect, test } from "vitest"
import { SEED_USER_INDEX } from "../../src/accounts.ts"
import { nodeRpc } from "../../src/node-rpc.ts"
import { SEED_NOTE_VALUE } from "../../src/seed.ts"
import { bootStack, type Stack } from "../../src/stack.ts"

const SLOT = 72n
/** The sandbox's anvil stamps each block this long after the one before, `evm_mine`'s included. */
const L1_BLOCK = 12n
const ASP_REGISTRY_ABI = parseAbi(["function latestASPRoot() view returns (uint256)"])

type Globals = { header: { globalVariables: { timestamp: string; slotNumber: string } } }

/** The newest checkpointed Aztec block's slot, and the genesis time its stamp implies. */
async function aztecSlot(nodeUrl: string): Promise<{ slot: bigint; genesis: bigint }> {
	const tips = await nodeRpc<{ checkpointed: { block: { number: number } } }>(nodeUrl, "node_getChainTips")
	const g = (await nodeRpc<Globals>(nodeUrl, "node_getBlockData", [tips.checkpointed.block.number])).header.globalVariables
	const slot = BigInt(g.slotNumber)
	return { slot, genesis: BigInt(g.timestamp) - slot * SLOT }
}

/** `latestASPRoot()` at the newest Ethereum block not after `time`, as a bot pinned to that time reads it; `null` while the set is empty. */
async function aspRootAsOf(client: PublicClient, registry: Address, time: bigint): Promise<bigint | null> {
	let block = await client.getBlock({ blockTag: "latest" })
	while (block.timestamp > time) block = await client.getBlock({ blockNumber: block.number - 1n })
	return client
		.readContract({ address: registry, abi: ASP_REGISTRY_ABI, functionName: "latestASPRoot", blockNumber: block.number })
		.catch(() => null)
}

describe.skipIf(!process.env.PP_STACK_INTEGRATION)("the bot step", () => {
	let stack: Stack | undefined
	afterAll(async () => {
		await stack?.stop()
	})

	// An Aztec block built after the seed is stamped at the start of a slot Ethereum is already inside,
	// before the block that holds the seed's last ASP root.
	test("the first post carries the seed's last ASP root even when the next Aztec block would predate it", async () => {
		let root: bigint | undefined
		stack = await bootStack(
			{},
			{
				beforeBot: async ({ net, pool }) => {
					const client = createPublicClient({ transport: http(net.anvilUrl), ccipRead: false })
					const { slot, genesis } = await aztecSlot(net.nodeUrl)
					const nextL1 = async () => (await client.getBlock({ blockTag: "latest" })).timestamp + L1_BLOCK - genesis
					// Ethereum's next block opens a slot no Aztec block holds yet: the writes below fill that slot from its start, the root last.
					for (let t = await nextL1(), mined = 0; t / SLOT <= slot || t % SLOT !== 0n; t = await nextL1(), mined++) {
						if (mined > 12) throw new Error(`Ethereum's next block at ${t} never meets a slot boundary`)
						await nodeRpc(net.anvilUrl, "evm_mine")
					}
					const user = await pool.createUser({ accountIndex: SEED_USER_INDEX })
					await pool.mint(user.address, SEED_NOTE_VALUE)
					const { label } = await user.deposit({ asset: pool.asset, value: SEED_NOTE_VALUE })
					root = await pool.asp.approveLabel(label)
					const next = (await nextL1()) / SLOT
					const seen = await aspRootAsOf(client, pool.deployment.aspRegistry, genesis + next * SLOT)
					if (seen === root)
						throw new Error(`a block stamped at slot ${next}'s start already sees the new root: nothing to reproduce`)
				},
			},
		)
		const registry = stack.manifest.bridge?.registry as Hex
		const record = await readRootRecord({ aztecNode: stack.manifest.aztecNode, registry })
		expect(record.sequence).toBe(1n)
		expect(record.poolRoot).toBe(root)
	})
})
