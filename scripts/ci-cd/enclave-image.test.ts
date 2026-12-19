/**
 * The enclave image's PCRs change with every byte its build reads, so enclave.yml must run on every pull request
 * that touches one of those bytes. This pins the workflow's filter to the Dockerfile's build-context sources and
 * to every file the image's sources load, and pins the image's inputs (base images, measurements, boot checks)
 * and the gate's own wiring.
 */
import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { liveRepo, reached } from "./import-graph"
import { SPEC_FILES } from "./enclave-closure"

const ROOT = join(import.meta.dir, "..", "..")
const read = (path: string) => readFileSync(join(ROOT, path), "utf8")
const DIGEST = /@sha256:[0-9a-f]{64}$/

// biome-ignore lint/suspicious/noExplicitAny: parsed-YAML shape is dynamic.
const workflow = Bun.YAML.parse(read(".github/workflows/enclave.yml")) as any

/** The `enclave` filter of enclave.yml's paths-filter step. */
function enclaveFilter(): string[] {
	// biome-ignore lint/suspicious/noExplicitAny: parsed-YAML shape is dynamic.
	const step = workflow.jobs.changes.steps.find((s: any) => String(s.uses).includes("dorny/paths-filter"))
	return (Bun.YAML.parse(step.with.filters) as Record<string, string[]>).enclave ?? []
}

/** Each instruction of a Dockerfile as its words, the keyword upper-cased, continuation lines joined, comments dropped. */
function instructions(dockerfile: string): string[][] {
	return read(dockerfile)
		.replace(/\\\n/g, " ")
		.split("\n")
		.filter((line) => line.trim() !== "" && !line.trimStart().startsWith("#"))
		.map((line) => {
			const [op = "", ...args] = line.trim().split(/\s+/)
			return [op.toUpperCase(), ...args]
		})
}

const copies = (dockerfile: string) => instructions(dockerfile).filter(([op]) => op === "COPY" || op === "ADD")
const fromOf = (args: string[]) => args.find((a) => a.startsWith("--from="))?.slice("--from=".length)

/** The build-context paths the Dockerfile copies in: every COPY or ADD source not taken from a stage or image. */
function contextSources(dockerfile: string): string[] {
	return copies(dockerfile)
		.filter(([, ...args]) => fromOf(args) === undefined)
		.flatMap(([, ...args]) => args.filter((a) => !a.startsWith("--")).slice(0, -1))
}

/** The image or stage an instruction pulls from: a FROM's image, or a COPY or ADD's --from=. */
function pulled([op, ...args]: string[]): string | undefined {
	if (op === "FROM") return args.find((a) => !a.startsWith("--")) ?? ""
	return op === "COPY" || op === "ADD" ? fromOf(args) : undefined
}

/** Each FROM or COPY/ADD --from= in `file` that names neither a stage of the file nor an image by digest. */
function unpinnedImages(file: string): string[] {
	const steps = instructions(file)
	const stages = new Set(steps.filter(([op, ...args]) => op === "FROM" && args.at(-2)?.toUpperCase() === "AS").map((s) => s.at(-1)))
	return steps.flatMap((step) => {
		const ref = pulled(step)
		return ref === undefined || stages.has(ref) || DIGEST.test(ref) ? [] : [`${file}: ${step[0]} ${ref}`]
	})
}

/** The files git puts under `path`, untracked ones included, so a new file is checked before its first commit. */
const listed = (path: string) =>
	Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", path], { cwd: ROOT })
		.stdout.toString()
		.split("\0")
		.filter(Boolean)

/** Runs the build script's own PCR comparison on two files' contents; true when it reports a match. */
function pcrCheck(dir: string, measured: string, committed: string): boolean {
	writeFileSync(join(dir, "measured.json"), measured)
	writeFileSync(join(dir, "committed.json"), committed)
	const script = 'source scripts/enclave/build-enclave.sh && check_measurements "$1" "$2"'
	const r = Bun.spawnSync(["bash", "-c", script, "check", join(dir, "measured.json"), join(dir, "committed.json")], { cwd: ROOT })
	return r.exitCode === 0 && r.stdout.toString().includes("enclave: 3 PCRs match enclave/measurements.json")
}

