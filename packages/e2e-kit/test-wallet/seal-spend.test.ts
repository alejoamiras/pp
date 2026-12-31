import { WalletSchema } from "@aztec-labs/aztec.js/wallet"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { TxHash } from "@aztec-labs/stdlib/tx"
import { OUTPUT_SEED_SLOT, withOneOutputSeed } from "@pp/bridge-core/artifacts"
import { TEE_PIN_REFUSALS } from "@pp/bridge-core/tee-pin"
import { screenedSpendCalls, screenedTransferCalls } from "@pp/bridge-core/transfer-payload"
import {
	MAX_ASP_RECORD_BYTES,
	registerWalletSchema,
	type SealSpendResult,
	SPEND_SEAL_REQUEST,
	SpendIntentV1Schema,
	type SpendWalletRefusal,
} from "@pp/bridge-core/wallet-schema"
import { aspLeaf } from "@pp/bridge-spec"
import { SECOND_LABEL } from "@pp/tee-policy/fixtures"
import { LABEL, type RagequitWorld } from "@pp/tee-policy/fixtures/ragequit-world"
import type { SpentNote } from "@pp/tee-policy/policy-signer"
import { ValidityRequestV1Schema } from "@pp/tee-policy/requests"
import { checkValidity } from "@pp/tee-policy/validity"
import { VALIDITY_REQUEST_BUCKETS } from "@pp/tee-seal"
import { bytesToHex, getAddress, type Hex } from "viem"
import { beforeAll, describe, expect, it, vi } from "vitest"
import type { ConsentRequest } from "./consent"
import { KEPT_SPEND_MS, type KeptSpend, KeptSpends, MAX_INTENT_CHARS, type SealSpendDeps, sealSpend } from "./seal-spend"
import {
	changeUnder,
	gate,
	intent,
	keyAt,
	outputsUnder,
	recordOf,
	rootOf,
	screenedIntent,
	simulated,
	spendWorld,
	type TransferWorld,
	transferIntent,
	transferWorld,
	until,
	word,
	harness as worldHarness,
} from "./spend-fixture"

const TEE = "0x00000000000000000000000000000000000000e1"
const ENCLAVE = getAddress(TEE)
const refused = (refusal: SpendWalletRefusal): SealSpendResult => ({ ok: false, refusal })
const harness = () => worldHarness(TEE)

/** What every consent names beside the account and the spend's parts, for the fixture's deployment of `core`. */
const sealAndSend = (core: { token: Hex; rollupVersion: bigint }): Omit<ConsentRequest, "accounts"> => ({
	tee: ENCLAVE,
	operation: "sealAndSend",
	network: { l1ChainId: 31337, rollupVersion: core.rollupVersion.toString() },
	token: core.token,
	feePayer: word("fe"),
	sends: { once: true, withinMs: KEPT_SPEND_MS },
})

let w: RagequitWorld
let spend: SpentNote
let t: TransferWorld
beforeAll(async () => {
	registerWalletSchema(WalletSchema)
	;({ w, spend } = await spendWorld())
	t = await transferWorld()
})

