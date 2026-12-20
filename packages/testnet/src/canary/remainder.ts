/**
 * The canary's end state on a generation whose shield births and paid requests are public notes. Their value goes back
 * to the holder's public balance and stays there: no policy co-signs `exit_public` on that generation, so public value
 * has no exit to L1 (item 8 revisits it). Every other unit must have left through a burn.
 * @returns the refusal, `PUBLIC_LEFT` checked first, or `undefined` when the books close to the unit
 */
export function remainderProblem(o: {
	bridged: bigint
	burned: bigint
	publicLeft: bigint
	publicExpected: bigint
}): { code: "PUBLIC_LEFT" | "SWEEP_INCOMPLETE"; detail: string } | undefined {
	if (o.publicLeft !== o.publicExpected)
		return {
			code: "PUBLIC_LEFT",
			detail: `the holder's public balance is ${o.publicLeft}, not the ${o.publicExpected} its shield and request returned`,
		}
	if (o.burned + o.publicLeft !== o.bridged)
		return {
			code: "SWEEP_INCOMPLETE",
			detail: `the burns carried ${o.burned} and ${o.publicLeft} stayed public, of the bridged ${o.bridged}`,
		}
	return undefined
}
