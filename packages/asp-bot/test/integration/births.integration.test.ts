import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import type { Contract } from "@aztec-labs/aztec.js/contracts"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { TxExecutionResult } from "@aztec-labs/aztec.js/tx"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import { deriveNuloAccountKeys } from "@nulo-sh/wallet-crypto"
import { actorAccount, connectL2, connectPeer, createActor, freshActorSecret, type L2Base, settled } from "@pp/bridge-core/sandbox"
import { aspLeaf, buildLeanImt, type LabelPath } from "@pp/bridge-spec"
import { labelledTokenArtifact } from "@pp/labelled-token"
import {
	announcements,
	attach,
	balance,
	type Deployed,
	deployStage,
	labels,
	type OpenedRequest,
	openRequests,
	payRequest,
	publicBalance,
	requestAnnouncements,
	sendOpts,
	shield,
	values,
} from "@pp/labelled-token/testing"
import { type AspSnapshot, type Hex, labelState, parseAspSnapshot, pathFor, readRootRecord, type RootRecord } from "@pp/label-paths"
import { createPublicClient, http, parseAbi } from "viem"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { botSecret } from "../../src/accounts"
import { liveBirthSource } from "../../src/births/live"
import { BirthReader, type BirthSource } from "../../src/births/reader"
import { type BotHandle, type BotManifest, startBot } from "../../src/index"
import { checkpointedTip } from "../../src/tip"
import { approve, deployRegistry, revoke } from "./support"

// Run through `bun run test:integration`, which boots the stack and sets PP_STACK_MANIFEST.
const MANIFEST = process.env.PP_STACK_MANIFEST
const RUN = process.env.PP_BOT_INTEGRATION === "1" && MANIFEST !== undefined
const POOL_LABEL = 0xb1e55n
const ASP_ROOT_ABI = parseAbi(["function latestASPRoot() view returns (uint256)"])
// Distinctive, so the log check cannot meet it by chance.
const PAID = 7_315_948_263n
const BACKLOG = 48
/** Openings per transaction: the account entrypoint's five calls, less the sponsored fee's. */
const PER_TX = 4

type Holder = { wallet: Wallet; from: AztecAddress; fee: Record<string, unknown>; stub: Contract; token: Contract }

const pathArg = (p: LabelPath) => ({ index: p.index, depth: p.depth, siblings: [...p.siblings] })

