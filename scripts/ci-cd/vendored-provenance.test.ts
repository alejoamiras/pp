import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

/**
 * Third-party code says where it came from. Every file under `src/tee/`, the Oxide mocks, any other L1 file that
 * says `Copied from`, every TypeScript source of the enclave packages but the few this repository wrote, and any
 * other workspace TypeScript file that says `Copied from`, and every file of the enclave image but the ones written
 * here (`AUTHORED_ENCLAVE`: builder, measurements, package lists, README) under `enclave/` and
 * `scripts/enclave/build-enclave.sh`, opens with its SPDX line and `Copied from <name> (<repo URL>) commit <sha>,`,
 * states that licence again, says `unmodified` or `Changed:`, and points only at LICENSE files that exist. Root
 * `NOTICE` has a paragraph for the repository it was copied from, naming that commit, and one for every other GitHub
 * repository the file cites as an upstream; every repository path NOTICE names exists.
 */
const ROOT = join(import.meta.dir, "..", "..")
const EVM = "contracts/bridge/evm"
const VENDORED_DIR = `${EVM}/src/tee/`
const VENDORED_MOCKS = [`${EVM}/test/mocks/MockCertManager.sol`, `${EVM}/test/mocks/MockNitroValidator.sol`]
const VENDORED_TS = ["packages/tee-policy/src", "packages/tee-enclave/src"]
/** Sources under VENDORED_TS this repository wrote; every other file there is vendored. */
const AUTHORED_TS = [
	"packages/tee-enclave/src/attestation/user-data.test.ts",
	"packages/tee-enclave/src/child-enclave-reap.test.ts",
	"packages/tee-enclave/src/cosign-settle.test.ts",
	"packages/tee-enclave/src/cosigner.ts",
	"packages/tee-enclave/src/enclave-process.test.ts",
	"packages/tee-enclave/src/encryption.test.ts",
	"packages/tee-enclave/src/heap-collection.test.ts",
	"packages/tee-enclave/src/key-source.test.ts",
	"packages/tee-enclave/src/nsm-attestation-provider.test.ts",
	"packages/tee-enclave/src/policy-signer.ts",
	"packages/tee-enclave/src/seal-parity.test.ts",
	"packages/tee-enclave/src/sign-validity.test.ts",
	"packages/tee-enclave/src/testing/child-enclave.ts",
	"packages/tee-enclave/src/testing/mock-enclave.ts",
	"packages/tee-enclave/src/testing/sending-client.ts",
	"packages/tee-enclave/src/testing/stub-policy-worker.ts",
	"packages/tee-enclave/src/testing/stub-validity.ts",
	"packages/tee-enclave/src/validity-cosigner.test.ts",
	"packages/tee-enclave/src/worker-entry.ts",
	"packages/tee-policy/src/archive.ts",
	"packages/tee-policy/src/asp.ts",
	"packages/tee-policy/src/asp.test.ts",
	"packages/tee-policy/src/asp-calls.test.ts",
	"packages/tee-policy/src/binder.ts",
	"packages/tee-policy/src/bounds.ts",
	"packages/tee-policy/src/claims.ts",
	"packages/tee-policy/src/conservation.property.test.ts",
	"packages/tee-policy/src/conservation.test.ts",
	"packages/tee-policy/src/conservation.ts",
	"packages/tee-policy/src/exits.ts",
	"packages/tee-policy/src/link.ts",
	"packages/tee-policy/src/notes.ts",
	"packages/tee-policy/src/policy-signer.ts",
	"packages/tee-policy/src/policy-signer.test.ts",
	"packages/tee-policy/src/provenance.ts",
	"packages/tee-policy/src/ragequit.test.ts",
	"packages/tee-policy/src/refusals.ts",
	"packages/tee-policy/src/requests.ts",
	"packages/tee-policy/src/requests.test.ts",
	"packages/tee-policy/src/s1.ts",
	"packages/tee-policy/src/s1.test.ts",
	"packages/tee-policy/src/screened.ts",
	"packages/tee-policy/src/screened.test.ts",
	"packages/tee-policy/src/settle.property.test.ts",
	"packages/tee-policy/src/settle.ts",
	"packages/tee-policy/src/settle.test.ts",
	"packages/tee-policy/src/validity.ts",
	"packages/tee-policy/src/validity.property.test.ts",
	"packages/tee-policy/src/validity.test.ts",
]
const ENCLAVE = ["enclave", "scripts/enclave/build-enclave.sh"]
/** Files under ENCLAVE this repository wrote; every other file there is vendored. */
const AUTHORED_ENCLAVE = /^enclave\/(builder\/|measurements\.json$|closure\.txt$|load-trace\.txt$|README\.md$)/

