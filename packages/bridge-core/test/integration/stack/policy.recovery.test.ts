import { setTimeout as sleep } from "node:timers/promises"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { readRootRecord } from "@pp/label-paths"
import type { Hex } from "viem"
import { afterAll, describe, expect, it, type TestContext } from "vitest"
import { SANDBOX_ACTOR_SECRET } from "../../../scripts/sandbox/l2"
import { aspRootRegistryArtifact } from "../../../src/asp-registry-artifact"
import { type Cosign, type ExitProof, settleData } from "../../../src/client/exits-chain"
import { discoveryPinFor, discoveryPinOf, pinDiscovery } from "../../../src/client/discovery-pin"
import { callPayload, sponsored } from "../../../src/client/payload"
import { prepareBridgeSpend } from "../../../src/client/prepare"
import { settleRequestFor } from "../../../src/client/settle-request"
import type { BridgeClient } from "../../../src/client/bridge-client"
import type { ExitTicket } from "../../../src/client/types"
import { type Account, account, type Device, device, labelRows, type Owner, owner, send, sender, sessionOf } from "./support/actors"
import { exitKit, freshPayee, kitOn, oneTransaction } from "./support/exit-kit"
import { freshGeneration } from "./support/fresh-generation"
import {
	type Answer,
	claimBridgedWithS1,
	claimedWithS1,
	exitS1Signer,
	linkOn,
	type PolicySigner,
	policySigner,
	ragequitWithS1,
	rediscovered,
	type StoredNote,
	startPolicySigner,
} from "./support/policy-kit"
import type { AttachedStack } from "./support/stack"

const k = exitKit("policy-recovery")
const signers: Promise<PolicySigner | undefined>[] = []

afterAll(async () => {
	await Promise.all(signers.map(async (s) => (await s)?.close()))
})

/** `signer`, closed when the file ends; held while it still starts, so a case abandoned mid-start still closes it. */
function kept<S extends PolicySigner>(signer: Promise<S>): Promise<S> {
	signers.push(signer.catch(() => undefined))
	return signer
}

type Context = Awaited<ReturnType<typeof k.settleContext>>

const cosigned = (answer: Answer<Cosign>, what: string): Cosign => {
	if (!answer.ok) throw new Error(`the policy signer refused ${what}: ${answer.error}`)
	return answer.result
}

/** `t` settled at its own leaf with `cosign`, and the receipt's status. */
async function settle(c: Context, t: ExitTicket, proof: ExitProof, cosign: Cosign) {
	const l1 = await sender(k.m)
	const data = settleData(t, proof, cosign)
	const hash = await l1.sendTransaction({ account: l1.account!, chain: l1.chain, to: c.deployment.portal, data })
	return (await k.chain.waitForTransactionReceipt({ hash })).status
}

/** The stack's ASP registry record now. */
const aspRecord = () => readRootRecord({ aztecNode: k.m.aztecNode, registry: k.m.bridge.registry as Hex })

let admin: Promise<Account> | undefined

/** The ASP registry's admin, the stack's deployer, held once in the kit's device, which then knows the registry too. */
function registryAdmin(): Promise<Account> {
	admin ??= (async () => {
		const dev = k.dev()
		const a = await account(dev, SANDBOX_ACTOR_SECRET)
		expect(a.address.toString().toLowerCase()).toBe(k.m.bridge.registryArgs?.admin)
		const instance = await dev.node.getContract(AztecAddress.fromStringUnsafe(k.m.bridge.registry))
		if (!instance) throw new Error(`the node does not serve the ASP registry ${k.m.bridge.registry}`)
		await dev.wallet.registerContract(instance, aspRootRegistryArtifact)
		return a
	})()
	return admin
}

/** Hands the ASP registry's poster role to `next`, which clears its record. */
async function setPoster(next: Hex): Promise<void> {
	const registry = AztecAddress.fromStringUnsafe(k.m.bridge.registry)
	const call = await callPayload(aspRootRegistryArtifact, registry, "set_poster", [AztecAddress.fromStringUnsafe(next)])
	await send(k.dev(), (await registryAdmin()).address, await sponsored(call))
}

