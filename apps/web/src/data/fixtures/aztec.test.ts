import { describe, expect, test, vi } from "vitest"
import type { AztecAddress } from "../stack-types"
import { approveBirths, resetAllowList } from "./allow-list"
import { fixtureAztec, fixtureReceipts } from "./aztec"
import { ACCOUNTS, LABELS } from "./seed"
import { createWorld } from "./world"

describe("the fixture Aztec port", () => {
	test.each(["transferPrivate", "unshield", "exitPrivate"] as const)(
		"%s refuses before the handoff what one transaction cannot spend, as the stack port does",
		async (op) => {
			const w = createWorld({ chainId: 31337, storage: null })
			const aztec = fixtureAztec(w)
			const owner = ACCOUNTS.aztec
			const total = (await aztec.notesByLabel(owner, LABELS.active)).reduce((a, b) => a + b, 0n)
			const handoff = vi.fn()
			const a = { to: owner, payee: ACCOUNTS.sender, amount: total + 1n, label: LABELS.active }
			await expect(aztec[op](owner, a, { epoch: 0, handoff, live: () => true })).rejects.toMatchObject({ code: "OVER_NOTE_CAP" })
			expect(handoff).not.toHaveBeenCalled()
		},
	)

	test("the public withdraw refuses before the handoff what the public balance no longer covers, as the stack port does", async () => {
		const aztec = fixtureAztec(createWorld({ chainId: 31337, storage: null }))
		const owner = ACCOUNTS.aztec
		const handoff = vi.fn()
		const amount = (await aztec.publicBalance(owner)) + 1n
		await expect(aztec.exitPublic(owner, { payee: ACCOUNTS.sender, amount }, { epoch: 0, handoff })).rejects.toMatchObject({
			code: "OVER_PUBLIC_BALANCE",
		})
		expect(handoff).not.toHaveBeenCalled()
	})

	test.each(["transferPrivate", "unshield", "exitPrivate"] as const)(
		"%s refuses before the handoff a label the latest list leaves out, and a cleared list, as the stack port does",
		async (op) => {
			const w = createWorld({ chainId: 31337, storage: null })
			const aztec = fixtureAztec(w)
			const owner = ACCOUNTS.aztec
			const handoff = vi.fn()
			const at = (label: bigint) => ({ to: owner, payee: ACCOUNTS.sender, amount: 1n, label })
			await expect(aztec[op](owner, at(LABELS.revoked), { epoch: 0, handoff, live: () => true })).rejects.toMatchObject({
				code: "LABEL_ABSENT",
			})
			resetAllowList(w)
			await expect(aztec[op](owner, at(LABELS.active), { epoch: 0, handoff, live: () => true })).rejects.toMatchObject({
				code: "LIST_STALE",
			})
			expect(handoff).not.toHaveBeenCalled()
		},
	)

	test("a batch refuses before the handoff a label the list leaves out, a part its notes cannot pay, and a recipient off the curve", async () => {
		const w = createWorld({ chainId: 31337, storage: null })
		const aztec = fixtureAztec(w)
		const handoff = vi.fn()
		const part = (label: bigint, amount = 1n) => ({ label, amount })
		const batch = (to: AztecAddress, sends: ReturnType<typeof part>[]) =>
			aztec.transferBatch(ACCOUNTS.aztec, { to, sends }, { epoch: 0, handoff, live: () => true })
		await expect(batch(ACCOUNTS.aztec2, [part(LABELS.active), part(LABELS.revoked)])).rejects.toMatchObject({ code: "LABEL_ABSENT" })
		await expect(batch(ACCOUNTS.aztec2, [part(LABELS.active, 41_000_000n)])).rejects.toMatchObject({ code: "OVER_NOTE_CAP" })
		await expect(batch(`0x${"0".repeat(63)}3` as AztecAddress, [part(LABELS.active)])).rejects.toMatchObject({
			code: "RECIPIENT_INVALID",
		})
		expect(handoff).not.toHaveBeenCalled()
	})

	test("a batch refuses before the handoff parts past the nullifier rule, and a part its notes cannot pay before that", async () => {
		const w = createWorld({ chainId: 31337, storage: null })
		const aztec = fixtureAztec(w)
		const labels = [0x3a1n, 0x3a2n, 0x3a3n, 0x3a4n, 0x3a5n, 0x3a6n, 0x3a7n]
		w.update((s) => {
			for (const label of labels) {
				for (let i = 0; i < 8; i++) s.aztecNotes.push({ owner: ACCOUNTS.aztec, label, value: 10n })
				s.allowList.pool.push(label)
			}
		})
		const handoff = vi.fn()
		const batch = (sends: { label: bigint; amount: bigint }[]) =>
			aztec.transferBatch(ACCOUNTS.aztec, { to: ACCOUNTS.aztec2, sends }, { epoch: 0, handoff, live: () => true })
		// A 75 spends 8 notes and a 65 spends 7, each returning change: six 75s count 63, five and a 65 count 62.
		const changed = (n: number) => labels.slice(0, n).map((label) => ({ label, amount: 75n }))
		await expect(batch(changed(6))).rejects.toMatchObject({ code: "OVER_TX_LIMIT" })
		// Six count 63 on their own; a seventh part its notes cannot pay is refused first.
		await expect(batch([...changed(6), { label: 0x3a7n, amount: 81n }])).rejects.toMatchObject({ code: "OVER_NOTE_CAP" })
		expect(handoff).not.toHaveBeenCalled()
		await expect(batch([...changed(5), { label: 0x3a6n, amount: 65n }])).resolves.toMatchObject({ status: "success" })
	})

	test("a reverted send's receipt is marked final only once the world's finalized tip reaches its block, as the node marks it; its view carries the block's timestamp, and a dropped send reads dropped", async () => {
		const w = createWorld({ chainId: 31337, storage: null })
		approveBirths(w)
		const owner = ACCOUNTS.aztec
		w.update((s) => void s.faults.fail.push({ op: "unshield", code: "REVERTED" }, { op: "unshield", code: "DROPPED" }))
		const a = { to: owner, payee: owner, amount: 1n, label: LABELS.active }
		w.update((s) => {
			s.l1Block += 6 * 3
		})
		const sent = await fixtureAztec(w).unshield(owner, a, { epoch: 0, handoff: () => {} })
		if (sent.status !== "reverted" || !sent.blockHash) throw new Error(`expected a revert with its block, got ${sent.status}`)
		expect(sent.block).toBe(3)
		const receipts = fixtureReceipts(w)
		const receipt = () => receipts.aztec(sent.txHash)
		const after = async (aztecBlocks: number) => {
			w.update((s) => {
				s.l1Block += 6 * aztecBlocks
			})
			return receipt()
		}
		const reverted = { status: "reverted", block: 3, blockHash: sent.blockHash }
		await expect(receipt()).resolves.toEqual({ ...reverted, final: false })
		// The world finalizes a block two Aztec blocks after it lands.
		await expect(after(1)).resolves.toEqual({ ...reverted, final: false })
		await expect(after(1)).resolves.toEqual({ ...reverted, final: true })
		await expect(receipts.aztecRevertView(sent.txHash, sent.blockHash)).resolves.toEqual({
			receipt: { ...reverted, final: true },
			blockTime: w.aztecTimeAt(3),
			checkpointed: w.aztecTime(),
			slotSeconds: 72,
		})
		const above = `0x${(6).toString(16).padStart(64, "0")}` as const
		await expect(receipts.aztecRevertView(sent.txHash, above), "a block above the tip").resolves.toMatchObject({ blockTime: null })
		const dropped = await fixtureAztec(w).unshield(owner, a, { epoch: 0, handoff: () => {} })
		await expect(receipts.aztec(dropped.txHash ?? "0x")).resolves.toEqual({ status: "dropped" })
	})

	test("a batch pays every label's part in one transaction, and a fault or a revert at inclusion leaves every label as it was", async () => {
		const w = createWorld({ chainId: 31337, storage: null })
		const second = 0x5ecdn
		w.update((s) => {
			s.aztecNotes.push({ owner: ACCOUNTS.aztec, label: second, value: 12_500_000n })
			s.allowList.pool.push(second)
		})
		const aztec = fixtureAztec(w)
		const [from, to] = [ACCOUNTS.aztec, ACCOUNTS.aztec2]
		const sends = [
			{ label: LABELS.active, amount: 30_000_000n },
			{ label: second, amount: 2_000_000n },
		]
		const before = structuredClone(w.s.aztecNotes)
		w.update((s) => void s.faults.fail.push({ op: "transferPrivate", code: "REVERTED" }))
		await expect(aztec.transferBatch(from, { to, sends }, { epoch: 0, handoff: () => {}, live: () => true })).resolves.toMatchObject({
			status: "reverted",
		})
		// The later label leaves the list after the handoff, before the wallet proves: its check fails, so no part applies.
		const revoke = () =>
			w.update((s) => {
				s.allowList.pool = s.allowList.pool.filter((l) => l !== second)
			})
		await expect(aztec.transferBatch(from, { to, sends }, { epoch: 0, handoff: revoke, live: () => true })).resolves.toMatchObject({
			status: "reverted",
		})
		expect(w.s.aztecNotes).toEqual(before)
		w.update((s) => void s.allowList.pool.push(second))
		await expect(aztec.transferBatch(from, { to, sends }, { epoch: 0, handoff: () => {}, live: () => true })).resolves.toMatchObject({
			status: "success",
		})
		const held = (owner: typeof from) => w.s.aztecNotes.filter((n) => n.owner === owner).map((n) => [n.label, n.value])
		expect(held(to)).toEqual([
			[LABELS.active, 30_000_000n],
			[second, 2_000_000n],
		])
		expect(held(from)).toEqual([
			[LABELS.revoked, 6_000_000n],
			[LABELS.active, 10_000_000n],
			[second, 10_500_000n],
		])
	})
})

