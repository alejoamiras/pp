/** The L2→L1 message an exit makes, as the hub sends it, so S1 lists exactly what the portal will settle. */
import type { LinkCore } from "@pp/bridge-spec/aztec/link"
import { l2ToL1MessageHash } from "@pp/bridge-spec/cosign"
import { exitContentV1, ragequitContentV1 } from "@pp/bridge-spec/encode"
import type { ExitEntry } from "./policy-signer"
import { ValidityRefusedError } from "./refusals"

type Hex = `0x${string}`

/**
 * The message hash of `exit`, from `core.hub` to `core.portal`: a ragequit's `ragequit_content_v1(payee, amount, label)`
 * of its one part, or a screened exit's `exit_content_v1(payee, amount)` of its parts' sum, as `exit_private` and
 * `exit_private_pair` send it. Conservation has held each part, and each message's sum, to their ranges by now.
 * @throws ValidityRefusedError `S1_EXIT_PAYEE` when the payee is zero or the portal, both of which the hub refuses
 */
export function exitMessageHash(core: LinkCore, exit: ExitEntry): Hex {
	const payee = BigInt(exit.payee)
	if (payee === 0n || payee === BigInt(core.portal)) throw new ValidityRefusedError("S1_EXIT_PAYEE")
	const amount = exit.parts.reduce((sum, p) => sum + p.amount, 0n)
	const content =
		exit.kind === "ragequit"
			? ragequitContentV1({ payee: exit.payee, amount, label: exit.parts[0]!.label.toBigInt() })
			: exitContentV1({ payee: exit.payee, amount })
	return l2ToL1MessageHash({ hub: core.hub, rollupVersion: core.rollupVersion, portal: core.portal, chainId: core.chainId, content })
}
