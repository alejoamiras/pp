import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { ExecutionPayload } from "@aztec-labs/stdlib/tx"
import { boundedHttp } from "@pp/l1-http"
import { type Address, createPublicClient, type Hash, type Hex, type WalletClient } from "viem"
import { type StackManifest, settlesThroughPolicy } from "../stack-manifest"
import { guarded, translate } from "./boundary"
import {
	abortable,
	type ClaimDraft,
	type ClaimNode,
	claimCall,
	claimInputOf,
	claimPayload,
	type WaitClaimableOptions,
	waitClaimable,
} from "./claim"
import {
	batchCapOf,
	type ClientDeployment,
	type DeploymentNode,
	type DeploymentReader,
	namedDeployment,
	verifyDeployment,
} from "./deployment"
import { type ExitPrivateNode, type ExitPrivateRequest, exitPrivatePayload } from "./exit-private"
import { BridgeClientError } from "./errors"
import { exitPublicPayload } from "./exit-public"
import { exitStatus } from "./exits"
import { FinalWindows } from "./final-windows"
import {
	type ClientCosigner,
	type ExitContext,
	exitCosignerOf,
	type ExitNode,
	type ExitReader,
	exitReads,
	exitTicketEvents,
	exitTickets,
	exitTicketsInTx,
	ragequitPayload,
	settle,
	type TicketEvent,
} from "./exits-chain"
import type { KeyValueStore } from "./journal"
import { laggingTolerant } from "./lagging"
import { MAX_SETTLES } from "./multicall"
import { type SettleOutcome, type SettlePlan, settleBatch } from "./settle-batch"
import type { SettleRequestNode } from "./settle-request"
import { bridgeNode, checkNode } from "./node-transport"
import { assertSponsorCovers, assertSponsorHolds, type PreflightNode, type PreflightWallet, Preflights, preflight } from "./preflight"
import { prepareBridgeSpend } from "./prepare"
import { type RecordsContext, type RecoveredBridge, records, recover } from "./records"
import type { BridgeSession } from "./session"
import { type SubmitOptions, type SubmitReader, submit } from "./submit"
import { onceFulfilled } from "./once"
import { effectAnchorer } from "../chain/tx-effect"
import { type BatchContext, type BatchItem, type BatchOptions, submitBatch } from "./submit-batch"
import { type ClientTiming, clientTiming, L1_READ_TIMEOUT_MS, LOCAL_TIMING } from "./timing"
import type { BridgeReceipt, BridgeRecordView, ExitStatus, ExitTicket, PreparedBridgeSpend } from "./types"

/**
 * One bridge generation's client. Every method first awaits a one-time check that the manifest's
 * RPC and node agree with its deployment (`CHAIN_MISMATCH`, `DEPLOYMENT_MISMATCH`). No option takes a
 * fee or payment method: every L2 transaction it builds pays through the SponsoredFPC.
 */
