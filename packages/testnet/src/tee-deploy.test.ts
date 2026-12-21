import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { type Address, decodeDeployData, getAddress, getContractAddress, type Hex, size, toHex } from "viem"
import { describe, expect, it } from "vitest"
import { forgeArtifact } from "./creation"
import type { TestnetDeployment } from "./schema"
import { GuardError } from "./errors"
import { deployedRegistry, planTeeDeploy, TEE_CREATION_GAS } from "./tee-deploy"
import { addressWord, pcr0Hash, RUNTIME_PINS, type RuntimePin, uintWord } from "./tee-pins"
import { TX_GAS_CAP } from "./tee-send"
import { scratchHome } from "./test-support"

const FROM: Address = "0x7473c0B7E59440401ec33A0b2b9263C98D92e270"
const PCR0: Hex = `0x${"d9".repeat(48)}`
const RECIPIENT: Hex = `0x${"0b".repeat(32)}`
const network = {
	l1Registry: "0x00000000000000000000000000000000000000c1",
	inbox: "0x00000000000000000000000000000000000000c2",
	rollupVersion: 679261766,
} as const

type Artifact = { abi: never; bytecode: { object: Hex }; deployedBytecode: { object: Hex } }
const artifact = (name: string) => JSON.parse(readFileSync(forgeArtifact(name), "utf8")) as Artifact

/** The artifact's runtime with each immutable written in place, as a deployed contract holds it. */
function deployed(name: "CertManager" | "NitroValidator" | "TeeRegistry", words: Record<string, Hex>): Hex {
	const pin: RuntimePin = RUNTIME_PINS[name]
	const bytes = Buffer.from(artifact(name).deployedBytecode.object.slice(2), "hex")
	for (const [imm, ranges] of Object.entries(pin.immutables))
		for (const [start] of ranges) Buffer.from((words[imm] as Hex).slice(2), "hex").copy(bytes, start)
	return toHex(bytes)
}

