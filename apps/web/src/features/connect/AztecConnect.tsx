import { useApp } from "../../app/context"
import { type AztecConnection, accountName } from "../../data/wallet/types"
import { AccountTag, ActionButton, CopyButton } from "../../ui"
import { ConnectDialog } from "./ConnectDialog"

/** The connection's accounts; with more than one, each is a toggle that picks the account the page acts as. */
function Accounts({ connection }: { connection: AztecConnection }) {
	const { aztecAccount, selectAztecAccount } = useApp()
	const [only] = connection.accounts
	if (connection.accounts.length === 1 && only) {
		return (
			<div data-testid="aztec-account" data-address={only} data-selected="">
				<AccountTag name={accountName(connection, only)} address={only} />
			</div>
		)
	}
	return (
		<fieldset className="flex min-w-0 flex-wrap gap-1.5">
			<legend className="sr-only">Aztec accounts</legend>
			{connection.accounts.map((a) => (
				<button
					key={a}
					type="button"
					data-testid="aztec-account"
					data-address={a}
					data-selected={a === aztecAccount ? "" : undefined}
					aria-pressed={a === aztecAccount}
					onClick={() => selectAztecAccount(a)}
					className="flex min-w-0 cursor-pointer rounded-control border-2 border-transparent p-0.5 aria-pressed:border-ink focus-visible:outline-2 focus-visible:outline-ink"
				>
					<AccountTag name={accountName(connection, a)} address={a} />
				</button>
			))}
		</fieldset>
	)
}

function Connected({ connection, onDisconnect }: { connection: AztecConnection; onDisconnect(): void }) {
	const { aztecAccount } = useApp()
	return (
		<div className="flex flex-col items-start gap-3">
			<p className="text-ink-2">
				Connected to{" "}
				<span data-testid="aztec-wallet-name" className="font-semibold text-ink">
					{connection.walletName}
				</span>
				{connection.accounts.length > 1 ? ". Pick the account this page acts as." : null}
			</p>
			<Accounts connection={connection} />
			<div className="flex flex-wrap gap-2">
				{aztecAccount ? <CopyButton text={aztecAccount}>Copy address</CopyButton> : null}
				<ActionButton data-testid="disconnect-button" onClick={onDisconnect}>
					Disconnect
				</ActionButton>
			</div>
		</div>
	)
}

/** The Aztec wallet: a connect button, or the connected wallet and its accounts; the dialog runs the flow. */
export function AztecConnect() {
	const { connect, connection } = useApp()
	return (
		<>
			{connection ? (
				<Connected connection={connection} onDisconnect={() => void connect.close()} />
			) : (
				<div className="grid justify-items-start gap-3">
					<p className="text-ink-2">Connect the Aztec wallet that will hold your bridged funds.</p>
					<ActionButton variant="primary" data-testid="connect-button" onClick={() => void connect.start()}>
						Connect Aztec wallet
					</ActionButton>
				</div>
			)}
			<ConnectDialog
				step={connect.step}
				onChoose={(o) => void connect.choose(o)}
				onAnswer={connect.answerEmoji}
				onRetry={() => void connect.start()}
				onClose={() => void connect.close()}
			/>
		</>
	)
}
