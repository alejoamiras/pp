/** The chain side of a top-up: the L1 sends through the deployer's send path, and the claim on L2. */
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { computeSecretHash } from "@aztec-labs/aztec.js/crypto"
import { generateClaimSecret } from "@aztec-labs/aztec.js/ethereum"
import { FeeJuicePaymentMethodWithClaim, SponsoredFeePaymentMethod } from "@aztec-labs/aztec.js/fee"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { FeeJuiceContract, ProtocolContractAddress } from "@aztec-labs/aztec.js/protocol"
import { getFeeJuiceBalance } from "@aztec-labs/aztec.js/utils"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { computeFeeJuiceMessageNullifier, lookUpL1ToL2MessageWitness } from "@aztec-labs/stdlib/messaging"
import { TxHash, TxStatus } from "@aztec-labs/stdlib/tx"
import { sponsoredFpcAddress } from "@pp/bridge-core"
import { account, device, sendAndWait } from "@pp/bridge-core/account"
import {
	type Address,
	erc20Abi,
	type Hash,
	type Hex,
	isAddressEqual,
	parseEventLogs,
	type PublicClient,
	TransactionReceiptNotFoundError,
} from "viem"
import { l2AddressOf } from "./accounts"
import type { l1Sender } from "./cli/wallet"
import { GuardError } from "./guards"
import type { TestnetDeployment } from "./schema"
import { FEE_ASSET_HANDLER_ABI, FEE_JUICE_PORTAL_ABI, type FeeContracts, type TopUpJournal } from "./sponsor"
import type { DepositSeen, TopUpIo } from "./sponsor-run"

/** A send the send endpoint took must show on the read endpoint by then, or the run stops. */
const VISIBLE_WITHIN_MS = 60_000
/** Blocks per log query, under every pinned endpoint's range limit. */
const LOG_WINDOW = 5_000n
/** The longest one run waits for the claim's message to enter the node's tree, or for a claim to settle. */
const MESSAGE_WAIT_MS = 30 * 60_000
const MESSAGE_POLL_MS = 5_000
/** The claim's wait on a public network, where proving and checkpoints take minutes. */
const L2_WAIT_SEC = 600
/**
 * The deposit's gas limit over its estimate, as aztec.js's portal manager sets it: an insert at an Inbox
 * subtree boundary costs about 40k more than one the estimate saw.
 */
const DEPOSIT_GAS_FACTOR = 2n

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

/** The deposit events among `logs` for the journal: the portal's, with its recipient, amount and secret hash. */
function depositsIn(c: FeeContracts, j: TopUpJournal, logs: Parameters<typeof parseEventLogs>[0]["logs"]): DepositSeen[] {
	return parseEventLogs({ abi: FEE_JUICE_PORTAL_ABI, eventName: "DepositToAztecPublic", logs })
		.filter(
			(l) =>
				isAddressEqual(l.address, c.portal) &&
				sameWord(l.args.to, j.to) &&
				l.args.amount === BigInt(j.amount) &&
				sameWord(l.args.secretHash, j.secretHash),
		)
		.map((l) => ({ txHash: l.transactionHash, key: l.args.key, index: l.args.index, block: l.blockNumber }))
}

/** The hash a deposit carries for a claim `secret`; `undefined` for a secret that is no field element. */
export async function secretHashOf(secret: Hex): Promise<Hex | undefined> {
	let field: Fr
	try {
		field = Fr.fromString(secret)
	} catch {
		return undefined
	}
	return (await computeSecretHash(field)).toString() as Hex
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
			const final = (await s.l1.getBlock({ blockTag: "finalized" })).number
			const at = (blockNumber: bigint) => s.l1.getTransactionCount({ address: deployer, blockNumber })
			const [mined, finalMined] = await Promise.all([at(block), at(final)])
			const pending = await Promise.all([s.l1, s.send].map((p) => p.getTransactionCount({ address: deployer, blockTag: "pending" })))
			return { block, mined, pending: Math.max(...pending), final: { block: final, mined: finalMined } }
		},
		async newSecret() {
			const [secret, secretHash] = await generateClaimSecret()
			return { secret: secret.toString() as Hex, secretHash: secretHash.toString() as Hex }
		},
		secretHash: secretHashOf,
		async deposit(j) {
			const base = { address: c.portal, abi: FEE_JUICE_PORTAL_ABI, functionName: "depositToAztecPublic" } as const
			const args = [j.to, BigInt(j.amount), j.secretHash] as const
			const gas = (await s.l1.estimateContractGas({ ...base, args, account: deployer })) * DEPOSIT_GAS_FACTOR
			const { hash, receipt } = await sendLanded(s, "deposit", { ...base, args, nonce: j.depositNonce, gas, chain } as never)
			if (receipt.status !== "success") return { txHash: hash }
			const [seen] = depositsIn(c, j, receipt.logs)
			if (!seen) throw new Error(`the deposit ${hash} landed without its DepositToAztecPublic event`)
			return { txHash: hash, seen }
		},
		async findDeposit(j, upTo) {
			const toBlock = upTo === "latest" ? await s.l1.getBlockNumber({ cacheTime: 0 }) : upTo
			for (let from = BigInt(j.fromBlock); from <= toBlock; from += LOG_WINDOW) {
				const to = from + LOG_WINDOW - 1n < toBlock ? from + LOG_WINDOW - 1n : toBlock
				for (const seen of depositsIn(c, j, await s.l1.getLogs({ address: c.portal, fromBlock: from, toBlock: to }))) {
					// Anyone can copy a deposit's public arguments; only the deployer's transaction at the journal's nonce is this one.
					const tx = await s.l1.getTransaction({ hash: seen.txHash })
					if (isAddressEqual(tx.from, deployer) && tx.nonce === j.depositNonce) return seen
				}
			}
			return undefined
		},
		hasReceipt: (hash) =>
			s.l1.getTransactionReceipt({ hash }).then(
				() => true,
				(e: unknown) => {
					if (e instanceof TransactionReceiptNotFoundError) return false
					throw e
				},
			),
	}
}