/** `notes` as label, value and creating transaction, in one order. */
const byCreation = (notes: readonly StoredNote[]) =>
	notes.map((s) => `${s.note.label.toString()} ${s.note.value} ${s.t0.toString()}`).sort()

type Kit = ReturnType<typeof kitOn>

/** A device on `m` that the case stops when it finishes, even a case Vitest abandoned at its timeout. */
async function caseDevice(m: AttachedStack, name: string, t: Pick<TestContext, "onTestFinished" | "signal">): Promise<Device> {
	// A body Vitest abandoned at its timeout opens no device: one opened after the finish hooks ran would never stop.
	t.signal.throwIfAborted()
	const opening = device(m, name)
	// Registered before the first await, so a timeout while it opens still stops it once it is up.
	t.onTestFinished(async () => (await opening.catch(() => undefined))?.stop())
	const d = await opening
	t.signal.throwIfAborted()
	return d
}

/** `start()`'s signer, kept, started only while `t`'s case still runs. */
async function caseSigner<S extends PolicySigner>(t: Pick<TestContext, "signal">, start: () => Promise<S>): Promise<S> {
	t.signal.throwIfAborted()
	const s = await kept(start())
	t.signal.throwIfAborted()
	return s
}

/**
 * `t`, once ready, co-signed by `signer` and settled at its own leaf on `on`'s generation; its status after. Its exit
 * must carry `signer`'s S1, not the dev key's, which the generation's enclave registry also holds.
 */
async function settledOn(on: Kit, client: BridgeClient, signer: PolicySigner, t: ExitTicket) {
	const c = await on.settleContext()
	await on.until(client, t, "ready")
	const proof = (await on.witness(t))!
	const request = await settleRequestFor(c, t, proof.at)
	expect(await exitS1Signer(request)).toEqual({ address: signer.address.toLowerCase(), dev: false })
	const cosign = cosigned(await signer.cosignSettleOnceFinal(request), "the exit")
	expect(await settle(c, t, proof, cosign)).toBe("success")
	return client.exitStatus(t)
}

/** Waits for the process group `pid` leads to be gone. */
async function groupEnds(pid: number): Promise<void> {
	for (const end = Date.now() + 10_000; ; await sleep(200)) {
		try {
			process.kill(-pid, 0)
		} catch {
			return
		}
		if (Date.now() > end) throw new Error(`the signer's process group ${pid} still runs`)
	}
}

