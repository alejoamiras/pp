import { bridgeKeysTypedData, deriveClaimKey } from "@pp/bridge-spec"
import {
	type ArtifactSource,
	type IGroth16Prover,
	normaliseSignature,
	openPoolClient,
	type PoolClient,
	type PoolConfig,
	verifySigner,
} from "@pp/pool-client"
import { type Address, getAddress, type Hex, verifyTypedData } from "viem"
import type { StackManifest } from "../stack-manifest"
import { guarded } from "./boundary"
import { BridgeClientError } from "./errors"
import { deriveJournalKeys, type JournalKeys } from "./journal"
import { deploymentId } from "./types"

/** The pool-client methods the bridge and its app rely on, bound once at open. */
export type SessionPool = Readonly<
	Pick<
		PoolClient,
		| "notes"
		| "prepareSpend"
		| "changeOpening"
		| "nullifierOf"
		| "assertRecoverable"
		| "assertFresh"
		| "registrationStep"
		| "prepareDeposit"
	>
>

export type SessionSecrets = { readonly claimKey: Uint8Array; readonly journal: JournalKeys }

type SessionParts = { pool: SessionPool; l1Address: Address; deploymentId: string; secrets: SessionSecrets }

const CONSTRUCT = Symbol("BridgeSession")
const sessions = new WeakSet<object>()
let secretsOf: (s: BridgeSession) => SessionSecrets

/** @throws BridgeClientError `DEPLOYMENT_MISMATCH` when the manifest carries no bridge. */
export function bridgeOf(m: StackManifest): NonNullable<StackManifest["bridge"]> {
	if (!m.bridge) throw new BridgeClientError("DEPLOYMENT_MISMATCH")
	return m.bridge
}

export function poolConfigOf(m: StackManifest): PoolConfig {
	const { poolVault, entrypoint, aspRegistry, keystore, asset, deployBlock, aspApiUrl } = m.pool
	return { chainId: m.chainId, l1Rpc: m.l1Rpc, poolVault, entrypoint, aspRegistry, keystore, asset, deployBlock, aspApiUrl }
}

/** Copies taken at open, so replacing a method on the pool client afterwards changes nothing the bridge checks. */
function bindPool(p: SessionPool): SessionPool {
	return Object.freeze({
		notes: p.notes.bind(p),
		prepareSpend: p.prepareSpend.bind(p),
		changeOpening: p.changeOpening.bind(p),
		nullifierOf: p.nullifierOf.bind(p),
		assertRecoverable: p.assertRecoverable.bind(p),
		assertFresh: p.assertFresh.bind(p),
		registrationStep: p.registrationStep.bind(p),
		prepareDeposit: p.prepareDeposit.bind(p),
	})
}

/**
 * One owner's bridge capability for one deployment. Only `openBridgeSession` builds one: the
 * constructor needs a module-private token, and every check recognises a session by a module-private
 * brand, so neither `Object.create` nor a copied object passes. The claim key and the journal keys
 * never leave the module; nothing serialises (`JSON.stringify` gives `{}`).
 */
export class BridgeSession {
	readonly #pool: SessionPool
	readonly #l1Address: Address
	readonly #deploymentId: string
	readonly #secrets: SessionSecrets

	static {
		secretsOf = (s) => s.#secrets
	}

	/** @throws BridgeClientError `FORGED_SESSION` unless called by `openBridgeSession`. */
	constructor(token: symbol, parts: SessionParts) {
		if (token !== CONSTRUCT) throw new BridgeClientError("FORGED_SESSION")
		this.#pool = parts.pool
		this.#l1Address = parts.l1Address
		this.#deploymentId = parts.deploymentId
		this.#secrets = parts.secrets
		sessions.add(this)
		Object.freeze(this)
	}

	get pool(): SessionPool {
		return this.#pool
	}

	get l1Address(): Address {
		return this.#l1Address
	}

	/** `chainId:portal:hub`, lower case. */
	get deploymentId(): string {
		return this.#deploymentId
	}
}

/**
 * Builds a session from a pool client opened for `l1Address`, and a bridge-keys signature already checked by
 * `checkBridgeSignature`. Module-internal: the package exports `openBridgeSession` only.
 */