const COPIED = /Copied from \S+ \((?:https:\/\/)?github\.com\/([\w-]+\/[\w.-]+)\) commit ([0-9a-f]{7,40}),/
const CITED = /github\.com\/([\w-]+)\/([\w.-]+)/g
const LICENSE_REF = /see (\S+\/LICENSE(?:\.[\w-]+)?)(?![\w-])/g
const NOTICE_PATH = /(?<![\w/-])(?:contracts|packages|enclave|scripts)\/[\w./{},-]*/g

/** The file's leading `//` or `#` comment block after any shebang, one space between lines. */
function headerOf(source: string): string {
	const lines = source.split("\n").filter((l, i) => i > 0 || !l.startsWith("#!"))
	const end = lines.findIndex((l) => !/^(\/\/|#)/.test(l))
	return lines
		.slice(0, end === -1 ? lines.length : end)
		.map((l) => l.replace(/^(\/\/|#)\s?/, ""))
		.join(" ")
}

const paragraphsOf = (notice: string) => notice.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " "))

/** A package registry a lockfile names as its source: no upstream, so no NOTICE entry. */
const REGISTRIES = new Set(["rust-lang/crates.io-index"])

/** Every GitHub repository `source` names, as `owner/name`, registries aside. */
const citedRepos = (source: string) =>
	new Set([...source.matchAll(CITED)].map(([, owner, name]) => `${owner}/${name.replace(/\.+$/, "")}`).filter((r) => !REGISTRIES.has(r)))

/** What the provenance rule finds wrong with one file; empty when it holds. */
export function provenanceProblems(source: string, notice: string, exists: (path: string) => boolean): string[] {
	const header = headerOf(source)
	// Anywhere in the block: a generated file (Cargo.lock) keeps its tool's own lines first.
	const spdx = /(?:^| )SPDX-License-Identifier: (\S+)/.exec(header)?.[1]
	const copied = COPIED.exec(header)
	if (spdx === undefined || copied === null) return ["no SPDX line followed by `Copied from <name> (<repo>) commit <sha>,`"]
	const [, repo, commit] = copied
	const statement = header.slice(copied.index)
	const notices = paragraphsOf(notice)
	const entryFor = (r: string) => notices.find((p) => citedRepos(p).has(r))
	const problems: string[] = []
	if (
		!statement
			.split(/[\s,;]+/)
			.map((t) => t.replace(/\.$/, ""))
			.includes(spdx)
	)
		problems.push(`the header never states its licence, ${spdx}`)
	if (!/\bunmodified\b|Changed: /i.test(statement)) problems.push("the header says neither `unmodified` nor `Changed:`")
	if (!entryFor(repo)?.includes(commit)) problems.push(`NOTICE has no ${repo} entry naming commit ${commit}`)
	for (const cited of citedRepos(source)) if (!entryFor(cited)) problems.push(`NOTICE has no entry for ${cited}`)
	for (const [, license] of statement.matchAll(LICENSE_REF)) if (!exists(license)) problems.push(`${license} does not exist`)
	return problems
}

/** Every repository path NOTICE names that does not exist, `{a,b}` expanded. */
export function missingNoticePaths(notice: string, exists: (path: string) => boolean): string[] {
	return [...notice.replace(/\s+/g, " ").matchAll(NOTICE_PATH)]
		.flatMap(([raw]) => {
			const path = raw.replace(/[.,]+$/, "")
			const brace = /\{([^}]*)\}/.exec(path)
			return brace ? brace[1].split(",").map((alt) => path.replace(brace[0], alt)) : [path]
		})
		.filter((path) => !exists(path))
}

describe("provenanceProblems", () => {
	const notice =
		"x\n\nfrom Up (https://github.com/acme/up-v2), commit abc1234.\n\nfrom Up (https://github.com/acme/up), commit abc1234, MIT.\n\nfrom https://github.com/acme/older, MIT."
	const file = (header: string, body = "") => `// SPDX-License-Identifier: MIT\n${header}\npragma solidity ^0.8.0;\n${body}`
	const good = "// Copied from Up (https://github.com/acme/up) commit abc1234, a.sol, unmodified. MIT; see x/LICENSE."
	const exists = (p: string) => p === "x/LICENSE"

	test("accepts a header that names its source, licence, changes and NOTICE entry", () => {
		expect(provenanceProblems(file(good, "// adapted from https://github.com/acme/older/blob/1/a.sol"), notice, exists)).toEqual([])
	})

	test("reads a `#` header after a shebang or a generated file's own lines", () => {
		const hash = (lead: string) => `${lead}# SPDX-License-Identifier: MIT\n${good.replace("//", "#")}\nset -eu\n`
		expect(provenanceProblems(hash("#!/bin/sh\n"), notice, exists)).toEqual([])
		expect(provenanceProblems(hash("# This file is automatically @generated by Cargo.\n"), notice, exists)).toEqual([])
	})

	test("accepts a repository named without its scheme", () => {
		expect(provenanceProblems(file(good.replace("https://github.com", "github.com")), notice, exists)).toEqual([])
	})

	test("names each missing piece", () => {
		expect(provenanceProblems("pragma solidity ^0.8.0;", notice, exists)).toHaveLength(1)
		expect(provenanceProblems(file(good.replace("abc1234", "def5678")), notice, exists)).toEqual([
			"NOTICE has no acme/up entry naming commit def5678",
		])
		expect(provenanceProblems(file(good.replace(" unmodified.", "").replace(" MIT;", "")), notice, exists)).toEqual([
			"the header never states its licence, MIT",
			"the header says neither `unmodified` nor `Changed:`",
		])
		expect(provenanceProblems(file(good, "// adapted from https://github.com/other/lib"), notice, () => false)).toEqual([
			"NOTICE has no entry for other/lib",
			"x/LICENSE does not exist",
		])
		expect(provenanceProblems(file(good, "// from https://github.com/acme/up-v"), notice, exists)).toEqual([
			"NOTICE has no entry for acme/up-v",
		])
		expect(provenanceProblems(file(good.replace(" MIT;", " COMMIT;")), notice, exists)).toEqual([
			"the header never states its licence, MIT",
		])
		expect(provenanceProblems(file(good.replace("x/LICENSE.", "x/LICENSE.Other.")), notice, exists)).toEqual([
			"x/LICENSE.Other does not exist",
		])
	})

	test("missingNoticePaths expands braces and drops sentence punctuation", () => {
		const text =
			"see contracts/a/LICENSE.\nand contracts/b/{One,Two}.sol, contracts/c/LICENSE.Extra, packages/d/src/, enclave/ (outside x/), scripts/e/f.sh," +
			" tee-enclave/y/, upstream/scripts/z.sh and https://github.com/o/r/blob/main/packages/w."
		const have = new Set(["contracts/a/LICENSE", "contracts/b/One.sol", "contracts/c/LICENSE.Extra"])
		expect(missingNoticePaths(text, (p) => have.has(p))).toEqual([
			"contracts/b/Two.sol",
			"packages/d/src/",
			"enclave/",
			"scripts/e/f.sh",
		])
	})
})

/** Tracked and untracked-but-not-ignored files under `paths`, so a file is checked before its first commit. */
const listed = (paths: string[]) =>
	Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...paths], { cwd: ROOT })
		.stdout.toString()
		.split("\0")
		.filter(Boolean)
