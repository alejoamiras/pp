import { sha256 } from "@noble/hashes/sha2"
import type { Address, Hex } from "viem"
import { sha256ToField } from "./encode"
import { assertRange, BN254_P, bytesToBigInt, concat, hexBytes, SpecRangeError, toHex, word } from "./fields"

/** `pp.bridge.cosign.exit.v2` read as a big-endian integer; normative as hex, like `TAGS`. */
export const COSIGN_EXIT_V2: Hex = "0x000000000000000070702e6272696467652e636f7369676e2e657869742e7632"
export const COSIGN_EXIT_V2_ASCII = "pp.bridge.cosign.exit.v2"

/** Aztec's `MAX_L2_TO_L1_MSGS_PER_TX`: an exit's message sits at an index below it in its tx. */
export const MAX_L2_TO_L1_MSGS_PER_TX = 8

const U256_MAX = (1n << 256n) - 1n

function bytes32(v: Hex, field: string): Uint8Array {
	const b = hexBytes(v, 32)
	if (b === undefined) throw new SpecRangeError("FieldOutOfRange", field, String(v))
	return b
}

function address(v: Address, field: string): Uint8Array {
	const b = hexBytes(v, 20)
	if (b === undefined || bytesToBigInt(b) === 0n) throw new SpecRangeError("InvalidAddress", field, String(v))
	return b
}

export type L2ToL1Message = { hub: Hex; rollupVersion: bigint; portal: Address; chainId: bigint; content: bigint }

/**
 * Aztec's `Hash.sha256ToField(L2ToL1Msg)`: the packed `hub ‖ rollupVersion ‖ portal ‖ chainId ‖ content`
 * (32 + 32 + 20 + 32 + 32 bytes). The portal is the 20-byte address, not a word. Words take the full `uint256`
 * range (the chain id from 1), as Solidity's `L2ToL1Msg` does, not the field range of the rest of this package.
 */
export function l2ToL1MessageHash(m: L2ToL1Message): Hex {
	const preimage = concat([
		bytes32(m.hub, "hub"),
		word(assertRange(m.rollupVersion, 0n, U256_MAX, "FieldOutOfRange", "rollupVersion")),
		address(m.portal, "portal"),
		word(assertRange(m.chainId, 1n, U256_MAX, "FieldOutOfRange", "chainId")),
		word(assertRange(m.content, 0n, U256_MAX, "FieldOutOfRange", "content")),
	])
	return toHex(word(sha256ToField(preimage)))
}

/**
 * One exit's id: `sha256(abi.encode(l2TxHash, indexInTx))`, from the tx's hash (a field element) and the message's
 * index among the tx's L2→L1 messages. A tx hash commits to the tx's nullifiers, so no two txs share one, and the
 * portal pays each id at most once, at whichever Outbox leaf carries the message.
 */
export function exitIdOf(l2TxHash: Hex, indexInTx: number): Hex {
	const hash = bytes32(l2TxHash, "l2TxHash")
	if (bytesToBigInt(hash) >= BN254_P) throw new SpecRangeError("FieldOutOfRange", "l2TxHash", l2TxHash)
	if (!Number.isInteger(indexInTx) || indexInTx < 0 || indexInTx >= MAX_L2_TO_L1_MSGS_PER_TX)
		throw new SpecRangeError("IndexOutOfRange", "indexInTx", String(indexInTx))
	return toHex(sha256(concat([hash, word(BigInt(indexInTx))])))
}

export type CosignExitV2 = { teeRegistry: Address; archiveRoot: Hex; messageHash: Hex; exitId: Hex }

/**
 * The 160-byte preimage: `abi.encode(COSIGN_EXIT_V2, teeRegistry, archiveRoot, messageHash, exitId)`. A zero root is
 * refused: it is what `archiveAt` returns for an unknown checkpoint, and L1 rejects it. No Outbox leaf is bound, so
 * one signature serves whichever leaf carries the message, and the portal's `exitPaid` pays it once.
 */
export function cosignExitPreimageV2(c: CosignExitV2): Uint8Array {
	const archiveRoot = bytes32(c.archiveRoot, "archiveRoot")
	if (bytesToBigInt(archiveRoot) === 0n) throw new SpecRangeError("ZeroRoot", "archiveRoot", c.archiveRoot)
	return concat([
		bytes32(COSIGN_EXIT_V2, "tag"),
		word(bytesToBigInt(address(c.teeRegistry, "teeRegistry"))),
		archiveRoot,
		bytes32(c.messageHash, "messageHash"),
		bytes32(c.exitId, "exitId"),
	])
}

/** The digest an enclave signs to release one exit: the full `sha256` of the preimage, not a field. */
export const cosignExitDigestV2 = (c: CosignExitV2): Hex => toHex(sha256(cosignExitPreimageV2(c)))