export interface BridgeClient {
	/**
	 * Checks that `recipient` can claim and binds it to `wallet` on this client for ten minutes.
	 * @throws BridgeClientError `RECIPIENT_INVALID`, `CHAIN_MISMATCH`, `RECIPIENT_NOT_IN_WALLET`, `SPONSOR_SHORT`,
	 *   `FEE_PATH_FAILED`
	 */
	preflight(a: { recipient: AztecAddress; wallet: PreflightWallet }): Promise<void>
	/**
	 * Checks, right before a sponsored send, that the SponsoredFPC holds `feeLimit`: the fee limit the send's
	 * proven transaction declares, or 0n where the caller cannot see it, which refuses only an empty sponsor.
	 * Necessary, not sufficient: other sponsored sends can spend from it, or hold part of it in the node's pool,
	 * before the node admits this one.
	 * @throws BridgeClientError `SPONSOR_SHORT` when it holds nothing or less than `feeLimit`
	 */
	checkSponsor(feeLimit: bigint): Promise<void>
	/** Sends a checked bridge spend; see `submit` for the checks, the journal and the outcome codes. */
	submit(spend: PreparedBridgeSpend, l1: WalletClient, s: BridgeSession, o?: SubmitOptions): Promise<BridgeReceipt>
	/**
	 * Sends 2..`maxBatch` checked spends to one recipient in one Ethereum transaction and returns each
	 * one's outcome; see `submitBatch` for the checks, the journal and the outcome codes.
	 */
	submitBatch(spends: readonly PreparedBridgeSpend[], l1: WalletClient, s: BridgeSession, o?: BatchOptions): Promise<readonly BatchItem[]>
	/**
	 * How many spends one send may carry: `MAX_BATCH` where Multicall3's pinned code is, 1 otherwise.
	 * @throws BridgeClientError `CHAIN_MISMATCH`, `DEPLOYMENT_MISMATCH`; `RPC_FAILED` when the deployment check's reads fail
	 */
	batchLimits(): Promise<{ maxBatch: number }>
	/** Resolves once the bridge's message can be consumed on L2. */
	waitClaimable(r: BridgeReceipt, o?: WaitClaimableOptions): Promise<void>
	/** The hub's `claim_from_pool` call for `r`, paid by the SponsoredFPC, for the recipient's wallet to send. */
	claimPayload(s: BridgeSession, r: BridgeReceipt): Promise<ExecutionPayload>
	/**
	 * The hub's `claim_from_pool` call for `r` with no fee payment, so up to `MAX_BATCH` of them merge
	 * into one transaction that pays once through the SponsoredFPC. Never log it: it carries the claim salt.
	 */
	claimCall(s: BridgeSession, r: BridgeReceipt): Promise<ExecutionPayload>
	/**
	 * What `claimCall` sends for `r`, for the claims S1 request (`@pp/bridge-core/validity-request`) of the transaction
	 * that carries it. Never log it: it carries the claim salt.
	 * @throws BridgeClientError `NOTE_NOT_FOUND`, `OPENING_MISMATCH`, as `claimCall`
	 */
	claimInput(s: BridgeSession, r: BridgeReceipt): Promise<ClaimDraft>
	/**
	 * `recipient`'s unclaimed bridges of the session's notes, from chain data alone, each `mined` until its
	 * message can be consumed on Aztec and `claimable` after, as `records` reads a journal record.
	 */
	recover(s: BridgeSession, recipient: AztecAddress): Promise<RecoveredBridge[]>
	/** The session's journal records, pending ones included, each with its step read from the chain. */
	records(s: BridgeSession): Promise<BridgeRecordView[]>
	/**
	 * The hub's `ragequit` of `amount` under `label` to `payee`, paid by the SponsoredFPC, for the
	 * holder's wallet to send. Burn exact chunks only (`ragequitChunks`). `a` is read once, at the call.
	 * @throws BridgeClientError `SPEND_MISMATCH` naming the refused field in `source`
	 */
	ragequitPayload(a: { payee: Address; amount: bigint; label: bigint }): Promise<ExecutionPayload>
	/**
	 * The hub's `exit_public` of `amount` of the sender's public balance of the deployment's token to
	 * `payee`. `a` is read once, at the call.
	 * @throws BridgeClientError `EXIT_WITHOUT_S1`, before anything is read, where the generation settles through the
	 *   policy (`settlesThroughPolicy`): a deployment with a policy signer settles only exits that carry an S1, so the
	 *   client builds no other;
	 *   `SPEND_MISMATCH` naming the refused field in `source`
	 */
	exitPublicPayload(a: { payee: Address; amount: bigint }): Promise<ExecutionPayload>
	/**
	 * The hub's `exit_private` of `amount` of the sender's `label` notes to `payee`, checked against
	 * `path` (built from the registry record and its snapshot, e.g. with `@pp/label-paths`), paid by the
	 * SponsoredFPC. Its ticket is a public exit's (`kind: "public"`, the content type, not an account),
	 * so `exitTickets`, `exitStatus` and `settle` serve it unchanged. At most 8 notes of the label are
	 * spent; the change keeps the label. `a`, path included, is read once, at the call.
	 * @throws BridgeClientError `SPEND_MISMATCH` naming the refused field in `source`;
	 * `STAGE_UNSUPPORTED` when the deployment's hub or token is not this commit's or it has no registry
	 * (`source` `HubClass`, `TokenClass`, `NoRegistry`)
	 */
	exitPrivatePayload(a: ExitPrivateRequest): Promise<ExecutionPayload>
	/** The deployment token's ragequit and public exit tickets from L2 block `fromBlock` on, from chain data alone. */
	exitTickets(a: { payee?: Address; fromBlock?: bigint }): Promise<ExitTicket[]>
	/**
	 * `exitTickets` in two steps, so a caller can keep what is final and read each transaction on its
	 * own: the ticket events from `fromBlock` on, with the node's finalized block read before them.
	 */
	exitTicketEvents(a: { payee?: Address; fromBlock?: bigint }): Promise<{ events: TicketEvent[]; finalized: number }>
	/** One transaction's tickets from its ticket events, as `exitTickets` indexes them. */
	exitTicketsInTx(tx: Hex, group: readonly TicketEvent[]): Promise<ExitTicket[]>
	/**
	 * `proving` until an Outbox root covers the ticket, then `ready`, then `settled` once the portal paid its exit id.
	 * Under a policy co-signer the root must also be there at L1's finalized header, the archive its signer checks.
	 */
	exitStatus(t: ExitTicket): Promise<ExitStatus>
	/** Settles `t` on Ethereum from `l1`, or returns the transaction that already did. */
	settle(t: ExitTicket, l1: WalletClient): Promise<Hash>
	/** Settles tickets of one payee in one Multicall3 transaction; see `settleBatch` for the checks, the plan and the outcomes. */
	settleBatch(tickets: readonly ExitTicket[], l1: WalletClient, onPlan?: (plan: readonly SettlePlan[]) => void): Promise<SettleOutcome[]>
	/** Most tickets `settleBatch` takes here: `MAX_SETTLES` where Multicall3's pinned code is, else 0. */
	settleLimit(): Promise<number>
}

