/**
 * What each recording's name claims about its request, as a predicate `fixtures:check` holds the file to. A settle
 * recording is read through the S1 its transaction publishes for the link's token. Together the predicates tell apart
 * every pair of recordings of one method, so a file filed under another recording's name fails.
 */
import type { Fr } from "@aztec-labs/foundation/curves/bn254"
import { decodeValidityLogsV1, validitySiloedTagV1 } from "@pp/bridge-spec/aztec/da"
import type { ValidityV1 } from "@pp/bridge-spec/aztec/validity"
import type { ExitEntry, SettleRequestV2, ValidityRequestV1 } from "../src/policy-signer"
import { oneS1 } from "../src/s1"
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
		const found = await oneS1(wrapped(r.request.tx.txEffectsHints.txEffect.privateLogs), r.request.core.token)
		return "s1" in found && (await test(r.request, found.s1))
	},
})

const wrapped = (logs: readonly Fr[][]) => logs.map((l) => ({ getEmittedFields: () => l }))

/** How many tags other than the token's own carry logs that decode as a complete S1. */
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

const labelsOf = (q: ValidityRequestV1) => new Set(q.spends.map((s) => s.label.toString())).size
const holders = (q: ValidityRequestV1) => new Set(q.spends.map((s) => s.owner.address.toString()))
/** Some output goes to an account that spends nothing in the request. */
const toAnother = (q: ValidityRequestV1) => q.outputs.some((o) => !holders(q).has(o.owner.toString()))
/** Some output goes back to an account that spends in the request: change, or the whole transfer to itself. */
const toHolder = (q: ValidityRequestV1) => q.outputs.some((o) => holders(q).has(o.owner.toString()))
const screened = (q: ValidityRequestV1, labels: number) => q.kind === "screened" && labelsOf(q) === labels
const transfer = (q: ValidityRequestV1, labels: number) => screened(q, labels) && q.exits.length === 0 && toAnother(q)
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
	"s1-transfer-single": validity("a screened transfer of part of one label to another account", (q) => transfer(q, 1) && toHolder(q)),
	"s1-transfer-pair": validity("a screened transfer of two labels to another account", (q) => transfer(q, 2)),
	"s1-transfer-labels": validity("a screened transfer of three labels to another account", (q) => transfer(q, 3)),
	"s1-transfer-self": validity(
		"a screened transfer of one label to its holder",
		(q) => screened(q, 1) && q.exits.length === 0 && q.outputs.length > 0 && !toAnother(q),
	),
	"s1-exit-private": validity(
		"one screened exit of part of one label",
		(q) => screened(q, 1) && oneExit(q, "screened", 1) && toHolder(q),
	),
	"s1-exit-private-pair": validity("one screened exit of two labels", (q) => screened(q, 2) && oneExit(q, "screened", 2)),
	"s1-ragequit": validity(
		"a ragequit of part of a note, its change kept, with no other token's S1 in the creating transaction",
		async (q) => q.kind === "ragequit" && oneExit(q, "ragequit", 1) && toHolder(q) && !(await creatingOtherS1s(q)),
	),
	"s1-identical-exits": validity(
		"two identical ragequits in one transaction",
		(q) => q.kind === "ragequit" && q.exits.length === 2 && sameExit(q.exits[0]!, q.exits[1]!),
	),
	"s1-unrelated-logs": validity(
		"a ragequit whose spent note's creating transaction also carries another token's S1",
		async (q) => q.kind === "ragequit" && oneExit(q, "ragequit", 1) && (await creatingOtherS1s(q)),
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
		"the settle of a ragequit, with no other token's S1 in its transaction",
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
		"the settle of a ragequit whose transaction also carries another token's S1",
		async (q, s1) => oneSettled(q, s1, "ragequit") && (await settledOther(q)) > 0,
	),
} satisfies Record<string, Scenario>
