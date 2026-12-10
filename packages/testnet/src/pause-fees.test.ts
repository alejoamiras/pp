import type { PauseSigning } from "@pp/bridge-core/deploy"
import { describe, expect, it } from "vitest"
import { estimateCeiling, pauseCheck, signedLimits } from "./pause-fees"

const GWEI = 1_000_000_000n
const PENDING = `0x${"ab".repeat(32)}` as const

/** A plain pause at nonce 4 under the default ceiling, signed at its 18 gwei most. */
const plain = (o: Partial<PauseSigning> = {}): PauseSigning => ({
	nonce: 4,
	gas: 135_000n,
	maxFeePerGas: 18n * GWEI,
	maxPriorityFeePerGas: 1_000_000n,
	factor: 2n,
	...o,
})

const check = (o: { ceiling?: bigint; next: bigint; balance?: bigint }) =>
	pauseCheck({
		ceiling: o.ceiling ?? 9n * GWEI,
		quote: async () => ({ maxFeePerGas: 0n, maxPriorityFeePerGas: 0n, nextBaseFeePerGas: o.next }),
		balance: async () => o.balance ?? 10n ** 18n,
	})

describe("the pause's estimate ceiling", () => {
	it("is 9 gwei unless the operator raises it, in plain gwei to the wei; a plain pause signs at twice it, a replacement four times", () => {
		expect([
			estimateCeiling(undefined),
			estimateCeiling("9"),
			estimateCeiling("40"),
			estimateCeiling("12.5"),
			estimateCeiling("9.000000001"),
		]).toEqual([9n * GWEI, 9n * GWEI, 40n * GWEI, 12_500_000_000n, 9_000_000_001n])
		for (const bad of ["8", "8.999999999", "1e3", "-40", "40.0000000001", "0x28", " 40", ""])
			expect(() => estimateCeiling(bad), bad).toThrow(/^argv: --estimate-ceiling-gwei /)
		expect(signedLimits(9n * GWEI)).toEqual({ plain: 18n * GWEI, replacement: 36n * GWEI })
	})
})

describe("the check before a pause is signed", () => {
	it("lets out a pause that can still land, though the next base fee is past the ceiling", async () => {
		await expect(check({ next: 12n * GWEI })(plain())).resolves.toBeUndefined()
		await expect(check({ next: 18n * GWEI })(plain())).resolves.toBeUndefined()
	})

	it("refuses one below the next base fee, naming it, the max fee, the ceiling that signs at the market's price and the least that lands", async () => {
		await expect(check({ next: 35n * GWEI })(plain())).rejects.toMatchObject({
			name: "PauseRefusedError",
			message:
				"the next base fee is 35 gwei, above the 18 gwei max fee this pause at nonce 4 would sign at, so it could not land; nothing was signed, and entries may still be open; rerun pause with the same arguments and --estimate-ceiling-gwei 35, which signs at up to 70 gwei; 17.5 is the least that lands while the base fee holds",
		})
		// An automatic resend went to a fresh nonce, which the first send's --nonce would not reach.
		await expect(check({ next: 35n * GWEI })(plain({ nonce: 5, resend: true }))).rejects.toThrow(
			"the next base fee is 35 gwei, above the 18 gwei max fee this pause at nonce 5 would sign at, so it could not land; this send was not signed, and entries may still be open; rerun pause without --nonce, --replace or --pending, with --estimate-ceiling-gwei 35, which signs at up to 70 gwei; 17.5 is the least that lands while the base fee holds",
		)
	})

	it("refuses a replacement whose outbid passes four times the ceiling, naming the pending hash and the ceiling it needs", async () => {
		const replacing = {
			hash: PENDING,
			from: PENDING.slice(0, 42) as `0x${string}`,
			nonce: 4,
			maxFeePerGas: 32n * GWEI,
			maxPriorityFeePerGas: GWEI,
		}
		const tx = plain({ factor: 4n, maxFeePerGas: 40n * GWEI, maxPriorityFeePerGas: 1_250_000_001n, replacing })
		await expect(check({ next: GWEI })(tx)).rejects.toThrow(
			`the replacement of ${PENDING} at nonce 4 needs 40 gwei, above the 36 gwei it signs at under a 9 gwei estimate ceiling; nothing was signed, and entries may still be open; rerun pause with the same arguments and --estimate-ceiling-gwei 10, which signs at up to 40 gwei`,
		)
		await expect(check({ ceiling: 10n * GWEI, next: GWEI })(tx)).resolves.toBeUndefined()
		// Under a next base fee of 50 gwei the market's price is 100 gwei: the one ceiling named clears both refusals.
		await expect(check({ next: 50n * GWEI })(tx)).rejects.toThrow(/--estimate-ceiling-gwei 25, which signs at up to 100 gwei$/)
	})

	it("refuses one whose gas at its max fee passes the guardian's balance, naming both", async () => {
		await expect(check({ next: GWEI, balance: 2_000_000_000_000_000n })(plain())).rejects.toThrow(
			"this pause at nonce 4 can cost 0.00243 ETH (135000 gas at 18 gwei), more than the guardian's 0.002 ETH; nothing was signed, and entries may still be open; fund the guardian",
		)
		// Under a raised ceiling a lower one is the other way out.
		await expect(check({ ceiling: 10n * GWEI, next: GWEI, balance: 2_000_000_000_000_000n })(plain())).rejects.toThrow(
			/fund the guardian, or rerun with a lower --estimate-ceiling-gwei$/,
		)
	})
})
