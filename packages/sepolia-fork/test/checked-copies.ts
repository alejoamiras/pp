import { afterAll } from "bun:test"
import { removeCheckedCopies } from "@pp/pp-env/toolchain"

afterAll(removeCheckedCopies)
