/**
 * The canary's run, on a generation whose exits the enclave co-signs: a fresh Aztec account bridges the owner's approved
 * note, deploys, claims it in a transaction carrying the enclave's S1, exits one base unit of its label to the owner in a
 * screened private exit over the bot's signed record, ragequits the rest to the owner, and settles both burns on
 * Ethereum with the enclave's co-signature. Every L2 transaction from the claim on carries the enclave's S1.
 *
 * Known limit: the account's secret lives only in this process and its tmpfs wallet store, never on disk, so a crash
 * after the bridge and before both burns strands what is still unburned.
 */
import { Fr } from "@aztec-labs/aztec.js/fields"
import { TxHash } from "@aztec-labs/stdlib/tx"
import { deriveNuloAccountKeys } from "@nulo-sh/wallet-crypto"
import { account, device } from "@pp/bridge-core/account"
import {
	BridgeClientError,
	type BridgeReceipt,
	type BridgeSession,
	openBridgeSession,
	PORTAL_FACTORY_ABI,
	prepareBridgeSpend,
} from "@pp/bridge-core"
import { bridgeKeysTypedData } from "@pp/bridge-spec"
import { secretDerivationTypedData } from "@pp/pool-client"
import { circuitsDir } from "@pp/pool-client/testing"
import { erc20Abi, type Hex, isAddressEqual } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { SnapshotError } from "@pp/label-paths"
import { activePath, type BlockRef } from "../checked-transfer"
import { report } from "../cli/common"
import { generateKey } from "../keyfile"
import { toStackManifest } from "../manifest"
import { remember } from "../redact"
import { CanaryError } from "../report"
import { tokenView } from "../token"
import { birthShortfall, liveBirthLogs, watchFields, watchLists } from "../watch"
import type { CanaryContext } from "./context"
import { errorName } from "../errors"
import { remainderProblem } from "./remainder"
import type { Holder } from "./l2"
import { capped, gateBridge, gateBurns } from "./deadline"
import { claimWithS1, ragequitWithS1, screenedExitWithS1 } from "./s1-steps"
import { burnTickets, epochThenSettle } from "./settle"

const CLAIMABLE_BUDGET_MS = 10 * 60_000
const FINALITY_BUDGET_MS = 40 * 60_000
const FINALITY_POLL_MS = 12_000

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * What step 1 reads before any key: the factory's entries, the bot's first post (`--post`), the public lists, the
 * circuit checkout and `--until`.
 */
type Keyless = Pick<CanaryContext, "d" | "l1" | "node" | "spendIo" | "until"> & { postHash: Hex }

/** The bot's first post, which must be checkpointed and successful, as the block that holds it. */
export async function resolvePost(c: Pick<Keyless, "node" | "postHash">): Promise<BlockRef> {
	const receipt = await c.node.getTxReceipt(TxHash.fromString(c.postHash))
	const block = receipt.blockNumber
	if (!["checkpointed", "proven", "finalized"].includes(receipt.status) || receipt.executionResult !== "success" || block === undefined)
		throw new CanaryError("FAILED", "POST_NOT_CHECKPOINTED", `--post ${c.postHash} is ${receipt.status}`)
	const data = await c.node.getBlockData(block)
	if (!data) throw new CanaryError("FAILED", "RPC_EVIDENCE_MISSING", `the node serves no block ${block} for --post`)
	// A block at the receipt's height that is not the receipt's own block means --post was reorged out.
	if (receipt.blockHash && data.blockHash.toString() !== receipt.blockHash.toString())
		throw new CanaryError("FAILED", "POST_REORGED", `--post ${c.postHash}'s block ${block} is no longer the one at that height`)
	return { block: Number(block), blockHash: data.blockHash.toString() as Hex }
}

/** The owner's bridge session, under the file's circuit bundle, from both sign-in signatures. Neither is ever printed. */
async function openSession(c: CanaryContext): Promise<BridgeSession> {
	const owner = privateKeyToAccount(c.ownerKey)
	const manifest = toStackManifest(c.d)
	// Each signature's r roots keys on its own, so each is redacted, in full and alone, as soon as it exists.
	const signature = await owner.signTypedData(secretDerivationTypedData(c.payee))
	remember([signature, signature.slice(0, 66)])
	const keys = bridgeKeysTypedData({ l1Address: c.payee, chainId: manifest.chainId, portal: c.d.bridge.portal })
	const bridgeSignature = await owner.signTypedData(keys)
	remember([bridgeSignature, bridgeSignature.slice(0, 66)])
	return openBridgeSession({
		manifest,
		l1Address: c.payee,
		signature,
		bridgeSignature,
		artifacts: { kind: "dir", path: c.circuits, bundle: c.d.bundle },
	})
}

/** The owner's first approved note of at least the bridge amount whose label is ACTIVE at a record of `--min-sequence` or later. */
async function approvedNote(c: CanaryContext, s: BridgeSession) {
	const { bridge } = c.d.expected.amounts
	for (const n of await s.pool.notes()) {
		if (n.status !== "approved" || n.value < bridge || !isAddressEqual(n.asset, c.d.pool.asset)) continue
		const active = await activePath(c.spendIo, n.label)
		if (active && active.record.sequence >= c.minSequence) return n
	}
	throw new CanaryError(
		"FAILED",
		"LABEL_NOT_ACTIVE",
		`no approved note of ${bridge} or more is ACTIVE at sequence ${c.minSequence} or later`,
	)
}

