import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { aspLeaf } from "@pp/bridge-spec"
import { birthId, birthLabel, siloedBirthNullifier, siloedRequestCompletion, siloedRequestEphemeralNullifier } from "@pp/bridge-spec/birth"
import { type Chain, labelOf, type ModelBlock, type ModelTx } from "./chain"

export const TOKENS = [AztecAddress.fromBigIntUnsafe(0x7001n), AztecAddress.fromBigIntUnsafe(0x7002n)] as const
export const INTAKE = AztecAddress.fromBigIntUnsafe(0x0b1a2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8fn)
/** An intake this reader does not serve, as one before a rotation. */
const OTHER_INTAKE = AztecAddress.fromBigIntUnsafe(0x0e02n)
const OWNER = AztecAddress.fromBigIntUnsafe(0x1f2e3d4c5b6a79881726354453627180a9b8c7d6e5f40312233445566778899an)
const PAYER = AztecAddress.fromBigIntUnsafe(0x0e01n)
const AMOUNT = 1_000n

/** Small pools, so specs drawn at random share labels and commitments and build conflict groups. */
const secret = (i: number) => 0x5ec0n + BigInt(i)
const commitment = (i: number) => 0xc0n + BigInt(i)
const ephX = (i: number) => 0xe9n + BigInt(i)

export type ShieldSpec = { kind: "shield"; token: number; secrets: number[]; flaw: "none" | "label" | "debit" | "nullifier" | "reverted" }
/** `foreign` pays the first request under another intake; `ephemeral` leaves out the nullifier over its `E.x`. */
export type PaySpec = {
	kind: "pay"
	token: number
	payments: { commitment: number; eph: number }[]
	flaw: "none" | "completion" | "ephemeral" | "foreign" | "reverted"
}
export type TxSpec = ShieldSpec | PaySpec

const memo = new Map<string, Promise<bigint>>()
const once = (key: string, f: () => Promise<bigint>) => {
	const v = memo.get(key) ?? f()
	memo.set(key, v)
	return v
}

async function shieldTx(s: ShieldSpec, base: Omit<ModelTx, "success">): Promise<ModelTx> {
	const token = TOKENS[s.token % TOKENS.length] ?? TOKENS[0]
	const tx: ModelTx = { ...base, success: s.flaw !== "reverted" }
	for (const [i, n] of s.secrets.entries()) {
		const birthSecret = secret(n)
		const label = birthLabel({ token, owner: OWNER, amount: AMOUNT, birthSecret })
		tx.births.push({ label: s.flaw === "label" && i === 0 ? label + 1n : label, secret: birthSecret, owner: OWNER, amount: AMOUNT })
		if (s.flaw !== "debit") tx.debits.push({ birthId: birthId({ label, birthSecret }), owner: OWNER, amount: AMOUNT })
		const nullifier = await once(`b:${token}:${n}`, () => siloedBirthNullifier({ token, owner: OWNER, birthSecret }))
		if (s.flaw !== "nullifier") tx.nullifiers.push(nullifier)
	}
	return tx
}

async function payTx(s: PaySpec, base: Omit<ModelTx, "success">): Promise<ModelTx> {
	const token = TOKENS[s.token % TOKENS.length] ?? TOKENS[0]
	const tx: ModelTx = { ...base, success: s.flaw !== "reverted" }
	for (const [i, p] of s.payments.entries()) {
		const [c, x] = [commitment(p.commitment), ephX(p.eph)]
		const intake = s.flaw === "foreign" && i === 0 ? OTHER_INTAKE : INTAKE
		tx.paid.push({ commitment: c, payer: PAYER, amount: AMOUNT, ephX: x, intake })
		const completion = await once(`rc:${token}:${p.commitment}`, () => siloedRequestCompletion({ token, commitment: c }))
		if (s.flaw !== "completion") tx.nullifiers.push(completion)
		const ephemeral = await once(`re:${token}:${p.eph}`, () => siloedRequestEphemeralNullifier({ token, ephX: x }))
		if (s.flaw !== "ephemeral") tx.nullifiers.push(ephemeral)
	}
	return tx
}

let txCount = 0

/** A transaction built from `s`, with the real hashes the checks recompute; each call gets a fresh tx hash. */
export function buildTx(s: TxSpec): Promise<ModelTx> {
	const token = TOKENS[s.token % TOKENS.length] ?? TOKENS[0]
	const base = { hash: `0x7a${(++txCount).toString(16)}`, token, nullifiers: [], paid: [], debits: [], births: [] }
	if (s.kind === "shield") return shieldTx(s, base)
	return payTx(s, base)
}

/**
 * The leaves of every request in a conflict group on `top`'s chain, as the rules define one: a commitment with more
 * than one candidate payment, or a label that payments of more than one commitment derive.
 */
export function conflictLeaves(chain: Chain, top: ModelBlock): Set<bigint> {
	const blocks = chain.blocks(top, 1, top.number)
	return new Set(
		TOKENS.flatMap((token) =>
			grouped(
				token,
				blocks.flatMap((b) => b.txs.filter((tx) => tx.token.equals(token))),
			),
		),
	)
}

/** One token's grouped request leaves, from its transactions. */
function grouped(token: AztecAddress, txs: ModelTx[]): bigint[] {
	const payers = new Map<bigint, Set<string>>()
	const commitmentsOf = new Map<bigint, Set<bigint>>()
	const ours: { commitment: bigint; label: bigint }[] = []
	for (const tx of txs) {
		for (const p of tx.paid) {
			payers.set(p.commitment, (payers.get(p.commitment) ?? new Set()).add(tx.hash))
			if (!p.intake.equals(INTAKE)) continue
			const label = labelOf(token, p.ephX)
			commitmentsOf.set(label, (commitmentsOf.get(label) ?? new Set()).add(p.commitment))
			ours.push({ commitment: p.commitment, label })
		}
	}
	const many = (n: number | undefined) => (n ?? 0) > 1
	return ours.filter((o) => many(payers.get(o.commitment)?.size) || many(commitmentsOf.get(o.label)?.size)).map((o) => aspLeaf(o.label))
}
/** The candidate payments on `top`'s chain, one per token, commitment and transaction. */
export function paidCount(chain: Chain, top: ModelBlock): number {
	const seen = new Set<string>()
	for (const b of chain.blocks(top, 1, top.number)) {
		for (const tx of b.txs) for (const p of tx.paid) seen.add(`${tx.token}:${p.commitment}:${tx.hash}`)
	}
	return seen.size
}
