/** ASP records signed in-test, with a list that rebuilds its root, as the bot's record route serves them. */
import { type AspRecordTrust, serializeSignedAspLists } from "@pp/bridge-core/asp-record"
import { aspLeaf, buildLeanImt, registryRoot } from "@pp/bridge-spec"
import { type AspRecordBindingV2, type AspRecordV2, aspRecordDigestV2 } from "@pp/bridge-spec/aztec/asp-record"
import { SYNTHETIC_CORE as CORE, seededSigner } from "@pp/tee-policy/fixtures/synthetic"

export const ASP_KEY = seededSigner("pp.fixture.asp.signer.v1")
export const OTHER_KEY = seededSigner("pp.fixture.asp.other.v1")
export const REGISTRY = `0x${"0a".repeat(31)}01` as const
export const WINDOW = 1200n
export const MARGIN = 300n
export const ROOT_TIME = 1_800_000_000n
export const SIGNED_AT = ROOT_TIME + 60n
export const TIP = SIGNED_AT + 120n

export const POOL_LABELS = [1n, 2n, 3n]
export const POOL = POOL_LABELS.map(aspLeaf)
const POOL_ROOT = buildLeanImt(POOL).root
export const RECORD: AspRecordV2 = {
	sequence: 7n,
	poolRoot: POOL_ROOT,
	l1Block: 100n,
	rootTime: ROOT_TIME,
	root: registryRoot(POOL_ROOT),
	priorRoot: 0n,
}
export const BINDING: AspRecordBindingV2 = { chainId: CORE.chainId, rollupVersion: CORE.rollupVersion, registry: REGISTRY }
export const TRUST: AspRecordTrust = { signer: ASP_KEY.address, windowSec: WINDOW, binding: BINDING, marginSec: MARGIN }

export type Served = {
	record?: Partial<AspRecordV2>
	signedAt?: bigint
	binding?: Partial<AspRecordBindingV2>
	key?: typeof ASP_KEY
	pool?: bigint[]
}

/** The route's answer for a record signed as `s` says. */
export function served(s: Served = {}): string {
	const record = { ...RECORD, ...s.record }
	const signedAt = s.signedAt ?? SIGNED_AT
	const signature = (s.key ?? ASP_KEY).sign(aspRecordDigestV2({ ...BINDING, ...s.binding }, record, signedAt))
	return serializeSignedAspLists({ signed: { record, signedAt, signature }, lists: { pool: s.pool ?? POOL } })
}

/** A record signed `ageSec` before the tip, a minute after its root. */
export const signedBeforeTip = (ageSec: bigint) => served({ signedAt: TIP - ageSec, record: { rootTime: TIP - ageSec - 60n } })
