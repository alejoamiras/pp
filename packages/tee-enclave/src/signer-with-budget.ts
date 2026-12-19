// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/tee-enclave/src/signer_with_budget.ts.
// Changed: file name, imports and formatting only.

import type { Buffer32 } from "@aztec-labs/foundation/buffer"
import type { EthAddress } from "@aztec-labs/foundation/eth-address"
import type { Signature } from "@aztec-labs/foundation/eth-signature"

import type { Secp256k1Signer } from "./libsecp256k1-signer"
import type { SignatureBudget } from "./signature-budget"

/** Signer that consumes one budget unit per signature. */
export class SignerWithBudget {
	constructor(
		private readonly signer: Secp256k1Signer,
		private readonly budget: SignatureBudget,
	) {}

	get address(): EthAddress {
		return this.signer.address
	}

	sign(message: Buffer32): Signature {
		this.budget.consume()
		return this.signer.sign(message)
	}
}
