import { createPublicClient, type Hash, type LocalAccount, type PublicClient } from "viem"
import { SEPOLIA } from "../network"
import type { TestnetDeployment } from "../schema"
import type { SendIo } from "../tee-send"
import { l1Bounded, sendRpcOf } from "./wallet"

/**
 * The send loop's io for a keyed command: reads on the guarded read endpoint, broadcasts to the file's send endpoint,
 * the sender on Sepolia's id (a fork rehearsal's anvil serves the same), rows under `<command>-<UTC time>`.
 */
export function keyedSendIo(
	g: { d: TestnetDeployment; l1: PublicClient },
	account: LocalAccount,
	ledger: string,
	command: string,
	log: (line: string) => void,
): SendIo {
	const send = createPublicClient({ transport: l1Bounded(sendRpcOf(g.d)), ccipRead: false })
	return {
		l1: g.l1,
		broadcast: (signed) => send.request({ method: "eth_sendRawTransaction", params: [signed] }) as Promise<Hash>,
		account,
		chainId: SEPOLIA,
		ledger,
		run: `${command}-${new Date().toISOString().replace(/[-:.]/g, "").toLowerCase()}`,
		log,
	}
}
