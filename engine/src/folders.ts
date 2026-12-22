// What a paired phone may see of the Mac's disk (docs/iphone.md 4.2 and 5.7, #698): the folders the Mac offers for a
// new project (`projects.folders`), and one text file a conversation links to (`files.preview`). A phone cannot browse
// the Mac's disk, and nothing here lets it: it is offered only folders the person already used with pi², and shown only
// a file an agent's answer pointed to, under that conversation's own folder. Both are open to the app too, and answer
// it the same.
//
// The folders offered (`offeredFolders`), at most MAX_FOLDERS, each by its real path (links followed), once:
// - the folder of every project not deleted, archived ones included, marked with the project's name (`project`), since
//   a folder has one project at most and `projects.create` refuses a second;
// - the folder of every agent not removed (templates and projects' agents), as the person set it;
// - the folder of each of the RECENT_CONVERSATIONS newest conversations the person started (not a sub-chat, not a
//   chat, not deleted), as it works now: set when it was made, or changed in its settings. Not one pi² made a
//   worktree for, by its record of that worktree, whatever the path says, even once the worktree or the conversation
//   moved; a record that is there but damaged lets no conversation lend (#1254). Its folder is still offered when
//   something else lends it.
// A deleted project lends none of these, through itself, its agents or its conversations. Never a folder's contents,
// never a parent of one, never a folder that is not there now, never the data folder or anything in it (pi²'s own
// worktrees among them) or the scratch folders, nor the worktree at a path pi²'s record names, by the path as used, once
// links are followed, or anywhere on the way between (`realOutside`): each path used is followed a name at a time, every
// link where it is met, and one whose way passes through any of those lends nothing (another name for the worktrees'
// folder, then a link out on a branch; a chain of links into one; so too a fork of a managed conversation, which takes
// its folder from the conversation it was forked from but has no record of its own, #1254), nor one whose way cannot be
// told. The record knows a worktree only by its path: one moved by hand is not known at its new place. Never a folder
// that holds the data folder or a scratch folder (the home folder, `~/Library`, `/`), though a way may pass through
// one; nor one that would hold either once it is made (macOS empties `/tmp`, so after a restart the scratch folders are
// not there until a command needs one), by the nearest folder on its way that is there (`placeOf`, #1254). Each of pi²'s
// folders, each place on a way, and what a folder holds are told by identity on the disk (device and inode) as well as by text, since macOS gives a folder more names than one that realpath keeps as given
// (`/System/Volumes/Data/…`, `/.nofollow/…`): so `/System/Volumes/Data` holds the data folder as `/` does (#1733), and
// so do the folders above that, `/System/Volumes` and `/System`, but nothing else in them (`DATA_VOLUME`, #1254); and
// while the identity of one of pi²'s folders that is there cannot be read, nothing is offered. And never one whose path
// holds something shaped like a key, which the masks of 5.7 would change (the phone could not send it back). Folders no
// project has come first, the one used last first; then those of projects, the same way.
// Every string of the answer is masked again on its way to a phone (remote.ts, `forDevice`), as everything sent to one
// is. The answer a device was sent is kept for that device alone (remote.ts and answers.ts, `offeredToDevice`), and its
// device row for `projects.create` takes a folder from that phone only by the exact text of one it was offered (4.2):
// the decision is the device lists', and `offeredFolder` below checks it again, against what is offered at that
// moment, before the project is made. The same offer bounds the folders a paired phone may add for a Read files agent
// to read (#1464, `checkDeviceReadFolders` in reach.ts): `offeredIn` works it out again from the documents of the
// commit that writes them. A device cannot set a folder itself (answers.ts, `FOLDER_KEPT_TO_THE_MAC`), so what is
// offered is what the Mac set, or what an agent proposed and the person allowed.
//
// `files.preview` takes a file only when all of these hold, and says which did not: the conversation has a folder; one
// of its agent's answers links to the file (a Markdown link or picture, or a `file:` address in angle brackets, outside
// code, as the conversation's page draws a file link: markdown.js, `fileTarget`); by its text, and then once links are
// followed, the file is under the folder; it is not inside a `.git`, nor in pi²'s data folder or a scratch folder (but
// the worktree pi² made for this very conversation, or for the one a sub-chat works for, is its folder: not any other
// in the data folder, #902), by its path, or by identity on the disk (device and inode) under another absolute name
// macOS gives a folder that realpath keeps as given (`/System/Volumes/Data/…`, `/.nofollow/…`, #1254), a folder on its
// way whose identity cannot be read counting as one of them, and every file but in its own worktree while the identity
// of the data folder or the scratch folders cannot be read; it is a regular file; git does not ignore it, and, in a
// folder that is no git repository, no name on its path begins with a dot (`.env`, `.ssh/…`), the conversation's
// folder's own path included (a conversation working in `~/.ssh` is shown none of it, #902); it has no other name (a hard link could make a file
// from anywhere on the volume look as if it were in the folder); it is at
// most 256 KB; and it is UTF-8 text with no NUL. No refusal's words hold a path. The check and the read are of the same file: it is opened with no link followed anywhere
// on its path (O_NOFOLLOW_ANY on macOS; on Linux the opened descriptor's own path is read back), without waiting on a
// pipe, and the opened file must be the one checked (device and inode), so a file swapped for a link, or for another
// file, between the check and the read is refused.
//
// Bounds on the work a phone, or anything on the socket, can ask for again and again (#902). What either reads is kept
// a while, and never shown again once the rules would refuse it now (`keepFolders`, for the engine itself):
// - Each conversation's folder, read from its AgentDoc once and then kept up to date from the documents' commits: a
//   commit that changes the AgentDoc gives the new one, a retirement or a copy forgets it, and a read a commit
//   overtook is not kept.
// - Which conversations pi² made a worktree for, read from its record once and then kept up to date from its commits,
//   as each conversation's folder is.
// - The last answer of `projects.folders`, for OFFERED_MS, while what it was made of is the same: the folders used
//   (projects', agents' and the recent conversations' but those pi² made a worktree for, each with when), the
//   worktrees' folders the record names, and the projects' names and repositories, all in memory. A project deleted or
//   renamed, an agent removed, a conversation deleted, moved or used, a worktree made or removed, and the key differs.
//   Before it is given again, each folder used that it offers is judged again in full (`lent`) against pi²'s folders
//   and their identities read again then: followed again on its way (`realOutside`), checked to have the real path it
//   had and to hold none of pi²'s folders (`holdsOwn`), and each folder it offers to be a folder still (some system
//   calls a name of each way): one gone, moved behind a link, a link pointed elsewhere, a way that now passes through
//   pi²'s folders though it ends where it did, or the identity of the data folder, a scratch folder or a worktree the
//   record names that cannot be read now, makes it read everything again, and then nothing is offered. What can be stale is only a repository's name read from `.git/config`,
//   for OFFERED_MS.
// - The files each conversation links to, by its folder and its newest entry: entries never change once committed, so
//   while the newest is the same, so is what the transcript links to. A new entry, or another folder, reads the
//   transcript again. Only which files are linked is kept: every other check (git's ignore rules among them) runs at
//   each request, so a file that became ignored, or moved out, is refused at once.
// And a device may ask for at most PREVIEWS_PER_MINUTE files a minute: each runs git, and each is logged.

