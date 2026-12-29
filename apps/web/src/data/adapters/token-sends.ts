/**
 * The token's checked spends for a stack build. A spend proves its label is on the allow list, so the label's path
 * comes, right before the send is built, from the lists the page's background load holds while the latest record
 * still proves against their root; otherwise the spend waits for that load's next turn, never asking for one. A
 * label the list does not hold, or a record with no list, sends nothing. Each spend then goes out like every
 * other Aztec send, through `sendThroughWallet`. The check, the payloads and the send stay apart, so a
 * caller can put a checked call into a payload of its own. A shield spends no label, and an unshield of public notes
 * spends none the list admits, so neither reads a path.
 */
import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { Contract } from "@aztec-labs/aztec.js/contracts"
import { SponsoredFeePaymentMethod } from "@aztec-labs/aztec.js/fee"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { ExecutionPayload } from "@aztec-labs/aztec.js/tx"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { labelledTokenArtifact, outputSeedCapsule, withOneOutputSeed } from "@pp/bridge-core/artifacts"
import { provesAgainst } from "@pp/label-paths"
import { registeredBy } from "../capabilities"
import { assertOneTx, assertSpendable, inPairs, MAX_EXIT_LABELS_PER_TX, MAX_LABELS_PER_TX, sendsAsPair } from "../chunks"
import { type AllowListCode, AllowListError, BridgeFailure, codeOf, NothingSent } from "../errors"
import { NO_LIST_CODES, noListCode } from "../list-post"
import { isAztecPoint } from "../parse"
import type { AllowListPort, AllowListView, AztecPort, AztecSendHooks, Sent } from "../ports"
import { checkedBatch, type LabelSend } from "../send-plan"
import type { AztecAddress, LabelPath } from "../stack-types"
import { type AztecDeps, boundTo, sendThroughWallet, sponsoredBatch } from "./aztec"
import { assertIntakeOpen } from "./intake"
import { listsKey } from "./snapshot-protocol"

export interface TokenSendDeps {
	aztec: AztecDeps
	allowList: Pick<AllowListPort, "current" | "check" | "loaded" | "nextLoad">
	/** Pays every spend: the fee payer is public, and an account paying its own would link it to the spend. */
	sponsoredFpc: AztecAddress
	/** A label's note values as the connected wallet reports them when called. */
	notes: AztecPort["notesByLabel"]
	/** A label's public note values as the connected wallet reports them when called. */
	publicNotes: AztecPort["publicNoteValues"]
	/** The account's public balance as the connected wallet reports it when called. */
	publicBalance: AztecPort["publicBalance"]
	/** The registry whose birth intake a shield announces to. */
	registry: AztecAddress
}

const sdk = (a: AztecAddress) => SdkAddress.fromStringUnsafe(a)

/**
 * `label`'s path to the latest record's root.
 * @throws as `checkedPaths`
 */
export async function checkedPath(allowList: TokenSendDeps["allowList"], label: bigint, on: ListWait = {}): Promise<LabelPath> {
	const [path] = await checkedPaths(allowList, [label], on)
	return path as LabelPath
}

/**
 * Each label's path, in order, all from one record, so the spends of one transaction prove against one
 * list.
 * @throws as `checkedLists`
 */
export async function checkedPaths(
	allowList: TokenSendDeps["allowList"],
	labels: readonly bigint[],
	on: ListWait = {},
): Promise<LabelPath[]> {
	return (await checkedLists(allowList, labels, on)).paths
}

/** How a spend that waits for the page's next allow-list load says so, and what ends that wait. */
type ListWait = Pick<AztecSendHooks, "signal" | "waiting">

