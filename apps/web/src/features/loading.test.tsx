// @vitest-environment jsdom
import { onlineManager } from "@tanstack/react-query"
import { act, cleanup, screen, within } from "@testing-library/react"
import { afterEach, expect, test } from "vitest"
import { clickSignIn, connectAztec, renderApp, signIn } from "../test-utils/app"
import { OFFLINE } from "../ui"

afterEach(() => {
	cleanup()
	onlineManager.setOnline(true)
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
