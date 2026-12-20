/** Hashes that single out a debug image and the local stack's well-known enclave material. */
import type { Hex } from "viem"

/** `TEERegistrationLib.DEBUG_MODE_PCR0_HASH`: the PCR0 hash of an image run in debug mode, whose memory the host reads. */
export const DEBUG_MODE_PCR0_HASH: Hex = "0xc980e59163ce244bb4bb6211f48c7b46f88a4f40943e84eb99bdc41e129bd293"
/** `keccak256(LOCAL_PCR0)`, the PCR0 hash a local registry pins (`@pp/tee-signer`). */
export const LOCAL_PCR0_HASH: Hex = "0x60941534902055885797fa178754d317c112631edc41ca43d699d044e9198f4c"
/** `keccak256(x ‖ y)` of `DEV_ENCLAVE_ENC_POINT` (`@pp/tee-signer`), the encryption point a local enclave registers. */
export const DEV_ENC_POINT_HASH: Hex = "0x3de4a50fca41a970f831fc9b92c54565292766a735ddd0de74add5bead652ca6"
