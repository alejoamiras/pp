import { chmodSync, lstatSync, mkdirSync, readFileSync, symlinkSync } from "node:fs"
import { dirname, join } from "node:path"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { checkStandaloneConfig } from "@pp/asp-bot/standalone"
import { LOCAL_ASP, LOCAL_ASP_KEY } from "@pp/bridge-core/sandbox"
import { type Address, type Hex, keccak256, stringToHex } from "viem"
import { privateKeyToAddress } from "viem/accounts"
import { describe, expect, it } from "vitest"
import { assertBotGeneration, standaloneBotRun } from "./bot-run"
import { assertDeployable, type Mode, readListKey } from "./guards"
import { createListKey, generateKey, listKeyPath } from "./keyfile"
import { redact } from "./redact"
import { parseDeployment } from "./schema"
import type { Full } from "./tee-targets"
import { scratchHome, treeGeneration } from "./test-support"

const LIVE: Mode = { kind: "live" }
const FORK: Mode = { kind: "rehearse-fork", url: "http://127.0.0.1:1" }
const REHEARSE: Mode = { kind: "rehearse", manifest: "/m.json" }
const UID = process.getuid?.() ?? -1
const WORD = keccak256(stringToHex("pp.testnet.list-key.test"))

const holder = (aspSigner?: string, generation = 8) => ({
	target: "own",
	generation,
	bridge: { registryArgs: { admin: WORD, poster: WORD, ...(aspSigner && { aspSigner, aspWindowSec: 900 }) } },
})
const refusal = (f: () => unknown): Error => {
	try {
		f()
	} catch (e) {
		return e as Error
	}
	throw new Error("expected a refusal")
}
const keyIn = (path: string): Hex => readFileSync(path, "utf8").trim().split("=")[1] as Hex

describe("gen-list-key's file", () => {
	it("is written once, 0600 in a 0700 directory, and yields only the address of the key it holds", () => {
		const path = listKeyPath("own-g8", scratchHome())
		const address = createListKey(path, UID)
		expect(readFileSync(path, "utf8")).toMatch(/^ASP_SIGNER_KEY=0x[0-9a-f]{64}\n$/)
		expect(privateKeyToAddress(keyIn(path))).toBe(address)
		expect(lstatSync(path).mode & 0o777).toBe(0o600)
		expect(lstatSync(dirname(path)).mode & 0o777).toBe(0o700)
		const before = readFileSync(path, "utf8")
		expect(refusal(() => createListKey(path, UID))).toMatchObject({ name: "GuardError", guard: "keys" })
		expect(readFileSync(path, "utf8")).toBe(before)
	})

	it("refuses a path that is a link, and a directory open to others, before writing", () => {
		const home = scratchHome()
		const path = listKeyPath("own-g8", home)
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
		symlinkSync(join(home, "elsewhere"), path)
		expect(refusal(() => createListKey(path, UID))).toMatchObject({ guard: "keys" })
		expect(() => lstatSync(join(home, "elsewhere"))).toThrow()
		// A key directory that is a link, even to a private one, is refused.
		const target = join(scratchHome(), "private")
		mkdirSync(target, { mode: 0o700 })
		const viaLink = listKeyPath("own-g8", scratchHome())
		mkdirSync(dirname(dirname(viaLink)), { recursive: true })
		symlinkSync(target, dirname(viaLink))
		expect(refusal(() => createListKey(viaLink, UID)).message).toMatch(/is not a directory/)
		const open = listKeyPath("own-g9", scratchHome())
		mkdirSync(dirname(open), { recursive: true })
		chmodSync(dirname(open), 0o755)
		expect(refusal(() => createListKey(open, UID)).message).toMatch(/mode 755/)
		expect(() => lstatSync(open)).toThrow()
	})

	it("is named by a generation, never by a path", () => {
		expect(listKeyPath("own-g8", "/h")).toBe("/h/.config/pp/testnet-list-own-g8.key")
		expect(listKeyPath("pool1", "/h")).toBe("/h/.config/pp/testnet-list-pool1.key")
		for (const bad of ["../own-g8", "own/g8", "own-g8.key", "Own-g8", ""])
			expect(refusal(() => listKeyPath(bad, "/h"))).toMatchObject({ guard: "argv" })
	})
})