/**
 * Step 1's list watch at the tip's record: a leaf in both lists is reported; more births than shields and
 * request payments fails, and so does a history of either the node did not serve whole.
 */
async function watch(c: Keyless): Promise<void> {
	const tip = await c.spendIo.tip()
	if (!tip) throw new CanaryError("FAILED", "RPC_EVIDENCE_MISSING", "the node serves no tip")
	const record = await c.spendIo.record(tip.hash)
	const snapshot = await c.spendIo.snapshot(record.sequence)
	if (!snapshot) throw new CanaryError("FAILED", "BOT_SNAPSHOT", `the bot holds no snapshot for sequence ${record.sequence}`)
	const w = await watchLists(liveBirthLogs(c.node, c.d.bridge.token, tip), record, tip.number, snapshot).catch((e: unknown) => {
		throw e instanceof SnapshotError ? new CanaryError("FAILED", "BOT_SNAPSHOT", e.message) : e
	})
	report("lists", watchFields(record, w))
	const short = birthShortfall(record, w, tip.number)
	if (short) throw new CanaryError("FAILED", short.kind === "over" ? "BIRTHS_OVER_SOURCES" : "BIRTH_HISTORY_MISSING", short.message)
}

/**
 * Step 1's checks that need no key: entries open, the bot's post checkpointed, the list watch, the circuit checkout
 * the owner's session loads, and the bridge's gate, since the watch takes time; a deadline crossed after the
 * command's own check fails `DEADLINE`, as at the bridge step. `readKeys` runs only once all pass, so a run one of
 * them stops has read no key.
 */
export async function attachKeyless<K>(c: Keyless, readKeys: () => K): Promise<{ post: BlockRef; circuits: string; keys: K }> {
	const paused = await c.l1.readContract({ address: c.d.bridge.factory, abi: PORTAL_FACTORY_ABI, functionName: "entriesPaused" })
	if (paused) throw new CanaryError("FAILED", "ENTRIES_PAUSED", "entries are paused: `open` runs before the canary")
	const post = await resolvePost(c)
	await watch(c)
	const circuits = circuitsDir()
	gateBridge(c.until)
	return { post, circuits, keys: readKeys() }
}

/** The rest of step 1, after {@link attachKeyless}: the owner's session and its approved note. */
async function attach(c: CanaryContext) {
	const session = await openSession(c)
	const note = await approvedNote(c, session)
	report("attached", { postBlock: c.post.block, label: note.label, sequenceAtLeast: c.minSequence })
	return { session, note }
}

/**
 * Step 2. A fresh account whose secret comes from the OS's CSPRNG and lives only in this process and
 * its tmpfs wallet store: losing the process before the settle strands the bridged amount.
 */
async function freshHolder(c: CanaryContext): Promise<Holder> {
	const secret = generateKey("l2")
	remember([secret])
	const { signingKey, secretKey } = await deriveNuloAccountKeys(Fr.fromHexString(secret))
	remember([signingKey.toString(), secretKey.toString()])
	const d = await device({ aztecNode: c.d.network.aztecNode, bridge: c.d.bridge }, { proverEnabled: true, sandboxKeysOnly: false })
	try {
		const a = await account(d, secret)
		report("account", { address: a.address.toString() })
		return { device: d, account: a, token: tokenView(d.wallet, d.token, a.address) }
	} catch (e) {
		await d.stop()
		throw e
	}
}

/** Watches the bridge's L1 block until the `finalized` tag covers it, in the background; returns its stop. */
function trackFinality(c: CanaryContext, block: bigint, blockTime: bigint): () => void {
	const stop = new AbortController()
	void (async () => {
		const end = Date.now() + capped(c.until, FINALITY_BUDGET_MS)
		while (!stop.signal.aborted && Date.now() < end) {
			const finalized = await c.l1.getBlock({ blockTag: "finalized" })
			if (finalized.number >= block) return c.report.wait("bridgeFinality", Date.now() - Number(blockTime) * 1000)
			await sleep(FINALITY_POLL_MS)
		}
	})().catch((e: unknown) => c.log(`bridge finality not observed: ${errorName(e)}`))
	return () => stop.abort()
}

/**
 * The sender with `gateBridge` checked again at the deposit's own send, the bridge's only L1 send: the gate before the
 * bridge step ran ahead of the preflight and the proof, and of any proof the client makes again. Its refusal is kept,
 * since the client reports any error from a send as UNCERTAIN.
 */
function gatedSender(c: CanaryContext): { sender: CanaryContext["sender"]; refusal: () => unknown } {
	let refusal: unknown
	const writeContract = (async (a: never) => {
		try {
			gateBridge(c.until)
		} catch (e) {
			refusal = e
			throw e
		}
		return c.sender.writeContract(a)
	}) as CanaryContext["sender"]["writeContract"]
	return { sender: { ...c.sender, writeContract }, refusal: () => refusal }
}

