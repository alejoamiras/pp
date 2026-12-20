import { sha256 } from "@noble/hashes/sha2"
import type { Hex } from "viem"
import { assertRange, BN254_P, bytes32, concat, SpecRangeError, toHex, word } from "../fields"
import { aztecAddressBytes } from "./link"

/** `pp.bridge.asp.record.v1` read as a big-endian integer; normative as hex, like `TAGS`. */
export const ASP_RECORD_V1: Hex = "0x00000000000000000070702e6272696467652e6173702e7265636f72642e7631"
export const ASP_RECORD_V1_ASCII = "pp.bridge.asp.record.v1"

/**
 * The most seconds between the Ethereum block a poster read (`rootTime`) and the Aztec time that takes it in: a post's
 * landing, or an ASP signature's `signedAt`. The registry's `label_check.nr` global; `@pp/label-paths` pins it there.
 */
export const MAX_OBSERVATION_LAG = 1800n

/**
 * Seconds from its anchor block to a checked spend's expiry: the token sets every screened call's expiry to
 * `anchor + SPEND_WINDOW`, and a reader of a screened S1 holds its landing block to the same bound. The registry's
 * `label_check.nr` global; `@pp/label-paths` pins it there.
 */
export const SPEND_WINDOW = 600n

const U64_MAX = (1n << 64n) - 1n
const U256_MAX = (1n << 256n) - 1n

/**
 * The ASP root registry's `RootRecord`, field for field and in its storage order: the pool's root at Ethereum block
 * `l1Block`, whose time is `rootTime`, the birth root, `root = combineRoots(poolRoot, birthRoot)`, and `priorRoot`, a
 * replaced root still live, or 0. The digest checks ranges only; what makes a record live is the verifier's rule.
 */
export type AspRecordV1 = {
	sequence: bigint
	poolRoot: bigint
	birthRoot: bigint
	l1Block: bigint
	rootTime: bigint
	root: bigint
	priorRoot: bigint
}

/** What an ASP signature is bound to: the L1 chain, the rollup version and the registry's Aztec address. */
export type AspRecordBindingV1 = { chainId: bigint; rollupVersion: bigint; registry: Hex }

/** A record as its ASP key signed it at Aztec time `signedAt`: a 65-byte `r ‖ s ‖ v` over `aspRecordDigestV1`. */
export type SignedAspRecordV1 = { record: AspRecordV1; signedAt: bigint; signature: Hex }

const u64 = (v: bigint, field: string) => word(assertRange(v, 0n, U64_MAX, "FieldOutOfRange", field))
const field = (v: bigint, field: string) => word(assertRange(v, 0n, BN254_P - 1n, "FieldOutOfRange", field))

/**
 * The 384-byte preimage `abi.encode(ASP_RECORD_V1, chainId, rollupVersion, registry, sequence, poolRoot, birthRoot,
 * l1Block, rootTime, root, priorRoot, signedAt)`. The chain id starts at 1 and the rollup version takes the full
 * `uint256` range, as `linkPreimageV1` takes them; the registry is a nonzero Aztec address; the roots are field
 * elements, `poolRoot` and `root` nonzero, as every posted record holds them; the rest are `u64`, as the registry
 * stores them.
 */
export function aspRecordPreimageV1(b: AspRecordBindingV1, r: AspRecordV1, signedAt: bigint): Uint8Array {
	const nonzero = (v: bigint, name: string) => {
		const w = field(v, name)
		if (v === 0n) throw new SpecRangeError("ZeroRoot", name)
		return w
	}
	return concat([
		bytes32(ASP_RECORD_V1, "tag"),
		word(assertRange(b.chainId, 1n, U256_MAX, "FieldOutOfRange", "chainId")),
		word(assertRange(b.rollupVersion, 0n, U256_MAX, "FieldOutOfRange", "rollupVersion")),
		aztecAddressBytes(b.registry, "registry"),
		u64(r.sequence, "sequence"),
		nonzero(r.poolRoot, "poolRoot"),
		field(r.birthRoot, "birthRoot"),
		u64(r.l1Block, "l1Block"),
		u64(r.rootTime, "rootTime"),
		nonzero(r.root, "root"),
		field(r.priorRoot, "priorRoot"),
		u64(signedAt, "signedAt"),
	])
}

/** The digest an ASP key signs for one record: the full `sha256` of the preimage, signed raw like S1 and S2. */
export const aspRecordDigestV1 = (b: AspRecordBindingV1, r: AspRecordV1, signedAt: bigint): Hex =>
	toHex(sha256(aspRecordPreimageV1(b, r, signedAt)))
