// CI's partition, not a portability promise. Only files verified unchanged on Linux go here; a new test is still
// discovered automatically and stays on macOS until verified. One list defines both halves so none is lost.
// credentialsplatform alone runs on both: its Mac half proves the file store cannot be selected there. "local"
// runs the whole suite, as npm test does, and every group's run is checked afterwards: a file that did not report
// fails it, by name (#577). "worker" is what an agent runs on a Mac where pi² is in real use: "local" less
// credentials.ts, which tests Keychain items directly and is for CI and for a Mac that is not in real use, and it
// names that file as left out when it ends (#1337).
import { join } from "node:path";
import { installedState, STALE_MESSAGE } from "./installed.ts";
import { testFiles } from "./test-files.ts";
import { runTests } from "./test-run.ts";

// Before anything is chosen or started: an install older than the checkout fails tests in ways that name neither.
if (installedState(join(import.meta.dirname, "..")) !== "current") {
	console.error(STALE_MESSAGE);
	process.exit(1);
}

const linux = new Set([
	"addedmodels", "appattest", "cache", "carryover", "chat", "codemode", "credentialsplatform", "devices", "earlystop", "everything", "exec", "github", "heed", "latepath", "limits",
	"limitwait", "localmodels", "log", "look", "mcppath", "mcpreconnect", "modellists", "offered", "opening", "orchestrator", "pictures", "planwindows", "projectnotes",
	"projectrules", "reading", "rules", "runcode", "sections", "shellpath", "sidechat", "socket", "testcopies", "versions", "wakes", "work",
]);
// The one test "worker" leaves out: it tests Keychain items directly, which is a job for CI and for a Mac that is not
// in real use (#1337). Named here so that the file it leaves out is counted, and said at the end of a run.
const NOT_ON_A_WORKER = "credentials.ts";

// --list prints the files a group would run and starts nothing, so that a group's list can be read and compared
// without running the suite.
const given = process.argv.slice(2);
const listing = given.includes("--list");
const chosen = given.filter((argument) => argument !== "--list");
if (chosen.length !== 1) throw new Error("Choose one of linux, macos, local or worker, and --list to print its files");
const group = chosen[0];
if (group !== "linux" && group !== "macos" && group !== "local" && group !== "worker") throw new Error("Choose linux, macos, local or worker");
const tests = testFiles(join(import.meta.dirname, "..", "test"));
for (const name of linux) if (!tests.includes(`${name}.ts`)) throw new Error(`Missing Linux test: ${name}`);
// A file left out on purpose is one the run is checked against too: it has to be there to be left out.
if (group === "worker" && !tests.includes(NOT_ON_A_WORKER)) throw new Error(`Missing the test worker leaves out: ${NOT_ON_A_WORKER}`);
const selected =
	group === "local" ? tests
	: group === "worker" ? tests.filter((name) => name !== NOT_ON_A_WORKER)
	: tests.filter((name) => name === "credentialsplatform.ts" || linux.has(name.slice(0, -3)) === (group === "linux"));
if (selected.length === 0) throw new Error(`No tests for ${group}`);
if (listing) {
	console.log(selected.join("\n"));
	process.exit(0);
}
if (group === "worker") console.log(`worker: ${selected.length} test files, local's less ${NOT_ON_A_WORKER}`);
else if (group === "local") console.log(`local: ${selected.length} test files`);
else console.log(`${group}: ${selected.join(", ")}`);
const run = runTests(join(import.meta.dirname, ".."), selected.map((name) => `test/${name}`));
if (group === "worker") console.log(`worker: ${NOT_ON_A_WORKER} left out: it tests Keychain items directly, and is for CI and for a Mac that is not in real use`);
process.exit(run.status);
