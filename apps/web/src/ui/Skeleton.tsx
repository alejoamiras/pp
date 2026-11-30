import type { ReactNode } from "react"

/** A grey block in place of content still being read: a pill for text and chips, a `box` for a button. */
export function Bone({ className, box = false }: { className: string; box?: boolean }) {
	const shape = box ? "rounded-control" : "rounded-full"
	return <span className={`block animate-pulse bg-track motion-reduce:animate-none ${shape} ${className}`} />
}

/**
 * A list on its first read: a visible status line, which still says it under reduced motion when the
 * blocks stand still, then one placeholder row shaped like the list's own, since most lists hold zero or
 * one row and a taller placeholder would collapse when they land.
 */
export function Loading({ status, children }: { status: string; children: ReactNode }) {
	return (
		<div aria-busy="true" data-testid="loading" className="grid gap-2">
			<p role="status" className="text-meta text-ink-2">
				{status}
			</p>
			<ul aria-hidden="true" className="grid gap-2">
				{children}
			</ul>
		</div>
	)
}

/**
 * A placeholder in a list row's box, at its measured heights: `lead` (a label chip by default) and an
 * amount, then a badge and its line, then the row's own `children`.
 */
export function SkeletonRow({ lead = "h-[30px] w-[132px]", children }: { lead?: string; children?: ReactNode }) {
	return (
		<li data-testid="skeleton-row" className="grid gap-2 rounded-row border border-edge bg-glass-2 px-3 py-2.5">
			<div className="flex items-center justify-between gap-2.5">
				<Bone className={lead} />
				<Bone className="h-6 w-24" />
			</div>
			<div className="flex h-[19px] items-center gap-2">
				<Bone className="h-[19px] w-20" />
				<Bone className="h-3 w-36" />
			</div>
			{children}
		</li>
	)
}
