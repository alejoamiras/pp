/** Folding an `ArchiveWitness`: a block header proven into an archive root at the one leaf it can hold. */
import { ARCHIVE_HEIGHT } from "@aztec-labs/constants"
import type { Fr } from "@aztec-labs/foundation/curves/bn254"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import type { Constrained } from "./constrained"
import { verifyBlockHeaderInArchive } from "./membership"
import type { ArchiveWitness } from "./policy-signer"

/**
 * `w`'s header proven into `root` at the leaf its block number names; the verifier folds at whatever leaf a witness
 * names, and a block's only leaf is its number.
 * @throws when the header does not fold to `root` there
 */
export const inArchive = (w: ArchiveWitness, root: Constrained<Fr>) =>
	verifyBlockHeaderInArchive(w.header, new MembershipWitness(ARCHIVE_HEIGHT, BigInt(w.header.getBlockNumber()), w.siblingPath), root)
