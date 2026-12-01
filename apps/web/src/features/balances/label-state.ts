import { AllowListError, HELD_LIST_CODES } from "../../data/errors"
import { labelView, listFailureView } from "../../data/labels"
import type { LabelCheck, Origin } from "../../data/stack-types"

/**
 * A label's state from its allow-list check, or why its list could not be checked; neither while the
 * check runs. A held failure goes before an earlier state: the adapter refuses every spend of that list
 * until a Check again, so nothing may offer one. A transient failure keeps the earlier state.
 */
export function labelStateOf(check: { data?: LabelCheck | undefined; error: unknown; isError: boolean }, origin: Origin) {
	const failure = check.error instanceof AllowListError ? check.error : check.isError ? new AllowListError("LIST_UNAVAILABLE") : null
	const state = failure && HELD_LIST_CODES.has(failure.code) ? null : (check.data?.state ?? null)
	const view = state ? labelView(origin, state) : failure ? listFailureView(failure.code) : null
	return { state, failure, view }
}
