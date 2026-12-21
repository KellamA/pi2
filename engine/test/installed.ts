// The stamp that says which patches an install carries (#521), without an engine: a temporary folder shaped like an
// engine folder, with its stamp missing, current, and stale in two ways, then the hash's own rules. It never touches
// the real node_modules. Last, read only, that this checkout's own install carries the document patches as they are now (#1384).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { installHash, installedState, STALE_MESSAGE } from "../scripts/installed.ts";
import { COMPACTION_PATCHES } from "../scripts/patch-compaction.ts";
import { DOCUMENT_PATCHES } from "../scripts/patch-documents.ts";

function step(name: string): void {
	console.log(`ok  ${name}`);
}

const root = mkdtempSync(join(tmpdir(), "pi2-installed-test-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

/** A folder shaped like an engine folder: patch files, the lock file, and node_modules if asked for. */
function engineFolder(name: string, patches: [string, string][], { installed = true } = {}): string {
	const dir = join(root, name);
	mkdirSync(join(dir, "scripts"), { recursive: true });
	if (installed) mkdirSync(join(dir, "node_modules"));
	for (const [file, text] of patches) writeFileSync(join(dir, "scripts", `patch-${file}.ts`), text);
	writeFileSync(join(dir, "package-lock.json"), `${JSON.stringify({ lockfileVersion: 3 })}\n`);
	return dir;
}

/** What patch-dependencies.ts writes once every patch is applied. */
function stamp(dir: string): void {
	writeFileSync(join(dir, "node_modules", ".pi2-installed.json"), `${JSON.stringify({ hash: installHash(dir) })}\n`);
}

const patches: [string, string][] = [["a", "one"], ["b", "two"]];

// ---- Missing

const engine = engineFolder("engine", patches);
assert.equal(installedState(engine), "missing", "no stamp");
assert.equal(installedState(engineFolder("no-modules", patches, { installed: false })), "missing", "no node_modules");
assert.equal(STALE_MESSAGE.endsWith("run `npm --prefix engine ci`."), true, "the message says what to do");
step("missing: an installed tree with no stamp, and one with no node_modules");

// ---- Current

stamp(engine);
assert.equal(installedState(engine), "current");
step("current: the stamp patch-dependencies.ts writes after its last patch");

// ---- Stale

writeFileSync(join(engine, "scripts", "patch-a.ts"), "one, patched again since");
assert.equal(installedState(engine), "stale", "a patch changed");
step("stale: a patch changed after the install");

stamp(engine);
writeFileSync(join(engine, "package-lock.json"), `${JSON.stringify({ lockfileVersion: 3, packages: {} })}\n`);
assert.equal(installedState(engine), "stale", "the lock file changed");
step("stale: the lock file changed after the install");

// ---- What the hash is over

// By hand, the way installHash says: each patch in name order, then the lock file. A folder whose patches were written
// in the other order hashes the same, so nothing depends on how the disk happens to list them.
const written = engineFolder("written-in-order", patches);
const writtenReversed = engineFolder("written-backwards", [...patches].reverse());
const byName = createHash("sha256")
	.update(readFileSync(join(written, "scripts", "patch-a.ts"))).update("\0")
	.update(readFileSync(join(written, "scripts", "patch-b.ts"))).update("\0")
	.update(readFileSync(join(written, "package-lock.json")))
	.digest("hex");
assert.equal(installHash(written), byName);
assert.equal(installHash(writtenReversed), byName);
step("the hash is the patches by name, then the lock file, whatever order they were written in");

writeFileSync(join(written, "scripts", "installed.ts"), "// not a patch\n");
writeFileSync(join(written, "scripts", "patches.md"), "not a patch either\n");
assert.equal(installHash(written), byName);
step("a file in scripts that is not a patch-*.ts does not change the hash");

// ---- Running the script twice

// A tree that carries the stamp is refused by the script itself, since a second pass would apply some patches twice
// (#584). The folder it refuses is left as it was, stamp and all.
const patchScript = join(import.meta.dirname, "..", "scripts", "patch-dependencies.ts");
const stamped = engineFolder("stamped", []);
const stampFile = join(stamped, "node_modules", ".pi2-installed.json");
const stampText = `${JSON.stringify({ hash: "a stamp from an install that is not here" })}\n`;
writeFileSync(stampFile, stampText);
const refusal = spawnSync(process.execPath, [patchScript, stamped], { encoding: "utf8" });
assert.equal(refusal.status, 1, "it exits 1 rather than patching the tree again");
assert.equal(refusal.stderr.includes("already patched"), true, "it says why, and what to run instead");
assert.equal(readFileSync(stampFile, "utf8"), stampText, "the stamp file is left as it was");
step("a tree already patched is refused, and left as it was");

// A fresh target's version must match, even if a patch could apply and this checkout's own dependency matches.
const fresh = engineFolder("incompatible", []);
const manifest = join(fresh, "node_modules", "@earendil-works", "pi-durable", "package.json");
const manifestText = `${JSON.stringify({ version: "1.5.3" })}\n`;
const firstPatch = COMPACTION_PATCHES[0];
const patchTarget = join(fresh, firstPatch.file);
mkdirSync(dirname(patchTarget), { recursive: true });
writeFileSync(manifest, manifestText);
writeFileSync(patchTarget, firstPatch.find);
const incompatible = spawnSync(process.execPath, [patchScript, fresh], { encoding: "utf8" });
assert.equal(incompatible.status, 1);
assert.match(incompatible.stderr, /pi-durable 1\.5\.3 \(expected 1\.5\.2\)/);
assert.equal(readFileSync(manifest, "utf8"), manifestText);
assert.equal(readFileSync(patchTarget, "utf8"), firstPatch.find, "no patch may run before the version check");
assert.equal(existsSync(join(fresh, "node_modules", ".pi2-installed.json")), false);
step("a fresh target with an incompatible pi-durable version is refused before patching");

// ---- This checkout's install

// Read, never written: once the stamp says the install is current, each document patch's replacement is in its file
// exactly once, so the type-check and engine/test/txhasdoc.ts meet Tx.existingDoc() as patch-documents.ts has it, its
// conversation overload included (#1384).
const checkout = join(import.meta.dirname, "..");
assert.equal(installedState(checkout), "current", STALE_MESSAGE);
for (const patch of DOCUMENT_PATCHES) {
	const text = readFileSync(join(checkout, patch.file), "utf8");
	const at = text.indexOf(patch.replace);
	assert.notEqual(at, -1, `${patch.file} carries: ${patch.why}`);
	assert.equal(text.indexOf(patch.replace, at + 1), -1, `${patch.file} carries it once: ${patch.why}`);
}
const conversationOverload = "existingDoc<T extends JsonObject>(token: ConversationDocToken<T>, conversationId: ConversationId): Promise<Draft<T> | undefined>;";
for (const file of ["types.d.ts", "session/transaction.d.ts"]) {
	const text = readFileSync(join(checkout, "node_modules/@earendil-works/pi-durable/dist", file), "utf8");
	assert.equal(text.split(conversationOverload).length, 2, `${file} declares existingDoc for a conversation singleton once`);
}
step("this checkout's install is current and carries each document patch once, existingDoc's conversation overload included");
