
// Backups: a folder holding a consistent copy of the database and the app's settings files, and the files agents
// presented (`presented/`). Keys and sign-ins live in the Keychain and are not part of a backup.

import { closeSync, constants, cpSync, existsSync, ftruncateSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { guardRestoredMcp, tokensListed } from "./mcp.ts";
import { restoredEndpoints } from "./providers.ts";
import { testSwitch } from "./testswitches.ts";

const SETTINGS_FILES = ["endpoints.json", "added-models.json", "mcp.json", "settings.json", "credentials.json"];

/**
 * Makes a settings file of a backup safe to put in place (#1747): given the backup's text and the data folder's before
 * the restore (undefined when it had none, or none that could be read), answers the text to restore. A backup holds
 * where each row's secret is sent but not the secret, which stays in the Keychain under the row's id as it is now, and
 * `credentials.json` cannot say which are there; so a row whose secret the data folder does not vouch for at the same
 * destination is marked to send none until the person confirms it. `restoredIndex` is the backup's `credentials.json`
 * (undefined for none), which may only add a mark, never vouch for a secret. A guard reads and writes no secret.
 */
export type RestoreGuard = (incoming: string, current: string | undefined, restoredIndex: string | undefined) => string;

/**
 * The settings files whose rows send a secret kept under their id, each with its guard. Each is put in place only as its
 * guard answers: staged whole in a folder of the restore's own, then a hard link to that file made under its name, or,
 * on a disk without them, the text written under its name made new and emptied if the write is cut off (`putNew`). A
 * backup's file is restored only when it reads whole as a list (or holds nothing but blanks, which loads nothing), and so
 * is what its guard answers (`wholeList`): a write cut off leaves a part of such a list, which no reader takes for one, so
 * neither the backup's text nor part of it is ever in the data folder as a list unguarded, whether the restore ends, fails
 * or is cut off. A file with more after its list, or no list, would be put back by its guard as it was, unmarked, and a
 * part of it could read as a list: the restore refuses it before anything is staged or moved.
 */
const RESTORE_GUARDS: Readonly<Record<string, RestoreGuard>> = {
	"endpoints.json": restoredEndpoints,
	"mcp.json": (incoming, current, restoredIndex) => {
		// A server kept unmarked while the restored index lists no token for it is marked as well: one kept since is not shown.
		const guarded = guardRestoredMcp(current, incoming, tokensListed(restoredIndex));
		// It answers text for any backup text; were it ever not to, nothing is restored rather than the file unguarded.
		if (typeof guarded !== "string") throw new Error("That folder is not a pi2 backup");
		return guarded;
	},
};
const DATABASE = "session.sqlite";

/**
 * Whether a guarded file's text may be put in place (#1747): a list read whole, with nothing after it but blanks, or blanks
 * alone (an empty file, as a cut-off write leaves one), which load nothing and of which no part loads anything.
 */
function wholeList(text: string): boolean {
	if (/^[ \t\n\r]*$/.test(text)) return true;
	try {
		return Array.isArray(JSON.parse(text));
	} catch {
		return false;
	}
}

/** The refusal of a guarded file that is not a whole list: by its name alone, never with any of its text. */
const damaged = (name: string) => new Error(`That backup's ${name} is damaged, so the backup cannot be restored. Nothing in the data folder was changed.`);

/**
 * The files agents presented (presented.ts, #946), which `pi2.presented` in the database names by their content: kept
 * with it, copied after it, so a backup holds every file its records name (a file added since is one more, unnamed).
 */
const PRESENTED = "presented";

/**
 * Copy a folder of presented files: real folders and files only, a link left out (the engine never makes one there),
 * as clones where the disk can (APFS: no space until either changes).
 */
export function copyPresented(from: string, to: string): void {
	cpSync(from, to, { recursive: true, mode: constants.COPYFILE_FICLONE, errorOnExist: false, force: false, filter: (path) => !lstatSync(path).isSymbolicLink() });
}

const stamp = (at = new Date()) =>
	`${at.getFullYear()}${String(at.getMonth() + 1).padStart(2, "0")}${String(at.getDate()).padStart(2, "0")}-${String(at.getHours()).padStart(2, "0")}${String(at.getMinutes()).padStart(2, "0")}${String(at.getSeconds()).padStart(2, "0")}`;

/** What marks a backup folder still being written: it is renamed without it once whole (#715). */
export const PARTIAL = ".partial";

/**
 * Inside a copy being written: who writes it, `{ pid, home }`, so that another engine (another data folder's, backing up
 * into the same folder) leaves it alone while that process lives (#792). Removed before the rename.
 */
export const OWNER = ".pi2-backup-owner";

/**
 * In the data folder: the copies this data folder's engines have started and not yet finished or removed, by the path
 * of their `.partial`, and the last backup that did not finish, for the Storage page (#792).
 */
export const RECORD = "backups.json";

/** The last backup that did not finish: where it was going, when it started, and why (null: the engine stopped). */
export type Unfinished = { folder: string; startedAt: number; reason: string | null };
type BackupRecord = { running: { [partial: string]: number }; unfinished: Unfinished | null };

/** The copies this engine is writing now, by the path of their `.partial`: never removed, whatever else says (#792). */
const writing = new Set<string>();

function readRecord(home: string): BackupRecord {
	try {
		const parsed = JSON.parse(readFileSync(join(home, RECORD), "utf8"));
		return { running: typeof parsed.running === "object" && parsed.running !== null ? parsed.running : {}, unfinished: parsed.unfinished ?? null };
	} catch {
		return { running: {}, unfinished: null };
	}
}

/** Read, changed and written in one synchronous step, so two backups of this engine never lose each other's entry. */
function changeRecord(home: string, change: (record: BackupRecord) => void): void {
	const record = readRecord(home);
	change(record);
	const file = join(home, RECORD);
	writeFileSync(`${file}.tmp`, JSON.stringify(record, null, "\t"));
	renameSync(`${file}.tmp`, file);
}

/** What the Storage page says of the last backup: whether it did not finish (#792). */
export function backupStatus(home: string): { unfinished: Unfinished | null } {
	return { unfinished: readRecord(home).unfinished };
}

/**
 * Tests hold a copy at a point, to stop the engine there as a crash would: while the file `PI2_BACKUP_GATE` names exists,
 * a copy waits once its folder is made, having written `<file>.started`. Only in a development engine (testswitches.ts).
 */
async function gate(): Promise<void> {
	const file = testSwitch("PI2_BACKUP_GATE");
	if (file === undefined || !existsSync(file)) return;
	writeFileSync(`${file}.started`, "");
	while (existsSync(file)) await new Promise((resolve) => setTimeout(resolve, 50));
}

/**
 * Write a backup into a new folder inside `directory` and return its path. Safe while the engine is running. The copy is
 * written under the folder's name with `.partial` after it and renamed once whole, so a copy that fails is removed and
 * one cut off by a crash is never taken for a backup: the next start removes it (`tidyBackups`), and so does the next
 * backup into the same folder (`removePartialBackups`).
 */
export async function createBackup(home: string, directory: string): Promise<string> {
	if (!existsSync(directory)) throw new Error(`Not a folder: ${directory}`);
	tidyRecorded(home);
	removePartialBackups(directory);
	const target = join(directory, `pi2-backup-${stamp()}`);
	if (existsSync(target)) throw new Error(`A backup of this second is already there: ${target}`);
	const partial = `${target}${PARTIAL}`;
	if (existsSync(partial)) throw new Error(`A backup of this second is already being made: ${partial}`);
	const startedAt = Date.now();
	changeRecord(home, (record) => void (record.running[partial] = startedAt));
	writing.add(partial);
	try {
		mkdirSync(partial);
		// At once after the folder, with nothing awaited between: another engine tidying this folder sees whose it is.
		writeFileSync(join(partial, OWNER), JSON.stringify({ pid: process.pid, home }));
		await gate();
		// SQLite's own online backup: a consistent snapshot even while the engine is writing.
		const source = new DatabaseSync(join(home, DATABASE), { readOnly: true });
		try {
			await backup(source, join(partial, DATABASE));
		} finally {
			source.close();
		}
		for (const name of SETTINGS_FILES) if (existsSync(join(home, name))) cpSync(join(home, name), join(partial, name));
		if (existsSync(join(home, PRESENTED))) copyPresented(join(home, PRESENTED), join(partial, PRESENTED));
		writeFileSync(join(partial, "manifest.json"), JSON.stringify({ app: "pi2", format: 1, createdAt: Date.now() }, null, "\t"));
		rmSync(join(partial, OWNER));
		renameSync(partial, target);
	} catch (error) {
		rmSync(partial, { recursive: true, force: true });
		writing.delete(partial);
		changeRecord(home, (record) => {
			delete record.running[partial];
			record.unfinished = { folder: directory, startedAt, reason: error instanceof Error ? error.message : String(error) };
		});
		throw error;
	}
	writing.delete(partial);
	changeRecord(home, (record) => {
		delete record.running[partial];
		record.unfinished = null;
	});
	return target;
}

/** Whether a process other than this one is `pid` and alive: EPERM is one of another user's, still there. */
function otherAlive(pid: unknown): boolean {
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Whether a copy's writer may still be at work on it: this engine's own copies, or another live process's (#792). */
function live(partial: string): boolean {
	if (writing.has(partial)) return true;
	try {
		return otherAlive(JSON.parse(readFileSync(join(partial, OWNER), "utf8")).pid);
	} catch {
		// No owner file: an engine from before #792 made it, or the file was never written. No writer to wait for.
		return false;
	}
}

/**
 * Remove the copies a crash left unfinished in `directory`: the folders named `pi2-backup-….partial` that no live
 * writer has, and nothing else. A copy this engine is writing, or one whose owner file names another process that is
 * alive, stays; age is never the test (#792). Answers how many it removed.
 */
export function removePartialBackups(directory: string): number {
	if (!existsSync(directory) || !statSync(directory).isDirectory()) return 0;
	let removed = 0;
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (!entry.isDirectory() || !entry.name.startsWith("pi2-backup-") || !entry.name.endsWith(PARTIAL)) continue;
		const partial = join(directory, entry.name);
		if (live(partial)) continue;
		rmSync(partial, { recursive: true, force: true });
		removed++;
	}
	return removed;
}

/**
 * The copies this data folder's record says were started and that this engine is not writing: an engine before this
 * one stopped while making them. Each is removed where its folder can be reached, and kept on the record to try again
 * where it cannot (a disk not there now); the last backup is then one that did not finish, unless it was whole.
 * Answers the paths it removed.
 */
function tidyRecorded(home: string): string[] {
	const record = readRecord(home);
	const stale = Object.entries(record.running).filter(([partial]) => !writing.has(partial));
	if (stale.length === 0) return [];
	const removed: string[] = [];
	changeRecord(home, (current) => {
		for (const [partial, startedAt] of stale) {
			if (!(partial in current.running)) continue;
			const folder = dirname(partial);
			if (!basename(partial).startsWith("pi2-backup-") || !partial.endsWith(PARTIAL)) {
				delete current.running[partial];
				continue;
			}
			if (!existsSync(partial.slice(0, -PARTIAL.length)) && (current.unfinished === null || current.unfinished.startedAt <= startedAt)) {
				current.unfinished = { folder, startedAt, reason: null };
			}
			if (!existsSync(folder)) continue;
			if (existsSync(partial)) {
				rmSync(partial, { recursive: true, force: true });
				removed.push(partial);
			}
			delete current.running[partial];
		}
	});
	return removed;
}

/**
 * At the engine's start (#792): no backup is being written yet, and only one engine runs on a data folder, so every copy
 * its record names is left from an engine that stopped while making it. Removes them and says so in the log; the Storage
 * page then says the last backup did not finish. Never throws: start-up goes on whatever is there.
 */
export function tidyBackups(home: string, log: (...parts: unknown[]) => void): void {
	try {
		for (const partial of tidyRecorded(home)) log("backup: removed the unfinished copy", partial, "left by an engine that stopped while making it");
	} catch (error) {
		log("backup: could not tidy the unfinished copies:", error instanceof Error ? error.message : String(error));
	}
}

/**
 * Replace the data in `home` with a backup. Only for when no engine is running. What was there is moved into a
 * `before-restore-…` folder inside `home`, not deleted: one made new for this restore, never one already there, so two
 * restores in the same second keep their old copies apart. Returns that folder's path. The settings files in
 * `RESTORE_GUARDS` are compared with the data folder's, and written as their guards say into a folder of this restore's
 * own, before anything is moved; they are put in place from there. One that holds anything but a whole list or blanks
 * refuses the restore, by its name alone, before the data folder's are read. The Keychain is left as it is: no key or token
 * is read, removed or moved, and a mark a guard puts on stays until that row is saved with its secret again. `hooks`
 * stand in for the clock, the disk's hard links and a file's write, for tests only.
 */
export function restoreBackup(home: string, from: string, hooks: RestoreHooks = {}): string {
	const { at = new Date(), link = linkSync, write = (fd: number, text: string) => writeFileSync(fd, text) } = hooks;
	// A copy cut off part way can already hold its manifest: the rename is its last step (#792).
	if (from.replace(/\/+$/, "").endsWith(PARTIAL) || existsSync(join(from, OWNER))) {
		throw new Error("That backup did not finish, so it cannot be restored. Choose a pi2-backup folder without “.partial” in its name.");
	}
	let manifest: { app?: string; format?: number };
	try {
		manifest = JSON.parse(readFileSync(join(from, "manifest.json"), "utf8"));
	} catch {
		throw new Error("That folder is not a pi2 backup");
	}
	if (manifest.app !== "pi2" || !existsSync(join(from, DATABASE))) throw new Error("That folder is not a pi2 backup");
	if (manifest.format !== 1) throw new Error("That backup was made by a newer version of pi2");
	// Worked out before anything is moved: a backup file that cannot be read, or is not a whole list, leaves the data
	// folder as it was. Every one is read and checked before any of the data folder's is read.
	const incoming = new Map<string, string>();
	for (const name of Object.keys(RESTORE_GUARDS)) {
		if (!existsSync(join(from, name))) continue;
		const text = readFileSync(join(from, name), "utf8");
		if (!wholeList(text)) throw damaged(name);
		incoming.set(name, text);
	}
	// The index of tokens the restore puts in place: none listed when it has none, or one that cannot be read.
	let restoredIndex: string | undefined;
	try {
		restoredIndex = readFileSync(join(from, "credentials.json"), "utf8");
	} catch {
		restoredIndex = undefined;
	}
	const guarded = new Map<string, string>();
	for (const [name, text] of incoming) {
		let current: string | undefined;
		try {
			current = readFileSync(join(home, name), "utf8");
		} catch {
			// None, or none that can be read (a restore cut off once it had moved it aside): nothing in it is vouched for.
			current = undefined;
		}
		const safe = RESTORE_GUARDS[name]!(text, current, restoredIndex);
		// The last check before anything is staged: what is put in place is a whole list too, whatever a guard answered.
		if (!wholeList(safe)) throw damaged(name);
		guarded.set(name, safe);
	}
	// Staged whole before anything is moved: a write that fails leaves the data folder as it was. The folder is made new,
	// with a name no other restore has (one cut off leaves its own, holding only guarded text, and is never reused).
	const staging = mkdtempSync(join(home, ".restoring-"));
	const staged = new Set<string>();
	try {
		for (const [name, text] of guarded) {
			stage(join(staging, name), text);
			staged.add(name);
		}
		const aside = asideFolder(home, at);
		for (const name of [DATABASE, `${DATABASE}-wal`, `${DATABASE}-shm`, ...SETTINGS_FILES, PRESENTED]) {
			if (present(join(home, name))) renameSync(join(home, name), join(aside, name));
		}
		for (const name of [DATABASE, ...SETTINGS_FILES]) {
			const text = guarded.get(name);
			if (text !== undefined) putNew(join(staging, name), join(home, name), text, link, write);
			else if (!Object.hasOwn(RESTORE_GUARDS, name) && existsSync(join(from, name))) {
				cpSync(join(from, name), join(home, name), { force: false, errorOnExist: true });
			}
		}
		if (existsSync(join(from, PRESENTED))) copyPresented(join(from, PRESENTED), join(home, PRESENTED));
		return aside;
	} finally {
		// Only what this restore made: its own files by name, then its folder if nothing else is in it.
		// What cannot be removed stays under a name nothing reads, holding nothing unguarded.
		for (const name of staged) {
			try {
				unlinkSync(join(staging, name));
			} catch {}
		}
		try {
			rmdirSync(staging);
		} catch {}
	}
}

/** Whether anything is under `path`, a link to nothing too, without following it. */
function present(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * A new folder for what a restore moves aside: `before-restore-<date>-<time>`, or with `-2`, `-3`… after it when that
 * name is taken by anything (a folder, a file, a link), which is left as it is and never written into.
 */
function asideFolder(home: string, at: Date): string {
	const base = join(home, `before-restore-${stamp(at)}`);
	for (let n = 1; n <= 1000; n++) {
		const aside = n === 1 ? base : `${base}-${n}`;
		try {
			mkdirSync(aside);
			return aside;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	throw new Error(`Too many earlier restores' folders named like ${base}: move some of them elsewhere and restore again.`);
}

/** Writes a guarded file whole under a name made new (never one already there, which is not followed), only for its owner. */
function stage(path: string, text: string): void {
	const fd = openSync(path, "wx", 0o600);
	try {
		writeFileSync(fd, text);
	} finally {
		closeSync(fd);
	}
}

/** What a test stands in for in `restoreBackup`: the time its folder is named for, hard links, and a file's write. */
export type RestoreHooks = { at?: Date; link?: (existing: string, path: string) => void; write?: (fd: number, text: string) => void };

/**
 * Puts a staged file in place under a name nothing holds: whatever is there by then (a file, a folder, a link) is never
 * written over or followed, and the restore fails instead. A hard link to the staged file, whole, is made new or not at
 * all. Where the disk has none, the file is written under its name made new (O_EXCL, which a link there refuses too);
 * a write cut off is taken back through the file's own descriptor alone, so this file holds nothing, wherever it is by
 * then. Nothing is removed by name: between a check that the name is still this file and a removal by it, another could
 * take its place. So an empty file may stay under the name, which loads nothing and vouches for nothing at the next
 * restore, and whatever took its place is left as it is.
 */
function putNew(staged: string, path: string, text: string, link: (existing: string, path: string) => void, write: (fd: number, text: string) => void): void {
	try {
		link(staged, path);
		return;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
	}
	const fd = openSync(path, "wx", 0o600);
	try {
		write(fd, text);
	} catch (error) {
		try {
			ftruncateSync(fd, 0);
		} catch {}
		throw error;
	} finally {
		closeSync(fd);
	}
}
