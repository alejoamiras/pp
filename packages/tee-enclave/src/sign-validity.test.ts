import { L1_TO_L2_MSG_TREE_HEIGHT, MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX } from "@aztec-labs/constants"
import { Buffer32 } from "@aztec-labs/foundation/buffer"
import { keccak256 } from "@aztec-labs/foundation/crypto/keccak"
import { recoverAddress } from "@aztec-labs/foundation/crypto/secp256k1-signer"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { GrumpkinScalar } from "@aztec-labs/foundation/curves/grumpkin"
import { Signature } from "@aztec-labs/foundation/eth-signature"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { type ContractArtifact, loadContractArtifact } from "@aztec-labs/stdlib/abi"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { CompleteAddress } from "@aztec-labs/stdlib/contract"
import { PublicKeys } from "@aztec-labs/stdlib/keys"
import { GasFees } from "@aztec-labs/stdlib/gas"
import { AppendOnlyTreeSnapshot } from "@aztec-labs/stdlib/trees"
import { BlockHeader, GlobalVariables, PartialStateReference, StateReference } from "@aztec-labs/stdlib/tx"
import { BlockNumber, TreeLeafIndex } from "@aztec-labs/foundation/branded-types"
import { claimsWorld, expectedBody } from "@pp/tee-policy/fixtures/claims-world"
import { SYNTHETIC_CORE, largestSettleRequest, settleWorld } from "@pp/tee-policy/fixtures/synthetic"
import type { InstancePreimage, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { VALIDITY_REFUSALS, ValidityRefusedError } from "@pp/tee-policy/refusals"
import { LABEL_PATH_MAX_SIBLINGS, MAX_EXIT_PARTS, SettleV2Schema, ValidityRequestV1Schema } from "@pp/tee-policy/requests"
import { validityDigestV1 } from "@pp/tee-policy/s1"
import { SettleRefusedError } from "@pp/tee-policy/settle"
import { openResponse, padValidityRequest, sealRequest, VALIDITY_REQUEST_BUCKETS } from "@pp/tee-seal"

import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"

import { AttestationDataSchema } from "./attestation/attestation-data"
import { ENCRYPTED_OUTER_METHOD, RESPONSE_FLOOR_BYTES, RPC_METHODS, RpcError, SEALED_RESPONSE_FLOOR_BYTES } from "./codec"
import { MAX_DIGESTS_PER_NULLIFIER, PortCosigner, ValidityCosigner, answerAsk } from "./cosigner"
import { MAX_MESSAGE_SIZE, frame } from "./framing"
import { Secp256k1Signer } from "./libsecp256k1-signer"
import { type EnclavePolicy, EnclavePolicySigner, SignedValidityV1Schema } from "./policy-signer"
import { EnclaveSession, PLAINTEXT_STRUCTURE_MAX, SEALED_REQUEST_STRUCTURE_MAX, SERVER_LIMITS, processFrame } from "./rpc"
import { MAX_REQUEST_WORKERS } from "./start"
import { SignatureBudget } from "./signature-budget"
import { SignerWithBudget } from "./signer-with-budget"
import {
	call,
	NO_NATIVE_BB,
	REAP_TIMEOUT_MS,
	reapChildEnclaves,
	ringsOf,
	roundTripOrClosed,
	startChildEnclave,
} from "./testing/child-enclave"
import { FAULT_AMOUNT, REFUSED_AMOUNT, STUB_POLICY } from "./testing/stub-validity"
import { createEnclaveKeyMaterial } from "./worker-data"
import { IN_FLIGHT_BYTES_MAX } from "./worker-pool"

type Hex = `0x${string}`

const word = (n: bigint): Hex => `0x${n.toString(16).padStart(64, "0")}`

const witness = () => new MembershipWitness(L1_TO_L2_MSG_TREE_HEIGHT, 0n, Array(L1_TO_L2_MSG_TREE_HEIGHT).fill(Fr.ZERO) as never)

async function preimage(args: number): Promise<InstancePreimage> {
	return {
		salt: Fr.random(),
		deployer: await AztecAddress.random(),
		contractClassId: Fr.random(),
		publicKeys: await PublicKeys.random(),
		constructorArgs: Array.from({ length: args }, () => Fr.random()),
	}
}

/** What a stand-in request holds: its claims' nullifiers and amounts, its outputs' randomness, how many exits. */
type StubShape = { nullifiers: bigint[]; amount?: bigint; outputs?: bigint[]; exits?: number; salt?: bigint }

/** A request the schema takes and `STUB_POLICY` reads as `shape` says; `salt` lands in every claim and nowhere in the body. */
async function stubValidityRequest(shape: StubShape): Promise<ValidityRequestV1> {
	const recipient = await AztecAddress.random()
	return {
		core: SYNTHETIC_CORE,
		proof: {
			erc20: "0xe200000000000000000000000000000000000e20",
			metadata: { nameWord: word(0x5359n), symbolWord: word(0x53n), decimals: 6 },
			register: witness(),
			hubPreimage: await preimage(5),
			aspRegistryPreimage: await preimage(5),
		},
		anchor: BlockHeader.empty(),
		kind: "claims",
		spends: [],
		claims: shape.nullifiers.map((n) => ({
			salt: new Fr(shape.salt ?? 7n),
			recipient,
			label: new Fr(1000n),
			changePrecommitment: new Fr(3n),
			nullifier: new Fr(n),
			amount: shape.amount ?? 25n,
			message: witness(),
		})),
		outputs: (shape.outputs ?? []).map((r) => ({ owner: recipient, label: new Fr(1000n), value: 5n, randomness: new Fr(r) })),
		exits: Array.from({ length: shape.exits ?? 0 }, (_, i) => ({
			kind: "ragequit" as const,
			payee: "0x00000000000000000000000000000000000000Ee",
			parts: [{ label: new Fr(BigInt(2000 + i)), amount: 1n }],
		})),
	}
}

/** How many of `text`'s bytes open a JSON value or separate two, as the sealed request's structural cap counts them. */
function structuralBytes(text: string): number {
	let n = 0
	for (let i = 0; i < text.length; i++) if ("{[,:".includes(text[i]!)) n++
	return n
}

/** The request whose answer is the largest a validity body can be: every list at its per-transaction bound. */
function largestAnswerRequest(): Promise<ValidityRequestV1> {
	const n = (k: number, from: bigint) => Array.from({ length: k }, (_, i) => Fr.MODULUS - 1n - from - BigInt(i))
	return stubValidityRequest({
		nullifiers: n(MAX_NULLIFIERS_PER_TX, 0n),
		outputs: n(MAX_NOTE_HASHES_PER_TX, 1000n),
		exits: MAX_L2_TO_L1_MSGS_PER_TX,
	})
}

/** A header whose every word is at the widest the schema takes: each decimal at its width, each count the largest safe one. */
function widestHeader(): BlockHeader {
	const count = Number.MAX_SAFE_INTEGER
	const snapshot = new AppendOnlyTreeSnapshot(new Fr(Fr.MODULUS - 1n), TreeLeafIndex(count))
	const u128 = 2n ** 128n - 1n
	return BlockHeader.empty({
		lastArchive: snapshot,
		state: new StateReference(snapshot, new PartialStateReference(snapshot, snapshot, snapshot)),
		globalVariables: GlobalVariables.empty({
			blockNumber: BlockNumber(count),
			timestamp: 2n ** 64n - 1n,
			gasFees: new GasFees(u128, u128),
		}),
	})
}

/**
 * The largest request a wallet writes, as `jsonStringify` encodes it: every list at its bound, each spend with the
 * widest creation hints, every header and integer at its widest and hashed, the longest kind. The schema bounds spends
 * and claims apart, so this is larger than any request the policy passes.
 */
async function largestValidityRequest(): Promise<ValidityRequestV1> {
	const widest = new Fr(Fr.MODULUS - 1n)
	const [uint, u64, u256, root] = [10n ** 78n - 1n, 2n ** 64n - 1n, 2n ** 256n - 1n, Fr.MODULUS - 1n]
	const settle = largestSettleRequest((await settleWorld(SYNTHETIC_CORE)).request)
	const base = await largestAnswerRequest()
	const header = widestHeader()
	await header.hash()
	const archived = { header, siblingPath: settle.anchor.siblingPath }
	const spend = {
		owner: await CompleteAddress.random(),
		label: widest,
		value: uint,
		randomness: widest,
		binder: { kind: "masterNhk" as const, nhkM: GrumpkinScalar.random() },
		creation: {
			tx: {
				anchorRelation: {
					kind: "txBlockIsAncestorOfAnchor" as const,
					archiveMembershipWitness: settle.tx.archiveMembershipWitness,
				},
				txEffectsHints: { ...settle.tx.txEffectsHints, txBlockHeader: header },
			},
			reg: { ...settle.reg, archive: archived },
			s1Anchor: archived,
		},
	}
	const member = {
		label: widest,
		path: { index: Number.MAX_SAFE_INTEGER, depth: LABEL_PATH_MAX_SIBLINGS, siblings: Array(LABEL_PATH_MAX_SIBLINGS).fill(widest) },
	}
	return {
		...base,
		core: { ...base.core, chainId: u256, rollupVersion: u256 },
		anchor: header,
		kind: "screened",
		proof: { ...base.proof, metadata: { ...base.proof.metadata, decimals: 255 } },
		spends: Array.from({ length: MAX_NULLIFIERS_PER_TX }, () => spend),
		claims: base.claims.map((c) => ({ ...c, amount: uint })),
		outputs: base.outputs.map((o) => ({ ...o, value: uint })),
		exits: base.exits.map((e) => ({ ...e, parts: Array(MAX_EXIT_PARTS).fill({ ...e.parts[0]!, amount: uint }) })),
		asp: {
			liveness: {
				record: { sequence: u64, poolRoot: root, birthRoot: root, l1Block: u64, rootTime: u64, root, priorRoot: root },
				signedAt: u64,
				signature: `0x${"ff".repeat(65)}`,
			},
			members: Array.from({ length: MAX_NULLIFIERS_PER_TX }, () => member),
		},
	}
}

/** secp256k1's group order over two: a low-s signature's `s` is at most this. */
const HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n

/**
 * A session under `policy` whose worker-side cosigner is answered by the main thread's `answerAsk`, as the pool answers
 * it; the attestation document is `documentBytes` long. Requests go in sealed by `@pp/tee-seal`, the wallet's sealer.
 */
async function enclave({ limit = 10, documentBytes = 0, policy = STUB_POLICY as EnclavePolicy } = {}) {
	const material = await createEnclaveKeyMaterial({
		attest: (userData) => Promise.resolve(Buffer.concat([userData, Buffer.alloc(Math.max(0, documentBytes - userData.length))])),
	})
	const budget = new SignatureBudget(limit)
	const signer = new Secp256k1Signer(material.signingKey)
	const validity = new ValidityCosigner(new SignerWithBudget(signer, budget))
	const faults: string[] = []
	const main = {
		cosign: () => {
			throw new Error("unused")
		},
		signValidity: validity.sign.bind(validity),
	}
	const port: PortCosigner = new PortCosigner((ask) =>
		queueMicrotask(() => port.answer(answerAsk(main, ask, (stage) => faults.push(stage)))),
	)
	const checked = { ...policy, checkValidity: vi.fn(policy.checkValidity) }
	const session = new EnclaveSession(material, new EnclavePolicySigner(checked, port))
	const { publicKey } = material.encryptionKeypair
	const point = { x: new Uint8Array(publicKey.x.toBuffer()), y: new Uint8Array(publicKey.y.toBuffer()) }

	/** The outer frame for `inner` sealed to the enclave, and the key that opens its answer. */
	async function seal(inner: string) {
		const { payload, responseKey } = await sealRequest(point, new TextEncoder().encode(inner))
		const outer = jsonStringify({ method: ENCRYPTED_OUTER_METHOD, payload: Buffer.from(payload).toString("base64") })
		return { outer: Buffer.from(outer), responseKey }
	}
	/** The enclave's answer to `sealed`: the outer response's text and the opened inner one's. */
	async function send({ outer, responseKey }: Awaited<ReturnType<typeof seal>>) {
		const response = await processFrame(session, outer)
		const ciphertext = Buffer.from(JSON.parse(response).ciphertext, "base64")
		return { response, inner: Buffer.from(await openResponse(responseKey, new Uint8Array(ciphertext))).toString() }
	}
	const ask = async (params: unknown, method = "signValidity", pad = "") => send(await seal(jsonStringify({ method, params }) + pad))

	return { material, budget, signer, validity, faults, session, checkValidity: checked.checkValidity, seal, send, ask }
}

const plainError = (code: string) => JSON.stringify({ ok: false, error: code }).padEnd(RESPONSE_FLOOR_BYTES, " ")
const sealedError = (code: string) => JSON.stringify({ ok: false, error: code }).padEnd(SEALED_RESPONSE_FLOOR_BYTES, " ")
const signed = (inner: string) => SignedValidityV1Schema.parse(JSON.parse(inner).result)
const request = (shape: StubShape) => stubValidityRequest(shape)
const hexOf = (n: bigint) => new Fr(n).toString()
/** About `bytes` of `[{},{},…]`, the shape `JSON.parse` grows most. */
const emptyObjects = (bytes: number) => `[${"{},".repeat(Math.floor(bytes / 3) - 1)}{}]`

const artifact = (path: string): ContractArtifact =>
	loadContractArtifact(JSON.parse(readFileSync(new URL(`../../../contracts/bridge/aztec/${path}`, import.meta.url), "utf8")))
/** The deployed classes the claims world proves its link against. */
const CLASSES = {
	hub: artifact("token_bridge_hub/target/token_bridge_hub_contract-TokenBridgeHub.json"),
	token: artifact("labelled_token/target/labelled_token-LabelledToken.json"),
}

afterEach(() => vi.restoreAllMocks())

describe("signValidity in a session", () => {
	it("signs the body the policy returns, with the enclave's key over its digest, low s, for one unit", async () => {
		const { ask, budget, signer } = await enclave()
		const { inner } = await ask(await request({ nullifiers: [5n], outputs: [6n], exits: 1 }))
		expect(inner).toHaveLength(SEALED_RESPONSE_FLOOR_BYTES)
		const { signer: address, signature, ...body } = signed(inner)
		expect(body.requiredNullifiers).toEqual([hexOf(5n)])
		expect(body.kind).toBe("claims")
		expect(address).toBe(signer.address.toString())
		const sig = Signature.fromString(signature)
		expect([27, 28]).toContain(sig.v)
		expect(sig.s.toBigInt()).toBeLessThanOrEqual(HALF_N)
		expect(recoverAddress(Buffer32.fromString(validityDigestV1(body)), sig).equals(signer.address)).toBe(true)
		expect(budget.remaining()).toBe(9)
	})

	it("refuses an unsealed request without checking it, and spends nothing", async () => {
		const { session, budget, checkValidity } = await enclave()
		const params = await request({ nullifiers: [5n] })
		const text = await processFrame(session, Buffer.from(jsonStringify({ method: "signValidity", params })))
		expect(text).toBe(plainError("METHOD_REFUSED"))
		expect([budget.remaining(), checkValidity.mock.calls.length]).toEqual([10, 0])
	})

	it("answers a replayed ciphertext and a fresh repeat with the first signature, for one unit", async () => {
		const { seal, send, ask, budget, validity } = await enclave()
		const req = await request({ nullifiers: [5n] })
		const sealed = await seal(jsonStringify({ method: "signValidity", params: req }))
		const first = await send(sealed)
		expect((await send(sealed)).inner).toBe(first.inner)
		expect((await ask(req)).inner).toBe(first.inner)
		expect([budget.remaining(), validity.countOf(hexOf(5n))]).toEqual([9, 1])
	})

	it("answers every recorded ciphertext, replayed in the order signed, for nothing once the budget is spent", async () => {
		const { seal, send, budget, validity } = await enclave({ limit: 6 })
		const sealed = await Promise.all(
			[1n, 2n, 3n, 4n, 5n, 6n].map(async (n) =>
				seal(jsonStringify({ method: "signValidity", params: await request({ nullifiers: [n] }) })),
			),
		)
		const first = []
		for (const s of sealed) first.push((await send(s)).inner)
		for (let pass = 0; pass < 2; pass++) for (const [i, s] of sealed.entries()) expect((await send(s)).inner).toBe(first[i])
		expect([budget.remaining(), ...[1n, 2n, 3n, 4n, 5n, 6n].map((n) => validity.countOf(hexOf(n)))]).toEqual([0, 1, 1, 1, 1, 1, 1])
	})

	it("signs at most its cap of bodies requiring one nullifier, then answers CAP_REACHED and spends nothing", async () => {
		const { ask, budget, validity } = await enclave()
		const x = 5n
		const answers = []
		for (let i = 0; i < MAX_DIGESTS_PER_NULLIFIER; i++)
			answers.push((await ask(await request({ nullifiers: [x], outputs: [BigInt(100 + i)] }))).inner)
		expect(new Set(answers.map((a) => signed(a).signature)).size).toBe(MAX_DIGESTS_PER_NULLIFIER)
		const past = await request({ nullifiers: [9n, x], outputs: [99n] })
		expect((await ask(past)).inner).toBe(sealedError("CAP_REACHED"))
		expect(budget.remaining()).toBe(10 - MAX_DIGESTS_PER_NULLIFIER)
		// Nothing about the refused body is counted, and a repeat of a signed one is still answered.
		expect(validity.countOf(hexOf(9n))).toBe(0)
		expect((await ask(await request({ nullifiers: [x], outputs: [100n] }))).inner).toBe(answers[0])
		expect((await ask(await request({ nullifiers: [9n] }))).inner).toMatch(/"ok":true/)
	})

	it("counts only bodies the policy passed: refused and faulted requests naming a nullifier leave its cap whole", async () => {
		const { ask, budget, validity, faults } = await enclave()
		const x = 5n
		for (let i = 0; i < MAX_DIGESTS_PER_NULLIFIER + 2; i++) {
			const refused = await request({ nullifiers: [x], amount: REFUSED_AMOUNT, outputs: [BigInt(i)] })
			expect((await ask(refused)).inner).toBe(sealedError(VALIDITY_REFUSALS[0]))
			expect((await ask(await request({ nullifiers: [x], amount: FAULT_AMOUNT, outputs: [BigInt(i)] }))).inner).toBe(
				sealedError("UNAVAILABLE"),
			)
		}
		expect([validity.countOf(hexOf(x)), budget.remaining(), faults]).toEqual([0, 10, []])
		expect(signed((await ask(await request({ nullifiers: [x] }))).inner).requiredNullifiers).toEqual([hexOf(x)])
		expect(validity.countOf(hexOf(x))).toBe(1)
	})

	it("answers UNAVAILABLE when a check throws anything but its own method's refusal, and spends nothing", async () => {
		const fault = () => [new RpcError("CAP_REACHED"), new Error("a fault")]
		const forValidity = [new SettleRefusedError("S2_NULLIFIERS"), new ValidityRefusedError("0xdeadbeef" as never)]
		const forSettle = [new ValidityRefusedError(VALIDITY_REFUSALS[0]), new SettleRefusedError("0xdeadbeef" as never)]
		for (const err of [...forValidity, ...fault()]) {
			const { ask, budget } = await enclave({ policy: { ...STUB_POLICY, checkValidity: () => Promise.reject(err) } })
			expect((await ask(await request({ nullifiers: [5n] }))).inner).toBe(sealedError("UNAVAILABLE"))
			expect(budget.remaining()).toBe(10)
		}
		const settle = jsonStringify({ method: "cosignSettle", params: (await settleWorld(SYNTHETIC_CORE)).request })
		for (const err of [...forSettle, ...fault()]) {
			const { session, budget } = await enclave({ policy: { ...STUB_POLICY, checkSettle: () => Promise.reject(err) } })
			expect(await processFrame(session, Buffer.from(settle))).toBe(plainError("UNAVAILABLE"))
			expect(budget.remaining()).toBe(10)
		}
		const settleRefusal = { ...STUB_POLICY, checkSettle: () => Promise.reject(new SettleRefusedError("S2_NULLIFIERS")) }
		expect(await processFrame((await enclave({ policy: settleRefusal })).session, Buffer.from(settle))).toBe(
			plainError("S2_NULLIFIERS"),
		)
		const syncRefusal = {
			...STUB_POLICY,
			checkValidity: () => {
				throw new ValidityRefusedError(VALIDITY_REFUSALS[0])
			},
		}
		expect((await (await enclave({ policy: syncRefusal })).ask(await request({ nullifiers: [5n] }))).inner).toBe(
			sealedError(VALIDITY_REFUSALS[0]),
		)
	})

	it("answers the body's six fields and the signature, in one size, whatever else the check returns", async () => {
		const extra: EnclavePolicy = {
			...STUB_POLICY,
			checkValidity: async (r) => ({ ...(await STUB_POLICY.checkValidity(r)), x: "x".repeat(30_000) }) as never,
		}
		const { inner } = await (await enclave({ policy: extra })).ask(await request({ nullifiers: [5n] }))
		expect(inner).toHaveLength(SEALED_RESPONSE_FLOOR_BYTES)
		expect(Object.keys(JSON.parse(inner).result).sort()).toEqual(
			[
				"anchorBlockHash",
				"exitMessageHashes",
				"kind",
				"linkHash",
				"requiredNullifiers",
				"signature",
				"signer",
				"siloedNoteHashes",
			].sort(),
		)
	})

	it("signs the kind its policy check returns, not the kind the request names", async () => {
		const ragequit: EnclavePolicy = {
			...STUB_POLICY,
			checkValidity: async (r) => ({ ...(await STUB_POLICY.checkValidity(r)), kind: "ragequit" }),
		}
		const { ask, signer } = await enclave({ policy: ragequit })
		const { inner } = await ask(await request({ nullifiers: [5n] }))
		const { signer: _, signature, ...body } = signed(inner)
		expect(body.kind).toBe("ragequit")
		expect(recoverAddress(Buffer32.fromString(validityDigestV1(body)), Signature.fromString(signature)).equals(signer.address)).toBe(
			true,
		)
	})

	it("answers every outcome, and an attestation of a 16 KiB document, in one size", async () => {
		const { ask, budget } = await enclave({ limit: MAX_DIGESTS_PER_NULLIFIER + 2, documentBytes: 16 * 1024 })
		const outcomes = [
			await ask(await request({ nullifiers: [1n << 200n] })),
			await ask(await largestAnswerRequest()),
			await ask(await request({ nullifiers: [5n], amount: REFUSED_AMOUNT })),
			await ask(await request({ nullifiers: [5n], amount: FAULT_AMOUNT })),
			await ask({ not: "a request" }),
			await ask(await request({ nullifiers: [5n] }), "cosignSettle"),
			await ask(undefined, "getAttestation"),
		]
		for (let i = 0; i < MAX_DIGESTS_PER_NULLIFIER; i++) await ask(await request({ nullifiers: [7n], outputs: [BigInt(i)] }))
		outcomes.push(await ask(await request({ nullifiers: [7n], outputs: [99n] })))
		expect(budget.remaining()).toBe(0)
		outcomes.push(await ask(await request({ nullifiers: [8n] })))
		const codes = outcomes.map(({ inner }) => JSON.parse(inner).error ?? "ok")
		expect(codes).toEqual([
			"ok",
			"ok",
			VALIDITY_REFUSALS[0],
			"UNAVAILABLE",
			"REQUEST_MALFORMED",
			"METHOD_REFUSED",
			"ok",
			"CAP_REACHED",
			"UNAVAILABLE",
		])
		for (const { inner } of outcomes) expect(inner).toHaveLength(SEALED_RESPONSE_FLOOR_BYTES)
		expect(new Set(outcomes.map(({ response }) => response.length)).size).toBe(1)
	})

	it("takes the largest request a wallet writes, sealed in one frame, and refuses one past either cap undecoded", async () => {
		const { seal, send, budget, checkValidity } = await enclave()
		const largest = await largestValidityRequest()
		const inner = jsonStringify({ method: "signValidity", params: largest })
		await expect(ValidityRequestV1Schema.parseAsync(JSON.parse(inner).params)).resolves.toBeDefined()
		const cap = RPC_METHODS.signValidity.maxBytes
		expect(inner.length).toBeLessThanOrEqual(cap)
		expect(structuralBytes(inner)).toBeLessThanOrEqual(SEALED_REQUEST_STRUCTURE_MAX)
		const sealed = await seal(inner + " ".repeat(cap - inner.length))
		expect(frame(sealed.outer).length).toBeLessThanOrEqual(MAX_MESSAGE_SIZE)
		expect(signed((await send(sealed)).inner).requiredNullifiers).toHaveLength(largest.claims.length)
		const parse = vi.spyOn(JSON, "parse")
		const past = inner + " ".repeat(cap - inner.length + 1)
		expect((await send(await seal(past))).inner).toBe(sealedError("REQUEST_MALFORMED"))
		expect(parse.mock.calls.some(([text]) => text === past)).toBe(false)
		// Far under the byte cap, but with more structure than the cap on it allows.
		const tree = `{"method":"signValidity","params":${emptyObjects((3 * SEALED_REQUEST_STRUCTURE_MAX) / 2)}}`
		expect((await send(await seal(tree))).inner).toBe(sealedError("REQUEST_MALFORMED"))
		expect(parse.mock.calls.some(([text]) => text === tree)).toBe(false)
		expect([budget.remaining(), checkValidity.mock.calls.length]).toEqual([9, 1])
	}, 60_000)

	// Fails if the enclave misreads a request a client padded to its bucket, or if a client's buckets go past the cap.
	it("signs a request a client padded to its bucket, and a client's last bucket is its cap on the method", async () => {
		expect(VALIDITY_REQUEST_BUCKETS.at(-1)).toBe(RPC_METHODS.signValidity.maxBytes)
		const { seal, send } = await enclave()
		const params = await request({ nullifiers: [5n], outputs: [6n], exits: 1 })
		const padded = padValidityRequest(new TextEncoder().encode(jsonStringify({ method: "signValidity", params })))
		expect(padded).toHaveLength(VALIDITY_REQUEST_BUCKETS[0] as number)
		const { inner } = await send(await seal(new TextDecoder().decode(padded)))
		expect(signed(inner).requiredNullifiers).toEqual([hexOf(5n)])
	})

	it("parses a frame only within its structure cap: past the plaintext cap a sealed envelope's, within it the plaintext one", async () => {
		const { session } = await enclave()
		const parse = vi.spyOn(JSON, "parse")
		const amplifying = `{"method":"getAttestation","params":${emptyObjects(256 * 1024)}}`
		const small = `{"method":"cosignSettle","params":${emptyObjects(3 * PLAINTEXT_STRUCTURE_MAX)}}`
		expect(small.length).toBeLessThanOrEqual(RPC_METHODS.cosignSettle.maxBytes)
		for (const text of [amplifying, small]) {
			expect(await processFrame(session, Buffer.from(text))).toBe(plainError("REQUEST_MALFORMED"))
			expect(parse.mock.calls.some(([parsed]) => parsed === text)).toBe(false)
		}
	})

	it("answers a cap hit and an exhausted budget with different codes, and never a byte of the request", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {})
		const canary = randomBytes(31).toString("hex")
		const salt = BigInt(`0x${canary}`)
		const { ask } = await enclave({ limit: MAX_DIGESTS_PER_NULLIFIER + 1 })
		const answers: string[] = []
		const askWith = async (shape: StubShape) => {
			const { inner, response } = await ask({ ...(await request({ ...shape, salt })), canary })
			answers.push(inner, response)
			return JSON.parse(inner).error
		}
		// The stand-in's fault carries the salt in its message; only the class name may reach stderr.
		expect(await askWith({ nullifiers: [4n], amount: FAULT_AMOUNT })).toBe("UNAVAILABLE")
		for (let i = 0; i < MAX_DIGESTS_PER_NULLIFIER; i++) await askWith({ nullifiers: [5n], outputs: [BigInt(i)] })
		expect(await askWith({ nullifiers: [5n], outputs: [99n] })).toBe("CAP_REACHED")
		expect(await askWith({ nullifiers: [6n] })).toBeUndefined()
		expect(await askWith({ nullifiers: [7n] })).toBe("UNAVAILABLE")
		expect(errors.mock.calls.flat().map(String)).toContain("[oxide-tee enclave] inner error: PolicyFault")
		for (const text of [...answers, ...errors.mock.calls.flat().map(String)]) expect(text).not.toContain(canary)
	})
})

