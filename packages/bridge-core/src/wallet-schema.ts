/**
 * `sealValidityRequest`, the one wallet method this repository adds to the Aztec wallet SDK's `WalletSchema`. The wallet
 * frame and the page both register it, so each side validates the other's half: the page sends a validity request
 * without binders and an enclave address, and gets back the sealed request or one refusal from a closed list.
 */
import { z } from "zod"
import { TEE_PIN_REFUSALS } from "./client/tee-pin"

/**
 * Why a wallet sealed nothing. The wallet's own checks run in this order; the enclave pin's six codes come from one read
 * of L1, which answers with whichever of them it meets first. Every code before `CONSENT_DENIED` is decided without
 * looking at the wallet's accounts, so a page learns nothing about them before the user consents.
 */
export const WALLET_REFUSALS = [
	/** The draft is not a validity request without binders, or the enclave is not an address. */
	"INVALID_REQUEST",
	/** The wallet holds no enclave pin for its deployment. */
	"PIN_MISSING",
	...TEE_PIN_REFUSALS,
	/** The user declined. */
	"CONSENT_DENIED",
	/** A spend belongs to an account the wallet does not hold. */
	"ACCOUNT_NOT_HELD",
	/** A spend belongs to an account the wallet holds but did not import for the bridge. */
	"ACCOUNT_NOT_DEDICATED",
] as const

export type WalletRefusal = (typeof WALLET_REFUSALS)[number]

export const SEAL_VALIDITY_REQUEST = "sealValidityRequest"

const hexBytes = z.string().regex(/^0x(?:[0-9a-f]{2})+$/, "lower-case hex bytes")

/** The method's result; `strict` on both arms, so neither side passes free text or request material through a refusal. */
export const SealValidityResultSchema = z.discriminatedUnion("ok", [
	z
		.object({
			ok: z.literal(true),
			/** `enc (65 bytes) ‖ ciphertext+tag`, as `@pp/tee-seal`'s `sealRequest` writes it. */
			payload: hexBytes,
			/** The 16-byte key that alone opens this request's response; it belongs to this one request. */
			responseKey: hexBytes.refine((h) => h.length === 2 + 32, "a 16-byte response key"),
		})
		.strict(),
	z.object({ ok: z.literal(false), refusal: z.enum(WALLET_REFUSALS) }).strict(),
])

export type SealValidityResult = z.output<typeof SealValidityResultSchema>

/**
 * `(draft, tee) => result`. `draft` is the request's JSON as `jsonStringify` writes it, with no `binder` on any spend;
 * the wallet checks it against the request schema itself, so a malformed draft is the refusal `INVALID_REQUEST` rather
 * than a transport error. `tee` is the enclave's L1 address.
 */
export const SealValidityRequestSchema = z.function({
	input: z.tuple([z.string(), z.string()]),
	output: SealValidityResultSchema,
})

/**
 * Adds `sealValidityRequest` to `schema` (the SDK's `WalletSchema`), after any other patch; it touches no other entry.
 * @throws Error when `schema` already holds another definition under that name
 */
export function registerWalletSchema(schema: object): void {
	const target = schema as Record<string, unknown>
	if (!(SEAL_VALIDITY_REQUEST in target)) target[SEAL_VALIDITY_REQUEST] = SealValidityRequestSchema
	else if (target[SEAL_VALIDITY_REQUEST] !== SealValidityRequestSchema)
		throw new Error(`WalletSchema.${SEAL_VALIDITY_REQUEST} is already defined by another patch`)
}
