import { MULTICALL3, MULTICALL3_CODEHASH } from "@pp/bridge-core/batch"
import { MULTICALL3_RUNTIME } from "@pp/bridge-core/sandbox"
import { createPublicClient, http, keccak256 } from "viem"

/** Anvil's chain id. Any other chain keeps the code it has: a fork of a public chain already carries Multicall3. */
const LOCAL_CHAIN_ID = 31337

/**
 * Sets Multicall3's runtime, byte for byte as Sepolia and mainnet serve it, at its canonical address,
 * so the bridge client's code-hash check passes here as it does there.
 * @throws Error on a chain other than 31337, or when the code read back does not hash to the pin
 */
export async function installMulticall3(rpcUrl: string): Promise<void> {
	const client = createPublicClient({ transport: http(rpcUrl), ccipRead: false })
	const chainId = await client.getChainId()
	if (chainId !== LOCAL_CHAIN_ID) throw new Error(`refusing to set Multicall3's code on chain ${chainId}`)
	await client.request({ method: "anvil_setCode", params: [MULTICALL3, MULTICALL3_RUNTIME] } as never)
	const code = await client.getCode({ address: MULTICALL3 })
	if (code === undefined || keccak256(code) !== MULTICALL3_CODEHASH) throw new Error("Multicall3's code did not install")
}