/** A client of the child enclave on `port` that seals with the wallet's sealer to the encryption key the enclave attests. */
async function sealedClient(port: number) {
	const { userData } = await AttestationDataSchema.parseAsync(JSON.parse(await call(port, "getAttestation")).result)
	const point = { x: new Uint8Array(userData.encPubKeyX.toBuffer()), y: new Uint8Array(userData.encPubKeyY.toBuffer()) }
	const signer = keccak256(Buffer.concat([userData.publicKeyX.toBuffer(), userData.publicKeyY.toBuffer()])).subarray(12)
	/** A send of `inner` sealed to the enclave that resolves the opened answer, `BUSY`, or `undefined` if closed; `bytes` is its frame. */
	const sealedFrame = async (inner: string) => {
		const { payload, responseKey } = await sealRequest(point, new TextEncoder().encode(inner))
		const bytes = frame(jsonStringify({ method: ENCRYPTED_OUTER_METHOD, payload: Buffer.from(payload).toString("base64") }))
		const send = async () => {
			const answer = await roundTripOrClosed(port, bytes)
			if (answer === undefined) return undefined
			const outer = JSON.parse(answer)
			if (!outer.ok) return outer.error as string
			return Buffer.from(await openResponse(responseKey, new Uint8Array(Buffer.from(outer.ciphertext, "base64")))).toString()
		}
		return Object.assign(send, { bytes })
	}
	const callSealed = async (method: string, params?: unknown) => (await sealedFrame(jsonStringify({ method, params })))()
	return { signer, sealedFrame, callSealed }
}

