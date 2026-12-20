/**
 * The policy suite's signer: the stand-in enclave behind the local host (`scripts/local-signer.ts`), registered on the
 * attached stack's enclave registry, and the client's half of its framed requests. It also publishes an S1 the way a
 * client does: the payload in the token's capsule and an `emit_validity` call in the same transaction.
 */
import * as net from "node:net"
import { L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { sha256ToField } from "@aztec-labs/foundation/crypto/sha256"
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { Capsule, type ExecutionPayload, mergeExecutionPayloads } from "@aztec-labs/stdlib/tx"
import { MAX_PRIVATE_LOGS_PER_CALL } from "@aztec-labs/constants"
import { encodeValidityPayloadV1, VALIDITY_FIELDS_PER_LOG } from "@pp/bridge-spec/aztec/da"
import type { ValidityV1 } from "@pp/bridge-spec/aztec/validity"
import type { SettleRequestV2 } from "@pp/tee-policy/policy-signer"
import { SettleV2Schema } from "@pp/tee-policy/requests"
import { type Address, createPublicClient, type Hex, http, keccak256, parseAbi } from "viem"
import { registerLocalEnclave } from "../../../../scripts/deploy/local-tee"
import { startLocalSigner } from "../../../../scripts/local-signer"
import { anvilAccount } from "@pp/pool-client/testing"
import { labelledTokenArtifact } from "../../../../src/artifacts"
import type { Cosign } from "../../../../src/client/exits-chain"
import { callPayload } from "../../../../src/client/payload"
import type { SettlePublicParts } from "../../../../src/client/settle-request"
import { fundedIndex, sender } from "./actors"
import type { AttachedStack } from "./stack"

/** `VALIDITY_PAYLOAD_CAPSULE` of `labelled_token/src/validity.nr`. */
export const VALIDITY_PAYLOAD_SLOT: Fr = sha256ToField([Buffer.from("PP_LABELLED_TOKEN::VALIDITY_PAYLOAD")])

/** `MAX_VALIDITY_PAYLOAD` of `pp_hash/src/validity_da.nr`: the capsule's `BoundedVec` holds this many fields. */
const MAX_VALIDITY_PAYLOAD = (MAX_PRIVATE_LOGS_PER_CALL - 1) * VALIDITY_FIELDS_PER_LOG

/** A signer's answer: what it signed, or the code it refused with (its own or its host's). */
export type Answer<T> = { ok: true; result: T } | { ok: false; error: string }

/** Longer than the heartbeat takes, once owed beats, to mine the two L1 blocks that make a proven archive final. */
const FINAL_WAIT_MS = 60_000

const PORTAL_READS = parseAbi(["function ROLLUP() view returns (address)"])

const frame = (text: string) => {
	const body = Buffer.from(text)
	const head = Buffer.alloc(4)
	head.writeUInt32BE(body.length, 0)
	return Buffer.concat([head, body])
}

/** One framed request to `port` on loopback, and the text of the one framed response. */
function roundTrip(port: number, bytes: Buffer): Promise<string> {
	return new Promise((resolve, reject) => {
		let held = Buffer.alloc(0)
		const socket = net.connect(port, "127.0.0.1", () => socket.write(bytes))
		socket.on("data", (chunk) => {
			held = Buffer.concat([held, chunk])
			if (held.length >= 4 && held.length >= 4 + held.readUInt32BE(0)) {
				socket.end()
				resolve(held.subarray(4, 4 + held.readUInt32BE(0)).toString())
			}
		})
		socket.once("error", reject)
		socket.once("close", () => reject(new Error("the signer closed the connection unanswered")))
	})
}

/** A 32-byte word as the enclave's JSON writes one. */
const word = (v: unknown, name: string): Hex => {
	if (typeof v !== "string" || !/^0x[0-9a-f]{64}$/i.test(v)) throw new Error(`the attestation's ${name} is not a 32-byte word`)
	return v.toLowerCase() as Hex
}

/** The stand-in enclave's keys as it attests them, in the form the registry registers, and its signing address. */
async function attestedKeys(port: number) {
	const answer = JSON.parse(await roundTrip(port, frame(jsonStringify({ method: "getAttestation" }))))
	if (!answer.ok) throw new Error(`the signer refused getAttestation: ${answer.error}`)
	const u = answer.result?.userData ?? {}
	const keys = {
		pubKeyX: word(u.publicKeyX, "publicKeyX"),
		pubKeyY: word(u.publicKeyY, "publicKeyY"),
		encPubKeyX: word(u.encPubKeyX, "encPubKeyX"),
		encPubKeyY: word(u.encPubKeyY, "encPubKeyY"),
	}
	const address = `0x${keccak256(`0x${keys.pubKeyX.slice(2)}${keys.pubKeyY.slice(2)}`).slice(-40)}` as Address
	return { keys, address }
}

/**
 * The stand-in enclave and its host, started for the attached stack with a new key, which the portal takes only once
 * `register` puts it on the stack's enclave registry. Its host admits a settle only under the archive the rollup proved
 * by L1's finalized block, and only for this registry. `signatureLimit` caps its key's signatures (`startLocalSigner`).
 * `close` stops the host and the enclave's process group, `pid` its leader.
 */
export async function startPolicySigner(m: AttachedStack, o: { signatureLimit?: number } = {}) {
	const teeRegistry = m.bridge.teeRegistry
	if (!teeRegistry) throw new Error("the attached stack's manifest pins no enclave registry")
	const reader = createPublicClient({ transport: http(m.l1Rpc), ccipRead: false })
	const rollup = await reader.readContract({ address: m.bridge.portal, abi: PORTAL_READS, functionName: "ROLLUP" })
	const signer = await startLocalSigner({ reader, rollup, teeRegistries: [teeRegistry] }, { host: "127.0.0.1", port: 0 }, o)
	try {
		const { keys, address } = await attestedKeys(signer.port)
		const register = async () =>
			registerLocalEnclave({ l1Rpc: m.l1Rpc, account: anvilAccount(await fundedIndex(m)), teeRegistry, keys, address })
		/** `req`'s co-signature, or the code it was refused with. */
		async function cosignSettle(req: SettleRequestV2): Promise<Answer<Cosign>> {
			const answer = JSON.parse(await roundTrip(signer.port, frame(jsonStringify({ method: "cosignSettle", params: req }))))
			return answer.ok ? { ok: true, result: await SettleV2Schema.parseAsync(answer.result) } : answer
		}
		/**
		 * `req`'s co-signature once the host takes its archive. The host reads the rollup at L1's finalized block, two
		 * behind the latest on the stack's anvil, and an idle stack mines nothing: a checkpoint proven in the newest block
		 * stays unfinalized until more work comes. So each refusal for an unproven archive first sends an Ethereum
		 * transfer, which owes the heartbeat two beats.
		 */
		async function cosignSettleOnceFinal(req: SettleRequestV2): Promise<Answer<Cosign>> {
			const l1 = await sender(m)
			for (const end = Date.now() + FINAL_WAIT_MS; ; ) {
				const answer = await cosignSettle(req)
				if (answer.ok || answer.error !== "ARCHIVE_UNPROVEN" || Date.now() > end) return answer
				const hash = await l1.sendTransaction({ account: l1.account!, chain: l1.chain, to: l1.account!.address, value: 0n })
				await reader.waitForTransactionReceipt({ hash })
				await new Promise((r) => setTimeout(r, 2_000))
			}
		}
		return { address, port: signer.port, pid: signer.pid, register, cosignSettle, cosignSettleOnceFinal, close: signer.close }
	} catch (err) {
		await signer.close()
		throw err
	}
}

/** `startPolicySigner`'s signer, registered. */
export async function policySigner(m: AttachedStack, o: { signatureLimit?: number } = {}) {
	const signer = await startPolicySigner(m, o)
	try {
		await signer.register()
		return signer
	} catch (err) {
		await signer.close()
		throw err
	}
}

export type PolicySigner = Awaited<ReturnType<typeof startPolicySigner>>

/**
 * A settle request whose S1 parts are placeholders: the public parts of a transaction that published no S1, as a
 * client that skips its own S1 check would send them. The signer must refuse it on the missing S1 before it reads them.
 */
export function withoutS1(parts: Omit<SettlePublicParts, "effect">): SettleRequestV2 {
	const { archiveMembershipWitness: w, txEffectsHints } = parts.tx
	const archive = { header: txEffectsHints.txBlockHeader, siblingPath: w.siblingPath }
	const leaf = MembershipWitness.empty(L1_TO_L2_MSG_TREE_HEIGHT)
	return { ...parts, anchor: archive, reg: { archive, leaf } }
}

/** The capsule `emit_validity` reads `s1` from: the payload's fields, zero-padded to the `BoundedVec`'s bound, then its length. */
export function validityCapsule(token: AztecAddress, s1: ValidityV1): Capsule {
	const payload = encodeValidityPayloadV1(s1)
	if (payload.length > MAX_VALIDITY_PAYLOAD)
		throw new Error(`an S1 of ${payload.length} fields outgrows the capsule's ${MAX_VALIDITY_PAYLOAD}`)
	const storage = [...payload, ...Array<bigint>(MAX_VALIDITY_PAYLOAD - payload.length).fill(0n)]
	return new Capsule(
		token,
		VALIDITY_PAYLOAD_SLOT,
		[...storage, BigInt(payload.length)].map((f) => new Fr(f)),
	)
}

/** `payload` with `s1` published: its capsule, and an `emit_validity` call after the payload's own calls. */
export async function withS1(payload: ExecutionPayload, token: AztecAddress, s1: ValidityV1): Promise<ExecutionPayload> {
	const emit = await callPayload(labelledTokenArtifact, token, "emit_validity", [], [validityCapsule(token, s1)])
	return mergeExecutionPayloads([payload, emit])
}
