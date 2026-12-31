/**
 * The fixture world behind `#data`: every port over one in-memory world whose clock is chain time,
 * moving only when a test advances it, as a local chain moves only with blocks.
 */
import { target } from "../../target"
import { stageManifest } from "../capabilities"
import type { Deployment } from "../ports"
import type { DataSource } from "../source"
import { loadRealConnector } from "../wallet/load"
import { walletWaits } from "../wallet-waits"
import { fixtureAllowList } from "./allow-list"
import { fixtureAztec, fixtureReceipts } from "./aztec"
import { fixtureConnector } from "./connector"
import { createControl, type FixtureControl } from "./control"
import { fixtureExits } from "./exits"
import { fixtureL1 } from "./l1"
import { fixtureSessions } from "./session"
import { fixtureSigner } from "./signer"
import { createWorld, type KeyValue } from "./world"

export type { FixtureControl } from "./control"
export type { KeyValue } from "./world"

/** Reading `sessionStorage` itself throws where site data is blocked. */
function sessionStore(): KeyValue | null {
	try {
		return typeof sessionStorage === "undefined" ? null : sessionStorage
	} catch {
		return null
	}
}

/**
 * One world over `storage` (a reload is a second call over the same store) and the control that drives it. `build`
 * sets what the build itself refuses, and whether its claims publish an S1, before the connect request is made from the
 * deployment, as a build sets them; its `signer` gives the page an enclave signer, checked before each spend and claim as
 * a sealing build checks its own.
 */
export function createFixtureSource(
	storage: KeyValue | null,
	build: Partial<Pick<Deployment, "checkedHub" | "noExitCosigner" | "claimS1">> & { signer?: true } = {},
): { source: DataSource; control: FixtureControl } {
	const world = createWorld({ chainId: target.l1ChainId, storage })
	const { signer: withSigner, ...refusals } = build
	const signer = withSigner ? fixtureSigner(world) : null
	const deployment: Deployment = { ...world.deployment, ...refusals }
	const l1 = fixtureL1(world)
	const manifest = stageManifest(deployment.stage, deployment)
	const wallet = fixtureConnector(world, manifest)
	const waits = walletWaits(world.timer)
	const source: DataSource = {
		mode: "fixtures",
		deployment,
		clock: world.clock,
		receipts: fixtureReceipts(world),
		timer: world.timer,
		walletWaits: waits,
		l1,
		sessions: fixtureSessions(world, l1.provider, signer?.run),
		aztec: fixtureAztec(world),
		exits: fixtureExits(world),
		allowList: fixtureAllowList(world),
		...(signer ? { signer: signer.watch } : {}),
		wallet: () => (__PP_CONNECTOR__ === "real" ? loadRealConnector(manifest, waits) : Promise.resolve(wallet)),
	}
	return { source, control: createControl(world, wallet) }
}

const page = createFixtureSource(sessionStore())

if (typeof window !== "undefined") window.__ppFixtures = page.control

/** The fixture world needs no chain read, so its source is ready at once. */
export const loadSource = (): Promise<DataSource> => Promise.resolve(page.source)