afterAll(reapChildEnclaves, REAP_TIMEOUT_MS)

describe("signValidity in an enclave process under the stand-in policy", () => {
	let port: number
	let client: Awaited<ReturnType<typeof sealedClient>>

	beforeAll(async () => {
		;({ port } = await startChildEnclave({ PP_TEE_MOCK_STUB_POLICY: "1" }))
		client = await sealedClient(port)
	}, 60_000)

	const ask = async (shape: StubShape) => (await client.callSealed("signValidity", await stubValidityRequest(shape)))!

	it("signs a request the wallet sealed, with the attested key, over the body it answers", async () => {
		const answer = await ask({ nullifiers: [5n], outputs: [6n], exits: 1 })
		expect(answer).toHaveLength(SEALED_RESPONSE_FLOOR_BYTES)
		const { signer, signature, ...body } = SignedValidityV1Schema.parse(JSON.parse(answer).result)
		expect(signer).toBe(`0x${client.signer.toString("hex")}`)
		const recovered = recoverAddress(Buffer32.fromString(validityDigestV1(body)), Signature.fromString(signature))
		expect(recovered.toBuffer().equals(client.signer)).toBe(true)
	}, 60_000)

	it("signs one nullifier's cap of bodies and no more when more are asked on two workers at once", async () => {
		const shapes = Array.from({ length: MAX_DIGESTS_PER_NULLIFIER + 4 }, (_, i) => ({ nullifiers: [77n], outputs: [BigInt(i)] }))
		const answers = await Promise.all([...shapes, shapes[0]!].map(ask))
		const signedAnswers = answers.filter((a) => JSON.parse(a).ok)
		expect(new Set(signedAnswers.map((a) => JSON.parse(a).result.signature)).size).toBe(MAX_DIGESTS_PER_NULLIFIER)
		expect(answers.filter((a) => JSON.parse(a).error === "CAP_REACHED")).toHaveLength(answers.length - signedAnswers.length)
	}, 60_000)
})

