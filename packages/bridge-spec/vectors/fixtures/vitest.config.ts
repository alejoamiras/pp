import { defineConfig } from "vitest/config"

// Only `mutate.test.ts` runs these, from this directory; the package's own run never matches `*.probe.ts`.
export default defineConfig({ test: { include: ["*.probe.ts"] } })
