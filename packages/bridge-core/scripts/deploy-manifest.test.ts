import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { deriveHubTokenInstance } from "../src/hub-token"
import type { ManifestV2 } from "../src/manifest-v2"
import { predictPortal } from "../src/portal-address"
import { openDeployJournal, readCandidate, readDeployJournal, writeCandidateAtomically } from "./deploy-manifest"

let dir: string
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "deploy-manifest-"))
})
afterEach(() => {
	rmSync(dir, { recursive: true, force: true })
})

const FACTORY = "0x3333333333333333333333333333333333333333"
const IMPL = "0x1111111111111111111111111111111111111111"
const ERC20 = "0x00000000000000000000000000000000000e2c20"
const HUB = "0x1234000000000000000000000000000000000000000000000000000000000abc"
const ASP_REGISTRY = `0x${"0".repeat(61)}ab1`
const TOKEN_CLASS_ID = "0x05ef48038211e1fb600d4bc48520f959c085bb735da43a8d3b2d1eda2a09891a"
const NAME_WORD = "0x005465737420546f6b656e000000000000000000000000000000000000000000"
const SYMBOL_WORD = "0x0054535400000000000000000000000000000000000000000000000000000000"
const TX = `0x${"ab".repeat(32)}`

/** A network with no bridge — a legal manifest, and the smallest thing the writer must accept. */
const placeholder: ManifestV2 = {
	schema: 2,
	network: "placeholder",
	l1ChainId: 1,
	walletChainId: 1,
	bridge: null,
	privateClaimMode: "salt-v2",
}

async function withBridge(): Promise<ManifestV2> {
	const l2Token = await deriveHubTokenInstance(
		AztecAddress.fromStringUnsafe(HUB),
		ERC20,
		{ nameWord: NAME_WORD, symbolWord: SYMBOL_WORD, decimals: 18 },
		TOKEN_CLASS_ID,
		AztecAddress.fromStringUnsafe(ASP_REGISTRY),
	)
	return {
		...placeholder,
		network: "sandbox",
		l1ChainId: 31337,
		walletChainId: 31337,
		bridge: {
			l1: {
				registry: "0x0000000000000000000000000000000000000001",
				factory: FACTORY,
				implementation: IMPL,
				guardian: "0x0000000000000000000000000000000000000002",
			},
			l2: {
				hub: {
					address: HUB,
					salt: `0x${"0".repeat(24)}${FACTORY.slice(2)}`,
					constructorArtifact: "constructor",
					constructorArgs: [
						TOKEN_CLASS_ID,
						FACTORY,
						ASP_REGISTRY,
						"0x0000000000000000000000000000000000000000",
						"0x0000000000000000000000000000000000000000000000000000000000000000",
					],
				},
				aspRegistry: ASP_REGISTRY,
				tee: null,
				tokenClassId: TOKEN_CLASS_ID,
				tokenArtifactSha256: "a".repeat(64),
			},
			tokens: [
				{
					erc20: ERC20,
					portal: predictPortal(FACTORY, IMPL, ERC20),
					l2Token: l2Token.address.toString(),
					nameWord: NAME_WORD,
					symbolWord: SYMBOL_WORD,
					decimals: 18,
					displayName: "Test Token",
					displaySymbol: "TST",
					source: "permissionless-mint",
					sourceContract: "TestUsdc",
					maxWholePerTx: 1000,
				},
			],
		},
	}
}

