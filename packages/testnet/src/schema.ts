/**
 * The testnet deployment file: one per target, one writer per section. `network` is the only source of
 * transport and rollup fields; `expected` is committed before a deploy and never read from the chain;
 * `pool` and `bridge` are promoted from a keyed run's candidate.
 */
import z from "zod"
import { isLoopbackUrl, isPinned, LOCAL, loopback, SEPOLIA } from "./network.ts"

export type { PinnedKind } from "./network.ts"
export { isPinned, PINNED_URLS } from "./network.ts"

// viem's shapes, declared here so the entry needs no viem, even for types.
type Address = `0x${string}`
type Hex = `0x${string}`

/** Every address field names an account or a contract, so none of them may be zero. */
const evmAddress = z
	.string()
	.regex(/^0x[0-9a-fA-F]{40}$/, "expected a 20-byte 0x hex address")
	.refine((a) => !/^0x0{40}$/.test(a), "the zero address names no account or contract")
	.transform((a) => a as Address)
const word = z
	.string()
	.regex(/^0x[0-9a-fA-F]{64}$/, "expected a 32-byte 0x hex word")
	.transform((a) => a as Hex)
/** BN254's scalar field modulus: an Aztec address is a field element below it. */
const FIELD_MODULUS = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n
const aztecAddress = word.refine((w) => BigInt(w) < FIELD_MODULUS, "an Aztec address is a field element below BN254's modulus")
const selector = z
	.string()
	.regex(/^0x[0-9a-fA-F]{8}$/, "expected a 4-byte 0x hex selector")
	.transform((a) => a as Hex)
/** JSON has no bigint, and a JSON number loses precision past 2^53, so bigints travel as decimal strings. */
const decimal = z
	.string()
	.regex(/^(0|[1-9][0-9]*)$/, "expected a non-negative decimal string")
	.transform((s) => BigInt(s))
const port = z.number().int().min(1024).max(65_535)
/** `@pp/asp-bot`'s `MAX_LIST_CADENCE_SEC`, copied so this entry imports no bot code; a test pins the two. */
export const MAX_BOT_LIST_CADENCE_SEC = 900
const url = z.url({ protocol: /^https?$/, error: "expected an http(s) URL" })

/** Transport is checked per mode by `assertTransport`: pinned URLs on Sepolia, loopback in a rehearsal. */
const networkSchema = z
	.object({
		l1ChainId: z.union([z.literal(SEPOLIA), z.literal(LOCAL)]),
		rollup: evmAddress,
		l1Registry: evmAddress,
		inbox: evmAddress,
		outbox: evmAddress,
		rollupVersion: z.number().int().positive(),
		fpc: word,
		l1Rpc: url,
		/** Where every keyed L1 send goes; reads stay on `l1Rpc`. Required live; a rehearsal defaults it to `l1Rpc`. */
		l1SendRpc: url.optional(),
		aztecNode: url,
		/** The bot's snapshot server, on loopback. */
		botPort: port,
		/** The least Aztec chain time between two of the bot's list-changing posts; absent or 0 posts each change at once. */
		botListCadenceSec: z.number().int().min(0).max(MAX_BOT_LIST_CADENCE_SEC).optional(),
		/** The own pool's mock ASP, on loopback; operator targets use the operator's API. */
		aspPort: port.optional(),
	})
	.strict()

/**
 * The local stacks' ASP key, by address: `@pp/bridge-core/sandbox`'s `LOCAL_ASP`, copied so this entry imports no
 * bridge-core; a test pins the two. Its private key is public, so off chain 31337 a registry that takes it accepts roots
 * anyone signs.
 */
export const LOCAL_ASP_SIGNER = "0x74738a7d6220ed1c5e3a5f0cda22dae524d710fc"

/** An ASP signature's window in seconds: the registry's constructor takes a `u32` and refuses 0. */
const aspWindowSec = z
	.number()
	.int()
	.min(1)
	.max(2 ** 32 - 1)

const amountsSchema = z.object({ debit: decimal, note: decimal, bridge: decimal }).strict()

