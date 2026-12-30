/**
 * Payment requests for a stack build, through the connected wallet. A recipient opens one and reads its
 * code back as a private event; anyone holding the code pays it from a public balance. Both sends go out
 * like every other Aztec send, through `sendThroughWallet`. A payment first meets the token's own checks
 * in a dry run before its handoff, where a refusal still means nothing was sent: past the handoff, a
 * mistyped code would read as a send that may have gone out and hold the account.
 */
import { type AbiType, EventSelector } from "@aztec-labs/aztec.js/abi"
import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { Contract } from "@aztec-labs/aztec.js/contracts"
import { SponsoredFeePaymentMethod } from "@aztec-labs/aztec.js/fee"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { labelledTokenArtifact } from "@pp/bridge-core/artifacts"
import { noteCommitment } from "@pp/bridge-spec/note-commitment"
import { registeredBy } from "../capabilities"
import { BridgeFailure, codeOf, messageCaptures, messageMatches } from "../errors"
import { loadOnce } from "../lazy"
import type { AztecPort, AztecSendHooks, ReceiptPort, Sent, Timer } from "../ports"
import { assertPayment, type OpenedRequest, type OpensForReader, parseOpenedRequests } from "../request-code"
import type { AztecAddress } from "../stack-types"
import { browserTimer, POLL_MS } from "../timer"
import type { HeldWallet } from "../wallet/connector"
import { type AztecDeps, boundTo, grantedPayload, registerScoped, sendThroughWallet } from "./aztec"
import { assertIntakeOpen, pausedRefusal } from "./intake"
import { finalizedNow, type Opening, paidInHistory, requestStatuses } from "./request-status"

export interface RequestDeps {
	aztec: AztecDeps
	/** Pays both sends: an account paying its own fee would be named by the opening it pays for. */
	sponsoredFpc: AztecAddress
	/** The account's public balance as the connected wallet reports it when called. */
	publicBalance: AztecPort["publicBalance"]
	/** The registry whose birth intake an opening seals its label to and a payment's validity names. */
	registry: AztecAddress
	/** Spaces each account's status polls; the page's monotonic clock unless a test sets one. */
	timer?: Timer
	/** The least time between the end of an account's status poll and the start of its next; `POLL_MS` by default. */
	statusGapMs?: number
}

type EventMetadata = Parameters<Wallet["getPrivateEvents"]>[0]

const sdk = (a: AztecAddress) => SdkAddress.fromStringUnsafe(a)

async function tokenEvent(name: string, signature: string, fieldNames: string[]): Promise<EventMetadata> {
	const abiType = labelledTokenArtifact.outputs.structs.events?.find((e) => (e as { path?: string }).path === `LabelledToken::${name}`)
	if (!abiType) throw new BridgeFailure("DEPLOYMENT_MISMATCH")
	return { eventSelector: await EventSelector.fromSignature(signature), abiType: abiType as AbiType, fieldNames }
}

const requestOpened = () =>
	tokenEvent("RequestOpened", "RequestOpened(Field,Field,Field,Field,Field)", ["commitment", "key", "label", "randomness", "eph_x"])
export const requestPaid = () =>
	tokenEvent("RequestPaid", "RequestPaid(Field,(Field),u128,Field,(Field))", ["commitment", "payer", "amount", "eph_x", "intake"])

/** Whether an opening recomputes, under the token's note commitment, to its commitment for `owner`. */
const opensFor =
	(owner: AztecAddress): OpensForReader =>
	async (r) =>
		(await noteCommitment({ owner: sdk(owner).toBigInt(), ...r })) === r.commitment

/** aztec.js checks a wallet's answer against its schema and throws zod's error, possibly wrapped, when the shape differs. */
function isSchemaRefusal(err: unknown): boolean {
	let e = err
	for (let depth = 0; depth < 4 && typeof e === "object" && e !== null; depth++) {
		const { name, issues, cause } = e as { name?: unknown; issues?: unknown; cause?: unknown }
		if (name === "ZodError" || Array.isArray(issues)) return true
		e = cause
	}
	return false
}