describe("writeCandidateAtomically", () => {
	it("round-trips a bridge manifest and leaves no temp file", async () => {
		const manifest = await withBridge()
		const target = join(dir, "sandbox-bridge.candidate.json")
		writeCandidateAtomically(target, manifest)

		expect(JSON.parse(readFileSync(target, "utf8"))).toEqual(manifest)
		expect(readCandidate(target)).toEqual(manifest)
		expect(readCandidate(join(dir, "absent.json"))).toBeUndefined()
		expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toHaveLength(0)
	})

	it("accepts a placeholder network and overwrites an existing candidate atomically", () => {
		const target = join(dir, "c.json")
		writeCandidateAtomically(target, placeholder)
		writeCandidateAtomically(target, { ...placeholder, network: "placeholder-2" })
		expect(readCandidate(target)?.network).toBe("placeholder-2")
	})

	it("refuses an invalid manifest before anything reaches disk", async () => {
		const manifest = await withBridge()
		const target = join(dir, "bad.json")
		const bridge = manifest.bridge
		if (!bridge) throw new Error("fixture must carry a bridge")

		expect(() =>
			writeCandidateAtomically(target, {
				...manifest,
				bridge: { ...bridge, tokens: [{ ...bridge.tokens[0], portal: "0x00000000000000000000000000000000000000ee" }] },
			}),
		).toThrow(/portal is not the factory's CREATE2/)
		// Validation runs before the temp file is created, so a refused write leaves the directory clean.
		expect(readdirSync(dir)).toEqual([])
	})
})

describe("deploy journal", () => {
	it("appends steps, reads them back in order, and resumes per-token work by key", () => {
		const path = join(dir, "journal", "deploy.jsonl")
		const journal = openDeployJournal(path)
		expect(journal.steps).toEqual([])

		journal.append({ kind: "classes-published", tokenClassId: TOKEN_CLASS_ID, hubClassId: `0x${"cc".repeat(32)}` })
		journal.append({ kind: "factory-predicted", factory: FACTORY, implementation: IMPL })
		journal.append({ kind: "factory-deployed", factory: FACTORY, implementation: IMPL, txHash: TX })
		journal.append({ kind: "token-precreated", erc20: ERC20, portal: predictPortal(FACTORY, IMPL, ERC20), txHash: TX })

		expect(journal.steps.map((s) => s.kind)).toEqual(["classes-published", "factory-predicted", "factory-deployed", "token-precreated"])
		expect(journal.has("hub-deployed")).toBe(false)
		expect(journal.has("token-precreated", ERC20.toUpperCase().replace("0X", "0x"))).toBe(true)
		expect(journal.has("token-precreated", "0x0000000000000000000000000000000000000009")).toBe(false)

		// A fresh reader sees exactly the same history — the journal, not memory, is the resume authority.
		const resumed = openDeployJournal(path)
		expect(resumed.steps).toEqual(journal.steps)
		expect(resumed.has("factory-deployed")).toBe(true)
	})

	it("stamps the live network once and refuses a resume against another one", () => {
		const path = join(dir, "identity.jsonl")
		const identity = {
			l1ChainId: 11155111,
			rollupVersion: 4,
			deployer: "0x7777777777777777777777777777777777777777",
			registry: "0x0000000000000000000000000000000000000001",
		}
		const journal = openDeployJournal(path, identity)
		expect(journal.steps).toEqual([{ kind: "identity", ...identity }])
		journal.append({ kind: "factory-predicted", factory: FACTORY, implementation: IMPL })

		// The same network re-opens the journal and resumes; a second stamp is never written.
		const resumed = openDeployJournal(path, identity)
		expect(resumed.steps.filter((s) => s.kind === "identity")).toHaveLength(1)
		expect(resumed.has("factory-predicted")).toBe(true)

		// A moved rollup means the recorded factory and hub belong to a chain that no longer exists.
		expect(() => openDeployJournal(path, { ...identity, rollupVersion: 5 })).toThrow(/rollupVersion is 4, the live network says 5/)
		expect(() => openDeployJournal(path, { ...identity, deployer: IMPL })).toThrow(/deployer is/)
	})

	it("refuses a journal that predates identity stamping", () => {
		const path = join(dir, "unstamped.jsonl")
		openDeployJournal(path).append({ kind: "factory-predicted", factory: FACTORY, implementation: IMPL })
		expect(() =>
			openDeployJournal(path, {
				l1ChainId: 31337,
				rollupVersion: 1,
				deployer: FACTORY,
				registry: IMPL,
			}),
		).toThrow(/predates identity stamping/)
	})

	it("refuses to append a step the reader would refuse, and leaves the file as it was", () => {
		const path = join(dir, "strict.jsonl")
		const journal = openDeployJournal(path)
		journal.append({ kind: "factory-predicted", factory: FACTORY, implementation: IMPL })
		const before = readFileSync(path, "utf8")
		const wider = { kind: "classes-published", tokenClassId: TOKEN_CLASS_ID, hubClassId: TOKEN_CLASS_ID, extra: TOKEN_CLASS_ID }
		expect(() => journal.append(wider as never)).toThrow(/classes-published is not a valid step/)
		expect([readFileSync(path, "utf8"), journal.steps.length]).toEqual([before, 1])
	})

	it("rejects a journal line that is not a valid step", () => {
		const path = join(dir, "garbage.jsonl")
		writeFileSync(path, `${JSON.stringify({ ts: "now", step: { kind: "factory-deployed", factory: FACTORY } })}\n`)
		expect(() => readDeployJournal(path)).toThrow(/entry 1 is not a valid step/)

		writeFileSync(path, "{not json\n")
		expect(() => readDeployJournal(path)).toThrow(/entry 1 is not JSON/)

		writeFileSync(path, `${JSON.stringify({ ts: "now", step: { kind: "who-knows" } })}\n`)
		expect(() => readDeployJournal(path)).toThrow(/entry 1 is not a valid step/)
	})
})
