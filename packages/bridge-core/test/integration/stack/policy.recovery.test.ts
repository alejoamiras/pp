import { setTimeout as sleep } from "node:timers/promises"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { readRootRecord } from "@pp/label-paths"
import type { Hex } from "viem"
import { afterAll, describe, expect, it } from "vitest"
import { SANDBOX_ACTOR_SECRET } from "../../../scripts/sandbox/l2"
import { aspRootRegistryArtifact } from "../../../src/asp-registry-artifact"
import { type Cosign, type ExitProof, settleData } from "../../../src/client/exits-chain"
import { discoveryPinFor, discoveryPinOf, pinDiscovery } from "../../../src/client/discovery-pin"
import { callPayload, sponsored } from "../../../src/client/payload"
import { settleRequestFor } from "../../../src/client/settle-request"
import type { ExitTicket } from "../../../src/client/types"
import { type Account, account, device, labelRows, send, sender } from "./support/actors"
import { exitKit, freshPayee, oneTransaction } from "./support/exit-kit"
import {
	type Answer,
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

const k = exitKit("policy-recovery")
const signers: PolicySigner[] = []

afterAll(async () => {
	await Promise.all(signers.map((s) => s.close()))
})

/** `signer`, closed when the file ends. */
async function kept<S extends PolicySigner>(signer: Promise<S>): Promise<S> {
	const s = await signer
	signers.push(s)
	return s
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

	it.todo("TR5 across two generations, a pending claim, an authorized note and an outstanding ticket each finish on the first")
	it.todo("TR6 an unshield in the new generation, whose public exit is refused")
})
