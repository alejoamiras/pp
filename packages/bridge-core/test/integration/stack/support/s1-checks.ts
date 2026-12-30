import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { computeNoteHashNonce, computeUniqueNoteHash } from "@aztec-labs/stdlib/hash"
import type { TxHash } from "@aztec-labs/stdlib/tx"
import { s1Signer } from "@pp/tee-policy/s1"
import { DEV_ENCLAVE_KEY } from "@pp/tee-signer"
import { privateKeyToAccount } from "viem/accounts"
import { expect } from "vitest"
import { receiptFor } from "../../../../src/chain/tx-effect"
import { bridgeNode } from "../../../../src/client/node-transport"
import { s1In } from "../../../../src/client/settle-request"

/**
 * The checks a policy file runs on a landed transaction's S1, read from `aztecNode`. `signer` is read at each check, so
 * a file may pass one its `beforeAll` sets.
 */
export function s1Checks(aztecNode: string, signer: () => { address: string }) {
	/** The S1 `tx` published under `token`, read back from the chain, once it is known to be the suite signer's. */
	async function signerS1In(token: string, tx: TxHash) {
		const effect = (await receiptFor(bridgeNode(aztecNode), tx))?.txEffect
		if (!effect) throw new Error(`the node has no effect for transaction ${tx}`)
		const published = await s1In(effect, token as `0x${string}`)
		const signedBy = s1Signer(published)?.address.toLowerCase()
		expect(signedBy).toBe(signer().address.toLowerCase())
		expect(signedBy).not.toBe(privateKeyToAccount(DEV_ENCLAVE_KEY).address.toLowerCase())
		return { effect, published }
	}

	type Published = Awaited<ReturnType<typeof signerS1In>>

	/** Each nullifier the S1 requires is spent by its transaction, and its note hashes are exactly the transaction's. */
	async function expectEffectListed(published: Published["published"], effect: Published["effect"]) {
		const spent = new Set(effect.nullifiers.map((n) => n.toString()))
		for (const n of published.requiredNullifiers) expect(spent.has(n)).toBe(true)
		// The transaction's j-th note hash is the S1's j-th siloed note hash under the j-th nonce.
		expect(published.siloedNoteHashes).toHaveLength(effect.noteHashes.length)
		const unique = await Promise.all(
			published.siloedNoteHashes.map(async (h, j) =>
				(await computeUniqueNoteHash(await computeNoteHashNonce(effect.nullifiers[0]!, j), Fr.fromHexString(h))).toString(),
			),
		)
		expect(unique).toEqual(effect.noteHashes.map((h) => h.toString()))
	}

	/**
	 * Each nullifier the S1 requires is spent by its transaction, and each note hash it lists is held at exactly one index
	 * of the transaction's, beside `others` note hashes it does not list.
	 */
	async function expectListedHeldOnce(published: Published["published"], effect: Published["effect"], others: number) {
		const spent = new Set(effect.nullifiers.map((n) => n.toString()))
		for (const n of published.requiredNullifiers) expect(spent.has(n)).toBe(true)
		const first = effect.nullifiers[0]!
		for (const h of published.siloedNoteHashes) {
			const held = await Promise.all(
				effect.noteHashes.map(async (n, j) =>
					(await computeUniqueNoteHash(await computeNoteHashNonce(first, j), Fr.fromHexString(h))).equals(n),
				),
			)
			expect(held.filter(Boolean)).toHaveLength(1)
		}
		expect(effect.noteHashes).toHaveLength(published.siloedNoteHashes.length + others)
	}

	return { signerS1In, expectEffectListed, expectListedHeldOnce }
}
