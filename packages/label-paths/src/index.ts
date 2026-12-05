// Browser-safe: nothing here may import an Aztec package, viem or a `node:` module (a test scans every specifier).
export type { LabelCheck, LabelPathCacheOptions } from "./cache"
export { LabelPathCache } from "./cache"
export { parseAspSnapshot, parseAspSnapshotUnverified, serializeAspSnapshot } from "./codec"
export type { Hex, RecordSlot } from "./record"
export {
	BIRTH_INTAKE_SLOT,
	checkRootRecord,
	RECORD_LAYOUT,
	RegistryAddressError,
	ROOT_RECORD_SLOT,
	readRootRecord,
	SIZES_SLOT,
} from "./record"
export type { AspSnapshot, LabelState, RootRecord, SnapshotErrorCode } from "./snapshot"
export {
	assertRecordRoot,
	assertSizes,
	INTAKE_WINDOW,
	labelState,
	MAX_LEAVES,
	MAX_OBSERVATION_LAG,
	pathFor,
	provesAgainst,
	SnapshotError,
	SPEND_WINDOW,
	verifySnapshot,
} from "./snapshot"
export type { LabelPath } from "@pp/bridge-spec"
export { combineRoots } from "@pp/bridge-spec"