describe("the bot's list key", () => {
	it("is not read when the registry pins no ASP key", () => {
		const nowhere = { env: {}, home: join(scratchHome(), "absent") }
		expect(readListKey(holder(), LIVE, nowhere)).toBeUndefined()
		expect(readListKey(holder(), REHEARSE, nowhere)).toBeUndefined()
	})

	it("is the generation's own file live and a scratch one on a fork, held to the registry's aspSigner, and scrubbed", () => {
		const home = scratchHome()
		const address = createListKey(listKeyPath("own-g8", home), UID)
		const key = keyIn(listKeyPath("own-g8", home))
		expect(readListKey(holder(address), LIVE, { env: {}, home })).toBe(key)
		expect(redact(`at ${key} ${key.slice(2).toUpperCase()}`)).toBe("at [redacted] [redacted]")
		const other = refusal(() => readListKey(holder(privateKeyToAddress(generateKey("l1"))), LIVE, { env: {}, home }))
		expect(other).toMatchObject({ name: "GuardError", guard: "account" })
		expect(other.message).toMatch(/bridge\.registryArgs\.aspSigner/)
		expect(other.message).not.toContain(key.slice(2))
		// Generation 9's bot never takes generation 8's key.
		expect(refusal(() => readListKey(holder(address, 9), LIVE, { env: {}, home }))).toMatchObject({
			guard: "keys",
			message: expect.stringMatching(/run `gen-list-key own-g9`/),
		})
		const fork = { env: { PP_TESTNET_SCRATCH_HOME: home } }
		expect(readListKey(holder(address), FORK, { ...fork, accountHome: scratchHome() })).toBe(key)
		expect(refusal(() => readListKey(holder(address), FORK, { ...fork, accountHome: home })).message).toMatch(/scratch key file/)
		expect(refusal(() => readListKey(holder(address), FORK, { env: {} })).message).toMatch(/PP_TESTNET_SCRATCH_HOME/)
		// A list-key file that is a link is never followed, even to the generation's own key.
		const linked = scratchHome()
		mkdirSync(dirname(listKeyPath("own-g8", linked)), { recursive: true, mode: 0o700 })
		symlinkSync(listKeyPath("own-g8", home), listKeyPath("own-g8", linked))
		expect(refusal(() => readListKey(holder(address), LIVE, { env: {}, home: linked }))).toMatchObject({ guard: "keys" })
	})

	it("on the local stack is PP_REHEARSE_ASP_SIGNER_KEY, the stacks' public key included, and opens no file", () => {
		const nowhere = { home: join(scratchHome(), "absent") }
		const local = holder(LOCAL_ASP.aspSigner)
		expect(readListKey(local, REHEARSE, { ...nowhere, env: { PP_REHEARSE_ASP_SIGNER_KEY: LOCAL_ASP_KEY } })).toBe(LOCAL_ASP_KEY)
		expect(refusal(() => readListKey(local, REHEARSE, { ...nowhere, env: {} })).message).toBe(
			"keys: PP_REHEARSE_ASP_SIGNER_KEY is not set to a valid l1 key",
		)
		const stranger = generateKey("l1")
		expect(refusal(() => readListKey(local, REHEARSE, { ...nowhere, env: { PP_REHEARSE_ASP_SIGNER_KEY: stranger } }))).toMatchObject({
			guard: "account",
		})
	})
})

describe("the bot's run", () => {
	// Generation 1's classes, in today's form.
	const own = parseDeployment(JSON.parse(readFileSync(new URL("../fixtures/testnet-own.template.json", import.meta.url), "utf8"))) as Full
	const secrets = { poster: generateKey("l2") }

	it("runs for a file of this tree's classes, and refuses another generation's before any key is read", async () => {
		await expect(assertBotGeneration((await treeGeneration()) as never)).resolves.toBeUndefined()
		await expect(assertBotGeneration(own)).rejects.toMatchObject({
			guard: "generation",
			message: expect.stringMatching(/^generation: the bot posts for this tree's generation only: expected\.tokenClassId /),
		})
		expect(readFileSync(new URL("./cli/bot.ts", import.meta.url), "utf8")).toMatch(
			/await assertBotGeneration\(d\)\n\tconst keys = readKeys\(/,
		)
	})

	it("passes the ASP key, its window and the rollup version exactly when the registry pins a key, as the bot's own check takes them", () => {
		const aspKey = generateKey("l1")
		const aspSigner = privateKeyToAddress(aspKey).toLowerCase() as Address
		const registryArgs = { ...(own.bridge.registryArgs ?? holder().bridge.registryArgs), aspSigner, aspWindowSec: 900 }
		const g8 = { ...own, bridge: { ...own.bridge, registryArgs } }
		const signed = standaloneBotRun(g8, { ...secrets, aspSigner: aspKey }, 7)
		expect(signed.config.deployment).toMatchObject({ aspSigner, aspWindowSec: 900, rollupVersion: own.network.rollupVersion })
		expect(signed.secrets.aspSigner).toBe(aspKey)
		expect(() => checkStandaloneConfig(signed.config, signed.secrets)).not.toThrow()
		expect(() => standaloneBotRun(g8, secrets, 7)).toThrow(/no list key was read/)
		expect(() => standaloneBotRun(own, { ...secrets, aspSigner: aspKey }, 7)).toThrow(/a list key for a registry that pins none/)
		const unsigned = standaloneBotRun(own, secrets, 7)
		for (const k of ["aspSigner", "aspWindowSec", "rollupVersion"]) expect(unsigned.config.deployment).not.toHaveProperty(k)
		expect(unsigned.secrets).not.toHaveProperty("aspSigner")
		expect(unsigned.secrets.poster).toEqual(Fr.fromHexString(secrets.poster))
		expect(() => checkStandaloneConfig(unsigned.config, unsigned.secrets)).not.toThrow()
	})

	it("signs under the shortest ASP window `deploy` takes and refuses the one second shorter that `deploy` refuses", () => {
		const aspKey = generateKey("l1")
		const aspSigner = privateKeyToAddress(aspKey).toLowerCase() as Address
		const bot = (aspWindowSec: number) => () => {
			const registryArgs = { ...(own.bridge.registryArgs ?? holder().bridge.registryArgs), aspSigner, aspWindowSec }
			const run = standaloneBotRun({ ...own, bridge: { ...own.bridge, registryArgs } }, { ...secrets, aspSigner: aspKey }, 7)
			checkStandaloneConfig(run.config, run.secrets)
		}
		const deploy = (aspWindowSec: number) => () => assertDeployable({ network: own.network, expected: { aspSigner, aspWindowSec } })
		expect(bot(660)).toThrow("deployment.aspWindowSec 660 must exceed")
		expect(deploy(660)).toThrow("expected.aspWindowSec 660 s is too short")
		expect(bot(661)).not.toThrow()
		expect(deploy(661)).not.toThrow()
	})
})