import { type BigIntStats, constants, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { AgentDoc, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import type { Client } from "./clients.ts";
import { commandEnvironment } from "./environment.ts";
import type { Engine, Feature } from "./features.ts";
import { maskKeys } from "./devices.ts";
import { parseRemote } from "./github.ts";
import { runOffThread } from "./offthread.ts";
import { allProjects, type Project, Projects, wireOfferedFolder } from "./projects.ts";
import { wireReadFolderOffers } from "./reach.ts";
import { scratchRoot } from "./scratch.ts";
import { type AgentProfile, Agents, Library, type Meta } from "./state.ts";
import { toItem } from "./transcript.ts";
import { allWorktrees, WORKTREES_KIND, worktreeRecord, worktreeRecordIn } from "./worktrees.ts";

/** The most folders offered at once. */
export const MAX_FOLDERS = 50;
/** How many of the newest conversations the person started lend their folders. */
export const RECENT_CONVERSATIONS = 200;
/** The largest file shown on a phone, in bytes (5.7). */
export const MAX_PREVIEW = 256 * 1024;
/** How long an answer of `projects.folders` is given again while nothing it was made of changed (#902). */
export const OFFERED_MS = 5_000;
/** How many conversations' linked files are kept (#902). */
export const LINKED_KEPT = 32;
/** How many files a device may be shown in a minute (#902): a person tapping links, never a script reading a folder. */
export const PREVIEWS_PER_MINUTE = 30;
/** The most links followed, and names gone through, working out the way of one folder used (#1254): past it, it lends none. */
export const MAX_LINKS = 32;
export const MAX_NAMES = 128;

// What a phone is told, and why.
export const NOT_OFFERED = "That folder is not one your Mac offers for a new project. Choose one it offers, or make the project on the Mac.";
export const NO_FOLDER = "This conversation has no folder, so none of its files is shown on the phone.";
export const NOT_A_PATH = "That is not the path of a file on the Mac.";
export const NOT_LINKED = "The conversation does not link to that file. Only a file its agent's answers link to is shown on the phone.";
export const FOLDER_GONE = "The conversation's folder is not on the Mac any more.";
export const MISSING = "There is no file there. It may have been moved or deleted.";
export const OUTSIDE = "That file is outside the conversation's folder once its links are followed, so it is not shown on the phone.";
export const IN_GIT = "That file is inside git's own folder (.git), which is not shown on the phone.";
export const NOT_A_FILE = "That is not a file pi² shows: a folder, a link, a pipe or a device is not shown on the phone.";
export const IN_PI2 = "That file is in pi²'s own data or a scratch folder, which is not shown on the phone.";
export const DOT_OUTSIDE_GIT =
	"That file, or a folder it is in, has a name that begins with a dot, as secrets' often do (.env, .ssh), and its folder is no git repository, so it is not shown on the phone.";
export const HARD_LINK = "That file has another name on the Mac (a hard link), so pi² cannot tell it lies only in the conversation's folder. It is not shown on the phone.";
export const IGNORED = "git ignores that file, so it is not shown on the phone: an ignored file often holds secrets, as an .env file does.";
export const GIT_UNKNOWN = "pi² could not tell whether git ignores that file, so it is not shown on the phone.";
export const NOT_TEXT = "That file is not text: only UTF-8 text is shown on the phone.";
export const CHANGED = "That file changed while pi² read it. Try again.";
export const TOO_MANY_PREVIEWS = `This phone asked for more than ${PREVIEWS_PER_MINUTE} files in a minute. Wait a minute, then try again.`;
export const tooLarge = (size: number) => `That file is too large to show on the phone: ${Math.ceil(size / 1024)} KB, of at most ${MAX_PREVIEW / 1024} KB.`;

export type OfferedFolder = { path: string; name: string; where?: string; project?: string; repository?: string };

/** macOS's open(2) flag that refuses a symbolic link anywhere on the path, not only at its end (sys/fcntl.h). */
const O_NOFOLLOW_ANY = 0x20000000;

/**
 * Where macOS mounts the data volume. `/Users`, `/private` and others are in it, and are reached from `/` by that short
 * name too, so what is stored by the short name is also held by each folder above this one (#1254).
 */
const DATA_VOLUME = "/System/Volumes/Data";

let wired: Engine | undefined;

/** What is kept for one engine between requests (#902; see the top of this file). */
type Kept = {
	now: () => number;
	/** Each conversation's folder by its AgentDoc (null for none), kept up to date from the documents' commits. */
	cwds: Map<number, string | null>;
	/** The reads of a conversation's AgentDoc under way: a commit to it marks them overtaken, and they are not kept. */
	reading: Map<number, Set<{ overtaken: boolean }>>;
	/** What pi²'s record of the worktrees it made says, kept up to date from its commits; undefined until read. */
	managed?: Managed;
	/** The reads of that record under way: a commit to it marks them overtaken, and they are not kept. */
	readingManaged: Set<{ overtaken: boolean }>;
	/** The last answer, what it was made of, and the folders used that it offers, each by the real path it had then. */
	offered?: { key: string; at: number; folders: OfferedFolder[]; sources: [string, string][] };
	/** By conversation, the files its transcript links to, as of its newest entry, read with its folder then. */
	linked: Map<number, { folder: string; newest: unknown; paths: Set<string> }>;
};
const kept = new WeakMap<Engine, Kept>();
const AGENT_DOC = AgentDoc.definition.kind;

/** A conversation's folder as its AgentDoc gives it: null for none. */
const cwdIn = (doc: unknown): string | null => {
	const cwd = (doc as { cwd?: unknown } | undefined)?.cwd;
	return typeof cwd === "string" ? cwd : null;
};

/**
 * Keep what `projects.folders` and `files.preview` read for `engine`, from now until its documents' session ends (see
 * the top of this file). The feature calls it as the engine starts; a test, with a stand-in engine and clock.
 */
export function keepFolders(engine: Engine, now: () => number = Date.now): void {
	if (kept.has(engine)) return;
	const state: Kept = { now, cwds: new Map(), reading: new Map(), readingManaged: new Set(), linked: new Map() };
	kept.set(engine, state);
	engine.harness().observeCommits({
		advance: ({ changes }) => {
			for (const change of changes) {
				if ((change.type === "document" || change.type === "document.copy") && change.record.kind === WORKTREES_KIND) {
					for (const read of state.readingManaged) read.overtaken = true;
					// The whole record as committed; one retired or copied, or a change without its value, is read again when asked
					// for, never taken for none.
					state.managed = change.type === "document" && change.kind === "change" && change.value !== undefined ? managedIn(change.value) : undefined;
					continue;
				}
				if ((change.type !== "document" && change.type !== "document.copy") || change.record.kind !== AGENT_DOC || change.conversationId === undefined) continue;
				const id = Number(change.conversationId);
				for (const read of state.reading.get(id) ?? []) read.overtaken = true;
				// The value is the whole document as committed; a copy carries none, and is read again when asked for.
				if (change.type === "document" && change.kind === "change" && state.cwds.has(id)) state.cwds.set(id, cwdIn(change.value));
				else state.cwds.delete(id);
			}
		},
		// Nothing more is seen of the documents, so nothing kept could be trusted.
		end: () => void kept.delete(engine),
	});
}

/**
 * What pi²'s record of the worktrees it made says (#1254): the conversations it made one for, by id, or "all" when the
 * record is there but damaged, so that a damaged record never reads as one naming none; and each worktree's folder.
 */
type Managed = { ids: ReadonlySet<string> | "all"; folders: string[] };

/** What the record as stored says: undefined is no record, so no worktree. */
const managedIn = (doc: unknown): Managed => {
	if (doc === undefined) return { ids: new Set(), folders: [] };
	const conversations = doc !== null && typeof doc === "object" ? (doc as { conversations?: unknown }).conversations : undefined;
	if (conversations === null || typeof conversations !== "object" || Array.isArray(conversations)) return { ids: "all", folders: [] };
	const folders: string[] = [];
	for (const worktree of Object.values(conversations)) {
		const path = worktree !== null && typeof worktree === "object" ? (worktree as { path?: unknown }).path : undefined;
		if (typeof path === "string" && path.startsWith("/")) folders.push(path);
	}
	return { ids: new Set(Object.keys(conversations)), folders };
};

/** Whether conversation `id` may lend its folder: not when pi² made a worktree for it, nor when the record is damaged. */
const lends = (managed: Managed, id: string) => managed.ids !== "all" && !managed.ids.has(id);

/** What pi²'s record of its worktrees says: kept, or read from the record and kept unless a commit overtook the read. */
async function managedOf(engine: Engine, keeping: Kept | undefined): Promise<Managed> {
	if (keeping?.managed !== undefined) return keeping.managed;
	const read = { overtaken: false };
	keeping?.readingManaged.add(read);
	try {
		const managed = managedIn(await worktreeRecord(engine.harness(), engine.context()));
		if (keeping !== undefined && !read.overtaken) keeping.managed = managed;
		return managed;
	} finally {
		keeping?.readingManaged.delete(read);
	}
}

/** Conversation `id`'s folder: kept, or read from its AgentDoc and kept unless a commit overtook the read. */
async function folderOf(engine: Engine, id: number, keeping: Kept | undefined): Promise<string | null | undefined> {
	if (keeping?.cwds.has(id)) return keeping.cwds.get(id);
	const read = { overtaken: false };
	const reads = keeping?.reading.get(id) ?? new Set();
	reads.add(read);
	keeping?.reading.set(id, reads);
	try {
		const cwd = cwdIn(await engine.harness().snapshot(AgentDoc, id as unknown as ConversationId, engine.context()));
		if (keeping !== undefined && !read.overtaken) keeping.cwds.set(id, cwd);
		return cwd;
	} catch {
		// A conversation that cannot be read lends no folder.
		return undefined;
	} finally {
		reads.delete(read);
		if (reads.size === 0) keeping?.reading.delete(id);
	}
}

/**
 * Whether what an answer offered is still as it was: each folder used that it offers lends the real path it lent then,
 * judged again in full against pi²'s folders as they are now (a folder moved behind a link, a link pointed elsewhere, or
 * a way that came to pass through one of pi²'s folders by any name, has not), and each folder it offers is still a folder.
 */
function stillThere(last: NonNullable<Kept["offered"]>, privates: Privates): boolean {
	try {
		return last.sources.every(([path, found]) => lent(path, privates) === found) && last.folders.every((folder) => statSync(folder.path).isDirectory());
	} catch {
		return false;
	}
}

const real = (path: string): string | null => {
	try {
		return realpathSync.native(path);
	} catch {
		return null;
	}
};
const within = (path: string, folder: string) => path === folder || path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);

/** A path with the home folder written `~`, as the person knows it. */
function shown(path: string, home = homedir()): string {
	if (home.length <= 1) return path;
	if (path === home) return "~";
	return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** `owner/name` of the GitHub repository a folder is a checkout of, from its own `.git/config`; undefined otherwise. */
function repositoryOf(folder: string): string | undefined {
	try {
		const config = `${folder}/.git/config`;
		const info = lstatSync(config);
		if (!info.isFile() || info.size > 64 * 1024) return undefined;
		let origin = false;
		for (const line of readFileSync(config, "utf8").split("\n")) {
			const section = /^\s*\[([^\]]*)\]/.exec(line);
			if (section !== null) origin = /^remote\s+"origin"$/.test(section[1]!.trim());
			const url = origin ? /^\s*url\s*=\s*(.+?)\s*$/.exec(line) : null;
			if (url !== null) {
				const found = parseRemote(url[1]!);
				return found === undefined ? undefined : `${found.owner}/${found.name}`;
			}
		}
	} catch {
		// No repository, or one this cannot read: it is offered without.
	}
	return undefined;
}

type Used = { used: Map<string, number>; use: (path: string | null | undefined, at: number) => void; projects: Project[]; started: [string, Meta][] };

/**
 * What the folders offered are made of, from the projects, agents and library given: each folder of a project or an
 * agent, with when it was used, the projects not deleted, and the newest conversations the person started, whose
 * folders `use` adds.
 */
function usedFolders(all: Project[], agents: AgentProfile[], conversations: Record<string, Meta>): Used {
	const used = new Map<string, number>();
	const use = (path: string | null | undefined, at: number) => {
		if (typeof path !== "string" || !path.startsWith("/")) return;
		used.set(path, Math.max(used.get(path) ?? 0, at));
	};
	const deleted = new Set(all.filter((project) => project.deletedAt !== undefined).map((project) => project.id));
	const projects = all.filter((project) => project.deletedAt === undefined);
	for (const project of projects) use(project.folder, project.updatedAt);
	for (const agent of agents) {
		if (agent.removedAt === undefined && !(agent.projectId !== undefined && deleted.has(agent.projectId))) use(agent.cwd, agent.updatedAt ?? agent.createdAt);
	}
	const started = Object.entries(conversations)
		.filter(([, meta]) => meta.deleted !== true && meta.parent === undefined && meta.chat !== true && !(meta.projectId !== undefined && deleted.has(meta.projectId)))
		.sort(([, a], [, b]) => b.updatedAt - a.updatedAt)
		.slice(0, RECENT_CONVERSATIONS);
	return { used, use, projects, started };
}

/** A folder's identity on the disk, `device:inode`, whatever name reaches it: undefined when nothing is there, null when it cannot be told. */
function identity(path: string): string | null | undefined {
	try {
		const info = statSync(path, { bigint: true });
		return `${info.dev}:${info.ino}`;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "ENOENT" || code === "ENOTDIR" ? undefined : null;
	}
}

/**
 * The identities of `path` (a real path) and of each folder on its way up to `/`, each read with no link followed; null
 * when one cannot be read. One of pi²'s folders holds it, by whatever name macOS gives the way (`/System/Volumes/Data/…`,
 * `/.nofollow/…`, another case), only if that folder's identity is among them (files.preview, #1254). A few system calls.
 */
function heldIn(path: string): Set<string> | null {
	const found = new Set<string>();
	for (let at = path; ; at = dirname(at)) {
		try {
			const info = lstatSync(at, { bigint: true });
			found.add(`${info.dev}:${info.ino}`);
		} catch {
			return null;
		}
		if (dirname(at) === at) return found;
	}
}

/**
 * Where `folder`, which is not there, would be were it made now (#1254): `there`, the real path of the nearest place on
 * its way that is there, and `path`, its names still missing after that; so that `/tmp/x` not made yet is known as
 * `/private/tmp/x`, the real path it will have. Null when that cannot be told: a place that cannot be read, or a link
 * that leads nowhere, which could come to lead anywhere.
 */
function placeOf(folder: string): { path: string; there: string } | null {
	const missing: string[] = [];
	for (let at = resolve(folder); ; at = dirname(at)) {
		try {
			lstatSync(at);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if ((code !== "ENOENT" && code !== "ENOTDIR") || at === dirname(at)) return null;
			missing.unshift(basename(at));
			continue;
		}
		const there = real(at);
		return there === null ? null : { path: join(there, ...missing), there };
	}
}

/**
 * pi²'s own folders (#1254): `own`, the data folder and the scratch folders, each as given and by its real path, which no
 * folder offered is in or holds; `ways`, those and the worktrees at the paths pi²'s record names, which no folder used
 * may pass through on its way; and the identities of each (#1733), since macOS gives a folder more than one absolute
 * name that realpath keeps as given (`/System/Volumes/Data/…` beside the ordinary one, `/.nofollow/…`), so that no
 * comparison of text alone tells them. `ownNames`, each own folder's names from `/`, by which `holdsOwn` looks for it
 * under a folder. For an own folder not there now, its real path is the one it would have, and `ownIds` and `ownNames`
 * have the nearest folder on its way that is there, which will hold it (`placeOf`). `untold` when the identity of one
 * that is there cannot be read, or where one not there would be: then no folder used lends any. `mountIds`, when the data
 * volume holds one of those `holdsOwn` looks for, the identities of DATA_VOLUME and each folder above it, which then
 * hold it too, though none of its names says so (`/System/Volumes` for `/Users/…`); empty otherwise.
 */
type Privates = { own: string[]; ways: string[]; ownIds: Set<string>; wayIds: Set<string>; ownNames: string[][]; mountIds: Set<string>; untold: boolean };

export function privateFolders(home: string, worktrees: readonly string[], scratch = scratchRoot(home)): Privates {
	const given = [home, scratch];
	let untold = false;
	// The real folders that would hold an own folder that is not there now.
	const holders: string[] = [];
	const placed = given.map((folder) => {
		const found = real(folder);
		if (found !== null) return found;
		const place = placeOf(folder);
		if (place === null) {
			untold = true;
			return folder;
		}
		holders.push(place.there);
		return place.path;
	});
	const own = [...new Set([...given, ...placed])];
	const ways = [...new Set([...own, ...worktrees, ...worktrees.map((folder) => real(folder) ?? folder)])];
	const ids = (folders: readonly string[]) => {
		const found = new Set<string>();
		for (const folder of folders) {
			const id = identity(folder);
			if (id === null) untold = true;
			else if (id !== undefined) found.add(id);
		}
		return found;
	};
	// The holders only among what `holdsOwn` looks for, never among the ways: a folder beside the own one, in the same
	// holder (another folder in /tmp), lends as it does once the own one is there.
	const ownIds = ids([...own, ...holders]);
	const wayIds = ids(ways);
	const ownNames = [...new Set([...own, ...holders].map((folder) => resolve(folder)))].map((folder) => folder.split("/").filter((name) => name !== ""));
	const privates: Privates = { own, ways, ownIds, wayIds, ownNames, mountIds: new Set(), untold };
	if (holdsOwn(DATA_VOLUME, privates)) {
		const holding = heldIn(DATA_VOLUME);
		if (holding === null) privates.untold = true;
		else privates.mountIds = holding;
	}
	return privates;
}

/**
 * Whether folder `found` (a real path) is or holds one of pi²'s own folders under another name (#1733), or, for one not
 * there now, the nearest folder that will hold it (#1254): each tail of such a folder's names, from the whole path to
 * its last name, is looked for under `found`, a name at a time with no link followed, and is one if its identity is one
 * of theirs. So `/System/Volumes/Data`, or the home folder by that name,
 * holds the data folder; a folder holding only a link to it, or a folder of the same name, does not. The folders above
 * `/System/Volumes/Data` hold what it does by none of those tails, so they are told by their own identity (`mountIds`,
 * #1254), by whatever name each is reached; the folders beside them are not among those. A name that is
 * there but cannot be read counts as one, since what is under it cannot be told. `found` itself is read once, and then
 * each name of a tail at most once.
 */
function holdsOwn(found: string, privates: Privates): boolean {
	let top: BigIntStats;
	try {
		top = lstatSync(found, { bigint: true });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code !== "ENOENT" && code !== "ENOTDIR";
	}
	if (privates.mountIds.has(`${top.dev}:${top.ino}`)) return true;
	for (const names of privates.ownNames) {
		tails: for (let from = 0; from <= names.length; from++) {
			let at = found;
			try {
				let info = top;
				for (const name of names.slice(from)) {
					at = at === "/" ? `/${name}` : `${at}/${name}`;
					info = lstatSync(at, { bigint: true });
					if (info.isSymbolicLink()) continue tails;
				}
				if (privates.ownIds.has(`${info.dev}:${info.ino}`)) return true;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== "ENOENT" && code !== "ENOTDIR") return true;
			}
		}
	}
	return false;
}

