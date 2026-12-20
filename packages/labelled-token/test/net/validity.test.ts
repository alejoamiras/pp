// The deployed token publishes an S1 with the capsules `withS1` attaches, and refuses an anchor capsule naming a block
// whose header hashes to something other than the S1's anchor.
import type { Contract } from "@aztec-labs/aztec.js/contracts"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import { Capsule, ExecutionPayload } from "@aztec-labs/stdlib/tx"
import { connectL2, type L2Base } from "@pp/bridge-core/sandbox"
import { s1In } from "@pp/bridge-core/settle-request"
import { VALIDITY_ANCHOR_SLOT, withS1 } from "@pp/bridge-core/validity-request"
import type { ValidityV1 } from "@pp/bridge-spec/aztec/validity"
import { beforeAll, describe, expect, inject, test } from "vitest"
import { attach, type Device, deployStage, sendOpts } from "./token"

const nodeUrl = inject("nodeUrl")

let node: L2Base["node"]
let sender: Device
let token: Contract

beforeAll(async () => {
	const base = await connectL2(nodeUrl)
	node = base.node
	sender = { wallet: base.wallet, from: base.relayer, fee: base.fee }
	;({ token } = await attach(sender, await deployStage(sender)))
})

/** `emit_validity` checks the anchor and the layout, never the signature or the lists, so placeholders publish. */
const syntheticS1 = (anchorBlockHash: `0x${string}`): ValidityV1 => ({
	kind: "screened",
	linkHash: `0x${"33".repeat(32)}`,
	anchorBlockHash,
	requiredNullifiers: [`0x${"00".repeat(31)}01`],
	siloedNoteHashes: [],
	exitMessageHashes: [],
	signerKey: `0x${"22".repeat(64)}`,
	registrationLeafIndex: 0n,
	signature: `0x${"11".repeat(65)}`,
})

describe("the S1 anchor on a local network", () => {
	test("the token publishes an S1 at the earlier block withS1 names, and refuses a block that hashes otherwise", async () => {
		const at = (await node.getBlockNumber()) - 1
		const header = (await node.getBlockData({ number: BlockNumber(at) }))?.header
		if (!header) throw new Error(`the node has no block ${at}`)
		const s1 = syntheticS1((await header.hash()).toString())
		const { capsules } = await withS1(ExecutionPayload.empty(), token.address, s1, header)
		const naming = (n: number) =>
			capsules.map((c) =>
				c.storageSlot.equals(VALIDITY_ANCHOR_SLOT) ? new Capsule(token.address, VALIDITY_ANCHOR_SLOT, [new Fr(n)]) : c,
			)
		const emit = (sent: Capsule[]) =>
			token.methods
				.emit_validity()
				.with({ capsules: sent })
				.send(sendOpts(sender) as never)
		const { receipt } = (await emit(capsules)) as { receipt: { txHash: Parameters<typeof node.getTxReceipt>[0] } }
		const effect = (await node.getTxReceipt(receipt.txHash, { includeTxEffect: true })).txEffect
		if (!effect) throw new Error("the S1's transaction has no landed effects")
		expect((await s1In(effect, token.address.toString())).anchorBlockHash).toBe(s1.anchorBlockHash)
		await expect(emit(naming(at - 1))).rejects.toThrow(/S1 anchor not in this transaction's archive/)
	})
})
