import { Fr } from "@aztec-labs/foundation/curves/bn254"
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { BlockHeader } from "@aztec-labs/stdlib/tx"
import type { ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { outputRandomness } from "../../output-seed"
import type { ClaimDraft } from "../claim"
import { fail } from "./errors"
import { copyOf, type ValidityLink } from "./link"
import { isField, isLeafIndex, WORD } from "./ranges"
import { type WitnessNode, witnessAt } from "./witness"

const AMOUNT_LIMIT = 1n << 128n

/** Whether every field of `d` converts without an error, which would carry its value, the claim salt among them. */
const draftInRange = (d: ClaimDraft): boolean =>
	[d.claimSalt, d.label, d.changePrecommitment, d.nullifier].every(isField) &&
	d.label !== 0n &&
	d.amount > 0n &&
	d.amount < AMOUNT_LIMIT &&
	isLeafIndex(d.leafIndex) &&
	WORD.test(d.messageKey) &&
	isField(BigInt(d.messageKey))

/**
 * The request for the S1 of a transaction whose only effects are `claims`, sent by `o.recipient` under the output
 * seed `o.seed`: claim `i` mints the transaction's output `i`, with `outputRandomness(o.seed, i)`. The transaction
 * must carry exactly that seed (`withOneOutputSeed`) and these claims in this order, or the S1 lists other notes.
 *
 * The anchor rule: `o.anchor` is a block header the node holds, in whose L1→L2 tree the register message and each
 * claim's message must be; the policy reads nothing else of it. Readers then prove it again:
 * - a settle of the transaction's exits names a proven archive, which must hold the anchor's header;
 * - a later spend of its notes proves the header in the spend anchor's `lastArchive`, so the S1's anchor must be a
 *   block strictly before the spend's anchor.
 *
 * The token publishes the S1 only if the transaction's own anchor is `o.anchor` or descends from it (`emit_validity`
 * proves `o.anchor`'s header in that anchor's archive). So take the header the transaction's simulation used, just
 * before it is sent: if that block leaves the chain before the wallet proves, proving fails and the request is built
 * again at a new anchor.
 * @throws ValidityRequestError `INPUT_INVALID` before any read; `MESSAGE_NOT_IN_ANCHOR`, `NODE_INCONSISTENT`; a failed
 *   node read throws as the node does
 */
export async function claimsValidityRequest(
	node: WitnessNode,
	link: ValidityLink,
	claims: readonly ClaimDraft[],
	o: { recipient: AztecAddress; seed: Fr; anchor: BlockHeader },
): Promise<ValidityRequestV1> {
	// Everything is checked and converted before the first read, so what was checked is what the request carries,
	// whatever the caller changes while a read is pending.
	const { recipient, seed } = o
	const anchor = BlockHeader.fromBuffer(o.anchor.toBuffer())
	const { core, proof, registerKey, registerIndex } = copyOf(link)
	if (claims.length === 0 || seed.isZero() || !claims.every(draftInRange)) return fail("INPUT_INVALID")
	const converted = claims.map((c) => ({
		salt: new Fr(c.claimSalt),
		recipient,
		label: new Fr(c.label),
		changePrecommitment: new Fr(c.changePrecommitment),
		nullifier: new Fr(c.nullifier),
		amount: c.amount,
		key: Fr.fromHexString(c.messageKey),
		leafIndex: c.leafIndex,
	}))
	const register = await witnessAt(node, anchor, registerKey, registerIndex)
	const inputs = await Promise.all(
		converted.map(async ({ key, leafIndex, ...c }) => ({ ...c, message: await witnessAt(node, anchor, key, leafIndex) })),
	)
	const outputs = await Promise.all(
		converted.map(async (c, i) => ({ owner: recipient, label: c.label, value: c.amount, randomness: await outputRandomness(seed, i) })),
	)
	return {
		core,
		proof: { ...proof, register },
		anchor,
		kind: "claims",
		spends: [],
		claims: inputs,
		outputs,
		exits: [],
	}
}
