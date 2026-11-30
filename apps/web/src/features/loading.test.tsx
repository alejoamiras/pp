// @vitest-environment jsdom
import { act, cleanup, screen, within } from "@testing-library/react"
import { afterEach, expect, test } from "vitest"
import { clickSignIn, connectAztec, renderApp } from "../test-utils/app"

afterEach(cleanup)

const OPEN = {
	"connect-panel": (app: ReturnType<typeof renderApp>) => connectAztec(app.user),
	"pool-panel": (app: ReturnType<typeof renderApp>) => clickSignIn(app.user),
	"exits-screen": (app: ReturnType<typeof renderApp>) => app.user.click(screen.getByRole("button", { name: "Exits" })),
}

test.each([
	{ read: "balancesByLabel", region: "connect-panel", status: "Reading your private balances…" },
	{ read: "notes", region: "pool-panel", status: "Reading your pool notes…" },
	{ read: "tickets", region: "exits-screen", status: "Reading your exits…" },
] as const)(
	"a list whose first read ($read) is still out says so and holds one placeholder row, busy",
	async ({ read, region, status }) => {
		const app = renderApp()
		act(() => app.control.hangNext(read))
		await OPEN[region](app)
		const loading = await within(await screen.findByTestId(region)).findByTestId("loading")
		expect(loading.getAttribute("aria-busy")).toBe("true")
		expect(within(loading).getByRole("status").textContent).toBe(status)
		expect(within(loading).getAllByTestId("skeleton-row")).toHaveLength(1)
	},
)
