import { useSignerVerdict } from "../../app/context"
import type { SignerVerdict, SignerVerdictKind } from "../../data/signer-verdict"
import { ActionButton, Callout } from "../../ui"

const TITLES: Record<SignerVerdictKind, string> = {
	untrusted: "The bridge's enclave signer is not trusted",
	unpinned: "The bridge's enclave signer is not the pinned one",
	unreachable: "The bridge's enclave signer could not be checked",
}

const STOPS: Record<SignerVerdictKind, string> = {
	untrusted:
		"The bridge's enclave signer runs code, a build or a key this app does not trust, so this page sends and claims nothing more through it. Your notes stay where they are; a transaction already sent may still land.",
	unpinned:
		"The bridge's enclave signer is not the one this app's deployment pins, so this page sends and claims nothing more through it. Your notes stay where they are; a transaction already sent may still land.",
	unreachable:
		"This page could not reach the bridge's enclave signer, or finish checking it in time, so it sends and claims nothing more for now. Your notes stay where they are; a transaction already sent may still land. The page checks again by itself.",
}

const REASONS: Record<SignerVerdictKind, string> = {
	untrusted: "The bridge's enclave signer runs code, a build or a key this app does not trust.",
	unpinned: "The bridge's enclave signer is not the one this app's deployment pins.",
	unreachable: "This page could not reach the bridge's enclave signer, or finish checking it in time.",
}

/** Why a button that sends or claims through the enclave signer is closed while the page's verdict stands. */
export const signerReason = (v: SignerVerdict | null): string | undefined => (v === null ? undefined : REASONS[v.kind])

/** The page's verdict on the enclave signer, said once where its sends start, with Check again; nothing while clear. */
export function SignerStop() {
	const { verdict, checking, check } = useSignerVerdict()
	if (verdict === null) return null
	return (
		<div data-testid="signer-stop" data-kind={verdict.kind}>
			<Callout tone="bad" title={TITLES[verdict.kind]} role="status" busy={checking}>
				<p>{STOPS[verdict.kind]}</p>
				<div className="mt-2">
					<ActionButton disabledReason={checking ? "Checking…" : undefined} onClick={check}>
						Check again
					</ActionButton>
				</div>
			</Callout>
		</div>
	)
}
