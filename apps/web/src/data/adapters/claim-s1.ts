/**
 * The claims S1 of a build whose manifest names the enclave signer; every other build bundles `claim-s1.stub.ts`. The
 * page never simulates: it anchors each claim transaction's request a little behind the node's tip, seals it to the
 * enclave key the generation's pin reads from L1, has the enclave sign it through the signer's front, and publishes
 * the S1 with the token's `emit_validity` after the claims.
 */
import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { ExecutionPayload } from "@aztec-labs/aztec.js/tx"
import {
	type BridgeClient,
	type BridgeReceipt,
	type BridgeSession,
	type DiscoveryPinWallet,
	parseStackManifest,
	pinDiscovery,
	type StackManifest,
	withOneOutputSeed,
} from "@pp/bridge-core"
import { rollupEndpointsOf } from "@pp/bridge-core/generation-bindings"
import { bridgeNode } from "@pp/bridge-core/node-transport"
import { httpSigner, PolicySignerRefused, type SignerTransport, SignerUnreachable, signerAddress } from "@pp/bridge-core/policy-signer"
import { readTeePin, type TeePinRefusal, teePinInputOf } from "@pp/bridge-core/tee-pin"
import {
	type AnchorNode,
	type ClaimsWithS1Input,
	claimsAnchor,
	claimsWithS1,
	S1AnchorStale,
	type ValidityLink,
	type ValidityRequestFailure,
	ValidityRequestError,
	validityLinkOf,
	withS1Anchor,
} from "@pp/bridge-core/validity-request"
import type { Address, PublicClient } from "viem"
import type { StackManifestJson } from "../../build/target"
import { BridgeFailure, type ClaimS1Code, codeOf, jsonString, type UiCode } from "../errors"
import type { Timer } from "../ports"
import { type SignerVerdict, type SignerWatch, signerCheck, stopForVerdict } from "../signer-verdict"
import { browserTimer } from "../timer"
import { loadOnce } from "../lazy"
import { claimKey } from "../receipt"
import type { AztecAddress } from "../stack-types"
import type { WalletKind } from "../wallet/types"

/** In every build whose manifest names the enclave signer and in no other: the bundle check's positive control. */
export const CLAIM_S1_SENTINEL = "pp-claim-s1:signer-builds-only"

type Anchor = Awaited<ReturnType<typeof claimsAnchor>>
type Node = ClaimsWithS1Input["node"] & Parameters<typeof validityLinkOf>[0]["node"] & Parameters<typeof rollupEndpointsOf>[0]

export interface ClaimToSeal {
	client: Pick<BridgeClient, "claimInput">
	session: BridgeSession
	/** The claims, in the order `claims` calls them. */
	receipts: readonly BridgeReceipt[]
	recipient: AztecAddress
	/** One transaction of their claim calls, paid by the SponsoredFPC. */
	claims: ExecutionPayload
}

export interface ClaimSealer {
	/**
	 * Asks the signer's front for the enclave's key and reads it against the pin, as every seal does first, and seals
	 * nothing. A front that does not admit this page's origin fails it as one that is down does: a browser shows the page
	 * neither apart.
	 * @throws BridgeFailure with a `ClaimS1Code`, `RPC_FAILED`, `DEPLOYMENT_MISMATCH` or `NOT_SENT`
	 */
	ready(): Promise<void>
	/**
	 * `c.claims` with one output seed and the enclave's S1 for them. Until a send of them lands (`landed`), a repeat for
	 * the same receipts, in the same order, and recipient reuses the first one's seed and anchor, so the enclave answers it
	 * from memory without counting another of the few attempts each claim has; concurrent seals of them share it too.
	 * The seed and anchor are drawn again only once the node no longer holds the claims' messages at that anchor, or that
	 * anchor's L1→L2 tree does not hold the enclave key's registration yet, which is checked before the enclave is asked.
	 * @throws BridgeFailure with a `ClaimS1Code`, `RPC_FAILED`, `RPC_INCONSISTENT`, `DEPLOYMENT_MISMATCH`, the code of a
	 *   failed bridge read, or `NOT_SENT`; nothing is sent
	 */
	seal(c: ClaimToSeal): Promise<ExecutionPayload>
	/** Forgets the seed and anchor of the claims of `receipts` to `recipient`, once a send of them landed. */
	landed(recipient: AztecAddress, receipts: readonly BridgeReceipt[]): void
	/**
	 * Forgets every kept seed and anchor, as Forget this device does: a seal under way keeps the one it took, and a
	 * later seal of the same claims draws new ones.
	 */
	forget(): void
	/** For `sendThroughWallet`: `staleAnchor`. */
	unsent(err: unknown, kind: WalletKind): Promise<BridgeFailure | undefined>
	/**
	 * The write that pins a wallet's discovery of the token to the link its claims' S1s carry, so the wallet keeps a
	 * protected note only under such an S1; again for the same link it changes nothing. The link is read here, the
	 * wallet only by the write.
	 * @throws BridgeFailure `RPC_INCONSISTENT` or `DEPLOYMENT_MISMATCH` when the link does not derive, any other failure
	 *   as it is; the write throws `DiscoveryPinError` (a `PinCode`) or the wallet's failure
	 */
	pinner(): Promise<(wallet: DiscoveryPinWallet) => Promise<void>>
	/**
	 * The page's verdict from every key read here, `ready`'s and each seal's, which are one check, never two at once, and
	 * from a seal's signing step where the signer was gone.
	 */
	readonly watch: SignerWatch
}