/**
 * Each label's path, in order, and the root they prove against, all of the lists loaded: their own record's root,
 * never a later one's. They stand once the record read after the checks still proves against that root: unmoved, or
 * keeping it as the prior after a post that only added. A refusal stands only on those same lists, roots and lengths,
 * since an addition may have admitted the label. Until the lists loaded prove against the record, the spend waits for
 * the next load, saying so through `on`, and goes on with what it loaded.
 * @throws `LABEL_ABSENT` when the list does not hold one of them, `LIST_STALE` when the record carries no list, the
 *   failure of the load waited for when the lists loaded still do not prove after it, `LIST_CANCELLED` once
 *   `on.signal` aborts, and the allow list's own `LIST_*` failures when it could not be checked or its record read
 */
async function checkedLists(
	allowList: TokenSendDeps["allowList"],
	labels: readonly bigint[],
	on: ListWait,
): Promise<{ paths: LabelPath[]; root: bigint }> {
	let failed: AllowListCode | null = null
	for (;;) {
		const checked = await checkedOnce(allowList, labels)
		// Other lists loaded since: the failure waited for is not why these do not prove.
		if (checked === "again") {
			failed = null
			continue
		}
		if (!("wait" in checked)) return checked
		// Lists that still do not prove after a load that failed: that failure is why.
		if (failed !== null) throw new AllowListError(failed)
		on.waiting?.(true)
		const failure = await allowList.nextLoad(checked.wait, on.signal)
		on.waiting?.(false)
		// A load that met a record with no list fails nothing: the next round reads that record and refuses as stale.
		failed = failure !== null && !NO_LIST_CODES.has(failure) ? failure : null
	}
}

type Round = { paths: LabelPath[]; root: bigint } | { wait: number } | "again"

/**
 * One round of `checkedLists`: its answer; `wait` for the first load to end after that many, the loads ended when it
 * read the lists; or `again` when a load replaced the lists meanwhile, so every path comes from one loaded list.
 */
async function checkedOnce(allowList: TokenSendDeps["allowList"], labels: readonly bigint[]): Promise<Round> {
	const now = await recordNow(allowList)
	// A record with no list, before the first post or after a reset, has nothing to spend against.
	if (noListCode(now.record)) throw new BridgeFailure("LIST_STALE")
	const { view: loaded, loads } = await allowList.loaded()
	if (loaded === null || !provesAgainst(now.record, loaded.record.root)) return { wait: loads }
	const verdicts = await verdictsIn(allowList, loaded, labels)
	// Each load that takes new lists records them anew, so the same view means the same lists for every label.
	if (verdicts.some((v) => "again" in v) || (await allowList.loaded()).view !== loaded) return "again"
	const after = await recordNow(allowList)
	const refusal = verdicts.flatMap((v) => ("refuse" in v ? [v.refuse] : []))[0]
	if (refusal && listsKey(after.record) === listsKey(loaded.record)) throw new BridgeFailure(refusal)
	if (!refusal && provesAgainst(after.record, loaded.record.root)) {
		return { paths: verdicts.map((v) => (v as { path: LabelPath }).path), root: loaded.record.root }
	}
	return { wait: loads }
}

/** The record now. A read that fails leaves nothing decided before any handoff: the list is unreadable. */
const recordNow = (allowList: TokenSendDeps["allowList"]): Promise<AllowListView> =>
	allowList.current().catch((err: unknown) => {
		throw codeOf(err) ? err : new AllowListError("LIST_UNAVAILABLE")
	})

type Verdict = { path: LabelPath } | { refuse: "LABEL_ABSENT" | "LIST_STALE" } | { again: true }

/** One label at a time, as the allow list queues its checks anyway, so a refusal, which refuses them all, ends the round, as does a load that replaced the lists. */
async function verdictsIn(allowList: TokenSendDeps["allowList"], view: AllowListView, labels: readonly bigint[]): Promise<Verdict[]> {
	const verdicts: Verdict[] = []
	for (const label of labels) {
		const verdict = await verdictIn(allowList, view, label)
		verdicts.push(verdict)
		if (!("path" in verdict)) break
	}
	return verdicts
}

