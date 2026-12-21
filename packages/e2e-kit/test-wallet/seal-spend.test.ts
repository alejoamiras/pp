import { L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { WalletSchema } from "@aztec-labs/aztec.js/wallet"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { SiblingPath } from "@aztec-labs/foundation/trees"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { ExecutionPayload } from "@aztec-labs/stdlib/tx"
import { outputRandomness } from "@pp/bridge-core"
import { labelledTokenArtifact, OUTPUT_SEED_SLOT, tokenBridgeHubArtifact } from "@pp/bridge-core/artifacts"
import type { TeePinResult } from "@pp/bridge-core/tee-pin"
import { OUTPUT_EFFECT_ID, type ValidityLink } from "@pp/bridge-core/validity-request"
import { registerWalletSchema, type SealSpendResult, SPEND_SEAL_REQUEST, type SpendWalletRefusal } from "@pp/bridge-core/wallet-schema"
import { ragequitContentV1 } from "@pp/bridge-spec"
import { noteHashNonce, uniqueNoteHash } from "@pp/bridge-spec/aztec/notes"
import { METADATA, REGISTER_AT, registerMessage } from "@pp/tee-policy/fixtures/claims-world"
import { LABEL, type RagequitWorld, ragequitWorld } from "@pp/tee-policy/fixtures/ragequit-world"
import { PRIVATE_BALANCES_SLOT, siloedLabelledNote } from "@pp/tee-policy/notes"
import type { SpentNote } from "@pp/tee-policy/policy-signer"
import { ValidityRequestV1Schema } from "@pp/tee-policy/requests"
import { checkValidity } from "@pp/tee-policy/validity"
import { bytesToHex, getAddress, type Hex } from "viem"
import { beforeAll, describe, expect, it } from "vitest"
import { appSession } from "./app-session"
import type { HeldNote } from "./debug-notes"
import { KEPT_SPEND_MS, type KeptSpend, KeptSpends, type SealSpendDeps, type SpendSimulation, SpendSeals, sealSpend } from "./seal-spend"
import type { ConsentRequest } from "./seal-validity"

const TEE = "0x00000000000000000000000000000000000000e1"
const ENCLAVE = getAddress(TEE)
const word = (b: string) => `0x${b.repeat(32)}` as Hex
const keyAt = (number: bigint, x = "11"): TeePinResult => ({
	ok: true,
	encKey: { x: word(x), y: word("22") },
	at: { number, hash: word("33") },
	local: true,
})
const PIN = {
	deployment: { chainId: 31337, factory: TEE, portal: TEE, asset: TEE, hub: word("01"), poolVault: TEE },
	pin: { teeRegistry: TEE, pcr0Hash: word("02"), teeL2Recipient: word("03") },
	l1Rpc: "http://127.0.0.1:8545",
} as const
const refused = (refusal: SpendWalletRefusal): SealSpendResult => ({ ok: false, refusal })

let w: RagequitWorld
let spend: SpentNote
let link: ValidityLink
let stored: HeldNote
beforeAll(async () => {
	registerWalletSchema(WalletSchema)
	w = await ragequitWorld({ hub: tokenBridgeHubArtifact, token: labelledTokenArtifact })
	spend = w.request.spends[0]!
	const { register, ...proof } = w.request.proof
	link = { core: w.core, proof, registerKey: await registerMessage(w.core, w.core.portal, METADATA), registerIndex: register.leafIndex }
	stored = { note: { owner: w.owner.address, label: spend.label, value: spend.value, randomness: spend.randomness }, t0: w.t0.txHash }
})

/** The world's change note, its randomness the token's first output under `seed`, and its siloed hash. */
async function changeUnder(seed: Fr) {
	const [change] = w.request.outputs
	const note = { ...change!, randomness: await outputRandomness(seed, 0) }
	const fields = { owner: note.owner, label: note.label.toBigInt(), value: note.value, randomness: note.randomness.toBigInt() }
	return { note, siloed: await siloedLabelledNote(fields, AztecAddress.fromStringUnsafe(w.core.token)) }
}

/**
 * What a simulation of `tx`, the world's ragequit, reports: the note's nullifier, the hash of its change under `tx`'s
 * output seed, and the hub's message.
 */
async function simulated(tx: ExecutionPayload): Promise<SpendSimulation> {
	const token = AztecAddress.fromStringUnsafe(w.core.token)
	const [seed] = tx.capsules.find((c) => c.storageSlot.equals(OUTPUT_SEED_SLOT))!.data
	const { note, siloed } = await changeUnder(seed!)
	const [exit] = w.request.exits
	const first = Fr.random()
	const noteNonce = await noteHashNonce({ firstNullifier: first.toBigInt(), noteIndex: 0 })
	const content = ragequitContentV1({ payee: exit!.payee, amount: exit!.parts[0]!.amount, label: LABEL })
	return {
		anchor: w.anchor,
		effects: {
			nullifiers: [first, Fr.fromHexString(w.expected.requiredNullifiers[0]!)],
			noteHashes: [new Fr(await uniqueNoteHash({ noteNonce, siloedNoteHash: siloed }))],
			l2ToL1Msgs: [
				{
					contractAddress: AztecAddress.fromStringUnsafe(w.core.hub),
					message: { recipient: EthAddress.fromString(w.core.portal), content: new Fr(content) },
				},
			],
		},
		offchainEffects: [
			{
				contractAddress: token,
				data: [
					OUTPUT_EFFECT_ID,
					note.owner.toField(),
					new Fr(PRIVATE_BALANCES_SLOT),
					note.randomness,
					note.label,
					new Fr(note.value),
				],
			},
		],
	}
}

/** The world's ragequit asked with `seed` as its output seed. */
const intent = (seed = "05", over: Record<string, unknown> = {}) => ({
	v: 1,
	kind: "ragequit",
	from: w.owner.address.toString(),
	exits: [{ payee: w.request.exits[0]!.payee, amount: "25", label: new Fr(LABEL).toString() }],
	outputSeed: word(seed),
	...over,
})

/** Resolves once `open` is called; every wait after that passes at once. */
function gate() {
	let open = () => {}
	const wait = new Promise<void>((r) => {
		open = r
	})
	return { wait, open: () => open() }
}

/** Returns once `cond` holds, letting the calls in flight run between checks. */
async function until(cond: () => boolean): Promise<void> {
	for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 1))
	if (!cond()) throw new Error("the condition never held")
}

