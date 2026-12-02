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
import { type EventCursor, getPublicEvents } from "@aztec-labs/aztec.js/events"
import { SponsoredFeePaymentMethod } from "@aztec-labs/aztec.js/fee"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { AztecNode } from "@aztec-labs/aztec.js/node"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { labelledTokenArtifact } from "@pp/bridge-core/artifacts"
import { noteCommitment } from "@pp/bridge-spec/note-commitment"
import { registeredBy } from "../capabilities"
import { BridgeFailure, messageMatches } from "../errors"
import { parseField } from "../parse"
import type { AztecPort, AztecSendHooks, ReceiptPort, Sent } from "../ports"
import { assertPayment, type OpensForReader, parseOpenedRequests } from "../request-code"
import type { AztecAddress } from "../stack-types"
import type { HeldWallet } from "../wallet/connector"
import { type AztecDeps, boundTo, grantedPayload, registerScoped, sendThroughWallet } from "./aztec"
import { assertIntakeOpen, pausedRefusal } from "./intake"

export interface RequestDeps {
	aztec: AztecDeps
	/** Pays both sends: an account paying its own fee would be named by the opening it pays for. */
	sponsoredFpc: AztecAddress
	/** The account's public balance as the connected wallet reports it when called. */
	publicBalance: AztecPort["publicBalance"]
	/** The registry whose birth intake an opening announces to and a payment's validity names. */
	registry: AztecAddress
}

type EventMetadata = Parameters<Wallet["getPrivateEvents"]>[0]

const sdk = (a: AztecAddress) => SdkAddress.fromStringUnsafe(a)

async function tokenEvent(name: string, signature: string, fieldNames: string[]): Promise<EventMetadata> {
	const abiType = labelledTokenArtifact.outputs.structs.events?.find((e) => (e as { path?: string }).path === `LabelledToken::${name}`)
	if (!abiType) throw new BridgeFailure("DEPLOYMENT_MISMATCH")
	return { eventSelector: await EventSelector.fromSignature(signature), abiType: abiType as AbiType, fieldNames }
}

const requestOpened = () =>
	tokenEvent("RequestOpened", "RequestOpened(Field,Field,Field,Field)", ["commitment", "key", "label", "randomness"])
const requestPaid = () => tokenEvent("RequestPaid", "RequestPaid(Field,(Field),u128)", ["commitment", "payer", "amount"])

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

/** Past this many pages the status reads as unknown, never as unpaid: a node that never ends its answer cannot hold the read. */
const MAX_PAID_PAGES = 500

/**
 * Whether the token logged a `RequestPaid` for `commitment`. Public logs are tagged by event type, so the
 * node is asked for every payment and the commitment is matched here.
 */
export async function requestStatus(
	node: Pick<AztecNode, "getPublicLogsByTags">,
	token: AztecAddress,
	commitment: bigint,
): Promise<"paid" | "waiting"> {
	const meta = await requestPaid()
	let afterEvent: EventCursor | undefined
	for (let page = 0; page < MAX_PAID_PAGES; page++) {
		const filter = { contractAddress: sdk(token), ...(afterEvent ? { afterEvent } : {}) }
		const { events, nextCursor } = await getPublicEvents<{ commitment?: unknown }>(node as AztecNode, meta, filter)
		if (events.some((e) => parseField(e.event?.commitment) === commitment)) return "paid"
		if (!nextCursor) return "waiting"
		afterEvent = nextCursor
	}
	throw new BridgeFailure("RPC_INCONSISTENT")
}

/** The token's refusals of a payment whose opening it cannot meet: a validity nullifier nobody pushed, or another intake. */
const UNKNOWN_REQUEST = /unknown nullifier|intake changed/i

/** The token's dry run of `payload` from `from`; nothing is sent, so any failure here sent nothing. */
async function dryRun(d: RequestDeps, held: HeldWallet, from: AztecAddress, payload: Parameters<Wallet["simulateTx"]>[0]) {
	if (!held.grant.accounts.includes(from)) throw new BridgeFailure("RECIPIENT_NOT_IN_WALLET")
	if (!grantedPayload(held, "simulation.transactions", payload)) throw new BridgeFailure("NOT_GRANTED")
	await registerScoped(d.aztec, held, registeredBy("payRequest"))
	try {
		await held.wallet.simulateTx(payload, { from: sdk(from) })
	} catch (err) {
		if (await pausedRefusal(err, d.aztec.node, d.registry)) throw new BridgeFailure("INTAKE_PAUSED")
		throw messageMatches(err, UNKNOWN_REQUEST) ? new BridgeFailure("REQUEST_UNKNOWN") : err
	}
}

export function stackRequests(
	d: RequestDeps,
): Pick<AztecPort, "openRequest" | "payRequest" | "requestCodes"> & Pick<ReceiptPort, "requestStatus"> {
	const fee = { paymentMethod: new SponsoredFeePaymentMethod(sdk(d.sponsoredFpc)) }
	const { token } = d.aztec.deployment
	const tokenOn = (wallet: Wallet) => Contract.at(sdk(token), labelledTokenArtifact, wallet)
	const hooks = (on: AztecSendHooks) => ({ epoch: on.epoch, handoff: () => on.handoff(), sent: () => on.sent?.() })
	const status = (commitment: bigint) => requestStatus(d.aztec.node, token, commitment)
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
			if ((await status(code.commitment)) === "paid") throw new BridgeFailure("REQUEST_PAID")
			await assertIntakeOpen(d.aztec.node, d.registry)
			const held = boundTo(d.aztec, on.epoch)
			const payload = await tokenOn(held.wallet)
				.methods.pay_request(new Fr(code.commitment), new Fr(code.key), amount)
				.request({ fee })
			await dryRun(d, held, from, payload)
			return sendThroughWallet(d.aztec, { ...hooks(on), from, payload, contracts: registeredBy("payRequest") })
		},
		async requestCodes(owner) {
			const held = d.aztec.current()
			if (held === null) throw new BridgeFailure("CONTEXT_CHANGED")
			if (!held.grant.accounts.includes(owner)) throw new BridgeFailure("RECIPIENT_NOT_IN_WALLET")
			if (!held.grant.privateEvents.includes(token)) throw new BridgeFailure("NOT_GRANTED")
			await registerScoped(d.aztec, held, ["token"])
			const filter = { contractAddress: sdk(token), scopes: [sdk(owner)] }
			try {
				return await parseOpenedRequests(await held.wallet.getPrivateEvents(await requestOpened(), filter), opensFor(owner))
			} catch (err) {
				throw isSchemaRefusal(err) ? new BridgeFailure("EVENTS_UNREADABLE") : err
			}
		},
		requestStatus: status,
	}
}