async function verdictIn(allowList: TokenSendDeps["allowList"], view: AllowListView, label: bigint): Promise<Verdict> {
	const check = await allowList.check(view, label).catch((err: unknown) => {
		// A load replaced the lists after `view` was read from them: the next round reads what it loaded.
		if (err instanceof AllowListError && err.code === "LIST_LOADING") return "again" as const
		throw err
	})
	if (check === "again") return { again: true }
	if (check.state === "STALE_ROOT") return { refuse: "LIST_STALE" }
	return check.state === "ABSENT" ? { refuse: "LABEL_ABSENT" } : { path: check.path }
}

/** A checked spend's hooks: its send also reads the record again right before the handoff. */
type CheckedHooks = AztecSendHooks & { unmoved(): Promise<void> }

/**
 * A checked spend of `labels`, tried once more inside the same send when the allow list moved under the
 * first try before anything went out: the record read again before the handoff commits to other lists,
 * or the wallet's execution failed the label check in a shape measured on its kind. Each try checks its
 * paths and builds afresh. A second move is the user's to try again. Once the first try reached the
 * wallet, a failure of the second before its own handoff sent nothing either, and is thrown as
 * `NothingSent`; otherwise it is thrown as it was.
 */
export async function checkedSend(
	allowList: TokenSendDeps["allowList"],
	labels: readonly bigint[],
	on: AztecSendHooks,
	send: (paths: LabelPath[], on: CheckedHooks) => Promise<Sent>,
): Promise<Sent> {
	const attempt = async (hooks: AztecSendHooks) => {
		const { paths, root } = await checkedLists(allowList, labels, hooks)
		return send(paths, { ...hooks, unmoved: () => unmovedSince(allowList, root) })
	}
	let reached: boolean
	try {
		return await attempt(on)
	} catch (err) {
		if (codeOf(err instanceof NothingSent ? err.failure : err) !== "LIST_MOVED") throw err
		reached = err instanceof NothingSent
	}
	let handed = false
	try {
		return await attempt({
			...on,
			handoff() {
				on.handoff()
				handed = true
			},
		})
	} catch (err) {
		throw reached && !handed && !(err instanceof NothingSent) ? new NothingSent(err) : err
	}
}

/**
 * Refuses with `LIST_MOVED` once the record no longer proves against `root`: a post retired it, or two posts
 * landed since the check. A read that fails leaves that to the wallet's check.
 */
async function unmovedSince(allowList: TokenSendDeps["allowList"], root: bigint): Promise<void> {
	const now = await allowList.current().catch(() => null)
	if (now !== null && !provesAgainst(now.record, root)) throw new BridgeFailure("LIST_MOVED")
}

/** A label path as the token's methods take it. */
export const pathArg = (p: LabelPath) => ({ index: p.index, depth: p.depth, siblings: [...p.siblings] })

/** One part of a pair entry (`LabelPart`): `a` of its label on `path`. */
export const labelPart = (a: { amount: bigint; label: bigint }, path: LabelPath) => ({
	amount: a.amount,
	label: new Fr(a.label),
	path: pathArg(path),
})

/**
 * The token's sends as payloads paid by the SponsoredFPC; the label spends carry a path `checkedPath`
 * read, and each spend's payload one fresh output seed for the token. Building one asks nothing of `wallet`; it
 * only carries the contract handle.
 */
