/**
 * The ragequit of a build whose manifest names the enclave signer; every other build bundles `ragequit-s1.stub.ts`, and
 * its ragequit goes out through the exits adapter. Here the wallet builds the sponsored `Hub.ragequit`, its validity
 * request and their seal (`sealSpendRequest`). The page checks the payload against its intent and the anchor against its
 * own node, has the enclave sign the request through the signer's front, checks the S1 against what it asked, and sends
 * the wallet's payload with the S1 published. The page never simulates, and no step before that send sends anything.
 */
import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { ExecutionPayload } from "@aztec-labs/aztec.js/tx"
import { ExecutionPayloadSchema } from "@aztec-labs/aztec.js/wallet"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { withOneOutputSeed } from "@pp/bridge-core"
import { PolicySignerRefused, signValiditySealed } from "@pp/bridge-core/policy-signer"
import { ragequitCalls } from "@pp/bridge-core/ragequit-payload"
import { type AnchorNode, publishedSpendS1, type SpendS1Expectation, type ValidityLink, withS1 } from "@pp/bridge-core/validity-request"
import { type SealSpendResult, SPEND_SEAL_REQUEST } from "@pp/bridge-core/wallet-schema"
import { ragequitContentV1 } from "@pp/bridge-spec"
import { linkHashV1 } from "@pp/bridge-spec/aztec/link"
import { l2ToL1MessageHash } from "@pp/bridge-spec/cosign"
import { type Address, type Hex, hexToBytes, type PublicClient } from "viem"
import type { StackManifestJson } from "../../build/target"
import { type CapabilityTargets, registeredBy, requiredScopes } from "../capabilities"
import { ragequitChunks } from "../chunks"
import { BridgeFailure, jsonString, type SpendCode, spendRefusalCode } from "../errors"
import type { AztecPort, AztecSendHooks, Deployment } from "../ports"
import type { AztecAddress } from "../stack-types"
import type { WalletKind } from "../wallet/types"
import { type AztecDeps, boundTo, feePayerEmpty, registerScoped, sendThroughWallet } from "./aztec"
import { asSealFailure, type EnclaveSealer, type SealerEnclave } from "./claim-s1"

/** In every build whose manifest names the enclave signer and in no other: the bundle check's positive control. */
export const RAGEQUIT_S1_SENTINEL = "pp-ragequit-s1:signer-builds-only"

type Ragequit = AztecPort["ragequit"]
type Exit = Parameters<Ragequit>[1]
type SealedSpend = Extract<SealSpendResult, { ok: true }>
type Header = NonNullable<Awaited<ReturnType<AnchorNode["getBlockData"]>>>["header"]

export interface RagequitDeps {
	/** The claims' sealer, whose signer check, verdict, link and front a ragequit shares; none on a build without one. */
	sealer: Pick<EnclaveSealer, "enclave"> | undefined
	aztec: AztecDeps
	/** The deployment: the scopes a ragequit needs, the payload it calls and the fee payer it reads. */
	targets: CapabilityTargets & Pick<Deployment, "portal">
	/** A label's note values as the connected wallet reports them when called. */
	notes: AztecPort["notesByLabel"]
	reads: Pick<PublicClient, "readContract">
}

/** The page's ragequit where the wallet seals it, and the drop of the output seed it keeps for a repeat. */
export interface SealedRagequit {
	ragequit: Ragequit
	/**
	 * Drops the kept output seed, so the next ragequit, whatever its intent, draws a new one; one under way stops with
	 * `CONTEXT_CHANGED` before the wallet's seal or, if that has begun, before the signing request: nothing sent and no
	 * seed kept.
	 */
	forget(): void
}

