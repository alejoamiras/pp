import { useEffect, useState } from "react"
import { ActionButton } from "./ActionButton"

const SHOWN_MS = 2000

/**
 * Copies `text` to the clipboard and says how it went for two seconds, in a status beside the button
 * so the button keeps its name. The clipboard is refused outside a secure context or without the
 * page's focus, so a failure is shown, never swallowed; a new `text` clears the last result.
 */
export function CopyButton({ text, children }: { text: string; children: string }) {
	const [result, setResult] = useState<"Copied" | "Copy failed" | null>(null)
	// biome-ignore lint/correctness/useExhaustiveDependencies: a result belongs to the text it copied.
	useEffect(() => setResult(null), [text])
	useEffect(() => {
		if (result === null) return
		const t = setTimeout(() => setResult(null), SHOWN_MS)
		return () => clearTimeout(t)
	}, [result])
	const copy = () => {
		if (!navigator.clipboard) return setResult("Copy failed")
		navigator.clipboard.writeText(text).then(
			() => setResult("Copied"),
			() => setResult("Copy failed"),
		)
	}
	return (
		<span className="inline-flex items-center gap-2">
			<ActionButton onClick={copy}>{children}</ActionButton>
			<span role="status" className="text-meta text-ink-3">
				{result}
			</span>
		</span>
	)
}
