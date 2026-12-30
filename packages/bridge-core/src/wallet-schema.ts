/**
 * The wallet methods this repository adds to the Aztec wallet SDK's `WalletSchema`: `sealSpendRequest` and
 * `sendSealedSpend`. The wallet frame and the page both register them, so each side validates the other's half; each
 * answers with its result or one refusal from a closed list. The page sends a spend intent (a ragequit, or a screened
 * transfer or exit under the ASP's signed record) and an enclave address; the wallet builds the payload and its
 * validity request itself, and gets back the sealed request, a handle to it, the anchor it was built at and the
 * payload. The page relays the sealed request to the enclave and hands its sealed answer back with the handle; the
 * wallet opens it, checks the S1 against its own request and sends the spend. A wallet never seals a request the page
 * drafted, and the page holds no key that opens the enclave's answer. `packages/bridge-core/WALLET.md` states what a
 * wallet must do around these methods.
 *
 * A wallet pads each request with `padValidityRequest` (`@pp/tee-seal`) before it seals it, as the page does, so the
 * host in front of the enclave sees only the request's bucket.
 */
import { ExecutionPayloadSchema } from "@aztec-labs/aztec.js/wallet"
import { ExecutionPayload } from "@aztec-labs/stdlib/tx"
import { BN254_P, exitContentV1, MAX_SUBTREE_DEPTH, ragequitContentV1, U128_MAX } from "@pp/bridge-spec"
import { VALIDITY_REFUSALS } from "@pp/tee-policy/refusals"
import type { Address, Hex } from "viem"
import { z } from "zod"
import { sponsored } from "./client/payload"
import { TEE_PIN_REFUSALS } from "./client/tee-pin"

/**
 * Why a wallet sealed nothing. The wallet's own checks run in this order; the enclave pin's six codes come from one read
 * of L1, which answers with whichever of them it meets first. Every code before `CONSENT_DENIED` is decided without
 * looking at the wallet's accounts, so a page learns nothing about them before the user consents.
 */
