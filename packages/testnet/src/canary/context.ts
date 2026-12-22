import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { memoryJournal } from "@pp/bridge-core/account"
import { type BridgeClient, createBridgeClient, PUBLIC_CHAIN_TIMING } from "@pp/bridge-core"
import { policyExitCosigner, type SignerTransport } from "@pp/bridge-core/policy-signer"
import { settleRequestFor } from "@pp/bridge-core/settle-request"
import type { StackManifest } from "@pp/bridge-core/stack-manifest"
import type { AspRecordTrust, ValidityLink } from "@pp/bridge-core/validity-request"
import type { Address, Hex, PublicClient } from "viem"
import type { BlockRef, SpendIo } from "../checked-transfer"
import type { CanaryReport } from "../report"
import type { TestnetDeployment } from "../schema"
import type { l1Wallet } from "../cli/wallet"
import type { CosignSeen, SettleTarget } from "./cosign-checks"
import type { Burn } from "./exits"
import type { CheckedSigner } from "./signer"

export type Full = TestnetDeployment & Required<Pick<TestnetDeployment, "expected" | "pool" | "bridge">>

/** Every L2 send the canary makes waits this long for its checkpoint. */
export const L2_WAIT_TIMEOUT_SEC = 600

/** What a run and `--settle` share: the clients, the report, the burns and which of them settled. */
export type ExitContext = {
	d: Full
	l1: PublicClient
	node: AztecNode
	client: BridgeClient
	/** Signs every L1 send; never the owner. Each settle it sends is checked first (`checkingSender`). */
	sender: ReturnType<typeof l1Wallet>
	/** The enclave the run asks for S1s and co-signatures. */
	signer: CheckedSigner
	/** What each settle is checked against, and what each check saw, by lower-case exit id. */
	target: SettleTarget
	seen: Map<string, CosignSeen>
	/** What each settle's checks threw, by lower-case exit id, before the send they refused. */
	refused: Map<string, unknown>
	/** The canary owner: every burn's payee. */
	payee: Address
	report: CanaryReport
	burns: Burn[]
	/** Lower-case L2 hashes of the burns settled: by this run, checked, or before it (`paidBefore` in the report). */
	settled: Set<string>
	/** The one budget every burn's epoch proof shares, unless `until` is set. */
	epochProofBudgetMs: number
	/** `--until`, in ms since the epoch: every wait is capped by it, and the epoch-proof wait runs up to it (`deadline.ts`). */
	until?: number
	log(line: string): void
}

export type CanaryContext = ExitContext & {
	ownerKey: Hex
	minSequence: bigint
	/** The bot's first post, `--post`, as `attachKeyless` resolved it. */
	post: BlockRef
	/** The circuit checkout the owner's session loads, as `attachKeyless` resolved it. */
	circuits: string
	spendIo: SpendIo
	link: ValidityLink
	aspTrust: AspRecordTrust
	botUrl: string
}

/**
 * The bridge client of the file's generation at the public chain's timing in every mode, whose settles the enclave
 * behind `transport` co-signs, each over a request built at L1's finalized block.
 */
export const bridgeClientOf = (m: StackManifest, transport: SignerTransport): BridgeClient =>
	createBridgeClient({
		manifest: m,
		journal: memoryJournal(),
		timing: PUBLIC_CHAIN_TIMING,
		cosigner: (ctx) => policyExitCosigner(transport, (t, at) => settleRequestFor(ctx, t, at)),
	})

/** The burns not yet settled, in the order they were sent or listed. */
export const unsettledOf = (c: Pick<ExitContext, "burns" | "settled">): Hex[] =>
	c.burns.map((b) => b.txHash).filter((h) => !c.settled.has(h.toLowerCase()))
