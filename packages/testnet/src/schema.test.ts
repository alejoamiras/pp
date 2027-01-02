import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { basename, delimiter, dirname, resolve } from "node:path"
import { expect, it } from "vitest"
import { numberToHex, pad } from "viem"
import { MAX_LIST_CADENCE_SEC } from "@pp/asp-bot"
import { LOCAL_ASP } from "@pp/bridge-core/sandbox"
import {
	BRIDGE_FIELDS,
	generationName,
	LOCAL_ASP_SIGNER,
	MAX_BOT_LIST_CADENCE_SEC,
	parseDeployment,
	serializeDeployment,
	TEE_FIELDS,
} from "./schema"

/** A template in today's form, decoded only, for a case to edit before it parses. */
const template = (name: string) => JSON.parse(readFileSync(resolve(import.meta.dirname, `../fixtures/${name}.template.json`), "utf8"))

const IMPORT =
	/^(?:import|export)\s+(?!type\b)(?:\{[^}]*\}|\*(?:\s+as\s+\w+)?|\w+(?:\s*,\s*\{[^}]*\})?)\s+from\s+"([^"]+)"|^import\s+"([^"]+)"/gm

/** The bare modules `file` and every relative module it reaches import at run time; `import type` is erased. */
function runtimeImports(file: string, seen = new Set<string>()): string[] {
	if (seen.has(file)) return []
	seen.add(file)
	return [...readFileSync(file, "utf8").matchAll(IMPORT)].flatMap((m) => {
		const spec = (m[1] ?? m[2]) as string
		if (!spec.startsWith(".")) return [spec]
		return runtimeImports(resolve(dirname(file), spec.endsWith(".ts") ? spec : `${spec}.ts`), seen)
	})
}

// `@pp/testnet/schema` is read by the app's build, so it must reach neither Node, Bun nor the key file.
it("the schema entry imports only zod at run time", () => {
	const walked = new Set<string>()
	expect(new Set(runtimeImports(resolve(__dirname, "schema.ts"), walked))).toEqual(new Set(["zod"]))
	expect(walked).toEqual(new Set(["schema.ts", "network.ts"].map((f) => resolve(__dirname, f))))
})

// apps/web's Vite config loads the entry under native Node, which strips types only and needs each
// relative specifier to name a real file; Bun and vitest forgive an extensionless one.
it("native Node loads the entry by its package name", () => {
	// `bun --bun` puts a `node` that runs Bun first on PATH, in a `bun-node-*` directory.
	const PATH = (process.env.PATH ?? "")
		.split(delimiter)
		.filter((dir) => !basename(dir).startsWith("bun-node-"))
		.join(delimiter)
	const load = [
		'if (process.versions.bun) throw new Error("the node on PATH runs Bun")',
		'const m = await import("@pp/testnet/schema")',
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
	expect(node.stdout.trim().split(",")).toEqual(expect.arrayContaining(["isPinned", "PINNED_URLS", "parseDeployment"]))
})

it("refuses the zero address in an address field", () => {
	const network = {
		l1ChainId: 11155111,
		rollup: "0x1f435a7f2da358caf887a470faeee7d5d5f4efba",
		l1Registry: "0xa0bfb1b494fb49041e5c6e8c2c1be09cd171c6ba",
		inbox: "0x7cdc32dd7d008870a95f1837ffd7229ef676ef8a",
		outbox: "0xa5a0f7a7bdaf280964a1922a68c83462e5f6e15b",
		rollupVersion: 679261766,
		fpc: "0x2d8fff82a3b0c15d0a89169e7d8d043e079ab94d52031f1de1e4972ebad169d3",
		l1Rpc: "https://sepolia.gateway.tenderly.co",
		aztecNode: "https://aztec-testnet.drpc.org",
		botPort: 48601,
	}
	const file = { network, target: "pool1", bundle: "ceremony" }
	expect(parseDeployment(file).network.rollup).toBe(network.rollup)
	const zero = { ...file, network: { ...network, rollup: `0x${"0".repeat(40)}` } }
	expect(() => parseDeployment(zero)).toThrow(/network\.rollup: the zero address/)
})

it("refuses an own file with an operator section, or without its postman, pool deployer, access router or relay", () => {
	const own = template("testnet-own")
	const without = (section: string, field: string) => ({ ...own, [section]: { ...own[section], [field]: undefined } })
	expect(() => parseDeployment({ ...own, operator: template("testnet-pool1").operator })).toThrow(
		/operator: the own pool has no operator section/,
	)
	for (const [section, field] of [
		["expected", "aspPostman"],
		["expected", "poolDeployer"],
		["pool", "accessRouter"],
		["pool", "relay"],
	])
		expect(() => parseDeployment(without(section, field))).toThrow(new RegExp(`${section}: the own pool names`))
	expect(() => serializeDeployment(without("pool", "relay"))).toThrow(/the own pool names its access router and relay/)
})

it("names a later generation's runs apart from the first, and refuses generation 1", () => {
	const file = template("testnet-pool1")
	expect(generationName(parseDeployment(file))).toBe("pool1")
	expect(generationName(parseDeployment({ ...file, generation: 2 }))).toBe("pool1-g2")
	expect(() => parseDeployment({ ...file, generation: 1 })).toThrow(/generation/)
})

it("takes the bot's list cadence up to the bot's own bound, such as an operator target's 600", () => {
	const file = template("testnet-pool1")
	expect(MAX_BOT_LIST_CADENCE_SEC).toBe(MAX_LIST_CADENCE_SEC)
	const at = (botListCadenceSec: number) => ({ ...file, network: { ...file.network, botListCadenceSec } })
	expect(parseDeployment(at(600)).network.botListCadenceSec).toBe(600)
	expect(parseDeployment(at(MAX_LIST_CADENCE_SEC)).network.botListCadenceSec).toBe(MAX_LIST_CADENCE_SEC)
	for (const v of [MAX_LIST_CADENCE_SEC + 1, -1, 1.5]) expect(() => parseDeployment(at(v)), String(v)).toThrow(/botListCadenceSec/)
})

it("takes the own pool's mockAsp block, and refuses a non-positive bound, maxValue past valueCap, and the block on an operator target", () => {
	const mockAsp = { maxValue: "1000000000", valueCap: "100000000000", labelCap: 2000, postWindowSec: 120 }
	const bounded = { ...template("testnet-own"), mockAsp }
	expect(parseDeployment(bounded).mockAsp).toEqual({
		maxValue: 1_000_000_000n,
		valueCap: 100_000_000_000n,
		labelCap: 2000,
		postWindowSec: 120,
	})
	const refusals: [Record<string, unknown>, string][] = [
		[{ maxValue: "0" }, "mockAsp.maxValue: expected a positive amount"],
		[{ valueCap: "0" }, "mockAsp.valueCap: expected a positive amount"],
		[{ labelCap: 0 }, "mockAsp.labelCap: "],
		[{ postWindowSec: 1.5 }, "mockAsp.postWindowSec: "],
		[{ maxValue: "100000000001" }, "mockAsp.maxValue: maxValue exceeds valueCap"],
	]
	for (const [bad, message] of refusals)
		expect(() => parseDeployment({ ...bounded, mockAsp: { ...bounded.mockAsp, ...bad } })).toThrow(message)
	expect(() => parseDeployment({ ...template("testnet-pool1"), mockAsp: bounded.mockAsp })).toThrow(
		"mockAsp: an operator's pool runs no mock ASP of ours",
	)
})

it("takes the ASP key a registry is deployed with as a non-zero address, and its window as a u32 of at least 1", () => {
	const { bridge: _bridge, ...own } = template("testnet-own")
	const withAsp = (asp: object) => ({ ...own, expected: { ...own.expected, ...asp } })
	const asp = { aspSigner: "0x000000000000000000000000000000000000a5a5", aspWindowSec: 2 ** 32 - 1 }
	expect(parseDeployment(withAsp(asp)).expected).toMatchObject(asp)
	expect(() => parseDeployment(withAsp({ aspSigner: `0x${"00".repeat(20)}` }))).toThrow(/expected.aspSigner/)
	for (const aspWindowSec of [0, 2 ** 32, 1.5]) expect(() => parseDeployment(withAsp({ aspWindowSec }))).toThrow(/expected.aspWindowSec/)
})

it("takes the expected ASP key and window together or not at all", () => {
	const own = template("testnet-own")
	for (const half of [{ aspSigner: "0x000000000000000000000000000000000000a5a5" }, { aspWindowSec: 900 }])
		expect(() => parseDeployment({ ...own, expected: { ...own.expected, ...half } })).toThrow(
			/expected: expected the ASP key and window together/,
		)
})

it("holds a bridge's recorded ASP key and window to the file's expected ones, either side set", () => {
	const own = template("testnet-own")
	const roles = { admin: own.expected.l2Deployer, poster: own.expected.botPoster }
	const A = "0x000000000000000000000000000000000000a5a5"
	const B = "0x000000000000000000000000000000000000b5b5"
	const file = (expected: object, registryArgs?: object) => ({
		...own,
		expected: { ...own.expected, ...expected },
		bridge: { ...own.bridge, ...(registryArgs && { registryArgs: { ...roles, ...registryArgs } }) },
	})
	expect(
		parseDeployment(file({ aspSigner: A, aspWindowSec: 900 }, { aspSigner: A.toUpperCase().replace("0X", "0x"), aspWindowSec: 900 })),
	).toBeTruthy()
	expect(parseDeployment(file({}, {}))).toBeTruthy()
	const refused: [object, object | undefined][] = [
		[{ aspSigner: A, aspWindowSec: 900 }, undefined],
		[{ aspSigner: A, aspWindowSec: 900 }, {}],
		[
			{ aspSigner: A, aspWindowSec: 900 },
			{ aspSigner: B, aspWindowSec: 900 },
		],
		[
			{ aspSigner: A, aspWindowSec: 900 },
			{ aspSigner: A, aspWindowSec: 600 },
		],
		[{}, { aspSigner: A, aspWindowSec: 900 }],
	]
	for (const [expected, args] of refused)
		expect(() => parseDeployment(file(expected, args)), JSON.stringify([expected, args])).toThrow(
			/bridge\.registryArgs: the registry's ASP key and window are the file's expected\.aspSigner and expected\.aspWindowSec/,
		)
})

it("refuses the local stacks' ASP key, in any case, as an expected or recorded key off chain 31337", () => {
	expect(LOCAL_ASP_SIGNER).toBe(LOCAL_ASP.aspSigner)
	const own = template("testnet-own")
	const upper = `0x${LOCAL_ASP_SIGNER.slice(2).toUpperCase()}`
	const roles = { admin: own.expected.l2Deployer, poster: own.expected.botPoster }
	const withLocal = (aspSigner: string, l1ChainId: number) => ({
		...own,
		network: { ...own.network, l1ChainId },
		expected: { ...own.expected, aspSigner, aspWindowSec: 900 },
		bridge: { ...own.bridge, registryArgs: { ...roles, aspSigner, aspWindowSec: 900 } },
	})
	for (const key of [LOCAL_ASP_SIGNER, upper]) {
		const refused = () => parseDeployment(withLocal(key, 11155111))
		expect(refused).toThrow(/expected\.aspSigner: the local stacks' ASP key, whose private key is public/)
		expect(refused).toThrow(/bridge\.registryArgs\.aspSigner: the local stacks' ASP key, whose private key is public/)
		expect(parseDeployment(withLocal(key, 31337)).expected?.aspSigner).toBe(key)
	}
})

it("takes a standalone TEE registry's section beside its L2 recipient, alone or with the bridge that binds it", () => {
	const own = template("testnet-own")
	const { bridge, ...target } = own
	const recipient = `0x${"0b".repeat(32)}`
	const tee = {
		registry: "0x00000000000000000000000000000000000000a1",
		certManager: "0x00000000000000000000000000000000000000a2",
		nitroValidator: "0x00000000000000000000000000000000000000a3",
		deployBlock: "12377800",
	}
	const standalone = { ...target, expected: { ...target.expected, teeL2Recipient: recipient }, tee }
	const parsed = parseDeployment(standalone)
	expect([parsed.tee, parsed.expected?.teeL2Recipient]).toEqual([{ ...tee, deployBlock: 12_377_800n }, recipient])
	expect(TEE_FIELDS).toEqual(Object.keys(tee))
	// The bridge records the pin the web's validity link reads: the registry its portals bind, the image and the recipient.
	const pin = { teeRegistry: tee.registry, pcr0Hash: `0x${"5e".repeat(32)}`, teeL2Recipient: recipient }
	const bound = parseDeployment({ ...standalone, bridge: { ...bridge, ...pin } })
	expect([bound.bridge?.portal, bound.bridge?.teeRegistry, bound.bridge?.pcr0Hash, bound.bridge?.teeL2Recipient]).toEqual([
		bridge.portal,
		tee.registry,
		pin.pcr0Hash,
		recipient,
	])
	expect(BRIDGE_FIELDS).toEqual(expect.arrayContaining(Object.keys(pin)))
	const refused: [unknown, RegExp][] = [
		[{ ...standalone, bridge }, /bridge.teeRegistry: a bridge beside a standalone registry pins that registry/],
		[
			{ ...standalone, bridge: { ...bridge, ...pin, teeRegistry: tee.certManager } },
			/bridge.teeRegistry: .* is not the file's tee.registry/,
		],
		[
			{ ...standalone, bridge: { ...bridge, ...pin, teeL2Recipient: `0x${"0c".repeat(32)}` } },
			/bridge.teeL2Recipient: .* is not the file's expected.teeL2Recipient/,
		],
		[
			{ ...standalone, bridge: { ...bridge, teeRegistry: tee.registry } },
			/bridge.teeRegistry: teeRegistry, pcr0Hash and teeL2Recipient come together/,
		],
		[
			{ ...own, bridge: { ...bridge, ...pin } },
			/bridge.teeRegistry: a bridge pinned to a standalone registry names it in a tee section/,
		],
	]
	for (const [file, message] of refused) expect(() => parseDeployment(file)).toThrow(message)
	expect(() => parseDeployment({ ...standalone, bridge: { ...bridge, ...pin }, expected: target.expected })).toThrow(
		/expected.teeL2Recipient: a standalone TEE registry names the L2 recipient its registrations go to/,
	)
	expect(() => parseDeployment({ ...standalone, expected: target.expected })).toThrow(
		/expected.teeL2Recipient: a standalone TEE registry names the L2 recipient its registrations go to/,
	)
	expect(() => parseDeployment({ ...own, expected: standalone.expected })).toThrow(
		/expected.teeL2Recipient: a bridge without a standalone registry names no recipient; its registry's is the hub/,
	)
	const zero = { ...standalone, expected: { ...target.expected, teeL2Recipient: `0x${"00".repeat(32)}` } }
	expect(() => parseDeployment(zero)).toThrow(/expected.teeL2Recipient: the zero word names no L2 recipient/)
	// The Inbox takes a recipient up to BN254's modulus less one.
	const r = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n
	const at = (w: bigint) => ({ ...standalone, expected: { ...target.expected, teeL2Recipient: pad(numberToHex(w), { size: 32 }) } })
	expect(parseDeployment(at(r - 1n)).expected?.teeL2Recipient).toBe(pad(numberToHex(r - 1n), { size: 32 }))
	expect(() => parseDeployment(at(r))).toThrow(/expected.teeL2Recipient: an L2 recipient is a field element below BN254's modulus/)
})

it("takes the bot's poster only as a field element below BN254's modulus", () => {
	const own = template("testnet-own")
	const r = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n
	const at = (w: bigint) => ({ ...own, expected: { ...own.expected, botPoster: pad(numberToHex(w), { size: 32 }) } })
	expect(parseDeployment(at(r - 1n)).expected?.botPoster).toBe(pad(numberToHex(r - 1n), { size: 32 }))
	expect(() => parseDeployment(at(r))).toThrow(/expected.botPoster: an Aztec address is a field element below BN254's modulus/)
})
