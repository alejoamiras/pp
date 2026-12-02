/** The chain side of a top-up: the L1 sends through the deployer's send path, and the claim on L2. */
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { generateClaimSecret } from "@aztec-labs/aztec.js/ethereum"
import { SponsoredFeePaymentMethod } from "@aztec-labs/aztec.js/fee"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { FeeJuiceContract, ProtocolContractAddress } from "@aztec-labs/aztec.js/protocol"
import { getFeeJuiceBalance } from "@aztec-labs/aztec.js/utils"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { computeFeeJuiceMessageNullifier, lookUpL1ToL2MessageWitness } from "@aztec-labs/stdlib/messaging"
import { sponsoredFpcAddress } from "@pp/bridge-core"
import { account, device, sendAndWait } from "@pp/bridge-core/account"
import { type Address, erc20Abi, type Hash, type Hex, isAddressEqual, parseEventLogs, type PublicClient } from "viem"
import { l2AddressOf } from "./accounts"
import type { l1Sender } from "./cli/wallet"
import { GuardError } from "./guards"
import type { TestnetDeployment } from "./schema"
import { FEE_ASSET_HANDLER_ABI, FEE_JUICE_PORTAL_ABI, type FeeContracts, type TopUpJournal } from "./sponsor"
import type { ClaimState, DepositSeen, TopUpIo } from "./sponsor-run"

/** A send the send endpoint took must show on the read endpoint by then, or the run stops. */
const VISIBLE_WITHIN_MS = 60_000
/** Blocks per log query, under every pinned endpoint's range limit. */
const LOG_WINDOW = 5_000n
/** The longest a deposit's message may take to enter the node's tree. */
const MESSAGE_WAIT_MS = 30 * 60_000
const MESSAGE_POLL_MS = 5_000
/** The claim's wait on a public network, where proving and checkpoints take minutes. */
const L2_WAIT_SEC = 600

const sleep = (ms: number) => new Promise<undefined>((r) => setTimeout(() => r(undefined), ms).unref())

export type L1Side = {
	l1: PublicClient
	/** A reader over the send endpoint, for the deployer's pending count there. */
	send: PublicClient
	sender: ReturnType<typeof l1Sender>
	deployer: Address
	c: FeeContracts
}

/**
 * Sends `call` from the deployer and waits until it shows on the read endpoint and lands.
 * @throws Error for a send that never showed, or, unless `revertOk`, one that reverted
 */
async function sendLanded(s: L1Side, what: string, call: Parameters<L1Side["sender"]["wallet"]["writeContract"]>[0]) {
	const hash = await s.sender.wallet.writeContract(call)
	if ((await Promise.race([s.sender.path.visible(hash), sleep(VISIBLE_WITHIN_MS)])) === undefined)
		throw new Error(`the ${what} ${hash} did not show on the read endpoint within ${VISIBLE_WITHIN_MS / 1000} s`)
	return { hash, receipt: await s.l1.waitForTransactionReceipt({ hash, timeout: 600_000 }) }
}

async function landedOk(s: L1Side, what: string, call: Parameters<typeof sendLanded>[2]): Promise<Hash> {
	const { hash, receipt } = await sendLanded(s, what, call)
	if (receipt.status !== "success") throw new Error(`the ${what} ${hash} reverted`)
	return hash
}

const sameWord = (a: Hex, b: Hex) => BigInt(a) === BigInt(b)

/** The deposit's event among `logs`, matched on the portal, recipient, amount and secret hash. */
function depositIn(c: FeeContracts, j: TopUpJournal, logs: Parameters<typeof parseEventLogs>[0]["logs"]): DepositSeen | undefined {
	const hit = parseEventLogs({ abi: FEE_JUICE_PORTAL_ABI, eventName: "DepositToAztecPublic", logs }).find(
		(l) =>
			isAddressEqual(l.address, c.portal) &&
			sameWord(l.args.to, j.to) &&
			l.args.amount === BigInt(j.amount) &&
			sameWord(l.args.secretHash, j.secretHash),
	)
	return hit && { txHash: hit.transactionHash, key: hit.args.key, index: hit.args.index }
}

/** The deployer's fee asset balance and allowance to the portal; no key. */
export const feeReads = (l1: PublicClient, c: FeeContracts, deployer: Address) => ({
	feeBalance: () => l1.readContract({ address: c.fee, abi: erc20Abi, functionName: "balanceOf", args: [deployer] }),
	allowance: () => l1.readContract({ address: c.fee, abi: erc20Abi, functionName: "allowance", args: [deployer, c.portal] }),
})

