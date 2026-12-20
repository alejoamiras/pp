import { type ContractArtifact, loadContractArtifact } from "@aztec-labs/aztec.js/abi"
import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { Capsule } from "@aztec-labs/aztec.js/tx"
// The browser app imports this entry, so it reaches the artifact and aztec.js's browser entries only;
// Node-only tooling stays under scripts/. The explicit return type keeps the large JSON literal out
// of consumers' typechecks.
import tokenJson from "../../../contracts/bridge/aztec/labelled_token/target/labelled_token-LabelledToken.json" with { type: "json" }

export type { ContractArtifact }

export const labelledTokenArtifact: ContractArtifact = loadContractArtifact(tokenJson as never)

/**
 * `VALIDITY_ANCHOR_CAPSULE` of `labelled_token/src/validity.nr`, `sha256ToField("PP_LABELLED_TOKEN::VALIDITY_ANCHOR")`:
 * the unscoped capsule `emit_validity` reads the S1 anchor's block number from.
 */
export const VALIDITY_ANCHOR_SLOT: Fr = new Fr(0x005c7ae194413c97eea2b41f2b3ca5d7d49ab2e95d05e69e39afe3049f6f1134n)

/**
 * The capsule that names the block `emit_validity` proves the S1's `anchorBlockHash` at: the number of the header
 * the S1 was anchored at. It must be the transaction's own anchor or an earlier block of its chain, and that header
 * must hash to the S1's `anchorBlockHash`, or the transaction cannot be proven.
 * @throws RangeError when `anchorBlockNumber` is not a u32
 */
export function validityAnchorCapsule(token: AztecAddress, anchorBlockNumber: number): Capsule {
	if (!Number.isInteger(anchorBlockNumber) || anchorBlockNumber < 0 || anchorBlockNumber > 0xffff_ffff)
		throw new RangeError(`an S1 anchor's block number must be a u32, not ${anchorBlockNumber}`)
	return new Capsule(token, VALIDITY_ANCHOR_SLOT, [new Fr(anchorBlockNumber)])
}
