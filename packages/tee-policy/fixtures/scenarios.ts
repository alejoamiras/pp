/**
 * What each recording's name claims about its request, as a predicate `fixtures:check` holds the file to. A settle
 * recording is read through the S1 its transaction publishes for the link's token. Together the predicates tell apart
 * every pair of recordings of one method, so a file filed under another recording's name fails.
 */
import type { Fr } from "@aztec-labs/foundation/curves/bn254"
import { decodeValidityLogsV1, validitySiloedTagV1 } from "@pp/bridge-spec/aztec/da"
import type { ValidityV1 } from "@pp/bridge-spec/aztec/validity"
import type { ExitEntry, SettleRequestV2, ValidityRequestV1 } from "../src/policy-signer"
import { type OneS1, oneS1 } from "../src/s1"
import type { Recording } from "./schema"

type Hex = `0x${string}`

/** A recording's claim in words, and whether a recording holds it. */
export type Scenario = { claim: string; holds: (r: Recording) => Promise<boolean> }

const validity = (claim: string, test: (q: ValidityRequestV1) => boolean | Promise<boolean>): Scenario => ({
	claim,
	holds: async (r) => r.method === "signValidity" && (await test(r.request)),
})

/** A settle scenario, tested against the request and the S1 its transaction publishes; no S1 holds none. */
const settle = (claim: string, test: (q: SettleRequestV2, s1: ValidityV1) => boolean | Promise<boolean>): Scenario => ({
	claim,
	holds: async (r) => {
		if (r.method !== "cosignSettle") return false
		const found = await publishedS1(r.request)
		return "s1" in found && (await test(r.request, found.s1))
	},
})

/** The S1 a settle request's transaction publishes for the link's token, as the policy reads it. */
export const publishedS1 = (q: SettleRequestV2): Promise<OneS1> =>
	oneS1(
		q.tx.txEffectsHints.txEffect.privateLogs.map((l) => ({ getEmittedFields: () => l })),
		q.core.token,
	)

/**
 * How many tags other than the token's own carry one complete S1 alone: a header, its chunks and the payload hash. It
 * cannot tell whose tag it is or check a signature, and a tag holding more than one S1 counts as none. The record case
 * reads the second token's S1 under that token's own tag.
 */
async function otherS1s(logs: readonly Fr[][], token: Hex): Promise<number> {
	const own = await validitySiloedTagV1(token)
	const fields = logs.map((l) => l.map((f) => f.toBigInt()))
	const tags = new Set(fields.map((l) => l[0]).filter((t) => t !== undefined && t !== own))
	let found = 0
	for (const tag of tags) {
		// The decoder reads only the token's own tag, so a group is read as if the token had emitted it.
		const group = fields.filter((l) => l[0] === tag).map((l) => [own, ...l.slice(1)])
		if (
			await decodeValidityLogsV1(group, token).then(
				() => true,
				() => false,
			)
		)
			found++
	}
	return found
}

const spentLabels = (q: ValidityRequestV1) => new Set(q.spends.map((s) => s.label.toString()))
const holders = (q: ValidityRequestV1) => new Set(q.spends.map((s) => s.owner.address.toString()))
/** The outputs to accounts that spend nothing in the request. */
const toOthers = (q: ValidityRequestV1) => q.outputs.filter((o) => !holders(q).has(o.owner.toString()))
const toAnother = (q: ValidityRequestV1) => toOthers(q).length > 0
/** Some output goes back to an account that spends in the request: change, or the whole transfer to itself. */
const toHolder = (q: ValidityRequestV1) => q.outputs.some((o) => holders(q).has(o.owner.toString()))
const screened = (q: ValidityRequestV1, labels: number) => q.kind === "screened" && spentLabels(q).size === labels
/** A screened transfer of `labels` labels and no exit, every spent label reaching the one other account. */
function transfer(q: ValidityRequestV1, labels: number): boolean {
	const sent = toOthers(q)
	const reached = new Set(sent.map((o) => o.label.toString()))
	const sole = new Set(sent.map((o) => o.owner.toString())).size === 1
	return screened(q, labels) && q.exits.length === 0 && sole && [...spentLabels(q)].every((l) => reached.has(l))
}
const oneExit = (q: ValidityRequestV1, kind: ExitEntry["kind"], parts: number) =>
	q.exits.length === 1 && q.exits[0]?.kind === kind && q.exits[0].parts.length === parts
const sameExit = (a: ExitEntry, b: ExitEntry) =>
	a.kind === b.kind &&
	a.payee.toLowerCase() === b.payee.toLowerCase() &&
	a.parts.length === b.parts.length &&
	a.parts.every((p, i) => p.amount === b.parts[i]?.amount && p.label.equals(b.parts[i]!.label))