/** Every L1 read and send of a top-up, from the deployer. */
export function l1Io(s: L1Side): Omit<TopUpIo, "journal" | "l2" | "report"> {
	const { c, deployer } = s
	const chain = s.sender.wallet.chain
	return {
		...feeReads(s.l1, c, deployer),
		mint: () => landedOk(s, "mint", { address: c.handler, abi: FEE_ASSET_HANDLER_ABI, functionName: "mint", args: [deployer], chain }),
		approve: (amount) =>
			landedOk(s, "approve", { address: c.fee, abi: erc20Abi, functionName: "approve", args: [c.portal, amount], chain }),
		async nonces() {
			const block = await s.l1.getBlockNumber({ cacheTime: 0 })
			const mined = await s.l1.getTransactionCount({ address: deployer, blockNumber: block })
			const pending = await Promise.all([s.l1, s.send].map((p) => p.getTransactionCount({ address: deployer, blockTag: "pending" })))
			return { block, mined, pending: Math.max(...pending) }
		},
		async newSecret() {
			const [secret, secretHash] = await generateClaimSecret()
			return { secret: secret.toString() as Hex, secretHash: secretHash.toString() as Hex }
		},
		async deposit(j) {
			const args = [j.to, BigInt(j.amount), j.secretHash] as const
			const call = {
				address: c.portal,
				abi: FEE_JUICE_PORTAL_ABI,
				functionName: "depositToAztecPublic",
				args,
				nonce: j.depositNonce,
				chain,
			}
			const { hash, receipt } = await sendLanded(s, "deposit", call as never)
			if (receipt.status !== "success") return { txHash: hash }
			const seen = depositIn(c, j, receipt.logs)
			if (!seen) throw new Error(`the deposit ${hash} landed without its DepositToAztecPublic event`)
			return { txHash: hash, seen }
		},
		async findDeposit(j, toBlock) {
			for (let from = BigInt(j.fromBlock); from <= toBlock; from += LOG_WINDOW) {
				const to = from + LOG_WINDOW - 1n < toBlock ? from + LOG_WINDOW - 1n : toBlock
				const logs = await s.l1.getLogs({ address: c.portal, fromBlock: from, toBlock: to })
				const seen = depositIn(c, j, logs)
				if (seen) return seen
			}
			return undefined
		},
	}
}

/** The L2 deployer's claim side, its device opened on first use; `stop` closes it. */
export function l2Io(d: TestnetDeployment & Required<Pick<TestnetDeployment, "bridge">>, node: AztecNode, l2Secret: Hex) {
	type Opened = { dev: Awaited<ReturnType<typeof device>>; from: Awaited<ReturnType<typeof account>> }
	let opened: Promise<Opened> | undefined
	const open = () =>
		(opened ??= (async () => {
			const dev = await device({ aztecNode: d.network.aztecNode, bridge: d.bridge }, { proverEnabled: true, sandboxKeysOnly: false })
			return { dev, from: await account(dev, l2Secret) }
		})())
	const claimState = async (j: TopUpJournal): Promise<ClaimState> => {
		const key = Fr.fromString(deposited(j).key)
		const nullifier = await computeFeeJuiceMessageNullifier(key, Fr.fromString(j.secret))
		const r = await lookUpL1ToL2MessageWitness(node, key, { contractAddress: ProtocolContractAddress.FeeJuice, nullifier }, "latest")
		return r.type
	}
	const io: NonNullable<TopUpIo["l2"]> = {
		claimState,
		async waitClaimable(j) {
			const end = Date.now() + MESSAGE_WAIT_MS
			for (;;) {
				const state = await claimState(j)
				if (state !== "missing") return state
				if (Date.now() >= end)
					throw new Error(`the message ${deposited(j).key} was not in the node's tree within ${MESSAGE_WAIT_MS / 60_000} min`)
				await sleep(MESSAGE_POLL_MS)
			}
		},
		async proveClaim(j) {
			const { dev, from } = await open()
			const fee = { paymentMethod: new SponsoredFeePaymentMethod(await sponsoredFpcAddress()) }
			const claim = FeeJuiceContract.withWallet(dev.wallet as never).methods.claim(
				AztecAddress.fromStringUnsafe(j.to),
				BigInt(j.amount),
				Fr.fromString(j.secret),
				new Fr(BigInt(deposited(j).index)),
			)
			const proven = await from.prove(await claim.request({ fee }))
			return {
				txHash: proven.txHash.toString() as Hex,
				send: async () => (await sendAndWait(dev.node, proven, { l2WaitTimeoutSec: L2_WAIT_SEC })).status,
			}
		},
	}
	return { io, stop: async () => (opened ? (await opened.catch(() => undefined))?.dev.stop() : undefined) }
}

function deposited(j: TopUpJournal): NonNullable<TopUpJournal["deposit"]> {
	if (!j.deposit) throw new Error("the journal holds no deposit to claim")
	return j.deposit
}

/**
 * @throws GuardError `account` unless `secret` derives the file's L2 deployer
 */
export async function assertL2Deployer(secret: Hex, want: Hex): Promise<void> {
	if (BigInt(await l2AddressOf(secret)) !== BigInt(want))
		throw new GuardError("account", `the L2 deployer secret derives another account than the file's ${want}`)
}

/** The balances a top-up moves: the deployer's and the portal's fee asset, and the recipient's Fee Juice when a node is there. */
export async function balancesOf(l1: PublicClient, c: FeeContracts, deployer: Address, to: Hex, node?: AztecNode) {
	const fee = (who: Address) => l1.readContract({ address: c.fee, abi: erc20Abi, functionName: "balanceOf", args: [who] })
	const [deployerFee, portalFee] = await Promise.all([fee(deployer), fee(c.portal)])
	const recipient = node ? await getFeeJuiceBalance(AztecAddress.fromStringUnsafe(to), node) : undefined
	return { deployerFee, portalFee, ...(recipient === undefined ? {} : { recipientFeeJuice: recipient }) }
}
