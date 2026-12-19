import { sha256 } from "@noble/hashes/sha2"
import type { Address, Hex } from "viem"
import { addressBytes, assertRange, BN254_P, bytes32, bytesToBigInt, concat, SpecRangeError, toHex, word } from "../fields"

/** `pp.bridge.link.v1` read as a big-endian integer; normative as hex, like `TAGS`. */
export const LINK_V1: Hex = "0x00000000000000000000000000000070702e6272696467652e6c696e6b2e7631"
export const LINK_V1_ASCII = "pp.bridge.link.v1"

const U256_MAX = (1n << 256n) - 1n

/**
 * The deployment a validity signature is bound to. `teeL2Recipient`, `hub` and `token` are nonzero Aztec addresses
 * (field elements); `teeRegistry` and `portal` are nonzero L1 addresses.
 */
export type LinkCore = {
	chainId: bigint
	rollupVersion: bigint
	teeRegistry: Address
	teeL2Recipient: Hex
	hub: Hex
	token: Hex
	portal: Address
}

/** A nonzero Aztec address: 32 bytes below the field modulus. */
export function aztecAddressBytes(v: Hex, field: string): Uint8Array {
	const b = bytes32(v, field)
	const n = bytesToBigInt(b)
	if (n >= BN254_P) throw new SpecRangeError("FieldOutOfRange", field, v)
	if (n === 0n) throw new SpecRangeError("InvalidAddress", field, v)
	return b
}

/**
 * The 256-byte preimage `abi.encode(LINK_V1, chainId, rollupVersion, teeRegistry, teeL2Recipient, hub, token,
 * portal)`. The chain id starts at 1 and the rollup version takes the full `uint256` range, as L1 holds them.
 */
export function linkPreimageV1(c: LinkCore): Uint8Array {
	return concat([
		bytes32(LINK_V1, "tag"),
		word(assertRange(c.chainId, 1n, U256_MAX, "FieldOutOfRange", "chainId")),
		word(assertRange(c.rollupVersion, 0n, U256_MAX, "FieldOutOfRange", "rollupVersion")),
		word(bytesToBigInt(addressBytes(c.teeRegistry, "teeRegistry"))),
		aztecAddressBytes(c.teeL2Recipient, "teeL2Recipient"),
		aztecAddressBytes(c.hub, "hub"),
		aztecAddressBytes(c.token, "token"),
		word(bytesToBigInt(addressBytes(c.portal, "portal"))),
	])
}

/** The full `sha256` of the preimage: what every validity signature carries for its deployment. */
export const linkHashV1 = (c: LinkCore): Hex => toHex(sha256(linkPreimageV1(c)))