/**
 * `path`'s real path, worked out a name at a time from `/`, each link followed where it is met, as the system does; or
 * null when any place on its way is one of pi²'s `ways` or in one, or the way cannot be told: a name missing or
 * unreadable, more than MAX_LINKS links or MAX_NAMES names, or the identity of one of those folders (#1254). Each place
 * is taken by its real path and by its identity (#1733), so one of pi²'s folders reached by another name (a link, a
 * chain of links, `/System/Volumes/Data/…`, `/.nofollow/…`, another case), or a link out of one, is found wherever on
 * the way it is; passing through a folder that only holds one of them (the home folder) is no matter.
 */
export function realOutside(path: string, privates: Privates): string | null {
	if (privates.untold || !path.startsWith("/")) return null;
	const ways = privates.ways;
	const inside = (place: string) => ways.some((folder) => within(place, folder));
	const pending = path.split("/").reverse();
	let at = "/";
	let links = 0;
	let names = 0;
	while (pending.length > 0) {
		const name = pending.pop()!;
		if (name === "") continue;
		if (++names > MAX_NAMES) return null;
		if (name === ".") continue;
		// `at` is a real path, so its parent is one too, and was passed on the way to it.
		if (name === "..") {
			at = dirname(at);
			continue;
		}
		const next = at === "/" ? `/${name}` : `${at}/${name}`;
		try {
			const info = lstatSync(next, { bigint: true });
			if (info.isSymbolicLink()) {
				if (++links > MAX_LINKS || inside(next)) return null;
				const target = readlinkSync(next);
				if (target.startsWith("/")) at = "/";
				pending.push(...target.split("/").reverse());
				continue;
			}
			// One of pi²'s folders under any name: since each place before it was judged, a way into one meets it here.
			if (privates.wayIds.has(`${info.dev}:${info.ino}`)) return null;
		} catch {
			return null;
		}
		// By its real path, which also gives a name written in another case as the folder's own.
		const found = real(next);
		if (found === null || inside(found)) return null;
		at = found;
	}
	return inside(at) ? null : at;
}