export type ClientIo = {
	reader: SubmitReader & DeploymentReader & ExitReader
	node: ClaimNode & DeploymentNode & ExitNode & ExitPrivateNode & SettleRequestNode
	/** The node the deposit's sponsor checks, in `preflight` and `broadcast`, read: a {@link checkNode} over the same URL. */
	sponsorNode: PreflightNode
	store: KeyValueStore
}

/**
 * A client for the bridge `manifest` names, over its L1 RPC and Aztec node, keeping bridge records in
 * `journal` (sealed; the app passes `localStorage`). Builds no connection and reads nothing until a
 * method is called. `timing` (default {@link LOCAL_TIMING}) bounds the submit and settle receipt
 * waits, past which a sent transaction is reported `UNCERTAIN` and never sent again by itself, and
 * sets the L1 polling interval; it is copied here. `manifest` is `parseStackManifest`'s output: the
 * type alone admits an Aztec address outside the field, which the first read fails on as `RPC_FAILED`.
 * `cosigner` signs each exit a settle sends; without one, such a settle fails with `COSIGNER_MISSING`. A factory
 * (`ExitCosignerFactory`) is called once, after the deployment check first passes, with the client's L1 reader and
 * Aztec node and a frozen copy of the checked deployment (a record of primitives); a result without a `cosignTicket`
 * function fails each status read and settle with `COSIGNER_MISSING`, source `CosignerInvalid`, before anything is
 * sent.
 * @throws RangeError when a `timing` value is not a positive finite number
 * @throws BridgeClientError `DEPLOYMENT_MISMATCH` when the manifest carries no bridge
 */
