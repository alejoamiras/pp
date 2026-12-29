/**
 * The two wallet methods this repository adds to the Aztec wallet SDK's `WalletSchema`. The wallet frame and the page
 * both register them, so each side validates the other's half; each answers with its result or one refusal from a
 * closed list.
 * - `sealValidityRequest`: the page sends a validity request without binders and an enclave address, and gets back
 *   the sealed request.
 * - `sealSpendRequest`: the page sends a spend intent (a ragequit, or a screened transfer or exit under the ASP's signed
 *   record) and an enclave address; the wallet builds the payload and its validity request itself, and gets back the sealed
 *   request, the anchor it was built at and the payload.
 *
 * A wallet pads each request with `padValidityRequest` (`@pp/tee-seal`) before it seals it, as the page does, so the
 * host in front of the enclave sees only the request's bucket.
 */
import { ExecutionPayloadSchema } from "@aztec-labs/aztec.js/wallet"
import { BN254_P, exitContentV1, MAX_SUBTREE_DEPTH, ragequitContentV1, U128_MAX } from "@pp/bridge-spec"
import type { Address, Hex } from "viem"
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

/**
 * Why a wallet built and sealed no spend: `WALLET_REFUSALS`, where `INVALID_REQUEST` is an intent `SpendIntentV1Schema`
 * refuses or a payee the deployment refuses, then the build's own. A list of its own, so `SealValidityResultSchema`
 * takes none of these.
 */
export const SPEND_WALLET_REFUSALS = [
	...WALLET_REFUSALS,
	/**
	 * A nullifier the simulation made answers no held note; the link, the chain's tip or the ASP registry could not be
	 * read; the link names no ASP registry, an ASP key or window out of the policy's bounds, or a window no longer than
	 * the wallet's margin; or the creation witnesses, the request or its outputs could not be built.
	 */
	"SPEND_NOT_BUILT",
	/** The wallet's simulation of the payload it built failed. */
	"SIMULATION_FAILED",
	/** One build is running and two are waiting. */
	"SPEND_BUSY",
	// A screened transfer's record: checked before consent, at the tip, and again at the simulation's anchor.
	/** Too old: less than the wallet's margin of the window is left. */
	"ASP_RECORD_STALE",
	/**
	 * Signed after the tip or the anchor, its root read after it was signed or too long before, or a root the registry
	 * no longer holds.
	 */
	"ASP_RECORD_UNFIT",
	/** Not the ASP's signature over this deployment, words that are no posted record, or lists that do not rebuild its roots. */
	"ASP_RECORD_UNTRUSTED",
	/** The record's lists do not hold the label. Checked before consent only. */
	"ASP_LABEL_UNLISTED",
] as const

export type SpendWalletRefusal = (typeof SPEND_WALLET_REFUSALS)[number]

/**
 * The only messages a wallet's `sendTx` fails with when it refuses a send on a policy generation, or a protected send
 * fails: no other text of such a send crosses. Every one but `SPEND_SEND_UNCERTAIN` means nothing was sent.
 */
export const SPEND_SEND_MESSAGES = [
	/** The wallet refused the send. */
	"SPEND_SEND_REFUSED",
	/** A protected send failed once the node was called, or while its receipt was awaited: it may have been sent. */
	"SPEND_SEND_UNCERTAIN",
	/** The send makes a hub exit the wallet does not send on this deployment. */
	"SPEND_EXIT_UNSUPPORTED",
	/** An earlier send still holds the wallet past its deadline; the wallet must be reloaded. */
	"SPEND_WALLET_STUCK",
] as const

export type SpendSendMessage = (typeof SPEND_SEND_MESSAGES)[number]

export const SEAL_VALIDITY_REQUEST = "sealValidityRequest"
export const SPEND_SEAL_REQUEST = "sealSpendRequest"

const hexBytes = z.string().regex(/^0x(?:[0-9a-f]{2})+$/, "lower-case hex bytes")
const responseKey = hexBytes.refine((h) => h.length === 2 + 32, "a 16-byte response key")
/**
 * A field element of at least `min` as one 32-byte lower-case word: one spelling per value, so equal values are equal
 * strings on both sides. One predicate per rule, since zod runs a schema's later checks on a value an earlier one refused.
 */
