import type { DeploymentTeePin } from "@pp/bridge-core/tee-pin"
import type { ValidityManifest } from "@pp/bridge-core/validity-request"

/** The wallet shapes the suite connects the app to: `plain` is a stock wallet-sdk wallet, `full` also
 *  answers the Nulo wallet's token-registration RPCs and this repository's `sealValidityRequest` and
 *  `sealSpendRequest`. */
export type TestWalletProfile = "plain" | "full"

export const PROFILES: readonly TestWalletProfile[] = ["plain", "full"]

/** The app id the app connects under; every other dApp is refused. */
export const APP_ID = "pp"

export function parseProfile(raw: string | null): TestWalletProfile {
	if (raw === null) return "plain"
	if ((PROFILES as readonly string[]).includes(raw)) return raw as TestWalletProfile
	throw new Error(`test wallet: unknown profile "${raw}" (expected ${PROFILES.join(" | ")})`)
}

/** What the wallet's build bakes in: the sandbox's node + chain identity and the one origin it serves. */
export interface TestWalletIdentity {
	nodeUrl: string
	l1ChainId: number
	rollupVersion: number
	appOrigin: string
	/** The L1 RPC the wallet checks its enclave pin through; `null` when the run names none. */
	l1Rpc: string | null
	/** The local stack's enclave pin; `null` when the run pins none, and every well-formed request then refuses `PIN_MISSING`. */
	tee: Omit<DeploymentTeePin, "l1Rpc"> | null
	/** What `validityLinkOf` reads of the run's manifest, `l1ChainId` its chain; `null` when the run deploys no bridge. */
	link: WalletLink | null
	/** Whether the run's generation names a policy signer; its enclave pin alone does not, since every stack pins one. */
	policy: boolean
}

/** The manifest's pool asset and bridge fields a validity request's link derives from, as the manifest types them. */
export type WalletLink = Required<Omit<ValidityManifest, "chainId">>

/** An actor the suite created in Node: the same Nulo derivation runs here, so the address matches. */
export interface Seed {
	secret: `0x${string}`
	salt: string
	/** Imported for the bridge: only such an account's `nhkM` can be sealed to the enclave. */
	dedicated?: boolean
}