export function spendPayloads(d: Pick<TokenSendDeps, "sponsoredFpc"> & { token: AztecAddress }) {
	const fee = { paymentMethod: new SponsoredFeePaymentMethod(sdk(d.sponsoredFpc)) }
	const spent = () => ({ fee, capsules: [outputSeedCapsule(sdk(d.token))] })
	const token = (wallet: Wallet) => Contract.at(sdk(d.token), labelledTokenArtifact, wallet)
	return {
		transferPrivate: (
			wallet: Wallet,
			a: { to: AztecAddress; amount: bigint; label: bigint },
			path: LabelPath,
		): Promise<ExecutionPayload> =>
			token(wallet).methods.transfer_private(sdk(a.to), a.amount, new Fr(a.label), pathArg(path)).request(spent()),
		/** Part `i` pays from slot `i` on `paths[i]`; the slots past the parts carry a zero amount, which the token skips. */
		transferLabels: (
			wallet: Wallet,
			to: AztecAddress,
			parts: readonly { amount: bigint; label: bigint }[],
			paths: readonly LabelPath[],
		): Promise<ExecutionPayload> => {
			const unused = { index: 0, depth: 0, siblings: (paths[0]?.siblings ?? []).map(() => 0n) }
			const slot = <T>(of: (i: number) => T | undefined, empty: T) =>
				Array.from({ length: MAX_LABELS_PER_TX }, (_, i) => of(i) ?? empty)
			const amounts = slot((i) => parts[i]?.amount, 0n)
			const labels = slot((i) => (parts[i] ? new Fr(parts[i].label) : undefined), Fr.ZERO)
			const args = slot((i) => (paths[i] ? pathArg(paths[i]) : undefined), unused)
			return token(wallet).methods.transfer_private_labels(sdk(to), amounts, labels, args).request(spent())
		},
		/** Both parts in one `transfer_private_pair`, part `i` on `paths[i]`. */
		transferPair: (
			wallet: Wallet,
			to: AztecAddress,
			parts: readonly { amount: bigint; label: bigint }[],
			paths: readonly LabelPath[],
		): Promise<ExecutionPayload> =>
			token(wallet)
				.methods.transfer_private_pair(
					sdk(to),
					parts.map((a, i) => labelPart(a, paths[i] as LabelPath)),
				)
				.request(spent()),
		unshield: (wallet: Wallet, a: { amount: bigint; label: bigint }, path: LabelPath): Promise<ExecutionPayload> =>
			token(wallet).methods.unshield(a.amount, new Fr(a.label), pathArg(path)).request(spent()),
		/**
		 * Part `i` on `paths[i]`, behind one sponsored payment, in the calls `inPairs` groups: two parts to an
		 * `unshield_pair`, any other to `unshield`. Each call credits its parts' total; the calls share one seed.
		 */
		unshieldLabels: async (
			wallet: Wallet,
			parts: readonly { amount: bigint; label: bigint }[],
			paths: readonly LabelPath[],
		): Promise<ExecutionPayload> => {
			const { methods } = token(wallet)
			const calls: ExecutionPayload[] = []
			for (const [one, two] of inPairs(parts.map((a, i) => labelPart(a, paths[i] as LabelPath))))
				calls.push(await (two ? methods.unshield_pair([one, two]) : methods.unshield(one.amount, one.label, one.path)).request())
			return withOneOutputSeed(await sponsoredBatch(d.sponsoredFpc, calls), sdk(d.token))
		},
		shield: (wallet: Wallet, a: { to: AztecAddress; amount: bigint }): Promise<ExecutionPayload> =>
			token(wallet).methods.shield(sdk(a.to), a.amount).request({ fee }),
		/** Writes no protected output, so it carries no seed. */
		unshieldPublicNotes: (wallet: Wallet, a: { amount: bigint; label: bigint }): Promise<ExecutionPayload> =>
			token(wallet).methods.unshield_public_notes(a.amount, new Fr(a.label)).request({ fee }),
	}
}

type TokenSend = "transferPrivate" | "transferLabels" | "transferPair" | "unshield" | "shield" | "unshieldPublicNotes"

/**
 * Each part's label notes, read after the checks' wait, so notes spent or arrived meanwhile (from another tab)
 * refuse here rather than in the wallet, where a failed simulation cannot be told from a send that went out.
 */
async function partsNow(d: Pick<TokenSendDeps, "notes">, from: AztecAddress, rows: readonly LabelSend[]) {
	const parts: { notes: bigint[]; amount: bigint }[] = []
	for (const s of rows) parts.push({ notes: await d.notes(from, s.label), amount: s.amount })
	return parts
}

/** The token refuses a recipient off the curve only inside the wallet's simulation, past the handoff. */
function assertRecipient(to: AztecAddress): void {
	if (!isAztecPoint(to)) throw new BridgeFailure("RECIPIENT_INVALID")
}

