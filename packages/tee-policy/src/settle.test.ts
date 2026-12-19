import { ARCHIVE_HEIGHT } from "@aztec-labs/constants"
import { flipSignature } from "@aztec-labs/foundation/crypto/secp256k1-signer"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { Signature } from "@aztec-labs/foundation/eth-signature"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { exitIdOf } from "@pp/bridge-spec/cosign"
import { describe, expect, it } from "vitest"
import { SYNTHETIC_CORE as CORE, settleWorld, type WorldChange } from "../fixtures/synthetic"
import type { SettleRequestV2 } from "./policy-signer"
import { SETTLE_REFUSALS, type SettleRefusal } from "./refusals"
import { SettleRequestV2Schema } from "./requests"
import { checkSettle } from "./settle"

type Hex = `0x${string}`

/** `path` with its first sibling changed, so it folds to another root. */
const bump = (path: readonly Fr[]) => [path[0]!.add(Fr.ONE), ...path.slice(1)] as never

/** The other signature of the same key over the same digest: `s → n − s`, `v` flipped. */
const malleated = (h: Hex) => flipSignature(Signature.fromString(h)).toString() as Hex

/** One derived negative: a change to the coherent world, or to the request it makes. */
type Negative = { code: SettleRefusal; why: string; world?: WorldChange; request?: (r: SettleRequestV2) => SettleRequestV2 }
/** A code no request can be refused with yet, and why. */
type Pending = { code: SettleRefusal; pending: string }

/** BN254's modulus: no Aztec address is this large. */
const P = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n

const CASES: (Negative | Pending)[] = [
	{
		code: "S2_LINK_MALFORMED",
		why: "core's token is no Aztec address",
		request: (r) => ({ ...r, core: { ...r.core, token: `0x${P.toString(16).padStart(64, "0")}` } }),
	},
	{
		code: "S2_LINK_MALFORMED",
		why: "core's chain id is larger than Aztec's actors hold",
		request: (r) => ({ ...r, core: { ...r.core, chainId: BigInt(Number.MAX_SAFE_INTEGER) + 1n } }),
	},
	{
		code: "S2_LINK_MALFORMED",
		why: "core's rollup version is larger than Aztec's actors hold",
		request: (r) => ({ ...r, core: { ...r.core, rollupVersion: BigInt(Number.MAX_SAFE_INTEGER) + 1n } }),
	},
	{
		code: "S2_TX_NOT_IN_ARCHIVE",
		why: "T's archive path folds to another root",
		request: (r) => ({
			...r,
			tx: {
				...r.tx,
				archiveMembershipWitness: new MembershipWitness(ARCHIVE_HEIGHT, 3n, bump(r.tx.archiveMembershipWitness.siblingPath)),
			},
		}),
	},
	{ code: "S2_TX_NOT_IN_ARCHIVE", why: "T's header sits at a leaf other than its block number", world: { tAt: 1n } },
	{
		code: "S2_TX_NOT_IN_ARCHIVE",
		why: "T's effect is proven by a path that folds to another tx-effects root",
		request: (r) => ({
			...r,
			tx: { ...r.tx, txEffectsHints: { ...r.tx.txEffectsHints, siblingPath: bump(r.tx.txEffectsHints.siblingPath) } },
		}),
	},
	{
		code: "S2_TX_NOT_IN_ARCHIVE",
		why: "archiveRoot is no field element",
		request: (r) => ({ ...r, archiveRoot: `0x${"ff".repeat(32)}` }),
	},
	{ code: "S2_NO_MESSAGE", why: "indexInTx names no message of T", request: (r) => ({ ...r, indexInTx: 2 }) },
	{ code: "S2_S1_MISSING", why: "T carries no log under the token's tag", world: { logs: () => [] } },
	{ code: "S2_S1_MANY", why: "T carries two complete S1s", world: { logs: (l) => [...l, ...l] } },
	{ code: "S2_S1_MALFORMED", why: "T carries an S1 without its header log", world: { logs: (l) => l.slice(1) } },
	{ code: "S2_S1_MALFORMED", why: "T carries a complete S1 and then a stray header", world: { logs: (l) => [...l, l[0]!] } },
	{ code: "S2_S1_INVALID", why: "S1's signature is the malleated twin of its key's", world: { signature: malleated } },
	{
		code: "S2_S1_INVALID",
		why: "S1's signature takes the 0/1 parity form, which recovers the same key",
		world: { signature: (h) => `${h.slice(0, 130)}0${Number.parseInt(h.slice(130), 16) - 27}` as Hex },
	},
	{
		code: "S2_S1_INVALID",
		why: "S1 was signed for another link",
		request: (r) => ({ ...r, core: { ...r.core, hub: `0x${"0c".repeat(32)}` } }),
	},
	{
		code: "S2_SIGNER_UNREGISTERED",
		why: "S1's key is not the one the registry recorded",
		world: { signer: "pp.fixture.settle.stranger.v1" },
	},
	{
		code: "S2_SIGNER_UNREGISTERED",
		why: "the registration leaf the registry made for index 5 sits at another index of the L1→L2 tree",
		world: { regAt: 6n },
	},
	{
		code: "S2_SIGNER_UNREGISTERED",
		why: "the registration's block is proven by a path that folds to another root",
		request: (r) => ({ ...r, reg: { ...r.reg, archive: { ...r.reg.archive, siblingPath: bump(r.reg.archive.siblingPath) } } }),
	},
	{ code: "S2_NULLIFIERS", why: "S1 requires a nullifier T does not emit", world: { required: (n) => [...n, Fr.random()] } },
	{ code: "S2_ANCHOR", why: "the request's anchor is another block of the archive", request: (r) => ({ ...r, anchor: r.reg.archive }) },
	{
		code: "S2_ANCHOR",
		why: "S1's anchor block is proven by a path that folds to another root",
		request: (r) => ({ ...r, anchor: { ...r.anchor, siblingPath: bump(r.anchor.siblingPath) } }),
	},
	{
		code: "S2_EXPIRED",
		pending: "S1 carries no kind and only a screened S1 expires, so no request can be told expired until the wire format says which",
	},
	{ code: "S2_EXIT_COUNT", why: "T sends the exit twice and S1 lists it once", world: { messages: (m) => [m, m] } },
	{ code: "S2_EXIT_COUNT", why: "the request names a message of T that S1 does not list", request: (r) => ({ ...r, indexInTx: 0 }) },
]

