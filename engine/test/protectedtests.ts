// The engine's tests that .github/CODEOWNERS gives the owner are run (#1117). Such a test holds an owner's file to what
// it must do (mayanswer.ts holds main.ts to calling src/mayanswer.ts, devices.ts names every request a phone may send),
// and scripts/test-files.ts, an owner's path since #1152, says which files of test/ are tests: a pull request that put
// one on its list of files that are not tests would take it out of `npm test` and CI, which the owner, reading that
// change, should not have to check by hand. So every engine test CODEOWNERS names must be in that list. This file is
// an owner's path too, and CI's Linux job runs it by name as well as in the list (.github/workflows/ci.yml), so that
// the list cannot take it out with the rest.
//
// It asks scripts/test-files.ts, the file it guards, for the list, so it holds against a mistake there, not against a
// pull request that changes that file too (one that answers this test with one list and the real run with another).
// What it does not hold either: scripts/test-platform.ts and scripts/test-run.ts, which run the list, and package.json's
// scripts, which start them, are the owner's paths since #1152; one changed to leave a file of the list out is for the
// owner's review to catch.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { testFiles } from "../scripts/test-files.ts";

const codeowners = readFileSync(join(import.meta.dirname, "..", "..", ".github", "CODEOWNERS"), "utf8");
const protectedTests: string[] = [];
for (const line of codeowners.split("\n")) {
	const path = line.trim().split(/\s+/)[0] ?? "";
	if (!path.startsWith("/engine/test/")) continue;
	// A folder or a pattern would protect files this test cannot list from the line alone: name the files instead.
	assert.match(path, /^\/engine\/test\/[a-z0-9-]+\.(ts|json)$/, `CODEOWNERS names ${path}: this test reads only a file of engine/test/ by its exact name`);
	if (path.endsWith(".ts")) protectedTests.push(path.slice("/engine/test/".length));
}
assert.ok(protectedTests.includes("protectedtests.ts"), "this test is an owner's path itself");
assert.ok(protectedTests.includes("mayanswer.ts"), "and so is the test of who may answer for the person");

const tests = testFiles(import.meta.dirname);
const left = protectedTests.filter((name) => !tests.includes(name));
assert.deepEqual(left, [], `scripts/test-files.ts leaves out tests the owner reviews: ${left.join(", ")}`);
console.log(`ok  each of the ${protectedTests.length} engine tests CODEOWNERS names is in the list npm test and CI run: ${protectedTests.join(", ")}`);
