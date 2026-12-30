/**
 * What a spend the wallet builds and seals (`sealSpendRequest`) goes through on the page, whatever the spend: the call
 * and its failures, the anchor's check against the page's own node, the enclave's signature held to what the page asked,
 * and the wallet's send refusals. Only the modules of a build whose manifest names the enclave signer import it.
 */
import type { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { ExecutionPayload } from "@aztec-labs/aztec.js/tx"
import { ExecutionPayloadSchema } from "@aztec-labs/aztec.js/wallet"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { PolicySignerRefused, signValiditySealed } from "@pp/bridge-core/policy-signer"
import {
	type AnchorNode,
	publishedSpendS1,
	type SpendS1Expectation,
	signerInAnchor,
	type ValidityLink,
	ValidityRequestError,
	withS1,
} from "@pp/bridge-core/validity-request"
import { type SealSpendResult, SPEND_SEAL_REQUEST } from "@pp/bridge-core/wallet-schema"
import type { ValidityV1 } from "@pp/bridge-spec/aztec/validity"
import { SPEND_WINDOW } from "@pp/label-paths"
import { type Address, type Hex, hexToBytes, type PublicClient } from "viem"
import type { AppContract } from "../capabilities"
import { BridgeFailure, jsonString, type SpendCode, spendRefusalCode } from "../errors"
import type { IntentHooks, Sent } from "../ports"
import type { AztecAddress } from "../stack-types"
import type { WalletKind } from "../wallet/types"
import { type AztecDeps, boundTo, sendThroughWallet } from "./aztec"
import { stopForVerdict } from "../signer-verdict"
import type { SealerEnclave } from "./claim-s1"

/**
 * One attempt at a spend of the intent `key` names: `live` while neither the page (its `IntentHooks.live`) nor the
 * keeper (`clear`) has dropped the intent since the attempt began.
 */
export interface SpendAttempt {
	/** @throws BridgeFailure `CONTEXT_CHANGED` once the attempt is no longer live: it keeps no seed and asks nothing more */
	check(): void
	/**
	 * The intent's kept output seed, drawn and kept if none is.
	 * @throws BridgeFailure `CONTEXT_CHANGED` as `check`
	 */
	seed(): Fr
	/** Drops the intent's kept seed while the attempt is live; once it is not, the seed kept is a newer attempt's. */
	drop(): void
}

/**
 * One intent's output seed at a time, kept until a send of it is handed to the wallet, a stale anchor, another intent, or
 * the page's `clear`, which also ends every attempt begun before it.
 */
export function seedKeeper() {
	let kept: { key: string; seed: Fr } | undefined
	let generation = 0
	return {
		/** An attempt at `key`'s intent, begun now, which also ends once `page` reads false. */
		attempt(key: string, page: () => boolean): SpendAttempt {
			const begun = generation
			const live = () => begun === generation && page()
			const check = () => {
				if (!live()) throw new BridgeFailure("CONTEXT_CHANGED")
			}
			return {
				check,
				seed() {
					check()
					if (kept?.key !== key) kept = { key, seed: Fr.random() }
					return kept.seed
				},
				drop() {
					if (live() && kept?.key === key) kept = undefined
				},
			}
		},
		clear() {
			kept = undefined
			generation++
		},
	}
}

/** `v` as the intent's 32-byte lower-case word. */
export const word = (v: bigint): Hex => `0x${v.toString(16).padStart(64, "0")}`

/** The wallet's answer to a seal it made. */
export type SealedSpend = Extract<SealSpendResult, { ok: true }>
type Header = NonNullable<Awaited<ReturnType<AnchorNode["getBlockData"]>>>["header"]

/** Tests replace the signing request and the S1's check and publication. */
export type SpendSeams = {
	sign?: typeof signValiditySealed
	publish?: typeof publishedSpendS1
}

/** A wallet that answers the method `registerWalletSchema` adds; the SDK's proxy checks the answer against its schema. */
type SpendSealing = { sealSpendRequest(intent: string, tee: string): Promise<SealSpendResult> }

/** What a wallet without the method answers, decoded: the SDK's iframe handler's, and the kit's `plain` wallet's. */
const MISSING: ReadonlySet<string> = new Set([
	`Unknown wallet method: ${SPEND_SEAL_REQUEST}`,
	`Unsupported wallet method: ${SPEND_SEAL_REQUEST}`,
])

/**
 * A failed `sealSpendRequest` call as the page names it: `SPEND_SEAL_MISSING` when the wallet lacks the method, else
 * `SPEND_SEAL_FAILED`; nothing was sent either way. wallet-sdk 6.0.0's iframe and extension transports both throw
 * `new Error(jsonStringify(error))` over what the wallet answered, so the absence is matched exactly on that decoded
 * text, whichever transport carried it.
 */
export function sealCallFailure(err: unknown): BridgeFailure {
	const message = typeof err === "object" && err !== null ? jsonString((err as { message?: unknown }).message) : null
	return new BridgeFailure(message !== null && MISSING.has(message) ? "SPEND_SEAL_MISSING" : "SPEND_SEAL_FAILED")
}

/** The wallet's send refusals that sent nothing. `SPEND_SEND_UNCERTAIN` may follow a broadcast, so it is not one. */
const REFUSED_SENDS: ReadonlySet<string> = new Set<SpendCode>(["SPEND_SEND_REFUSED", "SPEND_EXIT_UNSUPPORTED", "SPEND_WALLET_STUCK"])

/**
 * `sendThroughWallet`'s `unsent` for a spend the wallet sealed: the failure a send refusal of the kit's test wallet (wallet-sdk 6.0.0's
 * iframe transport, kind `web`) proves sent nothing, the wallet's fixed text being exactly one of `REFUSED_SENDS`; any
 * other failure, and every failure of another kind of wallet, may have gone out.
 */
export async function spendUnsent(err: unknown, kind: WalletKind): Promise<BridgeFailure | undefined> {
	if (kind !== "web" || typeof err !== "object" || err === null) return undefined
	const message = jsonString((err as { message?: unknown }).message)
	return message !== null && REFUSED_SENDS.has(message) ? new BridgeFailure(message as SpendCode) : undefined
}

/** The page's node holds another block at the wallet's anchor, or none: the request was built on a chain it does not see. */
export class AnchorStale extends BridgeFailure {
	constructor() {
		super("RPC_INCONSISTENT")
		this.name = "AnchorStale"
	}
}

/** `p` as the SDK's `ExecutionPayload` schema writes it back, so two payloads compare field by field. */
export const wireOf = async (p: ExecutionPayload): Promise<string> =>
	jsonStringify(await ExecutionPayloadSchema.parseAsync(JSON.parse(jsonStringify(p))))

/**
 * The header at the wallet's anchor, from the page's node, once it hashes to the anchor's hash.
 * @throws BridgeFailure `RPC_FAILED` for a failed read; `AnchorStale` for another block there, or none
 */
export async function anchorHeader(node: AnchorNode, anchor: SealedSpend["anchor"]): Promise<Header> {
	const read = await node
		.getBlockData({ number: BlockNumber(anchor.number) })
		.catch(() => Promise.reject(new BridgeFailure("RPC_FAILED")))
	const header = read?.header
	if (header?.getBlockNumber() !== anchor.number || (await header.hash()).toString() !== anchor.hash) throw new AnchorStale()
	return header
}

/**
 * The enclave's S1 for the sealed request, once `publishedSpendS1` holds it to `expect`, published at the registration
 * leaf the check before it read. The enclave is asked only once the L1→L2 tree at the wallet's anchor, `header`, holds
 * its key's registration (`signerInAnchor`); until then the attempt drops the intent's seed, so a retry is sealed again
 * at a new anchor, and a failed read of the registry is `RPC_FAILED`, as a failed read of the anchor is. A signer gone
 * at the signing step reaches the page's verdict as a claim's does, and a verdict another step wrote since the spend's
 * own check asks the enclave nothing (`stopForVerdict`).
 */
export async function signedS1(
	e: SealerEnclave,
	sealed: SealedSpend,
	header: Header,
	link: ValidityLink,
	expect: SpendS1Expectation,
	reads: Pick<PublicClient, "readContract">,
	attempt: Pick<SpendAttempt, "check" | "drop">,
	o: SpendSeams,
): Promise<ValidityV1> {
	attempt.check()
	const leaf = await signerInAnchor(reads, link.core.teeRegistry, expect.tee, header).catch((err: unknown) => {
		attempt.check()
		if (!(err instanceof ValidityRequestError)) throw new BridgeFailure("RPC_FAILED")
		if (err.code === "SIGNER_NOT_IN_ANCHOR") attempt.drop()
		throw err
	})
	// The checks between the seal and here await; a drop of the intent meanwhile must not cost one of these signatures,
	// nor may a verdict another step wrote on the signer meanwhile.
	attempt.check()
	stopForVerdict(e)
	const step = e.signing()
	try {
		const request = { payload: hexToBytes(sealed.payload as Hex), responseKey: hexToBytes(sealed.responseKey as Hex) }
		const answer = await (o.sign ?? signValiditySealed)(step.signer, request)
		if (!answer.ok) throw new PolicySignerRefused(answer.error)
		return await (o.publish ?? publishedSpendS1)(leaf, answer.result, expect)
	} catch (err) {
		step.failed(err)
		// A drop while the enclave was asked outranks its answer, which would explain a send already dropped.
		attempt.check()
		throw err
	}
}

/** A sealed spend the page has checked up to the enclave's answer. */
export type SealedReady = {
	sealed: SealedSpend
	/** The wallet's payload, once it is exactly the intent's. */
	built: ExecutionPayload
	/** The header at the wallet's anchor, as the page's node holds it (`anchorHeader`). */
	header: Header
	link: ValidityLink
	expect: SpendS1Expectation
}

/** Where a sealed spend goes and how its failures read. */
export type SealedSendTo = {
	epoch: number
	from: AztecAddress
	/** The contracts the payload's calls run: its action's `registeredBy`. */
	contracts: readonly AppContract[]
	/** The token whose capsule carries the S1. */
	token: SdkAddress
	on: Pick<IntentHooks, "handoff" | "sent">
	/** A failure before the handoff, the enclave's refusals among them, as the page names it. */
	refused(err: unknown): unknown
}

/** Tests replace the signing request, the S1's check and publication, and the send. */
export type SendSeams = SpendSeams & {
	withS1?: typeof withS1
	send?: typeof sendThroughWallet
}

/** What the enclave's hourly limit for a spend's notes reads as, by the kind of spend. */
export type CapCode = "RAGEQUIT_CAP_REACHED" | "SEND_CAP_REACHED" | "EXIT_CAP_REACHED"

/** The enclave's hourly limit for these notes, which every kind of spend shares, as `code`; any other failure as it is. */
export const cappedAs = (err: unknown, code: CapCode): unknown =>
	err instanceof PolicySignerRefused && err.code === "CAP_REACHED" ? new BridgeFailure(code) : err

/**
 * The one place the page opens and checks the enclave's answer to a sealed spend: once the L1→L2 tree at
 * `ready.header` holds the enclave key's registration, the enclave signs `ready.sealed` through `e`'s front, the S1 is
 * held to `ready.expect` (`signedS1`), published into the wallet's payload (`withS1`), and the payload goes out through
 * the wallet. The token makes a screened S1's transaction expire `SPEND_WINDOW` after its
 * anchor, so that bound stands in for the deadline the node's pool did not give; a ragequit's S1 sets none.
 * @throws before the handoff, `to.refused` of the signing step's or the publication's failure, and at it, the code of a
 *   verdict on the signer written since the spend's own check (`stopForVerdict`), which sends nothing; past it, as
 *   `sendThroughWallet`, with `NothingSent` over the wallet's send refusals (`spendUnsent`)
 */
export async function sendSealed(
	d: { aztec: AztecDeps; reads: Pick<PublicClient, "readContract"> },
	e: SealerEnclave,
	ready: SealedReady,
	to: SealedSendTo,
	attempt: SpendAttempt,
	o: SendSeams,
): Promise<Sent> {
	const published = async () => {
		const s1 = await signedS1(e, ready.sealed, ready.header, ready.link, ready.expect, d.reads, attempt, o)
		boundTo(d.aztec, to.epoch)
		return (o.withS1 ?? withS1)(ready.built, to.token, s1, ready.header)
	}
	const payload = await published().catch((err: unknown) => Promise.reject(to.refused(err)))
	const sent = await (o.send ?? sendThroughWallet)(d.aztec, {
		epoch: to.epoch,
		from: to.from,
		payload,
		contracts: to.contracts,
		handoff() {
			// Before the page's own hook, so an attempt dropped after its signing request, or a verdict on the signer written
			// since, reads as nothing sent.
			attempt.check()
			stopForVerdict(e)
			to.on.handoff()
			attempt.drop()
		},
		sent: () => to.on.sent?.(),
		unsent: spendUnsent,
	})
	if (sent.expiresAt !== undefined || ready.expect.kind !== "screened") return sent
	return { ...sent, expiresAt: ready.header.globalVariables.timestamp + SPEND_WINDOW }
}

/** The wallet's build and seal of `intent` to `tee`, through connection `epoch`'s wallet. */
export async function sealedSpend(
	d: AztecDeps,
	epoch: number,
	intent: string,
	tee: Address,
	attempt: Pick<SpendAttempt, "check">,
): Promise<SealedSpend> {
	const wallet = boundTo(d, epoch).wallet as unknown as SpendSealing
	let answer: SealSpendResult | BridgeFailure
	try {
		answer = await wallet.sealSpendRequest(intent, tee)
	} catch (err) {
		// A throw before the call returns a promise included, as a wallet without the method makes.
		answer = sealCallFailure(err)
	}
	// The seal can wait on the wallet's user; a drop of the intent meanwhile ends the attempt here, whatever it answered.
	attempt.check()
	if (answer instanceof BridgeFailure) throw answer
	if (!answer.ok) throw new BridgeFailure(spendRefusalCode(answer.refusal))
	return answer
}
