/**
 * The token's checked spends for a stack build. A spend proves its label is on the allow list, so the
 * label's path comes from the latest record right before the send is built, and a label the list does
 * not hold, or a list too old to spend against, sends nothing. Each spend then goes out like every
 * other Aztec send, through `sendThroughWallet`. The check, the payloads and the send stay apart, so a
 * caller can put a checked call into a payload of its own. A shield spends no label, so it reads no path.
 */
import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { Contract } from "@aztec-labs/aztec.js/contracts"
import { SponsoredFeePaymentMethod } from "@aztec-labs/aztec.js/fee"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { ExecutionPayload } from "@aztec-labs/aztec.js/tx"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { labelledTokenArtifact } from "@pp/bridge-core/artifacts"
import { registeredBy } from "../capabilities"
import { assertSpendable, SPONSORED_CALLS_PER_TX } from "../chunks"
import { AllowListError, BridgeFailure, codeOf } from "../errors"
import { NO_LIST_CODES, noListCode, spendFresh } from "../list-post"
import { isAztecPoint } from "../parse"
import type { AllowListPort, AllowListView, AztecPort, AztecSendHooks, Sent } from "../ports"
import { checkedBatch } from "../send-plan"
import type { AztecAddress, LabelPath, Origin } from "../stack-types"
import { type AztecDeps, boundTo, sendThroughWallet, sponsoredBatch } from "./aztec"
import { listsKey } from "./snapshot-protocol"

export interface TokenSendDeps {
	aztec: AztecDeps
	allowList: Pick<AllowListPort, "current" | "check">
	/** Pays every spend: the fee payer is public, and an account paying its own would link it to the spend. */
	sponsoredFpc: AztecAddress
	/** A label's note values as the connected wallet reports them when called. */
	notes: AztecPort["notesByLabel"]
	/** The account's public balance as the connected wallet reports it when called. */
	publicBalance: AztecPort["publicBalance"]
}

const sdk = (a: AztecAddress) => SdkAddress.fromStringUnsafe(a)

/**
 * `label`'s path under `origin` in the latest list.
 * @throws as `checkedPaths`
 */
export async function checkedPath(allowList: TokenSendDeps["allowList"], label: bigint, origin: Origin): Promise<LabelPath> {
	const [path] = await checkedPaths(allowList, [{ label, origin }])
	return path as LabelPath
}

/**
 * Each label's path, in order, all from one record, so the spends of one transaction prove against one
 * list.
 * @throws `LABEL_ABSENT` when the list does not hold one of them, `LIST_STALE` when the list is too old to
 *   spend against or the record carries none, and the allow list's own `LIST_*` failures when it could not
 *   be checked or its record could not be read
 */
export async function checkedPaths(
	allowList: TokenSendDeps["allowList"],
	labels: readonly { label: bigint; origin: Origin }[],
): Promise<LabelPath[]> {
	let view = await recordNow(allowList)
	// A check can wait behind others, a download and a tree build, while new roots land and chain time
	// passes. What it says stands only once the record read after it still commits to the lists it was
	// checked against, roots and lengths: a path then also needs that record young enough, and a refusal
	// is final. A list that keeps moving past that many checks is too new to spend against yet.
	for (let checks = 0; checks < MAX_CHECKS; checks++) {
		const verdicts = await verdictsIn(allowList, view, labels)
		const after = await recordNow(allowList)
		const refusal = verdicts.flatMap((v) => ("refuse" in v ? [v.refuse] : []))[0]
		// A heartbeat re-posts the same lists with a newer time: an age refusal then holds no longer.
		const renewed = refusal === "LIST_STALE" && spendFresh(after)
		if (listsKey(after.record) === listsKey(view.record) && !renewed) {
			if (refusal) throw new BridgeFailure(refusal)
			if (!spendFresh(after)) throw new BridgeFailure("LIST_STALE")
			return verdicts.map((v) => (v as { path: LabelPath }).path)
		}
		view = after
	}
	throw new BridgeFailure("LIST_STALE")
}

const MAX_CHECKS = 3

/** The record now. A read that fails leaves nothing decided before any handoff: the list is unreadable. */
const recordNow = (allowList: TokenSendDeps["allowList"]): Promise<AllowListView> =>
	allowList.current().catch((err: unknown) => {
		throw codeOf(err) ? err : new AllowListError("LIST_UNAVAILABLE")
	})

type Verdict = { path: LabelPath } | { refuse: "LABEL_ABSENT" | "LIST_STALE" }

/** One label at a time, as the allow list queues its checks anyway, so a refusal, which refuses them all, ends the round. */
async function verdictsIn(
	allowList: TokenSendDeps["allowList"],
	view: AllowListView,
	labels: readonly { label: bigint; origin: Origin }[],
): Promise<Verdict[]> {
	const verdicts: Verdict[] = []
	for (const { label, origin } of labels) {
		const verdict = await verdictIn(allowList, view, label, origin)
		verdicts.push(verdict)
		if ("refuse" in verdict) break
	}
	return verdicts
}

async function verdictIn(allowList: TokenSendDeps["allowList"], view: AllowListView, label: bigint, origin: Origin): Promise<Verdict> {
	// A record with no list, before the first post or while it is being reset, is a list too old to spend against.
	if (noListCode(view.record)) return { refuse: "LIST_STALE" }
	const check = await allowList.check(view, label, origin).catch((err: unknown) => {
		// The check met a record with no list on its own (its 404 fallback read one): the same refusal.
		if (err instanceof AllowListError && NO_LIST_CODES.has(err.code)) return null
		throw err
	})
	if (check === null || check.state === "STALE_ROOT") return { refuse: "LIST_STALE" }
	return check.state === "ABSENT" ? { refuse: "LABEL_ABSENT" } : { path: check.path }
}

