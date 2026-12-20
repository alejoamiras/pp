/**
 * The enclave encryption key a wallet may seal to, read from L1 at one block and checked against what the wallet pins.
 * The portal's own code names its implementation, which must be the factory's CREATE2 clone target for the asset.
 * Every contract on the path to the key (implementation, registry, Nitro validator, certificate manager) must run this
 * repository's code (`expected-code.json`), and each immutable must equal a pin, an endpoint the node gave, or an
 * address whose code is checked in turn. Mocks, the local PCR0 and the dev encryption point pass only on chain 31337
 * over a loopback RPC. Reads go to code and to views of code already checked, so a failed read is the RPC's, never a
 * mismatch.
 */
import {
	type Address,
	concatHex,
	decodeFunctionResult,
	encodeFunctionData,
	type Hash,
	type Hex,
	hexToBigInt,
	hexToBytes,
	keccak256,
	pad,
	type PublicClient,
	parseAbi,
	size,
} from "viem"
import { predictPortal, portalRuntimeCode } from "../portal-address"
import { isLoopbackUrl, LOCAL_CHAIN_ID, type StackManifest } from "../stack-manifest"
import { DEBUG_MODE_PCR0_HASH, DEV_ENC_POINT_HASH, LOCAL_PCR0_HASH } from "../tee-hashes"
import { type ExpectedCode, immutablesOf } from "./code-pin"
import expectedCode from "./expected-code.json" with { type: "json" }

/** Why a wallet must not seal to the key a TEE pin read found. */
export const TEE_PIN_REFUSALS = [
	/** The L1 RPC failed a read; nothing is known about the deployment. */
	"L1_UNAVAILABLE",
	/** The chain, the portal or an immutable is not the pinned deployment's. */
	"DEPLOYMENT_MISMATCH",
	/** A contract on the path to the key does not run this repository's code, or runs a mock off the local stack. */
	"CODE_MISMATCH",
	/** The registry pins another PCR0, the debug image's, none, or the local one off the local stack. */
	"PCR0_REFUSED",
	/** The registry holds no keys for this enclave. */
	"TEE_NOT_REGISTERED",
	/** The registered encryption key is not a P-256 point, or is the dev point off the local stack. */
	"ENC_KEY_INVALID",
] as const

export type TeePinRefusal = (typeof TEE_PIN_REFUSALS)[number]

/** What a wallet pins for one generation's enclave, from its deployment file. */
export type TeePin = { teeRegistry: Address; pcr0Hash: Hex; teeL2Recipient: Hex }

/** The generation the pin belongs to, as the deployment file names it. */
export type TeePinDeployment = { chainId: number; factory: Address; portal: Address; asset: Address; hub: Hex; poolVault: Address }

/** The rollup's L1 contracts and version, as the Aztec node reports them (`rollupEndpointsOf`). */
export type RollupEndpoints = { rollup: Address; inbox: Address; outbox: Address; rollupVersion: bigint }

export type TeePinInput = { deployment: TeePinDeployment; endpoints: RollupEndpoints; pin: TeePin; l1Rpc: string }

export type TeePinReader = Pick<PublicClient, "request">

/** The checked key, the block it was read at, and whether the local stack's allowances applied. */
export type TeeKey = { encKey: { x: Hex; y: Hex }; at: { number: bigint; hash: Hash }; local: boolean }

export type TeePinResult = ({ ok: true } & TeeKey) | { ok: false; refusal: TeePinRefusal }

export { DEBUG_MODE_PCR0_HASH, DEV_ENC_POINT_HASH, LOCAL_PCR0_HASH }

const EXPECTED: Record<string, ExpectedCode> = expectedCode as unknown as Record<string, ExpectedCode>
const ZERO_WORD: Hex = pad("0x", { size: 32 })
const READS = parseAbi([
	"function $teeKeys(address) view returns (bytes32 pubKeyX, bytes32 pubKeyY, bytes32 encPubKeyX, bytes32 encPubKeyY)",
	"function certManager() view returns (address)",
])

/** An immutable whose value is an address the check follows to that address's own code. */
export const FOLLOWED = "followed"
type Wants = Record<string, Hex | typeof FOLLOWED>

class Refused extends Error {
	constructor(readonly code: TeePinRefusal) {
		super(code)
	}
}
const refuse = (code: TeePinRefusal): never => {
	throw new Refused(code)
}

const word = (v: Address | Hex | bigint): Hex => (typeof v === "bigint" ? pad(`0x${v.toString(16)}`) : pad(v)).toLowerCase() as Hex
const addressOf = (w: Hex): Address => `0x${w.slice(-40)}` as Address

/**
 * What each checked contract's immutables must hold: a word, or `FOLLOWED` for an address whose code is checked next.
 * Every immutable `expected-code.json` lists has an entry.
 */
