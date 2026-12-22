import type { PauseError } from "@pp/bridge-core/deploy"

/** The `pause-failed` line: what the owner acts on, and, for a run that gave up, every hash it signed. */
export function failedLine(factory: string, e: PauseError): Record<string, string | number> {
	return {
		factory,
		code: e.code,
		nonce: e.nonce,
		...(e.hash ? { hash: e.hash } : {}),
		...(e.reason ? { reason: e.reason } : {}),
		...(e.signed?.length ? { signed: e.signed.join(" ") } : {}),
	}
}
