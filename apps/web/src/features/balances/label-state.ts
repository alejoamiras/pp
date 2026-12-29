import { AllowListError, HELD_LIST_CODES } from "../../data/errors"
import { BOTH_SPENDS, type LabelSpends, labelView, listFailureView } from "../../data/labels"
import type { LabelCheck } from "../../data/stack-types"

/**
 * A label's state from its allow-list check, or why its list could not be checked; neither while the
 * check runs. A held failure goes before an earlier state: the adapter refuses every check of that list
 * until a later load gets past it, so nothing may offer a spend. So does a list not loaded, whose lists
 * the earlier state may have come from no longer. Any other failure keeps the earlier state. `spends` as
 * `labelView` takes it.
 */
export function labelStateOf(
	check: { data?: LabelCheck | undefined; error: unknown; isError: boolean },
	spends: LabelSpends = BOTH_SPENDS,
) {
	const failure = check.error instanceof AllowListError ? check.error : check.isError ? new AllowListError("LIST_UNAVAILABLE") : null
	const replaces = failure && (HELD_LIST_CODES.has(failure.code) || failure.code === "LIST_LOADING")
	const state = replaces ? null : (check.data?.state ?? null)
	const view = state ? labelView(state, spends) : failure ? listFailureView(failure.code, spends) : null
	return { state, failure, view }
}
