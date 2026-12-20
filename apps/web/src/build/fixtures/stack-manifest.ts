/** A synthetic local stack manifest for tests: loopback endpoints and made-up contracts. */
export const A20 = (n: string) => `0x${n.repeat(20)}`
export const A32 = (n: string) => `0x${n.repeat(32)}`
/** The bot's accounts: manifest fields the page never needs, so the target must not carry them. */
export const BOT_SENTINELS = { poster: A32("2e"), birthIntake: A32("2f") }

/** The shape the local stack writes. */
export const MANIFEST = {
	version: 1,
	chainId: 31337,
	l1Rpc: "http://127.0.0.1:40105",
	aztecNode: "http://127.0.0.1:40106",
	pool: {
		poolVault: A20("01"),
		entrypoint: A20("02"),
		aspRegistry: A20("03"),
		keystore: A20("04"),
		asset: A20("05"),
		deployBlock: "12",
		aspApiUrl: "http://127.0.0.1:40107",
	},
	bridge: {
		factory: A20("06"),
		portal: A20("07"),
		hub: A32("08"),
		token: A32("09"),
		registry: A32("0a"),
		deployBlock: "34",
		decimals: 6,
		nameWord: "0x0054657374000000000000000000000000000000000000000000000000000000",
		symbolWord: "0x0054535400000000000000000000000000000000000000000000000000000000",
	},
	bot: { url: "http://127.0.0.1:40108", ...BOT_SENTINELS },
}