describe("sealSpend", () => {
	it("builds the ragequit from the wallet's own notes and seals its validity request to the pinned key", async () => {
		const h = await harness()
		const result = await h.ask()
		if (!result.ok) throw new Error(`refused ${result.refusal}`)
		expect(result.anchor).toEqual({ number: 5, hash: (await w.anchor.hash()).toString() })
		expect(result.tx.calls.map((c) => [c.to.toString(), c.name])).toContainEqual([w.core.hub, "ragequit"])
		const seeds = result.tx.capsules.filter((c) => c.storageSlot.equals(OUTPUT_SEED_SLOT))
		expect(seeds.map((c) => c.data.map((f) => f.toString()))).toEqual([[word("05")]])
		const built = ["simulate", "notes", "creation", "seal"]
		expect(h.calls).toEqual(["endpoints", `readPin ${ENCLAVE}`, "consent", "held", "nhkOf", ...built])
		const exit = { payee: w.request.exits[0]!.payee, amount: "25", label: new Fr(LABEL).toString() }
		expect(h.consents).toEqual([{ accounts: [w.owner.address.toString()], ...sealAndSend(w.core), exit }])
		// The key that opens the enclave's answer stays with the kept spend; the page gets a handle that opens nothing.
		const kept = h.seals.kept.byHandle(result.handle, h.clock.now)!
		expect([result.handle, Object.keys(result).sort()]).toEqual([
			bytesToHex(new Uint8Array(16).fill(1)),
			["anchor", "handle", "ok", "payload", "tx"],
		])
		expect(JSON.stringify(result)).not.toContain(bytesToHex(kept.responseKey).slice(2))
		const [{ x, y, plaintext }] = h.sealed as [(typeof h.sealed)[number]]
		expect([x, y]).toEqual([word("11"), word("22")])
		// Padded with spaces to the smallest bucket, so the sealed length shows the host only the bucket.
		expect(new TextEncoder().encode(plaintext).length).toBe(VALIDITY_REQUEST_BUCKETS[0])
		const inner = JSON.parse(plaintext)
		expect(inner.method).toBe("signValidity")
		const request = await ValidityRequestV1Schema.parseAsync(inner.params)
		const change = new Fr((await changeUnder(Fr.fromHexString(word("05"))))!.siloed).toString()
		expect(await checkValidity(request)).toEqual({ ...w.expected, siloedNoteHashes: [change] })
		expect(request.spends.map((s) => s.binder.nhkM.toString())).toEqual([w.nhkM.toString()])
	})

	it("asks consent before reading any account, takes a consent that throws as denied, and builds nothing for an account it does not hold or did not import for the bridge", async () => {
		const denied = await harness()
		denied.deps.consent = async () => {
			denied.calls.push("consent")
			return false
		}
		expect(await denied.ask()).toEqual(refused("CONSENT_DENIED"))
		expect(denied.calls).toEqual(["endpoints", `readPin ${ENCLAVE}`, "consent"])
		const thrown = await harness()
		thrown.deps.consent = () => {
			throw new Error("no prompt")
		}
		expect(await thrown.ask()).toEqual(refused("CONSENT_DENIED"))
		const notHeld = await harness()
		notHeld.deps.held = async () => {
			notHeld.calls.push("held")
			return []
		}
		expect(await notHeld.ask()).toEqual(refused("ACCOUNT_NOT_HELD"))
		expect(notHeld.calls.at(-1)).toBe("held")
		const notDedicated = await harness()
		notDedicated.deps.nhkOf = () => undefined
		expect(await notDedicated.ask()).toEqual(refused("ACCOUNT_NOT_DEDICATED"))
		expect(notDedicated.count("simulate")).toBe(0)
	})

	it("refuses an intent the schema or the deployment refuses, or a malformed enclave, before any read, and each pin refusal as its own code before consent", async () => {
		const portal = w.core.portal
		const checksummed = getAddress(`0x${"ab".repeat(20)}`)
		const exit = (e: Record<string, unknown>) => ({ exits: [{ ...intent().exits[0], ...e }] })
		const intents = [
			"not json",
			intent("05", { extra: 1 }),
			intent("00"),
			intent("05", { exits: [intent().exits[0], intent().exits[0]] }),
			intent("05", exit({ payee: `0x${"aa".repeat(21)}` })),
			intent("05", exit({ label: word("ff") })),
			intent("05", exit({ payee: portal })),
		]
		for (const i of intents) {
			const h = await harness()
			expect(await h.ask(i), JSON.stringify(i)).toEqual(refused("INVALID_REQUEST"))
			expect(h.calls).toEqual([])
		}
		for (const tee of ["0x01", `${TEE}00`, checksummed.replace(/[A-F]/, (c) => c.toLowerCase())]) {
			const h = await harness()
			expect(await h.ask(intent(), tee)).toEqual(refused("INVALID_REQUEST"))
			expect(h.calls).toEqual([])
		}
		const unpinned = await harness()
		unpinned.deps.setup = null
		expect(await unpinned.ask(intent("00"))).toEqual(refused("INVALID_REQUEST"))
		expect(await unpinned.ask()).toEqual(refused("PIN_MISSING"))
		expect(unpinned.calls).toEqual([])
		for (const code of TEE_PIN_REFUSALS) {
			const unpinnable = await harness()
			unpinnable.pins.push({ ok: false, refusal: code })
			expect(await unpinnable.ask(), code).toEqual(refused(code))
			expect(unpinnable.calls).toEqual(["endpoints", `readPin ${ENCLAVE}`])
		}
	})

	it("builds nothing when a nullifier the simulation made answers no held note", async () => {
		const h = await harness()
		h.deps.simulate = async (tx) => {
			const s = await simulated(tx)
			return { ...s, effects: { ...s.effects, nullifiers: [...s.effects.nullifiers, Fr.random()] } }
		}
		expect(await h.ask()).toEqual(refused("SPEND_NOT_BUILT"))
		// Refused as the notes are matched, before any creation is read.
		expect(h.calls.at(-1)).toBe("notes")
	})

	it("skips a held note whose creation cannot be read and reads none once every nullifier is answered, but builds nothing when the spent note's cannot be read", async () => {
		const { stored } = await spendWorld()
		const other = () => ({ note: { ...stored.note, randomness: Fr.random() }, t0: TxHash.random() })
		const held = [other(), stored, other()]
		const h = await harness()
		const reads: string[] = []
		h.deps.notes = async () => held
		h.deps.node = {
			...h.node,
			getTxReceipt: async (t0: TxHash) => {
				reads.push(t0.toString())
				return t0.equals(w.t0.txHash) ? h.node.getTxReceipt() : Promise.reject(new Error("no receipt"))
			},
		} as unknown as SealSpendDeps["node"]
		expect((await h.ask()).ok).toBe(true)
		expect(reads).toEqual([held[0]!.t0.toString(), w.t0.txHash.toString()])

		const lost = await harness()
		lost.deps.node = { ...lost.node, getTxReceipt: () => Promise.reject(new Error("no receipt")) } as unknown as SealSpendDeps["node"]
		const setup = lost.deps.setup!
		const { link } = setup
		setup.link = (version) => {
			lost.calls.push("link")
			return link(version)
		}
		expect(await lost.ask()).toEqual(refused("SPEND_NOT_BUILT"))
		// Refused as the notes are matched, before the link is read.
		expect(lost.calls.at(-1)).toBe("notes")
	})

	it("answers an identical intent from its kept entry, shares an identical build in flight, and builds afresh for a rotated key", async () => {
		const h = await harness()
		const first = await h.ask()
		expect(await h.ask()).toEqual(first)
		expect([h.count("simulate"), h.count("seal")]).toEqual([1, 1])

		const open = h.holdSimulation()
		const firstAt = h.clock.now
		const earlier = h.ask(intent("06"))
		// The second asks a second later, while the first builds past its approval.
		await until(() => h.count("nhkOf") === 3)
		h.clock.now += 1_000
		const laterAt = h.clock.now
		const pair = [earlier, h.ask(intent("06"))]
		await until(() => h.count("nhkOf") === 4)
		open()
		const [a, b] = await Promise.all(pair)
		expect(a?.ok).toBe(true)
		expect(b).toEqual(a)
		// The second never waited its turn, which would have read the pin again.
		expect([h.count("readPin"), h.count("simulate"), h.count("seal")]).toEqual([4, 2, 2])
		// Both consents showed the full time, and the build they share runs from the first approval: the later approval's
		// spend ends sooner than its consent said, never later.
		expect(h.consents.slice(-2).map((c) => c.sends)).toEqual([
			{ once: true, withinMs: KEPT_SPEND_MS },
			{ once: true, withinMs: KEPT_SPEND_MS },
		])
		const expires = h.seals.kept.byHandle(a?.ok ? a.handle : "", h.clock.now)?.expires
		expect(expires).toBe(firstAt + KEPT_SPEND_MS)
		expect(expires).toBeLessThan(laterAt + KEPT_SPEND_MS)

		h.pins.push(keyAt(11n, "44"))
		expect((await h.ask()).ok).toBe(true)
		expect(h.sealed.map((s) => s.x)).toEqual([word("11"), word("11"), word("44")])

		h.clock.now += KEPT_SPEND_MS
		h.pins.push(keyAt(11n, "44"))
		await h.ask()
		expect(h.count("seal")).toBe(4)
	})

	// Fails if a call that approved first, then waited on its account read while an identical call approved, built and
	// kept the spend, gets that spend for longer than its own consent showed.
	it.each([
		["kept by the later call", false],
		["still building for the later call", true],
	] as const)("ends a spend two approvals share at the earlier one's window: the spend %s", async (_, building) => {
		const h = await harness()
		const { held } = h.deps
		let go = () => {}
		let waiting = false
		h.deps.held = async () => {
			if (h.consents.length === 1) {
				waiting = true
				await new Promise<void>((r) => {
					go = r
				})
			}
			return held()
		}
		const earlierAt = h.clock.now
		const earlier = h.ask(intent("06"))
		await until(() => waiting)
		h.clock.now += 1_000
		const open = building ? h.holdSimulation() : () => {}
		const later = h.ask(intent("06"))
		if (building) await until(() => h.count("simulate") === 1)
		else await later
		go()
		if (building) {
			await until(() => h.count("nhkOf") === 2)
			open()
		}
		const [a, b] = await Promise.all([earlier, later])
		expect(a).toEqual(b)
		expect([h.count("simulate"), h.count("seal")]).toEqual([1, 1])
		expect(h.seals.kept.byHandle(a?.ok ? a.handle : "", h.clock.now)?.expires).toBe(earlierAt + KEPT_SPEND_MS)
	})

	it("keeps a spend for its window from the user's approval, not the build's end, and a replay neither extends it nor asks for more than what is left of it", async () => {
		const h = await harness()
		const { consent, simulate } = h.deps
		h.clock.now = 1_000
		h.deps.consent = async (c) => {
			const yes = await consent(c)
			// The user answers the first prompt a second after it opened.
			if (h.consents.length === 1) h.clock.now += 1_000
			return yes
		}
		h.deps.simulate = async (...a) => {
			h.clock.now += 4_000
			return simulate(...a)
		}
		const first = await h.ask()
		if (!first.ok) throw new Error(`refused ${first.refusal}`)
		const expires = 2_000 + KEPT_SPEND_MS
		expect(h.seals.kept.byHandle(first.handle, h.clock.now)?.expires).toBe(expires)
		h.clock.now = expires - 1
		expect(await h.ask()).toEqual(first)
		expect(h.consents[1]).toEqual({ ...h.consents[0], sends: { once: true, until: expires } })
		expect([h.count("seal"), h.seals.kept.byHandle(first.handle, h.clock.now)?.expires]).toEqual([1, expires])
		expect(h.seals.kept.byHandle(first.handle, expires)).toBeUndefined()
	})

	/**
	 * A replay of the kept spend's intent whose consent, showing that spend's time left, is open while `lapse` ends it:
	 * the replay is refused as ended, and no other spend is built in its place.
	 */
	async function replayEndedDuringConsent(lapse: (h: Awaited<ReturnType<typeof harness>>, kept: KeptSpend) => void) {
		const h = await harness()
		const first = await h.ask()
		if (!first.ok) throw new Error(`refused ${first.refusal}`)
		const kept = h.seals.kept.byHandle(first.handle, h.clock.now)!
		const { consent } = h.deps
		h.deps.consent = async (c) => {
			const yes = await consent(c)
			lapse(h, kept)
			return yes
		}
		expect(await h.ask()).toEqual(refused("SPEND_ENDED"))
		expect([h.consents[1]?.sends, h.count("simulate"), h.count("seal")]).toEqual([{ once: true, until: kept.expires }, 1, 1])
	}

	it("refuses as ended, building nothing, a replay whose kept spend expires while its consent is open", () =>
		replayEndedDuringConsent((h, kept) => {
			h.clock.now = kept.expires
		}))

	it("refuses as ended, building nothing, a replay whose kept spend is sent while its consent is open, or replaced by another of the same intent", async () => {
		await replayEndedDuringConsent((h, kept) => h.seals.kept.take(kept))
		await replayEndedDuringConsent((h, kept) => h.seals.kept.keep({ ...kept, handle: `0x${"77".repeat(16)}` }, h.clock.now))
	})

	it("never rolls the recipient back for an earlier block's read, nor deletes an entry for it, and refuses it when it names another key", async () => {
		const h = await harness()
		const kept = await h.ask()
		const open = h.holdSimulation()
		const building = h.ask(intent("06"))
		await until(() => h.count("simulate") === 2)
		h.pins.push(keyAt(9n, "44"))
		expect(await h.ask(intent("07"))).toEqual(refused("SPEND_NOT_BUILT"))
		expect(h.consents).toHaveLength(2)
		open()
		// The build started under the latest key still finds it the latest when it ends.
		expect((await building).ok).toBe(true)
		h.pins.push(keyAt(9n, "11"))
		expect(await h.ask()).toEqual(kept)
		expect(h.count("seal")).toBe(2)
	})

	it("refuses, and keeps no answer, when the key changed during the build, with no further read", async () => {
		const h = await harness()
		const open = h.holdSimulation()
		const stale = h.ask()
		await until(() => h.count("simulate") === 1)
		const consent = gate()
		h.deps.consent = async (c) => {
			h.consents.push(c)
			await consent.wait
			return true
		}
		h.pins.push(keyAt(11n, "44"))
		const newer = h.ask(intent("06"))
		await until(() => h.consents.length === 2)
		const reads = [h.count("endpoints"), h.count("readPin")]
		open()
		expect(await stale).toEqual(refused("SPEND_NOT_BUILT"))
		expect([h.count("endpoints"), h.count("readPin"), h.count("seal")]).toEqual([...reads, 1])
		consent.open()
		expect((await newer).ok).toBe(true)
		h.pins.push(keyAt(12n, "11"))
		expect((await h.ask()).ok).toBe(true)
		expect(h.sealed.map((s) => s.x)).toEqual([word("11"), word("44"), word("11")])
	})

	it("carries no note secret in any answer, refusal or consent, whichever step fails", async () => {
		const secrets = [spend.randomness, w.t0.txHash, w.nhkM].map((s) => s.toString().slice(2).toLowerCase())
		const leaking = () => Promise.reject(new Error(`leaked ${secrets.join(" ")}`, { cause: secrets }))
		const unhashable = (d: SealSpendDeps) => {
			const { simulate } = d
			d.simulate = async (...a) => {
				const s = await simulate(...a)
				return { ...s, anchor: new Proxy(s.anchor, { get: (t, p) => (p === "hash" ? leaking : Reflect.get(t, p)) }) }
			}
		}
		const failures: [string, (d: SealSpendDeps) => void, SpendWalletRefusal | "sealed"][] = [
			["nothing", () => {}, "sealed"],
			["the endpoints read", (d) => (d.endpoints = leaking), "L1_UNAVAILABLE"],
			["the account read", (d) => (d.held = leaking), "SPEND_NOT_BUILT"],
			["the pin read", (d) => (d.readPin = leaking), "L1_UNAVAILABLE"],
			["the simulation", (d) => (d.simulate = leaking), "SIMULATION_FAILED"],
			["the simulation's anchor", unhashable, "SIMULATION_FAILED"],
			["the seal", (d) => (d.seal = leaking), "SPEND_NOT_BUILT"],
		]
		for (const [step, fail, outcome] of failures) {
			const h = await harness()
			fail(h.deps)
			const reply = (await h.appCall(SPEND_SEAL_REQUEST, JSON.stringify(intent()), TEE)) as { result?: SealSpendResult }
			expect(reply.result?.ok ? "sealed" : reply.result?.refusal, step).toBe(outcome)
			const shown = JSON.stringify([reply, h.consents]).toLowerCase()
			for (const secret of secrets) expect(shown.includes(secret), `${step} shows ${secret}`).toBe(false)
		}
	})

	it("admits one build and two waiting, each reading the pin again when its turn comes, and refuses a third waiting", async () => {
		const h = await harness()
		const open = h.holdSimulation()
		const running = h.ask()
		await until(() => h.count("simulate") === 1)
		const waiting = [h.ask(intent("06")), h.ask(intent("07"))]
		await until(() => h.count("nhkOf") === 3)
		expect(await h.ask(intent("08"))).toEqual(refused("SPEND_BUSY"))
		const reads = h.count("readPin")
		h.pins.push(keyAt(11n, "44"), keyAt(11n, "44"))
		open()
		const answers = await Promise.all([running, ...waiting])
		expect(answers.map((a) => a.ok)).toEqual([true, true, true])
		expect(h.count("readPin")).toBe(reads + 2)
		expect(h.sealed.map((s) => s.x)).toEqual([word("11"), word("44"), word("44")])
	})

	it("answers a waiting intent from the entry an identical one waiting before it kept under the same new key", async () => {
		const h = await harness()
		const open = h.holdSimulation()
		const running = h.ask()
		await until(() => h.count("simulate") === 1)
		const first = h.ask(intent("06"))
		await until(() => h.count("nhkOf") === 2)
		// Read under a rotated key, the same intent neither finds an entry nor shares the build waiting under the old one.
		h.pins.push(keyAt(11n, "44"), keyAt(11n, "44"), keyAt(11n, "44"))
		const second = h.ask(intent("06"))
		await until(() => h.count("nhkOf") === 3)
		open()
		const [, a, b] = await Promise.all([running, first, second])
		expect(a.ok).toBe(true)
		expect(b).toEqual(a)
		expect(h.sealed.map((s) => s.x)).toEqual([word("11"), word("44")])
		// Each waited its own turn and read the pin again there.
		expect([h.count("readPin"), h.pins.length]).toEqual([5, 0])
	})

	it("deletes the old key's entries on a newer key's read, even when the build under the new key fails", async () => {
		const h = await harness()
		await h.ask()
		h.pins.push(keyAt(11n, "44"))
		const { simulate } = h.deps
		h.deps.simulate = () => Promise.reject(new Error("simulation failed"))
		expect(await h.ask()).toEqual(refused("SIMULATION_FAILED"))
		h.deps.simulate = simulate
		h.pins.push(keyAt(12n, "11"))
		expect((await h.ask()).ok).toBe(true)
		expect(h.count("seal")).toBe(2)
	})
})

