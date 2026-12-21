/**
 * Test-only: the notes an account holds of the labelled token, read through the PXE's debug note API, which the PXE
 * itself documents as unfit for production. No production wallet path lists notes this way (PXE 6.0 lists none to a
 * wallet's caller, and the token's utilities return values only). Re-check `pxe.debug.getNotes` and `NoteDao`'s fields
 * on every `@aztec-labs` bump.
 */
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { NoteDao } from "@aztec-labs/stdlib/note"
import type { TxHash } from "@aztec-labs/stdlib/tx"
import { PRIVATE_BALANCES_SLOT } from "@pp/tee-policy/notes"
import type { CreatedNote } from "@pp/tee-policy/policy-signer"

/** A note the wallet holds, with the transaction that created it. */
export type HeldNote = { note: CreatedNote; t0: TxHash }

/** The PXE's debug note read, as `PXE.debug` exposes it. */
export type DebugNoteReader = {
	getNotes(filter: { contractAddress: AztecAddress; owner: AztecAddress; storageSlot: Fr; scopes: AztecAddress[] }): Promise<NoteDao[]>
}

/**
 * The `LabelledNote`s `owner` holds of `token` in `private_balances`, each with its creating transaction.
 * @throws Error for a note there that is not `label` and `value`; whatever the PXE throws
 */
export async function heldNotes(debug: DebugNoteReader, token: AztecAddress, owner: AztecAddress): Promise<HeldNote[]> {
	const found = await debug.getNotes({ contractAddress: token, owner, storageSlot: new Fr(PRIVATE_BALANCES_SLOT), scopes: [owner] })
	return found.map((n) => {
		// `LabelledNote` packs `label`, then `value`.
		const [label, value, ...rest] = n.note.items
		if (!label || !value || rest.length > 0) throw new Error("test wallet: a private_balances note is not a labelled note")
		return { note: { owner: n.owner, label, value: value.toBigInt(), randomness: n.randomness }, t0: n.txHash }
	})
}
