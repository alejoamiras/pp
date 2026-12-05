import {
	type Account,
	type Address,
	type Chain,
	type Hex,
	InsufficientFundsError,
	isAddressEqual,
	type PublicClient,
	parseAbi,
	parseAbiItem,
	parseEventLogs,
	toHex,
	type Transport,
	type WalletClient,
} from "viem"
import { type Fees, l1FeesPerGas, OPS_FEE_CAP_WEI, outbid } from "../l1-fees.ts"
import type { Labels } from "./labels.ts"
import type { Depositors, MockAspPlan } from "./types.ts"

const ENTRYPOINT_DEPOSITED = parseAbiItem(
	"event Deposited(address indexed _asset, address indexed _depositor, uint256 _value, uint256 _fee)",
)
const VAULT_DEPOSITED = parseAbiItem(
	"event Deposited(uint256 outputCommitment, address indexed asset, uint256 depositedValue, address indexed caller)",
)
const LABEL_REGISTERED = parseAbiItem("event LabelRegistered(bytes _ciphertext)")
const REGISTRY_ABI = parseAbi([
	"function updateASPRoot(uint256 _aspRoot, bytes _ipfsCID)",
	"function latestASPRoot() view returns (uint256)",
])
/** The registry requires a non-empty content id and never reads it. */
const CID = toHex("pp-env/sepolia mock ASP")
/** Blocks per log query: inside what public Sepolia endpoints serve in one call. */
const CHUNK = 5_000n
/** A root post can wait out a congested Sepolia; viem's 3-minute default cannot. */
const RECEIPT_TIMEOUT_MS = 10 * 60_000

type PoolAddresses = { aspRegistry: Address; pool: Address; entrypoint: Address; deployBlock: bigint }

export type ScannerOptions = Depositors & {
	client: PublicClient
	labels: Pick<Labels, "labelOf">
	deployment: PoolAddresses
	log: (line: string) => void
}

/** Deposits read so far: the labels approved for owners and for others, and the deposits left out. */
export type ScanCounts = { owner: number; nonOwner: number; skipped: number }

/** The association set as the chain and the policy decide it, apart from how it is published. */
export type DepositScanner = {
	/** Reads every deposit through `head` not yet read, queuing each new label approved. A failed chunk leaves no trace. */
	scan(head: bigint): Promise<void>
	/** Labels already published, in chain order. */
	approved(): readonly bigint[]
	/** Labels approved since, in chain order after `approved()`. */
	queued(): readonly bigint[]
	/** Marks every queued label published. */
	commit(): void
	counts(): ScanCounts
}

type RawDepositLog = {
	address: Address
	transactionHash: Hex | null
	blockNumber: bigint | null
	logIndex: number | null
	args: { _asset?: Address; _depositor?: Address; _value?: bigint }
}
type DepositLog = RawDepositLog & { transactionHash: Hex }

/** One chunk's decisions, applied only once the whole chunk is read. */
type Draft = { labels: bigint[]; seen: Set<bigint>; nonOwnerValue: bigint; counts: ScanCounts }

const byChainOrder = (a: RawDepositLog, b: RawDepositLog): number => {
	const [x, y] = [a.blockNumber ?? 0n, b.blockNumber ?? 0n]
	return x === y ? (a.logIndex ?? 0) - (b.logIndex ?? 0) : x < y ? -1 : 1
}

/** `logs` from `entrypoint`, of `asset` when given, in chain order, the first of each transaction alone. */
function onePerTransaction(logs: readonly RawDepositLog[], entrypoint: Address, asset: Address | undefined): DepositLog[] {
	const ours = (x: RawDepositLog) =>
		isAddressEqual(x.address, entrypoint) && (!asset || (x.args._asset !== undefined && isAddressEqual(x.args._asset, asset)))
	const txs = new Set<Hex>()
	const out: DepositLog[] = []
	for (const l of logs.filter(ours).sort(byChainOrder)) {
		if (l.transactionHash === null || txs.has(l.transactionHash)) continue
		txs.add(l.transactionHash)
		out.push({ ...l, transactionHash: l.transactionHash })
	}
	return out
}

