/**
 * The canary's end state. Its two burns spend the holder's one note to zero, so they carry the bridged amount to the unit.
 * @returns the refusal, or `undefined` when the books close to the unit
 */
export function remainderProblem(o: { bridged: bigint; burned: bigint }): { code: "BURNS_INCOMPLETE"; detail: string } | undefined {
	if (o.burned !== o.bridged) return { code: "BURNS_INCOMPLETE", detail: `the burns carried ${o.burned} of the bridged ${o.bridged}` }
	return undefined
}