const expectedSchema = z
	.object({
		guardian: evmAddress,
		/** The cap a generation built before the cap's removal was deployed with; never read, and `deploy` refuses a file that names one. */
		lifetimeCap: decimal.optional(),
		l1Deployer: evmAddress,
		l2Deployer: word,
		botPoster: aztecAddress,
		aspPostman: evmAddress.optional(),
		/** The own pool's deployer; an operator target has none. */
		poolDeployer: evmAddress.optional(),
		canaryOwner: evmAddress,
		canarySender: evmAddress,
		/** The owner's hand-test accounts, which no canary step signs with. */
		demoOwner: evmAddress.optional(),
		demoSender: evmAddress.optional(),
		/**
		 * The ASP key, by address, and the window the generation's registry is deployed with. Both are set under the
		 * owner's ASP key decision, and `deploy` refuses a file without them.
		 */
		aspSigner: evmAddress.optional(),
		aspWindowSec: aspWindowSec.optional(),
		tokenClassId: word,
		amounts: amountsSchema,
		/**
		 * The Aztec address a standalone TEE registry's registrations name as their L1→L2 message's recipient: its
		 * `L2_RECIPIENT` immutable. No L2 contract consumes the message; verifiers prove it from the registry's state.
		 */
		teeL2Recipient: word
			.refine((w) => !/^0x0{64}$/.test(w), "the zero word names no L2 recipient")
			.refine((w) => BigInt(w) < FIELD_MODULUS, "an L2 recipient is a field element below BN254's modulus, as the Inbox requires")
			.optional(),
	})
	.strict()
	.refine((e) => (e.aspSigner === undefined) === (e.aspWindowSec === undefined), "expected the ASP key and window together")

const positiveDecimal = decimal.refine((v) => v > 0n, "expected a positive amount")

/**
 * The own mock ASP's bounds on non-owner deposits when it approves any depositor, in the asset's base
 * units; the ASP and the web build read the same block. Owners' deposits count toward none of them.
 */
const mockAspSchema = z
	.object({
		/** The largest note value of a non-owner deposit it approves. */
		maxValue: positiveDecimal,
		/** The approved non-owner notes' values never sum past this. */
		valueCap: positiveDecimal,
		/** The most non-owner labels it approves. */
		labelCap: z.number().int().positive(),
		/** The least time between two of its root post attempts. */
		postWindowSec: z.number().int().positive(),
	})
	.strict()
	.refine((m) => m.maxValue <= m.valueCap, { path: ["maxValue"], message: "maxValue exceeds valueCap" })

const routeSchema = z.object({ verifier: evmAddress, selector, codeHash: word }).strict()
const verifierSchema = z.object({ verifier: evmAddress, codeHash: word }).strict()

/** A proxy and the implementation its EIP-1967 slot names, each with the keccak256 of its runtime code. */
const contractCodeSchema = z
	.object({ proxy: evmAddress, proxyCodeHash: word, implementation: evmAddress, implementationCodeHash: word })
	.strict()

/**
 * An operator's pool as read at `evidence`, where the fork rehearsal ran: what every signing command
 * re-reads before it signs, so a moved proxy, a new implementation or a rerouted verifier stops the run.
 */
const operatorSchema = z
	.object({
		code: z
			.object({
				vault: contractCodeSchema,
				entrypoint: contractCodeSchema,
				keystore: contractCodeSchema,
				aspRegistry: contractCodeSchema,
			})
			.strict(),
		depositVerifier: verifierSchema,
		ragequitVerifier: verifierSchema,
		transactRoute1x1: routeSchema,
		asset: z.object({ address: evmAddress, vettingFeeBps: z.number().int().min(0).max(10_000), minDeposit: decimal }).strict(),
		evidence: z.object({ forkBlock: z.number().int().positive(), forkBlockHash: word }).strict(),
	})
	.strict()

const poolSchema = z
	.object({
		poolVault: evmAddress,
		entrypoint: evmAddress,
		aspRegistry: evmAddress,
		keystore: evmAddress,
		asset: evmAddress,
		deployBlock: decimal,
		aspApiUrl: z.string(),
		/** The own pool's, which `verify-deployment --pool-only` checks against the build; an operator's pool has none here. */
		accessRouter: evmAddress.optional(),
		relay: evmAddress.optional(),
	})
	.strict()