export function createBridgeClient(a: {
	manifest: StackManifest
	journal: KeyValueStore
	timing?: ClientTiming
	cosigner?: ClientCosigner
}): BridgeClient {
	const timing = clientTiming(a.timing)
	try {
		return bridgeClientOver(a.manifest, clientIo(a.manifest, a.journal, timing), { timing, cosigner: a.cosigner })
	} catch (e) {
		throw translate(e)
	}
}

/** The L1 reader polls at `timing`'s interval, and its block-naming reads outlast a lagging backend. */
export function clientIo(manifest: StackManifest, store: KeyValueStore, timing: ClientTiming = LOCAL_TIMING): ClientIo {
	return {
		reader: l1Reader(manifest.l1Rpc, timing),
		node: bridgeNode(manifest.aztecNode),
		sponsorNode: checkNode(manifest.aztecNode),
		store,
	}
}

/**
 * The client's L1 reader: a lagging backend's answers are retried at the transport, and only there.
 * CCIP-read is off, so the pool's contracts, which another party may control, cannot answer a read with a URL to fetch.
 */
export const l1Reader = (url: string, timing: ClientTiming) =>
	createPublicClient({
		transport: laggingTolerant(boundedHttp(url, { timeout: L1_READ_TIMEOUT_MS }), timing.pollingIntervalMs),
		pollingInterval: timing.pollingIntervalMs,
		ccipRead: false,
	})

/**
 * `build`, or a refusal before anything is read where `manifest`'s generation settles through the policy: a deployment
 * with a policy signer settles only exits that carry an S1, so the client builds no other.
 */
const unlessPolicySigned = (manifest: StackManifest, build: BridgeClient["exitPublicPayload"]): BridgeClient["exitPublicPayload"] =>
	settlesThroughPolicy(manifest) ? () => Promise.reject(new BridgeClientError("EXIT_WITHOUT_S1")) : build

/**
 * `createBridgeClient` over given IO. The manifest's fields are copied here; later changes to it are
 * ignored. Tests pass a short `timing` when a send must end before its transaction mines.
 * @throws RangeError when a `timing` value is not a positive finite number
 */
