// A process that runs `runStandaloneBot` as the testnet CLI will: config and secrets as values (here
// stack-bound sandbox secrets in PP_STANDALONE_TEST), stdin unread, SIGTERM to stop.
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { Hex } from "@pp/label-paths"
import { runStandaloneBot, type StandaloneBotConfig } from "../../src/standalone"

const { config, poster, intake, aspSigner } = JSON.parse(process.env.PP_STANDALONE_TEST ?? "") as {
	config: StandaloneBotConfig
	poster: string
	intake?: string
	aspSigner?: Hex
}
const abort = new AbortController()
process.on("SIGTERM", () => abort.abort())
await runStandaloneBot(
	config,
	{
		poster: Fr.fromHexString(poster),
		...(intake === undefined ? {} : { intake: Fr.fromHexString(intake) }),
		...(aspSigner === undefined ? {} : { aspSigner }),
	},
	{
		signal: abort.signal,
		onReady: (r) =>
			process.stdout.write(
				`${JSON.stringify({ event: "ready", url: r.url, post: { ...r.post, sequence: r.post.sequence.toString() } })}\n`,
			),
		onSigned: () => process.stdout.write(`${JSON.stringify({ event: "signed" })}\n`),
	},
)
process.stdout.write(`${JSON.stringify({ event: "stopped" })}\n`)
