/**
 * Fee Juice top-ups for an L2 address: mint the fee asset from the rollup's open handler, deposit it
 * through the Fee Juice portal, and claim it on L2. The claim secret is journaled before the deposit is
 * sent, so a run that dies between the two can always claim: the portal has no cancel.
 */
import { randomBytes } from "node:crypto"
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { withFileLock } from "@pp/run-isolation/lock"
import { type Address, type Hash, type Hex, isAddressEqual, parseAbi, type PublicClient } from "viem"
import { GuardError } from "./guards"

export const FEE_ASSET_HANDLER_ABI = parseAbi([
	"function mint(address _recipient)",
	"function mintAmount() view returns (uint256)",
	"function FEE_ASSET() view returns (address)",
])

export const FEE_JUICE_PORTAL_ABI = parseAbi([
	"function depositToAztecPublic(bytes32 _to, uint256 _amount, bytes32 _secretHash) returns (bytes32, uint256)",
	"event DepositToAztecPublic(bytes32 indexed to, uint256 amount, bytes32 secretHash, bytes32 key, uint256 index)",
	"function UNDERLYING() view returns (address)",
	"function INBOX() view returns (address)",
	"function L2_TOKEN_ADDRESS() view returns (bytes32)",
	"function ROLLUP() view returns (address)",
	"function VERSION() view returns (uint256)",
])

const ROLLUP_FEE_ABI = parseAbi(["function getFeeAssetPortal() view returns (address)", "function getFeeAsset() view returns (address)"])
const FEE_TOKEN_ABI = parseAbi(["function minters(address) view returns (bool)"])

/** 20 mints, 20,000 Fee Juice at today's mint amount, unless argv says otherwise. */
export const DEFAULT_MINTS = 20
/** Above this a count needs `--many`, so a slipped digit cannot mint for an hour. */
export const MINTS_WITHOUT_FLAG = 100
const MINTS_CEILING = 1000

/**
 * The number of mints argv asks for.
 * @throws GuardError `argv` for anything but a whole number from 1 to 100, or to 1000 with `many`
 */
export function mintCount(value: string | undefined, many: boolean): number {
	if (value === undefined) return DEFAULT_MINTS
	if (!/^[1-9]\d*$/.test(value)) throw new GuardError("argv", `--mints takes a whole number of mints, not ${value}`)
	const n = Number(value)
	if (n > MINTS_CEILING) throw new GuardError("argv", `--mints ${n} is past the ceiling of ${MINTS_CEILING}`)
	if (n > MINTS_WITHOUT_FLAG && !many) throw new GuardError("argv", `--mints ${n} is above ${MINTS_WITHOUT_FLAG}; add --many to mean it`)
	return n
}

/**
 * The L2 recipient argv names: `sponsor` is the file's SponsoredFPC, which must be the canonical one
 * `canonical` derives; anything else must be a nonzero field element, since the portal hashes any 32 bytes
 * into a message that no claim can then consume.
 * @throws GuardError `argv` for a malformed, zero, out-of-field, off-curve or missing recipient, `contracts` for a file's FPC that is not the canonical one
 */
export async function recipientOf(value: string | undefined, fpc: Hex, canonical: () => Promise<string>): Promise<Hex> {
	if (value === undefined) throw new GuardError("argv", "--to takes `sponsor` or a 32-byte L2 address")
	if (value === "sponsor") {
		const want = await canonical()
		if (BigInt(want) !== BigInt(fpc))
			throw new GuardError("contracts", `the file's FPC ${fpc} is not the canonical SponsoredFPC ${want}`)
		return fpc.toLowerCase() as Hex
	}
	if (!/^0x[0-9a-fA-F]{64}$/.test(value)) throw new GuardError("argv", `--to ${value} is neither \`sponsor\` nor a 32-byte L2 address`)
	if (BigInt(value) === 0n || BigInt(value) >= Fr.MODULUS)
		throw new GuardError("argv", `--to ${value} is zero or outside the Aztec field`)
	// FeeJuice credits any word, and one with no point on the curve is no account or contract's address.
	if (!(await AztecAddress.fromStringUnsafe(value).isValid()))
		throw new GuardError("argv", `--to ${value} is not an address any account or contract can have`)
	return value.toLowerCase() as Hex
}

