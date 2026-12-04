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
import type { WalletWaits } from "./wallet-waits"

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
	/**
	 * The margin, in parts per million, of each note and of each label at each value it holds, drawn once per page
	 * (`margins`): no public part takes all it holds.
	 */
	readonly margins: { readonly note: (commitment: bigint) => bigint; readonly label: (label: bigint, value: bigint) => bigint }
	/** The Aztec wallet connector this build uses, loaded on first call. */
	wallet(): Promise<WalletPort>
}
