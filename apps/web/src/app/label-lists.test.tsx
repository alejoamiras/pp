// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, describe, expect, test } from "vitest"
import type { PagesRead } from "../data/paging"
import type { AztecPort, LabelBalances } from "../data/ports"
import type { AztecAddress } from "../data/stack-types"
import { answeredSince, rereadFrom } from "./answers"
import { balancesKey, refreshAll, useBalances, useShowMore } from "./queries"

afterEach(cleanup)

const A = "0x0a" as AztecAddress
const B = "0x0b" as AztecAddress
const row = (label: bigint) => ({ label, balance: 1n })
/** A list cut after its first batch: label 1,025 only in a read of two batches. */
const cut = (batches: number): LabelBalances =>
	batches >= 2 ? { rows: [row(1n), row(1025n)], complete: true } : { rows: [row(1n)], complete: false }
const never = () => new Promise<never>(() => {})

/** A port whose private labels `answer` gives, recording each read as `[account, batches]`. */
function port(answer: (owner: AztecAddress, batches: number) => Promise<LabelBalances>) {
	const calls: [AztecAddress, number][] = []
	const balancesByLabel = (owner: AztecAddress, read?: PagesRead) => {
		calls.push([owner, read?.batches ?? 1])
		return answer(owner, read?.batches ?? 1)
	}
	return { calls, aztec: { balancesByLabel } as unknown as AztecPort }
}

/** The panel's list and Show more for `account`, beside a dialog's list pinned to A. */
function renderLists(aztec: AztecPort) {
	const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } })
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
	const view = renderHook(
		({ account }) => ({
			rows: useBalances(aztec, account, true),
			more: useShowMore(aztec, "balances", account),
			pinned: useBalances(aztec, A, true),
		}),
		{ wrapper, initialProps: { account: A } },
	)
	return { client, ...view }
}

const ask = async (more: () => void) => act(() => more())
const reread = async (client: QueryClient) => act(() => void refreshAll(client))

describe("a list's reads", () => {
	test("once a list has rows, a page that never answers does not hold the next read: a refresh lands its rows", async () => {
		let hang = false
		let rows = [row(1n)]
		const { aztec, calls } = port(async () => (hang ? never() : { rows, complete: true }))
		const { client, result } = renderLists(aztec)
		await waitFor(() => expect(result.current.rows.data).toEqual([row(1n)]))
		hang = true
		await reread(client)
		await waitFor(() => expect(calls).toHaveLength(2))
		;[hang, rows] = [false, [row(1n), row(2n)]]
		await reread(client)
		await waitFor(() => expect(result.current.rows.data).toEqual([row(1n), row(2n)]))
	})

	test("nor another account's: the account picked next lands its rows", async () => {
		let hang = false
		const { aztec } = port(async (owner) => (owner === A && hang ? never() : { rows: [row(owner === A ? 1n : 9n)], complete: true }))
		const { client, result, rerender } = renderLists(aztec)
		await waitFor(() => expect(result.current.rows.data).toEqual([row(1n)]))
		hang = true
		await reread(client)
		rerender({ account: B })
		await waitFor(() => expect(result.current.rows.data).toEqual([row(9n)]))
	})

	test("a refresh during Show more carries it; a failed one leaves the list read at the batches shown", async () => {
		let further = 0
		const { aztec, calls } = port(async (_, batches) => {
			if (batches < 2) return cut(batches)
			further++
			if (further === 1) return never()
			throw new Error("no answer")
		})
		const { client, result } = renderLists(aztec)
		await waitFor(() => expect(result.current.rows.data).toEqual(cut(1).rows))
		await ask(result.current.more.more)
		expect(result.current.more.phase).toBe("asked")
		await waitFor(() => expect(further).toBe(1))
		await reread(client)
		await waitFor(() => expect(result.current.more.phase).toBe("failed"))
		await waitFor(() => expect(calls.map(([, b]) => b)).toEqual([1, 2, 2, 1]))
		await reread(client)
		await waitFor(() => expect(calls.map(([, b]) => b)).toEqual([1, 2, 2, 1, 1]))
		expect([result.current.rows.isError, result.current.rows.data]).toEqual([false, cut(1).rows])
	})

	test("a re-read asked during Show more on a list already marked to read again counts only a read started after it", async () => {
		const out: PromiseWithResolvers<void>[] = []
		let holding = false
		const { aztec, calls } = port(async (_, batches) => {
			if (holding) {
				const held = Promise.withResolvers<void>()
				out.push(held)
				await held.promise
			}
			return cut(batches)
		})
		const { client, result } = renderLists(aztec)
		await waitFor(() => expect(result.current.rows.data).toEqual(cut(1).rows))
		holding = true
		await reread(client)
		await ask(result.current.more.more)
		await waitFor(() => expect(out).toHaveLength(2))
		const at = rereadFrom(client, [balancesKey(A)])
		await waitFor(() => expect(out).toHaveLength(3))
		expect(calls.slice(-2).map(([, b]) => b)).toEqual([2, 2])
		// The cancelled Show more ends late: it lands nothing and leaves the ask to the pass that carries it.
		await act(async () => out[1]?.resolve())
		expect(answeredSince(client.getQueryCache(), at, balancesKey(A)).data).toBe(false)
		expect([result.current.rows.data, result.current.more.phase]).toEqual([cut(1).rows, "asked"])
		const later = rereadFrom(client, [balancesKey(A)])
		await waitFor(() => expect(out).toHaveLength(4))
		expect(calls.at(-1)).toEqual([A, 2])
		await act(async () => out[3]?.resolve())
		await waitFor(() => expect(answeredSince(client.getQueryCache(), later, balancesKey(A)).data).toBe(true))
		expect([result.current.rows.data, result.current.more.phase]).toEqual([cut(2).rows, undefined])
	})

	test("a Show more cancelled with no read after it offers the button again, and the next read carries it", async () => {
		const { aztec, calls } = port(async (_, batches) => (batches >= 2 && calls.length === 2 ? never() : cut(batches)))
		const { client, result } = renderLists(aztec)
		await waitFor(() => expect(result.current.rows.data).toEqual(cut(1).rows))
		await ask(result.current.more.more)
		expect(result.current.more.phase).toBe("asked")
		await act(() => client.cancelQueries({ queryKey: balancesKey(A) }))
		await waitFor(() => expect(result.current.more.phase).toBeUndefined())
		await reread(client)
		await waitFor(() => expect(result.current.rows.data).toEqual(cut(2).rows))
		expect(calls.map(([, b]) => b)).toEqual([1, 2, 2])
	})

	test("an account's batches stay with its list: one pinned to A keeps label 1,025 after B is picked", async () => {
		const { aztec, calls } = port(async (_, batches) => cut(batches))
		const { client, result, rerender } = renderLists(aztec)
		await waitFor(() => expect(result.current.rows.data).toEqual(cut(1).rows))
		await ask(result.current.more.more)
		await waitFor(() => expect(result.current.pinned.data).toEqual(cut(2).rows))
		rerender({ account: B })
		await waitFor(() => expect(calls.at(-1)).toEqual([B, 1]))
		await reread(client)
		await waitFor(() => expect(calls.filter(([o]) => o === A).at(-1)).toEqual([A, 2]))
		expect(result.current.pinned.data).toEqual(cut(2).rows)
	})
})
