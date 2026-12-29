/**
 * `sealValidityRequest`, wallet side. The page sends a validity request with no `binder` on any spend and the enclave's
 * L1 address; the wallet checks the enclave against its own pin, asks for consent, fills each spend's `nhkM` and seals
 * the whole request to the enclave's registered key. Its checks run in the closed list's order, the pin's one read
 * standing for the pin's codes, and none before consent reads the wallet's accounts.
 */
import type { GrumpkinScalar } from "@aztec-labs/foundation/curves/grumpkin"
import type { Fr } from "@aztec-labs/foundation/curves/bn254"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { deriveMasterNullifierHidingSecretKey } from "@aztec-labs/stdlib/keys"
import type { DeploymentTeePin, RollupEndpoints, TeePinInput, TeePinResult } from "@pp/bridge-core/tee-pin"
import type { SealValidityResult, WalletRefusal } from "@pp/bridge-core/wallet-schema"
import type { ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { ValidityRequestV1Schema } from "@pp/tee-policy/requests"
import { type P256Point, padValidityRequest, type SealedRequest } from "@pp/tee-seal"
import { type Address, bytesToHex, getAddress, type Hex, hexToBytes } from "viem"

/** One part of a screened spend the user is asked to allow: an amount, a decimal string, of one label. */
export type ConsentPart = { label: Hex; amount: string }

/**
 * What the user is asked to allow: these accounts' keys go, sealed, to this enclave for this operation; a spend also
 * names the exit or the transfer it makes, each amount a decimal string and a screened spend's token its address.
 */
export type ConsentRequest =
	| { accounts: string[]; tee: Address; operation: "signValidity" }
	| { accounts: string[]; tee: Address; operation: "sealSpend"; exit: { payee: Address; amount: string; label: Hex } }
	| { accounts: string[]; tee: Address; operation: "sealSpend"; transfer: { to: Hex; amount: string; token: Hex; label: Hex } }
	| { accounts: string[]; tee: Address; operation: "sealSpend"; transferLabels: { to: Hex; token: Hex; parts: ConsentPart[] } }
	| { accounts: string[]; tee: Address; operation: "sealSpend"; exitLabels: { payee: Address; token: Hex; parts: ConsentPart[] } }

export interface SealValidityDeps {
	pin: DeploymentTeePin | null
	endpoints(): Promise<RollupEndpoints>
	readPin(i: TeePinInput, tee: Address): Promise<TeePinResult>
	consent(c: ConsentRequest): Promise<boolean>
	/** Every account the wallet holds, as `AztecAddress.toString()` writes it. */
	held(): Promise<string[]>
	nhkOf(account: string): GrumpkinScalar | undefined
	seal(recipient: P256Point, plaintext: Uint8Array): Promise<SealedRequest>
}

/**
 * The `nhkM` of each account imported for the bridge, kept in memory only; it leaves this store only inside the
 * plaintext `sealValidity` seals. An account imported any other way leaves nothing here, so it can never be sealed.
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

const ADDRESS = /^0x[0-9a-fA-F]{40}$/
const ZERO_NHK = `0x${"00".repeat(32)}`
const refuse = (refusal: WalletRefusal): SealValidityResult => ({ ok: false, refusal })
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** The draft as a request, its binders zero; `undefined` when it is not a request, or a spend already carries one. */
async function requestOf(draft: string): Promise<ValidityRequestV1 | undefined> {
	let raw: unknown
	try {
		raw = JSON.parse(draft)
	} catch {
		return undefined
	}
	if (!isRecord(raw) || !Array.isArray(raw.spends) || !raw.spends.every((s) => isRecord(s) && !("binder" in s))) return undefined
	const spends = raw.spends.map((s) => ({ ...s, binder: { kind: "masterNhk", nhkM: ZERO_NHK } }))
	try {
		const parsed = await ValidityRequestV1Schema.safeParseAsync({ ...raw, spends })
		return parsed.success ? parsed.data : undefined
	} catch {
		// Some of the schema's members throw on input their parser does not expect instead of reporting an issue.
		return undefined
	}
}

/**
 * Seals `draft`, with each spend's `nhkM` filled, as `{"method":"signValidity","params":…}` padded to its bucket to the
 * key `tee` registered under the wallet's pin, or refuses with the code of the first check that fails.
 * @throws whatever a dependency throws (the node, the wallet's PXE, the consent prompt, the sealer): a fault in the
 *   call, not an answer about the request
 */
export async function sealValidity(draft: string, tee: string, d: SealValidityDeps): Promise<SealValidityResult> {
	const request = await requestOf(draft)
	if (!request || !ADDRESS.test(tee)) return refuse("INVALID_REQUEST")
	if (!d.pin) return refuse("PIN_MISSING")
	const enclave = getAddress(tee)
	const key = await d.readPin({ ...d.pin, endpoints: await d.endpoints() }, enclave)
	if (!key.ok) return refuse(key.refusal)
	const accounts = [...new Set(request.spends.map((s) => s.owner.address.toString()))]
	if (!(await d.consent({ accounts, tee: enclave, operation: "signValidity" }))) return refuse("CONSENT_DENIED")
	const held = new Set(await d.held())
	if (!accounts.every((a) => held.has(a))) return refuse("ACCOUNT_NOT_HELD")
	const nhk = new Map(accounts.map((a) => [a, d.nhkOf(a)]))
	if ([...nhk.values()].includes(undefined)) return refuse("ACCOUNT_NOT_DEDICATED")
	const spends = request.spends.map((s) => ({ ...s, binder: { kind: "masterNhk" as const, nhkM: nhk.get(s.owner.address.toString())! } }))
	const plaintext = new TextEncoder().encode(`{"method":"signValidity","params":${jsonStringify({ ...request, spends })}}`)
	const sealed = await d.seal({ x: hexToBytes(key.encKey.x), y: hexToBytes(key.encKey.y) }, padValidityRequest(plaintext))
	return { ok: true, payload: bytesToHex(sealed.payload), responseKey: bytesToHex(sealed.responseKey) }
}