/** Why a non-owner deposit of `value` is left out from its log alone; undefined when its receipt is worth reading. */
function bound(policy: Depositors["anyDepositor"], value: bigint, d: Draft): string | undefined {
	if (!policy) return "not an owner's"
	if (value > policy.maxValue) return `its value ${value} is above the ${policy.maxValue} a deposit may carry`
	if (d.counts.nonOwner >= policy.labelCap) return `the label cap ${policy.labelCap} is reached`
	if (d.nonOwnerValue + value > policy.valueCap) return `it would take the approved value past ${policy.valueCap}`
	return undefined
}

/** The label a deposit transaction approves, from its receipt; undefined, with a line logged, when it approves none. */
function receiptLabels(o: Pick<ScannerOptions, "client" | "labels" | "deployment" | "log">) {
	const { client, labels, log } = o
	const { aspRegistry, pool, entrypoint } = o.deployment
	return async (hash: Hex): Promise<bigint | undefined> => {
		const receipt = await client.getTransactionReceipt({ hash })
		const ours = parseEventLogs({ abi: [ENTRYPOINT_DEPOSITED], logs: receipt.logs }).filter((l) =>
			isAddressEqual(l.address, entrypoint),
		)
		const vault = parseEventLogs({ abi: [VAULT_DEPOSITED], logs: receipt.logs }).filter((l) => isAddressEqual(l.address, pool))
		const regs = parseEventLogs({ abi: [LABEL_REGISTERED], logs: receipt.logs }).filter((l) => isAddressEqual(l.address, aspRegistry))
		// One deposit per transaction pairs its ciphertext with its commitment unambiguously; seed sends one.
		const [reg] = regs
		const [deposit] = vault
		if (receipt.status !== "success" || ours.length !== 1 || vault.length !== 1 || regs.length !== 1 || !reg || !deposit) {
			log(`deposit ${hash} not approved: not one deposit with one label registration`)
			return undefined
		}
		try {
			return labels.labelOf(reg.args._ciphertext, deposit.args.outputCommitment)
		} catch (err) {
			log(`deposit ${hash} not approved: ${err instanceof Error ? err.message : String(err)}`)
			return undefined
		}
	}
}

/**
 * Reads the entrypoint's deposits in chain order and approves, per deposit, an owner's always and
 * another depositor's only under `anyDepositor` and within its bounds, which count approved and queued
 * labels alike. A non-owner deposit past a bound is left out from its log alone, with no receipt read.
 * @throws Error when `anyDepositor` is unset and `owners` is empty
 */
export function createDepositScanner(o: ScannerOptions): DepositScanner {
	const { client, log } = o
	const policy = o.anyDepositor
	if (!policy && o.owners.length === 0) throw new Error("the mock ASP needs at least one owner")
	const owners = [...o.owners]
	const { entrypoint, deployBlock } = o.deployment
	const labelIn = receiptLabels(o)
	let next = deployBlock
	let approved: readonly bigint[] = []
	let queued: readonly bigint[] = []
	const known = new Set<bigint>()
	let nonOwnerValue = 0n
	let counts: ScanCounts = { owner: 0, nonOwner: 0, skipped: 0 }
	let capLogged = false

	async function consider(l: DepositLog, d: Draft): Promise<void> {
		const { _depositor: depositor, _value: value } = l.args
		if (depositor === undefined || value === undefined) {
			d.counts.skipped++
			return
		}
		const owner = owners.some((w) => isAddressEqual(w, depositor))
		const why = owner ? undefined : bound(policy, value, d)
		if (why) log(`deposit ${l.transactionHash} not approved: ${why}`)
		const label = why ? undefined : await labelIn(l.transactionHash)
		if (label === undefined || known.has(label) || d.seen.has(label)) {
			d.counts.skipped++
			return
		}
		d.labels.push(label)
		d.seen.add(label)
		if (owner) d.counts.owner++
		else {
			d.counts.nonOwner++
			d.nonOwnerValue += value
		}
	}

	/** The chunk's deposits in chain order, one log per transaction; past the label cap, only the owners'. */
	async function read(fromBlock: bigint, toBlock: bigint): Promise<DepositLog[]> {
		const capped = policy !== undefined && counts.nonOwner >= policy.labelCap
		if (capped && !capLogged) {
			capLogged = true
			log(`label cap ${policy.labelCap} reached by block ${fromBlock - 1n}: only the owners' deposits are read from here on`)
		}
		if (capped && owners.length === 0) return []
		const args = !policy ? { _depositor: owners } : capped ? { _asset: policy.asset, _depositor: owners } : { _asset: policy.asset }
		const logs: RawDepositLog[] = await client.getLogs({ address: entrypoint, event: ENTRYPOINT_DEPOSITED, args, fromBlock, toBlock })
		return onePerTransaction(logs, entrypoint, policy?.asset)
	}

	return {
		async scan(head) {
			while (next <= head) {
				const toBlock = next + CHUNK - 1n < head ? next + CHUNK - 1n : head
				const d: Draft = { labels: [], seen: new Set(), nonOwnerValue, counts: { ...counts } }
				for (const l of await read(next, toBlock)) await consider(l, d)
				queued = [...queued, ...d.labels]
				for (const l of d.labels) known.add(l)
				nonOwnerValue = d.nonOwnerValue
				counts = d.counts
				next = toBlock + 1n
			}
		},
		approved: () => approved,
		queued: () => queued,
		commit() {
			approved = [...approved, ...queued]
			queued = []
		},
		counts: () => ({ ...counts }),
	}
}

