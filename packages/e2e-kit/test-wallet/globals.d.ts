import type { Seed, TestWalletIdentity, TestWalletProfile } from "./profile"
import type { SealSpendResult, SealValidityResult } from "@pp/bridge-core/wallet-schema"
import type { ConsentRequest } from "./seal-validity"

/** The suite's control surface, reached through the wallet frame. */
export interface TestWalletControl {
	profile: TestWalletProfile
	ready: () => Promise<void>
	/** Imports a seed's account; only a `dedicated` one can have its key sealed to the enclave. */
	addAccount: (secret: `0x${string}`, salt?: string, dedicated?: boolean) => Promise<string>
	accounts: () => Promise<string[]>
	/** How many times each wallet method was called since this frame loaded (`sendTx`, `createAuthWit`, …). */
	calls: () => Record<string, number>
	/** Every transaction handed to the node since the wallet booted: its hash, the fee limit the FPC
	 *  keeps for it (a decimal string) and the gas limits it was submitted under. */
	submitted: () => Promise<{ hash: string; feeLimit: string; daGas: number; l2Gas: number }[]>
	/** Fault injection: the next `method` call whose serialized arguments contain `pattern` (any
	 *  call when omitted) rejects with `message` instead of running — one shot. */
	failNext: (method: string, pattern?: string, message?: string) => void
	/** The next matching call parks unanswered — a wallet gone mid-call — until `release` (or a reload). One shot. */
	holdNext: (method: string, pattern?: string) => void
	/** Runs every held call as if it had never been held; how many there were. */
	release: () => number
	/** The next matching call RUNS but never answers — the transaction is sent, the reply is lost. One shot. */
	swallowNext: (method: string, pattern?: string) => void
	/** The next transaction handed to the node is recorded and thrown away: the page gets its hash,
	 *  the node never sees it. One shot. */
	dropNextSubmission: () => Promise<void>
	/** The next capability prompt grants no contract scope — a declined token grant. One shot. */
	declineNextGrant: () => Promise<void>
	/** The next consent prompt is declined. One shot. */
	denyNextConsent: () => Promise<void>
	/** Every consent the wallet was asked for since it booted, in order. */
	consents: () => Promise<ConsentRequest[]>
	/** The complete address (`CompleteAddress.toString()`) of an account the wallet holds. */
	completeAddress: (address: string) => Promise<string>
	/** The wallet method an app's `sealValidityRequest` reaches, through the getWallet the SDK's handler holds. */
	sealValidityRequest: (draft: string, tee: string) => Promise<SealValidityResult>
	/** The wallet method an app's `sealSpendRequest` reaches, the same way. */
	sealSpendRequest: (intent: string, tee: string) => Promise<SealSpendResult>
	/**
	 * Runs the last `sendTx` the app asked for again, with the same arguments, through the same traced wallet: `null` once
	 * it is sent, else its error's message.
	 * @throws Error when no `sendTx` ran yet
	 */
	sendAgain: () => Promise<string | null>
	/**
	 * Runs a utility call (`jsonStringify` of a `FunctionCall`) with no scopes, so it syncs nothing, and outside the
	 * method count; its result fields as hex.
	 */
	utility: (call: string) => Promise<string[]>
	/** Opens, in this browser, a response sealed under a request's response key; both and the result are hex. */
	openResponse: (responseKey: string, response: string) => Promise<string>
}

declare global {
	/** Baked by `vite.config.mts` from the sandbox run's artifacts. */
	const __TEST_WALLET__: TestWalletIdentity
	interface Window {
		__ppTestWallet?: TestWalletControl
		/** Set by the suite's context init script before any page script runs. */
		__ppTestWalletSeeds?: Seed[]
	}
}
