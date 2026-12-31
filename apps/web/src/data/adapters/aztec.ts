/**
 * Aztec for a stack build, through the connected wallet and nothing else. A send goes out only through
 * the wallet of the connection it is bound to, right after its handoff check, and only when every call
 * in it is granted as a transaction. The app registers only the hub and the token, as the grant allows.
 */
import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { Contract, NO_WAIT } from "@aztec-labs/aztec.js/contracts"
import { SponsoredFeePaymentMethod } from "@aztec-labs/aztec.js/fee"
import { type AztecNode, waitForTx } from "@aztec-labs/aztec.js/node"
import { type ExecutionPayload, mergeExecutionPayloads, TxHash, type TxReceipt, TxReceiptSchema, TxStatus } from "@aztec-labs/aztec.js/tx"
import { getFeeJuiceBalance } from "@aztec-labs/aztec.js/utils"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { labelledTokenArtifact } from "@pp/bridge-core/artifacts"
import { hubTeeAt, hubTeeIs } from "@pp/bridge-core/hub-l2"
import { bridgeNode } from "@pp/bridge-core/node-transport"
import { NO_HUB_TEE } from "@pp/bridge-spec/aztec/hub-address"
import type { Hex } from "viem"
import { z } from "zod"
import type { AppContract } from "../capabilities"
import { SPONSORED_CALLS_PER_TX } from "../chunks"
import { BridgeFailure, isNotMember, isWalletRefusal, NothingSent } from "../errors"
import { nodeTimestamp } from "./clock"
import { BALANCES_PAGE, NOTES_PAGE, type PagesRead, readAllPages } from "../paging"
import { parseAztecAddress, parseBalanceRow, parseU128 } from "../parse"
import type { AztecPort, AztecReceipt, Deployment, LabelBalance, RevertView, Sent } from "../ports"
import { REGISTERED } from "../registered-artifacts"
import type { AztecAddress } from "../stack-types"
import type { HeldWallet } from "../wallet/connector"
import { type ScopeBucket, scopeKey } from "../wallet/grant"
import type { WalletKind } from "../wallet/types"

/** A claim on the local network lands in a proposed block within seconds; past this the outcome is unknown, not dropped. */
const SEND_TIMEOUT_S = 180

export interface AztecDeps {
	deployment: Pick<Deployment, AppContract | "chainId">
	node: Pick<
		AztecNode,
		"getContract" | "getTxReceipt" | "getTxByHash" | "getNodeInfo" | "getPublicLogsByTags" | "getPublicStorageAt" | "getChainTips"
	>
	/** The live connection's wallet, or `null`. */
	current(): HeldWallet | null
	/**
	 * The TEE pair the hub must hold, as hex: the token's discovery reads it from the hub, so it decides which protected
	 * outputs a wallet stores. `NO_HUB_TEE` for an unchecked hub; `"either"` on a build that sends nothing.
	 */
	hubTee: HubExpected
}

/** A hub's TEE registry and that registry's L2 recipient, as `NO_HUB_TEE` spells them. */
export type HubTee = { readonly teeRegistry: string; readonly teeL2Recipient: string }

/**
 * The hub a build takes: one holding this pair, or `"either"` kind on a build that sends nothing, which only shows what
 * its wallet's discovery keeps under that hub's rule.
 */
export type HubExpected = HubTee | "either"

/**
 * The deps over the target's node, each request ending at the bridge node's deadline; `current` is the page's connector's.
 * `hubTee` is as `AztecDeps.hubTee`, with `null` for an unchecked hub.
 */
export function aztecDeps(
	nodeUrl: string,
	deployment: AztecDeps["deployment"],
	current: AztecDeps["current"],
	hubTee: HubExpected | null,
): AztecDeps {
	return { deployment, node: bridgeNode(nodeUrl), current, hubTee: hubTee ?? NO_HUB_TEE }
}