export const WALLET_REFUSALS = [
	/** The intent is not one `SpendIntentV1Schema` takes, its payee is the deployment's portal, or the enclave is not an address. */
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

/** Why a wallet built and sealed no spend: `WALLET_REFUSALS`, then the build's own. */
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
	/**
	 * A replay's kept spend ended while its consent was open: it was sent or is being sent, it was refused or replaced, or
	 * it ran past the time that consent showed. This call built and sent nothing.
	 */
	"SPEND_ENDED",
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
 * How a send fails on a policy generation: `sendSealedSpend`'s last codes, and the messages a wallet's `sendTx` refuses
 * a send with, all but `SPEND_SEND_UNCERTAIN`, which only a sealed send answers. Every one but `SPEND_SEND_UNCERTAIN`
 * means nothing was sent. An ordinary send that `sendTx` does not refuse fails with its own error.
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

export const SPEND_SEAL_REQUEST = "sealSpendRequest"
export const SPEND_SEND_SEALED = "sendSealedSpend"

/**
 * What the enclave's sealed answer names when it signed nothing: its policy's refusals (`@pp/tee-policy`), then its own
 * `RPC_ERRORS`, copied because the enclave's package is not importable here. A code it adds later reads as
 * `ENCLAVE_REFUSED`.
 */
export const ENCLAVE_SEALED_REFUSALS = [
	...VALIDITY_REFUSALS,
	"REQUEST_MALFORMED",
	"METHOD_REFUSED",
	"BUSY",
	"UNAVAILABLE",
	"CAP_REACHED",
] as const

/**
 * Why `sendSealedSpend` sent nothing, or may have: the enclave's codes, then the wallet's check of its answer, then the
 * send's. Every code but `SPEND_SEND_UNCERTAIN` means nothing was sent.
 */
export const SEALED_SEND_REFUSALS = [
	...ENCLAVE_SEALED_REFUSALS,
	/** The enclave's answer names a code that is none of the enclave's above. */
	"ENCLAVE_REFUSED",
	/** The answer is longer than `MAX_SEALED_ANSWER_CHARS`, is not base64, does not open under the request's key, or is no answer. */
	"RESPONSE_MALFORMED",
	/** The S1 is not one the enclave signed for the wallet's own request, at its registration leaf. */
	"S1_INVALID",
	/** The enclave's registry holds no registration of its key for the request's link. */
	"SIGNER_UNREGISTERED",
	/** The L1→L2 tree at the request's anchor does not hold that registration. */
	"SIGNER_NOT_IN_ANCHOR",
	/** The node's answers about that registration contradict each other. */
	"NODE_INCONSISTENT",
	/** A read of the registry failed. */
	"L1_UNAVAILABLE",
	/**
	 * The wallet holds no live spend and no outcome for the handle: never sealed, expired, sealed to an enclave key since
	 * replaced, or ended by a refusal it no longer remembers. This call sent nothing; after a wallet reload, an earlier
	 * call with the same handle may have.
	 */
	"SPEND_UNKNOWN",
	...SPEND_SEND_MESSAGES,
] as const

export type SealedSendRefusal = (typeof SEALED_SEND_REFUSALS)[number]

/**
 * The refusals after which the same handle may be sent again, with a new answer to the same sealed request: the
 * enclave was full or failed, or the wallet could not read L1. Every other refusal ends the spend: the wallet drops its
 * entry and answers that handle with the same refusal from then on, and a new attempt is a new seal, which costs one of
 * the notes' four digests. That includes `RESPONSE_MALFORMED`: the front's transport already protects the answer, so a
 * garbled ciphertext inside a well-formed answer is too rare to keep the spend for.
 */
export const TRANSIENT_SEALED_SEND_REFUSALS = ["UNAVAILABLE", "BUSY", "L1_UNAVAILABLE"] as const satisfies readonly SealedSendRefusal[]

/**
 * The longest sealed answer a wallet decodes. The enclave pads a sealed answer's JSON to 24 KiB before it seals it
 * (`SEALED_RESPONSE_FLOOR_BYTES`), so its base64 is under 33 KiB; twice that leaves room for a longer one.
 */
export const MAX_SEALED_ANSWER_CHARS = 64 * 1024

const hexBytes = z.string().regex(/^0x(?:[0-9a-f]{2})+$/, "lower-case hex bytes")
const handle = hexBytes.refine((h) => h.length === 2 + 32, "a 16-byte handle")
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

/** `sealSpendRequest`'s result; `strict` on both arms, so neither side passes free text or request material through a refusal. */
export const SealSpendResultSchema = z.discriminatedUnion("ok", [
	z
		.object({
			ok: z.literal(true),
			/** The sealed validity request: `enc (65 bytes) ‖ ciphertext+tag`, as `@pp/tee-seal`'s `sealRequest` writes it. */
			payload: hexBytes,
			/**
			 * 16 random bytes that name the wallet's kept spend for `sendSealedSpend`, and open nothing. A replay of the same
			 * intent gets the same handle while the spend is kept.
			 */
			handle,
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

/** `sendSealedSpend`'s result: the hash of the transaction the wallet sent, or one refusal. `strict` on both arms. */
export const SendSealedSpendResultSchema = z.discriminatedUnion("ok", [
	z.object({ ok: z.literal(true), txHash: field }).strict(),
	z.object({ ok: z.literal(false), refusal: z.enum(SEALED_SEND_REFUSALS) }).strict(),
])

export type SendSealedSpendResult = z.output<typeof SendSealedSpendResultSchema>

/**
 * `(handle, answer) => result`. `handle` is a sealed spend's (`SealSpendResultSchema`); `answer` is the `ciphertext`
 * the enclave's front returned for that spend's `payload`, as the front wrote it. The wallet checks both itself, so a
 * malformed one is a refusal rather than a transport error. The same handle again answers the same transaction hash,
 * `SPEND_SEND_UNCERTAIN`, or the same refusal, for as long as the wallet runs.
 */
export const SendSealedSpendSchema = z.function({
	input: z.tuple([z.string(), z.string()]),
	output: SendSealedSpendResultSchema,
})

const METHODS: ReadonlyArray<readonly [string, unknown]> = [
	[SPEND_SEAL_REQUEST, SealSpendRequestSchema],
	[SPEND_SEND_SEALED, SendSealedSpendSchema],
]

/**
 * Adds `sealSpendRequest` and `sendSealedSpend` to `schema` (the SDK's `WalletSchema`), after any other patch; it
 * touches no other entry and writes nothing for an entry already its own.
 * @throws Error when `schema` already holds another definition under either name, before it writes anything
 */
export function registerWalletSchema(schema: object): void {
	const target = schema as Record<string, unknown>
	for (const [name, own] of METHODS)
		if (name in target && target[name] !== own) throw new Error(`WalletSchema.${name} is already defined by another patch`)
	for (const [name, own] of METHODS) if (!(name in target)) target[name] = own
}

/**
 * The one payload a wallet simulates for a page: the preflight's, the canonical SponsoredFPC's `sponsor_unconditionally`
 * and nothing else. A simulation's answer carries what the spend's calls asked of the account's keys, so a page that
 * could simulate a spend would learn its notes' nullifiers before any send.
 */
export const preflightPayload = (): Promise<ExecutionPayload> => sponsored(new ExecutionPayload([], [], []))