/** Bridges `amounts.bridge` of the note to the holder from the sender, never the owner. */
async function bridge(c: CanaryContext, h: Holder, s: BridgeSession, note: { commitment: bigint }) {
	await c.client.preflight({ recipient: h.account.address, wallet: h.device.wallet })
	const spend = await prepareBridgeSpend(s, {
		note: note.commitment,
		amount: c.d.expected.amounts.bridge,
		portal: c.d.bridge.portal,
		recipient: h.account.address,
	})
	const gated = gatedSender(c)
	const receipt = await c.client.submit(spend, gated.sender, s).catch((e: unknown) => {
		if (gated.refusal()) throw gated.refusal()
		// An UNCERTAIN end that knows its hash names a transaction that may still land.
		if (e instanceof BridgeClientError && e.l1TxHash) {
			c.report.set("bridgeL1Tx", e.l1TxHash)
			c.report.flush()
		}
		throw e
	})
	// On file before any further read: a failure from here on strands the amount, and the hash names it.
	c.report.set("bridgeL1Tx", receipt.l1TxHash)
	c.report.flush()
	report("bridge-sent", { l1TxHash: receipt.l1TxHash, holder: h.account.address.toString() })
	const mined = await c.l1.waitForTransactionReceipt({ hash: receipt.l1TxHash })
	const { timestamp } = await c.l1.getBlock({ blockNumber: mined.blockNumber })
	c.report.set("bridgeL1Block", mined.blockNumber)
	report("bridged", { l1TxHash: receipt.l1TxHash, l1Block: mined.blockNumber, amount: receipt.amount })
	return { receipt, stopFinality: trackFinality(c, mined.blockNumber, timestamp) }
}

async function claimable(c: CanaryContext, r: BridgeReceipt): Promise<void> {
	const t0 = performance.now()
	await c.client.waitClaimable(r, { signal: AbortSignal.timeout(capped(c.until, CLAIMABLE_BUDGET_MS)) })
	c.report.wait("claimable", performance.now() - t0)
}

const total = (vs: readonly bigint[]) => vs.reduce((s, v) => s + v, 0n)

const ownerBalance = (c: CanaryContext) =>
	c.l1.readContract({ address: c.d.pool.asset, abi: erc20Abi, functionName: "balanceOf", args: [c.payee] })

/** The burns against the bridge, then the tickets, the epoch proof and the settles, then the owner's balance delta. */
export async function exitAll(c: CanaryContext, h: Holder, bridged: bigint): Promise<void> {
	const burned = total(c.burns.map((b) => b.amount ?? 0n))
	// Hardening: the holder is fresh and its two burns spend its one note to zero, so they carry exactly what was
	// bridged and nothing is public; anything else is value left behind. Checked before the settles, so it holds even
	// when a settle cannot run.
	const problem = remainderProblem({ bridged, burned, publicLeft: await h.token.publicBalance() })
	if (problem) throw new CanaryError("FAILED", problem.code, problem.detail)
	// Read before any ticket can be settled: none is until its epoch is proven.
	const before = await ownerBalance(c)
	// This run's own S1s came from the enclave behind --signer; `--settle` may meet an older run's from another.
	await epochThenSettle(c, await burnTickets(c), c.target.cosigner)
	const delta = (await ownerBalance(c)) - before
	c.report.set("balanceDelta", delta)
	if (delta !== burned) throw new CanaryError("FAILED", "BALANCE_DELTA", `the owner received ${delta}, the burns carried ${burned}`)
}

/** Every step but the report, which is the caller's on every outcome. */
export async function runCanary(c: CanaryContext): Promise<void> {
	const { session, note } = await c.report.step("attach", () => attach(c))
	const h = await c.report.step("account", () => freshHolder(c))
	let stopFinality = () => {}
	try {
		gateBridge(c.until)
		const bridged = await c.report.step("bridge", () => bridge(c, h, session, note))
		stopFinality = bridged.stopFinality
		await c.report.step("claimable", () => claimable(c, bridged.receipt))
		await c.report.step("deploy", () => h.account.deploy())
		const claimed = await c.report.step("claim", () => claimWithS1(c, h, session, bridged.receipt))
		if (claimed.note.value !== bridged.receipt.amount)
			throw new CanaryError(
				"FAILED",
				"CLAIM_OUTPUTS",
				`the claim lists ${claimed.note.value}, the bridge carried ${bridged.receipt.amount}`,
			)
		// Both burns are gated before the first, and the ragequit is not gated again: the change a screened exit leaves is
		// reachable only through this process, so refusing it strands the change, while a late ragequit is recorded first.
		gateBurns(c.until, 2)
		const change = await c.report.step("screenedExit", () => screenedExitWithS1(c, h, claimed))
		await c.report.step("ragequit", () => ragequitWithS1(c, h, change))
		await exitAll(c, h, bridged.receipt.amount)
	} finally {
		stopFinality()
		await h.device.stop()
	}
}
