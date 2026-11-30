import { readFileSync } from "node:fs"
import { relative } from "node:path"
import { BaseSequencer, type TestSpecification } from "vitest/node"
import { type Durations, planFiles } from "../../../../../scripts/shard-plan"

const RECORD = new URL("./shard-durations.json", import.meta.url)

/**
 * Under `--shard`, deals whole stack files by `shard-durations.json` (keyed relative to the package)
 * instead of vitest's path hash, so each shard's stack carries about the same load.
 */
export default class ShardByDuration extends BaseSequencer {
	override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
		const { root, shard } = this.ctx.config
		if (!shard) return files
		const key = (spec: TestSpecification) => relative(root, spec.moduleId)
		const record = JSON.parse(readFileSync(RECORD, "utf8")) as Durations
		const mine = planFiles(files.map(key), shard.count, record)[shard.index - 1]
		if (!mine) throw new Error(`shard-sequencer: no shard ${shard.index} of ${shard.count}`)
		console.log(`shard ${shard.index}/${shard.count}: ${mine.files.join(", ")} (${Math.round(mine.seconds)} s recorded)`)
		const planned = new Set(mine.files)
		return files.filter((spec) => planned.has(key(spec)))
	}
}
