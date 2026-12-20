import { existsSync, readFileSync } from "node:fs"
import { type Address, decodeDeployData, getAddress, getContractAddress, type Hex, size, toHex } from "viem"
import { describe, expect, it } from "vitest"
import { forgeArtifact } from "./creation"
import { planTeeDeploy, TEE_CREATION_GAS } from "./tee-deploy"
import { addressWord, pcr0Hash, RUNTIME_PINS, type RuntimePin, uintWord } from "./tee-pins"
import { TX_GAS_CAP } from "./tee-send"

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
	it("each carry a gas limit above Sepolia's measured simulation, two of them past 2^24 into EIP-8037's reservoir", () => {
		const measured = { CertManager: 32_740_405n, NitroValidator: 29_433_689n, TeeRegistry: 16_712_441n }
		for (const [name, gas] of Object.entries(measured))
			expect(TEE_CREATION_GAS[name as keyof typeof measured], name).toBeGreaterThan(gas)
		expect([TEE_CREATION_GAS.CertManager, TEE_CREATION_GAS.NitroValidator].every((g) => g > TX_GAS_CAP)).toBe(true)
	})

	// The build is forge's output, which only the contracts job and a prepared checkout have.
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
})
