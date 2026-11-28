import { afterAll, expect, test } from "bun:test"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { type Hex, keccak256 } from "viem"
import { buildFixtures, FIXTURES_DIR, withFixtureLock } from "../../src/env/deploy.ts"

const parent = join(homedir(), ".cache/pp/pp-env")
mkdirSync(parent, { recursive: true })
const dir = mkdtempSync(join(parent, "fixtures-layout-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** Links `pkg` into `nodeModules` from a store outside the package, as Bun's isolated linker does in a workspace. */
function linkFromStore(nodeModules: string, pkg: string): void {
	const real = realpathSync(dirname(Bun.resolveSync(`${pkg}/package.json`, dirname(FIXTURES_DIR))))
	const stored = join(dir, "store", pkg)
	mkdirSync(dirname(stored), { recursive: true })
	symlinkSync(real, stored)
	mkdirSync(dirname(join(nodeModules, pkg)), { recursive: true })
	symlinkSync(stored, join(nodeModules, pkg))
}

/** `deploy-pool` refuses a TestToken build whose creation code is not this pin, wherever the repository is checked out. */
const PINNED_TEST_TOKEN = (
	JSON.parse(readFileSync(join(import.meta.dir, "../../../testnet/pool-creation-codes.json"), "utf8")) as Record<string, Hex>
)["TestToken.sol:TestToken"] as Hex

/**
 * Each artifact under `<contracts>/out` whose solc metadata names a machine path, which solc hashes
 * into the bytecode; and TestToken's creation-code hash.
 */
function inspectBuild(contracts: string): { machinePaths: string[]; testToken: Hex } {
	const out = join(contracts, "out")
	const machinePaths: string[] = []
	for (const file of readdirSync(out, { recursive: true, encoding: "utf8" })) {
		if (!file.endsWith(".json") || file.startsWith("build-info")) continue
		const raw = (JSON.parse(readFileSync(join(out, file), "utf8")) as { rawMetadata?: string }).rawMetadata
		if (raw === undefined) continue
		const sources = Object.keys((JSON.parse(raw) as { sources: object }).sources)
		if (raw.includes(homedir()) || raw.includes(contracts) || sources.some((n) => isAbsolute(n))) machinePaths.push(file)
	}
	const token = JSON.parse(readFileSync(join(out, "TestToken.sol/TestToken.json"), "utf8")) as { bytecode: { object: Hex } }
	return { machinePaths, testToken: keccak256(token.bytecode.object) }
}

test(
	"the fixtures build when their dependencies are linked from a store outside the package",
	async () => {
		const contracts = join(dir, "workspace/packages/pp-env/contracts")
		for (const part of ["foundry.toml", "src", "test"]) cpSync(join(FIXTURES_DIR, part), join(contracts, part), { recursive: true })
		const nodeModules = join(dir, "workspace/packages/pp-env/node_modules")
		for (const pkg of ["forge-std", "@openzeppelin/contracts"]) linkFromStore(nodeModules, pkg)
		await buildFixtures(true, contracts)
		for (const name of ["StubProcessor", "TestToken"])
			expect(existsSync(join(contracts, "out", `${name}.sol`, `${name}.json`))).toBe(true)
		expect(inspectBuild(contracts)).toEqual({ machinePaths: [], testToken: PINNED_TEST_TOKEN })
	},
	{ timeout: 120_000 },
)

test(
	"this checkout's fixture build names no machine path and gives the pinned TestToken",
	async () => {
		await buildFixtures(true)
		expect(inspectBuild(FIXTURES_DIR)).toEqual({ machinePaths: [], testToken: PINNED_TEST_TOKEN })
	},
	{ timeout: 120_000 },
)

test("the fixture CLI waits while another forge command holds the project", async () => {
	const cli = await withFixtureLock(FIXTURES_DIR, async () => {
		const proc = Bun.spawn(["bun", join(import.meta.dir, "../../scripts/forge-fixtures.ts"), "config"], { stdout: "ignore" })
		await Bun.sleep(1_500)
		expect(proc.exitCode).toBeNull()
		return proc
	})
	expect(await cli.exited).toBe(0)
})
