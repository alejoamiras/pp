import { useApp } from "../../app/context"
import { useAllowList, useBalances, useLabelChecks, useLabelsNotes } from "../../app/queries"
import { spendCap } from "../../data/chunks"
import { messageOf } from "../../data/errors"
import { type LabelView, listFailureView } from "../../data/labels"
import type { LabelBalance } from "../../data/ports"
import type { LabelFunds } from "../../data/send-plan"
import type { AztecAddress } from "../../data/stack-types"
import { labelStateOf } from "../balances/label-state"

/** Why a label cannot pay now, in its row's words, and the balance that leaves out. */
export interface LeftOut {
	text: string
	balance: bigint
}

/**
 * What each label can pay now, once every label's state and, for those that can send, notes are read.
 * `short`: some label holds more than its 8 largest notes, which is all one send takes from it.
 */
export type SendFunds =
	| { ready: false; status: string; paused: boolean; failed: boolean }
	| { ready: true; funds: LabelFunds<LeftOut>[]; short: boolean }

interface LabelRead {
	balance: LabelBalance
	view: LabelView | null
	notes: { data?: readonly bigint[] | undefined; isError: boolean }
}

/** One label's funds, or `null` while what decides them is still being read. A cap never exceeds the balance, which can lag the notes. */
export function fundsOf({ balance, view, notes }: LabelRead): LabelFunds<LeftOut> | null {
	const { label, origin } = balance
	const out = (text: string) => ({ label, origin, reason: { text, balance: balance.balance } })
	if (view === null) return null
	if (!view.can.send) return out(view.text)
	if (notes.isError) return out("Notes unreadable")
	if (!notes.data) return null
	const cap = spendCap([...notes.data])
	// The balance can count notes the wallet's notes read does not list yet.
	if (cap === 0n) return out("No spendable notes read")
	return { label, origin, cap: cap < balance.balance ? cap : balance.balance }
}

const UNREADABLE = listFailureView("LIST_UNAVAILABLE")

interface Answered {
	dataUpdatedAt: number
	errorUpdatedAt: number
	isPlaceholderData: boolean
}

/** When a query last answered, with data or a failure; 0 while it shows another query's answer as a placeholder. */
export const answeredAt = (q: Answered): number => (q.isPlaceholderData ? 0 : Math.max(q.dataUpdatedAt, q.errorUpdatedAt))

/**
 * Every read the Send dialog plans from, under the keys the label rows read, so neither reads twice.
 * With `since`, funds are ready only once each read they rest on answered at or after it: the balances,
 * the allow-list record, each listed label's check and each payable label's notes. A read that cannot
 * run (offline) or still runs keeps them reading.
 */
export function useSendFunds(account: AztecAddress, since: number | null = null): SendFunds {
	const { source, aztec, refusal } = useApp()
	const refused = refusal("balances") ?? refusal("notes")
	const balances = useBalances(aztec, account, refused === null)
	const listed = refused === null && !balances.isError ? (balances.data ?? []) : []
	const allow = useAllowList(source, true)
	const checks = useLabelChecks(source, allow.data, listed)
	const views = listed.map((b, i) =>
		allow.isError ? UNREADABLE : labelStateOf(checks[i] ?? { error: null, isError: false }, b.origin).view,
	)
	const notes = useLabelsNotes(
		aztec,
		account,
		listed.map((b) => b.label),
		views.map((v) => v?.can.send === true),
	)
	if (refused !== null) return { ready: false, status: messageOf(refused), paused: false, failed: true }
	if (balances.isError) return { ready: false, status: "We could not read your private balances.", paused: false, failed: true }
	const paused = [balances, allow, ...checks, ...notes].some((q) => q.isPaused)
	const used = [balances, allow, ...(allow.isError ? [] : checks), ...notes.filter((_, i) => views[i]?.can.send === true)]
	const fresh = since === null || used.every((q) => answeredAt(q) >= since)
	const reading = { ready: false, status: fresh ? "Reading your labels…" : "Reading your labels again…", paused, failed: false } as const
	if (!balances.data || !fresh) return reading
	const funds = listed.map((balance, i) => fundsOf({ balance, view: views[i] ?? null, notes: notes[i] ?? { isError: false } }))
	if (funds.some((f) => f === null)) return reading
	const ready = funds as LabelFunds<LeftOut>[]
	return { ready: true, funds: ready, short: ready.some((f, i) => "cap" in f && f.cap < (listed[i]?.balance ?? 0n)) }
}
