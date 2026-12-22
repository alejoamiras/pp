/**
 * A recording is one request a local stack produced for the policy, with the verdict the policy must give it.
 * `fixtures/<name>.json` holds it, written by `jsonStringify(recording, true)` and a newline, so the file is
 * exactly what the schema parses back.
 */
import { z } from "zod"
import { SETTLE_REFUSALS, type SettleRefusal, VALIDITY_REFUSALS, type ValidityRefusal } from "../src/refusals"
import { SettleRequestV2Schema, ValidityRequestV1Schema } from "../src/requests"
import { SCENARIOS, type Scenario } from "./scenarios"

/** The verdict a recording expects: accepted, or refused with the code of the first check it fails. */
export type Expectation = { expect: "accepted" } | { expect: "refused"; rule: SettleRefusal | ValidityRefusal }

/** Which `PolicySigner` method a recording's request is for. */
export type RecordedMethod = "signValidity" | "cosignSettle"

/**
 * A recording's name, method, verdict, and the scenario its name claims, which `fixtures:check` holds its request to.
 * A settle recording names in `settles` the validity recording whose exits its transaction's S1 lists.
 */
export type RecordingSpec = { name: string; method: RecordedMethod; scenario: Scenario; settles?: string } & Expectation

/** The chain every recording is made on: the local stack's anvil, whose accounts and keys are public. */
export const LOCAL_CHAIN_ID = 31337

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

const name = z.string().regex(NAME, "name must be kebab-case")

/** A method's two verdict forms, their fields in the order a file holds them; `rule` is the codes it may name. */
const forMethod = <M extends RecordedMethod, R extends z.ZodType, C extends z.ZodType>(method: M, request: R, rule: C) =>
	[
		z.object({ name, method: z.literal(method), expect: z.literal("accepted"), request }),
		z.object({ name, method: z.literal(method), expect: z.literal("refused"), rule, request }),
	] as const

export const RecordingSchema = z.union([
	...forMethod("signValidity", ValidityRequestV1Schema, z.enum(VALIDITY_REFUSALS)),
	...forMethod("cosignSettle", SettleRequestV2Schema, z.enum(SETTLE_REFUSALS)),
])

export type Recording = z.output<typeof RecordingSchema>

const accepted = (name: keyof typeof SCENARIOS, method: RecordedMethod): RecordingSpec => ({
	name,
	method,
	expect: "accepted",
	scenario: SCENARIOS[name],
})

const settles = (name: keyof typeof SCENARIOS, s1: keyof typeof SCENARIOS): RecordingSpec => ({
	...accepted(name, "cosignSettle"),
	settles: s1,
})

/**
 * Every recording the suite holds: an S1 for each operation the token signs, and an S2 for each exit message those
 * operations leave. Screened requests carry their signed ASP record in `asp.liveness`.
 */
export const RECORDINGS: readonly RecordingSpec[] = [
	accepted("s1-claim", "signValidity"),
	accepted("s1-transfer-single", "signValidity"),
	accepted("s1-transfer-pair", "signValidity"),
	accepted("s1-transfer-labels", "signValidity"),
	accepted("s1-transfer-self", "signValidity"),
	accepted("s1-exit-private", "signValidity"),
	accepted("s1-exit-private-pair", "signValidity"),
	accepted("s1-ragequit", "signValidity"),
	accepted("s1-identical-exits", "signValidity"),
	accepted("s1-unrelated-logs", "signValidity"),
	settles("s2-exit-private", "s1-exit-private"),
	settles("s2-exit-private-pair", "s1-exit-private-pair"),
	settles("s2-ragequit", "s1-ragequit"),
	settles("s2-identical-exits-first", "s1-identical-exits"),
	settles("s2-identical-exits-second", "s1-identical-exits"),
	settles("s2-unrelated-logs", "s1-unrelated-logs"),
]
