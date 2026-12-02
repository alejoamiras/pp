import { afterAll } from "bun:test"
import { removeCheckedCopies } from "../src/env/toolchain.ts"

afterAll(removeCheckedCopies)
