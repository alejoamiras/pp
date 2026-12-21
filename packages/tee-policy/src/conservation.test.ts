import { Fr } from "@aztec-labs/aztec.js/fields"
import { MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX } from "@aztec-labs/constants"
import { describe, expect, it } from "vitest"
import { checkConservation, type Flows } from "./conservation"
import { CONSERVATION_REFUSALS, type ValidityRefusal, ValidityRefusedError } from "./refusals"

/** Two labels in, a change note for each, and one pair exit carrying the rest of both. */
const PAIR: Flows = {
	inputs: [
		{ label: 1n, value: 30n, nullifier: 11n },
		{ label: 2n, value: 50n, nullifier: 12n },
	],
	outputs: [
		{ label: 1n, value: 10n, siloedHash: 101n },
		{ label: 2n, value: 20n, siloedHash: 102n },
	],
	exits: [
		[
			{ label: 1n, value: 20n },
			{ label: 2n, value: 30n },
		],
	],
}

const refusalOf = (flows: Flows): ValidityRefusal | undefined => {
	try {
		checkConservation(flows)
		return undefined
	} catch (err) {
		if (err instanceof ValidityRefusedError) return err.code
		throw err
	}
}

const range = (n: number, from: bigint) => Array.from({ length: n }, (_, i) => from + BigInt(i))
const outputsOf = (n: number) => range(n, 1n).map((h) => ({ label: 1n, value: 1n, siloedHash: h }))
const inputsOf = (n: number) => range(n, 1n).map((nullifier) => ({ label: 1n, value: 1n, nullifier }))
const exitsOf = (n: number) => Array.from({ length: n }, () => [{ label: 1n, value: 1n }])

