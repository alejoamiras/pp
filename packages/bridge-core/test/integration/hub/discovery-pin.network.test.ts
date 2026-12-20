/**
 * The discovery pin on a live network, end to end: a PXE that synced the token before pinning it cannot pin it, and a
 * fresh PXE for the same account pins it before any sync, then judges the outputs it finds, those minted earlier
 * included, under the pin.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { InboxAbi } from "@aztec-foundation/l1-artifacts/InboxAbi"
import { loadContractArtifact } from "@aztec-labs/aztec.js/abi"
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Contract } from "@aztec-labs/aztec.js/contracts"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { TxStatus } from "@aztec-labs/aztec.js/tx"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import { siloNullifier } from "@aztec-labs/stdlib/hash"
import { ExecutionPayload } from "@aztec-labs/stdlib/tx"
import {
	type LinkCore,
	linkHashV1,
	registerSecretHash,
	registerSignerContent,
	toWord,
	utf8,
	type ValidityV1,
	validityDigestV1,
	wordToNoirString,
} from "@pp/bridge-spec/aztec"
import { siloedLabelledNote } from "@pp/tee-policy/notes"
import { type Address, type Hex, hexToBytes, parseEventLogs } from "viem"
import { generatePrivateKey, privateKeyToAccount, sign } from "viem/accounts"
import { beforeAll, describe, expect, inject, it } from "vitest"
import { balanceOf, settled } from "../../../scripts/sandbox/context"
import { anvilKey, sandboxChain } from "../../../scripts/sandbox/constants"
import { actorAccount, connectL2, connectPeer, createActor, freshActorSecret, type L2Base } from "../../../scripts/sandbox/l2"
import { createL1Clients } from "../../../scripts/script-bootstrap"
import { labelledTokenArtifact } from "../../../src/artifacts"
import { DiscoveryPinError, pinDiscovery } from "../../../src/client/discovery-pin"
import { withS1 } from "../../../src/client/validity-request"
import { outputRandomness, outputSeedCapsule } from "../../../src/output-seed"
import { untilConsumable, type World } from "./hub-net"

const stubArtifact = loadContractArtifact(
	JSON.parse(
		readFileSync(
			join(import.meta.dirname, "../../../../../contracts/bridge/aztec/bridge_stub/target/bridge_stub-BridgeStub.json"),
			"utf8",
		),
	),
)

/** The registry's L1 account: below the harness's own index, and unused by the suite's other files. */
const REGISTRY_INDEX = 12
const L = 0x1abe1n
/** The nullifier the stub pushes in the vouched mint, which its S1 requires. */
const REQUIRED = 0x5e1fn
const word = (v: bigint | Fr): Hex => `0x${BigInt(v.toString()).toString(16).padStart(64, "0")}`

let base: L2Base
/** Sends that wait until the block is checkpointed, which a PXE's sync reaches. */
let landed: Record<string, unknown>
let token: AztecAddress
let stub: AztecAddress
let link: LinkCore
let secret: Hex
let holder: AztecAddress
/** The holder's own sending device, whose PXE is never one the test pins. */
let minting: { wallet: Wallet; opts: Record<string, unknown> }

/** A PXE of its own, holding the holder's account and the token, as a wallet with fresh local data has them. */
async function device(): Promise<{ wallet: Wallet; token: Contract }> {
	const { wallet } = await connectPeer(inject("hubNetwork").nodeUrl)
	await actorAccount(wallet, secret)
	const instance = await base.node.getContract(token)
	if (!instance) throw new Error("the token is not deployed")
	await wallet.registerContract(instance, labelledTokenArtifact)
	return { wallet, token: Contract.at(token, labelledTokenArtifact, wallet) }
}

/** Registers `key` (x ‖ y) from the registry's L1 account to the link's L2 recipient; returns its Inbox index. */
async function registerSigner(key: Uint8Array): Promise<bigint> {
	const { anvilUrl, nodeUrl } = inject("hubNetwork")
	const account = privateKeyToAccount(anvilKey(REGISTRY_INDEX))
	const l1 = createL1Clients({ chain: sandboxChain(anvilUrl), rpcUrl: anvilUrl, account })
	const info = await base.node.getNodeInfo()
	const hash = await l1.wallet.writeContract({
		address: info.l1ContractAddresses.inboxAddress.toString() as Address,
		abi: InboxAbi,
		functionName: "sendL2Message",
		args: [
			{ actor: link.teeL2Recipient, version: link.rollupVersion },
			word(registerSignerContent(key)),
			word(await registerSecretHash()),
		],
		account,
		chain: l1.wallet.chain,
	} as never)
	const [sent] = parseEventLogs({
		abi: InboxAbi,
		eventName: "MessageSent",
		logs: (await l1.pub.waitForTransactionReceipt({ hash })).logs,
	})
	if (!sent) throw new Error("the Inbox emitted no MessageSent")
	await untilConsumable({ base, nodeUrl } as World, sent.args.hash as string)
	return sent.args.message.index
}