describe("settle policy", () => {
	it("co-signs a request whose every part folds, for T's message and the exit id T's own hash gives, also once parsed", async () => {
		const w = await settleWorld(CORE)
		const expected = {
			teeRegistry: CORE.teeRegistry,
			archiveRoot: w.archive.root.toString(),
			messageHash: w.exit.toString(),
			exitId: exitIdOf(w.t.txHash.toString() as Hex, 1),
		}
		expect(await checkSettle(w.request)).toEqual(expected)
		expect(await checkSettle(await SettleRequestV2Schema.parseAsync(JSON.parse(jsonStringify(w.request))))).toEqual(expected)
	})

	it("co-signs each of two identical exits S1 lists twice under its own id, and ignores S1's unsigned signer field", async () => {
		const w = await settleWorld(CORE, { messages: (m) => [m, m], exits: (m) => [m, m], signerField: `0x${"5e".repeat(20)}` })
		const ids = await Promise.all([0, 1].map(async (indexInTx) => (await checkSettle({ ...w.request, indexInTx })).exitId))
		expect(ids).toEqual([0, 1].map((i) => exitIdOf(w.t.txHash.toString() as Hex, i)))
	})

	it("names every refusal code: a derived negative for each, or the reason it has none yet", () => {
		expect([...new Set(CASES.map((c) => c.code))].sort()).toEqual([...SETTLE_REFUSALS].sort())
	})

	for (const c of CASES) {
		if ("pending" in c) it.todo(`refuses ${c.code}: pending, ${c.pending}`)
		else
			it(`refuses ${c.code} when ${c.why}`, async () => {
				const w = await settleWorld(CORE, c.world)
				await expect(checkSettle((c.request ?? ((r) => r))(w.request))).rejects.toMatchObject({
					name: "SettleRefusedError",
					code: c.code,
				})
			})
	}
})