/** The claims sealer, and what a ragequit the wallet seals shares with its claims. */
export interface EnclaveSealer extends ClaimSealer {
	readonly enclave: SealerEnclave
}

/** The claims sealer's parts a ragequit the wallet seals (`#ragequit-s1`) goes through. */
export interface SealerEnclave {
	/**
	 * The enclave's L1 address, from the page's one signer check, the one `ready` runs.
	 * @throws as `ready`
	 */
	tee(): Promise<Address>
	/**
	 * The link every validity request of the deployment carries, read once as the claims' is.
	 * @throws BridgeFailure `RPC_INCONSISTENT` or `DEPLOYMENT_MISMATCH` when it does not derive; any other failure as it is
	 */
	link(): Promise<ValidityLink>
	/**
	 * One signing step: the signer's front, whose request takes the verdict writer as it reaches the signer and is
	 * stopped there by a verdict then standing (`stopForVerdict`), and `failed`, which hands that writer the step's
	 * failure, as a seal's signing step does.
	 */
	signing(): { signer: SignerTransport; failed(err: unknown): void }
	/** The node the claims' anchors are read from. */
	readonly node: AnchorNode
	/** The page's verdict on the signer, the claims sealer's own (`ClaimSealer.watch`). */
	verdict(): SignerVerdict | null
}

/** Tests replace the node, the signer's front, the pin read, bridge-core's steps and the check's deadline timer. */
export type SealerSeams = {
	timer?: Timer
	node?: Node
	signer?: SignerTransport
	readPin?: typeof readTeePin
	link?: () => Promise<ValidityLink>
	anchor?: typeof claimsAnchor
	publish?: typeof claimsWithS1
}

const SIGNER_CODES: ReadonlyMap<string, ClaimS1Code> = new Map([
	["BUSY", "SIGNER_BUSY"],
	["UNAVAILABLE", "SIGNER_BUSY"],
	["CAP_REACHED", "SIGNER_CAP_REACHED"],
])

/** The enclave pin's refusals, grouped by what the user can do next. */
const PIN_CODES: Readonly<Record<TeePinRefusal, UiCode>> = {
	L1_UNAVAILABLE: "RPC_FAILED",
	DEPLOYMENT_MISMATCH: "DEPLOYMENT_MISMATCH",
	TEE_NOT_REGISTERED: "SIGNER_UNPINNED",
	// The registry trusts what the pin does not: no retry or reload of this app changes that.
	CODE_MISMATCH: "SIGNER_UNTRUSTED",
	PCR0_REFUSED: "SIGNER_UNTRUSTED",
	ENC_KEY_INVALID: "SIGNER_UNTRUSTED",
}

/** The kept anchor's own refusals: a retry at the same anchor fails the same way, so it draws a new one. */
const ANCHOR_REFUSALS: ReadonlySet<ValidityRequestFailure> = new Set(["MESSAGE_NOT_IN_ANCHOR", "SIGNER_NOT_IN_ANCHOR"])

/** The link's deployment did not derive, or no hub took the pool's asset. */
const DEPLOYMENT: ReadonlySet<ValidityRequestFailure> = new Set([
	"MANIFEST_INCOMPLETE",
	"NOT_REGISTERED",
	"INSTANCE_NOT_FOUND",
	"INSTANCE_MISMATCH",
])

