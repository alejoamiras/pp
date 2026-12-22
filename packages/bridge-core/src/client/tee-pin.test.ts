import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { CleanupStack } from "@pp/run-isolation/process"
import { DEV_ENCLAVE_ENC_POINT, DEV_ENCLAVE_KEY, LOCAL_PCR0, LocalEnclave } from "@pp/tee-signer"
import { type Address, bytesToHex, concatHex, type Hex, hexToBytes, keccak256, pad, toHex } from "viem"
import { generatePrivateKey } from "viem/accounts"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { deployWorld, haveWorld, startAnvil, type World } from "../test/tee-world"
import expectedCode from "./expected-code.json" with { type: "json" }
import {
	DEBUG_MODE_PCR0_HASH,
	DEV_ENC_POINT_HASH,
	FOLLOWED,
	immutableWants,
	LOCAL_PCR0_HASH,
	readTeePin,
	type TeePinInput,
	type TeePinReader,
	teePinInputOf,
} from "./tee-pin"
import type { StackManifest } from "../stack-manifest"

const OTHER = "0x00000000000000000000000000000000000000aa" as Address
const somePcr0 = (tag: string) => pad(toHex(tag), { size: 48 })

/** A fresh P-256 public point, as the registry stores one. */
async function freshPoint(): Promise<{ x: Hex; y: Hex }> {
	const { publicKey } = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])
	const raw = new Uint8Array(await crypto.subtle.exportKey("raw", publicKey))
	return { x: bytesToHex(raw.subarray(1, 33)), y: bytesToHex(raw.subarray(33, 65)) }
}

describe("what tee-pin pins", () => {
	it("pins every immutable expected-code.json lists, so none goes unchecked", () => {
		const wants = immutableWants(
			{
				deployment: { chainId: 1, factory: OTHER, portal: OTHER, asset: OTHER, hub: pad("0x01"), poolVault: OTHER },
				endpoints: { rollup: OTHER, inbox: OTHER, outbox: OTHER, rollupVersion: 1n },
				pin: { teeRegistry: OTHER, pcr0Hash: pad("0x02"), teeL2Recipient: pad("0x03") },
				l1Rpc: "http://127.0.0.1:1",
			},
			OTHER,
		)
		const listed = expectedCode as Record<string, { immutables: Record<string, unknown> }>
		expect(Object.keys(wants).sort()).toEqual(Object.keys(listed).sort())
		for (const [name, code] of Object.entries(listed))
			expect(Object.keys(wants[name] ?? {}).sort(), name).toEqual(Object.keys(code.immutables).sort())
		// Only the registry's two Nitro addresses and the validator's certificate manager are followed rather than compared.
		const followed = Object.entries(wants).flatMap(([c, w]) =>
			Object.entries(w)
				.filter(([, v]) => v === FOLLOWED)
				.map(([n]) => `${c}.${n}`),
		)
		expect(followed.sort()).toEqual(["NitroValidator.certManager", "TeeRegistry.TEE_CERT_MANAGER", "TeeRegistry.TEE_NITRO_VALIDATOR"])
	})

	it("marks both mocks, and no production contract, as code it takes on the local stack alone", () => {
		const marked = Object.entries(expectedCode as Record<string, { localOnly?: unknown }>)
			.filter(([, code]) => code.localOnly !== undefined)
			.map(([name, code]) => [name, code.localOnly])
		expect(marked.sort()).toEqual([
			["MockCertManager", true],
			["MockNitroValidator", true],
		])
	})

	it("takes its input from a manifest only when the manifest pins the enclave", () => {
		const bridge = { factory: OTHER, portal: OTHER, hub: pad("0x01"), token: pad("0x02"), registry: pad("0x03"), deployBlock: 1n }
		const m = {
			version: 1,
			chainId: 31337,
			l1Rpc: "http://127.0.0.1:8545",
			aztecNode: "http://127.0.0.1:8080",
			pool: {
				poolVault: OTHER,
				entrypoint: OTHER,
				aspRegistry: OTHER,
				keystore: OTHER,
				asset: OTHER,
				deployBlock: 1n,
				aspApiUrl: "http://127.0.0.1:1",
			},
			bridge: { ...bridge, decimals: 6, nameWord: pad("0x04"), symbolWord: pad("0x05") },
		} as StackManifest
		const endpoints = { rollup: OTHER, inbox: OTHER, outbox: OTHER, rollupVersion: 1n }
		expect(teePinInputOf(m, endpoints)).toBeUndefined()
		expect(teePinInputOf({ ...m, bridge: undefined }, endpoints)).toBeUndefined()
		const pin = { teeRegistry: OTHER, pcr0Hash: pad("0x06"), teeL2Recipient: pad("0x07") }
		const pinned = { ...m, bridge: { ...(m.bridge as NonNullable<StackManifest["bridge"]>), ...pin } }
		for (const key of Object.keys(pin))
			expect(teePinInputOf({ ...pinned, bridge: { ...pinned.bridge, [key]: undefined } }, endpoints), key).toBeUndefined()
		expect(teePinInputOf(pinned, endpoints)).toEqual({
			deployment: { chainId: 31337, factory: OTHER, portal: OTHER, asset: OTHER, hub: pad("0x01"), poolVault: OTHER },
			endpoints,
			pin,
			l1Rpc: "http://127.0.0.1:8545",
		})
	})

	it("holds the debug image's, the local stack's and the dev point's hashes as their sources define them", () => {
		const lib = readFileSync(
			fileURLToPath(new URL("../../../../contracts/bridge/evm/src/tee/TEERegistrationLib.sol", import.meta.url)),
			"utf8",
		)
		expect(lib).toContain(`bytes32 internal constant DEBUG_MODE_PCR0_HASH = ${DEBUG_MODE_PCR0_HASH};`)
		expect(LOCAL_PCR0_HASH).toBe(keccak256(LOCAL_PCR0))
		expect(DEV_ENC_POINT_HASH).toBe(keccak256(concatHex([DEV_ENCLAVE_ENC_POINT.x, DEV_ENCLAVE_ENC_POINT.y])))
	})
})

