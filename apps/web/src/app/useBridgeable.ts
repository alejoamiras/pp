import { keepPreviousData, useQuery } from "@tanstack/react-query"
import { useApp } from "./context"
import { POOL_KEY, usePool } from "./queries"

/**
 * The main form's figure and the notes it leaves out, read again after each pool read: the driver
 * takes its busy notes from that read's reconciliation, so the figure is never older than the pool
 * list. The last figure stays on screen while the next one is read.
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