export interface AztecSend {
	/** The connection the send is bound to: it goes out through that connection's wallet or not at all. */
	readonly epoch: number
	readonly from: AztecAddress
	/** Already paid by the SponsoredFPC. */
	readonly payload: ExecutionPayload
	/** The contracts the payload's calls run, which the wallet must have registered: its action's `registeredBy`. */
	readonly contracts: readonly AppContract[]
	/**
	 * A checked spend's: reads again what the payload proves against, beside the last reads before the
	 * handoff; when it throws, nothing is sent.
	 */
	unmoved?(): Promise<void>
	/** Runs right before the wallet is asked to send; when it throws, nothing is sent. */
	handoff(): void
	/** Runs once the wallet returns the hash, before the wait for a block. */
	sent?(): void
	/**
	 * The wallet call that sends, in place of `sendTx` of `payload`: a sealed spend's (`sendSealed`), whose payload the
	 * wallet completes. A `NothingSent` it throws passes through as it is.
	 */
	submit?(wallet: Wallet): Promise<TxHash>
	/**
	 * Past the handoff, the failure the error of a wallet of `kind` proves sent nothing, as the page names it; `undefined`
	 * when it proves no such thing. Only a failure the wallet hits before it broadcasts, in a shape measured on that kind
	 * of wallet, may be named.
	 */
	unsent?(err: unknown, kind: WalletKind): Promise<unknown>
}

const sdk = (a: AztecAddress) => SdkAddress.fromStringUnsafe(a)

/**
 * One transaction, paid by the SponsoredFPC at `fpc`, that runs every call of `parts` in order; each part is built
 * unpaid (`request()` with no fee). The entrypoint refuses a sixth call only inside the wallet's send, past the
 * handoff, where a refusal reads as a send that may have gone out, so the count is checked here.
 * @throws RangeError, before any wallet call, when the parts carry no call, more than `SPONSORED_CALLS_PER_TX`, a fee payer of
 *   their own, or a call to `fpc`
 */
export async function sponsoredBatch(fpc: AztecAddress, parts: readonly ExecutionPayload[]): Promise<ExecutionPayload> {
	const fee = await new SponsoredFeePaymentMethod(sdk(fpc)).getExecutionPayload()
	// Checked and merged with no await between, so the merge reads the calls that were counted.
	const calls = parts.flatMap((p) => p.calls)
	if (calls.length === 0 || calls.length > SPONSORED_CALLS_PER_TX)
		throw new RangeError(`a sponsored batch carries 1 to ${SPONSORED_CALLS_PER_TX} calls`)
	if (parts.some((p) => p.feePayer !== undefined) || calls.some((c) => parseAztecAddress(c.to) === fpc))
		throw new RangeError("a sponsored batch takes unpaid parts: the SponsoredFPC is called once, first")
	return mergeExecutionPayloads([fee, ...parts])
}

/** Whether `p` calls something, and every function it calls was granted under `bucket`. */
export function grantedPayload(held: HeldWallet, bucket: ScopeBucket, p: Pick<ExecutionPayload, "calls">): boolean {
	return (
		p.calls.length > 0 &&
		p.calls.every((c) => {
			const to = parseAztecAddress(c.to)
			return to !== null && held.grant.scopes.has(scopeKey(bucket, to, c.name))
		})
	)
}

/** The live connection's wallet when it is connection `epoch`'s. */
export function boundTo(d: Pick<AztecDeps, "current">, epoch: number): HeldWallet {
	const held = d.current()
	if (held === null || held.epoch !== epoch) throw new BridgeFailure("CONTEXT_CHANGED")
	return held
}

const registrations = new WeakMap<Wallet, Map<string, Promise<void>>>()

/**
 * Refuses a hub whose TEE pair is not `d.hubTee`. The token's discovery reads that pair from the hub: under a hub of the
 * other kind, a wallet either keeps protected outputs no S1 vouches for, which a build that seals S1s relies on it to
 * drop, or drops those of a build whose transactions publish no S1. A build that sends nothing takes either kind.
 * @throws BridgeFailure `DEPLOYMENT_MISMATCH`; a failed read as it is
 */
async function assertHubTee(d: AztecDeps): Promise<void> {
	if (d.hubTee === "either") return
	if (!hubTeeIs(await hubTeeAt(d.node, d.deployment.hub), d.hubTee)) throw new BridgeFailure("DEPLOYMENT_MISMATCH")
}

/** Registers `c`; the token only under a hub `assertHubTee` takes, read before the wallet learns the token. */
async function register(d: AztecDeps, held: HeldWallet, c: AppContract): Promise<void> {
	const address = d.deployment[c]
	const [instance] = await Promise.all([d.node.getContract(sdk(address)), c === "token" ? assertHubTee(d) : undefined])
	if (!instance || parseAztecAddress(instance.address) !== address) throw new BridgeFailure("DEPLOYMENT_MISMATCH")
	await held.wallet.registerContract(instance, REGISTERED[held.kind][c])
}

