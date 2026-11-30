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

/** Every read the Send dialog plans from, under the keys the label rows read, so neither reads twice. */
export function useSendFunds(account: AztecAddress): SendFunds {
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
	const reading = { ready: false, status: "Reading your labels…", paused, failed: false } as const
	if (!balances.data) return reading
	const funds = listed.map((balance, i) => fundsOf({ balance, view: views[i] ?? null, notes: notes[i] ?? { isError: false } }))
	if (funds.some((f) => f === null)) return reading
	const ready = funds as LabelFunds<LeftOut>[]
	return { ready: true, funds: ready, short: ready.some((f, i) => "cap" in f && f.cap < (listed[i]?.balance ?? 0n)) }
}