const bridgeSchema = z
	.object({
		factory: evmAddress,
		portal: evmAddress,
		hub: word,
		token: word,
		registry: word,
		/**
		 * The ASP registry's constructor arguments as deployed; the validity link derives its address from them. A record
		 * from before the registry took the ASP key and window has neither.
		 */
		registryArgs: z
			.object({
				admin: word,
				poster: word,
				aspSigner: evmAddress.optional(),
				aspWindowSec: aspWindowSec.optional(),
			})
			.strict()
			.refine((r) => (r.aspSigner === undefined) === (r.aspWindowSec === undefined), "expected the ASP key and window together")
			.optional(),
		deployBlock: decimal,
		/** The token's decimals and its name and symbol words as the factory registered them; `token` commits to all three. */
		decimals: z.number().int().min(0).max(255),
		nameWord: word,
		symbolWord: word,
		/** The factory's creation transaction, from the deploy journal. */
		factoryTx: word,
		/**
		 * The pin the web's validity link reads and the hub holds the registry and recipient of, all three or none: the
		 * registry the portals bind (the file's `tee.registry`, or on the local chain the stack's own), its `PCR0_HASH`
		 * and its `L2_RECIPIENT` (the file's `expected.teeL2Recipient` beside a `tee` section).
		 */
		teeRegistry: evmAddress.optional(),
		pcr0Hash: word.optional(),
		teeL2Recipient: word.optional(),
	})
	.strict()

/**
 * A standalone TEE registry, which `deploy-tee-registry` creates and `tee-register` registers an enclave on: its
 * CertManager and NitroValidator, and the block of the first creation. Beside a `bridge` it is the registry that
 * generation's portals bind, the only one a live `deploy` binds.
 */
const teeSchema = z
	.object({
		registry: evmAddress,
		certManager: evmAddress,
		nitroValidator: evmAddress,
		deployBlock: decimal,
	})
	.strict()

/** `target`, or `<target>-g<n>` for a later generation: the name a generation's runs and bot go by. */
export const generationName = (d: { target: string; generation?: number | undefined }): string =>
	d.generation === undefined ? d.target : `${d.target}-g${d.generation}`

/** What a candidate section may carry: exactly its schema's fields. */
export const POOL_FIELDS: readonly string[] = Object.keys(poolSchema.shape)
export const BRIDGE_FIELDS: readonly string[] = Object.keys(bridgeSchema.shape)
export const TEE_FIELDS: readonly string[] = Object.keys(teeSchema.shape)

/** `pool1` is the operator's poolId 1, which the operator's own app calls "V8". */
export const TARGETS = ["own", "pool1"] as const

export const deploymentSchema = z
	.object({
		/** Free text for whoever edits the file next; no command reads it. */
		description: z.string().max(2_000).optional(),
		network: networkSchema,
		target: z.enum(TARGETS),
		/**
		 * Which bridge on `target` this file describes; absent is the first, so a file written before
		 * generations keeps its run directory. A later one is 2 or more, never 1.
		 */
		generation: z.number().int().min(2).optional(),
		bundle: z.enum(["ceremony", "pre-ceremony"]),
		expected: expectedSchema.optional(),
		mockAsp: mockAspSchema.optional(),
		operator: operatorSchema.optional(),
		pool: poolSchema.optional(),
		bridge: bridgeSchema.optional(),
		/** A standalone TEE registry; beside `bridge`, the one the generation's portals bind. */
		tee: teeSchema.optional(),
	})
	.strict()
	.superRefine((d, ctx) => {
		const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message })
		if (d.tee && d.expected?.teeL2Recipient === undefined)
			issue(["expected", "teeL2Recipient"], "a standalone TEE registry names the L2 recipient its registrations go to")
		if (d.bridge && !d.tee && d.expected?.teeL2Recipient !== undefined)
			issue(["expected", "teeL2Recipient"], "a bridge without a standalone registry names no recipient; its registry's is the hub")
		if (d.bridge) teePinIssues(d.bridge, d.tee, d.expected?.teeL2Recipient, d.network.l1ChainId === LOCAL, issue)
		if (d.bridge) aspArgsIssues(d.bridge.registryArgs, d.expected, issue)
		if (d.target === "own") ownIssues(d, issue)
		else operatorIssues(d, issue)
		if (d.network.l1ChainId !== LOCAL) localAspIssues(d, issue)
	})

/**
 * A bridge beside a standalone registry records the pin to it, and a pin names that registry and its recipient. On the
 * local chain a rehearsal's bridge pins its stack's own registry, which has no `tee` section. The pin is checked
 * against the chain by `verify-deployment`, not here.
 */
