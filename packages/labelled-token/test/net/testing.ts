/**
 * `@pp/labelled-token/testing`: what another package's network suite needs to run this token on a
 * `@pp/bridge-core/sandbox` network: deploy the stage with its test minter and a real registry, post roots,
 * prove a transaction without sending it and land it later, and read balances by label. Run it under
 * Bun, as this package's suites run: its imports are extensionless TypeScript, which native Node cannot load.
 * The wallet internals it uses are re-checked on every `@aztec-labs` bump (see `internals.ts`).
 */
export { land, type Proven, prove } from "./internals"
export { deployRegistry, type PathArg, type Registry, type Tree, tree } from "./registry"
export {
	attach,
	balance,
	type Deployed,
	type Device,
	deployOpts,
	deployStage,
	labels,
	seeded,
	sendOpts,
	stubArtifact,
	values,
} from "./token"
