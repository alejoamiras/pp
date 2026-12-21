/**
 * The screened kind's client half on the attached stack: the record the stack's bot signed with the local ASP key, read
 * from the file the manifest names, and the request for a screened labelled-token transfer built on it.
 */
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { type AspSnapshot, type Hex, type LabelPath, pathFor, provesAgainst, readRootRecord } from "@pp/label-paths"
import type { CreatedNote, SpentNote, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { inject } from "vitest"
import { labelledTokenArtifact } from "../../../../src/artifacts"
import { callPayload, sponsored } from "../../../../src/client/payload"
import {
	type AspRecordTrust,
	outputsOf,
	parseSignedAspLists,
	type SignedAspLists,
	screenedValidityRequest,
	type ValidityLink,
	verifiedAspRecord,
} from "../../../../src/client/validity-request"
import { withOneOutputSeed } from "../../../../src/output-seed"
import type { Account } from "./actors"
import type { exitKit } from "./exit-kit"
import { effectsOf, linkOn, type StoredNote, spentNotes } from "./policy-kit"
import { by, DeadlineError } from "./pool-path"
import type { AttachedStack } from "./stack"

type Kit = ReturnType<typeof exitKit>

/** The bot signs on its first tick and every 300 s of chain time after; a post it signs lands about 150 s later. */
const RECORD_TIMEOUT_MS = 240_000
/** The part of the registry's 900 s window a request keeps for its transaction to land. */
const MARGIN_SEC = 300n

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

/** A record whose lists hold `label`, under a root the registry's latest record proves. */
export function holdsLabelOnChain(m: AttachedStack, dev: ReturnType<Kit["dev"]>, label: bigint): RecordNeed {
	return {
		what: `label ${label} under a root the registry holds`,
		covers: async (x) => {
			if (!pathFor(snapshotOf(x), label)) return false
			const head = await dev.node.getBlockData("latest")
			if (!head) return false
			const at = Number(head.header.globalVariables.blockNumber)
			const record = await readRootRecord({ aztecNode: m.aztecNode, registry: m.bridge.registry as Hex, at })
			return provesAgainst(record, x.signed.record.root)
		},
	}
}

/** The trust a screened request is checked under: the ASP key and window the registry's preimage commits to. */
function aspTrustOf(link: ValidityLink, registry: Hex): AspRecordTrust {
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

/**
 * One sponsored transaction in which `holder` pays itself `amount` of `label` from `notes` (`transfer_private`), as
 * simulated: the notes it spends, the outputs it writes, and `request`, which builds the request for its S1 with the
 * bot's record for the label checked under the registry's preimage at the simulation's anchor. The builder runs the
 * policy on it, so `request` rejects with the policy's refusal when it signs none.
 */
export async function screenedTransfer(
	k: Kit,
	o: { holder: Account; notes: readonly StoredNote[]; label: bigint; amount: bigint },
): Promise<{ spends: SpentNote[]; outputs: CreatedNote[]; request(): Promise<ValidityRequestV1> }> {
	const record = await signedAspRecord(k.m, holdsLabelOnChain(k.m, k.dev(), o.label))
	const path = pathFor(snapshotOf(record), o.label) as LabelPath
	const token = AztecAddress.fromStringUnsafe(k.m.bridge.token)
	const call = await callPayload(labelledTokenArtifact, token, "transfer_private", [
		o.holder.address,
		o.amount,
		new Fr(o.label),
		pathArg(path),
	])
	const simulation = await k.dev().wallet.simulateTx(await sponsored(withOneOutputSeed(call, token)), { from: o.holder.address })
	const anchor = simulation.publicInputs.constants.anchorBlockHeader
	const { node, link } = await linkOn(k)
	const { liveness, snapshot } = verifiedAspRecord(record, aspTrustOf(link, k.m.bridge.registry as Hex), anchor.globalVariables.timestamp)
	const spends = await spentNotes(k, o.holder, o.notes, simulation, anchor, link.core)
	const outputs = outputsOf(simulation, token)
	const request = () =>
		screenedValidityRequest(node, link, spends, {
			outputs,
			anchor,
			simulated: effectsOf(simulation.publicInputs),
			asp: { liveness, paths: new Map([[o.label, pathFor(snapshot, o.label) as LabelPath]]) },
		})
	return { spends, outputs, request }
}
