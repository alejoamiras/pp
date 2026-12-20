/**
 * The claims of a validity request. A claim consumes its bridge message in private (`claim_from_pool`), where no
 * check holds under forgery, so the enclave rebuilds the message from the claim and proves it in the anchor's L1→L2
 * tree itself: from `core.portal` to `core.hub`, under the secret the recipient derives, with the label bound into the
 * pool's change commitment. A claim then spends that message's nullifier and mints its amount to its recipient.
 */
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { computeSecretHash } from "@aztec-labs/stdlib/hash"
import { L1Actor, L1ToL2Message, L2Actor } from "@aztec-labs/stdlib/messaging"
import { messageNullifier, siloedNullifier } from "@pp/bridge-spec/aztec/notes"
import { deriveTokenClaimSecret } from "@pp/bridge-spec/claim-secret"
import { bridgeContentV1 } from "@pp/bridge-spec/encode"
import { changeCommitment } from "@pp/bridge-spec/hash"
import { type Constrained, derive } from "./constrained"
import type { LabelledValue } from "./conservation"
import type { Link } from "./link"
import { verifyL1ToL2MessageMembership } from "./membership"
import type { ClaimInput } from "./policy-signer"
import { type ValidityRefusal, ValidityRefusedError } from "./refusals"

const refuse = (code: ValidityRefusal): never => {
	throw new ValidityRefusedError(code)
}

/** A checked claim: what it spends, with the siloed nullifier the hub pushes, and the note it mints. */
export type ClaimFlow = { input: LabelledValue & { nullifier: bigint }; mint: { owner: AztecAddress; label: bigint; value: bigint } }

/** The bridge content `c` consumes; an amount or word the portal could not have sent has none. */
function contentOf(c: ClaimInput): Fr {
	try {
		const commitment = changeCommitment(c.changePrecommitment.toBigInt(), c.label.toBigInt())
		return new Fr(bridgeContentV1({ nullifier: c.nullifier.toBigInt(), changeCommitment: commitment, amount: c.amount }))
	} catch {
		return refuse("S1_CLAIM_MESSAGE")
	}
}

/**
 * Checks each claim's recipient and message against `link`'s anchor, in order.
 * @throws ValidityRefusedError with the code of the first check that fails, in `CLAIM_REFUSALS`' order
 */
export async function checkClaims(claims: readonly ClaimInput[], link: Constrained<Link>): Promise<ClaimFlow[]> {
	const root = derive(link, (l) => l.l1ToL2Root)
	const flows: ClaimFlow[] = []
	for (const c of claims) {
		if (!(await c.recipient.isValid())) refuse("S1_CLAIM_RECIPIENT")
		const secret = deriveTokenClaimSecret(c.salt, c.recipient)
		const message = await new L1ToL2Message(
			new L1Actor(link.portal, link.chainId),
			new L2Actor(link.hub, link.rollupVersion),
			contentOf(c),
			await computeSecretHash(secret),
			new Fr(c.message.leafIndex),
		).hash()
		await verifyL1ToL2MessageMembership(message, c.message, root).catch(() => refuse("S1_CLAIM_MESSAGE"))
		const inner = await messageNullifier({ messageHash: message.toBigInt(), secret: secret.toBigInt() })
		const label = c.label.toBigInt()
		flows.push({
			input: { label, value: c.amount, nullifier: await siloedNullifier({ contract: link.hub, nullifier: inner }) },
			mint: { owner: c.recipient, label, value: c.amount },
		})
	}
	return flows
}
