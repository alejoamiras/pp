import { describe, expect, it } from "vitest"
import { parseDeployment, serializeDeployment } from "../schema"
import { fixtureFile } from "./pause-stage"

const word = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as const

describe("the pause cases' deployment file", () => {
	it("passes the strict schema with a bridge, as each case writes it", () => {
		const bridge = {
			factory: "0x00000000000000000000000000000000000000f1",
			portal: "0x00000000000000000000000000000000000000f2",
			hub: word(5),
			token: word(6),
			registry: word(7),
			deployBlock: 1n,
			decimals: 6,
			nameWord: word(8),
			symbolWord: word(9),
			factoryTx: word(10),
		} as const
		const d = fixtureFile({ l1Rpc: "http://127.0.0.1:1", aztecNode: "http://127.0.0.1:2", bridge })
		const parsed = parseDeployment(JSON.parse(serializeDeployment(d)))
		expect(parsed.bridge?.registryArgs).toMatchObject({ aspSigner: d.expected?.aspSigner, aspWindowSec: d.expected?.aspWindowSec })
	})
})
