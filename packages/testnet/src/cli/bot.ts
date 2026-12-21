// bot <deployment file>
// Runs the ASP-root poster, its snapshot server and the birth intake in this process on the file's bot
// port, until SIGINT or SIGTERM. Prints the first post it checkpointed. When the registry pins an ASP key, signs
// each record with the generation's list key, which must be that key.
import { runStandaloneBot } from "@pp/asp-bot/standalone"
import { l1AddressOf, l2AddressOf } from "../accounts"
import { standaloneBotRun } from "../bot-run"
import { GuardError, readKeys, readListKey } from "../guards"
import { RUN_KEYS } from "../keys"
import { cliArgs, guarded, logLine, main, report } from "./common"

const bigints = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v)

await main(async () => {
	const { file, mode } = cliArgs(process.argv.slice(2), {})
	const { d } = await guarded(file, mode, ["expected", "pool", "bridge"], true)
	const keys = readKeys(RUN_KEYS.bot, mode, { env: process.env }, l1AddressOf)
	const poster = keys.BOT_POSTER_SECRET as `0x${string}`
	const intake = keys.BOT_INTAKE_SECRET as `0x${string}`
	const list = readListKey(d, mode, { env: process.env })
	if (BigInt(await l2AddressOf(poster)) !== BigInt(d.expected.botPoster))
		throw new GuardError("account", `the poster secret derives another account than the file's ${d.expected.botPoster}`)
	if (BigInt(await l2AddressOf(intake)) !== BigInt(d.expected.birthIntake))
		throw new GuardError("account", `the intake secret derives another account than the file's ${d.expected.birthIntake}`)
	const stop = new AbortController()
	for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort())
	const { config, secrets } = standaloneBotRun(d, { poster, intake, aspSigner: list }, process.pid)
	await runStandaloneBot(config, secrets, {
		signal: stop.signal,
		log: (event, fields) => logLine(JSON.stringify({ event, ...fields }, bigints)),
		onReady: ({ url, post }) => report("bot-ready", { url, sequence: post.sequence, txHash: post.txHash, l2Block: post.l2Block }),
	})
	report("bot-stopped", { target: d.target })
	return 0
})
