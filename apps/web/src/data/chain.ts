import { type Address, type Hex, isAddressEqual, type TypedDataDefinition } from "viem"
import { BridgeFailure, codeOf, isUserRejection, type UiCode } from "./errors"
import type { L1Port, Session, SessionPort, SignStep } from "./ports"

const NAMES: Record<number, string> = { 1: "Ethereum", 11155111: "Sepolia", 31337: "the local chain (31337)" }

export const chainName = (id: number): string => NAMES[id] ?? `chain ${id}`

type OpenRefusal = Extract<UiCode, "CHAIN_MISMATCH" | "NO_SENDER" | "CONTEXT_CHANGED">

type Moved = Exclude<OpenRefusal, "NO_SENDER"> | null

/** How many of the sign-in's two prompts the wallet answered when it failed. */
export type Signed = 1 | 2

export type OpenWait = "signing-pool" | "signing-bridge" | "opening"

function moved(owner: Address, account: Address | null | undefined, chainId: number | null, expected: number): Moved {
	if (chainId !== expected) return "CHAIN_MISMATCH"
	return account == null || !isAddressEqual(account, owner) ? "CONTEXT_CHANGED" : null
}

/**
 * Opens the owner's session from the selected Ethereum account, through two prompts: the pool's sign-in, then the
 * bridge-keys signature. The chain is checked first, so a wallet on the wrong network is asked to switch and never
 * to sign. The session may read other things before a prompt, so the wallet is read again before each; and since a
 * switch can land between those reads, `selected` (the wallet's events, read synchronously) and `current` are
 * checked with nothing awaited between them and the request. They are checked once more after the last prompt,
 * since the wallet can switch while it is open. A failure once the wallet answered a prompt is returned with `signed`,
 * the number of prompts it answered, as the user has seen it answer; one before is thrown.
 */
export async function openOwnerSession(a: {
	l1: L1Port
	sessions: SessionPort
	chainId: number
	/** The selected account and chain as the wallet's events last reported them. */
	selected(): { account: Address | null; chainId: number | null }
	/** Whether this sign-in is still the page's latest; a replaced one never reaches the wallet. */
	current(): boolean
	/** Each prompt's step as the wallet is asked, after every check, and `opening` once both are signed. */
	waiting?(on: OpenWait): void
}): Promise<
	{ ok: true; session: Session } | { ok: false; code: OpenRefusal; signed?: Signed } | { ok: false; code: UiCode; signed: Signed }
> {
	const [owner] = await a.l1.accounts()
	if (!owner) return { ok: false, code: "NO_SENDER" }
	if ((await a.l1.chainId()) !== a.chainId) return { ok: false, code: "CHAIN_MISMATCH" }
	const refused: { code: Moved } = { code: null }
	let signed: 0 | Signed = 0
	const wallet = () => Promise.all([a.l1.accounts(), a.l1.chainId()])
	// Synchronous, so that what it reads still holds when its caller asks the wallet in the same continuation.
	const check = ([[account], chainId]: Awaited<ReturnType<typeof wallet>>) => {
		const now = a.selected()
		refused.code = moved(owner, account, chainId, a.chainId) ?? moved(owner, now.account, now.chainId, a.chainId)
		if (refused.code === null && !a.current()) refused.code = "CONTEXT_CHANGED"
		if (refused.code !== null) throw new BridgeFailure(refused.code)
	}
	const sign = async (td: TypedDataDefinition, step: SignStep): Promise<Hex> => {
		check(await wallet())
		a.waiting?.(step === "pool" ? "signing-pool" : "signing-bridge")
		const signature = await a.l1.signTypedData(owner, td)
		signed = signed === 0 ? 1 : 2
		if (step === "bridge") {
			check(await wallet())
			a.waiting?.("opening")
		}
		return signature
	}
	try {
		return { ok: true, session: await a.sessions.open({ owner, sign }) }
	} catch (err) {
		if (signed === 0) {
			if (refused.code !== null) return { ok: false, code: refused.code }
			throw err
		}
		if (refused.code !== null) return { ok: false, code: refused.code, signed }
		return { ok: false, code: isUserRejection(err) ? "WALLET_REJECTED" : (codeOf(err) ?? "RPC_FAILED"), signed }
	}
}