/** The token's refusal of a validity nullifier nobody pushed: an opening not landed yet, a mistyped code or an earlier intake. */
const UNKNOWN_REQUEST = /unknown nullifier/i
/** The public step's refusal when the intake moved after the proof's anchor. */
const STALE_REQUEST = /intake changed/i
/** The AVM's refusal of a nullifier already in the tree (Aztec 6.0.0's words), with the siloed value it names. */
const DUPLICATE_NULLIFIER = /duplicate siloed nullifier (0x[0-9a-fA-F]{64})(?![0-9a-fA-F])/g

/**
 * Whether `err` refuses a second insertion of this request's own completion nullifier, the one
 * `pay_request` pushes once per commitment. The value comes from `@pp/bridge-spec/birth`, loaded on
 * this path only because it starts Barretenberg as it loads; a failed load or hash reads `false`.
 */
async function refusesAsPaid(err: unknown, token: AztecAddress, commitment: bigint): Promise<boolean> {
	const named = messageCaptures(err, DUPLICATE_NULLIFIER)
	if (named.length === 0) return false
	try {
		const { siloedRequestCompletion } = await import("@pp/bridge-spec/birth")
		const own = await siloedRequestCompletion({ token: sdk(token), commitment })
		return named.some((value) => BigInt(value) === own)
	} catch {
		return false
	}
}

/**
 * The token's dry run of `payload` from `from`; nothing is sent, so any failure here sent nothing.
 * A success must carry the public step's simulation: a wallet that skipped it would pass a paid request.
 */
async function dryRun(
	d: RequestDeps,
	held: HeldWallet,
	from: AztecAddress,
	payload: Parameters<Wallet["simulateTx"]>[0],
	commitment: bigint,
) {
	if (!held.grant.accounts.includes(from)) throw new BridgeFailure("RECIPIENT_NOT_IN_WALLET")
	if (!grantedPayload(held, "simulation.transactions", payload)) throw new BridgeFailure("NOT_GRANTED")
	await registerScoped(d.aztec, held, registeredBy("payRequest"))
	let simulated: Awaited<ReturnType<Wallet["simulateTx"]>>
	try {
		simulated = await held.wallet.simulateTx(payload, { from: sdk(from) })
	} catch (err) {
		if (await refusesAsPaid(err, d.aztec.deployment.token, commitment)) throw new BridgeFailure("REQUEST_PAID")
		if (await pausedRefusal(err, d.aztec.node, d.registry)) throw new BridgeFailure("PAYMENT_PAUSED")
		if (messageMatches(err, STALE_REQUEST)) throw new BridgeFailure("REQUEST_STALE")
		throw messageMatches(err, UNKNOWN_REQUEST) ? new BridgeFailure("REQUEST_UNKNOWN") : err
	}
	const output = (simulated as { publicOutput?: { revertReason?: unknown } } | undefined)?.publicOutput
	if (output === undefined || output.revertReason !== undefined) throw new Error("the dry run did not simulate the public step")
}

/**
 * Each listed request's opening block, from the wallet's raw entries that the parser, under the same
 * `opens`, reads as that same request and transaction, with the finalized tip read before the wallet
 * answered. Entries that disagree make it `null`, as does an unusable block or an unread tip.
 */
async function openingsOf(
	found: unknown,
	rows: readonly OpenedRequest[],
	finalized: number | null,
	opens: OpensForReader,
): Promise<Map<bigint, Opening | null>> {
	const blocks = new Map<bigint, number | null>()
	for (const entry of Array.isArray(found) ? found : []) {
		const [one] = await parseOpenedRequests([entry], opens)
		if (!one || !rows.some((r) => r.commitment === one.commitment && r.txHash === one.txHash)) continue
		const block = (entry as { metadata?: { l2BlockNumber?: unknown } }).metadata?.l2BlockNumber
		const usable = typeof block === "number" && Number.isSafeInteger(block) && block >= 1 ? block : null
		blocks.set(one.commitment, blocks.has(one.commitment) && blocks.get(one.commitment) !== usable ? null : usable)
	}
	return new Map(
		rows.map((r) => {
			const block = blocks.get(r.commitment) ?? null
			return [r.commitment, block === null || finalized === null ? null : { block, finalized }]
		}),
	)
}

