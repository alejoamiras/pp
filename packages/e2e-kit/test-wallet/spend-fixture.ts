/**
 * Test support for `sealSpendRequest` and the send-time check: the policy fixtures' ragequit and screened spend
 * worlds, a wallet's builder over its store, node and simulation behind a frame endpoint, and gates that hold a step
 * until a test opens them.
 */
import { L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { SiblingPath } from "@aztec-labs/foundation/trees"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { ExecutionPayload } from "@aztec-labs/stdlib/tx"
import { outputRandomness } from "@pp/bridge-core"
import { labelledTokenArtifact, OUTPUT_SEED_SLOT, tokenBridgeHubArtifact } from "@pp/bridge-core/artifacts"
import type { TeePinResult } from "@pp/bridge-core/tee-pin"
import { OUTPUT_EFFECT_ID, serializeSignedAspLists, type ValidityLink } from "@pp/bridge-core/validity-request"
import { SPEND_SEAL_REQUEST } from "@pp/bridge-core/wallet-schema"
import { aspLeaf, exitContentV1, ragequitContentV1 } from "@pp/bridge-spec"
import type { AspRecordV1 } from "@pp/bridge-spec/aztec/asp-record"
import { noteHashNonce, uniqueNoteHash } from "@pp/bridge-spec/aztec/notes"
import type { RootRecord } from "@pp/label-paths"
import { type ScreenedChange, type ScreenedWorld, screenedWorld } from "@pp/tee-policy/fixtures"
import { METADATA, REGISTER_AT, registerMessage } from "@pp/tee-policy/fixtures/claims-world"
import { LABEL, type RagequitWorld, ragequitWorld } from "@pp/tee-policy/fixtures/ragequit-world"
import { PRIVATE_BALANCES_SLOT, siloedLabelledNote } from "@pp/tee-policy/notes"
import type { CreatedNote, SpentNote } from "@pp/tee-policy/policy-signer"
import { bytesToHex, type Hex } from "viem"
import { appSession } from "./app-session"
import type { HeldNote } from "./debug-notes"
import { type SealSpendDeps, type SpendSimulation, SpendSeals, sealSpend } from "./seal-spend"
import type { ConsentRequest } from "./consent"

export const word = (b: string) => `0x${b.repeat(32)}` as Hex

export const keyAt = (number: bigint, x = "11"): TeePinResult => ({
	ok: true,
	encKey: { x: word(x), y: word("22") },
	at: { number, hash: word("33") },
	local: true,
})

const FILLER = "0x00000000000000000000000000000000000000e1"
const PIN = {
	deployment: { chainId: 31337, factory: FILLER, portal: FILLER, asset: FILLER, hub: word("01"), poolVault: FILLER },
	pin: { teeRegistry: FILLER, pcr0Hash: word("02"), teeL2Recipient: word("03") },
	l1Rpc: "http://127.0.0.1:8545",
} as const

/**
 * A policy world, its first spent note, the link of its request, that note as the wallet's store holds it, and every
 * note its request spends as the store holds them.
 */
export type SpendWorld<W extends RagequitWorld | ScreenedWorld = RagequitWorld> = {
	w: W
	spend: SpentNote
	link: ValidityLink
	stored: HeldNote
	held: HeldNote[]
}

/** The screened world's spend, and its signed record with the lists behind it in their wire form. */
export type TransferWorld = SpendWorld<ScreenedWorld> & { record: string }

async function worldOf<W extends RagequitWorld | ScreenedWorld>(w: W): Promise<SpendWorld<W>> {
	const spend = w.request.spends[0]!
	const { register, ...proof } = w.request.proof
	const link = {
		core: w.core,
		proof,
		registerKey: await registerMessage(w.core, w.core.portal, METADATA),
		registerIndex: register.leafIndex,
	}
	const held = w.request.spends.map((s) => ({
		note: { owner: w.owner.address, label: s.label, value: s.value, randomness: s.randomness },
		t0: w.t0.txHash,
	}))
	return { w, spend, link, stored: held[0]!, held }
}

const CLASSES = { hub: tokenBridgeHubArtifact, token: labelledTokenArtifact }
let main: SpendWorld | undefined

/** The ragequit world every helper here defaults to: its exit leaves change. */
export async function spendWorld(): Promise<SpendWorld> {
	main ??= await worldOf(await ragequitWorld(CLASSES))
	return main
}

/** A world whose exit spends the whole note, so its request makes no output and its body does not depend on the seed. */
export async function spendWorldWithoutChange(): Promise<SpendWorld> {
	const { spend } = await spendWorld()
	return worldOf(await ragequitWorld(CLASSES, { amounts: [spend.value] }))
}

function loaded(): SpendWorld {
	if (!main) throw new Error("spendWorld() has not run")
	return main
}

/** The screened world's lists, which its record's roots commit to: the pool holds the world's label between two others. */
const listsOf = (w: ScreenedWorld) => ({
	pool: [3n, ...new Set(w.request.spends.map((s) => s.label.toBigInt())), 7n].map(aspLeaf),
	birth: [11n, 12n].map(aspLeaf),
})

/**
 * The record `w` signed, in the wire form a page passes on; with `over`, its signing time or words changed and signed
 * again by the deployment's ASP key.
 */
export function recordOf(w: ScreenedWorld, over: { signedAt?: bigint; record?: Partial<AspRecordV1> } = {}): string {
	const liveness = w.request.asp!.liveness
	const record = { ...liveness.record, ...over.record }
	const signedAt = over.signedAt ?? liveness.signedAt
	const resigned = over.signedAt !== undefined || over.record !== undefined
	const signed = resigned ? { record, signedAt, signature: w.asp.sign(record, signedAt) } : liveness
	return serializeSignedAspLists({ signed, lists: listsOf(w) })
}

/**
 * The screened world whose transfer pays fixture account 1 out of the owner's one note, its change back to the owner,
 * under a record the deployment's ASP key signed; `change` as `screenedWorld` takes it, its `shape` another spend.
 */
export async function transferWorld(change: ScreenedChange = {}): Promise<TransferWorld> {
	const w = await screenedWorld(CLASSES, { shape: "transfer", ...change })
	return { ...(await worldOf(w)), record: recordOf(w) }
}

/** The registry's record that names `w`'s root, as label-paths reads it. */
export const rootOf = (w: ScreenedWorld): RootRecord => {
	const { pool, birth } = listsOf(w)
	return { ...w.asp.record, poolSize: BigInt(pool.length), birthSize: BigInt(birth.length) }
}

/** `output` as the token writes it at `index` under `seed`, and its siloed hash. */
async function underSeed(output: CreatedNote, seed: Fr, index: number, token: string) {
	const note = { ...output, randomness: await outputRandomness(seed, index) }
	const fields = { owner: note.owner, label: note.label.toBigInt(), value: note.value, randomness: note.randomness.toBigInt() }
	return { note, siloed: await siloedLabelledNote(fields, AztecAddress.fromStringUnsafe(token)) }
}

/** The world's change note under `seed`, the token's first output, and its siloed hash; `undefined` when it makes none. */
export async function changeUnder(seed: Fr, { w } = loaded()) {
	const [change] = w.request.outputs
	return change && underSeed(change, seed, 0, w.core.token)
}

/** Each output of `w`'s request as the token writes it under `seed`, in order, with its siloed hash. */
export const outputsUnder = (seed: Fr, w: RagequitWorld | ScreenedWorld) =>
	Promise.all(w.request.outputs.map((o, i) => underSeed(o, seed, i, w.core.token)))

/** The offchain effect by which the token reports `note` as an output. */
const outputEffect = (token: AztecAddress, note: CreatedNote) => ({
	contractAddress: token,
	data: [OUTPUT_EFFECT_ID, note.owner.toField(), new Fr(PRIVATE_BALANCES_SLOT), note.randomness, note.label, new Fr(note.value)],
})

const seedOf = (tx: ExecutionPayload): Fr => tx.capsules.find((c) => c.storageSlot.equals(OUTPUT_SEED_SLOT))!.data[0]!

/**
 * What a simulation of `tx`, the world's screened spend, reports: each note's nullifier, each output's hash under `tx`'s
 * output seed in order, and the hub's message for each exit.
 */
async function transferSimulated(tx: ExecutionPayload, { w }: SpendWorld<ScreenedWorld>): Promise<SpendSimulation> {
	const token = AztecAddress.fromStringUnsafe(w.core.token)
	const outputs = await outputsUnder(seedOf(tx), w)
	const first = Fr.random()
	const unique = async ({ siloed }: { siloed: bigint }, noteIndex: number) =>
		new Fr(
			await uniqueNoteHash({
				noteNonce: await noteHashNonce({ firstNullifier: first.toBigInt(), noteIndex }),
				siloedNoteHash: siloed,
			}),
		)
	return {
		anchor: w.anchor,
		effects: {
			nullifiers: [first, ...w.expected.requiredNullifiers.map((n) => Fr.fromHexString(n))],
			noteHashes: await Promise.all(outputs.map(unique)),
			l2ToL1Msgs: w.request.exits.map((e) => {
				const content = exitContentV1({ payee: e.payee, amount: e.parts.reduce((sum, p) => sum + p.amount, 0n) })
				return {
					contractAddress: AztecAddress.fromStringUnsafe(w.core.hub),
					message: { recipient: EthAddress.fromString(w.core.portal), content: new Fr(content) },
				}
			}),
		},
		offchainEffects: outputs.map(({ note }) => outputEffect(token, note)),
	}
}

const isTransfer = (world: SpendWorld<RagequitWorld | ScreenedWorld>): world is SpendWorld<ScreenedWorld> =>
	world.w.request.kind === "screened"

/**
 * What a simulation of `tx`, the world's ragequit, reports: the note's nullifier, the hash of its change under `tx`'s
 * output seed, and the hub's message.
 */
export async function simulated(
	tx: ExecutionPayload,
	world: SpendWorld<RagequitWorld | ScreenedWorld> = loaded(),
): Promise<SpendSimulation> {
	if (isTransfer(world)) return transferSimulated(tx, world)
	const { w } = world as SpendWorld
	const token = AztecAddress.fromStringUnsafe(w.core.token)
	const change = await changeUnder(seedOf(tx), world as SpendWorld)
	const [exit] = w.request.exits
	const first = Fr.random()
	const noteNonce = await noteHashNonce({ firstNullifier: first.toBigInt(), noteIndex: 0 })
	const content = ragequitContentV1({ payee: exit!.payee, amount: exit!.parts[0]!.amount, label: LABEL })
	const { note, siloed } = change ?? {}
	return {
		anchor: w.anchor,
		effects: {
			nullifiers: [first, Fr.fromHexString(w.expected.requiredNullifiers[0]!)],
			noteHashes: siloed === undefined ? [] : [new Fr(await uniqueNoteHash({ noteNonce, siloedNoteHash: siloed }))],
			l2ToL1Msgs: [
				{
					contractAddress: AztecAddress.fromStringUnsafe(w.core.hub),
					message: { recipient: EthAddress.fromString(w.core.portal), content: new Fr(content) },
				},
			],
		},
		offchainEffects: note ? [outputEffect(token, note)] : [],
	}
}

/** The world's ragequit asked with `seed` as its output seed. */
export const intent = (seed = "05", over: Record<string, unknown> = {}, { w } = loaded()) => {
	const [exit] = w.request.exits
	return {
		v: 1,
		kind: "ragequit",
		from: w.owner.address.toString(),
		exits: [{ payee: exit!.payee, amount: exit!.parts[0]!.amount.toString(), label: new Fr(LABEL).toString() }],
		outputSeed: word(seed),
		...over,
	}
}

/** The world's transfer asked with `seed` as its output seed. */
export const transferIntent = (world: TransferWorld, seed = "05", over: Record<string, unknown> = {}) => {
	const { w, record } = world
	const [paid] = w.request.outputs
	return {
		v: 1,
		kind: "screened",
		from: w.owner.address.toString(),
		to: paid!.owner.toString(),
		amount: paid!.value.toString(),
		label: paid!.label.toString(),
		outputSeed: word(seed),
		record,
		...over,
	}
}

const partsOf = (parts: readonly { label: Fr; amount: bigint }[]) =>
	parts.map((p) => ({ label: p.label.toString(), amount: p.amount.toString() }))

/**
 * The world's screened spend asked with `seed` as its output seed: a one-label transfer as `transferIntent`, a transfer
 * from several labels to the one recipient, or the world's one exit.
 */
export const screenedIntent = (world: TransferWorld, seed = "05", over: Record<string, unknown> = {}) => {
	const { w, record } = world
	const asked = { v: 1, from: w.owner.address.toString(), outputSeed: word(seed), record }
	const [exit] = w.request.exits
	if (exit) return { ...asked, kind: "screened-exit", payee: exit.payee, parts: partsOf(exit.parts), ...over }
	const paid = w.request.outputs.filter((o) => !o.owner.equals(w.owner.address))
	if (paid.length === 1) return transferIntent(world, seed, over)
	const parts = partsOf(paid.map((o) => ({ label: o.label, amount: o.value })))
	return { ...asked, kind: "screened-labels", to: paid[0]!.owner.toString(), parts, ...over }
}

/** Resolves once `open` is called; every wait after that passes at once. */
export function gate() {
	let open = () => {}
	const wait = new Promise<void>((r) => {
		open = r
	})
	return { wait, open: () => open() }
}

/** Returns once `cond` holds, letting the calls in flight run between checks. */
export async function until(cond: () => boolean): Promise<void> {
	for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 1))
	if (!cond()) throw new Error("the condition never held")
}

