import { useApp } from "../../app/context"
import { type LabelList, useShowMore } from "../../app/queries"
import type { AztecAddress } from "../../data/stack-types"
import { ActionButton } from "../../ui"

/** The cut notice's way on: 1,024 labels more per click, read again from the first, the rows shown staying meanwhile. */
export function ShowMore({ list, account }: { list: LabelList; account: AztecAddress }) {
	const { aztec } = useApp()
	const { more, phase } = useShowMore(aztec, list, account)
	return (
		<div className="mt-2 grid justify-items-start gap-1">
			<ActionButton
				data-testid="show-more"
				disabledReason={phase === "reading" ? "The labels listed stay until it ends." : undefined}
				onClick={more}
			>
				{phase === "reading" ? "Reading more labels…" : "Show more"}
			</ActionButton>
			{phase === "failed" ? (
				<p className="text-meta" role="alert">
					We could not read more labels. Try again.
				</p>
			) : null}
		</div>
	)
}