/** Whether `err` says the sender cannot pay: viem's own error anywhere in the cause chain, or a node's message for it. */
function isUnpaid(err: unknown): boolean {
	let e = err
	for (let depth = 0; e instanceof Error && depth < 16; depth++) {
		if (e instanceof InsufficientFundsError || InsufficientFundsError.nodeMessage.test(e.message)) return true
		e = e.cause
	}
	return false
}

/** A root post sent: its hash, the root, and how many labels the set held. */
type Post = { hash: Hex; root: bigint; size: number }

export type ApproverOptions = ScannerOptions & {
	labels: Labels
	wallet: WalletClient<Transport, Chain, Account>
	/** Releases a stranded post's nonce on the wallet's send path for its repricing (`SendPath.reprice`). */
	reprice: (stranded: Hex) => void
	/** Default `performance.now`, which no clock step moves; the post window is measured on it. */
	now?: () => number
}

/**
 * The association set, a pure function of the chain and the depositor policy, in deposit order. Each
 * tick reads the deposits since the last one and, if any are new, posts the root over the whole set;
 * the set and root served change only once that post has a successful receipt, so the leaves served
 * always rebuild the registry's latest root. Under `anyDepositor`, a post attempt waits until
 * `postWindowMs` has passed since the last one, failed or not. A post whose receipt wait fails is
 * stranded: the next attempt first sends it again at its nonce, the same call strictly outbidding its
 * fees, rather than queueing a new post behind it.
 * @throws Error when `anyDepositor` is unset and `owners` is empty
 */