describe("an enclave process under the stand-in policy whose key may sign its cap and one more", () => {
	it("shares one budget across methods, answers a cap hit and an exhausted budget apart, and leaks no request byte", async () => {
		const enclave = await startChildEnclave({
			PP_TEE_MOCK_STUB_POLICY: "1",
			PP_TEE_MOCK_SIGNATURE_LIMIT: String(MAX_DIGESTS_PER_NULLIFIER + 1),
		})
		const closed = new Promise<number | null>((resolve) => enclave.child.once("close", resolve))
		const { callSealed } = await sealedClient(enclave.port)
		const canary = randomBytes(31).toString("hex")
		const answers: (string | undefined)[] = []
		const ask = async (shape: StubShape) => {
			const answer = await callSealed("signValidity", {
				...(await stubValidityRequest({ ...shape, salt: BigInt(`0x${canary}`) })),
				canary,
			})
			answers.push(answer)
			return answer === undefined ? "closed" : (JSON.parse(answer).error ?? "signed")
		}
		expect(await ask({ nullifiers: [4n], amount: FAULT_AMOUNT })).toBe("UNAVAILABLE")
		for (let i = 0; i < MAX_DIGESTS_PER_NULLIFIER; i++) expect(await ask({ nullifiers: [5n], outputs: [BigInt(i)] })).toBe("signed")
		expect(await ask({ nullifiers: [5n], outputs: [99n] })).toBe("CAP_REACHED")
		// The last unit goes to a settle: the two methods spend one budget.
		const settle = JSON.parse(await call(enclave.port, "cosignSettle", (await settleWorld(SYNTHETIC_CORE)).request))
		expect(SettleV2Schema.parse(settle.result)).toBeDefined()
		expect(["UNAVAILABLE", "closed"]).toContain(await ask({ nullifiers: [7n] }))
		expect(await closed).toBe(1)
		for (const text of [...answers, enclave.output()]) expect(text ?? "").not.toContain(canary)
	}, 60_000)
})

