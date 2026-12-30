import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, describe, expect, test } from "vitest"
import { bunRun, envWithout, scratchDir } from "../../scripts/proc"
import { A20, A32, BOT_SENTINELS, MANIFEST } from "./fixtures/stack-manifest"
import { bundlesExitCosigner } from "./exit-cosigner"
import {
	attempt,
	claimS1Module,
	demoSenderModule,
	discoveryPinModule,
	exitCosignerModule,
	type PublicTarget,
	ragequitS1Module,
	screenedExitS1Module,
	screenedS1Module,
	resolveTarget,
	type TargetEnv,
} from "./target"

/** One distinct value per field the handle holds but the bundle must never carry. */
const SENTINELS = {
	deployerKey: `0x${"5e01".repeat(16)}`,
	actorKey0: `0x${"5e02".repeat(16)}`,
	actorKey1: `0x${"5e03".repeat(16)}`,
	relayer: `0x${"5e04".repeat(16)}`,
	actorSecret: `0x${"5e05".repeat(16)}`,
	actorSalt: "5e06000000000000000000000000000000000006",
}

const WALLETS = ["http://127.0.0.1:40101/?profile=plain", "http://127.0.0.1:40102/?profile=full"]

/** The shape `sandbox:up` writes, with a sentinel in every sensitive field. */
const HANDLE = {
	anvilUrl: "http://127.0.0.1:40103",
	nodeUrl: "http://127.0.0.1:40104",
	l1ChainId: 31337,
	rollupVersion: 1685378643,
	walletChainId: 0,
	artifactsDir: ".",
	l1: { deployerKey: SENTINELS.deployerKey, actorKeys: [SENTINELS.actorKey0, SENTINELS.actorKey1] },
	l2: { relayer: SENTINELS.relayer, actorSecret: SENTINELS.actorSecret, actorSalt: SENTINELS.actorSalt },
	deployment: { registry: `0x${"00".repeat(20)}`, tokens: {} },
}

const dirs: string[] = []
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

function disposable(label: string): string {
	const dir = scratchDir(label)
	dirs.push(dir)
	return dir
}

function artifacts(handle: unknown): string {
	const dir = disposable("target")
	writeFileSync(join(dir, "handle.json"), JSON.stringify(handle))
	return dir
}

const local = (env: TargetEnv) => resolveTarget({ local: true, env, committedHandle: "/nonexistent" })

const FPC = A32("fc")

function manifestFile(manifest: unknown): string {
	const file = join(disposable("manifest"), "manifest.json")
	writeFileSync(file, JSON.stringify(manifest))
	return file
}

const stack = (manifest: unknown, sponsoredFpc: string | null = FPC) =>
	resolveTarget({
		local: true,
		env: { PP_STACK_MANIFEST: manifestFile(manifest), PP_WEB_WALLETS: WALLETS.join(",") },
		committedHandle: "/nonexistent",
		...(sponsoredFpc === null ? {} : { sponsoredFpc }),
	})

function filesUnder(dir: string): string[] {
	return (readdirSync(dir, { recursive: true, withFileTypes: true }) as { isFile(): boolean; parentPath: string; name: string }[])
		.filter((e) => e.isFile())
		.map((e) => join(e.parentPath, e.name))
}

