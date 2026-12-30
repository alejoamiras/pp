import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { useState } from "react"
import { offersCollect, readsOnly } from "../data/capabilities"
import { messageOf } from "../data/errors"
import type { DataSource } from "../data/source"
import { accountName } from "../data/wallet/types"
import { nextFrame, POLL_MS } from "../data/timer"
import { BridgeScreen } from "../features/bridge/BridgeScreen"
import { DetailsButton } from "../features/details/Details"
import { ExitsScreen } from "../features/exits/ExitsScreen"
import { Home } from "../features/balances/Home"
import { ConnectionPill, ModalFoot, shortHex, Tabs } from "../ui"
import { AppProvider, useApp, type View } from "./context"
import { recoveryPlain } from "./copy"
import { useLive } from "./live"
import { StillWaiting } from "./StillWaiting"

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
	const { live, connection, aztecAccount: aztec, source } = useApp()
	const { account } = useLive(live)
	return (
		<header className="flex flex-wrap items-center justify-between gap-3">
			<div>
				<h1 className="text-2xl font-bold tracking-[-0.02em]">Label bridge</h1>
				<p className="text-ink-3" data-testid="page-purpose">
					{readsOnly(source.deployment)
						? messageOf("READ_ONLY")
						: offersCollect(source.deployment)
							? "Move labelled funds between the pool on Ethereum and Aztec."
							: "Move labelled funds from the pool on Ethereum to Aztec."}
				</p>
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
	const { view, go, bridge, source } = useApp()
	// The bridge view exists only while a bridge is open (`go` closes a claimed one as the user leaves it);
	// otherwise Balances is what shows.
	const open = bridge.subject !== null
	const shown = view === "bridge" && !open ? "home" : view
	return (
		<main className="mx-auto flex max-w-6xl flex-col gap-4 px-4 py-6 sm:py-8">
			<Header />
			{/* Under an open dialog's overlay; the dialog shows its own at its foot. */}
			<StillWaiting className="sticky top-2 z-40 rounded-card border border-rim bg-surface px-3.5 py-2" />
			<div className="flex">
				<Tabs tabs={open ? SECTIONS : SECTIONS.filter((s) => s.key !== "bridge")} current={shown} onSelect={go} label="Sections" />
			</div>
			{shown === "bridge" ? <BridgeScreen /> : shown === "exits" ? <ExitsScreen /> : <Home />}
			<p className="max-w-prose text-meta text-ink-3">{recoveryPlain(source.deployment)}</p>
		</main>
	)
}

export function AppRoot({ source, frame = nextFrame, poll = POLL_MS }: Props) {
	const [client] = useState(
		() => new QueryClient({ defaultOptions: { queries: { retry: 1, refetchInterval: poll, refetchOnWindowFocus: true } } }),
	)
	return (
		<QueryClientProvider client={client}>
			<AppProvider source={source} frame={frame}>
				<ModalFoot.Provider value={<StillWaiting />}>
					<Shell />
				</ModalFoot.Provider>
			</AppProvider>
		</QueryClientProvider>
	)
}
