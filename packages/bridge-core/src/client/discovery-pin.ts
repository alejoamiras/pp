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
import type { Hex } from "viem"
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

/** A discovery pin as the token stores it: the TEE registry, its L2 recipient, and the link's `linkHashV1`. */
export type DiscoveryPin = { teeRegistry: Hex; teeL2Recipient: Hex; linkHash: Hex }

/** `link`'s pin in `DiscoveryPin`'s form, to compare with `discoveryPinOf`'s. */
export const discoveryPinFor = (link: LinkCore): DiscoveryPin => ({
	teeRegistry: link.teeRegistry.toLowerCase() as Hex,
	teeL2Recipient: link.teeL2Recipient.toLowerCase() as Hex,
	linkHash: linkHashV1(link).toLowerCase() as Hex,
})

/** `token`'s utility `name` on `wallet`, with no scopes: a utility call first syncs the token for each scope it is given. */
async function utility(wallet: DiscoveryPinWallet, token: AztecAddress, name: string, args: unknown[]): Promise<Fr[]> {
	const [call] = (await callPayload(labelledTokenArtifact, token, name, args)).calls
	if (call === undefined) throw new Error(`no call for ${name}`)
	return (await wallet.executeUtility(call, { scopes: [] })).result as Fr[]
}

const HALF = 1n << 128n
const hexOf = (f: Fr, bytes: number) =>
	`0x${f
		.toBigInt()
		.toString(16)
		.padStart(bytes * 2, "0")}`

/**
 * The pin `wallet`'s PXE holds for `token`, read with no scopes so the read syncs nothing; `null` when it holds none.
 * @throws DiscoveryPinError `PIN_NOT_READ_BACK` when the answer is not an `Option<DiscoveryPin>`; any other failure of
 * the wallet as it is
 */
export async function discoveryPinOf(wallet: DiscoveryPinWallet, token: AztecAddress): Promise<DiscoveryPin | null> {
	// `Option<DiscoveryPin>` as Noir serializes it: the is-some flag, then the pin's fields, present either way.
	const [some, registry, recipient, hi, lo, ...rest] = await utility(wallet, token, "discovery_pin", [])
	if (some === undefined || registry === undefined || recipient === undefined || hi === undefined || lo === undefined || rest.length > 0)
		throw new DiscoveryPinError("PIN_NOT_READ_BACK")
	if (some.isZero()) return null
	if (!some.equals(Fr.ONE) || registry.toBigInt() >= 1n << 160n || hi.toBigInt() >= HALF || lo.toBigInt() >= HALF)
		throw new DiscoveryPinError("PIN_NOT_READ_BACK")
	return {
		teeRegistry: hexOf(registry, 20) as Hex,
		teeL2Recipient: hexOf(recipient, 32) as Hex,
		linkHash: `${hexOf(hi, 16)}${hexOf(lo, 16).slice(2)}` as Hex,
	}
}

const samePin = (a: DiscoveryPin, b: DiscoveryPin) =>
	a.teeRegistry === b.teeRegistry && a.teeL2Recipient === b.teeL2Recipient && a.linkHash === b.linkHash

/**
 * Writes `link`'s discovery pin for `token` into `wallet`'s PXE, then reads it back, both with no scopes, since outputs
 * a sync stores before the pin go unchecked.
 * @throws DiscoveryPinError when the token refuses the write or the pin read back is not `link`'s; any other failure
 * of the wallet as it is
 */
export async function pinDiscovery(wallet: DiscoveryPinWallet, token: AztecAddress, link: LinkCore): Promise<void> {
	const [registry, recipient, halves] = discoveryPinArgs(link)
	await utility(wallet, token, "store_discovery_pin", [registry, recipient, halves]).catch((e: unknown) => {
		const refusal = REFUSALS.find(([text]) => e instanceof Error && e.message.includes(text))
		throw refusal ? new DiscoveryPinError(refusal[1]) : e
	})
	const stored = await discoveryPinOf(wallet, token)
	if (stored === null || !samePin(stored, discoveryPinFor(link))) throw new DiscoveryPinError("PIN_NOT_READ_BACK")
}
