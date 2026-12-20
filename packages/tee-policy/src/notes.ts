/** The labelled token's notes as the policy derives them: the slot every note sits in, and a note's siloed hash. */
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { labelledNoteHash, siloedNoteHash } from "@pp/bridge-spec/aztec/notes"

/** `LabelledToken`'s `private_balances`, the slot of every note the policy lists; a test pins it to the artifact. */
export const PRIVATE_BALANCES_SLOT = 10n

/** A labelled note's fields, as a spend and an output both carry them. */
export type LabelledNote = { owner: AztecAddress; label: bigint; value: bigint; randomness: bigint }

/**
 * The note's siloed hash as `token` inserts it into `private_balances`.
 * @throws SpecRangeError when a field is outside the range the token's note takes
 */
export async function siloedLabelledNote(n: LabelledNote, token: AztecAddress): Promise<bigint> {
	const noteHash = await labelledNoteHash({ ...n, storageSlot: PRIVATE_BALANCES_SLOT })
	return siloedNoteHash({ contract: token, noteHash })
}