describe("sealSpend, a screened transfer", () => {
	const screened = (world = t) => worldHarness(TEE, world)
	/** The world's record, its wire form edited by `edit`. */
	const recordWith = (edit: (r: { signed: { signedAt: string; signature: string }; lists: { pool: string[] } }) => void) => {
		const r = JSON.parse(t.record)
		edit(r)
		return JSON.stringify(r)
	}
	const SEEN = ["endpoints", `readPin ${ENCLAVE}`, "tip"]

	it("builds the transfer along the record's path from the wallet's own notes, asks for that transfer, and seals a request the policy signs", async () => {
		const h = await screened()
		const result = await h.ask()
		if (!result.ok) throw new Error(`refused ${result.refusal}`)
		const call = result.tx.calls.find((c) => c.name === "transfer_private")
		expect(call?.to.toString()).toBe(t.w.core.token)
		const { path } = t.w.request.asp!.members[0]!
		const siblings = path.siblings.map((s) => s.toBigInt())
		const asked = transferIntent(t)
		const words = [BigInt(asked.to), 25n, BigInt(asked.label), BigInt(path.index), BigInt(path.depth), ...siblings]
		expect(call?.args.map((a) => a.toBigInt())).toEqual(words)
		const seeds = result.tx.capsules.filter((c) => c.storageSlot.equals(OUTPUT_SEED_SLOT))
		expect(seeds.map((c) => c.data.map((f) => f.toString()))).toEqual([[word("05")]])
		// The page builds the same payload with the shared builder, its fee payer and the sponsor's call included.
		const token = AztecAddress.fromStringUnsafe(t.w.core.token)
		const args = { to: AztecAddress.fromStringUnsafe(asked.to), amount: 25n, label: BigInt(asked.label), path: { ...path, siblings } }
		const expected = withOneOutputSeed(
			await screenedTransferCalls({ token: t.w.core.token }, args),
			token,
			Fr.fromHexString(word("05")),
		)
		const shape = (p: { calls: { to: AztecAddress; name: string; args: Fr[] }[]; feePayer?: AztecAddress }) => [
			p.feePayer?.toString(),
			p.calls.map((c) => [c.to.toString(), c.name, c.args.map(String)]),
		]
		expect(shape(result.tx)).toEqual(shape(expected))
		const built = ["simulate", "rootRecord", "notes", "creation", "seal"]
		expect(h.calls).toEqual([...SEEN, "consent", "held", "nhkOf", ...built])
		const { to, amount, label } = transferIntent(t)
		expect(h.consents).toEqual([
			{ accounts: [t.w.owner.address.toString()], ...sealAndSend(t.w.core), transfer: { to, amount, label } },
		])
		const request = await ValidityRequestV1Schema.parseAsync(JSON.parse(h.sealed[0]!.plaintext).params)
		const outputs = await outputsUnder(Fr.fromHexString(word("05")), t.w)
		const siloedNoteHashes = outputs.map((o) => new Fr(o.siloed).toString())
		expect(await checkValidity(request)).toEqual({ ...t.w.expected, siloedNoteHashes })
		expect(request.asp?.liveness).toEqual(t.w.request.asp?.liveness)
	})

	it("refuses a record or a recipient the wallet cannot take, or an intent past its bound, before any read", async () => {
		let offCurve = 1n
		while (await AztecAddress.fromBigIntUnsafe(offCurve).isValid()) offCurve++
		const intents = [
			transferIntent(t, "05", { record: "not json" }),
			transferIntent(t, "05", { record: recordWith((r) => Object.assign(r, { extra: 1 })) }),
			transferIntent(t, "05", { record: "x".repeat(MAX_ASP_RECORD_BYTES + 1) }),
			transferIntent(t, "05", { to: word("00") }),
			transferIntent(t, "05", { to: new Fr(offCurve).toString() }),
		]
		for (const i of intents) {
			const h = await screened()
			expect(await h.ask(i), JSON.stringify(i).slice(0, 200)).toEqual(refused("INVALID_REQUEST"))
			expect(h.calls).toEqual([])
		}
		// A valid intent padded past the bound, which would parse: refused before it is parsed.
		const h = await screened()
		const padded = JSON.stringify(transferIntent(t)) + " ".repeat(MAX_INTENT_CHARS)
		expect(await sealSpend(padded, TEE, h.deps, h.seals)).toEqual(refused("INVALID_REQUEST"))
		expect(h.calls).toEqual([])
	})

	it("checks the record at the tip before consent: too old, signed or observed out of order, not the ASP's, no posted record, lists off their roots, the label not listed, or trust out of bounds", async () => {
		const signedAt = t.w.request.asp!.liveness.signedAt
		/** What is asked, the tip's time past the record's signing when it moves, and the refusal. */
		const cases: [string, unknown, bigint | undefined, SpendWalletRefusal][] = [
			["past the margin", transferIntent(t), 601n, "ASP_RECORD_STALE"],
			["past the window", transferIntent(t), 901n, "ASP_RECORD_STALE"],
			["signed after the tip", transferIntent(t), -1n, "ASP_RECORD_UNFIT"],
			[
				"observed after it was signed",
				transferIntent(t, "05", { record: recordOf(t.w, { record: { rootTime: signedAt + 1n } }) }),
				undefined,
				"ASP_RECORD_UNFIT",
			],
			[
				"a root its lists' roots do not make",
				transferIntent(t, "05", { record: recordOf(t.w, { record: { root: 5n } }) }),
				undefined,
				"ASP_RECORD_UNTRUSTED",
			],
			[
				"its signature not over these words",
				transferIntent(t, "05", { record: recordWith((r) => (r.signed.signedAt = (signedAt - 1n).toString())) }),
				undefined,
				"ASP_RECORD_UNTRUSTED",
			],
			[
				"a list that rebuilds another root",
				transferIntent(t, "05", { record: recordWith((r) => (r.lists.pool[0] = aspLeaf(4n).toString())) }),
				undefined,
				"ASP_RECORD_UNTRUSTED",
			],
			[
				"a label its lists leave out",
				transferIntent(t, "05", { label: new Fr(SECOND_LABEL).toString() }),
				undefined,
				"ASP_LABEL_UNLISTED",
			],
		]
		for (const [what, i, tip, code] of cases) {
			const h = await screened()
			if (tip !== undefined) h.tip.header = { globalVariables: { timestamp: signedAt + tip } }
			expect(await h.ask(i), what).toEqual(refused(code))
			expect(h.calls, what).toEqual(SEEN)
		}
		// A registry preimage whose window the policy would refuse: no trust, so nothing is built.
		const h = await screened()
		const { proof } = t.link
		const args = proof.aspRegistryPreimage.constructorArgs
		const unbounded = { ...proof.aspRegistryPreimage, constructorArgs: [...args.slice(0, 3), Fr.ZERO] }
		h.deps.setup!.link = async () => ({ ...t.link, proof: { ...proof, aspRegistryPreimage: unbounded } })
		expect(await h.ask()).toEqual(refused("SPEND_NOT_BUILT"))
		expect(h.calls).toEqual(SEEN)
	})

	it("checks the record again at the simulation's anchor, with refusals of its own, and takes a root the registry keeps as its prior", async () => {
		const retired = await screened()
		retired.deps.setup!.rootRecord = async () => ({ ...rootOf(t.w), root: 1n, priorRoot: 2n })
		expect(await retired.ask()).toEqual(refused("ASP_RECORD_UNFIT"))
		expect([retired.count("simulate"), retired.count("notes")]).toEqual([1, 0])

		const prior = await screened()
		prior.deps.setup!.rootRecord = async () => ({ ...rootOf(t.w), root: 5n, priorRoot: t.w.asp.record.root })
		expect((await prior.ask()).ok).toBe(true)

		// Fresh enough at the tip, ten seconds after it was signed, but past the margin at the anchor.
		const old = await transferWorld({ signedBefore: 650n })
		const late = await screened(old)
		late.tip.header = { globalVariables: { timestamp: old.w.request.asp!.liveness.signedAt + 10n } }
		expect(await late.ask()).toEqual(refused("ASP_RECORD_STALE"))
		expect([late.count("consent"), late.count("simulate"), late.count("notes")]).toEqual([1, 1, 0])
	})

	it("takes each held note of the label the transfer nullifies, past nullifiers of no note, and builds nothing when it nullifies none", async () => {
		const extra = await screened()
		extra.deps.simulate = async (tx) => {
			const s = await simulated(tx, t)
			return { ...s, effects: { ...s.effects, nullifiers: [...s.effects.nullifiers, Fr.random()] } }
		}
		expect((await extra.ask()).ok).toBe(true)

		const none = await screened()
		none.deps.simulate = async (tx) => {
			const s = await simulated(tx, t)
			return { ...s, effects: { ...s.effects, nullifiers: [s.effects.nullifiers[0]!, Fr.random()] } }
		}
		const owner = vi.spyOn(none.deps, "completeAddressOf")
		expect(await none.ask()).toEqual(refused("SPEND_NOT_BUILT"))
		expect(none.calls.at(-1)).toBe("notes")
		expect(owner).not.toHaveBeenCalled()
	})

	it("keys its kept entry by the record's canonical form: another spelling is answered from it, another signing builds afresh", async () => {
		const h = await screened()
		const first = await h.ask()
		const upper = recordWith((r) => Object.assign(r.signed, { signature: `0x${r.signed.signature.slice(2).toUpperCase()}` }))
		const respelled = transferIntent(t, "05", { record: JSON.stringify(JSON.parse(upper), null, 1) })
		expect(await h.ask(respelled)).toEqual(first)
		expect(h.count("simulate")).toBe(1)
		const resigned = transferIntent(t, "05", { record: recordOf(t.w, { signedAt: t.w.request.asp!.liveness.signedAt - 1n }) })
		expect((await h.ask(resigned)).ok).toBe(true)
		expect(h.count("simulate")).toBe(2)
	})
})

