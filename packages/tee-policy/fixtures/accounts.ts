import { sha256 } from "@aztec-labs/foundation/crypto/sha256"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import type { GrumpkinScalar } from "@aztec-labs/foundation/curves/grumpkin"
import { deriveMasterNullifierHidingSecretKey } from "@aztec-labs/stdlib/keys"

/** How many accounts a recording run may use. */
export const FIXTURE_ACCOUNTS = 10

/**
 * The secret key of fixture account `i`, derived from a public seed, so a recording holds only keys anyone can
 * derive and none that guards value.
 */
export function fixtureSecretKey(i: number): Fr {
	if (!Number.isInteger(i) || i < 0 || i >= FIXTURE_ACCOUNTS)
		throw new RangeError(`fixture account ${i} is not in [0, ${FIXTURE_ACCOUNTS})`)
	return Fr.fromBufferReduce(sha256(Buffer.from(`pp.fixture.account.v1.${i}`)))
}

/** The master nullifier-hiding keys of the fixture accounts: the only spend keys a recording may carry. */
export const fixtureNhkMs = (): GrumpkinScalar[] =>
	Array.from({ length: FIXTURE_ACCOUNTS }, (_, i) => deriveMasterNullifierHidingSecretKey(fixtureSecretKey(i)))
