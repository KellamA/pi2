// What a paired phone may see of the Mac's folders and files (#698, docs/iphone.md 4.2 and 5.7): `projects.folders` and
// `files.preview` (engine/src/folders.ts). First what needs no engine: reading a link's target as the conversation's
// page does, and a file swapped between the check and the read, with a stand-in engine in this process. Then a real
// engine on a throwaway data folder, driven over its socket: which folders it offers and which it never does, and every
// refusal of `files.preview` with its words. engine/test/devices.ts sends both from a phone in a session, with
// `projects.create` given a folder offered and one not.

import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import fs, { appendFileSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { AgentDoc, type Tx } from "@earendil-works/pi-durable";
import { folderOfferedTo, offeredToDevice } from "../src/answers.ts";
import type { Engine } from "../src/features.ts";
import {
	CHANGED,
	DOT_OUTSIDE_GIT,
	folders,
	GIT_UNKNOWN,
	HARD_LINK,
	IGNORED,
	IN_GIT,
	IN_PI2,
	keepFolders,
	lent,
	linkPath,
	linkTargets,
	MAX_FOLDERS,
	MAX_NAMES,
	MAX_PREVIEW,
	MISSING,
	NO_FOLDER,
	NOT_A_FILE,
	NOT_A_PATH,
	NOT_LINKED,
	NOT_OFFERED,
	NOT_TEXT,
	OFFERED_MS,
	OUTSIDE,
	offeredFolder,
	offeredFolders,
	offeredIn,
	PREVIEWS_PER_MINUTE,
	previewCounted,
	previewFile,
	privateFolders,
	TOO_MANY_PREVIEWS,
	tooLarge,
} from "../src/folders.ts";
import { Projects, projects, wireOfferedFolder, wireProjectDeviceStanding } from "../src/projects.ts";
import { wireReadFolderOffers } from "../src/reach.ts";
import { scratchRoot } from "../src/scratch.ts";
import { Agents, Library } from "../src/state.ts";
import { EngineClient, standInApp, testKeychain } from "./patience.ts";

// Repositories made here use a fixed identity and none of the person's own git settings.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.PI2_DEMO_TOKENS_PER_SECOND ??= "100000";
process.env.PI2_LOGIN_SHELL ??= "off";
// conversation.configure is the person's, taken from the app's connection: a stand-in takes this test's for it.
process.env.PI2_APP_BUNDLE = standInApp();

const work = realpathSync(mkdtempSync(join(tmpdir(), "pi2-folders-")));
const home = join(work, "home");
mkdirSync(home);
// The stand-in engine's data folder, and its scratch root, which is in the short private folder all engines share.
const standHome = join(work, "stand-home");
mkdirSync(standHome);
const standScratch = scratchRoot(standHome);
const KEYCHAIN_SERVICE = testKeychain(`dev.pi2.credentials.test-folders-${process.pid}`);
let engine: ChildProcess | undefined;
process.on("SIGTERM", () => process.exit(143));
process.on("SIGINT", () => process.exit(130));
process.on("exit", () => {
	if (engine !== undefined && engine.exitCode === null && engine.signalCode === null) engine.kill("SIGKILL");
	rmSync(work, { recursive: true, force: true });
	rmSync(standScratch, { recursive: true, force: true });
	try {
		while (true) execFileSync("/usr/bin/security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE], { stdio: "ignore" });
	} catch {
		// None left.
	}
});

function step(text: string): void {
	console.log(`ok  ${text}`);
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

// ---- Reading a link's target (as markdown.js and FileLink.path do)

{
	const folder = "/x/repo";
	assert.equal(linkPath("notes.md", folder, "/h"), "/x/repo/notes.md");
	assert.equal(linkPath("./a/../notes.md", folder, "/h"), "/x/repo/notes.md");
	assert.equal(linkPath("../other/notes.md", folder, "/h"), "/x/other/notes.md", "worked out by its text; the folder check comes after");
	assert.equal(linkPath("/x/repo/notes.md", folder, "/h"), "/x/repo/notes.md");
	assert.equal(linkPath("~/notes.md", folder, "/h"), "/h/notes.md");
	assert.equal(linkPath("file:///x/repo/my%20notes.md", folder, "/h"), "/x/repo/my notes.md");
	assert.equal(linkPath("file://localhost/x/repo/a.md#top", folder, "/h"), "/x/repo/a.md");
	for (const target of ["https://example.com/a.md", "file://elsewhere/a.md", "mailto:a@b", "//host/a", "#top", "?q", "~other/a", "", "a\nb", "javascript:x"]) {
		assert.equal(linkPath(target, folder, "/h"), null, target);
	}
	assert.deepEqual(
		linkTargets('See [the notes](notes.md), ![a picture](pics/a.png "title") and <file:///x/repo/b.md>, [spaced](<my notes.md>), [p](a(1).md).\n`[in code](code.md)`\n```\n[in a fence](fence.md)\n```\n[after](after.md)'),
		["notes.md", "pics/a.png", "my notes.md", "a(1).md", "after.md", "file:///x/repo/b.md"],
	);
	step("a link's target is read as the conversation's page reads it: links, pictures and file: autolinks outside code, relative to the folder");

	// A long run of white space after `](`, which took time growing with its square (3.6 s at 64,000 characters, minutes
	// at a megabyte). Now it is linear: a megabyte, and fifty such lines, each far under a bound no load reaches.
	for (const text of [`](${" ".repeat(1_000_000)}x`, `${`](${" ".repeat(4_000)}\n`.repeat(50)}`, `[a](${" ".repeat(1_000_000)}`]) {
		const began = performance.now();
		assert.deepEqual(linkTargets(text), []);
		const took = performance.now() - began;
		assert.ok(took < 10_000, `${took} ms for ${text.length} characters`);
	}
	assert.deepEqual(linkTargets(`[a](${" ".repeat(10_000)}notes.md${" ".repeat(10_000)})`), ["notes.md"]);
	step("a megabyte of white space after a link's opening is searched at once, not in time growing with its square");
}

// ---- A file swapped between the check and the read, with a stand-in engine

{
	const folder = join(work, "swap");
	const outside = join(work, "swap-outside");
	mkdirSync(join(folder, "sub"), { recursive: true });
	mkdirSync(join(outside, "sub"), { recursive: true });
	for (const name of ["a.md", "b.md", "c.md", "d.md", "sub/inner.md"]) writeFileSync(join(folder, name), `inside ${name}\n`);
	writeFileSync(join(outside, "secret.md"), "outside\n");
	writeFileSync(join(outside, "sub", "inner.md"), "outside inner\n");
	const answer = "[a](a.md) [b](b.md) [c](c.md) [d](d.md) [inner](sub/inner.md)";
	const stand: Engine = {
		home: standHome,
		library: () => ({ conversations: { "1": { title: "", createdAt: 0, updatedAt: 0, access: "read" } } }),
		context: () => ({}) as never,
		harness: () =>
			({
				snapshot: async () => ({ cwd: folder }),
				conversation: async () => ({ entries: async () => ({ items: [{ id: 1, kind: "message", model: [{ role: "assistant", content: [{ type: "text", text: answer }] }] }] }) }),
			}) as never,
	} as unknown as Engine;
	assert.deepEqual(await previewFile({ id: 1, path: "a.md" }, stand), { text: "inside a.md\n", size: 12 });
	await assert.rejects(
		previewFile({ id: 1, path: "a.md" }, stand, async () => {
			rmSync(join(folder, "a.md"));
			symlinkSync(join(outside, "secret.md"), join(folder, "a.md"));
		}),
		{ message: CHANGED },
		"the file swapped for a link out",
	);
	await assert.rejects(
		previewFile({ id: 1, path: "b.md" }, stand, async () => {
			renameSync(join(folder, "b.md"), join(folder, "b-was.md"));
			writeFileSync(join(folder, "b.md"), "another file\n");
		}),
		{ message: CHANGED },
		"the file swapped for another",
	);
	await assert.rejects(
		previewFile({ id: 1, path: "sub/inner.md" }, stand, async () => {
			renameSync(join(folder, "sub"), join(folder, "sub-was"));
			symlinkSync(join(outside, "sub"), join(folder, "sub"));
		}),
		{ message: CHANGED },
		"a folder on its path swapped for a link out",
	);
	await assert.rejects(
		previewFile({ id: 1, path: "c.md" }, stand, async () => {
			rmSync(join(folder, "c.md"));
			execFileSync("mkfifo", [join(folder, "c.md")]);
		}),
		{ message: CHANGED },
		"the file swapped for a pipe, which is not waited on",
	);
	await assert.rejects(
		previewFile({ id: 1, path: "d.md" }, stand, async () => appendFileSync(join(folder, "d.md"), "x".repeat(MAX_PREVIEW + 10))),
		{ message: tooLarge(MAX_PREVIEW + 10 + 12) },
		"a file that grows past the cap as it is read",
	);
	step("a file swapped between the check and the read, for a link out, another file or a pipe, or a folder on its path swapped for a link, or grown past the cap, is refused");
}

// ---- Which folders, with a stand-in engine; and pi²'s own files

{
	const at = (name: string) => {
		const path = join(work, "offer", name);
		mkdirSync(path, { recursive: true });
		return path;
	};
	const [agentFolder, removedAgent, top, subChat, chat, deletedConversation] = ["agent", "removed-agent", "top", "sub-chat", "chat", "deleted"].map(at);
	mkdirSync(join(standScratch, "1"), { recursive: true });
	writeFileSync(join(standScratch, "1", "notes.md"), "a scratch file\n");
	const meta = (updatedAt: number, extra: Record<string, unknown> = {}) => ({ title: "", createdAt: 0, updatedAt, access: "read", ...extra });
	const cwds: Record<string, string> = { "1": top, "2": subChat, "3": chat, "4": deletedConversation, "5": standScratch, "6": dirname(standHome), "7": "/", "8": standHome };
	const offering: Engine = {
		home: standHome,
		agents: () => ({
			a: { id: "a", cwd: agentFolder, createdAt: 10 },
			r: { id: "r", cwd: removedAgent, createdAt: 20, removedAt: 30 },
			slash: { id: "slash", cwd: "/", createdAt: 5 },
			scratch: { id: "scratch", cwd: join(standScratch, "1"), createdAt: 5 },
			holder: { id: "holder", cwd: work, createdAt: 5 },
		}),
		library: () => ({
			conversations: {
				"1": meta(100),
				"2": meta(200, { parent: 1 }),
				"3": meta(300, { chat: true }),
				"4": meta(400, { deleted: true }),
				"5": meta(50),
				"6": meta(50),
				"7": meta(50),
				"8": meta(50),
			},
		}),
		context: () => ({}) as never,
		// pi²'s record of the worktrees it made: none here (a record that is there but damaged would let no conversation lend).
		harness: () => ({ snapshot: async (doc: unknown, id: number) => (doc === AgentDoc ? { cwd: cwds[String(id)] ?? null } : undefined) }) as never,
	} as unknown as Engine;
	const offered = (await offeredFolders(offering)).map((folder) => folder.path);
	assert.deepEqual(offered, [top, agentFolder], "a top-level conversation's and an agent's, the one used last first");
	assert.ok(!folderOfferedTo("a-device", top), "told to no device by itself: remote.ts tells the device the answer went to (#1464)");
	step("never offered: a removed agent's, a sub-chat's, a chat's, a deleted conversation's folder, /, a scratch folder, the data folder, or a folder holding it");

	const folder = dirname(standScratch);
	const inScratch: Engine = {
		home: standHome,
		library: () => ({ conversations: { "1": meta(1) } }),
		context: () => ({}) as never,
		harness: () =>
			({
				snapshot: async () => ({ cwd: folder }),
				conversation: async () => ({
					entries: async () => ({ items: [{ id: 1, kind: "message", model: [{ role: "assistant", content: [{ type: "text", text: `[n](${standScratch.slice(folder.length + 1)}/1/notes.md)` }] }] }] }),
				}),
			}) as never,
	} as unknown as Engine;
	await assert.rejects(previewFile({ id: 1, path: `${standScratch.slice(folder.length + 1)}/1/notes.md` }, inScratch), { message: IN_PI2 });
	step("a file in a scratch folder is not shown, whatever the conversation's folder");
}

// ---- What is kept between requests, and what makes it stale (#902), with a stand-in engine and clock

{
	const at = (name: string) => {
		const path = join(work, "kept", name);
		mkdirSync(path, { recursive: true });
		return path;
	};
	const [first, second, third, linkedTo, retargeted, movedTo] = ["first", "second", "third", "linked-to", "retargeted", "moved-to"].map(at);
	git(first, "init", "-q");
	git(first, "remote", "add", "origin", "git@github.com:example/first.git");
	const meta = (updatedAt: number) => ({ title: "", createdAt: 0, updatedAt, access: "read" }) as Record<string, unknown>;
	const conversations: Record<string, Record<string, unknown>> = { "1": meta(30), "2": meta(20), "3": meta(10) };
	const cwds: Record<string, string> = { "1": first, "2": second, "3": third };
	let clock = 1_000_000;
	let snapshots = 0;
	let during: (() => void) | undefined;
	let observer: { advance(publication: unknown, context: unknown): void } | undefined;
	const stand = {
		home: standHome,
		agents: () => ({}),
		library: () => ({ conversations }),
		context: () => ({}),
		harness: () => ({
			snapshot: async (doc: unknown, id: number) => {
				// pi²'s record of the worktrees it made, here none: read once, then kept from its commits.
				if (doc !== AgentDoc) return { conversations: {} };
				snapshots++;
				const cwd = cwds[String(id)];
				const then = during;
				during = undefined;
				then?.();
				return { cwd };
			},
			observeCommits: (given: typeof observer) => {
				observer = given;
				return { detach() {} };
			},
		}),
	} as unknown as Engine;
	keepFolders(stand, () => clock);
	const offered = async () => (await offeredFolders(stand)).map((folder) => (folder.repository === undefined ? folder.path : `${folder.path} ${folder.repository}`));
	const commit = (id: number, change: Record<string, unknown>) =>
		observer!.advance({ seq: 1, changes: [{ type: "document", record: { kind: "pi.agent" }, conversationId: id, ...change }] }, {});

	// Inside a commit (#1464): every source from the commit's own documents, each conversation's folder among them.
	const txCwds: Record<string, string> = { ...cwds };
	const tx = {
		doc: async (definition: unknown, id?: number) => {
			if (definition === Projects) return { projects: {} };
			if (definition === Agents) return { agents: {} };
			if (definition === Library) return { conversations };
			return { cwd: txCwds[String(id)] };
		},
		existingDoc: async () => undefined,
	} as unknown as Tx;
	const inCommit = async () => [...(await offeredIn(tx, standHome))];
	assert.deepEqual(await inCommit(), [first, second, third], "in a commit, complete before anything was kept (#1464)");
	assert.equal(snapshots, 0, "and from the commit's documents, not the engine's snapshots");
	assert.deepEqual(await offered(), [`${first} example/first`, second, third]);
	assert.equal(snapshots, 3, "each conversation's document read once");
	git(first, "remote", "set-url", "origin", "git@github.com:example/renamed.git");
	assert.deepEqual(await offered(), [`${first} example/first`, second, third], "the same answer: .git/config not read again");
	assert.equal(snapshots, 3, "and no document read again");
	clock += OFFERED_MS;
	assert.deepEqual(await offered(), [`${first} example/renamed`, second, third], "made again once its time is up");
	assert.equal(snapshots, 3, "with each conversation's folder as the commits left it, not read again");
	step("projects.folders: a second call within the cache's life reads no document and no .git/config again; the folders are kept from the documents' commits after that");

	rmSync(third, { recursive: true });
	assert.deepEqual(await inCommit(), [first, second], "in a commit, worked out again at once, never from the answer kept");
	assert.deepEqual(await offered(), [`${first} example/renamed`, second], "a folder removed a moment ago is not offered");
	renameSync(second, `${second}-was`);
	symlinkSync(linkedTo, second);
	assert.deepEqual(await offered(), [`${first} example/renamed`, linkedTo], "nor one that is now a link: its real path is");
	rmSync(second);
	symlinkSync(retargeted, second);
	assert.deepEqual(await offered(), [`${first} example/renamed`, retargeted], "nor, once the link points elsewhere, where it pointed, though that is still there");
	commit(1, { kind: "change", value: { cwd: movedTo } });
	txCwds["1"] = movedTo;
	assert.deepEqual(await inCommit(), [movedTo, retargeted], "in a commit, a conversation moved as its document says");
	assert.deepEqual(await offered(), [movedTo, retargeted], "a conversation moved by a commit lends its new folder, not its old");
	assert.equal(snapshots, 3, "from the commit itself");
	commit(2, { kind: "retire" });
	assert.deepEqual(await offered(), [movedTo, retargeted]);
	assert.equal(snapshots, 4, "a document retired is read again");
	conversations["1"]!.deleted = true;
	assert.deepEqual(await inCommit(), [retargeted], "nor, in a commit, one deleted");
	assert.deepEqual(await offered(), [retargeted], "a conversation deleted a moment ago lends none");
	// A read a commit overtook is not kept: read again next time.
	commit(2, { kind: "retire" });
	during = () => commit(2, { kind: "change", value: { cwd: movedTo } });
	await offered();
	assert.equal(snapshots, 5);
	assert.deepEqual(await offered(), [retargeted]);
	assert.equal(snapshots, 6, "the read the commit overtook was not kept");
	await offered();
	assert.equal(snapshots, 6, "the next one is");
	step("projects.folders never offers from what it kept a folder removed or turned into a link, where a link pointed before, a conversation's old folder after a commit moved it, or a deleted conversation's; a retired document, or a read a commit overtook, is read again");
}

{
	const folder = join(work, "kept", "linking");
	const elsewhere = join(work, "kept", "linking-elsewhere");
	mkdirSync(folder, { recursive: true });
	mkdirSync(elsewhere, { recursive: true });
	writeFileSync(join(folder, "a.md"), "a here\n");
	writeFileSync(join(folder, "b.md"), "b here\n");
	writeFileSync(join(elsewhere, "a.md"), "a elsewhere\n");
	const answer = (id: number, text: string) => ({ id, kind: "message", model: [{ role: "assistant", content: [{ type: "text", text }] }] });
	const items = [answer(1, "[a](a.md)")];
	let cwd = folder;
	let scans = 0;
	const conversations: Record<string, Record<string, unknown>> = { "1": { title: "", createdAt: 0, updatedAt: 0, access: "read" } };
	const stand = {
		home: standHome,
		library: () => ({ conversations }),
		context: () => ({}),
		harness: () => ({
			snapshot: async () => ({ cwd }),
			observeCommits: () => ({ detach() {} }),
			conversation: async () => ({
				entries: async (query: { order: string }, limit: number) => {
					if (query.order === "descending") return { items: items.slice(-limit).reverse() };
					scans++;
					return { items };
				},
			}),
		}),
	} as unknown as Engine;
	keepFolders(stand);
	const preview = (path: string) => previewFile({ id: 1, path }, stand).then((shown) => shown.text, (error: Error) => error.message);
	assert.equal(await preview("a.md"), "a here\n");
	assert.equal(scans, 1);
	assert.equal(await preview("a.md"), "a here\n");
	assert.equal(await preview("b.md"), NOT_LINKED);
	assert.equal(scans, 1, "the transcript is not read again while its newest entry is the same");
	items.push(answer(2, "[b](b.md)"));
	assert.equal(await preview("b.md"), "b here\n", "a new entry: read again");
	assert.equal(scans, 2);
	cwd = elsewhere;
	assert.equal(await preview("a.md"), "a elsewhere\n", "another folder: the links read against it");
	assert.equal(await preview(`${folder}/a.md`), NOT_LINKED, "and no longer against the old one");
	assert.equal(await preview("b.md"), MISSING);
	assert.equal(scans, 3);
	conversations["1"]!.deleted = true;
	assert.equal(await preview("a.md"), "Unknown conversation: 1", "a conversation deleted shows nothing it linked");
	step("files.preview reads a transcript's links again only for a new entry or another folder, and never shows from what it kept a file the folder no longer links to");

	// At most PREVIEWS_PER_MINUTE a minute from a device, in words the phone shows; the Mac's app is not counted.
	conversations["1"]!.deleted = false;
	const handler = folders({} as never, stand).handlers!["files.preview"]!;
	const from = (device?: string) => handler({ id: 1, path: "unlinked.md" }, device === undefined ? {} : { device: { id: device, session: "s" } }).then(() => "shown", (error: Error) => error.message);
	for (let n = 0; n < PREVIEWS_PER_MINUTE; n++) assert.equal(await from("phone"), NOT_LINKED);
	assert.equal(await from("phone"), TOO_MANY_PREVIEWS, "one more in the same minute");
	assert.ok(!TOO_MANY_PREVIEWS.includes("/"));
	assert.equal(await from("another phone"), NOT_LINKED, "each device has its own");
	assert.equal(await from(), NOT_LINKED, "the app is not counted");
	assert.doesNotThrow(() => previewCounted("phone", performance.now() + 60_000), "a minute later, it may again");
	// On a monotonic clock (#997): the Mac's clock set back a day neither holds a phone back, nor set forward gives it a
	// new count. Only this process's Date.now is moved, never the system's clock.
	const wallClock = Date.now;
	try {
		for (let n = 0; n < PREVIEWS_PER_MINUTE; n++) previewCounted("clock phone");
		Date.now = () => wallClock() + 86_400_000;
		assert.throws(() => previewCounted("clock phone"), { message: TOO_MANY_PREVIEWS }, "the clock set forward a day gives no new count");
		for (let n = 0; n < PREVIEWS_PER_MINUTE; n++) previewCounted("another clock phone");
		Date.now = () => wallClock() - 86_400_000;
		assert.doesNotThrow(() => previewCounted("another clock phone", performance.now() + 60_000), "the clock set back a day holds no phone back a minute later");
	} finally {
		Date.now = wallClock;
	}
	step(`files.preview: at most ${PREVIEWS_PER_MINUTE} a minute from each device, then refused in words the phone shows`);
}

{
	// The worktree pi² made for a conversation is its folder, and its sub-chats', which join it; no other conversation's.
	const worktree = join(standHome, "worktrees", "repo-1", "branch");
	mkdirSync(worktree, { recursive: true });
	writeFileSync(join(worktree, "notes.md"), "in its worktree\n");
	const meta = (extra: Record<string, unknown> = {}) => ({ title: "", createdAt: 0, updatedAt: 0, access: "read", ...extra });
	const stand = {
		home: standHome,
		library: () => ({ conversations: { "1": meta(), "2": meta({ parent: 1 }), "3": meta({ parent: 2 }), "4": meta() } }),
		context: () => ({}),
		harness: () => ({
			snapshot: async (doc: unknown) => (doc === AgentDoc ? { cwd: worktree } : { conversations: { "1": { path: worktree } } }),
			conversation: async () => ({
				entries: async () => ({ items: [{ id: 1, kind: "message", model: [{ role: "assistant", content: [{ type: "text", text: "[n](notes.md)" }] }] }] }),
			}),
		}),
	} as unknown as Engine;
	const preview = (id: number) => previewFile({ id, path: "notes.md" }, stand).then((shown) => shown.text, (error: Error) => error.message);
	assert.equal(await preview(1), "in its worktree\n", "the conversation's own");
	assert.equal(await preview(2), "in its worktree\n", "its sub-chat's");
	assert.equal(await preview(3), "in its worktree\n", "and that one's");
	assert.equal(await preview(4), IN_PI2, "not another conversation's, working in it");
	step("the worktree pi² made for a conversation is its folder and its sub-chats', and no other conversation's");
}

{
	// A conversation's folder in one of pi²'s managed worktrees, as given, that is a link to a folder outside them (a
	// checkout's subfolder that is a link on its branch, #1464): never offered, to the picker nor in a commit. A link
	// elsewhere is followed, and its folder offered.
	const lent = join(work, "lent");
	const [outsideFolder, elsewhere] = [join(lent, "outside"), join(lent, "elsewhere")];
	mkdirSync(outsideFolder, { recursive: true });
	mkdirSync(elsewhere);
	const checkout = join(standHome, "worktrees", "repo-2", "branch");
	mkdirSync(checkout, { recursive: true });
	symlinkSync(outsideFolder, join(checkout, "linked"));
	symlinkSync(elsewhere, join(lent, "to-elsewhere"));
	const cwds: Record<string, string> = { "1": join(checkout, "linked"), "2": join(lent, "to-elsewhere") };
	const conversations = { "1": { title: "", createdAt: 0, updatedAt: 20, access: "read" }, "2": { title: "", createdAt: 0, updatedAt: 10, access: "read" } };
	const stand = {
		home: standHome,
		agents: () => ({}),
		library: () => ({ conversations }),
		context: () => ({}),
		harness: () => ({ snapshot: async (doc: unknown, id: number) => (doc === AgentDoc ? { cwd: cwds[String(id)] } : undefined) }),
	} as unknown as Engine;
	const tx = {
		doc: async (definition: unknown, id?: number) =>
			definition === Projects ? { projects: {} } : definition === Agents ? { agents: {} } : definition === Library ? { conversations } : { cwd: cwds[String(id)] },
		existingDoc: async () => undefined,
	} as unknown as Tx;
	assert.deepEqual((await offeredFolders(stand)).map((folder) => folder.path), [elsewhere], "what a phone is sent");
	assert.deepEqual([...(await offeredIn(tx, standHome))], [elsewhere], "what is offered in a commit");
	step("a folder in one of pi²'s managed worktrees that is a link out is not offered, to the picker nor in a commit");
}

{
	// A conversation pi² made a worktree for lends no folder, to the picker nor in a commit, by pi²'s record of that
	// worktree, whatever its path says (#1254, the second read of #1506): here one reached through another name for the
	// worktrees' folder, then a link out on its branch, which a check of the path as used and once links are followed
	// cannot tell from a folder outside pi²'s. A folder something else lends is offered still, and the record coming or
	// going is followed at once, the picker's kept answer included. All in this test's own temporary folders.
	const aliased = join(work, "aliased");
	const [outsideFolder, second, third] = ["outside", "second", "third"].map((name) => join(aliased, name));
	for (const folder of [outsideFolder, second, third]) mkdirSync(folder, { recursive: true });
	const checkout = join(standHome, "worktrees", "repo-3", "branch");
	mkdirSync(checkout, { recursive: true });
	symlinkSync(outsideFolder, join(checkout, "linked"));
	const alias = join(aliased, "another-name-for-worktrees");
	symlinkSync(join(standHome, "worktrees"), alias);
	const viaAlias = join(alias, "repo-3", "branch", "linked");
	assert.equal(realpathSync(viaAlias), outsideFolder);
	const meta = (updatedAt: number) => ({ title: "", createdAt: 0, updatedAt, access: "read" });
	const conversations = { "1": meta(40), "2": meta(30), "3": meta(20) };
	const cwds: Record<string, string> = { "1": viaAlias, "2": second, "3": third };
	const record = (path: string) => ({ path, branch: "branch", repo: join(aliased, "repo"), origin: third, base: null, baseCommit: "0", createdAt: 0 });
	let records: Record<string, unknown> = { "1": record(checkout), "2": record(checkout) };
	// The second folder is an agent's too, used before the conversations: offered whatever conversation 2 lends.
	const agents = { a: { id: "a", cwd: second, createdAt: 5 } };
	let clock = 2_000_000;
	let recordReads = 0;
	let observer: { advance(publication: unknown, context: unknown): void } | undefined;
	const stand = {
		home: standHome,
		agents: () => agents,
		library: () => ({ conversations }),
		context: () => ({}),
		harness: () => ({
			snapshot: async (doc: unknown, id: unknown) => (doc === AgentDoc ? { cwd: cwds[String(id)] } : (recordReads++, { conversations: records })),
			observeCommits: (given: typeof observer) => {
				observer = given;
				return { detach() {} };
			},
		}),
	} as unknown as Engine;
	keepFolders(stand, () => clock);
	const made: unknown[] = [];
	const tx = {
		doc: async (definition: unknown, id?: number) => {
			if (definition === Projects) return { projects: {} };
			if (definition === Agents) return { agents };
			if (definition === Library) return { conversations };
			if (definition === AgentDoc) return { cwd: cwds[String(id)] };
			made.push(definition);
			return { conversations: records };
		},
		existingDoc: async () => ({ conversations: records }),
	} as unknown as Tx;
	const picker = async () => (await offeredFolders(stand)).map((folder) => folder.path);
	const inCommit = async () => [...(await offeredIn(tx, standHome))];
	assert.deepEqual(await picker(), [third, second], "what a phone is sent: no managed conversation's, the agent's still");
	assert.equal(recordReads, 1);
	assert.deepEqual(await inCommit(), [third, second], "what is offered in a commit");
	assert.deepEqual(made, [], "the record read in the commit without making it");
	const worktreesCommit = (value: Record<string, unknown> | undefined) =>
		observer!.advance(
			{ seq: 1, changes: [value === undefined ? { type: "document", kind: "retire", record: { kind: "pi2.worktrees" } } : { type: "document", kind: "change", record: { kind: "pi2.worktrees" }, value: { conversations: value } }] },
			{},
		);
	// Conversation 2's worktree removed: it lends its folder again, as it was used last, within the kept answer's life.
	records = { "1": record(checkout) };
	worktreesCommit(records);
	assert.deepEqual(await picker(), [second, third], "a conversation whose worktree record went lends again at once");
	assert.deepEqual(await inCommit(), [second, third]);
	records = { "1": record(checkout), "2": record(checkout) };
	worktreesCommit(records);
	assert.deepEqual(await picker(), [third, second], "and lends none at once once it has one again");
	assert.deepEqual(await inCommit(), [third, second]);
	assert.equal(recordReads, 1, "the record kept from its commits");
	// The record retired: read again, never taken for none.
	worktreesCommit(undefined);
	clock += 1;
	assert.deepEqual(await picker(), [third, second], "a retired record is read again");
	assert.equal(recordReads, 2);
	assert.deepEqual(made, []);
	step("a conversation pi² made a worktree for lends no folder to the picker nor in a commit, by its record, through another name for the worktrees' folder and a link out too; another source's folder is kept, and the record's changes are followed at once");
}

{
	// A fork of a conversation pi² made a worktree for takes that conversation's folder, its AgentDoc copied as it stood at
	// the fork (pi durable's `fork: "asOf"`), and pi²'s record names no worktree for the fork (#1254, the read of
	// 1094891). So each folder used is judged by its whole way, a name at a time, to the picker, its kept answer and in a
	// commit alike: a way through another name for the worktrees' folder or a chain of links to it, then a link out; one
	// into a worktree the record names that was moved out of the data folder; one that cannot be told within MAX_NAMES.
	// The same folder reached by an ordinary way (through this test's folder, which holds the data folder) is offered,
	// and stops being so once that way passes through a worktree, its end the same. A damaged record lets no
	// conversation lend. All in this test's own temporary folders.
	const base = join(work, "ways");
	const [outsideFolder, plain, moved, third] = ["outside", "plain", "moved", "third"].map((name) => join(base, name));
	for (const folder of [outsideFolder, plain, moved, third]) mkdirSync(folder, { recursive: true });
	const checkout = join(standHome, "worktrees", "repo-4", "branch");
	mkdirSync(checkout, { recursive: true });
	for (const folder of [checkout, plain, moved]) symlinkSync(outsideFolder, join(folder, "out"));
	symlinkSync(join(standHome, "worktrees"), join(base, "alias"));
	symlinkSync(join(base, "alias"), join(base, "chain-2"));
	symlinkSync("chain-2", join(base, "chain-1"));
	symlinkSync(plain, join(base, "hop"));
	const viaAlias = join(base, "alias", "repo-4", "branch", "out");
	const viaChain = join(base, "chain-1", "repo-4", "branch", "out");
	const viaHop = join(base, "hop", "out");
	const tooLong = `${plain}${"/.".repeat(MAX_NAMES)}`;
	for (const path of [viaAlias, viaChain, viaHop]) assert.equal(realpathSync(path), outsideFolder);
	assert.equal(realpathSync(tooLong), plain);
	const meta = (updatedAt: number) => ({ title: "", createdAt: 0, updatedAt, access: "read" });
	// 1 has the worktree, 2 and 3 are its forks; 6 had one that was moved out of the data folder, 5 is its fork, 7 a
	// conversation set in a link out of it; 8's way is too long to tell.
	const conversations: Record<string, unknown> = { "1": meta(90), "2": meta(80), "3": meta(70), "5": meta(60), "6": meta(50), "7": meta(40), "8": meta(30) };
	const cwds: Record<string, string> = { "1": viaAlias, "2": viaAlias, "3": viaChain, "4": viaHop, "5": moved, "6": moved, "7": join(moved, "out"), "8": tooLong };
	const record = (path: string) => ({ path, branch: "branch", repo: join(base, "repo"), origin: third, base: null, baseCommit: "0", createdAt: 0 });
	const valid = { conversations: { "1": record(checkout), "6": record(moved) } };
	let recordDoc: unknown = valid;
	const agents = { a: { id: "a", cwd: third, createdAt: 5 } };
	let clock = 3_000_000;
	let observer: { advance(publication: unknown, context: unknown): void } | undefined;
	const stand = {
		home: standHome,
		agents: () => agents,
		library: () => ({ conversations }),
		context: () => ({}),
		harness: () => ({
			snapshot: async (doc: unknown, id: unknown) => (doc === AgentDoc ? { cwd: cwds[String(id)] } : recordDoc),
			observeCommits: (given: typeof observer) => {
				observer = given;
				return { detach() {} };
			},
		}),
	} as unknown as Engine;
	keepFolders(stand, () => clock);
	const tx = {
		doc: async (definition: unknown, id?: number) => {
			if (definition === Projects) return { projects: {} };
			if (definition === Agents) return { agents };
			if (definition === Library) return { conversations };
			if (definition === AgentDoc) return { cwd: cwds[String(id)] };
			throw new Error("the record is not made in a commit");
		},
		existingDoc: async () => recordDoc,
	} as unknown as Tx;
	const picker = async () => (await offeredFolders(stand)).map((folder) => folder.path);
	const inCommit = async () => [...(await offeredIn(tx, standHome))];
	const both = async (expected: string[], why: string) => {
		assert.deepEqual(await picker(), expected, `${why}: what a phone is sent`);
		assert.deepEqual(await inCommit(), expected, `${why}: what is offered in a commit`);
	};
	await both([third], "no fork's way through the worktrees, nor a moved worktree's, nor one too long to tell; the agent's still");
	// An ordinary way to the same folder, through a folder that holds the data folder: offered.
	conversations["4"] = meta(100);
	await both([outsideFolder, third], "the same folder by an ordinary way");
	// That way now passes through a worktree, its end the same, within the kept answer's life and with nothing else
	// changed: not offered, the kept answer included.
	rmSync(join(base, "hop"));
	symlinkSync(checkout, join(base, "hop"));
	assert.equal(realpathSync(viaHop), outsideFolder);
	await both([third], "a way that came to pass through a worktree, ending where it did");
	rmSync(join(base, "hop"));
	symlinkSync(plain, join(base, "hop"));
	clock += OFFERED_MS;
	await both([outsideFolder, third], "the ordinary way again");
	// A damaged record, committed or read: no conversation lends, the agent's folder is still offered.
	const worktreesCommit = (value: unknown) => observer!.advance({ seq: 1, changes: [{ type: "document", kind: "change", record: { kind: "pi2.worktrees" }, value }] }, {});
	for (const damaged of [{ conversations: null }, { conversations: [] }, {}, "junk", null]) {
		recordDoc = damaged;
		worktreesCommit(damaged);
		await both([third], `a damaged record, ${JSON.stringify(damaged)}, committed`);
		observer!.advance({ seq: 1, changes: [{ type: "document", kind: "retire", record: { kind: "pi2.worktrees" } }] }, {});
		await both([third], `a damaged record, ${JSON.stringify(damaged)}, read`);
		recordDoc = valid;
		worktreesCommit(valid);
		await both([outsideFolder, third], "the record whole again");
	}
	step("a fork of a managed conversation, which has its folder and no record, lends none by a way through the worktrees (another name, a chain of links, a link out), nor does one into a moved worktree or one too long to tell; the same folder by an ordinary way is offered until that way passes through a worktree, kept answer included; a damaged record lets no conversation lend");
}

// The other absolute names macOS gives a folder that realpath keeps as given (#1733), and whether `alias` is one here.
const prefixes = ["/System/Volumes/Data", "/.nofollow"];
const sameFolder = (alias: string, path: string) => {
	try {
		const [a, b] = [statSync(alias, { bigint: true }), statSync(path, { bigint: true })];
		return a.dev === b.dev && a.ino === b.ino && realpathSync.native(alias) !== realpathSync.native(path);
	} catch {
		return false;
	}
};

{
	// macOS gives every folder on the data volume a second absolute name under /System/Volumes/Data, and every folder one
	// under /.nofollow, and realpath keeps either name as given (#1733, a review of #1254). So pi²'s folders are told by
	// their identity on the disk, device and inode, wherever on a way they are met, and so is a folder that holds one under
	// another name; the case of a name is no matter either. Ordinary folders beside them are offered still, by either name,
	// to the picker, its kept answer, in a commit and when a phone's project is made. A name this Mac does not give is
	// skipped, and said so. All in this test's own temporary folders.
	const base = join(work, "aliases");
	const [outsideFolder, neighbour, plain, moved, third] = ["outside", "neighbour", "plain", "moved", "third"].map((name) => join(base, name));
	for (const folder of [outsideFolder, neighbour, plain, moved, third]) mkdirSync(folder, { recursive: true });
	const checkout = join(standHome, "worktrees", "repo-5", "branch");
	mkdirSync(checkout, { recursive: true });
	for (const folder of [checkout, moved, plain]) symlinkSync(outsideFolder, join(folder, "out"));
	mkdirSync(standScratch, { recursive: true });
	// In the neighbour, a folder named as the data folder is and a link to the data folder: neither makes it hold that.
	mkdirSync(join(neighbour, basename(standHome)));
	symlinkSync(standHome, join(neighbour, "to-data"));
	symlinkSync(join(base, "loop"), join(base, "loop"));
	const meta = (updatedAt: number) => ({ title: "", createdAt: 0, updatedAt, access: "read" });
	let conversations: Record<string, unknown> = {};
	let cwds: Record<string, string> = {};
	const record = (path: string) => ({ path, branch: "branch", repo: join(base, "repo"), origin: third, base: null, baseCommit: "0", createdAt: 0 });
	const valid = { conversations: { "90": record(checkout), "91": record(moved) } };
	let recordDoc: unknown = valid;
	const agents = { a: { id: "a", cwd: third, createdAt: 5 } };
	let clock = 4_000_000;
	let observer: { advance(publication: unknown, context: unknown): void } | undefined;
	const stand = {
		home: standHome,
		agents: () => agents,
		library: () => ({ conversations }),
		context: () => ({}),
		harness: () => ({
			snapshot: async (doc: unknown, id: unknown) => (doc === AgentDoc ? { cwd: cwds[String(id)] } : recordDoc),
			observeCommits: (given: typeof observer) => {
				observer = given;
				return { detach() {} };
			},
		}),
	} as unknown as Engine;
	keepFolders(stand, () => clock);
	folders({} as never, stand);
	const tx = {
		doc: async (definition: unknown, id?: number) => {
			if (definition === Projects) return { projects: {} };
			if (definition === Agents) return { agents };
			if (definition === Library) return { conversations };
			if (definition === AgentDoc) return { cwd: cwds[String(id)] };
			throw new Error("the record is not made in a commit");
		},
		existingDoc: async () => recordDoc,
	} as unknown as Tx;
	const picker = async () => (await offeredFolders(stand)).map((folder) => folder.path);
	const both = async (expected: string[], why: string) => {
		assert.deepEqual(await picker(), expected, `${why}: what a phone is sent`);
		assert.deepEqual([...(await offeredIn(tx, standHome))], expected, `${why}: what is offered in a commit`);
	};
	const worktreesCommit = (value: unknown) => observer!.advance({ seq: 1, changes: [{ type: "document", kind: "change", record: { kind: "pi2.worktrees" }, value }] }, {});

	// The same folders by their ordinary names: the neighbour, the way through `hop` and the agent's.
	symlinkSync(plain, join(base, "hop"));
	conversations = { "1": meta(30), "2": meta(20), "3": meta(100) };
	cwds = { "1": neighbour, "2": join(base, "hop", "out"), "3": standHome };
	await both([neighbour, outsideFolder, third], "ordinary names");

	let tried = 0;
	for (const prefix of prefixes) {
		if (!sameFolder(`${prefix}${base}`, base)) {
			console.log(`skip this Mac gives its folders no second name under ${prefix}, so that alias is not tried`);
			continue;
		}
		tried++;
		const alias = (path: string) => `${prefix}${path}`;
		const aliasNeighbour = realpathSync.native(alias(neighbour));
		assert.notEqual(aliasNeighbour, neighbour, "realpath keeps the other name");
		const via = join(base, `via-${tried}`);
		symlinkSync(alias(join(standHome, "worktrees")), via);
		// Each scenario's own conversations: the stand-in keeps each conversation's folder by its id.
		const id = (n: number) => String(tried * 100 + n);
		const used: [number, string][] = [
			[30, aliasNeighbour],
			[20, neighbour],
			[15, join(base, "hop", "out")],
			[90, alias(standHome)],
			[89, alias(realpathSync(standScratch))],
			[88, alias(work)],
			[87, prefix],
			[86, alias(join(checkout, "out"))],
			[85, alias(join(moved, "out"))],
			[84, join(via, "repo-5", "branch", "out")],
			[83, alias(join(standHome, "worktrees"))],
		];
		const upper = alias(standHome).toUpperCase();
		if (sameFolder(upper, standHome)) used.push([82, upper]);
		else console.log(`skip names here are told apart by case, so the data folder's in capitals under ${prefix} is not tried`);
		conversations = Object.fromEntries(used.map(([n]) => [id(n), meta(n)]));
		cwds = Object.fromEntries(used.map(([n, path]) => [id(n), path]));
		// Under /.nofollow the system follows no link, so a way through one ends nowhere, and is refused as such.
		const endsAt = (path: string) => {
			try {
				return realpathSync(path);
			} catch {
				return null;
			}
		};
		const follows = endsAt(alias(join(plain, "out"))) === outsideFolder;
		if (!follows) console.log(`skip no link is followed under ${prefix}, so its ways through a link end nowhere and are not tried as ways out`);
		for (const n of [86, 85, 84]) assert.equal(endsAt(cwds[id(n)]!), follows ? outsideFolder : null, `${cwds[id(n)]} ends outside`);
		clock += OFFERED_MS;
		const ordinary = [aliasNeighbour, neighbour, outsideFolder, third];
		await both(
			ordinary,
			`under ${prefix}: not the data folder, a scratch folder, a folder holding them, a link out of a worktree, nor a way through the worktrees' folder, each by that name; the neighbour by either name`,
		);
		await assert.rejects(offeredFolder(alias(standHome)), { message: NOT_OFFERED }, "a phone's project in the data folder by that name");
		await assert.rejects(offeredFolder(prefix), { message: NOT_OFFERED }, "nor in the folder that holds it under that name");
		assert.equal(await offeredFolder(aliasNeighbour), aliasNeighbour, "the neighbour by that name is one");
		// A way that came to pass through a worktree by that name, ending where it did, within the kept answer's life.
		rmSync(join(base, "hop"));
		symlinkSync(alias(checkout), join(base, "hop"));
		assert.equal(endsAt(join(base, "hop", "out")), follows ? outsideFolder : null);
		await both([aliasNeighbour, neighbour, third], `under ${prefix}: a way that came to pass through a worktree, the kept answer included`);
		rmSync(join(base, "hop"));
		symlinkSync(plain, join(base, "hop"));
		clock += OFFERED_MS;
		await both(ordinary, `under ${prefix}: the ordinary way again`);
	}
	// The Mac's volume file system names a folder by its device and inode, /.vol/<device>/<inode>: realpath gives that
	// name no path, so nothing reached by it is offered.
	const data = statSync(standHome, { bigint: true });
	const byNumber = `/.vol/${data.dev}/${data.ino}`;
	let numbered = false;
	try {
		const found = statSync(byNumber, { bigint: true });
		numbered = found.dev === data.dev && found.ino === data.ino;
	} catch {
		// No /.vol here.
	}
	if (numbered) {
		conversations = { "901": meta(30), "902": meta(200) };
		cwds = { "901": neighbour, "902": byNumber };
		clock += OFFERED_MS;
		await both([neighbour, third], "the data folder by its number under /.vol");
	} else console.log("skip this Mac names no folder by its number under /.vol, so that name is not tried");
	// A worktree's folder whose identity cannot be read (a link to itself): no folder used lends, since one could reach it
	// by a name its identity would have shown; the record whole again, they do.
	conversations = { "1": meta(30) };
	cwds = { "1": neighbour };
	recordDoc = { conversations: { ...valid.conversations, "92": record(join(base, "loop")) } };
	worktreesCommit(recordDoc);
	await both([], "a worktree whose identity cannot be read");
	recordDoc = valid;
	worktreesCommit(valid);
	await both([neighbour, third], "the record readable again");
	step(
		`pi²'s folders under another absolute name (${tried} of ${prefixes.length} tried here; see any skip above) are told by device and inode: the data folder, a scratch folder, one holding them, a way through a worktree, the kept answer and a phone's project too; the neighbour is offered by either name, and a worktree whose identity cannot be read lets nothing lend`,
	);
}

{
	// A scratch root not there now (#1254): macOS empties /tmp, a link to /private/tmp, so after a restart the scratch
	// folders are made again only when a command needs one. A folder that will hold them then lends nothing before either,
	// by its real path or another name macOS gives it, though the scratch root is known by its path through the link; the
	// folders beside them lend, before, while and after they are there. The same for a data folder not made yet, to the
	// picker, its kept answer and in a commit. A link in this test's own temporary folder stands for /tmp.
	const base = join(work, "not-made");
	const [realTmp, project, neighbour] = ["private/tmp", "private/tmp/project", "neighbour"].map((name) => join(base, name));
	for (const folder of [realTmp, project, neighbour]) mkdirSync(folder, { recursive: true });
	const tmp = join(base, "tmp");
	symlinkSync(realTmp, tmp);
	const short = join(realTmp, "pi2-0");
	const beside = join(short, "beside");
	const scratch = join(tmp, "pi2-0", "scratch-0");
	// In the neighbour, folders named as those that will hold the scratch root: that does not make it hold one.
	mkdirSync(join(neighbour, "tmp", "pi2-0"), { recursive: true });
	const names: ((path: string) => string)[] = [(path) => path];
	for (const prefix of prefixes) {
		if (sameFolder(`${prefix}${base}`, base)) names.push((path) => `${prefix}${path}`);
		else console.log(`skip this Mac gives its folders no second name under ${prefix}, so a scratch root not made yet is not tried by it`);
	}
	const judged = (why: string, holders: string[], others: string[]) => {
		const privates = privateFolders(standHome, [], scratch);
		for (const name of names) {
			for (const folder of holders) assert.equal(lent(name(folder), privates), null, `${why}: ${name(folder)} lends nothing`);
			for (const folder of others) assert.equal(lent(name(folder), privates), realpathSync.native(name(folder)), `${why}: ${name(folder)} lends`);
		}
		assert.equal(lent(tmp, privates), null, `${why}: nor the link`);
		assert.equal(lent(join(tmp, "project"), privates), project, `${why}: a folder beside it, through the link`);
	};
	const above = [realTmp, dirname(realTmp), base];
	judged("neither folder made", above, [project, neighbour]);
	mkdirSync(beside, { recursive: true });
	judged("the short private folder made", [short, ...above], [beside, project, neighbour]);
	mkdirSync(join(scratch, "1"), { recursive: true });
	judged("the scratch root made", [join(short, "scratch-0", "1"), join(short, "scratch-0"), short, ...above], [beside, project, neighbour]);
	rmSync(short, { recursive: true });
	judged("gone again, as after a restart", above, [project, neighbour]);
	// A link that leads nowhere on the way: where the scratch root would be cannot be told, so nothing lends.
	symlinkSync(join(base, "nowhere"), short);
	assert.equal(privateFolders(standHome, [], scratch).untold, true);
	assert.equal(lent(neighbour, privateFolders(standHome, [], scratch)), null, "a link that leads nowhere on the scratch root's way");
	rmSync(short);
	judged("the link gone", above, [project, neighbour]);

	const meta = (updatedAt: number) => ({ title: "", createdAt: 0, updatedAt, access: "read" });
	const conversations = { "1": meta(40), "2": meta(30), "3": meta(20) };
	const cwds: Record<string, string> = { "1": realTmp, "2": project, "3": neighbour };
	const dataFolder = join(tmp, "pi2-data");
	const stand = {
		home: dataFolder,
		agents: () => ({}),
		library: () => ({ conversations }),
		context: () => ({}),
		harness: () => ({
			snapshot: async (doc: unknown, id: unknown) => (doc === AgentDoc ? { cwd: cwds[String(id)] } : undefined),
			observeCommits: () => ({ detach() {} }),
		}),
	} as unknown as Engine;
	keepFolders(stand, () => 5_000_000);
	const tx = {
		doc: async (definition: unknown, id?: number) =>
			definition === Projects ? { projects: {} } : definition === Agents ? { agents: {} } : definition === Library ? { conversations } : { cwd: cwds[String(id)] },
		existingDoc: async () => undefined,
	} as unknown as Tx;
	const both = async (why: string) => {
		assert.deepEqual((await offeredFolders(stand)).map((folder) => folder.path), [project, neighbour], `${why}: what a phone is sent`);
		assert.deepEqual([...(await offeredIn(tx, dataFolder))], [project, neighbour], `${why}: what is offered in a commit`);
	};
	await both("a data folder not made yet");
	mkdirSync(dataFolder);
	await both("once it is made, the kept answer included");
	rmSync(dataFolder, { recursive: true });
	await both("gone again");
	step(
		`a folder that will hold a scratch root or a data folder not there now lends nothing, by its real path or another name (${names.length - 1} of ${prefixes.length} tried here; see any skip above), though that is known through a link as /tmp is; folders beside it lend before, while and after it is there; a way there that cannot be told lets nothing lend`,
	);
}

{
	// The folders above the data volume's own, /System/Volumes and /System, hold pi²'s folders too, though stored by a name
	// that says nothing of them (/Users/…, #1254). None of the Mac's own folders is looked at here: every call folders.ts
	// makes of the disk is answered from a tree in memory, in which, as on macOS, one folder is reached by several names
	// that realpath keeps as given. The data folder stored by each of its names, the scratch root made or not; each folder
	// holding them by each name and through links; and the folders beside those, which lend still.
	type Place = { dev: bigint; ino: bigint; names: Map<string, Place>; target?: string };
	let inodes = 1n;
	const folder = (dev: bigint, names: Record<string, Place> = {}): Place => ({ dev, ino: ++inodes, names: new Map(Object.entries(names)) });
	const link = (target: string): Place => ({ ...folder(1n), target });
	const users = folder(2n, {
		me: folder(2n, { data: folder(2n), project: folder(2n), "to-system": link("/System"), "to-volumes": link("/System/Volumes"), "to-library": link("/System/Library") }),
	});
	const privateTmp = folder(2n);
	const privateFolder = folder(2n, { tmp: privateTmp });
	// The data volume has a System of its own, another folder than /System.
	const dataVolume = folder(2n, { Users: users, private: privateFolder, System: folder(2n, { Volumes: folder(2n) }) });
	// In /System/Library, folders named as those on the data folder's way: that does not make it hold the data folder.
	const namesake = folder(1n, { Volumes: folder(1n, { Data: folder(1n, { Users: folder(1n, { me: folder(1n, { data: folder(1n) }) }) }) }) });
	const root = folder(1n, {
		Users: users,
		private: privateFolder,
		tmp: link("/private/tmp"),
		kept: folder(1n, { data: folder(1n), scratch: folder(1n) }),
		System: folder(1n, { Library: namesake, Volumes: folder(1n, { Data: dataVolume, Preboot: folder(3n) }) }),
	});
	root.names.set(".nofollow", root);

	const failure = (code: string) => Object.assign(new Error(code), { code });
	/** What `path` names, and its real path; the last name's link is followed only if `follow`. */
	const walk = (path: string, follow: boolean): { place: Place; path: string } => {
		const pending = path.split("/").filter((name) => name !== "" && name !== ".");
		let place = root;
		let way: string[] = [];
		while (pending.length > 0) {
			const name = pending.shift()!;
			const next = place.names.get(name);
			if (next === undefined) throw failure("ENOENT");
			if (next.target !== undefined && (follow || pending.length > 0)) {
				// Every link here is absolute.
				pending.unshift(...next.target.split("/").filter((part) => part !== ""));
				place = root;
				way = [];
				continue;
			}
			place = next;
			way.push(name);
		}
		return { place, path: `/${way.join("/")}` };
	};
	const info = ({ place }: { place: Place }) => ({
		dev: place.dev,
		ino: place.ino,
		isDirectory: () => place.target === undefined,
		isSymbolicLink: () => place.target !== undefined,
		isFile: () => false,
	});
	let refused: string | undefined;
	let clock = 6_000_000;
	const realpath = (path: string) => walk(path, true).path;
	const disk = { lstatSync: fs.lstatSync, statSync: fs.statSync, readlinkSync: fs.readlinkSync, realpathSync: fs.realpathSync };
	Object.assign(fs, {
		lstatSync: (path: string) => {
			if (path === refused) throw failure("EACCES");
			return info(walk(path, false));
		},
		statSync: (path: string) => info(walk(path, true)),
		readlinkSync: (path: string) => {
			const { target } = walk(path, false).place;
			if (target === undefined) throw failure("EINVAL");
			return target;
		},
		realpathSync: Object.assign((path: string) => realpath(path), { native: realpath }),
	});
	syncBuiltinESMExports();
	try {
		const meta = (updatedAt: number) => ({ title: "", createdAt: 0, updatedAt, access: "read" });
		/** The picker, its kept answer and a commit, with the data folder at `dataFolder` and each of `paths` a conversation's, the first used last. */
		const offering = (dataFolder: string, paths: string[]) => {
			const conversations = Object.fromEntries(paths.map((_, n) => [String(n + 1), meta(1_000 - n)]));
			const cwd = (id: unknown) => ({ cwd: paths[Number(id) - 1] });
			const stand = {
				home: dataFolder,
				agents: () => ({}),
				library: () => ({ conversations }),
				context: () => ({}),
				harness: () => ({
					snapshot: async (doc: unknown, id: unknown) => (doc === AgentDoc ? cwd(id) : undefined),
					observeCommits: () => ({ detach() {} }),
				}),
			} as unknown as Engine;
			keepFolders(stand, () => clock);
			const tx = {
				doc: async (definition: unknown, id?: number) =>
					definition === Projects ? { projects: {} } : definition === Agents ? { agents: {} } : definition === Library ? { conversations } : cwd(id),
				existingDoc: async () => undefined,
			} as unknown as Tx;
			return async (expected: string[], why: string) => {
				for (const time of ["first", "again"]) {
					assert.deepEqual((await offeredFolders(stand)).map((one) => one.path), expected, `${why}: what a phone is sent, ${time}`);
				}
				assert.deepEqual([...(await offeredIn(tx, dataFolder))], expected, `${why}: what is offered in a commit`);
			};
		};

		const mounted = ["/System", "/System/Volumes", "/System/Volumes/Data"];
		const stored = ["/Users/me/data", "/System/Volumes/Data/Users/me/data", "/.nofollow/Users/me/data"];
		const holders = [
			...["/", ...mounted, "/Users", "/Users/me", "/private", "/private/tmp"].flatMap((path) => [path, `/.nofollow${path}`]),
			...["/Users", "/Users/me", "/private", "/private/tmp"].map((path) => `/System/Volumes/Data${path}`),
			"/Users/me/to-system",
			"/Users/me/to-volumes",
		];
		const beside = [
			"/System/Library",
			"/.nofollow/System/Library",
			"/System/Volumes/Preboot",
			"/.nofollow/System/Volumes/Preboot",
			"/System/Volumes/Data/System",
			"/System/Volumes/Data/System/Volumes",
			"/Users/me/project",
			"/System/Volumes/Data/Users/me/project",
			"/.nofollow/Users/me/project",
		];
		for (const dataFolder of stored) {
			for (const made of [false, true]) {
				privateTmp.names.clear();
				if (made) {
					const [short, scratch] = scratchRoot(dataFolder).split("/").slice(-2);
					privateTmp.names.set(short, folder(2n, { [scratch]: folder(2n) }));
				}
				const why = `the data folder stored as ${dataFolder}, the scratch root ${made ? "made" : "not made"}`;
				const privates = privateFolders(dataFolder, []);
				assert.equal(privates.untold, false, why);
				for (const path of [...holders, ...stored]) assert.equal(lent(path, privates), null, `${why}: ${path} lends nothing`);
				for (const path of beside) assert.equal(lent(path, privates), path, `${why}: ${path} lends`);
				assert.equal(lent("/Users/me/to-library", privates), "/System/Library", `${why}: a link to a folder beside them lends it`);
				await offering(dataFolder, [...holders, ...stored, ...beside])(beside, why);
			}
		}

		// pi²'s folders on no data volume: the folders above that hold none of them, so they lend, as does the volume.
		const elsewhere = privateFolders("/kept/data", [], "/kept/scratch");
		for (const path of mounted) assert.equal(lent(path, elsewhere), path, `pi²'s folders elsewhere: ${path} lends`);
		assert.equal(lent("/kept", elsewhere), null, "the folder holding them does not");

		// The data volume comes to hold them within the kept answer's life: it is not given again.
		const both = offering("/Users/me/data", ["/System", "/System/Volumes", "/Users/me/project"]);
		dataVolume.names.delete("Users");
		dataVolume.names.delete("private");
		await both(["/System", "/System/Volumes", "/Users/me/project"], "not under the data volume's name yet");
		dataVolume.names.set("Users", users);
		dataVolume.names.set("private", privateFolder);
		await both(["/Users/me/project"], "under it now");

		// The identity of a folder above the volume cannot be read: what holds pi²'s folders cannot be told, so nothing lends.
		refused = "/System/Volumes";
		assert.equal(privateFolders("/Users/me/data", []).untold, true);
		await both([], "a folder above the data volume that cannot be read");
		refused = undefined;
		clock += OFFERED_MS;
		await both(["/Users/me/project"], "read again");
	} finally {
		Object.assign(fs, disk);
		syncBuiltinESMExports();
	}
	step(
		"/System and /System/Volumes, which hold pi²'s folders through the data volume mounted there, lend nothing by any name or link, whichever name the data folder is stored by and whether the scratch root is made, to the picker, its kept answer and in a commit; the folders beside them lend still (a disk in memory)",
	);
}

{
	// files.preview under those names (#1254): the file's real path keeps the name it was reached by, so pi²'s data folder
	// and scratch folders are told by identity on the file's way. The worktree pi² made for a conversation is its folder
	// and its sub-chat's by either name, and no other conversation's; an ordinary neighbour, a folder in it named as the data
	// folder among them, is shown by either name, a link from it to the data folder is a link out, and a file swapped for a
	// link between the check and the read is refused. The neighbour and the worktree are repositories, so that /.nofollow's dot is no matter.
	// A name this Mac does not give is skipped, and said so. All in this test's own temporary folders.
	const base = join(work, "preview-aliases");
	const neighbour = join(base, "neighbour");
	mkdirSync(join(neighbour, basename(standHome)), { recursive: true });
	git(neighbour, "init", "-q", "-b", "main");
	writeFileSync(join(neighbour, "notes.md"), "a neighbour's notes\n");
	writeFileSync(join(neighbour, basename(standHome), "notes.md"), "named as the data folder\n");
	symlinkSync(standHome, join(neighbour, "to-data"));
	const settings = '{"command":"server --token t0p"}\n';
	writeFileSync(join(standHome, "settings.json"), settings);
	mkdirSync(join(standScratch, "7"), { recursive: true });
	writeFileSync(join(standScratch, "7", "notes.md"), "a scratch file\n");
	const realScratch = realpathSync(standScratch);
	const worktree = join(standHome, "worktrees", "repo-6", "branch");
	mkdirSync(worktree, { recursive: true });
	// A checkout, as a worktree pi² makes is.
	git(worktree, "init", "-q", "-b", "main");
	writeFileSync(join(worktree, "notes.md"), "in its worktree\n");
	const meta = (extra: Record<string, unknown> = {}) => ({ title: "", createdAt: 0, updatedAt: 0, access: "read", ...extra });
	let cwd = "";
	let link = "";
	const stand = {
		home: standHome,
		library: () => ({ conversations: { "1": meta(), "2": meta({ parent: 1 }), "3": meta() } }),
		context: () => ({}),
		harness: () => ({
			snapshot: async (doc: unknown) => (doc === AgentDoc ? { cwd } : { conversations: { "1": { path: worktree } } }),
			conversation: async () => ({
				entries: async () => ({ items: [{ id: 1, kind: "message", model: [{ role: "assistant", content: [{ type: "text", text: `[l](<${link}>)` }] }] }] }),
			}),
		}),
	} as unknown as Engine;
	// Conversation 1 owns the worktree, 2 is its sub-chat, 3 is another.
	const preview = (folder: string, path: string, id = 3, between?: () => Promise<void>) => {
		cwd = folder;
		link = path;
		return previewFile({ id, path }, stand, between).then((shown) => shown.text, (error: Error) => error.message);
	};
	const scratchFile = `${basename(realScratch)}/7/notes.md`;
	const seen = async (alias: (path: string) => string, name: string) => {
		assert.equal(await preview(alias(work), "stand-home/settings.json"), IN_PI2, `${name}: the data folder's file, from a folder holding it`);
		assert.equal(await preview(alias(standHome), "settings.json"), IN_PI2, `${name}: from the data folder`);
		assert.equal(await preview(alias(dirname(realScratch)), scratchFile), IN_PI2, `${name}: a scratch file, from the folder holding the scratch folders`);
		assert.equal(await preview(alias(join(realScratch, "7")), "notes.md"), IN_PI2, `${name}: from a scratch folder`);
		assert.equal(await preview(alias(join(standHome, "worktrees")), "repo-6/branch/notes.md", 1), IN_PI2, `${name}: the folder holding the worktrees`);
		assert.equal(await preview(alias(worktree), "notes.md", 1), "in its worktree\n", `${name}: its own worktree`);
		assert.equal(await preview(alias(worktree), "notes.md", 2), "in its worktree\n", `${name}: its sub-chat's`);
		assert.equal(await preview(alias(worktree), "notes.md", 3), IN_PI2, `${name}: not another conversation's`);
		assert.equal(await preview(alias(neighbour), "notes.md"), "a neighbour's notes\n", `${name}: the neighbour`);
		assert.equal(await preview(alias(neighbour), `${basename(standHome)}/notes.md`), "named as the data folder\n", `${name}: a folder named as the data folder`);
		// Under /.nofollow no link is followed, so the way ends nowhere.
		const out = await preview(alias(neighbour), "to-data/settings.json");
		assert.ok(out === OUTSIDE || (name.includes("/.nofollow") && out === MISSING), `${name}: a link to the data folder: ${out}`);
		const swapped = join(neighbour, "swapped.md");
		writeFileSync(swapped, "before the swap\n");
		const swap = async () => {
			rmSync(swapped);
			symlinkSync(join(standHome, "settings.json"), swapped);
		};
		assert.equal(await preview(alias(neighbour), "swapped.md", 3, swap), CHANGED, `${name}: a file swapped for a link into the data folder`);
		rmSync(swapped);
	};
	await seen((path) => path, "by its ordinary name");
	let tried = 0;
	for (const prefix of prefixes) {
		if (!sameFolder(`${prefix}${base}`, base)) {
			console.log(`skip this Mac gives its folders no second name under ${prefix}, so files.preview is not tried by it`);
			continue;
		}
		tried++;
		await seen((path) => `${prefix}${path}`, `under ${prefix}`);
		const upper = `${prefix}${standHome}`.toUpperCase();
		if (sameFolder(upper, standHome)) assert.equal(await preview(upper, "settings.json"), IN_PI2, `the data folder in capitals under ${prefix}`);
		else console.log(`skip names here are told apart by case, so the data folder in capitals under ${prefix} is not tried for files.preview`);
	}
	const data = statSync(standHome, { bigint: true });
	const byNumber = `/.vol/${data.dev}/${data.ino}`;
	let numbered = false;
	try {
		const found = statSync(byNumber, { bigint: true });
		numbered = found.dev === data.dev && found.ino === data.ino;
	} catch {
		// No /.vol here.
	}
	if (numbered) assert.notEqual(await preview(byNumber, "settings.json"), settings, "the data folder by its number under /.vol");
	else console.log("skip this Mac names no folder by its number under /.vol, so files.preview is not tried by it");
	step(
		`files.preview under another absolute name (${tried} of ${prefixes.length} tried here; see any skip above): pi²'s data and scratch files are refused by identity from any folder; a conversation's own worktree is its folder and its sub-chat's, no other's; a neighbour is shown, a link from it is a link out, and a swap for a link is refused`,
	);
}

{
	// pi²'s folders whose identity cannot be read (#1254), made so only in this block's own folders, by a link to itself or
	// a name longer than the system takes, never by a permission: no folder is offered, the kept answer included, and no
	// file is shown but in a conversation's own worktree. The engine's data folder is a link here, so that it can loop.
	const base = join(work, "unreadable");
	const neighbour = join(base, "neighbour");
	const dataFolder = join(base, "data");
	const homeLink = join(base, "home");
	const worktree = join(dataFolder, "worktrees", "repo-7", "branch");
	const other = join(dataFolder, "worktrees", "repo-8", "branch");
	for (const folder of [neighbour, worktree, dirname(other)]) mkdirSync(folder, { recursive: true });
	for (const folder of [neighbour, worktree]) git(folder, "init", "-q", "-b", "main");
	writeFileSync(join(neighbour, "notes.md"), "a neighbour's notes\n");
	writeFileSync(join(worktree, "notes.md"), "in its worktree\n");
	symlinkSync(dataFolder, homeLink);
	const made = (path: string) => ({ path, branch: "branch", repo: base, origin: base, base: null, baseCommit: "0", createdAt: 0 });
	// Conversation 1 works in the neighbour; pi² made `worktree` for conversation 2, and `other` for one since deleted.
	const record = { conversations: { "2": made(worktree), "3": made(other) } };
	const cwds: Record<string, string> = { "1": neighbour, "2": worktree };
	const meta = (updatedAt: number) => ({ title: "", createdAt: 0, updatedAt, access: "read" });
	const standFor = (dataHome: string) =>
		({
			home: dataHome,
			agents: () => ({}),
			library: () => ({ conversations: { "1": meta(30), "2": meta(20) } }),
			context: () => ({}),
			harness: () => ({
				snapshot: async (doc: unknown, id: unknown) => (doc === AgentDoc ? { cwd: cwds[String(id)] } : record),
				observeCommits: () => ({ detach() {} }),
				conversation: async () => ({
					entries: async () => ({ items: [{ id: 1, kind: "message", model: [{ role: "assistant", content: [{ type: "text", text: "[n](notes.md)" }] }] }] }),
				}),
			}),
		}) as unknown as Engine;
	const offered = async (engine: Engine) => (await offeredFolders(engine)).map((folder) => folder.path);
	const preview = (engine: Engine, id: number) => previewFile({ id, path: "notes.md" }, engine).then((shown) => shown.text, (error: Error) => error.message);
	const stand = standFor(homeLink);
	let clock = 9_000_000;
	keepFolders(stand, () => clock);
	const readable = async (why: string) => {
		assert.deepEqual(await offered(stand), [neighbour], `${why}: the neighbour is offered`);
		assert.equal(await preview(stand, 1), "a neighbour's notes\n", `${why}: the neighbour's file is shown`);
		assert.equal(await preview(stand, 2), "in its worktree\n", `${why}: its own worktree's file is shown`);
	};
	await readable("all readable");
	// Within the kept answer's life, with nothing it was made of changed: a worktree the record names loops.
	symlinkSync(other, other);
	assert.deepEqual(await offered(stand), [], "a recorded worktree that cannot be read: not even the kept answer");
	rmSync(other);
	clock += OFFERED_MS;
	await readable("the recorded worktree gone");
	// The data folder, by the name the engine has, loops: nothing offered, the kept answer included, and nothing shown.
	rmSync(homeLink);
	symlinkSync(homeLink, homeLink);
	assert.deepEqual(await offered(stand), [], "a data folder that cannot be read: not even the kept answer");
	assert.equal(await preview(stand, 1), IN_PI2, "a data folder that cannot be read: not the neighbour's file");
	assert.equal(await preview(stand, 2), IN_PI2, "nor the worktree's, which cannot be told to be in it");
	rmSync(homeLink);
	symlinkSync(dataFolder, homeLink);
	clock += OFFERED_MS;
	await readable("the data folder readable again");
	// A data folder whose name is longer than the system takes (ENAMETOOLONG).
	const tooLong = standFor(join(base, "n".repeat(300)));
	assert.deepEqual(await offered(tooLong), [], "a data folder whose name is too long");
	assert.equal(await preview(tooLong, 1), IN_PI2, "a data folder whose name is too long: not the neighbour's file");
	step(
		"pi²'s folders whose identity cannot be read (a loop of links, a name too long): no folder offered, the kept answer included, and no file shown, the neighbour's nor a worktree's; readable again, both are",
	);
}

{
	// projects.create from a phone (#1464): its folder checked again inside the commit that makes the project, from that
	// commit's own documents and against what that phone was sent. Here the one conversation that used the folder is
	// deleted between the first check and the commit. Whether that phone still stands is asked there too, last, with
	// nothing read after it and nothing written before it (#1254); devices.ts asks it of real sessions.
	const folder = join(work, "creating");
	mkdirSync(folder);
	const conversations: Record<string, Record<string, unknown>> = { "1": { title: "", createdAt: 0, updatedAt: 10, access: "read" } };
	const asked: string[] = [];
	let written: Record<string, unknown> = {};
	const tx = {
		doc: async (definition: unknown, id?: number) => {
			asked.push("a document");
			return definition === Projects ? { projects: written }
				: definition === Agents ? { agents: {} }
				: definition === Library ? { conversations: { ...conversations } }
				: { cwd: id === 1 ? folder : null };
		},
		existingDoc: async () => undefined,
	} as unknown as Tx;
	let gone: string | undefined;
	wireProjectDeviceStanding(async (given, client) => {
		assert.equal(given, tx, "asked in the commit that makes the project");
		assert.deepEqual(written, {}, "before anything is written");
		asked.push(`the standing of ${client.device?.id}`);
		return gone;
	});
	// The first check passes, as it did when the folder was offered; the one in the commit is this file's own.
	wireOfferedFolder(async (value) => value as string, NOT_OFFERED);
	wireReadFolderOffers((given) => offeredIn(given, standHome));
	offeredToDevice("creating phone", [folder]);
	let between = () => {};
	const host = { agentChange: async (agent: unknown) => (between(), agent) } as never;
	const stand = {
		home: standHome,
		context: () => ({}),
		agents: () => ({}),
		harness: () => ({
			createConversation: async ({ init }: { init: (tx: Tx, id: number) => Promise<void> }) => {
				await init(tx, 7);
				throw new Error("made");
			},
		}),
	} as unknown as Engine;
	const create = projects(host, stand).handlers!["projects.create"]!;
	const from = (device?: string, given: string | null = folder) => {
		asked.length = 0;
		written = {};
		return create({ folder: given }, device === undefined ? {} : { device: { id: device, session: "s" } }).then(() => "made", (error: Error) => error.message);
	};
	assert.equal(await from("creating phone"), "made", "offered, and sent to that phone");
	assert.equal(asked.at(-1), "the standing of creating phone", "asked last, with nothing awaited from there to the writes");
	assert.equal(Object.keys(written).length, 1);
	assert.equal(await from("another phone"), NOT_OFFERED, "not sent to that phone");
	const suspended = "This device is suspended. Resume it on the Mac's Devices page.";
	between = () => void (gone = suspended);
	for (const given of [folder, null]) {
		gone = undefined;
		assert.equal(await from("creating phone", given), suspended, "suspended between the first check and the commit, with a folder or none");
		assert.deepEqual(written, {}, "and no project written");
	}
	assert.equal(await from(), "made", "the Mac's own app is not held to a phone's standing");
	assert.ok(!asked.some((what) => what.startsWith("the standing")), "nor asked for one");
	gone = undefined;
	between = () => void (conversations["1"]!.deleted = true);
	assert.equal(await from("creating phone"), NOT_OFFERED, "no longer used by the time of the commit");
	assert.equal(await from(), "made", "the Mac's own app, as before");
	step("projects.create from a phone checks its folder again in the commit that makes the project: one that stopped being offered after the first check is refused, and so is any project of a phone that no longer stands, asked last and before anything is written; the Mac's own is not asked");
}

// ---- A real engine

const repo = join(work, "repo");
const outside = join(work, "outside");
mkdirSync(join(repo, "sub"), { recursive: true });
mkdirSync(join(repo, "secret"));
mkdirSync(outside);
git(repo, "init", "-q", "-b", "main");
git(repo, "remote", "add", "origin", "git@github.com:example/website.git");
writeFileSync(join(repo, ".gitignore"), ".env\nsecret/\n*.secret\n");
writeFileSync(join(repo, "notes.md"), "# Notes\nhello\n");
writeFileSync(join(repo, "unlinked.md"), "never linked\n");
writeFileSync(join(repo, "code.md"), "linked in code only\n");
writeFileSync(join(repo, "sub", "inner.md"), "inner\n");
writeFileSync(join(repo, ".env"), "TOKEN=abc\n");
writeFileSync(join(repo, "secret", "token.txt"), "abc\n");
writeFileSync(join(repo, "big.txt"), "a".repeat(MAX_PREVIEW + 1));
writeFileSync(join(repo, "edge.txt"), "b".repeat(MAX_PREVIEW));
writeFileSync(join(repo, "binary.bin"), Buffer.from([0xff, 0xfe, 0x41, 0x80]));
writeFileSync(join(repo, "nul.txt"), "a\u0000b");
writeFileSync(join(outside, "secret.md"), "outside\n");
writeFileSync(join(outside, "hard-target.md"), "hard\n");
symlinkSync(join(outside, "secret.md"), join(repo, "link-out.md"));
symlinkSync(outside, join(repo, "linked-dir"));
linkSync(join(outside, "hard-target.md"), join(repo, "hard.md"));
execFileSync("mkfifo", [join(repo, "fifo")]);
// Ignored, and larger than the cap: refused as ignored, its size never said.
writeFileSync(join(repo, "big.secret"), "s".repeat(MAX_PREVIEW + 50_000));
// A name git reads as a pathspec's magic, which check-ignore cannot judge.
writeFileSync(join(repo, ":(glob)x.md"), "magic\n");
// A folder that is no git repository, with secrets in dot-files.
const plain = join(work, "plain");
mkdirSync(join(plain, ".ssh"), { recursive: true });
writeFileSync(join(plain, "notes.md"), "plain notes\n");
writeFileSync(join(plain, ".env"), "TOKEN=1\n");
writeFileSync(join(plain, ".ssh", "config"), "Host x\n");

const main = join(import.meta.dirname, "..", "src", "main.ts");
engine = spawn(process.execPath, [main], { env: { ...process.env, PI2_HOME: home, PI2_KEYCHAIN_SERVICE: KEYCHAIN_SERVICE }, stdio: ["ignore", "ignore", "inherit"] });
const client = await EngineClient.connect(engine, home);

/** A conversation on the demo model working in `folder` (or none), once it has answered `text`, which it repeats. */
async function conversationIn(folder: string | null, text?: string): Promise<number> {
	const { id } = await client.call("conversation.create", { model: { provider: "demo", modelId: "demo-1" } });
	if (folder !== null) await client.call("conversation.configure", { id, cwd: folder });
	if (text !== undefined) {
		await client.call("conversation.open", { id });
		await client.call("submit", { id, text });
		await client.until("the demo's answer", () => client.conversations.get(id)?.items.some((item: any) => item.kind === "assistant" && item.text.includes(text.slice(0, 20))));
	}
	return id;
}

{
	const links = [
		"notes.md",
		`${repo}/notes.md`,
		"edge.txt",
		`${outside}/secret.md`,
		"link-out.md",
		"linked-dir/secret.md",
		".env",
		"secret/token.txt",
		".git/config",
		"big.txt",
		"binary.bin",
		"nul.txt",
		"fifo",
		"sub",
		"hard.md",
		"gone.md",
		"big.secret",
		":(glob)x.md",
		"../nothing-there.md",
	];
	const text = `${links.map((target, n) => `[link ${n}](${target})`).join(" ")} <file://${repo}/sub/inner.md> \`[c](code.md)\``;
	const id = await conversationIn(repo, text);
	const preview = (path: string, of = id) => client.call("files.preview", { id: of, path });
	const refused = async (path: string, words: string, of = id) => assert.equal((await preview(path, of).then(() => "taken", (error: Error) => error.message)), words, path);

	assert.deepEqual(await preview("notes.md"), { text: "# Notes\nhello\n", size: 14 });
	assert.deepEqual(await preview(`${repo}/notes.md`), { text: "# Notes\nhello\n", size: 14 }, "the same file, named whole");
	assert.deepEqual(await preview(`file://${repo}/sub/inner.md`), { text: "inner\n", size: 6 }, "an autolink");
	assert.equal((await preview("edge.txt")).size, MAX_PREVIEW, "256 KB is shown");
	await refused("unlinked.md", NOT_LINKED);
	await refused("code.md", NOT_LINKED);
	await refused(`${outside}/secret.md`, OUTSIDE);
	await refused("link-out.md", OUTSIDE);
	await refused("linked-dir/secret.md", OUTSIDE);
	await refused(".env", IGNORED);
	await refused("secret/token.txt", IGNORED);
	await refused(".git/config", IN_GIT);
	await refused("big.txt", tooLarge(MAX_PREVIEW + 1));
	await refused("binary.bin", NOT_TEXT);
	await refused("nul.txt", NOT_TEXT);
	await refused("fifo", NOT_A_FILE);
	await refused("sub", NOT_A_FILE);
	await refused("hard.md", HARD_LINK);
	await refused("gone.md", MISSING);
	await refused("big.secret", IGNORED, id);
	await refused(":(glob)x.md", GIT_UNKNOWN);
	await refused("../nothing-there.md", OUTSIDE, id);
	await refused("https://example.com/notes.md", NOT_A_PATH);
	const none = await conversationIn(null, "[n](notes.md)");
	await refused("notes.md", NO_FOLDER, none);
	await refused("notes.md", "Unknown conversation: 99999", 99999);

	// Outside a git repository: a dot-file or a file in a dot-folder is refused, the rest shown.
	const outsideGit = await conversationIn(plain, "[n](notes.md) [e](.env) [s](.ssh/config)");
	assert.deepEqual(await preview("notes.md", outsideGit), { text: "plain notes\n", size: 12 });
	await refused(".env", DOT_OUTSIDE_GIT, outsideGit);
	await refused(".ssh/config", DOT_OUTSIDE_GIT, outsideGit);
	// pi²'s data folder, from a conversation whose folder holds it; but a conversation's own worktree there is its folder.
	writeFileSync(join(home, "a-file-of-pi2s.json"), '{"command":"server --token t0p"}\n');
	const holding = await conversationIn(work, "[l](home/a-file-of-pi2s.json)");
	await refused("home/a-file-of-pi2s.json", IN_PI2, holding);
	// Only the worktree pi² made for the conversation (#902): a folder made by hand where worktrees are, or the folder
	// holding them, is pi²'s data.
	const worktree = join(home, "worktrees", "agent-1", "branch");
	mkdirSync(worktree, { recursive: true });
	writeFileSync(join(worktree, "notes.md"), "in a worktree\n");
	const inWorktree = await conversationIn(worktree, "[n](notes.md)");
	await refused("notes.md", IN_PI2, inWorktree);
	const holdingWorktrees = await conversationIn(join(home, "worktrees"), "[n](agent-1/branch/notes.md)");
	await refused("agent-1/branch/notes.md", IN_PI2, holdingWorktrees);
	const checkout = join(work, "checkout");
	mkdirSync(checkout);
	git(checkout, "init", "-q", "-b", "main");
	writeFileSync(join(checkout, "notes.md"), "in a worktree\n");
	git(checkout, "add", "notes.md");
	git(checkout, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "notes");
	const owner = await conversationIn(checkout, "[n](notes.md)");
	const made = await client.call("worktree.create", { id: owner });
	assert.ok(made.path.startsWith(`${home}/worktrees/`), made.path);
	assert.deepEqual(await preview("notes.md", owner), { text: "in a worktree\n", size: 14 }, "a conversation's own worktree is its folder");
	const visitor = await conversationIn(made.path, "[n](notes.md)");
	await refused("notes.md", IN_PI2, visitor);
	// A conversation working in a dot-folder outside a repository, or through a link to one (#902).
	const dotted = join(work, ".dotted");
	mkdirSync(dotted);
	writeFileSync(join(dotted, "notes.md"), "dotted notes\n");
	symlinkSync(dotted, join(work, "to-dotted"));
	await refused("notes.md", DOT_OUTSIDE_GIT, await conversationIn(dotted, "[n](notes.md)"));
	await refused("notes.md", DOT_OUTSIDE_GIT, await conversationIn(join(work, "to-dotted"), "[n](notes.md)"));
	for (const words of [OUTSIDE, IN_PI2, DOT_OUTSIDE_GIT, IGNORED, GIT_UNKNOWN, NOT_LINKED, MISSING]) assert.ok(!words.includes("/"), `no path in: ${words}`);
	step("files.preview shows a linked text file under the folder, and refuses one not linked, outside the folder by its text or after links, git's own, ignored (before its size), one git cannot judge, too large, not text, not a file, a hard link, missing, a dot-file outside a repository or in a dot-folder that is the conversation's own, pi²'s data, and a conversation with no folder; only the worktree pi² made for a conversation is its folder");

	// What is kept never shows what the rules refuse now (#902): a file that became ignored, a conversation moved
	// elsewhere or deleted, each a moment after it was shown.
	assert.deepEqual(await preview("notes.md"), { text: "# Notes\nhello\n", size: 14 });
	appendFileSync(join(repo, ".gitignore"), "notes.md\n");
	await refused("notes.md", IGNORED);
	writeFileSync(join(repo, ".gitignore"), ".env\nsecret/\n*.secret\n");
	const moving = await conversationIn(repo, "[n](notes.md) [whole](<" + `${repo}/notes.md` + ">)");
	assert.deepEqual(await preview("notes.md", moving), { text: "# Notes\nhello\n", size: 14 });
	await client.call("conversation.configure", { id: moving, cwd: plain });
	assert.deepEqual(await preview("notes.md", moving), { text: "plain notes\n", size: 12 }, "its link read against its new folder");
	await refused(`${repo}/notes.md`, OUTSIDE, moving);
	await client.call("conversation.delete", { id: moving });
	await refused("notes.md", `Unknown conversation: ${moving}`, moving);
	step("files.preview, a moment after showing a file: refuses it once git ignores it, reads a moved conversation's links against its new folder, and shows nothing of a deleted one");
}

{
	// Folders used with pi²: a project's, an archived project's, a repository's, an agent's, a conversation's; and folders
	// never offered: one never used, the data folder's, one gone, one whose path holds a key's shape.
	const folder = (name: string) => {
		const path = join(work, name);
		mkdirSync(path, { recursive: true });
		return path;
	};
	const projectFolder = folder("project");
	const archivedFolder = folder("archived");
	const agentFolder = folder("agent-folder");
	const recent = folder("recent");
	const unused = folder("unused");
	const gone = folder("gone");
	const keyed = folder("sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123");
	const inHome = join(home, "inside");
	mkdirSync(inHome);
	await client.call("projects.create", { folder: projectFolder, name: "Website" });
	const archived = await client.call("projects.create", { folder: archivedFolder, name: "Old" });
	await client.call("projects.archive", { id: archived.id });
	const deletedFolder = folder("deleted-project");
	const deleted = await client.call("projects.create", { folder: deletedFolder, name: "Gone" });
	await client.call("projects.delete", { id: deleted.id });
	await client.call("agents.save", { agent: { name: "Folded", access: "read", cwd: agentFolder } });
	for (const path of [gone, keyed, inHome, recent]) await conversationIn(path);
	rmSync(gone, { recursive: true });
	const { folders } = await client.call("projects.folders");
	const paths = folders.map((one: any) => one.path);
	for (const path of [repo, projectFolder, archivedFolder, agentFolder, recent]) assert.ok(paths.includes(path), `${path} is offered`);
	for (const path of [unused, gone, keyed, inHome, home, work, deletedFolder]) assert.ok(!paths.includes(path), `${path} is not`);
	assert.ok(paths.every((path: string) => !path.startsWith(`${home}/`)), "nothing in the data folder");
	const of = (path: string) => folders.find((one: any) => one.path === path);
	const where = work.startsWith(`${homedir()}/`) ? `~${work.slice(homedir().length)}` : work;
	assert.deepEqual(of(repo), { path: repo, name: "repo", where, repository: "example/website" });
	assert.deepEqual(of(projectFolder), { path: projectFolder, name: "project", where, project: "Website" });
	assert.equal(of(archivedFolder).project, "Old", "an archived project's folder is still its");
	assert.equal(paths[0], recent, "the folder used last comes first");
	const firstTaken = folders.findIndex((one: any) => one.project !== undefined);
	assert.ok(firstTaken > 0 && folders.slice(firstTaken).every((one: any) => one.project !== undefined), "then the projects' folders");
	// What is kept never offers what the rules refuse now (#902): a project deleted, a folder removed, a conversation moved,
	// each a moment after it was offered.
	const offeredNow = async () => (await client.call("projects.folders")).folders.map((one: any) => one.path) as string[];
	const keptFolder = folder("kept-project");
	const keptProject = await client.call("projects.create", { folder: keptFolder, name: "Kept" });
	assert.ok((await offeredNow()).includes(keptFolder));
	await client.call("projects.delete", { id: keptProject.id });
	assert.ok(!(await offeredNow()).includes(keptFolder), "a project deleted a moment ago");
	const leaving = folder("leaving");
	await conversationIn(leaving);
	assert.ok((await offeredNow()).includes(leaving));
	rmSync(leaving, { recursive: true });
	assert.ok(!(await offeredNow()).includes(leaving), "a folder removed a moment ago");
	const [before, after] = [folder("before"), folder("after")];
	const mover = await conversationIn(before);
	assert.ok((await offeredNow()).includes(before));
	await client.call("conversation.configure", { id: mover, cwd: after });
	const moved = await offeredNow();
	assert.ok(moved.includes(after) && !moved.includes(before), "a conversation moved a moment ago lends its new folder, not its old");
	for (let n = 0; n < MAX_FOLDERS; n++) await conversationIn(folder(`many/${n}`));
	assert.equal((await client.call("projects.folders")).folders.length, MAX_FOLDERS, `at most ${MAX_FOLDERS}`);
	assert.ok(!(await client.call("projects.folders")).folders.some((one: any) => one.path === join(work, "many")), "never a parent of one");
	step(`projects.folders offers the folders of projects, agents and recent conversations, at most ${MAX_FOLDERS}, by their real paths, never a parent, one gone, the data folder's or one shaped like a key`);
}

client.close();
engine.kill("SIGTERM");
