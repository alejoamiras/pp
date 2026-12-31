import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { ANVIL_CLIENT_VERSION } from "@pp/sepolia-fork/anvil"
import { type Address, type Hex, keccak256 } from "viem"
import { generatePrivateKey, mnemonicToAccount, privateKeyToAccount } from "viem/accounts"
import { describe, expect, it } from "vitest"
import {
	accountHome,
	assertDeployable,
	aspWindowFloor,
	assertForkNode,
	assertL1Chain,
	assertNode,
	assertRegistryPcr0,
	assertScratchKeyFile,
	assertTransport,
	type GuardError,
	type Mode,
	readKeys,
	TEST_ONLY_PCR0S,
	teeRegistryFor,
} from "./guards"
import { generateKey, keyFilePath } from "./keyfile"
import { redact } from "./redact"
import { forgeArtifact } from "./creation"
import { addressWord, pcr0Hash, uintWord } from "./tee-pins"
import { deployedRuntime, scratchHome, writeKeyFile } from "./test-support"
import { toStackManifest } from "./manifest"
import { serializeStackManifest, settlesThroughPolicy } from "@pp/bridge-core"
import { DEPLOYED_BRIDGE_FIELDS } from "@pp/bridge-core/deploy"
import { LOCAL_ASP } from "@pp/bridge-core/sandbox"
import { ASP_RECORD_MARGIN_SEC, type ValidityLinkContext, ValidityRequestError, validityLinkOf } from "@pp/bridge-core/validity-request"
import { loopback } from "./network"
import {
	BRIDGE_FIELDS,
	configuredTarget,
	MADE_BY_AN_EARLIER_TREE,
	parseDeployment,
	requireSections,
	serializeDeployment,
	type TestnetDeployment,
} from "./schema"

const DIR = fileURLToPath(new URL("../deployments/", import.meta.url))
const EARLIER = join(DIR, "earlier")
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"))
const templates = [
	["testnet-own.template.json", read(fileURLToPath(new URL("../fixtures/testnet-own.template.json", import.meta.url)))],
	["testnet-pool1.template.json", read(fileURLToPath(new URL("../fixtures/testnet-pool1.template.json", import.meta.url)))],
] as const
const [[, ownJson], [, pool1Json]] = templates
const own = parseDeployment(ownJson)
const LIVE: Mode = { kind: "live" }
const REHEARSE: Mode = { kind: "rehearse", manifest: "/m.json" }
const FORK: Mode = { kind: "rehearse-fork", url: "http://127.0.0.1:1" }

const withNetwork = (n: Partial<TestnetDeployment["network"]>): TestnetDeployment => ({ ...own, network: { ...own.network, ...n } })
/** `own` moved off the public chains, without the live send endpoint a rehearsal file never carries. */
const offline = (n: Partial<TestnetDeployment["network"]>): TestnetDeployment => withNetwork({ l1SendRpc: undefined, ...n })
/** A stack manifest at `n`'s endpoints, in a scratch directory; returns its path. */
const stackManifest = (n: TestnetDeployment["network"]): string => {
	const path = join(scratchHome(), "manifest.json")
	const a = n.rollup
	const pool = { poolVault: a, entrypoint: a, aspRegistry: a, keystore: a, asset: a, deployBlock: "1", aspApiUrl: loopback(9000) }
	writeFileSync(path, JSON.stringify({ version: 1, chainId: n.l1ChainId, l1Rpc: n.l1Rpc, aztecNode: n.aztecNode, pool }))
	return path
}
const refusedBy = (guard: string) => expect.objectContaining({ name: "GuardError", guard })
/** The ASP key and window these tests add to the own template, which names neither. */
const ASP = { aspSigner: "0x000000000000000000000000000000000000a5a5" as Address, aspWindowSec: 900 }
const addressOf = (k: Hex) => privateKeyToAccount(k).address

