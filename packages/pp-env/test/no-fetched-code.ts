// A `--preload` under which no fetched checkout's code can load and `verifiedCheckout` always refuses: a
// process that loads fetched code before verifying the checkout fails on the former, so its error tells
// the order apart, with or without a checkout on the host. It covers this process alone: a worker or
// child process it starts loads without it. Never import it into a test runner: its hooks would stay.
import { existsSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { REFUSED } from "./no-fetched-code-refused.ts"

/** Paths that start with `path`, then match `rest`. */
const from = (path: string, rest: string) => new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}${rest}`)
const link = join(import.meta.dir, "../.ppv2")

Bun.plugin({
	name: "no-fetched-code",
	setup(build) {
		build.onLoad({ filter: from(realpathSync(join(import.meta.dir, "../src/env/verified.ts")), "$") }, () => ({
			contents: `export async function verifiedCheckout() { throw new Error(${JSON.stringify(REFUSED)}) }`,
			loader: "ts",
		}))
		// Without a checkout, fetched code cannot load anyway.
		if (existsSync(link))
			build.onLoad({ filter: from(realpathSync(link), "/") }, ({ path }) => {
				throw new Error(`loaded fetched code: ${path}`)
			})
	},
})