describe("an enclave process whose attestation would outgrow the sealed floor", () => {
	it("does not start", async () => {
		await expect(startChildEnclave({ PP_TEE_MOCK_ATTESTATION_BYTES: String(20 * 1024) })).rejects.toThrow(
			"fatal: the attestation outgrows the sealed response floor",
		)
	}, 60_000)
})

describe("an enclave process under the image's policy", () => {
	it("signs a valid claims request over the lists the client derives, and refuses one whose mint does not match", async () => {
		const enclave = await startChildEnclave({ PP_TEE_MOCK_SIGNATURE_LIMIT: "1" })
		const { signer, callSealed } = await sealedClient(enclave.port)
		const w = await claimsWorld(CLASSES)
		const [first] = w.request.outputs
		const wrong = { ...w.request, outputs: [{ ...first!, value: first!.value + 1n }] }
		expect(await callSealed("signValidity", wrong)).toBe(sealedError("S1_CLAIM_OUTPUT"))
		// The refusal spent nothing: the key's one signature signs the valid request.
		const { signature, signer: answeredBy, ...body } = signed((await callSealed("signValidity", w.request))!)
		expect(body).toEqual(await expectedBody(w))
		expect(answeredBy).toBe(`0x${signer.toString("hex")}`)
		const recovered = recoverAddress(Buffer32.fromString(validityDigestV1(body)), Signature.fromString(signature))
		expect(recovered.toBuffer().equals(signer)).toBe(true)
	}, 120_000)
})

