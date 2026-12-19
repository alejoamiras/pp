import { Fr } from "@aztec-labs/aztec.js/fields"
import { MAX_L2_TO_L1_MSGS_PER_TX, MAX_NULLIFIERS_PER_TX } from "@aztec-labs/constants"
import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { propertyParams } from "../../../vitest.base"
import { checkConservation, type Flows, type LabelledValue } from "./conservation"
import { type ValidityRefusal, ValidityRefusedError } from "./refusals"

const refusalOf = (flows: Flows): ValidityRefusal | undefined => {
	try {
		checkConservation(flows)
		return undefined
	} catch (err) {
		if (err instanceof ValidityRefusedError) return err.code
		throw err
	}
}

// Small labels repeat, so groups often share one; p - 1 sits at the range's top.
const label = fc.oneof(fc.bigInt({ min: 1n, max: 3n }), fc.constant(Fr.MODULUS - 1n))
// Small enough that no label's total in a request leaves 128 bits.
const amount = fc.bigInt({ min: 1n, max: 2n ** 120n })

/** `total` cut at up to three points: the parts of a split, or one part for a merge. */
const cutsOf = (total: bigint) =>
	(total > 1n ? fc.uniqueArray(fc.bigInt({ min: 1n, max: total - 1n }), { maxLength: 3 }) : fc.constant<bigint[]>([])).map((cuts) => {
		const edges = [0n, ...cuts.sort((a, b) => (a < b ? -1 : 1)), total]
		return edges.slice(1).map((edge, i) => edge - edges[i]!)
	})

/** One label's inputs, and their total cut into parts, each a created note or an exit part. */
const group = fc.record({ label, inputs: fc.array(amount, { minLength: 1, maxLength: 4 }) }).chain(({ label, inputs }) =>
	cutsOf(inputs.reduce((a, b) => a + b, 0n)).chain((parts) =>
		fc.array(fc.boolean(), { minLength: parts.length, maxLength: parts.length }).map((toExit) => ({
			inputs: inputs.map((value) => ({ label, value })),
			outputs: parts.filter((_, i) => !toExit[i]).map((value) => ({ label, value })),
			parts: parts.filter((_, i) => toExit[i]).map((value) => ({ label, value })),
		})),
	),
)

const shuffled = <T>(xs: T[]) => fc.shuffledSubarray(xs, { minLength: xs.length, maxLength: xs.length })

/**
 * `parts` cut into exit messages of one part, or of two where `pair` says so, as a pair exit carries them. Parts pair
 * regardless when one message each would pass a tx's limit.
 */
function messagesOf(parts: readonly LabelledValue[], pair: readonly boolean[]): LabelledValue[][] {
	const messages: LabelledValue[][] = []
	for (let i = 0; i < parts.length; ) {
		const crowded = parts.length - i > MAX_L2_TO_L1_MSGS_PER_TX - messages.length
		const n = (pair[i] || crowded) && i + 1 < parts.length ? 2 : 1
		messages.push(parts.slice(i, i + n))
		i += n
	}
	return messages
}

/** A balanced request: up to three groups, exit parts shuffled across labels and cut into messages, any order. */
const balanced: fc.Arbitrary<Flows> = fc.array(group, { minLength: 1, maxLength: 3 }).chain((groups) => {
	const inputs = groups.flatMap((g) => g.inputs)
	const outputs = groups.flatMap((g) => g.outputs).map((o, i) => ({ ...o, siloedHash: 1000n + BigInt(i) }))
	const parts = groups.flatMap((g) => g.parts)
	const pairs = fc.array(fc.boolean(), { minLength: parts.length, maxLength: parts.length })
	return fc.record({
		inputs: shuffled(inputs.map((x, i) => ({ ...x, nullifier: 1n + BigInt(i) }))),
		outputs: shuffled(outputs),
		exits: fc.tuple(shuffled(parts), pairs).map(([ps, pair]) => messagesOf(ps, pair)),
	})
})

/** Each output and exit part, with a way to replace it. */
function outflowSlots(f: Flows): { value: LabelledValue; with: (v: LabelledValue) => Flows }[] {
	const outs = f.outputs.map((o, i) => ({
		value: o,
		with: (v: LabelledValue) => ({ ...f, outputs: f.outputs.map((x, j) => (j === i ? { ...x, ...v } : x)) }),
	}))
	const parts = f.exits.flatMap((e, i) =>
		e.map((p, k) => ({
			value: p,
			with: (v: LabelledValue) => ({ ...f, exits: f.exits.map((x, j) => (j === i ? x.map((y, m) => (m === k ? v : y)) : x)) }),
		})),
	)
	return [...outs, ...parts]
}

