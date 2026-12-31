import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Contract, type ContractInstanceWithAddress } from "@aztec-labs/aztec.js/contracts"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { ProtocolContractAddress } from "@aztec-labs/protocol-contracts"
import {
	DELAYED_PUBLIC_MUTABLE_VALUES_LEN,
	DelayedPublicMutableValues,
	DelayedPublicMutableValuesWithHash,
	ScheduledDelayChange,
	ScheduledValueChange,
} from "@aztec-labs/stdlib/delayed-public-mutable"
import { getContractAddress } from "viem"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { L1Ctx } from "./l1-ctx"
import { toWord } from "@pp/bridge-spec/aztec"
import { tokenBridgeHubArtifact } from "../src/artifacts"
import { UPDATE_DELAY } from "../src/class-lock"
import { PORTAL_FACTORY_CONSTRUCTOR } from "../src/factory-abi"
import { openDeployJournal } from "./deploy-manifest"
import { deriveHubInstance } from "./script-l2"

vi.mock("@aztec-labs/aztec.js/deployment", () => ({
	publishContractClass: vi.fn(async () => ({ send: vi.fn(async () => ({})) })),
}))
vi.mock("@aztec-labs/aztec.js/contracts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@aztec-labs/aztec.js/contracts")>()
	return {
		...actual,
		Contract: {
			...actual.Contract,
			at: actual.Contract.at,
			deploy: vi.fn(() => ({ send: vi.fn(async () => ({ receipt: { txHash: HUB_TX } })) })),
		},
	}
})
// The forge build on disk, which differs from the artifact the deploy is handed and must never be what it sends.
vi.mock("./script-artifacts", () => ({
	evmArtifact: (name: string) => ({ abi: [], bytecode: `0x${name.length.toString(16).padStart(2, "0")}` }),
}))
vi.mock("../src/hub-l2", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/hub-l2")>()
	return {
		...actual,
		hubAt: vi.fn((wallet: FakeWallet, address: string) => ({ wallet, address })),
		// The PXE refuses to simulate an instance it was never taught; a stub that answered anyway would
		// hide a run whose fresh wallet store never learned the hub.
		hubTokenFor: vi.fn(async (hub: { wallet: FakeWallet; address: string }, erc20: string) => {
			if (!hub.wallet.known.has(hub.address.toLowerCase())) throw new Error(`No artifact registered for ${hub.address}`)
			return BigInt(erc20) === 0n ? undefined : `0x${"ab".repeat(32)}`
		}),
	}
})

const { artifactClassIds, deployGeneration, NO_ASP_REGISTRY, preCreateToken, recordedTeeRegistry, registryClassId } = await import(
	"./generation"
)
const CLASSES = { ...(await artifactClassIds()), registryClassId: await registryClassId() }

/** A wallet that, like a PXE on a fresh store, knows only the instances it was taught this run. */
function freshWallet() {
	const known = new Set<string>()
	return {
		known,
		registerContractClass: vi.fn(async () => {}),
		registerContract: vi.fn(async (instance: ContractInstanceWithAddress) => {
			known.add(instance.address.toString().toLowerCase())
		}),
	}
}
type FakeWallet = ReturnType<typeof freshWallet>

const DEPLOYER = "0x7777777777777777777777777777777777777777" as const
// A key the enclave registry logged and still holds.
const TEE = "0x7171717171717171717171717171717171717171" as const
const DEPLOYER_L2 = `0x${"7".padStart(64, "0")}`
const HUB_TX = `0x${"4b".repeat(32)}`
const ASP_REGISTRY = `0x${"a5".padStart(64, "0")}`
const inputs = {
	registry: "0x1111111111111111111111111111111111111111",
	pool: "0x2222222222222222222222222222222222222222",
	guardianL1: DEPLOYER,
	aspRegistry: NO_ASP_REGISTRY,
	teeRegistry: "0x7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e",
	hubTee: "unchecked",
	factoryBytecode: "0xfac7041e",
} as const
/** The L2 recipient `inputs.teeRegistry` names. */
const RECIPIENT = `0x${"2e".repeat(32)}` as const
const ZERO_TEE = [`0x${"0".repeat(40)}`, `0x${"0".repeat(64)}`]

interface ChainOptions {
	/** How many of the deployer's nonces belong to transactions that have not been mined, so `latest`
	 *  and `pending` disagree exactly as they do around a queued transaction. */
	pending?: bigint
	/** A hub the chain already carries at the derived address, as a crashed earlier run would leave. */
	landedHub?: ContractInstanceWithAddress
	/** Class ids the network already carries — on a shared network the Token class is never ours to publish. */
	publishedClasses?: Set<string>
	/** The hub a factory this chain did not deploy was constructed with, as a crashed earlier run left it. */
	factoryHub?: string
	/** The enclave registry logged no key: every deploy must stop before it sends. */
	keyless?: boolean
	/** What the protocol's instance registry holds for the hub: its constructor's lock unless set. */
	hubLock?: "locked" | "unlocked" | "updating"
	/** What it holds for the ASP registry at `ASP_REGISTRY`, which `inputs` does not name unless a test passes it. */
	aspRegistryLock?: "locked" | "unlocked" | "updating"
	/** The class the node reports at `ASP_REGISTRY` while `aspRegistryLock` is set: the committed registry's unless set. */
	aspRegistryClass?: string
	/** The TEE pair the landed hub holds: the one its deploy sent unless set. */
	hubHolds?: readonly [string, string]
}