describe("the deployment file", () => {
	it("holds none in the committed folder, and refuses each file an earlier tree made as one", () => {
		expect(readdirSync(DIR).filter((f) => f.endsWith(".json"))).toEqual([])
		// Sorted: Bun's readdirSync returns the filesystem's own order, which differs between hosts.
		const files = readdirSync(EARLIER)
			.filter((f) => f.endsWith(".json"))
			.sort()
		expect(files).toHaveLength(15)
		for (const f of files) expect(() => parseDeployment(read(join(EARLIER, f))), f).toThrow(MADE_BY_AN_EARLIER_TREE)
	})

	it.each(templates)("%s parses, round-trips, and passes the live transport guard", (_, json) => {
		const d = parseDeployment(json)
		expect(parseDeployment(JSON.parse(serializeDeployment(d)))).toEqual(d)
		expect(() => assertTransport(d, LIVE, true)).not.toThrow()
	})

	it("refuses an unknown key, an own pool without an ASP port, the ceremony bundle or its code-check addresses, and an ASP URL that is not the target's", () => {
		expect(() => parseDeployment({ ...ownJson, extra: 1 })).toThrow(/extra/)
		const { aspPort: _, ...noPort } = ownJson.network
		expect(() => parseDeployment({ ...ownJson, network: noPort })).toThrow(/aspPort/)
		const pool = {
			poolVault: own.network.rollup,
			entrypoint: own.network.rollup,
			aspRegistry: own.network.rollup,
			keystore: own.network.rollup,
			asset: own.network.rollup,
			deployBlock: "1",
			aspApiUrl: "https://api-dev.0xbow.io",
			accessRouter: own.network.rollup,
			relay: own.network.rollup,
		}
		expect(() => parseDeployment({ ...ownJson, bundle: "pre-ceremony" })).toThrow(/bundle/)
		const { relay: _r, ...noRelay } = pool
		expect(() => parseDeployment({ ...ownJson, pool: { ...noRelay, aspApiUrl: loopback(own.network.aspPort as number) } })).toThrow(
			/access router and relay/,
		)
		expect(() => parseDeployment(JSON.parse(serializeDeployment({ ...own })) && { ...ownJson, pool })).toThrow(/aspApiUrl/)
		expect(parseDeployment({ ...ownJson, pool: { ...pool, aspApiUrl: loopback(own.network.aspPort as number) } }).pool?.aspApiUrl).toBe(
			loopback(own.network.aspPort as number),
		)
	})

	it("takes an operator block that names its pool's own contracts, and the operator's ASP or a loopback stand-in", () => {
		const pool1 = pool1Json
		const other = `0x${"12".repeat(20)}`
		const withCode = (vault: string) => ({
			...pool1.operator,
			code: { ...pool1.operator.code, vault: { ...pool1.operator.code.vault, proxy: vault } },
		})
		expect(() => parseDeployment({ ...pool1, operator: withCode(other) })).toThrow(/operator\.code\.vault\.proxy/)
		expect(() =>
			parseDeployment({ ...pool1, operator: { ...pool1.operator, asset: { ...pool1.operator.asset, address: other } } }),
		).toThrow(/operator\.asset\.address/)
		expect(() => parseDeployment({ ...pool1, network: { ...pool1.network, aspPort: 48602 } })).toThrow(/aspPort/)
		expect(() => parseDeployment({ ...pool1, pool: { ...pool1.pool, aspApiUrl: "https://asp.example" } })).toThrow(/aspApiUrl/)
		const standIn = parseDeployment({ ...pool1, pool: { ...pool1.pool, aspApiUrl: loopback(9000) } })
		expect(() => assertTransport(standIn, LIVE, true)).toThrow(/operator's pinned ASP API/)
		const fork = { kind: "rehearse-fork", url: "http://127.0.0.1:9545" } as const
		const onFork = (aspApiUrl: string) =>
			parseDeployment({
				...pool1,
				network: { ...pool1.network, l1Rpc: fork.url, l1SendRpc: fork.url },
				pool: { ...pool1.pool, aspApiUrl },
			})
		expect(() => assertTransport(onFork(loopback(9000)), fork, false)).not.toThrow()
		expect(() => assertTransport(onFork(pool1.pool.aspApiUrl), fork, false)).toThrow(/loopback stand-in/)
	})

	it("projects a live generation as one that settles through the enclave's policy", () => {
		expect(settlesThroughPolicy(toStackManifest(own))).toBe(true)
	})

	it("projects a stack manifest without the factory's transaction once pool and bridge exist, and the bot once expected names it", () => {
		expect(() => toStackManifest(configuredTarget(own))).toThrow(/no pool, bridge sections/)
		const word = `0x${"11".repeat(32)}` as Hex
		const a = own.network.rollup
		const { expected, ...bare } = own
		const d: TestnetDeployment = {
			...bare,
			pool: {
				poolVault: a,
				entrypoint: a,
				aspRegistry: a,
				keystore: a,
				asset: a,
				deployBlock: 5n,
				aspApiUrl: loopback(own.network.aspPort as number),
				accessRouter: a,
				relay: a,
			},
			bridge: {
				factory: a,
				portal: a,
				hub: word,
				token: word,
				registry: word,
				deployBlock: 6n,
				decimals: 6,
				nameWord: word,
				symbolWord: word,
				factoryTx: word,
			},
		}
		const m = toStackManifest(d)
		expect(m).toMatchObject({ chainId: 11155111, l1Rpc: own.network.l1Rpc, bridge: { deployBlock: 6n } })
		expect(m.bridge).not.toHaveProperty("factoryTx")
		expect(m.pool).not.toHaveProperty("accessRouter")
		expect(m.bot).toBeUndefined()
		expect(toStackManifest({ ...d, expected }).bot).toEqual({ url: loopback(own.network.botPort), poster: expected?.botPoster })
		const roles = { admin: word, poster: `0x${"22".repeat(32)}` as Hex }
		const registryArgs = { ...roles, ...ASP }
		const recorded = (r: unknown) =>
			JSON.parse(
				serializeDeployment({
					...d,
					...(expected && { expected: { ...expected, ...ASP } }),
					bridge: { ...d.bridge!, registryArgs: r as typeof registryArgs },
				}),
			)
		expect(toStackManifest(parseDeployment(recorded(registryArgs))).bridge?.registryArgs).toEqual(registryArgs)
		const { poster: _, ...posterless } = registryArgs
		expect(() => parseDeployment(recorded(posterless))).toThrow(/poster/)
		expect(() => parseDeployment(recorded({ ...roles, aspSigner: ASP.aspSigner }))).toThrow(
			/registryArgs: expected the ASP key and window together/,
		)
		expect(() => parseDeployment(recorded({ ...roles, aspWindowSec: 900 }))).toThrow(
			/registryArgs: expected the ASP key and window together/,
		)
	})

	it("still parses a record from before the registry took the ASP key and window, and links no validity request to it", async () => {
		const word = `0x${"11".repeat(32)}` as Hex
		const roles = { admin: word, poster: `0x${"22".repeat(32)}` as Hex }
		const a = "0x00000000000000000000000000000000000000a1" as Address
		const pool = { poolVault: a, entrypoint: a, aspRegistry: a, keystore: a, asset: a, deployBlock: 5n, accessRouter: a, relay: a }
		const bridge = { factory: a, portal: a, hub: word, token: word, registry: word, registryArgs: roles, deployBlock: 6n }
		const d: TestnetDeployment = {
			...own,
			pool: { ...pool, aspApiUrl: loopback(own.network.aspPort as number) },
			bridge: { ...bridge, decimals: 6, nameWord: word, symbolWord: word, factoryTx: word },
		}
		const m = toStackManifest(parseDeployment(JSON.parse(serializeDeployment(d))))
		expect(m.bridge?.registryArgs).toEqual(roles)
		const unread = () => {
			throw new Error("read")
		}
		const c: ValidityLinkContext = {
			manifest: { ...m, bridge: { ...m.bridge!, teeRegistry: a, teeL2Recipient: word } },
			rollupVersion: 1n,
			reader: { readContract: unread } as never,
			node: { getContract: unread },
		}
		const refusal = await validityLinkOf(c).catch((e: unknown) => e)
		expect(refusal).toBeInstanceOf(ValidityRequestError)
		expect((refusal as ValidityRequestError).code).toBe("MANIFEST_INCOMPLETE")
	})

	it("takes every field a generation deploy writes into the bridge candidate", () => {
		expect(DEPLOYED_BRIDGE_FIELDS.filter((f) => !BRIDGE_FIELDS.includes(f))).toEqual([])
	})
})

describe("the guards", () => {
	it("deploys a file only with no bridge yet and no lifetime cap, which only generations before its removal record", () => {
		const recorded = requireSections(own, ["expected", "bridge"])
		expect(recorded.expected.lifetimeCap).toBeDefined()
		const fresh = { network: recorded.network, expected: { ...recorded.expected, lifetimeCap: undefined, ...ASP } }
		expect(assertDeployable(fresh)).toEqual(ASP)
		expect(() => assertDeployable({ ...fresh, bridge: recorded.bridge })).toThrow(refusedBy("bridge"))
		expect(() => assertDeployable({ ...fresh, expected: { ...recorded.expected, ...ASP } })).toThrow(refusedBy("expected"))
		const unset = { ...fresh, expected: { ...fresh.expected, aspSigner: undefined, aspWindowSec: undefined } }
		expect(() => assertDeployable(unset)).toThrow(refusedBy("expected"))
		expect(() => assertDeployable(unset)).toThrow(/expected\.aspSigner and expected\.aspWindowSec .*the owner's ASP key decision/)
	})

	it("deploys an ASP window only above what the wallet's margin and the testnet bot's signing schedule take", () => {
		const recorded = requireSections(own, ["expected"])
		const at = (aspWindowSec: number) => ({
			network: recorded.network,
			expected: { ...recorded.expected, lifetimeCap: undefined, ...ASP, aspWindowSec },
		})
		// bot-run's 300 s inclusion margin, with the bot's default cadence (300 s) and checkpoint lag (60 s).
		for (const w of [1, Number(ASP_RECORD_MARGIN_SEC), 660]) {
			expect(() => assertDeployable(at(w))).toThrow(refusedBy("expected"))
			expect(() => assertDeployable(at(w))).toThrow(
				`expected.aspWindowSec ${w} s is too short: the shortest window the wallet and the bot accept is 661 s, set by the bot's signing ` +
					"schedule (cadence 300 s + margin 300 s + checkpoint lag 60 s = 660 s)",
			)
		}
		expect(assertDeployable(at(661))).toEqual({ ...ASP, aspWindowSec: 661 })
	})

	it("names the wallet's margin as what sets the shortest window when the bot's schedule is shorter", () => {
		expect(aspWindowFloor({ cadenceSec: 1n, inclusionMarginSec: 0n, checkpointLagSec: 0n })).toEqual({
			minSec: ASP_RECORD_MARGIN_SEC + 1n,
			setBy: `the wallet's ${ASP_RECORD_MARGIN_SEC} s margin`,
		})
	})

	it("deploys with the local stacks' public ASP key on chain 31337 only", () => {
		const recorded = requireSections(own, ["expected"])
		const local = { ...ASP, aspSigner: LOCAL_ASP.aspSigner.toUpperCase().replace("0X", "0x") as Address }
		const expected = { ...recorded.expected, lifetimeCap: undefined, ...local }
		expect(() => assertDeployable({ network: recorded.network, expected })).toThrow(/expected\.aspSigner is the local stacks' ASP key/)
		expect(assertDeployable({ network: { l1ChainId: 31337 }, expected })).toEqual(local)
	})

	it.skipIf(!existsSync(forgeArtifact("TeeRegistry")))(
		"binds a live run to the file's standalone registry on its pins, asks it for no key, and returns the pin the bridge records",
		async () => {
			const [registry, certManager, nitroValidator] = [1, 2, 3].map(() => addressOf(generatePrivateKey())) as [
				Address,
				Address,
				Address,
			]
			const measured: Hex = `0x${"ab".repeat(48)}`
			const recipient: Hex = `0x${"0c1d".padStart(64, "0")}`
			const words = {
				TEE_CERT_MANAGER: addressWord(certManager),
				TEE_NITRO_VALIDATOR: addressWord(nitroValidator),
				INBOX: addressWord(own.network.inbox),
				ROLLUP_VERSION: uintWord(BigInt(own.network.rollupVersion)),
				L2_RECIPIENT: recipient,
				PCR0_HASH: pcr0Hash(measured),
			}
			const code: Record<Address, Hex> = {
				[registry]: deployedRuntime("TeeRegistry", words),
				[nitroValidator]: deployedRuntime("NitroValidator", { certManager: addressWord(certManager) }),
				[certManager]: deployedRuntime("CertManager", {}),
			}
			const reads: string[] = []
			const l1 = {
				getCode: async (q: { address: Address }) => {
					reads.push(`getCode@${q.address}`)
					return code[q.address] ?? "0x"
				},
				readContract: async (q: { functionName: string }) => {
					throw new Error(`no ${q.functionName} read`)
				},
				getContractEvents: async () => {
					throw new Error("no key read")
				},
			} as unknown as Parameters<typeof teeRegistryFor>[1]
			const bound = {
				network: own.network,
				tee: { registry, certManager, nitroValidator, deployBlock: 1n },
				expected: { ...own.expected, teeL2Recipient: recipient },
			} as Parameters<typeof teeRegistryFor>[2]
			for (const mode of [LIVE, FORK])
				expect(await teeRegistryFor(mode, l1, bound, measured)).toEqual({
					registry,
					keyRequired: false,
					pin: { teeRegistry: registry, pcr0Hash: pcr0Hash(measured), teeL2Recipient: recipient },
				})
			expect(reads.sort()).toEqual(
				[registry, nitroValidator, certManager, registry, nitroValidator, certManager].map((a) => `getCode@${a}`).sort(),
			)
		},
	)

	it("binds on Sepolia only the file's standalone registry, on its pins, and on the local stack the generation's own while it holds a key", async () => {
		const [implementation, registry, tee, certManager, nitroValidator] = [
			"0x00000000000000000000000000000000000000c1",
			addressOf(generatePrivateKey()),
			addressOf(generatePrivateKey()),
			addressOf(generatePrivateKey()),
			addressOf(generatePrivateKey()),
		]
		const reads: string[] = []
		const stackPcr0Hash: Hex = `0x${"5e".repeat(32)}`
		const recipient: Hex = `0x${"0c1d".padStart(64, "0")}`
		const answers: Record<string, string> = {
			IMPLEMENTATION: implementation,
			TEE_REGISTRY: registry,
			L2_RECIPIENT: recipient,
			PCR0_HASH: stackPcr0Hash,
			TEE_CERT_MANAGER: certManager,
			TEE_NITRO_VALIDATOR: nitroValidator,
		}
		const l1 = (held: boolean) =>
			({
				readContract: async (q: { address: Address; functionName: string; args?: [Address] }) => {
					reads.push(`${q.functionName}@${q.address}`)
					return answers[q.functionName] ?? (held && q.args?.[0] === tee)
				},
				getContractEvents: async (q: { address: Address }) => {
					reads.push(`TEEAdded@${q.address}`)
					return [{ args: { tee } }]
				},
				getCode: async (q: { address: Address }) => {
					reads.push(`getCode@${q.address}`)
					return "0x"
				},
			}) as unknown as Parameters<typeof teeRegistryFor>[1]
		const enclave = (message: RegExp) => ({ name: "GuardError", guard: "enclave", message: expect.stringMatching(message) })
		const measured: Hex = `0x${"ab".repeat(48)}`
		const bare = { network: own.network, expected: own.expected }
		const bound = {
			...bare,
			tee: { registry, certManager, nitroValidator, deployBlock: 1n },
			expected: { ...own.expected, teeL2Recipient: recipient },
		} as Parameters<typeof teeRegistryFor>[2]
		for (const mode of [LIVE, FORK]) {
			await expect(teeRegistryFor(mode, l1(true), bare, measured)).rejects.toMatchObject(
				enclave(/chain 11155111 .*deploy-tee-registry/),
			)
			await expect(teeRegistryFor(mode, l1(true), { ...bound, expected: own.expected }, measured)).rejects.toMatchObject(
				enclave(/teeL2Recipient/),
			)
			await expect(teeRegistryFor(mode, l1(true), bound, undefined)).rejects.toMatchObject(enclave(/no measured PCR0/))
			await expect(teeRegistryFor(mode, l1(true), bound, TEST_ONLY_PCR0S[1])).rejects.toMatchObject({ guard: "enclave" })
			expect(reads).toEqual([])
			// The pinned code check is the first read, on the file's registry; a key is never asked for.
			await expect(teeRegistryFor(mode, l1(false), bound, measured)).rejects.toMatchObject({
				guard: "pins",
				message: expect.stringMatching(/has no code/),
			})
			expect(reads).toEqual([`getCode@${registry}`])
			reads.length = 0
		}
		const noGeneration: Mode = { kind: "rehearse", manifest: stackManifest(own.network) }
		await expect(teeRegistryFor(noGeneration, l1(true), bare, undefined)).rejects.toMatchObject(enclave(/has no generation/))
		expect(reads).toEqual([])
		// Its bridge would bind the stack's registry and carry no pin, which the schema refuses beside a tee section.
		await expect(teeRegistryFor(noGeneration, l1(true), bound, undefined)).rejects.toMatchObject(enclave(/standalone tee section/))
		expect(reads).toEqual([])
		// A rehearsal binds the stack's registry under the pin its manifest records for it, which the hub then holds.
		const stackPinned = (pin: Record<string, string | undefined>): Mode => {
			const m = toStackManifest(own)
			const path = join(scratchHome(), "stack.json")
			writeFileSync(path, serializeStackManifest({ ...m, bridge: { ...(m.bridge as NonNullable<typeof m.bridge>), ...pin } }))
			return { kind: "rehearse", manifest: path }
		}
		const pin = { teeRegistry: registry, pcr0Hash: stackPcr0Hash, teeL2Recipient: recipient }
		const stack = stackPinned(pin)
		await expect(teeRegistryFor(stack, l1(false), bare, undefined)).rejects.toMatchObject(enclave(/holds no registered key/))
		reads.length = 0
		expect(await teeRegistryFor(stack, l1(true), bare, undefined)).toEqual({ registry, keyRequired: true, pin })
		const factory = requireSections(own, ["bridge"]).bridge.factory
		expect(reads).toEqual([
			`IMPLEMENTATION@${factory}`,
			`TEE_REGISTRY@${implementation}`,
			`TEEAdded@${registry}`,
			`isTeeRegistered@${registry}`,
			`L2_RECIPIENT@${registry}`,
			`PCR0_HASH@${registry}`,
			`TEE_CERT_MANAGER@${registry}`,
			`TEE_NITRO_VALIDATOR@${registry}`,
		])
		const pins = (message: RegExp) => ({ name: "GuardError", guard: "pins", message: expect.stringMatching(message) })
		await expect(
			teeRegistryFor(stackPinned({ ...pin, teeL2Recipient: `0x${"0e".padStart(64, "0")}` }), l1(true), bare, undefined),
		).rejects.toMatchObject(pins(/names L2_RECIPIENT/))
		await expect(
			teeRegistryFor(stackPinned({ ...pin, pcr0Hash: `0x${"5f".repeat(32)}` }), l1(true), bare, undefined),
		).rejects.toMatchObject(pins(/pins PCR0_HASH/))
		const unpinned = { teeRegistry: undefined, pcr0Hash: undefined, teeL2Recipient: undefined }
		await expect(teeRegistryFor(stackPinned(unpinned), l1(true), bare, undefined)).rejects.toMatchObject(enclave(/records no pin/))
		await expect(teeRegistryFor(stackPinned({ ...pin, teeRegistry: certManager }), l1(true), bare, undefined)).rejects.toMatchObject(
			enclave(/portals bind/),
		)
	})

	it("lets only the measured image's PCR0 be pinned outside a local rehearsal, and never a TEST-ONLY one", () => {
		const measured: Hex = `0x${"ab".repeat(48)}`
		const upper = (h: Hex) => `0x${h.slice(2).toUpperCase()}` as Hex
		const local: Mode = { kind: "rehearse", manifest: "stack.json" }
		const fork: Mode = { kind: "rehearse-fork", url: "http://127.0.0.1:8545" }
		for (const pcr0 of TEST_ONLY_PCR0S) {
			expect(() => assertRegistryPcr0(LIVE, pcr0, pcr0)).toThrow(refusedBy("enclave"))
			expect(() => assertRegistryPcr0(fork, upper(pcr0), measured)).toThrow(/TEST-ONLY/)
			expect(() => assertRegistryPcr0(local, pcr0, undefined)).not.toThrow()
		}
		expect(() => assertRegistryPcr0(local, measured, undefined)).not.toThrow()
		expect(() => assertRegistryPcr0(LIVE, measured, undefined)).toThrow(/no measured PCR0/)
		expect(() => assertRegistryPcr0(LIVE, measured, "0x12")).toThrow(/no measured PCR0/)
		expect(() => assertRegistryPcr0(LIVE, measured, `0x${"cd".repeat(48)}`)).toThrow(/not the measured image's/)
		for (const malformed of [measured.slice(0, -2), `0x${"ab".repeat(32)}`, `0x${"zz".repeat(48)}`, `0X${"ab".repeat(48)}`])
			expect(() => assertRegistryPcr0(local, malformed as Hex, measured)).toThrow(/not 48 bytes/)
		expect(() => assertRegistryPcr0(LIVE, measured, upper(measured))).not.toThrow()
	})

	it("denylists the local stand-in, every recorded TEST-ONLY image and the debug-mode PCR0", () => {
		const root = fileURLToPath(new URL("../../../", import.meta.url))
		const source = (path: string) => readFileSync(join(root, path), "utf8")
		const local = /LOCAL_PCR0: Hex =\s*"(0x[0-9a-f]{96})"/.exec(source("packages/tee-signer/src/index.ts"))?.[1]
		const fixtures = "contracts/bridge/evm/test/fixtures"
		const recorded = readdirSync(join(root, fixtures), { recursive: true, encoding: "utf8" })
			.filter((f) => f.endsWith(".json") && `${f}${source(join(fixtures, f))}`.includes("TEST-ONLY"))
			.map((f) => (JSON.parse(source(join(fixtures, f))) as { pcr0: string }).pcr0)
		const debugHash = /DEBUG_MODE_PCR0_HASH = (0x[0-9a-f]{64})/.exec(source("contracts/bridge/evm/src/tee/TEERegistrationLib.sol"))?.[1]
		const debug = TEST_ONLY_PCR0S.find((p) => keccak256(p) === debugHash)
		expect([local, recorded.length > 0, debug]).toEqual([expect.stringMatching(/^0x/), true, expect.stringMatching(/^0x/)])
		for (const pcr0 of [local, ...recorded]) expect(TEST_ONLY_PCR0S).toContain(pcr0?.toLowerCase())
	})

	it("pins live URLs by equality and keeps a rehearsal on loopback and chain 31337", () => {
		expect(() => assertTransport(withNetwork({ l1Rpc: "https://ethereum-sepolia-rpc.publicnode.com/" }), LIVE, true)).toThrow(
			refusedBy("transport"),
		)
		expect(() => assertTransport(withNetwork({ aztecNode: "https://evil.example" }), LIVE, true)).toThrow(refusedBy("transport"))
		expect(() => assertTransport(offline({}), LIVE, true)).toThrow(/no l1SendRpc/)
		expect(() => assertTransport(withNetwork({ l1SendRpc: own.network.l1Rpc }), LIVE, true)).toThrow(/pinned L1 send URL/)
		expect(() => assertTransport(own, LIVE, true)).not.toThrow()
		const local = offline({ l1ChainId: 31337, l1Rpc: "http://127.0.0.1:8545", aztecNode: "http://127.0.0.1:8080" })
		const stack: Mode = { kind: "rehearse", manifest: stackManifest(local.network) }
		expect(() => assertTransport(local, stack, true)).not.toThrow()
		expect(() => assertTransport(local, LIVE, true)).toThrow(refusedBy("transport"))
		expect(() => assertTransport(own, stack, true)).toThrow(refusedBy("transport"))
		const fork: Mode = { kind: "rehearse-fork", url: "http://127.0.0.1:9545" }
		expect(() => assertTransport(offline({ l1Rpc: "http://127.0.0.1:9545" }), fork, false)).not.toThrow()
		expect(() => assertTransport(offline({ l1Rpc: fork.url, l1SendRpc: fork.url }), fork, false)).not.toThrow()
		expect(() => assertTransport(withNetwork({ l1Rpc: fork.url }), fork, false)).toThrow(/send endpoint must be loopback/)
		expect(() => assertTransport(own, fork, false)).toThrow(refusedBy("transport"))
	})

	it("keeps a fork's sends on the URL argv names: the fork's own, or the one argv names in front of it", () => {
		const [url, front, remote] = ["http://127.0.0.1:9545", "http://127.0.0.1:9546", "https://sepolia.example"]
		const fork: Mode = { kind: "rehearse-fork", url }
		const fronted: Mode = { kind: "rehearse-fork", url, sendUrl: front }
		const file = (l1SendRpc?: string) => offline({ l1Rpc: url, l1SendRpc })
		expect(() => assertTransport(file(front), fronted, false)).not.toThrow()
		for (const [d, mode] of [
			[file(front), fork],
			[file(undefined), fronted],
			[file(url), fronted],
			[file(remote), { kind: "rehearse-fork", url, sendUrl: remote }],
		] as const)
			expect(() => assertTransport(d, mode, false)).toThrow(refusedBy("transport"))
	})

	it("names what each transport refusal is about: the chain, the fork's own L1, a rehearsal endpoint off loopback, the send URL", () => {
		const local = offline({ l1ChainId: 31337, l1Rpc: "http://127.0.0.1:8545", aztecNode: "http://127.0.0.1:8080" })
		expect(() => assertTransport(local, LIVE, true)).toThrow("the file names chain 31337, this mode signs on 11155111")
		const fork: Mode = { kind: "rehearse-fork", url: "http://127.0.0.1:9545" }
		expect(() => assertTransport(offline({ l1Rpc: "http://127.0.0.1:9546" }), fork, false)).toThrow(
			"a fork rehearsal signs only on the loopback anvil it started, not http://127.0.0.1:9546",
		)
		const remote: Mode = { kind: "rehearse-fork", url: "https://fork.example" }
		expect(() => assertTransport(offline({ l1Rpc: remote.url }), remote, false)).toThrow(
			"a fork rehearsal signs only on the loopback anvil it started, not https://fork.example",
		)
		const stack: Mode = { kind: "rehearse", manifest: stackManifest(local.network) }
		const at = (n: Partial<TestnetDeployment["network"]>) => offline({ ...local.network, ...n })
		expect(() => assertTransport(at({ l1Rpc: "https://l1.example" }), stack, false)).toThrow(
			"a rehearsal's L1 must be loopback, not https://l1.example",
		)
		expect(() => assertTransport(at({ aztecNode: "https://node.example" }), stack, true)).toThrow(
			"a rehearsal's node must be loopback, not https://node.example",
		)
		// An L1-only command is not held to a loopback node, only to the stack's.
		expect(() => assertTransport(at({ aztecNode: "https://node.example" }), stack, false)).toThrow(
			"the file's node https://node.example is not the stack's http://127.0.0.1:8080",
		)
		expect(() => assertTransport(withNetwork({ l1SendRpc: own.network.l1Rpc }), LIVE, true)).toThrow(
			`${own.network.l1Rpc} is not the pinned L1 send URL`,
		)
		expect(() => assertTransport(local, REHEARSE, false)).toThrow(/manifest \/m\.json cannot be read: ENOENT/)
		const pool1 = parseDeployment(pool1Json)
		expect(() => assertTransport({ ...pool1, pool: undefined }, LIVE, true)).not.toThrow()
	})

	it("refuses every L2 command on a fork, whose node would be the real testnet's", () => {
		const fork: Mode = { kind: "rehearse-fork", url: "http://127.0.0.1:9545" }
		expect(() => assertTransport(offline({ l1Rpc: fork.url }), fork, true)).toThrow(/local stack with --rehearse/)
	})

	it("holds a stack rehearsal to the L1 and node of the manifest named in argv", () => {
		const local = offline({ l1ChainId: 31337, l1Rpc: "http://127.0.0.1:8545", aztecNode: "http://127.0.0.1:8080" })
		const other = (n: Partial<TestnetDeployment["network"]>): Mode => ({
			kind: "rehearse",
			manifest: stackManifest({ ...local.network, ...n }),
		})
		expect(() => assertTransport(local, other({ l1Rpc: "http://127.0.0.1:8546" }), false)).toThrow(/not the stack's/)
		expect(() => assertTransport(local, other({ aztecNode: "http://localhost:8080" }), false)).toThrow(/not the stack's/)
		expect(() => assertTransport(local, REHEARSE, false)).toThrow(/cannot be read/)
	})

	it("on a fork, refuses an L1 that is not the pinned anvil, and asks nothing in any other mode", async () => {
		const answering = (version: string) => ({ request: async () => version })
		await expect(assertForkNode(answering(ANVIL_CLIENT_VERSION), FORK)).resolves.toBeUndefined()
		await expect(assertForkNode(answering("Geth/v1.14.0"), FORK)).rejects.toThrow(refusedBy("fork"))
		await expect(assertForkNode(answering("anvil/v1.8.5"), FORK)).rejects.toThrow(refusedBy("fork"))
		const unasked = { request: () => Promise.reject(new Error("asked")) }
		for (const mode of [LIVE, REHEARSE]) await expect(assertForkNode(unasked, mode)).resolves.toBeUndefined()
	})

	it("refuses mainnet by name and any chain but the mode's", async () => {
		const at = (id: number) => ({ getChainId: async () => id })
		await expect(assertL1Chain(at(1), LIVE)).rejects.toThrow(/mainnet/)
		await expect(assertL1Chain(at(31337), LIVE)).rejects.toThrow(refusedBy("chain"))
		await expect(assertL1Chain(at(11155111), REHEARSE)).rejects.toThrow(refusedBy("chain"))
		await expect(assertL1Chain(at(11155111), LIVE)).resolves.toBeUndefined()
	})

	it.each(["rollupAddress", "registryAddress", "inboxAddress", "outboxAddress"] as const)(
		"refuses a node whose %s is not the file's",
		async (field) => {
			const n = own.network
			const addresses = { rollupAddress: n.rollup, registryAddress: n.l1Registry, inboxAddress: n.inbox, outboxAddress: n.outbox }
			const info = { l1ChainId: n.l1ChainId, rollupVersion: n.rollupVersion, l1ContractAddresses: addresses }
			await expect(assertNode({ getNodeInfo: async () => info }, own)).resolves.toBeUndefined()
			const moved = {
				...info,
				l1ContractAddresses: { ...addresses, [field]: "0x000000000000000000000000000000000000dEaD" as Address },
			}
			await expect(assertNode({ getNodeInfo: async () => moved }, own)).rejects.toThrow(refusedBy("node"))
		},
	)

	it("refuses a node on another L1 chain or rollup version, naming both", async () => {
		const n = own.network
		const addresses = { rollupAddress: n.rollup, registryAddress: n.l1Registry, inboxAddress: n.inbox, outboxAddress: n.outbox }
		const info = { l1ChainId: n.l1ChainId, rollupVersion: n.rollupVersion, l1ContractAddresses: addresses }
		await expect(assertNode({ getNodeInfo: async () => ({ ...info, l1ChainId: 1 }) }, own)).rejects.toThrow(
			`the node follows chain 1, not ${n.l1ChainId}`,
		)
		await expect(assertNode({ getNodeInfo: async () => ({ ...info, rollupVersion: n.rollupVersion + 1 }) }, own)).rejects.toThrow(
			`rollup version ${n.rollupVersion + 1}, not ${n.rollupVersion}`,
		)
	})

	it("refuses a uid the password database has no entry for, and any uid on a host without getent", () => {
		expect(() => accountHome(2_147_483_646)).toThrow("the password database has no home for uid 2147483646")
		const uid = process.getuid?.() ?? -1
		const path = process.env.PATH
		// A missing directory, not "": Bun searches a default PATH when PATH is empty and finds getent.
		process.env.PATH = join(scratchHome(), "no-bin")
		try {
			expect(() => accountHome(uid)).toThrow(
				expect.objectContaining({
					name: "GuardError",
					guard: "keys",
					message: `keys: the password database has no home for uid ${uid}`,
				}),
			)
		} finally {
			if (path === undefined) delete process.env.PATH
			else process.env.PATH = path
		}
	})

	it("reads the key file live and on a fork (a scratch one only), the environment on the local stack, and never echoes a value", () => {
		const key = generatePrivateKey()
		const spec = [{ name: "GUARDIAN_KEY", kind: "l1" }] as const
		const home = scratchHome()
		const file = writeKeyFile(home, [`GUARDIAN_KEY=${key}`])
		expect(readKeys(spec, LIVE, { env: { PP_REHEARSE_GUARDIAN_KEY: key }, file }, addressOf)).toEqual({ GUARDIAN_KEY: key })
		// Only a fork rehearsal is held to a scratch key file.
		expect(readKeys(spec, LIVE, { env: {}, file, accountHome: home }, addressOf)).toEqual({ GUARDIAN_KEY: key })
		expect(readKeys(spec, FORK, { env: {}, file, accountHome: scratchHome() }, addressOf)).toEqual({ GUARDIAN_KEY: key })
		expect(() => readKeys(spec, FORK, { env: {}, file, accountHome: home }, addressOf)).toThrow(/scratch key file/)
		const passwdHome = scratchHome()
		expect(() => assertScratchKeyFile(keyFilePath(passwdHome), passwdHome)).toThrow(refusedBy("keys"))
		const refused = (() => {
			try {
				readKeys(spec, REHEARSE, { env: { PP_REHEARSE_GUARDIAN_KEY: key }, file }, addressOf)
			} catch (e) {
				return e as GuardError
			}
		})()
		expect(refused?.message).toMatch(/anvil/)
		expect(refused?.message).not.toContain(key.slice(2))
		const anvil = mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: 3 })
		const anvilKey = `0x${Buffer.from(anvil.getHdKey().privateKey as Uint8Array).toString("hex")}` as Hex
		const unreadable = join(home, "absent", "testnet.env")
		expect(readKeys(spec, REHEARSE, { env: { PP_REHEARSE_GUARDIAN_KEY: anvilKey }, file: unreadable }, addressOf)).toEqual({
			GUARDIAN_KEY: anvilKey,
		})
		expect(redact(`echo ${key} ${key.slice(2).toUpperCase()}`)).toBe("echo [redacted] [redacted]")
	})

	it("on the local stack, refuses a missing or malformed variable by name, and checks only L1 keys against anvil's", () => {
		const poster = [{ name: "BOT_POSTER_SECRET", kind: "l2" }] as const
		expect(() => readKeys([{ name: "GUARDIAN_KEY", kind: "l1" }], REHEARSE, { env: {} }, addressOf)).toThrow(
			"PP_REHEARSE_GUARDIAN_KEY is not set to a valid l1 key",
		)
		expect(() => readKeys(poster, REHEARSE, { env: { PP_REHEARSE_BOT_POSTER_SECRET: "SENTINEL" } }, addressOf)).toThrow(
			"PP_REHEARSE_BOT_POSTER_SECRET is not set to a valid l2 key",
		)
		const secret = generateKey("l2")
		expect(readKeys(poster, REHEARSE, { env: { PP_REHEARSE_BOT_POSTER_SECRET: secret } }, addressOf)).toEqual({
			BOT_POSTER_SECRET: secret,
		})
	})
})