const CASES: { why: string; code: ValidityRefusal; flows: Flows }[] = [
	...[1, 2].flatMap((over): { why: string; code: ValidityRefusal; flows: Flows }[] => [
		{
			why: `${over} input(s) past a tx's nullifiers`,
			code: "S1_TOO_MANY",
			flows: { ...PAIR, inputs: inputsOf(MAX_NULLIFIERS_PER_TX + over) },
		},
		{
			why: `${over} output(s) past a tx's note hashes`,
			code: "S1_TOO_MANY",
			flows: { ...PAIR, outputs: outputsOf(MAX_NOTE_HASHES_PER_TX + over) },
		},
		{
			why: `${over} exit message(s) past a tx's messages`,
			code: "S1_TOO_MANY",
			flows: { ...PAIR, exits: exitsOf(MAX_L2_TO_L1_MSGS_PER_TX + over) },
		},
	]),
	{
		why: "an exit message of four parts",
		code: "S1_TOO_MANY",
		flows: {
			inputs: [{ label: 1n, value: 4n, nullifier: 1n }],
			outputs: [],
			exits: [[1n, 2n, 3n, 4n].map(() => ({ label: 1n, value: 1n }))],
		},
	},
	{
		why: "an exit message of three parts, after one of two",
		code: "S1_TOO_MANY",
		flows: {
			...PAIR,
			exits: [...PAIR.exits, [1n, 2n, 3n].map(() => ({ label: 1n, value: 1n }))],
			outputs: [{ ...PAIR.outputs[0]!, value: 7n }, PAIR.outputs[1]!],
		},
	},
	{ why: "no input", code: "S1_NO_NULLIFIER", flows: { inputs: [], outputs: [], exits: [] } },
	{
		why: "one note counted twice, under one nullifier, with a change note that takes both",
		code: "S1_NULLIFIER_REPEATED",
		flows: { ...PAIR, inputs: [PAIR.inputs[0]!, ...PAIR.inputs], outputs: [{ ...PAIR.outputs[0]!, value: 40n }, PAIR.outputs[1]!] },
	},
	{
		why: "two notes under one nullifier",
		code: "S1_NULLIFIER_REPEATED",
		flows: { ...PAIR, inputs: PAIR.inputs.map((i) => ({ ...i, nullifier: 11n })) },
	},
	{
		why: "two outputs under one siloed hash",
		code: "S1_OUTPUT_REPEATED",
		flows: { ...PAIR, outputs: PAIR.outputs.map((o) => ({ ...o, siloedHash: 101n })) },
	},
	{
		why: "a zero label, on both sides",
		code: "S1_LABEL_RANGE",
		flows: {
			...PAIR,
			inputs: [{ ...PAIR.inputs[0]!, label: 0n }, PAIR.inputs[1]!],
			outputs: [{ ...PAIR.outputs[0]!, label: 0n }, PAIR.outputs[1]!],
		},
	},
	{
		why: "a label at the field modulus",
		code: "S1_LABEL_RANGE",
		flows: {
			...PAIR,
			inputs: [{ label: Fr.MODULUS, value: 10n, nullifier: 13n }, ...PAIR.inputs],
			outputs: [...PAIR.outputs, { label: Fr.MODULUS, value: 10n, siloedHash: 103n }],
		},
	},
	{
		why: "a zero output beside an unchanged balance",
		code: "S1_VALUE_RANGE",
		flows: { ...PAIR, outputs: [...PAIR.outputs, { label: 1n, value: 0n, siloedHash: 103n }] },
	},
	{
		why: "an exit part of 2^128, balanced by an input of it",
		code: "S1_VALUE_RANGE",
		flows: {
			...PAIR,
			inputs: [...PAIR.inputs, { label: 3n, value: 2n ** 128n, nullifier: 13n }],
			exits: [...PAIR.exits, [{ label: 3n, value: 2n ** 128n }]],
		},
	},
	{ why: "an exit message with no part, an exit of nothing", code: "S1_VALUE_RANGE", flows: { ...PAIR, exits: [...PAIR.exits, []] } },
	{
		why: "a pair exit of two parts of 2^127, whose message's sum the hub cannot hold",
		code: "S1_VALUE_RANGE",
		flows: {
			...PAIR,
			inputs: [...PAIR.inputs, { label: 3n, value: 2n ** 127n, nullifier: 13n }, { label: 4n, value: 2n ** 127n, nullifier: 14n }],
			exits: [
				...PAIR.exits,
				[
					{ label: 3n, value: 2n ** 127n },
					{ label: 4n, value: 2n ** 127n },
				],
			],
		},
	},
	{
		why: "a negative label, balanced on both sides",
		code: "S1_LABEL_RANGE",
		flows: {
			...PAIR,
			inputs: [...PAIR.inputs, { label: -1n, value: 5n, nullifier: 13n }],
			outputs: [...PAIR.outputs, { label: -1n, value: 5n, siloedHash: 103n }],
		},
	},
	{
		why: "an output's label zero, its inputs in range",
		code: "S1_LABEL_RANGE",
		flows: { ...PAIR, outputs: [{ ...PAIR.outputs[0]!, label: 0n }, PAIR.outputs[1]!] },
	},
	{
		why: "an exit part's label past the field modulus",
		code: "S1_LABEL_RANGE",
		flows: { ...PAIR, exits: [[{ label: Fr.MODULUS + 1n, value: 20n }, PAIR.exits[0]![1]!]] },
	},
	{
		why: "a negative output that balances an inflated one",
		code: "S1_VALUE_RANGE",
		flows: {
			...PAIR,
			outputs: [{ ...PAIR.outputs[0]!, value: 15n }, PAIR.outputs[1]!, { label: 1n, value: -5n, siloedHash: 103n }],
		},
	},
	{
		why: "a zero input beside an unchanged balance",
		code: "S1_VALUE_RANGE",
		flows: { ...PAIR, inputs: [...PAIR.inputs, { label: 1n, value: 0n, nullifier: 13n }] },
	},
	{
		why: "an input of 2^128 split into two outputs of 2^127",
		code: "S1_VALUE_RANGE",
		flows: {
			...PAIR,
			inputs: [...PAIR.inputs, { label: 3n, value: 2n ** 128n, nullifier: 13n }],
			outputs: [
				...PAIR.outputs,
				{ label: 3n, value: 2n ** 127n, siloedHash: 103n },
				{ label: 3n, value: 2n ** 127n, siloedHash: 104n },
			],
		},
	},
	{
		why: "an input left over, burned",
		code: "S1_UNBALANCED",
		flows: { ...PAIR, inputs: [...PAIR.inputs, { label: 1n, value: 7n, nullifier: 13n }] },
	},
	{
		why: "outputs past their input by exactly 2^128, which 128-bit sums would miss",
		code: "S1_UNBALANCED",
		flows: {
			inputs: [{ label: 1n, value: 1n, nullifier: 1n }],
			outputs: [1n, 2n ** 127n, 2n ** 127n].map((value, i) => ({ label: 1n, value, siloedHash: BigInt(i + 1) })),
			exits: [],
		},
	},
	{
		why: "an output of 2^128 + 1 from two inputs in range",
		code: "S1_VALUE_RANGE",
		flows: {
			inputs: [2n ** 127n, 2n ** 127n + 1n].map((value, i) => ({ label: 3n, value, nullifier: BigInt(i + 1) })),
			outputs: [{ label: 3n, value: 2n ** 128n + 1n, siloedHash: 1n }],
			exits: [],
		},
	},
	{
		why: "an exit part of 2^128 + 1 from two inputs in range",
		code: "S1_VALUE_RANGE",
		flows: {
			inputs: [2n ** 127n, 2n ** 127n + 1n].map((value, i) => ({ label: 3n, value, nullifier: BigInt(i + 1) })),
			outputs: [],
			exits: [[{ label: 3n, value: 2n ** 128n + 1n }]],
		},
	},
	{
		why: "a change note moved to the other label",
		code: "S1_UNBALANCED",
		flows: { ...PAIR, outputs: [{ ...PAIR.outputs[0]!, label: 2n }, PAIR.outputs[1]!] },
	},
	{
		why: "an exit part one more than its label has left",
		code: "S1_UNBALANCED",
		flows: { ...PAIR, exits: [[{ label: 1n, value: 21n }, PAIR.exits[0]![1]!]] },
	},
	{
		why: "a ragequit of another label than the note it burns",
		code: "S1_UNBALANCED",
		flows: { inputs: [{ label: 1n, value: 5n, nullifier: 11n }], outputs: [], exits: [[{ label: 2n, value: 5n }]] },
	},
]