function teePinIssues(
	b: { teeRegistry?: string | undefined; pcr0Hash?: string | undefined; teeL2Recipient?: string | undefined },
	tee: { registry: string } | undefined,
	recipient: string | undefined,
	local: boolean,
	issue: (path: (string | number)[], message: string) => void,
): void {
	const set = [b.teeRegistry, b.pcr0Hash, b.teeL2Recipient].filter((v) => v !== undefined).length
	if (set === 0) {
		if (tee)
			issue(["bridge", "teeRegistry"], "a bridge beside a standalone registry pins that registry, its PCR0 hash and its recipient")
		return
	}
	if (set !== 3) {
		issue(["bridge", "teeRegistry"], "teeRegistry, pcr0Hash and teeL2Recipient come together or not at all")
		return
	}
	if (!tee) {
		if (!local) issue(["bridge", "teeRegistry"], "a bridge pinned to a standalone registry names it in a tee section")
		return
	}
	if (b.teeRegistry?.toLowerCase() !== tee.registry.toLowerCase())
		issue(["bridge", "teeRegistry"], `${b.teeRegistry} is not the file's tee.registry ${tee.registry}`)
	if (b.teeL2Recipient?.toLowerCase() !== recipient?.toLowerCase())
		issue(["bridge", "teeL2Recipient"], `${b.teeL2Recipient} is not the file's expected.teeL2Recipient ${recipient}`)
}

/**
 * `deploy` builds the registry from `expected`'s ASP key and window and records them in `registryArgs`, so the two
 * agree: the bot signs exactly when the recorded registry pins a key, and never with another one.
 */
function aspArgsIssues(
	args: { aspSigner?: string | undefined; aspWindowSec?: number | undefined } | undefined,
	expected: { aspSigner?: string | undefined; aspWindowSec?: number | undefined } | undefined,
	issue: (path: (string | number)[], message: string) => void,
): void {
	const key = (a: string | undefined) => a?.toLowerCase()
	if (key(args?.aspSigner) === key(expected?.aspSigner) && args?.aspWindowSec === expected?.aspWindowSec) return
	issue(["bridge", "registryArgs"], "the registry's ASP key and window are the file's expected.aspSigner and expected.aspWindowSec")
}

/** Off chain 31337, neither the key a deploy takes nor the one a deploy recorded may be the local stacks' public one. */
function localAspIssues(
	d: {
		expected?: { aspSigner?: string | undefined } | undefined
		bridge?: { registryArgs?: { aspSigner?: string | undefined } | undefined } | undefined
	},
	issue: (path: (string | number)[], message: string) => void,
): void {
	const message = `the local stacks' ASP key, whose private key is public, signs on chain ${LOCAL} only`
	if (d.expected?.aspSigner?.toLowerCase() === LOCAL_ASP_SIGNER) issue(["expected", "aspSigner"], message)
	if (d.bridge?.registryArgs?.aspSigner?.toLowerCase() === LOCAL_ASP_SIGNER) issue(["bridge", "registryArgs", "aspSigner"], message)
}

type Draft = {
	bundle: string
	operator?: { code: Record<PoolContract, { proxy: string }>; asset: { address: string } } | undefined
	network: { l1ChainId: number; aspPort?: number | undefined }
	expected?: { aspPostman?: string | undefined; poolDeployer?: string | undefined } | undefined
	mockAsp?: unknown
	pool?:
		| ({ aspApiUrl: string; accessRouter?: string | undefined; relay?: string | undefined; asset: string } & Record<PoolField, string>)
		| undefined
}

type PoolContract = "vault" | "entrypoint" | "keystore" | "aspRegistry"
type PoolField = "poolVault" | "entrypoint" | "keystore" | "aspRegistry"
const POOL_FIELD_OF: Record<PoolContract, PoolField> = {
	vault: "poolVault",
	entrypoint: "entrypoint",
	keystore: "keystore",
	aspRegistry: "aspRegistry",
}
const sameHex = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/**
 * An operator's pool is reached at the operator's API, or at a loopback stand-in in a rehearsal (live
 * runs pin it in `assertTransport`), and its `operator` block names the pool section's own contracts.
 */
