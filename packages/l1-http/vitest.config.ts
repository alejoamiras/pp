import { defineConfig } from "vitest/config"
import { sharedTest } from "../../vitest.base"

export default defineConfig({ test: { ...sharedTest, include: ["test/**/*.test.ts"], testTimeout: 10_000 } })
