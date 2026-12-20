import { defineConfig } from "vitest/config"
import { sharedTest } from "../../vitest.base"

export default defineConfig({ test: { ...sharedTest, include: ["src/**/*.test.ts"] } })