/** Teaches `held`'s wallet each of `which` once, and only a contract the grant lets the app register. */
export async function registerScoped(d: AztecDeps, held: HeldWallet, which: readonly AppContract[]): Promise<void> {
	const known = registrations.get(held.wallet) ?? new Map<string, Promise<void>>()
	registrations.set(held.wallet, known)
	for (const c of which) {
		const address = d.deployment[c]
		// Checked on every call: a cached registration says nothing of this connection's grant.
		if (!held.grant.contracts.includes(address)) throw new BridgeFailure("NOT_GRANTED")
		let done = known.get(address)
		if (done === undefined) {
			done = register(d, held, c)
			known.set(address, done)
			done.catch(() => known.delete(address))
		}
		await done
	}
}

/**
 * Waits for a proposed block. When the wait fails, one more read of the receipt still answers: included,
 * reverted or dropped. A timeout or a failed read keeps the hash the wallet returned as `unconfirmed`.
 */
async function settle(node: AztecDeps["node"], txHash: TxHash): Promise<Sent> {
	const hash = txHash.toString() as Hex
	const opts = { waitForStatus: TxStatus.PROPOSED, dontThrowOnRevert: true, timeout: SEND_TIMEOUT_S }
	try {
		const sent = outcome(hash, receiptOf(await waitForTx(node as AztecNode, txHash, opts), hash))
		if (sent?.status !== "success" && sent?.status !== "reverted") throw new BridgeFailure("RPC_INCONSISTENT")
		return sent
	} catch {
		const r = await node
			.getTxReceipt(txHash)
			.then((receipt) => receiptOf(receipt, hash))
			.catch(() => null)
		return (r && outcome(hash, r)) ?? { txHash: hash, status: "unconfirmed" }
	}
}

/** The send's outcome as receipt `r` reads it; `null` while the node lists it as pending. */
function outcome(txHash: Hex, r: AztecReceipt): Sent | null {
	if (r.status === "pending") return null
	if (r.status === "reverted") return { txHash, status: "reverted", block: r.block, blockHash: r.blockHash }
	return { txHash, status: r.status }
}

type Accounts = Awaited<ReturnType<Wallet["getAccounts"]>>
type Chain = Awaited<ReturnType<Wallet["getChainInfo"]>>

/** An entry the wallet lists, read as untrusted: anything that is no account names none. */
const listedAccount = (entry: unknown): AztecAddress | null =>
	parseAztecAddress(entry !== null && typeof entry === "object" ? (entry as { item?: unknown }).item : undefined)

/** Whether the wallet still lists `from`, and it and the node sit on the deployment's chain and the node's rollup. */
function assertWalletStill(
	accounts: Accounts,
	chain: Chain,
	node: { l1ChainId: number; rollupVersion: number },
	d: Pick<AztecDeps, "deployment">,
	from: AztecAddress,
) {
	if (!Array.isArray(accounts) || !accounts.some((a) => listedAccount(a) === from)) throw new BridgeFailure("RECIPIENT_NOT_IN_WALLET")
	if (!sameChain(chain, node, BigInt(d.deployment.chainId))) throw new BridgeFailure("CONTEXT_CHANGED")
}

/** Whether the wallet and the node sit on L1 chain `l1` and one rollup; a malformed answer names none. */
function sameChain(chain: Chain, node: { l1ChainId: number; rollupVersion: number }, l1: bigint): boolean {
	try {
		const rollup = BigInt(node.rollupVersion)
		return BigInt(node.l1ChainId) === l1 && chain.chainId.toBigInt() === l1 && chain.version.toBigInt() === rollup
	} catch {
		return false
	}
}

/** How long a send waits for its fee payer's balance before going on without it: the read holds the handoff no longer. */
export const SPONSOR_READ_MS = 5_000

/**
 * Whether the fee payer `payer`, the SponsoredFPC, reads empty. A send it cannot pay is refused inside the wallet,
 * past the handoff, where it reads as one that may have gone out. Only an empty read refuses: the fee limit the wallet
 * will declare is unknown here, and a failed read, or one later than `SPONSOR_READ_MS`, leaves the wallet's own checks
 * to decide.
 */
