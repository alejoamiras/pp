import { useCallback, useEffect, useRef, useState } from "react"
import { type OpenWait, openOwnerSession, type Signed } from "../data/chain"
import { codeOf, isUserRejection, type UiCode } from "../data/errors"
import type { L1Port, Session } from "../data/ports"
import type { DataSource } from "../data/source"
import type { LiveStore } from "./live"

/**
 * What a sign-in waits on: the pool code (`loading`, the wallet's own quick reads included), the wallet's account
 * prompt (only while it is open), each of the two signature prompts, then the session's opening once both are answered.
 */
export type SignInWait = "sharing" | "loading" | OpenWait

/** `signed`: the failure came once the wallet had answered that many of the two prompts. */
export type EthStatus =
	| { kind: "out" }
	| { kind: "waiting"; on: SignInWait }
	| { kind: "in"; session: Session }
	| { kind: "error"; code: UiCode; signed?: Signed }

const openFailure = (o: { code: UiCode; signed?: Signed }): EthStatus => ({
	kind: "error",
	code: o.code,
	...(o.signed ? { signed: o.signed } : {}),
})

const signInFailure = (err: unknown): EthStatus => ({
	kind: "error",
	code: isUserRejection(err) ? "WALLET_REJECTED" : (codeOf(err) ?? "RPC_FAILED"),
})

/**
 * With no account known yet, the click reads the wallet again, and asks it to share one only when it
 * still lists none (a locked wallet unlocks then). The selection is what the wallet lists after that,
 * never the request's own answer; an account or network event heard meanwhile, an emptied account list
 * included, is newer than these reads and keeps its value. False when a newer sign-in or a sign-out
 * replaced this one, which then asks the wallet nothing more. `waiting` names the prompt only while it is open.
 */
async function shareAccount(
	l1: L1Port,
	live: LiveStore,
	current: () => boolean,
	waiting: (on: "sharing" | "loading") => void,
): Promise<boolean> {
	if (live.get().account !== null) return true
	const heard = { account: false, chain: false }
	const offAccounts = l1.onAccountsChanged(() => {
		heard.account = true
	})
	const offChain = l1.onChainChanged(() => {
		heard.chain = true
	})
	try {
		const listed = await l1.accounts()
		if (!current()) return false
		if (listed.length === 0) {
			waiting("sharing")
			await l1.requestAccounts()
			if (!current()) return false
			waiting("loading")
		}
		const [[account], chainId] = await Promise.all([l1.accounts(), l1.chainId()])
		if (!current()) return false
		live.set({ ...(heard.account ? {} : { account: account ?? null }), ...(heard.chain ? {} : { chainId }) })
		return true
	} finally {
		offAccounts()
		offChain()
	}
}

/**
 * The selected Ethereum account and chain, kept current from wallet events, and the owner's session.
 * The session stays bound to the owner while the user switches to a separate sender account.
 */
export function useEthereum(source: DataSource, live: LiveStore) {
	const [status, setStatus] = useState<EthStatus>({ kind: "out" })
	const session = useRef<Session | null>(null)
	/** Advanced by each sign-in and sign-out: a sign-in that settles under a newer value is dropped. */
	const run = useRef(0)

	useEffect(() => {
		// A first read can resolve after a wallet event; the event is newer and wins.
		let current = true
		const heard = { account: false, chain: false }
		source.l1
			.accounts()
			.then((a) => current && !heard.account && live.set({ account: a[0] ?? null }))
			.catch(() => {})
		// The first read can fail on a locked wallet, which reports its network with no chainChanged once unlocked.
		const readChain = () =>
			source.l1
				.chainId()
				.then((chainId) => current && !heard.chain && live.set({ chainId }))
				.catch(() => {})
		void readChain()
		// A wallet switch ends the dev-account choice: the user picks a sender again.
		const offAccounts = source.l1.onAccountsChanged((a) => {
			heard.account = true
			live.set({ account: a[0] ?? null, demo: false })
			if (live.get().chainId === null) void readChain()
		})
		const offChain = source.l1.onChainChanged((chainId) => {
			heard.chain = true
			live.set({ chainId })
		})
		return () => {
			current = false
			offAccounts()
			offChain()
		}
	}, [source, live])

	useEffect(() => () => session.current?.close(), [])

	const signOut = useCallback(() => {
		run.current++
		session.current?.close()
		session.current = null
		live.set({ owner: null, demo: false })
		setStatus({ kind: "out" })
	}, [live])

	const signIn = useCallback(async () => {
		signOut()
		const mine = run.current
		const current = () => mine === run.current
		const waiting = (on: SignInWait) => {
			if (current()) setStatus({ kind: "waiting", on })
		}
		waiting("loading")
		try {
			if (!(await shareAccount(source.l1, live, current, waiting))) return
			const opened = await openOwnerSession({
				l1: source.l1,
				sessions: source.sessions,
				chainId: source.deployment.chainId,
				selected: () => live.get(),
				current,
				waiting,
			})
			if (mine !== run.current) return opened.ok ? opened.session.close() : undefined
			if (!opened.ok) return setStatus(openFailure(opened))
			session.current = opened.session
			live.set({ owner: opened.session.owner })
			setStatus({ kind: "in", session: opened.session })
		} catch (err) {
			if (mine === run.current) setStatus(signInFailure(err))
		}
	}, [source, live, signOut])

	return { status, signIn, signOut }
}

export type Ethereum = ReturnType<typeof useEthereum>
