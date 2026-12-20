/**
 * The canary's run: a fresh Aztec account bridges the owner's approved note, deploys and claims in one
 * sponsored transaction, makes a checked private spend of its pool label, shields and pays a request it opened, unshields
 * both public notes back once the bot approves their labels, exits one base unit from its public balance and one from
 * its pool label, ragequits the rest to the owner and settles every burn on Ethereum. The shield's and the request's
 * value stays in its public balance.
 */
import { Fr } from "@aztec-labs/aztec.js/fields"
import { TxHash } from "@aztec-labs/stdlib/tx"
import { deriveNuloAccountKeys } from "@nulo-sh/wallet-crypto"
import { account, device, type ProvenTx } from "@pp/bridge-core/account"
import {
	BridgeClientError,
	type BridgeReceipt,
	type BridgeSession,
	openBridgeSession,
	PORTAL_FACTORY_ABI,
	prepareBridgeSpend,
} from "@pp/bridge-core"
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
import { EXIT_AMOUNT, REQUEST_AMOUNT, shieldOf } from "./amounts"
import { remainderProblem } from "./remainder"
import type { Burn } from "./exits"
import { type Holder, landed, proveAndLand, sendProven, spendLabel, until, waitApproved } from "./l2"
import { payOwnRequest } from "./request"
import { burnTickets, epochThenSettle } from "./settle"
import { countedByLabel, sweepLabels } from "./sweep"

