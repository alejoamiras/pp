import { sha256 } from "@noble/hashes/sha2"
import type { Address, Hex } from "viem"
import { sha256ToField } from "./encode"
import { assertRange, bytesToBigInt, concat, hexBytes, SpecRangeError, toHex, word } from "./fields"

/** `pp.bridge.cosign.exit.v1` read as a big-endian integer; normative as hex, like `TAGS`. */
export const COSIGN_EXIT_V1: Hex = "0x000000000000000070702e6272696467652e636f7369676e2e657869742e7631"
export const COSIGN_EXIT_V1_ASCII = "pp.bridge.cosign.exit.v1"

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
 * The id the Outbox nullifies for a leaf: `2^pathLength + leafIndex`, with `leafIndex < 2^pathLength`. The rollup
 * keeps it stable when a longer proof of the same epoch lands, so a signature over it survives that proof.
 */
export function outboxLeafId(pathLength: number, leafIndex: bigint): bigint {
	if (!Number.isInteger(pathLength) || pathLength < 0 || pathLength > 255)
		throw new SpecRangeError("DepthOutOfRange", "pathLength", String(pathLength))
	const width = 1n << BigInt(pathLength)
	assertRange(leafIndex, 0n, width - 1n, "IndexOutOfRange", "leafIndex")
	return width + leafIndex
}

export type CosignExit = { teeRegistry: Address; archiveRoot: Hex; messageHash: Hex; epoch: bigint; leafId: bigint }

/**
 * The 192-byte preimage: `abi.encode(COSIGN_EXIT_V1, teeRegistry, archiveRoot, messageHash, epoch, leafId)`. A zero
 * root is refused: it is what `archiveAt` returns for an unknown checkpoint, and L1 rejects it.
 */
export function cosignExitPreimageV1(c: CosignExit): Uint8Array {
	const archiveRoot = bytes32(c.archiveRoot, "archiveRoot")
	if (bytesToBigInt(archiveRoot) === 0n) throw new SpecRangeError("ZeroRoot", "archiveRoot", c.archiveRoot)
	return concat([
		bytes32(COSIGN_EXIT_V1, "tag"),
		word(bytesToBigInt(address(c.teeRegistry, "teeRegistry"))),
		archiveRoot,
		bytes32(c.messageHash, "messageHash"),
		word(assertRange(c.epoch, 0n, U256_MAX, "FieldOutOfRange", "epoch")),
		word(assertRange(c.leafId, 1n, U256_MAX, "FieldOutOfRange", "leafId")),
	])
}

/** The digest an enclave signs to release one exit: the full `sha256` of the preimage, not a field. */
export const cosignExitDigestV1 = (c: CosignExit): Hex => toHex(sha256(cosignExitPreimageV1(c)))
