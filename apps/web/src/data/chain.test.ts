import type { Address, Hex } from "viem"
import { expect, test } from "vitest"
import { openOwnerSession } from "./chain"
import { BridgeFailure, ProviderError } from "./errors"
import type { L1Port, SessionPort } from "./ports"

const OWNER: Address = "0x00000000000000000000000000000000000000a1"

/** A sign-in whose wallet lists `accounts` in turn, one list per read. */
function signIn(accounts: Address[][], sessions: SessionPort) {
	const l1 = {
		accounts: async () => accounts.shift() ?? [],
		chainId: async () => 31337,
		signTypedData: async () => "0x01",
	} as unknown as L1Port
	return openOwnerSession({ l1, sessions, chainId: 31337, selected: () => ({ account: OWNER, chainId: 31337 }), current: () => true })
}

test("a sign-in whose account is gone at the signature refuses as changed, and any other failure is thrown", async () => {
	const signing = {
		open: async (o: { sign: (td: never, step: string) => Promise<unknown> }) => o.sign({} as never, "pool"),
	} as unknown as SessionPort
	await expect(signIn([[OWNER], []], signing)).resolves.toEqual({ ok: false, code: "CONTEXT_CHANGED" })
	const broken = { open: async () => Promise.reject(new Error("the session store failed")) } as unknown as SessionPort
	await expect(signIn([[OWNER]], broken)).rejects.toThrow("the session store failed")
})

test("a sign-in replaced while its wallet moved to another chain refuses as the chain's mismatch", async () => {
	const chains = [31337, 1]
	let current = true
	const l1 = {
		accounts: async () => [OWNER],
		chainId: async () => chains.shift() ?? 1,
		signTypedData: async () => "0x01",
	} as unknown as L1Port
	const sessions = {
		open: async (o: { sign: (td: never, step: string) => Promise<unknown> }) => {
			current = false
			return o.sign({} as never, "pool")
		},
	} as unknown as SessionPort
	const opened = openOwnerSession({
		l1,
		sessions,
		chainId: 31337,
		selected: () => ({ account: OWNER, chainId: 31337 }),
		current: () => current,
	})
	await expect(opened).resolves.toEqual({ ok: false, code: "CHAIN_MISMATCH" })
})

test("a sign-in that fails once the wallet answered says so, keeping the failure's code; one that fails before the first answer is thrown", async () => {
	const failsAfter = (err: unknown) =>
		({
			open: async (o: { sign: (td: never, step: string) => Promise<unknown> }) => {
				await o.sign({} as never, "pool")
				throw err
			},
		}) as unknown as SessionPort
	await expect(signIn([[OWNER], [OWNER]], failsAfter(new Error("the node dropped the read")))).resolves.toEqual({
		ok: false,
		code: "RPC_FAILED",
		signed: 1,
	})
	await expect(signIn([[OWNER], [OWNER]], failsAfter(new BridgeFailure("DEPLOYMENT_MISMATCH")))).resolves.toEqual({
		ok: false,
		code: "DEPLOYMENT_MISMATCH",
		signed: 1,
	})
	const declines = {
		open: async (o: { sign: (td: never, step: string) => Promise<unknown> }) => o.sign({} as never, "pool"),
	} as unknown as SessionPort
	const l1 = {
		accounts: async () => [OWNER],
		chainId: async () => 31337,
		signTypedData: async () => Promise.reject(new ProviderError(4001, "User rejected the request.")),
	} as unknown as L1Port
	const declined = openOwnerSession({
		l1,
		sessions: declines,
		chainId: 31337,
		selected: () => ({ account: OWNER, chainId: 31337 }),
		current: () => true,
	})
	await expect(declined).rejects.toMatchObject({ code: 4001 })
})

/**
 * A sign-in through both prompts, whose wallet reads `accounts` and `chains` in turn (one entry per read, the last one
 * kept), answers prompt 1 and then `second`. At the page's `moveAt`-th read of its selection, a switch away from the
 * owner becomes ready as a microtask; `askedWith` is the selection as each prompt was asked.
 */