const NOTICE_TEXT = readFileSync(join(ROOT, "NOTICE"), "utf8")
const exists = (p: string) => existsSync(join(ROOT, p))
const problemsOf = (files: string[]) =>
	files.flatMap((f) => provenanceProblems(readFileSync(join(ROOT, f), "utf8"), NOTICE_TEXT, exists).map((p) => `${f}: ${p}`))

test("every vendored L1 file states its provenance and NOTICE covers it", () => {
	const files = listed([`${EVM}/src`, `${EVM}/test`]).filter((f) => f.endsWith(".sol"))
	const vendored = files.filter(
		(f) => f.startsWith(VENDORED_DIR) || VENDORED_MOCKS.includes(f) || readFileSync(join(ROOT, f), "utf8").includes("Copied from"),
	)
	expect(vendored.filter((f) => f.startsWith(VENDORED_DIR)).length).toBeGreaterThan(10)
	expect(VENDORED_MOCKS.filter((f) => !files.includes(f))).toEqual([])
	expect(missingNoticePaths(NOTICE_TEXT, exists)).toEqual([])
	expect(problemsOf(vendored)).toEqual([])
})

test("every vendored TypeScript file states its provenance and NOTICE covers it", () => {
	const enclave = listed(VENDORED_TS).filter((f) => /\.(ts|tsx|mts)$/.test(f))
	expect(
		AUTHORED_TS.filter((f) => !enclave.includes(f)),
		"a listed authored file that is gone",
	).toEqual([])
	const elsewhere = listed(["packages", "apps"]).filter(
		(f) =>
			/\.(ts|tsx|mts)$/.test(f) &&
			!f.includes("node_modules/") &&
			!enclave.includes(f) &&
			readFileSync(join(ROOT, f), "utf8").includes("Copied from"),
	)
	const vendored = [...enclave.filter((f) => !AUTHORED_TS.includes(f)), ...elsewhere]
	expect(vendored.length).toBeGreaterThan(25)
	expect(problemsOf(vendored)).toEqual([])
})

test("every vendored file of the enclave image states its provenance and NOTICE covers it", () => {
	const vendored = listed(ENCLAVE).filter((f) => !AUTHORED_ENCLAVE.test(f))
	expect(vendored).toEqual(expect.arrayContaining(["enclave/Dockerfile", "enclave/start.sh", "enclave/nsm-attest/Cargo.lock"]))
	expect(problemsOf(vendored)).toEqual([])
})