export async function sessionFromPool(
	pool: SessionPool,
	m: StackManifest,
	l1Address: Address,
	bridgeSignature: Hex,
): Promise<BridgeSession> {
	const bridge = bridgeOf(m)
	const claimKey = deriveClaimKey(bridgeSignature, l1Address)
	const journal = await deriveJournalKeys(claimKey)
	return new BridgeSession(CONSTRUCT, {
		pool: bindPool(pool),
		l1Address: getAddress(l1Address),
		deploymentId: deploymentId({ chainId: m.chainId, portal: bridge.portal, hub: bridge.hub }),
		secrets: Object.freeze({ claimKey, journal }),
	})
}

/**
 * Whether `signature` is `l1Address`'s over the pool's sign-in payload (`secretDerivationTypedData`), in the 65- or
 * the 64-byte form. Only an account's own key can make one: a contract account's signature is refused.
 * @throws BridgeClientError `POOL_SIGNATURE_INVALID`
 */
export function checkPoolSignature(l1Address: Address, signature: Hex): Promise<void> {
	return guarded(async () => {
		try {
			await verifySigner(getAddress(l1Address), normaliseSignature(signature))
		} catch {
			throw new BridgeClientError("POOL_SIGNATURE_INVALID")
		}
	})
}

/**
 * Whether `signature` is `l1Address`'s over the bridge-keys payload of `m`'s chain and portal
 * (`bridgeKeysTypedData`), in the 65- or the 64-byte form; viem recovers from 65 bytes only.
 * @throws BridgeClientError `BRIDGE_SIGNATURE_INVALID`; `DEPLOYMENT_MISMATCH` when `m` carries no bridge
 */
export function checkBridgeSignature(m: StackManifest, l1Address: Address, signature: Hex): Promise<void> {
	return guarded(async () => {
		const { portal } = bridgeOf(m)
		// A malformed or zero address, like a malformed signature, is a signature that cannot be this account's.
		const valid = await Promise.resolve()
			.then(() => {
				const payload = bridgeKeysTypedData({ l1Address, chainId: m.chainId, portal })
				return verifyTypedData({ address: l1Address, signature: normaliseSignature(signature), ...payload })
			})
			.catch(() => false)
		if (!valid) throw new BridgeClientError("BRIDGE_SIGNATURE_INVALID")
	})
}

/**
 * Checks both sign-in signatures, then opens the pool client from the pool's (`signature`) and derives the claim
 * key and the journal keys from the bridge-keys one (`bridgeSignature`) alone. Never log or persist either.
 * @throws BridgeClientError `POOL_SIGNATURE_INVALID`, `BRIDGE_SIGNATURE_INVALID`, each before the pool client opens
 */
export function openBridgeSession(a: {
	manifest: StackManifest
	l1Address: Address
	signature: Hex
	bridgeSignature: Hex
	artifacts: ArtifactSource
	prover?: IGroth16Prover
}): Promise<BridgeSession> {
	return guarded(async () => {
		// Read once, before any await and inside the boundary: the keys must derive from the very
		// signatures checked here, and a throwing getter must leave as a client error.
		const { l1Address, signature, bridgeSignature, artifacts, prover } = a
		const manifest = structuredClone(a.manifest)
		bridgeOf(manifest)
		await checkPoolSignature(l1Address, signature)
		await checkBridgeSignature(manifest, l1Address, bridgeSignature)
		const pool = await openPoolClient({
			pool: poolConfigOf(manifest),
			l1Address,
			signature,
			artifacts,
			...(prover ? { prover } : {}),
		})
		return sessionFromPool(pool, manifest, l1Address, bridgeSignature)
	})
}

/**
 * The brand and deployment check every session-taking function runs first.
 * @throws BridgeClientError `FORGED_SESSION` for anything `openBridgeSession` did not build,
 *   `SESSION_DEPLOYMENT_MISMATCH` for a session of another deployment
 */
export function useSession(s: unknown, expectedDeployment: string): { session: BridgeSession; secrets: SessionSecrets } {
	const used = brandOf(s)
	if (used.session.deploymentId !== expectedDeployment) throw new BridgeClientError("SESSION_DEPLOYMENT_MISMATCH")
	return used
}

/** The brand check alone, for callers that check the deployment their own way. @throws BridgeClientError `FORGED_SESSION` */
export function brandOf(s: unknown): { session: BridgeSession; secrets: SessionSecrets } {
	if (typeof s !== "object" || s === null || !sessions.has(s)) throw new BridgeClientError("FORGED_SESSION")
	const session = s as BridgeSession
	return { session, secrets: secretsOf(session) }
}
