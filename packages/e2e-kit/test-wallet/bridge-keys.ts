import type { Fr } from "@aztec-labs/foundation/curves/bn254"
import type { GrumpkinScalar } from "@aztec-labs/foundation/curves/grumpkin"
import { deriveMasterNullifierHidingSecretKey } from "@aztec-labs/stdlib/keys"

/**
 * The `nhkM` of each account imported for the bridge, kept in memory only; it leaves this store only inside the
 * plaintext of a spend request the wallet built itself (`sealSpend`). An account imported any other way leaves
 * nothing here, so it can never be sealed.
 */
export class BridgeKeys {
	readonly #nhk = new Map<string, GrumpkinScalar>()

	/** Keeps `account`'s nhkM only when `dedicated` is `true` itself; a seed's field comes from untyped JSON. */
	keep(account: string, secretKey: Fr, dedicated: boolean): void {
		if (dedicated === true) this.#nhk.set(account, deriveMasterNullifierHidingSecretKey(secretKey))
	}

	nhkOf(account: string): GrumpkinScalar | undefined {
		return this.#nhk.get(account)
	}
}
