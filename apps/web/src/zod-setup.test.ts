import { join } from "node:path"
import type { Alias, ConfigEnv, UserConfig } from "vite"
import { expect, test } from "vitest"
import config from "../vite.config"

const matches = (a: Alias, id: string) => (typeof a.find === "string" ? id === a.find || id.startsWith(`${a.find}/`) : a.find.test(id))

test('the page build resolves every bare "zod" import, a dependency\'s included, to the setup that sets it jitless, and the setup reaches zod past it', async () => {
	const build = config as (env: ConfigEnv) => Promise<UserConfig>
	const resolved = await build({ command: "build", mode: "production", isPreview: false, isSsrBuild: false })
	const aliases = resolved.resolve?.alias as Alias[]
	expect(aliases.filter((a) => matches(a, "zod")).map((a) => a.replacement)).toEqual([join(import.meta.dirname, "zod-setup.ts")])
	expect(aliases.filter((a) => matches(a, "zod/v4"))).toEqual([])
})