export function immutableWants(i: TeePinInput, implementation: Address): Record<string, Wants> {
	const { deployment: d, endpoints: e, pin } = i
	return {
		ProcessorPortalImpl: {
			FACTORY: word(d.factory),
			INBOX: word(e.inbox),
			OUTBOX: word(e.outbox),
			ROLLUP: word(e.rollup),
			ROLLUP_VERSION: word(e.rollupVersion),
			L2_HUB: word(d.hub),
			POOL: word(d.poolVault),
			TEE_REGISTRY: word(pin.teeRegistry),
			SELF: word(implementation),
		},
		TeeRegistry: {
			PCR0_HASH: word(pin.pcr0Hash),
			INBOX: word(e.inbox),
			ROLLUP_VERSION: word(e.rollupVersion),
			L2_RECIPIENT: word(pin.teeL2Recipient),
			TEE_CERT_MANAGER: FOLLOWED,
			TEE_NITRO_VALIDATOR: FOLLOWED,
		},
		// The validator's certificate manager must be the registry's, checked once both are read.
		NitroValidator: { certManager: FOLLOWED },
		CertManager: {},
		MockNitroValidator: {},
		MockCertManager: {},
	}
}

/** RPC reads at one header; any failure is `L1_UNAVAILABLE`. */
function readsAt(reader: TeePinReader, at: Hash) {
	const rpc = <T>(p: Promise<T>) => p.catch(() => refuse("L1_UNAVAILABLE"))
	return {
		code: async (a: Address) => ((await rpc(reader.request({ method: "eth_getCode", params: [a, { blockHash: at }] }))) ?? "0x") as Hex,
		call: (to: Address, data: Hex) =>
			rpc(reader.request({ method: "eth_call", params: [{ to, data }, { blockHash: at }] })) as Promise<Hex>,
	}
}
type Reads = ReturnType<typeof readsAt>

/** `code`'s immutables when it is one of `names`' code and allowed here; `CODE_MISMATCH` otherwise. */
function codeOf(code: Hex, names: readonly string[], local: boolean): { name: string; words: Record<string, Hex> } {
	for (const name of names) {
		const expected = EXPECTED[name]
		if (expected === undefined) throw new Error(`expected-code.json has no ${name}`)
		const words = immutablesOf(code, expected)
		if (words) return expected.localOnly && !local ? refuse("CODE_MISMATCH") : { name, words }
	}
	return refuse("CODE_MISMATCH")
}

/** Refuses with `refusal` unless every immutable in `words` holds what `wants` names; followed ones are checked elsewhere. */
function assertWords(words: Record<string, Hex>, wants: Wants, refusal: (name: string) => TeePinRefusal): void {
	for (const [name, value] of Object.entries(words)) {
		const want = wants[name]
		if (want === undefined) throw new Error(`no pin for the immutable ${name}`)
		if (want !== FOLLOWED && value.toLowerCase() !== want) refuse(refusal(name))
	}
}

/** The implementation behind the pinned portal, once the portal is the factory's clone of it for the asset. */
async function implementationOf(r: Reads, d: TeePinDeployment): Promise<Address> {
	const code = await r.code(d.portal)
	if (size(code) !== 65) return refuse("DEPLOYMENT_MISMATCH")
	const implementation = `0x${code.slice(2 + 20, 2 + 60)}` as Address
	const matches =
		code.toLowerCase() === portalRuntimeCode(implementation, d.asset) &&
		predictPortal(d.factory, implementation, d.asset) === d.portal.toLowerCase()
	return matches ? implementation : refuse("DEPLOYMENT_MISMATCH")
}

/** Refuses a pinned PCR0 hash that is zero, the debug image's, or the local one off the local stack. */
function assertPcr0Pin(pcr0Hash: Hex, local: boolean): void {
	const h = pcr0Hash.toLowerCase()
	if (h === ZERO_WORD || h === DEBUG_MODE_PCR0_HASH || (h === LOCAL_PCR0_HASH && !local)) refuse("PCR0_REFUSED")
}

/** The registry's Nitro validator and certificate manager, once the path from the portal to them runs checked code. */
async function checkPath(r: Reads, i: TeePinInput, local: boolean): Promise<void> {
	const implementation = await implementationOf(r, i.deployment)
	const wants = immutableWants(i, implementation)
	const impl = codeOf(await r.code(implementation), ["ProcessorPortalImpl"], local)
	assertWords(impl.words, wants.ProcessorPortalImpl as Wants, () => "DEPLOYMENT_MISMATCH")
	const registry = codeOf(await r.code(i.pin.teeRegistry), ["TeeRegistry"], local)
	assertWords(registry.words, wants.TeeRegistry as Wants, (n) => (n === "PCR0_HASH" ? "PCR0_REFUSED" : "DEPLOYMENT_MISMATCH"))
	const [certs, validatorAt] = [registry.words.TEE_CERT_MANAGER, registry.words.TEE_NITRO_VALIDATOR].map((w) => addressOf(w as Hex)) as [
		Address,
		Address,
	]
	const validator = codeOf(await r.code(validatorAt), ["NitroValidator", "MockNitroValidator"], local)
	const validatorCerts =
		validator.name === "NitroValidator"
			? addressOf(validator.words.certManager as Hex)
			: addressOf(await r.call(validatorAt, encodeCall("certManager", [])))
	if (validatorCerts.toLowerCase() !== certs.toLowerCase()) refuse("DEPLOYMENT_MISMATCH")
	codeOf(await r.code(certs), ["CertManager", "MockCertManager"], local)
}

