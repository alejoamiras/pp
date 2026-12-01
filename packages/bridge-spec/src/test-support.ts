import { SpecRangeError } from "./fields"

/** The `SpecRangeError` code `f` throws, or "no error"; any other error is rethrown. */
export const code = (f: () => unknown) => {
	try {
		f()
	} catch (e) {
		if (e instanceof SpecRangeError) return e.code
		throw e
	}
	return "no error"
}
