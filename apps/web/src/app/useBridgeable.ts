import { keepPreviousData, useQuery } from "@tanstack/react-query"
import { useApp } from "./context"
import { POOL_KEY, usePool } from "./queries"

/**
 * The main form's figure and the notes no amount picks, read again after each pool read, whose
 * reconciliation gives the driver its busy notes. The last figure stays on screen while the next is
 * read, so the form's preview can lag the pool; `submitBatch` compares the picks it was shown with the
 * live selection before any proof.
 */
export function useBridgeable() {
	const { eth, connection, bridge } = useApp()
	const session = eth.status.kind === "in" ? eth.status.session : null
	const pool = usePool(session, connection?.accounts ?? [], bridge.submitting)
	return useQuery({
		queryKey: [POOL_KEY, "bridgeable", session?.owner ?? null, pool.dataUpdatedAt],
		queryFn: bridge.bridgeable,
		enabled: session !== null && pool.isSuccess,
		placeholderData: keepPreviousData,
		staleTime: Number.POSITIVE_INFINITY,
		refetchInterval: false,
		retry: false,
	})
}
