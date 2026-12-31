import { NO_WAIT } from "@aztec-labs/aztec.js/contracts"
import { WalletSchema } from "@aztec-labs/aztec.js/wallet"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import type { Logger } from "@aztec-labs/foundation/log"
import {
	type ContractArtifact,
	encodeArguments,
	FunctionCall,
	FunctionSelector,
	getAllFunctionAbis,
	getFunctionReturnType,
} from "@aztec-labs/stdlib/abi"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { Gas, GasSettings } from "@aztec-labs/stdlib/gas"
import { computeCalldataHash } from "@aztec-labs/stdlib/hash"
import { PublicCallRequest } from "@aztec-labs/stdlib/kernel"
import type { PrivateLog } from "@aztec-labs/stdlib/logs"
import { Capsule, ExecutionPayload, PendingTxReceipt, PublicCallRequestWithCalldata, type Tx, TxHash } from "@aztec-labs/stdlib/tx"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "@pp/bridge-core/artifacts"
import {
	type SimulatedEffects,
	VALIDITY_ANCHOR_SLOT,
	VALIDITY_PAYLOAD_SLOT,
	validityCapsule,
	validityFromCapsule,
	withS1,
} from "@pp/bridge-core/validity-request"
import { MAX_SEALED_ANSWER_CHARS, registerWalletSchema, SPEND_SEND_SEALED, type SendSealedSpendResult } from "@pp/bridge-core/wallet-schema"
import { exitContentV1 } from "@pp/bridge-spec"
import { validityLogsV1, validitySiloedTagV1 } from "@pp/bridge-spec/aztec/da"
import { registerSignerLeaf } from "@pp/bridge-spec/aztec/register-signer"
import { publishedValidityV1, type ValidityBodyV1, type ValidityV1, validityDigestV1 } from "@pp/bridge-spec/aztec/validity"
import type { ScreenedWorld } from "@pp/tee-policy/fixtures"
import { LABEL, type RagequitWorld } from "@pp/tee-policy/fixtures/ragequit-world"
import { privateLog } from "@pp/tee-policy/fixtures/synthetic"
import type { SignedValidityV1 } from "@pp/tee-policy/policy-signer"
import { ValidityRequestV1Schema } from "@pp/tee-policy/requests"
import { checkValidity } from "@pp/tee-policy/validity"
import type { Hex } from "viem"
import { generatePrivateKey, privateKeyToAccount, sign } from "viem/accounts"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { appSession } from "./app-session"
import { hubPublicCall } from "./hub-calls"
import { KEPT_SPEND_MS, type KeptSpend } from "./seal-spend"
import { SEND_DEADLINE_MS, SendSlot } from "./send-slot"
import {
	gate,
	harness,
	intent,
	type SpendWorld,
	screenedIntent,
	simulated,
	spendWorld,
	spendWorldWithoutChange,
	type TransferWorld,
	transferWorld,
	word,
} from "./spend-fixture"
import { SEALED_OUTCOMES, SpendSends } from "./spend-sends"
import { TestWallet } from "./wallet"

/**
 * The enclave: a key of the test's own, registered at `LEAF` on `REGISTRY`, the last leaf both worlds' anchors hold
 * (each L1→L2 tree ends at its own registration).
 */
const KEY = generatePrivateKey()
const TEE = privateKeyToAccount(KEY).address
const LEAF = 5n
/** `KEY`'s `register_signer` leaf for `w`'s link at `index`. */
const signerLeafAt = async (w: { core: Parameters<typeof registerSignerLeaf>[0] }, index: bigint) =>
	(await registerSignerLeaf(w.core, Buffer.from(privateKeyToAccount(KEY).publicKey.slice(4), "hex"), index)).toString() as Hex
const REGISTRY: Hex = "0x7e00000000000000000000000000000000000007"
const SENT = "sent"

const silent = new Proxy({}, { get: () => () => {} }) as Logger

beforeAll(async () => {
	registerWalletSchema(WalletSchema)
	await spendWorld()
})

/** `p`'s value, or `"pending"` when it has not settled within `ms`. */
const soon = <T>(p: Promise<T>, ms = 3_000): Promise<T | "pending"> =>
	Promise.race([p, new Promise<"pending">((r) => setTimeout(() => r("pending"), ms))])

/** Returns once `cond` holds, letting the calls in flight run between checks. */
async function waitFor(cond: () => boolean, ms = 10_000): Promise<void> {
	for (const end = Date.now() + ms; !cond(); ) {
		if (Date.now() > end) throw new Error("the condition never held")
		await new Promise((r) => setTimeout(r, 2))
	}
}

/** A deadline timer the test advances by hand. */
function manualTimer() {
	let now = 0
	let ids = 0
	const armed = new Map<number, { at: number; fire: () => void }>()
	return {
		set: (fire: () => void, ms: number) => {
			armed.set(++ids, { at: now + ms, fire })
			return ids
		},
		clear: (id: unknown) => {
			armed.delete(id as number)
		},
		/** How many deadlines are set and not yet cleared or fired. */
		armed: () => armed.size,
		advance(ms: number) {
			now += ms
			for (const [id, t] of [...armed]) {
				if (t.at > now) continue
				armed.delete(id)
				t.fire()
			}
		},
	}
}

/** A call to `name` on `to` as aztec.js writes it, with no arguments: the check reads only its address and selector. */
async function call(artifact: ContractArtifact, to: AztecAddress, name: string): Promise<FunctionCall> {
	const fn = getAllFunctionAbis(artifact).find((f) => f.name === name)!
	const selector = await FunctionSelector.fromNameAndParameters(fn.name, fn.parameters)
	const { functionType: type, isStatic } = fn
	return FunctionCall.from({ name, to, selector, type, hideMsgSender: false, isStatic, args: [], returnType: getFunctionReturnType(fn) })
}

/**
 * The public `name` of `artifact` (the hub's by default) at `to`, enqueued with `args`; `calldata` rewrites what the
 * transaction carries, after its hash is taken.
 */
async function enqueued(to: AztecAddress, name: string, args: unknown[], calldata = (c: Fr[]) => c, artifact = tokenBridgeHubArtifact) {
	const fn = getAllFunctionAbis(artifact).find((f) => f.name === name)!
	const data = [(await FunctionSelector.fromNameAndParameters(fn.name, fn.parameters)).toField(), ...encodeArguments(fn, args)]
	return new PublicCallRequestWithCalldata(new PublicCallRequest(to, to, false, await computeCalldataHash(data)), calldata(data))
}

/** A public call to `to` carrying `data` under its own hash. */
const publicCall = async (to: AztecAddress, data: Fr[]) =>
	new PublicCallRequestWithCalldata(new PublicCallRequest(to, to, false, await computeCalldataHash(data)), data)

/** The private logs the token emits for `s1`, under its tag. */
async function s1Logs(s1: ValidityV1, token: Hex): Promise<PrivateLog[]> {
	const tag = await validitySiloedTagV1(token)
	return (await validityLogsV1(s1)).map((l) => privateLog([tag, ...l.slice(1)]))
}

/** `body` signed by `key`, as the enclave's answer carries it. */
async function signedBy(body: ValidityBodyV1, key: Hex = KEY): Promise<SignedValidityV1> {
	const signature = await sign({ hash: validityDigestV1(body), privateKey: key, to: "hex" })
	return { ...body, signer: privateKeyToAccount(key).address, signature }
}

/** `body` signed by `key` and published at `leaf`, as the wallet publishes the enclave's answer. */
const signedS1 = async (body: ValidityBodyV1, key: Hex = KEY, leaf = LEAF): Promise<ValidityV1> =>
	publishedValidityV1(await signedBy(body, key), leaf)

/** The envelope's response label. The suite may not load the enclave's half of the envelope, so it seals as that does. */
const RESPONSE_AAD = new TextEncoder().encode("pp.bridge.v1/resp")

/**
 * `value` as the enclave's front hands back its answer to `entry`'s request: its JSON then `pad`, sealed under the
 * entry's response key as `nonce ‖ AES-128-GCM ciphertext+tag`, in standard base64.
 */
async function answerTo(entry: Pick<KeptSpend, "responseKey">, value: unknown, pad = ""): Promise<string> {
	const key = await crypto.subtle.importKey("raw", Uint8Array.from(entry.responseKey), "AES-GCM", false, ["encrypt"])
	const iv = crypto.getRandomValues(new Uint8Array(12))
	const plaintext = new TextEncoder().encode(jsonStringify(value) + pad)
	const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: RESPONSE_AAD }, key, plaintext)
	return Buffer.from([...iv, ...new Uint8Array(sealed)]).toString("base64")
}

type Proven = { enqueued?: PublicCallRequestWithCalldata[]; logs?: PrivateLog[]; effects?: SimulatedEffects }

