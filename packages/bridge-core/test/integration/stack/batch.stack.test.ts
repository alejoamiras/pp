import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { mergeExecutionPayloads } from "@aztec-labs/stdlib/tx"
import { decodeFunctionData, type Hex, isAddressEqual, keccak256, parseTransaction } from "viem"
import { describe, expect, it } from "vitest"
import { MULTICALL3, MULTICALL3_ABI } from "../../../src/client/multicall"
import { sponsored } from "../../../src/client/payload"
import { MAX_BATCH } from "../../../src/client/select"
import type { BatchItem } from "../../../src/client/submit-batch"
import type { BridgeReceipt } from "../../../src/client/types"
import { withOneOutputSeed } from "../../../src/output-seed"
import { labelBalance, sender } from "./support/actors"
import { submitKit } from "./support/submit-kit"

// Every case makes its own pool user: the shared seeded notes are pinned by other specs.
const k = submitKit("batch")
const { m, chain } = k

type Case = Awaited<ReturnType<typeof k.bridgeCase>>

const show = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? `${x}n` : x))

function receiptsOf(items: readonly BatchItem[]): BridgeReceipt[] {
	return items.map((i) => {
		if (i.outcome !== "bridged") throw new Error(`not bridged: ${show(i)}`)
		return i.receipt
	})
}

/**
 * Claims `receipts` to the case's fresh account in one sponsored transaction, which also deploys it and carries one
 * output seed for all the claims, and checks each label's balance.
 */
async function claimTogether(t: Case, receipts: readonly BridgeReceipt[], labels: readonly bigint[]): Promise<void> {
	for (const r of receipts) await t.client.waitClaimable(r)
	const parts = await Promise.all(receipts.map((r) => t.client.claimCall(t.session, r)))
	const one = withOneOutputSeed(mergeExecutionPayloads(parts), AztecAddress.fromStringUnsafe(m.bridge.token))
	await t.holder.deployWith(await sponsored(one))
	for (const [i, r] of receipts.entries()) expect(await labelBalance(k.dev(), t.recipient, labels[i] as bigint)).toBe(r.amount)
}

/** The one raw transaction the case's sender sent, read as a Multicall3 batch with no value. */
function sentBatch(t: Case, index = 0) {
	const raw = t.wire.sends[index] as Hex
	const tx = parseTransaction(raw)
	expect(tx.to && isAddressEqual(tx.to, MULTICALL3)).toBe(true)
	expect(tx.value ?? 0n).toBe(0n)
	return { hash: keccak256(raw), calls: decodeFunctionData({ abi: MULTICALL3_ABI, data: tx.data as Hex }).args[0] }
}

describe("submitBatch", () => {
	it("M1 two notes bridge in one Ethereum transaction and are claimed in one Aztec transaction", async () => {
		const t = await k.bridgeCase("M1", [100n, 100n])
		const spends = [await t.prepare(0, 100n), await t.prepare(1, 40n)]
		const receipts = receiptsOf(await t.client.submitBatch(spends, t.l1, t.session))
		expect(t.wire.sends).toHaveLength(1)
		const { hash, calls } = sentBatch(t)
		expect(calls.map((c) => c.allowFailure)).toEqual([false, false])
		expect(receipts.map((r) => [r.l1TxHash, r.nullifier, r.amount])).toEqual(spends.map((s) => [hash, s.nullifier, s.amount]))
		await claimTogether(
			t,
			receipts,
			t.o.notes.map((n) => n.label),
		)
		t.done()
	})

	it("M2 the cap: MAX_BATCH notes bridge in one Ethereum transaction and are claimed in one Aztec transaction", async () => {
		const t = await k.bridgeCase("M2", Array<bigint>(MAX_BATCH).fill(100n))
		const spends = []
		for (let i = 0; i < MAX_BATCH; i++) spends.push(await t.prepare(i, 100n - BigInt(i) * 10n))
		const receipts = receiptsOf(await t.client.submitBatch(spends, t.l1, t.session))
		expect(t.wire.sends).toHaveLength(1)
		expect(receipts.map((r) => r.l1TxHash)).toEqual(spends.map(() => sentBatch(t).hash))
		await claimTogether(
			t,
			receipts,
			t.o.notes.map((n) => n.label),
		)
		t.done()
	})

	it("M3 a copy of the second call lands before the batch is mined: the batch reverts, that note is the copier's bridge, the other two resend", async () => {
		const t = await k.bridgeCase("M3", [100n, 100n, 100n])
		const spends = [await t.prepare(0, 50n), await t.prepare(1, 60n), await t.prepare(2, 70n)]
		const copier = await sender(m)
		let copy: Hex | undefined
		t.wire.hooks.beforeSend = async (raw) => {
			t.wire.hooks.beforeSend = undefined
			const [calls] = decodeFunctionData({ abi: MULTICALL3_ABI, data: parseTransaction(raw).data as Hex }).args
			const callData = calls[1]?.callData as Hex
			copy = await copier.sendTransaction({ to: m.bridge.portal, data: callData, account: copier.account!, chain: copier.chain })
			expect((await chain.waitForTransactionReceipt({ hash: copy })).status).toBe("success")
		}
		const items = await t.client.submitBatch(spends, t.l1, t.session)
		const own = sentBatch(t).hash
		expect((await chain.getTransactionReceipt({ hash: own })).status).toBe("reverted")
		// Replayed at the parent block, which holds the copy, only the copied call fails: the other two carry no cause of their own.
		const open = { outcome: "open", code: "REVERTED", l1TxHash: own, stale: null }
		expect(items).toEqual([
			{ nullifier: spends[0]?.nullifier, ...open },
			{ nullifier: spends[1]?.nullifier, outcome: "bridged", receipt: expect.objectContaining({ l1TxHash: copy, amount: 60n }) },
			{ nullifier: spends[2]?.nullifier, ...open },
		])

		await t.client.preflight({ recipient: t.recipient, wallet: k.dev().wallet })
		const resent = receiptsOf(await t.client.submitBatch([spends[0]!, spends[2]!], t.l1, t.session))
		expect(t.wire.sends).toHaveLength(2)
		expect(resent.map((r) => r.l1TxHash)).toEqual([sentBatch(t, 1).hash, sentBatch(t, 1).hash])
		await claimTogether(t, resent, [t.o.notes[0]!.label, t.o.notes[2]!.label])
		t.done()
	})

	it("M4 the ASP root moves after both proofs: one round re-proves both, and the batch lands in one send", async () => {
		const t = await k.bridgeCase("M4", [100n, 100n])
		const spends = [await t.prepare(0, 30n), await t.prepare(1, 40n)]
		await k.moveAspRoot()
		const reproved: string[] = []
		const items = await t.client.submitBatch(spends, t.l1, t.session, { onReprove: (c) => reproved.push(c) })
		expect(reproved).toEqual(["ASP_ROOT_STALE", "ASP_ROOT_STALE"])
		expect(t.wire.sends).toHaveLength(1)
		expect(receiptsOf(items).map((r) => [r.l1TxHash, r.amount])).toEqual([
			[sentBatch(t).hash, 30n],
			[sentBatch(t).hash, 40n],
		])
		t.done()
	})
})
