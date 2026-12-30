/**
 * The checking tools CI installs come only from committed pins: setup-aztec's archives and npm
 * lockfile, and halmos's hashed requirements. Archives are checked before they are unpacked; npm and
 * pip fail on any file that does not match its pin, and npm runs scripts only for named packages.
 */
import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Toolchain } from "./aztec-toolchain-pins"
import { aztecVersion, loadManifest } from "./crates"

const ROOT = join(import.meta.dir, "..", "..")
const ACTION = join(ROOT, ".github/actions/setup-aztec")
const read = (path: string) => readFileSync(join(ROOT, path), "utf8")
const uncommented = (code: string) => code.replace(/^\s*#.*$/gm, "")

type Step = { id?: string; name?: string; if?: string; uses?: string; run?: string; with?: Record<string, string> }
type LockEntry = {
	version?: string
	resolved?: string
	integrity?: string
	link?: boolean
	optional?: boolean
	extraneous?: boolean
	os?: string[]
	cpu?: string[]
	libc?: string[]
	dependencies?: Record<string, string>
	optionalDependencies?: Record<string, string>
}
type Lock = { lockfileVersion: number; packages: Record<string, LockEntry> }

const steps: Step[] = Bun.YAML.parse(read(".github/actions/setup-aztec/action.yml")).runs.steps
const install = uncommented(read(".github/actions/setup-aztec/install.sh"))
const pinned = readdirSync(join(ACTION, "pins"))
const lockOf = (version: string): Lock => JSON.parse(read(`.github/actions/setup-aztec/pins/${version}/package-lock.json`))

function inTemp<T>(run: (dir: string) => T): T {
	const dir = mkdtempSync(join(tmpdir(), "setup-aztec-"))
	try {
		return run(dir)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

const checkLock = (lock: unknown) =>
	inTemp((dir) => {
		writeFileSync(join(dir, "package-lock.json"), JSON.stringify(lock))
		return spawnSync("bash", [join(ACTION, "check-lock.sh"), join(dir, "package-lock.json")], { encoding: "utf8" })
	})

/** Runs one of the action's scripts with only the environment given and a HOME of its own. */
const script = (dir: string, name: string, env: Record<string, string>, args: string[] = []) =>
	spawnSync("bash", [join(ACTION, name), ...args], { encoding: "utf8", env: { PATH: process.env.PATH!, HOME: dir, ...env } })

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
		expect(install).toMatch(
			/^npm ci --prefix "\$root" --userconfig "\$npmrc" --globalconfig \/dev\/null --ignore-scripts --no-audit --no-fund$/m,
		)
		expect(install).toContain(`: >"$npmrc"`)
		expect(install).toContain("--proto '=https' --proto-redir '=https'")
		// Install scripts run only for the packages toolchain.json names, built against local headers.
		expect(install.match(/\bnpm (ci|rebuild|install|exec|run)\b/g)).toEqual(["npm ci", "npm rebuild"])
		expect(install).toContain(`mapfile -t scripted < <(jq -r '.scripts[]' "$manifest")`)
		expect(install).toContain(
			// biome-ignore lint/suspicious/noTemplateCurlyInString: a bash array expansion
			'npm_config_nodedir="$nodedir" npm rebuild --prefix "$root" --userconfig "$npmrc" --globalconfig /dev/null "${scripted[@]}"',
		)
	})

	test("caches the install under its digest, checks installed and restored trees, then saves", () => {
		const at = (pred: (s: Step) => boolean) => steps.findIndex(pred)
		const restore = at((s) => s.uses?.startsWith("actions/cache/restore@") ?? false)
		const run = at((s) => s.run === 'bash "$GITHUB_ACTION_PATH/install.sh"')
		const check = at((s) => s.run === 'bash "$GITHUB_ACTION_PATH/check-tree.sh"')
		const save = at((s) => s.uses?.startsWith("actions/cache/save@") ?? false)
		expect([restore >= 0, run > restore, check === run + 1, save === check + 1]).toEqual([true, true, true, true])
		expect(steps[check]!.if).toBe("inputs.skip_cli != 'true'")
		expect(steps.filter((s) => s.uses?.startsWith("actions/cache"))).toHaveLength(2)
		expect(steps[save]!.with!.key).toBe(steps[restore]!.with!.key)
		// biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression
		expect(steps[restore]!.with!.key).toContain("${{ steps.pins.outputs.digest }}")
		expect(steps.find((s) => s.id === "pins")!.run).toBe('bash "$GITHUB_ACTION_PATH/digest.sh" >> "$GITHUB_OUTPUT"')
		// Every file of the action is in the digest.
		expect(read(".github/actions/setup-aztec/digest.sh")).toContain('sha256sum action.yml ./*.sh "pins/$version"/*')
		for (const file of readdirSync(ACTION)) expect(file).toMatch(/^(action\.yml|[\w-]+\.sh|pins)$/)
	})

	test("the cache key follows the ABI of the Node.js that builds the native modules", () =>
		inTemp((dir) => {
			const digest = (abi?: string) => {
				if (abi) {
					writeFileSync(join(dir, "node"), `#!/bin/sh\necho ${abi}\n`)
					chmodSync(join(dir, "node"), 0o755)
				}
				const out = script(dir, "digest.sh", { AZTEC_VERSION: pinned[0]!, ...(abi ? { PATH: `${dir}:${process.env.PATH}` } : {}) })
				expect([out.status, out.stderr]).toEqual([0, ""])
				return out.stdout
			}
			const [real, other] = [digest(), digest("1")]
			expect(real).toMatch(/^digest=[0-9a-f]{64}\n$/)
			expect(other).not.toBe(real)
		}))

	// The version becomes a path segment and a step output, so it is checked before either.
	test.each([
		["climbs out of pins/", `../pins/${pinned[0]}`],
		["holds a newline", `${pinned[0]}\nversion=../x`],
	])("refuses a version that %s, before any path is built", (_, version) =>
		inTemp((dir) => {
			const refused = (out: ReturnType<typeof spawnSync>) => {
				expect([out.status, String(out.stderr)]).toEqual([1, expect.stringContaining("is not an exact version")])
				expect(String(out.stderr)).not.toMatch(/^version=/m)
			}
			for (const name of ["digest.sh", "install.sh", "check-tree.sh"]) refused(script(dir, name, { AZTEC_VERSION: version }))
			const output = join(dir, "output")
			writeFileSync(output, "")
			const detect = steps.find((s) => s.id === "detect")!.run!
			refused(
				spawnSync("bash", ["-eo", "pipefail", "-c", detect], {
					encoding: "utf8",
					env: { PATH: process.env.PATH!, HOME: dir, OVERRIDE: version, GITHUB_ACTION_PATH: ACTION, GITHUB_OUTPUT: output },
				}),
			)
			expect(readFileSync(output, "utf8")).toBe("")
		}),
	)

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

describe("setup-aztec's archive check, run", () => {
	/** `cmd` run to its end, never blocking this process, which serves the archive. */
	const run = async (cmd: string[], env: Record<string, string>) => {
		const p = Bun.spawn(cmd, { env, stdout: "pipe", stderr: "pipe" })
		const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()])
		return { code, out: out + err }
	}

	// The archive comes over HTTPS on loopback, the only protocol install.sh lets curl use, with a certificate made for
	// this run; curl trusts it through CURL_CA_BUNDLE, which no curlrc is needed for.
	test.each([
		["the archive its digest names, then stops at the archive's missing tools", true],
		["nothing of an archive of another content", false],
	])(
		"install.sh unpacks %s",
		async (_, same) => {
			const dir = mkdtempSync(join(tmpdir(), "setup-aztec-run-"))
			const version = pinned[0]!
			const action = join(dir, "action")
			const pins = join(action, "pins", version)
			mkdirSync(pins, { recursive: true })
			for (const f of ["install.sh", "version.sh", "check-lock.sh"]) writeFileSync(join(action, f), readFileSync(join(ACTION, f)))
			for (const f of ["package.json", "package-lock.json"])
				writeFileSync(join(pins, f), readFileSync(join(ACTION, "pins", version, f)))
			const archive = async (name: string, content: string) => {
				mkdirSync(join(dir, name))
				writeFileSync(join(dir, name, "tool"), content)
				expect(
					(await run(["tar", "-czf", join(dir, `${name}.tar.gz`), "-C", join(dir, name), "tool"], { PATH: process.env.PATH! }))
						.code,
				).toBe(0)
				return join(dir, `${name}.tar.gz`)
			}
			const pinnedArchive = await archive("pinned", "pinned")
			const served = same ? pinnedArchive : await archive("other", "other")
			const [cert, key] = [join(dir, "cert.pem"), join(dir, "key.pem")]
			const made = await run(
				// biome-ignore format: one openssl command
				["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert],
				{ PATH: process.env.PATH! },
			)
			expect(made.code, made.out).toBe(0)
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				tls: { cert: Bun.file(cert), key: Bun.file(key) },
				fetch: () => new Response(Bun.file(served)),
			})
			try {
				const sha256 = new Bun.CryptoHasher("sha256").update(readFileSync(pinnedArchive)).digest("hex")
				const url = `https://127.0.0.1:${server.port}/tools.tar.gz`
				const toolchain = { version, node: "1.0.0", archives: [{ name: "tools", url, sha256, members: ["tool"] }], scripts: [] }
				writeFileSync(join(pins, "toolchain.json"), JSON.stringify(toolchain))
				const env = {
					PATH: process.env.PATH!,
					HOME: dir,
					AZTEC_VERSION: version,
					RUNNER_OS: "Linux",
					RUNNER_ARCH: "X64",
					RUNNER_TEMP: dir,
				}
				const { code, out } = await run(["bash", join(action, "install.sh")], { ...env, CURL_CA_BUNDLE: cert })
				const unpacked = join(dir, ".aztec", "versions", version, "internal-bin", "tool")
				expect(code).not.toBe(0)
				if (same) {
					expect(out).toContain("tools: checked")
					expect(out).toContain("the pinned archives hold no executable forge")
					expect(readFileSync(unpacked, "utf8")).toBe("pinned")
				} else {
					expect(out).toContain("FAILED")
					expect(out).not.toContain("tools: checked")
					expect(() => readFileSync(unpacked)).toThrow()
				}
			} finally {
				server.stop(true)
				rmSync(dir, { recursive: true, force: true })
			}
		},
		30_000,
	)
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

	test("check-tree.sh refuses a tree that lacks a package npm installs on linux x64", () => {
		const at = (version: string, extra: LockEntry = {}) => ({ ...entry, version, ...extra })
		const fixture: Lock = {
			lockfileVersion: 3,
			packages: {
				"": { dependencies: { a: "1", d: "2" } } as LockEntry,
				"node_modules/a": at("1.0.0", { dependencies: { d: "1" }, optionalDependencies: { "a-linux": "1", "a-darwin": "1" } }),
				"node_modules/a-linux": at("1.0.0", { optional: true, os: ["linux"], cpu: ["x64"] }),
				"node_modules/a-darwin": at("1.0.0", { optional: true, os: ["darwin"], dependencies: { only: "1" } }),
				"node_modules/a-musl": at("1.0.0", { optional: true, os: ["linux"], libc: ["musl"] }),
				"node_modules/only": at("1.0.0", { optional: true }),
				"node_modules/a/node_modules/d": at("1.0.0"),
				"node_modules/d": at("2.0.0"),
				"node_modules/z": at("1.0.0", { extraneous: true }),
			},
		}
		const installed = ["node_modules/a", "node_modules/a-linux", "node_modules/a/node_modules/d", "node_modules/d"]
		const check = (tree: string[], version = (key: string) => fixture.packages[key]!.version!) =>
			inTemp((dir) => {
				writeFileSync(join(dir, "package-lock.json"), JSON.stringify(fixture))
				for (const key of tree) {
					mkdirSync(join(dir, key), { recursive: true })
					writeFileSync(join(dir, key, "package.json"), JSON.stringify({ version: version(key) }))
				}
				return script(dir, "check-tree.sh", {}, [join(dir, "package-lock.json"), dir])
			})
		// Another platform's optional package, what only it needs, and an extraneous entry may be absent.
		expect(check(installed).status).toBe(0)
		for (const key of installed) {
			const out = check(installed.filter((k) => k !== key))
			expect([out.status, out.stderr], key).toEqual([
				1,
				expect.stringContaining(`${key}@${fixture.packages[key]!.version} is not installed`),
			])
		}
		const stale = check(installed, (key) => (key === "node_modules/d" ? "1.0.0" : fixture.packages[key]!.version!))
		expect([stale.status, stale.stderr]).toEqual([1, expect.stringContaining("node_modules/d is not installed at 2.0.0")])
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
		// An indented line is a hash or a comment, never an option such as another index.
		for (const line of requirements.split("\n").filter((l) => /^\s/.test(l)))
			expect(line).toMatch(/^ {4}(--hash=sha256:[0-9a-f]{64}( \\)?|# .*)$/)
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
		// The wheels are resolved for CPython 3.12, which this image ships.
		const [runner] = Object.values(job as Record<string, { "runs-on": string; steps?: Step[] }>)
			.filter((j) => (j.steps ?? []).some((s) => s.run?.includes("check-halmos.sh")))
			.map((j) => j["runs-on"])
		expect(runner).toBe("ubuntu-24.04")
		expect(halmos[0]).toMatch(
			/pip" install [^\n]*--no-deps \\\n\s+--only-binary :all: --require-hashes -r contracts\/bridge\/evm\/halmos-requirements\.txt\n/,
		)
		for (const file of readdirSync(join(ROOT, ".github/workflows")))
			expect(read(`.github/workflows/${file}`), file).not.toMatch(/pipx install|pip install[^\n]*\bhalmos\b/)
	})
})