describe("the policy signer's recovery, out of process", () => {
	// The notes' preimages come from the harness's read of the restored PXE (`rediscovered`), not from a product path: no
	// wallet or page in this repository builds an exit for a restored account.
	it("TR1 a wallet restored from keys alone rediscovers its notes under the discovery pin, each kept only on its S1 from the node; with the notes the harness reads from it, it ragequits and settles", async ({
		onTestFinished,
		signal,
	}) => {
		await k.timed("TR1", async () => {
			const signer = await kept(policySigner(k.m))
			// Four claims, so two claim transactions: notes of two creating transactions.
			const { client, holder, label, notes } = await claimedWithS1(k, signer, 100n, [30n, 20n, 10n, 5n])
			// A claim with no S1 to the same holder, under another deposit's label: unpinned discovery keeps its note.
			const bare = await k.bridged(100n, [7n], holder)
			await send(
				k.dev(),
				holder.address,
				oneTransaction(await Promise.all(bare.receipts.map((r) => bare.client.claimPayload(bare.session, r)))),
			)
			expect(bare.label).not.toBe(label)
			expect(new Map(await labelRows(k.dev(), holder.address))).toEqual(
				new Map([
					[label, 65n],
					[bare.label, 7n],
				]),
			)

			// A body Vitest abandoned at its timeout opens no device: one opened after the finish hooks ran would never stop.
			signal.throwIfAborted()
			const opening = device(k.m, "policy-recovery-restored")
			// Registered before the first await, so a timeout while it opens still stops it once it is up.
			onTestFinished(async () => (await opening.catch(() => undefined))?.stop())
			const restored = await opening
			signal.throwIfAborted()
			const again = await account(restored, holder.secret)
			expect(again.address.equals(holder.address)).toBe(true)
			const { link } = await linkOn(k)
			// Before anything syncs the token in the new store: outputs a sync stores unpinned go unchecked.
			await pinDiscovery(restored.wallet, restored.token, link.core)
			// The pinned store drops the note no S1 vouches for and keeps the others.
			expect(await labelRows(restored, again.address)).toEqual([[label, 65n]])
			const found = await rediscovered(restored, again)
			expect(byCreation(found)).toEqual(byCreation(notes))
			expect(new Set(found.map((s) => s.t0.toString())).size).toBe(2)
			expect(await discoveryPinOf(restored.wallet, restored.token)).toEqual(discoveryPinFor(link.core))

			const payee = freshPayee()
			const c = await k.settleContext()
			const {
				tickets: [ticket],
			} = await ragequitWithS1(k, signer, { dev: restored, holder: again, notes: found, label, payee, amounts: [10n] })
			await k.until(client, ticket!, "ready")
			const proof = (await k.witness(ticket!))!
			const cosign = cosigned(
				await signer.cosignSettleOnceFinal(await settleRequestFor(c, ticket!, proof.at)),
				"the restored ragequit",
			)
			expect(await settle(c, ticket!, proof, cosign)).toBe("success")
			expect(await k.balanceOf(payee)).toBe(10n)
			expect(await client.exitStatus(ticket!)).toBe("settled")
		})
	})
	it("TR2 with the ASP record cleared and no poster able to post one, a ragequit still settles", async () => {
		await k.timed("TR2", async () => {
			const poster = k.m.bot?.poster
			if (!poster) throw new Error("the attached stack runs no ASP bot to restore as poster")
			const signer = await kept(policySigner(k.m))
			const { client, holder, label, notes } = await claimedWithS1(k, signer, 100n, [40n])
			const posted = await aspRecord()
			expect(posted.root).not.toBe(0n)
			try {
				// A random address holds no key: until the bot's account is poster again, nothing can post.
				await setPoster((await AztecAddress.random()).toString().toLowerCase() as Hex)
				const cleared = await aspRecord()
				expect(cleared).toMatchObject({ poolRoot: 0n, birthRoot: 0n, root: 0n, priorRoot: 0n })
				expect(cleared.sequence).toBeGreaterThan(posted.sequence)

				const payee = freshPayee()
				const c = await k.settleContext()
				const {
					tickets: [ticket],
				} = await ragequitWithS1(k, signer, { holder, notes, label, payee, amounts: [10n] })
				await k.until(client, ticket!, "ready")
				const proof = (await k.witness(ticket!))!
				const cosign = cosigned(await signer.cosignSettleOnceFinal(await settleRequestFor(c, ticket!, proof.at)), "the ragequit")
				expect(await settle(c, ticket!, proof, cosign)).toBe("success")
				expect(await k.balanceOf(payee)).toBe(10n)
				expect(await client.exitStatus(ticket!)).toBe("settled")
				// The same cleared record throughout: no root existed from the ragequit to its settle.
				expect(await aspRecord()).toEqual(cleared)
			} finally {
				await setPoster(poster)
			}
		})
	})

	it("TR3 a stopped signer answers nothing; its restart with a new key co-signs an exit that landed before it, whose settle reverts until that key registers, then pays", async () => {
		await k.timed("TR3", async () => {
			const first = await kept(policySigner(k.m))
			const { client, holder, label, notes } = await claimedWithS1(k, first, 100n, [40n])
			const payee = freshPayee()
			const c = await k.settleContext()
			const {
				tickets: [ticket],
			} = await ragequitWithS1(k, first, { holder, notes, label, payee, amounts: [10n] })
			await k.until(client, ticket!, "ready")
			const proof = (await k.witness(ticket!))!
			const request = await settleRequestFor(c, ticket!, proof.at)
			expect(await exitS1Signer(request)).toEqual({ address: first.address.toLowerCase(), dev: false })
			await first.close()
			await expect(first.cosignSettle(request)).rejects.toThrow()

			const restarted = await kept(startPolicySigner(k.m))
			expect(restarted.address).not.toBe(first.address)
			const cosign = cosigned(await restarted.cosignSettleOnceFinal(request), "the landed exit")
			const l1 = await sender(k.m)
			const call = { account: l1.account!, to: c.deployment.portal, data: settleData(ticket!, proof, cosign) }
			await expect(k.chain.call(call)).rejects.toThrow()
			expect(await k.balanceOf(payee)).toBe(0n)
			expect(await client.exitStatus(ticket!)).toBe("ready")

			await restarted.register()
			expect(await settle(c, ticket!, proof, cosign)).toBe("success")
			expect(await k.balanceOf(payee)).toBe(10n)
			expect(await client.exitStatus(ticket!)).toBe("settled")
		})
	})

	it("TR4 a key with a budget of 5 co-signs five exits and dies at the sixth; requests then fail closed, its five settle, and a new key settles the sixth", async () => {
		await k.timed("TR4", async () => {
			const capped = await kept(policySigner(k.m, { signatureLimit: 5 }))
			// S1s spend a key's budget too; another key signs them, so the capped key's five signatures are all S2s.
			const s1s = await kept(policySigner(k.m))
			// Six notes of 5 in two claim transactions: each ragequit spends a note of its own, created before it.
			const { client, holder, label, notes } = await claimedWithS1(k, s1s, 100n, [5n, 5n, 5n, 5n, 5n, 5n])
			const payee = freshPayee()
			const c = await k.settleContext()
			// The sponsor's payment, three ragequits and the S1's publication fill an entrypoint's five calls.
			const amounts = [5n, 5n, 5n]
			const firstTx = await ragequitWithS1(k, s1s, { holder, notes, label, payee, amounts })
			const secondTx = await ragequitWithS1(k, s1s, { holder, notes: firstTx.notes, label, payee, amounts })
			const tickets = [...firstTx.tickets, ...secondTx.tickets]
			for (const t of tickets) await k.until(client, t, "ready")
			const proofs = await Promise.all(tickets.map(async (t) => (await k.witness(t))!))
			const requests = await Promise.all(tickets.map((t, i) => settleRequestFor(c, t, proofs[i]!.at)))
			// Both transactions' S1s, as each settle request carries them.
			const s1By = { address: s1s.address.toLowerCase(), dev: false }
			for (const req of requests) expect(await exitS1Signer(req)).toEqual(s1By)
			const cosigns: Cosign[] = []
			for (const [i, req] of requests.slice(0, 5).entries())
				cosigns.push(cosigned(await capped.cosignSettleOnceFinal(req), `exit ${i}`))

			expect(await capped.cosignSettleOnceFinal(requests[5]!)).toEqual({ ok: false, error: "UNAVAILABLE" })
			await groupEnds(capped.pid)
			expect(await capped.cosignSettle(requests[0]!)).toEqual({ ok: false, error: "UNAVAILABLE" })

			for (const [i, cosign] of cosigns.entries()) expect(await settle(c, tickets[i]!, proofs[i]!, cosign)).toBe("success")
			expect(await k.balanceOf(payee)).toBe(25n)
			const next = await kept(policySigner(k.m))
			const last = cosigned(await next.cosignSettleOnceFinal(requests[5]!), "the sixth exit")
			expect(await settle(c, tickets[5]!, proofs[5]!, last)).toBe("success")
			expect(await k.balanceOf(payee)).toBe(30n)
			for (const t of tickets) expect(await client.exitStatus(t)).toBe("settled")
		})
	})

	// Both generations are fresh, so the stack's own stays open for whatever attaches to it next.
	it("TR5 with one generation's entries paused, a pending claim, an authorized note and an outstanding ticket each finish there with their amounts; the payout, refused re-entry there, re-enters a second generation under a fresh deposit label and exits", {
		// Five minutes on a fast host: the suite's ten leave a slower runner no margin.
		timeout: 900_000,
	}, async (t) => {
		await k.timed("TR5", async () => {
			const g1 = await freshGeneration(k.m, t)
			const g2 = await freshGeneration(k.m, t)
			const dev1 = await caseDevice(g1.m, "policy-recovery-g1", t)
			const dev2 = await caseDevice(g2.m, "policy-recovery-g2", t)
			const [on1, on2] = [kitOn(g1.m, () => dev1), kitOn(g2.m, () => dev2)]
			const first = await caseSigner(t, () => policySigner(g1.m))
			const second = await caseSigner(t, () => policySigner(g2.m))
			// Every first-generation exit pays this pool account, which then deposits the payout.
			const back = await owner(k.m, k.seed, [], { registered: false })

			// One deposit bridged three times: two claimed with their S1 and one left pending.
			const b = await on1.bridged(100n, [30n, 20n, 20n])
			const { holder, label, client } = b
			const held = await claimBridgedWithS1(on1, first, { ...b, receipts: b.receipts.slice(0, 2) })
			const outstanding = await ragequitWithS1(on1, first, { holder, notes: held.notes, label, payee: back.address, amounts: [30n] })

			expect(await g1.pause()).toMatchObject({ wasPaused: false })

			let paid = 0n
			const settled = async (tickets: readonly ExitTicket[]) => {
				for (const ticket of tickets) {
					expect(await settledOn(on1, client, first, ticket)).toBe("settled")
					paid += ticket.amount
					expect(await k.balanceOf(back.address)).toBe(paid)
				}
			}
			// Each finishes on its own: the landed ticket and the authorized note pay out before the pending claim is claimed.
			const authorized = await ragequitWithS1(on1, first, {
				holder,
				notes: outstanding.notes,
				label,
				payee: back.address,
				amounts: [20n],
			})
			await settled([...outstanding.tickets, ...authorized.tickets])
			const pending = await claimBridgedWithS1(on1, first, { ...b, receipts: b.receipts.slice(2) })
			expect(await labelRows(dev1, holder.address)).toEqual([[label, 20n]])
			const late = await ragequitWithS1(on1, first, { holder, notes: pending.notes, label, payee: back.address, amounts: [20n] })
			await settled(late.tickets)
			expect([...outstanding.tickets, ...authorized.tickets, ...late.tickets].map((x) => x.amount)).toEqual([30n, 20n, 20n])
			expect(paid).toBe(70n)

			await back.register()
			const fresh = await back.deposit(70n)
			expect(fresh.label).not.toBe(label)
			await k.seed.approveLabel(fresh.label)
			const payout: Owner = { ...back, notes: [{ ...fresh, value: 70n }] }
			// The paused generation's portal refuses the bridge in simulation, before any write.
			const session = await sessionOf(g1.m, payout)
			const refused = on1.client()
			await refused.preflight({ recipient: holder.address, wallet: dev1.wallet })
			const spend = await prepareBridgeSpend(session, {
				note: fresh.commitment,
				amount: 70n,
				portal: g1.m.bridge.portal,
				recipient: holder.address,
			})
			await expect(refused.submit(spend, await sender(k.m), session)).rejects.toMatchObject({
				code: "SIMULATION_REVERTED",
				revert: "EntriesPaused",
			})

			const into = await on2.bridgedFrom(payout, [70n])
			const entered = await claimBridgedWithS1(on2, second, into)
			expect(entered.notes.map((s) => [s.note.label.toBigInt(), s.note.value])).toEqual([[fresh.label, 70n]])
			const payee = freshPayee()
			const exit = await ragequitWithS1(on2, second, {
				holder: into.holder,
				notes: entered.notes,
				label: fresh.label,
				payee,
				amounts: [70n],
			})
			expect(await settledOn(on2, into.client, second, exit.tickets[0]!)).toBe("settled")
			expect(await k.balanceOf(payee)).toBe(70n)
		})
	})
	// Moves to policy.stack.test.ts with its case: it needs the experimental generation, whose enclave registry holds only the policy signer.
	it.todo("TR6 an unshield in the new generation, whose public exit is refused")
})
