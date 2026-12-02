import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { type Address, getAddress, parseAbi, parseAbiItem, type PublicClient } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import type { PoolUser } from "../../src/client/types.ts"
import { type Labels, createLabels } from "../../src/sepolia/labels.ts"
import { autoPostmanIndex } from "../../src/env/auto-approve.ts"
import { anvilKey, DEPLOYER_INDEX, USER_INDEX } from "../../src/env/harness/anvil.ts"
import { localClients, type PoolEnv, startPoolEnv } from "../../src/env/index.ts"

const ROOT_UPDATED = parseAbiItem("event ASPRootUpdated(uint256 indexed _root, bytes _ipfsCID)")
const LATEST_ROOT = parseAbi(["function latestASPRoot() view returns (uint256)"])

describe.skipIf(!process.env.PP_ENV_INTEGRATION)("a pool env with auto-approval", () => {
	let env: PoolEnv
	let client: PublicClient
	let user: PoolUser
	let labels: Labels

	const aspJson = async (path: string): Promise<Record<string, unknown>> => (await fetch(env.asp.url + path)).json()
	// Waits on the ASP before the user's first sync: this client runs the checkout's unpatched SDK, which
	// promotes a note it already synced as PENDING only on evidence the mock ASP's snapshot never carries.
	const approvedAtAsp = async (label: bigint, timeoutMs = 30_000): Promise<void> => {
		// The route's parameter is the leaf, Poseidon(label), whatever its path says.
		const leaf = labels.leafOf(label)
		for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await Bun.sleep(250))
			if ((await aspJson(`/labels/${leaf}/status`)).status === "approved") return
		throw new Error(`label ${label} was not approved within ${timeoutMs} ms`)
	}
	const statusOf = (commitment: bigint) => user.notes().find((n) => n.commitment === commitment)?.status

	beforeAll(async () => {
		env = await startPoolEnv({ autoApprove: true })
		labels = await createLabels(anvilKey(autoPostmanIndex(env.deployerIndex)))
		client = localClients(env.rpcUrl, anvilKey(DEPLOYER_INDEX)).client
		user = await env.createUser({ accountIndex: USER_INDEX })
		await env.mint(user.address, 1_000n)
		await user.registerKeystore()
	})

	afterAll(async () => {
		await env?.stop()
	})

	test("approves a deposit no one approved, alongside explicit approvals and deployer sends, posting only as its own postman", async () => {
		const first = await user.deposit({ asset: env.asset, value: 100n })
		await approvedAtAsp(first.label)
		await user.sync()
		expect(statusOf(first.commitment)).toBe("ACTIVE")

		const second = await user.deposit({ asset: env.asset, value: 50n })
		const someone: Address = privateKeyToAccount(anvilKey(9)).address
		// The root post and a deployer mint at once: they must not share a nonce.
		await Promise.all([env.asp.approveLabel(second.label), env.mint(someone, 1n)])
		await approvedAtAsp(second.label)
		await user.sync()
		expect(statusOf(second.commitment)).toBe("ACTIVE")

		const served = BigInt(String((await aspJson("/association-set/root")).root))
		const onChain = await client.readContract({ address: env.deployment.aspRegistry, abi: LATEST_ROOT, functionName: "latestASPRoot" })
		expect(onChain).toBe(served)
		const logs = await client.getLogs({
			address: env.deployment.aspRegistry,
			event: ROOT_UPDATED,
			fromBlock: env.deployment.deployBlock,
		})
		const senders = await Promise.all(
			logs.map(async (l) => getAddress((await client.getTransaction({ hash: l.transactionHash })).from)),
		)
		expect(logs.length).toBeGreaterThan(0)
		expect(new Set(senders)).toEqual(new Set([privateKeyToAccount(anvilKey(autoPostmanIndex(env.deployerIndex))).address]))
	})
})
