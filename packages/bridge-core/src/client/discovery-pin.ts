/**
 * The discovery pin a wallet writes for a token before its first sync of it. From then on its PXE stores the token's
 * protected outputs only under an S1 of the pinned link, signed by a key the link's TEE registry registered with its
 * L2 recipient; outputs of transactions without one are dropped. Nothing unpins: a wallet that must change the pin
 * resets its data for the token.
 */
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { type LinkCore, linkHashV1 } from "@pp/bridge-spec/aztec"
import { labelledTokenArtifact } from "../artifacts"
import { callPayload } from "./payload"

/** `MAX_PIN_OWNERS` of `labelled_token/src/discovery_pin.nr`: the accounts one pin write checks. */
export const MAX_PIN_OWNERS = 16

export type DiscoveryPinWallet = Pick<Wallet, "getAccounts" | "executeUtility">

/** `store_discovery_pin`'s pin for `link`: its TEE registry, its L2 recipient, and `linkHashV1` as 128-bit halves. */
export function discoveryPinArgs(link: LinkCore): [EthAddress, AztecAddress, [Fr, Fr]] {
	const hash = linkHashV1(link)
	const halves: [Fr, Fr] = [new Fr(BigInt(`0x${hash.slice(2, 34)}`)), new Fr(BigInt(`0x${hash.slice(34)}`))]
	return [EthAddress.fromString(link.teeRegistry), AztecAddress.fromStringUnsafe(link.teeL2Recipient), halves]
}

/**
 * Writes `link`'s discovery pin for `token` into `wallet`'s PXE, then reads it back. The PXE syncs the token for every
 * account of the wallet right before the write, which the token refuses while any of them holds a protected note an
 * earlier sync stored unchecked.
 * @throws Error when the wallet has no account or more than `MAX_PIN_OWNERS`; when the token refuses the write (another
 * pin is stored, or a protected note predates the pin); or when the pin read back is not `link`'s
 */
export async function pinDiscovery(wallet: DiscoveryPinWallet, token: AztecAddress, link: LinkCore): Promise<void> {
	const owners = (await wallet.getAccounts()).map((a) => a.item)
	if (owners.length === 0 || owners.length > MAX_PIN_OWNERS)
		throw new Error(`a discovery pin covers 1 to ${MAX_PIN_OWNERS} accounts; this wallet has ${owners.length}`)
	const [registry, recipient, halves] = discoveryPinArgs(link)
	const run = async (name: string, args: unknown[]) => {
		const [call] = (await callPayload(labelledTokenArtifact, token, name, args)).calls
		if (call === undefined) throw new Error(`no call for ${name}`)
		return (await wallet.executeUtility(call, { scopes: owners })).result
	}
	await run("store_discovery_pin", [registry, recipient, halves, owners])
	// `Option<DiscoveryPin>` as Noir serializes it: the is-some flag, then the pin's fields.
	const want = [Fr.ONE, registry.toField(), recipient.toField(), ...halves]
	const stored = await run("discovery_pin", [])
	if (stored.length !== want.length || !stored.every((f, i) => f.equals(want[i] as Fr)))
		throw new Error("the discovery pin read back is not this link's: reset this wallet's data for the token")
}