export function stackTokenSends(
	d: TokenSendDeps,
): Pick<AztecPort, "transferPrivate" | "transferBatch" | "unshield" | "unshieldBatch" | "shield" | "unshieldPublicNotes"> {
	const payloads = spendPayloads({ token: d.aztec.deployment.token, sponsoredFpc: d.sponsoredFpc })
	const send = async (
		action: TokenSend,
		from: AztecAddress,
		on: AztecSendHooks & { unmoved?(): Promise<void> },
		build: (wallet: Wallet) => Promise<ExecutionPayload>,
	): Promise<Sent> => {
		const payload = await build(boundTo(d.aztec, on.epoch).wallet)
		return sendThroughWallet(d.aztec, {
			epoch: on.epoch,
			from,
			payload,
			contracts: registeredBy(action),
			...(on.unmoved ? { unmoved: on.unmoved } : {}),
			handoff: () => on.handoff(),
			sent: () => on.sent?.(),
		})
	}
	const spend = async (
		action: TokenSend,
		from: AztecAddress,
		at: { label: bigint; amount: bigint },
		on: AztecSendHooks,
		build: (wallet: Wallet, path: LabelPath) => Promise<ExecutionPayload>,
	): Promise<Sent> =>
		checkedSend(d.allowList, [at.label], on, async ([path], hooks) => {
			// Read after the check's wait, so notes spent meanwhile (from another tab) refuse here, not in the
			// wallet, where a failed simulation cannot be told from a send that went out.
			assertSpendable(await d.notes(from, at.label), at.amount)
			return send(action, from, hooks, (wallet) => build(wallet, path as LabelPath))
		})
	return {
		transferPrivate: async (from, a, on) => {
			assertRecipient(a.to)
			return spend("transferPrivate", from, a, on, (wallet, path) => payloads.transferPrivate(wallet, a, path))
		},
		transferBatch: async (from, { to, sends }, on) => {
			const rows = checkedBatch(sends)
			assertRecipient(to)
			const labels = rows.map((s) => s.label)
			return checkedSend(d.allowList, labels, on, async (paths, hooks) => {
				const parts = await partsNow(d, from, rows)
				assertOneTx(parts)
				if (sendsAsPair(parts.map((p) => p.notes)))
					return send("transferPair", from, hooks, (wallet) => payloads.transferPair(wallet, to, rows, paths))
				return send("transferLabels", from, hooks, (wallet) => payloads.transferLabels(wallet, to, rows, paths))
			})
		},
		unshield: (from, a, on) => spend("unshield", from, a, on, (wallet, path) => payloads.unshield(wallet, a, path)),
		unshieldBatch: async (from, { sends }, on) => {
			const rows = checkedBatch(sends, MAX_EXIT_LABELS_PER_TX)
			return checkedSend(
				d.allowList,
				rows.map((s) => s.label),
				on,
				async (paths, hooks) => {
					for (const p of await partsNow(d, from, rows)) assertSpendable(p.notes, p.amount)
					return send("unshield", from, hooks, (wallet) => payloads.unshieldLabels(wallet, rows, paths))
				},
			)
		},
		shield: async (from, { to, amount }, on) => {
			assertRecipient(to)
			// A balance spent since the dialog opened fails the wallet's simulation past the handoff, which holds the account.
			if ((await d.publicBalance(from)) < amount) throw new BridgeFailure("OVER_PUBLIC_BALANCE")
			await assertIntakeOpen(d.aztec.node, d.registry)
			return send("shield", from, on, (wallet) => payloads.shield(wallet, { to, amount }))
		},
		unshieldPublicNotes: async (from, a, on) => {
			// The token refuses a zero amount, and notes that cannot cover it, only in the wallet's simulation, past the handoff.
			if (a.amount <= 0n) throw new BridgeFailure("AMOUNT_INVALID")
			assertSpendable(await d.publicNotes(from, a.label), a.amount)
			return send("unshieldPublicNotes", from, on, (wallet) => payloads.unshieldPublicNotes(wallet, a))
		},
	}
}