/** What the node's info says of the fee contracts. */
export function nodeFeeAddresses(a: {
	feeJuicePortalAddress: { toString(): string }
	feeJuiceAddress: { toString(): string }
	feeAssetHandlerAddress?: { toString(): string }
}): NodeFeeAddresses {
	const handler = a.feeAssetHandlerAddress?.toString()
	return {
		feeJuicePortal: a.feeJuicePortalAddress.toString() as Address,
		feeJuice: a.feeJuiceAddress.toString() as Address,
		...(handler && BigInt(handler) !== 0n && { feeAssetHandler: handler as Address }),
	}
}

/** The L1 contracts of a top-up, each read from a getter, never from a constant. */
export type FeeContracts = { portal: Address; fee: Address; handler: Address; inbox: Address; mintAmount: bigint }

/** What the node says of the same contracts; absent on a fork, which has no node of its own. */
export type NodeFeeAddresses = { feeJuicePortal: Address; feeJuice: Address; feeAssetHandler?: Address }

const same = (name: string, got: Address, want: Address, source: string) => {
	if (!isAddressEqual(got, want)) throw new GuardError("contracts", `${name} is ${got}, ${source} names ${want}`)
}

/**
 * The portal from the rollup, the fee asset from the portal, and the handler from the node, else from
 * argv on a fork; each checked against every other source that names it: the rollup and the node for the
 * portal and asset, the file for the Inbox and for the portal's rollup and version, the protocol's FeeJuice
 * for the portal's L2 token, and the asset's minter list and the handler's own asset for the handler.
 * @throws GuardError `contracts` on any disagreement or a handler from nowhere
 */
export async function feeContracts(
	l1: PublicClient,
	file: { rollup: Address; inbox: Address; rollupVersion: number },
	l2FeeJuice: Hex,
	node?: NodeFeeAddresses,
	handlerArg?: Address,
): Promise<FeeContracts> {
	const read = <T>(address: Address, abi: readonly unknown[], functionName: string, args: unknown[] = []) =>
		l1.readContract({ address, abi: abi as never, functionName, args } as never) as Promise<T>
	const portal = await read<Address>(file.rollup, ROLLUP_FEE_ABI, "getFeeAssetPortal")
	const [fee, rollupFee, inbox, l2Token, portalRollup, version] = await Promise.all([
		read<Address>(portal, FEE_JUICE_PORTAL_ABI, "UNDERLYING"),
		read<Address>(file.rollup, ROLLUP_FEE_ABI, "getFeeAsset"),
		read<Address>(portal, FEE_JUICE_PORTAL_ABI, "INBOX"),
		read<Hex>(portal, FEE_JUICE_PORTAL_ABI, "L2_TOKEN_ADDRESS"),
		read<Address>(portal, FEE_JUICE_PORTAL_ABI, "ROLLUP"),
		read<bigint>(portal, FEE_JUICE_PORTAL_ABI, "VERSION"),
	])
	same("the rollup's fee asset", rollupFee, fee, "the portal")
	same("the portal's Inbox", inbox, file.inbox, "the file")
	same("the portal's rollup", portalRollup, file.rollup, "the file")
	if (version !== BigInt(file.rollupVersion))
		throw new GuardError("contracts", `the portal's version is ${version}, the file names ${file.rollupVersion}`)
	if (BigInt(l2Token) !== BigInt(l2FeeJuice))
		throw new GuardError("contracts", `the portal credits ${l2Token}, not FeeJuice ${l2FeeJuice}`)
	if (node) {
		same("the rollup's fee asset portal", portal, node.feeJuicePortal, "the node")
		same("the portal's fee asset", fee, node.feeJuice, "the node")
	}
	const handler = node?.feeAssetHandler ?? handlerArg
	if (!handler) throw new GuardError("contracts", "no fee asset handler: the node names none, and on a fork argv must")
	if (node?.feeAssetHandler && handlerArg) same("--fee-asset-handler", handlerArg, node.feeAssetHandler, "the node")
	const [handlerFee, minter, mintAmount] = await Promise.all([
		read<Address>(handler, FEE_ASSET_HANDLER_ABI, "FEE_ASSET"),
		read<boolean>(fee, FEE_TOKEN_ABI, "minters", [handler]),
		read<bigint>(handler, FEE_ASSET_HANDLER_ABI, "mintAmount"),
	])
	same("the handler's asset", handlerFee, fee, "the portal")
	if (!minter) throw new GuardError("contracts", `${handler} is not a minter of the fee asset ${fee}`)
	if (mintAmount === 0n) throw new GuardError("contracts", `${handler} mints nothing`)
	return { portal, fee, handler, inbox, mintAmount }
}

