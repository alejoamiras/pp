/** Payment requests on a live network: an opening and its code, a payment, the label the intake derives, and what the chain shows. */
import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { BatchCall, Contract } from "@aztec-labs/aztec.js/contracts"
import type { EventCursor } from "@aztec-labs/aztec.js/events"
import { TxExecutionResult, type TxHash, type TxReceipt } from "@aztec-labs/aztec.js/tx"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import { publicEventsPage } from "@pp/bridge-core/public-events"
import { type L2Base, settled } from "@pp/bridge-core/sandbox"
import { labelledTokenArtifact } from "../../src/index"
import { eventMetadata } from "./births"
import { land, type Proven, prove } from "./internals"
import type { Device } from "./token"

type Node = L2Base["node"]

/** `RequestOpened(Field,Field,Field,Field,Field)`, private, back to the recipient who opened the request. */
export const requestOpenedEvent = () =>
	eventMetadata("RequestOpened", "RequestOpened(Field,Field,Field,Field,Field)", ["commitment", "key", "label", "randomness", "eph_x"])

/** `RequestPaid(Field,(Field),u128,Field,(Field))`, a public log of the paying tx. */
export const requestPaidEvent = () =>
	eventMetadata("RequestPaid", "RequestPaid(Field,(Field),u128,Field,(Field))", ["commitment", "payer", "amount", "eph_x", "intake"])

/** What a payer needs: the request's commitment, its payment key and the x of its ephemeral key. */
export interface RequestCode {
	commitment: bigint
	key: bigint
	ephX: bigint
}

/**
 * A request as its recipient's wallet holds it: the code, the label the paid note will carry, the randomness
 * that opens its commitment, and the opening tx.
 */
export interface OpenedRequest extends RequestCode {
	label: bigint
	randomness: bigint
	txHash: TxHash
}

export interface RequestPaid {
	commitment: bigint
	payer: AztecAddress
	amount: bigint
	ephX: bigint
	intake: AztecAddress
	txHash: TxHash
	block: number
}

export interface Sent {
	proven: Proven
	receipt: TxReceipt
}

/** Every request `owner`'s wallet has opened and found, oldest first. */
export async function requestCodes(wallet: Wallet, token: AztecAddress, owner: AztecAddress): Promise<OpenedRequest[]> {
	type Raw = { commitment: bigint; key: bigint; label: bigint; randomness: bigint; eph_x: bigint }
	const found = await wallet.getPrivateEvents<Raw>(await requestOpenedEvent(), { contractAddress: token, scopes: [owner] })
	return found.map(({ event, metadata }) => ({
		commitment: BigInt(event.commitment),
		key: BigInt(event.key),
		label: BigInt(event.label),
		randomness: BigInt(event.randomness),
		ephX: BigInt(event.eph_x),
		txHash: metadata.txHash,
	}))
}

/**
 * The label `intake` derives from a payment's `ephX`, through the token's `request_label_of`, as the bot does; `wallet`
 * holds the intake's keys and the token's instance.
 */
export async function requestLabelOf(wallet: Wallet, token: AztecAddress, intake: AztecAddress, ephX: bigint): Promise<bigint> {
	const view = Contract.at(token, labelledTokenArtifact, wallet).methods.request_label_of(intake, ephX)
	const out = (await view.simulate({ from: intake } as never)) as { result?: unknown }
	return BigInt(out.result as bigint)
}

/** Every `RequestPaid` `token` logged from block `fromBlock` (default 1) on, oldest first. */
export async function requestPaid(node: Node, token: AztecAddress, o: { fromBlock?: number } = {}): Promise<RequestPaid[]> {
	type Raw = { commitment: bigint; payer: AztecAddress; amount: bigint; eph_x: bigint; intake: AztecAddress }
	const meta = await requestPaidEvent()
	const out: RequestPaid[] = []
	let afterEvent: EventCursor | undefined
	do {
		const filter = { contractAddress: token, fromBlock: BlockNumber(o.fromBlock ?? 1), afterEvent }
		const page = await publicEventsPage<Raw>(node as never, meta, filter)
		for (const { event, metadata } of page.events) {
			const { commitment, payer, amount, eph_x, intake } = event
			out.push({
				commitment: BigInt(commitment),
				payer,
				amount: BigInt(amount),
				ephX: BigInt(eph_x),
				intake,
				txHash: metadata.txHash,
				block: Number(metadata.l2BlockNumber),
			})
		}
		afterEvent = page.next
	} while (afterEvent)
	return out
}

/**
 * Proves and sends `count` openings in one tx by `d`, which must land, and resolves once `d`'s wallet holds
 * every code it opened. The account entrypoint takes five calls and a sponsored fee takes one of them.
 */
export async function openRequests(
	d: Device & { token: Contract },
	node: Node,
	count: number,
): Promise<Sent & { requests: OpenedRequest[] }> {
	const calls = Array.from({ length: count }, () => d.token.methods.open_request())
	const proven = await prove(d, calls.length === 1 ? (calls[0] as (typeof calls)[0]) : new BatchCall(d.wallet, calls))
	const receipt = await land(node, proven)
	if (receipt.executionResult !== TxExecutionResult.SUCCESS) throw new Error(`open_request: ${receipt.executionResult}`)
	const ours = (v: OpenedRequest[]) => v.filter((r) => r.txHash.equals(receipt.txHash))
	const requests = ours(
		await settled(
			() => requestCodes(d.wallet, d.token.address, d.from),
			(v) => ours(v).length === count,
			"the opened requests' codes",
		),
	)
	return { proven, receipt, requests }
}

/** One opening by `d`, as `openRequests` sends it. */
export async function openRequest(d: Device & { token: Contract }, node: Node): Promise<Sent & { request: OpenedRequest }> {
	const { proven, receipt, requests } = await openRequests(d, node, 1)
	return { proven, receipt, request: requests[0] as OpenedRequest }
}

/** Proves `d`'s payment of `amount` into `code` and sends it; resolves once mined, reverted or not. */
export async function payRequest(d: Device & { token: Contract }, node: Node, code: RequestCode, amount: bigint): Promise<Sent> {
	const proven = await prove(d, d.token.methods.pay_request(code.commitment, code.key, code.ephX, amount))
	return { proven, receipt: await land(node, proven) }
}
