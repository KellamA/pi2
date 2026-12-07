// A checkout's engine must not fall back to the usual data folder, even when asked to restore (#1478).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { MAX_SOCKET_PATH } from "../src/socket.ts";

const engine = join(import.meta.dirname, "..");
// Keep even the fallback socket path short, so an unguarded engine would not make a short link outside this folder.
const temp = tmpdir();
const longestSocket = join(temp, "pi2-XXXXXX", "release", "Library", "Application Support", "pi2", "engine.sock");
const work = mkdtempSync(join(Buffer.byteLength(longestSocket.normalize("NFC")) <= MAX_SOCKET_PATH ? temp : "/tmp", "pi2-"));
const refusal = "[pi2-engine] A development engine needs a non-empty PI2_HOME; use scripts/test-copy to run it in a throwaway copy.\n";
// Stop at the socket probe if start-up gets past the guard: even a broken engine may not start up or reach Keychain.
const probed = 42;
const stopAtProbe = `data:text/javascript,${encodeURIComponent(`import { Socket } from "node:net"; Socket.prototype.connect = () => process.exit(${probed});`)}`;

function start(folder: string, home: string, args: readonly string[], pi2Home?: string) {
	const setting = pi2Home === undefined ? [] : [`PI2_HOME=${pi2Home}`];
	return spawnSync("/usr/bin/env", [
		"-i", `HOME=${home}`, "PI2_LOGIN_SHELL=off", `PI2_KEYCHAIN_SERVICE=dev.pi2.credentials.test-${basename(work)}`,
		...setting, process.execPath, "--import", stopAtProbe, join(folder, "src", "main.ts"), ...args,
	], { cwd: home, env: {}, encoding: "utf8", timeout: 240_000, killSignal: "SIGKILL" });
}

try {
	const home = join(work, "home");
	mkdirSync(home);
	const restore = ["--restore", join(work, "not-a-backup")];
	for (const [mode, args] of [["start", []], ["restore", restore]] as const) {
		for (const pi2Home of [undefined, ""]) {
			const name = pi2Home === undefined ? "unset" : "empty";
			const result = start(engine, home, args, pi2Home);
			assert.ifError(result.error);
			assert.deepEqual(readdirSync(home), [], `${mode}, PI2_HOME ${name}: nothing created under HOME`);
			assert.equal(result.status, 1, `${mode}, PI2_HOME ${name}: refused before probing the socket`);
			assert.equal(result.stderr, refusal);
			assert.equal(result.stdout, "");
			console.log(`ok  development ${mode} refuses PI2_HOME ${name} without touching HOME or probing a socket`);
		}
	}

	// Lay out a stand-in release as testswitches.ts does, with an actual BUILD file beside the copied src.
	const release = join(work, "Stand-in.app", "Contents", "Resources", "engine");
	cpSync(join(engine, "src"), join(release, "src"), { recursive: true });
	cpSync(join(engine, "package.json"), join(release, "package.json"));
	symlinkSync(join(engine, "node_modules"), join(release, "node_modules"));
	writeFileSync(join(release, "BUILD"), "test-release\n");
	const releaseHome = join(work, "release");
	mkdirSync(releaseHome);
	const result = start(release, releaseHome, []);
	assert.ifError(result.error);
	assert.equal(result.status, probed, result.stderr);
	assert.ok(statSync(join(releaseHome, "Library", "Application Support", "pi2")).isDirectory());
	console.log("ok  a release engine with no PI2_HOME still uses the default folder beneath the temporary HOME");
} finally {
	rmSync(work, { recursive: true, force: true });
}