/**
 * The real path folder `path` used lends, or null for none. Never in pi²'s own folders, nor holding one (the home
 * folder, `~/Library`, `/`): by the path as used, and once links are followed, since a folder in one can be a link out
 * (a managed worktree's subfolder, #1464); nor by a way that passes through one, or a worktree pi² made, or cannot be
 * told (#1254); nor by another name for either, by identity (#1733). Each path used is judged by itself, so a folder
 * another path reaches safely is still offered by that one.
 */
export function lent(path: string, privates: Privates): string | null {
	const found = real(path);
	const mine = (one: string) => privates.own.some((folder) => within(one, folder) || within(folder, one));
	if (found === null || mine(path) || mine(resolve(path)) || mine(found)) return null;
	if (realOutside(path, privates) !== found || holdsOwn(found, privates) || maskKeys(found) !== found) return null;
	try {
		return statSync(found).isDirectory() ? found : null;
	} catch {
		return null;
	}
}

/**
 * The folders to offer from what was used, each by its real path, in the order to show them, at most MAX_FOLDERS; with
 * the real path each folder used had, and the projects by their folders' real paths.
 */
function chosenFolders(home: string, used: Map<string, number>, projects: Project[], worktrees: readonly string[]) {
	const privates = privateFolders(home, worktrees);
	const byReal = new Map<string, number>();
	const resolved = new Map<string, string>();
	for (const [path, at] of used) {
		const found = lent(path, privates);
		if (found === null) continue;
		byReal.set(found, Math.max(byReal.get(found) ?? 0, at));
		resolved.set(path, found);
	}
	// A project's folder by its real path too, should it have become a link since it was set.
	const projectOf = new Map(projects.filter((project) => project.folder !== null).map((project) => [real(project.folder!) ?? project.folder!, project]));
	const ordered = [...byReal].sort(([pathA, a], [pathB, b]) => Number(projectOf.has(pathA)) - Number(projectOf.has(pathB)) || b - a);
	return { paths: ordered.slice(0, MAX_FOLDERS).map(([path]) => path), resolved, projectOf };
}

