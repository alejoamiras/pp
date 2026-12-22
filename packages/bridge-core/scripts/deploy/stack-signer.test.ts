import type { TeeKeys } from "@pp/tee-signer"
import type { Account, Address } from "viem"
import { describe, expect, it } from "vitest"
import type { ArchiveGuard } from "../local-signer"
import { type StackSignerDeps, startStackSigner } from "./stack-signer"

const ROLLUP: Address = "0x00000000000000000000000000000000000a0001"
const REGISTRY: Address = "0x00000000000000000000000000000000000c0001"
const ENCLAVE: Address = "0x00000000000000000000000000000000000e0001"
const KEYS = { pubKeyX: "0x01", pubKeyY: "0x02", encPubKeyX: "0x03", encPubKeyY: "0x04" } as unknown as TeeKeys
const ACCOUNT = { address: "0x00000000000000000000000000000000000d0001" } as unknown as Account
const OPTIONS = {
	l1Rpc: "http://127.0.0.1:18545",
	aztecNode: "http://127.0.0.1:18080",
	teeRegistry: REGISTRY,
	account: ACCOUNT,
	runId: "stack-1-signer",
	origin: "http://localhost:5173",
}

/** Fakes that record every call, so a case can show what ran before a refusal. */
function fakes(o: { chainId?: number; registerFails?: boolean } = {}) {
	const calls: string[] = []
	let guard: ArchiveGuard | undefined
	const deps: StackSignerDeps = {
		claimPort: async (runId, service) => {
			calls.push(`claim ${runId} ${service}`)
			return 19004
		},
		releasePorts: async (runId) => void calls.push(`release ${runId}`),
		chainId: async () => {
			calls.push("chainId")
			return o.chainId ?? 31337
		},
		rollup: async (aztecNode) => {
			calls.push(`rollup ${aztecNode}`)
			return ROLLUP
		},
		start: async (g, listen, opts) => {
			calls.push(`start ${listen.host}:${listen.port} ${opts.http?.port} ${opts.http?.origin} ${JSON.stringify(opts.release)}`)
			guard = g
			return { port: 40001, pid: 4242, httpUrl: "http://127.0.0.1:19004", close: async () => void calls.push("close") }
		},
		attest: async (port) => {
			calls.push(`attest ${port}`)
			return { keys: KEYS, address: ENCLAVE }
		},
		register: async (r) => {
			calls.push(`register ${r.teeRegistry} ${r.address} ${r.account.address}`)
			if (o.registerFails) throw new Error("the registry refused the attestation")
		},
	}
	return { calls, deps, guard: () => guard }
}

describe("the stack's enclave signer", () => {
	it("starts behind a loopback HTTP front for the page's origin, guards the rollup the node follows, registers its own key, and names the front; its enclave frees the port row if this process dies", async () => {
		const f = fakes()
		const s = await startStackSigner(OPTIONS, f.deps)
		expect(s).toMatchObject({ url: "http://127.0.0.1:19004", port: 40001, address: ENCLAVE, pid: 4242 })
		expect(f.guard()).toMatchObject({ rollup: ROLLUP, teeRegistries: [REGISTRY] })
		expect(f.calls).toEqual([
			"chainId",
			"rollup http://127.0.0.1:18080",
			"claim stack-1-signer tee-signer",
			`start 127.0.0.1:0 19004 http://localhost:5173 ${JSON.stringify([{ port: 19004, service: "tee-signer", owner: "stack-1-signer" }])}`,
			"attest 40001",
			`register ${REGISTRY} ${ENCLAVE} ${ACCOUNT.address}`,
		])
		await s.close()
		expect(f.calls.slice(-2)).toEqual(["close", "release stack-1-signer"])
	})

	it("refuses a chain other than 31337 before it starts anything", async () => {
		const f = fakes({ chainId: 11155111 })
		await expect(startStackSigner(OPTIONS, f.deps)).rejects.toThrow("chain 31337 only, not 11155111")
		expect(f.calls).toEqual(["chainId"])
	})

	it("refuses an RPC off loopback before any request", async () => {
		const f = fakes()
		await expect(startStackSigner({ ...OPTIONS, l1Rpc: "http://10.0.0.2:8545" }, f.deps)).rejects.toThrow("loopback")
		expect(f.calls).toEqual([])
	})

	it("ends the signer it started when its registration fails", async () => {
		const f = fakes({ registerFails: true })
		await expect(startStackSigner(OPTIONS, f.deps)).rejects.toThrow("the registry refused the attestation")
		expect(f.calls.slice(-2)).toEqual(["close", "release stack-1-signer"])
	})
})
