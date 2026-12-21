import { WalletSchema } from "@aztec-labs/aztec.js/wallet"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { TxHash } from "@aztec-labs/stdlib/tx"
import { OUTPUT_SEED_SLOT } from "@pp/bridge-core/artifacts"
import { registerWalletSchema, type SealSpendResult, SPEND_SEAL_REQUEST, type SpendWalletRefusal } from "@pp/bridge-core/wallet-schema"
import { LABEL, type RagequitWorld } from "@pp/tee-policy/fixtures/ragequit-world"
import type { SpentNote } from "@pp/tee-policy/policy-signer"
import { ValidityRequestV1Schema } from "@pp/tee-policy/requests"
import { checkValidity } from "@pp/tee-policy/validity"
import { getAddress, type Hex } from "viem"
import { beforeAll, describe, expect, it } from "vitest"
import { KEPT_SPEND_MS, type KeptSpend, KeptSpends, type SealSpendDeps } from "./seal-spend"
import { changeUnder, gate, harness as worldHarness, intent, keyAt, simulated, spendWorld, until, word } from "./spend-fixture"

const TEE = "0x00000000000000000000000000000000000000e1"
const ENCLAVE = getAddress(TEE)
const refused = (refusal: SpendWalletRefusal): SealSpendResult => ({ ok: false, refusal })
const harness = () => worldHarness(TEE)

let w: RagequitWorld
let spend: SpentNote
beforeAll(async () => {
	registerWalletSchema(WalletSchema)
	;({ w, spend } = await spendWorld())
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
		expect(h.consents).toEqual([{ accounts: [w.owner.address.toString()], tee: ENCLAVE, operation: "sealSpend", exit }])
		const [{ x, plaintext }] = h.sealed as [(typeof h.sealed)[number]]
		expect(x).toBe(word("11"))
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

	it("refuses an intent the schema or the deployment refuses, or a malformed enclave, before any read", async () => {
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
		const unregistered = await harness()
		unregistered.pins.push({ ok: false, refusal: "TEE_NOT_REGISTERED" })
		expect(await unregistered.ask()).toEqual(refused("TEE_NOT_REGISTERED"))
		expect(unregistered.calls).toEqual(["endpoints", `readPin ${ENCLAVE}`])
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
		const pair = [h.ask(intent("06")), h.ask(intent("06"))]
		await until(() => h.count("nhkOf") === 4)
		open()
		const [a, b] = await Promise.all(pair)
		expect(a?.ok).toBe(true)
		expect(b).toEqual(a)
		// The second never waited its turn, which would have read the pin again.
		expect([h.count("readPin"), h.count("simulate"), h.count("seal")]).toEqual([4, 2, 2])

		h.pins.push(keyAt(11n, "44"))
		expect((await h.ask()).ok).toBe(true)
		expect(h.sealed.map((s) => s.x)).toEqual([word("11"), word("11"), word("44")])

		h.clock.now = KEPT_SPEND_MS
		h.pins.push(keyAt(11n, "44"))
		await h.ask()
		expect(h.count("seal")).toBe(4)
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