const CLAIMABLE_BUDGET_MS = 10 * 60_000
const FINALITY_BUDGET_MS = 40 * 60_000
const FINALITY_POLL_MS = 12_000

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** The bot's first post, which must be checkpointed and successful, as the block that holds it. */
export async function resolvePost(c: Pick<CanaryContext, "node" | "postHash">): Promise<BlockRef> {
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

/** The owner's bridge session, under the file's circuit bundle. The signature is never printed. */
async function openSession(c: CanaryContext): Promise<BridgeSession> {
	const signature = await privateKeyToAccount(c.ownerKey).signTypedData(secretDerivationTypedData(c.payee))
	remember([signature])
	return openBridgeSession({
		manifest: toStackManifest(c.d),
		l1Address: c.payee,
		signature,
		artifacts: { kind: "dir", path: circuitsDir(), bundle: c.d.bundle },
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
async function watch(c: CanaryContext): Promise<void> {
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

/** Step 1. Every attach check already ran in the guards; entries must be open and the bot's post checkpointed. */
async function attach(c: CanaryContext) {
	const paused = await c.l1.readContract({ address: c.d.bridge.factory, abi: PORTAL_FACTORY_ABI, functionName: "entriesPaused" })
	if (paused) throw new CanaryError("FAILED", "ENTRIES_PAUSED", "entries are paused: `open` runs before the canary")
	const post = await resolvePost(c)
	await watch(c)
	const session = await openSession(c)
	const note = await approvedNote(c, session)
	report("attached", { postBlock: post.block, label: note.label, sequenceAtLeast: c.minSequence })
	return { post, session, note }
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
		const end = Date.now() + FINALITY_BUDGET_MS
		while (!stop.signal.aborted && Date.now() < end) {
			const finalized = await c.l1.getBlock({ blockTag: "finalized" })
			if (finalized.number >= block) return c.report.wait("bridgeFinality", Date.now() - Number(blockTime) * 1000)
			await sleep(FINALITY_POLL_MS)
		}
	})().catch((e: unknown) => c.log(`bridge finality not observed: ${errorName(e)}`))
	return () => stop.abort()
}

/** Step 3. Bridges `amounts.bridge` of the note to the holder from the sender, never the owner. */
async function bridge(c: CanaryContext, h: Holder, s: BridgeSession, note: { commitment: bigint }) {
	await c.client.preflight({ recipient: h.account.address, wallet: h.device.wallet })
	const spend = await prepareBridgeSpend(s, {
		note: note.commitment,
		amount: c.d.expected.amounts.bridge,
		portal: c.d.bridge.portal,
		recipient: h.account.address,
	})
	const receipt = await c.client.submit(spend, c.sender, s).catch((e: unknown) => {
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

/** Step 4. */
async function claimable(c: CanaryContext, r: BridgeReceipt): Promise<void> {
	const t0 = performance.now()
	await c.client.waitClaimable(r, { signal: AbortSignal.timeout(CLAIMABLE_BUDGET_MS) })
	c.report.wait("claimable", performance.now() - t0)
}

/**
 * Refuses, before the send, a claim whose own fee limit the SponsoredFPC does not hold: the node would not admit it.
 * @throws BridgeClientError `SPONSOR_SHORT`
 */
const sponsorHolds = (c: CanaryContext, proven: ProvenTx) => c.client.checkSponsor(proven.tx.getGasSettings().getFeeLimit().toBigInt())

/**
 * The fallback once the one transaction failed definitively: the deploy, then the claim from the deployed account.
 * The deploy goes out through the wallet, which proves and sends in one call, so only the claim is checked first.
 * The claim is a new draft, with a new output seed: the joint transaction's notes may already have been seen.
 */
async function claimApart(c: CanaryContext, h: Holder, s: BridgeSession, r: BridgeReceipt) {
	await h.account.deploy()
	const payload = await c.client.claimPayload(s, r)
	const t0 = performance.now()
	const proven = await h.account.prove(payload)
	const provingMs = performance.now() - t0
	await sponsorHolds(c, proven)
	landed(await sendProven(c, "claim", proven, provingMs), "claim")
}

/**
 * Step 5. Deploy and claim in one sponsored transaction. Only a failure of its proof or a checkpointed
 * revert splits it; any other open outcome sends nothing more.
 * @throws CanaryError `I10_UNRESOLVED`; BridgeClientError `SPONSOR_SHORT` before a claim's send, or
 *   `RPC_FAILED` when the sponsor's balance cannot be read: either ends the run with the deposit unclaimed
 */
export async function deployAndClaim(c: CanaryContext, h: Holder, s: BridgeSession, r: BridgeReceipt): Promise<void> {
	const payload = await c.client.claimPayload(s, r)
	const t0 = performance.now()
	let proven: ProvenTx
	try {
		proven = await h.account.proveDeployAndClaim(payload)
	} catch (e) {
		c.report.set("oneTx", false)
		c.report.set("oneTxError", `PROVE_${errorName(e)}`)
		c.log(`deploy and claim failed before its broadcast (${errorName(e)}); deploying, then claiming`)
		return claimApart(c, h, s, r)
	}
	const provingMs = performance.now() - t0
	await sponsorHolds(c, proven)
	const out = await sendProven(c, "deployClaim", proven, provingMs)
	c.report.set("oneTx", out.status === "checkpointed")
	if (out.status === "checkpointed") return
	if (out.status === "unresolved") {
		c.report.set("oneTxError", `UNRESOLVED_${out.reason.toUpperCase()}`)
		throw new CanaryError(
			"I10_UNRESOLVED",
			"I10_UNRESOLVED",
			`deploy and claim in L2 tx ${out.txHash} is ${out.reason}; nothing else is sent`,
		)
	}
	c.report.set("oneTxError", "REVERTED")
	c.log(`deploy and claim reverted in L2 tx ${out.txHash}; deploying, then claiming`)
	await claimApart(c, h, s, r)
}

/**
 * Step 7's birth: the one label of the holder's public notes, once its wallet has found the shielded note. The account
 * is fresh, so nothing else can have reached it.
 */
async function bornLabel(h: Holder): Promise<bigint> {
	const isBorn = (r: { label: bigint; balance: bigint }) => r.balance > 0n
	const rows = await until(
		() => h.token.publicNotes(),
		(rs) => rs.some(isBorn),
		"NOTES_NOT_SYNCED",
		"the shielded note never showed in the wallet",
	)
	const born = [...new Set(rows.filter(isBorn).map((r) => r.label))]
	if (born.length !== 1) throw new CanaryError("FAILED", "BIRTH_LABELS", `the account holds ${born.length} birth labels`)
	return born[0] as bigint
}

/**
 * Steps 6 and 7: a checked self-transfer of the pool label; then unshield, shield, the birth root and the birth's
 * public note unshielded back, and the request the holder opens, pays itself and unshields back. The unshield leaves
 * `REQUEST_AMOUNT` public for the payment and `EXIT_AMOUNT` for step 8.
 */
async function checkedSpends(c: CanaryContext, h: Holder, poolLabel: bigint, post: BlockRef): Promise<void> {
	const self = h.account.address
	await c.report.step("selfTransfer", () =>
		spendLabel(c, h, "selfTransfer", { label: poolLabel, post }, (path) => h.token.transfer(self, 1n, poolLabel, path)),
	)
	const amount = shieldOf(c.d.expected.amounts)
	await c.report.step("shield", async () => {
		await spendLabel(c, h, "unshield", { label: poolLabel, post }, (path) =>
			h.token.unshield(amount + REQUEST_AMOUNT + EXIT_AMOUNT, poolLabel, path),
		)
		await proveAndLand(c, h, "shield", await h.token.shield(self, amount))
		const born = await bornLabel(h)
		await waitApproved(c, born, "birthRoot", "birth")
		await proveAndLand(c, h, "birthUnshield", await h.token.unshieldPublicNotes(amount, born))
	})
	await c.report.step("request", () => payOwnRequest(c, h))
}

const total = (vs: readonly bigint[]) => vs.reduce((s, v) => s + v, 0n)

/** Enters `proven` as a burn in the context and the report; its hash is on file before its broadcast. */
function recordBurn(c: CanaryContext, proven: ProvenTx, burn: Omit<Burn, "txHash" | "block">): Burn {
	const b: Burn = { txHash: proven.txHash.toString() as Hex, ...burn }
	c.burns.push(b)
	c.report.push("burns", { txHash: b.txHash, amount: burn.amount })
	return b
}

const blockOf = (out: { receipt: { blockNumber?: unknown } }) =>
	out.receipt.blockNumber === undefined ? undefined : Number(out.receipt.blockNumber)

/** Step 8: the hub's public exit of the `EXIT_AMOUNT` the unshield left public. */
async function exitPublic(c: CanaryContext, h: Holder): Promise<void> {
	const t0 = performance.now()
	const proven = await h.account.prove(await c.client.exitPublicPayload({ payee: c.payee, amount: EXIT_AMOUNT }))
	const burn = recordBurn(c, proven, { kind: "public", amount: EXIT_AMOUNT })
	const out = await sendProven(c, "exitPublic", proven, performance.now() - t0)
	landed(out, "exitPublic")
	burn.block = blockOf(out)
}

/** Step 9: the hub's private exit of `EXIT_AMOUNT` of the pool label, a checked spend like step 6. */
async function exitPrivate(c: CanaryContext, h: Holder, poolLabel: bigint, post: BlockRef): Promise<void> {
	const sent: { burn?: Burn } = {}
	const out = await spendLabel(
		c,
		h,
		"exitPrivate",
		{ label: poolLabel, post },
		(path) => c.client.exitPrivatePayload({ payee: c.payee, amount: EXIT_AMOUNT, label: poolLabel, path }),
		(proven) => {
			sent.burn = recordBurn(c, proven, { kind: "public", amount: EXIT_AMOUNT })
		},
	)
	if (sent.burn) sent.burn.block = blockOf(out)
}

/** Ragequits exactly `amount` of `label`'s notes; the burn's hash enters the report before its broadcast. */
async function burnOnce(c: CanaryContext, h: Holder, label: bigint, amount: bigint): Promise<void> {
	const t0 = performance.now()
	const proven = await h.account.prove(await c.client.ragequitPayload({ payee: c.payee, amount, label }))
	const burn = recordBurn(c, proven, { kind: "ragequit", amount, label })
	const out = await sendProven(c, "burn", proven, performance.now() - t0)
	landed(out, "burn")
	burn.block = blockOf(out)
}

/**
 * The shield's and the request's value, back in the holder's public balance, where it stays: no policy co-signs
 * `exit_public` on this generation, so public value has no exit to L1 (item 8 revisits it).
 */
const keptPublic = (c: CanaryContext) => shieldOf(c.d.expected.amounts) + REQUEST_AMOUNT

/**
 * Step 10: once the wallet shows every note (its transfers to itself keep the bridged total, less what
 * the exits burned and what stays public), the whole private balance to the owner, label by label.
 */
async function ragequitAll(c: CanaryContext, h: Holder, bridged: bigint): Promise<void> {
	const left = bridged - total(c.burns.map((b) => b.amount ?? 0n)) - keptPublic(c)
	const rows = await until(
		() => h.token.labels(),
		(rs) => total(rs.map((r) => r.balance)) === left,
		"NOTES_NOT_SYNCED",
		`the wallet never showed the ${left} left of the bridged ${bridged} in its notes`,
	)
	const io = { values: (label: bigint) => h.token.values(label), burn: (label: bigint, amount: bigint) => burnOnce(c, h, label, amount) }
	await sweepLabels(io, countedByLabel(rows))
}

const ownerBalance = (c: CanaryContext) =>
	c.l1.readContract({ address: c.d.pool.asset, abi: erc20Abi, functionName: "balanceOf", args: [c.payee] })

/** The burns and the public remainder against the bridge, then steps 11 and 12, then the owner's balance delta against what the burns carried. */
async function exitAll(c: CanaryContext, h: Holder, bridged: bigint): Promise<void> {
	const burned = total(c.burns.map((b) => b.amount ?? 0n))
	// Hardening: the holder is fresh and the sweep burns every label the wallet counted to zero, so the burns and
	// the public remainder carry exactly what was bridged; anything less is a note left behind. Checked before the
	// settles, so it holds even when a settle cannot run.
	const problem = remainderProblem({ bridged, burned, publicLeft: await h.token.publicBalance(), publicExpected: keptPublic(c) })
	if (problem) throw new CanaryError("FAILED", problem.code, problem.detail)
	// Read before any ticket can be settled: none is until its epoch is proven.
	const before = await ownerBalance(c)
	await epochThenSettle(c, await burnTickets(c))
	const delta = (await ownerBalance(c)) - before
	c.report.set("balanceDelta", delta)
	if (delta !== burned) throw new CanaryError("FAILED", "BALANCE_DELTA", `the owner received ${delta}, the burns carried ${burned}`)
}

/** Steps 1 to 12; step 13, the report, is the caller's on every outcome. */
export async function runCanary(c: CanaryContext): Promise<void> {
	const { post, session, note } = await c.report.step("attach", () => attach(c))
	const h = await c.report.step("account", () => freshHolder(c))
	let stopFinality = () => {}
	try {
		const bridged = await c.report.step("bridge", () => bridge(c, h, session, note))
		stopFinality = bridged.stopFinality
		await c.report.step("claimable", () => claimable(c, bridged.receipt))
		await c.report.step("deployClaim", () => deployAndClaim(c, h, session, bridged.receipt))
		await checkedSpends(c, h, note.label, post)
		await c.report.step("exitPublic", () => exitPublic(c, h))
		await c.report.step("exitPrivate", () => exitPrivate(c, h, note.label, post))
		await c.report.step("ragequit", () => ragequitAll(c, h, bridged.receipt.amount))
		await exitAll(c, h, bridged.receipt.amount)
	} finally {
		stopFinality()
		await h.device.stop()
	}
}