/** A proven transaction as the wallet reads one: its hash, gas, enqueued public calls, private logs and effects. */
function provenTx({ enqueued = [], logs = [], effects }: Proven): Tx {
	const hash = TxHash.random()
	const e = effects ?? { nullifiers: [Fr.random()], noteHashes: [], l2ToL1Msgs: [] }
	return {
		getTxHash: () => hash,
		getGasSettings: () => GasSettings.empty(),
		getPublicCallRequestsWithCalldata: () => enqueued,
		data: {
			getNonEmptyNullifiers: () => e.nullifiers,
			getNonEmptyNoteHashes: () => e.noteHashes,
			getNonEmptyL2ToL1Msgs: () => e.l2ToL1Msgs,
			getNonEmptyPrivateLogs: () => logs,
		},
	} as unknown as Tx
}

type AnyWorld = SpendWorld<RagequitWorld | ScreenedWorld>

/** The hub's ticket and the token's checked burn a screened exit of `w` enqueues. */
async function exitCalls(w: ScreenedWorld) {
	const hub = AztecAddress.fromStringUnsafe(w.core.hub)
	const token = AztecAddress.fromStringUnsafe(w.core.token)
	const [exit] = w.request.exits
	const amount = exit!.parts.reduce((sum, p) => sum + p.amount, 0n)
	const root = w.request.asp!.liveness.record.root
	return {
		ticket: await enqueued(hub, "_exit_ticket", [token, EthAddress.fromString(exit!.payee), amount]),
		burn: await enqueued(token, "finish_checked_burn", [new Fr(root)], undefined, labelledTokenArtifact),
	}
}

const SCREENED_CALLS = ["transfer_private", "transfer_private_labels", "exit_private", "exit_private_pair"]

/**
 * What proving `payload` makes, as the chain would: a call to the hub's `ragequit` enqueues its `_ragequit_ticket` and
 * makes the world's effects under the payload's seed, and so does a screened spend's call but for the ticket, an exit
 * enqueuing its own ticket and checked burn instead; a validity capsule publishes its S1 under the token's tag.
 */
async function proofOf(payload: ExecutionPayload, world: AnyWorld): Promise<Tx> {
	const { w } = world
	const hub = AztecAddress.fromStringUnsafe(w.core.hub)
	const ragequit = payload.calls.some((c) => c.to.equals(hub) && c.name === "ragequit")
	const screened = payload.calls.some((c) => SCREENED_CALLS.includes(c.name))
	const capsule = payload.capsules.find((c) => c.storageSlot.equals(VALIDITY_PAYLOAD_SLOT))
	const s1 = capsule && validityFromCapsule(capsule.data)
	const logs = s1 ? await s1Logs(s1, w.core.token) : []
	if (screened && w.request.kind === "screened") {
		const exiting = w.request.exits.length > 0 ? await exitCalls(w as ScreenedWorld) : undefined
		const enqueued = exiting ? [exiting.burn, exiting.ticket] : []
		return provenTx({ enqueued, logs, effects: (await simulated(payload, world)).effects })
	}
	if (!ragequit) return provenTx({ logs })
	const ticket = await enqueued(hub, "_ragequit_ticket", ticketArgs(world as SpendWorld))
	return provenTx({ enqueued: [ticket], logs, effects: (await simulated(payload, world)).effects })
}

const ticketArgs = ({ w }: SpendWorld) => {
	const [exit] = w.request.exits
	return [AztecAddress.fromStringUnsafe(w.core.token), EthAddress.fromString(exit!.payee), exit!.parts[0]!.amount, LABEL]
}

type Step = "simulate" | "prove" | "l1" | "witness" | "transport" | "receipt"

/**
 * A test wallet of the `full` profile on a policy generation (unless `policy` is false), whose sends run the SDK's own
 * `sendTx` over fakes, behind a frame endpoint. Each step can be held until the test opens it, or fail once with any
 * value: the simulation, the proof, the S1's registration reads, stage (b)'s witness read, the node transport and the
 * receipt wait. Its builder (`seal`) keeps its entries where the check finds them.
 */
async function sendHarness<W extends RagequitWorld | ScreenedWorld = RagequitWorld>(o: { policy?: boolean; world?: SpendWorld<W> } = {}) {
	const world = (o.world ?? (await spendWorld())) as SpendWorld<W>
	const { w } = world
	const seal = await harness(TEE, world)
	const hub = AztecAddress.fromStringUnsafe(w.core.hub)
	const token = AztecAddress.fromStringUnsafe(w.core.token)
	const steps: Step[] = []
	const held = new Map<Step, Promise<void>>()
	const failing = new Map<Step, unknown>()
	const pass = async (step: Step) => {
		steps.push(step)
		await held.get(step)
		if (!failing.has(step)) return
		const e = failing.get(step)
		failing.delete(step)
		throw e
	}
	const transported: Tx[] = []
	const node = {
		sendTx: async (tx: Tx) => {
			await pass("transport")
			transported.push(tx)
		},
		getTxReceipt: async () => {
			await pass("receipt")
			throw new Error("the receipt wait failed")
		},
		getL1ToL2MessageMembershipWitness: async (...a: Parameters<typeof seal.node.getL1ToL2MessageMembershipWitness>) => {
			await pass("witness")
			return seal.node.getL1ToL2MessageMembershipWitness(...a)
		},
	}
	const prover = { prove: (payload: ExecutionPayload) => proofOf(payload, world) }
	/** Proofs the prover finished, so a fixture that throws reads as no proof. */
	let proofs = 0
	const proven = (tx: Tx) => ({
		getOffchainEffects: () => [],
		publicInputs: { constants: { anchorBlockHeader: { globalVariables: { timestamp: 0n } } } },
		toTx: async () => tx,
	})
	const pxe = {
		sync: async () => {},
		proveTx: async (payload: ExecutionPayload) => {
			await pass("prove")
			const tx = await prover.prove(payload)
			proofs++
			return proven(tx)
		},
	}
	const wallet = new TestWallet(pxe as never, node as never, {} as never, {} as never, silent)
	wallet.profile = "full"
	const simulation = {
		privateExecutionResult: { entrypoint: { offchainEffects: [], nestedExecutionResults: [] } },
		gasUsed: { totalGas: Gas.empty(), teardownGas: Gas.empty() },
	}
	Object.assign(wallet, {
		completeFeeOptions: async () => ({ gasSettings: GasSettings.empty() }),
		simulateViaEntrypoint: async () => {
			await pass("simulate")
			return simulation
		},
		getMaxTxGasLimits: async () => new Gas(1 << 30, 1 << 30),
		// The fake prover reads the payload the request carries.
		createTxExecutionRequestFromPayloadAndFee: async (payload: ExecutionPayload) => payload,
	})
	const registered = { key: await signerLeafAt(w, LEAF), index: LEAF }
	const reader = {
		readContract: async () => {
			await pass("l1")
			return [registered.key, registered.index]
		},
	}
	const timer = manualTimer()
	const setup = {
		hub,
		token,
		teeRegistry: REGISTRY,
		l1: () => reader as never,
		node,
		kept: seal.seals.kept,
		recipient: () => seal.seals.recipient,
		now: () => seal.clock.now,
	}
	const internals = wallet as unknown as { observeSubmissions(): void; sends: SpendSends | null }
	internals.observeSubmissions()
	internals.sends = o.policy === false ? null : new SpendSends(setup, new SendSlot(timer))
	const entered = [vi.spyOn(wallet, "sendTx"), vi.spyOn(wallet, "sendSealedSpend")]
	const session = await appSession(wallet)

	/** The page's `sendTx` through the frame's handler: `SENT`, or the exact message it failed with. */
	const send = async (payload: ExecutionPayload, opts: Record<string, unknown> = {}) => {
		const reply = (await session.appCall("sendTx", payload, { from: w.owner.address, wait: NO_WAIT, ...opts })) as { error?: string }
		return reply.error ?? SENT
	}
	/** The page's `sendSealedSpend` through the frame's handler: its result, or the handler's error. */
	const sealedCall = async (handle: string, answer: string) =>
		(await session.appCall(SPEND_SEND_SEALED, handle, answer)) as { result?: SendSealedSpendResult; error?: string }
	/** `sealedCall` as one word: `SENT`, the refusal, or the handler's error. */
	const sendSealed = async (handle: string, answer: string) => {
		const { result, error } = await sealedCall(handle, answer)
		return result ? (result.ok ? SENT : result.refusal) : (error ?? "no result")
	}
	/** Holds every call of `step` until the returned function runs. */
	const hold = (step: Step) => {
		const g = gate()
		held.set(step, g.wait)
		return () => {
			held.delete(step)
			g.open()
		}
	}
	const count = (step: Step) => steps.filter((s) => s === step).length
	/**
	 * Seals the world's spend for `seed`: its handle and kept entry, the body the policy signs for its request, the
	 * enclave's answer signed by `signs` and sealed under the entry's key, and the S1 the wallet publishes from a good one
	 * and the payload with it, which the page's `sendTx` is refused.
	 */
	const sealed = async (seed = "05", signs: (body: ValidityBodyV1) => Promise<SignedValidityV1> = signedBy) => {
		const asked =
			w.request.kind === "screened"
				? screenedIntent(world as unknown as TransferWorld, seed)
				: intent(seed, {}, world as unknown as SpendWorld)
		const sealedSpend = await seal.ask(asked)
		if (!sealedSpend.ok) throw new Error(`refused ${sealedSpend.refusal}`)
		const { handle } = sealedSpend
		const entry = seal.seals.kept.byHandle(handle, seal.clock.now)!
		// The request as the enclave parses it out of the sealed plaintext.
		const request = await ValidityRequestV1Schema.parseAsync(JSON.parse(jsonStringify(entry.request)))
		const body = await checkValidity(request)
		const signed = await signs(body)
		const s1 = await signedS1(body)
		const tx = sealedSpend.tx as ExecutionPayload
		const answer = await answerTo(entry, { ok: true, result: signed })
		return { handle, entry, body, signed, answer, s1, tx, payload: await withS1(tx, token, s1, w.anchor) }
	}
	/** Whether the kept map no longer holds `entry`. */
	const dropped = (entry: KeptSpend) => seal.seals.kept.byHandle(entry.handle, seal.clock.now) !== entry
	const ordinary = async () => new ExecutionPayload([await call(labelledTokenArtifact, token, "emit_validity")], [], [])
	return {
		world,
		seal,
		wallet,
		hub,
		token,
		steps,
		failing,
		prover,
		registered,
		timer,
		transported,
		send,
		sealedCall,
		sendSealed,
		hold,
		count,
		proved: () => proofs,
		sealed,
		dropped,
		ordinary,
		reached: (step: Step, n = 1) => waitFor(() => count(step) >= n),
		/** Returns once the page's `sendTx` and `sendSealedSpend` were entered `n` times in all. */
		entered: (n: number) => waitFor(() => entered.reduce((sum, spy) => sum + spy.mock.calls.length, 0) >= n),
		submitted: () => [wallet.submitted.length, transported.length],
	}
}

