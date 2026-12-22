/**
 * The screened kind's client half on the attached stack: the record the stack's bot signed with the local ASP key, read
 * from the file the manifest names, and the request for a screened labelled-token transfer built on it.
 */
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Contract } from "@aztec-labs/aztec.js/contracts"
import { MAX_PRIVATE_CALL_STACK_LENGTH_PER_CALL } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { type ExecutionPayload, TxStatus } from "@aztec-labs/stdlib/tx"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { waitForTx } from "@aztec-labs/aztec.js/node"
import { validitySiloedTagV1 } from "@pp/bridge-spec/aztec/da"
import type { ValidityV1 } from "@pp/bridge-spec/aztec/validity"
import { type AspSnapshot, type Hex, type LabelPath, pathFor, provesAgainst, type RootRecord, readRootRecord } from "@pp/label-paths"
import type { CreatedNote, ExitEntry, SpentNote, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { decodeTxEffectHint } from "@pp/tee-policy/tx-effect-hint"
import type { Address } from "viem"
import { inject } from "vitest"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "../../../../src/artifacts"
import { callPayload, sponsored } from "../../../../src/client/payload"
import {
	type AspRecordTrust,
	outputsOf,
	parseSignedAspLists,
	type SignedAspLists,
	type SimulatedEffects,
	screenedValidityRequest,
	type ValidityLink,
	verifiedAspRecord,
	withS1,
} from "../../../../src/client/validity-request"
import { withOneOutputSeed } from "../../../../src/output-seed"
import type { ProvenTx } from "../../../../scripts/account"
import { sponsoredFpcFee } from "../../../../scripts/script-l2"
import type { Device, Holder } from "./actors"
import type { exitKit } from "./exit-kit"
import { effectsOf, linkOn, type PolicySigner, signedS1, type StoredNote, spentNotes, withOthers } from "./policy-kit"
import { by, DeadlineError } from "./pool-path"
import type { AttachedStack } from "./stack"

type Kit = ReturnType<typeof exitKit>

/** The bot signs on its first tick and every 300 s of chain time after; a post it signs lands about 150 s later. */
const RECORD_TIMEOUT_MS = 240_000
/** The part of the registry's 900 s window a request keeps for its transaction to land. */
const MARGIN_SEC = 300n
/** How much older a record may grow between the wait that picks it and the simulation's anchor. */
const FRESH_SLACK_SEC = 60n

type LabelAmount = { label: bigint; amount: bigint }

/** What a case waits for in the bot's signed record, and how it reads in an error. */
export type RecordNeed = { what: string; covers(x: SignedAspLists): boolean | Promise<boolean> }

const snapshotOf = (x: SignedAspLists): AspSnapshot => {
	const { sequence, poolRoot, birthRoot } = x.signed.record
	return { sequence, poolRoot, birthRoot, poolLeaves: [...x.lists.pool], birthLeaves: [...x.lists.birth] }
}

/** The record at `path`, or undefined while there is none; a file that is not a record throws. */
function readRecord(path: string): SignedAspLists | undefined {
	try {
		return parseSignedAspLists(JSON.parse(readFileSync(path, "utf8")))
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined
		throw e
	}
}

/** Whether `x` covers `need`; false once `deadline` passes with `covers` still running. */
async function covered(need: RecordNeed, x: SignedAspLists, deadline: number): Promise<boolean> {
	try {
		return await by(deadline, Promise.resolve(need.covers(x)))
	} catch (e) {
		if (e instanceof DeadlineError) return false
		throw e
	}
}

/**
 * The latest record the attached stack's bot signed, once it covers `need`, read whole from the file the manifest's bot
 * block names (the stack writes it by rename). A file that is not a record ends the wait, and so does `timeoutMs`, a
 * `covers` still running included.
 */
export async function signedAspRecord(m: AttachedStack, need: RecordNeed, timeoutMs = RECORD_TIMEOUT_MS): Promise<SignedAspLists> {
	const name = m.bot?.aspRecordFile
	if (!name) throw new Error("the attached stack's bot names no ASP record file, so it signs no record")
	const path = join(dirname(inject("manifestPath")), name)
	const deadline = Date.now() + timeoutMs
	let seen = "no record yet"
	while (Date.now() < deadline) {
		const x = readRecord(path)
		if (x && (await covered(need, x, deadline))) return x
		if (x) seen = `the latest, signed at ${x.signed.signedAt}, does not`
		if (Date.now() >= deadline) break
		await new Promise((r) => setTimeout(r, 1_000))
	}
	throw new Error(`no record the bot signed covered ${need.what} within ${timeoutMs} ms (${seen}); see the bot's log`)
}

type Need = {
	what: string
	/** Whether the record's lists are the ones wanted. */
	lists(s: AspSnapshot): boolean
	/** Whether the registry's record at the latest block is the one wanted, given the signed record's root. */
	registry(r: RootRecord, root: bigint): boolean
}

/**
 * A record that passes `n`, signed recently enough that an anchor in the next `FRESH_SLACK_SEC` still leaves it
 * `trust`'s margin: an older one waits for the bot's next sign.
 */
function onChain(m: AttachedStack, dev: Device, trust: AspRecordTrust, n: Need): RecordNeed {
	return {
		what: `${n.what}, fresh`,
		covers: async (x) => {
			if (!n.lists(snapshotOf(x))) return false
			const head = await dev.node.getBlockData("latest")
			if (!head) return false
			const age = head.header.globalVariables.timestamp - x.signed.signedAt
			if (age + FRESH_SLACK_SEC > trust.windowSec - trust.marginSec) return false
			const at = Number(head.header.globalVariables.blockNumber)
			const record = await readRootRecord({ aztecNode: m.aztecNode, registry: m.bridge.registry as Hex, at })
			return n.registry(record, x.signed.record.root)
		},
	}
}

/** A fresh record whose lists hold every one of `labels`, under a root the registry proves. */
export const holdsLabels = (m: AttachedStack, dev: Device, trust: AspRecordTrust, labels: readonly bigint[]) =>
	onChain(m, dev, trust, {
		what: `labels ${labels.join(", ")} under a root the registry proves`,
		lists: (s) => labels.every((l) => pathFor(s, l) !== null),
		registry: provesAgainst,
	})

/**
 * A fresh record whose lists no longer hold `label`, once the registry holds its root and proves `retired` no more.
 * Proving the new root is not enough: a list that drops a label can repeat an older one, whose root the registry may
 * still keep as its prior beside `retired`.
 */
export const lacksLabel = (m: AttachedStack, dev: Device, trust: AspRecordTrust, label: bigint, retired: bigint) =>
	onChain(m, dev, trust, {
		what: `no label ${label}, posted, with root ${retired} retired`,
		lists: (s) => pathFor(s, label) === null,
		registry: (r, root) => r.root === root && !provesAgainst(r, retired),
	})

/** The trust a screened request is checked under: the ASP key and window the registry's preimage commits to. */
export function aspTrustOf(link: ValidityLink, registry: Hex): AspRecordTrust {
	const [, , , signer, window] = link.proof.aspRegistryPreimage.constructorArgs
	if (!signer || !window) throw new Error("the registry's preimage holds no ASP key and window")
	return {
		signer: `0x${signer.toBigInt().toString(16).padStart(40, "0")}`,
		windowSec: window.toBigInt(),
		binding: { chainId: link.core.chainId, rollupVersion: link.core.rollupVersion, registry },
		marginSec: MARGIN_SEC,
	}
}

const pathArg = (p: LabelPath) => ({ index: p.index, depth: p.depth, siblings: [...p.siblings] })

/** A screened transaction as simulated, before its S1. */
export type Screened = {
	spends: SpentNote[]
	outputs: CreatedNote[]
	/**
	 * The request for its S1, checked against `simulated`, by default the simulation's effects. The builder runs the
	 * policy on it, so this rejects with the policy's refusal when it signs none.
	 */
	request(simulated?: SimulatedEffects): Promise<ValidityRequestV1>
	/** The same transaction carrying `s1`, proven as its wallet sends it, and not sent. */
	prove(s1: ValidityV1): Promise<ProvenTx>
}

type ScreenedCall = {
	holder: Holder
	notes: readonly StoredNote[]
	/** The labels the call spends, each checked against the bot's record. */
	labels: readonly bigint[]
	/** The call, given each label's path in that record's tree. */
	call(paths: ReadonlyMap<bigint, LabelPath>): Promise<ExecutionPayload>
	exits?: readonly ExitEntry[]
	/** Other token instances whose `emit_validity` publishes the same S1 in the transaction, each under its own tag. */
	also?: readonly AztecAddress[]
}

/**
 * One sponsored screened transaction from `holder`, as simulated, its request built with the bot's fresh record for its
 * labels, checked under the registry's preimage at the simulation's anchor.
 */
async function screened(k: Kit, o: ScreenedCall): Promise<Screened> {
	const { node, link } = await linkOn(k)
	const trust = aspTrustOf(link, k.m.bridge.registry as Hex)
	const record = await signedAspRecord(k.m, holdsLabels(k.m, k.dev(), trust, o.labels))
	const pathsIn = (s: AspSnapshot) => new Map(o.labels.map((l) => [l, pathFor(s, l) as LabelPath]))
	const token = AztecAddress.fromStringUnsafe(k.m.bridge.token)
	// One seed for the simulation and the proof, so both write the notes the request lists.
	const seeded = withOneOutputSeed(await o.call(pathsIn(snapshotOf(record))), token)
	const simulation = await k.dev().wallet.simulateTx(await sponsored(seeded), { from: o.holder.address })
	const anchor = simulation.publicInputs.constants.anchorBlockHeader
	const { liveness, snapshot } = verifiedAspRecord(record, trust, anchor.globalVariables.timestamp)
	const spends = await spentNotes(k, o.holder, o.notes, simulation, anchor, link.core)
	const outputs = outputsOf(simulation, token)
	const asp = { liveness, paths: pathsIn(snapshot) }
	return {
		spends,
		outputs,
		request: (simulated = effectsOf(simulation.publicInputs)) =>
			screenedValidityRequest(node, link, spends, { outputs, anchor, simulated, asp, exits: o.exits }),
		prove: async (s1) => o.holder.prove(await sponsored(await withOthers(await withS1(seeded, token, s1, anchor), o.also, s1, anchor))),
	}
}

/** A transfer of `amount` of `label` from `holder` to `to`, or to `holder` itself when `to` is absent. */
type Transfer = { holder: Holder; label: bigint; amount: bigint; to?: AztecAddress }

/** `o`'s `transfer_private`, checked against `path`. */
const transferCall = (k: Kit, o: Transfer, path: LabelPath) =>
	callPayload(labelledTokenArtifact, AztecAddress.fromStringUnsafe(k.m.bridge.token), "transfer_private", [
		o.to ?? o.holder.address,
		o.amount,
		new Fr(o.label),
		pathArg(path),
	])

/** `o`'s transfer from `notes` (`transfer_private`). */
export function screenedTransfer(k: Kit, o: Transfer & { notes: readonly StoredNote[]; also?: readonly AztecAddress[] }) {
	return screened(k, { ...o, labels: [o.label], call: (paths) => transferCall(k, o, paths.get(o.label)!) })
}

/** Each part as the token's `LabelPart`: its amount, its label, and the label's path. */
const partArgs = (parts: readonly LabelAmount[], paths: ReadonlyMap<bigint, LabelPath>) =>
	parts.map((p) => ({ amount: p.amount, label: new Fr(p.label), path: pathArg(paths.get(p.label)!) }))

type PartsFrom = { holder: Holder; notes: readonly StoredNote[]; to: AztecAddress }

/** `holder` pays `to` two parts of two labels from `notes` in one call (`transfer_private_pair`). */
export function screenedPairTransfer(k: Kit, o: PartsFrom & { parts: readonly [LabelAmount, LabelAmount] }) {
	const token = AztecAddress.fromStringUnsafe(k.m.bridge.token)
	return screened(k, {
		...o,
		labels: o.parts.map((p) => p.label),
		call: (paths) => callPayload(labelledTokenArtifact, token, "transfer_private_pair", [o.to, partArgs(o.parts, paths)]),
	})
}

/** The token's `MAX_LABELS`: `transfer_private_labels` takes this many slots, and spends each one whose amount is not 0. */
const MAX_LABELS = MAX_PRIVATE_CALL_STACK_LENGTH_PER_CALL

/** `holder` pays `to` a part of each of `parts`' labels from `notes` in one call (`transfer_private_labels`). */
export function screenedLabelsTransfer(k: Kit, o: PartsFrom & { parts: readonly LabelAmount[] }) {
	const token = AztecAddress.fromStringUnsafe(k.m.bridge.token)
	const unused = MAX_LABELS - o.parts.length
	if (o.parts.length === 0 || unused < 0) throw new RangeError(`a label-list transfer pays 1 to ${MAX_LABELS} labels`)
	const call = (paths: ReadonlyMap<bigint, LabelPath>) => {
		const used = partArgs(o.parts, paths)
		// The contract never reads an unused slot's label or path; any well-formed path fills it.
		const empty = {
			amount: 0n,
			label: Fr.ZERO,
			path: { ...used[0]!.path, index: 0, depth: 0, siblings: used[0]!.path.siblings.map(() => 0n) },
		}
		const slots = [...used, ...Array(unused).fill(empty)] as typeof used
		return callPayload(labelledTokenArtifact, token, "transfer_private_labels", [
			o.to,
			slots.map((s) => s.amount),
			slots.map((s) => s.label),
			slots.map((s) => s.path),
		])
	}
	return screened(k, { ...o, labels: o.parts.map((p) => p.label), call })
}

/** The simulation of `screenedTransfer`'s call with `path`, whatever record holds it: the token's own label check. */
export async function simulatedTransfer(k: Kit, o: Transfer & { path: LabelPath }) {
	const token = AztecAddress.fromStringUnsafe(k.m.bridge.token)
	const seeded = withOneOutputSeed(await transferCall(k, o, o.path), token)
	return k.dev().wallet.simulateTx(await sponsored(seeded), { from: o.holder.address })
}

/** `label`'s path in `x`'s tree, which must hold it. */
export function recordPath(x: SignedAspLists, label: bigint): LabelPath {
	const path = pathFor(snapshotOf(x), label)
	if (!path) throw new Error(`the record holds no label ${label}`)
	return path
}

/**
 * `holder` exits one part, or two parts of two labels, from `notes` to `payee` in one message: `exit_private` or
 * `exit_private_pair`.
 */
export function screenedExit(
	k: Kit,
	o: {
		holder: Holder
		notes: readonly StoredNote[]
		payee: Address
		parts: readonly [LabelAmount] | readonly [LabelAmount, LabelAmount]
	},
) {
	const token = AztecAddress.fromStringUnsafe(k.m.bridge.token)
	const hub = AztecAddress.fromStringUnsafe(k.m.bridge.hub)
	const payee = EthAddress.fromString(o.payee)
	const exit: ExitEntry = { kind: "screened", payee: o.payee, parts: o.parts.map((p) => ({ label: new Fr(p.label), amount: p.amount })) }
	const call = (paths: ReadonlyMap<bigint, LabelPath>) => {
		const [one, two] = partArgs(o.parts, paths)
		if (two) return callPayload(tokenBridgeHubArtifact, hub, "exit_private_pair", [token, payee, [one, two]])
		return callPayload(tokenBridgeHubArtifact, hub, "exit_private", [token, payee, one!.amount, one!.label, one!.path])
	}
	return screened(k, { ...o, labels: o.parts.map((p) => p.label), exits: [exit], call })
}

/**
 * A second `LabelledToken` instance, deployed by `holder` with the sponsor and known to the kit's device: an unrelated
 * token whose `emit_validity` logs ride in the bridge token's transactions under the second token's own tag.
 */
export async function otherToken(k: Kit, holder: Holder): Promise<AztecAddress> {
	const wallet = k.dev().wallet
	const { fee } = await sponsoredFpcFee(wallet)
	const registry = AztecAddress.fromStringUnsafe(k.m.bridge.registry as Hex)
	const deploy = Contract.deploy(wallet, labelledTokenArtifact, ["Other", "OTH", 18, holder.address, registry], "constructor", {
		salt: Fr.random(),
	} as never)
	const sent = (await deploy.send({ from: holder.address, fee, wait: { waitForStatus: TxStatus.PROPOSED } } as never)) as unknown as {
		contract: { address: AztecAddress }
	}
	return sent.contract.address
}

/** Which of `tokens` publish a validity log in the transaction effect `hint` encodes: each token's siloed tag found. */
export async function validityTokensIn(hint: Parameters<typeof decodeTxEffectHint>[0], tokens: readonly AztecAddress[]) {
	const tags = new Set(decodeTxEffectHint(hint).privateLogs.map((l) => l.getEmittedFields()[0]?.toBigInt()))
	const found = await Promise.all(tokens.map(async (t) => tags.has(await validitySiloedTagV1(t.toString() as Hex))))
	return tokens.filter((_, i) => found[i])
}

/**
 * `t` carrying `signer`'s S1, proven and not sent. The proof picks its notes again, so its effects must still make what
 * the request lists, or the case fails before anything reaches the node.
 */
export async function provenWithS1(k: Kit, signer: Pick<PolicySigner, "signValidity">, t: Screened) {
	const request = await t.request()
	const proven = await t.prove(await signedS1(k, signer, request, "the screened transaction"))
	await t.request(effectsOf(proven.tx.data))
	return { request, proven }
}

/** Sends `proven` and waits until a block holds it; a revert throws. */
export async function landed(k: Kit, proven: ProvenTx) {
	await k.dev().node.sendTx(proven.tx)
	return waitForTx(k.dev().node, proven.txHash, { waitForStatus: TxStatus.PROPOSED })
}