export async function feePayerEmpty(node: AztecDeps["node"], payer: SdkAddress): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined
	const late = new Promise<false>((resolve) => {
		timer = setTimeout(() => resolve(false), SPONSOR_READ_MS)
	})
	try {
		return await Promise.race([getFeeJuiceBalance(payer, node as AztecNode).then((b) => b === 0n), late])
	} catch {
		return false
	} finally {
		clearTimeout(timer)
	}
}

/** Whether the payload's fee payer reads empty (`feePayerEmpty`); a payload with none never does. */
const sponsorEmpty = (node: AztecDeps["node"], payload: ExecutionPayload): Promise<boolean> =>
	payload.feePayer === undefined ? Promise.resolve(false) : feePayerEmpty(node, payload.feePayer)

/**
 * One Aztec send. Every refusal is thrown before `handoff`, so the caller knows nothing was sent; past
 * it, only the wallet's no and a `NothingSent` are thrown. The grant is the connect's snapshot, and a
 * wallet can drop an account or move to another rollup over the same channel without disconnecting, so
 * its own answers are read again, its accounts last. The scopes it granted cannot be read back without
 * asking the user again; they stay the connect's.
 * @throws BridgeFailure `SPONSOR_EMPTY` before the handoff when the payload's fee payer reads empty
 * @throws `NothingSent` over `LIST_MOVED` past the handoff when the wallet's execution failed the label check
 *   in a shape measured on the held wallet's kind (`NOT_MEMBER_SHAPES`), over what `unsent` names, or as `submit`
 *   throws it; any other failure there is unconfirmed
 */
export async function sendThroughWallet(d: AztecDeps, s: AztecSend): Promise<Sent> {
	const first = boundTo(d, s.epoch)
	if (!first.grant.accounts.includes(s.from)) throw new BridgeFailure("RECIPIENT_NOT_IN_WALLET")
	if (!grantedPayload(first, "transaction", s.payload)) throw new BridgeFailure("NOT_GRANTED")
	// Awaited before the wallet's, the node's and a checked spend's reads, so its wait never ages them.
	const sponsor = sponsorEmpty(d.node, s.payload)
	await registerScoped(d, first, s.contracts)
	const empty = await sponsor
	const [chain, node] = await Promise.all([first.wallet.getChainInfo(), d.node.getNodeInfo(), s.unmoved?.()])
	const accounts = await first.wallet.getAccounts()
	// Nothing awaits between the last read, these checks, the handoff and the wallet call.
	assertWalletStill(accounts, chain, node, d, s.from)
	const held = boundTo(d, s.epoch)
	if (empty) throw new BridgeFailure("SPONSOR_EMPTY")
	s.handoff()
	let txHash: TxHash
	try {
		txHash = await walletSend(held.wallet, s)
	} catch (err) {
		// The wallet's no, and a checked spend's failed label check, sent nothing; any other failure past the
		// handoff may follow a broadcast. Only a checked spend reads its record again, and only it checks a label.
		if (err instanceof NothingSent || isWalletRefusal(err)) throw err
		// A classifier that fails proves nothing either way, so the send stays unconfirmed.
		const unsent = s.unsent ? await s.unsent(err, held.kind).catch(() => undefined) : undefined
		if (unsent !== undefined) throw new NothingSent(unsent)
		if (s.unmoved && isNotMember(err, held.kind)) throw new NothingSent(new BridgeFailure("LIST_MOVED"))
		return { status: "unconfirmed" }
	}
	s.sent?.()
	const expiry = readExpiry(d.node, txHash)
	const sent = await settle(d.node, txHash)
	const expiresAt = expiry()
	return expiresAt === undefined ? sent : { ...sent, expiresAt }
}

/** `s` as `wallet` sends it: through `s.submit`, else as `sendTx` of its payload. */
const walletSend = async (wallet: Wallet, s: AztecSend): Promise<TxHash> =>
	s.submit ? s.submit(wallet) : (await wallet.sendTx(s.payload, { from: sdk(s.from), wait: NO_WAIT })).txHash

/** Reads of the pool for a sent transaction's deadline, and the pause between them: the wallet's node may relay it late. */
const EXPIRY_READS = 5
const EXPIRY_PAUSE_MS = 2_000

/**
 * Reads `txHash`'s deadline from the node's pool, a few times while the pool does not list it yet, in the
 * background. The client rebuilds a transaction's hash from its data, which holds the deadline, so one found
 * under another hash is no answer. The returned call stops the reads and gives the deadline found by then.
 */
