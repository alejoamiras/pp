/**
 * The canary's end state. Its two burns spend the holder's one note to zero and nothing reaches its public balance, so
 * they carry the bridged amount to the unit.
 * @returns the refusal, `PUBLIC_LEFT` checked first, or `undefined` when the books close to the unit
 */
export function remainderProblem(o: {
	bridged: bigint
	burned: bigint
	publicLeft: bigint
}): { code: "PUBLIC_LEFT" | "BURNS_INCOMPLETE"; detail: string } | undefined {
	if (o.publicLeft !== 0n) return { code: "PUBLIC_LEFT", detail: `the holder's public balance is ${o.publicLeft}, not 0` }
	if (o.burned !== o.bridged) return { code: "BURNS_INCOMPLETE", detail: `the burns carried ${o.burned} of the bridged ${o.bridged}` }
	return undefined
}
