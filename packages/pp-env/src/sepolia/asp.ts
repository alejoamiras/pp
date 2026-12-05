import { EvmDeploymentSnapshotSource } from "#ppv2/mock-asp/evm"
import type { Address, Hex, PublicClient } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { createApprover, planAssociationSet } from "./approver.ts"
import { hasPostman, SEPOLIA } from "./chain.ts"
import { startFront } from "./front.ts"
import { createLabels } from "./labels.ts"
import type { Depositors, MockAsp, MockAspPlan, PlanMockAspOptions, StartMockAspOptions } from "./types.ts"
import { journalTo, sepoliaClients, sepoliaWallet } from "./wallet.ts"

const SLOT_MS = 12_000

async function assertPostman(client: PublicClient, accessRouter: Address, who: Address): Promise<void> {
	if (!(await hasPostman(client, accessRouter, who))) throw new Error(`${who} does not hold the postman role on ${accessRouter}`)
}

/** The policy alone, so no other option, the postman key least of all, travels further. */
const depositorsOf = (o: Depositors): Depositors =>
	o.anyDepositor ? { owners: o.owners, anyDepositor: o.anyDepositor } : { owners: o.owners }

const describeDepositors = (o: Depositors): string =>
	o.anyDepositor
		? `any depositor's ${o.anyDepositor.asset} deposits within bounds, owners ${o.owners.join(", ") || "none"}`
		: `deposits from ${o.owners.join(", ")}`

/**
 * Starts a mock ASP for a pool this run deployed on Sepolia: it approves the deposits of `owners` alone,
 * or under `anyDepositor` everyone's within its bounds, posts each grown set's root with `postmanKey`,
 * and serves the set on `port` through read routes only. It binds the port only after its first full
 * scan and root post, so its first answer already matches the registry.
 * @throws Error when either chain id is not 11155111, `owners` is empty without `anyDepositor`, the
 * postman key lacks the postman role, or the first scan or post fails; nothing is left running
 */
export async function startMockAsp(o: StartMockAspOptions): Promise<MockAsp> {
	const log = o.log ?? (() => {})
	const client = await sepoliaClients(o)
	const account = privateKeyToAccount(o.postmanKey)
	await assertPostman(client, o.deployment.accessRouter, account.address)
	const { wallet, path } = sepoliaWallet({
		account,
		rpcUrl: o.rpcUrl,
		sendRpcUrl: o.sendRpcUrl,
		...(o.journalPath && { journal: journalTo(o.journalPath) }),
	})
	const labels = await createLabels(o.postmanKey, o.onSecret)
	const reprice = (stranded: Hex) => path.reprice(stranded)
	const approver = createApprover({ client, wallet, reprice, labels, ...depositorsOf(o), deployment: o.deployment, log })
	await approver.tick()
	const snapshots = new EvmDeploymentSnapshotSource({ chainId: SEPOLIA, deploymentBlock: o.deployment.deployBlock })
	const front = startFront({
		port: o.port,
		chainId: SEPOLIA,
		entrypoint: o.deployment.entrypoint,
		state: {
			root: approver.root,
			leaves: approver.leaves,
			publicKey: labels.publicKey,
			snapshot: () => snapshots.getEventSnapshot(),
		},
	})
	log(`mock ASP on ${front.url}, approving ${describeDepositors(o)}`)

	let stopping = false
	let timer: ReturnType<typeof setTimeout> | undefined
	let inflight: Promise<void> = Promise.resolve()
	const poll = () => {
		inflight = approver
			.tick()
			.catch((err: unknown) => log(`scan failed, retried next poll: ${err instanceof Error ? err.message : String(err)}`))
			.finally(() => {
				if (!stopping) timer = setTimeout(poll, o.pollMs ?? SLOT_MS)
			})
	}
	timer = setTimeout(poll, o.pollMs ?? SLOT_MS)
	let stopped: Promise<void> | undefined
	return {
		url: front.url,
		publicKey: labels.publicKey,
		approved: approver.approved,
		scanned: approver.scanned,
		stop: () => {
			stopping = true
			clearTimeout(timer)
			stopped ??= inflight.then(() => {
				path.close()
				return front.stop()
			})
			return stopped
		},
	}
}

/**
 * Plans a restart of the mock ASP with these options, posting nothing and binding no port: scans the
 * chain to its head for the set it would post first, and checks that set against the ASP running at
 * `previous`, which must serve this postman key's public key and leaves that rebuild the registry's
 * latest root, every one of them in the new set.
 * @throws Error when either chain id is not 11155111, the postman key lacks the postman role, `previous`
 * is not on loopback, or a check fails, naming it
 */
export async function planMockAsp(o: PlanMockAspOptions): Promise<MockAspPlan> {
	const client = await sepoliaClients(o)
	await assertPostman(client, o.deployment.accessRouter, privateKeyToAccount(o.postmanKey).address)
	const labels = await createLabels(o.postmanKey, o.onSecret)
	return planAssociationSet({
		client,
		labels,
		...depositorsOf(o),
		deployment: o.deployment,
		previous: o.previous,
		log: o.log ?? (() => {}),
	})
}
