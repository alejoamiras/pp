import { type AztecNode, createAztecNodeClient } from "@aztec-labs/aztec.js/node"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { makeBackoff, NoRetryError, retry } from "@aztec-labs/foundation/retry"

/**
 * How long one attempt at an Aztec node request may run, the body included, before it is aborted. An honest
 * node's largest answer to the client, a full block or an epoch's checkpoints (1 to 2 MB of JSON), arrives in
 * about 15 s at 1 Mbit/s; every other read is a few KB.
 */
export const NODE_REQUEST_DEADLINE_MS = 30_000

/** aztec.js's own schedule, in seconds, for retrying a failed node request: a hung one ends within 4 deadlines and 6 s. */
const RETRIES = [1, 2, 3]

type NodeFetch = NonNullable<NonNullable<Parameters<typeof createAztecNodeClient>[1]>["fetch"]>

/**
 * One node request, as aztec.js's default fetch makes it, but aborted at `deadlineMs`. Failures read as that
 * fetch's do: a 4xx or a refused retry as `NoRetryError`, anything else as a plain `Error` the retry repeats.
 */
async function attempt(host: string, body: unknown, extraHeaders: Record<string, string>, noRetry: boolean, deadlineMs: number) {
	const deadline = new AbortController()
	const timer = setTimeout(() => deadline.abort(new DOMException("node request deadline", "TimeoutError")), deadlineMs)
	let resp: Response
	let text: string
	try {
		resp = await fetch(host, {
			method: "POST",
			body: jsonStringify(body),
			headers: { "content-type": "application/json", ...extraHeaders },
			signal: deadline.signal,
		})
		text = await resp.text()
	} catch (err) {
		throw new Error(`Error fetching from host ${host}: ${err instanceof Error ? err.name : "unknown"}`)
	} finally {
		clearTimeout(timer)
	}
	let response: { error?: { message?: string } } | undefined
	try {
		response = JSON.parse(text)
	} catch {
		throw new Error(resp.ok ? "Failed to parse body as JSON" : resp.statusText)
	}
	if (!resp.ok) {
		const message = `Error ${resp.status} from server ${host}: ${response?.error?.message ?? JSON.stringify(response)}`
		throw noRetry || (resp.status >= 400 && resp.status < 500) ? new NoRetryError(message) : new Error(message)
	}
	return { response, headers: resp.headers }
}

/** aztec.js's node fetch with each attempt aborted at `deadlineMs`, so a node that never answers fails the read. */
export function deadlineFetch(deadlineMs = NODE_REQUEST_DEADLINE_MS): NodeFetch {
	return (host, body, extraHeaders = {}, noRetry = false) =>
		retry(() => attempt(host, body, extraHeaders, noRetry, deadlineMs), `JsonRpcClient request to ${host}`, makeBackoff(RETRIES))
}

/** The bridge client's Aztec node: every request has {@link NODE_REQUEST_DEADLINE_MS} per attempt. */
export const bridgeNode = (url: string): AztecNode => createAztecNodeClient(url, { fetch: deadlineFetch() })