describe("the TEE registry's creations", () => {
	it("each carry a gas limit above Sepolia's measured simulation, all three past 2^24 into EIP-8037's reservoir", () => {
		const measured = { CertManager: 32_740_405n, NitroValidator: 29_433_689n, TeeRegistry: 16_712_441n }
		for (const [name, gas] of Object.entries(measured))
			expect(TEE_CREATION_GAS[name as keyof typeof measured], name).toBeGreaterThan(gas)
		// TeeRegistry's measured total is under 2^24; its limit, with the headroom, is not.
		expect(Object.values(TEE_CREATION_GAS).every((g) => g > TX_GAS_CAP)).toBe(true)
		expect(measured.TeeRegistry).toBeLessThan(TX_GAS_CAP)
	})

	// The build is forge's output: the bridge-contracts forge job runs this file behind its artifact checks, and the
	// unit-test job, which has none, skips these.
	it.skipIf(!existsSync(forgeArtifact("TeeRegistry")))(
		"are CertManager, NitroValidator over it and TeeRegistry over both, at the deployer's next three nonces",
		() => {
			const plan = planTeeDeploy({ from: FROM, nonce: 7, pcr0: PCR0, network, l2Recipient: RECIPIENT })
			const at = [7n, 8n, 9n].map((nonce) => getContractAddress({ from: FROM, nonce }))
			expect([plan.certManager, plan.nitroValidator, plan.registry]).toEqual(at)
			expect(plan.txs.map((t) => [t.step, t.to, t.gas, t.creates])).toEqual([
				["cert-manager", null, TEE_CREATION_GAS.CertManager, at[0]],
				["nitro-validator", null, TEE_CREATION_GAS.NitroValidator, at[1]],
				["tee-registry", null, TEE_CREATION_GAS.TeeRegistry, at[2]],
			])
			const args = (name: string, k: number) =>
				decodeDeployData({ abi: artifact(name).abi, bytecode: artifact(name).bytecode.object, data: plan.txs[k]?.data as Hex }).args
			expect(plan.txs[0]?.data).toBe(artifact("CertManager").bytecode.object)
			expect(args("NitroValidator", 1)).toEqual([at[0]])
			expect(args("TeeRegistry", 2)).toEqual([pcr0Hash(PCR0), at[0], at[1], getAddress(network.l1Registry), 679261766n, RECIPIENT])
			expect(size(plan.txs[2]?.data as Hex)).toBe(size(artifact("TeeRegistry").bytecode.object) + 6 * 32)
		},
	)

	it.skipIf(!existsSync(forgeArtifact("TeeRegistry")))(
		"take a simulated creation only when it returns the pinned runtime holding every planned immutable",
		() => {
			const plan = planTeeDeploy({ from: FROM, nonce: 7, pcr0: PCR0, network, l2Recipient: RECIPIENT })
			const [cm, nv, tr] = plan.txs.map((t) => t.check as (code: Hex) => string | undefined)
			const registry = {
				TEE_CERT_MANAGER: addressWord(plan.certManager),
				TEE_NITRO_VALIDATOR: addressWord(plan.nitroValidator),
				INBOX: addressWord(network.inbox),
				ROLLUP_VERSION: uintWord(679261766n),
				L2_RECIPIENT: RECIPIENT,
				PCR0_HASH: pcr0Hash(PCR0),
			}
			expect(cm?.(deployed("CertManager", {}))).toBeUndefined()
			expect(nv?.(deployed("NitroValidator", { certManager: addressWord(plan.certManager) }))).toBeUndefined()
			expect(tr?.(deployed("TeeRegistry", registry))).toBeUndefined()
			expect(nv?.(deployed("NitroValidator", { certManager: addressWord(plan.registry) }))).toMatch(/certManager at byte/)
			expect(tr?.(deployed("TeeRegistry", { ...registry, L2_RECIPIENT: `0x${"0c".repeat(32)}` }))).toMatch(/L2_RECIPIENT at byte/)
			expect(cm?.("0x")).toMatch(/CertManager's code is 0 bytes/)
		},
	)

	it.skipIf(!existsSync(forgeArtifact("TeeRegistry")))("refuses build for an artifact off its pin as read for encoding", () => {
		const out = join(scratchHome(), "out")
		for (const name of ["CertManager", "NitroValidator", "TeeRegistry"]) {
			const a = artifact(name)
			const code = a.bytecode.object
			if (name === "NitroValidator") a.bytecode.object = `${code.slice(0, 10)}${code[10] === "0" ? "1" : "0"}${code.slice(11)}` as Hex
			mkdirSync(dirname(forgeArtifact(name, out)), { recursive: true })
			writeFileSync(forgeArtifact(name, out), JSON.stringify(a))
		}
		expect(() => planTeeDeploy({ from: FROM, nonce: 7, pcr0: PCR0, network, l2Recipient: RECIPIENT, out })).toThrow(
			expect.objectContaining({ guard: "build", message: expect.stringMatching(/^build: NitroValidator's creation code is /) }),
		)
	})

	it.skipIf(!existsSync(forgeArtifact("TeeRegistry")))(
		"are checked after the deploy at the last receipt's block hash, a mismatch failing the run rather than refusing it",
		async () => {
			const plan = planTeeDeploy({ from: FROM, nonce: 7, pcr0: PCR0, network, l2Recipient: RECIPIENT })
			const words = {
				TEE_CERT_MANAGER: addressWord(plan.certManager),
				TEE_NITRO_VALIDATOR: addressWord(plan.nitroValidator),
				INBOX: addressWord(network.inbox),
				ROLLUP_VERSION: uintWord(679261766n),
				L2_RECIPIENT: RECIPIENT,
				PCR0_HASH: pcr0Hash(PCR0),
			}
			const code: Record<Address, Hex> = {
				[plan.certManager]: deployed("CertManager", {}),
				[plan.nitroValidator]: deployed("NitroValidator", { certManager: addressWord(plan.certManager) }),
				[plan.registry]: deployed("TeeRegistry", words),
			}
			const LAST: Hex = `0x${"4b".repeat(32)}`
			// A backend lagging at latest answers "0x", which is no RPC error: only the receipt's canonical block is asked.
			const reads: Address[] = []
			const reader = (codeAt: Record<Address, Hex>, lagging = new Set<Address>()) =>
				({
					getCode: async (q: { address: Address; blockHash?: Hex; requireCanonical?: boolean }) => {
						reads.push(q.address)
						if (lagging.delete(q.address)) throw new Error(`block not found: hash ${q.blockHash}`)
						return q.blockHash === LAST && q.requireCanonical ? codeAt[q.address] : "0x"
					},
					readContract: async () => {
						throw new Error("not read")
					},
				}) as unknown as Parameters<typeof deployedRegistry>[0]
			const receipts = plan.txs.map((t, k) => ({
				transactionHash: `0x${String(k).repeat(64)}` as Hex,
				contractAddress: t.creates,
				blockNumber: 100n + BigInt(k),
				blockHash: k === 2 ? LAST : (`0x${"5c".repeat(32)}` as Hex),
			}))
			const n = network as unknown as TestnetDeployment["network"]
			const at = { registry: plan.registry, certManager: plan.certManager, nitroValidator: plan.nitroValidator }
			await expect(deployedRegistry(reader(code), n, plan, receipts, RECIPIENT, PCR0)).resolves.toEqual({ ...at, deployBlock: 100n })
			const off = { ...code, [plan.registry]: deployed("TeeRegistry", { ...words, L2_RECIPIENT: `0x${"0c".repeat(32)}` }) }
			const failure = await deployedRegistry(reader(off), n, plan, receipts, RECIPIENT, PCR0).catch((e: unknown) => e)
			expect([failure instanceof GuardError, (failure as Error).message]).toEqual([
				false,
				expect.stringMatching(/^the three creations mined, yet at block 0x4b.*L2_RECIPIENT at byte/),
			])
			expect(reads.filter((a) => a === plan.registry)).toHaveLength(2)
			reads.length = 0
			const lag = new Set([plan.registry, plan.certManager])
			await expect(deployedRegistry(reader(code, lag), n, plan, receipts, RECIPIENT, PCR0, 0)).resolves.toEqual({
				...at,
				deployBlock: 100n,
			})
			expect([plan.registry, plan.nitroValidator, plan.certManager].map((a) => reads.filter((r) => r === a).length)).toEqual([
				2, 1, 2,
			])
			const moved = receipts.map((r, k) => (k === 1 ? { ...r, contractAddress: plan.registry } : r))
			await expect(deployedRegistry(reader(code), n, plan, moved, RECIPIENT, PCR0)).rejects.toThrow(/not the planned/)
		},
	)
})
