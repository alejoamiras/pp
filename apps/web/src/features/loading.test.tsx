// @vitest-environment jsdom
import { focusManager, onlineManager } from "@tanstack/react-query"
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import { afterEach, expect, test } from "vitest"
import { clickSignIn, connectAztec, renderApp, signIn } from "../test-utils/app"
import { OFFLINE } from "../ui"
import { BridgeFailure, messageOf } from "../data/errors"
import { WALLET_READ_FAILED } from "./balances/reasons"

afterEach(() => {
	cleanup()
	onlineManager.setOnline(true)
	focusManager.setFocused(undefined)
})

const OPEN = {
	"connect-panel": (app: ReturnType<typeof renderApp>) => connectAztec(app.user),
	"pool-panel": (app: ReturnType<typeof renderApp>) => clickSignIn(app.user),
	"exits-screen": (app: ReturnType<typeof renderApp>) => app.user.click(screen.getByRole("button", { name: "Exits" })),
}

test.each([
	{ read: "balancesByLabel", region: "connect-panel", status: "Reading your private balances…" },
	{ read: "notes", region: "pool-panel", status: "Reading your pool notes…" },
	{ read: "tickets", region: "exits-screen", status: "Reading your exits…" },
] as const)("a list whose first read ($read) is still out says so and holds one placeholder row", async ({ read, region, status }) => {
	const app = renderApp()
	act(() => app.control.hangNext(read))
	await OPEN[region](app)
	const loading = await within(await screen.findByTestId(region)).findByTestId("loading")
	expect(within(loading).getByRole("status").textContent).toBe(status)
	expect(within(loading).getAllByTestId("skeleton-row")).toHaveLength(1)
})

test("a first read paused offline says so instead of reading", async () => {
	const app = renderApp()
	act(() => onlineManager.setOnline(false))
	await OPEN["exits-screen"](app)
	const loading = await within(screen.getByTestId("exits-screen")).findByTestId("loading")
	expect([loading.dataset.paused, within(loading).getByRole("status").textContent]).toEqual(["true", OFFLINE])
})

test("once each list's read settles its placeholder is gone, and a read armed to fail shows its error", async () => {
	const app = renderApp()
	// The page retries a failed read once, so the fault is armed for both attempts.
	act(() => {
		app.control.failNext("balancesByLabel", "RPC_FAILED")
		app.control.failNext("balancesByLabel", "RPC_FAILED")
	})
	await connectAztec(app.user)
	await screen.findByText("We could not read your private balances", undefined, { timeout: 5_000 })
	await signIn(app.user)
	await screen.findAllByTestId("note-row")
	expect(screen.queryByTestId("loading")).toBeNull()
	await app.user.click(screen.getByRole("button", { name: "Exits" }))
	await screen.findByText("No exits yet")
	expect(screen.queryByTestId("loading")).toBeNull()
})

test("a wallet that refuses every read, as a locked one answers 4900, says to open and unlock it, and the page's next read shows the balances once it answers", async () => {
	let locked = true
	const refuse = () => Promise.reject(Object.assign(new Error("The wallet is locked."), { code: 4900 }))
	const app = renderApp({
		poll: 2_000,
		patch: (s) => ({
			...s,
			aztec: {
				...s.aztec,
				balancesByLabel: (owner) => (locked ? refuse() : s.aztec.balancesByLabel(owner)),
				publicBalance: (owner) => (locked ? refuse() : s.aztec.publicBalance(owner)),
			},
		}),
	})
	await connectAztec(app.user)
	await screen.findByText(WALLET_READ_FAILED, undefined, { timeout: 5_000 })
	const shield = within(screen.getByTestId("public-row")).getByRole("button", { name: "Shield" })
	expect(document.getElementById(shield.getAttribute("aria-describedby") ?? "")?.textContent).toMatch(/could not be read.*unlocked/)
	locked = false
	await screen.findAllByTestId("label-row", undefined, { timeout: 5_000 })
}, 15_000)

