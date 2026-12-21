// `bun src/cli.ts run`: the bot's child process. Its config arrives in PP_BOT_CONFIG; it speaks the
// protocol in `protocol.ts` and stops when its stdin closes or on SIGTERM.
import { createInterface } from "node:readline"
import { PortClaimConflict, registerHostPorts } from "@pp/bridge-core/sandbox"
import { errorText } from "./error-text"
import type { BotConfig } from "./handle"
import { livePorts } from "./live"
import { Poster } from "./loop"
import { line, parseLine, signedEvent } from "./protocol"
import { RecordSigner, signerConfig } from "./record-signer"
import { Runner } from "./runner"
import { LatestRecord, SnapshotBook, serve } from "./server"

const emit = (e: object) => process.stdout.write(line(e))

/** Binds first, then claims the bound port in the host registry; a port another run claimed meanwhile is re-picked. */
async function claimServer(runId: string, book: SnapshotBook, latest: LatestRecord | undefined) {
	for (let attempt = 0; ; attempt++) {
		const s = await serve(book, 0, latest)
		try {
			await registerHostPorts(runId, "asp-bot", { http: s.port }, process.pid)
			return s
		} catch (e) {
			await s.close()
			if (!(e instanceof PortClaimConflict) || attempt === 4) throw e
		}
	}
}

async function run(c: BotConfig): Promise<void> {
	const book = new SnapshotBook()
	const signing = c.asp && signerConfig({ ...c.asp, registry: c.registry, inclusionMarginSec: c.inclusionMarginSec })
	const latest = signing ? new LatestRecord(signing.binding) : undefined
	const server = await claimServer(c.runId, book, latest)
	const live = await livePorts(c, (event, fields) => emit({ event, ...fields }))
	const signer =
		signing &&
		new RecordSigner(signing, (r) => {
			latest?.put(r)
			emit(signedEvent(r))
		})
	const poster = new Poster(live.ports, book, {
		self: live.self,
		inclusionMarginSec: BigInt(c.inclusionMarginSec),
		...(signer ? { signer } : {}),
	})
	let stopping = false
	const runner = new Runner({
		tick: (postNow) => poster.tick(postNow),
		blockNumber: live.blockNumber,
		readiness: () =>
			book.body("latest") === undefined
				? null
				: { url: server.url, port: server.port, poster: live.poster, birthIntake: live.birthIntake },
		emit,
		now: Date.now,
		stopped: () => stopping,
	})
	const stop = () => {
		stopping = true
	}
	process.on("SIGTERM", stop)
	process.on("SIGINT", stop)
	createInterface({ input: process.stdin })
		.on("line", (text) => {
			const cmd = parseLine(text)
			if (cmd?.cmd === "post-now" && typeof cmd.id === "number") runner.postNow(cmd.id)
		})
		.on("close", stop)
	while (!stopping) {
		await runner.step()
		await new Promise((r) => setTimeout(r, 1000))
	}
	await server.close()
}

if (process.argv[2] !== "run") {
	process.stderr.write("usage: cli.ts run   (config in PP_BOT_CONFIG)\n")
	process.exit(2)
}
// Hardening: the config can hold the ASP key, and every helper this process spawns inherits its environment.
const config = process.env.PP_BOT_CONFIG ?? ""
delete process.env.PP_BOT_CONFIG
try {
	await run(JSON.parse(config) as BotConfig)
	process.exit(0)
} catch (e) {
	emit({ event: "fatal", error: errorText(e) })
	process.exit(1)
}
