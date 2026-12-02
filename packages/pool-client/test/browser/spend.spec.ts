import { expect, test } from "@playwright/test"
import type { Address, Hex } from "viem"
import { POOL_VAULT_VIEWS_ABI } from "../../src/abi.ts"
import type { PoolNoteView, PreparedDeposit, PreparedSpend } from "../../src/types.ts"
import { poolConfig, type RunningEnv, startEnv } from "../support/env.ts"
import { type Seeder, seeder } from "../support/seed.ts"
import { decode, encode } from "../support/wire.ts"
import type { DepositInput, SpendInput } from "./page/main.ts"
import { fenceEachTest, openProbe, probe } from "./probe.ts"

const SUBMITTER = 11
/** Never funded before its deposit is prepared, and used by no other case. */
const DEPOSITOR = 12
const DATA: Hex = "0xc0ffee"

let running: RunningEnv | undefined
let seed: Seeder
let stub: Address
let user: Awaited<ReturnType<Seeder["user"]>>
let note: { label: bigint; commitment: bigint }

fenceEachTest()

test.beforeAll(async () => {
	test.setTimeout(300_000)
	running = await startEnv()
	seed = seeder(running.env)
	user = await seed.user(13)
	await seed.mint(user.address, 1_000n)
	await user.register()
	note = await user.deposit(100n)
	await seed.approveLabel(note.label)
	stub = await seed.deployStub()
})

test.afterAll(async () => {
	await running?.stop()
})

test("prepares in Chromium a spend that the vault accepts", async ({ page }) => {
	await openProbe(page)
	const input: SpendInput = {
		pool: poolConfig(running!.env),
		address: user.address,
		signature: user.signature,
		note: note.commitment,
		amount: 70n,
		processor: stub,
		data: DATA,
	}
	const out = decode<{ notes: PoolNoteView[]; spend: PreparedSpend; prepareMs: number }>(await probe(page).spend(encode(input)))
	console.log(`[pool-client] prepareSpend in Chromium: ${Math.round(out.prepareMs)} ms`)
	expect(out.notes).toContainEqual(expect.objectContaining({ commitment: note.commitment, value: 100n, status: "approved" }))
	expect(await seed.submit(stub, out.spend, SUBMITTER)).toMatchObject({ nullifier: out.spend.nullifier, amount: 70n, data: DATA })
	expect(await seed.stubState(stub)).toEqual({ balance: 70n, spends: 1n })
})

test("prepares in Chromium, at zero balance and allowance with no signer, a deposit that lands", async ({ page }) => {
	await openProbe(page)
	const depositor = await seed.user(DEPOSITOR)
	const input: DepositInput = { pool: poolConfig(running!.env), address: depositor.address, signature: depositor.signature, value: 50n }
	const out = decode<{ deposit: PreparedDeposit; prepareMs: number }>(await probe(page).deposit(encode(input)))
	console.log(`[pool-client] prepareDeposit in Chromium: ${Math.round(out.prepareMs)} ms`)
	expect(out.deposit.calls.map((c) => c.kind)).toEqual(["approve", "deposit"])
	await seed.mint(depositor.address, out.deposit.debit)
	for (const call of out.deposit.calls) expect((await seed.send(DEPOSITOR, call)).status).toBe("success")
	expect(
		await seed.client.readContract({
			address: running!.env.deployment.pool,
			abi: POOL_VAULT_VIEWS_ABI,
			functionName: "commitments",
			args: [out.deposit.commitment],
		}),
	).toBeGreaterThan(0n)
})
