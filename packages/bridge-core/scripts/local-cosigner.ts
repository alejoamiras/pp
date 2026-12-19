/**
 * The in-process enclave the local stack's scripts and tests settle with. The dev key it signs with is
 * public, and only a local chain's registry holds it, so this refuses any other manifest outright.
 */
import { DEV_ENCLAVE_KEY, LocalEnclave } from "@pp/tee-signer"
import type { ExitCosigner } from "../src/client/exits-chain"
import type { StackManifest } from "../src/stack-manifest"
import { isLoopbackRpc } from "./deploy/local-tee"

/** @throws Error unless `m` names chain 31337 over a loopback RPC */
export function localCosigner(m: Pick<StackManifest, "chainId" | "l1Rpc">): ExitCosigner {
	if (m.chainId !== 31337 || !isLoopbackRpc(m.l1Rpc))
		throw new Error(`the dev enclave signs on chain 31337 over loopback only, not ${m.chainId} at ${m.l1Rpc}`)
	return new LocalEnclave(DEV_ENCLAVE_KEY)
}
