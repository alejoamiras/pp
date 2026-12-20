/** The boot's steps; plain data, so a unit test reads them without loading either harness. */
export type StepName = "network" | "pool" | "bridge" | "signer" | "seed" | "bot" | "manifest" | "heartbeat"

/** The options that decide which steps a boot runs. */
export type StepOptions = { bot?: boolean; heartbeat?: boolean; experimental?: { pageOrigin: string } }

/** The steps a boot with `o` runs, in order; the boot refuses to report ready after any other list. */
export function plannedSteps(o: StepOptions): StepName[] {
	return [
		"network",
		"pool",
		...(o.experimental ? (["signer"] as const) : []),
		"bridge",
		"seed",
		...(o.bot === false ? [] : (["bot"] as const)),
		"manifest",
		...(o.heartbeat === false ? [] : (["heartbeat"] as const)),
	]
}
