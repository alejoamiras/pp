import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { ViemBuild } from "./chain.ts"

// A package's `imports` may not name a path through node_modules, so the SDK's viem is found as its build finds
// it: resolved from the build's own file, then its `import` entry, which is the module the build's `import "viem"`
// loads. `require` of an ES module (Node 22.12+, Bun) returns that same instance and keeps this module synchronous,
// so a `require()` of the package's entries still works.
const sdkBuild = fileURLToPath(import.meta.resolve("#ppv2/evm-sdk"))
const sdkRequire = createRequire(sdkBuild)
const viemManifest = sdkRequire.resolve("viem/package.json")
const { exports } = JSON.parse(readFileSync(viemManifest, "utf8")) as { exports: { ".": { import: string } } }

/** The file of the viem the pool SDK's build imports. */
export const SDK_VIEM_PATH = join(dirname(viemManifest), exports["."].import)

/** That viem: the SDK splits a refused log range and waits out a rate limit only for errors of its classes. */
export const sdkViemBuild: ViemBuild = sdkRequire(SDK_VIEM_PATH)