export function stackRequests(
	d: RequestDeps,
): Pick<AztecPort, "openRequest" | "payRequest" | "requestCodes"> & Pick<ReceiptPort, "requestStatus" | "forgetRequestStatuses"> {
	const fee = { paymentMethod: new SponsoredFeePaymentMethod(sdk(d.sponsoredFpc)) }
	const { token } = d.aztec.deployment
	const tokenOn = (wallet: Wallet) => Contract.at(sdk(token), labelledTokenArtifact, wallet)
	const hooks = (on: AztecSendHooks) => ({ epoch: on.epoch, handoff: () => on.handoff(), sent: () => on.sent?.() })
	const paidEvent = loadOnce(requestPaid)
	const chain = { node: d.aztec.node, timer: d.timer ?? browserTimer }
	const statuses = requestStatuses({ ...chain, paidEvent, token, gapMs: d.statusGapMs ?? POLL_MS })
	/**
	 * `err` as it came, unless the token's history shows the request paid: the failures before the
	 * handoff that stood after the old history check, which said "already paid" first. A scan cut by its
	 * page limit, its time budget or a late read finds nothing.
	 */
	const paidOr = async (err: unknown, commitment: bigint) =>
		codeOf(err) !== "REQUEST_PAID" && (await paidInHistory(chain, paidEvent, token, commitment))
			? new BridgeFailure("REQUEST_PAID")
			: err
	return {
		async openRequest(from, on): Promise<Sent> {
			await assertIntakeOpen(d.aztec.node, d.registry)
			const payload = await tokenOn(boundTo(d.aztec, on.epoch).wallet).methods.open_request().request({ fee })
			return sendThroughWallet(d.aztec, { ...hooks(on), from, payload, contracts: registeredBy("openRequest") })
		},
		async payRequest(from, { code, amount }, on): Promise<Sent> {
			assertPayment({ code, amount })
			// A balance spent since the dialog opened would fail the public step past the handoff, which holds the account.
			if ((await d.publicBalance(from)) < amount) throw new BridgeFailure("OVER_PUBLIC_BALANCE")
			let at: "before" | "refused" | "past" = "before"
			try {
				await assertIntakeOpen(d.aztec.node, d.registry, "PAYMENT_PAUSED")
				const held = boundTo(d.aztec, on.epoch)
				const payload = await tokenOn(held.wallet)
					.methods.pay_request(new Fr(code.commitment), new Fr(code.key), new Fr(code.ephX), amount)
					.request({ fee })
				await dryRun(d, held, from, payload, code.commitment)
				const handoff = () => {
					try {
						on.handoff()
					} catch (err) {
						at = "refused"
						throw err
					}
					at = "past"
				}
				return await sendThroughWallet(d.aztec, { ...hooks(on), handoff, from, payload, contracts: registeredBy("payRequest") })
			} catch (err) {
				// Past the handoff a failure may hide a send, so it stays exactly as it came. The page's own
				// handoff refusing means this attempt was stopped and its outcome is never shown, so it also
				// stays as it came, without a history check holding the send lock. Any other failure before
				// the handoff takes that check.
				throw at === "before" ? await paidOr(err, code.commitment) : err
			}
		},
		async requestCodes(owner) {
			const held = d.aztec.current()
			if (held === null) throw new BridgeFailure("CONTEXT_CHANGED")
			if (!held.grant.accounts.includes(owner)) throw new BridgeFailure("RECIPIENT_NOT_IN_WALLET")
			if (!held.grant.privateEvents.includes(token)) throw new BridgeFailure("NOT_GRANTED")
			const record = statuses.listing(owner)
			await registerScoped(d.aztec, held, ["token"])
			const filter = { contractAddress: sdk(token), scopes: [sdk(owner)] }
			// Read before the wallet answers: an opening listed above this tip may still move to an earlier block.
			const finalized = await finalizedNow(chain)
			try {
				const found = await held.wallet.getPrivateEvents(await requestOpened(), filter)
				const opens = opensFor(owner)
				const rows = await parseOpenedRequests(found, opens)
				record(await openingsOf(found, rows, finalized, opens))
				return rows
			} catch (err) {
				throw isSchemaRefusal(err) ? new BridgeFailure("EVENTS_UNREADABLE") : err
			}
		},
		requestStatus: (commitment) => statuses.status(commitment),
		forgetRequestStatuses: () => statuses.forget(),
	}
}
