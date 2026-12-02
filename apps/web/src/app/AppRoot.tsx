import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { useState } from "react"
import { batchStage } from "../data/model"
import type { DataSource } from "../data/source"
import { accountName } from "../data/wallet/types"
import { nextFrame } from "../data/timer"
import { BridgeScreen } from "../features/bridge/BridgeScreen"
import { DetailsButton } from "../features/details/Details"
import { ExitsScreen } from "../features/exits/ExitsScreen"
import { Home } from "../features/balances/Home"
import { ConnectionPill, shortHex, Tabs } from "../ui"
import { AppProvider, useApp, type View } from "./context"
import { RECOVERY_PLAIN } from "./copy"
import { useLive } from "./live"

interface Props {
	source: DataSource
	/** Resolves after the next paint; tests pass one that resolves at once. */
	frame?(): Promise<void>
	/** Milliseconds between background re-reads, or `false` for none. */
	poll?: number | false
}

const SECTIONS: { key: View; label: string }[] = [
	{ key: "home", label: "Balances" },
	{ key: "exits", label: "Exits" },
	{ key: "bridge", label: "Bridge" },
]

function Header() {
	const { live, connection, aztecAccount: aztec } = useApp()
	const { account } = useLive(live)
	return (
		<header className="flex flex-wrap items-center justify-between gap-3">
			<div>
				<h1 className="text-2xl font-bold tracking-[-0.02em]">Label bridge</h1>
				<p className="text-ink-3">Move labelled funds between the pool on Ethereum and Aztec.</p>
			</div>
			<div className="flex flex-wrap items-center gap-1.5">
				{account ? <ConnectionPill name="Ethereum" value={shortHex(account)} title={account} /> : null}
				{aztec && connection ? (
					<ConnectionPill
						name="Aztec"
						wallet={connection.walletName}
						alias={accountName(connection, aztec)}
						value={shortHex(aztec)}
						title={aztec}
					/>
				) : null}
				<DetailsButton />
			</div>
		</header>
	)
}

function Shell() {
	const { view, go, bridge } = useApp()
	// The bridge view exists only while a bridge is open, and a claimed one only until the user leaves it;
	// otherwise Balances is what shows.
	const finished = bridge.machine.step === "claimed" || batchStage(bridge.machine) === "claimed"
	const open = bridge.subject !== null && (view === "bridge" || !finished)
	const shown = view === "bridge" && !open ? "home" : view
	return (
		<main className="mx-auto flex max-w-6xl flex-col gap-4 px-4 py-6 sm:py-8">
			<Header />
			<div className="flex">
				<Tabs tabs={open ? SECTIONS : SECTIONS.filter((s) => s.key !== "bridge")} current={shown} onSelect={go} label="Sections" />
			</div>
			{shown === "bridge" ? <BridgeScreen /> : shown === "exits" ? <ExitsScreen /> : <Home />}
			<p className="max-w-prose text-meta text-ink-3">{RECOVERY_PLAIN}</p>
		</main>
	)
}

export function AppRoot({ source, frame = nextFrame, poll = 6_000 }: Props) {
	const [client] = useState(
		() => new QueryClient({ defaultOptions: { queries: { retry: 1, refetchInterval: poll, refetchOnWindowFocus: true } } }),
	)
	return (
		<QueryClientProvider client={client}>
			<AppProvider source={source} frame={frame}>
				<Shell />
			</AppProvider>
		</QueryClientProvider>
	)
}
