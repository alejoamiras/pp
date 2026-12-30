/**
 * What a build's data layer provides. `#data` resolves to the fixture world or to the adapters at
 * build time, so screens import only this interface and a stack build cannot reach fixture code;
 * either exports `loadSource(): Promise<DataSource>`, which the page awaits before it renders.
 */
import type {
	AllowListPort,
	AztecPort,
	ChainClock,
	Deployment,
	ExitPort,
	L1Port,
	ReceiptPort,
	SessionPort,
	Timer,
	WalletPort,
} from "./ports"
import type { SignerWatch } from "./signer-verdict"
import type { WalletWaits } from "./wallet-waits"

/**
 * The output seed the wallet's seal of one intent keeps for a repeat, as the page holds it: `forget` drops it, and
 * `attempt` gives a Confirm its `IntentHooks.live`, which a drop ends whether or not the send's chunk has loaded.
 */
export interface SeedHold {
	forget(): void
	attempt(): () => boolean
}

export interface DataSource {
	readonly mode: "fixtures" | "stack"
	readonly deployment: Deployment
	readonly clock: ChainClock
	/** Node reads of a send's outcome; no wallet call, so no grant covers them. */
	readonly receipts: ReceiptPort
	readonly timer: Timer
	/** The wallet calls a person must act on, while they wait. */
	readonly walletWaits: WalletWaits
	readonly l1: L1Port
	readonly sessions: SessionPort
	/** Raw: the screens wrap it with `guardAztec` over the connection's grant. */
	readonly aztec: AztecPort
	readonly exits: ExitPort
	readonly allowList: AllowListPort
	/** The page's verdict on the enclave signer, where its claims are sealed to one; absent, nothing reads one. */
	readonly signer?: SignerWatch
	/**
	 * Where the wallet seals the ragequit, the output seed it keeps for a repeat of one intent: the page drops it on a
	 * disconnect, an account change and a form edit. Absent, no ragequit keeps one.
	 */
	readonly ragequitSeed?: SeedHold
	/** As `ragequitSeed`, for the private send where the wallet seals it. */
	readonly sendSeed?: SeedHold
	/** As `ragequitSeed`, for the private withdrawal where the wallet seals it. */
	readonly exitSeed?: SeedHold
	/**
	 * Where the wallet seals the private send, one background read of the ASP's record (`RecordFeed.read`), answering the
	 * time to the next. Absent, the page reads no record.
	 */
	readonly aspRecord?: { read(): Promise<{ everyMs: number }> }
	/** The Aztec wallet connector this build uses, loaded on first call. */
	wallet(): Promise<WalletPort>
}