type Harness = Awaited<ReturnType<typeof sendHarness>>
type Sealed = Awaited<ReturnType<Harness["sealed"]>>

/** `reply` is `code`, nothing reached the node, and, when the check found `entry`, it is no longer kept. */
function refused(h: Harness, reply: string, code: string, entry?: KeptSpend) {
	expect(reply).toBe(code)
	expect(h.submitted()).toEqual([0, 0])
	if (entry) expect(h.dropped(entry)).toBe(true)
}

describe("the send slot", { timeout: 30_000 }, () => {
	it("refuses every waiting send and a new one as stuck once an ordinary send passes its deadline, refuses its late proof, and frees the slot when it settles", async () => {
		const h = await sendHarness()
		const ordinary = await h.ordinary()
		const prove = h.hold("prove")
		const late = h.send(ordinary)
		await h.reached("prove")
		const waiting = [h.send(ordinary), h.send(ordinary), h.send(ordinary)]
		await h.entered(4)
		h.timer.advance(SEND_DEADLINE_MS)
		// Each is refused while the holder is still held at its proof.
		expect(await soon(Promise.all(waiting))).toEqual(Array(3).fill("SPEND_WALLET_STUCK"))
		expect(await soon(h.send(ordinary))).toBe("SPEND_WALLET_STUCK")
		prove()
		refused(h, await late, "SPEND_SEND_REFUSED")
		expect(await h.send(ordinary)).toBe(SENT)
	})

	it("refuses a sealed send as stuck while a dead send holds the slot, ends its spend, and seals the same intent anew", async () => {
		const h = await sendHarness()
		const s = await h.sealed()
		const ordinary = await h.ordinary()
		const prove = h.hold("prove")
		const late = h.send(ordinary)
		await h.reached("prove")
		h.timer.advance(SEND_DEADLINE_MS)
		expect(await soon(h.sendSealed(s.handle, s.answer))).toBe("SPEND_WALLET_STUCK")
		expect(h.dropped(s.entry)).toBe(true)
		prove()
		refused(h, await late, "SPEND_SEND_REFUSED")
		expect(await h.sendSealed(s.handle, s.answer)).toBe("SPEND_WALLET_STUCK")
		const next = await h.sealed()
		expect(next.handle).not.toBe(s.handle)
		expect(await h.sendSealed(next.handle, next.answer)).toBe(SENT)
	})

	it("refuses a sealed send whose deadline passes during its registration read, before it proves, and the sends waiting and new as stuck", async () => {
		const h = await sendHarness()
		const { handle, answer, entry } = await h.sealed()
		const ordinary = await h.ordinary()
		const read = h.hold("l1")
		const late = h.sendSealed(handle, answer)
		await h.reached("l1")
		const waiting = h.send(ordinary)
		await h.entered(2)
		h.timer.advance(SEND_DEADLINE_MS)
		expect(await soon(waiting)).toBe("SPEND_WALLET_STUCK")
		expect(await soon(h.send(ordinary))).toBe("SPEND_WALLET_STUCK")
		read()
		refused(h, await late, "SPEND_SEND_REFUSED", entry)
		expect([h.count("simulate"), h.count("prove")]).toEqual([0, 0])
		expect(await h.send(ordinary)).toBe(SENT)
	})

	it("refuses a sealed send's proof that arrives after its deadline, and the sends waiting and new as stuck", async () => {
		const h = await sendHarness()
		const { handle, answer, entry } = await h.sealed()
		const ordinary = await h.ordinary()
		const prove = h.hold("prove")
		const late = h.sendSealed(handle, answer)
		await h.reached("prove")
		const waiting = h.send(ordinary)
		await h.entered(2)
		h.timer.advance(SEND_DEADLINE_MS)
		expect(await soon(waiting)).toBe("SPEND_WALLET_STUCK")
		expect(await soon(h.send(ordinary))).toBe("SPEND_WALLET_STUCK")
		prove()
		refused(h, await late, "SPEND_SEND_REFUSED", entry)
		expect(await h.send(ordinary)).toBe(SENT)
	})

	it("refuses a sealed send whose deadline passes during stage (b), right before the node, and the sends waiting and new as stuck", async () => {
		const h = await sendHarness()
		const { handle, answer, entry } = await h.sealed()
		const ordinary = await h.ordinary()
		const witness = h.hold("witness")
		const late = h.sendSealed(handle, answer)
		await h.reached("witness")
		const waiting = h.send(ordinary)
		await h.entered(2)
		h.timer.advance(SEND_DEADLINE_MS)
		expect(await soon(waiting)).toBe("SPEND_WALLET_STUCK")
		expect(await soon(h.send(ordinary))).toBe("SPEND_WALLET_STUCK")
		witness()
		refused(h, await late, "SPEND_SEND_REFUSED", entry)
		expect(await h.send(ordinary)).toBe(SENT)
	})

	it("keeps a holder whose deadline passes during its transport call until its send settles, an ordinary send's receipt wait included, refusing every other send as stuck meanwhile", async () => {
		for (const sealedSend of [true, false]) {
			const h = await sendHarness()
			const { handle, answer, entry } = await h.sealed()
			const ordinary = await h.ordinary()
			const transport = h.hold("transport")
			const receipt = h.hold("receipt")
			// A sealed send answers once the node took it; an ordinary one here waits for its receipt.
			const late = sealedSend ? h.sendSealed(handle, answer) : h.send(ordinary, { wait: { interval: 0.001 } })
			await h.reached("transport")
			const waiting = h.send(ordinary)
			await h.entered(2)
			h.timer.advance(SEND_DEADLINE_MS)
			expect(await soon(waiting)).toBe("SPEND_WALLET_STUCK")
			expect(await soon(h.send(ordinary))).toBe("SPEND_WALLET_STUCK")
			transport()
			if (!sealedSend) {
				await h.reached("receipt")
				expect(await soon(h.send(ordinary))).toBe("SPEND_WALLET_STUCK")
			}
			receipt()
			expect([await late, h.dropped(entry)]).toEqual(sealedSend ? [SENT, true] : ["the receipt wait failed", false])
			expect(await h.send(ordinary)).toBe(SENT)
			expect(h.submitted()).toEqual([2, 2])
		}
	})

	it("never lets a deadline fire during a receipt wait, and a send that settles after it freed the slot never frees the next holder's", async () => {
		const h = await sendHarness()
		const ordinary = await h.ordinary()
		const receipt = h.hold("receipt")
		const first = h.send(ordinary, { wait: { interval: 0.001 } })
		await h.reached("receipt")
		expect(h.timer.armed()).toBe(0)
		h.timer.advance(SEND_DEADLINE_MS / 2)
		const prove = h.hold("prove")
		const next = h.send(ordinary)
		await h.reached("prove", 2)
		const waiting = h.send(ordinary)
		await h.entered(3)
		// The first send's deadline, had it not been cleared when it freed the slot.
		h.timer.advance(SEND_DEADLINE_MS / 2)
		receipt()
		expect(await first).toBe("the receipt wait failed")
		// The settled send freed nothing: the waiting one has not started while the next holder proves.
		await expect(waitFor(() => h.count("simulate") > 2, 300)).rejects.toThrow("the condition never held")
		prove()
		expect(await Promise.all([next, waiting])).toEqual([SENT, SENT])
		expect(h.submitted()).toEqual([3, 3])
	})

	it("ignores a deadline that fires after its holder freed the slot", async () => {
		const deadlines: (() => void)[] = []
		const slot = new SendSlot({ set: (fire) => deadlines.push(fire), clear: () => {} })
		const first = await slot.acquire()
		slot.release(first)
		const second = await slot.acquire()
		const waiting = slot.acquire()
		deadlines[0]!()
		expect([first.dead, second.dead, slot.live()]).toEqual([false, false, second])
		slot.release(second)
		await expect(waiting).resolves.toMatchObject({ dead: false })
	})

	it("refuses a ninth waiting send at once, and sends the eight", async () => {
		const h = await sendHarness()
		const ordinary = await h.ordinary()
		const prove = h.hold("prove")
		const first = h.send(ordinary)
		await h.reached("prove")
		const waiting = Array.from({ length: 8 }, () => h.send(ordinary))
		await h.entered(9)
		expect(await soon(h.send(ordinary))).toBe("SPEND_SEND_REFUSED")
		prove()
		expect(await Promise.all([first, ...waiting])).toEqual(Array(9).fill(SENT))
		expect(h.submitted()).toEqual([9, 9])
	})

	it("sends an entry evicted from the kept map after its send took it, and drops only that entry", async () => {
		const h = await sendHarness()
		const { handle, answer, entry } = await h.sealed()
		const prove = h.hold("prove")
		const sending = h.sendSealed(handle, answer)
		await h.reached("prove")
		const { kept } = h.seal.seals
		const hex = (i: number) => i.toString(16).padStart(2, "0")
		const stub = (i: number) => ({ ...entry, slot: `stub ${i}`, handle: `0x${hex(0x80 + i).repeat(16)}` as Hex, digest: word(hex(i)) })
		for (let i = 0; i < 16; i++) kept.keep(stub(i), h.seal.clock.now)
		// The same intent sealed again: an entry of the same digest, which the send must not touch.
		const resealed = await h.seal.ask(intent())
		if (!resealed.ok) throw new Error(`refused ${resealed.refusal}`)
		const again = kept.byHandle(resealed.handle, h.seal.clock.now)
		expect([again?.digest, again === entry]).toEqual([entry.digest, false])
		prove()
		expect(await sending).toBe(SENT)
		expect(kept.byHandle(resealed.handle, h.seal.clock.now)).toBe(again)
	})

	it("refuses a sealed send whose proven transaction takes no protected branch", async () => {
		const h = await sendHarness()
		const { handle, answer, entry } = await h.sealed()
		h.prover.prove = async () => provenTx({})
		refused(h, await h.sendSealed(handle, answer), "SPEND_SEND_REFUSED", entry)
		expect(h.proved()).toBe(1)
	})

	it("refuses a proof that reaches the node while no send holds the slot", async () => {
		const h = await sendHarness()
		const node = (h.wallet as unknown as { aztecNode: { sendTx(tx: Tx): Promise<void> } }).aztecNode
		await expect(node.sendTx(provenTx({}))).rejects.toMatchObject({ code: "SPEND_SEND_REFUSED" })
		expect(h.submitted()).toEqual([0, 0])
	})

	it("sends two concurrent ragequits, each checked against its own entry", async () => {
		const h = await sendHarness()
		const a = await h.sealed("05")
		const b = await h.sealed("06")
		const prove = h.hold("prove")
		const both = [h.sendSealed(a.handle, a.answer), h.sendSealed(b.handle, b.answer)]
		await h.reached("prove")
		await h.entered(2)
		prove()
		expect(await Promise.all(both)).toEqual([SENT, SENT])
		expect([h.dropped(a.entry), h.dropped(b.entry), ...h.submitted()]).toEqual([true, true, 2, 2])
	})

	it("sends an ordinary send that arrives while a ragequit proves, after it", async () => {
		const h = await sendHarness()
		const { handle, answer } = await h.sealed()
		const ordinary = await h.ordinary()
		const prove = h.hold("prove")
		const transport = h.hold("transport")
		const ragequit = h.sendSealed(handle, answer)
		await h.reached("prove")
		const later = h.send(ordinary)
		await h.entered(2)
		prove()
		await h.reached("transport")
		// Until the ragequit's transport call returns, the ordinary send has not simulated, proven or reached the node.
		const started = () => h.count("simulate") + h.count("prove") + h.count("transport") > 3
		await expect(waitFor(started, 300)).rejects.toThrow("the condition never held")
		transport()
		expect(await Promise.all([ragequit, later])).toEqual([SENT, SENT])
		expect(h.submitted()).toEqual([2, 2])
	})
})

