import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { aspLeaf, BN254_P } from "@pp/bridge-spec"
import {
	birthId,
	birthLabel,
	requestLabel,
	siloedBirthNullifier,
	siloedRequestCompletion,
	siloedRequestNullifier,
	siloedRequestValidity,
} from "@pp/bridge-spec/birth"
import { requestFieldsValid } from "../check"
import type { Chain, ModelBlock, ModelTx } from "./chain"

export const TOKENS = [AztecAddress.fromBigIntUnsafe(0x7001n), AztecAddress.fromBigIntUnsafe(0x7002n)] as const
export const INTAKE = AztecAddress.fromBigIntUnsafe(0x0b1a2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8fn)
const OWNER = AztecAddress.fromBigIntUnsafe(0x1f2e3d4c5b6a79881726354453627180a9b8c7d6e5f40312233445566778899an)
const PAYER = AztecAddress.fromBigIntUnsafe(0x0e01n)
const KEY_HASH = 0x4b11n
const AMOUNT = 1_000n

/** Small pools, so specs drawn at random share labels and commitments and build conflict groups. */
const secret = (i: number) => 0x5ec0n + BigInt(i)
const commitment = (i: number) => 0xc0n + BigInt(i)

export type ShieldSpec = { kind: "shield"; token: number; secrets: number[]; flaw: "none" | "label" | "debit" | "nullifier" | "reverted" }
export type OpenSpec = {
	kind: "open"
	token: number
	secret: number
	commitment: number
	flaw: "none" | "zero_secret" | "zero_key" | "out_of_range" | "validity" | "reverted"
}
export type PaySpec = { kind: "pay"; token: number; commitments: number[]; flaw: "none" | "completion" | "reverted" }
export type TxSpec = ShieldSpec | OpenSpec | PaySpec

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

async function openTx(s: OpenSpec, base: Omit<ModelTx, "success">): Promise<ModelTx> {
	const token = TOKENS[s.token % TOKENS.length] ?? TOKENS[0]
	const fields = {
		secret: s.flaw === "zero_secret" ? 0n : secret(s.secret),
		keyHash: s.flaw === "zero_key" ? 0n : KEY_HASH,
		commitment: s.flaw === "out_of_range" ? BN254_P + commitment(s.commitment) : commitment(s.commitment),
	}
	const tx: ModelTx = { ...base, success: s.flaw !== "reverted" }
	if (s.flaw === "zero_secret" || s.flaw === "zero_key" || s.flaw === "out_of_range") {
		tx.requests.push({ label: 0x1abe1n + BigInt(s.secret), ...fields })
		return tx
	}
	tx.requests.push({ label: requestLabel({ token, birthSecret: fields.secret }), ...fields })
	tx.nullifiers.push(await once(`rn:${token}:${s.secret}`, () => siloedRequestNullifier({ token, birthSecret: fields.secret })))
	const validity = await once(`rv:${token}:${s.commitment}`, () =>
		siloedRequestValidity({ token, commitment: fields.commitment, keyHash: KEY_HASH, intake: INTAKE }),
	)
	if (s.flaw !== "validity") tx.nullifiers.push(validity)
	return tx
}

async function payTx(s: PaySpec, base: Omit<ModelTx, "success">): Promise<ModelTx> {
	const token = TOKENS[s.token % TOKENS.length] ?? TOKENS[0]
	const tx: ModelTx = { ...base, success: s.flaw !== "reverted" }
	for (const n of s.commitments) {
		tx.paid.push({ commitment: commitment(n), payer: PAYER, amount: AMOUNT })
		const completion = await once(`rc:${token}:${n}`, () => siloedRequestCompletion({ token, commitment: commitment(n) }))
		if (s.flaw !== "completion") tx.nullifiers.push(completion)
	}
	return tx
}

let txCount = 0

/** A transaction built from `s`, with the real hashes the checks recompute; each call gets a fresh tx hash. */
export function buildTx(s: TxSpec): Promise<ModelTx> {
	const token = TOKENS[s.token % TOKENS.length] ?? TOKENS[0]
	const base = { hash: `0x7a${(++txCount).toString(16)}`, token, nullifiers: [], paid: [], debits: [], births: [], requests: [] }
	if (s.kind === "shield") return shieldTx(s, base)
	if (s.kind === "open") return openTx(s, base)
	return payTx(s, base)
}

/**
 * The leaves of every request in a conflict group on `top`'s chain, as the rules define one: a label or a
 * commitment named by more than one valid opening, or a commitment with more than one candidate payment.
 */
export function conflictLeaves(chain: Chain, top: ModelBlock): Set<bigint> {
	const blocks = chain.blocks(top, 1, top.number)
	return new Set(TOKENS.flatMap((token) => grouped(blocks.flatMap((b) => b.txs.filter((tx) => tx.token.equals(token))))))
}

/** One token's grouped request leaves, from its transactions. */
function grouped(txs: ModelTx[]): bigint[] {
	const openings = new Map<string, { label: bigint; commitment: bigint }>()
	for (const tx of txs) {
		for (const r of tx.requests.filter(requestFieldsValid))
			openings.set(`${tx.hash}:${r.label}:${r.secret}:${r.keyHash}:${r.commitment}`, r)
	}
	const payers = new Map<bigint, Set<string>>()
	for (const tx of txs) for (const p of tx.paid) payers.set(p.commitment, (payers.get(p.commitment) ?? new Set()).add(tx.hash))
	const count = (keys: bigint[]) => keys.reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map<bigint, number>())
	const labels = count([...openings.values()].map((o) => o.label))
	const commitments = count([...openings.values()].map((o) => o.commitment))
	const many = (n: number | undefined) => (n ?? 0) > 1
	return [...openings.values()]
		.filter((o) => many(labels.get(o.label)) || many(commitments.get(o.commitment)) || many(payers.get(o.commitment)?.size))
		.map((o) => aspLeaf(o.label))
}

/** The candidate payments on `top`'s chain, one per token, commitment and transaction. */
export function paidCount(chain: Chain, top: ModelBlock): number {
	const seen = new Set<string>()
	for (const b of chain.blocks(top, 1, top.number)) {
		for (const tx of b.txs) for (const p of tx.paid) seen.add(`${tx.token}:${p.commitment}:${tx.hash}`)
	}
	return seen.size
}
