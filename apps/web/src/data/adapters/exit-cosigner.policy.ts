/**
 * The co-signer of a build whose manifest names the enclave signer: the enclave's policy co-signs each exit a collect
 * sends, from a settle request built over the bridge client's checked deployment and its own chain reads. Every other
 * build bundles `exit-cosigner.ts` (the local stack's) or `exit-cosigner.stub.ts`.
 */
import type { ExitCosignerFactory, StackManifest } from "@pp/bridge-core"
import { httpSigner, policyExitCosigner, type SignerTransport } from "@pp/bridge-core/policy-signer"
import { settleRequestFor } from "@pp/bridge-core/settle-request"

/** In every build whose manifest names the enclave signer and in no other: the bundle check's positive control. */
export const POLICY_COSIGNER_SENTINEL = "pp-exit-cosigner:policy-signer-builds-only"

/**
 * The client's co-signer factory for `m`'s enclave signer. Each settle request is built from the context the client
 * hands the factory, never from the manifest, and goes to the signer through `front`, or `m`'s front when none is given.
 * @throws Error when `m` names no signer
 */
export function exitCosigner(m: Pick<StackManifest, "bridge">, front?: SignerTransport): ExitCosignerFactory {
	const url = m.bridge?.signer?.url
	if (url === undefined) throw new Error(`${POLICY_COSIGNER_SENTINEL}: the manifest names no enclave signer`)
	const signer = front ?? httpSigner(url)
	return (ctx) => policyExitCosigner(signer, (t, at) => settleRequestFor(ctx, t, at))
}
