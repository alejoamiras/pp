/**
 * The enclave image's PCRs change with every byte its build reads, so enclave.yml must run on every pull request
 * that touches one of those bytes. This pins the workflow's filter to the Dockerfile's build-context sources and
 * to every file the image's sources load, and pins the image's inputs (base images, measurements, boot checks).
 */
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { liveRepo, reached } from "./import-graph"

const ROOT = join(import.meta.dir, "..", "..")
const read = (path: string) => readFileSync(join(ROOT, path), "utf8")

/** The `enclave` filter of enclave.yml's paths-filter step. */
function enclaveFilter(): string[] {
	// biome-ignore lint/suspicious/noExplicitAny: parsed-YAML shape is dynamic.
	const wf = Bun.YAML.parse(read(".github/workflows/enclave.yml")) as any
	// biome-ignore lint/suspicious/noExplicitAny: parsed-YAML shape is dynamic.
	const step = wf.jobs.changes.steps.find((s: any) => String(s.uses).includes("dorny/paths-filter"))
	return (Bun.YAML.parse(step.with.filters) as Record<string, string[]>).enclave ?? []
}

/** Each instruction of a Dockerfile as its words, continuation lines joined and comments dropped. */
function instructions(dockerfile: string): string[][] {
	return read(dockerfile)
		.replace(/\\\n/g, " ")
		.split("\n")
		.filter((line) => line.trim() !== "" && !line.trimStart().startsWith("#"))
		.map((line) => line.trim().split(/\s+/))
}

/** The build-context paths the Dockerfile copies in: every COPY or ADD source not taken from another stage. */
function contextSources(dockerfile: string): string[] {
	return instructions(dockerfile)
		.filter(([op, ...args]) => (op === "COPY" || op === "ADD") && !args.some((a) => a.startsWith("--from=")))
		.flatMap(([, ...args]) => args.filter((a) => !a.startsWith("--")).slice(0, -1))
}

/** The tracked files under `path`, the build context being git's view of the tree. */
const tracked = (path: string) =>
	Bun.spawnSync(["git", "ls-files", "-z", "--", path], { cwd: ROOT }).stdout.toString().split("\0").filter(Boolean)

describe("enclave image", () => {
	const filter = enclaveFilter()
	const gated = (path: string) => filter.some((p) => new Bun.Glob(p).match(path))
	const sources = contextSources("enclave/Dockerfile")

	test("the filter gates every file the Dockerfile copies from the build context", () => {
		const files = sources.flatMap((s) => {
			const under = tracked(s)
			expect(under.length, `${s} names no tracked file`).toBeGreaterThan(0)
			return under
		})
		expect(files.filter((f) => !gated(f))).toEqual([])
	})

	test("the Dockerfile copies, and the filter gates, every workspace file the image's sources load", () => {
		const loaded = [...reached(liveRepo(), "packages/tee-enclave/src/")]
		expect(loaded).toContain("packages/tee-enclave/src/main.ts")
		const copied = (f: string) => sources.some((s) => f === s || f.startsWith(`${s.replace(/\/$/, "")}/`))
		expect(loaded.filter((f) => !copied(f) || !gated(f))).toEqual([])
	})

	test("the Dockerfile copies every workspace manifest, which the frozen install reads", () => {
		const manifests = [...new Bun.Glob("{packages,apps}/*/package.json").scanSync({ cwd: ROOT })].sort()
		expect(manifests.filter((m) => !sources.includes(m))).toEqual([])
		expect(sources).toEqual(expect.arrayContaining(["package.json", "bun.lock", "bunfig.toml", "patches"]))
	})

	test("every base image is pinned by digest", () => {
		const unpinned = ["enclave/Dockerfile", "enclave/builder/Dockerfile"].flatMap((file) =>
			instructions(file)
				.filter(([op]) => op === "FROM")
				.map(([, image]) => `${file}: ${image}`)
				.filter((line) => !/@sha256:[0-9a-f]{64}$/.test(line)),
		)
		expect(unpinned).toEqual([])
	})

	test("measurements.json holds exactly PCR0, PCR1 and PCR2 as SHA-384 digests", () => {
		const measurements = JSON.parse(read("enclave/measurements.json")) as Record<string, unknown>
		expect(Object.keys(measurements).sort()).toEqual(["PCR0", "PCR1", "PCR2"])
		for (const value of Object.values(measurements)) expect(value).toMatch(/^[0-9a-f]{96}$/)
	})

	test("start.sh checks the hardware RNG, the clocksource and the PCR locks before it starts the app", () => {
		const script = read("enclave/start.sh")
		const at = (needle: string) => {
			const i = script.indexOf(needle)
			expect(i, needle).toBeGreaterThanOrEqual(0)
			return i
		}
		const app = at("exec bun /app/packages/tee-enclave/src/main.ts")
		for (const check of ['!= "nsm-hwrng"', '!= "kvm-clock"', "/usr/bin/nsm-describe-pcrs"]) expect(at(check)).toBeLessThan(app)
		expect(script).toContain("set -eu")
	})
})
