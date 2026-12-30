/**
 * A checked hub's token on a live network, end to end: the hub names a TEE registry and that registry's L2 recipient,
 * and a device that never saw the token takes the claim whose S1 vouches for it under the hub's link and drops the
 * claim whose transaction publishes none.
 */
import { InboxAbi } from "@aztec-foundation/l1-artifacts/InboxAbi"
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { toSendOptions } from "@aztec-labs/aztec.js/contracts"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import {
	type LinkCore,
	linkHashV1,
	messageNullifier,
	registerSecretHash,
	registerSignerContent,
	siloedNullifier,
	type ValidityV1,
	validityDigestV1,
} from "@pp/bridge-spec/aztec"
import { deriveTokenClaimSecret } from "@pp/bridge-spec/claim-secret"
import { siloedLabelledNote } from "@pp/tee-policy/notes"
import { type Address, type Hex, hexToBytes, parseEventLogs } from "viem"
import { generatePrivateKey, privateKeyToAccount, sign } from "viem/accounts"
import { beforeAll, describe, expect, inject, it } from "vitest"
import { settled } from "../../../scripts/sandbox/context"
import { anvilKey, sandboxChain } from "../../../scripts/sandbox/constants"
import { freshActorSecret } from "../../../scripts/sandbox/l2"
import { createL1Clients } from "../../../scripts/script-bootstrap"
import { hubTeeAt } from "../../../src/hub-l2"
import { withS1 } from "../../../src/client/validity-request"
import { outputRandomness, outputSeedCapsule } from "../../../src/output-seed"
import { bootWorld, claim, claimCall, type Deposit, labelBalance, newHolder, sendDeposit, untilConsumable, type World } from "./hub-net"

/** The enclave registry's L1 account: below the harness's own index, and unused by the suite's other files. */
const REGISTRY_INDEX = 12
const registryAccount = privateKeyToAccount(anvilKey(REGISTRY_INDEX))
const word = (v: bigint | Fr): Hex => `0x${BigInt(v.toString()).toString(16).padStart(64, "0")}`
const randomField = () => Fr.random().toBigInt()
const deposit = (amount: bigint): Deposit => ({
	amount,
	nullifier: randomField(),
	precommitment: randomField(),
	label: randomField(),
	claimSalt: randomField(),
})

let world: World
let link: LinkCore

/** Registers `key` (x ‖ y) from the registry's L1 account to the hub's TEE recipient; returns its Inbox index. */
async function registerSigner(key: Uint8Array): Promise<bigint> {
	const { anvilUrl } = inject("hubNetwork")
	const l1 = createL1Clients({ chain: sandboxChain(anvilUrl), rpcUrl: anvilUrl, account: registryAccount })
	const hash = await l1.wallet.writeContract({
		address: world.inbox,
		abi: InboxAbi,
		functionName: "sendL2Message",
		args: [
			{ actor: link.teeL2Recipient, version: link.rollupVersion },
			word(registerSignerContent(key)),
			word(await registerSecretHash()),
		],
		account: registryAccount,
		chain: l1.wallet.chain,
	} as never)
	const [sent] = parseEventLogs({
		abi: InboxAbi,
		eventName: "MessageSent",
		logs: (await l1.pub.waitForTransactionReceipt({ hash })).logs,
	})
	if (!sent) throw new Error("the Inbox emitted no MessageSent")
	await untilConsumable(world, sent.args.hash as string)
	return sent.args.message.index
}

beforeAll(async () => {
	const tee = { teeRegistry: registryAccount.address.toLowerCase(), teeL2Recipient: (await AztecAddress.random()).toString() }
	world = await bootWorld(inject("hubNetwork"), tee)
	link = {
		chainId: BigInt(world.l1ChainId),
		rollupVersion: world.rollupVersion,
		teeRegistry: tee.teeRegistry as Address,
		teeL2Recipient: tee.teeL2Recipient as Hex,
		hub: world.hub.toString() as Hex,
		token: world.token.toString() as Hex,
		portal: world.portal.account.address.toLowerCase() as Address,
	}
})

describe("a checked hub on a local network", () => {
	it("holds its pair, and a fresh device takes the claim an S1 vouches for under its link and drops the bare one", async () => {
		const held = await hubTeeAt(world.base.node, world.hub.toString())
		expect([held.teeRegistry.toBigInt(), held.teeL2Recipient.toBigInt()]).toEqual([
			BigInt(link.teeRegistry),
			BigInt(link.teeL2Recipient),
		])

		const signerKey = generatePrivateKey()
		const publicKey = hexToBytes(`0x${privateKeyToAccount(signerKey).publicKey.slice(4)}`)
		const index = await registerSigner(publicKey)
		const secret = freshActorSecret()
		const holder = await newHolder(world, secret)
		const [bare, vouched] = [deposit(10n), deposit(7n)]
		const [bareSent, vouchedSent] = [await sendDeposit(world, holder.address, bare), await sendDeposit(world, holder.address, vouched)]
		await untilConsumable(world, vouchedSent.leaf)
		await claim(holder, world, bare, bareSent.index)

		// The S1 requires the claim's own message nullifier and lists the note it mints under the transaction's seed.
		const seed = Fr.random()
		const randomness = (await outputRandomness(seed, 0)).toBigInt()
		const listed = await siloedLabelledNote(
			{ owner: holder.address, label: vouched.label, value: vouched.amount, randomness },
			world.token,
		)
		const claimSecret = deriveTokenClaimSecret(new Fr(vouched.claimSalt), holder.address).toBigInt()
		const inner = await messageNullifier({ messageHash: BigInt(vouchedSent.leaf), secret: claimSecret })
		const at = (await world.base.node.getBlockNumber()) - 1
		const anchor = (await world.base.node.getBlockData({ number: BlockNumber(at) }))?.header
		if (!anchor) throw new Error(`the node has no block ${at}`)
		const body = {
			kind: "claims" as const,
			linkHash: linkHashV1(link),
			anchorBlockHash: word(BigInt((await anchor.hash()).toString())),
			requiredNullifiers: [word(await siloedNullifier({ contract: world.hub, nullifier: inner }))],
			siloedNoteHashes: [word(listed)],
			exitMessageHashes: [],
		}
		const s1: ValidityV1 = {
			...body,
			signerKey: `0x${Buffer.from(publicKey).toString("hex")}`,
			registrationLeafIndex: index,
			signature: await sign({ hash: validityDigestV1(body), privateKey: signerKey, to: "hex" }),
		}
		// One transaction: the fee, the claim, then the token's `emit_validity`, which publishes the S1.
		const claimed = await claimCall(holder, world, vouched, vouchedSent.index)
			.with({ capsules: [outputSeedCapsule(world.token, seed)] })
			.request(holder.opts as never)
		await holder.wallet.sendTx(await withS1(claimed, world.token, s1, anchor), toSendOptions(holder.opts as never) as never)

		// Restored from the keys alone: its first sync of the token reads the hub's link.
		const fresh = await newHolder(world, secret, false)
		await settled(
			() => labelBalance(fresh, vouched.label),
			(v) => v === 7n,
			"the vouched claim",
		)
		expect(await labelBalance(fresh, bare.label)).toBe(0n)
	})
})