describe("a sealed send's outcome", { timeout: 30_000 }, () => {
	it("answers the same handle sent twice at once from one proof and one transport, both with its hash, and later with that hash and no new proof", async () => {
		const h = await sendHarness()
		const { handle, answer, entry } = await h.sealed()
		const prove = h.hold("prove")
		const first = h.sealedCall(handle, answer)
		await h.reached("prove")
		const second = h.sealedCall(handle, answer)
		prove()
		const [a, b] = await Promise.all([first, second])
		expect(a.result).toEqual({ ok: true, txHash: h.transported[0]?.getTxHash().toString() })
		expect(b.result).toEqual(a.result)
		expect([h.proved(), h.count("transport"), h.dropped(entry)]).toEqual([1, 1, true])
		// Later, and whatever answer comes with it.
		for (const again of [answer, "AAAA"]) expect((await h.sealedCall(handle, again)).result).toEqual(a.result)
		expect([h.proved(), h.count("transport"), ...h.submitted()]).toEqual([1, 1, 1, 1])
	})

	it("answers a lost reply, a transport that fails once the node was called, as uncertain, and the same handle again as uncertain with no second transport", async () => {
		const h = await sendHarness()
		const { handle, answer, entry } = await h.sealed()
		h.failing.set("transport", new Error("the connection dropped"))
		expect(await h.sendSealed(handle, answer)).toBe("SPEND_SEND_UNCERTAIN")
		expect(await h.sendSealed(handle, answer)).toBe("SPEND_SEND_UNCERTAIN")
		expect([h.proved(), h.count("transport"), h.dropped(entry)]).toEqual([1, 1, true])
	})

	it("ends the spend on a deterministic refusal, the enclave's or the wallet's: drops the entry, answers its handle with that refusal again, and seals the same intent anew under a new handle", async () => {
		const h = await sendHarness()
		const refusals: [string, (s: Sealed) => Promise<string>][] = [
			["S1_INPUT_TX", (s) => answerTo(s.entry, { ok: false, error: "S1_INPUT_TX" })],
			["S1_INVALID", async (s) => answerTo(s.entry, { ok: true, result: await signedBy({ ...s.body, linkHash: word("ab") }) })],
		]
		for (const [code, refusing] of refusals) {
			const s = await h.sealed()
			expect(await h.sendSealed(s.handle, await refusing(s)), code).toBe(code)
			expect(h.dropped(s.entry), code).toBe(true)
			expect(await h.sendSealed(s.handle, s.answer), code).toBe(code)
			const next = await h.sealed()
			expect([next.handle === s.handle, next.entry === s.entry], code).toEqual([false, false])
		}
		expect([h.count("simulate"), ...h.submitted()]).toEqual([0, 0, 0])
		const last = await h.sealed()
		expect(await h.sendSealed(last.handle, last.answer)).toBe(SENT)
	})

	it("keeps the spend on a transient refusal, BUSY in the enclave's answer or a failed registration read, and sends the same handle on a good answer then", async () => {
		const h = await sendHarness()
		const { handle, answer, entry } = await h.sealed()
		expect(await h.sendSealed(handle, await answerTo(entry, { ok: false, error: "BUSY" }))).toBe("BUSY")
		expect(h.dropped(entry)).toBe(false)
		h.failing.set("l1", new Error("the L1 node is down"))
		expect(await h.sendSealed(handle, answer)).toBe("L1_UNAVAILABLE")
		expect([h.dropped(entry), ...h.submitted()]).toEqual([false, 0, 0])
		expect(await h.sendSealed(handle, answer)).toBe(SENT)
		expect([h.dropped(entry), ...h.submitted()]).toEqual([true, 1, 1])
	})

	it("refuses as malformed an answer past its bound, outside standard base64, sealed under another spend's key or opening to no answer, as ENCLAVE_REFUSED a code not the enclave's, and as unknown a handle it holds nothing for", async () => {
		const h = await sendHarness()
		const other = await h.sealed("06")
		const cases: [string, string, (s: Sealed) => Promise<string>][] = [
			// A good answer but for its padding, which would open and send.
			[
				"past the bound",
				"RESPONSE_MALFORMED",
				(s) => answerTo(s.entry, { ok: true, result: s.signed }, " ".repeat(MAX_SEALED_ANSWER_CHARS)),
			],
			// `atob` skips the line break, so a good answer would open.
			["outside base64", "RESPONSE_MALFORMED", async (s) => `${s.answer.slice(0, 76)}\n${s.answer.slice(76)}`],
			["another key", "RESPONSE_MALFORMED", (s) => answerTo(other.entry, { ok: true, result: s.signed })],
			["no answer", "RESPONSE_MALFORMED", (s) => answerTo(s.entry, { ok: "yes" })],
			["no result", "RESPONSE_MALFORMED", (s) => answerTo(s.entry, { ok: true })],
			["another code", "ENCLAVE_REFUSED", (s) => answerTo(s.entry, { ok: false, error: "NOT_A_CODE" })],
		]
		for (const [what, code, answering] of cases) {
			const s = await h.sealed()
			refused(h, await h.sendSealed(s.handle, await answering(s)), code, s.entry)
			expect(h.dropped(other.entry), what).toBe(false)
		}
		refused(h, await h.sendSealed(`0x${"77".repeat(16)}`, other.answer), "SPEND_UNKNOWN")
		expect(h.count("l1")).toBe(0)
		expect(await h.sendSealed(other.handle, other.answer)).toBe(SENT)
	})
})

