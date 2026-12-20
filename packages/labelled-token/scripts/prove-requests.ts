/**
 * Gates and client proving time of `open_request` and `pay_request`, generation 6 against generation 7, in one
 * run, on one proving wallet. Generation 6's artifact comes from `GEN6_ARTIFACT` (a path); generation 7's is the
 * committed one.
 *
 *   GEN6_ARTIFACT=<path> bun scripts/prove-requests.ts   boot a local network, measure, print JSON
 *
 * Each row is one gate profile (whole tx and app circuit) plus a warm-up and five proofs, none sent. The two
 * generations' proofs alternate, so load that changes during the run weighs on both alike. Generation 6's
 * first opening to an intake also opens a handshake with it ("first contact"); generation 7 has none.
 */
import { readFileSync } from "node:fs"
import { cpus } from "node:os"
import { type ContractArtifact, EventSelector, loadContractArtifact } from "@aztec-labs/aztec.js/abi"
import { Contract, type ContractFunctionInteraction } from "@aztec-labs/aztec.js/contracts"
import { toWord, utf8, wordToNoirString } from "@pp/bridge-spec/aztec"
import {
	assertNothingLeft,
	connectL2,
	connectPeer,
	createActor,
	freshActorSecret,
	settled,
	startLocalNetwork,
} from "@pp/bridge-core/sandbox"
import { labelledTokenArtifact } from "../src/index"
import { prove } from "../test/net/internals"
import { deployRegistry, tree } from "../test/net/registry"
import { balance, type Device, deployOpts, publicBalance, seeded, sendOpts, stubArtifact } from "../test/net/token"

const SAMPLES = 5
const L = 0x1abe1n
const POOL = tree([L])
const BIRTH = tree([0xb1abe1n])

interface Row {
	gates: { tx: number; app: number }
	provingMs: { median: number; samples: number[] }
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] as number

type Call = () => ContractFunctionInteraction

async function gatesOf(d: Device, call: ContractFunctionInteraction, fn: string): Promise<Row["gates"]> {
	const profile = (await call.profile({ profileMode: "gates", from: d.from, fee: d.fee } as never)) as {
		executionSteps: { functionName: string; gateCount?: number }[]
	}
	const steps = profile.executionSteps
	const app = steps.filter((s) => s.functionName.endsWith(`:${fn}`)).reduce((sum, s) => sum + (s.gateCount ?? 0), 0)
	return { tx: steps.reduce((sum, s) => sum + (s.gateCount ?? 0), 0), app }
}

/** One row per call: its gates, a warm-up proof each, then `SAMPLES` rounds proving every call in turn. */
async function measure(d: Device, calls: { fn: string; call: Call }[]): Promise<Row[]> {
	const gates: Row["gates"][] = []
	for (const c of calls) gates.push(await gatesOf(d, c.call(), c.fn))
	for (const c of calls) await prove(d, c.call())
	const samples = calls.map((): number[] => [])
	for (let i = 0; i < SAMPLES; i++) {
		for (const [j, c] of calls.entries()) samples[j]?.push(Math.round((await prove(d, c.call())).provingMs))
	}
	return calls.map((_, j) => {
		const xs = samples[j] ?? []
		return { gates: gates[j] as Row["gates"], provingMs: { median: median(xs), samples: xs } }
	})
}

type Code = Record<string, bigint>

async function lastCode(d: Device, token: Contract, artifact: ContractArtifact, fields: string[]): Promise<Code> {
	const abi = artifact.outputs.structs.events?.find((e) => (e as { path?: string }).path === "LabelledToken::RequestOpened")
	if (!abi) throw new Error("no RequestOpened in the artifact")
	const signature = `RequestOpened(${fields.map(() => "Field").join(",")})`
	const meta = { eventSelector: await EventSelector.fromSignature(signature), abiType: abi as never, fieldNames: fields }
	const found = await d.wallet.getPrivateEvents<Record<string, bigint>>(meta as never, {
		contractAddress: token.address,
		scopes: [d.from],
	})
	const last = found.at(-1)
	if (!last) throw new Error("no request code found")
	return Object.fromEntries(fields.map((f) => [f, BigInt(last.event[f] as bigint)]))
}