/** The chain, portal and deployer a journal belongs to, so another deployment file never resumes it. */
export type JournalBinding = { chainId: number; portal: Address; deployer: Address }

/** One top-up in flight. The secret claims it; the message content binds `to` and `amount`. */
export type TopUpJournal = JournalBinding & {
	to: Hex
	mints: number
	amount: string
	secret: Hex
	secretHash: Hex
	/** The deployer's nonce the deposit is sent at, so at most one deposit for this secret can land. */
	depositNonce: number
	/** A block before the deposit, where the search for its event starts. */
	fromBlock: string
	deposit?: { txHash: Hash; key: Hex; index: string; block: string }
	/** `landed` once the node showed the message consumed at a checkpointed block; no hash when another sender claimed it. */
	claim?: { txHash?: Hex; landed: boolean }
}

/**
 * The journal's path under `root`: one per chain, portal and deployer, whatever deployment file names them, so
 * switching between generation files never starts a second top-up. Creates its directory, mode 700.
 */
export function journalPath(root: string, run: string, b: JournalBinding): string {
	const dir = join(root, run, `${b.chainId}-${b.portal}-${b.deployer}`.toLowerCase())
	mkdirSync(dir, { recursive: true, mode: 0o700 })
	chmodSync(dir, 0o700)
	return join(dir, "journal.json")
}

/** A field element as `Fr.toString()` writes it, the only form a run journals its secret and secret hash in. */
const WORD = /^0x[0-9a-f]{64}$/

/**
 * The secret and its hash are checked before anything reads them: the secret is registered for redaction,
 * whose patterns are built from it.
 * @returns the journal at `path`, or `undefined` when there is none
 * @throws GuardError `journal` for a secret or secret hash that is not lower-case 0x-prefixed 32-byte hex,
 *   naming neither value
 */
export function readJournal(path: string): TopUpJournal | undefined {
	if (!existsSync(path)) return undefined
	const j = JSON.parse(readFileSync(path, "utf8")) as TopUpJournal | null
	for (const k of ["secret", "secretHash"] as const) {
		const v = j?.[k]
		if (typeof v !== "string" || !WORD.test(v))
			throw new GuardError(
				"journal",
				`${path}'s ${k} is not lower-case 0x-prefixed 32-byte hex: the file changed after a run wrote it, and nothing is sent from it`,
			)
	}
	return j as TopUpJournal
}

/**
 * Replaces the journal whole and durably before it returns, so a send that follows can never outlive the
 * record of its secret: a crash, even of the host, leaves the old journal or the new one, never half of either.
 */
export function writeJournal(path: string, j: TopUpJournal): void {
	const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
	const fd = openSync(tmp, "wx", 0o600)
	try {
		try {
			writeFileSync(fd, `${JSON.stringify(j, null, "\t")}\n`)
			fsyncSync(fd)
		} finally {
			closeSync(fd)
		}
		renameSync(tmp, path)
	} catch (e) {
		rmSync(tmp, { force: true })
		throw e
	}
	const dir = openSync(dirname(path), "r")
	try {
		fsyncSync(dir)
	} finally {
		closeSync(dir)
	}
}

/** How long a holder's lock may go unrenewed before another host's run takes it; a run on this host takes a dead holder's at once. */
const JOURNAL_LOCK_STALE_MS = 120_000
/** Long enough to retry once a dead holder's lock is reclaimed: the reclaim itself returns without the lock. */
const JOURNAL_LOCK_WAIT_MS = 1_000

/**
 * Runs `fn` holding the journal's lock, so two runs never read the same journal and both send.
 * @throws GuardError `journal` while another run holds it
 */
export async function withJournalLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
	const held = await withFileLock(`${path}.lock`, { staleMs: JOURNAL_LOCK_STALE_MS, waitMs: JOURNAL_LOCK_WAIT_MS }, fn)
	if (!held) throw new GuardError("journal", `another fund-sponsor run holds ${path}.lock; rerun once it ends`)
	return held.value
}

/** Moves a finished or void journal aside under `tag`, so the next top-up starts its own. */
export function archiveJournal(path: string, tag: string): string {
	const to = `${path.replace(/\.json$/, "")}-${tag}.json`
	renameSync(path, to)
	return to
}