/**
 * What the memory test lets the enclave grow by: every connection's frame, held twice while its chunks are joined, and,
 * for each worker, the pool's in-flight bytes held as the request and its parse at about 7 times its size. JavaScriptCore
 * caps no heap: the bound holds because each thread collects its heap after every `COLLECT_EVERY_BYTES` of requests and
 * answers, which bounds its garbage by what was live at its last collection and what the requests since allocated (see
 * `collectionBudget`); the parse factor and the resident pages are measured. When garbage waited on the collector, the
 * test grew by 1.32 to 1.81 GiB on identical input and by 2.41 and 2.89 GiB under load; collecting, by 802 to 910 MiB,
 * under CPU contention too, and the floods below by at most 233 MiB. Before, without the structural cap on the sealed
 * request it grew by 2.4 to 2.7 GiB, and without the pool's bound by 4.0 GiB.
 */
const MEMORY_GROWTH_MAX = 2 * SERVER_LIMITS.maxConnections * MAX_MESSAGE_SIZE + MAX_REQUEST_WORKERS * 8 * IN_FLIGHT_BYTES_MAX

/** The longest string a request may hold (`MAX_WIRE_STRING` in tee-policy); a longer one is refused before the check. */
const WIRE_STRING_MAX = 2048

/** The resident set's high-water mark of process `pid`, in bytes, from Linux's `/proc`. */
const peakRss = (pid: number) => Number(/VmHWM:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]) * 1024
const currentRss = (pid: number) => Number(/VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]) * 1024

