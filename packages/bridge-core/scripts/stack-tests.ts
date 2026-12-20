#!/usr/bin/env bun
/**
 * `bun run test:integration:stack [--experimental] [vitest args]`: the stack suite against the stack PP_STACK_MANIFEST
 * names (beside `bun run demo --keep`) or, when it is unset, against one `with-stack.ts` boots and stops for this run,
 * the experimental generation with `--experimental`. A leading `--` is dropped, as in `with-stack.ts`; then a leading
 * `--config <file>` runs that config's suite in the stack suite's place (`test:integration:recovery`).
 */
import { spawnSync } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..")
const quote = (a: string) => `'${a.replaceAll("'", `'\\''`)}'`

/** The command for `argv`; an attached stack is run as it is, whichever generation it is. */
export function stackTestsArgv(argv: readonly string[], attached: boolean): string[] {
	const flags = argv[0] === "--" ? argv.slice(1) : argv
	const experimental = flags[0] === "--experimental"
	const rest = experimental ? flags.slice(1) : flags
	const given = rest[0] === "--" ? rest.slice(1) : rest
	const [config, args] = given[0] === "--config" && given[1] ? [given[1], given.slice(2)] : ["vitest.stack.config.ts", given]
	const vitest = ["bun", "--bun", "vitest", "run", "--config", config, ...args]
	if (attached) return vitest
	return ["bun", "scripts/with-stack.ts", ...(experimental ? ["--experimental"] : []), vitest.map(quote).join(" ")]
}

if (import.meta.main) {
	const [cmd, ...rest] = stackTestsArgv(process.argv.slice(2), Boolean(process.env.PP_STACK_MANIFEST))
	process.exit(spawnSync(cmd!, rest, { cwd: PKG, stdio: "inherit" }).status ?? 1)
}
