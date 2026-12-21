import type { StackManifest } from "@pp/bridge-core/stack-manifest"
import { teePinOf } from "@pp/bridge-core/tee-pin"
import type { TestWalletIdentity, WalletLink } from "../../test-wallet/profile"

/** What a stack run writes to `<state>/wallet/handle.json`; the wallet's build adds the one origin that may frame it. */
export type WalletHandle = Omit<TestWalletIdentity, "appOrigin">

/** Exactly the fields `validityLinkOf` reads, so the handle carries none of the manifest's bigints or other fields. */
function linkOf(m: StackManifest): WalletLink | null {
	const b = m.bridge
	if (!b) return null
	const { factory, portal, hub, token, registry, registryArgs, teeRegistry, teeL2Recipient } = b
	return { pool: { asset: m.pool.asset }, bridge: { factory, portal, hub, token, registry, registryArgs, teeRegistry, teeL2Recipient } }
}

/** The test wallet's handle for `manifest`'s stack, whose node reported `rollupVersion`. */
export function walletHandleOf(manifest: StackManifest, rollupVersion: number): WalletHandle {
	const pin = teePinOf(manifest)
	return {
		nodeUrl: manifest.aztecNode,
		l1ChainId: manifest.chainId,
		rollupVersion,
		l1Rpc: manifest.l1Rpc,
		tee: pin ? { deployment: pin.deployment, pin: pin.pin } : null,
		link: linkOf(manifest),
		policy: manifest.bridge?.signer !== undefined,
	}
}
