/**
 * Per-label conservation of a validity request. Within each label, the spent notes and claims equal the created notes
 * plus the exit parts, so no operation moves value between labels or makes value. A pure check over values its caller
 * derived: each input's nullifier from the binder or its claim, each output's siloed hash from the note. An input
 * carries the nullifier that consumes it, so distinct nullifiers mean no note or claim counts twice.
 */
import { Fr } from "@aztec-labs/aztec.js/fields"
import { MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX } from "@aztec-labs/constants"

import { type ValidityRefusal, ValidityRefusedError } from "./refusals"
import { MAX_EXIT_PARTS } from "./requests"

/** A labelled amount, as a note, a claim or an exit part carries it. */
export type LabelledValue = { label: bigint; value: bigint }

/** What a validity request moves, as conservation reads it. */
export type Flows = {
	/** Every spent note and every claim, with the nullifier that consumes it; S1 requires exactly these nullifiers. */
	inputs: readonly (LabelledValue & { nullifier: bigint })[]
	/** Every created note, with its siloed note hash. */
	outputs: readonly (LabelledValue & { siloedHash: bigint })[]
	/** Each exit message's parts; a part counts against its own label. */
	exits: readonly (readonly LabelledValue[])[]
}

/** The token's amounts are u128s; a zero amount moves nothing and is refused. */
const MAX_VALUE = 2n ** 128n - 1n

const refuse = (code: ValidityRefusal): never => {
	throw new ValidityRefusedError(code)
}

const distinct = (xs: readonly bigint[]) => new Set(xs).size === xs.length

/**
 * Checks `flows`' counts, uniqueness, ranges and per-label balance. The count check comes first, so the rest reads at
 * most 64 inputs, 64 outputs and 8 exit messages of at most two parts each.
 * @throws ValidityRefusedError with the code of the first check that fails, in `VALIDITY_REFUSALS`' order
 */
export function checkConservation({ inputs, outputs, exits }: Flows): void {
	// Bounds the work; the kernel enforces the exact per-tx limits, which reserve slots for the protocol's own.
	if (
		inputs.length > MAX_NULLIFIERS_PER_TX ||
		outputs.length > MAX_NOTE_HASHES_PER_TX ||
		exits.length > MAX_L2_TO_L1_MSGS_PER_TX ||
		exits.some((parts) => parts.length > MAX_EXIT_PARTS)
	)
		refuse("S1_TOO_MANY")
	if (inputs.length === 0) refuse("S1_NO_NULLIFIER")
	if (!distinct(inputs.map((i) => i.nullifier))) refuse("S1_NULLIFIER_REPEATED")
	if (!distinct(outputs.map((o) => o.siloedHash))) refuse("S1_OUTPUT_REPEATED")
	const outflows = [...outputs, ...exits.flat()]
	const all = [...inputs, ...outflows]
	if (all.some(({ label }) => label < 1n || label >= Fr.MODULUS)) refuse("S1_LABEL_RANGE")
	// An exit message with no part pays out an amount of 0; a pair's message carries its parts' sum, which the hub adds.
	const total = (parts: readonly LabelledValue[]) => parts.reduce((sum, p) => sum + p.value, 0n)
	if (exits.some((parts) => parts.length === 0 || total(parts) > MAX_VALUE) || all.some(({ value }) => value < 1n || value > MAX_VALUE))
		refuse("S1_VALUE_RANGE")
	const net = new Map<bigint, bigint>()
	for (const { label, value } of inputs) net.set(label, (net.get(label) ?? 0n) + value)
	for (const { label, value } of outflows) net.set(label, (net.get(label) ?? 0n) - value)
	for (const left of net.values()) if (left !== 0n) refuse("S1_UNBALANCED")
}