/**
 * The paths `offeredFolders` would offer at this moment, read inside the commit `tx` that is about to let an agent read
 * a folder a paired phone added or allowed (#1464 and its security read): the projects, the agents, the library, pi²'s
 * record of the worktrees it made (read without making it) and each recent conversation's folder all from that
 * commit's own documents, so the whole set is worked out from one view
 * and from all of it, never from what is kept between requests nor from the last answer; each folder used is resolved
 * again on the disk. Only reads through `tx` are awaited: the caller checks and writes after it with nothing awaited.
 */
export async function offeredIn(tx: Tx, home: string | undefined = wired?.home): Promise<Set<string>> {
	if (home === undefined) return new Set();
	const all = Object.values((await tx.doc(Projects)).projects);
	const agents = Object.values((await tx.doc(Agents)).agents);
	const { conversations } = await tx.doc(Library);
	const { used, use, projects, started } = usedFolders(all, agents, conversations);
	const managed = managedIn(await worktreeRecordIn(tx));
	for (const [id, meta] of started) {
		if (lends(managed, id)) use(cwdIn(await tx.doc(AgentDoc, Number(id) as unknown as ConversationId)), meta.updatedAt);
	}
	return new Set(chosenFolders(home, used, projects, managed.folders).paths);
}

/** The folders the Mac offers a phone for a new project now, in the order to show them (see the top of this file). */
export async function offeredFolders(engine: Engine | undefined = wired): Promise<OfferedFolder[]> {
	if (engine === undefined) return [];
	const { used, use, projects, started } = usedFolders(Object.values(allProjects()), Object.values(engine.agents()), engine.library().conversations);
	const keeping = kept.get(engine);
	const managed = await managedOf(engine, keeping);
	for (const [id, meta] of started) if (lends(managed, id)) use(await folderOf(engine, Number(id), keeping), meta.updatedAt);
	// Folders of conversations no longer among the newest are forgotten now and then: read again should they come back.
	if (keeping !== undefined && keeping.cwds.size > 2 * RECENT_CONVERSATIONS) {
		const recent = new Set(started.map(([id]) => Number(id)));
		for (const id of keeping.cwds.keys()) if (!recent.has(id)) keeping.cwds.delete(id);
	}
	// The last answer again, while it was made of the same, each folder used that it offers still has the real path it had,
	// and each folder it offers is still a folder.
	const key = JSON.stringify([
		[...used],
		managed.folders,
		projects.filter((project) => project.folder !== null).map((project) => [project.folder, project.name, project.repository?.owner ?? null, project.repository?.name ?? null]),
	]);
	const last = keeping?.offered;
	if (
		keeping !== undefined &&
		last !== undefined &&
		last.key === key &&
		keeping.now() - last.at < OFFERED_MS &&
		stillThere(last, privateFolders(engine.home, managed.folders))
	) {
		return last.folders.map((folder) => ({ ...folder }));
	}
	const { paths, resolved, projectOf } = chosenFolders(engine.home, used, projects, managed.folders);
	const offered = paths.map((path) => {
		const project = projectOf.get(path);
		const repository = project?.repository != null ? `${project.repository.owner}/${project.repository.name}` : repositoryOf(path);
		return {
			path,
			name: basename(path) || path,
			where: shown(dirname(path)),
			...(project === undefined ? {} : { project: project.name }),
			...(repository === undefined ? {} : { repository }),
		};
	});
	if (keeping !== undefined) {
		const offeredPaths = new Set(paths);
		const sources = [...resolved].filter(([, found]) => offeredPaths.has(found));
		keeping.offered = { key, at: keeping.now(), folders: offered.map((folder) => ({ ...folder })), sources };
	}
	return offered;
}

