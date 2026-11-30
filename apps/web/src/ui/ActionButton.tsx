import { type ComponentPropsWithRef, useId } from "react"
import { tv } from "tailwind-variants/lite"

const button = tv({
	base: "inline-flex cursor-pointer items-center gap-[7px] rounded-control border px-[11px] py-2 text-meta leading-none font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink",
	variants: {
		variant: {
			primary: "border-transparent bg-action text-action-ink enabled:hover:opacity-90",
			secondary: "border-edge bg-transparent text-ink enabled:hover:bg-glass-2",
		},
		block: { true: "w-full justify-between text-left", false: "w-fit" },
		/** Input the form still needs reads as a calm fill; a closed action keeps the dashed outline. Exclusive: lite does not merge. */
		prompt: {
			true: "disabled:cursor-default disabled:border-transparent disabled:bg-tone-wait-bg disabled:text-ink-2",
			false: "disabled:cursor-not-allowed disabled:border-dashed disabled:border-edge disabled:bg-transparent disabled:text-ink-3",
		},
	},
})

type Props = Omit<ComponentPropsWithRef<"button">, "disabled" | "className" | "type"> & {
	variant?: "primary" | "secondary"
	/** Disables the button and says why in visible text tied to it by `aria-describedby`, never only in a tooltip. */
	disabledReason?: string
	/**
	 * The id of visible text elsewhere that already says why, for buttons that share one reason; the
	 * reason is then not repeated under this button.
	 */
	sharedReasonId?: string
	/**
	 * What the user still has to enter, said on the button in place of its label ("Enter an amount"); it
	 * disables the button. `disabledReason` wins: a closed action says why under the button, not on it.
	 */
	prompt?: string
	/** A short marker after the text, such as "public" on an exit that reveals the label. */
	tag?: string
	/** Full width, for a list of choices. */
	block?: boolean
}

export function ActionButton({
	variant = "secondary",
	disabledReason,
	sharedReasonId,
	prompt,
	tag,
	block = false,
	children,
	...rest
}: Props) {
	const ownId = useId()
	const disabled = disabledReason !== undefined
	const prompting = !disabled && prompt !== undefined
	const reasonId = sharedReasonId ?? ownId
	const element = (
		<button
			type="button"
			{...rest}
			disabled={disabled || prompting}
			aria-describedby={disabled ? reasonId : rest["aria-describedby"]}
			className={button({ variant, block, prompt: prompting })}
		>
			{prompting ? prompt : children}
			{tag && !prompting ? (
				<span className="rounded-tag bg-tone-attn-bg px-[5px] py-[3px] font-mono text-[10px] leading-none font-semibold text-tone-attn">
					{tag}
				</span>
			) : null}
		</button>
	)
	if (!disabled || sharedReasonId) return element
	return (
		<span className="inline-flex flex-col items-start gap-1">
			{element}
			<span id={reasonId} className="text-xs text-ink-3">
				{disabledReason}
			</span>
		</span>
	)
}
