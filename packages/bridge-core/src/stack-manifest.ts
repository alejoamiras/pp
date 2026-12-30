/**
 * Where one running stack lives: its two chains, the pool and, once their lanes write them, the
 * bridge, the bot and the served artifacts. Pure and isomorphic; writers and readers do their own IO.
 *
 * Attaching is not proof of life: a manifest can outlive the stack that wrote it, so a consumer
 * checks the L1 chain id and the code at the manifest's addresses before trusting them.
 */
import type { Address, Hex } from "viem"
import z from "zod"
import { DEBUG_MODE_PCR0_HASH } from "./tee-hashes.ts"

/** The chain id every local stack's L1 answers; only it, over a loopback URL, may run mocks and well-known keys. */
export const LOCAL_CHAIN_ID = 31337
/**
 * The local stacks' ASP key, by address (`LOCAL_ASP` in `scripts/sandbox`; a test pins the two). Its private key is
 * public, so off chain 31337 a registry that takes it accepts roots anyone signs.
 */
export const LOCAL_ASP_SIGNER = "0x74738a7d6220ed1c5e3a5f0cda22dae524d710fc"
const PUBLIC_ASP_KEY = `the local stacks' ASP key, whose private key is public, signs on chain ${LOCAL_CHAIN_ID} only`
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"])

/** Whether `url` parses and names a loopback host (`URL` keeps an IPv6 host's brackets). Reads nothing. */
export function isLoopbackUrl(url: string): boolean {
	return URL.canParse(url) && LOOPBACK_HOSTS.has(new URL(url).hostname)
}

const evmAddress = z
	.string()
	.regex(/^0x[0-9a-fA-F]{40}$/, "expected a 20-byte 0x hex address")
	.transform((a) => a as Address)
/** BN254's scalar field: an Aztec address is one element, and a word at or above this is none. */
const FIELD_MODULUS = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n
const HEX_WORD = /^0x[0-9a-fA-F]{64}$/
// The range check passes a malformed word, which the regex reports, so no issue aborts the root's URL checks.
const aztecAddress = z
	.string()
	.regex(HEX_WORD, "expected a 32-byte 0x hex address")
	.refine((a) => !HEX_WORD.test(a) || BigInt(a) < FIELD_MODULUS, "expected an Aztec address, a field element below the BN254 modulus")
	.transform((a) => a as Hex)
/** JSON has no bigint, and a JSON number loses precision past 2^53, so bigints travel as decimal strings. */
const word = z
	.string()
	.regex(/^0x[0-9a-fA-F]{64}$/, "expected a 32-byte 0x hex word")
	.transform((w) => w as Hex)
/**
 * The ASP registry's constructor arguments as deployed, which its address commits to; its poster and intake rotate
 * later, these never do. The ASP key and window come together, and a record written before the registry took them
 * has neither; its constructor refuses a zero key and a zero window.
 */
const registryArgsSchema = z
	.object({
		admin: aztecAddress,
		poster: aztecAddress,
		birthIntake: aztecAddress,
		aspSigner: evmAddress.refine((a) => BigInt(a) !== 0n, "expected a non-zero address").optional(),
		aspWindowSec: z
			.number()
			.int()
			.min(1)
			.max(2 ** 32 - 1)
			.optional(),
	})
	.strict()
	.refine((r) => (r.aspSigner === undefined) === (r.aspWindowSec === undefined), "expected the ASP key and window together")
const decimalBigint = z
	.string()
	.regex(/^(0|[1-9][0-9]*)$/, "expected a non-negative decimal string")
	.transform((s) => BigInt(s))
const httpUrl = z.url({ protocol: /^https?$/, error: "expected an http(s) URL" })

const poolSchema = z
	.object({
		poolVault: evmAddress,
		entrypoint: evmAddress,
		aspRegistry: evmAddress,
		keystore: evmAddress,
		asset: evmAddress,
		deployBlock: decimalBigint,
		aspApiUrl: httpUrl,
	})
	.strict()

