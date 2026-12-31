import type { QueryClient } from "@tanstack/react-query"
import { type Answered, type AnswersAt, rereadFrom, useAnsweredSince } from "../../app/answers"
import { useApp, usePageMessage } from "../../app/context"
import { balancesKey, labelNotesKey, useAllowList, useBalances, useBalancesCut, useLabelChecks, useLabelsNotes } from "../../app/queries"
import { spendCap } from "../../data/chunks"
import { AllowListError } from "../../data/errors"
import { type LabelView, labelOpen, listFailureView } from "../../data/labels"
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
 * `short`: some label holds more than its 8 largest notes, which is all one send takes from it. `cut`: the account
 * holds labels past those read, and none of them pays.
 */
export type SendFunds =
	| { ready: false; status: string; paused: boolean; failed: boolean }
	| { ready: true; funds: LabelFunds<LeftOut>[]; short: boolean; cut: boolean }

/** What the funds pay through: a label pays only where its row's button for the same spend is open (`labelOpen`). */
export type FundsFor = Parameters<typeof labelOpen>[0]

interface LabelRead {
	balance: LabelBalance
	view: LabelView | null
	notes: { data?: readonly bigint[] | undefined; isError: boolean }
}

/** One label's funds, or `null` while what decides them is still being read. */
export function fundsOf({ balance, view, notes }: LabelRead, action: FundsFor = "transferPrivate"): LabelFunds<LeftOut> | null {
	const { label } = balance
	const out = (text: string) => ({ label, reason: { text, balance: balance.balance } })
	if (view === null) return null
	if (!labelOpen(action, view)) return out(view.text)
	if (notes.isError) return out("Notes unreadable")
	if (!notes.data) return null
	// The balance can count notes the wallet's notes read does not list yet.
	if (spendCap(notes.data) === 0n) return out("No spendable notes read")
	return { label, notes: [...notes.data], balance: balance.balance }
}

const UNREADABLE = listFailureView("LIST_UNAVAILABLE")

const answered = (a: Answered | undefined): boolean => a !== undefined && (a.data || a.error)

/**
 * Reads again what a remainder plans from, the account's Aztec reads, for `useSendFunds`'s `at`. Never the allow list:
 * its reads keep the page's poll, as for the first send, so none of them follows when a step ended.
 */
export const rereadForRest = (client: QueryClient, account: AztecAddress): AnswersAt => rereadFrom(client, [["aztec", account]])

/**
 * Every read a spend across labels plans from (Send, or `action`'s), under the keys the label rows read, so neither reads twice.
 * With `at` (`rereadForRest`), funds are ready only once the balances answered with data since, and each payable
 * label's notes answered. A read that cannot run (offline) or still runs keeps them reading.
 */
export function useSendFunds(account: AztecAddress, at: AnswersAt | null = null, action: FundsFor = "transferPrivate"): SendFunds {
	const { source, aztec, refusal } = useApp()
	const say = usePageMessage()
	const refused = refusal("balances") ?? refusal("notes")
	const balances = useBalances(aztec, account, refused === null)
	const cut = useBalancesCut(aztec, account, refused === null)
	const listed = refused === null && !balances.isError ? (balances.data ?? []) : []
	const allow = useAllowList(source, true)
	const checks = useLabelChecks(
		source,
		allow.data,
		listed.map((b) => b.label),
	)
	const [balancesSince] = useAnsweredSince(at, [balancesKey(account)])
	const notesSince = useAnsweredSince(
		at,
		listed.map((b) => labelNotesKey(account, b.label)),
	)
	const unreadable = allow.error instanceof AllowListError ? listFailureView(allow.error.code) : UNREADABLE
	const views = listed.map((_, i) => (allow.isError ? unreadable : labelStateOf(checks[i] ?? { error: null, isError: false }).view))
	const payable = views.map((v) => v !== null && labelOpen(action, v))
	const notes = useLabelsNotes(
		aztec,
		account,
		listed.map((b) => b.label),
		payable,
	)
	if (refused !== null) return { ready: false, status: say(refused), paused: false, failed: true }
	if (balances.isError) return { ready: false, status: "We could not read your private balances.", paused: false, failed: true }
	const paused = [balances, allow, ...checks, ...notes].some((q) => q.isPaused)
	const fresh = at === null || (balancesSince?.data === true && notesSince.every((n, i) => !payable[i] || answered(n)))
	const reading = { ready: false, status: fresh ? "Reading your labels…" : "Reading your labels again…", paused, failed: false } as const
	if (!balances.data || !fresh) return reading
	const funds = listed.map((balance, i) => fundsOf({ balance, view: views[i] ?? null, notes: notes[i] ?? { isError: false } }, action))
	if (funds.some((f) => f === null)) return reading
	const ready = funds as LabelFunds<LeftOut>[]
	return { ready: true, funds: ready, short: ready.some((f) => "notes" in f && spendCap(f.notes) < f.balance), cut }
}
