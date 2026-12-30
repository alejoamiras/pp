// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import { afterEach, expect, test } from "vitest"
import { messageOf } from "../../data/errors"
import { createWorld } from "../../data/fixtures/world"
import { LABELS } from "../../data/fixtures/seed"
import { target } from "../../target"
import { connectAztec, memoryStore, noteRow, renderApp, signIn } from "../../test-utils/app"

afterEach(cleanup)

type Store = ReturnType<typeof memoryStore>
type App = ReturnType<typeof renderApp>

const USDC = 1_000_000n
const NOTE = 0x1001n
const B60 = { commitment: 0x2001n, label: LABELS.active, value: 60n * USDC }
const C40 = { commitment: 0x2002n, label: LABELS.shielded, value: 40n * USDC }

/** The buttons that move nothing: the page's navigation, the reads and the screen's way back. Every other one sends. */
const MOVES_NOTHING = new Set(["Balances", "Bridge", "Exits", "Details", "Refresh", "Copy address", "Disconnect", "Sign out"])
const READS = new Set([...MOVES_NOTHING, "Check again", "Open", "Back to balances", "Start again"])

/** The page store, with `extra` notes approved beside the seeded one. */
function storeWith(...extra: (typeof B60)[]): Store {
	const store = memoryStore()
	const world = createWorld({ chainId: target.l1ChainId, storage: store })
	world.update((s) => void s.notes.push(...extra.map((n) => ({ ...n, status: "approved" as const }))))
	return store
}

/** Owner signed in, Aztec connected, the separate sender selected, on Balances. */
async function open(store: Store, readOnly: boolean): Promise<App> {
	const app = renderApp({ store, ...(readOnly ? { build: { noExitCosigner: true } } : {}) })
	act(() => app.control.selectL1Account("owner"))
	await signIn(app.user)
	await connectAztec(app.user)
	act(() => app.control.selectL1Account("sender"))
	return app
}

const enabled = (b: HTMLElement) => !(b as HTMLButtonElement).disabled
const formSubmit = () => within(screen.getByTestId("bridge-form")).getByRole<HTMLButtonElement>("button", { name: "Bridge to Aztec" })

async function bridge(
	app: App,
	amount: string,
	entry = () => noteRow(NOTE).getByRole<HTMLButtonElement>("button", { name: "Bridge to Aztec" }),
) {
	await waitFor(() => expect(enabled(entry())).toBe(true))
	await app.user.click(entry())
	await app.user.type(screen.getByLabelText(/Amount to bridge/), amount)
	await waitFor(() => expect(enabled(formSubmit())).toBe(true))
	await app.user.click(formSubmit())
}

const mined = () =>
	waitFor(() => expect(["mined", "claimable"]).toContain(screen.getByTestId("bridge-screen").dataset.step), { timeout: 3_000 })

async function claimable(app: App) {
	await bridge(app, "70")
	await mined()
	act(() => app.control.advance(6))
	await screen.findByText("Next, you")
}

async function claimWith(app: App, fault: string, shows: string) {
	await claimable(app)
	app.control.failNext("claim", fault)
	await app.user.click(screen.getByRole("button", { name: "Claim on Aztec" }))
	await screen.findByText(shows)
}

/** Above a claim, the line that promises a wallet prompt. */
const CLAIM_PROMPT = "Your Aztec wallet will ask you to approve one transaction"

/** The one state whose journal leaves no bridge to open on reload: the note reads open again. */
const NOTHING_TO_OPEN = "a bridge that reverted on Ethereum"

