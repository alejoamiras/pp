import { createHash } from "node:crypto"
import { getSchnorrAccountContractAddress } from "@aztec-labs/accounts/schnorr"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { SANDBOX_ACTOR_SALT } from "@pp/bridge-core/sandbox"
import type { Hex } from "@pp/label-paths"
import { deriveNuloAccountKeys } from "@nulo-sh/wallet-crypto"

/**
 * The poster's secret for a stack, public and deterministic: the account signs only on a local
 * network, and binding it to the stack's run id gives every stack its own poster.
 */
export function posterSecret(stackRunId: string): Hex {
	const digest = createHash("sha256").update(`pp.local.asp-bot.poster:${stackRunId}`).digest("hex")
	return new Fr(BigInt(`0x${digest}`) % Fr.MODULUS).toString() as Hex
}

/** The address `createActor` deploys for `secret` at the committed salt, derived with no wallet or network. */
export async function actorAddressOf(secret: Hex): Promise<Hex> {
	const { signingKey, secretKey } = await deriveNuloAccountKeys(Fr.fromHexString(secret))
	return (await getSchnorrAccountContractAddress(signingKey, new Fr(SANDBOX_ACTOR_SALT), secretKey)).toString() as Hex
}

/** The bot's poster address for a stack, derived without a wallet or a network. */
export async function localBotAccounts(stackRunId: string): Promise<{ poster: Hex }> {
	return { poster: await actorAddressOf(posterSecret(stackRunId)) }
}
