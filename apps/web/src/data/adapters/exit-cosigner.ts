/**
 * The local stack's in-process enclave: it signs every exit with the well-known dev key, which only a
 * local chain's registry holds. Every other build bundles `exit-cosigner.stub.ts` instead.
 */
import type { ExitCosigner, StackManifest } from "@pp/bridge-core"
import { DEV_ENCLAVE_KEY, LocalEnclave } from "@pp/tee-signer"

/** In every local-stack bundle and in no other: the bundle check's positive control. */
export const EXIT_COSIGNER_SENTINEL = "pp-exit-cosigner:local-stack-only"

const LOOPBACK: ReadonlySet<string> = new Set(["127.0.0.1", "localhost"])

/** @throws Error unless the manifest names chain 31337 over a loopback RPC */
export function exitCosigner(m: Pick<StackManifest, "chainId" | "l1Rpc">): ExitCosigner | undefined {
	const host = URL.canParse(m.l1Rpc) ? new URL(m.l1Rpc).hostname : ""
	if (m.chainId !== 31337 || !LOOPBACK.has(host)) throw new Error(`${EXIT_COSIGNER_SENTINEL}: refuses chain ${m.chainId} at ${m.l1Rpc}`)
	return new LocalEnclave(DEV_ENCLAVE_KEY)
}
