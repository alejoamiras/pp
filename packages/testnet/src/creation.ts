import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { type Abi, type Hex, hexToNumber, keccak256, size, slice } from "viem"

/**
 * Creation code without solc's trailing CBOR metadata, whose length is the code's last two bytes: the
 * metadata hashes the build's paths and settings, not what the code does. Nested contracts keep theirs.
 * @throws Error when the length suffix overruns the code
 */
export function stripMetadata(code: Hex): Hex {
	const n = size(code)
	if (n < 2) throw new Error("creation code shorter than its metadata length suffix")
	const meta = hexToNumber(slice(code, n - 2))
	if (meta + 2 > n) throw new Error(`metadata length ${meta} overruns ${n} bytes of creation code`)
	return slice(code, 0, n - meta - 2)
}

export const creationCodeHash = (code: Hex): Hex => keccak256(stripMetadata(code))

/**
 * A contract's creation code at the pinned build: the hash without metadata, and the full size with it.
 * The compiled constructor reads its arguments from that size, so a creation input splits there.
 */
export type CreationPin = { hash: Hex; size: number }

/** Every contract a keyed run creates from the checkout's build. */
export const CREATED = ["PortalFactory", "CertManager", "NitroValidator", "TeeRegistry"] as const
export type Created = (typeof CREATED)[number]

/** The pin of every contract a keyed run broadcasts. */
export const CREATION_CODES = JSON.parse(readFileSync(fileURLToPath(new URL("../creation-codes.json", import.meta.url)), "utf8")) as Record<
	Created,
	CreationPin
>

export const FORGE_OUT = fileURLToPath(new URL("../../../contracts/bridge/evm/out/", import.meta.url))

/** The forge artifact for `name` under `out`; by default the one `@pp/bridge-core`'s deploy loads. */
export const forgeArtifact = (name: string, out = FORGE_OUT): string => join(out, `${name}.sol`, `${name}.json`)

/**
 * The build directory `deploy`'s check reads: a `--rehearse` run's own copy when `PP_TESTNET_FORGE_OUT`
 * names one, so a rehearsal never rewrites the shared build; every other mode reads the checkout's.
 */
export const checkedForgeOut = (mode: { kind: string }, env: NodeJS.ProcessEnv, checkout = FORGE_OUT): string =>
	(mode.kind === "rehearse" && env.PP_TESTNET_FORGE_OUT) || checkout

/** A forge artifact read once, whose creation code matched its pin: what a keyed run sends, never the file again. */
export type CheckedArtifact = Readonly<{ abi: Abi; bytecode: Hex }>

/** `name`'s artifact under `out`, read once and held to its pin; the mismatch as `name: actual, committed pin`. */
export function checkedArtifact(name: Created, out = FORGE_OUT): { artifact: CheckedArtifact } | { mismatch: string } {
	const want = CREATION_CODES[name]
	const committed = `${want.hash} (${want.size} bytes)`
	let read: { abi: Abi; bytecode: Hex }
	let actual: string
	try {
		const j = JSON.parse(readFileSync(forgeArtifact(name, out), "utf8")) as { abi: Abi; bytecode: { object: Hex } }
		read = { abi: j.abi, bytecode: j.bytecode.object }
		actual = `${creationCodeHash(read.bytecode)} (${size(read.bytecode)} bytes)`
	} catch (e) {
		return { mismatch: `${name}: unreadable (${e instanceof Error ? e.message : String(e)}), committed ${committed}` }
	}
	return actual === committed ? { artifact: Object.freeze(read) } : { mismatch: `${name}: ${actual}, committed ${committed}` }
}

const PINNED = Object.keys(CREATION_CODES) as Created[]

/**
 * Every contract in {@link CREATION_CODES}, as the deploy will load it, matches its pin's hash and size.
 * @returns the first mismatch as `name: actual, committed pin`, or undefined
 */
export function buildMismatch(out = FORGE_OUT): string | undefined {
	for (const name of PINNED) {
		const c = checkedArtifact(name, out)
		if ("mismatch" in c) return c.mismatch
	}
	return undefined
}

/**
 * `deploy`'s build: {@link checkedForgeOut}'s build held to its pins, then the checkout's, which is the one it
 * broadcasts, so a rehearsal's copy can fail the check but never stand in for it.
 * @returns the checkout's PortalFactory artifact as checked, the object `deploy` sends; else the first mismatch
 */
export function deployBuild(
	mode: { kind: string },
	env: NodeJS.ProcessEnv,
	checkout = FORGE_OUT,
): { factory: CheckedArtifact } | { mismatch: string } {
	const own = checkedForgeOut(mode, env, checkout)
	const copy = own === checkout ? undefined : buildMismatch(own)
	if (copy) return { mismatch: copy }
	let factory: CheckedArtifact | undefined
	for (const name of PINNED) {
		const c = checkedArtifact(name, checkout)
		if ("mismatch" in c) return c
		if (name === "PortalFactory") factory = c.artifact
	}
	if (!factory) throw new Error("creation-codes.json pins no PortalFactory")
	return { factory }
}

/** {@link deployBuild}'s mismatch alone, for a command that sends none of these artifacts itself. */
export const deployBuildMismatch = (mode: { kind: string }, env: NodeJS.ProcessEnv, checkout = FORGE_OUT): string | undefined => {
	const build = deployBuild(mode, env, checkout)
	return "mismatch" in build ? build.mismatch : undefined
}
