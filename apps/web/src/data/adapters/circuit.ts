import { PINNED_CIRCUITS, type PinnedCircuit } from "@pp/pool-client/circuits"

/** pool-client's one-input spend, which every bridge and the warm-up prove. */
export const PROVED_CIRCUIT = "transact_1x1"
/** pool-client's deposit, proved only where the build carries a deposit, which an operator's pool never does. */
export const DEPOSIT_CIRCUIT = "deposit"

function pinOf(circuit: string): PinnedCircuit {
	const pin = PINNED_CIRCUITS[circuit]
	if (!pin) throw new Error(`pool-client pins no ${circuit} circuit`)
	return pin
}

/** The spend's pins; with `DEPOSIT_PINS`, the only proving files the page fetches and `serve` hands out. */
export const PROVED_PINS: PinnedCircuit = pinOf(PROVED_CIRCUIT)
export const DEPOSIT_PINS: PinnedCircuit = pinOf(DEPOSIT_CIRCUIT)