describe.skipIf(!RUN)("asp-bot births and revocation against the local stack", () => {
	const stackRunId = `it-${process.pid}-${randomBytes(3).toString("hex")}`
	const runId = `${stackRunId}-bot`
	let manifest: BotManifest
	let base: L2Base
	let registry: Hex
	let deployed: Deployed
	let bot: BotHandle | undefined
	let alice: Holder
	let bob: Holder
	let born: bigint
	let requested: { paid: OpenedRequest; unpaid: OpenedRequest }

	const snapshot = async (at: "latest" | bigint): Promise<AspSnapshot> => {
		const res = await fetch(`${(bot as BotHandle).url}/v1/snapshots/${at}`)
		// Bun decodes an empty 404 body as `null`, which the parser reports as Malformed.
		if (!res.ok) throw new Error(`snapshot ${at}: HTTP ${res.status}`)
		return parseAspSnapshot(await res.json())
	}
	const record = (at?: number): Promise<RootRecord> =>
		readRootRecord({ aztecNode: manifest.aztecNode, registry, ...(at === undefined ? {} : { at }) })
	const timeAt = async (n: number) => (await base.node.getBlockData(n as never))?.header.globalVariables.timestamp ?? 0n

	/** A device that holds only the intake's keys and the token's public instance. */
	async function intakeDesk(): Promise<{ wallet: Wallet; intake: AztecAddress }> {
		const desk = await connectPeer(manifest.aztecNode)
		const { address } = await actorAccount(desk.wallet, botSecret("intake", stackRunId))
		await desk.wallet.registerContract(deployed.token, labelledTokenArtifact)
		return { wallet: desk.wallet, intake: address }
	}

	async function holder(peer: { wallet: Wallet; fee: Record<string, unknown> }): Promise<Holder> {
		const actor = await createActor(peer.wallet, base.node, peer.fee, freshActorSecret())
		const d = { wallet: peer.wallet, from: actor.address, fee: peer.fee }
		return { ...d, ...(await attach(d, deployed)) }
	}

	beforeAll(async () => {
		manifest = JSON.parse(readFileSync(MANIFEST as string, "utf8")) as BotManifest
		await approve(manifest.pool.aspApiUrl, POOL_LABEL)
		base = await connectL2(manifest.aztecNode)
		registry = await deployRegistry(base, stackRunId)
		deployed = await deployStage({ wallet: base.wallet, from: base.relayer, fee: base.fee }, AztecAddress.fromStringUnsafe(registry))
		bot = await startBot(
			{
				manifest,
				registry,
				tokens: [deployed.token.address.toString() as Hex],
				tag: "latest",
				stackRunId,
				runId,
				inclusionMarginSec: 60,
			},
			{ removeDataOnStop: true },
		)
		const peer = await connectPeer(manifest.aztecNode)
		alice = await holder(peer)
		bob = await holder(peer)
		// A public balance to shield, unshielded from a note under an approved pool label.
		await alice.stub.methods.mint(deployed.token.address, alice.from, 100n, POOL_LABEL).send(sendOpts(alice) as never)
		await settled(
			() => balance(alice.token, alice.from),
			(v) => v === 100n,
			"alice's minted note",
		)
		const pool = pathFor(await snapshot("latest"), POOL_LABEL)
		if (!pool) throw new Error("the bot's first post does not hold the approved pool label")
		await alice.token.methods.unshield(60n, POOL_LABEL, pathArg(pool)).send(sendOpts(alice) as never)
		await settled(
			() => publicBalance(alice.token, alice.from),
			(v) => v === 60n,
			"alice's public balance",
		)
	})

	afterAll(async () => {
		try {
			await bot?.stop()
		} catch (e) {
			process.exitCode = 1
			throw e
		}
	})

	it("B1 a shield's label is ABSENT until the bot posts its birth, then ACTIVE, and spends on the bot's path", async () => {
		const { receipt } = await shield(alice, base.node, 25n)
		expect(receipt.executionResult).toBe(TxExecutionResult.SUCCESS)
		const notes = await settled(
			() => labels(alice.token, alice.from),
			(v) => v.some(([l]) => l !== POOL_LABEL),
			"alice's birth note",
		)
		born = notes.find(([l]) => l !== POOL_LABEL)?.[0] as bigint

		// The record current at the shield's own block cannot hold a birth that block created.
		const shieldBlock = Number(receipt.blockNumber)
		const before = await record(shieldBlock)
		expect(labelState(before, await snapshot(before.sequence), born, await timeAt(shieldBlock))).toBe("ABSENT")

		// `/latest` moves once the bot's post is checkpointed, a little after the record shows it.
		const want = buildLeanImt([aspLeaf(born)]).root
		const snap = await settled(
			() => snapshot("latest"),
			(s) => s.birthRoot === want,
			"the bot's snapshot of the birth",
			180_000,
		)
		const after = await record()
		expect([snap.birthLeaves, snap.birthRoot, snap.poolRoot]).toEqual([[aspLeaf(born)], after.birthRoot, after.poolRoot])
		const tip = Number(await base.node.getBlockNumber())
		expect(labelState(after, snap, born, await timeAt(tip))).toBe("ACTIVE")

		const path = pathFor(snap, born)
		if (!path) throw new Error("no birth path in the bot's snapshot")
		await alice.token.methods.transfer_private(bob.from, 10n, born, pathArg(path)).send(sendOpts(alice) as never)
		await settled(
			() => values(bob.token, bob.from, born),
			(v) => v.length === 1 && v[0] === 10n,
			"bob's birth note",
		)
	})

	it("B2 the bot's log, snapshots and ready fields carry no birth secret, owner or intake key", async () => {
		// The intake's secret is public by design on a local network; reading with it gives the birth's secret.
		const intakeSecret = botSecret("intake", stackRunId)
		const desk = await connectPeer(manifest.aztecNode)
		const { address: intake } = await actorAccount(desk.wallet, intakeSecret)
		await desk.wallet.registerContract(deployed.token, labelledTokenArtifact)
		const [a] = await settled(
			() => announcements(desk.wallet, deployed.token.address, intake),
			(v) => v.length === 1,
			"the intake's announcement",
		)
		if (!a) throw new Error("no announcement")
		const keys = await deriveNuloAccountKeys(Fr.fromHexString(intakeSecret))
		const live = bot as BotHandle
		const latest = await record()
		const bodies = await Promise.all(
			Array.from({ length: Number(latest.sequence) }, (_, i) => fetch(`${live.url}/v1/snapshots/${i + 1}`).then((r) => r.text())),
		)
		const text = [
			readFileSync(join(homedir(), ".cache", "pp", "asp-bot", "logs", `${runId}.log`), "utf8"),
			...bodies,
			JSON.stringify({ url: live.url, poster: live.poster, birthIntake: live.birthIntake }),
		]
			.join("\n")
			.toLowerCase()
		const secrets = [
			a.secret,
			alice.from.toBigInt(),
			BigInt(intakeSecret),
			BigInt(keys.secretKey.toString()),
			BigInt(keys.signingKey.toString()),
		]
		// A boolean, so a failure names the secret's slot and never prints the secret or the text.
		for (const [i, s] of secrets.entries()) {
			const forms = [s.toString(), s.toString(16), s.toString(16).padStart(64, "0")]
			expect(
				forms.some((form) => text.includes(form)),
				`secret ${i} appears in the bot's outputs`,
			).toBe(false)
		}
		expect(text.includes("birth_refused"), "the bot refused a birth").toBe(false)
	})

	it("Q1 a paid request's label is ABSENT until the bot admits it, then ACTIVE, and spends on the bot's path, while an unpaid one stays out", async () => {
		const held = await balance(bob.token, bob.from)
		await bob.stub.methods.mint(deployed.token.address, bob.from, PAID, POOL_LABEL).send(sendOpts(bob) as never)
		await settled(
			() => balance(bob.token, bob.from),
			(v) => v === held + PAID,
			"bob's minted note",
		)
		const pool = pathFor(await snapshot("latest"), POOL_LABEL)
		if (!pool) throw new Error("the bot's snapshot does not hold the approved pool label")
		await bob.token.methods.unshield(PAID, POOL_LABEL, pathArg(pool)).send(sendOpts(bob) as never)
		await settled(
			() => publicBalance(bob.token, bob.from),
			(v) => v === PAID,
			"bob's public balance",
		)

		// Two openings in one transaction, each with its own label and commitment.
		const { requests } = await openRequests(alice, base.node, 2)
		const [paid, unpaid] = requests as [OpenedRequest, OpenedRequest]
		requested = { paid, unpaid }
		const { receipt } = await payRequest(bob, base.node, paid, PAID)
		expect(receipt.executionResult).toBe(TxExecutionResult.SUCCESS)
		const payBlock = Number(receipt.blockNumber)
		const before = await record(payBlock)
		expect(labelState(before, await snapshot(before.sequence), paid.label, await timeAt(payBlock))).toBe("ABSENT")

		const snap = await settled(
			() => snapshot("latest"),
			(s) => s.birthLeaves.includes(aspLeaf(paid.label)),
			"the bot's snapshot of the paid request",
			180_000,
		)
		expect(snap.birthLeaves).toContain(aspLeaf(born))
		expect(snap.birthLeaves).not.toContain(aspLeaf(unpaid.label))
		const after = await record()
		expect(snap.birthRoot).toBe(after.birthRoot)
		expect(labelState(after, snap, paid.label, await timeAt(Number(await base.node.getBlockNumber())))).toBe("ACTIVE")

		await settled(
			() => labels(alice.token, alice.from),
			(v) => v.some(([l, b]) => l === paid.label && b === PAID),
			"alice's paid request note",
		)
		const path = pathFor(snap, paid.label)
		if (!path) throw new Error("no birth path for the paid request")
		await alice.token.methods.transfer_private(bob.from, 10n, paid.label, pathArg(path)).send(sendOpts(alice) as never)
		await settled(
			() => values(bob.token, bob.from, paid.label),
			(v) => v.length === 1 && v[0] === 10n,
			"bob's note under the paid request's label",
		)
	})

	it("Q2 the bot's log carries no request secret, payment key, key hash or amount, and refuses no request", async () => {
		const desk = await intakeDesk()
		const announced = await settled(
			() => requestAnnouncements(desk.wallet, deployed.token.address, desk.intake),
			(v) => v.length === 2,
			"the intake's request announcements",
		)
		const text = readFileSync(join(homedir(), ".cache", "pp", "asp-bot", "logs", `${runId}.log`), "utf8").toLowerCase()
		const secrets = [...announced.flatMap((a) => [a.secret, a.keyHash]), requested.paid.key, requested.unpaid.key, PAID]
		// A boolean, so a failure names the secret's slot and never prints the secret or the text.
		for (const [i, s] of secrets.entries()) {
			const forms = [s.toString(), s.toString(16), s.toString(16).padStart(64, "0")]
			expect(
				forms.some((form) => text.includes(form)),
				`secret ${i} appears in the bot's log`,
			).toBe(false)
		}
		for (const refusal of ["request_refused", "payment_refused", "birth_refused"]) expect(text.includes(refusal), refusal).toBe(false)
	})

	it("Q3 a backlog of unpaid requests adds no receipt read to the birth scan", async () => {
		const desk = await intakeDesk()
		const reads = new Map<string, number>()
		const node = base.node as unknown as Record<string, unknown>
		const counted = new Proxy(node, {
			get: (target, method: string) => {
				const f = target[method]
				if (typeof f !== "function") return f
				return (...args: unknown[]) => {
					reads.set(method, (reads.get(method) ?? 0) + 1)
					return (f as (...a: unknown[]) => unknown).apply(target, args)
				}
			},
		})
		const pxe = (
			desk.wallet as unknown as { pxe: { sync(): Promise<void>; getSyncedBlockHeader(): Promise<{ getBlockNumber(): number }> } }
		).pxe
		const src = await liveBirthSource({
			wallet: desk.wallet,
			node: counted as never,
			intake: desk.intake,
			artifact: labelledTokenArtifact,
			syncedBlock: async () => {
				await pxe.sync()
				return Number((await pxe.getSyncedBlockHeader()).getBlockNumber())
			},
			blockHash: async (n) => (await base.node.getBlockData(BlockNumber(n)))?.blockHash.toString() ?? "",
		})
		let announced = 0
		const took = new Map<string, number>()
		const timed =
			<A extends unknown[], R>(name: string, f: (...a: A) => Promise<R>) =>
			async (...a: A): Promise<R> => {
				const start = performance.now()
				try {
					return await f(...a)
				} finally {
					took.set(name, Math.round(performance.now() - start))
				}
			}
		const seen: BirthSource = {
			...src,
			syncedBlock: timed("sync", src.syncedBlock),
			announcements: timed("shields", src.announcements),
			requests: timed("requests", async (token: AztecAddress, toBlock: number) => {
				const found = await src.requests(token, toBlock)
				announced = found.length
				return found
			}),
		}
		const reader = new BirthReader(seen, [deployed.token.address], desk.intake, () => {})
		/** One scan at the checkpointed tip, after one that brings the PXE level with it. */
		const scan = async () => {
			const tip = await checkpointedTip(base.node)
			await reader.leaves(tip)
			reads.clear()
			const start = performance.now()
			const { leaves } = await reader.leaves(tip)
			const ms = Math.round(performance.now() - start)
			const parts = ["sync", "shields", "requests"].map((k) => took.get(k) ?? 0)
			const [sync, shields, requests] = parts
			const rest = ms - parts.reduce((a, b) => a + b, 0)
			return { ms, sync, shields, requests, rest, receipts: reads.get("getTxReceipt") ?? 0, leaves: leaves?.length ?? -1, announced }
		}
		const before = await scan()
		const opening = performance.now()
		for (let i = 0; i < BACKLOG / PER_TX; i++) await openRequests(alice, base.node, PER_TX)
		const openedSec = Math.round((performance.now() - opening) / 1000)
		// The measured scan must see every new opening, or an empty query would pass for a cheap one.
		const after = await settled(scan, (r) => r.announced === before.announced + BACKLOG, "a scan holding the whole backlog")
		// stderr directly: vitest under `bun --bun` drops console output from test files.
		process.stderr.write(
			`backlog: ${BACKLOG} unpaid requests opened in ${BACKLOG / PER_TX} txs (${openedSec} s); birth scan ${before.ms} ms -> ${after.ms} ms; ` +
				`receipt reads ${before.receipts} -> ${after.receipts}; leaves ${before.leaves} -> ${after.leaves}; ` +
				`after: sync ${after.sync} ms, shield query ${after.shields} ms, request query ${after.requests} ms, ` +
				`the rest (node reads, judging, combine) ${after.rest} ms\n`,
		)
		expect([after.receipts, after.leaves]).toEqual([before.receipts, before.leaves])
	})

	it("B3 a shield alice pays to bob is approved as alice's birth and spends from bob's note", async () => {
		// Bob already holds labels from the cases above; the shield's is the one he did not.
		const held = new Set((await labels(bob.token, bob.from)).map(([l]) => l))
		const { receipt } = await shield(alice, base.node, 5n, bob.from)
		expect(receipt.executionResult).toBe(TxExecutionResult.SUCCESS)
		const rows = await settled(
			() => labels(bob.token, bob.from),
			(v) => v.some(([l]) => !held.has(l)),
			"bob's shielded note",
		)
		const paid = rows.find(([l]) => !held.has(l))?.[0] as bigint
		expect(await values(bob.token, bob.from, paid)).toEqual([5n])
		expect((await labels(alice.token, alice.from)).some(([l]) => l === paid)).toBe(false)
		const snap = await settled(
			() => snapshot("latest"),
			(s) => s.birthLeaves.includes(aspLeaf(paid)),
			"the bot's snapshot of bob's birth",
			180_000,
		)
		const path = pathFor(snap, paid)
		if (!path) throw new Error("no birth path for bob's note")
		await bob.token.methods.transfer_private(alice.from, 2n, paid, pathArg(path)).send(sendOpts(bob) as never)
		await settled(
			() => values(alice.token, alice.from, paid),
			(v) => v.length === 1 && v[0] === 2n,
			"alice's note from bob",
		)
	})

	it("R1 after the bot posts a revocation, a transfer under the revoked label fails check_label and one under a live label lands", async () => {
		// Fresh labels, since an attached stack's mock ASP may hold fixed ones. An attached stack must be
		// this run's alone: the revocation moves the ASP root that other spends prove against.
		const [revoked, live] = [0, 1].map(() => BigInt(`0x${randomBytes(16).toString("hex")}`)) as [bigint, bigint]
		const held = (s: AspSnapshot, label: bigint) => s.poolLeaves.includes(aspLeaf(label))
		await approve(manifest.pool.aspApiUrl, revoked)
		await approve(manifest.pool.aspApiUrl, live)
		for (const label of [revoked, live]) {
			await alice.stub.methods.mint(deployed.token.address, alice.from, 20n, label).send(sendOpts(alice) as never)
			await settled(
				() => values(alice.token, alice.from, label),
				(v) => v.length === 1,
				"alice's note under a fresh label",
			)
		}
		const before = await settled(
			() => snapshot("latest"),
			(s) => held(s, revoked) && held(s, live),
			"the bot's post of both labels",
			180_000,
		)
		const stale = pathFor(before, revoked)
		if (!stale) throw new Error("no path for the label to revoke")
		const spend = () =>
			alice.token.methods.transfer_private(bob.from, 5n, revoked, pathArg(stale)).simulate({ from: alice.from } as never)
		await spend()

		await revoke(manifest.pool.aspApiUrl, revoked)
		const after = await settled(
			() => snapshot("latest"),
			(s) => !held(s, revoked) && held(s, live),
			"the bot's post of the revocation",
			180_000,
		)
		const now = await record()
		expect([after.poolRoot, after.birthRoot]).toEqual([now.poolRoot, now.birthRoot])
		const l1Root = await createPublicClient({ transport: http(manifest.l1Rpc) }).readContract({
			address: manifest.pool.aspRegistry,
			abi: ASP_ROOT_ABI,
			functionName: "latestASPRoot",
			blockNumber: now.l1Block,
		})
		expect(now.poolRoot).toBe(l1Root)
		const tipTime = await timeAt(Number(await base.node.getBlockNumber()))
		expect(labelState(now, after, revoked, tipTime)).toBe("ABSENT")
		expect(labelState(now, after, live, tipTime)).toBe("ACTIVE")

		// The PXE anchors at its synced tip, which is past the revoking post the record above shows.
		const refused = await spend().then(
			() => "simulated",
			(e: Error) => e.message,
		)
		// `check_label`'s membership assertion (pp_hash's `assert_lean_imt_member`).
		expect(refused).toMatch(/Assertion failed: NotMember\b/)
		const path = pathFor(after, live)
		if (!path) throw new Error("no path for the live label")
		await alice.token.methods.transfer_private(bob.from, 5n, live, pathArg(path)).send(sendOpts(alice) as never)
		await settled(
			() => values(bob.token, bob.from, live),
			(v) => v.length === 1 && v[0] === 5n,
			"bob's note under the live label",
		)
	})
})