export function createApprover(o: ApproverOptions) {
	const { client, wallet, labels, log } = o
	const scanner = createDepositScanner(o)
	const { aspRegistry, deployBlock } = o.deployment
	const windowMs = o.anyDepositor?.postWindowMs ?? 0
	const now = o.now ?? (() => performance.now())
	let settled = deployBlock - 1n
	let leaves: readonly bigint[] = []
	let root = 0n
	let attempted: number | undefined
	/** The last post whose receipt wait failed, pending as far as this approver knows. */
	let stranded: Post | undefined

	const write = (p: Omit<Post, "hash">, at: Fees & { nonce?: number }) =>
		wallet
			.writeContract({ address: aspRegistry, abi: REGISTRY_ABI, functionName: "updateASPRoot", args: [p.root, CID], ...at })
			.catch((err: unknown) => {
				if (isUnpaid(err))
					log(`post_unpaid ${wallet.account.address}: the postman cannot pay for the root post over ${p.size} labels`)
				throw err
			})

	/**
	 * Waits for post `p`, which any hash in `same` makes; a failed wait leaves `p` stranded.
	 * @throws Error when the wait fails, another transaction took the nonce, or the post reverted
	 */
	async function landed(p: Post, same: readonly Hex[]): Promise<void> {
		const receipt = await client.waitForTransactionReceipt({ hash: p.hash, timeout: RECEIPT_TIMEOUT_MS }).catch((err: unknown) => {
			stranded = p
			throw err
		})
		stranded = undefined
		const by = receipt.transactionHash.toLowerCase()
		if (!same.some((h) => h.toLowerCase() === by)) throw new Error(`updateASPRoot ${p.hash} lost its nonce to ${by}`)
		if (receipt.status !== "success") throw new Error(`updateASPRoot ${by} reverted`)
	}

	/**
	 * Sends stranded post `s` again at its nonce, the same call strictly outbidding its fees, and resolves to
	 * the root it posted; to undefined, sending nothing, once it is mined or the read endpoint lost it.
	 * @throws FeeCapError when outbidding it needs a max fee above the operational cap
	 */
	async function reprice(s: Post): Promise<bigint | undefined> {
		const tx = await client.getTransaction({ hash: s.hash }).catch(() => undefined)
		if (!tx || tx.blockNumber !== null) {
			stranded = undefined
			return undefined
		}
		const was = {
			maxFeePerGas: tx.maxFeePerGas ?? tx.gasPrice ?? 0n,
			maxPriorityFeePerGas: tx.maxPriorityFeePerGas ?? tx.gasPrice ?? 0n,
		}
		const fees = outbid(was, await l1FeesPerGas(client, OPS_FEE_CAP_WEI), OPS_FEE_CAP_WEI)
		o.reprice(s.hash)
		const hash = await write(s, { ...fees, nonce: tx.nonce })
		await landed({ ...s, hash }, [hash, s.hash])
		log(`root ${s.root} posted in ${hash} over ${s.size} labels, in place of ${s.hash} at nonce ${tx.nonce}`)
		return s.root
	}

	async function send(want: bigint, size: number): Promise<void> {
		if (stranded && (await reprice(stranded)) === want) return
		const hash = await write({ root: want, size }, await l1FeesPerGas(client, OPS_FEE_CAP_WEI))
		await landed({ hash, root: want, size }, [hash])
		log(`root ${want} posted in ${hash} over ${size} labels`)
	}

	async function post(): Promise<void> {
		const set = [...scanner.approved(), ...scanner.queued()]
		const setLeaves = set.map(labels.leafOf)
		const want = await labels.rootOf(setLeaves)
		// An earlier post whose receipt wait timed out may have landed since: the registry takes duplicates, so re-read first.
		const latest = await client.readContract({ address: aspRegistry, abi: REGISTRY_ABI, functionName: "latestASPRoot" }).catch(() => 0n)
		if (latest !== want) {
			// Stamped at the write alone: hashing and the re-read spend nothing, and a no-op post leaves the window open.
			attempted = now()
			await send(want, set.length)
		}
		scanner.commit()
		leaves = setLeaves
		root = want
	}

	return {
		/** Reads deposits up to the current head, then posts the root if the set grew and the window allows. A failed tick is retried whole by the next. */
		async tick(): Promise<void> {
			const head = await client.getBlockNumber()
			await scanner.scan(head)
			if (scanner.queued().length > 0 && (attempted === undefined || now() - attempted >= windowMs)) await post()
			if (scanner.queued().length === 0) settled = head
		},
		approved: scanner.approved,
		/** The served leaves: Poseidon of each approved label, in the same order. */
		leaves: () => leaves,
		root: () => root,
		/** Through this block every approved deposit is in the posted set, not merely read. */
		scanned: () => settled,
	}
}

export type Approver = ReturnType<typeof createApprover>

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"])
/** The BN254 scalar field's order: every leaf is below it. */
const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n
const PREVIOUS_MAX_BYTES = 8 * 1024 * 1024
const PREVIOUS_TIMEOUT_MS = 30_000

async function bodyOf(res: Response, max: number): Promise<string> {
	if (!res.body) return ""
	const reader = res.body.getReader()
	const parts: Uint8Array[] = []
	let size = 0
	for (;;) {
		const { done, value } = await reader.read()
		if (done) return Buffer.concat(parts).toString("utf8")
		size += value.byteLength
		if (size > max) {
			await reader.cancel()
			throw new Error(`answered more than ${max} bytes`)
		}
		parts.push(value)
	}
}

