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
		"The bridge's enclave signer runs code, a build or a key this app does not trust, so this page sends, claims and collects nothing more through it. Your notes stay where they are; a transaction already sent may still land.",
	unpinned:
		"The bridge's enclave signer is not the one this app's deployment pins, so this page sends, claims and collects nothing more through it. Your notes stay where they are; a transaction already sent may still land.",
	unreachable:
		"This page could not reach the bridge's enclave signer, or finish checking it in time, so it sends, claims and collects nothing more for now. Your notes stay where they are; a transaction already sent may still land.",
}

/** What follows an unreachable signer's stop: the page's own re-check while it runs, else the button that makes one. */
const RECHECK = { auto: "The page checks again by itself.", byHand: "Use Check again to check it once more." }

const REASONS: Record<SignerVerdictKind, string> = {
	untrusted: "The bridge's enclave signer runs code, a build or a key this app does not trust.",
	unpinned: "The bridge's enclave signer is not the one this app's deployment pins.",
	unreachable: "This page could not reach the bridge's enclave signer, or finish checking it in time.",
}

/** Why a button that sends or claims through the enclave signer is closed while the page's verdict stands. */
export const signerReason = (v: SignerVerdict | null): string | undefined => (v === null ? undefined : REASONS[v.kind])

/**
 * The page's verdict on the enclave signer, said once where its sends start, with Check again; nothing while clear. An
 * unreachable signer's stop promises the page's own re-check only while it runs, since Ragequit and Collect stay open to
 * a person signed out of the pool.
 */
export function SignerStop() {
	const { verdict, checking, rechecks, check } = useSignerVerdict()
	if (verdict === null) return null
	const next = verdict.kind === "unreachable" ? ` ${rechecks ? RECHECK.auto : RECHECK.byHand}` : ""
	return (
		<div data-testid="signer-stop" data-kind={verdict.kind}>
			<Callout tone="bad" title={TITLES[verdict.kind]} role="status" busy={checking}>
				<p>
					{STOPS[verdict.kind]}
					{next}
				</p>
				<div className="mt-2">
					<ActionButton disabledReason={checking ? "Checking…" : undefined} onClick={check}>
						Check again
					</ActionButton>
				</div>
			</Callout>
		</div>
	)
}
