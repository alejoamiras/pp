// A process that runs `runStandaloneBot` as the testnet CLI will: config and secrets as values (here
// stack-bound sandbox secrets in PP_STANDALONE_TEST), stdin unread, SIGTERM to stop.
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { Hex } from "@pp/label-paths"
import { runStandaloneBot, type StandaloneBotConfig, type StandaloneOptions } from "../../src/standalone"

const { config, poster, intake, aspSigner } = JSON.parse(process.env.PP_STANDALONE_TEST ?? "") as {
	config: StandaloneBotConfig
	poster: string
	intake?: string
	aspSigner?: Hex
}
const abort = new AbortController()
let signals = 0
process.on("SIGTERM", () => {
	signals++
	abort.abort()
})
// The bot's own lines, as its default logger writes them, with the drain step's outcome kept for the `stopped` line.
let drained: unknown
const log: NonNullable<StandaloneOptions["log"]> = (event, fields) => {
	if (event === "teardown_step" && fields?.step === "drain") drained = fields.settled
	process.stderr.write(`${JSON.stringify({ event, ...fields }, (_, v) => (typeof v === "bigint" ? v.toString() : v))}\n`)
}
await runStandaloneBot(
	config,
	{
		poster: Fr.fromHexString(poster),
		...(intake === undefined ? {} : { intake: Fr.fromHexString(intake) }),
		...(aspSigner === undefined ? {} : { aspSigner }),
	},
	{
		signal: abort.signal,
		log,
		onReady: (r) =>
			process.stdout.write(
				`${JSON.stringify({ event: "ready", url: r.url, post: { ...r.post, sequence: r.post.sequence.toString() } })}\n`,
			),
		onSigned: () => process.stdout.write(`${JSON.stringify({ event: "signed" })}\n`),
	},
)
process.stdout.write(`${JSON.stringify({ event: "stopped", drained, signals })}\n`)