export function readExpiry(node: Pick<AztecNode, "getTxByHash">, txHash: TxHash, pauseMs = EXPIRY_PAUSE_MS): () => bigint | undefined {
	let found: bigint | undefined
	let stopped = false
	const read = async (): Promise<bigint | undefined> => {
		try {
			const tx = await node.getTxByHash(txHash, { includeProof: false })
			if (!tx || tx.txHash.toString().toLowerCase() !== txHash.toString().toLowerCase() || !(await tx.validateTxHash()))
				return undefined
			const at: unknown = tx.data.expirationTimestamp
			return typeof at === "bigint" ? at : undefined
		} catch {
			return undefined
		}
	}
	void (async () => {
		for (let k = 0; k < EXPIRY_READS && found === undefined && !stopped; k++) {
			if (k > 0) await new Promise((r) => setTimeout(r, pauseMs))
			const at = stopped ? undefined : await read()
			if (!stopped) found = at
		}
	})()
	return () => {
		stopped = true
		return found
	}
}

/** How the node reads `txHash` now. */
export async function readReceipt(node: Pick<AztecNode, "getTxReceipt">, txHash: Hex): Promise<AztecReceipt> {
	return receiptOf(await node.getTxReceipt(TxHash.fromString(txHash)), txHash)
}

/** `r` as the page reads it. A receipt for another hash is no answer. */
function receiptOf(r: TxReceipt, txHash: Hex): AztecReceipt {
	if (String(r.txHash).toLowerCase() !== txHash.toLowerCase()) throw new BridgeFailure("RPC_INCONSISTENT")
	return statusOf(r)
}

/** A receipt the node gave for the hash asked, as the page reads it. A mined one without a block is no answer. */
function statusOf(r: TxReceipt): AztecReceipt {
	if (r.isDropped()) return { status: "dropped" }
	if (!r.isMined()) return { status: "pending" }
	if (r.hasExecutionSucceeded()) return { status: "success" }
	const block = Number(r.blockNumber)
	if (!Number.isSafeInteger(block) || !r.blockHash) throw new BridgeFailure("RPC_INCONSISTENT")
	return { status: "reverted", block, blockHash: r.blockHash.toString() as Hex, final: r.status === TxStatus.FINALIZED }
}

const VIEW_TIMEOUT_MS = 10_000
const blockTimestamp = z.object({ header: z.object({ globalVariables: z.object({ timestamp: nodeTimestamp }) }) })
const blockByHash = blockTimestamp.extend({ blockHash: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/) })
const batchAnswer = z.array(z.object({ id: z.number(), result: z.unknown().optional(), error: z.unknown().optional() }))

/**
 * The calls of one {@link RevertView}, answered by `id`. The node runs a batch's calls together, so their order
 * here carries no guarantee.
 */
const viewCalls = (txHash: Hex, blockHash: Hex | undefined) =>
	[
		["node_getBlockData", ["checkpointed"]],
		["node_getL1Constants", []],
		...(blockHash === undefined ? [] : [["node_getBlockData", [blockHash]] as const]),
		["node_getTxReceipt", [txHash]],
	] as const

/**
 * `txHash`'s {@link RevertView} over plain JSON-RPC, as one batch request to `nodeUrl`. A block the server lacks
 * answers no result. The server finds a block by hash through its height, so one replaced in between comes back
 * under another hash and reads as lacking.
 * @throws on a failed request, an error or a missing answer for any call, or an answer that does not parse
 */
export async function readRevertView(
	nodeUrl: string,
	txHash: Hex,
	blockHash: Hex | undefined,
	fetchFn: typeof fetch = fetch,
): Promise<RevertView> {
	const calls = viewCalls(txHash, blockHash)
	const res = await fetchFn(nodeUrl, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(calls.map(([method, params], id) => ({ jsonrpc: "2.0", id, method, params }))),
		cache: "no-store",
		redirect: "error",
		signal: AbortSignal.timeout(VIEW_TIMEOUT_MS),
	})
	if (!res.ok) throw new BridgeFailure("RPC_FAILED")
	const answers = batchAnswer.parse(await res.json())
	const results = calls.map((_, id) => {
		const found = answers.filter((a) => a.id === id)
		if (found.length !== 1 || found[0]?.error !== undefined) throw new BridgeFailure("RPC_INCONSISTENT")
		return found[0]?.result ?? null
	})
	const [tip, constants, ...rest] = results
	const receipt = rest.at(-1)
	const block = blockHash === undefined ? null : rest[0]
	const slotSeconds = z.object({ slotDuration: z.number().int().positive() }).parse(constants).slotDuration
	return {
		checkpointed: BigInt(blockTimestamp.parse(tip).header.globalVariables.timestamp),
		slotSeconds,
		blockTime: block === null || blockHash === undefined ? null : timeIfHash(blockByHash.parse(block), blockHash),
		receipt: receiptOf(TxReceiptSchema.parse(receipt), txHash),
	}
}