describe.skipIf(!haveWorld())("readTeePin against anvil", () => {
	const cleanup = new CleanupStack()
	const ELSEWHERE = "http://10.0.0.1:8545"
	let local: string
	let sepolia: string
	beforeAll(async () => {
		;[local, sepolia] = await Promise.all([startAnvil(31337, cleanup), startAnvil(11155111, cleanup)])
	}, 60_000)
	afterAll(() => cleanup.run())

	/** A read of `w` over its own loopback URL; with `as`, the same anvil stands in for a node at that URL. */
	const read = (w: World, tee: Address, change: (i: TeePinInput) => TeePinInput = (i) => i, as?: string) =>
		readTeePin(change({ ...w.input, l1Rpc: as ?? w.url }), tee, as ? () => w.pub as TeePinReader : undefined)
	const refusal = async (p: ReturnType<typeof readTeePin>) => {
		const r = await p
		return r.ok ? "ok" : r.refusal
	}

	it("returns the dev enclave's key on the local stack, which alone may run the mocks, the local PCR0 and the dev point", async () => {
		const w = await deployWorld(local, { pcr0: LOCAL_PCR0, nitro: "mock" })
		const enclave = new LocalEnclave(DEV_ENCLAVE_KEY)
		await w.register(enclave)
		expect(await read(w, enclave.address)).toMatchObject({ ok: true, encKey: DEV_ENCLAVE_ENC_POINT, local: true })
		// Chain 31337 at a URL that is not loopback is no local stack: the local PCR0 is refused first.
		expect(await refusal(read(w, enclave.address, undefined, ELSEWHERE))).toBe("PCR0_REFUSED")
		expect(await refusal(read(w, OTHER))).toBe("TEE_NOT_REGISTERED")
	}, 60_000)

	it("reads only from the URL it judges, and judges a loopback URL on another chain not local", async () => {
		const w = await deployWorld(local, { pcr0: LOCAL_PCR0, nitro: "mock" })
		const enclave = new LocalEnclave(DEV_ENCLAVE_KEY)
		await w.register(enclave)
		const asked: string[] = []
		const r = await readTeePin({ ...w.input, l1Rpc: w.url }, enclave.address, (url) => {
			asked.push(url)
			return w.pub as TeePinReader
		})
		expect(r).toMatchObject({ ok: true, local: true })
		expect(asked).toEqual([w.url])
		expect(await readTeePin({ ...w.input, l1Rpc: "" }, enclave.address)).toEqual({ ok: false, refusal: "L1_UNAVAILABLE" })
		const s = await deployWorld(sepolia, { pcr0: somePcr0("loopback"), nitro: "real" })
		const dev = new LocalEnclave(generatePrivateKey())
		await s.plant(dev.address, [dev.keys.pubKeyX, dev.keys.pubKeyY, DEV_ENCLAVE_ENC_POINT.x, DEV_ENCLAVE_ENC_POINT.y])
		expect(await refusal(read(s, dev.address))).toBe("ENC_KEY_INVALID")
	}, 60_000)

	it("refuses the mocks off the local stack, and an encryption key off the curve anywhere", async () => {
		const w = await deployWorld(local, { pcr0: somePcr0("mocks"), nitro: "mock" })
		const other = new LocalEnclave(generatePrivateKey())
		const offCurve = new LocalEnclave(generatePrivateKey())
		await w.register(other, await freshPoint())
		await w.register(offCurve, { x: pad("0x01"), y: pad("0x01") })
		expect(await refusal(read(w, other.address))).toBe("ok")
		expect(await refusal(read(w, other.address, undefined, ELSEWHERE))).toBe("CODE_MISMATCH")
		expect(await refusal(read(w, offCurve.address))).toBe("ENC_KEY_INVALID")
	}, 60_000)

	it("refuses every pin the chain does not match, and a registry that does not run TeeRegistry's code", async () => {
		const w = await deployWorld(local, { pcr0: LOCAL_PCR0, nitro: "mock" })
		const enclave = new LocalEnclave(DEV_ENCLAVE_KEY)
		await w.register(enclave)
		const d = (k: keyof TeePinInput["deployment"], v: unknown) => (i: TeePinInput) => ({
			...i,
			deployment: { ...i.deployment, [k]: v },
		})
		const e = (k: keyof TeePinInput["endpoints"], v: unknown) => (i: TeePinInput) => ({ ...i, endpoints: { ...i.endpoints, [k]: v } })
		const p = (k: keyof TeePinInput["pin"], v: unknown) => (i: TeePinInput) => ({ ...i, pin: { ...i.pin, [k]: v } })
		const another = await deployWorld(local, { pcr0: LOCAL_PCR0, nitro: "mock" })
		const cases: [string, (i: TeePinInput) => TeePinInput, string][] = [
			["chain", d("chainId", 1), "DEPLOYMENT_MISMATCH"],
			["portal", d("portal", w.input.deployment.factory), "DEPLOYMENT_MISMATCH"],
			["asset", d("asset", OTHER), "DEPLOYMENT_MISMATCH"],
			["factory", d("factory", OTHER), "DEPLOYMENT_MISMATCH"],
			["hub", d("hub", pad("0x0c0c")), "DEPLOYMENT_MISMATCH"],
			["pool", d("poolVault", OTHER), "DEPLOYMENT_MISMATCH"],
			["rollup", e("rollup", OTHER), "DEPLOYMENT_MISMATCH"],
			["inbox", e("inbox", OTHER), "DEPLOYMENT_MISMATCH"],
			["outbox", e("outbox", OTHER), "DEPLOYMENT_MISMATCH"],
			["rollup version", e("rollupVersion", 1n), "DEPLOYMENT_MISMATCH"],
			["registry", p("teeRegistry", another.input.pin.teeRegistry), "DEPLOYMENT_MISMATCH"],
			["L2 recipient", p("teeL2Recipient", pad("0x0d")), "DEPLOYMENT_MISMATCH"],
			["pcr0", p("pcr0Hash", keccak256(somePcr0("other"))), "PCR0_REFUSED"],
			["debug pcr0", p("pcr0Hash", DEBUG_MODE_PCR0_HASH), "PCR0_REFUSED"],
			["zero pcr0", p("pcr0Hash", pad("0x")), "PCR0_REFUSED"],
		]
		const got = await Promise.all(cases.map(async ([what, change]) => [what, await refusal(read(w, enclave.address, change))]))
		expect(got).toEqual(cases.map(([what, , want]) => [what, want]))
		expect(await refusal(read(w, enclave.address))).toBe("ok")
		const stub = await deployWorld(local, { pcr0: LOCAL_PCR0, nitro: "mock", registry: "stub" })
		expect(await refusal(read(stub, enclave.address))).toBe("CODE_MISMATCH")
	}, 60_000)

	it("returns a planted key over the real Nitro contracts off the local stack, and refuses there the dev point and the local PCR0", async () => {
		const w = await deployWorld(sepolia, { pcr0: somePcr0("real"), nitro: "real" })
		const tee = new LocalEnclave(generatePrivateKey())
		const point = await freshPoint()
		const { pubKeyX, pubKeyY } = tee.keys
		await w.plant(tee.address, [pubKeyX, pubKeyY, point.x, point.y])
		expect(await read(w, tee.address)).toMatchObject({ ok: true, encKey: point, local: false })
		const dev = new LocalEnclave(generatePrivateKey())
		await w.plant(dev.address, [dev.keys.pubKeyX, dev.keys.pubKeyY, DEV_ENCLAVE_ENC_POINT.x, DEV_ENCLAVE_ENC_POINT.y])
		expect(await refusal(read(w, dev.address))).toBe("ENC_KEY_INVALID")
		// Keys stored under an address they do not hash to are no registration.
		await w.plant(OTHER, [pubKeyX, pubKeyY, point.x, point.y])
		expect(await refusal(read(w, OTHER))).toBe("TEE_NOT_REGISTERED")
		const localPcr0 = await deployWorld(sepolia, { pcr0: LOCAL_PCR0, nitro: "real" })
		expect(await refusal(read(localPcr0, tee.address))).toBe("PCR0_REFUSED")
	}, 60_000)

	it("refuses a contract on the path whose one immutable differs, or whose code is another's or a mock's", async () => {
		const w = await deployWorld(sepolia, { pcr0: somePcr0("immutables"), nitro: "real" })
		const tee = new LocalEnclave(generatePrivateKey())
		const point = await freshPoint()
		await w.plant(tee.address, [tee.keys.pubKeyX, tee.keys.pubKeyY, point.x, point.y])
		const mocks = await deployWorld(local, { pcr0: LOCAL_PCR0, nitro: "mock" })
		const setCode = (at: Address, code: Hex) => w.pub.request({ method: "anvil_setCode" as never, params: [at, code] as never })
		const swapped = async (at: Address, code: Hex) => {
			const original = (await w.pub.getCode({ address: at })) as Hex
			await setCode(at, code)
			const got = await refusal(read(w, tee.address))
			await setCode(at, original)
			return got
		}
		const layout = expectedCode as unknown as Record<string, { immutables: Record<string, [number, number][]> }>
		const withWord = (code: Hex, contract: string, name: string, word: Hex) => {
			const bytes = hexToBytes(code)
			for (const [start] of layout[contract]?.immutables[name] ?? []) bytes.set(hexToBytes(word), start)
			return bytesToHex(bytes)
		}
		const at: Record<string, Address> = {
			ProcessorPortalImpl: w.implementation,
			TeeRegistry: w.input.pin.teeRegistry,
			NitroValidator: w.validator,
		}
		const want = (contract: string, name: string) =>
			contract === "TeeRegistry" && name === "PCR0_HASH"
				? "PCR0_REFUSED"
				: contract === "TeeRegistry" && name === "TEE_NITRO_VALIDATOR"
					? "CODE_MISMATCH"
					: "DEPLOYMENT_MISMATCH"
		const cases = Object.entries(at).flatMap(([contract, address]) =>
			Object.keys(layout[contract]?.immutables ?? {}).map((name) => ({ contract, name, address })),
		)
		expect(cases).toHaveLength(16)
		for (const { contract, name, address } of cases) {
			const code = (await w.pub.getCode({ address })) as Hex
			expect(await swapped(address, withWord(code, contract, name, pad("0x0bad"))), `${contract}.${name}`).toBe(want(contract, name))
		}
		for (const address of [w.implementation, w.validator, w.certs])
			expect(await swapped(address, "0x6000"), `no code of ours at ${address}`).toBe("CODE_MISMATCH")
		const mockValidator = (await mocks.pub.getCode({ address: mocks.validator })) as Hex
		const mockCerts = (await mocks.pub.getCode({ address: mocks.certs })) as Hex
		expect(await swapped(w.validator, mockValidator), "the mock validator off the local stack").toBe("CODE_MISMATCH")
		expect(await swapped(w.certs, mockCerts), "the mock certificate manager off the local stack").toBe("CODE_MISMATCH")
		expect(await refusal(read(w, tee.address))).toBe("ok")
	}, 60_000)

	/** A reader over `w` that logs each request and lets `answer` replace the answer to the request at its index. */
	const logged = (w: World, answer: (i: number, method: string) => (() => Promise<unknown>) | undefined) => {
		const log: { method: string; params?: unknown }[] = []
		const reader: TeePinReader = {
			request: ((args: { method: string; params?: unknown }) => {
				const replaced = answer(log.length, args.method)
				log.push(args)
				return replaced ? replaced() : w.pub.request(args as never)
			}) as TeePinReader["request"],
		}
		return { reader, log }
	}

	it("reads every contract and view at the one block it returns", async () => {
		const w = await deployWorld(local, { pcr0: LOCAL_PCR0, nitro: "mock" })
		const enclave = new LocalEnclave(DEV_ENCLAVE_KEY)
		await w.register(enclave)
		const { reader, log } = logged(w, () => undefined)
		const r = await readTeePin({ ...w.input, l1Rpc: w.url }, enclave.address, () => reader)
		if (!r.ok) throw new Error(r.refusal)
		expect((await w.pub.getBlock({ blockHash: r.at.hash })).number).toBe(r.at.number)
		const reads = log.filter((q) => q.method === "eth_getCode" || q.method === "eth_call")
		expect(reads.length).toBeGreaterThan(5)
		for (const q of reads) expect((q.params as unknown[])[1], q.method).toEqual({ blockHash: r.at.hash })
	}, 60_000)

	it("is L1_UNAVAILABLE at the first read that fails or answers what no node sends, never a mismatch", async () => {
		const w = await deployWorld(local, { pcr0: LOCAL_PCR0, nitro: "mock" })
		const enclave = new LocalEnclave(DEV_ENCLAVE_KEY)
		await w.register(enclave)
		const input = { ...w.input, l1Rpc: w.url }
		const run = async (answer: Parameters<typeof logged>[1]) => {
			const { reader, log } = logged(w, answer)
			return { r: await readTeePin(input, enclave.address, () => reader), methods: log.map((q) => q.method) }
		}
		const { r, methods } = await run(() => undefined)
		expect(r).toMatchObject({ ok: true })
		const malformed: Record<string, unknown[]> = {
			// A quantity with a leading zero (EIP-1474 forbids it) would otherwise read as the right chain id.
			eth_chainId: ["0xzz", "0x", null, "0x07a69"],
			eth_getBlockByNumber: [{ hash: "0x01", number: "0x1" }, { hash: pad("0x01") }, { hash: pad("0x01"), number: "0x01" }, null],
			eth_getCode: ["0xabc", "0xzz", null],
			eth_call: ["0x01", "0x", null],
		}
		expect(Object.keys(malformed).sort()).toEqual([...new Set(methods)].sort())
		for (const [at, method] of methods.entries()) {
			const failed = await run((i) => (i === at ? () => Promise.reject(new Error("down")) : undefined))
			expect(failed.r, `${method} #${at} fails`).toEqual({ ok: false, refusal: "L1_UNAVAILABLE" })
			expect(failed.methods.length, `${method} #${at} fails: no read after it`).toBe(at + 1)
			for (const answer of malformed[method] ?? []) {
				const odd = await run((i) => (i === at ? () => Promise.resolve(answer) : undefined))
				expect(odd.r, `${method} #${at} answers ${JSON.stringify(answer)}`).toEqual({ ok: false, refusal: "L1_UNAVAILABLE" })
				expect(odd.methods.length, `${method} #${at} answers ${JSON.stringify(answer)}: no read after it`).toBe(at + 1)
			}
		}
	}, 60_000)
})
