// The Sepolia entry's public types. No SDK import, so dependents typecheck without the pool checkout.
import type { Address, Hex } from "viem"
import type { CircuitBundleName, ClientDeployment, PoolUser } from "../client/types.ts"
import type { PoolDeployment } from "../env/types.ts"

/** Sepolia's chain id. Nothing in `@pp/pp-env/sepolia` accepts another chain, mainnet least of all. */
export type SepoliaChainId = 11155111

/** The endpoint every send goes to, through the send path's rules; reads stay on `rpcUrl`. Both must serve chain 11155111. */
type SendEndpoint = { sendRpcUrl: string }

export type DeployPoolOnOptions = SendEndpoint & {
	/** An endpoint serving chain 11155111: Sepolia, or a loopback anvil the caller runs with that id. */
	rpcUrl: string
	chainId: SepoliaChainId
	/**
	 * Caps on forge's script, so a base-fee rise inside them strands no transaction; default forge's own
	 * estimate. Every send of the deploy is logged to `send-path.jsonl` in `runDir`.
	 */
	fees?: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }
	/** Becomes every pool role: admin, ops admin, upgrader, pauser, entrypoint manager and first postman. */
	deployerKey: Hex
	/** Also granted the ASP registry's postman role, so the ASP's key need not hold the admin's. */
	postman?: Address
	/** The six-decimal open-mint test token's first mint. */
	mint: { to: Address; amount: bigint }
	/** The run's own directory: forge's cache copy and broadcast logs land here. */
	runDir: string
	/**
	 * Runs once the pool and the fixtures are built with no key in reach and before `deployerKey` reaches
	 * any child or signs: the caller compares the built artifacts with its pins here. A throw stops the
	 * deploy with nothing sent.
	 */
	checkBuild: () => void | Promise<void>
	/**
	 * The forge binary for every forge run of the deploy: the fixture build, the pool's build and the keyed
	 * script, as an absolute path. Its bytes must hash to pp-env's pin, and only a private copy of them runs.
	 */
	forge: string
	/**
	 * Applied to forge's script log, on disk and in any error quoting it, once the script's process group is
	 * gone, SIGINT and SIGTERM included. A run killed outright leaves the log as forge wrote it.
	 */
	scrub?: (text: string) => string
	log?: (line: string) => void
}

export type SepoliaPool = {
	deployment: PoolDeployment
	/** The test token, enabled on the entrypoint. */
	asset: Address
	/** Wei the deployer spent across every transaction, measured as its balance change. */
	spentWei: bigint
}

/** The deployed contracts whose runtime code `verifyPoolCode` compares with the fetched build. */
export type PoolCodeTargets = Pick<PoolDeployment, "accessRouter" | "keystore" | "aspRegistry" | "pool" | "entrypoint" | "relay"> & {
	/** The test token `deployPoolOn` deploys, compared with pp-env's own `TestToken` build. */
	asset: Address
}

/** One address whose code matched the build: a contract, a proxy, its implementation, a verifier or a linked library. */
export type CodeMatch = { name: string; address: Address }

/**
 * Approves the deposits of `asset` from any depositor, within bounds that only non-owner deposits count
 * toward. Each decision depends on earlier deposits alone, so the set is a pure function of the chain
 * and these settings, in chain order, and a later set extends an earlier one.
 */
export type AnyDepositorPolicy = {
	/** The pool's asset: only its deposits are read, and the bounds are in its base units. */
	asset: Address
	/** A non-owner deposit of a larger note value is left out. */
	maxValue: bigint
	/** The approved non-owner notes' values never sum past this. */
	valueCap: bigint
	/** At most this many non-owner labels; once reached, only the owners' deposits are read. */
	labelCap: number
	/** The least time between two root post attempts; the first after a quiet window goes at once. */
	postWindowMs: number
}

