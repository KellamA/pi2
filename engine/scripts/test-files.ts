// The engine's test files, in one place, so that `npm test` and CI's two groups take the same list (#577). A
// program's list, not a shell's pattern: what a pattern matches depends on the shell that runs it, and the list a
// run is checked against has to be the list it was given. A file that is not a test goes in here beside the others:
// patience.ts, heldconversation.ts and wakefixtures.ts hold helpers the tests share, and browser.ts needs the browser
// probe.

import { readdirSync } from "node:fs";

const NOT_TESTS = new Set(["patience.ts", "browser.ts", "heldconversation.ts", "wakefixtures.ts"]);

export function testFiles(folder: string): string[] {
	return readdirSync(folder)
		.filter((name) => name.endsWith(".ts") && !NOT_TESTS.has(name))
		.sort();
}
