#!/usr/bin/env bun
// Rewrites runtime-pins.json from bridge-core's expected-code.json, copying the entries of the contracts tee-register
// and cosign-settle act on. Read as a file, never imported: that file also lists the local stack's mocks.
import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { PINNED_RUNTIMES } from "../src/tee-pins"

const expected = JSON.parse(
	readFileSync(fileURLToPath(new URL("../../bridge-core/src/client/expected-code.json", import.meta.url)), "utf8"),
) as Record<string, unknown>
const entry = (n: string) => {
	if (expected[n] === undefined) throw new Error(`expected-code.json has no ${n}`)
	return expected[n]
}
const pins = Object.fromEntries(PINNED_RUNTIMES.map((n) => [n, entry(n)]))
writeFileSync(fileURLToPath(new URL("../runtime-pins.json", import.meta.url)), `${JSON.stringify(pins, null, "\t")}\n`)
console.log(`runtime pins written: ${PINNED_RUNTIMES.length} contracts`)
