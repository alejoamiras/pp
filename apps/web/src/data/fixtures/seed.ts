/**
 * The fixture world's first state: the look board's example data (two pool notes, two private Aztec labels,
 * a shield's public note, a public balance, an allow list posted four minutes ago). Amounts are in base units of a 6-decimal
 * token. Labels and Aztec addresses are field elements, so each is below the BN254 modulus.
 */
import { type Address, checksumAddress, type Hash } from "viem"
import type { AztecAddress, PoolNoteStatus } from "../stack-types"
import type { Deployment } from "../ports"
import type { FixtureOp } from "./faults"

export const GENESIS = 1_767_225_600n
export const L1_BLOCK_SECONDS = 12n
/** An Aztec slot is 72 s, six Ethereum blocks; an Aztec block lands at each slot. */
export const L1_BLOCKS_PER_AZTEC_BLOCK = 6
export const DECIMALS = 6
const unit = (whole: number, cents = 0) => BigInt(whole) * 1_000_000n + BigInt(cents) * 10_000n

const field = (head: string, tail: string, fill: string) => `0x${head}${fill.repeat(64 - head.length - tail.length)}${tail}`
const az = (head: string, tail: string) => field(head, tail, "0") as AztecAddress
const eth = (lower: string) => checksumAddress(lower as Address)

/** The pool asset every fixture note is in, and the token the fixture deposit mints. */
export const FIXTURE_ASSET: Address = "0x00000000000000000000000000000000000a55e7"

export const ACCOUNTS = {
	owner: eth("0x7a3e5c0de1b2a3c4d5e6f708192a3b4c5d6e91cd"),
	sender: eth("0x51c0ffee00a1b2c3d4e5f60718293a4b5c6de2a4"),
	aztec: az("1c4f", "e9b4"),
	/** Shared only after `shareSecondAccount`; a Grumpkin x, so it can receive notes. */
	aztec2: az("2b7d", "a7c2"),
}

export function fixtureDeployment(chainId: number): Deployment {
	const portal = eth("0x9047a1000000000000000000000000000000b1d9")
	const hub = az("0a1b", "4b1d")
	return {
		id: `${chainId}:${portal}:${hub}`.toLowerCase(),
		chainId,
		stage: "2e",
		portal,
		hub,
		token: az("0b2c", "70c3"),
		sponsoredFpc: az("0c3d", "f9c0"),
		decimals: DECIMALS,
		symbol: "USDC",
	}
}

export const LABELS = {
	bridgeable: BigInt(field("2f9c", "a41e", "5")),
	pending: BigInt(field("08b1d", "07f3", "6")),
	active: BigInt(field("05e07", "c3d8", "7")),
	shielded: BigInt(field("091aa", "2b6f", "8")),
	revoked: BigInt(field("03d42", "f810", "9")),
}

export interface FixtureNote {
	commitment: bigint
	label: bigint
	value: bigint
	status: PoolNoteStatus
}
export interface AztecNote {
	owner: AztecAddress
	label: bigint
	value: bigint
}
export interface FixtureBridge {
	id: string
	owner: Address
	note: bigint
	nullifier: bigint
	recipient: AztecAddress
	label: bigint
	amount: bigint
	l1TxHash?: `0x${string}`
	/**
	 * `pending`: journalled before the Ethereum send, with no hash yet; `sent`: the wallet returned a hash
	 * that is not mined. Both live in this device's journal only.
	 */
	state: "pending" | "sent" | "mined" | "reverted" | "claimed"
	minedAtAztecBlock: number
	/** Dropped from this device's journal; still on chain for `recover` once mined. */
	forgotten?: true
}
export interface FixtureExit {
	deployment: string
	l2TxHash: `0x${string}`
	messageIndexInTx: number
	kind: "ragequit" | "public"
	payee: Address
	amount: bigint
	label: bigint
	readyAtAztecBlock: number
	settledTx?: `0x${string}`
}

/** A payment request as the fixture token and its opener's wallet hold it. */
export interface FixtureRequest {
	owner: AztecAddress
	commitment: bigint
	key: bigint
	/** The birth label the paid note carries. */
	label: bigint
	/**
	 * Opens `commitment` for `owner` under `fixtureCommitment`. Absent in a world stored before it was
	 * kept, whose request then lists no code.
	 */
	randomness?: bigint
	/** The opening's ephemeral key's x-coordinate. Absent in a world stored before it was kept, whose request then lists no code. */
	ephX?: bigint
	/** The account whose wallet lists the request's event; `owner` when absent. */
	deliveredTo?: AztecAddress
	txHash: `0x${string}`
	/** `block` is where the payment landed; a world stored before it was kept reads its payment as final. */
	paid?: { payer: AztecAddress; amount: bigint; block?: number }
}