/** Each breaks two or more rules; the first broken rule in `VALIDITY_REFUSALS`' order gives the code. */
const PRECEDENCE: { why: string; code: ValidityRefusal; flows: Flows }[] = [
	{
		why: "too many outputs and no input",
		code: "S1_TOO_MANY",
		flows: { inputs: [], outputs: outputsOf(MAX_NOTE_HASHES_PER_TX + 1), exits: [] },
	},
	{
		why: "too many exit messages and no input",
		code: "S1_TOO_MANY",
		flows: { inputs: [], outputs: [], exits: exitsOf(MAX_L2_TO_L1_MSGS_PER_TX + 1) },
	},
	{
		why: "too many inputs, two of them under one nullifier",
		code: "S1_TOO_MANY",
		flows: { ...PAIR, inputs: inputsOf(MAX_NULLIFIERS_PER_TX + 1).map((i, k) => (k === 1 ? { ...i, nullifier: 1n } : i)) },
	},
	{
		why: "no input and a repeated output hash",
		code: "S1_NO_NULLIFIER",
		flows: { inputs: [], outputs: [PAIR.outputs[0]!, PAIR.outputs[0]!], exits: [] },
	},
	{
		why: "a repeated nullifier and a repeated output hash",
		code: "S1_NULLIFIER_REPEATED",
		flows: { ...PAIR, inputs: [PAIR.inputs[0]!, PAIR.inputs[0]!], outputs: [PAIR.outputs[0]!, PAIR.outputs[0]!] },
	},
	{
		why: "a repeated output hash and a zero label",
		code: "S1_OUTPUT_REPEATED",
		flows: {
			...PAIR,
			outputs: [
				{ ...PAIR.outputs[0]!, label: 0n },
				{ ...PAIR.outputs[1]!, siloedHash: 101n },
			],
		},
	},
	{
		why: "a zero label and a zero amount on one output",
		code: "S1_LABEL_RANGE",
		flows: { ...PAIR, outputs: [...PAIR.outputs, { label: 0n, value: 0n, siloedHash: 103n }] },
	},
	{
		why: "a zero amount and an unbalanced label",
		code: "S1_VALUE_RANGE",
		flows: { ...PAIR, outputs: [...PAIR.outputs, { label: 1n, value: 0n, siloedHash: 103n }], exits: [[{ label: 1n, value: 21n }]] },
	},
	{
		why: "an exit message of three parts and no input",
		code: "S1_TOO_MANY",
		flows: { inputs: [], outputs: [], exits: [[1n, 2n, 3n].map(() => ({ label: 1n, value: 1n }))] },
	},
	{
		why: "an exit message with no part and a zero label",
		code: "S1_LABEL_RANGE",
		flows: { ...PAIR, outputs: [{ ...PAIR.outputs[0]!, label: 0n }, PAIR.outputs[1]!], exits: [...PAIR.exits, []] },
	},
	{
		why: "an exit message with no part and an unbalanced label",
		code: "S1_VALUE_RANGE",
		flows: { ...PAIR, exits: [[{ label: 1n, value: 21n }, PAIR.exits[0]![1]!], []] },
	},
]

