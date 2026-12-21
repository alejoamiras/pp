/**
 * The test wallet's identity, read by hand from a run's `handle.json`: Node evaluates the wallet's vite config and
 * cannot load bridge-core's TypeScript sources, whose imports carry no extensions. A sandbox handle names no L1 RPC,
 * enclave pin, link or policy. Only shapes are checked: the wallet checks its pin against L1 itself, and the link
 * against the node, before it seals anything. Any malformed field throws, so a bad handle fails the build.
 */
import type { TestWalletIdentity, WalletLink } from "./profile"

const SANDBOX_L1_CHAIN_ID = 31337

type Tee = NonNullable<TestWalletIdentity["tee"]>
/** Throws, naming `at`, unless `v` has the shape it checks. */
type Check = (v: unknown, at: string) => void

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

const malformed = (at: string, expected: string) => new Error(`handle.json: ${at} is not ${expected}`)

const matching =
	(pattern: RegExp, expected: string): Check =>
	(v, at) => {
		if (typeof v !== "string" || !pattern.test(v)) throw malformed(at, expected)
	}
const evm = matching(/^0x[0-9a-fA-F]{40}$/, "a 20-byte 0x hex address")
const aztec = matching(/^0x[0-9a-fA-F]{64}$/, "a 32-byte 0x hex address")
const windowSec: Check = (v, at) => {
	if (!Number.isSafeInteger(v) || (v as number) < 1 || (v as number) > 2 ** 32 - 1) throw malformed(at, "a u32 above zero")
}
const optional =
	(check: Check): Check =>
	(v, at) => {
		if (v !== undefined) check(v, at)
	}
/** An object with each key of `fields` as its check takes it, and no other key. */
const exactly =
	(fields: Record<string, Check>): Check =>
	(v, at) => {
		if (!isRecord(v)) throw malformed(at, "an object")
		const extra = Object.keys(v).find((key) => !Object.hasOwn(fields, key))
		if (extra !== undefined) throw new Error(`handle.json: ${at} has an unknown field "${extra}"`)
		for (const [key, check] of Object.entries(fields)) check(v[key], `${at}.${key}`)
	}

type LinkBridge = WalletLink["bridge"]
const LINK = exactly({
	pool: exactly({ asset: evm } satisfies Record<keyof WalletLink["pool"], Check>),
	bridge: exactly({
		factory: evm,
		portal: evm,
		hub: aztec,
		token: aztec,
		registry: aztec,
		registryArgs: optional(
			exactly({
				admin: aztec,
				poster: aztec,
				birthIntake: aztec,
				aspSigner: optional(evm),
				aspWindowSec: optional(windowSec),
			} satisfies Record<keyof NonNullable<LinkBridge["registryArgs"]>, Check>),
		),
		teeRegistry: optional(evm),
		teeL2Recipient: optional(aztec),
	} satisfies Record<keyof LinkBridge, Check>),
} satisfies Record<keyof WalletLink, Check>)

/** The node and the chains the wallet serves. */
function networkOf(h: Record<string, unknown>): Pick<TestWalletIdentity, "nodeUrl" | "l1ChainId" | "rollupVersion"> {
	const { nodeUrl, l1ChainId, rollupVersion } = h
	if (typeof nodeUrl !== "string" || !URL.canParse(nodeUrl)) throw new Error("handle.json: nodeUrl is not a URL")
	if (l1ChainId !== SANDBOX_L1_CHAIN_ID)
		throw new Error(`handle.json names L1 chain ${String(l1ChainId)}, expected ${SANDBOX_L1_CHAIN_ID}`)
	if (!Number.isSafeInteger(rollupVersion) || (rollupVersion as number) < 0)
		throw new Error("handle.json: rollupVersion is not a non-negative integer")
	return { nodeUrl, l1ChainId, rollupVersion: rollupVersion as number }
}

/** The enclave pin the local stack's handle carries, beside the L1 RPC the wallet reads it through. */
function teePinOf(h: Record<string, unknown>): Pick<TestWalletIdentity, "l1Rpc" | "tee"> {
	const { l1Rpc = null, tee = null } = h
	if (l1Rpc !== null && (typeof l1Rpc !== "string" || !URL.canParse(l1Rpc))) throw new Error("handle.json: l1Rpc is not a URL")
	if (tee === null) return { l1Rpc, tee: null }
	if (l1Rpc === null || !isRecord(tee) || !isRecord(tee.deployment) || !isRecord(tee.pin))
		throw new Error("handle.json: tee is not { deployment, pin } beside an l1Rpc")
	return { l1Rpc, tee: { deployment: tee.deployment, pin: tee.pin } as Tee }
}

/** Whether the link and the pin, which both name the deployment's addresses, name the same ones. */
function sameDeployment(link: WalletLink, { deployment: d, pin }: Tee): boolean {
	const { pool, bridge: b } = link
	const pairs = [
		[pool.asset, d.asset],
		[b.factory, d.factory],
		[b.portal, d.portal],
		[b.hub, d.hub],
		[b.teeRegistry, pin.teeRegistry],
		[b.teeL2Recipient, pin.teeL2Recipient],
	] as const
	return pairs.every(([ours, pinned]) => typeof pinned === "string" && ours?.toLowerCase() === pinned.toLowerCase())
}

/** The link and the policy flag, once they agree with the pin and its L1 RPC. */
function linkOf(h: Record<string, unknown>, { l1Rpc, tee }: Pick<TestWalletIdentity, "l1Rpc" | "tee">) {
	const { link = null, policy = false } = h
	if (link !== null) LINK(link, "link")
	if (link !== null && l1Rpc === null) throw new Error("handle.json: link needs an l1Rpc beside it")
	if (link !== null && tee !== null && !sameDeployment(link as WalletLink, tee))
		throw new Error("handle.json: link and tee name different deployments")
	if (typeof policy !== "boolean") throw malformed("policy", "a boolean")
	if (policy && (link === null || tee === null)) throw new Error("handle.json: policy needs a link and a tee pin")
	return { link: link as WalletLink | null, policy }
}

/**
 * The identity a build bakes in, from the run's decoded `handle.json` and the one origin that may frame the wallet.
 * @throws Error naming the first malformed field: a node or L1 RPC that is not a URL, a chain other than 31337, a
 *   pin without an L1 RPC, a link of the wrong shape or naming another deployment than the pin, or a policy without both
 */
export function identityOf(handle: unknown, appOrigin: string): TestWalletIdentity {
	const h = isRecord(handle) ? handle : {}
	const pin = teePinOf(h)
	return { ...networkOf(h), appOrigin: new URL(appOrigin).origin, ...pin, ...linkOf(h, pin) }
}
