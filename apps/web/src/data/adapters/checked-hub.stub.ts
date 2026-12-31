/** What every build whose manifest names no enclave signer bundles: its hub is unchecked, so nothing is refused for it. */
import type { CheckedHubPolicy } from "../capabilities"

export const CHECKED_HUB: CheckedHubPolicy | undefined = undefined
