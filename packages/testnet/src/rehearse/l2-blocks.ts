/** Blocks on demand on the local stack, which builds an L2 block only when a transaction arrives. */
import { SetPublicAuthwitContractInteraction } from "@aztec-labs/aztec.js/authorization"
import { SponsoredFeePaymentMethod } from "@aztec-labs/aztec.js/fee"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { TxStatus } from "@aztec-labs/aztec.js/tx"
import { sponsoredFpcAddress } from "@pp/bridge-core"
import { account, device } from "@pp/bridge-core/account"
import { withBlockHeartbeat } from "@pp/bridge-core/sandbox"
import type { Hex } from "viem"
import { loadScratch, type Scratch } from "./scratch"

/**
 * Runs `fn` while the L2 deployer sends a no-op every two seconds, paid by the SponsoredFPC: an L1→L2 message enters
 * the tree only with a block. Each block moves Aztec chain time on by a slot.
 */
export async function withL2Blocks<T>(s: Scratch, l2Secret: Hex, fn: () => Promise<T>): Promise<T> {
	const d = loadScratch(s)
	if (!d.bridge) throw new Error("the scratch file has no bridge to open a device on")
	const dev = await device({ aztecNode: d.network.aztecNode, bridge: d.bridge }, { sandboxKeysOnly: false })
	try {
		const from = (await account(dev, l2Secret)).address
		const fee = { paymentMethod: new SponsoredFeePaymentMethod(await sponsoredFpcAddress()) }
		const forceBlock = async () => {
			const revoke = await SetPublicAuthwitContractInteraction.create(dev.wallet as never, from, Fr.random(), false)
			return revoke.send({ from, fee, wait: { waitForStatus: TxStatus.PROPOSED } } as never)
		}
		return await withBlockHeartbeat({ forceBlock } as never, fn)
	} finally {
		await dev.stop()
	}
}
