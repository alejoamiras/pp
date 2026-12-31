import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseStackManifest } from "@pp/bridge-core/stack-manifest"
import { parseDeployment, requireSections } from "@pp/testnet/schema"
import { pinnedToken } from "@pp/testnet/token-pins"
import { afterAll, describe, expect, test, vi } from "vitest"
import { scratchDir } from "../../scripts/proc"
import { bundlesExitCosigner } from "./exit-cosigner"
import { resolveSameOrigin } from "./same-origin"
import { sponsoredFpcAddress } from "./sponsored-fpc"
import { testnetTarget } from "./testnet"

const FIXTURE = join(import.meta.dirname, "fixtures", "testnet-own.json")
/** The same made-up pool and bridge, as the operator's pool1. */
const POOL1 = join(import.meta.dirname, "fixtures", "testnet-pool1.json")
const FPC = "0x2d8fff82a3b0c15d0a89169e7d8d043e079ab94d52031f1de1e4972ebad169d3"
/** The fixture as plain JSON; an edit sets a section to `undefined` to drop it from the written file. */
type Draft = {
	[k: string]: unknown
	network: Record<string, unknown>
	pool?: Record<string, unknown>
	bridge?: unknown
	expected?: Record<string, unknown>
}
const base = (from = FIXTURE): Draft => JSON.parse(readFileSync(from, "utf8"))
/** The fixture's hub and token, which this tree's classes decide (`scripts/testnet-fixtures.ts`). */
const { hub: HUB, token: TOKEN } = base().bridge as { hub: string; token: string }
const TREE_CLASS = base().expected?.tokenClassId
const TESTNET = join(import.meta.dirname, "../../../../packages/testnet")
const COMMITTED = join(TESTNET, "deployments")
/** The own template: generation 1's sections and classes in today's form, its lifetime cap included. */
const OWN = join(TESTNET, "fixtures", "testnet-own.template.json")
/** Every string under `v`, hex without its prefix: each is a value the fixture makes distinct. */
const leaves = (v: unknown): string[] =>
	typeof v === "string" ? [v.replace(/^0x/, "")] : typeof v === "object" && v !== null ? Object.values(v).flatMap(leaves) : []

const dir = scratchDir("testnet-target")
afterAll(() => rmSync(dir, { recursive: true, force: true }))
let n = 0
function file(edit: (d: Draft) => void, from = FIXTURE): string {
	const d = base(from)
	edit(d)
	const path = join(dir, `deployment-${n++}.json`)
	writeFileSync(path, JSON.stringify(d))
	return path
}

