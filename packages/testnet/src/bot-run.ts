import { Fr } from "@aztec-labs/aztec.js/fields"
import type { BotSecrets, StandaloneBotConfig } from "@pp/asp-bot/standalone"
import type { Hex } from "viem"
import { GuardError } from "./errors"
import { generationName } from "./schema"
import type { Full } from "./tee-targets"

/** The schedule settings the testnet bot runs with; `deploy` holds a generation's ASP window to them. */
export const BOT_SCHEDULE = { inclusionMarginSec: 300 } as const satisfies Pick<StandaloneBotConfig, "inclusionMarginSec">

/**
 * The standalone bot's config and secrets for a generation file. The registry's ASP key, its window and the
 * rollup version go in exactly when the registry pins a key, with `keys.aspSigner` the list key
 * {@link readListKey} returned for it.
 * @throws GuardError `keys` when the registry pins a key and no list key is given, or one is given for none
 */
export function standaloneBotRun(
	d: Full,
	keys: { poster: Hex; intake: Hex; aspSigner?: Hex | undefined },
	pid: number,
): { config: StandaloneBotConfig; secrets: BotSecrets } {
	const args = d.bridge.registryArgs
	const pinned = args?.aspSigner !== undefined && args.aspWindowSec !== undefined
	if (pinned !== (keys.aspSigner !== undefined))
		throw new GuardError(
			"keys",
			pinned ? "the registry pins an ASP key and no list key was read" : "a list key for a registry that pins none",
		)
	return {
		config: {
			deployment: {
				l1Rpc: d.network.l1Rpc,
				aztecNode: d.network.aztecNode,
				aspApiUrl: d.pool.aspApiUrl,
				aspRegistry: d.pool.aspRegistry,
				entrypoint: d.pool.entrypoint,
				chainId: d.network.l1ChainId,
				registry: d.bridge.registry,
				tokens: [d.bridge.token],
				...(pinned && { aspSigner: args.aspSigner, aspWindowSec: args.aspWindowSec, rollupVersion: d.network.rollupVersion }),
			},
			runId: `pp-testnet-bot-${generationName(d)}-${pid}`,
			port: d.network.botPort,
			...BOT_SCHEDULE,
			postTimeoutSec: 600,
			listCadenceSec: d.network.botListCadenceSec ?? 0,
		},
		secrets: {
			poster: Fr.fromHexString(keys.poster),
			intake: Fr.fromHexString(keys.intake),
			...(keys.aspSigner !== undefined && { aspSigner: keys.aspSigner }),
		},
	}
}
