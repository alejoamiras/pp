/**
 * The pool's keystore step after sign-in. Until the keystore holds both of the owner's keys, it stands
 * in for the note list: senders cannot encrypt to the owner, or its spends have no keystore leaf.
 * Notes this client already found under its own viewing key still count in the total above it.
 */
import { useIsMutating, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { isAddressEqual } from "viem"
import { useApp, usePageMessage } from "../../app/context"
import { useLive } from "../../app/live"
import { REGISTRATION_KEY } from "../../app/queries"
import { codeOf, messageOf, type UiCode } from "../../data/errors"
import type { Session } from "../../data/ports"
import { type RegisterResult, registerOwner } from "../../data/register"
import type { RegistrationCall } from "../../data/stack-types"
import { ActionButton, Callout, shortHex } from "../../ui"
import { SwitchNetwork } from "../connect/SwitchNetwork"

type Failed = Extract<RegisterResult, { ok: false }>

const CHECK_FIRST = "Check again before registering again: a repeated first step fails on Ethereum and still costs gas."

/** Where the page's sentence for a code speaks of a bridge, registration says what it means for the keystore. */
const REGISTER_MESSAGES: Partial<Record<UiCode, string>> = {
	UNCERTAIN: `This page could not confirm whether your wallet sent the registration. ${CHECK_FIRST}`,
	TX_UNCONFIRMED: `Your wallet sent the registration, but the page could not read whether it landed. ${CHECK_FIRST}`,
	REVERTED: "The registration reverted on Ethereum and set nothing. Check again: another tab may have registered this account first.",
	MINED_UNREAD: "The registration mined, but the keystore does not show it yet. Wait a moment, then check again.",
}

const UNCONFIRMED: ReadonlySet<UiCode> = new Set([
	"UNCERTAIN",
	"TX_UNCONFIRMED",
	"MINED_UNREAD",
	"REGISTRATION_UNREAD",
	"REGISTRATION_STALLED",
	"RPC_INCONSISTENT",
	"REVERTED",
])

/** `quiet` leaves out the code's sentence, for a refusal something current on screen already answers. */
function RegisterFailed({ failed, quiet, onCheck }: { failed: Failed; quiet: boolean; onCheck(): void }) {
	const say = usePageMessage()
	return (
		<div className="mt-2 grid gap-1" role="alert" data-testid="register-failed" data-code={failed.code}>
			{quiet ? null : <p>{REGISTER_MESSAGES[failed.code] ?? say(failed.code)}</p>}
			{failed.done ? (
				<p className="text-xs" title={failed.done}>
					An earlier transaction of this registration mined, and its key was set: {shortHex(failed.done)}.
				</p>
			) : null}
			{failed.earlier ? (
				<p className="text-xs" title={failed.earlier}>
					An earlier transaction from this registration mined on Ethereum: {shortHex(failed.earlier)}.
				</p>
			) : null}
			{failed.txHash ? (
				<p className="font-mono text-xs" title={failed.txHash}>
					Transaction {shortHex(failed.txHash)}
				</p>
			) : null}
			{UNCONFIRMED.has(failed.code) ? (
				<div>
					<ActionButton onClick={onCheck}>Check again</ActionButton>
				</div>
			) : null}
		</div>
	)
}

/**
 * The owner's ETH as last read at a block no earlier than `after`, `undefined` until such a read stands; a failed read
 * clears it, leaving the send to decide. A read of none is read again at the app's poll, so funding the owner opens
 * Register without a reload.
 */
function useEthBalance(session: Session, after: bigint | undefined): bigint | undefined {
	const poll = useQueryClient().getDefaultOptions().queries?.refetchInterval
	const eth = useQuery({
		queryKey: [REGISTRATION_KEY, "eth", session.owner, after?.toString() ?? null],
		queryFn: async () => (await session.ethBalance(after)).wei,
		refetchInterval: (q) => (typeof poll === "number" && q.state.data === 0n ? poll : false),
	})
	return eth.isSuccess ? eth.data : undefined
}

/** Why the owner cannot register from here now, or `undefined`. */
function useRegisterBlock(session: Session, busy: boolean, eth: bigint | undefined): string | undefined {
	const { source, live } = useApp()
	const { account, chainId } = useLive(live)
	if (busy) return "Your Ethereum wallet has the registration."
	if (account === null || !isAddressEqual(account, session.owner)) return messageOf("REGISTER_FROM_OWNER")
	if (chainId !== source.deployment.chainId) return messageOf("CHAIN_MISMATCH")
	if (eth === 0n) return messageOf("REGISTER_NO_ETH")
	return undefined
}

const runKey = (session: Session) => [REGISTRATION_KEY, "run", session.owner]

/** The page's last registration outcome, kept in the mutation cache until a reload. */
function useLastRun(session: Session): RegisterResult | undefined {
	const latest = useMutationState({ filters: { mutationKey: runKey(session) }, select: (m) => m.state }).at(-1)
	return latest?.status === "success" ? (latest.data as RegisterResult) : undefined
}

/** Whether this page registered the owner since it loaded. */
export function useRegisteredHere(session: Session): boolean {
	return useLastRun(session)?.ok === true
}

/** The block the last run's stop named: below it no read can settle that stop's call, so reads of the step go no earlier. */
function useStepFloor(session: Session): bigint | undefined {
	const last = useLastRun(session)
	return last && !last.ok ? last.block : undefined
}

/**
 * The run lives in the page's mutation cache, not in this step: leaving Balances while the wallet holds
 * a call keeps Register blocked when it shows again, and keeps the run's outcome.
 */
function useRegisterRun(session: Session) {
	const { source, live, refresh } = useApp()
	const mutationKey = runKey(session)
	const after = useStepFloor(session)
	const run = useMutation({
		mutationKey,
		mutationFn: () =>
			registerOwner({
				session,
				live: live.walletContext,
				chainId: source.deployment.chainId,
				...(after === undefined ? {} : { after }),
			}),
		onSettled: () => refresh(),
		// The outcome outlives every observer until a reload: once registered, the step that observed it is gone.
		gcTime: Number.POSITIVE_INFINITY,
	})
	const busy = useIsMutating({ mutationKey }) > 0
	const latest = useMutationState({ filters: { mutationKey }, select: (m) => m.state }).at(-1)
	const result = latest?.status === "success" ? (latest.data as RegisterResult) : undefined
	const failed: Failed | undefined =
		result?.ok === false ? result : latest?.status === "error" ? { ok: false, code: codeOf(latest.error) ?? "UNKNOWN" } : undefined
	return { register: () => run.mutate(), busy, failed }
}

/** `readFailed`: the code of a read of the step that failed after an earlier one stood; the step shown is that earlier one. */
function RegisterStep({
	session,
	next,
	readFailed,
	onCheck,
}: {
	session: Session
	next: RegistrationCall["function"]
	readFailed: UiCode | null
	onCheck(): void
}) {
	const say = usePageMessage()
	const { register, busy, failed } = useRegisterRun(session)
	const refusedAt = failed?.code === "REGISTER_NO_ETH" ? failed.at : undefined
	// After a refusal for no ETH, only a read from its block on speaks for the balance; an older one may predate it.
	const eth = useEthBalance(session, refusedAt)
	const block = useRegisterBlock(session, busy, eth)
	// A read from the refusal's block on answers it: none is the button's reason, and ETH means it was added since.
	const quiet = refusedAt !== undefined && eth !== undefined
	const shown = failed && !busy && !(quiet && failed.done === undefined) ? failed : undefined
	const calls = next === "setAuthPolicy" ? "two Ethereum transactions" : "one more Ethereum transaction"
	return (
		<Callout tone="attn" title="Register with the pool" role="status">
			<div data-testid="register-step" data-next={next} className="grid gap-2">
				<p>
					The pool's keystore does not hold both of {shortHex(session.owner)}'s keys yet. Registering sends {calls} from that
					account, paid in its ETH: one sets the key that authorises your spends, one the key senders encrypt your notes to.
				</p>
				<div className="flex flex-wrap items-start gap-2">
					<ActionButton variant="primary" disabledReason={block} onClick={register}>
						Register
					</ActionButton>
					<SwitchNetwork variant="secondary" />
				</div>
				{shown ? <RegisterFailed failed={shown} quiet={quiet} onCheck={onCheck} /> : null}
				{readFailed ? (
					<p className="text-xs" role="status" data-testid="register-read-failed">
						Reading your registration again failed. {say(readFailed)}
					</p>
				) : null}
			</div>
		</Callout>
	)
}

/** `children` once the owner is registered; until then, the step that registers it. */
export function RegistrationGate({ session, children }: { session: Session; children: ReactNode }) {
	const say = usePageMessage()
	const floor = useStepFloor(session)
	// The floor is read at each fetch, not keyed: a new key would drop the step on screen, and the stop beside it.
	const step = useQuery({ queryKey: [REGISTRATION_KEY, session.owner], queryFn: () => session.registrationStep(floor) })
	const check = () => void step.refetch()
	if (step.isPending) return <Callout tone="wait" busy role="status" title="Checking your pool registration…" />
	// A read that fails once a step stood keeps that step, and any stop of its run, on screen beside the failure.
	if (step.data === undefined)
		return (
			<Callout tone="bad" title="We could not read your pool registration" role="alert">
				<p>{say(codeOf(step.error) ?? "RPC_FAILED")}</p>
				<div className="mt-2">
					<ActionButton onClick={check}>Try again</ActionButton>
				</div>
			</Callout>
		)
	if (step.data.status === "registered") return children
	const readFailed = step.isError ? (codeOf(step.error) ?? "RPC_FAILED") : null
	return <RegisterStep session={session} next={step.data.call.function} readFailed={readFailed} onCheck={check} />
}