/**
 * A wallet's builder over the world's store, node and simulation, behind a frame endpoint, asking `tee` by default:
 * each step logs its call, a pin read takes the next queued result (`keyAt(10n)` when none is), and `seal` records each
 * recipient and plaintext.
 */
export async function harness(tee: string, world: SpendWorld<RagequitWorld | ScreenedWorld> = loaded()) {
	const { w, spend, link, held } = world
	const calls: string[] = []
	const consents: ConsentRequest[] = []
	const sealed: { x: Hex; y: Hex; plaintext: string }[] = []
	const pins: TeePinResult[] = []
	const clock = { now: 0 }
	let handles = 0
	/** The chain's latest block as the node reports it; a test moves its time. */
	const tip: { header: { globalVariables: { timestamp: bigint } } } = { header: w.anchor }
	const node = {
		getBlockData: async () => {
			calls.push("tip")
			return tip
		},
		getTxReceipt: async () => ({ txHash: w.t0.txHash, txEffect: w.t0 }),
		getL1ToL2MessageMembershipWitness: async (): Promise<[bigint, SiblingPath<typeof L1_TO_L2_MSG_TREE_HEIGHT>]> => [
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
			feePayer: word("fe"),
			link: async () => link,
			creation: async (_core, t0) => {
				calls.push("creation")
				return t0.equals(w.t0.txHash) ? spend.creation : Promise.reject(new Error("another t0"))
			},
			rootRecord: async () => {
				calls.push("rootRecord")
				return isTransfer(world) ? rootOf(world.w) : Promise.reject(new Error("a ragequit reads no registry"))
			},
		},
		endpoints: async () => {
			calls.push("endpoints")
			return { rollup: FILLER, inbox: FILLER, outbox: FILLER, rollupVersion: w.core.rollupVersion }
		},
		readPin: async (_i, enclave) => {
			calls.push(`readPin ${enclave}`)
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
			return simulated(tx, world)
		},
		notes: async () => {
			calls.push("notes")
			return held
		},
		node: node as unknown as SealSpendDeps["node"],
		seal: async (recipient, plaintext) => {
			calls.push("seal")
			sealed.push({ x: bytesToHex(recipient.x), y: bytesToHex(recipient.y), plaintext: new TextDecoder().decode(plaintext) })
			// Each seal's own response key, so an answer sealed under another's does not open.
			return { payload: Uint8Array.of(0xab, sealed.length), responseKey: new Uint8Array(16).fill(0xef).fill(sealed.length, 0, 1) }
		},
		now: () => clock.now,
		handle: () => new Uint8Array(16).fill(++handles),
	}
	const seals = new SpendSeals()
	const session = await appSession({ [SPEND_SEAL_REQUEST]: (i: string, t: string) => sealSpend(i, t, deps, seals) })
	const asked = isTransfer(world) ? screenedIntent(world as TransferWorld) : intent("05", {}, world as SpendWorld)
	const ask = (i: unknown = asked, to = tee) => session.sealSpendRequest(typeof i === "string" ? i : JSON.stringify(i), to)
	const count = (call: string) => calls.filter((c) => c.startsWith(call)).length
	/** `simulate` parks every call until the gate opens. */
	const holdSimulation = () => {
		const g = gate()
		deps.simulate = async (tx) => {
			calls.push("simulate")
			await g.wait
			return simulated(tx, world)
		}
		return g.open
	}
	return { deps, seals, node, tip, calls, consents, sealed, pins, clock, ask, count, holdSimulation, appCall: session.appCall }
}
