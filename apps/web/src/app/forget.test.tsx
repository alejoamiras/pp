// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, render } from "@testing-library/react"
import type { Hash, Hex } from "viem"
import { afterEach, expect, test, vi } from "vitest"
import { createFixtureSource } from "../data/fixtures"
import { ACCOUNTS } from "../data/fixtures/seed"
import type { Sent } from "../data/ports"
import type { AztecAddress } from "../data/stack-types"
import { type App, AppProvider, type CollectFailure, useApp } from "./context"
import type { SendHooks } from "./useTx"

afterEach(cleanup)

const FROM = ACCOUNTS.aztec
const OTHER = `0x${"2d".repeat(32)}` as AztecAddress
const TX_HASH: Hex = `0x${"ab".repeat(32)}`
const L1_TX: Hash = `0x${"cd".repeat(32)}`
const L1_TX_2: Hash = `0x${"ce".repeat(32)}`
const SLOT = 72
const EXPIRES = 20_000n

/** A send handed to the wallet whose wait for its block ended unanswered, with its deadline from the node's pool. */
const unanswered = async (on: SendHooks): Promise<Sent> => {
	on.handedOff()
	return { status: "unconfirmed", txHash: TX_HASH, expiresAt: EXPIRES }
}

// The request statuses' own forget, and the late scans it ends, are tested in `request-status.test.ts`, under node:
// bb.js does not hash under jsdom.
test("Forget this device drops failed collects, left-out turns, notices and request statuses, and keeps a collect in flight locked", async () => {
	const { source: fixtures } = createFixtureSource(null)
	const source = {
		...fixtures,
		receipts: {
			...fixtures.receipts,
			// A held send the node no longer knows, past its own deadline: a Refresh ends it as expired.
			aztec: async () => ({ status: "dropped" as const }),
			aztecRevertView: async () => ({
				receipt: { status: "dropped" as const },
				blockTime: null,
				checkpointed: EXPIRES + BigInt(SLOT) + 1n,
				slotSeconds: SLOT,
			}),
			forgetRequestStatuses: vi.fn(),
		},
	}
	let app = null as unknown as App
	function Probe() {
		app = useApp()
		return null
	}
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	render(
		<QueryClientProvider client={client}>
			<AppProvider source={source} frame={async () => {}}>
				<Probe />
			</AppProvider>
		</QueryClientProvider>,
	)

	await act(async () => {
		await app.collecting.run("failed", async () => ({ code: "REVERTED", txHash: L1_TX }))
	})
	let land: (f: CollectFailure) => void = () => {}
	act(() => void app.collecting.run("flying", () => new Promise<CollectFailure>((r) => (land = r))))
	act(() => app.leftOut.mark(["left"], app.leftOut.era()))
	await act(async () => {
		await app.tx.run("transferPrivate", FROM, unanswered, { amount: 5n, changes: [], recipient: OTHER })
	})
	await act(async () => {
		await app.tx.check()
	})
	expect([app.collecting.failure("failed")?.txHash, app.leftOut.turn("left"), app.tx.expired.length]).toEqual([L1_TX, 0, 1])

	const era = app.leftOut.era()
	await act(() => app.forget())
	expect([app.collecting.failure("failed"), app.leftOut.turn("left"), app.tx.expired, app.collecting.has("flying")]).toEqual([
		undefined,
		undefined,
		[],
		true,
	])
	expect(source.receipts.forgetRequestStatuses).toHaveBeenCalledOnce()

	// A collect, and a Collect all's marks, that end after the Forget keep nothing; the collect frees its key.
	await act(async () => land({ code: "UNCERTAIN", txHash: L1_TX_2 }))
	act(() => app.leftOut.mark(["left"], era))
	expect([app.collecting.failure("flying"), app.collecting.has("flying"), app.leftOut.turn("left")]).toEqual([
		undefined,
		false,
		undefined,
	])
})
