/**
 * `bun run record-fixtures`: records the policy's fixtures from the local stack that `PP_STACK_MANIFEST` names, into
 * `packages/tee-policy/fixtures/`. Every recording needs an S1 in its transaction, which no token emits yet, so it
 * records none: it checks that the stack is the local chain's, names what is pending and writes nothing.
 */
import { readFileSync } from "node:fs"
import { PENDING } from "@pp/tee-policy/fixtures"
import { parseStackManifest, type StackManifest } from "../src/stack-manifest"

const LOCAL_CHAIN_ID = 31337

/**
 * The manifest at `path`, refused unless it is the local chain's; for that chain its schema refuses every URL off
 * this host, so a recording never reads a public node.
 * @throws Error without a path, or for any other chain
 */
export function localStack(path: string | undefined): StackManifest {
	if (!path) throw new Error("PP_STACK_MANIFEST is not set: start a stack with `bun run demo --keep`")
	const m = parseStackManifest(JSON.parse(readFileSync(path, "utf8")))
	if (m.chainId !== LOCAL_CHAIN_ID) throw new Error(`fixtures are recorded on the local chain ${LOCAL_CHAIN_ID} only, not ${m.chainId}`)
	return m
}

if (import.meta.main) {
	localStack(process.env.PP_STACK_MANIFEST)
	console.log(`nothing recorded: ${PENDING.length} recordings wait for a token that emits S1 (${PENDING.join(", ")})`)
}