const CLASS_LOCKS = {
	locked: new DelayedPublicMutableValues(ScheduledValueChange.empty(1), new ScheduledDelayChange(86_400n, UPDATE_DELAY, 1_000n)),
	unlocked: DelayedPublicMutableValues.empty(1),
	updating: new DelayedPublicMutableValues(
		new ScheduledValueChange([Fr.ZERO], [new Fr(7n)], 2n ** 32n - 1n),
		new ScheduledDelayChange(86_400n, UPDATE_DELAY, 1_000n),
	),
}

const TEE_SLOTS = (["tee_registry", "tee_l2_recipient"] as const).map((n) => tokenBridgeHubArtifact.storageLayout[n]!.slot)

/**
 * The instance registry's storage, and the hubs' TEE pair, `hubTee`: `lock` for every hub the chain carries (one the node was asked for as a contract,
 * or a crashed run's), each of `fixed` for its own address, zero elsewhere. A read of any other contract's storage
 * fails, so a misdirected read cannot pass.
 */
function registryStorage(
	lock: DelayedPublicMutableValues,
	hubs: readonly string[],
	fixed: Record<string, DelayedPublicMutableValues> = {},
	hubTee: () => readonly [string, string] = () => ZERO_TEE as [string, string],
) {
	const lookedUp = new Set<string>(hubs)
	/** `values`' field at `slot` when `slot` is in `address`'s update entry. */
	const fieldAt = async (address: string, values: DelayedPublicMutableValues, slot: Fr) => {
		const { delayedPublicMutableSlot } = await DelayedPublicMutableValuesWithHash.getContractUpdateSlots(
			AztecAddress.fromStringUnsafe(address),
		)
		const offset = slot.toBigInt() - delayedPublicMutableSlot.toBigInt()
		return offset >= 0n && offset < BigInt(DELAYED_PUBLIC_MUTABLE_VALUES_LEN) ? (values.toFields()[Number(offset)] as Fr) : undefined
	}
	const read = async (_block: "latest", contract: AztecAddress, slot: Fr) => {
		const teeSlot = TEE_SLOTS.findIndex((s) => s.equals(slot))
		if (teeSlot >= 0 && lookedUp.has(contract.toString())) return Fr.fromHexString(hubTee()[teeSlot] as string)
		if (!contract.equals(ProtocolContractAddress.ContractInstanceRegistry)) throw new Error(`unexpected storage read on ${contract}`)
		if (await fieldAt(NO_ASP_REGISTRY, CLASS_LOCKS.unlocked, slot)) throw new Error("read of the zero ASP registry's update entry")
		const entries = [...Object.entries(fixed), ...[...lookedUp].map((address) => [address, lock] as const)]
		for (const [address, values] of entries) {
			const field = await fieldAt(address, values, slot)
			if (field) return field
		}
		return Fr.ZERO
	}
	return { lookedUp, read }
}

type Read = { address: string; functionName: string }

/** The rollup the fake node follows, which the hub deploys to. */
const ROLLUP = {
	address: "0x1010101010101010101010101010101010101010",
	inbox: "0x1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b",
	outbox: "0x0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b",
	version: 4242n,
}

/** What the generation's contracts answer, keyed `<contract>.<getter>`: a read sent to the wrong
 *  contract has no answer and fails, so a misdirected read cannot pass. */
function chainReads(
	chain: { factory: () => string; implementation: () => string; factoryHub: () => string | undefined },
	overrides: Record<string, unknown> = {},
) {
	const answers: Record<string, unknown> = {
		"factory.IMPLEMENTATION": chain.implementation(),
		"factory.owner": inputs.guardianL1,
		"factory.L2_HUB": chain.factoryHub(),
		"factory.INBOX": ROLLUP.inbox,
		"factory.ROLLUP_VERSION": ROLLUP.version,
		"implementation.FACTORY": chain.factory(),
		"implementation.L2_HUB": chain.factoryHub(),
		"implementation.INBOX": ROLLUP.inbox,
		"implementation.OUTBOX": ROLLUP.outbox,
		"implementation.ROLLUP_VERSION": ROLLUP.version,
		"implementation.ROLLUP": ROLLUP.address,
		"implementation.POOL": inputs.pool,
		"implementation.TEE_REGISTRY": inputs.teeRegistry,
		[`${inputs.teeRegistry}.L2_RECIPIENT`]: RECIPIENT,
		...overrides,
	}
	return async ({ address, functionName }: Read) => {
		// Every registry holds the key it logged; `ChainOptions.keyless` logs none.
		if (functionName === "isTeeRegistered") return true
		const at = address.toLowerCase()
		const contract = at === chain.factory() ? "factory" : at === chain.implementation() ? "implementation" : at
		const answer = answers[`${contract}.${functionName}`]
		if (answer === undefined) throw new Error(`unexpected read ${contract}.${functionName}`)
		return answer
	}
}