describe.skipIf(process.platform !== "linux")("an enclave process under requests built to fill its memory", () => {
	/** An enclave as the image runs it, without native bb: every thread hashes in Wasm, in-process, so its memory is the image's. */
	const imageEnclave = async () => {
		const enclave = await startChildEnclave({ ...NO_NATIVE_BB, PP_TEE_MOCK_STUB_POLICY: "1", PP_TEE_MOCK_WORKERS: "" })
		expect(ringsOf(enclave.child.pid!), "a native bb server, which the image does not have").toEqual([])
		return enclave
	}

	it(`holds its growth under ${(MEMORY_GROWTH_MAX / 2 ** 30).toFixed(1)} GiB through bursts of 64 of the largest amplifying requests`, async () => {
		const enclave = await imageEnclave()
		expect(Number(/(\d+) request workers ready/.exec(enclave.output())![1])).toBeLessThanOrEqual(MAX_REQUEST_WORKERS)
		const pid = enclave.child.pid!
		const { sealedFrame } = await sealedClient(enclave.port)
		// A request the policy passes, carrying an extra key the schema strips: the parse holds its tree for the whole check.
		const params = jsonStringify(await stubValidityRequest({ nullifiers: [5n] }))
		// Each stays just under the structural cap and fills the byte cap with the longest strings the schema takes: the
		// most a parse can hold that the policy then checks.
		const cap = RPC_METHODS.signValidity.maxBytes
		const tiny = SEALED_REQUEST_STRUCTURE_MAX - 400 - Math.ceil(cap / (WIRE_STRING_MAX + 3))
		const shapes = [`[${"{},".repeat(tiny / 2 - 1)}{}]`, `${"[".repeat(tiny)}${"]".repeat(tiny)}`]
		const piece = `"${"x".repeat(WIRE_STRING_MAX)}"`
		const sends = await Promise.all(
			shapes.map((junk) => {
				const [head, tail] = [`{"method":"signValidity","params":{"junk":${junk},"fill":[`, `],${params.slice(1)}}`]
				const room = cap - head.length - tail.length
				const fill = Array<string>(Math.floor((room + 1) / (piece.length + 1)))
					.fill(piece)
					.join(",")
				return sealedFrame(`${head}${fill}${" ".repeat(room - fill.length)}${tail}`)
			}),
		)
		const before = currentRss(pid)
		const codes = new Set<string | undefined>()
		for (let burst = 0; burst < 4; burst++) {
			for (const a of await Promise.all(Array.from({ length: 64 }, () => sends[burst % 2]!())))
				codes.add(a === "BUSY" ? a : a && (JSON.parse(a).error ?? "signed"))
		}
		const growth = peakRss(pid) - before
		expect(codes).toEqual(new Set(["signed", "BUSY"]))
		expect(growth).toBeLessThan(MEMORY_GROWTH_MAX)
		expect(await sends[0]!()).toMatch(/"ok":true/)
	}, 300_000)

	it(`holds its growth under ${(MEMORY_GROWTH_MAX / 2 ** 30).toFixed(1)} GiB through floods of the largest plaintext parses and of small sealed requests`, async () => {
		const enclave = await imageEnclave()
		const pid = enclave.child.pid!
		const { sealedFrame } = await sealedClient(enclave.port)
		// Within both plaintext caps: nearly the structure the cap allows, then the longest strings the schema takes.
		const cap = RPC_METHODS.cosignSettle.maxBytes
		const head = `{"method":"cosignSettle","params":{"junk":[${"{},".repeat(PLAINTEXT_STRUCTURE_MAX / 2 - 200)}{}],"fill":[`
		const tail = "]}}"
		const piece = `"${"x".repeat(WIRE_STRING_MAX)}"`
		const room = cap - head.length - tail.length
		const fill = Array<string>(Math.floor((room + 1) / (piece.length + 1)))
			.fill(piece)
			.join(",")
		const plaintext = frame(`${head}${fill}${" ".repeat(room - fill.length)}${tail}`)
		// Answered with a padded sealed response over a hundred times its size.
		const sealed = (await sealedFrame(jsonStringify({ method: "getAttestation" }))).bytes
		const before = currentRss(pid)
		const codes = new Set<string | undefined>()
		for (const [bytes, count] of [
			[plaintext, 2048],
			[sealed, 20_000],
		] as const) {
			let sent = 0
			await Promise.all(
				Array.from({ length: 64 }, async () => {
					while (sent++ < count) {
						const answer = await roundTripOrClosed(enclave.port, bytes)
						codes.add(answer && (JSON.parse(answer).error ?? "answered"))
					}
				}),
			)
		}
		const growth = peakRss(pid) - before
		expect([...codes].filter((code) => code !== "BUSY").sort()).toEqual(["REQUEST_MALFORMED", "answered"])
		expect(growth).toBeLessThan(MEMORY_GROWTH_MAX)
	}, 300_000)
})
