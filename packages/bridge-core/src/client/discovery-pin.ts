/**
 * The discovery pin a wallet writes for a token before anything syncs the token in its PXE. From then on its PXE
 * stores the token's protected outputs only under an S1 of the pinned link, signed by a key the link's TEE registry
 * registered with its L2 recipient; outputs of transactions without one are dropped. Nothing unpins: a wallet that
 * must change the pin, or that synced the token before pinning it, clears its local data and pins first.
 */
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { type LinkCore, linkHashV1 } from "@pp/bridge-spec/aztec"
import { labelledTokenArtifact } from "../artifacts"
import { callPayload } from "./payload"

export type DiscoveryPinWallet = Pick<Wallet, "executeUtility">

/**
 * Why `pinDiscovery` failed. `SYNCED_BEFORE_PIN` and `PIN_DIFFERS` are final for the wallet's PXE: only emptying its
 * store recovers, and in an external wallet that reset may also remove its keys, so an app's wording sends the user to
 * their recovery phrase first.
 */
export type DiscoveryPinFailure =
	/** The PXE synced the token before any pin, so the outputs it stored then went unchecked. */
	| "SYNCED_BEFORE_PIN"
	/** The PXE holds another link's pin for the token. */
	| "PIN_DIFFERS"
	/** The write returned, but the pin read back is not the link's. */
	| "PIN_NOT_READ_BACK"

export class DiscoveryPinError extends Error {
	constructor(readonly code: DiscoveryPinFailure) {
		super(`discovery pin: ${code}`)
		this.name = "DiscoveryPinError"
	}
}

/** The token's refusal strings (`store_discovery_pin`), each with the failure it means. */
const REFUSALS: [string, DiscoveryPinFailure][] = [
	["token synced before discovery pin", "SYNCED_BEFORE_PIN"],
	["discovery pin differs", "PIN_DIFFERS"],
]

/** `store_discovery_pin`'s pin for `link`: its TEE registry, its L2 recipient, and `linkHashV1` as 128-bit halves. */
export function discoveryPinArgs(link: LinkCore): [EthAddress, AztecAddress, [Fr, Fr]] {
	const hash = linkHashV1(link)
	const halves: [Fr, Fr] = [new Fr(BigInt(`0x${hash.slice(2, 34)}`)), new Fr(BigInt(`0x${hash.slice(34)}`))]
	return [EthAddress.fromString(link.teeRegistry), AztecAddress.fromStringUnsafe(link.teeL2Recipient), halves]
}

/**
 * Writes `link`'s discovery pin for `token` into `wallet`'s PXE, then reads it back, both with no scopes: a utility
 * call first syncs the token for each scope it is given, and outputs a sync stores before the pin go unchecked.
 * @throws DiscoveryPinError when the token refuses the write or the pin read back is not `link`'s; any other failure
 * of the wallet as it is
 */
export async function pinDiscovery(wallet: DiscoveryPinWallet, token: AztecAddress, link: LinkCore): Promise<void> {
	const [registry, recipient, halves] = discoveryPinArgs(link)
	const run = async (name: string, args: unknown[]) => {
		const [call] = (await callPayload(labelledTokenArtifact, token, name, args)).calls
		if (call === undefined) throw new Error(`no call for ${name}`)
		return (await wallet.executeUtility(call, { scopes: [] })).result
	}
	await run("store_discovery_pin", [registry, recipient, halves]).catch((e: unknown) => {
		const refusal = REFUSALS.find(([text]) => e instanceof Error && e.message.includes(text))
		throw refusal ? new DiscoveryPinError(refusal[1]) : e
	})
	// `Option<DiscoveryPin>` as Noir serializes it: the is-some flag, then the pin's fields.
	const want = [Fr.ONE, registry.toField(), recipient.toField(), ...halves]
	const stored = await run("discovery_pin", [])
	if (stored.length !== want.length || !stored.every((f, i) => f.equals(want[i] as Fr))) throw new DiscoveryPinError("PIN_NOT_READ_BACK")
}
