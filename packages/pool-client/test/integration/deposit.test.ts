import { encodeFunctionData } from "viem"
import { expect, inject, it } from "vitest"
import { ERC20_ABI } from "../../src/abi.ts"
import { openPoolClient } from "../../src/index.ts"
import { poolConfig, type UpEnv } from "../support/env.ts"
import { circuitsDir } from "../support/paths.ts"
import { seeder } from "../support/seed.ts"
import { anvilAccount, derivationSignature } from "../support/users.ts"

const env = JSON.parse(inject("poolEnv")) as UpEnv
const pool = poolConfig(env)
/** No other suite uses this account, so it starts with no balance and no allowance. */
const OWNER = 6

it("prepares with no balance and no signer; the calls land, the client finds its note and sees it approved later; a residual allowance gets a zero reset", async () => {
	const seed = seeder(env)
	const owner = anvilAccount(OWNER).address
	const client = await openPoolClient({
		pool,
		l1Address: owner,
		signature: await derivationSignature(OWNER),
		artifacts: { kind: "dir", path: circuitsDir() },
	})

	const first = await client.prepareDeposit(40n)
	expect(first.calls.map((c) => c.kind)).toEqual(["approve", "deposit"])
	await seed.mint(owner, first.debit + 1n)
	for (const call of first.calls) await seed.send(OWNER, call)
	expect(await client.notes()).toContainEqual(expect.objectContaining({ commitment: first.commitment, value: 40n, status: "pending" }))
	// The approval lands after this client synced the note as pending, as it does under the app.
	await seed.approveLabel(first.label)
	expect(await client.notes()).toContainEqual(expect.objectContaining({ commitment: first.commitment, status: "approved" }))

	const residual = encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [pool.entrypoint, 1n] })
	await seed.send(OWNER, { from: owner, to: pool.asset, data: residual, value: 0n })
	const second = await client.prepareDeposit(40n)
	expect(second.calls.map((c) => c.kind)).toEqual(["approve", "approve", "deposit"])
})