describe("the fixture's public notes", () => {
	const hooks = (handoff = vi.fn()) => ({ epoch: 0, handoff, live: () => true })

	test("a shield and a payment land among the recipient's public notes, never its private labels, and the bot still admits their labels", async () => {
		const w = createWorld({ chainId: 31337, storage: null })
		const aztec = fixtureAztec(w)
		const [me, other] = [ACCOUNTS.aztec, ACCOUNTS.aztec2]
		const privateBefore = await aztec.balancesByLabel(other)
		await aztec.shield(me, { to: other, amount: 4_000_000n }, hooks())
		await aztec.openRequest(other, hooks())
		const request = w.s.requests?.[0]
		if (!request?.ephX) throw new Error("the opening kept no code")
		const code = { commitment: request.commitment, key: request.key, ephX: request.ephX }
		await aztec.payRequest(me, { code, amount: 3_000_000n }, hooks())
		const born = await aztec.publicNotesByLabel(other)
		expect(born.rows.map((r) => r.balance).sort()).toEqual([3_000_000n, 4_000_000n])
		expect(born.rows.map((r) => r.label)).toContain(request.label)
		expect(await aztec.balancesByLabel(other)).toEqual(privateBefore)
		expect(w.s.allowList.pendingBirths).toEqual(expect.arrayContaining(born.rows.map((r) => r.label)))
	})

	test("no private spend can take a public note, even once the list admits its label", async () => {
		const w = createWorld({ chainId: 31337, storage: null })
		approveBirths(w)
		const aztec = fixtureAztec(w)
		const owner = ACCOUNTS.aztec
		const handoff = vi.fn()
		const at = { to: ACCOUNTS.aztec2, payee: ACCOUNTS.sender, amount: 1n, label: LABELS.shielded }
		for (const op of ["transferPrivate", "unshield", "exitPrivate"] as const)
			await expect(aztec[op](owner, at, hooks(handoff)), op).rejects.toMatchObject({ code: "OVER_NOTE_CAP" })
		await expect(aztec.ragequit(owner, at, { ...hooks(handoff), live: () => true })).rejects.toMatchObject({ code: "NO_EXACT_CHUNKS" })
		expect(handoff).not.toHaveBeenCalled()
		expect(await aztec.publicNoteValues(owner, LABELS.shielded)).toEqual([12_500_000n])
	})

	test("their unshield moves the amount to the public balance and keeps the change under the label; a zero or uncovered amount sends nothing", async () => {
		const w = createWorld({ chainId: 31337, storage: null })
		const aztec = fixtureAztec(w)
		const owner = ACCOUNTS.aztec
		const handoff = vi.fn()
		const unshield = (amount: bigint) => aztec.unshieldPublicNotes(owner, { amount, label: LABELS.shielded }, hooks(handoff))
		await expect(unshield(0n)).rejects.toMatchObject({ code: "AMOUNT_INVALID" })
		await expect(unshield(12_500_001n)).rejects.toMatchObject({ code: "OVER_NOTE_CAP" })
		expect([handoff.mock.calls.length, w.s.sent.aztec]).toEqual([0, 0])
		const pub = await aztec.publicBalance(owner)
		await expect(unshield(10_000_000n)).resolves.toMatchObject({ status: "success" })
		expect(await aztec.publicNoteValues(owner, LABELS.shielded)).toEqual([2_500_000n])
		expect(await aztec.publicBalance(owner)).toBe(pub + 10_000_000n)
		w.update((s) => void s.faults.fail.push({ op: "unshieldPublicNotes", code: "REVERTED" }))
		await expect(unshield(2_500_000n)).resolves.toMatchObject({ status: "reverted" })
		expect(await aztec.publicNoteValues(owner, LABELS.shielded)).toEqual([2_500_000n])
		await expect(unshield(2_500_000n)).resolves.toMatchObject({ status: "success" })
		expect((await aztec.publicNotesByLabel(owner)).rows).toEqual([])
	})
})
