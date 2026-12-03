import { z } from "zod/v4"

// zod probes `new Function` on the first object schema it builds to pick its JIT path, and `script-src`
// without 'unsafe-eval' reports that probe as a violation. The page build resolves every "zod" import to this
// module (vite.config.ts), so it is a dependency of each module that builds a schema and runs before it: the
// bundler keeps a module's imports ahead of it, though not an entry's imports in source order across chunks.
z.config({ jitless: true })

export * from "zod/v4"
export { z, z as default }