async function bench(nodeUrl: string, gen6: ContractArtifact) {
	const base = await connectL2(nodeUrl)
	const minter: Device = { wallet: base.wallet, from: base.relayer, fee: base.fee }
	const registry = await deployRegistry(minter, base.node)
	const word = (s: string) => wordToNoirString(toWord(utf8(s)))
	const stub = await Contract.deploy(base.wallet, stubArtifact, [], undefined).send(deployOpts(minter) as never)
	const deploy = (artifact: ContractArtifact) =>
		Contract.deploy(
			base.wallet,
			artifact,
			[word("Labelled USD"), word("lUSD"), 6, stub.instance.address, registry.address],
			"constructor",
		).send(deployOpts(minter) as never)
	const [six, seven] = [await deploy(gen6), await deploy(labelledTokenArtifact)]

	const peer = await connectPeer(nodeUrl, undefined, true)
	const actor = await createActor(peer.wallet, base.node, peer.fee, freshActorSecret())
	const d: Device = { wallet: peer.wallet, from: actor.address, fee: peer.fee }
	await d.wallet.registerContract(stub.instance, stubArtifact)
	await d.wallet.registerContract(six.instance, gen6)
	await d.wallet.registerContract(seven.instance, labelledTokenArtifact)
	const s = Contract.at(stub.instance.address, stubArtifact, d.wallet)
	const t6 = Contract.at(six.instance.address, gen6, d.wallet)
	const t7 = Contract.at(seven.instance.address, labelledTokenArtifact, d.wallet)

	// A public balance in each token: a mint under the pool label, then an unshield checked against the posted root.
	// Generation 6 reads no output seed and ignores the capsule.
	await registry.post(POOL.root, BIRTH.root)
	for (const t of [t6, t7]) {
		await seeded(s.methods.mint(t.address, d.from, 1_000n, L), t.address).send(sendOpts(d) as never)
		await settled(
			() => balance(t, d.from),
			(v) => v === 1_000n,
			"the actor's labelled balance",
		)
		await seeded(t.methods.unshield(1_000n, L, POOL.path(L, BIRTH.root)), t.address).send(sendOpts(d) as never)
		await settled(
			() => publicBalance(t, d.from),
			(v) => v === 1_000n,
			"the actor's public balance",
		)
	}

	const open6 = { fn: "open_request", call: () => t6.methods.open_request() }
	const open7 = { fn: "open_request", call: () => t7.methods.open_request() }
	// Before any generation 6 opening lands, each proof opens the actor's handshake with the intake.
	const [open6First] = await measure(d, [open6])
	for (const t of [t6, t7]) await t.methods.open_request().send(sendOpts(d) as never)
	const c6 = await settled(
		() => lastCode(d, t6, gen6, ["commitment", "key", "label", "randomness"]).catch(() => undefined),
		(v) => v !== undefined,
		"the generation 6 code",
	)
	const c7 = await settled(
		() => lastCode(d, t7, labelledTokenArtifact, ["commitment", "key", "label", "randomness", "eph_x"]).catch(() => undefined),
		(v) => v !== undefined,
		"the generation 7 code",
	)
	if (!c6 || !c7) throw new Error("no code")
	const [open6Reused, open7Row] = await measure(d, [open6, open7])
	const [pay6, pay7] = await measure(d, [
		{ fn: "pay_request", call: () => t6.methods.pay_request(c6.commitment, c6.key, 1n) },
		{ fn: "pay_request", call: () => t7.methods.pay_request(c7.commitment, c7.key, c7.eph_x, 1n) },
	])
	return {
		"open_request, generation 6, first contact": open6First as Row,
		"open_request, generation 6, handshake reused": open6Reused as Row,
		"open_request, generation 7": open7Row as Row,
		"pay_request, generation 6": pay6 as Row,
		"pay_request, generation 7": pay7 as Row,
	}
}

async function main(): Promise<number> {
	if (process.env.SANDBOX_L1_RPC || process.env.SANDBOX_NODE_URL) {
		throw new Error("boots its own network: unset SANDBOX_L1_RPC and SANDBOX_NODE_URL")
	}
	const path = process.env.GEN6_ARTIFACT
	if (!path) throw new Error("set GEN6_ARTIFACT to generation 6's token artifact")
	const gen6 = loadContractArtifact(JSON.parse(readFileSync(path, "utf8")))
	const net = await startLocalNetwork({ runId: `req-prove-${process.pid}-${Date.now().toString(36)}` })
	let rows: Awaited<ReturnType<typeof bench>>
	try {
		rows = await bench(net.nodeUrl, gen6)
	} finally {
		await net.stop()
		assertNothingLeft(net)
	}
	const cpu = cpus()
	console.log(JSON.stringify({ machine: { cpu: cpu[0]?.model ?? "unknown", cores: cpu.length }, samples: SAMPLES, rows }, null, 2))
	return 0
}

if (import.meta.main) process.exit(await main())