/** An L1 whose deployer nonce advances per deploy and whose reads answer what a real generation would. */
function fakeChain(startNonce: bigint, predictedAt = startNonce, opts: ChainOptions = {}) {
	const pending = opts.pending ?? 0n
	let nonce = startNonce
	let factoryHub = opts.factoryHub
	const deployed: string[] = []
	const factory = () => getContractAddress({ from: DEPLOYER, nonce: predictedAt }).toLowerCase()
	const implementation = () => getContractAddress({ from: factory() as `0x${string}`, nonce: 1n }).toLowerCase()
	const l1 = {
		account: { address: DEPLOYER },
		wallet: {
			chain: undefined,
			deployContract: vi.fn(async ({ bytecode, args, nonce: pinned }: { bytecode: string; args: unknown[]; nonce?: number }) => {
				// A pinned nonce a queued transaction already took is rejected, never re-assigned.
				if (pinned !== undefined && BigInt(pinned) !== nonce) throw new Error("nonce too low")
				const address = getContractAddress({ from: DEPLOYER, nonce }).toLowerCase()
				nonce += 1n
				factoryHub = String(args[1])
				deployed.push(bytecode)
				return `0x${address.slice(2).padStart(64, "0")}`
			}),
		},
		pub: {
			getTransactionCount: vi.fn(async ({ blockTag }: { blockTag?: string }) =>
				Number(blockTag === "pending" ? nonce : nonce - pending),
			),
			getCode: vi.fn(async () => undefined),
			waitForTransactionReceipt: vi.fn(async ({ hash }: { hash: string }) => ({
				status: "success",
				contractAddress: `0x${hash.slice(-40)}`,
			})),
			readContract: vi.fn((read: Read) => chainReads({ factory, implementation, factoryHub: () => factoryHub })(read)),
			getContractEvents: vi.fn(async () => (opts.keyless ? [] : [{ args: { tee: TEE } }])),
		},
	}
	// The node answers a hub only once one is on chain: seeded by `landedHub`, or put there by the
	// deploy. What the deploy leaves needs no preimage — only the adopt path reads one.
	let hub: unknown = opts.landedHub
	let sentTee: readonly [string, string] = ZERO_TEE as [string, string]
	vi.mocked(Contract.deploy).mockImplementation(
		(_wallet, _artifact, args) =>
			({
				send: async () => {
					hub = { landed: true }
					sentTee = [String(args?.[3]), String(args?.[4])]
					return { receipt: { txHash: HUB_TX } }
				},
			}) as never,
	)
	const aspRegistry = opts.aspRegistryLock
		? { currentContractClassId: Fr.fromHexString(opts.aspRegistryClass ?? CLASSES.registryClassId) }
		: undefined
	const storage = registryStorage(
		CLASS_LOCKS[opts.hubLock ?? "locked"],
		opts.factoryHub ? [opts.factoryHub] : [],
		opts.aspRegistryLock ? { [ASP_REGISTRY]: CLASS_LOCKS[opts.aspRegistryLock] } : {},
		() => opts.hubHolds ?? sentTee,
	)
	const l2 = {
		wallet: freshWallet(),
		node: {
			getContract: vi.fn(async (address: AztecAddress) => {
				if (address.isZero()) throw new Error("read of the zero ASP registry's instance")
				if (address.toString() === ASP_REGISTRY) return aspRegistry
				storage.lookedUp.add(address.toString())
				return hub
			}),
			getPublicStorageAt: vi.fn(storage.read),
			getNodeInfo: vi.fn(async () => ({
				rollupVersion: Number(ROLLUP.version),
				l1ContractAddresses: { rollupAddress: ROLLUP.address, inboxAddress: ROLLUP.inbox, outboxAddress: ROLLUP.outbox },
			})),
			getContractClass: vi.fn(async (id: Fr) => (opts.publishedClasses?.has(id.toString()) ? {} : undefined)),
		},
		from: AztecAddress.fromStringUnsafe(DEPLOYER_L2),
		deployOpts: {},
		sendOpts: {},
	}
	return {
		l1: l1 as unknown as L1Ctx,
		l2: l2 as never,
		wallet: l2.wallet,
		deployed,
		expected: { factory, implementation },
		factoryHub: () => factoryHub,
	}
}

/** The factory answers the hub its constructor took (chain state, never the journal). `overrides`
 *  replaces any `<contract>.<getter>` answer. */
function answerReads(chain: ReturnType<typeof fakeChain>, overrides: Record<string, unknown> = {}): void {
	;(chain.l1.pub.readContract as unknown as ReturnType<typeof vi.fn>).mockImplementation((read: Read) =>
		chainReads({ ...chain.expected, factoryHub: chain.factoryHub }, overrides)(read),
	)
}

