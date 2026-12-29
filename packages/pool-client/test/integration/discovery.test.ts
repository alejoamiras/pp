import { type AbiFunction, createPublicClient, getAbiItem, type Hex, hexToBigInt, http, isHex, toFunctionSelector } from "viem"
import { afterAll, beforeAll, expect, inject, it, vi } from "vitest"
import { POOL_VAULT_VIEWS_ABI } from "../../src/abi.ts"
import { openPoolClient } from "../../src/index.ts"
import { KeptLogs } from "../../src/kept-logs.ts"
import { poolConfig, type UpEnv } from "../support/env.ts"
import { circuitsDir } from "../support/paths.ts"
import { seeder } from "../support/seed.ts"

const env = JSON.parse(inject("poolEnv")) as UpEnv
const pool = poolConfig(env)
/** No other suite uses this account. */
const OWNER = 8
const COMMITMENTS = toFunctionSelector(getAbiItem({ abi: POOL_VAULT_VIEWS_ABI, name: "commitments" }) as AbiFunction)

/**
 * Where each scan of the current pass started: its first multi-block log range, whether the endpoint or the client's
 * kept answers served it, and the ASP's `since`.
 */
const starts: bigint[] = []
/** Each log query of the current pass with the block after its range: the same query from there continues a scan the SDK split. */
const continued = new Set<string>()
const nextPass = () => {
	starts.length = 0
	continued.clear()
}
/** The heads the endpoint served once `watching`. */
const served = new Set<bigint>()
let watching = false
let failing = false

type Filter = { fromBlock?: Hex; toBlock?: Hex; address?: unknown; topics?: unknown; data?: Hex; input?: Hex }
type Call = { id?: number; method?: string; params?: [Filter] }

const query = (f: Filter, at: bigint) => JSON.stringify([f.address ?? null, f.topics ?? null, String(at)])

/** Records the log query `f` of the current pass: a scan's start, unless it continues one. */
function asked(f: Filter | undefined): void {
	if (!f?.fromBlock || f.fromBlock === f.toBlock) return
	const from = hexToBigInt(f.fromBlock)
	if (!continued.has(query(f, from))) starts.push(from)
	if (f.toBlock && isHex(f.toBlock)) continued.add(query(f, hexToBigInt(f.toBlock) + 1n))
}

/** The endpoint's answer to `call`, if it is not the real one. */
function atEndpoint({ id, method, params }: Call): Response | undefined {
	const f = params?.[0]
	if (method === "eth_getLogs") asked(f)
	const data = f?.data ?? f?.input
	if (failing && method === "eth_call" && data?.startsWith(COMMITMENTS))
		return Response.json({ jsonrpc: "2.0", id, error: { code: -32000, message: "unavailable" } })
	return undefined
}

async function noteHead(call: Call | undefined, answer: Response): Promise<void> {
	if (watching && call?.method === "eth_blockNumber") served.add(hexToBigInt(((await answer.clone().json()) as { result: Hex }).result))
}

beforeAll(() => {
	// A log range answered from the client's memory never reaches fetch; it is still a range the scan read.
	const get = KeptLogs.prototype.get
	vi.spyOn(KeptLogs.prototype, "get").mockImplementation(function (this: KeptLogs, key: string) {
		const hit = get.call(this, key)
		if (hit !== undefined) asked((JSON.parse(key) as [Filter])[0])
		return hit
	})
	const realFetch = globalThis.fetch
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = new URL(String(input instanceof Request ? input.url : input), "http://_")
		const body = init?.body
		const call = url.href === new URL(pool.l1Rpc).href && typeof body === "string" ? (JSON.parse(body) as Call) : undefined
		const answer = call && atEndpoint(call)
		if (answer) return answer
		const since = url.pathname.endsWith("/public/note-events") ? url.searchParams.get("since") : null
		if (since !== null) starts.push(BigInt(since))
		const real = await realFetch(input, init)
		await noteHead(call, real)
		return real
	})
})

afterAll(() => {
	vi.restoreAllMocks()
})

it("each pass starts at the deploy block or a head the endpoint served, lists a note once it settles, then starts past it", async () => {
	const seed = seeder(env)
	const user = await seed.user(OWNER)
	await seed.mint(user.address, 100n)
	await user.register()
	const note = await user.deposit(10n)
	const noteBlock = await createPublicClient({ transport: http(pool.l1Rpc), ccipRead: false }).getBlockNumber()
	// The note's block must differ from every head the client reads.
	await seed.mine(3)
	const fromServed = () => starts.filter((s) => s !== pool.deployBlock && !served.has(s))

	watching = true
	failing = true
	const client = await openPoolClient({
		pool,
		l1Address: user.address,
		signature: user.signature,
		artifacts: { kind: "dir", path: circuitsDir() },
	})
	expect(await client.notes()).not.toContainEqual(expect.objectContaining({ commitment: note.commitment }))
	await seed.mine(1)
	nextPass()
	await client.notes()
	expect(starts.length, "the second pass scanned").toBeGreaterThan(0)
	expect(fromServed()).toEqual([])

	failing = false
	await seed.mine(1)
	expect(await client.notes()).toContainEqual(expect.objectContaining({ commitment: note.commitment, value: 10n }))
	await seed.mine(1)
	nextPass()
	await client.notes()
	expect(starts.length, "the last pass scanned").toBeGreaterThan(0)
	expect(fromServed()).toEqual([])
	expect(starts.filter((s) => s <= noteBlock)).toEqual([])
})