beforeAll(async () => {
	const { nodeUrl } = inject("hubNetwork")
	base = await connectL2(nodeUrl)
	landed = { ...base.relayerOpts, wait: { waitForStatus: TxStatus.CHECKPOINTED } }
	const stubDeployed = await Contract.deploy(base.wallet, stubArtifact, [], undefined).send(landed as never)
	stub = stubDeployed.instance.address
	const name = (s: string) => wordToNoirString(toWord(utf8(s)))
	const tokenDeployed = await Contract.deploy(
		base.wallet,
		labelledTokenArtifact,
		[name("Pinned Dollar"), name("PD"), 6, stub, AztecAddress.ZERO],
		"constructor",
	).send(landed as never)
	token = tokenDeployed.instance.address
	const info = await base.node.getNodeInfo()
	link = {
		chainId: BigInt(info.l1ChainId),
		rollupVersion: BigInt(info.rollupVersion),
		teeRegistry: privateKeyToAccount(anvilKey(REGISTRY_INDEX)).address.toLowerCase() as Address,
		teeL2Recipient: (await AztecAddress.random()).toString() as Hex,
		hub: (await AztecAddress.random()).toString() as Hex,
		token: token.toString() as Hex,
		portal: "0x0000000000000000000000000000000000000b07",
	}
	secret = freshActorSecret()
	// The token tags an output with its owner as sender, so the holder sends its own mints, from a PXE of its own.
	const peer = await connectPeer(nodeUrl)
	holder = (await createActor(peer.wallet, base.node, peer.fee, secret)).address
	for (const [instance, artifact] of [
		[stubDeployed.instance, stubArtifact],
		[tokenDeployed.instance, labelledTokenArtifact],
	] as const)
		await peer.wallet.registerContract(instance, artifact)
	minting = { wallet: peer.wallet, opts: { from: holder, fee: peer.fee, wait: { waitForStatus: TxStatus.CHECKPOINTED } } }
})

describe("discovery pin on a local network", () => {
	it("a PXE that synced first cannot pin; a fresh one pins before syncing and judges the earlier outputs", async () => {
		const signerKey = generatePrivateKey()
		const publicKey = hexToBytes(`0x${privateKeyToAccount(signerKey).publicKey.slice(4)}`)
		const index = await registerSigner(publicKey)

		const minter = Contract.at(stub, stubArtifact, minting.wallet)
		await minter.methods
			.mint(token, holder, 10n, L)
			.with({ capsules: [outputSeedCapsule(token)] })
			.send(minting.opts as never)
		const seed = Fr.random()
		const listed = await siloedLabelledNote(
			{ owner: holder, label: L, value: 7n, randomness: (await outputRandomness(seed, 0)).toBigInt() },
			token,
		)
		const at = (await base.node.getBlockNumber()) - 1
		const anchor = (await base.node.getBlockData({ number: BlockNumber(at) }))?.header
		if (!anchor) throw new Error(`the node has no block ${at}`)
		const body = {
			kind: "screened" as const,
			linkHash: linkHashV1(link),
			anchorBlockHash: word(BigInt((await anchor.hash()).toString())),
			requiredNullifiers: [word(await siloNullifier(stub, new Fr(REQUIRED)))],
			siloedNoteHashes: [word(listed)],
			exitMessageHashes: [],
		}
		const s1: ValidityV1 = {
			...body,
			signerKey: `0x${Buffer.from(publicKey).toString("hex")}`,
			registrationLeafIndex: index,
			signature: await sign({ hash: validityDigestV1(body), privateKey: signerKey, to: "hex" }),
		}
		const { capsules } = await withS1(ExecutionPayload.empty(), token, s1, anchor)
		await minter.methods
			.mint_with_validity(token, holder, 7n, L, REQUIRED)
			.with({ capsules: [outputSeedCapsule(token, seed), ...capsules] })
			.send(minting.opts as never)

		// Synced before any pin: both outputs stored unchecked, so this PXE can never pin the token.
		const first = await device()
		await settled(
			() => balanceOf(first.token, holder, "private"),
			(v) => v === 17n,
			"the unpinned balance",
		)
		await expect(pinDiscovery(first.wallet, token, link)).rejects.toEqual(new DiscoveryPinError("SYNCED_BEFORE_PIN"))

		// Fresh local data: the pin goes in before any sync, then the sync takes only the output its S1 vouches for.
		const fresh = await device()
		await pinDiscovery(fresh.wallet, token, link)
		await settled(
			() => balanceOf(fresh.token, holder, "private"),
			(v) => v === 7n,
			"the pinned balance",
		)
		expect(await balanceOf(fresh.token, holder, "private")).toBe(7n)
	})
})
