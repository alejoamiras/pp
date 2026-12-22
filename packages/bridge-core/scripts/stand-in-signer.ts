#!/usr/bin/env bun
// bun stand-in-signer.ts --l1-rpc <url> --aztec-node <url> --tee-registry <address> --run-id <owner> --account <n> --ready <file>
// One stack signer, for a process whose sources may not load it: the stand-in enclave behind its framed host, its fresh
// key registered on `--tee-registry` from anvil account `--account`. Once registered it writes `{"port","address"}` to
// `--ready` (through a rename, so a reader never sees half of it) and runs until SIGTERM or SIGINT, then closes the
// signer and exits 0. Its HTTP front admits only an origin nothing serves. Chain 31337 over a loopback RPC only.
import { renameSync, writeFileSync } from "node:fs"
import { isAbsolute } from "node:path"
import { parseArgs } from "node:util"
import { getAddress, isAddress } from "viem"
import { mnemonicToAccount } from "viem/accounts"
import { startStackSigner } from "./deploy/stack-signer"
import { ANVIL_ACCOUNTS, ANVIL_MNEMONIC } from "./sandbox/constants"

/** The only page origin the front admits: a port no browser page is served from. */
const NO_PAGE = "http://127.0.0.1:1"

const { values: v } = parseArgs({
	options: {
		"l1-rpc": { type: "string" },
		"aztec-node": { type: "string" },
		"tee-registry": { type: "string" },
		"run-id": { type: "string" },
		account: { type: "string" },
		ready: { type: "string" },
	},
	strict: true,
})
const refuse = (why: string): never => {
	console.error(`stand-in-signer: ${why}`)
	process.exit(2)
}
const need = (name: keyof typeof v): string => v[name] ?? refuse(`--${name} is required`)
const registry = need("tee-registry")
if (!isAddress(registry, { strict: false })) refuse(`--tee-registry ${registry} is not an address`)
const index = Number(need("account"))
// Index 0 is the node's publisher, whose nonce a registration would race.
if (!Number.isInteger(index) || index < 1 || index >= ANVIL_ACCOUNTS)
	refuse(`--account names an anvil account from 1 to ${ANVIL_ACCOUNTS - 1}`)
const ready = need("ready")
if (!isAbsolute(ready)) refuse("--ready must be an absolute path")

const signer = await startStackSigner({
	l1Rpc: need("l1-rpc"),
	aztecNode: need("aztec-node"),
	teeRegistry: getAddress(registry),
	account: mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: index }),
	runId: need("run-id"),
	origin: NO_PAGE,
})
let closing = false
const stop = () => {
	if (closing) return
	closing = true
	signer.close().then(
		() => process.exit(0),
		(e: unknown) => {
			console.error(`stand-in-signer: close failed: ${e instanceof Error ? e.message : String(e)}`)
			process.exit(1)
		},
	)
}
process.on("SIGTERM", stop)
process.on("SIGINT", stop)
writeFileSync(`${ready}.part`, JSON.stringify({ port: signer.port, address: signer.address }), { mode: 0o600 })
renameSync(`${ready}.part`, ready)
console.log(`stand-in-signer: ${signer.address} on 127.0.0.1:${signer.port}, registered on ${registry}`)