describe("deployGeneration — crash-resume at every journalled step", () => {
	const dir = mkdtempSync(join(tmpdir(), "generation-"))
	afterAll(() => rmSync(dir, { recursive: true, force: true }))
	beforeEach(() => vi.clearAllMocks())

	it("a clean run journals the four steps in order and binds the hub to the predicted factory", async () => {
		const chain = fakeChain(5n)
		const journal = openDeployJournal(join(dir, "clean.jsonl"))
		answerReads(chain)
		const record = await deployGeneration(chain.l1, chain.l2, inputs, journal)
		expect(journal.steps.map((s) => s.kind)).toEqual(["classes-published", "factory-predicted", "factory-deployed", "hub-deployed"])
		expect(record.l1.factory).toBe(chain.expected.factory())
		expect(record.l1.implementation).toBe(chain.expected.implementation())
		expect(record.l2.hub.salt).toBe(`0x${chain.expected.factory().slice(2).padStart(64, "0")}`)
		expect(record.l2.hub.constructorArgs).toEqual([record.l2.tokenClassId, chain.expected.factory(), NO_ASP_REGISTRY, ...ZERO_TEE])
		expect(record.l2.aspRegistry).toBe(`0x${"0".repeat(64)}`)
		expect(record.l2.tee).toBeNull()
		expect(chain.deployed).toHaveLength(1)
		// A resume reads the file back through the journal's strict schema, not these in-memory steps.
		expect(openDeployJournal(join(dir, "clean.jsonl")).steps).toEqual(journal.steps)
	})

	it("a checked hub takes the registry's L2 recipient read on L1; the deploy refuses a registry that names none, and a hub holding another pair", async () => {
		const chain = fakeChain(5n)
		answerReads(chain)
		const record = await deployGeneration(
			chain.l1,
			chain.l2,
			{ ...inputs, hubTee: "checked" },
			openDeployJournal(join(dir, "checked.jsonl")),
		)
		expect(record.l2.hub.constructorArgs.slice(3)).toEqual([inputs.teeRegistry, RECIPIENT])
		expect(record.l2.tee).toEqual({ registry: inputs.teeRegistry, l2Recipient: RECIPIENT })
		expect(await deriveHubInstance(record.l2.hub).then((h) => h.address.toString())).toBe(record.l2.hub.address)

		const unnamed = fakeChain(5n)
		answerReads(unnamed, { [`${inputs.teeRegistry}.L2_RECIPIENT`]: ZERO_TEE[1] })
		await expect(
			deployGeneration(unnamed.l1, unnamed.l2, { ...inputs, hubTee: "checked" }, openDeployJournal(join(dir, "unnamed.jsonl"))),
		).rejects.toThrow(/names no L2 recipient/)
		expect(unnamed.deployed).toHaveLength(0)
		const wide = fakeChain(5n)
		answerReads(wide, { [`${inputs.teeRegistry}.L2_RECIPIENT`]: `0x${"f".repeat(64)}` })
		await expect(
			deployGeneration(wide.l1, wide.l2, { ...inputs, hubTee: "checked" }, openDeployJournal(join(dir, "wide.jsonl"))),
		).rejects.toThrow(/past the field/)
		expect(wide.deployed).toHaveLength(0)

		const other = fakeChain(5n, 5n, { hubHolds: [inputs.teeRegistry, `0x${"2f".repeat(32)}`] })
		answerReads(other)
		await expect(
			deployGeneration(other.l1, other.l2, { ...inputs, hubTee: "checked" }, openDeployJournal(join(dir, "other-pair.jsonl"))),
		).rejects.toThrow(/does not hold the TEE pair it was deployed with/)
	})

	it("sends the factory creation code it is handed, never the build on disk, encoded from the committed constructor", async () => {
		const chain = fakeChain(5n)
		answerReads(chain)
		const record = await deployGeneration(chain.l1, chain.l2, inputs, openDeployJournal(join(dir, "handed.jsonl")))
		expect(vi.mocked(chain.l1.wallet.deployContract)).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				abi: [PORTAL_FACTORY_CONSTRUCTOR],
				bytecode: inputs.factoryBytecode,
				args: [inputs.registry, record.l2.hub.address, inputs.pool, inputs.teeRegistry, inputs.guardianL1],
			}),
		)
	})

	it("refuses an enclave registry that holds no key before it publishes or deploys anything, on a resume too", async () => {
		const { publishContractClass } = await import("@aztec-labs/aztec.js/deployment")
		const clean = fakeChain(5n)
		const resumed = openDeployJournal(join(dir, "keyless-resume.jsonl"))
		answerReads(clean)
		await deployGeneration(clean.l1, clean.l2, inputs, resumed)
		for (const [name, journal] of [
			["fresh", openDeployJournal(join(dir, "keyless.jsonl"))],
			["resumed", resumed],
		] as const) {
			vi.mocked(publishContractClass).mockClear()
			const chain = fakeChain(5n, 5n, { keyless: true })
			answerReads(chain)
			const steps = journal.steps.length
			await expect(deployGeneration(chain.l1, chain.l2, inputs, journal), name).rejects.toThrow(/holds no registered key/)
			expect([vi.mocked(publishContractClass).mock.calls.length, chain.deployed.length, journal.steps.length], name).toEqual([
				0,
				0,
				steps,
			])
		}
	})

	it("with the key optional, deploys a generation onto a registry that holds no key yet", async () => {
		const chain = fakeChain(5n, 5n, { keyless: true })
		answerReads(chain)
		const journal = openDeployJournal(join(dir, "keyless-optional.jsonl"))
		const record = await deployGeneration(chain.l1, chain.l2, { ...inputs, teeKey: "optional" }, journal)
		expect(journal.steps.map((s) => s.kind)).toEqual(["classes-published", "factory-predicted", "factory-deployed", "hub-deployed"])
		expect(record.l1.factory).toBe(chain.expected.factory())
	})

	it("refuses a malformed ASP registry before it publishes or deploys anything", async () => {
		const { publishContractClass } = await import("@aztec-labs/aztec.js/deployment")
		for (const [name, aspRegistry] of [
			["short", "0x7"],
			["above the field", `0x${"f".repeat(64)}`],
		]) {
			vi.mocked(publishContractClass).mockClear()
			const chain = fakeChain(5n)
			const journal = openDeployJournal(join(dir, `bad-registry-${name}.jsonl`))
			answerReads(chain)
			await expect(deployGeneration(chain.l1, chain.l2, { ...inputs, aspRegistry }, journal), name).rejects.toThrow(
				/aspRegistry must be a 32-byte/,
			)
			expect(journal.steps, name).toEqual([])
			expect(publishContractClass, name).not.toHaveBeenCalled()
			expect(chain.deployed, name).toHaveLength(0)
		}
	})

	it("a class the network already carries is not re-published, and a lost publication race is a no-op", async () => {
		// The Token class is shared on a live network: the node already answers it, so no publication is
		// sent for it — only the hub class goes out.
		const { publishContractClass } = await import("@aztec-labs/aztec.js/deployment")
		const learn = fakeChain(5n)
		const learnJournal = openDeployJournal(join(dir, "classes-learn.jsonl"))
		answerReads(learn)
		const reference = await deployGeneration(learn.l1, learn.l2, inputs, learnJournal)

		vi.mocked(publishContractClass).mockClear()
		const shared = fakeChain(5n, 5n, { publishedClasses: new Set([reference.l2.tokenClassId]) })
		const sharedJournal = openDeployJournal(join(dir, "classes-shared.jsonl"))
		answerReads(shared)
		await expect(deployGeneration(shared.l1, shared.l2, inputs, sharedJournal)).resolves.toEqual(reference)
		expect(publishContractClass).toHaveBeenCalledTimes(1)

		// The node said absent, but the publication lost the race: the registry's nullifier rejection,
		// in the live node's wording, is the same no-op — once the node serves the class.
		const racedClasses = new Set<string>()
		vi.mocked(publishContractClass).mockImplementationOnce(
			async () =>
				({
					send: async () => {
						racedClasses.add(reference.l2.tokenClassId)
						throw new Error("Invalid tx: Existing nullifier")
					},
				}) as never,
		)
		const raced = fakeChain(5n, 5n, { publishedClasses: racedClasses })
		const racedJournal = openDeployJournal(join(dir, "classes-raced.jsonl"))
		answerReads(raced)
		await expect(deployGeneration(raced.l1, raced.l2, inputs, racedJournal)).resolves.toEqual(reference)

		// The same wording with the class still absent is not a race — nothing was published.
		vi.mocked(publishContractClass).mockImplementationOnce(
			async () =>
				({
					send: async () => {
						throw new Error("Invalid tx: Existing nullifier")
					},
				}) as never,
		)
		const phantom = fakeChain(5n)
		const phantomJournal = openDeployJournal(join(dir, "classes-phantom.jsonl"))
		answerReads(phantom)
		await expect(deployGeneration(phantom.l1, phantom.l2, inputs, phantomJournal)).rejects.toThrow(/does not serve it/)
		expect(phantomJournal.steps.map((s) => s.kind)).toEqual([])
		// Four full generation runs take a CI runner about 5 s, the default timeout.
	}, 30_000)

	it("predicts and pins the factory nonce from the PENDING count, not the mined one", async () => {
		// One of this key's transactions is still queued: `latest` says 5, but the factory can only ever
		// be the deployer's 6th CREATE, and a prediction from `latest` would name an unreachable hub.
		const chain = fakeChain(6n, 6n, { pending: 1n })
		const journal = openDeployJournal(join(dir, "pending.jsonl"))
		answerReads(chain)
		const record = await deployGeneration(chain.l1, chain.l2, inputs, journal)
		expect(record.l1.factory).toBe(getContractAddress({ from: DEPLOYER, nonce: 6n }).toLowerCase())
		expect(vi.mocked(chain.l1.wallet.deployContract)).toHaveBeenCalledWith(expect.objectContaining({ nonce: 6 }))
	})

	it("re-running after a crash past each step skips the landed steps and reuses the recorded identities", async () => {
		const clean = fakeChain(5n)
		const full = openDeployJournal(join(dir, "full.jsonl"))
		answerReads(clean)
		const reference = await deployGeneration(clean.l1, clean.l2, inputs, full)

		for (let crashAfter = 1; crashAfter <= full.steps.length; crashAfter++) {
			const partial = openDeployJournal(join(dir, `crash-${crashAfter}.jsonl`))
			for (const step of full.steps.slice(0, crashAfter)) partial.append(step)
			// The chain state after the crash: every L1 deploy that was journalled has consumed its nonce.
			const l1Deploys = full.steps.slice(0, crashAfter).filter((s) => s.kind === "factory-deployed").length
			const resumed = fakeChain(5n + BigInt(l1Deploys), 5n, { factoryHub: reference.l2.hub.address })
			answerReads(resumed)
			const record = await deployGeneration(resumed.l1, resumed.l2, inputs, partial)
			expect(record, `crash after step ${crashAfter}`).toEqual(reference)
			expect(resumed.deployed.length, `L1 deploys after crash ${crashAfter}`).toBe(1 - l1Deploys)
			expect(partial.steps.map((s) => s.kind)).toEqual(full.steps.map((s) => s.kind))
		}
	})

	it("a moved deployer nonce kills the generation instead of deploying a factory the hub is not bound to", async () => {
		const chain = fakeChain(5n)
		const journal = openDeployJournal(join(dir, "moved.jsonl"))
		journal.append({
			kind: "factory-predicted",
			factory: getContractAddress({ from: DEPLOYER, nonce: 4n }).toLowerCase(),
			implementation: getContractAddress({ from: getContractAddress({ from: DEPLOYER, nonce: 4n }), nonce: 1n }).toLowerCase(),
			teeRegistry: inputs.teeRegistry,
		})
		await expect(deployGeneration(chain.l1, chain.l2, inputs, journal)).rejects.toThrow(/this generation is dead/)
		expect(chain.deployed).toHaveLength(0)
	})

	it("a resume before the factory lands binds the registry its prediction journalled, or refuses another", async () => {
		const clean = fakeChain(5n)
		const cleanJournal = openDeployJournal(join(dir, "tee-clean.jsonl"))
		answerReads(clean)
		const reference = await deployGeneration(clean.l1, clean.l2, inputs, cleanJournal)
		const [classes, predicted] = cleanJournal.steps
		if (classes?.kind !== "classes-published" || predicted?.kind !== "factory-predicted") throw new Error("unexpected journal")
		expect(predicted.teeRegistry).toBe(inputs.teeRegistry)

		// The crash came after the prediction and before the factory was sent: the nonce did not move.
		const resumed = (name: string) => {
			const chain = fakeChain(5n)
			answerReads(chain)
			const journal = openDeployJournal(join(dir, name))
			journal.append(classes)
			journal.append(predicted)
			return { chain, journal }
		}
		const same = resumed("tee-same.jsonl")
		expect(recordedTeeRegistry(same.journal)).toBe(inputs.teeRegistry)
		expect(await deployGeneration(same.chain.l1, same.chain.l2, inputs, same.journal)).toEqual(reference)
		const other = resumed("tee-other.jsonl")
		const elsewhere = { ...inputs, teeRegistry: `0x${"ab".repeat(20)}` as const }
		await expect(deployGeneration(other.chain.l1, other.chain.l2, elsewhere, other.journal)).rejects.toThrow(
			/binds enclave registry 0x7e7e/,
		)
		expect(other.chain.deployed).toHaveLength(0)
	})

	it("reads a prediction journalled before the registry was kept, and refuses to resume it before any L1 send", async () => {
		const path = join(dir, "pre-tee.jsonl")
		const factory = getContractAddress({ from: DEPLOYER, nonce: 5n }).toLowerCase()
		const implementation = getContractAddress({ from: factory as `0x${string}`, nonce: 1n }).toLowerCase()
		const step = { kind: "factory-predicted", factory, implementation }
		writeFileSync(path, `${JSON.stringify({ ts: "2026-12-01T00:00:00.000Z", step })}\n`)
		const journal = openDeployJournal(path)
		expect(journal.steps).toEqual([step])
		expect(() => recordedTeeRegistry(journal)).toThrow(/names no enclave registry/)
		const chain = fakeChain(5n)
		await expect(deployGeneration(chain.l1, chain.l2, inputs, journal)).rejects.toThrow(/names no enclave registry/)
		expect(chain.deployed).toHaveLength(0)
	})

	it("a factory that landed before its journal entry is adopted, not redeployed — if its bindings agree", async () => {
		// A clean run, to learn this generation's class ids and the hub the factory must be bound to.
		const clean = fakeChain(5n)
		const cleanJournal = openDeployJournal(join(dir, "landed-clean.jsonl"))
		answerReads(clean)
		const reference = await deployGeneration(clean.l1, clean.l2, inputs, cleanJournal)
		const classes = cleanJournal.steps.find((st) => st.kind === "classes-published")
		if (classes?.kind !== "classes-published") throw new Error("no class ids journalled")
		const predicted = { factory: reference.l1.factory, implementation: reference.l1.implementation }

		// The crash happened after the factory tx landed: the nonce moved on, the journal did not.
		const landed = (boundHub: string) => {
			const chain = fakeChain(6n, 5n, { factoryHub: boundHub })
			;(chain.l1.pub.getCode as unknown as ReturnType<typeof vi.fn>).mockResolvedValue("0x6001")
			const journal = openDeployJournal(join(dir, `landed-${boundHub.slice(-6)}.jsonl`))
			journal.append(classes)
			journal.append({ kind: "factory-predicted", ...predicted, teeRegistry: inputs.teeRegistry })
			return { chain, journal }
		}

		const ours = landed(reference.l2.hub.address)
		// A resume reads the registry it must pass from the prediction, not from a fresh deploy.
		expect(recordedTeeRegistry(ours.journal)).toBe(inputs.teeRegistry)
		const record = await deployGeneration(ours.chain.l1, ours.chain.l2, inputs, ours.journal)
		expect(record).toEqual(reference)
		// Nothing was sent: the factory step was adopted with no transaction of its own.
		expect(ours.chain.deployed).toHaveLength(0)
		const adopted = ours.journal.steps.find((st) => st.kind === "factory-deployed")
		expect(adopted && adopted.kind === "factory-deployed" ? adopted.txHash : "missing").toBeUndefined()

		// A stranger's contract at the predicted address, bound to another hub, is refused.
		const foreign = landed(`0x${"f".repeat(64)}`)
		await expect(deployGeneration(foreign.chain.l1, foreign.chain.l2, inputs, foreign.journal)).rejects.toThrow(
			/landed factory: factory\.L2_HUB/,
		)
		expect(foreign.chain.deployed).toHaveLength(0)
	})

	it("refuses a factory with any other binding, and a journal that disagrees with its prediction", async () => {
		const clean = fakeChain(5n)
		const cleanJournal = openDeployJournal(join(dir, "bindings-clean.jsonl"))
		answerReads(clean)
		const reference = await deployGeneration(clean.l1, clean.l2, inputs, cleanJournal)
		expect(vi.mocked(clean.l1.wallet.deployContract)).toHaveBeenCalledWith(
			expect.objectContaining({
				args: [inputs.registry, reference.l2.hub.address, inputs.pool, inputs.teeRegistry, inputs.guardianL1],
			}),
		)
		const stepsBefore = (kind: string) =>
			cleanJournal.steps.slice(
				0,
				cleanJournal.steps.findIndex((st) => st.kind === kind),
			)
		const stranger = "0x9999999999999999999999999999999999999999"
		const wrong: Record<string, unknown> = {
			"factory.IMPLEMENTATION": stranger,
			"factory.L2_HUB": `0x${"f".repeat(64)}`,
			"factory.owner": stranger,
			"factory.INBOX": stranger,
			"factory.ROLLUP_VERSION": ROLLUP.version + 1n,
			"implementation.FACTORY": stranger,
			"implementation.L2_HUB": `0x${"f".repeat(64)}`,
			"implementation.INBOX": stranger,
			"implementation.OUTBOX": stranger,
			"implementation.ROLLUP_VERSION": ROLLUP.version + 1n,
			"implementation.ROLLUP": stranger,
			"implementation.POOL": stranger,
			"implementation.TEE_REGISTRY": stranger,
		}
		// Every binding on the path that has no other check, and one each on the two paths that do: all
		// three call the same assertion.
		const cases = [
			...Object.keys(wrong).map((key) => ({ label: "journalled factory", key, nonce: 6n, steps: stepsBefore("hub-deployed") })),
			{ label: "deployed factory", key: "implementation.POOL", nonce: 5n, steps: stepsBefore("factory-deployed") },
			{ label: "landed factory", key: "factory.owner", nonce: 6n, steps: stepsBefore("factory-deployed") },
		]
		for (const c of cases) {
			const chain = fakeChain(c.nonce, 5n, { factoryHub: reference.l2.hub.address })
			if (c.label === "landed factory") (chain.l1.pub.getCode as unknown as ReturnType<typeof vi.fn>).mockResolvedValue("0x6001")
			const journal = openDeployJournal(join(dir, `bindings-${c.label.split(" ")[0]}-${c.key}.jsonl`))
			for (const step of c.steps) journal.append(step)
			answerReads(chain, { [c.key]: wrong[c.key] })
			await expect(deployGeneration(chain.l1, chain.l2, inputs, journal), `${c.label} ${c.key}`).rejects.toThrow(
				`${c.label}: ${c.key} is`,
			)
			expect(journal.steps.map((st) => st.kind)).toEqual(c.steps.map((st) => st.kind))
		}

		// A factory step naming another address than the prediction the hub was derived from.
		const split = fakeChain(6n, 5n, { factoryHub: reference.l2.hub.address })
		answerReads(split)
		const splitJournal = openDeployJournal(join(dir, "bindings-split.jsonl"))
		for (const step of stepsBefore("factory-deployed")) splitJournal.append(step)
		splitJournal.append({ kind: "factory-deployed", factory: stranger, implementation: reference.l1.implementation, txHash: undefined })
		await expect(deployGeneration(split.l1, split.l2, inputs, splitJournal)).rejects.toThrow("journalled factory address")
	}, 60_000)

	it("a hub that landed before its journal entry is adopted, not redeployed — if its preimage agrees", async () => {
		const clean = fakeChain(5n)
		const cleanJournal = openDeployJournal(join(dir, "hub-clean.jsonl"))
		answerReads(clean)
		const reference = await deployGeneration(clean.l1, clean.l2, inputs, cleanJournal)
		const instance = await deriveHubInstance(reference.l2.hub)

		// The crash happened after the hub's deploy landed: the chain carries it, the journal does not.
		const resumed = (landedHub: ContractInstanceWithAddress, label: string) => {
			const chain = fakeChain(6n, 5n, { landedHub, factoryHub: reference.l2.hub.address })
			const journal = openDeployJournal(join(dir, `hub-landed-${label}.jsonl`))
			for (const step of cleanJournal.steps.filter((s) => s.kind !== "hub-deployed")) journal.append(step)
			answerReads(chain)
			return { chain, journal }
		}

		const ours = resumed(instance, "ours")
		vi.mocked(Contract.deploy).mockClear()
		const record = await deployGeneration(ours.chain.l1, ours.chain.l2, inputs, ours.journal)
		expect(record).toEqual(reference)
		// A second deploy at the same salt would revert on the consumed deployment nullifier.
		expect(Contract.deploy).not.toHaveBeenCalled()
		const adopted = ours.journal.steps.find((st) => st.kind === "hub-deployed")
		expect(adopted && adopted.kind === "hub-deployed" ? adopted.txHash : "missing").toBeUndefined()

		// Our preimage without the constructor's class-update lock is not ours either.
		const unlocked = fakeChain(6n, 5n, { landedHub: instance, factoryHub: reference.l2.hub.address, hubLock: "unlocked" })
		const unlockedJournal = openDeployJournal(join(dir, "hub-landed-unlocked.jsonl"))
		for (const step of cleanJournal.steps.filter((s) => s.kind !== "hub-deployed")) unlockedJournal.append(step)
		answerReads(unlocked)
		await expect(deployGeneration(unlocked.l1, unlocked.l2, inputs, unlockedJournal)).rejects.toThrow(/landed hub .*update delay unset/)
		expect(unlockedJournal.steps.map((s) => s.kind)).not.toContain("hub-deployed")

		// Another contract at the derived address, constructed with arguments of its own, is refused.
		const foreignHub = resumed({ ...instance, initializationHash: Fr.random() }, "foreign")
		await expect(deployGeneration(foreignHub.chain.l1, foreignHub.chain.l2, inputs, foreignHub.journal)).rejects.toThrow(
			/landed hub initializationHash/,
		)
	})
})

