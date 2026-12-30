import { useQueryClient } from "@tanstack/react-query"
import {
	createContext,
	type Dispatch,
	type ReactNode,
	type SetStateAction,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react"
import type { Address, Hash } from "viem"
import { dispatchRefusal, guardAztec, type Refusal } from "../data/actions"
import { type AztecAction, pageOffers, sendNeedsSpendWallet } from "../data/capabilities"
import { type PageOffers, pageMessageOf, type UiCode } from "../data/errors"
import { bridgeFinished } from "../data/model"
import { holdsOf } from "../data/reconcile"
import { createSendLock } from "../data/send-lock"
import type { SignerVerdict } from "../data/signer-verdict"
import type { DataSource } from "../data/source"
import type { AztecAddress } from "../data/stack-types"
import type { AztecConnection } from "../data/wallet/types"
import type { DepositRun } from "../features/balances/DepositDialog"
import { type Connect, useConnect } from "../features/connect/useConnect"
import { createLiveStore, type LiveStore } from "./live"
import { POOL_KEY, REGISTRATION_KEY, refreshAfterTx, refreshAll, useAspRecord, useListLoads, usePool } from "./queries"
import { type BridgeFlow, useBridgeFlow } from "./useBridgeFlow"
import { type Ethereum, useEthereum } from "./useEthereum"
import { type InFlight, useInFlight } from "./useInFlight"
import { type LeftOut, useLeftOut } from "./useLeftOut"
import { useSignerRecovery, usePageShown, useWatchedSigner } from "./useSigner"
import { type Tx, useTx } from "./useTx"

export type View = "home" | "bridge" | "exits"

/**
 * Why a collect did not end collected, and the Ethereum transaction it names, if any. `earlier` holds
 * every earlier collect's transaction that may still pay the exit out, oldest first, kept through later
 * attempts. `inBatch`: `txHash` is a batch transaction that did not pay this exit. `unreadEarlier`: an
 * earlier collect with no transaction the page knows of may still pay it.
 */
export type CollectFailure = { code: UiCode; txHash?: Hash; earlier?: readonly Hash[]; inBatch?: true; unreadEarlier?: true }

export interface App {
	source: DataSource
	live: LiveStore
	eth: Ethereum
	connect: Connect
	connection: AztecConnection | null
	/**
	 * The Aztec account the page reads and sends as, and bridges into: the one picked in this connection,
	 * else its first. `null` with no connection.
	 */
	aztecAccount: AztecAddress | null
	/** Picks one of the connection's accounts; any other address is ignored. */
	selectAztecAccount(account: AztecAddress): void
	/** The guarded port: a call the grant does not cover rejects before the port sees it. */
	aztec: DataSource["aztec"]
	refusal(action: AztecAction): Refusal | null
	bridge: BridgeFlow
	tx: Tx
	view: View
	go(view: View): void
	/** Payees whose exits the Exits screen lists, beyond the owner and the selected account. */
	payees: readonly Address[]
	addPayee(payee: Address): void
	/** Collects in flight by exit key, so leaving and reopening the Exits screen cannot send one twice or lose its failure. */
	collecting: InFlight<CollectFailure>
	/** Exits a Collect all left out, which a later one takes last. */
	leftOut: LeftOut
	/**
	 * The session's latest deposit run, so that closing its dialog or leaving Balances cannot lose a deposit that may be in
	 * the pool. A run ends with its session.
	 */
	depositRun: DepositRun | null
	setDepositRun: Dispatch<SetStateAction<DepositRun | null>>
	/** Reads again what the user asked to (Refresh, Check again): every query but those that reach the ASP's bot. */
	refresh(): void
	/** Reads again after a transaction ends: `refresh` less the allow list (`refreshAfterTx`). */
	refreshAfterTx(): void
	forget(): Promise<void>
	/** Whether the page re-checks an unreachable enclave signer by itself now: only while signed in to the pool and shown. */
	signerRechecks: boolean
}

const AppContext = createContext<App | null>(null)

export function useApp(): App {
	const app = useContext(AppContext)
	if (!app) throw new Error("useApp outside AppProvider")
	return app
}

/** What this build's page offers of the actions its sentences name (`pageOffers`). */
export function usePageOffers(): PageOffers {
	const { source } = useApp()
	return useMemo(() => pageOffers(source.deployment), [source.deployment])
}

/** A code's sentence on this build's page (`pageMessageOf`): how a component words a code it holds. */
export function usePageMessage(): (code: UiCode) => string {
	const page = usePageOffers()
	return useCallback((code: UiCode) => pageMessageOf(code, page), [page])
}

/**
 * The page's verdict on the enclave signer, the one every screen reads to withhold what the signer would refuse, whether
 * a check is out, and whether the page re-checks by itself now. Clear on a build without one.
 */
export function useSignerVerdict(): { verdict: SignerVerdict | null; checking: boolean; rechecks: boolean; check(): void } {
	const { source, signerRechecks } = useApp()
	const read = useWatchedSigner(source.signer)
	const check = useCallback(() => void source.signer?.check(), [source])
	return { ...read, rechecks: signerRechecks, check }
}

/** The Aztec side: the connection, kept in the live store, and the port behind the grant. */
function useAztecSide(source: DataSource, live: LiveStore) {
	const onConnection = useCallback(
		(c: AztecConnection | null) => live.set({ epoch: c?.epoch ?? null, aztecAccounts: c?.accounts ?? [] }),
		[live],
	)
	const connect = useConnect(source, onConnection)
	const connection = connect.step.kind === "connected" ? connect.step.connection : null
	// A pick belongs to the connection it was made in: every new connection starts on the wallet's first account.
	const [picked, pick] = useState<{ epoch: number; account: AztecAddress } | null>(null)
	const aztecAccount = connection === null ? null : picked?.epoch === connection.epoch ? picked.account : (connection.accounts[0] ?? null)
	const selectAztecAccount = useCallback(
		(account: AztecAddress) => {
			if (connection?.accounts.includes(account)) pick({ epoch: connection.epoch, account })
		},
		[connection],
	)
	const grant = useRef(connection?.grant ?? null)
	grant.current = connection?.grant ?? null
	const { stage } = source.deployment
	const refusal = useCallback(
		(action: AztecAction) => dispatchRefusal(connection?.grant ?? null, action, stage, source.deployment),
		[connection, stage, source],
	)
	const aztec = useMemo(
		() =>
			guardAztec(
				source.aztec,
				(a) => dispatchRefusal(grant.current, a, stage, source.deployment),
				sendNeedsSpendWallet(source.deployment),
			),
		[source, stage],
	)
	const { ragequitSeed, sendSeed, exitSeed } = source
	const epoch = connection?.epoch ?? null
	// biome-ignore lint/correctness/useExhaustiveDependencies: a kept seed belongs to the account and connection it was drawn under.
	useEffect(() => {
		ragequitSeed?.forget()
		sendSeed?.forget()
		exitSeed?.forget()
	}, [ragequitSeed, sendSeed, exitSeed, aztecAccount, epoch])
	return { connect, connection, aztecAccount, selectAztecAccount, refusal, aztec }
}

interface Props {
	source: DataSource
	frame(): Promise<void>
	children: ReactNode
}

/** Drops the pool's and the registration step's reads while no Ethereum session holds them. */
function useSignedOutReads(signedIn: boolean) {
	const queryClient = useQueryClient()
	useEffect(() => {
		if (signedIn) return
		queryClient.removeQueries({ queryKey: [POOL_KEY] })
		// The step only: a run's outcome stays with its owner, so an unconfirmed call's warning outlives a sign-out.
		queryClient.removeQueries({ queryKey: [REGISTRATION_KEY] })
	}, [signedIn, queryClient])
}

type ForgetParts = Pick<App, "source" | "bridge" | "eth" | "connect" | "tx" | "collecting" | "leftOut" | "go"> & {
	setPayees(payees: readonly Address[]): void
}

/**
 * Forget this device: drops what this tab keeps of the user's activity. Held sends, revert waits and the lock of a
 * collect in flight stay, with what ends them, a notice included: each stands for a transaction that may still land,
 * which the page must not send again meanwhile. A collect, a Collect all or a request status that ends later keeps
 * nothing, and a sealed send, withdrawal or ragequit not yet handed to the wallet ends at once, so it asks the enclave
 * nothing.
 * The bridge records and the tab's own memory go after the disconnect, so no read the old connection answers meanwhile
 * refills it, and go even when the disconnect fails; the tab's memory goes even when the deletion fails. Either failure
 * rejects the returned promise.
 */
function useForget({ source, bridge, eth, connect, tx, collecting, leftOut, setPayees, go }: ForgetParts) {
	const queryClient = useQueryClient()
	const { forgetRecipients, forgetNotices } = tx
	return useCallback(async () => {
		bridge.close()
		eth.signOut()
		source.sendSeed?.forget()
		source.exitSeed?.forget()
		source.ragequitSeed?.forget()
		try {
			await connect.close().finally(() => source.sessions.forget())
		} finally {
			source.allowList.forget()
			queryClient.clear()
			source.exits.forget()
			source.receipts.forgetRequestStatuses()
			forgetRecipients()
			forgetNotices()
			collecting.forget()
			leftOut.forget()
			setPayees([])
			go("home")
		}
	}, [bridge, eth, connect, source, queryClient, forgetRecipients, forgetNotices, collecting, leftOut, setPayees, go])
}

export function AppProvider({ source, frame, children }: Props) {
	const queryClient = useQueryClient()
	const live = useMemo(() => createLiveStore(source.deployment.id, source.l1.demo?.address ?? null), [source])
	const eth = useEthereum(source, live)
	const side = useAztecSide(source, live)
	const [view, setView] = useState<View>("home")
	const [payees, setPayees] = useState<readonly Address[]>([])
	const refresh = useCallback(() => void refreshAll(queryClient), [queryClient])
	const afterSend = useCallback(() => void refreshAfterTx(queryClient), [queryClient])
	useAspRecord(source, side.connection !== null)
	useListLoads(source, side.connection !== null)
	const [sendLock] = useState(createSendLock)
	const tx = useTx(source, afterSend, sendLock)
	const session = eth.status.kind === "in" ? eth.status.session : null
	const shown = usePageShown()
	const signerRechecks = session !== null && shown
	useSignerRecovery(source.signer, source.timer, signerRechecks)
	const bridge = useBridgeFlow({
		source,
		live,
		session,
		claimRefusal: () => side.refusal("claim"),
		sendLock,
		sendRefusal: tx.claimBlocked,
		frame,
		settled: afterSend,
	})
	const pool = usePool(session, side.connection?.accounts ?? [], bridge).data
	const leaving = useRef({ view, finished: false })
	leaving.current = { view, finished: bridgeFinished(bridge.machine) }
	const { close } = bridge
	const go = useCallback(
		(next: View) => {
			// A claimed bridge has nothing left to show once the user leaves it; one claimed while they were
			// elsewhere stays open, so Balances and the navigation still lead to it.
			if (next !== "bridge" && leaving.current.view === "bridge" && leaving.current.finished) close()
			setView(next)
		},
		[close],
	)
	const { hold } = bridge

	useEffect(() => {
		const { inFlight, unsettled, released } = holdsOf(pool)
		hold(inFlight, unsettled, released)
	}, [pool, hold])

	useSignedOutReads(session !== null)

	const collecting = useInFlight<CollectFailure>()
	const leftOut = useLeftOut()
	const forget = useForget({ source, bridge, eth, connect: side.connect, tx, collecting, leftOut, setPayees, go })

	const addPayee = useCallback((p: Address) => setPayees((list) => (list.includes(p) ? list : [...list, p])), [])
	const [depositRun, setDepositRun] = useState<DepositRun | null>(null)
	// The render that changes the session still holds the old run, but no dialog of the new session is open in it.
	useEffect(() => {
		setDepositRun((k) => (k?.session === session ? k : null))
	}, [session])
	const app: App = {
		source,
		live,
		eth,
		...side,
		bridge,
		tx,
		view,
		go,
		payees,
		addPayee,
		collecting,
		leftOut,
		depositRun,
		setDepositRun,
		refresh,
		refreshAfterTx: afterSend,
		forget,
		signerRechecks,
	}
	return <AppContext.Provider value={app}>{children}</AppContext.Provider>
}