/**
 * `input` when it is exactly a loopback page origin, as a browser writes one in an Origin header: `http://localhost:<port>`
 * or `http://127.0.0.1:<port>`, the port 1 to 65535 without leading zeros, with no path, slash, query or credentials.
 * Port 80 is excluded: a browser leaves the default port out of an Origin, so `:80` never matches one exactly.
 * The one rule for a local signer's front, the origin it admits, and the stack CLI's `--page-origin`.
 */
export function loopbackOrigin(input: string): string | undefined {
	let u: URL
	try {
		u = new URL(input)
	} catch {
		return undefined
	}
	const loopback = u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")
	return loopback && u.port !== "" && Number(u.port) >= 1 && u.origin === input ? input : undefined
}

/** The origin of a local signer's HTTP front, which binds 127.0.0.1 and answers only those two Host names. */
const signerOrigin = httpUrl.refine(
	(url) => loopbackOrigin(url) !== undefined,
	"expected http://127.0.0.1:<port> or http://localhost:<port>, with no path, query or credentials",
)

const bridgeSchema = z
	.object({
		factory: evmAddress,
		portal: evmAddress,
		hub: aztecAddress,
		token: aztecAddress,
		registry: aztecAddress,
		/** Absent in a manifest written before they were recorded, or without a registry. */
		registryArgs: registryArgsSchema.optional(),
		deployBlock: decimalBigint,
		/** The token's decimals and its name and symbol words as the factory registered them; `token` commits to all three. */
		decimals: z.number().int().min(0).max(255),
		nameWord: word,
		symbolWord: word,
		/**
		 * The generation's enclave pin, all three or none: the registry its portal names, the PCR0 hash that registry must
		 * pin, and the Aztec recipient of its registration messages. A wallet seals nothing to an enclave without them.
		 */
		teeRegistry: evmAddress.optional(),
		pcr0Hash: word.optional(),
		teeL2Recipient: aztecAddress.optional(),
		/** The experimental local generation's enclave signer, which a page on this host reaches; never off chain 31337. */
		signer: z.object({ url: signerOrigin }).strict().optional(),
	})
	.strict()
	.superRefine((b, ctx) => {
		if (b.signer && b.teeRegistry === undefined)
			ctx.addIssue({ code: "custom", path: ["signer"], message: "a local signer needs the generation's enclave pin" })
		const pin = { teeRegistry: b.teeRegistry, pcr0Hash: b.pcr0Hash, teeL2Recipient: b.teeL2Recipient }
		const given = Object.values(pin).filter((v) => v !== undefined).length
		if (given !== 0 && given !== 3)
			ctx.addIssue({
				code: "custom",
				path: ["teeRegistry"],
				message: "teeRegistry, pcr0Hash and teeL2Recipient come together or not at all",
			})
		for (const [key, value] of Object.entries(pin))
			if (value !== undefined && /^0x0+$/.test(value))
				ctx.addIssue({ code: "custom", path: [key], message: `${key} must not be zero` })
		if (b.pcr0Hash?.toLowerCase() === DEBUG_MODE_PCR0_HASH)
			ctx.addIssue({ code: "custom", path: ["pcr0Hash"], message: "pcr0Hash is the debug image's, whose memory the host reads" })
	})

const botSchema = z
	.object({
		url: httpUrl,
		poster: aztecAddress,
		birthIntake: aztecAddress,
		/**
		 * The file, beside the manifest, holding the latest record the bot's ASP key signed with its lists, in the
		 * version-1 wire form (`parseSignedAspLists`). A bare name, so a manifest can point a reader at no other file.
		 */
		aspRecordFile: z
			.string()
			.regex(/^[a-z0-9][a-z0-9.-]{0,62}\.json$/, "expected a bare lower-case .json file name")
			.optional(),
	})
	.strict()

const artifactsSchema = z.object({ baseUrl: httpUrl }).strict()

/** A local chain is reachable only from this host, so a manifest pointing it elsewhere is a mistake or a redirect. */
function urlsOf(m: {
	l1Rpc: string
	aztecNode: string
	pool: { aspApiUrl: string }
	bot?: { url: string }
	artifacts?: { baseUrl: string }
}) {
	return [
		{ path: ["l1Rpc"], url: m.l1Rpc },
		{ path: ["aztecNode"], url: m.aztecNode },
		{ path: ["pool", "aspApiUrl"], url: m.pool.aspApiUrl },
		...(m.bot ? [{ path: ["bot", "url"], url: m.bot.url }] : []),
		...(m.artifacts ? [{ path: ["artifacts", "baseUrl"], url: m.artifacts.baseUrl }] : []),
	]
}

