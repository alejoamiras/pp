#!/usr/bin/env bun
/**
 * Rewrites, or with --check compares, the values of the testnet fixtures that this tree's classes
 * decide: `expected.tokenClassId`, `bridge.hub` and `bridge.token`. Every other value in them is made
 * up and stays as it is. Rerun it when the bridge's Noir artifacts change.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { basename } from "node:path"
import { fileURLToPath } from "node:url"
import { treeHub, treeTokenClassId } from "@pp/testnet/class-pins"
import { parseDeployment, requireSections } from "@pp/testnet/schema"
import { pinnedToken } from "@pp/testnet/token-pins"

export const FIXTURES = ["testnet-own.json", "testnet-pool1.json"].map((f) =>
	fileURLToPath(new URL(`../src/build/fixtures/${f}`, import.meta.url)),
)

type Hex = `0x${string}`
type Decided = { tokenClassId: Hex; hub: Hex; token: Hex }

async function decided(text: string): Promise<{ committed: Decided; tree: Decided }> {
	const d = requireSections(parseDeployment(JSON.parse(text)), ["pool", "bridge", "expected"])
	const tokenClassId = (await treeTokenClassId()) as Hex
	const hub = (await treeHub(d.bridge)).address.toString() as Hex
	const token = (await pinnedToken({ ...d, expected: { ...d.expected, tokenClassId }, bridge: { ...d.bridge, hub } })) as Hex
	return {
		committed: { tokenClassId: d.expected.tokenClassId, hub: d.bridge.hub, token: d.bridge.token },
		tree: { tokenClassId, hub, token },
	}
}

async function driftOf(text: string): Promise<string[]> {
	const { committed, tree } = await decided(text)
	return (Object.keys(tree) as (keyof Decided)[])
		.filter((k) => committed[k].toLowerCase() !== tree[k].toLowerCase())
		.map((k) => `${k} ${committed[k]}, this tree ${tree[k]}`)
}

/** Each value of the fixture at `file` that differs from this tree's, as `key committed, tree value`. */
export function fixtureDrift(file: string): Promise<string[]> {
	return driftOf(readFileSync(file, "utf8"))
}

/**
 * Writes this tree's values over the committed ones in place, so the file's layout stays as it is.
 * The new text is checked before it is written, so a refusal leaves the file as it was.
 * @throws when a value is not there exactly once as `"key": "value"`, or the new text would still drift
 *   (a duplicate key the parser reads instead).
 */
export async function rewriteFixture(file: string): Promise<void> {
	let text = readFileSync(file, "utf8")
	const { committed, tree } = await decided(text)
	for (const k of Object.keys(tree) as (keyof Decided)[]) {
		const from = `"${k}": "${committed[k]}"`
		if (text.split(from).length !== 2) throw new Error(`${basename(file)}: ${from} is not there exactly once`)
		text = text.replace(from, `"${k}": "${tree[k]}"`)
	}
	const left = await driftOf(text)
	if (left.length) throw new Error(`${basename(file)}: the rewrite would still drift (${left.join("; ")}); fix it by hand`)
	writeFileSync(file, text)
}

async function main(check: boolean): Promise<void> {
	const drifted: string[] = []
	for (const file of FIXTURES) {
		const drift = await fixtureDrift(file)
		if (drift.length === 0) continue
		if (check) drifted.push(`${basename(file)}: ${drift.join("; ")}`)
		else await rewriteFixture(file)
	}
	if (drifted.length) {
		console.error(`${drifted.join("\n")}\nrun \`bun apps/web/scripts/testnet-fixtures.ts\` to rewrite them`)
		process.exit(1)
	}
	console.log(check ? "fixtures hold" : "fixtures written")
}

if (import.meta.main) {
	const args = process.argv.slice(2)
	if (args.some((a) => a !== "--check")) {
		console.error(`testnet-fixtures: unknown argument ${args.find((a) => a !== "--check")}; it takes only --check`)
		process.exit(2)
	}
	await main(args.includes("--check"))
}
