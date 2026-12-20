/**
 * STAND-IN, local development only: an S1 signed with the public dev enclave key, which the local registry
 * registers, for the exits of a transaction the policy signer cannot yet sign an S1 for. It lets the out-of-process
 * signer's settle check run on a real exit; it is deleted once that signer signs exit S1s itself. Only the policy
 * suites (`policy.stack.test.ts`, `policy.recovery.test.ts`) may import it, which `scripts/ci-cd/local-tee.test.ts`
 * checks.
 */
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { ExecutionPayload } from "@aztec-labs/stdlib/tx"
import { type LinkCore, linkHashV1 } from "@pp/bridge-spec/aztec/link"
import { type ValidityBodyV1, type ValidityV1, validityDigestV1 } from "@pp/bridge-spec/aztec/validity"
import { DEV_ENCLAVE_KEY } from "@pp/tee-signer"
import { type Address, createPublicClient, type Hex, http, parseAbi } from "viem"
import { privateKeyToAccount, sign } from "viem/accounts"
import { exitMessageHash } from "../../../../src/client/exits-chain"
import { sponsored } from "../../../../src/client/payload"
import type { ExitTicket } from "../../../../src/client/types"
import { withS1 } from "../../../../src/client/validity-request"
import { type Device, send } from "./actors"
import type { exitKit } from "./exit-kit"
import type { AttachedStack } from "./stack"

const REGISTRY_READS = parseAbi([
	"function L2_RECIPIENT() view returns (bytes32)",
	"function $registrationMessages(address) view returns (bytes32 key, uint256 index)",
])

const DEV = privateKeyToAccount(DEV_ENCLAVE_KEY)

/** The nullifiers two simulations of `payload` share: the spent notes', not the per-send ones a new request draws. */
async function stableNullifiers(dev: Device, from: AztecAddress, payload: ExecutionPayload) {
	const simulate = () => dev.wallet.simulateTx(payload, { from })
	const [a, b] = await Promise.all([simulate(), simulate()])
	const again = new Set(b.publicInputs.getNonEmptyNullifiers().map((n) => n.toString()))
	const shared = a.publicInputs.getNonEmptyNullifiers().filter((n) => again.has(n.toString()))
	if (shared.length === 0) throw new Error("the transaction spends no nullifier that two simulations share")
	const anchor = (await a.publicInputs.constants.anchorBlockHeader.hash()).toString() as Hex
	return { nullifiers: shared.map((n) => n.toString() as Hex), anchor }
}

/** The link the attached stack's generation binds, with the recipient its registry names. */
async function linkOf(m: AttachedStack, rollupVersion: bigint): Promise<LinkCore> {
	const teeRegistry = m.bridge.teeRegistry
	if (!teeRegistry) throw new Error("the attached stack's manifest pins no enclave registry")
	const l1 = createPublicClient({ transport: http(m.l1Rpc), ccipRead: false })
	const teeL2Recipient = await l1.readContract({ address: teeRegistry, abi: REGISTRY_READS, functionName: "L2_RECIPIENT" })
	return {
		chainId: BigInt(m.chainId),
		rollupVersion,
		teeRegistry,
		teeL2Recipient,
		hub: m.bridge.hub as Hex,
		token: m.bridge.token as Hex,
		portal: m.bridge.portal,
	}
}

/** The dev key's registration leaf on the stack's registry. */
async function devLeaf(m: AttachedStack, teeRegistry: Address): Promise<bigint> {
	const l1 = createPublicClient({ transport: http(m.l1Rpc), ccipRead: false })
	const [key, index] = await l1.readContract({
		address: teeRegistry,
		abi: REGISTRY_READS,
		functionName: "$registrationMessages",
		args: [DEV.address],
	})
	if (BigInt(key) === 0n) throw new Error("the stack's registry holds no registration of the dev enclave key")
	return index
}

/**
 * STAND-IN: the S1 a policy signer would sign for `payload` sent from `from`, signed with the dev key. It lists the
 * nullifiers the transaction is sure to spend, no note hashes (the settle check reads none), and `exitMessageHashes`.
 * Its anchor is the block the simulation read, which is in the archive by the time the exits settle.
 */
export async function standInS1(o: {
	m: AttachedStack
	dev: Device
	from: AztecAddress
	payload: ExecutionPayload
	rollupVersion: bigint
	exitMessageHashes: readonly Hex[]
}): Promise<ValidityV1> {
	const core = await linkOf(o.m, o.rollupVersion)
	const { nullifiers, anchor } = await stableNullifiers(o.dev, o.from, o.payload)
	const body: ValidityBodyV1 = {
		linkHash: linkHashV1(core),
		anchorBlockHash: anchor,
		requiredNullifiers: nullifiers,
		siloedNoteHashes: [],
		exitMessageHashes: [...o.exitMessageHashes],
	}
	return devSigned(body, await devLeaf(o.m, core.teeRegistry))
}

/** STAND-IN: `body` signed with the dev key, whose registration is the registry's leaf `registrationLeafIndex`. */
export async function devSigned(body: ValidityBodyV1, registrationLeafIndex: bigint): Promise<ValidityV1> {
	const signature = await sign({ hash: validityDigestV1(body), privateKey: DEV_ENCLAVE_KEY, to: "hex" })
	return { ...body, signer: DEV.address, registrationLeafIndex, signature }
}

type ExitKit = ReturnType<typeof exitKit>
type SettleContext = Awaited<ReturnType<ExitKit["settleContext"]>>

/**
 * STAND-IN: ragequits of `amounts` under `label` to `payee`, sent from `holder` in one transaction that publishes a
 * stand-in S1 for them all, and that transaction's tickets in message order.
 */
export async function standInRagequits(
	k: ExitKit,
	c: SettleContext,
	o: { holder: AztecAddress; label: bigint; payee: Address; amounts: readonly bigint[] },
): Promise<ExitTicket[]> {
	const dev = k.dev()
	const exit = (amount: bigint) => ({ kind: "ragequit" as const, token: k.m.bridge.token, payee: o.payee, amount, label: o.label })
	const calls = await k.ragequitCalls(o.payee, o.label, o.amounts)
	const s1 = await standInS1({
		m: k.m,
		dev,
		from: o.holder,
		payload: await sponsored(calls),
		rollupVersion: c.deployment.rollupVersion,
		exitMessageHashes: o.amounts.map((a) => exitMessageHash(c.deployment, exit(a)).toString() as Hex),
	})
	const receipt = await send(dev, o.holder, await sponsored(await withS1(calls, dev.token, s1)))
	const tx = receipt.txHash.toString().toLowerCase()
	const tickets = (await k.client().exitTickets({ payee: o.payee }))
		.filter((t) => t.l2TxHash.toLowerCase() === tx)
		.sort((a, b) => a.messageIndexInTx - b.messageIndexInTx)
	if (tickets.map((t) => t.messageIndexInTx).join() !== o.amounts.map((_, i) => i).join())
		throw new Error(`the transaction's tickets sit at [${tickets.map((t) => t.messageIndexInTx)}], not one per amount`)
	return tickets
}