describe("the outcomes a wallet remembers", { timeout: 30_000 }, () => {
	const UNKNOWN = { ok: false, refusal: "SPEND_UNKNOWN" }
	const MALFORMED = { ok: false, refusal: "RESPONSE_MALFORMED" }
	/** Too short to be a sealed answer, so a send of it ends at once. */
	const NO_ANSWER = "AAAA"

	/**
	 * `n` copies of `entry`, each under its own slot, digest and handle, kept and then ended with an answer that does not
	 * open, one at a time; their handles, oldest first.
	 */
	async function refuseMany(h: Harness, entry: KeptSpend, n: number, from = 0): Promise<string[]> {
		const handles: string[] = []
		for (let i = from; i < from + n; i++) {
			const at = (0x1000 + i).toString(16)
			const copy = {
				...entry,
				slot: `copy ${i}`,
				digest: `0x${at.padStart(64, "0")}` as Hex,
				handle: `0x${at.padStart(32, "0")}` as Hex,
			}
			h.seal.seals.kept.keep(copy, h.seal.clock.now)
			expect(await h.wallet.sendSealedSpend(copy.handle, NO_ANSWER)).toEqual(MALFORMED)
			handles.push(copy.handle)
		}
		return handles
	}

	it("answers a running send's handle again with the very same promise after a hundred unknown handles at once", async () => {
		const h = await sendHarness()
		const { handle, answer } = await h.sealed()
		const prove = h.hold("prove")
		const first = h.wallet.sendSealedSpend(handle, answer)
		await h.reached("prove")
		const junk = Array.from({ length: 100 }, (_, i) => h.wallet.sendSealedSpend(`0x${(i + 1).toString(16).padStart(32, "0")}`, answer))
		expect(await Promise.all(junk)).toEqual(Array(100).fill(UNKNOWN))
		const again = h.wallet.sendSealedSpend(handle, answer)
		expect(again).toBe(first)
		prove()
		expect(await again).toEqual({ ok: true, txHash: h.transported[0]?.getTxHash().toString() })
		expect([h.proved(), h.count("transport")]).toEqual([1, 1])
	})

	it("keeps a sent hash and an uncertain outcome for the session, past more refusals than it remembers", async () => {
		const h = await sendHarness()
		const sent = await h.sealed("05")
		const lost = await h.sealed("06")
		const hash = await h.wallet.sendSealedSpend(sent.handle, sent.answer)
		expect(hash.ok).toBe(true)
		h.failing.set("transport", new Error("the connection dropped"))
		const uncertain = { ok: false, refusal: "SPEND_SEND_UNCERTAIN" }
		expect(await h.wallet.sendSealedSpend(lost.handle, lost.answer)).toEqual(uncertain)
		await refuseMany(h, sent.entry, SEALED_OUTCOMES + 1)
		expect(await h.wallet.sendSealedSpend(sent.handle, sent.answer)).toEqual(hash)
		expect(await h.wallet.sendSealedSpend(lost.handle, lost.answer)).toEqual(uncertain)
		expect([h.proved(), h.count("transport")]).toEqual([2, 2])
	})

	it("forgets refusals oldest first past its bound: the oldest handle then names nothing, and the next still answers its refusal", async () => {
		const h = await sendHarness()
		const { entry } = await h.sealed()
		const handles = await refuseMany(h, entry, SEALED_OUTCOMES)
		expect(await h.wallet.sendSealedSpend(handles[0]!, NO_ANSWER)).toEqual(MALFORMED)
		await refuseMany(h, entry, 1, SEALED_OUTCOMES)
		expect(await h.wallet.sendSealedSpend(handles[0]!, NO_ANSWER)).toEqual(UNKNOWN)
		expect(await h.wallet.sendSealedSpend(handles[1]!, NO_ANSWER)).toEqual(MALFORMED)
	})
})