/** `path` on the previous ASP, parsed as JSON and still untrusted. */
async function previousJson(base: URL, path: string): Promise<unknown> {
	const url = new URL(path, base)
	try {
		const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(PREVIOUS_TIMEOUT_MS) })
		if (res.status !== 200) throw new Error(`answered ${res.status}`)
		return JSON.parse(await bodyOf(res, PREVIOUS_MAX_BYTES))
	} catch (err) {
		throw new Error(`the previous ASP's ${url.pathname}: ${err instanceof Error ? err.message : String(err)}`)
	}
}

const prop = (json: unknown, key: string): unknown =>
	typeof json === "object" && json !== null && !Array.isArray(json) ? (json as Record<string, unknown>)[key] : undefined

function previousLeavesOf(json: unknown): bigint[] {
	const leaves = prop(json, "leaves")
	if (!Array.isArray(leaves)) throw new Error("the previous ASP's leaves are not a list")
	return leaves.map((l, i) => {
		if (typeof l !== "string" || !/^(0|[1-9][0-9]{0,76})$/.test(l) || BigInt(l) >= FIELD)
			throw new Error(`the previous ASP's leaf ${i} is not a field element in decimal`)
		return BigInt(l)
	})
}

export type PlanOptions = ScannerOptions & {
	labels: Labels
	/** The running ASP's base URL, on loopback. */
	previous: string
}

/**
 * Scans the chain to its head for the set an ASP with these options would post, posting nothing, and
 * checks it against the ASP running at `previous`: that ASP must serve this labels key, its leaves must
 * rebuild the registry's latest root, which binds them to the chain, and each must be in the new set.
 * @throws Error naming the first check that fails, or when `previous` is not an http(s) URL on loopback
 */
export async function planAssociationSet(o: PlanOptions): Promise<MockAspPlan> {
	const { client, labels } = o
	const base = URL.canParse(o.previous) ? new URL(o.previous) : undefined
	if (!base || !/^https?:$/.test(base.protocol) || !LOOPBACK.has(base.hostname))
		throw new Error(`the previous ASP must be an http(s) URL on loopback, not ${o.previous}`)
	const publicKey = prop(await previousJson(base, "/public-key"), "publicKey")
	if (typeof publicKey !== "string" || publicKey.toLowerCase() !== labels.publicKey.toLowerCase())
		throw new Error(`the previous ASP serves public key ${String(publicKey)}, not this postman key's ${labels.publicKey}`)
	const scanner = createDepositScanner(o)
	await scanner.scan(await client.getBlockNumber())
	const previous = previousLeavesOf(await previousJson(base, `/association-set/leaves?entrypoint=${o.deployment.entrypoint}`))
	const latest = await client.readContract({ address: o.deployment.aspRegistry, abi: REGISTRY_ABI, functionName: "latestASPRoot" })
	// The previous ASP may have read deposits past the first scan's head before it served those leaves.
	await scanner.scan(await client.getBlockNumber())
	const rebuilt = await labels.rootOf(previous)
	if (rebuilt !== latest)
		throw new Error(`the previous ASP's ${previous.length} leaves rebuild root ${rebuilt}, not the registry's latest ${latest}`)
	const candidate = scanner.queued().map(labels.leafOf)
	const have = new Set(candidate)
	const dropped = previous.filter((l) => !have.has(l))
	if (dropped.length > 0)
		throw new Error(
			`${dropped.length} of the previous ASP's ${previous.length} leaves would drop out, the first ${dropped[0]}: ` +
				"the new owners or bounds leave them out, or the chain no longer yields them, a reorg being the likely reason " +
				"(a dry run with the running settings that refuses too rules the settings out)",
		)
	const counts = scanner.counts()
	return {
		previousLeaves: previous.length,
		candidateLeaves: candidate.length,
		ownerLabels: counts.owner,
		nonOwnerLabels: counts.nonOwner,
		skipped: counts.skipped,
		root: await labels.rootOf(candidate),
		previousRoot: latest,
	}
}