describe("deployGeneration — the hub's class-update lock", () => {
	const dir = mkdtempSync(join(tmpdir(), "generation-lock-"))
	afterAll(() => rmSync(dir, { recursive: true, force: true }))

	it("fails the read-back of a deployed hub without its constructor's lock, or with a class update scheduled", async () => {
		for (const [hubLock, error] of [
			["unlocked", /hub .*update delay unset/],
			["updating", /hub .*class update is scheduled/],
		] as const) {
			const chain = fakeChain(5n, 5n, { hubLock })
			const journal = openDeployJournal(join(dir, `${hubLock}.jsonl`))
			answerReads(chain)
			await expect(deployGeneration(chain.l1, chain.l2, inputs, journal), hubLock).rejects.toThrow(error)
			// A resumed run would otherwise take the journalled hub as its own.
			expect(
				journal.steps.map((s) => s.kind),
				hubLock,
			).not.toContain("hub-deployed")
		}
	})

	it("fails the read-back of a resumed run whose journal is complete, when the hub has lost its lock", async () => {
		const clean = fakeChain(5n)
		const full = openDeployJournal(join(dir, "full.jsonl"))
		answerReads(clean)
		const reference = await deployGeneration(clean.l1, clean.l2, inputs, full)
		for (const [hubLock, error] of [
			["unlocked", /hub .*update delay unset/],
			["updating", /hub .*class update is scheduled/],
		] as const) {
			const resumed = fakeChain(6n, 5n, { factoryHub: reference.l2.hub.address, hubLock })
			const journal = openDeployJournal(join(dir, `resumed-${hubLock}.jsonl`))
			for (const step of full.steps) journal.append(step)
			answerReads(resumed)
			await expect(deployGeneration(resumed.l1, resumed.l2, inputs, journal), hubLock).rejects.toThrow(error)
			expect(journal.steps, hubLock).toEqual(full.steps)
		}
	})
})

