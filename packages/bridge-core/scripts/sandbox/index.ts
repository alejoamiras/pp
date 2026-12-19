/** The sandbox harness: boot a local network, deploy a bridge generation, act on it. Node-only —
 *  the browser suite reaches it through the CLI's written artifacts and this module in fixtures.
 *  The generation manifest's schema rides here: a per-run handoff, not a public format. The deploy
 *  (`./deploy`) is imported by path, never from here: it reaches the mock enclave registry, and the
 *  testnet CLI loads this module. */
export * from "./constants"
export * from "./bindings"
export * from "./context"
export * from "./handle"
export * from "./l1"
export * from "./l2"
export {
	assertNothingLeft,
	type LocalNetwork,
	type StartLocalNetworkOptions,
	PortClaimConflict,
	registerHostPorts,
	registeredPorts,
	releaseHostPorts,
	startLocalNetwork,
} from "./local-network"
export * from "./manifest"
export * from "./multicall3"
export * from "./smoke"
export * from "./forge"
export * from "../../src/manifest-v2"
export type { PxeHooks } from "../script-bootstrap"
export { ownedWalletStore } from "../wallet-store"