/**
 * A wallet over the world's store, node and simulation, behind a frame endpoint: each step logs its call, a pin read
 * takes the next queued result (`keyAt(10n)` when none is), and `seal` records each recipient and plaintext.
 */
async function harness() {
	const calls: string[] = []
	const consents: ConsentRequest[] = []
	const sealed: { x: Hex; plaintext: string }[] = []
	const pins: TeePinResult[] = []
	const clock = { now: 0 }
	const node = {
		getTxReceipt: async () => ({ txHash: w.t0.txHash, txEffect: w.t0 }),
		getL1ToL2MessageMembershipWitness: async () => [
			REGISTER_AT,
			new SiblingPath(
				L1_TO_L2_MSG_TREE_HEIGHT,
				w.l1ToL2.path(REGISTER_AT).map((f) => f.toBuffer()),
			),
		],
	}
	const deps: SealSpendDeps = {
		setup: {
			pin: PIN,
			bridge: { hub: w.core.hub, token: w.core.token, portal: w.core.portal },
			link: async () => link,
			creation: async (_core, t0) => {
				calls.push("creation")
				return t0.equals(w.t0.txHash) ? spend.creation : Promise.reject(new Error("another t0"))
			},
		},
		endpoints: async () => {
			calls.push("endpoints")
			return { rollup: TEE, inbox: TEE, outbox: TEE, rollupVersion: w.core.rollupVersion }
		},
		readPin: async (_i, tee) => {
			calls.push(`readPin ${tee}`)
			return pins.shift() ?? keyAt(10n)
		},
		consent: async (c) => {
			calls.push("consent")
			consents.push(c)
			return true
		},
		held: async () => {
			calls.push("held")
			return [w.owner.address.toString()]
		},
		nhkOf: () => {
			calls.push("nhkOf")
			return w.nhkM
		},
		completeAddressOf: async () => w.owner,
		simulate: async (tx) => {
			calls.push("simulate")
			return simulated(tx)
		},
		notes: async () => {
			calls.push("notes")
			return [stored]
		},
		node: node as unknown as SealSpendDeps["node"],
		seal: async (recipient, plaintext) => {
			calls.push("seal")
			sealed.push({ x: bytesToHex(recipient.x), plaintext: new TextDecoder().decode(plaintext) })
			return { payload: Uint8Array.of(0xab, sealed.length), responseKey: new Uint8Array(16).fill(0xef) }
		},
		now: () => clock.now,
	}
	const seals = new SpendSeals()
	const session = await appSession({ [SPEND_SEAL_REQUEST]: (i: string, t: string) => sealSpend(i, t, deps, seals) })
	const ask = (i: unknown = intent(), tee = TEE) => session.sealSpendRequest(typeof i === "string" ? i : JSON.stringify(i), tee)
	const count = (call: string) => calls.filter((c) => c.startsWith(call)).length
	/** `simulate` parks every call until the gate opens. */
	const holdSimulation = () => {
		const g = gate()
		deps.simulate = async (tx) => {
			calls.push("simulate")
			await g.wait
			return simulated(tx)
		}
		return g.open
	}
	return { deps, calls, consents, sealed, pins, clock, ask, count, holdSimulation, appCall: session.appCall }
}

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
		const change = new Fr((await changeUnder(Fr.fromHexString(word("05")))).siloed).toString()
		expect(await checkValidity(request)).toEqual({ ...w.expected, siloedNoteHashes: [change] })
		expect(request.spends.map((s) => s.binder.nhkM.toString())).toEqual([w.nhkM.toString()])
	})

	it("asks consent before reading any account, and builds nothing for an account it does not hold or did not import for the bridge", async () => {
		const denied = await harness()
		denied.deps.consent = async () => {
			denied.calls.push("consent")
			return false
		}
		expect(await denied.ask()).toEqual(refused("CONSENT_DENIED"))
		expect(denied.calls).toEqual(["endpoints", `readPin ${ENCLAVE}`, "consent"])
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
		const failures: [string, (d: SealSpendDeps) => void, SpendWalletRefusal | undefined][] = [
			["nothing", () => {}, undefined],
			["the endpoints read", (d) => (d.endpoints = leaking), "L1_UNAVAILABLE"],
			["the account read", (d) => (d.held = leaking), "SPEND_NOT_BUILT"],
			["the pin read", (d) => (d.readPin = leaking), "L1_UNAVAILABLE"],
			["the simulation", (d) => (d.simulate = leaking), "SIMULATION_FAILED"],
			["the seal", (d) => (d.seal = leaking), "SPEND_NOT_BUILT"],
		]
		for (const [step, fail, code] of failures) {
			const h = await harness()
			fail(h.deps)
			const reply = (await h.appCall(SPEND_SEAL_REQUEST, JSON.stringify(intent()), TEE)) as { result?: SealSpendResult }
			expect(reply.result?.ok ? undefined : reply.result?.refusal, step).toBe(code)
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
