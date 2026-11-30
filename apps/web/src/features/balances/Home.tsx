import { useEffect, useState } from "react"
import { useApp } from "../../app/context"
import type { AztecAddress } from "../../data/stack-types"
import { ActionDialogs } from "../actions/ActionDialogs"
import { AztecPanel, type HomeAction } from "./AztecPanel"
import { PoolPanel } from "./PoolPanel"
import { StateKey } from "./StateKey"

/** Both sides at once: each panel shows its own connect state, so this is also the Connect screen. */
export function Home() {
	const { connection, aztecAccount } = useApp()
	const epoch = connection?.epoch
	// An action belongs to the connection that offered it; no later connection, even for the same account,
	// inherits its dialog. It keeps the account it was offered on, whatever is picked while it is open.
	const [opened, setOpened] = useState<{ action: HomeAction; epoch: number | undefined; account: AztecAddress } | null>(null)
	const action = opened !== null && opened.epoch === epoch ? opened : null
	useEffect(() => {
		if (opened && opened.epoch !== epoch) setOpened(null)
	}, [opened, epoch])
	return (
		<div className="@container">
			<div className="grid gap-4 @3xl:grid-cols-2 @3xl:items-start">
				<div className="grid gap-4">
					<PoolPanel />
					<StateKey />
				</div>
				<AztecPanel onAction={(a) => aztecAccount && setOpened({ action: a, epoch, account: aztecAccount })} />
			</div>
			{action ? <ActionDialogs account={action.account} action={action.action} onClose={() => setOpened(null)} /> : null}
		</div>
	)
}