describe("the send-time check", { timeout: 30_000 }, () => {
	it("sends the kept entry's payload with its S1 when the proof spends the request's notes, and drops the entry", async () => {
		const h = await sendHarness()
		const { handle, answer, entry, s1 } = await h.sealed()
		expect(await h.sendSealed(handle, answer)).toBe(SENT)
		expect(h.dropped(entry)).toBe(true)
		const [tx] = h.transported
		expect(tx!.data.getNonEmptyPrivateLogs()).toEqual(await s1Logs(s1, h.world.w.core.token))
		expect(h.wallet.submitted.map((s) => s.hash)).toEqual([tx!.getTxHash().toString()])
	})

	it("refuses at the page's sendTx, before any proof, every protected payload, the kept entry's own with its S1 included, and leaves the entry kept", async () => {
		const worlds: AnyWorld[] = [await spendWorld(), await transferWorld(), await transferWorld({ shape: "pairExit" })]
		for (const world of worlds) {
			const h = await sendHarness({ world })
			const { tx, payload, handle, answer, entry } = await h.sealed()
			for (const p of [tx, payload]) refused(h, await h.send(p), "SPEND_SEND_REFUSED")
			expect([h.count("simulate"), h.dropped(entry)]).toEqual([0, false])
			expect(await h.sendSealed(handle, answer)).toBe(SENT)
		}
	})

	it("refuses, before any proof, a private exit or a send from several labels that carries no S1", async () => {
		const h = await sendHarness()
		const exit = async (name: string) => new ExecutionPayload([await call(tokenBridgeHubArtifact, h.hub, name)], [], [])
		for (const name of ["exit_private", "exit_private_pair"]) refused(h, await h.send(await exit(name)), "SPEND_SEND_REFUSED")
		const labels = new ExecutionPayload([await call(labelledTokenArtifact, h.token, "transfer_private_labels")], [], [])
		refused(h, await h.send(labels), "SPEND_SEND_REFUSED")
		expect(h.count("simulate")).toBe(0)
	})

	it("refuses an ordinary send whose proof enqueues a ragequit ticket, publishes a ragequit S1, or carries hub calldata that does not decode, and sends one whose hub calldata decodes", async () => {
		const h = await sendHarness()
		const { s1 } = await h.sealed()
		const ordinary = await h.ordinary()
		const portal = (calldata?: (c: Fr[]) => Fr[]) => enqueued(h.hub, "portal_for", [h.token], calldata)
		const data = (await portal()).calldata
		const cases: Proven[] = [
			{ enqueued: [await enqueued(h.hub, "_ragequit_ticket", ticketArgs(h.world))] },
			{ logs: await s1Logs(s1, h.world.w.core.token) },
			// The SDK hands an empty calldata for a hash it holds none for.
			{ enqueued: [await portal(() => [])] },
			{ enqueued: [await portal((c) => [...c.slice(0, -1), new Fr(26)])] },
			{ enqueued: [await publicCall(h.hub, [new Fr(data[0]!.toBigInt() + (1n << 32n)), ...data.slice(1)])] },
			{ enqueued: [await publicCall(h.hub, data.slice(0, -1))] },
			{ enqueued: [await publicCall(h.hub, [...data, Fr.ZERO])] },
		]
		for (const proof of cases) {
			h.prover.prove = async () => provenTx(proof)
			refused(h, await h.send(ordinary), "SPEND_SEND_REFUSED")
		}
		h.prover.prove = async () => provenTx({ enqueued: [await portal()] })
		expect(await h.send(ordinary)).toBe(SENT)
		expect(h.proved()).toBe(cases.length + 1)
	})

	it("refuses an ordinary send whose proof settles a screened exit with no S1 of its own, or with a claims S1", async () => {
		const h = await sendHarness()
		const { body } = await h.sealed()
		const ticket = await enqueued(h.hub, "_exit_ticket", ticketArgs(h.world).slice(0, 3))
		const burn = await enqueued(h.token, "finish_checked_burn", [Fr.random()], undefined, labelledTokenArtifact)
		const claims = await s1Logs(await signedS1({ ...body, kind: "claims" }), h.world.w.core.token)
		// Another contract's private code calls the hub's exit: the payload's top-level calls show none of it.
		const cases: Proven[] = [
			{ enqueued: [burn, ticket] },
			{ enqueued: [ticket] },
			{ enqueued: [burn] },
			{ enqueued: [burn, ticket], logs: claims },
		]
		const replies: string[] = []
		for (const proof of cases) {
			h.prover.prove = async () => provenTx(proof)
			replies.push(await h.send(await h.ordinary()))
		}
		expect([replies, h.submitted()]).toEqual([cases.map(() => "SPEND_SEND_REFUSED"), [0, 0]])
	})

	it("refuses, before any proof, an answer whose S1 the kept request was not signed, or whose key's registration does not hold for its link, by the check's code, and drops the entry", async () => {
		const h = await sendHarness()
		const other = generatePrivateKey()
		const forged = async (body: ValidityBodyV1) => ({
			...(await signedBy(body)),
			signature: (await signedBy({ ...body, linkHash: word("ab") })).signature,
		})
		const own = { ...h.registered }
		/** What the enclave signed, the registration L1 holds, and the refusal. */
		const cases: [string, (b: ValidityBodyV1) => Promise<SignedValidityV1>, Partial<typeof own>, string][] = [
			["a signature over another body", forged, {}, "S1_INVALID"],
			["another key's signature", (b) => signedBy(b, other), {}, "S1_INVALID"],
			["another body", (b) => signedBy({ ...b, siloedNoteHashes: [word("0c")] }), {}, "S1_INVALID"],
			["no registration", signedBy, { key: word("00") }, "SIGNER_UNREGISTERED"],
			["another link's registration", signedBy, { key: word("0d") }, "SIGNER_UNREGISTERED"],
			["a registration that is no field element", signedBy, { key: word("ff") }, "NODE_INCONSISTENT"],
		]
		for (const [what, signs, registration, code] of cases) {
			Object.assign(h.registered, own, registration)
			const { handle, answer, entry } = await h.sealed("05", signs)
			expect(await h.sendSealed(handle, answer), what).toBe(code)
			expect([h.dropped(entry), ...h.submitted()], what).toEqual([true, 0, 0])
		}
		expect(h.count("simulate")).toBe(0)
	})

	// Fails if the wallet sends an S1 whose key's registration the request's anchor does not hold yet, which a
	// recipient's wallet could not find there.
	it("refuses, before any proof, an answer whose key is registered at the anchor tree's next leaf, and drops the entry", async () => {
		const h = await sendHarness()
		const next = LEAF + 1n
		Object.assign(h.registered, { key: await signerLeafAt(h.world.w, next), index: next })
		const { handle, answer, entry } = await h.sealed()
		refused(h, await h.sendSealed(handle, answer), "SIGNER_NOT_IN_ANCHOR", entry)
		expect(h.count("simulate")).toBe(0)
	})

	it("refuses a proof that spends other notes, or publishes no S1, two, or another, and drops the entry", async () => {
		const h = await sendHarness()
		const proofs: ((payload: ExecutionPayload, s1: ValidityV1, body: ValidityBodyV1) => Promise<Proven>)[] = [
			async (payload, s1) => {
				const { effects } = await simulated(payload, h.world)
				const others = { ...effects, nullifiers: [effects.nullifiers[0]!, Fr.random()] }
				return {
					enqueued: [await enqueued(h.hub, "_ragequit_ticket", ticketArgs(h.world))],
					logs: await s1Logs(s1, h.world.w.core.token),
					effects: others,
				}
			},
			async (payload) => ({
				enqueued: [await enqueued(h.hub, "_ragequit_ticket", ticketArgs(h.world))],
				effects: (await simulated(payload, h.world)).effects,
			}),
			async (payload, s1) => {
				const logs = await s1Logs(s1, h.world.w.core.token)
				return {
					enqueued: [await enqueued(h.hub, "_ragequit_ticket", ticketArgs(h.world))],
					logs: [...logs, ...logs],
					effects: (await simulated(payload, h.world)).effects,
				}
			},
			// One S1, but not the one the wallet checked: the same body, registered at another leaf.
			async (payload, _s1, body) => ({
				enqueued: [await enqueued(h.hub, "_ragequit_ticket", ticketArgs(h.world))],
				logs: await s1Logs(await signedS1(body, KEY, LEAF + 1n), h.world.w.core.token),
				effects: (await simulated(payload, h.world)).effects,
			}),
		]
		for (const [i, proof] of proofs.entries()) {
			const { handle, answer, entry, s1, body } = await h.sealed()
			h.prover.prove = async (p) => provenTx(await proof(p, s1, body))
			refused(h, await h.sendSealed(handle, answer), "SPEND_SEND_REFUSED", entry)
			// Refused by the check of this proof, not by one before it.
			expect(h.proved()).toBe(i + 1)
		}
	})

	it("refuses an expired entry or one that expires during its registration read as unknown, and of two entries that share a digest sends only the newer", async () => {
		const h = await sendHarness()
		const { handle, answer } = await h.sealed()
		h.seal.clock.now = KEPT_SPEND_MS
		refused(h, await h.sendSealed(handle, answer), "SPEND_UNKNOWN")

		const late = await sendHarness()
		const { handle: next, answer: nextAnswer, entry } = await late.sealed()
		const read = late.hold("l1")
		const sending = late.sendSealed(next, nextAnswer)
		await late.reached("l1")
		late.seal.clock.now = KEPT_SPEND_MS
		read()
		refused(late, await sending, "SPEND_UNKNOWN", entry)
		expect(late.count("simulate")).toBe(0)

		const whole = await sendHarness({ world: await spendWorldWithoutChange() })
		const older = await whole.sealed("05")
		const newer = await whole.sealed("06")
		expect(newer.entry.digest).toBe(older.entry.digest)
		refused(whole, await whole.sendSealed(older.handle, older.answer), "SPEND_UNKNOWN")
		expect([whole.count("l1"), whole.dropped(newer.entry)]).toEqual([0, false])
		expect(await whole.sendSealed(newer.handle, newer.answer)).toBe(SENT)
	})

	it("refuses a send whose entry a newer one of the same digest replaced during its registration read, and keeps the newer", async () => {
		const h = await sendHarness({ world: await spendWorldWithoutChange() })
		const older = await h.sealed("05")
		const read = h.hold("l1")
		const sending = h.sendSealed(older.handle, older.answer)
		await h.reached("l1")
		const newer = await h.sealed("06")
		expect(newer.entry.digest).toBe(older.entry.digest)
		read()
		refused(h, await sending, "SPEND_UNKNOWN")
		expect(h.dropped(newer.entry)).toBe(false)
		expect(h.count("simulate")).toBe(0)
	})

	it("re-checks right before the node that the entry is still live and sealed to the latest recipient", async () => {
		const lapses: [string, (h: Harness) => void][] = [
			["expired while it proved", (h) => (h.seal.clock.now = KEPT_SPEND_MS)],
			["the enclave's key rotated", (h) => (h.seal.seals.recipient = { ...h.seal.seals.recipient!, encKey: "rotated" })],
		]
		for (const [what, lapse] of lapses) {
			const h = await sendHarness()
			const { handle, answer, entry } = await h.sealed()
			const open = h.hold("prove")
			const sending = h.sendSealed(handle, answer)
			await h.reached("prove")
			lapse(h)
			open()
			expect(await sending, what).toBe("SPEND_SEND_REFUSED")
			expect(h.submitted(), what).toEqual([0, 0])
			expect(h.dropped(entry), what).toBe(true)
		}
	})

	it("sends a screened transfer's kept payload with its S1 when its proof spends the request's notes and enqueues nothing", async () => {
		const h = await sendHarness({ world: await transferWorld() })
		const { handle, answer, entry } = await h.sealed()
		expect(await h.sendSealed(handle, answer)).toBe(SENT)
		expect(h.dropped(entry)).toBe(true)
		const publicSteps = [
			await enqueued(h.hub, "_ragequit_ticket", [h.token, EthAddress.fromString(`0x${"bb".repeat(20)}`), 1n, LABEL]),
			await enqueued(h.token, "name", [], undefined, labelledTokenArtifact),
		]
		for (const [i, step] of publicSteps.entries()) {
			const next = await h.sealed(`0${6 + i}`)
			h.prover.prove = async (p) => {
				const tx = await proofOf(p, h.world)
				return { ...tx, getPublicCallRequestsWithCalldata: () => [step] } as Tx
			}
			expect(await h.sendSealed(next.handle, next.answer), step.request.contractAddress.toString()).toBe("SPEND_SEND_REFUSED")
			expect(h.dropped(next.entry)).toBe(true)
		}
		expect([h.transported.length, h.proved()]).toEqual([1, 1 + publicSteps.length])
	})

	it("refuses a ragequit whose proof enqueues its ticket twice, none, or an exit's call beside it, and drops the entry", async () => {
		const h = await sendHarness()
		const ticket = await enqueued(h.hub, "_ragequit_ticket", ticketArgs(h.world))
		const exitTicket = await enqueued(h.hub, "_exit_ticket", ticketArgs(h.world).slice(0, 3))
		const burn = await enqueued(h.token, "finish_checked_burn", [Fr.random()], undefined, labelledTokenArtifact)
		const steps = [[ticket, ticket], [], [ticket, exitTicket], [ticket, burn]]
		for (const step of steps) {
			const { handle, answer, entry } = await h.sealed()
			h.prover.prove = async (p) => ({ ...(await proofOf(p, h.world)), getPublicCallRequestsWithCalldata: () => step }) as Tx
			refused(h, await h.sendSealed(handle, answer), "SPEND_SEND_REFUSED", entry)
		}
		expect(h.proved()).toBe(steps.length)
	})

	it("sends a screened transfer whose proof also makes other nullifiers and note hashes, and refuses one that misses its spend, alters its output or sends a message", async () => {
		const h = await sendHarness({ world: await transferWorld() })
		const proving = (edit: (e: SimulatedEffects) => Partial<SimulatedEffects>) => {
			h.prover.prove = async (p) => {
				const { data } = await proofOf(p, h.world)
				const e = { nullifiers: data.getNonEmptyNullifiers(), noteHashes: data.getNonEmptyNoteHashes(), l2ToL1Msgs: [] }
				return provenTx({ logs: data.getNonEmptyPrivateLogs(), effects: { ...e, ...edit(e) } })
			}
		}
		const sent = await h.sealed()
		proving((e) => ({ nullifiers: [...e.nullifiers, Fr.random()], noteHashes: [...e.noteHashes, Fr.random()] }))
		expect(await h.sendSealed(sent.handle, sent.answer)).toBe(SENT)
		expect(h.dropped(sent.entry)).toBe(true)

		const message = { contractAddress: h.hub, message: { recipient: EthAddress.fromString(h.world.w.core.portal), content: Fr.ONE } }
		const lapses: [string, (e: SimulatedEffects) => Partial<SimulatedEffects>][] = [
			["no spend nullifier", (e) => ({ nullifiers: e.nullifiers.slice(0, 1) })],
			["an altered output", (e) => ({ noteHashes: e.noteHashes.map((n, i) => (i === 0 ? n.add(Fr.ONE) : n)) })],
			["an L2-to-L1 message", () => ({ l2ToL1Msgs: [message] })],
		]
		for (const [what, edit] of lapses) {
			const { handle, answer, entry } = await h.sealed()
			proving(edit)
			expect(await h.sendSealed(handle, answer), what).toBe("SPEND_SEND_REFUSED")
			expect(h.dropped(entry), what).toBe(true)
		}
		expect([h.transported.length, h.proved()]).toEqual([1, 1 + lapses.length])
	})

	it("sends a screened exit's kept payload with its S1 when its proof enqueues exactly its checked burn and ticket", async () => {
		for (const shape of ["oneExit", "pairExit"] as const) {
			const h = await sendHarness({ world: await transferWorld({ shape }) })
			const { handle, answer, entry } = await h.sealed()
			expect(await h.sendSealed(handle, answer), shape).toBe(SENT)
			expect([h.dropped(entry), h.transported.length], shape).toEqual([true, 1])
		}
	})

	it("refuses a screened exit whose proof enqueues a call more or fewer or either's calldata at the other contract, spends another note, publishes another S1, or sends to another payee or amount", async () => {
		const world = await transferWorld({ shape: "pairExit" })
		const h = await sendHarness({ world })
		const { ticket, burn } = await exitCalls(world.w)
		const ragequitTicket = await enqueued(h.hub, "_ragequit_ticket", [
			h.token,
			EthAddress.fromString(`0x${"bb".repeat(20)}`),
			1n,
			LABEL,
		])
		const steps = [
			[ticket],
			[burn],
			[burn, ticket, ticket],
			[burn, burn, ticket],
			[burn, ticket, ragequitTicket],
			// No function of the other contract has either selector, so these fail to decode before the multiset.
			[await publicCall(h.hub, burn.calldata), ticket],
			[burn, await publicCall(h.token, ticket.calldata)],
		]
		for (const step of steps) {
			const { handle, answer, entry } = await h.sealed()
			h.prover.prove = async (p) => ({ ...(await proofOf(p, h.world)), getPublicCallRequestsWithCalldata: () => step }) as Tx
			refused(h, await h.sendSealed(handle, answer), "SPEND_SEND_REFUSED", entry)
		}
		const effectsOf = (tx: Tx): SimulatedEffects => ({
			nullifiers: tx.data.getNonEmptyNullifiers(),
			noteHashes: tx.data.getNonEmptyNoteHashes(),
			l2ToL1Msgs: tx.data.getNonEmptyL2ToL1Msgs(),
		})
		const [exit] = world.w.request.exits
		const sum = exit!.parts.reduce((total, p) => total + p.amount, 0n)
		const portal = EthAddress.fromString(world.w.core.portal)
		const message = (payee: Hex, amount: bigint) => [
			{ contractAddress: h.hub, message: { recipient: portal, content: new Fr(exitContentV1({ payee, amount })) } },
		]
		/** The proof's own calls and logs, its effects edited; or, with `body`, the same body's S1 at another leaf. */
		const lapses: [string, (tx: Tx, body: ValidityBodyV1) => Promise<Proven>][] = [
			[
				"another note",
				async (tx) => ({
					effects: { ...effectsOf(tx), nullifiers: effectsOf(tx).nullifiers.map((n, i) => (i === 2 ? Fr.random() : n)) },
				}),
			],
			["another S1", async (_tx, body) => ({ logs: await s1Logs(await signedS1(body, KEY, LEAF + 1n), world.w.core.token) })],
			["another payee", async (tx) => ({ effects: { ...effectsOf(tx), l2ToL1Msgs: message(`0x${"cc".repeat(20)}`, sum) } })],
			["another amount", async (tx) => ({ effects: { ...effectsOf(tx), l2ToL1Msgs: message(exit!.payee, sum - 1n) } })],
		]
		for (const [what, lapse] of lapses) {
			const { handle, answer, entry, body } = await h.sealed()
			h.prover.prove = async (p) => {
				const tx = await proofOf(p, h.world)
				const own = {
					enqueued: tx.getPublicCallRequestsWithCalldata(),
					logs: tx.data.getNonEmptyPrivateLogs(),
					effects: effectsOf(tx),
				}
				return provenTx({ ...own, ...(await lapse(tx, body)) })
			}
			expect(await h.sendSealed(handle, answer), what).toBe("SPEND_SEND_REFUSED")
			expect([h.submitted(), h.dropped(entry)], what).toEqual([[0, 0], true])
		}
		expect(h.proved()).toBe(steps.length + lapses.length)
	})

	it("sends a transfer from two labels with its S1 when its proof enqueues nothing, and refuses one that enqueues an exit's call", async () => {
		const h = await sendHarness({ world: await transferWorld({ shape: "labelsTransfer" }) })
		const { handle, answer, entry } = await h.sealed()
		expect(await h.sendSealed(handle, answer)).toBe(SENT)
		expect(h.dropped(entry)).toBe(true)
		const exitArgs = [h.token, EthAddress.fromString(`0x${"bb".repeat(20)}`), 1n]
		const steps = [
			[await enqueued(h.hub, "_exit_ticket", exitArgs)],
			[await enqueued(h.token, "finish_checked_burn", [Fr.random()], undefined, labelledTokenArtifact)],
		]
		for (const step of steps) {
			const next = await h.sealed("06")
			h.prover.prove = async (p) => ({ ...(await proofOf(p, h.world)), getPublicCallRequestsWithCalldata: () => step }) as Tx
			expect(await h.sendSealed(next.handle, next.answer)).toBe("SPEND_SEND_REFUSED")
			expect(h.dropped(next.entry)).toBe(true)
		}
		expect([h.transported.length, h.proved()]).toEqual([1, 1 + steps.length])
	})

	it("refuses, before any proof, a token call that spends a private note or that the token lacks, and both protected spends at once", async () => {
		const h = await sendHarness()
		const token = (name: string) => call(labelledTokenArtifact, h.token, name)
		const spending = ["transfer_private_pair", "burn_for_exit"]
		const unknown = FunctionCall.from({ ...(await token("emit_validity")), selector: FunctionSelector.fromField(new Fr(0xdeadbeefn)) })
		const payloads = [
			...(await Promise.all(spending.map(async (n) => new ExecutionPayload([await token(n)], [], [])))),
			new ExecutionPayload([unknown], [], []),
			new ExecutionPayload([await call(tokenBridgeHubArtifact, h.hub, "ragequit"), await token("transfer_private")], [], []),
		]
		for (const payload of payloads) refused(h, await h.send(payload), "SPEND_SEND_REFUSED")
		expect(h.count("simulate")).toBe(0)
		expect(await h.send(new ExecutionPayload([await token("emit_validity")], [], []))).toBe(SENT)
	})

	it("refuses an ordinary send whose proof carries token calldata that does not decode or publishes a screened S1, and sends one whose token calldata decodes", async () => {
		const h = await sendHarness()
		const { body } = await h.sealed()
		const name = (calldata?: (c: Fr[]) => Fr[]) => enqueued(h.token, "name", [], calldata, labelledTokenArtifact)
		const screened = await signedS1({ ...body, kind: "screened" })
		const cases: Proven[] = [
			{ enqueued: [await name(() => [])] },
			{ enqueued: [await publicCall(h.token, [...(await name()).calldata, Fr.ZERO])] },
			{ logs: await s1Logs(screened, h.world.w.core.token) },
		]
		for (const proof of cases) {
			h.prover.prove = async () => provenTx(proof)
			refused(h, await h.send(await h.ordinary()), "SPEND_SEND_REFUSED")
		}
		h.prover.prove = async () => provenTx({ enqueued: [await name()] })
		expect(await h.send(await h.ordinary())).toBe(SENT)
		expect(h.proved()).toBe(cases.length + 1)
	})

	// Fails if an ordinary send goes out whose proof enqueues the hub's public exit or the token's finish of an unshield,
	// which spend a public balance or notes no S1 covers. The selectors come from the written signatures, not the bundled
	// artifacts, so artifacts that still declare these functions fail it too.
	it("refuses an ordinary send whose proof enqueues a public exit or an unshield's finish", async () => {
		const h = await sendHarness()
		const retired = async (to: AztecAddress, signature: string, args: number) =>
			publicCall(to, [(await FunctionSelector.fromSignature(signature)).toField(), ...Array.from({ length: args }, () => new Fr(1))])
		const calls = [
			await retired(h.hub, "exit_public((Field),(Field),u128)", 3),
			await retired(h.token, "finish_unshield((Field),u128,Field)", 3),
			await retired(h.token, "finish_unshield_public_notes((Field),u128)", 2),
		]
		for (const call of calls) {
			h.prover.prove = async () => provenTx({ enqueued: [call] })
			refused(h, await h.send(await h.ordinary()), "SPEND_SEND_REFUSED")
		}
	})

	it("maps a sealed send's other failures by whether the node was called, never by their words, and drops the entry", async () => {
		const h = await sendHarness()
		const cases: [Step, string, string][] = [
			["simulate", "SPEND_SEND_UNCERTAIN", "SPEND_SEND_REFUSED"],
			["prove", "SPEND_WALLET_STUCK", "SPEND_SEND_REFUSED"],
			["transport", "SPEND_SEND_REFUSED", "SPEND_SEND_UNCERTAIN"],
		]
		for (const [step, words, code] of cases) {
			const { handle, answer, entry } = await h.sealed()
			h.failing.set(step, new Error(words))
			const reply = await h.sendSealed(handle, answer)
			expect([step, reply, h.dropped(entry)]).toEqual([step, code, true])
		}
	})

	it("passes an ordinary send's own failure through, prefixed when its message, or the bare string it rejects with, is exactly a fixed one", async () => {
		const h = await sendHarness()
		const ordinary = await h.ordinary()
		for (const [words, reply] of [
			["SPEND_WALLET_STUCK", "wallet: SPEND_WALLET_STUCK"],
			["SPEND_SEND_UNCERTAIN", "wallet: SPEND_SEND_UNCERTAIN"],
			["the proof failed", "the proof failed"],
		]) {
			h.failing.set("prove", new Error(words))
			expect(await h.send(ordinary)).toBe(reply)
		}
		h.failing.set("transport", new Error("SPEND_SEND_REFUSED"))
		expect(await h.send(ordinary)).toBe("wallet: SPEND_SEND_REFUSED")
		h.failing.set("transport", "SPEND_SEND_REFUSED")
		expect(await h.send(ordinary)).toBe("wallet: SPEND_SEND_REFUSED")
	})

	it("refuses an ordinary send whose proof publishes two claims S1s", async () => {
		const h = await sendHarness()
		const { body } = await h.sealed()
		const claims = await s1Logs(await signedS1({ ...body, kind: "claims" }), h.world.w.core.token)
		h.prover.prove = async () => provenTx({ logs: [...claims, ...claims] })
		refused(h, await h.send(await h.ordinary()), "SPEND_SEND_REFUSED")
		expect(h.proved()).toBe(1)
	})

	it("sends a claim with its S1 and a payload that calls no hub exit", async () => {
		const h = await sendHarness()
		const { body } = await h.sealed()
		const claims = await signedS1({ ...body, kind: "claims" })
		const claim = new ExecutionPayload(
			[await call(tokenBridgeHubArtifact, h.hub, "claim_from_pool")],
			[],
			[validityCapsule(h.token, claims), new Capsule(h.token, VALIDITY_ANCHOR_SLOT, [new Fr(5)])],
		)
		expect(await h.send(claim)).toBe(SENT)
		expect(await h.send(await h.ordinary())).toBe(SENT)
		expect(h.submitted()).toEqual([2, 2])
	})

	it("on a generation with no policy, sends a ragequit with no S1 and takes no slot, and refuses a sealed send", async () => {
		const h = await sendHarness({ policy: false })
		const { tx, handle, answer } = await h.sealed()
		expect(await h.sendSealed(handle, answer)).toBe("SPEND_SEND_REFUSED")
		const prove = h.hold("prove")
		const both = [h.send(tx), h.send(tx)]
		await h.reached("prove", 2)
		prove()
		expect(await Promise.all(both)).toEqual([SENT, SENT])
	})
})

