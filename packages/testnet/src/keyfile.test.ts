import { closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { generatePrivateKey } from "viem/accounts"
import { describe, expect, it } from "vitest"
import {
	appendKeyLines,
	assertKeyDir,
	generateKey,
	isKeyValue,
	KEY_NAMES,
	keyFilePath,
	loadKeys,
	openKeyFile,
	parseKeyLines,
} from "./keyfile"
import { RUN_KEYS } from "./keys"
import { scratchHome, writeKeyFile } from "./test-support"

const UID = process.getuid?.() ?? -1
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const R = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n
const GUARDIAN = [{ name: "GUARDIAN_KEY", kind: "l1" }] as const
const refusal = (f: () => unknown): string => {
	try {
		f()
	} catch (e) {
		expect(e).toMatchObject({ name: "GuardError", guard: "keys" })
		return (e as Error).message
	}
	throw new Error("expected a refusal")
}

describe("the key file loader", () => {
	it("reads only the names asked for, and refuses a missing name, a duplicate or a malformed line without echoing a value", () => {
		const guardian = generatePrivateKey()
		const other = generatePrivateKey()
		const path = writeKeyFile(scratchHome(), [`GUARDIAN_KEY=${guardian}`, "", `CANARY_OWNER_KEY=${other}`])
		expect(loadKeys(GUARDIAN, path, UID)).toEqual({ GUARDIAN_KEY: guardian })
		expect(refusal(() => loadKeys([{ name: "CANARY_SENDER_KEY", kind: "l1" }], path, UID))).toMatch(/no CANARY_SENDER_KEY/)
		const twice = writeKeyFile(scratchHome(), [`GUARDIAN_KEY=${guardian}`, `GUARDIAN_KEY=${other}`])
		expect(refusal(() => loadKeys(GUARDIAN, twice, UID))).toMatch(/GUARDIAN_KEY twice/)
		const garbled = writeKeyFile(scratchHome(), [`GUARDIAN_KEY=${guardian}`, `${other}`])
		const message = refusal(() => loadKeys(GUARDIAN, garbled, UID))
		expect(message).toMatch(/line 2 is not NAME=value/)
		for (const v of [guardian, other]) expect(message).not.toContain(v.slice(2))
	})

	it("neither reads nor refuses a name this tree does not hold, such as an earlier tree's intake secret", () => {
		const keys = KEY_NAMES.map((k) => [k.name, k.kind === "l1" ? generatePrivateKey() : generateKey("l2")] as const)
		const leftover = `0x${"5eed".repeat(16)}`
		const path = writeKeyFile(scratchHome(), [...keys.map(([n, v]) => `${n}=${v}`), `BOT_INTAKE_SECRET=${leftover}`])
		const read = loadKeys(KEY_NAMES, path, UID)
		expect(read).toEqual(Object.fromEntries(keys))
		expect(JSON.stringify(read)).not.toContain(leftover.slice(2))
	})

	it("refuses a value outside its kind's range, naming only the variable", () => {
		const outOfRange = "0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff5e7"
		const path = writeKeyFile(scratchHome(), [`GUARDIAN_KEY=${outOfRange}`, "BOT_POSTER_SECRET=SENTINEL-NOT-A-KEY"])
		const message = refusal(() => loadKeys(GUARDIAN, path, UID))
		expect(message).toMatch(/GUARDIAN_KEY .* not a valid L1 private key/)
		expect(message).not.toContain("ffff")
		const poster = refusal(() => loadKeys([{ name: "BOT_POSTER_SECRET", kind: "l2" }], path, UID))
		expect(poster).toMatch(/BOT_POSTER_SECRET .* not a valid L2 field element/)
		expect(poster).not.toContain("SENTINEL")
		expect([isKeyValue("l1", `0x${"0".repeat(64)}`), isKeyValue("l2", `0x${"0".repeat(64)}`), isKeyValue("l2", outOfRange)]).toEqual([
			false,
			true,
			false,
		])
	})

	it("takes a key only as a 32-byte 0x word, from 1 below secp256k1's order and from 0 below BN254's field", () => {
		const word = (x: bigint) => `0x${x.toString(16).padStart(64, "0")}`
		expect([isKeyValue("l1", word(1n)), isKeyValue("l1", word(N)), isKeyValue("l2", word(R))]).toEqual([true, false, false])
		expect([isKeyValue("l1", "0x01"), isKeyValue("l1", `0x${"g".repeat(64)}`)]).toEqual([false, false])
	})

	it("refuses a looser directory or file, a link, a second hard link, another owner, and an absent file", () => {
		const key = generatePrivateKey()
		expect(
			refusal(() => loadKeys(GUARDIAN, writeKeyFile(scratchHome(), [`GUARDIAN_KEY=${key}`], { dir: 0o755, file: 0o600 }), UID)),
		).toMatch(/mode 755; the directory must be 0700/)
		expect(
			refusal(() => loadKeys(GUARDIAN, writeKeyFile(scratchHome(), [`GUARDIAN_KEY=${key}`], { dir: 0o700, file: 0o640 }), UID)),
		).toMatch(/mode 640; the file must be 0600/)
		const target = writeKeyFile(scratchHome(), [`GUARDIAN_KEY=${key}`])
		const linked = join(dirname(writeKeyFile(scratchHome(), [])), "linked.env")
		symlinkSync(target, linked)
		expect(refusal(() => loadKeys(GUARDIAN, linked, UID))).toMatch(/cannot be opened \(ELOOP\)/)
		const hard = join(dirname(writeKeyFile(scratchHome(), [])), "hard.env")
		linkSync(target, hard)
		expect(refusal(() => loadKeys(GUARDIAN, hard, UID))).toMatch(/2 hard links/)
		expect(refusal(() => loadKeys(GUARDIAN, target, UID + 1))).toMatch(/belongs to uid/)
		expect(refusal(() => loadKeys(GUARDIAN, keyFilePath(scratchHome()), UID))).toMatch(/cannot be read \(ENOENT\); run `keys`/)
	})

	it("refuses a key directory that is a file and a key file that is a directory", () => {
		const home = scratchHome()
		const notDir = join(home, "plain")
		writeFileSync(notDir, "", { mode: 0o600 })
		expect(refusal(() => assertKeyDir(notDir, UID))).toBe(`keys: ${notDir} is not a directory`)
		const dir = dirname(writeKeyFile(home, []))
		const notFile = join(dir, "inner")
		mkdirSync(notFile, { mode: 0o700 })
		expect(refusal(() => openKeyFile(notFile, 0, UID))).toBe(`keys: ${notFile} is not a file`)
	})

	it("takes NAME=value lines only, a one-letter name included, and keeps values only for the names asked for", () => {
		const parse = (text: string) => parseKeyLines(text, "f", new Set(["A"]))
		expect([...parse("A=1\nB=2\n").values]).toEqual([["A", "1"]])
		for (const line of ["GUARDIAN_KEY", "lower_KEY=1", "GUARDIAN-KEY=1"])
			expect(refusal(() => parse(`A=1\n${line}\n`))).toBe("keys: f line 2 is not NAME=value")
	})

	it.skipIf(!existsSync("/proc/self/fd"))("closes the key file's descriptor after a read and after a refusal", () => {
		const path = writeKeyFile(scratchHome(), [`GUARDIAN_KEY=${generatePrivateKey()}`])
		const loose = writeKeyFile(scratchHome(), [`GUARDIAN_KEY=${generatePrivateKey()}`], { dir: 0o700, file: 0o640 })
		const open = () => readdirSync("/proc/self/fd").length
		const before = open()
		for (let i = 0; i < 50; i++) {
			loadKeys(GUARDIAN, path, UID)
			refusal(() => loadKeys(GUARDIAN, loose, UID))
		}
		expect(open() - before).toBeLessThan(10)
	})
})

describe("appendKeyLines", () => {
	const appended = (after: string, lines: string[]): string => {
		const path = join(scratchHome(), "f.env")
		writeFileSync(path, after)
		const fd = openSync(path, "a")
		try {
			appendKeyLines(fd, after, lines)
		} finally {
			closeSync(fd)
		}
		return readFileSync(path, "utf8")
	}

	it("writes nothing for no lines, and starts a new line only after a last line without one", () => {
		expect(appended("A=1\n", [])).toBe("A=1\n")
		expect(appended("", ["B=2"])).toBe("B=2\n")
		expect(appended("A", ["B=2", "C=3"])).toBe("A\nB=2\nC=3\n")
	})
})

describe("generateKey", () => {
	it("draws from the given CSPRNG bytes: an L2 secret reduces 64 bytes into the field, an L1 key redraws out of range", () => {
		const r = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n
		const l2 = generateKey("l2", (n) => new Uint8Array(n).fill(0xff))
		expect(BigInt(l2)).toBe(((1n << 512n) - 1n) % r)
		const draws = [new Uint8Array(32), new Uint8Array(32).fill(0xff), new Uint8Array(32).fill(0x11)]
		expect(generateKey("l1", () => draws.shift() as Uint8Array)).toBe(`0x${"11".repeat(32)}`)
		expect(draws).toHaveLength(0)
		expect([isKeyValue("l1", generateKey("l1")), isKeyValue("l2", generateKey("l2"))]).toEqual([true, true])
	})

	it("keeps an L1 draw of 1, and redraws one equal to secp256k1's order", () => {
		const bytes = (x: bigint) => Buffer.from(x.toString(16).padStart(64, "0"), "hex")
		const draws = [bytes(1n), bytes(N), new Uint8Array(32).fill(0x22)]
		const next = () => draws.shift() as Uint8Array
		expect([generateKey("l1", next), generateKey("l1", next)]).toEqual([`0x${"0".repeat(63)}1`, `0x${"22".repeat(32)}`])
	})
})

describe("the key names", () => {
	it("testnet.env.example lists every name, with no value", () => {
		const text = readFileSync(fileURLToPath(new URL("../testnet.env.example", import.meta.url)), "utf8")
		const assignments = text.split("\n").filter((l) => l.length > 0 && !l.startsWith("#"))
		expect(assignments).toEqual(KEY_NAMES.map((k) => `${k.name}=`))
	})

	it("no command holds the guardian key together with another key", () => {
		const guardians = Object.entries(RUN_KEYS).filter(([, specs]) => specs.some((s) => s.name === "GUARDIAN_KEY"))
		expect(guardians.map(([run]) => run)).toEqual(["open", "pause"])
		for (const [run, specs] of Object.entries(RUN_KEYS))
			if (specs.some((s) => s.name === "GUARDIAN_KEY"))
				expect(
					specs.map((s) => s.name),
					run,
				).toEqual(["GUARDIAN_KEY"])
	})
})