const isField = (v: unknown, min: bigint): v is Hex =>
	typeof v === "string" && /^0x[0-9a-f]{64}$/.test(v) && BigInt(v) >= min && BigInt(v) < BN254_P
const field = z.custom<Hex>((v) => isField(v, 0n), "a 32-byte lower-case word below the field modulus")
const nonZeroField = z.custom<Hex>((v) => isField(v, 1n), "a non-zero 32-byte lower-case word below the field modulus")
/** A decimal string with no leading zero. */
const amount = z
	.string()
	.refine((s) => /^[1-9][0-9]{0,38}$/.test(s) && BigInt(s) <= U128_MAX, "a decimal amount from 1 to 2^128 − 1")
	.transform((s) => BigInt(s))

/**
 * The longest record text a screened intent carries: both lists full (`MAX_LEAVES` each, the registry's bound), every
 * leaf a 77-digit decimal in quotes with its comma, and 4 KiB for the signed record around them. The schema refuses
 * a longer one; a wallet bounds the intent's whole text from it before parsing.
 */
export const MAX_ASP_RECORD_BYTES = 2 * 2 ** MAX_SUBTREE_DEPTH * 80 + 4096

/** The method's result; `strict` on both arms, so neither side passes free text or request material through a refusal. */
export const SealValidityResultSchema = z.discriminatedUnion("ok", [
	z
		.object({
			ok: z.literal(true),
			/** `enc (65 bytes) ‖ ciphertext+tag`, as `@pp/tee-seal`'s `sealRequest` writes it. */
			payload: hexBytes,
			/** The 16-byte key that alone opens this request's response; it belongs to this one request. */
			responseKey,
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

/** 20 bytes, any case; the wallet checks a mixed-case checksum and the portal (`assertExitPayee`) itself. */
const payee = z.custom<Address>((v) => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v), "a 20-byte address")

/** A ragequit's one exit, refused unless `ragequitContentV1` encodes it: a zero payee or label among the rest. */
const RagequitExitSchema = z
	.object({
		payee,
		amount,
		label: field,
	})
	.strict()
	.refine((e) => {
		try {
			ragequitContentV1({ payee: e.payee, amount: e.amount, label: BigInt(e.label) })
			return true
		} catch {
			return false
		}
	}, "an exit the ragequit content refuses")

/** Labels one screened send pays from: `transfer_private_labels`' slots, the token's `MAX_LABELS`. */
export const MAX_SEND_LABELS = 8
/** Labels one screened exit burns: `exit_private` takes one, `exit_private_pair` two. */
export const MAX_EXIT_LABELS = 2

/**
 * `min` to `max` parts, each an amount of one label, the labels strictly ascending: so distinct, and in the one order
 * a payload is built in.
 */
const partsOf = (min: number, max: number) =>
	z
		.array(z.object({ label: nonZeroField, amount }).strict())
		.min(min)
		.max(max)
		.refine(
			(parts) =>
				parts.every((p) => isField(p.label, 1n)) && parts.every((p, i) => i === 0 || BigInt(parts[i - 1]!.label) < BigInt(p.label)),
			"ascending labels",
		)

const record = z.string().max(MAX_ASP_RECORD_BYTES)

/** Whether `exitContentV1` encodes `parts`' sum to `payee`: it refuses a zero payee and a sum past `U128_MAX`. */
const exitEncodes = (e: { payee: Address; parts: readonly { amount: bigint }[] }): boolean => {
	try {
		exitContentV1({ payee: e.payee, amount: e.parts.reduce((sum, p) => sum + p.amount, 0n) })
		return true
	} catch {
		return false
	}
}

/**
 * What the page asks a wallet to spend, as JSON. `from` is the account's address and `outputSeed` the seed the wallet
 * puts in the token's output-seed capsule, which the page draws and keeps for this intent until a send lands.
 * - `ragequit`: `exits` is the one exit of the hub's `ragequit` call.
 * - `screened`: the token's `transfer_private` of `amount` of `label` to `to`, under `record`, the ASP's signed record
 *   and lists as the route serves them (`serializeSignedAspLists`' wire form), which the wallet checks itself. The
 *   wallet refuses an address `to` that is not on the curve.
 * - `screened-labels`: the token's `transfer_private_labels` of each part to `to`, from 2 to `MAX_SEND_LABELS` labels,
 *   under `record` as `screened`.
 * - `screened-exit`: the hub's `exit_private` of one part or `exit_private_pair` of two, whose sum the hub sends to
 *   `payee`, under `record` as `screened`.
 *
 * The wallet never takes the payload, the link or the notes from the page.
 */
export const SpendIntentV1Schema = z.discriminatedUnion("kind", [
	z
		.object({
			v: z.literal(1),
			kind: z.literal("ragequit"),
			from: field,
			exits: z.tuple([RagequitExitSchema]),
			outputSeed: nonZeroField,
		})
		.strict(),
	z
		.object({
			v: z.literal(1),
			kind: z.literal("screened"),
			from: field,
			to: nonZeroField,
			amount,
			label: nonZeroField,
			outputSeed: nonZeroField,
			record,
		})
		.strict(),
	z
		.object({
			v: z.literal(1),
			kind: z.literal("screened-labels"),
			from: field,
			to: nonZeroField,
			parts: partsOf(2, MAX_SEND_LABELS),
			outputSeed: nonZeroField,
			record,
		})
		.strict(),
	z
		.object({
			v: z.literal(1),
			kind: z.literal("screened-exit"),
			from: field,
			payee,
			parts: partsOf(1, MAX_EXIT_LABELS),
			outputSeed: nonZeroField,
			record,
		})
		.strict()
		.refine(exitEncodes, "an exit the exit content refuses"),
])

export type SpendIntentV1 = z.output<typeof SpendIntentV1Schema>

/** `sealSpendRequest`'s result; `strict` on both arms, as `SealValidityResultSchema`. */
export const SealSpendResultSchema = z.discriminatedUnion("ok", [
	z
		.object({
			ok: z.literal(true),
			/** The sealed validity request, as `SealValidityResultSchema`'s. */
			payload: hexBytes,
			responseKey,
			/** The block the wallet simulated at, which the request and its S1 are anchored to. */
			anchor: z.object({ number: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), hash: field }).strict(),
			/** The payload the wallet built and simulated, in the SDK's own `sendTx` schema. */
			tx: ExecutionPayloadSchema,
		})
		.strict(),
	z.object({ ok: z.literal(false), refusal: z.enum(SPEND_WALLET_REFUSALS) }).strict(),
])

export type SealSpendResult = z.output<typeof SealSpendResultSchema>

/**
 * `(intent, tee) => result`. `intent` is `SpendIntentV1Schema`'s JSON; the wallet parses it itself, so a malformed
 * intent is the refusal `INVALID_REQUEST` rather than a transport error. `tee` is the enclave's L1 address.
 */
export const SealSpendRequestSchema = z.function({
	input: z.tuple([z.string(), z.string()]),
	output: SealSpendResultSchema,
})

const METHODS: Readonly<Record<string, unknown>> = {
	[SEAL_VALIDITY_REQUEST]: SealValidityRequestSchema,
	[SPEND_SEAL_REQUEST]: SealSpendRequestSchema,
}

/**
 * Adds `sealValidityRequest` and `sealSpendRequest` to `schema` (the SDK's `WalletSchema`), after any other patch; it
 * touches no other entry, adds both or neither, and writes nothing when both are already its own.
 * @throws Error when `schema` already holds another definition under either name
 */
export function registerWalletSchema(schema: object): void {
	const target = schema as Record<string, unknown>
	const methods = Object.entries(METHODS)
	const taken = methods.find(([name, definition]) => name in target && target[name] !== definition)
	if (taken) throw new Error(`WalletSchema.${taken[0]} is already defined by another patch`)
	for (const [name, definition] of methods) if (target[name] !== definition) target[name] = definition
}
