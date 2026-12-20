/**
 * The resolver for shell scripts: prints the toolchain root once each tool named is executable under it.
 *
 *   AZTEC_HOME="$(bun packages/run-isolation/src/aztec-toolchain-cli.ts bin/aztec-nargo)"
 *
 * Exits 1 with the reason on stderr when one is missing, 2 when none is named.
 */
import { requireToolchain } from "./aztec-toolchain.ts"

const tools = process.argv.slice(2)
if (tools.length === 0) {
	console.error("usage: aztec-toolchain-cli.ts <tool, relative to the toolchain root>...")
	process.exit(2)
}
try {
	console.log(requireToolchain(tools))
} catch (e) {
	console.error((e as Error).message)
	process.exit(1)
}