/** A label path as the token's methods take it. */
export const pathArg = (p: LabelPath) => ({ index: p.index, depth: p.depth, siblings: [...p.siblings] })

/**
 * The token's sends as payloads paid by the SponsoredFPC; the label spends carry a path `checkedPath`
 * read. Building one asks nothing of `wallet`; it only carries the contract handle. `transferUnpaid` is
 * one part of a `sponsoredBatch`, which adds the payment once.
 */
export function spendPayloads(d: Pick<TokenSendDeps, "sponsoredFpc"> & { token: AztecAddress }) {
	const fee = { paymentMethod: new SponsoredFeePaymentMethod(sdk(d.sponsoredFpc)) }
	const token = (wallet: Wallet) => Contract.at(sdk(d.token), labelledTokenArtifact, wallet)
	const transfer = (wallet: Wallet, a: { to: AztecAddress; amount: bigint; label: bigint }, path: LabelPath) =>
		token(wallet).methods.transfer_private(sdk(a.to), a.amount, new Fr(a.label), pathArg(path))
	return {
		transferPrivate: (
			wallet: Wallet,
			a: { to: AztecAddress; amount: bigint; label: bigint },
			path: LabelPath,
		): Promise<ExecutionPayload> => transfer(wallet, a, path).request({ fee }),
		transferUnpaid: (
			wallet: Wallet,
			a: { to: AztecAddress; amount: bigint; label: bigint },
			path: LabelPath,
		): Promise<ExecutionPayload> => transfer(wallet, a, path).request(),
		unshield: (wallet: Wallet, a: { amount: bigint; label: bigint }, path: LabelPath): Promise<ExecutionPayload> =>
			token(wallet).methods.unshield(a.amount, new Fr(a.label), pathArg(path)).request({ fee }),
		shield: (wallet: Wallet, amount: bigint): Promise<ExecutionPayload> => token(wallet).methods.shield(amount).request({ fee }),
	}
}

type TokenSend = "transferPrivate" | "unshield" | "shield"

/** The token refuses a recipient off the curve only inside the wallet's simulation, past the handoff. */
function assertRecipient(to: AztecAddress): void {
	if (!isAztecPoint(to)) throw new BridgeFailure("RECIPIENT_INVALID")
}

export function stackTokenSends(d: TokenSendDeps): Pick<AztecPort, TokenSend | "transferBatch"> {
	const payloads = spendPayloads({ token: d.aztec.deployment.token, sponsoredFpc: d.sponsoredFpc })
	const send = async (
		action: TokenSend,
		from: AztecAddress,
		on: AztecSendHooks,
		build: (wallet: Wallet) => Promise<ExecutionPayload>,
	): Promise<Sent> => {
		const payload = await build(boundTo(d.aztec, on.epoch).wallet)
		return sendThroughWallet(d.aztec, {
			epoch: on.epoch,
			from,
			payload,
			contracts: registeredBy(action),
			handoff: () => on.handoff(),
			sent: () => on.sent?.(),
		})
	}
	const spend = async (
		action: TokenSend,
		from: AztecAddress,
		at: { label: bigint; origin: Origin; amount: bigint },
		on: AztecSendHooks,
		build: (wallet: Wallet, path: LabelPath) => Promise<ExecutionPayload>,
	): Promise<Sent> => {
		const path = await checkedPath(d.allowList, at.label, at.origin)
		// Read after the check's wait, so notes spent meanwhile (from another tab) refuse here, not in the
		// wallet, where a failed simulation cannot be told from a send that went out.
		assertSpendable(await d.notes(from, at.label), at.amount)
		return send(action, from, on, (wallet) => build(wallet, path))
	}
	return {
		transferPrivate: async (from, a, on) => {
			assertRecipient(a.to)
			return spend("transferPrivate", from, a, on, (wallet, path) => payloads.transferPrivate(wallet, a, path))
		},
		transferBatch: async (from, { to, sends }, on) => {
			const rows = checkedBatch(sends, SPONSORED_CALLS_PER_TX)
			assertRecipient(to)
			const paths = await checkedPaths(d.allowList, rows)
			// As `spend`: read after the checks' wait, so notes spent meanwhile refuse before the handoff.
			for (const s of rows) assertSpendable(await d.notes(from, s.label), s.amount)
			return send("transferPrivate", from, on, async (wallet) =>
				sponsoredBatch(
					d.sponsoredFpc,
					await Promise.all(
						rows.map((s, i) =>
							payloads.transferUnpaid(wallet, { to, amount: s.amount, label: s.label }, paths[i] as LabelPath),
						),
					),
				),
			)
		},
		unshield: (from, a, on) => spend("unshield", from, a, on, (wallet, path) => payloads.unshield(wallet, a, path)),
		shield: async (from, amount, on) => {
			// A balance spent since the dialog opened fails the wallet's simulation past the handoff, which holds the account.
			if ((await d.publicBalance(from)) < amount) throw new BridgeFailure("OVER_PUBLIC_BALANCE")
			return send("shield", from, on, (wallet) => payloads.shield(wallet, amount))
		},
	}
}
