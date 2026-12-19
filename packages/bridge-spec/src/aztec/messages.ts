import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { L1Actor, L1ToL2Message, L2Actor } from "@aztec-labs/stdlib/messaging"
import type { Address, Hex } from "viem"
import { deriveTokenClaimSecret } from "../claim-secret"
import { bridgeContentV1 } from "../encode"
import { messageNullifier } from "./notes"

/** The fields of one `BridgedFromPool` event the message hash depends on. */
export type BridgedEvent = { nullifier: bigint; changeCommitment: bigint; amount: bigint; leafIndex: bigint }

export type MessageEndpoints = { portal: Address; chainId: number; hub: string; rollupVersion: bigint }

/**
 * The Inbox message key a bridge with this secret hash produced, through the SDK's own
 * `L1ToL2Message.hash()` so there is one implementation of the Inbox encoding. Equal to the
 * event's `messageKey` exactly when the bridge pays the intended recipient.
 */
export async function bridgeMessageKey(m: MessageEndpoints, e: BridgedEvent, secretHash: bigint): Promise<Hex> {
	const content = bridgeContentV1({ nullifier: e.nullifier, changeCommitment: e.changeCommitment, amount: e.amount })
	const message = new L1ToL2Message(
		new L1Actor(EthAddress.fromString(m.portal), m.chainId),
		new L2Actor(AztecAddress.fromStringUnsafe(m.hub), Number(m.rollupVersion)),
		new Fr(content),
		new Fr(secretHash),
		new Fr(e.leafIndex),
	)
	return message.hash().toString() as Hex
}

/**
 * The nullifier the hub emits when it consumes this message, unsiloed, with the hub to silo it:
 * the hub consumes with the one-field secret `[derive_claim_secret(claim_salt, recipient)]`.
 */
export async function claimNullifier(
	hub: string,
	messageKey: Hex,
	claimSalt: bigint,
	recipient: string,
): Promise<{ contractAddress: AztecAddress; nullifier: Fr }> {
	const secret = deriveTokenClaimSecret(new Fr(claimSalt), AztecAddress.fromStringUnsafe(recipient))
	const nullifier = await messageNullifier({ messageHash: BigInt(messageKey), secret: secret.toBigInt() })
	return { contractAddress: AztecAddress.fromStringUnsafe(hub), nullifier: new Fr(nullifier) }
}