function validityCode(code: ValidityRequestFailure): UiCode {
	// The signer's answer failed its check against the request.
	if (code === "S1_INVALID") return "SIGNER_REFUSED"
	// The registry holds no registration of the enclave the request is sealed to.
	if (code === "SIGNER_UNREGISTERED") return "SIGNER_UNPINNED"
	if (code === "SIGNER_NOT_IN_ANCHOR") return "SIGNER_KEY_PENDING"
	if (code === "NODE_INCONSISTENT") return "RPC_INCONSISTENT"
	return DEPLOYMENT.has(code) ? "DEPLOYMENT_MISMATCH" : "NOT_SENT"
}

/** A sealing failure as the page names it: a coded one as it is, and any other as `NOT_SENT`, since none is sent. */
export function asSealFailure(err: unknown): unknown {
	if (err instanceof SignerUnreachable) return new BridgeFailure("SIGNER_UNREACHABLE")
	if (err instanceof PolicySignerRefused) return new BridgeFailure(SIGNER_CODES.get(err.code) ?? "SIGNER_REFUSED")
	if (err instanceof ValidityRequestError) return new BridgeFailure(validityCode(err.code))
	return codeOf(err) === null ? new BridgeFailure("NOT_SENT") : err
}

/** `p`, its failure named as `asSealFailure` names it. */
const asSealing = <T>(p: Promise<T>): Promise<T> => p.catch((err: unknown) => Promise.reject(asSealFailure(err)))

/** A failed read of the pin's link as the page names it: one that did not derive by its code, any other as it is. */
const asLinkFailure = (err: unknown): unknown => (err instanceof ValidityRequestError ? new BridgeFailure(validityCode(err.code)) : err)

/**
 * `CLAIM_ANCHOR_STALE` when a wallet of `kind` failed to prove the S1's anchor, which sends nothing, in a shape measured
 * on that kind; any other failure, and every failure of another kind, stays unconfirmed. The kit's test wallet
 * (wallet-sdk 6.0.0's iframe transport, kind `web`) throws `new Error(JSON.stringify(message))` over its PXE's message,
 * the one `withS1Anchor` reads.
 */
export async function staleAnchor(err: unknown, kind: WalletKind): Promise<BridgeFailure | undefined> {
	if (kind !== "web" || typeof err !== "object" || err === null) return undefined
	const message = jsonString((err as { message?: unknown }).message)
	if (message === null) return undefined
	return withS1Anchor(() => Promise.reject(new Error(message))).then(
		() => undefined,
		(e: unknown) => (e instanceof S1AnchorStale ? new BridgeFailure("CLAIM_ANCHOR_STALE") : undefined),
	)
}

type Prepared = { seed: Fr; anchor: Anchor }

/**
 * One signing step over `signer`: the verdict writer is taken as its request reaches the signer, not while it is built,
 * since a check that passes meanwhile is older than it; `failed` hands that writer the step's failure. The request is
 * where every claim, sealed spend and co-signature meets the verdict before the enclave: whatever awaited since the
 * step's own check, a verdict standing as it leaves stops it.
 */
function signingStep(
	signer: SignerTransport,
	observer: () => (err: unknown) => void,
	watch: Pick<SignerWatch, "verdict">,
): ReturnType<SealerEnclave["signing"]> {
	let observe: ((err: unknown) => void) | undefined
	const step: SignerTransport = async (payload) => {
		stopForVerdict(watch)
		observe = observer()
		return signer(payload)
	}
	return { signer: step, failed: (err) => observe?.(err) }
}

/** The page's sealer, for the build's manifest as its target carries it; `undefined` when it names no signer. */
export const claimSealerFor = (json: StackManifestJson, reads: Pick<PublicClient, "readContract">): EnclaveSealer | undefined =>
	json.bridge.signer ? claimSealer(parseStackManifest(json), reads) : undefined

/**
 * The sealer for `m`'s enclave signer, whose front admits this page's origin alone; `undefined` when `m` names none.
 * The rollup's endpoints and the request's link are read once, again after a failed read; the enclave key is read for
 * each seal, so a key the registry rotated is never used.
 */