const creatingOtherS1s = async (q: ValidityRequestV1) =>
	(await Promise.all(q.spends.map((s) => otherS1s(s.creation.tx.txEffectsHints.txEffect.privateLogs, q.core.token)))).some((n) => n > 0)

/** Where the settled message sits among the transaction's copies of it: its rank and the number of copies. */
function copies(q: SettleRequestV2): { rank: number; of: number } {
	const msgs = q.tx.txEffectsHints.txEffect.l2ToL1Msgs
	const mine = msgs[q.indexInTx]
	const at = mine === undefined ? [] : msgs.flatMap((m, i) => (m.equals(mine) ? [i] : []))
	return { rank: at.indexOf(q.indexInTx), of: at.length }
}
const settledOther = (q: SettleRequestV2) => otherS1s(q.tx.txEffectsHints.txEffect.privateLogs, q.core.token)
const oneSettled = (q: SettleRequestV2, s1: ValidityV1, kind: ValidityV1["kind"]) =>
	s1.kind === kind && s1.exitMessageHashes.length === 1 && copies(q).of === 1

export const SCENARIOS = {
	"s1-claim": validity("two bridged notes claimed in one transaction", (q) => q.kind === "claims" && q.claims.length === 2),
	"s1-transfer-single": validity(
		"a screened transfer of part of one label to one other account, its change kept",
		(q) => transfer(q, 1) && toHolder(q),
	),
	"s1-transfer-pair": validity("a screened transfer of two labels, each reaching one other account", (q) => transfer(q, 2)),
	"s1-transfer-labels": validity("a screened transfer of three labels, each reaching one other account", (q) => transfer(q, 3)),
	"s1-transfer-self": validity(
		"a screened transfer of one label to its holder",
		(q) => screened(q, 1) && q.exits.length === 0 && q.outputs.length > 0 && !toAnother(q),
	),
	"s1-exit-private": validity(
		"one screened exit of part of one label, its change kept, with nothing sent to another account",
		(q) => screened(q, 1) && oneExit(q, "screened", 1) && toHolder(q) && !toAnother(q),
	),
	"s1-exit-private-pair": validity(
		"one screened exit of two parts of two labels, with nothing sent to another account",
		(q) =>
			screened(q, 2) &&
			oneExit(q, "screened", 2) &&
			new Set(q.exits[0]?.parts.map((p) => p.label.toString())).size === 2 &&
			!toAnother(q),
	),
	"s1-ragequit": validity(
		"a ragequit of part of one note, its change kept, with no complete S1 under another tag in the creating transaction",
		async (q) =>
			q.kind === "ragequit" && q.spends.length === 1 && oneExit(q, "ragequit", 1) && toHolder(q) && !(await creatingOtherS1s(q)),
	),
	"s1-identical-exits": validity(
		"two identical ragequits in one transaction",
		(q) => q.kind === "ragequit" && q.exits.length === 2 && q.exits[0]?.kind === "ragequit" && sameExit(q.exits[0], q.exits[1]!),
	),
	"s1-unrelated-logs": validity(
		"a ragequit of one note whose creating transaction also carries a complete S1 under another tag",
		async (q) => q.kind === "ragequit" && q.spends.length === 1 && oneExit(q, "ragequit", 1) && (await creatingOtherS1s(q)),
	),
	"s2-exit-private": settle(
		"the settle of a screened exit of one note",
		(q, s1) => oneSettled(q, s1, "screened") && s1.requiredNullifiers.length === 1,
	),
	"s2-exit-private-pair": settle(
		"the settle of a screened exit of two notes",
		(q, s1) => oneSettled(q, s1, "screened") && s1.requiredNullifiers.length === 2,
	),
	"s2-ragequit": settle(
		"the settle of a ragequit, with no complete S1 under another tag in its transaction",
		async (q, s1) => oneSettled(q, s1, "ragequit") && (await settledOther(q)) === 0,
	),
	"s2-identical-exits-first": settle(
		"the settle of the first of two identical ragequit messages",
		(q, s1) => s1.kind === "ragequit" && s1.exitMessageHashes.length === 2 && copies(q).of === 2 && copies(q).rank === 0,
	),
	"s2-identical-exits-second": settle(
		"the settle of the second of two identical ragequit messages",
		(q, s1) => s1.kind === "ragequit" && s1.exitMessageHashes.length === 2 && copies(q).of === 2 && copies(q).rank === 1,
	),
	"s2-unrelated-logs": settle(
		"the settle of a ragequit whose transaction also carries a complete S1 under another tag",
		async (q, s1) => oneSettled(q, s1, "ragequit") && (await settledOther(q)) > 0,
	),
} satisfies Record<string, Scenario>
