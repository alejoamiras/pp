import type { Fr } from "@aztec-labs/foundation/curves/bn254"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { BlockHeader, ExecutionPayload } from "@aztec-labs/stdlib/tx"
import type { ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { padValidityRequest, sealRequest } from "@pp/tee-seal"
import { type Address, hexToBytes, type PublicClient } from "viem"
import type { ClaimDraft } from "../claim"
import { PolicySignerRefused, type SealedValidity, type SignerTransport, signValiditySealed } from "../policy-signer"
import type { TeeKey } from "../tee-pin"
import { type AnchorNode, S1_ANCHOR_MARGIN, s1Anchor } from "./anchor"
import { claimsValidityRequest } from "./claims"
import type { ValidityLink } from "./link"
import { publishedS1, withS1 } from "./publish"
import { signerInAnchor } from "./tee-registry"
import type { WitnessNode } from "./witness"

/**
 * `request` sealed as a wallet seals it, a `signValidity` call padded to its bucket (`padValidityRequest`), to
 * `encKey`: the enclave key the generation's pin reads (`readTeePin`), so the host in front of the enclave sees only
 * ciphertext of the bucket's length. `seal` is tee-seal's; tests replace it.
 */
export async function sealForEnclave(
	encKey: TeeKey["encKey"],
	request: ValidityRequestV1,
	seal: typeof sealRequest = sealRequest,
): Promise<SealedValidity> {
	const plaintext = new TextEncoder().encode(`{"method":"signValidity","params":${jsonStringify(request)}}`)
	return seal({ x: hexToBytes(encKey.x), y: hexToBytes(encKey.y) }, padValidityRequest(plaintext))
}

export type PayloadWithS1Input = {
	signer: SignerTransport
	/** `request`, sealed by the page (`sealForEnclave`) or by the wallet that built it (`sealSpendRequest`). */
	sealed: SealedValidity
	request: ValidityRequestV1
	reader: Pick<PublicClient, "readContract">
	token: AztecAddress
	payload: ExecutionPayload
	/** The header `request` was built at. */
	anchor: BlockHeader
	/** The enclave's L1 address, whose key `sealed` is sealed to. */
	tee: Address
}

/**
 * `o.payload` publishing the enclave's S1 for `o.request`, once checked against the request (`publishedS1`). The enclave
 * is asked only once `o.anchor`'s L1→L2 tree holds `o.tee`'s registration (`signerInAnchor`), and the S1 must be
 * `o.tee`'s, published at that registration's index.
 * @throws PolicySignerRefused with the enclave's or host's code; as `signerInAnchor`, `publishedS1` and `withS1`
 */
export async function payloadWithS1(o: PayloadWithS1Input): Promise<ExecutionPayload> {
	const leaf = await signerInAnchor(o.reader, o.request.core.teeRegistry, o.tee, o.anchor)
	const answer = await signValiditySealed(o.signer, o.sealed)
	if (!answer.ok) throw new PolicySignerRefused(answer.error)
	const s1 = await publishedS1(leaf, answer.result, o.request)
	return withS1(o.payload, o.token, s1, o.anchor)
}

export type ClaimsWithS1Input = {
	node: WitnessNode & AnchorNode
	reader: Pick<PublicClient, "readContract">
	link: ValidityLink
	signer: SignerTransport
	encKey: TeeKey["encKey"]
	/** The enclave's L1 address, whose key `encKey` is. */
	tee: Address
	token: AztecAddress
	/** The claim calls, carrying `seed` as their one output seed. */
	claims: ExecutionPayload
	drafts: readonly ClaimDraft[]
	recipient: AztecAddress
	seed: Fr
	/** The header to anchor at, for a repeat of a failed send; else `claimsAnchor`'s. */
	anchor?: BlockHeader
}

/** The header a page anchors `drafts`' S1 at: `s1Anchor` over every message the request proves. */
export const claimsAnchor = (
	node: AnchorNode,
	link: Pick<ValidityLink, "registerIndex">,
	drafts: readonly Pick<ClaimDraft, "leafIndex">[],
	margin = S1_ANCHOR_MARGIN,
): Promise<BlockHeader> => s1Anchor(node, margin, [link.registerIndex, ...drafts.map((d) => d.leafIndex)])

/**
 * `o.claims` publishing their S1, for a page that never simulates: the request is anchored at `o.anchor` or
 * `claimsAnchor`'s header, and sealed by the page. Send the result once, through `withS1Anchor`. After a failed send, a
 * repeat with the same `seed` and `anchor` asks the enclave for the same body, which it answers without counting.
 * @throws as `s1Anchor`, `claimsValidityRequest` and `payloadWithS1`
 */
export async function claimsWithS1(o: ClaimsWithS1Input): Promise<ExecutionPayload> {
	const anchor = o.anchor ?? (await claimsAnchor(o.node, o.link, o.drafts))
	const request = await claimsValidityRequest(o.node, o.link, o.drafts, { recipient: o.recipient, seed: o.seed, anchor })
	const sealed = await sealForEnclave(o.encKey, request)
	return payloadWithS1({ ...o, sealed, request, payload: o.claims, anchor })
}
