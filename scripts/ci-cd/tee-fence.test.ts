import { describe, expect, test } from "bun:test"
import { isBuiltin } from "node:module"
import { dirname, join, posix } from "node:path"
import {
	DEP_SECTIONS,
	dependencyTarget,
	type Edge,
	edgesOf,
	fakeRepo,
	liveRepo,
	namesWorkspace,
	type Repo,
	reached,
	SOURCE,
	unresolvedEdges,
} from "./import-graph"

/**
 * The enclave's code stays apart. `@pp/tee-policy` is the verification set an enclave runs and a wallet can run too, so
 * nothing it loads imports a Node or Bun module, the enclave runtime or the in-process signer. `@pp/tee-enclave` is the
 * runtime one image holds, so no other manifest (the root's included) depends on it, no source outside it (tests and
 * `scripts/` included) loads its files, and what its runtime sources load stays inside it and `@pp/tee-policy`. What the
 * walk follows, and what it does not, is in `import-graph.ts`; an import it cannot follow in either package's reach
 * fails the fence.
 */
const POLICY = "packages/tee-policy/"
const ENCLAVE = "packages/tee-enclave/"
const SIGNER = "packages/tee-signer/"
const ENCLAVE_NAME = "@pp/tee-enclave"
const RUNTIME_SECTIONS = ["dependencies", "optionalDependencies", "peerDependencies"] as const
/** What rule 3 lets the enclave's runtime sections name. */
const ENCLAVE_MAY_NAME = new Set([ENCLAVE_NAME, "@pp/tee-policy"])

const forbiddenInPolicy = (spec: string) =>
	isBuiltin(spec) || spec.startsWith("bun:") || ["tee-enclave", "tee-signer"].some((n) => namesWorkspace(spec, n))

/** Rule 1: what `@pp/tee-policy` loads that a pure verification set must not, or that the walk cannot check. */
export function policyProblems(repo: Repo): string[] {
	const files = [...reached(repo, POLICY)]
	return [
		...files.filter((f) => f.startsWith(ENCLAVE) || f.startsWith(SIGNER)).map((f) => `${f} is in reach of ${POLICY}`),
		...files
			.filter((f) => SOURCE.test(f))
			.flatMap((file) =>
				edgesOf(repo, file)
					.filter(({ spec }) => forbiddenInPolicy(spec))
					.map(({ spec }) => `${file} imports ${spec}`),
			),
		...unresolvedEdges(repo, files),
	]
}

/** The dependencies in `sections` of the manifest in `dir` that `keep` holds for, as `<manifest> <section> "<key>": "<value>"`. */
const dependencies = (
	repo: Repo,
	dir: string,
	sections: readonly (typeof DEP_SECTIONS)[number][],
	keep: (target: string, key: string, value: string) => boolean,
) =>
	sections.flatMap((s) =>
		Object.entries(repo.manifest(dir)[s] ?? {})
			.filter(([key, value]) => keep(dependencyTarget(repo, dir, key, value), key, value))
			.map(([key, value]) => `${posix.join(dir, "package.json")} ${s} "${key}": "${value}"`),
	)

/** Whether an import of `file` lands in the enclave, a relative one by its path even when no file is there. */
function loadsEnclave(file: string, { spec, target }: Edge): boolean {
	const path = target ?? (spec.startsWith(".") ? join(dirname(file), spec) : "")
	return namesWorkspace(spec, "tee-enclave") || `${path}/`.startsWith(ENCLAVE)
}

/** Rule 2: every other manifest's dependency on, and every other source's import of, `@pp/tee-enclave`. */
export function enclaveConsumers(repo: Repo): string[] {
	const others = [".", ...repo.workspaces.filter((d) => `${d}/` !== ENCLAVE)]
	const declared = others.flatMap((d) =>
		dependencies(repo, d, DEP_SECTIONS, (target, key) => key === ENCLAVE_NAME || target === ENCLAVE_NAME).map(
			(line) => `${line} names ${ENCLAVE_NAME}`,
		),
	)
	const imported = repo.sources
		.filter((f) => !f.startsWith(ENCLAVE))
		.flatMap((file) =>
			edgesOf(repo, file)
				.filter((edge) => loadsEnclave(file, edge))
				.map(({ spec }) => `${file} imports ${spec}`),
		)
	return [...declared, ...imported]
}

/** Rule 3: whatever `@pp/tee-enclave` declares or loads beyond itself and `@pp/tee-policy`, or that the walk cannot check. */
export function enclaveReach(repo: Repo): string[] {
	const local = (target: string, key: string, value: string) =>
		target.startsWith("@pp/") || key.startsWith("@pp/") || /^(workspace|link|file):/.test(value)
	const declared = dependencies(
		repo,
		ENCLAVE.slice(0, -1),
		RUNTIME_SECTIONS,
		(target, key, value) => local(target, key, value) && !ENCLAVE_MAY_NAME.has(target),
	).map((line) => `${line} names a workspace other than itself and @pp/tee-policy`)
	const files = [...reached(repo, ENCLAVE)]
	const strays = files.filter((f) => !f.startsWith(ENCLAVE) && !f.startsWith(POLICY)).map((f) => `${f} is in reach of ${ENCLAVE}`)
	return [...declared, ...strays, ...unresolvedEdges(repo, files)]
}

