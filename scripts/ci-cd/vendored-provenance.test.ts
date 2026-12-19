import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

/**
 * Third-party Solidity says where it came from. A file under `src/tee/nitro/`, or any L1 file whose header says
 * `Copied from`, opens with its SPDX line and `Copied from <name> (<repo URL>) commit <sha>,`, states that licence
 * again, says `unmodified` or `Changed:`, and points only at LICENSE files that exist. Root `NOTICE` has a paragraph
 * for the repository it was copied from, naming that commit, and one for every other GitHub repository the file cites
 * as an upstream.
 */
const ROOT = join(import.meta.dir, "..", "..")
const EVM = "contracts/bridge/evm"
const VENDORED_DIR = `${EVM}/src/tee/nitro/`

const COPIED = /Copied from \S+ \((?:https:\/\/)?github\.com\/([\w-]+\/[\w.-]+)\) commit ([0-9a-f]{7,40}),/
const CITED = /github\.com\/([\w-]+)\/([\w.-]+)/g

/** The file's leading `//` comment block, one space between lines. */
function headerOf(source: string): string {
	const lines = source.split("\n")
	const end = lines.findIndex((l) => !l.startsWith("//"))
	return lines
		.slice(0, end === -1 ? lines.length : end)
		.map((l) => l.replace(/^\/\/\s?/, ""))
		.join(" ")
}

const paragraphsOf = (notice: string) => notice.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " "))

/** Every GitHub repository `source` names, as `owner/name`. */
const citedRepos = (source: string) => new Set([...source.matchAll(CITED)].map(([, owner, name]) => `${owner}/${name.replace(/\.+$/, "")}`))

/** What the provenance rule finds wrong with one file; empty when it holds. */
export function provenanceProblems(source: string, notice: string, exists: (path: string) => boolean): string[] {
	const header = headerOf(source)
	const spdx = /^SPDX-License-Identifier: (\S+)/.exec(header)?.[1]
	const copied = COPIED.exec(header)
	if (spdx === undefined || copied === null) return ["no SPDX line followed by `Copied from <name> (<repo>) commit <sha>,`"]
	const [, repo, commit] = copied
	const statement = header.slice(copied.index)
	const notices = paragraphsOf(notice)
	const entryFor = (r: string) => notices.find((p) => p.includes(`github.com/${r}`))
	const problems: string[] = []
	if (!statement.includes(spdx)) problems.push(`the header never states its licence, ${spdx}`)
	if (!/\bunmodified\b|Changed: /.test(statement)) problems.push("the header says neither `unmodified` nor `Changed:`")
	if (!entryFor(repo)?.includes(commit)) problems.push(`NOTICE has no ${repo} entry naming commit ${commit}`)
	for (const cited of citedRepos(source)) if (!entryFor(cited)) problems.push(`NOTICE has no entry for ${cited}`)
	for (const [, license] of statement.matchAll(/see (\S+\/LICENSE)\b/g)) if (!exists(license)) problems.push(`${license} does not exist`)
	return problems
}

describe("provenanceProblems", () => {
	const notice = "x\n\nfrom Up (https://github.com/acme/up), commit abc1234, MIT.\n\nfrom https://github.com/acme/older, MIT."
	const file = (header: string, body = "") => `// SPDX-License-Identifier: MIT\n${header}\npragma solidity ^0.8.0;\n${body}`
	const good = "// Copied from Up (https://github.com/acme/up) commit abc1234, a.sol, unmodified. MIT; see x/LICENSE."
	const exists = (p: string) => p === "x/LICENSE"

	test("accepts a header that names its source, licence, changes and NOTICE entry", () => {
		expect(provenanceProblems(file(good, "// adapted from https://github.com/acme/older/blob/1/a.sol"), notice, exists)).toEqual([])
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
	})
})

test("every vendored L1 file states its provenance and NOTICE covers it", () => {
	const files = Bun.spawnSync(
		["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", `${EVM}/src`, `${EVM}/test`],
		{
			cwd: ROOT,
		},
	)
		.stdout.toString()
		.split("\0")
		.filter((f) => f.endsWith(".sol"))
	const notice = readFileSync(join(ROOT, "NOTICE"), "utf8")
	const exists = (p: string) => existsSync(join(ROOT, p))
	const vendored = files.filter(
		(f) => f.startsWith(VENDORED_DIR) || headerOf(readFileSync(join(ROOT, f), "utf8")).includes("Copied from"),
	)
	expect(vendored.filter((f) => f.startsWith(VENDORED_DIR)).length).toBeGreaterThan(10)
	const problems = vendored.flatMap((f) =>
		provenanceProblems(readFileSync(join(ROOT, f), "utf8"), notice, exists).map((p) => `${f}: ${p}`),
	)
	expect(problems).toEqual([])
})
