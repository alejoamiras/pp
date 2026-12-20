import { type Address, createPublicClient, type Hash, type LocalAccount, type PublicClient } from "viem"
import { SEPOLIA } from "../network"
import type { TestnetDeployment } from "../schema"
import type { SendIo } from "../tee-send"
import { l1Bounded, sendRpcOf } from "./wallet"

/**
 * The send loop's io for a keyed command: reads on the guarded read endpoint, broadcasts to the file's send endpoint,
 * the file's L1 deployer as the sender on Sepolia's id (a fork rehearsal's anvil serves the same), `signer` read only
 * once the first transaction's checks pass, rows under `<command>-<UTC time>`.
 */
export function keyedSendIo(
	g: { d: TestnetDeployment & { expected: { l1Deployer: string } }; l1: PublicClient },
	signer: () => LocalAccount,
	ledger: string,
	command: string,
	log: (line: string) => void,
): SendIo {
	const send = createPublicClient({ transport: l1Bounded(sendRpcOf(g.d)), ccipRead: false })
	return {
		l1: g.l1,
		broadcast: (signed) => send.request({ method: "eth_sendRawTransaction", params: [signed] }) as Promise<Hash>,
		from: g.d.expected.l1Deployer as Address,
		signer,
		chainId: SEPOLIA,
		ledger,
		run: `${command}-${new Date().toISOString().replace(/[-:.]/g, "").toLowerCase()}`,
		log,
	}
}