// Fails if a read the wallet's discovery pin failed sends the user to unlock the wallet, which mends nothing, instead of
// saying what happened and how to recover, or if the page reads it again on its own: a retry, a poll, focus or a
// reconnect.
test("a read the wallet's discovery pin failed says so in the pin's words and is not read again on its own", async () => {
	const reads: Record<string, number> = {}
	const pinned = (read: string) => () => {
		reads[read] = (reads[read] ?? 0) + 1
		return Promise.reject(new BridgeFailure("SYNCED_BEFORE_PIN"))
	}
	const app = renderApp({
		poll: 200,
		patch: (s) => ({
			...s,
			aztec: {
				...s.aztec,
				...Object.fromEntries(
					["balancesByLabel", "publicBalance", "publicNotesByLabel", "requestCodes"].map((r) => [r, pinned(r)]),
				),
			},
		}),
	})
	await connectAztec(app.user)
	const words = messageOf("SYNCED_BEFORE_PIN")
	const callout = (await screen.findByText("We could not read your private balances", undefined, { timeout: 5_000 })).closest(
		"[role=alert]",
	)
	expect(callout?.textContent).toContain(words)
	const shield = within(screen.getByTestId("public-row")).getByRole("button", { name: "Shield" })
	expect(document.getElementById(shield.getAttribute("aria-describedby") ?? "")?.textContent).toBe(words)
	for (const title of ["We could not read your public notes", "We could not read your requests"]) {
		const other = (await screen.findByText(title, undefined, { timeout: 5_000 })).closest("[role=alert]")
		expect(other?.textContent, title).toContain(words)
	}
	await waitFor(() =>
		expect(Object.keys(reads).sort()).toEqual(["balancesByLabel", "publicBalance", "publicNotesByLabel", "requestCodes"]),
	)
	expect(screen.queryByText(WALLET_READ_FAILED)).toBeNull()
	act(() => {
		focusManager.setFocused(false)
		focusManager.setFocused(true)
		onlineManager.setOnline(false)
		onlineManager.setOnline(true)
	})
	// Past the client's one retry, at a second, and several polls.
	await new Promise((resolve) => setTimeout(resolve, 1_500))
	expect(reads).toEqual({ balancesByLabel: 1, publicBalance: 1, publicNotesByLabel: 1, requestCodes: 1 })
}, 15_000)

// Fails if a pin failure on a later read leaves an earlier read's amounts on screen, with the actions they open.
test("a pin failure on a later read hides what an earlier read showed: the total, the labels' actions, the public balance", async () => {
	let broken = false
	const app = renderApp({
		patch: (s) => ({
			...s,
			aztec: {
				...s.aztec,
				balancesByLabel: (owner) => (broken ? Promise.reject(new BridgeFailure("PIN_DIFFERS")) : s.aztec.balancesByLabel(owner)),
				publicBalance: (owner) => (broken ? Promise.reject(new BridgeFailure("PIN_DIFFERS")) : s.aztec.publicBalance(owner)),
			},
		}),
	})
	await connectAztec(app.user)
	await screen.findByText(/ private$/, undefined, { timeout: 5_000 })
	const row = screen.getByTestId("public-row")
	expect([within(row).queryByText(/\d/), screen.queryByTestId("labels-actions")]).not.toContain(null)
	broken = true
	await app.user.click(screen.getByRole("button", { name: "Refresh" }))
	await screen.findByText("We could not read your private balances", undefined, { timeout: 5_000 })
	const shield = within(row).getByRole("button", { name: "Shield" })
	await waitFor(() =>
		expect(document.getElementById(shield.getAttribute("aria-describedby") ?? "")?.textContent).toBe(messageOf("PIN_DIFFERS")),
	)
	const left = [screen.queryByText(/ private$/), within(row).queryByText(/\d/), screen.queryByTestId("labels-actions")]
	expect(left).toEqual([null, null, null])
}, 15_000)