export function bridgeClientOver(
	manifest: StackManifest,
	io: ClientIo,
	o: { timing?: ClientTiming; cosigner?: ClientCosigner } = {},
): BridgeClient {
	const timing = clientTiming(o.timing)
	const named = namedDeployment(manifest)
	const { reader, node, sponsorNode, store } = io
	const preflights = new Preflights()
	// Kept once it passes; a failed check, a transient read included, runs again on the next call.
	const checked = onceFulfilled(() => verifyDeployment(reader, node, named))
	// Kept once read, and read only once the check passed, so no other chain's answer is kept. An unread
	// code counts as no Multicall3 for that call only, so a batch is offered again once the code reads.
	// Only a batch's entry points wait on it; any other call reads 1.
	const cap = onceFulfilled(() => batchCapOf(reader))
	const deployment = async (batch = false): Promise<ClientDeployment> => {
		const d = await checked()
		return { ...d, maxBatch: batch ? await cap().catch(() => 1) : 1 }
	}
	const { receiptTimeoutMs } = timing
	const submitContext = async (batch = false): Promise<BatchContext> => ({
		deployment: await deployment(batch),
		reader,
		store,
		preflights,
		sponsorCovers: () => assertSponsorCovers(sponsorNode),
		reprove: (s, spend) =>
			prepareBridgeSpend(s, { note: spend.spentCommitment, amount: spend.amount, portal: named.portal, recipient: spend.recipient }),
		receiptTimeoutMs,
	})
	const windows = new FinalWindows()
	const recordsContext = async (): Promise<RecordsContext> => ({ deployment: await deployment(), reader, node, store, windows })
	const exitIo = { reader, node, timing, effects: effectAnchorer(node), windows }
	const exitContext = async (batch = false): Promise<ExitContext> => ({ deployment: await deployment(batch), ...exitIo })
	const exits = <T>(f: (c: ExitContext) => Promise<T>, batch = false) => guarded(async () => f(await exitContext(batch)))
	// Resolved only by the calls that read it, so a factory's unusable result leaves listings and payloads working.
	const cosigner = exitCosignerOf(o.cosigner, async () => ({ deployment: await deployment(), reader, node }))
	const signing = <T>(f: (c: ExitContext) => Promise<T>, batch = false) =>
		exits(async (c) => f({ ...c, cosigner: await cosigner() }), batch)
	// `read` takes the request at the call, before anything awaits: an app that reuses a mutable
	// form object or list would otherwise get a payload or batch other than the one its user
	// confirmed. A read that throws still rejects as the client's error.
	const atCall = <A, T>(read: () => A, run: (a: A) => Promise<T>): Promise<T> => {
		let asCalled: A
		try {
			asCalled = read()
		} catch (e) {
			return Promise.reject(translate(e))
		}
		return run(asCalled)
	}
	// Named reads, not a spread, so a getter-backed form keeps working.
	const payload = <A>(read: () => A, build: (d: ClientDeployment, a: A) => Promise<ExecutionPayload>): Promise<ExecutionPayload> =>
		atCall(read, (a) => guarded(async () => build((await exitContext()).deployment, a)))
	return Object.freeze({
		preflight: async (a) => preflight({ deployment: await deployment(), node: sponsorNode, preflights }, a),
		checkSponsor: (feeLimit) =>
			guarded(async () => {
				await deployment()
				// Through `node` and its retries: this check can run after a deposit, where ending at one stalled read
				// would abandon the claim.
				await assertSponsorHolds(node, feeLimit)
			}),
		submit: (spend, l1, s, o) => submit(submitContext, spend, l1, s, o),
		submitBatch: (spends, l1, s, o) => submitBatch(() => submitContext(true), spends, l1, s, o),
		batchLimits: () =>
			guarded(async () => {
				const d = await deployment(true)
				return { maxBatch: d.maxBatch }
			}),
		waitClaimable: async (r, o) => {
			await abortable(deployment(), o?.signal).catch((e: unknown) => {
				throw translate(e)
			})
			return waitClaimable(node, r, o)
		},
		claimPayload: async (s, r) => claimPayload(await deployment(), s, r),
		claimCall: async (s, r) => claimCall(await deployment(), s, r),
		claimInput: async (s, r) => claimInputOf(await deployment(), s, r),
		recover: async (s, recipient) => recover(await recordsContext(), s, recipient),
		records: async (s) => records(await recordsContext(), s),
		ragequitPayload: (a) => payload(() => ({ payee: a.payee, amount: a.amount, label: a.label }), ragequitPayload),
		exitPublicPayload: unlessPolicySigned(manifest, (a) => payload(() => ({ payee: a.payee, amount: a.amount }), exitPublicPayload)),
		exitPrivatePayload: (a) =>
			payload(
				() => {
					const p = a.path
					return {
						payee: a.payee,
						amount: a.amount,
						label: a.label,
						path: { index: p.index, depth: p.depth, siblings: [...p.siblings] },
					}
				},
				(deployment, x) => exitPrivatePayload({ deployment, node }, x),
			),
		exitTickets: (a) => exits((c) => exitTickets(c, a)),
		exitTicketEvents: (a) => exits((c) => exitTicketEvents(c, a)),
		exitTicketsInTx: (tx, group) => exits((c) => exitTicketsInTx(c, tx, group)),
		exitStatus: (t) => signing((c) => exitStatus(exitReads(c), t)),
		settle: (t, l1) => signing((c) => settle(c, t, l1)),
		settleBatch: (tickets, l1, onPlan) =>
			atCall(
				() => tickets.map((t) => ({ ...t })),
				(own) => signing((c) => settleBatch(c, own, l1, onPlan), true),
			),
		settleLimit: () => exits(async (c) => (c.deployment.maxBatch > 1 ? MAX_SETTLES : 0), true),
	} satisfies BridgeClient)
}
