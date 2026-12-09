// The Linux tests' variable values. No runtime entry point imports this file; release bundles do not ship it.
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { VariableObjects } from "../../src/variables.ts";

export const VARIABLE_STORE_FILE = "test-variable-values.json";

export function variableObjects(home: string): VariableObjects {
	if (lstatSync(new URL("../../BUILD", import.meta.url), { throwIfNoEntry: false }) !== undefined)
		throw new Error("The variable fixture is not available beside a release BUILD");
	const folder = lstatSync(home, { throwIfNoEntry: false });
	if (!folder?.isDirectory() || folder.uid !== process.getuid?.() || (folder.mode & 0o777) !== 0o700
		|| home !== join(realpathSync(tmpdir()), basename(home)) || !/^pi2-[a-z0-9-]+-[A-Za-z0-9]{6}$/.test(basename(home)))
		throw new Error("The variable fixture needs a private non-symlink test folder");
	if (process.platform !== "linux") throw new Error("The variable fixture is available only on Linux");

	const path = join(home, VARIABLE_STORE_FILE);
	const locks = new Map<string, Promise<unknown>>();
	const readAll = (): Record<string, Record<string, unknown>> => {
		const file = lstatSync(path, { throwIfNoEntry: false });
		if (file === undefined) return {};
		if (!file.isFile() || file.uid !== folder.uid || (file.mode & 0o777) !== 0o600)
			throw new Error("The variable fixture file is not a private regular file");
		return JSON.parse(readFileSync(path, "utf8"));
	};
	const save = (all: object) => {
		// One engine owns the folder. Reads and writes are synchronous; a crash must not leave half a value.
		const next = `${path}.${randomUUID()}`;
		writeFileSync(next, JSON.stringify(all), { mode: 0o600, flag: "wx" });
		try {
			renameSync(next, path);
		} finally {
			rmSync(next, { force: true });
		}
	};
	return {
		async read(account) {
			const all = readAll();
			return Object.hasOwn(all, account) ? all[account] : undefined;
		},
		async write(account, value) {
			save({ ...readAll(), [account]: value });
		},
		async delete(account) {
			const all = readAll();
			if (Object.hasOwn(all, account)) {
				delete all[account];
				save(all);
			}
		},
		exclusive<T>(account: string, change: () => Promise<T>): Promise<T> {
			const next = (locks.get(account) ?? Promise.resolve()).catch(() => {}).then(change);
			locks.set(account, next);
			return next;
		},
	};
}

/** Only tests that ask for the stand-in launch through this file, and only on Linux. */
export function variableEngineArgs(home: string): string[] {
	return process.platform === "linux" ? [fileURLToPath(import.meta.url), home] : [fileURLToPath(new URL("../../src/main.ts", import.meta.url))];
}

if (import.meta.main) {
	const home = process.argv[2];
	if (!home || home !== process.env.PI2_HOME) throw new Error("The variable fixture needs its test engine's data folder as an argument");
	const objects = variableObjects(home);
	const { FEATURES } = await import("../../src/features.ts");
	const { variables, VariableValues } = await import("../../src/variables.ts");
	const at = FEATURES.indexOf(variables);
	if (at === -1) throw new Error("The engine's variables feature is missing");
	FEATURES[at] = (host, engine) => variables(host, engine, new VariableValues(objects));
	await import("../../src/main.ts");
}