export const stackManifestSchema = z
	.object({
		version: z.literal(1),
		chainId: z.number().int().positive(),
		l1Rpc: httpUrl,
		aztecNode: httpUrl,
		pool: poolSchema,
		bridge: bridgeSchema.optional(),
		bot: botSchema.optional(),
		artifacts: artifactsSchema.optional(),
	})
	.strict()
	.superRefine((m, ctx) => {
		if (m.bridge?.signer && m.chainId !== LOCAL_CHAIN_ID)
			ctx.addIssue({ code: "custom", path: ["bridge", "signer"], message: `a local signer serves chain ${LOCAL_CHAIN_ID} only` })
		if (m.chainId !== LOCAL_CHAIN_ID && m.bridge?.registryArgs?.aspSigner?.toLowerCase() === LOCAL_ASP_SIGNER)
			ctx.addIssue({ code: "custom", path: ["bridge", "registryArgs", "aspSigner"], message: PUBLIC_ASP_KEY })
		if (m.chainId !== LOCAL_CHAIN_ID) return
		for (const { path, url } of urlsOf(m)) {
			// The field's own check already reported a URL that does not parse.
			if (!URL.canParse(url)) continue
			const u = new URL(url)
			if (u.protocol !== "http:" || !LOOPBACK_HOSTS.has(u.hostname))
				ctx.addIssue({ code: "custom", path, message: `chain ${LOCAL_CHAIN_ID} needs a loopback http URL, got ${url}` })
		}
	})

export type StackManifest = z.output<typeof stackManifestSchema>
export type StackBlock = "bridge" | "bot" | "artifacts"

/**
 * Whether `m`'s generation counts as one that settles only through an enclave that runs the policy, which co-signs no
 * exit without an S1. Off chain 31337, always: every portal this tree deploys or reads settles through its registry's
 * enclave, and only chain 31337 has a generation whose registry also holds the public dev enclave key. On chain 31337,
 * exactly where the manifest names a signer: one that names none counts as the default generation's, whatever its
 * registry holds, as a rehearsal's generation does, bound to its stack's registry. No chain is read.
 */
export const settlesThroughPolicy = (m: Pick<StackManifest, "chainId" | "bridge">): boolean =>
	m.bridge?.signer !== undefined || m.chainId !== LOCAL_CHAIN_ID

/**
 * Validates a decoded manifest (the value of `JSON.parse`, not the text).
 * @throws Error naming every offending field: an unknown key, a wrong type, a bigint not written as
 *   a decimal string, a malformed address, or a non-loopback URL on chain 31337.
 */
export function parseStackManifest(json: unknown): StackManifest {
	const result = stackManifestSchema.safeParse(json)
	if (!result.success) {
		const issues = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")
		throw new Error(`stack manifest failed strict validation — ${issues}`)
	}
	return result.data
}

/** Tab-indented JSON with a trailing newline; validates first, so it never writes what `parseStackManifest` would refuse. */
export function serializeStackManifest(m: StackManifest): string {
	const text = `${JSON.stringify(m, (_key, v) => (typeof v === "bigint" ? v.toString() : v), "\t")}\n`
	parseStackManifest(JSON.parse(text))
	return text
}

/**
 * Narrows a manifest to one that carries `blocks`, for a consumer that cannot run without them.
 * @throws Error naming every missing block.
 */
export function requireBlocks<K extends StackBlock>(
	m: StackManifest,
	blocks: readonly K[],
): StackManifest & Required<Pick<StackManifest, K>> {
	const missing = blocks.filter((b) => m[b] === undefined)
	if (missing.length) throw new Error(`stack manifest has no ${missing.join(", ")} block${missing.length > 1 ? "s" : ""}`)
	return m as StackManifest & Required<Pick<StackManifest, K>>
}
