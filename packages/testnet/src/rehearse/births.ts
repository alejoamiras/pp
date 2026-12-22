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

/**
 * Throws unless the tip counts both shields and the payment, the block before the second shield only the
 * first shield, and three declared births are covered while a fourth is named short. Returns that message.
 */
export function birthChecks(tip: BirthCounts, before: BirthCounts, tipBlock: number): string {
	expectCounts("at the tip", tip, 2n, 1n)
	expectCounts("before the second shield", before, 1n, 0n)
	const covered = shortfall(3n, tip, tipBlock)
	if (covered) throw new Error(`three births read as short: ${covered.message}`)
	const short = shortfall(4n, tip, tipBlock)
	if (short?.kind !== "over") throw new Error("four births declared over three landed read as covered")
	return short.message
}

type Node = Awaited<ReturnType<typeof connectL2>>["node"]

/** Both counts from block 1 through `n`, each page anchored at `n`. */
async function countedAt(node: Node, token: string, n: number): Promise<BirthCounts> {
	const data = await node.getBlockData(BlockNumber(n))
	if (!data) throw new Error(`the node serves no block ${n}`)
	const io = liveBirthLogs(node, token, { number: n, hash: data.blockHash.toString() })
	const [shields, payments] = await Promise.all([countLogs(io.shields, n), countLogs(io.payments, n)])
	return { shields, payments }
}

function minedIn(what: string, r: TxReceipt): number {
	if (r.executionResult !== TxExecutionResult.SUCCESS || r.blockNumber === undefined)
		throw new Error(`${what}: ${r.executionResult ?? r.status}`)
	return Number(r.blockNumber)
}

/** Mint, unshield, two shields, one request opened and paid, then `birthChecks` at the tip; returns its summary. */
export async function birthsRehearsal(nodeUrl: string): Promise<string> {
	const base = await connectL2(nodeUrl)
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
	minedIn("request payment", (await payRequest(h, base.node, request, 1n)).receipt)
	const tip = await base.node.getBlockNumber()
	const at = (n: number) => countedAt(base.node, token.toString(), n)
	const short = birthChecks(await at(tip), await at(second - 1), tip)
	return `2 shields and 1 payment through block ${tip}, 1 shield through ${second - 1}; ${short}`
}