export function claimSealer(m: StackManifest, reads: Pick<PublicClient, "readContract">, o: SealerSeams = {}): EnclaveSealer | undefined {
	const url = m.bridge?.signer?.url
	if (url === undefined) return undefined
	if (m.bridge === undefined) throw new Error(`${CLAIM_S1_SENTINEL}: the manifest names a signer and no bridge`)
	const node: Node = o.node ?? bridgeNode(m.aztecNode)
	const signer = o.signer ?? httpSigner(url)
	const token = SdkAddress.fromStringUnsafe(m.bridge.token)
	const endpoints = loadOnce(() => rollupEndpointsOf(node))
	const link =
		o.link ??
		loadOnce(async () => validityLinkOf({ manifest: m, rollupVersion: (await endpoints()).rollupVersion, reader: reads, node }))
	const { anchor: anchorOf = claimsAnchor, publish = claimsWithS1 } = o
	const kept = new Map<string, Promise<Prepared>>()

	async function readKey() {
		const input = teePinInputOf(m, await endpoints())
		if (input === undefined) throw new BridgeFailure("SIGNER_UNPINNED")
		const tee = await signerAddress(signer)
		const key = await (o.readPin ?? readTeePin)(input, tee)
		if (!key.ok) throw new BridgeFailure(PIN_CODES[key.refusal])
		return { tee, encKey: key.encKey }
	}
	const {
		run: checked,
		watch,
		observer,
	} = signerCheck(readKey, {
		timer: o.timer ?? browserTimer,
		classify: (err) => codeOf(asSealFailure(err)),
		// The deadline spans the node and L1 reads too, so its failure says the check did not finish, not who was silent.
		timedOut: () => new BridgeFailure("SIGNER_CHECK_TIMED_OUT"),
	})

	/**
	 * Kept before its first await, so a seal that starts while another is preparing shares its seed and anchor. It reads
	 * nothing of one seal's own, so no seal's failed reads fail another's: the anchor needs only the receipts' leaf
	 * indexes, which each claim's input copies.
	 */
	function prepare(id: string, receipts: readonly BridgeReceipt[]): Promise<Prepared> {
		const prepared = (async () => ({ seed: Fr.random(), anchor: await anchorOf(node, await link(), receipts) }))()
		kept.set(id, prepared)
		prepared.catch(() => forget(id, prepared))
		return prepared
	}

	function forget(id: string, prepared: Promise<Prepared>) {
		if (kept.get(id) === prepared) kept.delete(id)
	}

	async function seal(c: ClaimToSeal): Promise<ExecutionPayload> {
		const id = claimKey(c.recipient, c.receipts)
		const prepared = kept.get(id) ?? prepare(id, c.receipts)
		const [l, drafts, { tee, encKey }, { seed, anchor }] = await Promise.all([
			link(),
			Promise.all(c.receipts.map((r) => c.client.claimInput(c.session, r))),
			checked(),
			prepared,
		])
		const claims = withOneOutputSeed(c.claims, token, seed)
		const recipient = SdkAddress.fromStringUnsafe(c.recipient)
		const step = signingStep(signer, observer, watch)
		try {
			return await publish({
				node,
				reader: reads,
				link: l,
				signer: step.signer,
				encKey,
				tee,
				token,
				claims,
				drafts,
				recipient,
				seed,
				anchor,
			})
		} catch (err) {
			// The node no longer holds the claims' messages at the anchor: the chain moved past it, and no wallet can prove it.
			// Or the anchor predates the enclave key's registration on Aztec: only a later one can carry its S1.
			if (err instanceof ValidityRequestError && ANCHOR_REFUSALS.has(err.code)) forget(id, prepared)
			// A signer gone refuses every claim, not this one only.
			step.failed(err)
			throw err
		}
	}

	const pinLink = () => link().catch((err: unknown) => Promise.reject(asLinkFailure(err)))
	return {
		ready: () => asSealing(checked()).then(() => undefined),
		seal: (c) => asSealing(seal(c)),
		landed: (recipient, receipts) => kept.delete(claimKey(recipient, receipts)),
		forget: () => kept.clear(),
		unsent: staleAnchor,
		watch,
		pinner: () => pinLink().then((l) => (wallet: DiscoveryPinWallet) => pinDiscovery(wallet, token, l.core)),
		enclave: {
			tee: () => asSealing(checked()).then((k) => k.tee),
			link: pinLink,
			signing: () => signingStep(signer, observer, watch),
			node,
			verdict: () => watch.verdict(),
		},
	}
}
