/**
 * The claims S1 of a build whose manifest names the enclave signer; every other build bundles `claim-s1.stub.ts`. The
 * page never simulates: it anchors each claim transaction's request a little behind the node's tip, seals it to the
 * enclave key the generation's pin reads from L1, has the enclave sign it through the signer's front, and publishes
 * the S1 with the token's `emit_validity` after the claims.
 */
import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { ExecutionPayload } from "@aztec-labs/aztec.js/tx"
import { type BridgeClient, type BridgeReceipt, type BridgeSession, type StackManifest, withOneOutputSeed } from "@pp/bridge-core"
import { rollupEndpointsOf } from "@pp/bridge-core/generation-bindings"
import { bridgeNode } from "@pp/bridge-core/node-transport"
import { httpSigner, PolicySignerRefused, type SignerTransport, SignerUnreachable, signerAddress } from "@pp/bridge-core/policy-signer"
import { readTeePin, teePinInputOf } from "@pp/bridge-core/tee-pin"
import {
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
import type { PublicClient } from "viem"
import { BridgeFailure, type ClaimS1Code, type UiCode } from "../errors"
import { loadOnce } from "../lazy"
import type { AztecAddress } from "../stack-types"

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
	 * `c.claims` with one output seed and the enclave's S1 for them. Until a send of them lands (`landed`), a repeat for
	 * the same receipts, in the same order, and recipient reuses the first one's seed and anchor, so the enclave answers it
	 * from memory without counting another of the few attempts each claim has.
	 * @throws BridgeFailure with a `ClaimS1Code`, `RPC_FAILED`, `RPC_INCONSISTENT`, `DEPLOYMENT_MISMATCH` or
	 *   `CLAIM_FAILED`; nothing is sent
	 */
	seal(c: ClaimToSeal): Promise<ExecutionPayload>
	/** Forgets the seed and anchor of the claims of `receipts` to `recipient`, once a send of them landed. */
	landed(recipient: AztecAddress, receipts: readonly BridgeReceipt[]): void
	/** For `sendThroughWallet`: `CLAIM_ANCHOR_STALE` when the wallet failed to prove the S1's anchor, which sends nothing. */
	unsent(err: unknown): Promise<BridgeFailure | undefined>
}

/** Tests replace the node, the signer's front, the pin read and bridge-core's steps. */
export type SealerSeams = {
	node?: Node
	signer?: SignerTransport
	readPin?: typeof readTeePin
	link?: () => Promise<ValidityLink>
	anchor?: typeof claimsAnchor
	publish?: typeof claimsWithS1
}

const SIGNER_CODES: Record<string, ClaimS1Code> = { BUSY: "SIGNER_BUSY", UNAVAILABLE: "SIGNER_BUSY", CAP_REACHED: "SIGNER_CAP_REACHED" }

/** The link's deployment did not derive, or no hub took the pool's asset. */
const DEPLOYMENT: ReadonlySet<ValidityRequestFailure> = new Set([
	"MANIFEST_INCOMPLETE",
	"NOT_REGISTERED",
	"INSTANCE_NOT_FOUND",
	"INSTANCE_MISMATCH",
])

function validityCode(code: ValidityRequestFailure): UiCode {
	// The signer's answer failed its check against the request and the registry.
	if (code === "S1_INVALID" || code === "SIGNER_UNREGISTERED") return "SIGNER_REFUSED"
	if (code === "NODE_INCONSISTENT") return "RPC_INCONSISTENT"
	return DEPLOYMENT.has(code) ? "DEPLOYMENT_MISMATCH" : "CLAIM_FAILED"
}

/** A sealing failure as the page names it; anything else as it is. */
function asSealFailure(err: unknown): unknown {
	if (err instanceof SignerUnreachable) return new BridgeFailure("SIGNER_UNREACHABLE")
	if (err instanceof PolicySignerRefused) return new BridgeFailure(SIGNER_CODES[err.code] ?? "SIGNER_REFUSED")
	if (err instanceof ValidityRequestError) return new BridgeFailure(validityCode(err.code))
	return err
}

/** One claim transaction's identity: its claims in order, and their recipient. */
const claimKey = (recipient: AztecAddress, receipts: readonly BridgeReceipt[]) =>
	[recipient, ...receipts.map((r) => r.nullifier.toString(16))].join(":")

/** `CLAIM_ANCHOR_STALE` for the error `withS1Anchor` reads as the wallet behind the anchor. */
export const staleAnchor = (err: unknown): Promise<BridgeFailure | undefined> =>
	withS1Anchor(() => Promise.reject(err)).then(
		() => undefined,
		(e: unknown) => (e instanceof S1AnchorStale ? new BridgeFailure("CLAIM_ANCHOR_STALE") : undefined),
	)

/**
 * The sealer for `m`'s enclave signer, whose front admits this page's origin alone; `undefined` when `m` names none.
 * The rollup's endpoints and the request's link are read once, again after a failed read; the enclave key is read for
 * each seal, so a key the registry rotated is never used.
 */
export function claimSealer(m: StackManifest, reads: Pick<PublicClient, "readContract">, o: SealerSeams = {}): ClaimSealer | undefined {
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
	const kept = new Map<string, { seed: Fr; anchor: Anchor }>()

	async function encKey() {
		const input = teePinInputOf(m, await endpoints())
		if (input === undefined) throw new BridgeFailure("SIGNER_UNPINNED")
		const key = await (o.readPin ?? readTeePin)(input, await signerAddress(signer))
		if (!key.ok) throw new BridgeFailure(key.refusal === "L1_UNAVAILABLE" ? "RPC_FAILED" : "SIGNER_UNPINNED")
		return key.encKey
	}

	async function seal(c: ClaimToSeal): Promise<ExecutionPayload> {
		const id = claimKey(c.recipient, c.receipts)
		const [l, drafts, key] = await Promise.all([
			link(),
			Promise.all(c.receipts.map((r) => c.client.claimInput(c.session, r))),
			encKey(),
		])
		const first = kept.get(id) ?? { seed: Fr.random(), anchor: await anchorOf(node, l, drafts) }
		kept.set(id, first)
		const { seed, anchor } = first
		const claims = withOneOutputSeed(c.claims, token, seed)
		const recipient = SdkAddress.fromStringUnsafe(c.recipient)
		return publish({ node, reader: reads, link: l, signer, encKey: key, token, claims, drafts, recipient, seed, anchor })
	}

	return {
		seal: (c) => seal(c).catch((err: unknown) => Promise.reject(asSealFailure(err))),
		landed: (recipient, receipts) => kept.delete(claimKey(recipient, receipts)),
		unsent: staleAnchor,
	}
}