/** Whose deposits the mock ASP approves. An owner's is approved whatever its value. */
export type Depositors =
	| {
			/** The only depositors approved; at least one, since an empty topic filter matches every depositor. */
			owners: readonly [Address, ...Address[]]
			anyDepositor?: undefined
	  }
	| {
			/** May be empty; their deposits count toward no bound. */
			owners: readonly Address[]
			anyDepositor: AnyDepositorPolicy
	  }

type MockAspInputs = SendEndpoint &
	Depositors & {
		rpcUrl: string
		chainId: SepoliaChainId
		/**
		 * Holds the registry's postman role. It also seeds the X25519 key deposits encrypt their labels to,
		 * so a restarted ASP decrypts every deposit the last one approved and needs no stored state.
		 */
		postmanKey: Hex
		/** Receives that X25519 private key once, before anything is logged, for a caller that scrubs what it prints. */
		onSecret?: (value: Hex) => void
		deployment: Pick<PoolDeployment, "accessRouter" | "aspRegistry" | "pool" | "entrypoint" | "deployBlock">
		log?: (line: string) => void
	}

export type StartMockAspOptions = MockAspInputs & {
	/** A file each root post's send log is appended to; default none. */
	journalPath?: string
	/** A loopback port the caller already claimed. */
	port: number
	/** Default 12 000 ms, one Sepolia slot. */
	pollMs?: number
}

export type PlanMockAspOptions = MockAspInputs & {
	/** The running mock ASP's base URL, on loopback: every leaf it serves must stay in the planned set. */
	previous: string
}

/** What a mock ASP started with the same options would post first, checked against the running one. */
export type MockAspPlan = {
	previousLeaves: number
	candidateLeaves: number
	ownerLabels: number
	nonOwnerLabels: number
	/** Deposits read and left out: past a bound, not an owner's, or not one verifiable deposit. */
	skipped: number
	/** The candidate set's root. */
	root: bigint
	/** The registry's latest root, which the previous ASP's leaves rebuild: unchanged after its stop, or the plan is stale. */
	previousRoot: bigint
}

export interface MockAsp {
	url: string
	/** The X25519 key served at `/public-key`. */
	publicKey: Hex
	/** Labels whose leaves the registry's latest root commits to, in tree order. */
	approved(): readonly bigint[]
	/** The last block through which every deposit has been read and, if approved, posted. */
	scanned(): bigint
	/** Stops polling, lets a root post in flight finish, then closes the server. Idempotent. */
	stop(): Promise<void>
}

export type StartStandInAspOptions = {
	/** A loopback port the caller already claimed. */
	port: number
	/** The pool whose scope the scoped routes answer for; any other `chainId` or `entrypoint` is refused. */
	entrypoint: Address
	/** Where the served event snapshot says the pool's history starts. */
	deployBlock: bigint
	/** Served at `/association-set/root`. */
	root: bigint
}

export interface StandInAsp {
	url: string
	/** The X25519 key served at `/public-key`, whose private half no one holds. */
	publicKey: Hex
	/** Closes the server. Idempotent. */
	stop(): Promise<void>
}

/** A Sepolia pool user that can also deposit for another registered address. */
export type SepoliaPoolUser = PoolUser & {
	/**
	 * Deposits `value` of `asset` from this user's wallet into a note `recipient` owns, encrypted to the
	 * viewing key `recipient` registered in the keystore. The ASP sees this user as the depositor.
	 * @throws Error naming the recipient when it has no registered viewing key; nothing is sent then
	 */
	depositFor(p: { asset: Address; value: bigint; recipient: Address }): Promise<{ label: bigint; commitment: bigint }>
}

export type SepoliaUserOptions = SendEndpoint & {
	rpcUrl: string
	/** A file each send's log is appended to; default none. */
	journalPath?: string
	chainId: SepoliaChainId
	deployment: ClientDeployment
	aspUrl: string
	/** The depositor's L1 key; its address owns the pool user's notes. */
	key: Hex
	/** Default `ceremony`, the keys the pinned build deploys. */
	circuitBundle?: CircuitBundleName
}