describe("hubPublicCall", () => {
	it("names no function for a call to public_dispatch, or for a selector of no public hub function", async () => {
		const world = await spendWorld()
		const hub = AztecAddress.fromStringUnsafe(world.w.core.hub)
		const ticket = await enqueued(hub, "_ragequit_ticket", ticketArgs(world))
		expect(await hubPublicCall(ticket)).toBe("_ragequit_ticket")
		const [selector, ...args] = ticket.calldata
		const ragequit = getAllFunctionAbis(tokenBridgeHubArtifact).find((f) => f.name === "ragequit")!
		// `ragequit` is private and takes `_ragequit_ticket`'s arguments.
		const privateSelector = (await FunctionSelector.fromNameAndParameters(ragequit.name, ragequit.parameters)).toField()
		const refused = [
			await enqueued(hub, "public_dispatch", [selector]),
			await publicCall(hub, [new Fr(1), ...args]),
			await publicCall(hub, [privateSelector, ...args]),
		]
		for (const [i, call] of refused.entries()) expect(await hubPublicCall(call), `case ${i}`).toBeUndefined()
	})
})

describe("TestWallet.dropNextSubmission", { timeout: 30_000 }, () => {
	for (const policy of [true, false])
		it(`records the next transaction without forwarding it and answers a pending receipt, once, ${policy ? "on a policy generation" : "with no policy"}`, async () => {
			const h = await sendHarness({ policy })
			const ordinary = await h.ordinary()
			h.wallet.dropNextSubmission = true
			const { receipt } = await h.wallet.sendTx(ordinary, { from: h.world.w.owner.address })
			expect(receipt).toBeInstanceOf(PendingTxReceipt)
			expect([receipt.txHash.toString(), ...h.submitted()]).toEqual([h.wallet.submitted[0]!.hash, 1, 0])
			expect(await h.send(ordinary)).toBe(SENT)
			expect(h.submitted()).toEqual([2, 1])
		})
})