type Mutation = { code: ValidityRefusal; apply: (f: Flows, pick: number) => Flows | null }

const at = <T>(xs: readonly T[], pick: number) => xs[pick % xs.length]!

/**
 * Each targets one rule, and the refusal must carry that rule's code though later rules may break too; `null` where the
 * request has nothing to break that way.
 */
const MUTATIONS: Record<string, Mutation> = {
	"an outflow one more": {
		code: "S1_UNBALANCED",
		apply: (f, pick) => {
			const slot = at(outflowSlots(f), pick)
			return slot.with({ ...slot.value, value: slot.value.value + 1n })
		},
	},
	"an outflow under another label": {
		code: "S1_UNBALANCED",
		apply: (f, pick) => {
			const slot = at(outflowSlots(f), pick)
			const others = [...new Set(f.inputs.map((i) => i.label))].filter((l) => l !== slot.value.label)
			return slot.with({ ...slot.value, label: others.length > 0 ? at(others, pick) : 4n })
		},
	},
	"an output dropped": {
		code: "S1_UNBALANCED",
		apply: (f, pick) => (f.outputs.length === 0 ? null : { ...f, outputs: f.outputs.filter((_, i) => i !== pick % f.outputs.length) }),
	},
	"an exit part added": {
		code: "S1_UNBALANCED",
		apply: (f, pick) =>
			f.exits.length === MAX_L2_TO_L1_MSGS_PER_TX
				? null
				: { ...f, exits: [...f.exits, [{ label: at(f.inputs, pick).label, value: 1n }]] },
	},
	"an input counted twice": {
		code: "S1_NULLIFIER_REPEATED",
		apply: (f, pick) => ({ ...f, inputs: [...f.inputs, at(f.inputs, pick)] }),
	},
	"no input": { code: "S1_NO_NULLIFIER", apply: (f) => ({ ...f, inputs: [] }) },
	"more inputs than a tx has nullifiers": {
		code: "S1_TOO_MANY",
		apply: (f) => ({
			...f,
			inputs: Array.from({ length: MAX_NULLIFIERS_PER_TX + 1 }, (_, i) => ({ label: 1n, value: 1n, nullifier: 1n + BigInt(i) })),
		}),
	},
	"an output's siloed hash repeated": {
		code: "S1_OUTPUT_REPEATED",
		apply: (f, pick) => (f.outputs.length === 0 ? null : { ...f, outputs: [...f.outputs, at(f.outputs, pick)] }),
	},
	"an input's label zero": {
		code: "S1_LABEL_RANGE",
		apply: (f, pick) => ({ ...f, inputs: f.inputs.map((x, i) => (i === pick % f.inputs.length ? { ...x, label: 0n } : x)) }),
	},
	"an outflow of zero": {
		code: "S1_VALUE_RANGE",
		apply: (f, pick) => {
			const slot = at(outflowSlots(f), pick)
			return slot.with({ ...slot.value, value: 0n })
		},
	},
}

describe("per-label conservation properties", () => {
	const accepted = propertyParams(import.meta.url, "every balanced request is taken, whatever its splits, merges and order", 300, 4_000)
	it(
		"every balanced request is taken, whatever its splits, merges and order",
		() => {
			fc.assert(
				fc.property(balanced, (flows) => {
					expect(refusalOf(flows)).toBeUndefined()
				}),
				accepted.fc,
			)
		},
		accepted.testTimeout,
	)

	const name = "every mutation is refused with the code of the rule it targets"
	const refused = propertyParams(import.meta.url, name, 300, 4_000)
	it(
		name,
		() => {
			fc.assert(
				fc.property(balanced, fc.constantFrom(...Object.keys(MUTATIONS)), fc.nat(), (flows, kind, pick) => {
					const { code, apply } = MUTATIONS[kind]!
					const mutated = apply(flows, pick)
					fc.pre(mutated !== null)
					expect(refusalOf(mutated!)).toBe(code)
				}),
				refused.fc,
			)
		},
		refused.testTimeout,
	)
})
