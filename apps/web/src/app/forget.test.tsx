// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, render, waitFor } from "@testing-library/react"
import type { Hash, Hex } from "viem"
import { afterEach, expect, test, vi } from "vitest"
import { BridgeFailure } from "../data/errors"
import { createFixtureSource } from "../data/fixtures"
import { ACCOUNTS } from "../data/fixtures/seed"
import type { AztecReceipt, Sent } from "../data/ports"
import type { DataSource, SeedHold } from "../data/source"
import type { AztecAddress } from "../data/stack-types"
import { type App, AppProvider, type CollectFailure, useApp } from "./context"
import type { SendHooks } from "./useTx"

afterEach(cleanup)

const account = (byte: string) => `0x${byte.repeat(32)}` as AztecAddress
const [EXPIRING, HELD, LANDS, WAITS, EXITS] = [ACCOUNTS.aztec, account("2d"), account("3e"), account("4f"), account("5a")]
const hash = (byte: string): Hex => `0x${byte.repeat(32)}`
const [TX_EXPIRES, TX_HELD, TX_LANDS, TX_WAITS, TX_EXIT] = [hash("ab"), hash("ac"), hash("ad"), hash("ae"), hash("af")]
const L1_TX: Hash = `0x${"cd".repeat(32)}`
const L1_TX_2: Hash = `0x${"ce".repeat(32)}`
const SLOT = 72
const EXPIRES = 20_000n
const FINALIZED = 40

/** A send handed to the wallet whose wait for its block ended unanswered, with the deadline the node's pool gave, if any. */
const unanswered =
	(txHash: Hex, expiresAt?: bigint) =>
	async (on: SendHooks): Promise<Sent> => {
		on.handedOff()
		return { status: "unconfirmed", txHash, ...(expiresAt === undefined ? {} : { expiresAt }) }
	}

/** A send that read reverted in `block`. */
const reverted =
	(txHash: Hex, block: number) =>
	async (on: SendHooks): Promise<Sent> => {
		on.handedOff()
		on.sent()
		return { status: "reverted", txHash, block }
	}

/**
 * The page's context over the fixtures, with each send's receipt read as its hash says: the expiring one dropped past
 * its own deadline, the one that lands included, every other one pending.
 */
