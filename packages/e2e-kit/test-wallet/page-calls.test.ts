import { NO_FROM } from "@aztec-labs/aztec.js/account"
import { WalletSchema } from "@aztec-labs/aztec.js/wallet"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { ExecutionPayload } from "@aztec-labs/stdlib/tx"
import type { EmbeddedWallet } from "@aztec-labs/wallets/embedded"
import { preflightPayload } from "@pp/bridge-core/ragequit-payload"
import { registerWalletSchema } from "@pp/bridge-core/wallet-schema"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { appSession } from "./app-session"
import { PROFILE_REFUSED, SIMULATION_REFUSED } from "./page-calls"
import { TestWallet } from "./wallet"

const HELD = AztecAddress.fromBigIntUnsafe(0xa11ce5n)
const OTHER = AztecAddress.fromBigIntUnsafe(0xb0bn)
const ANSWER = { simulated: true }

beforeAll(() => registerWalletSchema(WalletSchema))
afterEach(() => vi.restoreAllMocks())

/** A `full` or `plain` test wallet holding `HELD`, whose base class's simulation and profile answer without a PXE. */
async function frame(profile: "full" | "plain" = "full") {
	const base = Object.getPrototypeOf(TestWallet.prototype) as EmbeddedWallet
	const simulated = vi.spyOn(base, "simulateTx").mockResolvedValue(ANSWER as never)
	const profiled = vi.spyOn(base, "profileTx").mockResolvedValue(ANSWER as never)
	const wallet = new TestWallet(...([{}, {}, {}, {}] as unknown as ConstructorParameters<typeof TestWallet>))
	Object.assign(wallet, { profile, getAccounts: async () => [{ item: HELD, alias: "" }] })
	const session = await appSession(wallet)
	return { wallet, simulated, profiled, call: session.appCall }
}

const refusedWith = (message: string) => expect.objectContaining({ error: expect.stringContaining(message) })

describe("a page's simulations on the full profile", () => {
	it("answers the preflight's payload from a held account, and refuses any other payload, account or option, batched too, before the base class runs", async () => {
		const f = await frame()
		const pre = await preflightPayload()
		expect(await f.call("simulateTx", pre, { from: HELD })).toMatchObject({ result: ANSWER })
		expect(f.simulated).toHaveBeenCalledTimes(1)
		const twice = new ExecutionPayload([...pre.calls, ...pre.calls], [], [], [], pre.feePayer)
		const unpaid = new ExecutionPayload(pre.calls, [], [], [], undefined)
		const asked: [unknown, unknown][] = [
			[twice, { from: HELD }],
			[unpaid, { from: HELD }],
			[pre, { from: OTHER }],
			[pre, { from: NO_FROM }],
			[pre, { from: HELD, skipFeeEnforcement: false }],
			[pre, { from: HELD, includeMetadata: true }],
			[pre, { from: HELD, additionalScopes: [OTHER] }],
		]
		for (const [payload, opts] of asked)
			expect(await f.call("simulateTx", payload, opts), JSON.stringify(opts)).toEqual(refusedWith(SIMULATION_REFUSED))
		const batched = await f.call("batch", [{ name: "simulateTx", args: [twice, { from: HELD }] }])
		expect(batched).toEqual(refusedWith(SIMULATION_REFUSED))
		expect(f.simulated).toHaveBeenCalledTimes(1)
	})

	it("profiles nothing, the preflight's payload and a batched profile included", async () => {
		const f = await frame()
		const pre = await preflightPayload()
		const opts = { from: HELD, profileMode: "execution-steps", skipProofGeneration: true }
		expect(await f.call("profileTx", pre, opts)).toEqual(refusedWith(PROFILE_REFUSED))
		expect(await f.call("batch", [{ name: "profileTx", args: [pre, opts] }])).toEqual(refusedWith(PROFILE_REFUSED))
		expect(f.profiled).not.toHaveBeenCalled()
	})

	it("still simulates the spend the wallet builds itself, and a plain wallet answers the page as a stock one does", async () => {
		const f = await frame()
		const spend = new ExecutionPayload([...(await preflightPayload()).calls], [], [], [], undefined)
		const header = { anchor: true }
		const effects = { getNonEmptyNullifiers: () => [], getNonEmptyNoteHashes: () => [], getNonEmptyL2ToL1Msgs: () => [] }
		f.simulated.mockResolvedValue({
			publicInputs: { constants: { anchorBlockHeader: header }, ...effects },
			offchainEffects: [],
		} as never)
		Object.assign(f.wallet, { getContractMetadata: async () => ({ instance: {} }) })
		const own = f.wallet as unknown as {
			simulateSpend(p: ExecutionPayload, from: AztecAddress, bridge: object): Promise<{ anchor: unknown }>
		}
		await expect(own.simulateSpend(spend, HELD, { hub: OTHER.toString(), token: OTHER.toString() })).resolves.toMatchObject({
			anchor: header,
		})
		expect(f.simulated).toHaveBeenCalledWith(spend, { from: HELD })
		const plain = await frame("plain")
		expect(await plain.call("simulateTx", spend, { from: OTHER })).toMatchObject({ result: ANSWER })
	})
})
