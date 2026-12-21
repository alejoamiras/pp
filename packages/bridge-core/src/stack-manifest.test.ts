import { spawnSync } from "node:child_process"
import { basename, delimiter, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { LOCAL_ASP } from "../scripts/sandbox/constants"
import {
	LOCAL_ASP_SIGNER,
	loopbackOrigin,
	parseStackManifest,
	requireBlocks,
	type StackManifest,
	serializeStackManifest,
} from "./stack-manifest"
import { DEBUG_MODE_PCR0_HASH } from "./tee-hashes"

const evm = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as const
const aztec = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as const

const POOL_ONLY: StackManifest = {
	version: 1,
	chainId: 31337,
	l1Rpc: "http://127.0.0.1:10285",
	aztecNode: "http://127.0.0.1:12024",
	pool: {
		poolVault: evm(1),
		entrypoint: evm(2),
		aspRegistry: evm(3),
		keystore: evm(4),
		asset: evm(5),
		deployBlock: 18n,
		aspApiUrl: "http://127.0.0.1:19001",
	},
}

const FULL: StackManifest = {
	...POOL_ONLY,
	bridge: {
		factory: evm(6),
		portal: evm(7),
		hub: aztec(8),
		token: aztec(9),
		registry: aztec(10),
		deployBlock: 2n ** 64n + 1n,
		decimals: 6,
		nameWord: aztec(13),
		symbolWord: aztec(14),
	},
	bot: { url: "http://localhost:19002", poster: aztec(11), birthIntake: aztec(12) },
	artifacts: { baseUrl: "http://[::1]:19003/artifacts" },
}

const PINNED: StackManifest = {
	...FULL,
	bridge: {
		...(FULL.bridge as NonNullable<StackManifest["bridge"]>),
		teeRegistry: evm(15),
		pcr0Hash: aztec(16),
		teeL2Recipient: aztec(17),
	},
}

const RECORDED: StackManifest = {
	...PINNED,
	bridge: {
		...(PINNED.bridge as NonNullable<StackManifest["bridge"]>),
		registryArgs: { admin: aztec(18), poster: aztec(11), birthIntake: aztec(12), aspSigner: evm(19), aspWindowSec: 900 },
	},
}

/** A record written before the registry took the ASP key and window. */
const RECORDED_BEFORE_ASP: StackManifest = {
	...PINNED,
	bridge: {
		...(PINNED.bridge as NonNullable<StackManifest["bridge"]>),
		registryArgs: { admin: aztec(18), poster: aztec(11), birthIntake: aztec(12) },
	},
}

const SIGNED: StackManifest = {
	...PINNED,
	bridge: { ...(PINNED.bridge as NonNullable<StackManifest["bridge"]>), signer: { url: "http://127.0.0.1:19004" } },
}

/** What a reader gets: the serialized text, decoded. */
const decoded = (m: StackManifest) => JSON.parse(serializeStackManifest(m)) as Record<string, unknown>

describe("stack manifest", () => {
	it.each([
		["full", FULL],
		["pool-only", POOL_ONLY],
		["enclave-pinned", PINNED],
		["registry-recorded", RECORDED],
		["registry-recorded-before-asp", RECORDED_BEFORE_ASP],
		["local-signer", SIGNED],
	])("a %s manifest survives a round trip unchanged", (_name, m) => {
		const text = serializeStackManifest(m)
		expect(text.endsWith("}\n")).toBe(true)
		expect(text).toContain('\n\t"version": 1')
		expect(parseStackManifest(JSON.parse(text))).toEqual(m)
	})

	it("reads a bot block with or without its ASP record file, and refuses one that names any path but a bare file", () => {
		const bot = decoded(FULL).bot as object
		const withFile = { ...decoded(FULL), bot: { ...bot, aspRecordFile: "asp-record.json" } }
		expect(parseStackManifest(withFile).bot).toMatchObject({ aspRecordFile: "asp-record.json" })
		expect(parseStackManifest(decoded(FULL)).bot).not.toHaveProperty("aspRecordFile")
		for (const name of ["../asp-record.json", "/tmp/asp-record.json", "runs/asp-record.json", ".asp.json", "asp-record.txt", ""])
			expect(() => parseStackManifest({ ...decoded(FULL), bot: { ...bot, aspRecordFile: name } }), name).toThrow(
				"bot.aspRecordFile: expected a bare lower-case .json file name",
			)
	})

	it("writes bigints as decimal strings, and refuses to write a manifest it would not read", () => {
		expect(decoded(FULL).bridge).toMatchObject({ deployBlock: "18446744073709551617" })
		expect(() => serializeStackManifest({ ...POOL_ONLY, l1Rpc: "http://10.0.0.5:8545" })).toThrow("l1Rpc: chain 31337")
	})

	it.each([
		["an unknown key", { ...decoded(POOL_ONLY), extra: 1 }, '(root): Unrecognized key: "extra"'],
		[
			"an unknown nested key",
			{ ...decoded(POOL_ONLY), pool: { ...POOL_ONLY.pool, deployBlock: "18", relay: evm(9) } },
			'pool: Unrecognized key: "relay"',
		],
		["version 2", { ...decoded(POOL_ONLY), version: 2 }, "version:"],
		[
			"a bigint as a JSON number",
			{ ...decoded(POOL_ONLY), pool: { ...(decoded(POOL_ONLY).pool as object), deployBlock: 18 } },
			"pool.deployBlock:",
		],
		[
			"a non-loopback L1 URL on chain 31337",
			{ ...decoded(POOL_ONLY), l1Rpc: "http://10.0.0.5:8545" },
			"l1Rpc: chain 31337 needs a loopback",
		],
		["https on chain 31337", { ...decoded(FULL), artifacts: { baseUrl: "https://127.0.0.1/a" } }, "artifacts.baseUrl: chain 31337"],
		[
			"a malformed nested URL",
			{ ...decoded(POOL_ONLY), pool: { ...(decoded(POOL_ONLY).pool as object), aspApiUrl: "garbage" } },
			"stack manifest failed strict validation — pool.aspApiUrl:",
		],
		[
			"a 19-byte address",
			{ ...decoded(POOL_ONLY), pool: { ...(decoded(POOL_ONLY).pool as object), poolVault: `0x${"ab".repeat(19)}` } },
			"pool.poolVault:",
		],
		[
			"a 31-byte Aztec address",
			{ ...decoded(FULL), bridge: { ...(decoded(FULL).bridge as object), hub: `0x${"cd".repeat(31)}` } },
			"bridge.hub:",
		],
		[
			"an Aztec address at the field modulus",
			{
				...decoded(FULL),
				bridge: {
					...(decoded(FULL).bridge as object),
					token: "0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001",
				},
			},
			"bridge.token: expected an Aztec address, a field element",
		],
		[
			"an address with a prefix",
			{ ...decoded(POOL_ONLY), pool: { ...(decoded(POOL_ONLY).pool as object), asset: `a${evm(5)}` } },
			"pool.asset:",
		],
		[
			"an address one digit long",
			{ ...decoded(POOL_ONLY), pool: { ...(decoded(POOL_ONLY).pool as object), asset: `${evm(5)}0` } },
			"pool.asset:",
		],
		[
			"an Aztec address with a prefix",
			{ ...decoded(FULL), bot: { ...(decoded(FULL).bot as object), poster: `a${aztec(11)}` } },
			"bot.poster:",
		],
		[
			"an Aztec address one digit long",
			{ ...decoded(FULL), bot: { ...(decoded(FULL).bot as object), poster: `${aztec(11)}0` } },
			"bot.poster:",
		],
		[
			"a block with a leading zero",
			{ ...decoded(POOL_ONLY), pool: { ...(decoded(POOL_ONLY).pool as object), deployBlock: "018" } },
			"pool.deployBlock:",
		],
		[
			"a block in hex",
			{ ...decoded(POOL_ONLY), pool: { ...(decoded(POOL_ONLY).pool as object), deployBlock: "0x12" } },
			"pool.deployBlock:",
		],
		[
			"a non-loopback bot URL on chain 31337",
			{ ...decoded(FULL), bot: { ...(decoded(FULL).bot as object), url: "http://10.0.0.5:1" } },
			"bot.url: chain 31337",
		],
		["a scheme that ends in http", { ...decoded(POOL_ONLY), chainId: 11155111, l1Rpc: "xhttp://rpc.example.org" }, "l1Rpc:"],
		["a scheme that starts with https", { ...decoded(POOL_ONLY), chainId: 11155111, l1Rpc: "httpsx://rpc.example.org" }, "l1Rpc:"],
	])("refuses %s, naming the field", (_name, json, field) => {
		expect(() => parseStackManifest(json)).toThrow(field)
	})

	it.each([
		...(
			[
				["teeRegistry"],
				["pcr0Hash"],
				["teeL2Recipient"],
				["teeRegistry", "pcr0Hash"],
				["teeRegistry", "teeL2Recipient"],
				["pcr0Hash", "teeL2Recipient"],
			] as const
		).map((left): [string, Record<string, undefined>, string] => [
			`an enclave pin without ${left.join(" and ")}`,
			Object.fromEntries(left.map((k) => [k, undefined])),
			"bridge.teeRegistry: teeRegistry, pcr0Hash and teeL2Recipient come together",
		]),
		["a zero registry", { teeRegistry: evm(0) }, "bridge.teeRegistry: teeRegistry must not be zero"],
		["a zero PCR0 hash", { pcr0Hash: aztec(0) }, "bridge.pcr0Hash: pcr0Hash must not be zero"],
		["a zero L2 recipient", { teeL2Recipient: aztec(0) }, "bridge.teeL2Recipient: teeL2Recipient must not be zero"],
		["the debug image's PCR0 hash", { pcr0Hash: DEBUG_MODE_PCR0_HASH }, "bridge.pcr0Hash: pcr0Hash is the debug image's"],
		[
			"the debug image's PCR0 hash in capitals",
			{ pcr0Hash: `0x${DEBUG_MODE_PCR0_HASH.slice(2).toUpperCase()}` },
			"bridge.pcr0Hash: pcr0Hash is the debug image's",
		],
	])("refuses %s", (_name, change, message) => {
		const bridge = Object.fromEntries(
			Object.entries({ ...(decoded(PINNED).bridge as object), ...change }).filter(([, v]) => v !== undefined),
		)
		expect(() => parseStackManifest({ ...decoded(PINNED), bridge })).toThrow(message)
	})

	it("names a malformed Aztec address and a non-loopback URL together", () => {
		const both = {
			...decoded(FULL),
			l1Rpc: "https://rpc.example.org",
			bridge: { ...(decoded(FULL).bridge as object), token: `0x${"cd".repeat(31)}` },
		}
		expect(() => parseStackManifest(both)).toThrow(/bridge\.token: expected a 32-byte.*l1Rpc: chain 31337 needs a loopback/)
	})

	it("refuses a registry record without every role, with another key, a role off the field, or half or out of range an ASP pair", () => {
		const args = (decoded(RECORDED).bridge as { registryArgs: Record<string, unknown> }).registryArgs
		const { birthIntake: _, ...short } = args
		const { aspWindowSec: __, ...keyOnly } = args
		const { aspSigner: ___, ...windowOnly } = args
		const bad = [
			short,
			{ ...args, owner: aztec(19) },
			{ ...args, poster: `0x${"ff".repeat(32)}` },
			keyOnly,
			windowOnly,
			{ ...args, aspSigner: evm(0) },
			{ ...args, aspWindowSec: 0 },
			{ ...args, aspWindowSec: 2 ** 32 },
			{ ...args, aspWindowSec: 1.5 },
		]
		for (const registryArgs of bad) {
			const bridge = { ...(decoded(RECORDED).bridge as object), registryArgs }
			expect(() => parseStackManifest({ ...decoded(RECORDED), bridge })).toThrow(/bridge\.registryArgs/)
		}
	})

	it("records the local stacks' ASP key, whose private key is public, in any case, on chain 31337 only", () => {
		expect(LOCAL_ASP_SIGNER).toBe(LOCAL_ASP.aspSigner)
		const bridge = decoded(RECORDED).bridge as { registryArgs: Record<string, unknown> }
		const upper = `0x${LOCAL_ASP_SIGNER.slice(2).toUpperCase()}`
		for (const aspSigner of [LOCAL_ASP_SIGNER, upper]) {
			const local = { ...decoded(RECORDED), bridge: { ...bridge, registryArgs: { ...bridge.registryArgs, aspSigner } } }
			expect(parseStackManifest(local).bridge?.registryArgs?.aspSigner).toBe(aspSigner)
			expect(() => parseStackManifest({ ...local, chainId: 11155111 })).toThrow(
				/bridge\.registryArgs\.aspSigner: the local stacks' ASP key, whose private key is public/,
			)
		}
	})

	it("takes as a loopback origin only http://localhost:<port> or http://127.0.0.1:<port>, port 1 to 65535, written as a browser writes it", () => {
		for (const ok of ["http://localhost:1", "http://127.0.0.1:5173", "http://localhost:65535"]) expect(loopbackOrigin(ok), ok).toBe(ok)
		for (const bad of [
			"http://localhost",
			"http://localhost:0",
			"http://localhost:65536",
			"http://localhost:99999",
			"http://localhost:80",
			"http://localhost:05173",
			"http://localhost:5173/",
			"http://LOCALHOST:5173",
			"https://localhost:5173",
			"http://[::1]:5173",
			"http://u@localhost:5173",
			"http://localhost:5173/rpc",
			"null",
			"",
		])
			expect(loopbackOrigin(bad), bad).toBeUndefined()
	})

	it("names a local signer only on chain 31337, beside an enclave pin, at a loopback origin it can bind", () => {
		const withSigner = (url: string, from: StackManifest = PINNED) => ({
			...decoded(from),
			bridge: { ...(decoded(from).bridge as object), signer: { url } },
		})
		expect(parseStackManifest(withSigner("http://localhost:19004")).bridge?.signer?.url).toBe("http://localhost:19004")
		const refused: [string, Record<string, unknown>, RegExp][] = [
			["another chain", { ...withSigner("http://127.0.0.1:19004"), chainId: 11155111 }, /bridge\.signer: .*chain 31337/],
			["no enclave pin", withSigner("http://127.0.0.1:19004", FULL), /bridge\.signer: .*enclave pin/],
			["IPv6 loopback", withSigner("http://[::1]:19004"), /bridge\.signer\.url/],
			["another host", withSigner("http://10.0.0.2:19004"), /bridge\.signer\.url/],
			["https", withSigner("https://127.0.0.1:19004"), /bridge\.signer\.url/],
			["no port", withSigner("http://127.0.0.1"), /bridge\.signer\.url/],
			["a path", withSigner("http://127.0.0.1:19004/rpc"), /bridge\.signer\.url/],
			["credentials", withSigner("http://u:p@127.0.0.1:19004"), /bridge\.signer\.url/],
			["a trailing slash", withSigner("http://127.0.0.1:19004/"), /bridge\.signer\.url/],
			["port 0", withSigner("http://127.0.0.1:0"), /bridge\.signer\.url/],
			[
				"another key",
				{
					...withSigner("http://127.0.0.1:19004"),
					bridge: { ...(decoded(SIGNED).bridge as object), signer: { url: "http://127.0.0.1:19004", origin: "x" } },
				},
				/bridge\.signer/,
			],
		]
		for (const [name, m, message] of refused) expect(() => parseStackManifest(m), name).toThrow(message)
	})

	it("accepts a remote URL off chain 31337", () => {
		const sepolia = { ...decoded(POOL_ONLY), chainId: 11155111, l1Rpc: "https://rpc.example.org" }
		expect(parseStackManifest(sepolia).l1Rpc).toBe("https://rpc.example.org")
	})

	it("requireBlocks names the blocks a manifest lacks", () => {
		expect(() => requireBlocks(POOL_ONLY, ["bridge"])).toThrow(/^stack manifest has no bridge block$/)
		expect(() => requireBlocks(POOL_ONLY, ["bridge", "bot"])).toThrow("no bridge, bot blocks")
		expect(requireBlocks(FULL, ["bridge", "bot", "artifacts"]).bridge.hub).toBe(aztec(8))
	})
})

// apps/web's Vite config loads this entry under native Node, which strips types only and needs each relative
// specifier to name a real file; Bun and vitest forgive an extensionless one.
it("native Node loads the entry by its package name", () => {
	// `bun --bun` puts a `node` that runs Bun first on PATH, in a `bun-node-*` directory.
	const PATH = (process.env.PATH ?? "")
		.split(delimiter)
		.filter((dir) => !basename(dir).startsWith("bun-node-"))
		.join(delimiter)
	const load = [
		'if (process.versions.bun) throw new Error("the node on PATH runs Bun")',
		'const m = await import("@pp/bridge-core/stack-manifest")',
		'console.log(Object.keys(m).sort().join(","))',
	].join("; ")
	const node = spawnSync("node", ["--input-type=module", "-e", load], {
		cwd: resolve(__dirname, ".."),
		env: { ...process.env, PATH },
		encoding: "utf8",
		timeout: 30_000,
	})
	if (node.error) throw new Error(`could not run node, which this test requires on PATH: ${node.error.message}`)
	expect(node.status, node.stderr).toBe(0)
	expect(node.stdout.trim().split(",")).toEqual(expect.arrayContaining(["parseStackManifest", "isLoopbackUrl"]))
})