const timeIfHash = (block: z.infer<typeof blockByHash>, blockHash: Hex): bigint | null =>
	BigInt(block.blockHash) === BigInt(blockHash) ? BigInt(block.header.globalVariables.timestamp) : null

/** A simulation's return value, whether aztec.js hands it back bare or under `result`. */
const resultOf = (v: unknown): unknown => (v && typeof v === "object" && "result" in v ? v.result : v)

/** A `BoundedVec` as aztec.js decodes it, cut to its length; a length that is no count reads as empty. */
export function entries(v: unknown): unknown[] {
	const page = resultOf(v) as { storage?: unknown; len?: unknown } | null
	if (!page || !Array.isArray(page.storage) || (typeof page.len !== "bigint" && typeof page.len !== "number")) return []
	const len = Number(page.len)
	return Number.isSafeInteger(len) && len >= 0 ? page.storage.slice(0, len) : []
}

const fields = (row: unknown): unknown[] => (row && typeof row === "object" ? Object.values(row) : [])

async function tokenAs(d: AztecDeps, owner: AztecAddress): Promise<Contract> {
	const held = d.current()
	if (held === null) throw new BridgeFailure("CONTEXT_CHANGED")
	if (!held.grant.accounts.includes(owner)) throw new BridgeFailure("RECIPIENT_NOT_IN_WALLET")
	await registerScoped(d, held, ["token"])
	return Contract.at(sdk(d.deployment.token), labelledTokenArtifact, held.wallet)
}

/**
 * Note values as the wallet lists them, read as untrusted: anything that is no u128 is dropped, and so
 * is a zero, which the token never writes and a ragequit cannot burn.
 */
export const noteValues = (values: readonly unknown[]): bigint[] => values.map(parseU128).filter((v): v is bigint => v !== null && v > 0n)

/** The token's views the page reads. */
export type AztecViews = Pick<AztecPort, "balancesByLabel" | "notesByLabel" | "publicNotesByLabel" | "publicNoteValues" | "publicBalance">

/** The token's views over the live connection. */
export function stackAztec(d: AztecDeps): AztecViews {
	/** `view`'s `(label, balance)` rows for `owner`, read to `read`'s bound. */
	const labels = async (owner: AztecAddress, view: "private_balances_by_label" | "public_note_balances_by_label", read?: PagesRead) => {
		const token = await tokenAs(d, owner)
		const from = sdk(owner)
		const page = async (start: number) => entries(await token.methods[view](from, start).simulate({ from }))
		const { items, complete } = await readAllPages(page, BALANCES_PAGE, read)
		return { rows: items.map((r) => parseBalanceRow(fields(r))).filter((b): b is LabelBalance => b !== null), complete }
	}
	/** `view`'s values of `owner`'s `label` notes. */
	const values = async (owner: AztecAddress, label: bigint, view: "private_notes_by_label" | "public_notes_by_label") => {
		const token = await tokenAs(d, owner)
		const from = sdk(owner)
		const page = async (start: number) => entries(await token.methods[view](from, label, start).simulate({ from }))
		// Notes come largest first and a spend takes at most the first few, so a cut list loses none it uses.
		return noteValues((await readAllPages(page, NOTES_PAGE)).items)
	}
	return {
		balancesByLabel: (owner, read) => labels(owner, "private_balances_by_label", read),
		notesByLabel: (owner, label) => values(owner, label, "private_notes_by_label"),
		publicNotesByLabel: (owner, read) => labels(owner, "public_note_balances_by_label", read),
		publicNoteValues: (owner, label) => values(owner, label, "public_notes_by_label"),
		async publicBalance(owner) {
			const token = await tokenAs(d, owner)
			const from = sdk(owner)
			const balance = parseU128(resultOf(await token.methods.balance_of_public(from).simulate({ from })))
			if (balance === null) throw new BridgeFailure("RPC_INCONSISTENT")
			return balance
		},
	}
}