function mount(patch: (s: DataSource) => DataSource = (s) => s) {
	const { source: fixtures } = createFixtureSource(null)
	const receipt = async (txHash: Hex): Promise<AztecReceipt> =>
		txHash === TX_EXPIRES ? { status: "dropped" } : txHash === TX_LANDS ? { status: "success" } : { status: "pending" }
	const source = patch({
		...fixtures,
		clock: { ...fixtures.clock, aztecFinalized: async () => FINALIZED },
		receipts: {
			...fixtures.receipts,
			aztec: receipt,
			aztecRevertView: async (txHash) => ({
				receipt: await receipt(txHash),
				blockTime: null,
				checkpointed: EXPIRES + BigInt(SLOT) + 1n,
				slotSeconds: SLOT,
			}),
			forgetRequestStatuses: vi.fn(),
		},
	})
	const at: { app: App } = { app: null as unknown as App }
	function Probe() {
		at.app = useApp()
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
	return { at, source }
}

const SEND = { amount: 5n, changes: [] }

// The request statuses' own forget, and the late scans it ends, are tested in `request-status.test.ts`, under node:
// bb.js does not hash under jsdom.
test("Forget this device drops failed collects, left-out turns, notices and request statuses; held sends and withdrawals, revert waits and a collect in flight stay", async () => {
	const { at, source } = mount()
	await act(async () => {
		await at.app.collecting.run("failed", async () => ({ code: "REVERTED", txHash: L1_TX }))
	})
	let land: (f: CollectFailure) => void = () => {}
	act(() => void at.app.collecting.run("flying", () => new Promise<CollectFailure>((r) => (land = r))))
	act(() => at.app.leftOut.mark(["left"], at.app.leftOut.era()))
	await act(async () => {
		await at.app.tx.run("transferPrivate", EXPIRING, unanswered(TX_EXPIRES, EXPIRES), { ...SEND, recipient: HELD })
		await at.app.tx.run("transferPrivate", HELD, unanswered(TX_HELD), { ...SEND, recipient: EXPIRING })
		await at.app.tx.run("exitPrivate", EXITS, unanswered(TX_EXIT), SEND)
		await at.app.tx.run("unshield", LANDS, reverted(TX_LANDS, FINALIZED), SEND)
		// A payment, since the unshield's revert closes unshields for every account until it ends.
		await at.app.tx.run("payRequest", WAITS, reverted(TX_WAITS, 1_000_000), SEND)
	})
	await act(async () => {
		await at.app.tx.check()
	})
	// The revert at the finalized tip read included: it lands, and no dialog watches it, so it leaves a notice.
	await waitFor(() => expect(at.app.tx.notices.map((n) => n.txHash)).toEqual([TX_LANDS]))
	const kept = () => [
		at.app.tx.blocked("transferPrivate", HELD),
		at.app.tx.blocked("exitPrivate", EXITS),
		at.app.tx.blocked("payRequest", WAITS),
		at.app.collecting.has("flying"),
	]
	expect([at.app.collecting.failure("failed")?.txHash, at.app.leftOut.turn("left"), at.app.tx.expired.length]).toEqual([L1_TX, 0, 1])
	expect(kept()).toEqual(["TX_UNSETTLED", "TX_UNSETTLED", "WAIT_PAYMENT", true])

	const era = at.app.leftOut.era()
	await act(() => at.app.forget())
	expect([at.app.collecting.failure("failed"), at.app.leftOut.turn("left"), at.app.tx.notices, at.app.tx.expired]).toEqual([
		undefined,
		undefined,
		[],
		[],
	])
	expect(kept()).toEqual(["TX_UNSETTLED", "TX_UNSETTLED", "WAIT_PAYMENT", true])
	expect(source.receipts.forgetRequestStatuses).toHaveBeenCalledOnce()

	// A collect, and a Collect all's marks, that end after the Forget keep nothing; the collect frees its key.
	await act(async () => land({ code: "UNCERTAIN", txHash: L1_TX_2 }))
	act(() => at.app.leftOut.mark(["left"], era))
	expect([at.app.collecting.failure("flying"), at.app.collecting.has("flying"), at.app.leftOut.turn("left")]).toEqual([
		undefined,
		false,
		undefined,
	])
})

/** A seed hold as the stack's: each `forget` ends the attempts taken before it. */
function seedHold(): SeedHold {
	let forgets = 0
	return {
		forget: () => void forgets++,
		attempt: () => {
			const at = forgets
			return () => at === forgets
		},
	}
}

test("Forget this device ends every sealed send's, withdrawal's and ragequit's attempt before it awaits anything", async () => {
	const { at, source } = mount((s) => ({ ...s, sendSeed: seedHold(), exitSeed: seedHold(), ragequitSeed: seedHold() }))
	const live = [source.sendSeed?.attempt(), source.exitSeed?.attempt(), source.ragequitSeed?.attempt()]
	let seen: (boolean | undefined)[] = []
	await act(async () => {
		const forgetting = at.app.forget()
		seen = live.map((l) => l?.())
		await forgetting
	})
	expect(seen).toEqual([false, false, false])
})

const DISCONNECT_FAILED = new Error("the wallet did not answer the disconnect")
const DELETION_FAILED = new BridgeFailure("PAGE_LOAD_FAILED")

test.each([
	{
		failing: "the disconnect",
		error: DISCONNECT_FAILED,
		patch: (s: DataSource): DataSource => ({
			...s,
			wallet: async () => ({ ...(await s.wallet()), disconnect: async () => Promise.reject(DISCONNECT_FAILED) }),
			sessions: { ...s.sessions, forget: vi.fn(s.sessions.forget) },
		}),
	},
	{
		failing: "the deletion of the bridge records",
		error: DELETION_FAILED,
		patch: (s: DataSource): DataSource => ({
			...s,
			sessions: { ...s.sessions, forget: vi.fn(async () => Promise.reject(DELETION_FAILED)) },
		}),
	},
])(
	"Forget this device deletes the records and drops the tab's memory even when $failing fails, and says it failed",
	async ({ error, patch }) => {
		const { at, source } = mount(patch)
		await act(() => at.app.connect.start())
		await act(async () => {
			await at.app.collecting.run("failed", async () => ({ code: "REVERTED", txHash: L1_TX }))
		})
		act(() => at.app.leftOut.mark(["left"], at.app.leftOut.era()))
		await act(async () => {
			await expect(at.app.forget()).rejects.toBe(error)
		})
		expect(source.sessions.forget).toHaveBeenCalledOnce()
		expect([at.app.collecting.failure("failed"), at.app.leftOut.turn("left")]).toEqual([undefined, undefined])
		expect(source.receipts.forgetRequestStatuses).toHaveBeenCalledOnce()
	},
)