const encodeCall = (functionName: "certManager" | "$teeKeys", args: readonly unknown[]) =>
	encodeFunctionData({ abi: READS, functionName, args } as never)

/** Whether `x ‖ y` is a point on P-256, as WebCrypto imports one. */
async function isP256Point(x: Hex, y: Hex): Promise<boolean> {
	const raw = new Uint8Array(65)
	raw[0] = 4
	raw.set(hexToBytes(concatHex([x, y])), 1)
	return crypto.subtle.importKey("raw", raw, { name: "ECDH", namedCurve: "P-256" }, true, []).then(
		() => true,
		() => false,
	)
}

/** The encryption key the registry holds for `tee`, once it is registered there under its own address. */
async function encKeyOf(r: Reads, registry: Address, tee: Address, local: boolean): Promise<{ x: Hex; y: Hex }> {
	const out = await r.call(registry, encodeCall("$teeKeys", [tee]))
	const [pubKeyX, pubKeyY, x, y] = decodeFunctionResult({ abi: READS, functionName: "$teeKeys", data: out }) as readonly Hex[] as [
		Hex,
		Hex,
		Hex,
		Hex,
	]
	if (pubKeyX === ZERO_WORD && pubKeyY === ZERO_WORD) return refuse("TEE_NOT_REGISTERED")
	if (addressOf(keccak256(concatHex([pubKeyX, pubKeyY]))).toLowerCase() !== tee.toLowerCase()) refuse("TEE_NOT_REGISTERED")
	if (!(await isP256Point(x, y))) refuse("ENC_KEY_INVALID")
	if (keccak256(concatHex([x, y])) === DEV_ENC_POINT_HASH && !local) refuse("ENC_KEY_INVALID")
	return { x, y }
}

/**
 * The encryption key `tee` registered in the pinned registry, read at the latest block and checked as this module's
 * header describes.
 * @returns a refusal for anything the chain answers wrongly or a failed read; never throws for either
 * @throws Error only when `expected-code.json` and this module disagree, which a unit test rules out
 */
export async function readTeePin(reader: TeePinReader, i: TeePinInput, tee: Address): Promise<TeePinResult> {
	try {
		const chainId = Number(hexToBigInt(await reader.request({ method: "eth_chainId" }).catch(() => refuse("L1_UNAVAILABLE"))))
		if (chainId !== i.deployment.chainId) return refuse("DEPLOYMENT_MISMATCH")
		const local = chainId === LOCAL_CHAIN_ID && isLoopbackUrl(i.l1Rpc)
		assertPcr0Pin(i.pin.pcr0Hash, local)
		const head = await reader
			.request({ method: "eth_getBlockByNumber", params: ["latest", false] })
			.catch(() => refuse("L1_UNAVAILABLE"))
		if (!head?.hash || head.number === null) return refuse("L1_UNAVAILABLE")
		const at = { number: hexToBigInt(head.number), hash: head.hash }
		const r = readsAt(reader, at.hash)
		await checkPath(r, i, local)
		return { ok: true, encKey: await encKeyOf(r, i.pin.teeRegistry, tee, local), at, local }
	} catch (e) {
		if (e instanceof Refused) return { ok: false, refusal: e.code }
		throw e
	}
}

/**
 * What `readTeePin` needs from a manifest, with the node's endpoints. `undefined` when the manifest names no bridge or
 * no enclave pin, which a wallet refuses rather than reading an unpinned registry.
 */
export function teePinInputOf(m: StackManifest, endpoints: RollupEndpoints): TeePinInput | undefined {
	const b = m.bridge
	if (!b?.teeRegistry || !b.pcr0Hash || !b.teeL2Recipient) return undefined
	return {
		deployment: {
			chainId: m.chainId,
			factory: b.factory,
			portal: b.portal,
			asset: m.pool.asset,
			hub: b.hub,
			poolVault: m.pool.poolVault,
		},
		endpoints,
		pin: { teeRegistry: b.teeRegistry, pcr0Hash: b.pcr0Hash, teeL2Recipient: b.teeL2Recipient },
		l1Rpc: m.l1Rpc,
	}
}
