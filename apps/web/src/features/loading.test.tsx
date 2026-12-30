// @vitest-environment jsdom
import { onlineManager } from "@tanstack/react-query"
import { act, cleanup, screen, within } from "@testing-library/react"
import { afterEach, expect, test } from "vitest"
import { clickSignIn, connectAztec, renderApp, signIn } from "../test-utils/app"
import { OFFLINE } from "../ui"
import { BridgeFailure } from "../data/errors"
import { DEPLOYMENT_READ_MISMATCH, WALLET_READ_FAILED } from "./balances/reasons"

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

test("a read the deployment refuses says the page does not match the bridge, offers no retry, and is not read again on its own", async () => {
	const reads = { balances: 0, publicBalance: 0 }
	const refused = (read: keyof typeof reads) => () => {
		reads[read] += 1
		return Promise.reject(new BridgeFailure("DEPLOYMENT_MISMATCH"))
	}
	const app = renderApp({
		poll: 1_000,
		patch: (s) => ({
			...s,
			aztec: { ...s.aztec, balancesByLabel: refused("balances"), publicBalance: refused("publicBalance") },
		}),
	})
	await connectAztec(app.user)
	const callout = (await screen.findByText(DEPLOYMENT_READ_MISMATCH, undefined, { timeout: 5_000 })).closest("[role=alert]")
	expect(callout?.textContent).toMatch(/could not read your private balances/)
	expect(within(callout as HTMLElement).queryByRole("button", { name: "Try again" })).toBeNull()
	const shield = within(screen.getByTestId("public-row")).getByRole("button", { name: "Shield" })
	const why = document.getElementById(shield.getAttribute("aria-describedby") ?? "")?.textContent
	expect(why).toContain(DEPLOYMENT_READ_MISMATCH)
	expect(why).not.toMatch(/reads again by itself/)
	const seen = { ...reads }
	await new Promise((r) => setTimeout(r, 3_500))
	expect(reads).toEqual(seen)
}, 15_000)
