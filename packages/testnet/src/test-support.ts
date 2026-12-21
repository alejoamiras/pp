import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { type Hex, toHex } from "viem"
import { onTestFinished } from "vitest"
import { forgeArtifact } from "./creation"
import { keyFilePath } from "./keyfile"
import { RUNTIME_PINS, type RuntimePin } from "./tee-pins"

/** A scratch home under `~/.cache/pp/`, removed when the test finishes; never the account's key file. */
export function scratchHome(): string {
	const parent = join(homedir(), ".cache", "pp", "testnet-tests")
	mkdirSync(parent, { recursive: true })
	const home = mkdtempSync(join(parent, "home-"))
	onTestFinished(() => rmSync(home, { recursive: true, force: true }))
	return home
}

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