describe("per-label conservation", () => {
	it("takes a pair exit with change on both labels, a claim into one note, and a ragequit of a whole note", () => {
		expect(refusalOf(PAIR)).toBeUndefined()
		const claim: Flows = {
			inputs: [{ label: 7n, value: 9n, nullifier: 1n }],
			outputs: [{ label: 7n, value: 9n, siloedHash: 1n }],
			exits: [],
		}
		const ragequit: Flows = {
			inputs: [{ label: 7n, value: 9n, nullifier: 1n }],
			outputs: [],
			exits: [[{ label: 7n, value: 9n }]],
		}
		expect([refusalOf(claim), refusalOf(ragequit)]).toEqual([undefined, undefined])
	})

	it("takes the bounds themselves: a label of p - 1, an amount of 2^128 - 1, a pair exit summing to it, a tx's full counts, and a label's total past 2^128", () => {
		const top = Fr.MODULUS - 1n
		const edge: Flows = {
			inputs: [{ label: top, value: 2n ** 128n - 1n, nullifier: 1n }],
			outputs: [{ label: top, value: 2n ** 128n - 1n, siloedHash: 1n }],
			exits: [],
		}
		// 64 inputs of 2 are 64 outputs of 1 and 8 exits of 8.
		const full: Flows = {
			inputs: inputsOf(MAX_NULLIFIERS_PER_TX).map((i) => ({ ...i, value: 2n })),
			outputs: outputsOf(MAX_NOTE_HASHES_PER_TX),
			exits: Array.from({ length: MAX_L2_TO_L1_MSGS_PER_TX }, () => [{ label: 1n, value: 8n }]),
		}
		const max = 2n ** 128n - 1n
		const wide: Flows = {
			inputs: [1n, 2n].map((nullifier) => ({ label: 1n, value: max, nullifier })),
			outputs: [1n, 2n].map((siloedHash) => ({ label: 1n, value: max, siloedHash })),
			exits: [],
		}
		const topPair: Flows = {
			inputs: [
				{ label: 1n, value: 2n ** 127n, nullifier: 1n },
				{ label: 2n, value: 2n ** 127n - 1n, nullifier: 2n },
			],
			outputs: [],
			exits: [
				[
					{ label: 1n, value: 2n ** 127n },
					{ label: 2n, value: 2n ** 127n - 1n },
				],
			],
		}
		expect([refusalOf(edge), refusalOf(full), refusalOf(wide), refusalOf(topPair)]).toEqual([
			undefined,
			undefined,
			undefined,
			undefined,
		])
	})

	it.each(CASES)("refuses $why with $code", ({ code, flows }) => {
		expect(refusalOf(flows)).toBe(code)
	})

	it.each(PRECEDENCE)("refuses $why with the earlier rule's $code", ({ code, flows }) => {
		expect(refusalOf(flows)).toBe(code)
	})

	it("has a case for every conservation refusal code", () => {
		expect([...new Set(CASES.map((c) => c.code))].sort()).toEqual([...CONSERVATION_REFUSALS].sort())
	})
})
