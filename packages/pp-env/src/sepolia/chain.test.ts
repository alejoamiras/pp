import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { getAddress } from "viem"
import { CANONICAL_CODE_FIXTURE, POSEIDON_LIBRARIES } from "../env/pins.ts"
import { assertCanonicalPoseidon, assertSepolia, SEPOLIA } from "./chain.ts"

test("refuses a caller's chain id, or a node's, that is not Sepolia", async () => {
	const node = (id: number) => ({ getChainId: async () => id }) as never
	await assertSepolia(node(SEPOLIA), SEPOLIA)
	await expect(assertSepolia(node(SEPOLIA), 1)).rejects.toThrow("chain 1 refused")
	await expect(assertSepolia(node(1), SEPOLIA)).rejects.toThrow("the node serves chain 1")
})

test("takes each Poseidon library only with the fixture's code at its address, at the block asked", async () => {
	const parent = join(homedir(), ".cache/pp/pp-env")
	await mkdir(parent, { recursive: true })
	const src = await mkdtemp(join(parent, "poseidon-test-"))
	try {
		const fixture = join(src, CANONICAL_CODE_FIXTURE)
		await mkdir(dirname(fixture), { recursive: true })
		await writeFile(fixture, JSON.stringify({ PoseidonT3: { code: "0xAA" }, PoseidonT4: { code: "0xbb" } }))
		const asked: unknown[] = []
		const client = (codes: string[]) =>
			({
				getCode: async (q: { address: string; blockNumber?: bigint }) => {
					asked.push(q.blockNumber)
					return codes[POSEIDON_LIBRARIES.findIndex((l) => l.address === q.address)]
				},
			}) as never
		const named = POSEIDON_LIBRARIES.map(({ name, address }) => ({ name, address: getAddress(address) }))
		expect(await assertCanonicalPoseidon(client(["0xaa", "0xBB"]), { src } as never, 7n)).toEqual(named)
		await expect(assertCanonicalPoseidon(client(["0xaa", "0xbc"]), { src } as never)).rejects.toThrow("PoseidonT4 at")
		await expect(assertCanonicalPoseidon(client([]), { src } as never)).rejects.toThrow("PoseidonT3 at")
		expect(asked.slice(0, 3)).toEqual([7n, 7n, undefined])
		await writeFile(fixture, JSON.stringify({ PoseidonT3: { code: "0xaa" } }))
		await expect(assertCanonicalPoseidon(client(["0xaa"]), { src } as never)).rejects.toThrow("has no PoseidonT4")
	} finally {
		await rm(src, { recursive: true, force: true })
	}
})
