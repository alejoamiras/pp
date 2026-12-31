import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import type { Address, Hex } from "viem"
import { describe, expect, it } from "vitest"
import { forgeArtifact } from "./creation"
import { parseDeployment } from "./schema"
import { addressWord, pcr0Hash, TEST_ONLY_PCR0_HASHES, uintWord } from "./tee-pins"
import { checkedTargets, checkedTeePin, type Full } from "./tee-targets"
import { deployedRuntime } from "./test-support"

const own = JSON.parse(readFileSync(resolve(import.meta.dirname, "../fixtures/testnet-own.template.json"), "utf8"))
const RECIPIENT: Hex = `0x${"0c1d".padStart(64, "0")}`
const PCR0: Hex = `0x${"d9".repeat(48)}`
const tee = {
	registry: "0x00000000000000000000000000000000000000a1",
	certManager: "0x00000000000000000000000000000000000000a2",
	nitroValidator: "0x00000000000000000000000000000000000000a3",
} as const
const pinned = (hash: Hex, section: Partial<typeof tee> = {}) =>
	parseDeployment({
		...own,
		tee: { ...tee, ...section, deployBlock: "1" },
		expected: { ...own.expected, teeL2Recipient: RECIPIENT },
		bridge: { ...own.bridge, teeRegistry: tee.registry, pcr0Hash: hash, teeL2Recipient: RECIPIENT },
	}) as Full

function reader(code: Record<Address, Hex>) {
	const reads: Address[] = []
	const l1 = {
		getCode: async (q: { address: Address }) => {
			reads.push(q.address)
			return code[q.address] ?? "0x"
		},
		readContract: async (q: { functionName: string }) => {
			throw new Error(`no ${q.functionName} read`)
		},
	} as unknown as Parameters<typeof checkedTeePin>[0]
	return { l1, reads }
}

describe("a bridge pinned to a standalone registry", () => {
	it("reads nothing without a pin, and refuses a TEST-ONLY image's hash off the local chain before any read", async () => {
		const { l1, reads } = reader({})
		await expect(checkedTeePin(l1, parseDeployment(own) as Full)).resolves.toBeUndefined()
		for (const hash of TEST_ONLY_PCR0_HASHES)
			await expect(checkedTeePin(l1, pinned(hash))).rejects.toMatchObject({
				guard: "pins",
				message: expect.stringMatching(/TEST-ONLY/),
			})
		expect(reads).toEqual([])
	})

	it("refuses, before any read, a pin without a tee section and register or settle under another image than the pin's", async () => {
		const { l1, reads } = reader({})
		const { tee: _tee, ...untied } = pinned(pcr0Hash(PCR0))
		await expect(checkedTeePin(l1, untied as Full)).rejects.toMatchObject({
			guard: "pins",
			message: expect.stringMatching(/no tee section/),
		})
		await expect(checkedTargets(l1, pinned(pcr0Hash(`0x${"d8".repeat(48)}`)), PCR0)).rejects.toMatchObject({
			guard: "pins",
			message: expect.stringMatching(/bridge\.pcr0Hash/),
		})
		expect(reads).toEqual([])
		// The pin's own image passes on to the chain, where this reader holds no portal.
		await expect(checkedTargets(l1, pinned(pcr0Hash(PCR0)), PCR0)).rejects.toMatchObject({ message: expect.stringMatching(/clone/) })
		expect(reads).toEqual([own.bridge.portal])
	})

	// The build is forge's output; the unit-test job, which has none, skips this.
	it.skipIf(!existsSync(forgeArtifact("TeeRegistry")))(
		"holds that registry, its CertManager and NitroValidator to their code, the bridge's PCR0 hash and its recipient",
		async () => {
			const words = {
				TEE_CERT_MANAGER: addressWord(tee.certManager),
				TEE_NITRO_VALIDATOR: addressWord(tee.nitroValidator),
				INBOX: addressWord(own.network.inbox),
				ROLLUP_VERSION: uintWord(BigInt(own.network.rollupVersion)),
				L2_RECIPIENT: RECIPIENT,
				PCR0_HASH: pcr0Hash(PCR0),
			}
			const code: Record<Address, Hex> = {
				[tee.registry]: deployedRuntime("TeeRegistry", words),
				[tee.nitroValidator]: deployedRuntime("NitroValidator", { certManager: addressWord(tee.certManager) }),
				[tee.certManager]: deployedRuntime("CertManager", {}),
			}
			await expect(checkedTeePin(reader(code).l1, pinned(pcr0Hash(PCR0)))).resolves.toEqual({
				...tee,
				pcr0Hash: pcr0Hash(PCR0),
				teeL2Recipient: RECIPIENT,
			})
			const other = pcr0Hash(`0x${"d8".repeat(48)}`)
			await expect(checkedTeePin(reader(code).l1, pinned(other))).rejects.toMatchObject({
				guard: "pins",
				message: expect.stringMatching(/PCR0_HASH/),
			})
			// A tee section naming another CertManager or NitroValidator than the registry's immutables.
			const elsewhere = "0x00000000000000000000000000000000000000a4"
			for (const [field, immutable] of [
				["certManager", /^pins: TeeRegistry's TEE_CERT_MANAGER at byte \d+ is 0x0+a2, not 0x0+a4 \(at /],
				["nitroValidator", /^pins: TeeRegistry's TEE_NITRO_VALIDATOR at byte \d+ is 0x0+a3, not 0x0+a4 \(at /],
			] as const)
				await expect(checkedTeePin(reader(code).l1, pinned(pcr0Hash(PCR0), { [field]: elsewhere }))).rejects.toMatchObject({
					guard: "pins",
					message: expect.stringMatching(immutable),
				})
		},
	)
})