describe("sealSpend, a screened send from several labels and a screened exit", () => {
	let worlds: Record<"labels" | "oneExit" | "pairExit", TransferWorld>
	beforeAll(async () => {
		const [labels, oneExit, pairExit] = await Promise.all(
			(["labelsTransfer", "oneExit", "pairExit"] as const).map((shape) => transferWorld({ shape })),
		)
		worlds = { labels: labels!, oneExit: oneExit!, pairExit: pairExit! }
	})
	const shape = (p: { calls: { to: AztecAddress; name: string; args: Fr[] }[]; feePayer?: AztecAddress }) => [
		p.feePayer?.toString(),
		p.calls.map((c) => [c.to.toString(), c.name, c.args.map(String)]),
	]
	const partsIn = (world: TransferWorld) => (screenedIntent(world) as { parts: { label: string; amount: string }[] }).parts

	it("builds each with the shared builder along the record's paths, asks for every part, and seals a request the policy signs", async () => {
		const calls = { labels: "transfer_private_labels", oneExit: "exit_private", pairExit: "exit_private_pair" }
		for (const [kind, world] of Object.entries(worlds) as [keyof typeof calls, TransferWorld][]) {
			const h = await worldHarness(TEE, world)
			const result = await h.ask()
			if (!result.ok) throw new Error(`${kind} refused ${result.refusal}`)
			expect(
				result.tx.calls.map((c) => c.name),
				kind,
			).toContain(calls[kind])
			const asked = SpendIntentV1Schema.parse(screenedIntent(world))
			if (asked.kind === "ragequit" || asked.kind === "screened") throw new Error("not a screened spend of parts")
			const paths = new Map(
				world.w.request.asp!.members.map((m) => [
					m.label.toBigInt(),
					{ ...m.path, siblings: m.path.siblings.map((x) => x.toBigInt()) },
				]),
			)
			const { hub, token, portal } = world.w.core
			const expected = withOneOutputSeed(
				await screenedSpendCalls({ hub, token, portal }, asked, paths),
				AztecAddress.fromStringUnsafe(token),
				Fr.fromHexString(word("05")),
			)
			expect(shape(result.tx), kind).toEqual(shape(expected))
			const parts = asked.parts.map((p) => ({ label: p.label, amount: p.amount.toString() }))
			const what =
				asked.kind === "screened-labels"
					? { transferLabels: { to: asked.to, parts } }
					: { exitLabels: { payee: asked.payee, parts } }
			const owner = world.w.owner.address.toString()
			expect(h.consents, kind).toEqual([{ accounts: [owner], ...sealAndSend(world.w.core), ...what }])
			const request = await ValidityRequestV1Schema.parseAsync(JSON.parse(h.sealed[0]!.plaintext).params)
			const outputs = await outputsUnder(Fr.fromHexString(word("05")), world.w)
			const siloedNoteHashes = outputs.map((o) => new Fr(o.siloed).toString())
			expect(await checkValidity(request), kind).toEqual({ ...world.w.expected, siloedNoteHashes })
			expect([request.spends.length, request.asp?.members.length, request.exits], kind).toEqual([
				world.w.request.spends.length,
				world.w.request.asp?.members.length,
				world.w.request.exits,
			])
		}
	})

	it("refuses an exit to the portal or a send to an address off the curve before any read, and either with a label the record leaves out", async () => {
		let offCurve = 1n
		while (await AztecAddress.fromBigIntUnsafe(offCurve).isValid()) offCurve++
		const early: [TransferWorld, unknown][] = [
			[worlds.pairExit, screenedIntent(worlds.pairExit, "05", { payee: worlds.pairExit.w.core.portal })],
			[worlds.labels, screenedIntent(worlds.labels, "05", { to: new Fr(offCurve).toString() })],
		]
		for (const [world, i] of early) {
			const h = await worldHarness(TEE, world)
			expect(await h.ask(i), JSON.stringify(i).slice(0, 200)).toEqual(refused("INVALID_REQUEST"))
			expect(h.calls).toEqual([])
		}
		const unlisted = { label: new Fr(SECOND_LABEL + 0x1000n).toString(), amount: "10" }
		for (const world of [worlds.labels, worlds.pairExit]) {
			const [first] = partsIn(world)
			const h = await worldHarness(TEE, world)
			expect(await h.ask(screenedIntent(world, "05", { parts: [first, unlisted] }))).toEqual(refused("ASP_LABEL_UNLISTED"))
			expect(h.calls).toEqual(["endpoints", `readPin ${ENCLAVE}`, "tip"])
		}
	})

	it("keeps one entry per kind, payee or recipient, seed and ordered part list: the same intent is answered from it, any other builds afresh", async () => {
		const world = worlds.pairExit
		const h = await worldHarness(TEE, world)
		/** The screened call of each payload the wallet built and simulated, in order. */
		const built: (string | undefined)[] = []
		const simulate = h.deps.simulate
		h.deps.simulate = (tx, ...rest) => {
			built.push(tx.calls.find((c) => /^(transfer|exit)_private/.test(c.name))?.name)
			return simulate(tx, ...rest)
		}
		const first = await h.ask()
		expect(first.ok).toBe(true)
		expect(await h.ask(screenedIntent(world))).toEqual(first)
		const [a, b] = partsIn(world)
		const { payee: _, ...asExit } = screenedIntent(world) as Record<string, unknown>
		const to = (screenedIntent(worlds.labels) as { to: string }).to
		const others = [
			screenedIntent(world, "05", { parts: [a, { ...b!, amount: "9" }] }),
			screenedIntent(world, "05", { payee: `0x${"cc".repeat(20)}` }),
			screenedIntent(world, "06"),
			screenedIntent(world, "05", { parts: [a] }),
			{ ...asExit, kind: "screened-labels", to },
		]
		for (const i of others) await h.ask(i)
		expect(built).toEqual([
			"exit_private_pair",
			"exit_private_pair",
			"exit_private_pair",
			"exit_private_pair",
			"exit_private",
			"transfer_private_labels",
		])
	})
})

describe("KeptSpends", () => {
	const to = { tee: ENCLAVE, encKey: "k" }
	const entry = (slot: string, digest: Hex, expires = KEPT_SPEND_MS) => ({ slot, digest, expires, ...to }) as unknown as KeptSpend

	it("keeps 16 entries, the oldest evicted first, each until it expires, one per slot and one per digest, the newer winning", () => {
		const digest = (i: number) => word(i.toString(16).padStart(2, "0"))
		const kept = new KeptSpends()
		for (let i = 0; i < 16; i++) kept.keep(entry(`s${i}`, digest(i)), 0)
		kept.keep(entry("t", digest(0)), 0)
		kept.keep(entry("s9", digest(0x20)), 0)
		kept.keep(entry("s16", digest(16)), 0)
		const found = ["s0", "s1", "s2", "s9", "t", "s16"].map((slot) => kept.find(slot, to, 0)?.digest)
		expect(found).toEqual([undefined, undefined, digest(2), digest(0x20), digest(0), digest(16)])
		expect(kept.find("s2", to, KEPT_SPEND_MS)).toBeUndefined()
	})
})