// The token pins check loads the token's and the hub's artifacts on first use, and again after `vi.resetModules`:
// seconds on a busy host, inside the timer of whichever test calls it first.
describe("testnetTarget", { timeout: 60_000 }, () => {
	test("is exactly the file's public fields, with the ASP and the bot behind the page's origin", async () => {
		expect(await testnetTarget(FIXTURE, {}, FPC)).toEqual({
			nodeUrl: "https://aztec-testnet.drpc.org",
			l1RpcUrl: "https://sepolia.gateway.tenderly.co",
			l1ChainId: 11155111,
			rollupVersion: 679261766,
			walletUrls: [],
			dataMode: "stack",
			connector: "real",
			stack: {
				manifest: {
					version: 1,
					chainId: 11155111,
					l1Rpc: "https://sepolia.gateway.tenderly.co",
					aztecNode: "https://aztec-testnet.drpc.org",
					pool: {
						poolVault: "0x1000000000000000000000000000000000000001",
						entrypoint: "0x1000000000000000000000000000000000000002",
						aspRegistry: "0x1000000000000000000000000000000000000003",
						keystore: "0x1000000000000000000000000000000000000004",
						asset: "0x1000000000000000000000000000000000000005",
						deployBlock: "9700000",
						aspApiUrl: "/asp",
					},
					bridge: {
						factory: "0x2000000000000000000000000000000000000001",
						portal: "0xa4c880376575a318301c3e0c4074d50ad85818df",
						hub: HUB,
						token: TOKEN,
						registry: "0x2000000000000000000000000000000000000000000000000000000000000005",
						deployBlock: "9700100",
						decimals: 6,
						nameWord: "0x0054657374205553440000000000000000000000000000000000000000000000",
						symbolWord: "0x0074555344000000000000000000000000000000000000000000000000000000",
					},
				},
				botUrl: "/bot",
				sponsoredFpc: FPC,
				demoSender: null,
				deposit: {
					token: "0x1000000000000000000000000000000000000005",
					maxValue: "1000000000",
					listCaps: { valueCap: "100000000000", labelCap: 2000 },
				},
			},
		})
	})

	test("offers a deposit on the own pool alone, and only with its mock ASP's bounds, which cap it and which it states", async () => {
		const deposit = async (path: string) => (await testnetTarget(path, {}, FPC)).stack?.deposit
		expect(await deposit(FIXTURE)).toEqual({
			token: base().pool?.asset,
			maxValue: "1000000000",
			listCaps: { valueCap: "100000000000", labelCap: 2000 },
		})
		expect(await deposit(file((d) => (d.mockAsp = undefined)))).toBeNull()
		expect(await deposit(POOL1)).toBeNull()
		await expect(
			testnetTarget(
				file((d) => (d.mockAsp = base().mockAsp), POOL1),
				{},
				FPC,
			),
		).rejects.toThrow(/mockAsp/)
	})

	// Fails if a testnet page offers exits, whose burn would land with nothing to co-sign the settle, before or after the
	// page resolves its target.
	test("bundles no exit co-signer, as built and as the page resolves it", async () => {
		const t = await testnetTarget(FIXTURE, {}, FPC)
		expect(bundlesExitCosigner(t)).toBe(false)
		expect(bundlesExitCosigner(resolveSameOrigin(t, "http://localhost:28600"))).toBe(false)
	})

	test("resolves in the page to a manifest the adapters accept", async () => {
		const t = resolveSameOrigin(await testnetTarget(FIXTURE, {}, FPC), "http://localhost:28600")
		expect(parseStackManifest(t.stack?.manifest).pool.aspApiUrl).toBe("http://localhost:28600/asp")
	})

	test("carries nothing from the expected section or the description", async () => {
		const text = JSON.stringify(await testnetTarget(FIXTURE, {}, FPC)).toLowerCase()
		for (const leaf of leaves([base().expected, base().description])) expect(text, leaf).not.toContain(leaf.toLowerCase())
		// The loopback ports stay with the server: the page reaches them through its own origin.
		expect(text).not.toContain("4860")
	})

	test("refuses any other target, chain, endpoint or fee contract, a token class or hub this tree did not make, a portal or token pins its other pins do not derive, and an incomplete file", async () => {
		const refusals: [string, (d: Draft) => void, RegExp][] = [
			["operator section", (d) => (d.operator = {}), /operator/],
			["local chain", (d) => (d.network.l1ChainId = 31337), /Sepolia/],
			["unpinned L1 RPC", (d) => (d.network.l1Rpc = "https://rpc.example"), /pinned Sepolia RPC/],
			["unpinned L1 send RPC", (d) => (d.network.l1SendRpc = "https://sepolia.gateway.tenderly.co"), /pinned Sepolia send RPC/],
			["unpinned node", (d) => (d.network.aztecNode = "https://node.example"), /pinned testnet node/],
			["other FPC", (d) => (d.network.fpc = `0x${"11".repeat(32)}`), /canonical SponsoredFPC/],
			["no bridge", (d) => (d.bridge = undefined), /bridge/],
			["no pool", (d) => (d.pool = undefined), /pool/],
			["no expected section", (d) => (d.expected = undefined), /no expected section/],
			[
				"no token class",
				(d) => (d.expected = { ...d.expected, tokenClassId: undefined }),
				/deployment-\d+\.json .*expected\.tokenClassId/,
			],
			[
				"decimals the token was not made with",
				(d) => (d.bridge = { ...(d.bridge as object), decimals: 18 }),
				/is not the hub's token/,
			],
			[
				"another symbol word",
				(d) => (d.bridge = { ...(d.bridge as object), symbolWord: `0x00${"41".repeat(31)}` }),
				/is not the hub's token/,
			],
			[
				"another name word",
				(d) => (d.bridge = { ...(d.bridge as object), nameWord: `0x00${"41".repeat(31)}` }),
				/is not the hub's token/,
			],
			[
				"a registry outside the field",
				(d) => (d.bridge = { ...(d.bridge as object), registry: `0x${"f".repeat(64)}` }),
				/the hub pins derive no hub/,
			],
			["ASP off loopback", (d) => (d.pool = { ...d.pool, aspApiUrl: "https://asp.example" }), /aspApiUrl/],
			[
				"a portal that is not its factory's clone for its asset, named with its file",
				(d) => (d.bridge = { ...(d.bridge as object), portal: "0x2000000000000000000000000000000000000002" }),
				/deployment-\d+\.json bridge\.portal 0x2000000000000000000000000000000000000002 is not the clone bridge\.factory creates for pool\.asset/,
			],
		]
		for (const [what, edit, message] of refusals) await expect(testnetTarget(file(edit), {}, FPC), what).rejects.toThrow(message)
		await expect(testnetTarget(join(dir, "absent.json"), {}, FPC)).rejects.toThrow(/cannot be read/)
		// The schema refuses any target but own and pool1; the build has no rule of its own for it.
		await expect(
			testnetTarget(
				file((d) => (d.target = "v9"), POOL1),
				{},
				FPC,
			),
		).rejects.toThrow(/target: Invalid option/)
	})

	test("refuses a file that names a lifetime cap, which only generations deployed before its removal record", async () => {
		await expect(testnetTarget(OWN, {}, FPC)).rejects.toThrow(/testnet-own\.template\.json names expected\.lifetimeCap/)
		await expect(
			testnetTarget(
				file((f) => (f.expected = { ...f.expected, lifetimeCap: "1" })),
				{},
				FPC,
			),
		).rejects.toThrow(/names expected\.lifetimeCap/)
	})

	test("refuses a file whose other pins all hold when this tree's classes did not make its token class or hub", async () => {
		// Deployed from another tree: its endpoints, portal and token pins hold, so only the class check refuses it.
		const uncapped = file((f) => {
			const { lifetimeCap: _, ...rest } = f.expected ?? {}
			f.expected = rest
		}, OWN)
		await expect(testnetTarget(uncapped, {}, FPC)).rejects.toThrow(
			new RegExp(`expected\\.tokenClassId 0x[0-9a-f]{64} is not this tree's LabelledToken class ${TREE_CLASS}`),
		)
		// This tree's token class with a hub it did not derive, and that hub's own token.
		const hub = `0x${"1".repeat(64)}` as const
		const d = requireSections(parseDeployment(base()), ["pool", "bridge", "expected"])
		const token = await pinnedToken({ ...d, bridge: { ...d.bridge, hub } })
		await expect(
			testnetTarget(
				file((f) => (f.bridge = { ...(f.bridge as object), hub, token })),
				{},
				FPC,
			),
		).rejects.toThrow(
			new RegExp(
				`deployment-\\d+\\.json bridge\\.hub ${hub} is not the hub of this tree's TokenBridgeHub class 0x[0-9a-f]{64} .* which is ${HUB}`,
			),
		)
	})

	test("takes pool1 with its ASP behind the page's origin, and only with the ceremony bundle", async () => {
		const entrypoint = base(POOL1).pool?.entrypoint
		const ownAsPool1 = file((d) => {
			d.pool = { ...d.pool, entrypoint }
			d.mockAsp = undefined
		})
		expect(await testnetTarget(POOL1, {}, FPC)).toEqual(await testnetTarget(ownAsPool1, {}, FPC))
		const standIn = file((d) => (d.pool = { ...d.pool, aspApiUrl: "http://127.0.0.1:9000" }), POOL1)
		await expect(testnetTarget(standIn, {}, FPC)).rejects.toThrow(/operator's pinned ASP API/)
		const preCeremony = join(dir, `deployment-${n++}.json`)
		writeFileSync(preCeremony, JSON.stringify({ ...JSON.parse(readFileSync(POOL1, "utf8")), bundle: "pre-ceremony" }))
		await expect(testnetTarget(preCeremony, {}, FPC)).rejects.toThrow(/ceremony bundle the app pins/)
	})

	test("reads PP_DEPLOYMENT alone", async () => {
		await expect(testnetTarget(undefined, {}, FPC)).rejects.toThrow(/PP_DEPLOYMENT is not set/)
		for (const name of ["PP_STACK_MANIFEST", "PP_SANDBOX_ARTIFACTS", "PP_DATA", "PP_WEB_WALLETS"])
			for (const value of ["x", ""])
				await expect(testnetTarget(FIXTURE, { [name]: value }, FPC), name).rejects.toThrow(new RegExp(`${name} is set`))
	})

	test("names the file, with the cause, when its class or token check cannot load or throws", async () => {
		const loadFails = () => {
			throw new Error("module load failed")
		}
		const cases: [string, () => object, RegExp][] = [
			// vitest rewords a factory's own error, so only the presence of a cause is checked here.
			["@pp/testnet/class-pins", loadFails, /testnet-own\.json its classes could not be checked: \S/],
			[
				"@pp/testnet/class-pins",
				() => ({ classPinsProblem: () => Promise.reject(new Error("check failed")) }),
				/testnet-own\.json its classes could not be checked: check failed/,
			],
			["@pp/testnet/token-pins", loadFails, /testnet-own\.json its token pins could not be checked: \S/],
			[
				"@pp/testnet/token-pins",
				() => ({ tokenPinsProblem: () => Promise.reject(new Error("check failed")) }),
				/testnet-own\.json its token pins could not be checked: check failed/,
			],
		]
		for (const [module, factory, message] of cases) {
			vi.resetModules()
			vi.doMock(module, factory)
			try {
				const { testnetTarget: fresh } = await import("./testnet")
				await expect(fresh(FIXTURE, {}, FPC), module).rejects.toThrow(message)
			} finally {
				vi.doUnmock(module)
				vi.resetModules()
			}
		}
	})
})

test("every committed deployment file and template parses under the schema the build reads them with", () => {
	const files = readdirSync(COMMITTED)
		.filter((f) => f.endsWith(".json"))
		.map((f) => join(COMMITTED, f))
	const templates = ["own", "pool1"].map((t) => join(TESTNET, "fixtures", `testnet-${t}.template.json`))
	for (const f of [...files, ...templates, FIXTURE]) expect(() => parseDeployment(JSON.parse(readFileSync(f, "utf8"))), f).not.toThrow()
})

test("the fixture names the SponsoredFPC the build derives", async () => {
	expect(base().network.fpc).toBe(await sponsoredFpcAddress())
}, 60_000)
