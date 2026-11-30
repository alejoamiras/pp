import { describe, expect, test, vi } from "vitest"
import type { AztecAddress } from "../stack-types"
import { approveBirths } from "./allow-list"
import { fixtureAztec } from "./aztec"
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
			const a = { to: owner, payee: ACCOUNTS.sender, amount: total + 1n, label: LABELS.active, origin: 0 as const }
			await expect(aztec[op](owner, a, { epoch: 0, handoff })).rejects.toMatchObject({ code: "OVER_NOTE_CAP" })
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
		"%s refuses before the handoff a label the latest list leaves out, and a stale list, as the stack port does",
		async (op) => {
			const w = createWorld({ chainId: 31337, storage: null })
			const aztec = fixtureAztec(w)
			const owner = ACCOUNTS.aztec
			const handoff = vi.fn()
			const at = (label: bigint) => ({ to: owner, payee: ACCOUNTS.sender, amount: 1n, label, origin: 0 as const })
			await expect(aztec[op](owner, at(LABELS.revoked), { epoch: 0, handoff })).rejects.toMatchObject({ code: "LABEL_ABSENT" })
			w.update((s) => {
				s.l1Block += 1_000_000
			})
			await expect(aztec[op](owner, at(LABELS.active), { epoch: 0, handoff })).rejects.toMatchObject({ code: "LIST_STALE" })
			expect(handoff).not.toHaveBeenCalled()
		},
	)

	test("a batch refuses before the handoff a label the list leaves out, a part its notes cannot pay, and a recipient off the curve", async () => {
		const w = createWorld({ chainId: 31337, storage: null })
		const aztec = fixtureAztec(w)
		const handoff = vi.fn()
		const part = (label: bigint, amount = 1n) => ({ label, origin: 0 as const, amount })
		const batch = (to: AztecAddress, sends: ReturnType<typeof part>[]) =>
			aztec.transferBatch(ACCOUNTS.aztec, { to, sends }, { epoch: 0, handoff })
		await expect(batch(ACCOUNTS.aztec2, [part(LABELS.active), part(LABELS.revoked)])).rejects.toMatchObject({ code: "LABEL_ABSENT" })
		await expect(batch(ACCOUNTS.aztec2, [part(LABELS.active, 41_000_000n)])).rejects.toMatchObject({ code: "OVER_NOTE_CAP" })
		await expect(batch(`0x${"0".repeat(63)}3` as AztecAddress, [part(LABELS.active)])).rejects.toMatchObject({
			code: "RECIPIENT_INVALID",
		})
		expect(handoff).not.toHaveBeenCalled()
	})

	test("a batch pays every label's part in one transaction, and a fault or a revert at inclusion leaves every label as it was", async () => {
		const w = createWorld({ chainId: 31337, storage: null })
		approveBirths(w)
		const aztec = fixtureAztec(w)
		const [from, to] = [ACCOUNTS.aztec, ACCOUNTS.aztec2]
		const sends = [
			{ label: LABELS.active, origin: 0 as const, amount: 30_000_000n },
			{ label: LABELS.shielded, origin: 1 as const, amount: 2_000_000n },
		]
		const before = structuredClone(w.s.aztecNotes)
		w.update((s) => void s.faults.fail.push({ op: "transferPrivate", code: "REVERTED" }))
		await expect(aztec.transferBatch(from, { to, sends }, { epoch: 0, handoff: () => {} })).resolves.toMatchObject({
			status: "reverted",
		})
		// The later label leaves the list after the handoff, before the wallet proves: its check fails, so no part applies.
		const revoke = () =>
			w.update((s) => {
				s.allowList.birth = s.allowList.birth.filter((l) => l !== LABELS.shielded)
			})
		await expect(aztec.transferBatch(from, { to, sends }, { epoch: 0, handoff: revoke })).resolves.toMatchObject({ status: "reverted" })
		expect(w.s.aztecNotes).toEqual(before)
		approveBirths(w)
		w.update((s) => void s.allowList.birth.push(LABELS.shielded))
		await expect(aztec.transferBatch(from, { to, sends }, { epoch: 0, handoff: () => {} })).resolves.toMatchObject({
			status: "success",
		})
		const held = (owner: typeof from) => w.s.aztecNotes.filter((n) => n.owner === owner).map((n) => [n.label, n.value])
		expect(held(to)).toEqual([
			[LABELS.active, 30_000_000n],
			[LABELS.shielded, 2_000_000n],
		])
		expect(held(from)).toEqual([
			[LABELS.revoked, 6_000_000n],
			[LABELS.active, 10_000_000n],
			[LABELS.shielded, 10_500_000n],
		])
	})
})