async function twoPrompts(o: { accounts?: Address[][]; chains?: number[]; second?: () => Promise<Hex>; moveAt?: number }) {
	const accounts = o.accounts ?? [[OWNER]]
	const chains = o.chains ?? [31337]
	const read = <T>(list: T[]): T => (list.length > 1 ? (list.shift() as T) : (list[0] as T))
	const prompts: string[] = []
	const waits: string[] = []
	const selection = { account: OWNER as Address | null, reads: 0 }
	const askedWith: (Address | null)[] = []
	const l1 = {
		accounts: async () => read(accounts),
		chainId: async () => read(chains),
		signTypedData: async (_owner: Address, td: { step: string }) => {
			askedWith.push(selection.account)
			prompts.push(td.step)
			return td.step === "pool" ? "0x01" : (o.second ?? (async () => "0x02"))()
		},
	} as unknown as L1Port
	const sessions = {
		open: async (a: { sign: (td: never, step: "pool" | "bridge") => Promise<Hex> }) => {
			await a.sign({ step: "pool" } as never, "pool")
			await a.sign({ step: "bridge" } as never, "bridge")
			return { owner: OWNER }
		},
	} as unknown as SessionPort
	const result = await openOwnerSession({
		l1,
		sessions,
		chainId: 31337,
		selected: () => {
			if (++selection.reads === o.moveAt) queueMicrotask(() => (selection.account = null))
			return { account: selection.account, chainId: 31337 }
		},
		current: () => true,
		waiting: (on) => waits.push(on),
	})
	return { result, prompts, waits, askedWith }
}

test("both prompts in order, opening shown only once both are signed", async () => {
	const { result, prompts, waits } = await twoPrompts({})
	expect(result.ok).toBe(true)
	expect(prompts).toEqual(["pool", "bridge"])
	expect(waits).toEqual(["signing-pool", "signing-bridge", "opening"])
})

test("a failure after a signature carries how many prompts the wallet answered, a refused prompt 2 as the wallet's no", async () => {
	const rejected = await twoPrompts({ second: () => Promise.reject(new ProviderError(4001, "User rejected the request.")) })
	expect(rejected.result).toEqual({ ok: false, code: "WALLET_REJECTED", signed: 1 })
	// Reads: the sign-in's own, the check before prompt 1, then the check before prompt 2.
	const gone = await twoPrompts({ accounts: [[OWNER], [OWNER], []] })
	expect([gone.result, gone.prompts]).toEqual([{ ok: false, code: "CONTEXT_CHANGED", signed: 1 }, ["pool"]])
	const moved = await twoPrompts({ chains: [31337, 31337, 1] })
	expect([moved.result, moved.prompts]).toEqual([{ ok: false, code: "CHAIN_MISMATCH", signed: 1 }, ["pool"]])
	// A switch while prompt 2 is open is caught by the check after it, before the session opens.
	const during = await twoPrompts({ accounts: [[OWNER], [OWNER], [OWNER], []] })
	expect([during.result, during.waits]).toEqual([{ ok: false, code: "CONTEXT_CHANGED", signed: 2 }, ["signing-pool", "signing-bridge"]])
	const chainDuring = await twoPrompts({ chains: [31337, 31337, 31337, 1] })
	expect(chainDuring.result).toEqual({ ok: false, code: "CHAIN_MISMATCH", signed: 2 })
})

test("no prompt is asked once the selected account has moved: nothing is awaited between the last check and the request", async () => {
	// A switch that becomes ready while the page checks lands after that prompt's request, and the next check refuses.
	const first = await twoPrompts({ moveAt: 1 })
	expect([first.askedWith, first.result]).toEqual([[OWNER], { ok: false, code: "CONTEXT_CHANGED", signed: 1 }])
	const second = await twoPrompts({ moveAt: 2 })
	expect([second.askedWith, second.result]).toEqual([[OWNER, OWNER], { ok: false, code: "CONTEXT_CHANGED", signed: 2 }])
})