/** What a page that sends leaves in the journal, by the state it stopped in. */
const STATES: readonly (readonly [string, () => Store, (app: App) => Promise<unknown>])[] = [
	[
		"a send its wallet never answered",
		memoryStore,
		async (app) => {
			app.control.hangNext("send")
			await bridge(app, "70")
			await screen.findByText("Your Ethereum wallet has the bridge")
		},
	],
	[
		"a send the chain lost",
		memoryStore,
		async (app) => {
			app.control.failNext("send", "LOST")
			await bridge(app, "70")
			await screen.findByText("We can't see your transaction yet")
		},
	],
	[
		"a bridge that reverted on Ethereum",
		memoryStore,
		async (app) => {
			app.control.failNext("send", "REVERTED")
			await bridge(app, "70")
			await screen.findByText(messageOf("REVERTED"))
		},
	],
	[
		"a bridge Aztec has not included yet",
		memoryStore,
		async (app) => {
			await bridge(app, "70")
			await mined()
		},
	],
	["a bridge ready to claim", memoryStore, claimable],
	["a claim Aztec has not included", memoryStore, (app) => claimWith(app, "DROPPED", "Aztec has not included the claim yet")],
	["a claim that reverted", memoryStore, (app) => claimWith(app, "REVERTED", "The claim reverted")],
	[
		"a bridge of several notes stopped partway",
		() => storeWith(B60, C40),
		async (app) => {
			app.control.failNext("send", "COPIED")
			await bridge(app, "200", () =>
				within(screen.getByTestId("bridge-main")).getByRole<HTMLButtonElement>("button", { name: "Bridge to Aztec" }),
			)
			await screen.findByTestId("batch-send-facts")
		},
	],
]

/** Each enabled button of the screen that moves something, and the claim's wallet prompt line, named with where. */
const sendsOpen = (where: string) => [
	...screen
		.getAllByRole("button")
		.filter((b) => enabled(b) && !READS.has(b.textContent ?? ""))
		.map((b) => `${where}: ${b.textContent}`),
	...(screen.queryByText(CLAIM_PROMPT) ? [`${where}: ${CLAIM_PROMPT}`] : []),
]

/** On the bridge screen: what it shows, then again after its Check again where it offers one. */
async function onScreen(app: App, where: string): Promise<string[]> {
	await screen.findByTestId("bridge-screen")
	const found = sendsOpen(where)
	const check = screen.queryByRole("button", { name: "Check again" })
	if (check && enabled(check)) {
		await app.user.click(check)
		await act(() => new Promise((r) => setTimeout(r, 50)))
		found.push(...sendsOpen(`${where}, after Check again`))
	}
	await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
	return found
}

/**
 * Every screen a kept journal reaches on the page: Balances, each listed bridge opened, and each Check again there or on
 * a note's row. `screens` counts the bridge screens it walked.
 */
async function walk(app: App): Promise<{ open: string[]; screens: number }> {
	await act(() => new Promise((r) => setTimeout(r, 50)))
	const open = sendsOpen("Balances")
	let screens = 0
	const records = screen.queryAllByTestId("bridge-record").length
	for (let i = 0; i < records; i++) {
		await app.user.click(within(screen.getAllByTestId("bridge-record")[i] as HTMLElement).getByRole("button", { name: "Open" }))
		open.push(...(await onScreen(app, `bridge ${i}`)))
		screens++
	}
	const checks = screen.queryAllByRole("button", { name: "Check again" }).length
	for (let i = 0; i < checks; i++) {
		await app.user.click(screen.getAllByRole("button", { name: "Check again" })[i] as HTMLElement)
		open.push(...(await onScreen(app, `a row's Check again ${i}`)))
		screens++
	}
	return { open, screens }
}

// Fails if a page that reads only leaves any button that sends open on a screen a kept journal reaches (a resend, a
// proof again, a claim, Send the rest, a retry, or one added later, which counts as a send until listed as a read), or
// promises a wallet prompt for a claim it refuses.
test.each(STATES)(
	"over %s, a page that reads only opens no send on any screen it reaches, and sends nothing",
	async (name, store, leave) => {
		const kept = store()
		const first = await open(kept, false)
		await leave(first)
		first.unmount()
		const app = await open(kept, true)
		const sent = app.control.state().sent
		const { open: left, screens } = await walk(app)
		expect(left).toEqual([])
		expect(screens).toBe(name === NOTHING_TO_OPEN ? 0 : 1)
		expect(app.control.state().sent).toEqual(sent)
	},
)