/**
 * `projects.create`'s folder from a phone, checked again as the project is made: one `projects.folders` offers at this
 * moment, by its exact text, as the phone was given it. Nothing the phone names is looked up on the disk unless it is
 * already one of those; then it is checked to be still that folder, with no link on its way.
 */
export async function offeredFolder(value: unknown): Promise<string | null> {
	if (value === null) return null;
	if (typeof value !== "string" || value.trim() === "") throw new Error("folder must be a folder's path, or null");
	if (!(await offeredFolders()).some((folder) => folder.path === value)) throw new Error(NOT_OFFERED);
	try {
		if (real(value) !== value || !statSync(value).isDirectory()) throw new Error(NOT_OFFERED);
	} catch {
		throw new Error(NOT_OFFERED);
	}
	return value;
}

// ---- files.preview

/**
 * The absolute path a link's target names, by its text alone, as the Mac's file links take it (FileLink.path in
 * app/Sources/FileLinkKit): an absolute path, `~` or `~/…`, a `file:` address with no host but `localhost`, or a path
 * relative to the conversation's folder; with `.` and `..` worked out. Null when it names no file on the Mac.
 */
export function linkPath(target: string, folder: string, home = homedir()): string | null {
	const text = target.trim();
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
	if (text === "" || text.length > 4096 || /[\u0000-\u001f\u007f]/.test(text)) return null;
	let path: string;
	if (/^file:/i.test(text)) {
		const address = /^file:\/\/(?:localhost)?(\/[^?#]*)/i.exec(text);
		if (address === null) return null;
		try {
			path = decodeURIComponent(address[1]!);
		} catch {
			return null;
		}
		// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
		if (path.startsWith("//") || /[\u0000-\u001f\u007f]/.test(path)) return null;
	} else if (/^[a-z][a-z0-9+.-]*:/i.test(text) || text.startsWith("//")) return null;
	else if (text === "~") path = home;
	else if (text.startsWith("~/")) path = home + text.slice(1);
	else if (text.startsWith("/")) path = text;
	else if (/^[#?~]/.test(text)) return null;
	else path = `${folder.endsWith("/") ? folder : `${folder}/`}${text}`;
	const names: string[] = [];
	for (const name of path.split("/")) {
		if (name === "" || name === ".") continue;
		if (name === "..") names.pop();
		else names.push(name);
	}
	return `/${names.join("/")}`;
}

/**
 * The targets of the links in `markdown` that the conversation's page could draw as file links: inline links and
 * pictures, and autolinks to `file:` addresses, outside fenced code and code spans. A target given in angle brackets
 * is taken without them.
 */
export function linkTargets(markdown: string): string[] {
	const prose: string[] = [];
	let fence: string | null = null;
	for (const line of markdown.split("\n")) {
		const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
		if (fence === null && marker !== undefined) fence = marker;
		else if (fence !== null && marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = null;
		else if (fence === null) prose.push(line);
	}
	const text = prose.join("\n").replace(/(`+)[\s\S]*?\1/g, " ");
	const targets: string[] = [];
	// The bare target is never empty: an empty one let `\s*` either side of it share a run of white space, and the search
	// took time growing with the square of its length (minutes for a megabyte, on the engine's thread).
	for (const found of text.matchAll(/\]\(\s*(?:<([^<>\n]*)>|([^\s()<>]+(?:\([^\s()<>]*\)[^\s()<>]*)*|(?:\([^\s()<>]*\)[^\s()<>]*)+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\s*\)/g)) {
		targets.push(found[1] ?? found[2]!);
	}
	for (const found of text.matchAll(/<(file:[^<>\s]+)>/gi)) targets.push(found[1]!);
	return targets;
}

const ANOTHER_REPOSITORY = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM"]);

/** What git says of `path`, relative to `folder` (a real path): ignored, kept, no repository there, or it cannot tell. */
async function gitIgnores(folder: string, path: string): Promise<"ignored" | "kept" | "no repository" | "unknown"> {
	// --no-index: a file that matches an ignore rule counts as ignored even if git tracks it. core.fsmonitor off: asking
	// runs nothing the repository's own configuration names.
	const { error, stderr } = await runOffThread("git", ["-c", "core.fsmonitor=false", "check-ignore", "--no-index", "-q", "--", path], {
		cwd: folder,
		timeout: 20_000,
		// None of the variables that would make git ask another repository than the folder's. A name git reads as a
		// pathspec's magic (":(glob)…") makes it fail, and the file is refused as one git could not tell of.
		env: Object.fromEntries(
			Object.entries(commandEnvironment({ GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" })).filter(([name]) => !ANOTHER_REPOSITORY.has(name)),
		),
	});
	if (error === null) return "ignored";
	if (error.code === 1) return "kept";
	if (error.code === 128 && /not a git repository/i.test(stderr)) return "no repository";
	return "unknown";
}

type Conversation = NonNullable<Awaited<ReturnType<ReturnType<Engine["harness"]>["conversation"]>>>;

/**
 * The files conversation `id`'s agent's answers link to, each by the path its target names read against `folder`. Kept
 * by the folder and the conversation's newest entry: entries never change once committed, so the same newest entry
 * means the same transcript; a new one, or another folder, reads it all again.
 */
async function linkedFiles(engine: Engine, id: number, conv: Conversation, folder: string): Promise<ReadonlySet<string>> {
	const keeping = kept.get(engine);
	let newest: unknown;
	if (keeping !== undefined) {
		newest = (await conv.entries({ order: "descending" }, 1, undefined, engine.context())).items[0]?.id;
		const known = keeping.linked.get(id);
		if (known !== undefined && newest !== undefined && known.newest === newest && known.folder === folder) return known.paths;
	}
	const paths = new Set<string>();
	let cursor: unknown;
	for (;;) {
		const batch = await conv.entries({ order: "ascending" }, 500, cursor as never, engine.context());
		for (const entry of batch.items) {
			const item = toItem(entry);
			if (item?.kind !== "assistant") continue;
			for (const target of linkTargets(item.text)) {
				const path = linkPath(target, folder);
				if (path !== null) paths.add(path);
			}
		}
		cursor = (batch as { next?: unknown }).next;
		if (cursor === undefined || batch.items.length === 0) break;
	}
	if (keeping !== undefined && newest !== undefined) {
		// The conversation asked last goes to the end; past LINKED_KEPT, the one asked longest ago is forgotten.
		keeping.linked.delete(id);
		keeping.linked.set(id, { folder, newest, paths });
		if (keeping.linked.size > LINKED_KEPT) keeping.linked.delete(keeping.linked.keys().next().value!);
	}
	return paths;
}

/**
 * Whether `folder` (a real path) is in the worktree pi² made for conversation `id`, or, for a sub-chat, for the
 * conversation it works for, whose folder it joins: by pi²'s record of each, never by where the folder is (#902). In it by
 * its text, or by identity under another name macOS gives it (`/System/Volumes/Data/…`, #1254): the worktree is then
 * one of the folders on `folder`'s way.
 */
async function inOwnWorktree(engine: Engine, id: number, folder: string, data: string): Promise<boolean> {
	const conversations = engine.library().conversations;
	const made = await allWorktrees(engine.harness(), engine.context());
	const way = heldIn(folder);
	let at: number | undefined = id;
	for (let hops = 0; at !== undefined && hops < 16; hops++) {
		const worktree = made[String(at)];
		const path = typeof worktree?.path === "string" ? real(worktree.path) : null;
		const known = path === null ? null : identity(path);
		const inIt = path !== null && (within(folder, path) || (typeof known === "string" && way?.has(known) === true));
		if (path !== null && path.startsWith(`${data}/worktrees/`) && inIt) return true;
		at = conversations[String(at)]?.parent;
	}
	return false;
}

/**
 * `files.preview { id, path }`: the text of a file conversation `id` links to, and its size in bytes; see the top of
 * this file. `between` runs after the checks and before the read: the test swaps the file there.
 */
export async function previewFile(params: Record<string, unknown>, engine: Engine | undefined = wired, between?: () => Promise<void>): Promise<{ text: string; size: number }> {
	if (engine === undefined) throw new Error(NO_FOLDER);
	const id = params.id;
	const meta = typeof id === "number" ? engine.library().conversations[String(id)] : undefined;
	if (meta === undefined || meta.deleted === true) throw new Error(`Unknown conversation: ${String(id)}`);
	if (typeof params.path !== "string") throw new Error(NOT_A_PATH);
	const doc = await engine.harness().snapshot(AgentDoc, id as unknown as ConversationId, engine.context());
	const folder = (doc as { cwd?: string | null } | undefined)?.cwd ?? null;
	if (folder === null || !folder.startsWith("/")) throw new Error(NO_FOLDER);
	const asked = linkPath(params.path, folder);
	if (asked === null) throw new Error(NOT_A_PATH);

	// Linked from one of its agent's answers, by the same reading of a target.
	const conv = await engine.harness().conversation(id as unknown as ConversationId, engine.context());
	if (conv === undefined) throw new Error(`Unknown conversation: ${String(id)}`);
	if (!(await linkedFiles(engine, id as number, conv, folder)).has(asked)) throw new Error(NOT_LINKED);

	// Under the folder: by its text first, so that a link out tells nothing of what is there; then once links are
	// followed. Then what it is: pi²'s own and git's own are refused before anything is said of the file itself.
	const realFolder = real(folder);
	if (realFolder === null) throw new Error(FOLDER_GONE);
	const folderText = linkPath(folder, "/") ?? folder;
	if (asked === folderText || asked === realFolder || !(within(asked, folderText) || within(asked, realFolder))) throw new Error(OUTSIDE);
	const file = real(asked);
	if (file === null) throw new Error(MISSING);
	if (file === realFolder || !within(file, realFolder)) throw new Error(OUTSIDE);
	const relative = realFolder === "/" ? file.slice(1) : file.slice(realFolder.length + 1);
	if (relative.split("/").includes(".git")) throw new Error(IN_GIT);
	// pi²'s data folder (its settings, endpoints and MCP servers' command lines, 5.7) and the scratch folders, but for the
	// conversation's own worktree there, which is its folder: never another conversation's, nor a folder holding several.
	// By text, and by identity (#1254), since realpath keeps another absolute name macOS gives a folder as it was given
	// (`/System/Volumes/Data/…`, `/.nofollow/…`): one of them is in the file's way by any name. Where the identity of one
	// of them that is there, or of a folder on the file's way, cannot be read, the file counts as in them.
	const data = real(engine.home) ?? engine.home;
	const pi2Own = [data, real(scratchRoot(engine.home)) ?? scratchRoot(engine.home)];
	const way = heldIn(file);
	const inPi2 = pi2Own.some((own) => {
		const known = identity(own);
		return within(file, own) || known === null || way === null || (known !== undefined && way.has(known));
	});
	if (inPi2 && !(await inOwnWorktree(engine, id as number, realFolder, data))) throw new Error(IN_PI2);
	const checked = lstatSync(file, { bigint: true });
	if (!checked.isFile()) throw new Error(NOT_A_FILE);
	// git before the size and the other name, so that nothing is said of a file git ignores.
	const git = await gitIgnores(realFolder, relative);
	if (git === "ignored") throw new Error(IGNORED);
	if (git === "unknown") throw new Error(GIT_UNKNOWN);
	// The conversation's folder's own names too, by its text and once links are followed: one working in `~/.ssh`, or
	// through a link to it, is shown nothing there.
	const dotted = (path: string) => path.split("/").some((name) => name.startsWith("."));
	if (git === "no repository" && (dotted(relative) || dotted(realFolder) || dotted(folderText))) throw new Error(DOT_OUTSIDE_GIT);
	if (checked.nlink > 1n) throw new Error(HARD_LINK);
	if (checked.size > BigInt(MAX_PREVIEW)) throw new Error(tooLarge(Number(checked.size)));

	// The read, of the file checked and nothing else: no link followed anywhere on its path, no wait on a pipe.
	await between?.();
	const darwin = process.platform === "darwin";
	if (!darwin && process.platform !== "linux") throw new Error("Files are shown on a phone only from a Mac.");
	// macOS refuses O_NOFOLLOW beside O_NOFOLLOW_ANY (EINVAL), which covers it.
	const flags = constants.O_RDONLY | constants.O_NONBLOCK | (darwin ? O_NOFOLLOW_ANY : constants.O_NOFOLLOW);
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(file, flags);
	} catch {
		throw new Error(CHANGED);
	}
	try {
		if (!darwin && readlinkSync(`/proc/self/fd/${handle.fd}`) !== file) throw new Error(CHANGED);
		const opened = await handle.stat({ bigint: true });
		if (!opened.isFile() || opened.dev !== checked.dev || opened.ino !== checked.ino) throw new Error(CHANGED);
		if (opened.nlink > 1n) throw new Error(HARD_LINK);
		const buffer = Buffer.alloc(MAX_PREVIEW + 1);
		let size = 0;
		for (;;) {
			const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
			if (bytesRead === 0) break;
			size += bytesRead;
			if (size > MAX_PREVIEW) throw new Error(tooLarge(Number(opened.size)));
		}
		const bytes = buffer.subarray(0, size);
		if (bytes.includes(0)) throw new Error(NOT_TEXT);
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		} catch {
			throw new Error(NOT_TEXT);
		}
		return { text, size };
	} finally {
		await handle.close();
	}
}

/** When each device was last shown files, the last minute's, by device, in `performance.now()`'s milliseconds. */
const previewsBy = new Map<string, number[]>();

/**
 * Counts one `files.preview` from `device`, or refuses it, in words the phone shows, when it asked for
 * PREVIEWS_PER_MINUTE in the last minute. Counted before any of the work, whether it is then shown or refused; one
 * refused here is not counted, so a phone that keeps asking is shown files again a minute after its last one shown.
 * On a monotonic clock (#997), so that a change of the Mac's clock neither holds a phone back nor gives it a new count.
 */
export function previewCounted(device: string, now = performance.now()): void {
	const recent = (previewsBy.get(device) ?? []).filter((at) => now - at < 60_000);
	if (recent.length >= PREVIEWS_PER_MINUTE) {
		previewsBy.set(device, recent);
		throw new Error(TOO_MANY_PREVIEWS);
	}
	recent.push(now);
	previewsBy.set(device, recent);
}

export const folders: Feature = (_host, engine) => {
	wired = engine;
	wireOfferedFolder(offeredFolder, NOT_OFFERED);
	wireReadFolderOffers((tx) => offeredIn(tx, engine.home));
	return {
		start: async () => keepFolders(engine),
		handlers: {
			/** `{}`: `{ folders: [{ path, name, where?, project?, repository? }] }`, the folders offered for a new project. */
			"projects.folders": async () => ({ folders: await offeredFolders(engine) }),
			/** `{ id, path }`: `{ text, size }` of a text file the conversation links to, under its folder; a device's counted. */
			"files.preview": async (params, connection) => {
				const device = (connection as Client | undefined)?.device?.id;
				if (device !== undefined) previewCounted(device);
				return previewFile(params, engine);
			},
		},
	};
};
