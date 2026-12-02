import { type Address, type Hex, maxUint256, type PublicClient, toHex } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import type { LocalWallet } from "../client/types.ts"
import { createDepositScanner } from "../sepolia/approver.ts"
import { ACCESS_ABI, hasPostman, POSTMAN_ROLE } from "../sepolia/chain.ts"
import type { Labels } from "../sepolia/labels.ts"
import { mnemonicKey } from "./harness/anvil.ts"
import { rpc } from "./harness/rpc.ts"
import type { PoolDeployment } from "./types.ts"

/**
 * The postman key for the env whose deployer is `deployerIndex`: on the mnemonic's second account path,
 * which no funded account, deployer or stack actor signs from, and one per deployer, so envs sharing an
 * anvil each own their postman's nonce.
 */
export const autoPostmanKey = (deployerIndex: number): Hex => mnemonicKey(1, deployerIndex)
/** 100 ether: thousands of root posts at anvil's gas price. */
const POSTMAN_BALANCE = 10n ** 20n
/** Anvil mines on demand, so this bounds how long a deposit waits for its approval. */
const SCAN_MS = 1_000

/**
 * Funds the auto-approver's postman and has the deployer, the access router's admin, grant it the
 * postman role. @throws Error when the role does not read back as held
 */
export async function readyAutoPostman(o: {
	deployerIndex: number
	rpcUrl: string
	client: PublicClient
	deployer: LocalWallet
	accessRouter: Address
}): Promise<Hex> {
	const key = autoPostmanKey(o.deployerIndex)
	const postman = privateKeyToAccount(key).address
	await rpc(o.rpcUrl, "anvil_setBalance", [postman, toHex(POSTMAN_BALANCE)])
	const hash = await o.deployer.writeContract({
		address: o.accessRouter,
		abi: ACCESS_ABI,
		functionName: "grantRole",
		args: [POSTMAN_ROLE, postman],
	})
	const receipt = await o.client.waitForTransactionReceipt({ hash })
	if (receipt.status !== "success" || !(await hasPostman(o.client, o.accessRouter, postman)))
		throw new Error(`${postman} was not granted the postman role on ${o.accessRouter}`)
	return key
}

export type AutoApprover = {
	/** Ends the polling and waits out a round in flight, so no approval outlives the mock ASP. */
	stop(): Promise<void>
}

/**
 * Approves, in chain order and with no bound, every deposit of `asset` whose label `labels` binds to its
 * commitment, through `approveLabel`, which the mock ASP serializes with the caller's own approvals. A
 * failed round is retried whole: the scanner keeps nothing from a failed chunk, and approving a label
 * twice changes nothing.
 */
export function startAutoApprover(o: {
	client: PublicClient
	labels: Labels
	deployment: PoolDeployment
	asset: Address
	approveLabel(label: bigint): Promise<unknown>
	log(line: string): void
}): AutoApprover {
	const { aspRegistry, pool, entrypoint, deployBlock } = o.deployment
	const scanner = createDepositScanner({
		client: o.client,
		labels: o.labels,
		deployment: { aspRegistry, pool, entrypoint, deployBlock },
		log: o.log,
		owners: [],
		anyDepositor: { asset: o.asset, maxValue: maxUint256, valueCap: maxUint256, labelCap: Number.POSITIVE_INFINITY, postWindowMs: 0 },
	})
	let stopping = false
	let timer: ReturnType<typeof setTimeout> | undefined
	let inflight: Promise<void> = Promise.resolve()
	const round = async () => {
		await scanner.scan(await o.client.getBlockNumber())
		for (const label of scanner.queued()) await o.approveLabel(label)
		scanner.commit()
	}
	const poll = () => {
		inflight = round()
			.catch((err: unknown) => o.log(`auto-approval failed, retried next round: ${err instanceof Error ? err.message : String(err)}`))
			.finally(() => {
				if (!stopping) timer = setTimeout(poll, SCAN_MS)
			})
	}
	timer = setTimeout(poll, SCAN_MS)
	return {
		stop: () => {
			stopping = true
			clearTimeout(timer)
			return inflight
		},
	}
}