/** A claim the node holds in these states can still consume the message; a proposed block is not final. */
const LIVE: readonly string[] = [TxStatus.PENDING, TxStatus.PROPOSED]

/**
 * @returns the SponsoredFPC's address
 * @throws GuardError `funds` while it holds no Fee Juice, so it cannot pay for a claim
 */
export async function assertSponsorFunded(node: AztecNode): Promise<AztecAddress> {
	const fpc = await sponsoredFpcAddress()
	if ((await getFeeJuiceBalance(fpc, node)) === 0n)
		throw new GuardError("funds", `the SponsoredFPC ${fpc} holds no Fee Juice, so it cannot pay for the claim`)
	return fpc
}

/** Who pays for this run's claim: the SponsoredFPC, or the L2 deployer. */
export type Payer = "sponsor" | "sender"

/**
 * How a claim to `to` is paid. Under `sender`, a claim to the L2 deployer pays for itself (`claim_and_end_setup`
 * credits the message's recipient, which must be the fee payer); any other is paid from the deployer's balance.
 */
export const claimPayment = (pay: Payer, to: Hex, l2Deployer: Hex) =>
	pay === "sponsor" ? "sponsor" : BigInt(to) === BigInt(l2Deployer) ? "self" : "balance"

/**
 * @returns the Fee Juice the L2 deployer lacks to pay for the claim of `amount`, 0n when it has enough. A
 * self-paid claim must also leave one more claim's fee limit, so the next top-up can be paid from the balance.
 */
export function feeShortfall(payment: "self" | "balance", amount: bigint, balance: bigint, feeLimit: bigint): bigint {
	const need = payment === "self" ? 2n * feeLimit - amount - balance : feeLimit - balance
	return need > 0n ? need : 0n
}

/**
 * One claim's fee limit: the network's per-transaction gas limit at the padded minimum fees. Before the deposit
 * the claim cannot be simulated, so this bound stands in; the send declares its own padded estimate, which
 * stays under it while fees hold. A protected member of aztec.js's `BaseWallet`: re-check it on every
 * `@aztec-labs` bump.
 */
async function feeLimitOf(wallet: unknown, from: AztecAddress): Promise<bigint> {
	type Internals = {
		completeFeeOptions(c: { from: AztecAddress; forEstimation: boolean }): Promise<{ gasSettings: { getFeeLimit(): Fr } }>
	}
	return (await (wallet as Internals).completeFeeOptions({ from, forEstimation: false })).gasSettings.getFeeLimit().toBigInt()
}

/** @throws GuardError `funds` unless the L2 deployer's Fee Juice can pay for the claim of `amount` as `how` says */
async function senderPreflight(
	how: "self" | "balance",
	amount: bigint,
	o: { dev: { wallet: unknown }; from: { address: AztecAddress } },
	node: AztecNode,
): Promise<void> {
	const [balance, limit] = await Promise.all([getFeeJuiceBalance(o.from.address, node), feeLimitOf(o.dev.wallet, o.from.address)])
	const short = feeShortfall(how, amount, balance, limit)
	if (short === 0n) return
	throw new GuardError(
		"funds",
		how === "self"
			? `the L2 deployer holds ${balance} Fee Juice; with the ${amount} it claims, that must cover two claims' fee limits, ${2n * limit}, so one remains after this claim: ${short} short`
			: `the L2 deployer holds ${balance} Fee Juice, under one claim's fee limit ${limit}: fund it first with --to ${o.from.address} --pay sender`,
	)
}

