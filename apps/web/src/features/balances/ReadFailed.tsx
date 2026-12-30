import { codeOf } from "../../data/errors"
import { ActionButton } from "../../ui"
import { DEPLOYMENT_READ_MISMATCH, WALLET_READ_FAILED } from "./reasons"

/**
 * A token read's failure, inside its callout: the deployment's refusal, which no read changes, offers no retry; any
 * other is the wallet's, which a retry or the page's poll may clear.
 */
export function ReadFailed({ error, retry }: { error: unknown; retry(): void }) {
	if (codeOf(error) === "DEPLOYMENT_MISMATCH") return <p>{DEPLOYMENT_READ_MISMATCH}</p>
	return (
		<>
			<p>{WALLET_READ_FAILED}</p>
			<div className="mt-2">
				<ActionButton onClick={retry}>Try again</ActionButton>
			</div>
		</>
	)
}
