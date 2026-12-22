/**
 * Births on a registry and stub token of the run's own, with no bridge and no bot, read back through the
 * readers `verify-deployment --opened --bot` and the canary use. The registry's admin posts a one-label pool
 * itself and is the birth intake.
 */
import { TxExecutionResult, type TxReceipt } from "@aztec-labs/aztec.js/tx"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import { connectL2, settled } from "@pp/bridge-core/sandbox"
import type { RootRecord } from "@pp/label-paths"
import {
	attach,
	balance,
	deployRegistry,
	deployStage,
	openRequest,
	payRequest,
	publicBalance,
	seeded,
	sendOpts,
	shield,
	tree,
} from "@pp/labelled-token/testing"
import { birthBound, birthHeadroom, birthShortfall, countLogs, type LogCount, liveBirthLogs } from "../watch"

const LABEL = 0x1abe1n
const POOL = tree([LABEL])
/** Two shields and one payment, a unit each. */
const FUNDED = 3n

export type BirthCounts = { shields: LogCount; payments: LogCount }

const shown = (c: LogCount) => (c.kind === "counted" ? String(c.count) : `indeterminate: ${c.reason}`)

function expectCounts(where: string, c: BirthCounts, shields: bigint, payments: bigint): void {
	const { shields: s, payments: p } = c
	if (s.kind === "counted" && p.kind === "counted" && s.count === shields && p.count === payments) return
	throw new Error(`${where}: ${shown(s)} shields and ${shown(p)} payments, not ${shields} and ${payments}`)
}

/** `birthShortfall` on `c` for a record declaring `birthSize` births, the only field it reads. */
function shortfall(birthSize: bigint, c: BirthCounts, block: number) {
	const record: RootRecord = {
		...{ sequence: 1n, poolRoot: 0n, birthRoot: 0n, l1Block: 1n, rootTime: 0n, root: 0n, priorRoot: 0n, poolSize: 1n },
		birthSize,
	}
	const w = { overlap: [], ...c, birthBound: birthBound(record, c.shields, c.payments), headroom: birthHeadroom(record) }
	return birthShortfall(record, w, block)
}

/** The reads `birthsRehearsal` makes, each of both histories from block 1 through its block. */
export type BirthReads = Record<
	"firstShield" | "beforeSecond" | "beforePayment" | "payment" | "tip" | "otherContract" | "wrongHash",
	BirthCounts
>

/**
 * Throws unless each read counts exactly the births through its block: the bounds inclusive at the first
 * shield's and the payment's own blocks and exclusive before the second shield and the payment, none for another
 * contract, and neither history from a read anchored at a hash the node never had. Three declared births must
 * be covered and a fourth named short, whose message it returns.
 */
export function birthChecks(r: BirthReads, tipBlock: number): string {
	expectCounts("at the first shield's block", r.firstShield, 1n, 0n)
	expectCounts("before the second shield", r.beforeSecond, 1n, 0n)
	expectCounts("before the payment", r.beforePayment, 2n, 0n)
	expectCounts("at the payment's block", r.payment, 2n, 1n)
	expectCounts("at the tip", r.tip, 2n, 1n)
	expectCounts("on another contract", r.otherContract, 0n, 0n)
	for (const [k, c] of Object.entries(r.wrongHash))
		if (c.kind === "counted") throw new Error(`anchored at a hash the node never had: ${k} counted ${c.count}`)
	const covered = shortfall(3n, r.tip, tipBlock)
	if (covered) throw new Error(`three births read as short: ${covered.message}`)
	const short = shortfall(4n, r.tip, tipBlock)
	if (short?.kind !== "over") throw new Error("four births declared over three landed read as covered")
	return short.message
}

type Node = Awaited<ReturnType<typeof connectL2>>["node"]

/** Both counts of `contract`'s logs from block 1 through `n`, each page anchored at `n` under `hash`, its own by default. */
async function countedAt(node: Node, contract: string, n: number, hash?: string): Promise<BirthCounts> {
	const data = await node.getBlockData(BlockNumber(n))
	if (!data) throw new Error(`the node serves no block ${n}`)
	const io = liveBirthLogs(node, contract, { number: n, hash: hash ?? data.blockHash.toString() })
	const [shields, payments] = await Promise.all([countLogs(io.shields, n), countLogs(io.payments, n)])
	return { shields, payments }
}

/** A field-sized hash no block has, as a reorg leaves the hash a record was read at. */
const NEVER_A_BLOCK = `0x${"0a".repeat(32)}`

function minedIn(what: string, r: TxReceipt): number {
	if (r.executionResult !== TxExecutionResult.SUCCESS || r.blockNumber === undefined)
		throw new Error(`${what}: ${r.executionResult ?? r.status}`)
	return Number(r.blockNumber)
}

/** Mint, unshield, two shields, one request opened and paid, then `birthChecks` over their blocks; returns its summary. */
export async function birthsRehearsal(nodeUrl: string): Promise<string> {
	const base = await connectL2(nodeUrl)
	try {
		return await births(base)
	} finally {
		await (base.wallet as unknown as { stop(): Promise<void> }).stop()
	}
}

async function births(base: Awaited<ReturnType<typeof connectL2>>): Promise<string> {
	const admin = { wallet: base.wallet, from: base.relayer, fee: base.fee }
	const registry = await deployRegistry(admin, base.node)
	const deployed = await deployStage(admin, registry.address)
	const h = { ...admin, ...(await attach(admin, deployed)) }
	const token = deployed.token.address
	await seeded(h.stub.methods.mint(token, h.from, FUNDED, LABEL), token).send(sendOpts(h) as never)
	await settled(
		() => balance(h.token, h.from),
		(v) => v === FUNDED,
		"the minted note",
	)
	await registry.post(POOL.root, 0n)
	await seeded(h.token.methods.unshield(FUNDED, LABEL, POOL.path(LABEL, 0n)), token).send(sendOpts(h) as never)
	await settled(
		() => publicBalance(h.token, h.from),
		(v) => v === FUNDED,
		"the public balance",
	)
	const first = minedIn("first shield", (await shield(h, base.node, 1n)).receipt)
	const second = minedIn("second shield", (await shield(h, base.node, 1n)).receipt)
	if (second <= first) throw new Error(`both shields landed in block ${first}`)
	const { request } = await openRequest(h, base.node)
	const paid = minedIn("request payment", (await payRequest(h, base.node, request, 1n)).receipt)
	const tip = await base.node.getBlockNumber()
	const at = (n: number, contract = token.toString(), hash?: string) => countedAt(base.node, contract, n, hash)
	const reads: BirthReads = {
		firstShield: await at(first),
		beforeSecond: await at(second - 1),
		beforePayment: await at(paid - 1),
		payment: await at(paid),
		tip: await at(tip),
		otherContract: await at(tip, registry.address.toString()),
		wrongHash: await at(tip, token.toString(), NEVER_A_BLOCK),
	}
	const short = birthChecks(reads, tip)
	return `shields at ${first} and ${second}, payment at ${paid}, read through ${tip}; ${short}`
}