type Opened = { dev: Awaited<ReturnType<typeof device>>; from: Awaited<ReturnType<typeof account>> }

/** The L2 deployer's claim side, paid as `pay` says, its device opened on first use; `stop` closes it. */
export function l2Io(
	d: TestnetDeployment & Required<Pick<TestnetDeployment, "bridge" | "expected">>,
	node: AztecNode,
	l2Secret: Hex,
	pay: Payer,
	openDevice = async (): Promise<Opened> => {
		const dev = await device({ aztecNode: d.network.aztecNode, bridge: d.bridge }, { proverEnabled: true, sandboxKeysOnly: false })
		return { dev, from: await account(dev, l2Secret) }
	},
) {
	let opened: Promise<Opened> | undefined
	const open = () => (opened ??= openDevice())
	const payment = (to: Hex) => claimPayment(pay, to, d.expected.l2Deployer as Hex)
	const deployedFrom = async () => {
		const o = await open()
		if (!(await o.from.deployed())) throw new GuardError("account", `the L2 deployer ${o.from.address} is not deployed`)
		return o
	}
	const io: NonNullable<TopUpIo["l2"]> = {
		async preflight(to, amount) {
			const how = payment(to)
			if (how === "sponsor") return sponsorPreflight(node, deployedFrom)
			return senderPreflight(how, amount, await deployedFrom(), node)
		},
		async claimState(j) {
			const key = Fr.fromString(deposited(j).key)
			const nullifier = await computeFeeJuiceMessageNullifier(key, Fr.fromString(j.secret))
			const at = async (tag: "latest" | "checkpointed" | "proven" | "finalized") =>
				(await lookUpL1ToL2MessageWitness(node, key, { contractAddress: ProtocolContractAddress.FeeJuice, nullifier }, tag)).type
			const latest = await at("latest")
			if (latest !== "nullified") return latest
			if ((await at("checkpointed")) !== "nullified") return "consuming"
			if ((await at("proven")) !== "nullified") return "checkpointed"
			return (await at("finalized")) === "nullified" ? "finalized" : "proven"
		},
		claimPending: async (txHash) => LIVE.includes((await node.getTxReceipt(TxHash.fromString(txHash))).status),
		async pause(round) {
			if ((round + 1) * MESSAGE_POLL_MS > MESSAGE_WAIT_MS) return false
			await sleep(MESSAGE_POLL_MS)
			return true
		},
		async proveClaim(j) {
			const { dev, from } = await open()
			const [amount, secret, index] = [BigInt(j.amount), Fr.fromString(j.secret), BigInt(deposited(j).index)]
			const how = payment(j.to)
			// Either way the message is consumed by FeeJuice's one `claim_helper`, so the nullifier `claimState` reads is the same.
			const payload =
				how === "self"
					? await new FeeJuicePaymentMethodWithClaim(from.address, {
							claimAmount: amount,
							claimSecret: secret,
							messageLeafIndex: index,
						}).getExecutionPayload()
					: await FeeJuiceContract.withWallet(dev.wallet as never)
							.methods.claim(AztecAddress.fromStringUnsafe(j.to), amount, secret, new Fr(index))
							.request(
								how === "sponsor"
									? { fee: { paymentMethod: new SponsoredFeePaymentMethod(await sponsoredFpcAddress()) } }
									: {},
							)
			const proven = await from.prove(payload)
			return {
				txHash: proven.txHash.toString() as Hex,
				send: async () => (await sendAndWait(dev.node, proven, { l2WaitTimeoutSec: L2_WAIT_SEC })).status,
			}
		},
	}
	return { io, stop: async () => (opened ? (await opened.catch(() => undefined))?.dev.stop() : undefined) }
}

/** @throws GuardError unless the SponsoredFPC holds Fee Juice and a transaction from the deployed L2 deployer it pays for simulates */
async function sponsorPreflight(
	node: AztecNode,
	deployedFrom: () => Promise<{ dev: { wallet: unknown }; from: { address: AztecAddress } }>,
) {
	const fpc = await assertSponsorFunded(node)
	const { dev, from } = await deployedFrom()
	const payload = await new SponsoredFeePaymentMethod(fpc).getExecutionPayload()
	const wallet = dev.wallet as { simulateTx(p: unknown, o: { from: AztecAddress; skipFeeEnforcement: boolean }): Promise<unknown> }
	// The wallet skips the fee payer's balance check unless told not to. The simulation's own error is dropped: SDK text can echo inputs.
	await wallet.simulateTx(payload, { from: from.address, skipFeeEnforcement: false }).catch(() => {
		throw new GuardError(
			"funds",
			"a transaction from the L2 deployer paid by the SponsoredFPC fails in simulation, so the claim cannot be paid for",
		)
	})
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