describe("the fence's checks catch a violation", () => {
	const manifest = (name: string, extra: object = {}) => JSON.stringify({ name, exports: { "./x": "./src/x.ts" }, ...extra })
	const base = {
		"package.json": JSON.stringify({ name: "root", devDependencies: { typescript: "6.0.3" } }),
		"packages/tee-policy/package.json": manifest("@pp/tee-policy"),
		"packages/tee-policy/src/x.ts": `import { z } from "zod"\nexport const x = z`,
		"packages/tee-enclave/package.json": manifest(ENCLAVE_NAME, { dependencies: { "@pp/tee-policy": "workspace:*" } }),
		"packages/tee-enclave/src/x.ts": `import { x } from "@pp/tee-policy/x"\nimport { Worker } from "node:worker_threads"\nexport { x, Worker }`,
		"packages/tee-enclave/src/x.test.ts": `import { x } from "./x"\nexport { x }`,
		"packages/tee-signer/package.json": manifest("@pp/tee-signer"),
		"packages/tee-signer/src/x.ts": "export const k = 1",
		"packages/other/package.json": manifest("@pp/other", {
			exports: { "./x": "./src/x.ts", "./nested": { browser: null, default: { bun: "./src/x.ts" } }, "./*": "./src/*.ts" },
		}),
		"packages/other/src/x.ts": "export const o = 1",
		"packages/legacy/package.json": JSON.stringify({ name: "@pp/legacy", main: "./src/x.ts" }),
		"apps/web/package.json": manifest("@pp/web"),
		"apps/web/src/main.ts": `import { x } from "@pp/tee-policy/x"\nimport { o } from "@pp/other/nested"\nexport { x, o }`,
		"scripts/check.ts": `import { x } from "../packages/tee-policy/src/x"\nexport { x }`,
	}

	test("a clean layout passes all three, nested export conditions followed", () => {
		const repo = fakeRepo(base)
		expect(reached(repo, "apps/web/")).toContain("packages/other/src/x.ts")
		expect([...policyProblems(repo), ...enclaveConsumers(repo), ...enclaveReach(repo)]).toEqual([])
	})

	test("the walk takes an export's first matching condition and follows literal import() and require()", () => {
		const repo = fakeRepo({
			"packages/other/package.json": JSON.stringify({
				name: "@pp/other",
				exports: { "./c": { browser: "./src/w.ts", node: "./src/n.ts", bun: "./src/b.ts" } },
			}),
			"packages/other/src/w.ts": "",
			"packages/other/src/n.ts": "",
			"packages/other/src/b.ts": "",
			"packages/other/src/d.ts": "",
			"packages/other/src/r.ts": "",
			"apps/web/package.json": JSON.stringify({ name: "@pp/web" }),
			"apps/web/src/main.ts": `import "@pp/other/c"\nexport const d = import("../../../packages/other/src/d")\nexport const r = require("../../../packages/other/src/r")`,
		})
		expect([...reached(repo, "apps/web/")].sort()).toEqual([
			"apps/web/src/main.ts",
			"packages/other/src/d.ts",
			"packages/other/src/n.ts",
			"packages/other/src/r.ts",
		])
	})

	test("rule 1: a Node, Bun or enclave import, or one the walk cannot follow, anywhere in the policy's reach", () => {
		const repo = fakeRepo({
			...base,
			"packages/tee-policy/src/x.ts": [
				`import "./y"`,
				`import "./z.mjs"`,
				`import { k } from "@pp/tee-signer/x"`,
				`import "@pp/other/wild"`,
				`import "@pp/other"`,
				`import "@pp/legacy"`,
				`import "./gone"`,
				`import "./asset.wasm?url"`,
				"export const x = k",
			].join("\n"),
			"packages/tee-policy/src/y.ts": `import { readFileSync } from "fs"\nimport { Database } from "bun:sqlite"\nexport { readFileSync, Database }`,
			"packages/tee-policy/src/z.mts": `import { readFileSync } from "node:fs"\nexport { readFileSync }`,
			"packages/tee-policy/src/y.test.ts": `import { test } from "bun:test"\ntest("t", () => {})`,
		})
		const unresolved = (spec: string) => `packages/tee-policy/src/x.ts imports ${spec}, which the walk cannot resolve`
		expect(policyProblems(repo).sort()).toEqual([
			unresolved("./asset.wasm?url"),
			unresolved("./gone"),
			unresolved("@pp/legacy"),
			unresolved("@pp/other"),
			unresolved("@pp/other/wild"),
			"packages/tee-policy/src/x.ts imports @pp/tee-signer/x",
			"packages/tee-policy/src/y.ts imports bun:sqlite",
			"packages/tee-policy/src/y.ts imports fs",
			"packages/tee-policy/src/z.mts imports node:fs",
			"packages/tee-signer/src/x.ts is in reach of packages/tee-policy/",
		])
	})

	test("rule 2: another manifest, the root's included, or another source, tests and scripts included, that names the enclave", () => {
		const repo = fakeRepo({
			...base,
			"package.json": JSON.stringify({
				name: "root",
				devDependencies: { x: `workspace:${ENCLAVE_NAME}`, z: "file:packages/tee-enclave", zod: "catalog:" },
			}),
			"apps/web/package.json": manifest("@pp/web", { devDependencies: { [ENCLAVE_NAME]: "workspace:*" } }),
			"packages/other/package.json": manifest("@pp/other", { dependencies: { y: "workspace:../tee-enclave" } }),
			"apps/web/src/main.ts": `import { x } from "@pp/tee-enclave/x"\nexport { x }`,
			"packages/other/src/x.ts": `export { x } from "../../tee-enclave/src/x"`,
			"packages/other/src/x.test.ts": `import { x } from "@pp/tee-enclave/x"\nexport { x }`,
			"scripts/check.ts": `import "../packages/tee-enclave/src/gone"`,
		})
		expect(enclaveConsumers(repo).sort()).toEqual([
			`apps/web/package.json devDependencies "@pp/tee-enclave": "workspace:*" names @pp/tee-enclave`,
			"apps/web/src/main.ts imports @pp/tee-enclave/x",
			`package.json devDependencies "x": "workspace:@pp/tee-enclave" names @pp/tee-enclave`,
			`package.json devDependencies "z": "file:packages/tee-enclave" names @pp/tee-enclave`,
			`packages/other/package.json dependencies "y": "workspace:../tee-enclave" names @pp/tee-enclave`,
			"packages/other/src/x.test.ts imports @pp/tee-enclave/x",
			"packages/other/src/x.ts imports ../../tee-enclave/src/x",
			"scripts/check.ts imports ../packages/tee-enclave/src/gone",
		])
	})

	test("rule 3: an enclave dependency, alias or load beyond itself and the policy, or a load the walk cannot follow", () => {
		const repo = fakeRepo({
			...base,
			"packages/tee-enclave/package.json": manifest(ENCLAVE_NAME, {
				dependencies: {
					"@pp/other": "workspace:*",
					"@pp/tee-policy": "workspace:@pp/other",
					x: "workspace:../tee-signer",
					y: "npm:@pp/other@0.1.0",
					zod: "catalog:",
				},
				optionalDependencies: { "@pp/tee-policy": "file:vendor/other" },
				devDependencies: { "@pp/tee-signer": "workspace:*" },
			}),
			"packages/tee-enclave/src/x.ts": `import { o } from "@pp/other/x"\nimport "@pp/missing"\nimport "./gone"\nimport "../../tee-signer/src/x"\nexport { o }`,
		})
		const names = (entry: string) =>
			`packages/tee-enclave/package.json dependencies ${entry} names a workspace other than itself and @pp/tee-policy`
		expect(enclaveReach(repo).sort()).toEqual([
			"packages/other/src/x.ts is in reach of packages/tee-enclave/",
			names(`"@pp/other": "workspace:*"`),
			names(`"@pp/tee-policy": "workspace:@pp/other"`),
			names(`"x": "workspace:../tee-signer"`),
			names(`"y": "npm:@pp/other@0.1.0"`),
			`packages/tee-enclave/package.json optionalDependencies "@pp/tee-policy": "file:vendor/other" names a workspace other than itself and @pp/tee-policy`,
			"packages/tee-enclave/src/x.ts imports ./gone, which the walk cannot resolve",
			"packages/tee-enclave/src/x.ts imports @pp/missing, which the walk cannot resolve",
			"packages/tee-signer/src/x.ts is in reach of packages/tee-enclave/",
		])
	})
})

describe("the live repository", () => {
	const repo = liveRepo()

	test("the walk sees both packages", () => {
		expect(reached(repo, POLICY).size).toBeGreaterThan(4)
		expect([...reached(repo, ENCLAVE)].some((f) => f.startsWith(ENCLAVE))).toBe(true)
	})

	test("@pp/tee-policy loads no Node or Bun module, no enclave runtime and no signer", () => {
		expect(policyProblems(repo)).toEqual([])
	})

	test("no other manifest or source depends on or loads @pp/tee-enclave", () => {
		expect(enclaveConsumers(repo)).toEqual([])
	})

	test("@pp/tee-enclave declares and loads no workspace but itself and @pp/tee-policy", () => {
		expect(enclaveReach(repo)).toEqual([])
	})
})