describe("the build target", () => {
	test("carries exactly the allow-listed fields of the sandbox handle", () => {
		const t = local({ PP_SANDBOX_ARTIFACTS: artifacts(HANDLE), PP_WEB_WALLETS: WALLETS.join(",") })
		expect(t).toEqual({
			nodeUrl: HANDLE.nodeUrl,
			l1RpcUrl: HANDLE.anvilUrl,
			l1ChainId: 31337,
			rollupVersion: 1685378643,
			walletUrls: WALLETS,
			dataMode: "fixtures",
			connector: "real",
			stack: null,
		} satisfies PublicTarget)
		for (const value of Object.values(SENTINELS)) expect(JSON.stringify(t)).not.toContain(value)
		const committed = resolveTarget({ local: false, env: {}, committedHandle: join(artifacts(HANDLE), "handle.json") })
		expect([committed.connector, committed.walletUrls]).toEqual(["fixture", []])
	})

	test("carries exactly the public fields of a stack manifest, and the node's rollup version is left to the page", () => {
		const t = stack(MANIFEST)
		expect(t).toEqual({
			nodeUrl: MANIFEST.aztecNode,
			l1RpcUrl: MANIFEST.l1Rpc,
			l1ChainId: 31337,
			rollupVersion: null,
			walletUrls: WALLETS,
			dataMode: "stack",
			connector: "real",
			stack: {
				manifest: {
					version: 1,
					chainId: 31337,
					l1Rpc: MANIFEST.l1Rpc,
					aztecNode: MANIFEST.aztecNode,
					pool: MANIFEST.pool,
					bridge: MANIFEST.bridge,
				},
				botUrl: MANIFEST.bot.url,
				sponsoredFpc: FPC,
				demoSender: null,
				deposit: { token: MANIFEST.pool.asset, maxValue: null, listCaps: null },
			},
		} satisfies PublicTarget)
		for (const value of Object.values(BOT_SENTINELS)) expect(JSON.stringify(t)).not.toContain(value.slice(2))
	})

	test("carries the demo sender and an uncapped deposit only on chain 31337 over a loopback L1 RPC, and only a checksummed sender", () => {
		const SENDER = "0xFABB0ac9d68B0B445fB7357272Ff202C5651694a"
		const withSender = (manifest: unknown, demoSender: string) =>
			resolveTarget({
				local: true,
				env: { PP_STACK_MANIFEST: manifestFile(manifest), PP_WEB_WALLETS: WALLETS.join(",") },
				committedHandle: "/nonexistent",
				sponsoredFpc: FPC,
				demoSender,
			})
		const remote = {
			...MANIFEST,
			chainId: 11155111,
			l1Rpc: "https://rpc.example",
			aztecNode: "https://node.example",
			pool: { ...MANIFEST.pool, aspApiUrl: "https://asp.example" },
			bot: { ...MANIFEST.bot, url: "https://bot.example" },
		}
		expect(withSender(MANIFEST, SENDER).stack?.demoSender).toBe(SENDER)
		expect(withSender(remote, SENDER).stack?.demoSender).toBeNull()
		expect(withSender(remote, SENDER).stack?.deposit).toBeNull()
		for (const bad of [SENDER.toLowerCase(), "0x123"]) expect(() => withSender(MANIFEST, bad), bad).toThrow(/demo sender/)
		// Only a target that carries the sender bundles the real one.
		const modules = [withSender(MANIFEST, SENDER), withSender(remote, SENDER), { stack: null }].map(demoSenderModule)
		expect(modules).toEqual(["demo-sender.ts", "demo-sender.stub.ts", "demo-sender.stub.ts"])
		// The page refuses exits exactly where the build bundles no co-signer: it reads the same rule.
		const targets = [withSender(MANIFEST, SENDER), withSender(remote, SENDER), { stack: null }]
		expect(targets.map(exitCosignerModule)).toEqual(["exit-cosigner.ts", "exit-cosigner.stub.ts", "exit-cosigner.stub.ts"])
		expect(targets.map(bundlesExitCosigner)).toEqual([true, false, false])
	})

	// Fails if a manifest naming the enclave signer builds a page without what sealing a claim's S1 needs, if one naming
	// only the pin carries it into a default build, or if a signer without the registry's arguments builds at all.
	test("carries the enclave pin, the ASP registry's arguments and the signer only where the manifest names the signer", () => {
		const pin = { teeRegistry: A20("1e"), pcr0Hash: A32("3c"), teeL2Recipient: A32("1d") }
		const registryArgs = { admin: A32("1a"), poster: A32("1b"), birthIntake: A32("1c"), aspSigner: A20("1f"), aspWindowSec: 900 }
		const signer = { url: "http://127.0.0.1:40109" }
		const sealing = { ...MANIFEST, bridge: { ...MANIFEST.bridge, ...pin, registryArgs, signer } }
		const pinned = { ...MANIFEST, bridge: { ...MANIFEST.bridge, ...pin, registryArgs } }
		expect(stack(sealing).stack?.manifest.bridge).toEqual(sealing.bridge)
		expect(stack(pinned).stack?.manifest.bridge).toEqual(MANIFEST.bridge)
		const { registryArgs: _args, ...argless } = sealing.bridge
		expect(() => stack({ ...sealing, bridge: argless })).toThrow(/build target: .* names an enclave signer without/)
		// A record from before the registry took the ASP key and window links no request.
		const { aspSigner: _key, aspWindowSec: _window, ...roles } = registryArgs
		const beforeAsp = { ...sealing, bridge: { ...sealing.bridge, registryArgs: roles } }
		expect(() => stack(beforeAsp)).toThrow(/build target: .* names an enclave signer without/)
		const targets = [stack(sealing), stack(pinned), { stack: null }]
		// The sealing build co-signs its exits through the enclave signer's policy, with or without the demo sender, and
		// never through the local stack's in-process enclave.
		const sender = "0xFABB0ac9d68B0B445fB7357272Ff202C5651694a"
		const sealingDemo = resolveTarget({
			local: true,
			env: { PP_STACK_MANIFEST: manifestFile(sealing), PP_WEB_WALLETS: WALLETS.join(",") },
			committedHandle: "/nonexistent",
			sponsoredFpc: FPC,
			demoSender: sender,
		})
		expect([sealingDemo, ...targets].map(bundlesExitCosigner)).toEqual([true, true, false, false])
		expect([sealingDemo, ...targets].map(exitCosignerModule)).toEqual([
			"exit-cosigner.policy.ts",
			"exit-cosigner.policy.ts",
			"exit-cosigner.stub.ts",
			"exit-cosigner.stub.ts",
		])
		expect(targets.map(claimS1Module)).toEqual(["claim-s1.ts", "claim-s1.stub.ts", "claim-s1.stub.ts"])
		expect(targets.map(discoveryPinModule)).toEqual(["discovery-pin.ts", "discovery-pin.stub.ts", "discovery-pin.stub.ts"])
		expect(targets.map(ragequitS1Module)).toEqual(["ragequit-s1.ts", "ragequit-s1.stub.ts", "ragequit-s1.stub.ts"])
		expect(targets.map(screenedS1Module)).toEqual(["screened-s1.ts", "screened-s1.stub.ts", "screened-s1.stub.ts"])
		expect(targets.map(screenedExitS1Module)).toEqual(["screened-exit-s1.ts", "screened-exit-s1.stub.ts", "screened-exit-s1.stub.ts"])
	})

	test("refuses a stack manifest the schema, the target's URL rule or the build mode does not accept", () => {
		const remote = { ...MANIFEST, chainId: 11155111, l1Rpc: "https://key@rpc.example", aztecNode: "https://node.example" }
		const { bot: _bot, ...botless } = MANIFEST
		const cases: [string, () => unknown][] = [
			[
				"no manifest file",
				() => local({ PP_STACK_MANIFEST: join(disposable("empty"), "manifest.json"), PP_WEB_WALLETS: WALLETS[0] }),
			],
			["a non-loopback node on 31337", () => stack({ ...MANIFEST, aztecNode: "http://10.0.0.1:8080" })],
			["an unknown field", () => stack({ ...MANIFEST, keys: ["0x01"] })],
			["no bot block", () => stack(botless)],
			["an L1 RPC URL with a key in its userinfo", () => stack(remote)],
			["no SponsoredFPC address", () => stack(MANIFEST, null)],
			["a SponsoredFPC address that is not 32-byte hex", () => stack(MANIFEST, A20("fc"))],
			["a SponsoredFPC address with a 65th digit", () => stack(MANIFEST, `${FPC}0`)],
			["PP_DATA=fixtures beside a manifest", () => local({ PP_STACK_MANIFEST: manifestFile(MANIFEST), PP_DATA: "fixtures" })],
			["PP_DATA=stack with no manifest", () => local({ PP_DATA: "stack", PP_WEB_WALLETS: WALLETS[0] })],
		]
		for (const [label, run] of cases) expect(run, label).toThrow(/build target/)
		const committed = { local: false, env: { PP_STACK_MANIFEST: manifestFile(MANIFEST) }, committedHandle: "/x", sponsoredFpc: FPC }
		expect(() => resolveTarget(committed)).toThrow(/real connector/)
	})

	test("refuses a missing or invalid input", () => {
		const ok = { PP_SANDBOX_ARTIFACTS: artifacts(HANDLE), PP_WEB_WALLETS: WALLETS[0] }
		const withHandle = (patch: object) => ({ ...ok, PP_SANDBOX_ARTIFACTS: artifacts({ ...HANDLE, ...patch }) })
		const cases: [string, TargetEnv][] = [
			["no artifacts", { PP_WEB_WALLETS: WALLETS[0] }],
			["no handle.json", { ...ok, PP_SANDBOX_ARTIFACTS: disposable("empty") }],
			["no wallets", { ...ok, PP_WEB_WALLETS: " , " }],
			["a wallet URL with credentials", { ...ok, PP_WEB_WALLETS: "http://u:p@127.0.0.1:1/" }],
			["a wallet URL with only a password", { ...ok, PP_WEB_WALLETS: "http://:key@127.0.0.1:1/" }],
			["a one-letter wallet entry", { ...ok, PP_WEB_WALLETS: `${WALLETS[0]},x` }],
			["two wallets on one origin", { ...ok, PP_WEB_WALLETS: "http://127.0.0.1:1/?a,http://127.0.0.1:1/?b" }],
			["a node URL that is not http", withHandle({ nodeUrl: "ws://127.0.0.1:1" })],
			["an L1 RPC URL with a key in its userinfo", withHandle({ anvilUrl: "https://key@rpc.example" })],
			["a wildcard wallet host, which a CSP source reads as any host", { ...ok, PP_WEB_WALLETS: "https://*" }],
			["a wildcard subdomain node host", withHandle({ nodeUrl: "https://*.example" })],
			["a percent-encoded wildcard host", withHandle({ anvilUrl: "https://rpc%2A.example" })],
			["a chain id that is not a number", withHandle({ l1ChainId: "31337" })],
			["a negative rollup version", withHandle({ rollupVersion: -1 })],
			["an unknown data mode", { ...ok, PP_DATA: "mock" }],
			["a testnet deployment file", { ...ok, PP_DEPLOYMENT: "/deployments/testnet-own.json" }],
		]
		for (const [label, env] of cases) expect(() => local(env), label).toThrow(/build target/)
		const { PP_WEB_WALLETS: _wallets, ...walletless } = ok
		for (const env of [walletless, { ...ok, PP_WEB_WALLETS: " , " }]) expect(() => local(env)).toThrow(/lists no wallet URL/)
		const unreadable = disposable("not-json")
		writeFileSync(join(unreadable, "handle.json"), "{")
		expect(() => local({ ...ok, PP_SANDBOX_ARTIFACTS: unreadable })).toThrow(/handle\.json is not JSON/)
		const thrown = (value: unknown) => () =>
			attempt("x", () => {
				throw value
			})
		expect(thrown(new Error("bad"))).toThrow("build target: x bad")
		expect(thrown("not an Error")).toThrow("build target: x not an Error")
		const fixtureBuild = { local: false, env: { PP_DEPLOYMENT: "" }, committedHandle: join(artifacts(HANDLE), "handle.json") }
		expect(() => resolveTarget(fixtureBuild), "an empty one, in a fixture build").toThrow(/PP_DEPLOYMENT/)
	})

	// The kit's own path: `build:local` reads the handle, then every output file is scanned.
	test("build:local output names the node and the wallets, and no sensitive handle field", async () => {
		const dir = artifacts(HANDLE)
		const outDir = join(dir, "dist")
		const env = { ...envWithout(), PP_SANDBOX_ARTIFACTS: dir, PP_WEB_WALLETS: WALLETS.join(",") }
		const build = bunRun(["build:local", "--", "--outDir", outDir], { env, capture: true })
		const code = await build.exited
		await build.stop()
		expect(code, build.output()).toBe(0)
		const files = filesUnder(outDir)
		const text = files.map((f) => readFileSync(f, "latin1")).join("\n")
		for (const url of [HANDLE.nodeUrl, ...WALLETS]) expect(text, `the bundle names ${url}`).toContain(url)
		for (const [field, value] of Object.entries(SENTINELS)) expect(text.includes(value), `${field} leaked into ${outDir}`).toBe(false)
		expect(files.some((f) => f.endsWith(".map"))).toBe(false)
	}, 90_000)
})
