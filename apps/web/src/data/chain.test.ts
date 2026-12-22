import type { Address } from "viem"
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
	const signing = { open: async (o: { sign: (td: never) => Promise<unknown> }) => o.sign({} as never) } as unknown as SessionPort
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
		open: async (o: { sign: (td: never) => Promise<unknown> }) => {
			current = false
			return o.sign({} as never)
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

test("a sign-in that fails once the wallet signed says so, keeping the failure's code; one that fails before the signature is thrown", async () => {
	const failsAfter = (err: unknown) =>
		({
			open: async (o: { sign: (td: never) => Promise<unknown> }) => {
				await o.sign({} as never)
				throw err
			},
		}) as unknown as SessionPort
	await expect(signIn([[OWNER], [OWNER]], failsAfter(new Error("the node dropped the read")))).resolves.toEqual({
		ok: false,
		code: "RPC_FAILED",
		signed: true,
	})
	await expect(signIn([[OWNER], [OWNER]], failsAfter(new BridgeFailure("DEPLOYMENT_MISMATCH")))).resolves.toEqual({
		ok: false,
		code: "DEPLOYMENT_MISMATCH",
		signed: true,
	})
	const declines = { open: async (o: { sign: (td: never) => Promise<unknown> }) => o.sign({} as never) } as unknown as SessionPort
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
