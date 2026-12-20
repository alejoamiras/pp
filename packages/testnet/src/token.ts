/** The labelled token as one account reads and calls it through its own wallet. */
import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Contract } from "@aztec-labs/aztec.js/contracts"
import { SponsoredFeePaymentMethod } from "@aztec-labs/aztec.js/fee"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import type { Capsule, ExecutionPayload } from "@aztec-labs/stdlib/tx"
import { eventMeta } from "@pp/asp-bot"
import { outputSeedCapsule, sponsoredFpcAddress } from "@pp/bridge-core"
import { labelledTokenArtifact } from "@pp/bridge-core/artifacts"
import type { LabelPath } from "@pp/label-paths"

/** `private_balances_by_label` and `private_notes_by_label` page sizes (`LABELS_PER_PAGE`, `VALUES_PER_PAGE`). */
const LABELS_PER_PAGE = 16
const VALUES_PER_PAGE = 10

export type LabelRow = { label: bigint; balance: bigint }

/** What a payer needs of a request: its commitment, its payment key and the x of its ephemeral key. */
export type RequestCode = { commitment: bigint; key: bigint; ephX: bigint }

/** A request its recipient's wallet found: the code, the label a payment's note carries, and the opening's tx. */
export type OpenedRequest = RequestCode & { label: bigint; txHash: string }

export type TokenView = {
	/** Every label the account holds, with its balance. */
	labels(): Promise<LabelRow[]>
	/** The values of the account's `label` notes, largest first. */
	values(label: bigint): Promise<bigint[]>
	/** Every label of the account's public notes (shield births, paid requests), with its balance. */
	publicNotes(): Promise<LabelRow[]>
	/** The account's public balance. */
	publicBalance(): Promise<bigint>
	/** A move of `amount` of the account's `label` public notes to its public balance; it reads no root. */
	unshieldPublicNotes(amount: bigint, label: bigint): Promise<ExecutionPayload>
	transfer(to: AztecAddress, amount: bigint, label: bigint, path: LabelPath): Promise<ExecutionPayload>
	unshield(amount: bigint, label: bigint, path: LabelPath): Promise<ExecutionPayload>
	/** A shield of the account's public `amount` into a note for `to`. */
	shield(to: AztecAddress, amount: bigint): Promise<ExecutionPayload>
	/** An opening of a payment request to the account. */
	openRequest(): Promise<ExecutionPayload>
	/** A payment of the account's public `amount` into the request `code` names. */
	payRequest(code: RequestCode, amount: bigint): Promise<ExecutionPayload>
	/** Every request the account opened that its wallet has found, oldest first. */
	requests(): Promise<OpenedRequest[]>
}

/** A simulation's `BoundedVec` value as its rows, whether or not the wallet wraps it in `{ result }`. */
function rowsOf(r: unknown): unknown[] {
	const v = (r && typeof r === "object" && "result" in r ? (r as { result: unknown }).result : r) as
		| { storage?: unknown[]; len?: bigint | number }
		| unknown[]
	return Array.isArray(v) ? v : (v.storage ?? []).slice(0, Number(v.len ?? 0))
}

async function allPages<T>(page: (start: number) => Promise<T[]>, size: number): Promise<T[]> {
	const out: T[] = []
	for (let start = 0; ; start += size) {
		const rows = await page(start)
		out.push(...rows)
		if (rows.length < size) return out
	}
}

const pathArg = (p: LabelPath) => ({ index: p.index, depth: p.depth, siblings: [...p.siblings] })

type Methods = Record<
	string,
	(...args: unknown[]) => { simulate(o: unknown): Promise<unknown>; request(o: unknown): Promise<ExecutionPayload> }
>

/** `owner`'s view of `token` through `wallet`, which must hold `owner` and the token's instance. Every call it builds pays through the SponsoredFPC. */
export function tokenView(wallet: unknown, token: AztecAddress, owner: AztecAddress): TokenView {
	const methods = Contract.at(token, labelledTokenArtifact, wallet as never).methods as unknown as Methods
	const view = async (name: string, ...args: unknown[]) =>
		rowsOf(await (methods[name] as Methods[string])(...args).simulate({ from: owner }))
	const request = async (name: string, args: unknown[], capsules: Capsule[]) =>
		(methods[name] as Methods[string])(...args).request({
			fee: { paymentMethod: new SponsoredFeePaymentMethod(await sponsoredFpcAddress()) },
			capsules,
		})
	const call = (name: string, ...args: unknown[]) => request(name, args, [])
	/** A call that writes the token's protected outputs, so its transaction carries a fresh output seed. */
	const spend = (name: string, ...args: unknown[]) => request(name, args, [outputSeedCapsule(token)])
	const labelRows = (name: string) =>
		allPages(async (start) => {
			const rows = await view(name, owner, start)
			return rows.map((e) => {
				const [label, balance] = Object.values(e as object) as [bigint, bigint]
				return { label: BigInt(label), balance: BigInt(balance) }
			})
		}, LABELS_PER_PAGE)
	return {
		labels: () => labelRows("private_balances_by_label"),
		publicNotes: () => labelRows("public_note_balances_by_label"),
		publicBalance: async () => {
			const r = await (methods.balance_of_public as Methods[string])(owner).simulate({ from: owner })
			return BigInt((r && typeof r === "object" && "result" in r ? (r as { result: unknown }).result : r) as bigint)
		},
		values: (label) =>
			allPages(
				async (start) => (await view("private_notes_by_label", owner, new Fr(label), start)).map((v) => BigInt(v as bigint)),
				VALUES_PER_PAGE,
			),
		transfer: (to, amount, label, path) => spend("transfer_private", to, amount, new Fr(label), pathArg(path)),
		unshield: (amount, label, path) => spend("unshield", amount, new Fr(label), pathArg(path)),
		shield: (to, amount) => call("shield", to, amount),
		unshieldPublicNotes: (amount, label) => call("unshield_public_notes", amount, new Fr(label)),
		openRequest: () => call("open_request"),
		payRequest: (code, amount) => call("pay_request", new Fr(code.commitment), new Fr(code.key), new Fr(code.ephX), amount),
		requests: async () => {
			type Raw = Record<"commitment" | "key" | "label" | "eph_x", bigint>
			const meta = await eventMeta(labelledTokenArtifact, "RequestOpened")
			const found = await (wallet as Wallet).getPrivateEvents<Raw>(meta, { contractAddress: token, scopes: [owner] })
			return found.map(({ event, metadata }) => ({
				commitment: BigInt(event.commitment),
				key: BigInt(event.key),
				ephX: BigInt(event.eph_x),
				label: BigInt(event.label),
				txHash: metadata.txHash.toString(),
			}))
		},
	}
}