export interface WorldState {
	v: 1
	l1Block: number
	/** The deployment's chain; a stored world for another chain is discarded. */
	chainId: number
	/** The chain the fixture Ethereum wallet is on. */
	walletChain: number
	selected: "owner" | "sender"
	notes: FixtureNote[]
	aztecNotes: AztecNote[]
	/** Shield births and paid requests: the token's `public_notes`, which no protected spend selects. Absent in a world stored before them. */
	publicNotes?: AztecNote[]
	publicBalances: { owner: AztecAddress; amount: bigint }[]
	bridges: FixtureBridge[]
	exits: FixtureExit[]
	/** Absent in a world stored before requests existed. */
	requests?: FixtureRequest[]
	allowList: {
		sequence: bigint
		rootTime: bigint
		l1Block: bigint
		pool: bigint[]
		birth: bigint[]
		pendingBirths: bigint[]
		/** The registry's poster was replaced: the record reads cleared, the lists kept for the next post. */
		cleared?: boolean
		/** The registry's birth intake is zero: the token refuses shields, openings and payments. */
		intakePaused?: boolean
	}
	faults: { fail: { op: FixtureOp; code: string }[]; reprove: string[]; hang: FixtureOp[] }
	counter: number
	sent: { l1: number; aztec: number }
	declineNextGrant: boolean
	/** Every later connect shares `ACCOUNTS.aztec2` after `ACCOUNTS.aztec`. */
	shareSecond?: boolean
	/** Every later connect's answer leaves out `data`, so the grant allows no private event read. */
	withholdEvents?: boolean
	/** Which of each Ethereum account's two keys the keystore holds, by lower-case address; an account absent here is registered. */
	keystore?: Record<string, { authPolicy: boolean; viewingKey: boolean }>
	/** Each Ethereum account's ETH in wei, by lower-case address; an account absent here holds 1 ETH. */
	ethBalance?: Record<string, bigint>
	/** The owner's pool-asset balance on Ethereum and its allowance to the entrypoint; absent reads as none of either. */
	poolAsset?: { balance: bigint; allowance: bigint }
	/** An operator's pool, as pool1: sessions offer no deposit. */
	operator?: true
	/** Deposit transactions sent under `PENDING`, and replacements under `SPED_UP`, which the Ethereum read endpoint holds unmined until they drop. */
	pendingTxs?: Hash[]
	/** How many of the owner's transactions are mined: each done or reverted deposit step, and each `mineOwnerTx`. */
	ownerMined?: number
	/** A deposit step's wallet request waits after the handoff, its prompt open, until `answerDeposits`. */
	depositsHeld?: boolean
	/** A deposit step waits before its handoff, as the adapter's reads before each prompt, until `releaseHandoffs`. */
	handoffsHeld?: boolean
	/** The code every enclave signer check fails with, on a page whose source has a signer; unset, each passes. */
	signerFails?: string
}

export function seedWorld(chainId: number): WorldState {
	const a = ACCOUNTS.aztec
	return {
		v: 1,
		l1Block: 0,
		chainId,
		walletChain: chainId,
		selected: "owner",
		notes: [
			{ commitment: 0x1001n, label: LABELS.bridgeable, value: unit(100), status: "approved" },
			{ commitment: 0x1002n, label: LABELS.pending, value: unit(25), status: "pending" },
		],
		aztecNotes: [
			{ owner: a, label: LABELS.active, value: unit(25) },
			{ owner: a, label: LABELS.active, value: unit(15) },
			{ owner: a, label: LABELS.revoked, value: unit(6) },
		],
		publicNotes: [{ owner: a, label: LABELS.shielded, value: unit(12, 50) }],
		publicBalances: [{ owner: a, amount: unit(15) }],
		bridges: [],
		exits: [],
		allowList: {
			sequence: 128n,
			rootTime: GENESIS - 240n,
			l1Block: 0n,
			pool: [LABELS.bridgeable, LABELS.active],
			birth: [],
			pendingBirths: [LABELS.shielded],
		},
		faults: { fail: [], reprove: [], hang: [] },
		counter: 0,
		sent: { l1: 0, aztec: 0 },
		declineNextGrant: false,
	}
}
