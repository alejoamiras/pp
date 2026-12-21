/**
 * A screened request's own checks: its token class, then the ASP check of its record, signed by the key its registry
 * was deployed with, and of its labels, proven against that record's live root. The only policy or enclave module that
 * loads `./asp`, and imported only by `./validity` on the screened path (`scripts/ci-cd/asp-reach.test.ts`): claims and
 * ragequit requests never call it.
 */
import type { AspRecordBindingV1 } from "@pp/bridge-spec/aztec/asp-record"
import { checkAspLiveness } from "./asp"
import { type Constrained, derive, markConstrained, publicInput } from "./constrained"
import type { Link } from "./link"
import type { ValidityRequestV1 } from "./policy-signer"
import { ValidityRefusedError } from "./refusals"

type Hex = `0x${string}`

const ascending = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * The token classes whose `emit_validity` expires a screened S1's transaction `SPEND_WINDOW` after the S1's anchor
 * (`labelled_token/src/validity.nr`), the latest a later spend of its outputs accepts it as landed. The policy signs
 * screened for no other class; a test pins each to its compiled artifact, so a token change fails until it is listed.
 */
export const SCREENED_TOKEN_CLASSES: readonly Hex[] = ["0x156875989b98626105fadf6e6b343939c7a8dd07c16036b382bd5c5a47149248"]

/**
 * Refuses a screened request whose hub names a token class `SCREENED_TOKEN_CLASSES` does not list. It reads the hub
 * preimage's first argument before the link check, which then authenticates it: the hub's address and the token's
 * derive from it.
 * @throws ValidityRefusedError `S1_SCREENED_CLASS`
 */
export function checkScreenedClass(req: ValidityRequestV1): void {
	const tokenClass = req.proof.hubPreimage.constructorArgs[0]?.toString() as Hex | undefined
	if (!tokenClass || !SCREENED_TOKEN_CLASSES.includes(tokenClass)) throw new ValidityRefusedError("S1_SCREENED_CLASS")
}

/**
 * Checks `req`'s ASP part against the trust `link` derived: the record's signature by the registry's key, under the
 * chain, rollup and registry `req` names, within the registry's window before the anchor; then that its members prove
 * exactly the labels its spends spend, each once, which by conservation covers every output and exit part.
 * @throws ValidityRefusedError with the code of the first check that fails, in `ASP_REFUSALS`' order, then `S1_ASP_LABELS`
 */
export function checkScreenedAsp(req: ValidityRequestV1, link: Constrained<Link>): void {
	const binding: AspRecordBindingV1 = {
		chainId: req.core.chainId,
		rollupVersion: req.core.rollupVersion,
		registry: link.registry.toString() as Hex,
	}
	checkAspLiveness(req.asp, {
		signer: derive(link, (l) => l.aspTrust.signer),
		windowSec: derive(link, (l) => l.aspTrust.windowSec),
		binding: markConstrained(binding, "the chain and rollup the link's register message proves under the anchor, and its registry"),
		anchorTime: publicInput(req.anchor.globalVariables.timestamp, "S1 binds the anchor, which every consumer proves under L1"),
	})
	const spent = [...new Set(req.spends.map((s) => s.label.toBigInt()))].sort(ascending)
	const proven = (req.asp?.members ?? []).map((m) => m.label.toBigInt()).sort(ascending)
	if (proven.length !== spent.length || proven.some((l, i) => l !== spent[i])) throw new ValidityRefusedError("S1_ASP_LABELS")
}
