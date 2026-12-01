import { type ComponentPropsWithoutRef, type ReactNode, useState } from "react"

type Props = Omit<ComponentPropsWithoutRef<"details">, "open" | "onToggle" | "title" | "className"> & {
	title: string
	children: ReactNode
}

/**
 * A titled section the user can fold, open at first. A native `<details>`: its summary is a keyboard
 * control whose state the browser announces. Only the marker turns, and not under reduced motion.
 */
export function Disclosure({ title, children, ...rest }: Props) {
	const [open, setOpen] = useState(true)
	return (
		<details {...rest} open={open} onToggle={(e) => setOpen(e.currentTarget.open)} className="group">
			<summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded-control text-cap font-bold tracking-[0.06em] text-ink-3 uppercase focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink [&::-webkit-details-marker]:hidden">
				<span aria-hidden="true" className="inline-block transition-transform group-open:rotate-90 motion-reduce:transition-none">
					▸
				</span>
				{title}
			</summary>
			<div className="mt-2">{children}</div>
		</details>
	)
}
