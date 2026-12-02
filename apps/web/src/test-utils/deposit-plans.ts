import type { DepositStep } from "../data/ports"

type Plan = { readonly start: { balance: bigint; allowance: bigint }; readonly steps: readonly (readonly [DepositStep["kind"], bigint])[] }

/**
 * The steps every deposit port plans for depositing `value` at `debit`, by the owner's standing balance and allowance:
 * a mint of the shortfall, the approvals that leave the allowance at exactly the debit (an allowance above it reset
 * first, never reused), then the deposit. The stack port's and the fixture port's tests both run this table.
 */
export const depositPlans = (value: bigint, debit: bigint): readonly Plan[] => [
	{
		start: { balance: 10n, allowance: 0n },
		steps: [
			["mint", debit - 10n],
			["approve", debit],
			["deposit", value],
		],
	},
	{
		start: { balance: 2n * debit, allowance: 5n },
		steps: [
			["approve", 0n],
			["approve", debit],
			["deposit", value],
		],
	},
	{ start: { balance: 2n * debit, allowance: debit }, steps: [["deposit", value]] },
	{
		start: { balance: 2n * debit, allowance: debit + 1n },
		steps: [
			["approve", 0n],
			["approve", debit],
			["deposit", value],
		],
	},
	{
		start: { balance: 2n * debit, allowance: 5n * debit },
		steps: [
			["approve", 0n],
			["approve", debit],
			["deposit", value],
		],
	},
]