// Every other test passes `NO_ASP_REGISTRY`, whose instance and update entry the fake node refuses to read.
describe("deployGeneration — the ASP registry's class-update lock", () => {
	const dir = mkdtempSync(join(tmpdir(), "generation-asp-lock-"))
	afterAll(() => rmSync(dir, { recursive: true, force: true }))
	beforeEach(() => vi.clearAllMocks())
	const withRegistry = { ...inputs, aspRegistry: ASP_REGISTRY }

	it("binds a locked ASP registry into the hub it deploys", async () => {
		const chain = fakeChain(5n, 5n, { aspRegistryLock: "locked" })
		answerReads(chain)
		const record = await deployGeneration(chain.l1, chain.l2, withRegistry, openDeployJournal(join(dir, "locked.jsonl")))
		expect([record.l2.aspRegistry, record.l2.hub.constructorArgs[2]]).toEqual([ASP_REGISTRY, ASP_REGISTRY])
	})

	it("refuses an ASP registry of another class, without its constructor's lock, or with a class update scheduled, before any send, on a resume too", async () => {
		const { publishContractClass } = await import("@aztec-labs/aztec.js/deployment")
		const clean = fakeChain(5n, 5n, { aspRegistryLock: "locked" })
		const resumed = openDeployJournal(join(dir, "resume.jsonl"))
		answerReads(clean)
		await deployGeneration(clean.l1, clean.l2, withRegistry, resumed)
		const cases: [string, ChainOptions, RegExp][] = [
			["a locked hub", { aspRegistryLock: "locked", aspRegistryClass: CLASSES.hubClassId }, /ASP registry .*not the committed/],
			["unlocked", { aspRegistryLock: "unlocked" }, /ASP registry .*update delay unset/],
			["updating", { aspRegistryLock: "updating" }, /ASP registry .*class update is scheduled/],
		]
		for (const [state, opts, error] of cases) {
			// A run that crashed before the hub step: its factory landed, its hub did not.
			const partial = openDeployJournal(join(dir, `${state}-partial.jsonl`))
			for (const step of resumed.steps.slice(0, -1)) partial.append(step)
			for (const [name, journal] of [
				["fresh", openDeployJournal(join(dir, `${state}.jsonl`))],
				["partial", partial],
				["resumed", resumed],
			] as const) {
				const label = `${state} ${name}`
				vi.mocked(publishContractClass).mockClear()
				const chain = fakeChain(5n, 5n, opts)
				vi.mocked(Contract.deploy).mockClear()
				answerReads(chain)
				const steps = journal.steps.length
				await expect(deployGeneration(chain.l1, chain.l2, withRegistry, journal), label).rejects.toThrow(error)
				const sends = [publishContractClass, Contract.deploy].map((f) => vi.mocked(f).mock.calls.length)
				expect([...sends, chain.deployed.length, journal.steps.length], label).toEqual([0, 0, 0, steps])
			}
		}
	})
})

