import { DEV_ENCLAVE_KEY } from "@pp/tee-signer"
import { privateKeyToAddress } from "viem/accounts"
import { describe, expect, it } from "vitest"
import { exitCosigner } from "./exit-cosigner"
import { exitCosigner as stub } from "./exit-cosigner.stub"

describe("the local stack's exit cosigner", () => {
	it("signs with the dev enclave key only for chain 31337 over a loopback RPC; the other builds' stub never signs", () => {
		const signer = exitCosigner({ chainId: 31337, l1Rpc: "http://127.0.0.1:8545" }) as unknown as { address: string }
		expect(signer.address).toBe(privateKeyToAddress(DEV_ENCLAVE_KEY))
		expect(() => exitCosigner({ chainId: 11155111, l1Rpc: "http://127.0.0.1:8545" })).toThrow(
			/local-stack-only: refuses chain 11155111/,
		)
		expect(() => exitCosigner({ chainId: 31337, l1Rpc: "https://rpc.example.org" })).toThrow(/refuses chain 31337/)
		expect(stub({ chainId: 31337, l1Rpc: "http://127.0.0.1:8545" })).toBeUndefined()
	})
})
