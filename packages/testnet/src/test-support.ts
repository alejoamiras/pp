import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { type Hex, toHex } from "viem"
import { onTestFinished } from "vitest"
import { treeHub, treeTokenClassId } from "./class-pins"
import { forgeArtifact } from "./creation"
import { keyFilePath } from "./keyfile"
import { parseDeployment } from "./schema"
import { RUNTIME_PINS, type RuntimePin } from "./tee-pins"

/** A scratch home under `~/.cache/pp/`, removed when the test finishes; never the account's key file. */
export function scratchHome(): string {
	const parent = join(homedir(), ".cache", "pp", "testnet-tests")
	mkdirSync(parent, { recursive: true })
	const home = mkdtempSync(join(parent, "home-"))
	onTestFinished(() => rmSync(home, { recursive: true, force: true }))
	return home
}

/** The class pins of a file this tree made, for the checks that refuse another generation's; no file holds them. */
export async function treeGeneration() {
	const pins = {
		factory: `0x${"0f".repeat(20)}`,
		registry: `0x${"1e".repeat(32)}`,
		teeRegistry: `0x${"7e".repeat(20)}`,
		teeL2Recipient: `0x${"2a".repeat(32)}`,
	} as const
	return { bridge: { ...pins, hub: (await treeHub(pins)).address.toString() }, expected: { tokenClassId: await treeTokenClassId() } }
}

const DEPLOYMENTS = resolve(import.meta.dirname, "../deployments")
const jsonIn = (dir: string) =>
	readdirSync(dir)
		.filter((f) => f.endsWith(".json"))
		.sort()
		.map((f) => [f, JSON.parse(readFileSync(join(dir, f), "utf8"))] as const)

/**
 * Every committed deployment file by name, sorted: one this tree made, parsed; one an earlier tree made, as
 * `earlier/<name>`, decoded only, since this tree's schema refuses it and its raw fields still name contracts on chain.
 */
export const committedDeployments = () =>
	new Map([
		...jsonIn(DEPLOYMENTS).map(([f, d]) => [f, parseDeployment(d)] as const),
		...jsonIn(join(DEPLOYMENTS, "earlier")).map(([f, d]) => [`earlier/${f}`, d] as const),
	])

/** Writes `lines` as `home`'s key file with the given modes and returns its path. */
export function writeKeyFile(home: string, lines: readonly string[], modes = { dir: 0o700, file: 0o600 }): string {
	const path = keyFilePath(home)
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
	chmodSync(dirname(path), modes.dir)
	writeFileSync(path, `${lines.join("\n")}\n`, { mode: 0o600 })
	chmodSync(path, modes.file)
	return path
}

export type Artifact = { abi: never; bytecode: { object: Hex }; deployedBytecode: { object: Hex } }

/** The forge artifact's runtime with each immutable written in place, as a deployed contract holds it. */
export function deployedRuntime(name: "CertManager" | "NitroValidator" | "TeeRegistry", words: Record<string, Hex>): Hex {
	const pin: RuntimePin = RUNTIME_PINS[name]
	const artifact = JSON.parse(readFileSync(forgeArtifact(name), "utf8")) as Artifact
	const bytes = Buffer.from(artifact.deployedBytecode.object.slice(2), "hex")
	for (const [imm, ranges] of Object.entries(pin.immutables))
		for (const [start] of ranges) Buffer.from((words[imm] as Hex).slice(2), "hex").copy(bytes, start)
	return toHex(bytes)
}