/** Tests replace the signing request, the S1's check, its publication and the send. */
export type RagequitSeams = {
	sign?: typeof signValiditySealed
	publish?: typeof publishedSpendS1
	withS1?: typeof withS1
	send?: typeof sendThroughWallet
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
 * `sendThroughWallet`'s `unsent` for a ragequit: the failure a send refusal of the kit's test wallet (wallet-sdk 6.0.0's
 * iframe transport, kind `web`) proves sent nothing, the wallet's fixed text being exactly one of `REFUSED_SENDS`; any
 * other failure, and every failure of another kind of wallet, may have gone out.
 */
export async function spendUnsent(err: unknown, kind: WalletKind): Promise<BridgeFailure | undefined> {
	if (kind !== "web" || typeof err !== "object" || err === null) return undefined
	const message = jsonString((err as { message?: unknown }).message)
	return message !== null && REFUSED_SENDS.has(message) ? new BridgeFailure(message as SpendCode) : undefined
}

/** The page's node holds another block at the wallet's anchor, or none: the request was built on a chain it does not see. */
class AnchorStale extends BridgeFailure {
	constructor() {
		super("RPC_INCONSISTENT")
		this.name = "AnchorStale"
	}
}

/** A pre-send failure as the page names it: the enclave's limit for these notes in a ragequit's words, else as a seal's. */
function asSpendFailure(err: unknown): unknown {
	if (err instanceof PolicySignerRefused && err.code === "CAP_REACHED") return new BridgeFailure("RAGEQUIT_CAP_REACHED")
	return asSealFailure(err)
}

/**
 * One intent's output seed at a time, kept until a send of it is handed to the wallet, a stale anchor, another intent, or
 * the page's `clear`, which also ends every attempt begun before it.
 */
function seedKeeper() {
	let kept: { key: string; seed: Fr } | undefined
	let generation = 0
	/** @throws BridgeFailure `CONTEXT_CHANGED` once a `clear` ended generation `begun` */
	const live = (begun: number): void => {
		if (begun !== generation) throw new BridgeFailure("CONTEXT_CHANGED")
	}
	return {
		/** The generation an attempt begins in, until the next `clear`. */
		generation: () => generation,
		live,
		/**
		 * `key`'s kept seed, drawn and kept if none is.
		 * @throws BridgeFailure `CONTEXT_CHANGED` once a `clear` ended generation `begun`: its attempt keeps no seed
		 */
		seedFor(key: string, begun: number): Fr {
			live(begun)
			if (kept?.key !== key) kept = { key, seed: Fr.random() }
			return kept.seed
		},
		/** Drops `key`'s kept seed, unless a `clear` ended generation `begun`: the seed kept now is a newer attempt's. */
		drop(key: string, begun: number) {
			if (begun === generation && kept?.key === key) kept = undefined
		},
		clear() {
			kept = undefined
			generation++
		},
	}
}

const word = (v: bigint): Hex => `0x${v.toString(16).padStart(64, "0")}`

/** The intent `SpendIntentV1Schema` reads: one exit, and the seed the page keeps for it. */
const intentOf = (from: AztecAddress, exit: Exit, seed: Fr): string =>
	JSON.stringify({
		v: 1,
		kind: "ragequit",
		from,
		exits: [{ payee: exit.payee, amount: exit.amount.toString(), label: word(exit.label) }],
		outputSeed: seed.toString(),
	})

/** `p` as the SDK's `ExecutionPayload` schema writes it back, so two payloads compare field by field. */
const wireOf = async (p: ExecutionPayload): Promise<string> =>
	jsonStringify(await ExecutionPayloadSchema.parseAsync(JSON.parse(jsonStringify(p))))

/**
 * The wallet's payload once it is exactly the one the page builds for the intent: the canonical SponsoredFPC's
 * `sponsor_unconditionally` and the hub's `ragequit` of the intent's exit, that FPC as fee payer, the token's output seed
 * carrying the intent's seed as its one capsule, and no auth witness or extra hashed args.
 * @throws BridgeFailure `SPEND_MISMATCH` for any other
 */
async function intended(tx: SealedSpend["tx"], d: RagequitDeps["targets"], exit: Exit, seed: Fr): Promise<ExecutionPayload> {
	const built = new ExecutionPayload(tx.calls, tx.authWitnesses, tx.capsules, tx.extraHashedArgs, tx.feePayer)
	const expected = withOneOutputSeed(await ragequitCalls(d, exit), SdkAddress.fromStringUnsafe(d.token), seed)
	if ((await wireOf(built)) !== (await wireOf(expected))) throw new BridgeFailure("SPEND_MISMATCH")
	return built
}

/**
 * The header at the wallet's anchor, from the page's node, once it hashes to the anchor's hash.
 * @throws BridgeFailure `RPC_FAILED` for a failed read; `AnchorStale` for another block there, or none
 */
async function anchorHeader(node: AnchorNode, anchor: SealedSpend["anchor"]): Promise<Header> {
	const read = await node
		.getBlockData({ number: BlockNumber(anchor.number) })
		.catch(() => Promise.reject(new BridgeFailure("RPC_FAILED")))
	const header = read?.header
	if (header?.getBlockNumber() !== anchor.number || (await header.hash()).toString() !== anchor.hash) throw new AnchorStale()
	return header
}

/** What the page asks of the S1: the enclave it sealed to, the link, the wallet's anchor and the exit's message. */
function expectation(link: ValidityLink, tee: Address, anchorHash: Hex, exit: Exit): SpendS1Expectation {
	const { hub, rollupVersion, portal, chainId } = link.core
	const content = ragequitContentV1({ payee: exit.payee, amount: exit.amount, label: exit.label })
	const message = l2ToL1MessageHash({ hub, rollupVersion, portal, chainId, content })
	return { kind: "ragequit", tee, linkHash: linkHashV1(link.core), anchorHash, exitMessageHashes: [message] }
}

/**
 * The enclave's S1 for the sealed request, once `publishedSpendS1` holds it to `expect`. A failure here reaches the
 * page's verdict as a claim's signing step does: a signer gone, or signing with a key the registry does not hold.
 */
async function signedS1(
	e: SealerEnclave,
	sealed: SealedSpend,
	link: ValidityLink,
	expect: SpendS1Expectation,
	d: RagequitDeps,
	o: RagequitSeams,
) {
	const step = e.signing()
	try {
		const request = { payload: hexToBytes(sealed.payload as Hex), responseKey: hexToBytes(sealed.responseKey as Hex) }
		const answer = await (o.sign ?? signValiditySealed)(step.signer, request)
		if (!answer.ok) throw new PolicySignerRefused(answer.error)
		return await (o.publish ?? publishedSpendS1)(d.reads, link.core.teeRegistry, answer.result, expect)
	} catch (err) {
		step.failed(err)
		throw err
	}
}

/**
 * Steps before the wallet builds anything: the connection, so the notes are read from its wallet and no other's; the one
 * exact chunk of them; the page's signer check, whose refusal no failed link read can stand in for; the link; then the
 * connection again, its grant, the registrations and the fee payer's balance.
 */
async function admitted(d: RagequitDeps, e: SealerEnclave, from: AztecAddress, exit: Exit, epoch: number) {
	boundTo(d.aztec, epoch)
	const [chunk, ...more] = ragequitChunks(await d.notes(from, exit.label), exit.amount)
	if (chunk === undefined || more.length > 0) throw new BridgeFailure("NO_EXACT_CHUNKS")
	const tee = await e.tee()
	const link = await e.link()
	const held = boundTo(d.aztec, epoch)
	if (!held.grant.accounts.includes(from)) throw new BridgeFailure("RECIPIENT_NOT_IN_WALLET")
	if (!requiredScopes("ragequit", d.targets).every((k) => held.grant.scopes.has(k))) throw new BridgeFailure("NOT_GRANTED")
	await registerScoped(d.aztec, held, registeredBy("ragequit"))
	if (await feePayerEmpty(d.aztec.node, SdkAddress.fromStringUnsafe(d.targets.sponsoredFpc))) throw new BridgeFailure("SPONSOR_EMPTY")
	return { tee, link }
}

/** The wallet's build and seal of `intent` to `tee`, through connection `epoch`'s wallet. */
async function sealedSpend(d: AztecDeps, epoch: number, intent: string, tee: Address): Promise<SealedSpend> {
	const wallet = boundTo(d, epoch).wallet as unknown as SpendSealing
	let answer: SealSpendResult
	try {
		answer = await wallet.sealSpendRequest(intent, tee)
	} catch (err) {
		throw sealCallFailure(err)
	}
	if (!answer.ok) throw new BridgeFailure(spendRefusalCode(answer.refusal))
	return answer
}

/**
 * The page's ragequit through the wallet's seal and the enclave signer. A repeat of the same exit from the same account,
 * through the same connection, keeps its output seed until a send of it is handed to the wallet, so the wallet answers it
 * from the spend it kept and the enclave from memory, without counting another of the few signatures each note has; a
 * stale anchor draws a new one.
 * @throws before the handoff, BridgeFailure: `NO_EXACT_CHUNKS`; a `ClaimS1Code` from the signer check or signing step,
 *   or `RAGEQUIT_CAP_REACHED`; `CONTEXT_CHANGED`, `RECIPIENT_NOT_IN_WALLET`, `NOT_GRANTED` or `SPONSOR_EMPTY`; a
 *   `SpendCode` from the wallet's seal; `SPEND_MISMATCH` for a payload other than the intent's; `RPC_INCONSISTENT` for an
 *   anchor the page's node does not hold; any other as `asSealFailure`. Past it, as `sendThroughWallet`, with
 *   `NothingSent` over the wallet's send refusals (`spendUnsent`)
 */
export function ragequitS1(d: RagequitDeps & { sealer: Pick<EnclaveSealer, "enclave"> }, o: RagequitSeams = {}): SealedRagequit {
	const { enclave } = d.sealer
	const seeds = seedKeeper()
	const token = SdkAddress.fromStringUnsafe(d.targets.token)

	async function prepared(from: AztecAddress, exit: Exit, epoch: number, key: string, begun: number): Promise<ExecutionPayload> {
		const { tee, link } = await admitted(d, enclave, from, exit, epoch)
		// No await between this and the wallet's seal, so an attempt `forget` ended meanwhile asks the wallet nothing.
		const seed = seeds.seedFor(key, begun)
		const sealed = await sealedSpend(d.aztec, epoch, intentOf(from, exit, seed), tee)
		// The wallet's seal can wait on its user; a `forget` meanwhile must not cost one of the enclave's signatures.
		seeds.live(begun)
		const built = await intended(sealed.tx, d.targets, exit, seed)
		const header = await anchorHeader(enclave.node, sealed.anchor).catch((err: unknown) => {
			if (err instanceof AnchorStale) seeds.drop(key, begun)
			throw err
		})
		const s1 = await signedS1(enclave, sealed, link, expectation(link, tee, sealed.anchor.hash, exit), d, o)
		boundTo(d.aztec, epoch)
		return (o.withS1 ?? withS1)(built, token, s1, header)
	}

	const ragequit: Ragequit = async (from, exit, on: AztecSendHooks) => {
		const key = [on.epoch, from, exit.payee, exit.label, exit.amount].join(":")
		const begun = seeds.generation()
		const payload = await prepared(from, exit, on.epoch, key, begun).catch((err: unknown) => Promise.reject(asSpendFailure(err)))
		return (o.send ?? sendThroughWallet)(d.aztec, {
			epoch: on.epoch,
			from,
			payload,
			contracts: registeredBy("ragequit"),
			handoff() {
				on.handoff()
				seeds.drop(key, begun)
			},
			sent: () => on.sent?.(),
			unsent: spendUnsent,
		})
	}
	return { ragequit, forget: () => seeds.clear() }
}

/**
 * The page's ragequit for the build's manifest as its target carries it; `undefined` when it names no signer, where the
 * exits adapter sends it.
 * @throws Error when the manifest names a signer and the build bundled no claims sealer
 */
export function ragequitS1For(json: StackManifestJson, d: RagequitDeps, o?: RagequitSeams): SealedRagequit | undefined {
	if (!json.bridge.signer) return undefined
	const { sealer } = d
	if (sealer === undefined) throw new Error(`${RAGEQUIT_S1_SENTINEL}: the manifest names a signer and the build bundled no claims sealer`)
	return ragequitS1({ ...d, sealer }, o)
}