describe("preCreateToken", () => {
	const dir = mkdtempSync(join(tmpdir(), "pre-create-"))
	afterAll(() => rmSync(dir, { recursive: true, force: true }))

	it("teaches its own run's fresh wallet the hub before reading `token_for` on it", async () => {
		const deployRun = fakeChain(5n)
		const journal = openDeployJournal(join(dir, "generation.jsonl"))
		answerReads(deployRun)
		const gen = await deployGeneration(deployRun.l1, deployRun.l2, inputs, journal)

		const preCreateRun = fakeChain(6n, 5n)
		const portal = "0x5555555555555555555555555555555555555555"
		;(preCreateRun.l1.pub.readContract as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
			portal,
			decimals: 6,
			registerIndex: 0n,
			nameWord: toWord(new TextEncoder().encode("Pound Coin")),
			symbolWord: toWord(new TextEncoder().encode("GBPC")),
			registerKey: `0x${"1".repeat(64)}`,
		})
		const erc20 = "0x6666666666666666666666666666666666666666"
		const token = await preCreateToken(preCreateRun.l1, preCreateRun.l2, gen, erc20, journal)
		expect(token).toMatchObject({ portal, displaySymbol: "GBPC" })
		expect(preCreateRun.wallet.known).toContain(gen.l2.hub.address.toLowerCase())
		expect(preCreateRun.wallet.known).toContain(token.l2Token.toLowerCase())
	})

	it("sends createPortal with the Inbox headroom and fails a reverted receipt as a revert, journalling nothing", async () => {
		const deployRun = fakeChain(5n)
		const journal = openDeployJournal(join(dir, "reverted.jsonl"))
		answerReads(deployRun)
		const gen = await deployGeneration(deployRun.l1, deployRun.l2, inputs, journal)

		const run = fakeChain(6n, 5n)
		const pub = run.l1.pub as unknown as Record<string, ReturnType<typeof vi.fn>>
		pub.readContract.mockResolvedValue({ portal: "0x0000000000000000000000000000000000000000" })
		pub.estimateContractGas = vi.fn(async () => 300_000n)
		pub.waitForTransactionReceipt.mockResolvedValue({ status: "reverted" })
		const writeContract = vi.fn(async () => `0x${"cd".repeat(32)}`)
		;(run.l1.wallet as unknown as Record<string, unknown>).writeContract = writeContract

		const erc20 = "0x6666666666666666666666666666666666666666"
		await expect(preCreateToken(run.l1, run.l2, gen, erc20, journal)).rejects.toThrow(/createPortal\(0x6{40}\) REVERTED/)
		expect(writeContract).toHaveBeenCalledWith(expect.objectContaining({ functionName: "createPortal", gas: 375_000n }))
		expect(journal.has("token-precreated", erc20)).toBe(false)
	})
})
