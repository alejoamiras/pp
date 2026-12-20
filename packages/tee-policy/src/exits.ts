/** The L2→L1 message an exit makes, as the hub sends it, so S1 lists exactly what the portal will settle. */
import type { LinkCore } from "@pp/bridge-spec/aztec/link"
import { l2ToL1MessageHash } from "@pp/bridge-spec/cosign"
import { ragequitContentV1 } from "@pp/bridge-spec/encode"
import type { ExitEntry } from "./policy-signer"
import { ValidityRefusedError } from "./refusals"

type Hex = `0x${string}`

/**
 * The message hash of a ragequit `exit`: `ragequit_content_v1(payee, amount, label)` from `core.hub` to `core.portal`.
 * Conservation has held its one part's label and amount to their ranges by now.
 * @throws ValidityRefusedError `S1_EXIT_PAYEE` when the payee is zero or the portal, both of which the hub refuses
 */
export function ragequitMessageHash(core: LinkCore, exit: ExitEntry): Hex {
	const payee = BigInt(exit.payee)
	if (payee === 0n || payee === BigInt(core.portal)) throw new ValidityRefusedError("S1_EXIT_PAYEE")
	const [part] = exit.parts
	const content = ragequitContentV1({ payee: exit.payee, amount: part!.amount, label: part!.label.toBigInt() })
	return l2ToL1MessageHash({ hub: core.hub, rollupVersion: core.rollupVersion, portal: core.portal, chainId: core.chainId, content })
}
