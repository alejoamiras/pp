// Runs on Node too (`test:node`): V8 caps a call's arguments near 125,000, Bun's engine near a million, so a
// listing that spreads the hub's history into one call fails here on Node first.
import { DomainSeparator } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EventSelector } from "@aztec-labs/stdlib/abi"
import { computeLogTag } from "@aztec-labs/stdlib/hash"
import { Tag } from "@aztec-labs/stdlib/logs"
import { TxHash } from "@aztec-labs/stdlib/tx"
import { getAddress, toHex } from "viem"
import { describe, expect, it } from "vitest"
import { DEPLOYMENT } from "../test/client-fakes"
import { type ExitContext, exitTicketEvents } from "./exits-chain"

const TOKEN = toHex(7n, { size: 32 })
const PAYEE = getAddress("0x00000000000000000000000000000000000000a1")
const OTHER = getAddress("0x00000000000000000000000000000000000000b2")
/** Past V8's argument cap, with room: a spread of this many events throws there. */
const HISTORY = 200_000
const PER_BLOCK = 1_000
const PAGE = 1_000
const TIP = 1_000
const TIP_HASH = toHex(0x7en, { size: 32 })

type Log = { tag: Tag; logData: Fr[]; blockNumber: number; txIndexWithinBlock: number; logIndexWithinTx: number }
type Position = Pick<Log, "blockNumber" | "txIndexWithinBlock" | "logIndexWithinTx">

/** `HISTORY` public exits to another payee, one transaction each, then one to `PAYEE`; no ragequit. */
async function history(): Promise<{ c: ExitContext; pages: () => number }> {
	const tag = new Tag(
		await computeLogTag(
			(await EventSelector.fromSignature("PublicExitTicket((Field),(Field),u128)")).toField(),
			DomainSeparator.EVENT_LOG_TAG,
		),
	)
	const at = (i: number): Position => ({
		blockNumber: 1 + Math.floor(i / PER_BLOCK),
		txIndexWithinBlock: i % PER_BLOCK,
		logIndexWithinTx: 0,
	})
	const data = (payee: string) => [new Fr(0n), new Fr(BigInt(TOKEN)), new Fr(BigInt(payee)), new Fr(1n)]
	const logs: Log[] = []
	for (let i = 0; i <= HISTORY; i++) logs.push({ tag, logData: data(i === HISTORY ? PAYEE : OTHER), ...at(i) })
	const index = (p: Position) => (p.blockNumber - 1) * PER_BLOCK + p.txIndexWithinBlock
	let pages = 0
	const node = {
		getChainTips: async () => ({
			proposed: { number: TIP, hash: TIP_HASH },
			finalized: { block: { number: 0, hash: "" }, checkpoint: { number: 0, hash: "" } },
		}),
		getPublicLogsByTags: async (q: { tags: (Tag | { tag: Tag; afterLog: Position })[] }) => {
			pages++
			const t = q.tags[0]!
			const [asked, from] = "afterLog" in t ? [t.tag, index(t.afterLog) + 1] : [t, 0]
			if (!asked.equals(tag)) return [[]]
			return [
				logs.slice(from, from + PAGE).map((l) => ({
					...l,
					blockHash: toHex(l.blockNumber, { size: 32 }),
					txHash: TxHash.fromString(toHex(index(l) + 1, { size: 32 })),
				})),
			]
		},
	}
	const c = { deployment: { ...DEPLOYMENT, token: TOKEN }, node } as unknown as ExitContext
	return { c, pages: () => pages }
}

describe("a long ticket history", () => {
	it("lists the one ticket of a payee behind a history of others, past every page that keeps nothing", async () => {
		const { c, pages } = await history()
		const { events } = await exitTicketEvents(c, { payee: PAYEE })
		expect(events.map((e) => [e.body.payee, e.block])).toEqual([[PAYEE, 1 + HISTORY / PER_BLOCK]])
		// Every page of public exits, its empty last one, and the ragequits' one empty page.
		expect(pages()).toBe(HISTORY / PAGE + 1 + 1 + 1)
	}, 120_000)
})