function operatorIssues(d: Draft, issue: (path: (string | number)[], message: string) => void): void {
	if (d.network.aspPort !== undefined) issue(["network", "aspPort"], "an operator's pool runs no mock ASP of ours")
	if (d.mockAsp !== undefined) issue(["mockAsp"], "an operator's pool runs no mock ASP of ours")
	if (d.pool && !isPinned("aspApi", d.pool.aspApiUrl) && !isLoopbackUrl(d.pool.aspApiUrl))
		issue(["pool", "aspApiUrl"], `not this target's ASP URL: ${d.pool.aspApiUrl}`)
	if (!d.pool || !d.operator) return
	for (const [contract, field] of Object.entries(POOL_FIELD_OF) as [PoolContract, PoolField][])
		if (!sameHex(d.operator.code[contract].proxy, d.pool[field]))
			issue(["operator", "code", contract, "proxy"], `${d.operator.code[contract].proxy}, the pool section names ${d.pool[field]}`)
	if (!sameHex(d.operator.asset.address, d.pool.asset))
		issue(["operator", "asset", "address"], `${d.operator.asset.address}, the pool section names ${d.pool.asset}`)
}

function ownIssues(d: Draft, issue: (path: (string | number)[], message: string) => void): void {
	if (d.network.aspPort === undefined) issue(["network", "aspPort"], "the own pool's mock ASP needs a port")
	if (d.operator) issue(["operator"], "the own pool has no operator section")
	// The own pool is pp-env's pinned build, whose verifiers carry the ceremony keys.
	if (d.bundle !== "ceremony") issue(["bundle"], "the own pool proves with the ceremony bundle")
	if (d.expected && (d.expected.aspPostman === undefined || d.expected.poolDeployer === undefined))
		issue(["expected"], "the own pool names its ASP postman and pool deployer")
	if (!d.pool) return
	// They feed the runtime-code check against the build, which runs on Sepolia only.
	if (d.network.l1ChainId === SEPOLIA && (d.pool.accessRouter === undefined || d.pool.relay === undefined))
		issue(["pool"], "the own pool names its access router and relay")
	if (d.network.aspPort === undefined || d.pool.aspApiUrl !== loopback(d.network.aspPort))
		issue(["pool", "aspApiUrl"], `not this target's ASP URL: ${d.pool.aspApiUrl}`)
}

export type TestnetDeployment = z.output<typeof deploymentSchema>
export type Section = "expected" | "operator" | "pool" | "bridge" | "tee"

/** A command's refusal of a file an earlier tree made, which `deployments/earlier/README.md` lists. */
export const MADE_BY_AN_EARLIER_TREE =
	"deployment file made by an earlier tree: work it from the commit that made it, which deployments/earlier/README.md names"

const has = (o: unknown, key: string): boolean => typeof o === "object" && o !== null && Object.hasOwn(o, key)

/** Every file an earlier tree made names a birth intake among its expected roles, which this tree has no field for. */
const madeEarlier = (json: unknown): boolean => has(json, "expected") && has((json as { expected: unknown }).expected, "birthIntake")

/**
 * Validates a decoded deployment file (the value of `JSON.parse`).
 * @throws Error {@link MADE_BY_AN_EARLIER_TREE} for a file an earlier tree made, else naming every offending field
 */
export function parseDeployment(json: unknown): TestnetDeployment {
	if (madeEarlier(json)) throw new Error(MADE_BY_AN_EARLIER_TREE)
	const r = deploymentSchema.safeParse(json)
	if (!r.success) {
		const issues = r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")
		throw new Error(`deployment file failed strict validation: ${issues}`)
	}
	return r.data
}

/** The target as configured: a deployment file without the `pool`, `bridge` and `tee` sections its runs add. */
export function configuredTarget<T extends { pool?: unknown; bridge?: unknown; tee?: unknown }>(d: T): Omit<T, "pool" | "bridge" | "tee"> {
	const { pool: _pool, bridge: _bridge, tee: _tee, ...target } = d
	return target
}

/** Tab-indented JSON with a trailing newline; validates first, so it never writes what `parseDeployment` refuses. */
export function serializeDeployment(d: TestnetDeployment): string {
	const text = `${JSON.stringify(d, (_k, v) => (typeof v === "bigint" ? v.toString() : v), "\t")}\n`
	parseDeployment(JSON.parse(text))
	return text
}

/**
 * Narrows to a file that carries `sections`.
 * @throws Error naming every missing section
 */
export function requireSections<K extends Section>(
	d: TestnetDeployment,
	sections: readonly K[],
): TestnetDeployment & Required<Pick<TestnetDeployment, K>> {
	const missing = sections.filter((s) => d[s] === undefined)
	if (missing.length) throw new Error(`deployment file has no ${missing.join(", ")} section${missing.length > 1 ? "s" : ""}`)
	return d as TestnetDeployment & Required<Pick<TestnetDeployment, K>>
}