describe("TestWallet's send-time check", () => {
	it("checks a policy generation's sends against the hub its link names, and leaves any other generation's alone", async () => {
		const { w } = await spendWorld()
		const wallet = new TestWallet(...([{}, {}, {}, {}, silent] as unknown as ConstructorParameters<typeof TestWallet>))
		const bridge = { hub: w.core.hub, token: w.core.token, portal: w.core.portal }
		const internals = wallet as unknown as {
			teePin: unknown
			spend: { manifest: unknown; policy: boolean; l1: () => unknown }
			spendSends(): SpendSends | null
			sends: SpendSends | null
		}
		internals.teePin = { deployment: {}, pin: { teeRegistry: REGISTRY }, l1Rpc: "http://127.0.0.1:8545" }
		internals.spend = { manifest: { chainId: 31337, pool: {}, bridge }, policy: true, l1: () => ({}) }
		internals.sends = internals.spendSends()
		const exit = new ExecutionPayload(
			[await call(tokenBridgeHubArtifact, AztecAddress.fromStringUnsafe(w.core.hub), "exit_private")],
			[],
			[],
		)
		await expect(wallet.sendTx(exit, { from: w.owner.address })).rejects.toThrow(/^SPEND_SEND_REFUSED$/)
		internals.spend.policy = false
		expect(internals.spendSends()).toBeNull()
	})
})
