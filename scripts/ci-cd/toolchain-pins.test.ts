/**
 * The checking tools CI installs come only from committed pins: setup-aztec's archives and npm
 * lockfile, and halmos's hashed requirements. Each install checks every file against its pin before
 * it runs or is unpacked.
 */
import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Toolchain } from "./aztec-toolchain-pins"
import { aztecVersion, loadManifest } from "./crates"

const ROOT = join(import.meta.dir, "..", "..")
const ACTION = join(ROOT, ".github/actions/setup-aztec")
const read = (path: string) => readFileSync(join(ROOT, path), "utf8")
const uncommented = (code: string) => code.replace(/^\s*#.*$/gm, "")

type Step = { id?: string; name?: string; if?: string; uses?: string; run?: string; with?: Record<string, string> }
type LockEntry = { version?: string; resolved?: string; integrity?: string; link?: boolean }
type Lock = { lockfileVersion: number; packages: Record<string, LockEntry> }

const steps: Step[] = Bun.YAML.parse(read(".github/actions/setup-aztec/action.yml")).runs.steps
const install = uncommented(read(".github/actions/setup-aztec/install.sh"))
const pinned = readdirSync(join(ACTION, "pins"))
const lockOf = (version: string): Lock => JSON.parse(read(`.github/actions/setup-aztec/pins/${version}/package-lock.json`))

function checkLock(lock: unknown) {
	const dir = mkdtempSync(join(tmpdir(), "check-lock-"))
	try {
		writeFileSync(join(dir, "package-lock.json"), JSON.stringify(lock))
		return spawnSync("bash", [join(ACTION, "check-lock.sh"), join(dir, "package-lock.json")], { encoding: "utf8" })
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

describe("setup-aztec", () => {
	test("installs from its pins and never through the upstream installer", () => {
		for (const step of steps) expect(uncommented(step.run ?? ""), step.name).not.toMatch(/\bcurl\b|install\.aztec|\|\s*(ba)?sh\b/)
		expect(install).not.toMatch(/install\.aztec|packages\.tar\.gz|noirup|foundryup|\|\s*(ba)?sh\b|INSTALL_URI/)
		// One download, checked before anything unpacks it.
		expect(install.match(/\bcurl\b/g)).toHaveLength(1)
		expect(install).toMatch(
			/curl [\s\S]*--output "\$archive" "\$url"\n\techo "\$sha256 {2}\$archive" \| sha256sum --check --strict --quiet -\n/,
		)
		expect(install.indexOf("sha256sum --check")).toBeLessThan(install.indexOf("tar -xzf"))
		// The lockfile is refused before anything is fetched, and npm runs no package's scripts.
		expect(install.indexOf('check-lock.sh" "$pins/package-lock.json"')).toBeLessThan(install.indexOf("curl"))
		expect(install).toMatch(/^npm ci --prefix "\$root" --ignore-scripts --no-audit --no-fund$/m)
		// Install scripts run only for the packages toolchain.json names, built against local headers.
		expect(install.match(/\bnpm (ci|rebuild|install|exec|run)\b/g)).toEqual(["npm ci", "npm rebuild"])
		expect(install).toContain(`mapfile -t scripted < <(jq -r '.scripts[]' "$manifest")`)
		// biome-ignore lint/suspicious/noTemplateCurlyInString: a bash array expansion
		expect(install).toContain('npm_config_nodedir="$nodedir" npm rebuild --prefix "$root" "${scripted[@]}"')
	})

	test("caches the install under the pins' digest and saves it in the step right after the install", () => {
		const at = (pred: (s: Step) => boolean) => steps.findIndex(pred)
		const restore = at((s) => s.uses?.startsWith("actions/cache/restore@") ?? false)
		const run = at((s) => s.run === 'bash "$GITHUB_ACTION_PATH/install.sh"')
		const save = at((s) => s.uses?.startsWith("actions/cache/save@") ?? false)
		expect([restore >= 0, save === run + 1, run > restore]).toEqual([true, true, true])
		expect(steps.filter((s) => s.uses?.startsWith("actions/cache"))).toHaveLength(2)
		expect(steps[save]!.with!.key).toBe(steps[restore]!.with!.key)
		// biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression
		expect(steps[restore]!.with!.key).toContain("${{ steps.pins.outputs.digest }}")
		expect(steps.find((s) => s.id === "pins")!.run).toBe('bash "$GITHUB_ACTION_PATH/digest.sh" >> "$GITHUB_OUTPUT"')
		expect(read(".github/actions/setup-aztec/digest.sh")).toContain('sha256sum install.sh check-lock.sh digest.sh "pins/$version"/*')
	})

	test("pins exactly the Aztec version every caller installs", () => {
		const declared = JSON.parse(read("packages/bridge-core/package.json")).dependencies["@aztec-labs/aztec.js"]
		expect(pinned).toEqual([...new Set([declared, aztecVersion(loadManifest())])])
		for (const version of pinned) {
			const t: Toolchain = JSON.parse(read(`.github/actions/setup-aztec/pins/${version}/toolchain.json`))
			expect(t.version).toBe(version)
			expect(t.archives.map((a) => a.name)).toEqual(["noir", "foundry"])
			expect(t.scripts).toEqual(["bcrypto"])
			for (const a of t.archives) {
				expect(a.sha256).toMatch(/^[0-9a-f]{64}$/)
				expect(a.url).toStartWith(
					`https://github.com/${a.name === "noir" ? "noir-lang/noir" : "foundry-rs/foundry"}/releases/download/v${a.version}/`,
				)
			}
		}
	})
})

describe("setup-aztec's lockfile", () => {
	const entry = { version: "1.0.0", resolved: "https://registry.npmjs.org/a/-/a-1.0.0.tgz", integrity: `sha512-${"A".repeat(86)}==` }
	const lock = (extra: Record<string, LockEntry>) => ({ lockfileVersion: 3, packages: { "": {}, "node_modules/a": entry, ...extra } })

	test("check-lock.sh refuses an entry without integrity, from outside the registry, or linked", () => {
		expect(checkLock(lock({})).status).toBe(0)
		for (const [name, bad] of Object.entries({
			"no-integrity": { ...entry, integrity: undefined },
			"sha1-only": { ...entry, integrity: "sha1-AAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
			"other-host": { ...entry, resolved: "https://example.org/a-1.0.0.tgz" },
			git: { ...entry, resolved: "git+ssh://git@github.com/a/a.git#0000000" },
			linked: { link: true, resolved: "packages/a" },
		})) {
			const out = checkLock(lock({ [`node_modules/${name}`]: bad }))
			expect([out.status, out.stderr], name).toEqual([1, expect.stringContaining(`node_modules/${name} is not a registry tarball`)])
		}
		expect(checkLock({ lockfileVersion: 2, packages: {} }).status).toBe(1)
	})

	test.each(pinned)("%s: every package carries a registry sha512 integrity", (version) => {
		const out = spawnSync("bash", [join(ACTION, "check-lock.sh"), join(ACTION, "pins", version, "package-lock.json")], {
			encoding: "utf8",
		})
		expect([out.status, out.stderr]).toEqual([0, ""])
	})

	// The integrities filled from the registry must be the ones this repository's own install verified.
	test.each(pinned)("%s: every @aztec-labs package both lockfiles hold has one integrity", (version) => {
		const bun = Bun.JSONC.parse(read("bun.lock")) as { packages: Record<string, [string, string, unknown, string?]> }
		const ours = new Map(Object.values(bun.packages).map(([id, , , integrity]) => [id, integrity]))
		const shared = Object.entries(lockOf(version).packages).flatMap(([key, e]) => {
			const name = key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length)
			const id = `${name}@${e.version}`
			return name.startsWith("@aztec-labs/") && ours.has(id) ? [[id, e.integrity, ours.get(id)]] : []
		})
		expect(shared.length).toBeGreaterThanOrEqual(10)
		for (const [id, toolchain, repository] of shared) expect(toolchain, id).toBe(repository)
	})
})

describe("halmos", () => {
	const requirements = read("contracts/bridge/evm/halmos-requirements.txt")
	const pins = requirements.split("\n").filter((l) => /^\S/.test(l) && !l.startsWith("#"))

	test("every requirement is one exact version with its hashes, halmos at halmos.version", () => {
		expect(pins).toContain(`halmos==${read("contracts/bridge/evm/halmos.version").trim()} \\`)
		for (const pin of pins) expect(pin).toMatch(/^[a-z0-9][a-z0-9._-]*==[^\s=]+ \\$/)
		const blocks = requirements.split(/\n(?=\S)/).filter((b) => !b.startsWith("#") && b.trim())
		for (const block of blocks) expect(block, block.split("\n")[0]).toMatch(/\n {4}--hash=sha256:[0-9a-f]{64}/)
	})

	test("CI installs it from those hashes alone, and no workflow installs it another way", () => {
		const job = Bun.YAML.parse(read(".github/workflows/_bridge-contracts.yml")).jobs
		const runs = Object.values(job as Record<string, { steps?: Step[] }>).flatMap((j) => (j.steps ?? []).map((s) => s.run ?? ""))
		const halmos = runs.filter((r) => r.includes("check-halmos.sh"))
		expect(halmos).toHaveLength(1)
		expect(halmos[0]).toMatch(
			/pip" install [^\n]*--no-deps \\\n\s+--only-binary :all: --require-hashes -r contracts\/bridge\/evm\/halmos-requirements\.txt\n/,
		)
		for (const file of readdirSync(join(ROOT, ".github/workflows")))
			expect(read(`.github/workflows/${file}`), file).not.toMatch(/pipx install|pip install[^\n]*\bhalmos\b/)
	})
})