describe("enclave image", () => {
	const filter = enclaveFilter()
	const gated = (path: string) => filter.some((p) => new Bun.Glob(p).match(path))
	const sources = contextSources("enclave/Dockerfile")

	test("the filter gates every file the Dockerfile copies from the build context, and the build's other inputs", () => {
		const files = sources.flatMap((s) => {
			const under = listed(s)
			expect(under.length, `${s} names no file`).toBeGreaterThan(0)
			return under
		})
		const others = [
			"enclave/builder/Dockerfile",
			"enclave/measurements.json",
			"enclave/closure.txt",
			"enclave/load-trace.txt",
			"scripts/enclave/build-enclave.sh",
			".gitattributes",
			"packages/tee-enclave/.gitattributes",
			".dockerignore",
			".github/workflows/enclave.yml",
		]
		expect([...files, ...others].filter((f) => !gated(f))).toEqual([])
	})

	test("the Dockerfile copies, and the filter gates, every workspace file the image's sources load", () => {
		const repo = liveRepo()
		const roots = sources.filter((s) => /^packages\/[^/]+\/src\/?$/.test(s))
		expect(roots).toEqual(["packages/tee-policy/src", "packages/tee-enclave/src"])
		const loaded = roots.flatMap((r) => [...reached(repo, `${r.replace(/\/$/, "")}/`)])
		expect(loaded).toContain("packages/tee-enclave/src/main.ts")
		const copied = (f: string) => sources.some((s) => f === s || f.startsWith(`${s.replace(/\/$/, "")}/`))
		expect(loaded.filter((f) => !copied(f) || !gated(f))).toEqual([])
	})

	test("the Dockerfile copies each of SPEC_FILES by name and no other bridge-spec source", () => {
		const spec = sources.filter((s) => s.startsWith("packages/bridge-spec/") && s !== "packages/bridge-spec/package.json")
		expect(spec.sort()).toEqual([...SPEC_FILES].sort())
	})

	test("the Dockerfile copies every workspace manifest, which the frozen install reads", () => {
		const globs = (JSON.parse(read("package.json")) as { workspaces: string[] }).workspaces
		const manifests = globs.flatMap((g) => [...new Bun.Glob(`${g}/package.json`).scanSync({ cwd: ROOT })]).sort()
		expect(manifests.length).toBeGreaterThan(0)
		expect(manifests.filter((m) => !sources.includes(m))).toEqual([])
		expect(sources).toEqual(expect.arrayContaining(["package.json", "bun.lock", "bunfig.toml", "patches"]))
	})

	test("every image the build pulls is pinned by digest", () => {
		const unpinned = ["enclave/Dockerfile", "enclave/builder/Dockerfile"].flatMap(unpinnedImages)
		const buildkit = /BUILDKIT_IMAGE=(\S+)/.exec(read("enclave/builder/Dockerfile"))?.[1]
		expect(buildkit, "the builder's BuildKit image").toMatch(DIGEST)
		expect(unpinned).toEqual([])
	})

	test("measurements.json holds exactly PCR0, PCR1 and PCR2 as SHA-384 digests", () => {
		const measurements = JSON.parse(read("enclave/measurements.json")) as Record<string, unknown>
		expect(Object.keys(measurements).sort()).toEqual(["PCR0", "PCR1", "PCR2"])
		for (const value of Object.values(measurements)) expect(value).toMatch(/^[0-9a-f]{96}$/)
	})

	test("the PCR check passes only on one exact match, whatever else either file holds", () => {
		const dir = mkdtempSync(join(tmpdir(), "enclave-pcrs-"))
		try {
			const pcrs = { PCR0: "a".repeat(96), PCR1: "b".repeat(96), PCR2: "c".repeat(96) }
			const json = JSON.stringify(pcrs)
			expect(pcrCheck(dir, json, JSON.stringify(pcrs, null, 2)), "equal values, other layout").toBe(true)
			expect(pcrCheck(dir, json, JSON.stringify({ ...pcrs, PCR1: "d".repeat(96) })), "drift").toBe(false)
			expect(pcrCheck(dir, json, `${json}x`), "a padded committed file").toBe(false)
			expect(pcrCheck(dir, `${json}${json}`, `${json}${json}`), "two values in each").toBe(false)
			expect(pcrCheck(dir, "", ""), "two empty files").toBe(false)
			const extra = JSON.stringify({ ...pcrs, PCR3: "e".repeat(96) })
			expect(pcrCheck(dir, extra, extra), "a fourth PCR").toBe(false)
			const newline = JSON.stringify({ ...pcrs, PCR2: `${pcrs.PCR2}\n` })
			expect(pcrCheck(dir, newline, newline), "a value with a trailing newline").toBe(false)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	test("start.sh fails closed on the RNG, the clocksource and the PCR locks before it starts the app", () => {
		const lines = read("enclave/start.sh")
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l !== "" && !l.startsWith("#"))
		const at = (line: string) => {
			const i = lines.indexOf(line)
			expect(i, line).toBeGreaterThanOrEqual(0)
			return i
		}
		const app = at("exec bun /app/packages/tee-enclave/src/main.ts")
		expect(at("set -eu")).toBe(0)
		// Under `set -eu`, a bare command that fails ends the script; `|| true` or a pipe would not.
		expect(at("/usr/bin/nsm-describe-pcrs")).toBeLessThan(app)
		for (const expected of ["nsm-hwrng", "kvm-clock"]) {
			const check = lines.findIndex((l) => l.startsWith("if [") && l.includes(`!= "${expected}" ]; then`))
			expect(check, expected).toBeGreaterThanOrEqual(0)
			expect(check, expected).toBeLessThan(app)
			const block = lines.slice(check, lines.indexOf("fi", check))
			expect(block.at(-1), `${expected}: the failing branch exits`).toBe("exit 1")
		}
	})

	test("the gate builds with --check, then measures the archived EIF again with --check, and aggregates both", () => {
		const { build, remeasure, status } = workflow.jobs
		const runs = (job: { steps: { run?: string }[] }) => job.steps.map((s) => s.run ?? "").join("\n")
		expect(build.if).toBe("needs.changes.outputs.enclave == 'true'")
		expect(runs(build)).toContain('bash scripts/enclave/build-enclave.sh --check "$OUT"')
		expect(remeasure.needs).toEqual(["changes", "build"])
		expect(remeasure.if).toBe("needs.changes.outputs.enclave == 'true'")
		expect(runs(remeasure)).toContain('bash scripts/enclave/build-enclave.sh --measure "$EIF" --check "$OUT"')
		// biome-ignore lint/suspicious/noExplicitAny: parsed-YAML shape is dynamic.
		const artifact = (job: any, action: string) => job.steps.find((s: any) => String(s.uses).startsWith(action))?.with?.name
		expect(artifact(build, "actions/upload-artifact@")).toBe("enclave-eif")
		expect(artifact(remeasure, "actions/download-artifact@")).toBe("enclave-eif")
		expect(status.needs).toEqual(["changes", "build", "remeasure"])
		expect(workflow.permissions).toEqual({ contents: "read" })
	})
})
