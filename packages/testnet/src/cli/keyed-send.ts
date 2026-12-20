import { PUBLIC_CHAIN_TIMING } from "@pp/bridge-core"
import { type Address, createPublicClient, type Hash, type LocalAccount, type PublicClient } from "viem"
import { SEPOLIA } from "../network"
import type { TestnetDeployment } from "../schema"
import type { SendIo } from "../tee-send"
import { l1Bounded, l1Chain, l1Read, sendRpcOf } from "./wallet"

/**
 * A keyed command's reads, on the file's send endpoint, which the guards hold to the mode's chain: every read behind a
 * send comes from where the send goes, while `l1Rpc` may stay an archive that keeps logs back to a pool's deploy block.
 */
export const sendReads = (d: TestnetDeployment): PublicClient =>
	createPublicClient({
		chain: l1Chain(d),
		transport: l1Read(sendRpcOf(d)),
		pollingInterval: PUBLIC_CHAIN_TIMING.pollingIntervalMs,
		ccipRead: false,
	}) as PublicClient

/**
 * The send loop's io for a keyed command: reads on `g.l1`, {@link sendReads}' client, broadcasts to the file's send endpoint,
 * the file's L1 deployer as the sender on Sepolia's id (a fork rehearsal's anvil serves the same), `signer` read only
 * once the first transaction's checks pass, rows under `<command>-<UTC time>`. `l1Rpc`, the read pool, is asked only
 * for the ledger's last send once the send endpoint, which keeps recent history only, no longer serves it.
 */
export function keyedSendIo(
	g: { d: TestnetDeployment & { expected: { l1Deployer: string } }; l1: PublicClient },
	signer: () => LocalAccount,
	ledger: string,
	command: string,
	log: (line: string) => void,
): SendIo {
	const send = createPublicClient({ transport: l1Bounded(sendRpcOf(g.d)), ccipRead: false })
	const history = createPublicClient({ chain: l1Chain(g.d), transport: l1Read(g.d.network.l1Rpc), ccipRead: false })
	return {
		l1: g.l1,
		history,
		// Never retried, as viem's own sendRawTransaction: a send is attempted once, and its reserve says so.
		broadcast: (signed) => send.request({ method: "eth_sendRawTransaction", params: [signed] }, { retryCount: 0 }) as Promise<Hash>,
		from: g.d.expected.l1Deployer as Address,
		signer,
		chainId: SEPOLIA,
		ledger,
		run: `${command}-${new Date().toISOString().replace(/[-:.]/g, "").toLowerCase()}`,
		log,
	}
}
