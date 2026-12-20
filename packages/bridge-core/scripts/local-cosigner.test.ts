import { DEV_ENCLAVE_KEY } from "@pp/tee-signer"
import { privateKeyToAddress } from "viem/accounts"
import { describe, expect, it } from "vitest"
import { localCosigner } from "./local-cosigner"

describe("localCosigner", () => {
	it("builds the dev enclave key's signer on chain 31337 over loopback, and refuses another chain or a remote RPC", () => {
		const signer = localCosigner({ chainId: 31337, l1Rpc: "http://127.0.0.1:8545" }) as unknown as { address: string }
		expect(signer.address).toBe(privateKeyToAddress(DEV_ENCLAVE_KEY))
		expect(() => localCosigner({ chainId: 11155111, l1Rpc: "http://127.0.0.1:8545" })).toThrow(/not 11155111/)
		expect(() => localCosigner({ chainId: 31337, l1Rpc: "https://rpc.example.org" })).toThrow(/not 31337 at https/)
	})
})
