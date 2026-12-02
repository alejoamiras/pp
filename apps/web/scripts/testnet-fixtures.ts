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

const read = (file: string) => requireSections(parseDeployment(JSON.parse(readFileSync(file, "utf8"))), ["pool", "bridge", "expected"])

async function decided(file: string): Promise<{ committed: Decided; tree: Decided }> {
	const d = read(file)
	const tokenClassId = (await treeTokenClassId()) as Hex
	const hub = (await treeHub(d.bridge)).address.toString() as Hex
	const token = (await pinnedToken({ ...d, expected: { ...d.expected, tokenClassId }, bridge: { ...d.bridge, hub } })) as Hex
	return {
		committed: { tokenClassId: d.expected.tokenClassId, hub: d.bridge.hub, token: d.bridge.token },
		tree: { tokenClassId, hub, token },
	}
}

/** Each value of the fixture at `file` that differs from this tree's, as `key committed, tree value`. */
export async function fixtureDrift(file: string): Promise<string[]> {
	const { committed, tree } = await decided(file)
	return (Object.keys(tree) as (keyof Decided)[])
		.filter((k) => committed[k].toLowerCase() !== tree[k].toLowerCase())
		.map((k) => `${k} ${committed[k]}, this tree ${tree[k]}`)
}

/** Writes this tree's values over the committed ones in place, so the file's layout stays as it is. */
export async function rewriteFixture(file: string): Promise<void> {
	const { committed, tree } = await decided(file)
	let text = readFileSync(file, "utf8")
	for (const k of Object.keys(tree) as (keyof Decided)[]) {
		const from = `"${k}": "${committed[k]}"`
		if (text.split(from).length !== 2) throw new Error(`${basename(file)}: ${from} is not there exactly once`)
		text = text.replace(from, `"${k}": "${tree[k]}"`)
	}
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

if (import.meta.main) await main(process.argv.includes("--check"))
