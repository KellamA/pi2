// Teams, piece 2a (#1372; docs/projects.md section 15): the document `pi2.teams`, the preview switch, the reads of the
// tree and the lists, the `teams` event and `teams.list`.
//
// First with no engine: the feature on a stand-in engine and host, and commits that are plain objects, as
// projectseams.ts does for projects. A tree of three levels is made directly in the document, since no request makes a
// team yet; each check of `putTeam` and `putMember` is refused with its words; every read answers from the documents as
// committed and in a commit; a read never makes the document; the event's parts are wired by a test part.
//
// Then a real engine on a throwaway data folder, driven over its socket as the app drives it, for what must not change:
//
// - wire data (what an app is sent): with no teams, the `teams` event is `{ preview: false, projects: {} }`, and every
//   other event of a connection's greeting, and the prompt and tools of the orchestrator's conversation, are the same
//   byte for byte with the preview on as with it off; with leads present in the document and the preview off, the
//   event and the prompt and tools are still as they were;
// - stored data (the documents in session.sqlite): a data folder where nothing of teams was done has no `pi2.teams`
//   document, after `teams.list` and turning off a preview never on too; and turning the preview on and off leaves
//   `pi2.projects`, `pi2.agents` and `pi2.library` as they were, byte for byte.

import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { type CommitObserver, type CommitPublication, createRegistry, defineDoc, Harness, type Tx } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { deviceLogged, deviceMay, devicePlacement, type DeviceSession, personOnly } from "../src/answers.ts";
import type { Host } from "../src/extensions.ts";
import { type Engine, FEATURES } from "../src/features.ts";
import { defaultProjectSettings, type Project, projects, Projects, type ProjectsDoc, SWITCH_NAMES, switchHolds, switchHoldsIn, switchSiteIn, checkSwitchIn, PERMISSION_CHANGED } from "../src/projects.ts";
import { applyOp, ASKED_CHANGED, Changes, CHANGED_SINCE, checkOp, inverseOf, opWidens, record, undoIn } from "../src/changes.ts";
import { copy, lowerForMove, movePlan, MOVE_REVIEW, teamFieldWidens } from "../src/reach.ts";
import { admit, wakePastLimit, wireProjectSpend } from "../src/projectlimits.ts";
import { projectTools } from "../src/projecttools.ts";
import { AGENT_IN_FOLDER } from "../src/projectagents.ts";
import { type AgentProfile, Agents, Library, type Meta } from "../src/state.ts";
import { TEAM_FEATURES } from "../src/teamfeatures.ts";
import { wakeups } from "../src/wakeups.ts";
import { watchers } from "../src/watchers.ts";
import { Memory } from "../src/knowledge.ts";
import { checkWriterIn, Work } from "../src/work.ts";
import { listNamed, projectNamed, describeDeviceAction, teamNamed, unknownListWords, wakeupNamed } from "../src/devices.ts";
import { forDevice } from "../src/remote.ts";
import { formatLegacyTeamNews, freshBySelfLine, freshDue, nextFreshLook, packTeamCatchUp, type ResolvedLegacyTeamNewsId } from "../src/orchestrator.ts";
import { deviceListRefused } from "../src/teams.ts";
import {
	aboveOf,
	acknowledgeTeamNewsOverflowIn,
	addTeamNews,
	deviceSees,
	deviceSeesIn,
	directlyUnder,
	effectiveSwitches,
	folderNow,
	freshMoved,
	isWatcher,
	leadOf,
	leadRefusal,
	parseRef,
	pinnedTeamOf,
	pinTeamIn,
	refLine,
	resolveItem,
	recordOutsideTextIn,
	retainedTeamConversation,
	retainedTeamConversationIn,
	TEAMS_PARTS,
	teamsFieldsForDevice,
	teamsForDevice,
	topRefusalIn,
	wireFreshMoved,
	wireItemResolver,
	wireListsForDevice,
	wireRetainedLookOver,
	wireTopCheck,
	wireWakeupTeam,
	wireWatcher,
	levelOf,
	listNow,
	listOwner,
	listsOf,
	pathOf,
	PREVIEW_STAYS_ON,
	PREVIEW_UNREADABLE,
	SET_PREVIEW_TAKES_ON,
	STANDING_UNREADABLE,
	storedProjectTeamsIn,
	storedTeamIn,
	storedTeamOfAgentIn,
	TEAMS_LIST_TAKES_NOTHING,
	putMember,
	putTeam,
	type Team,
	TEAM_SWITCHES,
	teamName,
	teamForLogLine,
	teamNewsIn,
	takeTeamNewsIn,
	teamOf,
	teamOfAgent,
	teamOfConversation,
	Teams,
	type TeamsDoc,
	type TeamsEvent,
	teams,
	teamShown,
	teamsOn,
	teamsUnder,
	type TeamSwitch,
	wireTeamCheck,
	wireTeamRow,
	wirePreviewWrite,
	teamsEventIn,
	wireTeamsPartIn,
	wireTeamsReadFor,
	wireTeamsPart,
} from "../src/teams.ts";
import { EngineClient, standInApp, stop, testKeychain } from "./patience.ts";
import { otherTeam as otherNewsTeam, otherTeamFixture, projectId as newsProject, projectIn, team as newsTeam, teamIn, withWakeStore } from "./wakefixtures.ts";

function step(name: string): void {
	console.log(`ok  ${name}`);
}

// ---- Where it registers

assert.deepEqual(TEAM_SWITCHES, [...SWITCH_NAMES, "answerQuestions"], "teams.ts's list of switches, written out, is projects.ts's and answerQuestions");
assert.equal(TEAM_FEATURES[0], teams);
assert.equal(FEATURES.indexOf(teams), FEATURES.length - TEAM_FEATURES.length, "teams' features are spread once, at the end");
assert.ok(FEATURES.findIndex((feature) => feature.name === "github") < FEATURES.indexOf(teams), "after github, so teams' greetings come last (4.4)");
step("teams' features are spread once into FEATURES, after github");
assert.equal(TEAM_FEATURES.filter((feature) => feature === watchers).length, 1, "the actual watcher feature is registered once");
assert.equal(FEATURES.filter((feature) => feature === watchers).length, 1, "and spread into FEATURES once");
assert.equal(TEAM_FEATURES.indexOf(watchers), TEAM_FEATURES.indexOf(wakeups) + 1, "in piece 11's reserved place, after wake-ups");
step("the watcher feature (piece 11) is registered exactly once, in its reserved place");

// A phone's rows (#1462, iphone.md 4.6): the list reads on a channel, unlogged; the switch off narrows and on widens, as
// on the Mac (the owner's answer 1); neither waits in the mailbox. On the socket the switch is the app's both ways while
// the list is open to any connection. engine/test/devices.ts drives both from a paired session.
assert.equal(devicePlacement("teams.list")?.list, "FROM_A_DEVICE");
assert.equal(devicePlacement("teams.setPreview")?.list, "FROM_A_DEVICE");
for (const path of ["relay", "home", "direct", "mailbox"] as const) {
	const session: DeviceSession = { path, approvalSwitch: () => null, approvalHidden: () => false };
	const channel = path !== "mailbox";
	assert.equal(deviceMay("teams.list", {}, session), channel ? "yes" : "no", `teams.list by ${path}`);
	assert.equal(deviceMay("teams.setPreview", { on: false }, session), channel ? "yes" : "no", `off by ${path}`);
	assert.equal(deviceMay("teams.setPreview", { on: true }, session), channel ? "face" : "no", `on by ${path}`);
}
assert.equal(deviceLogged("teams.list", {}), false, "reading is not logged");
assert.equal(deviceLogged("teams.setPreview", { on: true }), true);
assert.notEqual(personOnly("teams.setPreview", { on: true }), undefined, "turning the preview on is the person's");
assert.notEqual(personOnly("teams.setPreview", { on: false }), undefined, "and turning it off (T4)");
assert.equal(personOnly("teams.list", {}), undefined, "reading is open to any connection");
step("teams.list reads from a phone on a channel; teams.setPreview off narrows and on widens there, never by the mailbox; on the socket the switch is the app's alone");

// ---- A stand-in engine: documents by token, and commits over them

const uuid = () => `t-${randomUUID()}`;
const T1 = uuid(); // Web, level 1
const T2 = uuid(); // UI, level 2, under Web
const T3 = uuid(); // Pixel, level 3, under UI
const T4 = uuid(); // API, level 1, made after Web
const GONE = uuid(); // removed
const OTHER = uuid(); // a team of the other project

const allOn = (except: Partial<Record<TeamSwitch, boolean>> = {}) => ({ ...Object.fromEntries(TEAM_SWITCHES.map((name) => [name, true])), ...except }) as Record<TeamSwitch, boolean>;
const team = (id: string, lead: string, above: string, createdAt: number, extra: Partial<Team> = {}): Team => ({
	id,
	projectId: "p1",
	lead,
	above,
	conversation: null,
	earlier: [],
	list: "above",
	withoutAsking: allOn(),
	madeBy: { kind: "person" },
	createdAt,
	updatedAt: createdAt,
	...extra,
});
const project = (id: string, orchestratorId: string, extra: Partial<Project> = {}): Project => ({
	id,
	name: id,
	folder: null,
	repository: null,
	orchestratorId,
	conversation: null,
	earlier: [],
	settings: defaultProjectSettings("new"),
	createdAt: 1,
	updatedAt: 1,
	...extra,
});
const agent = (id: string, name: string, projectId?: string, extra: Record<string, unknown> = {}) => ({ id, name, ...(projectId === undefined ? {} : { projectId }), ...extra });
const meta = (agentId: string | undefined, projectId?: string): Meta => ({ title: "", createdAt: 1, updatedAt: 1, access: "ask", ...(agentId === undefined ? {} : { agentId }), ...(projectId === undefined ? {} : { projectId }) });

function fixture() {
	const projectsDoc: ProjectsDoc = {
		projects: {
			p1: project("p1", "orch", { folder: "/work/shop", conversation: 10, earlier: [9] }),
			p2: project("p2", "orch2", { repository: { owner: "acme", name: "other" } }),
			p3: project("p3", "orch3", { deletedAt: 5 }),
		},
		carry: { ranAt: null, backup: null, folders: {}, copies: {}, notes: {}, secrets: [] },
		news: {},
		nextNews: 1,
	};
	const agents = {
		orch: agent("orch", "Orchestrator", "p1", { role: "orchestrator" }),
		web: agent("web", "Web", "p1"),
		ui: agent("ui", "UI", "p1"),
		pixel: agent("pixel", "Pixel", "p1"),
		api: agent("api", "API", "p1"),
		deep: agent("deep", "Deep", "p1"),
		worker: agent("worker", "Worker", "p1"),
		gone: agent("gone", "Gone", "p1", { removedAt: 3 }),
		orch2: agent("orch2", "Orchestrator", "p2", { role: "orchestrator" }),
		stranger: agent("stranger", "Stranger", "p2"),
		forge: agent("forge", "Forge"),
	};
	const conversations: Record<string, Meta> = {
		9: meta("orch", "p1"),
		10: meta("orch", "p1"),
		20: meta("worker", "p1"),
		21: meta("web", "p1"),
		22: meta("web", "p1"),
		23: meta("pixel", "p1"),
		30: meta("forge"),
		31: meta(undefined),
	};
	return new Map<unknown, any>([
		[Projects, projectsDoc],
		[Agents, { agents }],
		[Library, { conversations }],
	]);
}

/** A commit over `docs`, as pi durable's: a missing document is stored even unchanged if initialization succeeds. */
function commitOver(docs: Map<unknown, any>, made: unknown[] = []) {
	return {
		doc: async (token: unknown) => {
			if (!docs.has(token)) {
				assert.equal(token, Teams, "only pi2.teams is ever absent here");
				const initial = Teams.definition.initial();
				made.push(token);
				docs.set(token, initial);
			}
			return docs.get(token);
		},
		hasDoc: async (token: unknown) => docs.has(token),
	} as never;
}

let docs = fixture();
const broadcasts: any[] = [];
const observers: { advance(publication: any): void }[] = [];
const engine = {
	harness: () => ({
		snapshot: async (token: unknown) => (docs.has(token) ? structuredClone(docs.get(token)) : undefined),
		observeCommits: (observer: { advance(publication: any): void }) => {
			observers.push(observer);
			return { detach() {} };
		},
		commit: async (edit: (tx: never) => Promise<unknown>) => {
			// All or nothing, as a commit is: a refusal leaves the documents as they were.
			const draft = new Map([...docs].map(([token, doc]) => [token, structuredClone(doc)]));
			const value = await edit(commitOver(draft));
			docs = draft;
			return value;
		},
	}),
	context: () => BACKGROUND_CONTEXT,
	broadcast: (message: unknown) => void broadcasts.push(message),
	log: () => {},
	agents: () => docs.get(Agents).agents,
} as unknown as Engine;
const host = { conversations: () => docs.get(Library).conversations, agent: (id: string | undefined) => (id === undefined ? undefined : docs.get(Agents).agents[id]), working: () => false, features: [], inbox: { list: () => [] } } as unknown as Host;

/** The features made again and started, so that what they keep as committed is read from `docs` now. */
async function committed() {
	await projects(host, engine).start!();
	const feature = teams(host, engine);
	await feature.start!();
	return feature;
}

const correctionFailures: string[] = [];

// ---- Each part and row field later pieces wire, wired once (a second registration throws), driven by what each step sets

const partValues = new Map<string, (projectId: string) => unknown>();
const partProjections = new Map<string, (value: unknown, sees: (target: any) => boolean) => unknown>();
const rowValues = new Map<string, (team: Team) => unknown>();
/** Two parts with a device's projection of their own; the rest have none, and are left out for a device. */
const PROJECTED = ["reports", "spend"];
const announcePart = new Map<string, (force?: boolean) => void>();
for (const name of TEAMS_PARTS) {
	if (name === "adoptions") continue; // Reserved below for the transaction-aware test part.
	const read = (projectId: string) => partValues.get(name)?.(projectId);
	announcePart.set(name, PROJECTED.includes(name) ? wireTeamsPart(name, read, (value, sees) => partProjections.get(name)?.(value, sees)) : wireTeamsPart(name, read));
}
const announceRow = new Map<string, () => void>();
for (const name of ["watcher", "sharedWithYou", "lookOverActive"] as const) announceRow.set(name, wireTeamRow(name, (team) => rowValues.get(name)?.(team)));
assert.throws(() => wireTeamsPart("handoffs", () => undefined), { message: "The teams event's part handoffs is wired already: one piece owns it." });
assert.throws(() => wireTeamRow("watcher", () => null), { message: "A team row's watcher is wired already: one piece owns it." });
step("a part or a row's field is wired once: a second registration throws, so that none silently replaces another");

// ---- Nothing of teams done: no document is made

{
	let feature = await committed();
	assert.deepEqual(feature.greeting!(), [{ event: "teams", preview: false, projects: {} }]);
	assert.deepEqual(await feature.handlers!["teams.list"]!({}), { preview: false, projects: {} });
	const made: unknown[] = [];
	const tx = commitOver(docs, made);
	assert.equal(await teamsOn("p1", tx), false);
	assert.equal(await teamOf(20, tx), "p1");
	assert.equal(await teamOfAgent("worker", tx), "p1");
	assert.equal(await leadOf("web", tx), undefined);
	assert.deepEqual(await teamOfConversation(10, tx), { team: "p1", current: true });
	assert.deepEqual(await listsOf("p1", tx), ["pi2:p1"]);
	assert.deepEqual(await effectiveSwitches("p1", tx), { ...defaultProjectSettings("new").withoutAsking, answerQuestions: false });
	await putMember(tx, "p1", "worker", "p1");
	await pinTeamIn(tx, "p1", 20, { teamId: "p1" });
	await pinTeamIn(tx, "p1", 20, { teamId: T1 });
	await pinTeamIn(tx, "p1", 20, { parentId: 10 });
	assert.deepEqual(made, [], "no read in a commit, nor putting an agent in the top team, nor a pin, makes pi2.teams");
	let wrapped = false, invalidated = false;
	const removePreview = wirePreviewWrite({ commit: async (edit) => { wrapped = true; return edit(commitOver(docs)); },
		in: async () => { invalidated = true; } });
	try { await feature.handlers!["teams.setPreview"]!({ on: false }); }
	finally { removePreview(); }
	assert.equal(wrapped, true, "the preview write is serialized even when it turns out to be redundant");
	assert.equal(invalidated, false, "setting the same preview value does not invalidate tickets");
	assert.equal(docs.has(Teams), false, "turning off a preview never on makes no document");
	await assert.rejects(addTeamNews(tx, T1, { kind: "team", text: "x", ref: "1" }), { message: `Unknown team: ${T1}` });
	assert.deepEqual(await teamNewsIn(tx, T1), { news: [], overflow: 0 });
	await takeTeamNewsIn(tx, T1, ["t1"]);
	assert.deepEqual(made, []);
	feature = await committed();
	assert.equal(await teamsOn("p1"), false);
	assert.equal(await teamOf(20), "p1");
	assert.deepEqual(await listsOf("p2"), ["gh:acme/other"]);
	step("with nothing of teams done: no pi2.teams document is made by a read, the list or turning off the preview");
}

// ---- News before the teams feature starts

{
	const home = mkdtempSync(join(tmpdir(), "pi2-news-prestart-"));
	const context = BACKGROUND_CONTEXT;
	const open = async (name: string, beforeStore?: () => Promise<void> | undefined) => {
		const storage = await openNodeSqliteStorage(join(home, name));
		if (beforeStore !== undefined) {
			const store = storage.commit.bind(storage);
			storage.commit = async (...args) => {
				await beforeStore();
				return store(...args);
			};
		}
		return Harness.open(storage, { registry: createRegistry(), models: createModels() }, context);
	};
	const empty = { news: [], overflow: 0 };
	const input = { kind: "team" as const, text: "Reported to the person.", ref: "m1", at: 1 };

	async function overlapFirstWrite() {
		let entered!: () => void, release!: () => void;
		const storing = new Promise<void>((resolve) => { entered = resolve; });
		const held = new Promise<void>((resolve) => { release = resolve; });
		let hold = false;
		const db = await open("overlap.sqlite", () => {
			if (!hold) return;
			entered();
			return held;
		});
		try {
			const ids = await db.commit(projectIn, context);
			hold = true;
			const first = db.commit(async (tx) => {
				await teamIn(tx, ids);
				return addTeamNews(tx, newsTeam, input);
			}, context);
			await Promise.race([storing, first]);
			// Both lookups begin while the writer has been admitted but SQLite has not stored it yet.
			let startedRead!: () => void;
			const reading = new Promise<void>((resolve) => { startedRead = resolve; });
			let finishedRead = false;
			const later = db.commit(async (tx) => {
				const reads = [teamNewsIn(tx, newsTeam), teamNewsIn(tx, newsTeam)];
				startedRead();
				const seen = await Promise.all(reads);
				finishedRead = true;
				await takeTeamNewsIn(tx, newsTeam, ["t1"]);
				const next = await addTeamNews(tx, newsTeam, { ...input, ref: "m2" });
				return { seen, next };
			}, context);
			await Promise.race([reading, later]);
			await setImmediate();
			assert.equal(finishedRead, false, "news must not read past the unpublished Teams writer");
			release();
			const [row, { seen, next }] = await Promise.all([first, later]);
			assert.deepEqual(seen, [{ news: [row], overflow: 0 }, { news: [row], overflow: 0 }]);
			assert.deepEqual(next, { ...input, id: "t2", ref: "m2" });
			assert.deepEqual((await db.snapshot(Teams, context))?.projects[newsProject]?.news[newsTeam], [next]);
		} finally {
			release();
			await db.close(context);
		}
	}

	async function overlapQueueAdds(present: boolean) {
		const db = await open(`queue-${present}.sqlite`);
		try {
			const ids = await db.commit(projectIn, context);
			const post = (key: string, at: number) => ({ ...input, at, source: {
				kind: "watcherReport" as const, eventKey: key, projectId: newsProject, teamId: otherNewsTeam, messageId: key,
			} });
			const { seed, first, second, duplicate } = await db.commit(async (tx) => {
				await teamIn(tx, ids);
				const seed = present ? [await addTeamNews(tx, newsTeam, input)] : [];
				assert.equal(Object.hasOwn((await tx.doc(Teams)).projects[newsProject]!.news, newsTeam), present);
				const [first, second, duplicate] = await Promise.all([
					addTeamNews(tx, newsTeam, post("distinct", 2)),
					addTeamNews(tx, newsTeam, post("repeated", 3)),
					addTeamNews(tx, newsTeam, post("repeated", 4)),
				]);
				return { seed, first, second, duplicate };
			}, context);
			const saved = await db.snapshot(Teams, context);
			assert.deepEqual({ queue: saved?.projects[newsProject]?.news[newsTeam], duplicate, next: saved?.nextNews },
				{ queue: [...seed, first, second], duplicate: second, next: seed.length + 3 },
				`overlapping distinct keys both survive and a duplicate allocates no id (queue ${present ? "present" : "absent"})`);
		} finally {
			await db.close(context);
		}
	}

	let db: Harness | undefined;
	try {
		db = await open("seeded.sqlite");
		const ids = await db.commit(projectIn, context);
		await db.commit(async (tx) => {
			assert.deepEqual(await teamNewsIn(tx, newsTeam), empty);
			await takeTeamNewsIn(tx, newsTeam, ["t1"]);
		}, context);
		assert.equal(await db.snapshot(Teams, context), undefined);
		const rollback = new Error("Roll back the first Teams write");
		await assert.rejects(db.commit(async (tx) => {
			await teamIn(tx, ids);
			const rolledBack = await addTeamNews(tx, newsTeam, input);
			assert.deepEqual(await teamNewsIn(tx, newsTeam), { news: [rolledBack], overflow: 0 });
			throw rollback;
		}, context), (error) => error === rollback);
		await db.commit(async (tx) => {
			assert.deepEqual(await teamNewsIn(tx, newsTeam), empty);
			await takeTeamNewsIn(tx, newsTeam, ["t1"]);
		}, context);
		assert.equal(await db.snapshot(Teams, context), undefined, "a rolled-back first write cannot make a later reader create Teams");
		await db.commit(async (tx) => {
			assert.deepEqual(await teamNewsIn(tx, newsTeam), empty);
			await teamIn(tx, ids); // A miss cannot poison a later first write in the same transaction.
			assert.deepEqual(await teamNewsIn(tx, newsTeam), empty);
		}, context);
		const row = await db.commit((tx) => addTeamNews(tx, newsTeam, input), context);
		assert.deepEqual(row, { id: "t1", ...input }, "a separate producer commit needs no started feature");
		await db.close(context);
		db = await open("seeded.sqlite");
		assert.deepEqual(await db.commit((tx) => teamNewsIn(tx, newsTeam), context), { news: [row], overflow: 0 });
		await db.close(context);
		db = await open("empty.sqlite");
		await db.commit(async (tx) => {
			assert.deepEqual(await teamNewsIn(tx, newsTeam), empty);
			await takeTeamNewsIn(tx, newsTeam, [row.id]);
			await acknowledgeTeamNewsOverflowIn(tx, newsTeam, 1);
		}, context);
		assert.equal(await db.snapshot(Teams, context), undefined, "neither a read nor an acknowledgement makes Teams in an empty store");
		assert.equal(await db.snapshot(Projects, context), undefined);
		step("team news works before feature start across rollback, commits and reopen; misses do not create or block a first write, even across stores");
		await overlapFirstWrite();
		step("overlapping news reads wait for the first Teams write and see it; later news writes in the same commit survive");
		for (const present of [false, true]) await overlapQueueAdds(present);
		step("overlapping adds in one SQLite transaction retain distinct keys and deduplicate a repeated key in absent and present queues");
	} finally {
		try { await db?.close(context); }
		finally { rmSync(home, { recursive: true, force: true }); }
	}
}

// ---- putTeam: every check, each refused with its words, the whole commit with it

{
	const write = async (one: Team, setUp?: (tx: never) => Promise<void>) => {
		const draft = new Map([...docs].map(([token, doc]) => [token, structuredClone(doc)]));
		const tx = commitOver(draft);
		await setUp?.(tx);
		await putTeam(tx, one);
		return draft;
	};
	// The tree of three levels: Web; UI under Web; Pixel under UI; and API beside Web, made after it.
	docs = await write(team(T1, "web", "p1", 10, { list: "own", folder: "/work/shop-web", withoutAsking: allOn({ fileWork: false }), conversation: 21, earlier: [22], outsideTextIn: [22] }));
	docs = await write(team(T2, "ui", T1, 11, { withoutAsking: allOn({ merge: true }) }));
	docs = await write(team(T3, "pixel", T2, 12, { list: { owner: "acme", name: "pixel" }, withoutAsking: allOn({ answerQuestions: false }) }));
	docs = await write(team(T4, "api", "p1", 13, { conversation: 40 }));
	assert.deepEqual(docs.get(Teams).projects.p1.members, { web: T1, ui: T2, pixel: T3, api: T4 }, "each lead is put in the team it leads");
	assert.equal(docs.get(Teams).projects.p1.depth, undefined, "no depth is written: 3 for every project");

	const refused = async (one: Team, message: string, setUp?: (tx: never) => Promise<void>) => {
		const before = JSON.stringify([...docs]);
		await assert.rejects(write(one, setUp), (error: Error) => error.message === message, message);
		assert.equal(JSON.stringify([...docs]), before);
	};
	const newTeam = uuid();
	await refused(team(newTeam, "deep", "p1", 20, { projectId: "p9" }), "Unknown project: p9");
	await refused(team(newTeam, "deep", "p1", 20, { projectId: "p3" }), "Unknown project: p3");
	await refused(team("t-1", "deep", "p1", 20), 'A team\'s id is "t-" and a UUID: t-1');
	await refused(team(newTeam, "stranger", "p1", 20), "Stranger is not an agent of this project.");
	await refused(team(newTeam, "nobody", "p1", 20), "nobody is not an agent of this project.");
	await refused(team(newTeam, "forge", "p1", 20), "Forge is not an agent of this project.");
	await refused(team(newTeam, "gone", "p1", 20), "Gone was removed from this project: it cannot lead a team.");
	await refused(team(newTeam, "orch", "p1", 20), "Orchestrator is this project's orchestrator: it cannot also lead a team.");
	await refused(team(newTeam, "web", "p1", 20), "Web leads another team already.");
	await refused(team(newTeam, "deep", "t-nowhere", 20), "Unknown team: t-nowhere");
	await refused(team(newTeam, "deep", "p2", 20), "Unknown team: p2");
	await refused(team(newTeam, "deep", T3, 20), "Deep would be at level 4; this project's leads go 3 levels deep.");
	await refused({ ...docs.get(Teams).projects.p1.teams[T1], above: T3 }, "A team cannot be under itself, or under a team that is under it.");
	await refused({ ...docs.get(Teams).projects.p1.teams[T2], above: T2 }, "A team cannot be under itself, or under a team that is under it.");
	// A team that fits, whose move puts a team under it too deep: UI under a new team under API puts Pixel at level 4.
	const T5 = uuid();
	await refused({ ...docs.get(Teams).projects.p1.teams[T2], above: T5 }, "Pixel would be at level 4; this project's leads go 3 levels deep.", (tx) => putTeam(tx, team(T5, "deep", T4, 20)));
	// A removed team cannot be above one; nor can another project's team id be taken.
	await refused(team(newTeam, "deep", GONE, 20), `Unknown team: ${GONE}`, (tx) => putTeam(tx, team(GONE, "gone", "p1", 5, { removedAt: 6 })));
	await refused(team(OTHER, "deep", "p1", 20), `Unknown team: ${OTHER}`, async (tx) => {
		(await (tx as any).doc(Teams)).projects.p2 = { teams: { [OTHER]: team(OTHER, "stranger", "p2", 1, { projectId: "p2" }) }, members: { stranger: OTHER }, news: {} };
	});
	// Kept: a removed team (piece 21's), with none of the lead's checks; Pixel at level 3, the deepest the limit allows.
	docs = await write(team(GONE, "gone", "p1", 5, { removedAt: 6 }));
	assert.equal(docs.get(Teams).projects.p1.members.gone, undefined, "a removed team's lead is not put in it");
	step("putTeam: each check of 15.3 refused with its words, refusing the whole commit; the lead put in its team; a removed team kept as given");
}

// ---- Piece 4: stored reads, effective switches, commit drift, moves and Undo

{
	const saved = docs;
	const draft = () => new Map([...saved].map(([token, value]) => [token, structuredClone(value)]));
	for (const [name, before, after, forward, backward] of [
		["withoutAsking.merge", false, true, true, false], ["withoutAsking.answerQuestions", false, true, true, false],
		["folder", null, "/work/team", true, false], ["list", "above", "own", true, true],
		["wakeAbove", false, null, true, false], ["lookOver", "person", "turn", true, false],
		["startsFresh", null, { every: "day" }, true, false], ["watcherTools", [], ["tool"], true, false],
		["sharedFiles", [{ path: "one", readers: [T1] }], [{ path: "one", readers: [T2] }], true, true],
		["above", T1, T2, true, true], ["lead", "web", "ui", true, true], ["members", [], ["worker"], true, true],
		["paused", true, false, true, false], ["removedAt", 1, null, true, false], ["depth", 3, 4, true, false],
		["ownData", false, true, true, false], ["futureSetting", "before", "after", true, true],
	] as const) {
		assert.equal(teamFieldWidens(name, before, after), forward, name);
		assert.equal(teamFieldWidens(name, after, before), backward, `${name} inverse`);
		assert.equal(teamFieldWidens(name, before, before), false, `${name} unchanged`);
	}
	step("team settings are classed in both directions, unknown fields widen, and a shared file changing readers counts as mixed");
	const local = draft();
	const tx = commitOver(local);
	const entry = local.get(Teams).projects.p1;
	entry.members.worker = GONE;
	assert.equal(await storedTeamOfAgentIn(tx, "p1", "worker"), GONE);
	assert.equal(await storedTeamOfAgentIn(tx, "p1", "orch"), undefined);
	assert.equal(await storedTeamOfAgentIn(tx, "p1", "toString"), undefined);
	const removed = (await storedTeamIn(tx, GONE))!;
	assert.equal(removed.removedAt, 6);
	removed.above = T1;
	assert.equal((await storedTeamIn(tx, GONE))?.above, "p1", "the copy cannot write back");
	entry.teams[GONE].id = T1;
	assert.equal(await storedTeamOfAgentIn(tx, "p1", "worker"), GONE, "a dangling recorded membership is not top-team standing");
	assert.equal(await storedTeamIn(tx, GONE), undefined, "a mismatched key is not a record");
	delete entry.members;
	await assert.rejects(storedTeamOfAgentIn(tx, "p1", "worker"), { message: STANDING_UNREADABLE });
	await assert.rejects(storedProjectTeamsIn(tx, "p1"), { message: STANDING_UNREADABLE });
	local.set(Teams, []);
	await assert.rejects(storedTeamOfAgentIn(tx, "p1", "worker"), { message: STANDING_UNREADABLE });
	step("stored team, tree and membership reads are detached, preview-independent, keyed and fail closed on damaged maps");
	local.set(Teams, { preview: { on: true, at: 1 } });
	for (const id of ["p1", T1]) {
		await assert.rejects(effectiveSwitches(id, tx), { message: STANDING_UNREADABLE }, "effective switches fail closed with fixed words when the stored projects key is absent");
	}
	step("a stored Teams document missing its projects map refuses switch reads with the fixed unreadable-standing words");

	docs = draft();
	const active = docs.get(Teams);
	active.preview = { on: true, at: 1 };
	const tree = active.projects.p1;
	const settings = docs.get(Projects).projects.p1.settings;
	const ids = [10, 21, 24, 23];
	docs.get(Library).conversations[24] = meta("ui", "p1");
	tree.teams[T2].conversation = 24;
	for (const id of [T1, T2, T3, T4]) tree.teams[id].withoutAsking = allOn();
	settings.withoutAsking = allOn();
	delete settings.withoutAsking.answerQuestions;
	tree.answerQuestions = true;
	for (let depth = 0; depth < ids.length; depth++) {
		const values: Record<TeamSwitch, boolean> = depth === 0 ? settings.withoutAsking : tree.teams[[T1, T2, T3][depth - 1]!].withoutAsking;
		for (const key of TEAM_SWITCHES) {
			if (depth === 0 && key === "answerQuestions") tree.answerQuestions = false;
			else values[key] = false;
			await committed();
			for (let at = 0; at < ids.length; at++) {
				const want: boolean = key === "answerQuestions" && depth === 0 ? at !== 0 : at < depth;
				assert.equal(await switchHolds(ids[at]!, key), want, `cached ${key}: off at ${depth}, read at ${at}`);
				assert.equal(await switchHoldsIn(commitOver(docs), ids[at]!, key), want, `transaction ${key}: off at ${depth}, read at ${at}`);
			}
			if (depth === 0 && key === "answerQuestions") tree.answerQuestions = true;
			else values[key] = true;
		}
	}
	const overflow = team(uuid(), "deep", T3, 20);
	await assert.rejects(movePlan(commitOver(docs), { projectId: "p1", teams: [overflow] }), { message: MOVE_REVIEW });
	const maximum = draft();
	const atLimit = maximum.get(Teams);
	atLimit.preview = { on: true, at: 1 };
	atLimit.projects.p1.depth = 10;
	let last = T3;
	for (let level = 4; level <= 10; level++) {
		const id = uuid();
		atLimit.projects.p1.teams[id] = team(id, `lead-${level}`, last, level);
		last = id;
	}
	assert.equal(await levelOf(last, commitOver(maximum)), 10);
	await assert.rejects(movePlan(commitOver(maximum), { projectId: "p1", teams: [team(uuid(), "deep", last, 11)] }), { message: MOVE_REVIEW });
	step("every switch read at levels zero to three, including the depth edge and the top question switch's exception");

	const inTx = commitOver(docs);
	tree.members.worker = T2;
	const site = await switchSiteIn(inTx, "p1", 20, "worker", false);
	tree.teams[T1].paused = { at: 2, by: "person" };
	await assert.rejects(switchSiteIn(inTx, "p1", 20, "worker", false), { message: PERMISSION_CHANGED }, "a paused ancestor blocks a worker's write");
	delete tree.teams[T1].paused;
	await assert.rejects(switchSiteIn(inTx, "p1", 20, "worker", true), { message: PERMISSION_CHANGED });
	const call = { conversationId: 20, task: "task", call: "call" };
	await checkSwitchIn(inTx, call, "fileWork", { ok: true, by: "switch" });
	tree.teams[T1].withoutAsking.fileWork = false;
	await assert.rejects(checkSwitchIn(inTx, call, "fileWork", { ok: true, by: "switch" }), { message: PERMISSION_CHANGED });
	const allowed = { ok: true, by: "approval", receipt: { task: "task", call: "call", conversation: 20, name: "fileWork" } } as const;
	await checkSwitchIn(inTx, call, "fileWork", allowed);
	await assert.rejects(checkSwitchIn(inTx, { ...call, task: "other" }, "fileWork", allowed), { message: PERMISSION_CHANGED });
	tree.members.worker = GONE;
	await assert.rejects(switchSiteIn(inTx, "p1", 20, "worker", false), { message: PERMISSION_CHANGED });
	tree.members.worker = T4;
	assert.notEqual(await switchSiteIn(inTx, "p1", 20, "worker", false), site);
	const workSite = await switchSiteIn(inTx, "p1", 20, "worker", false, "pi2:p1");
	const worker = { kind: "agent", agentId: "worker", conversationId: 20 } as const;
	const writing = { gate: { site: workSite, list: "pi2:p1", permission: { ok: true, by: "switch" } as const }, call: { api: { taskId: "task", callId: "call" } } as never };
	await checkWriterIn(inTx, "p1", worker, "file", writing, false);
	tree.teams[T4].withoutAsking.fileWork = false;
	await assert.rejects(checkWriterIn(inTx, "p1", worker, "file", writing, false), { message: PERMISSION_CHANGED });
	tree.teams[T4].withoutAsking.fileWork = true;
	delete tree.members.worker;
	assert.equal(await switchHoldsIn(inTx, 20, "fileWork"), true, "placement drift cannot be caught by a switch refusal");
	await assert.rejects(checkWriterIn(inTx, "p1", worker, "file", writing, false), { message: PERMISSION_CHANGED }, "even a move to another team sharing the same list refuses");
	tree.teams[T1].withoutAsking.fileWork = true;
	tree.members.worker = T2;
	assert.equal(await switchHoldsIn(inTx, 20, "fileWork"), true);
	await assert.rejects(checkWriterIn(inTx, "p1", worker, "file", writing, false), { message: PERMISSION_CHANGED }, "the new team's list is not the call's list");
	tree.teams[T1].withoutAsking.fileWork = false;
	tree.members.worker = T4;
	step("a switch turned off between preflight and commit refuses; an approval belongs to one task; membership and action kind are separate checks");

	// Run the actual tools, not just their shared gate. The second commit starts after permission has narrowed.
	{
		const toolHost = { ...host, meta: (id: number) => docs.get(Library).conversations[id], agentOf: () => docs.get(Agents).agents.orch } as Host;
		const tools = projectTools(toolHost, engine);
		for (const [toolName, key, args] of [
			["project_agents", "makeAgents", { action: "make", settings: { name: "Do not make" } }],
			["project_rules", "addRules", { action: "add", text: "Do not add" }],
		] as const) {
			settings.withoutAsking[key] = true;
			await committed();
			let commits = 0;
			const api = {
				conversationId: 10, taskId: `task:${toolName}`, callId: `call:${toolName}`,
				snapshot: async () => undefined,
				commit: async (edit: (tx: never) => Promise<unknown>) => {
					if (++commits === 2) settings.withoutAsking[key] = false;
					return edit({ doc: async (token: unknown) => docs.get(token) ?? { results: {} } } as never);
				},
			} as never;
			const tool = tools.find((one) => one.name === toolName)!;
			const value = await tool.execute(args as never, api, BACKGROUND_CONTEXT);
			assert.equal(commits, 2, `${toolName}: preflight and writing commit`);
			assert.deepEqual(value, { output: [{ type: "text", text: PERMISSION_CHANGED }], isError: true }, `${toolName}: the writing commit refuses switch drift`);
			settings.withoutAsking[key] = true;
		}
		step("project_agents make and project_rules add both refuse switch drift in their own writing commits");

		const agentsTool = tools.find((one) => one.name === "project_agents")!;
		const project = docs.get(Projects).projects.p1;
		for (const [label, drift, restore] of [
			["caller standing", () => { project.conversation = 9; }, () => { project.conversation = 10; }],
			["target team", () => { tree.members.gone = T4; }, () => { delete tree.members.gone; }],
		] as const) {
			await committed();
			let commits = 0;
			const api = {
				conversationId: 10, taskId: label, callId: label,
				snapshot: async () => undefined,
				commit: async (edit: (tx: never) => Promise<unknown>) => {
					if (++commits === 2) drift();
					return edit({ doc: async (token: unknown) => docs.get(token) ?? { results: {} } } as never);
				},
			} as never;
			const result = await agentsTool.execute({ action: "restore", agent: "gone" } as never, api, BACKGROUND_CONTEXT);
			assert.equal(commits, 2);
			assert.deepEqual(result, { output: [{ type: "text", text: PERMISSION_CHANGED }], isError: true }, `project_agents refuses ${label} drift with Make agents still on`);
			assert.equal(docs.get(Agents).agents.gone.removedAt, 3);
			restore();
		}
		step("project_agents rechecks its caller and target team even if Make agents stays on");

		// The card must stay bound to its first read, even when preflight sees a different record. The draft's
		// replacement is read-only: the stand-in cannot restore it, even if the tool gets as far as trying.
		const profiles = docs.get(Agents).agents;
		const original = profiles.gone;
		const ask = host.inbox.ask;
		let question: string | undefined;
		let commits = 0;
		try {
			active.preview.on = false;
			settings.withoutAsking.makeAgents = false;
			await committed();
			Object.assign(host.inbox, { ask: async (item: { question: string }) => { question = item.question; return "once"; } });
			const replacement = Object.freeze({ ...original, id: "replacement" });
			const api = {
				conversationId: 10, taskId: "flat target", callId: "flat target",
				snapshot: async () => undefined,
				commit: async (edit: (tx: never) => Promise<unknown>) => {
					if (++commits === 1) {
						profiles.gone = { ...original, name: "Put away" };
						profiles.replacement = replacement;
					}
					return edit({ doc: async (token: unknown) => docs.get(token) ?? { results: {} } } as never);
				},
			} as never;
			const result = await agentsTool.execute({ action: "restore", agent: "Gone" } as never, api, BACKGROUND_CONTEXT);
			assert.equal(question, "Restore the agent Gone.");
			assert.deepEqual(result, { output: [{ type: "text", text: PERMISSION_CHANGED }], isError: true });
			assert.equal(profiles.replacement.removedAt, original.removedAt);
			step("flat project_agents binds Restore to the record that supplied the approval question");
		} catch (error) {
			const failure = `flat approval binding: ${(error as Error).message}`;
			correctionFailures.push(failure);
			console.log(`FAIL ${failure}`);
		} finally {
			profiles.gone = original;
			delete profiles.replacement;
			Object.assign(host.inbox, { ask });
			active.preview.on = true;
			settings.withoutAsking.makeAgents = true;
			await committed();
		}
	}

	const moved = copy(tree.teams[T2]) as Team;
	moved.above = T4;
	assert.ok((await movePlan(inTx, { projectId: "p1", teams: [moved] })).find((change) => change.id === T2)?.after?.switches.fileWork);
	moved.withoutAsking = await lowerForMove(inTx, T2, T4);
	assert.equal(moved.withoutAsking.fileWork, false);
	const plan = await movePlan(inTx, { projectId: "p1", teams: [moved] });
	const ancestor = plan.find((change) => change.kind === "team" && change.id === T4);
	assert.ok(ancestor?.widens, "the destination ancestor gains the moved team's lists");
	for (const action of ["read", "file", "note"] as const) assert.ok(ancestor.after?.[action].includes("gh:acme/pixel"));
	assert.ok(!ancestor.after?.ownerActions.includes("gh:acme/pixel"));
	assert.equal((await storedProjectTeamsIn(inTx, "p1")).entry!.teams[T2]!.above, T1, "planning is read-only");
	assert.equal(await checkOp(inTx, "p1", { kind: "team.change", teamId: T2, fields: [{ name: "above", before: T1, after: T4 }] }), MOVE_REVIEW, "an Undo cannot apply the residual gain");
	step("moves lower latent switches and show residual folder, list and destination ancestor gains for confirmation");

	{
		const local = new Map([...docs].map(([token, value]) => [token, structuredClone(value)]));
		const tx = commitOver(local);
		const rows = local.get(Teams).projects.p1.teams;
		rows[T1].list = rows[T2].list = rows[T3].list = rows[T4].list = "above";
		delete rows[T1].folder;
		rows[T4].withoutAsking.fileWork = false;
		const place = { kind: "team.change", teamId: T2, fields: [{ name: "above", before: T1, after: T4 }] } as const;
		await applyOp(tx, "p1", { ...place, fields: [...place.fields] });
		const after = await storedTeamIn(tx, T2);
		assert.equal(after?.above, T4);
		assert.equal(after?.withoutAsking.fileWork, false, "applying a move clears a latent switch even when the destination also holds it off");
	}
	tree.teams[T1].removedAt = 2;
	assert.equal(await checkOp(inTx, "p1", { kind: "team.change", teamId: T2, fields: [{ name: "withoutAsking.fileWork", before: true, after: false }] }), CHANGED_SINCE, "a live team's Undo refuses when its ancestor was removed");
	delete tree.teams[T1].removedAt;
	step("a team change applies lowering at the write and refuses Undo beneath a removed team");

	docs.set(Changes, { projects: {}, next: 1 });
	const change = { kind: "team.change", teamId: T1, fields: [{ name: "withoutAsking.fileWork", before: true, after: false }] } as const;
	const op = { ...change, fields: [...change.fields] };
	const inverse = inverseOf(op)!;
	assert.equal(opWidens(inverse), true, "the tool's widening Undo can only ask");
	const made = await record(inTx, "p1", { by: { kind: "person" }, op, inverse, summary: "Narrowed team filing" });
	const person = { kind: "person" } as const;
	tree.teams[T1].withoutAsking.fileWork = true;
	await assert.rejects(undoIn(inTx, made.id, person, person), { message: CHANGED_SINCE });
	tree.teams[T1].withoutAsking.fileWork = false;
	tree.teams[T1].removedAt = 2;
	await assert.rejects(undoIn(inTx, made.id, person, person), { message: CHANGED_SINCE });
	delete tree.teams[T1].removedAt;
	const storedLead = tree.teams[T1].lead;
	tree.teams[T1].lead = "missing";
	await assert.rejects(undoIn(inTx, made.id, person, person), /is not an agent of this project/, "the writing validator is putTeam's");
	tree.teams[T1].lead = storedLead;
	const originalAbove = tree.teams[T1].above;
	tree.teams[T1].above = T3;
	await assert.rejects(undoIn(inTx, made.id, person, person), { message: CHANGED_SINCE });
	tree.teams[T1].above = originalAbove;
	await assert.rejects(undoIn(inTx, made.id, { ...worker, callId: "undo" }, worker), { message: "The person must allow this Undo first." });
	await undoIn(inTx, made.id, person, person);
	assert.equal((await storedTeamIn(inTx, T1))?.withoutAsking.fileWork, true);
	docs.set(Memory, { agents: {} });
	for (const op of [
		{ kind: "agent.make", agent: docs.get(Agents).agents.web },
		{ kind: "agent.change", id: "web", fields: [] },
		{ kind: "agent.remove", id: "web" },
		{ kind: "agent.restore", id: "web" },
	] as const) {
		assert.equal(await checkOp(inTx, "p1", op.kind === "agent.change" ? { ...op, fields: [...op.fields] } : op), "Web leads a team now, so this was not undone. Change it by hand.", op.kind);
	}
	assert.equal(await checkOp(inTx, "p1", { kind: "agent.remove", id: "worker", team: T2 }), MOVE_REVIEW);
	step("typed Undo is classified, refuses drift, inactive teams and lead or membership changes, and records its inverse");

	settings.limits.dailySpend = 1;
	wireProjectSpend(async () => 2);
	assert.equal((await wakePastLimit(inTx, "p1", 10))?.limit, "dailySpend");
	const agentStart = { by: { kind: "agent", agentId: "worker", conversationId: 20 }, agentId: "worker", agentName: "Worker", kind: "new", parent: 20, chat: null, work: null, title: null, task: "Do work", options: {} } as const;
	assert.equal((await admit(agentStart, undefined, { tx: inTx, model: null })).ok, true);
	tree.teams[T4].withoutAsking.passLimits = false;
	assert.equal((await admit(agentStart, undefined, { tx: inTx, model: null })).ok, false, "the caller's team switch controls admission");
	const start = { by: person, agentId: "orch", agentName: "Orchestrator", kind: "wakeup", parent: null, chat: 10, work: 1, title: null, task: "Check", options: {}, list: "pi2:first" } as const;
	const blocked = await admit(start, undefined, { tx: inTx, model: null });
	assert.ok(!blocked.ok);
	assert.equal((await admit({ ...start, list: "pi2:second" }, blocked.limit.id, { tx: inTx, model: null })).ok, false);
	assert.equal((await admit(start, blocked.limit.id, { tx: inTx, model: null })).ok, true);
	wireProjectSpend(async () => 0);
	step("wake limits ignore passLimits and a start confirmation cannot cross lists");
	docs = saved;
	await committed();
}

// ---- putMember

{
	const member = async (agentId: string, teamId: string, projectId = "p1") => {
		const draft = new Map([...docs].map(([token, doc]) => [token, structuredClone(doc)]));
		await putMember(commitOver(draft), projectId, agentId, teamId);
		return draft;
	};
	const refused = (agentId: string, teamId: string, message: string, projectId = "p1") => assert.rejects(member(agentId, teamId, projectId), (error: Error) => error.message === message, message);
	await refused("worker", T2, "Unknown project: p9", "p9");
	await refused("worker", T2, "Unknown project: p3", "p3");
	await refused("stranger", T2, "Stranger is not an agent of this project.");
	await refused("orch", T2, "Orchestrator is this project's orchestrator: it belongs to the top team.");
	await refused("worker", "t-nowhere", "Unknown team: t-nowhere");
	await refused("worker", GONE, `Unknown team: ${GONE}`);
	await refused("worker", "p2", "Unknown team: p2");
	await refused("web", T2, "Web leads a team: it belongs to the team it leads.");
	await refused("web", "p1", "Web leads a team: it belongs to the team it leads.");
	docs = await member("worker", T4);
	assert.equal(docs.get(Teams).projects.p1.members.worker, T4);
	docs = await member("worker", "p1");
	assert.equal(docs.get(Teams).projects.p1.members.worker, undefined, "the top team: no entry");
	docs = await member("worker", T2);
	docs = await member("web", T1);
	assert.deepEqual(docs.get(Teams).projects.p1.members, { web: T1, ui: T2, pixel: T3, api: T4, worker: T2 });
	step("putMember: each check refused with its words; an agent of the top team has no entry");
}

// ---- The reads, as committed and in a commit

const tree = {
	on: async (tx?: never) => {
		assert.equal(await teamsOn("p1", tx), true);
		assert.equal(await teamsOn("p2", tx), false, "a project with no team record");
		assert.equal(await teamOf(20, tx), T2, "a conversation of an agent of UI");
		assert.equal(await teamOf(21, tx), T1, "the lead's own conversation");
		assert.equal(await teamOf(10, tx), "p1", "the orchestrator's");
		assert.equal(await teamOf(30, tx), undefined, "a conversation in no project");
		assert.equal(await teamOf(31, tx), undefined, "a chat");
		assert.equal(await teamOf(99, tx), undefined, "unknown");
		assert.equal(await teamOfAgent("pixel", tx), T3);
		assert.equal(await teamOfAgent("orch", tx), "p1");
		assert.equal(await teamOfAgent("deep", tx), "p1", "an agent with no entry is of the top team");
		assert.equal(await teamOfAgent("stranger", tx), "p2");
		assert.equal(await teamOfAgent("forge", tx), undefined, "a template");
		assert.deepEqual(await teamOfConversation(21, tx), { team: T1, current: true });
		assert.deepEqual(await teamOfConversation(22, tx), { team: T1, current: false });
		assert.deepEqual(await teamOfConversation(40, tx), { team: T4, current: true });
		assert.deepEqual(await listsOf("p1", tx), ["pi2:p1", `pi2:${T1}`, "gh:acme/pixel"]);
	},
	off: async (tx?: never) => {
		// With the preview off, what starts from a project, a conversation or an agent sees no team (15.2).
		assert.equal(await teamsOn("p1", tx), false);
		assert.equal(await teamOf(20, tx), "p1");
		assert.equal(await teamOf(21, tx), "p1");
		assert.equal(await teamOfAgent("pixel", tx), "p1");
		assert.equal(await teamOfConversation(21, tx), undefined);
		assert.equal(await teamOfConversation(40, tx), undefined);
		assert.deepEqual(await listsOf("p1", tx), ["pi2:p1"]);
	},
	always: async (tx?: never) => {
		// Whatever the preview: the orchestrator's conversations, who leads, and what starts from a team or a list.
		assert.deepEqual(await teamOfConversation(10, tx), { team: "p1", current: true });
		assert.deepEqual(await teamOfConversation(9, tx), { team: "p1", current: false });
		assert.equal(await teamOfConversation(20, tx), undefined);
		assert.equal(await leadOf("web", tx), T1);
		assert.equal(await leadOf("worker", tx), undefined);
		assert.equal(await leadOf("gone", tx), undefined, "a removed team's lead leads nothing");
		assert.equal(await aboveOf(T3, tx), T2);
		assert.equal(await aboveOf(T1, tx), "p1");
		assert.equal(await aboveOf("p1", tx), null);
		await assert.rejects(aboveOf("t-nowhere", tx), { message: "Unknown team: t-nowhere" });
		assert.deepEqual(await pathOf(T3, tx), ["p1", T1, T2, T3]);
		assert.deepEqual(await pathOf("p1", tx), ["p1"]);
		assert.equal(await levelOf(T3, tx), 3);
		assert.equal(await levelOf(T4, tx), 1);
		assert.equal(await levelOf("p1", tx), 0);
		assert.deepEqual(await directlyUnder("p1", tx), [T1, T4], "siblings by when they were made; the removed one left out");
		assert.deepEqual(await directlyUnder(T1, tx), [T2]);
		assert.deepEqual(await directlyUnder(T3, tx), []);
		assert.deepEqual(await teamsUnder("p1", tx), [T1, T2, T3, T4], "every level, each before the teams under it");
		assert.deepEqual(await teamsUnder(T1, tx), [T2, T3]);
		assert.equal(await listNow("p1", tx), "pi2:p1");
		assert.equal(await listNow("p2", tx), "gh:acme/other");
		assert.equal(await listNow(T1, tx), `pi2:${T1}`, "its own");
		assert.equal(await listNow(T2, tx), `pi2:${T1}`, "the one above's");
		assert.equal(await listNow(T3, tx), "gh:acme/pixel", "its repository's");
		assert.equal(await listNow(T4, tx), "pi2:p1", "the project's");
		assert.equal(await listOwner(`pi2:${T1}`, tx), T1);
		assert.equal(await listOwner("pi2:p1", tx), "p1");
		assert.equal(await listOwner("gh:acme/pixel", tx), T3);
		assert.equal(await listOwner("gh:Acme/Pixel", tx), T3, "GitHub's names in any case");
		assert.equal(await listOwner("gh:acme/other", tx), "p2");
		assert.equal(await listOwner("gh:acme/nothing", tx), undefined);
		assert.equal(await listOwner("pi2:t-nowhere", tx), undefined);
		assert.equal(await listOwner("elsewhere", tx), undefined);
		await assert.rejects(listsOf("p9", tx), { message: "Unknown project: p9" });
		assert.equal(await folderNow(T1, tx), "/work/shop-web");
		assert.equal(await folderNow(T3, tx), "/work/shop-web", "the one above's, up the tree");
		assert.equal(await folderNow(T4, tx), "/work/shop", "the project's");
		assert.equal(await folderNow("p2", tx), null);
		assert.equal(await teamName(T2, tx), "UI");
		assert.equal(await teamName("p1", tx), "Orchestrator", "the top team is named by its lead, the orchestrator");
		const project = defaultProjectSettings("new").withoutAsking;
		assert.deepEqual(await effectiveSwitches("p1", tx), { ...project, answerQuestions: false }, "the project's, and the orchestrator never answers for the person");
		assert.deepEqual(await effectiveSwitches(T1, tx), { ...project, fileWork: false, answerQuestions: true });
		assert.deepEqual(await effectiveSwitches(T2, tx), { ...project, fileWork: false, merge: false, answerQuestions: true }, "UI's merge is on, the project's off: off");
		assert.deepEqual(await effectiveSwitches(T3, tx), { ...project, fileWork: false, answerQuestions: false });
	},
};

{
	await committed();
	await tree.always();
	await tree.off();
	await tree.always(commitOver(docs));
	await tree.off(commitOver(docs));
	step("with the preview off and teams in the document: no team is seen from a project, a conversation or an agent; the records still read");

	docs.get(Teams).preview = { on: true, at: 1 };
	await committed();
	await tree.always();
	await tree.on();
	await tree.always(commitOver(docs));
	await tree.on(commitOver(docs));
	step("with the preview on, every read of the tree of three levels, as committed and in a commit");

	// In a commit, what the commit changed; as committed, what was committed.
	const draft = new Map([...docs].map(([token, doc]) => [token, structuredClone(doc)]));
	const tx = commitOver(draft);
	await putMember(tx, "p1", "worker", T4);
	draft.get(Projects).projects.p1.settings.withoutAsking.fileWork = false;
	assert.equal(await teamOf(20, tx), T4);
	assert.equal(await teamOf(20), T2);
	assert.equal((await effectiveSwitches("p1", tx)).fileWork, false);
	assert.equal((await effectiveSwitches("p1")).fileWork, true);
	step("given a commit, a read answers from what that commit holds; without one, from what was committed");

	// A team under a removed one is no active team (#1462's second read): it makes nothing on, and holds no member.
	const underRemoved = new Map([...docs].map(([token, doc]) => [token, structuredClone(doc)]));
	underRemoved.get(Teams).projects.p1.teams[T1].removedAt = 70;
	assert.deepEqual([await teamOfAgent("ui", commitOver(underRemoved)), await teamOfAgent("pixel", commitOver(underRemoved)), await teamOfAgent("api", commitOver(underRemoved))], ["p1", "p1", T4], "UI and Pixel under removed Web: the top team's");
	underRemoved.get(Teams).projects.p1.teams[T4].removedAt = 71;
	assert.equal(await teamsOn("p1", commitOver(underRemoved)), false, "only teams under a removed one: teams are not on");
	step("a team under a removed one makes nothing on and holds no member");

	// Answering for the person (the owner's answer of 7 December 2026): the orchestrator's switch is its own alone, not one
	// of the switches above a lead; a lead's holds where its own and every lead's between it and the top are on.
	const answers = async (teamId: string, edit: (teams: TeamsDoc) => void) => {
		const changed = new Map([...docs].map(([token, doc]) => [token, structuredClone(doc)]));
		edit(changed.get(Teams));
		return (await effectiveSwitches(teamId, commitOver(changed))).answerQuestions;
	};
	assert.equal(docs.get(Teams).projects.p1.answerQuestions, undefined);
	assert.equal(await answers("p1", () => {}), false, "the orchestrator's, absent: off");
	assert.equal(await answers("p1", (teams) => (teams.projects.p1!.answerQuestions = true)), true, "the orchestrator's on: on");
	assert.equal(await answers(T2, () => {}), true, "a lead's on, with the orchestrator's off, holds");
	assert.equal(await answers(T2, (teams) => (teams.projects.p1!.answerQuestions = false)), true, "the orchestrator's off is not above it");
	assert.equal(await answers(T2, (teams) => (teams.projects.p1!.teams[T1]!.withoutAsking.answerQuestions = false)), false, "a lead's on, under a lead whose is off, does not hold");
	assert.equal(await answers(T1, (teams) => (teams.projects.p1!.teams[T2]!.withoutAsking.answerQuestions = false)), true, "a lead under it changes nothing above");
	assert.equal(await answers(T3, (teams) => (teams.projects.p1!.answerQuestions = true)), false, "a lead's own off: off");
	step("answerQuestions: the orchestrator's is its own alone; a lead's holds where its own and every lead's above it, up to the top, are on");
}

// ---- News for a team

await withWakeStore(async ({ commit, read, restart }) => {
	const ids = await commit(projectIn);
	const source = { kind: "personMessage" as const, eventKey: "person-message:17", projectId: newsProject, conversationId: ids.earlier, submissionId: 17 };
	const message = { kind: "message" as const, text: "Do not copy these words to team news.", ref: String(ids.earlier), at: 5, keep: true as const };
	const input = { ...message, source: { ...source, excerpt: "Nor these." } };
	const context = BACKGROUND_CONTEXT;
	const snapshot = () => read().snapshot(Teams, context);

	await assert.rejects(commit(async (tx) => {
		await teamIn(tx, ids);
		assert.equal((await addTeamNews(tx, newsTeam, input)).id, "t1", "a new team's own commit can queue news");
		assert.equal((await teamNewsIn(tx, newsTeam)).news.length, 1, "reads see the transaction's draft");
		throw new Error("roll back first write");
	}), { message: "roll back first write" });
	await commit(async (tx) => {
		assert.deepEqual(await teamNewsIn(tx, newsTeam), { news: [], overflow: 0 });
		await takeTeamNewsIn(tx, newsTeam, ["t1"]);
		await assert.rejects(addTeamNews(tx, newsTeam, input), { message: `Unknown team: ${newsTeam}` });
	});
	assert.equal(await snapshot(), undefined, "no news operation creates pi2.teams after a first-write rollback");

	const topRows = await commit(async (tx) => {
		const top = await addTeamNews(tx, newsProject, input);
		assert.deepEqual(top, { id: "w1", ...message });
		const repeat = await addTeamNews(tx, newsProject, input);
		assert.deepEqual(repeat, { id: "w2", ...message }, "the top ignores source even on replay");
		assert.deepEqual(await teamNewsIn(tx, newsProject), { news: [], overflow: 0 });
		await takeTeamNewsIn(tx, newsProject, [top.id]);
		return [top, repeat];
	});
	assert.equal(await snapshot(), undefined, "top news uses only pi2.projects");

	const { first, other, evicted } = await commit(async (tx) => {
		await teamIn(tx, ids);
		await putTeam(tx, otherTeamFixture(ids));
		const first = await addTeamNews(tx, newsTeam, input);
		assert.deepEqual(first, { id: "t1", ...message, text: "", source }, "only source ids are stored, with no outside words");
		const repeat = await addTeamNews(tx, newsTeam, { ...input, at: 9, source: { ...source, submissionId: 18 } });
		assert.deepEqual(repeat, first, "the first queued row wins and a duplicate allocates no id");
		repeat.source!.eventKey = "changed after return";
		const other = await addTeamNews(tx, otherNewsTeam, input);
		assert.deepEqual(other, { ...first, id: "t2" }, "another recipient can queue the same event");
		const legacy = { kind: "work" as const, text: "Legacy line.", ref: "1", at: 6 };
		const evicted = await addTeamNews(tx, newsTeam, legacy);
		assert.deepEqual(evicted, { id: "t3", ...legacy });
		for (let n = 0; n < 201; n++) await addTeamNews(tx, newsTeam, { ...legacy, ref: String(n), at: 100 - n });
		await Promise.all([201, 202].map((n) => addTeamNews(tx, newsTeam, { ...legacy, ref: String(n), at: 100 - n })));
		for (let n = 0; n < 200; n++) await addTeamNews(tx, newsTeam, { ...message, ref: String(n) });
		return { first, other, evicted };
	});
	const saved = await commit((tx) => teamNewsIn(tx, newsTeam));
	assert.equal(saved.overflow, 4);
	assert.equal(saved.news.filter((row) => row.keep === true).length, 201, "keep rows never count toward the 200");
	assert.equal(saved.news.filter((row) => row.keep !== true).length, 200);
	assert.deepEqual(saved.news[0], first, "the oldest keep survived all ordinary overflow");
	assert.equal(saved.news[1]!.ref, "3", "oldest ordinary insertion goes first, even with backdated times");
	assert.deepEqual(await commit((tx) => teamNewsIn(tx, otherNewsTeam)), { news: [other], overflow: 0 });
	const detached = await commit((tx) => teamNewsIn(tx, newsTeam));
	detached.news[0]!.source!.eventKey = "changed after commit";
	detached.news.pop();
	assert.deepEqual(await commit((tx) => teamNewsIn(tx, newsTeam)), saved, "detached rows, including their source, survive the draft and cannot change it");

	const before = (await snapshot())!;
	await assert.rejects(commit(async (tx) => {
		await Promise.all([
			takeTeamNewsIn(tx, newsTeam, [first.id]),
			addTeamNews(tx, newsTeam, { kind: "work", text: "Rolled back", ref: "9" }),
		]);
		throw new Error("roll back take and overflow");
	}), { message: "roll back take and overflow" });
	await restart();
	assert.deepEqual(await snapshot(), before, "rollback and reopen preserve rows, sequence and overflow");

	let writes = 0;
	const observer = read().observeCommits({ advance: ({ changes }) => { writes += changes.length; }, end() {} });
	try {
		await commit(async (tx) => {
			assert.deepEqual(await addTeamNews(tx, newsTeam, input), first, "a queued key still deduplicates after restart");
			await takeTeamNewsIn(tx, newsTeam, []);
			await takeTeamNewsIn(tx, newsTeam, [other.id, evicted.id]);
			await takeTeamNewsIn(tx, "t-nowhere", [first.id]);
			await takeTeamNewsIn(tx, newsProject, [topRows[0]!.id]);
			assert.deepEqual(await teamNewsIn(tx, "t-nowhere"), { news: [], overflow: 0 });
		});
		assert.equal(writes, 0, "reads, duplicate adds and no-op takes publish no writes");
	} finally {
		observer.detach();
	}

	const included = saved.news[1]!;
	const late = await commit(async (tx) => {
		const [late] = await Promise.all([
			addTeamNews(tx, newsTeam, message),
			takeTeamNewsIn(tx, newsTeam, [included.id, first.id, first.id, other.id, evicted.id, topRows[0]!.id]),
		]);
		assert.equal(late.id, `t${before.nextNews}`, "the rollback and duplicate did not advance the sequence");
		return late;
	});
	await restart();
	assert.deepEqual(await commit((tx) => teamNewsIn(tx, newsTeam)), { news: [...saved.news.slice(2), late], overflow: 4 }, "only represented ids are gone, not new arrivals or unrepresented overflow");
	assert.deepEqual(await commit((tx) => teamNewsIn(tx, otherNewsTeam)), { news: [other], overflow: 0 });
	const replay = await commit((tx) => addTeamNews(tx, newsTeam, input));
	assert.notEqual(replay.id, first.id, "preventing replay after take is the producer's durable duty");
	const top = await read().snapshot(Projects, context);
	assert.equal(JSON.stringify(top?.news[newsProject]), JSON.stringify(topRows), "top rows stay byte-for-byte unchanged");
	assert.equal(top?.nextNews, 3);
	step("team news in SQLite: detached exact take, queued dedup by recipient, rollback and restart, ordinary overflow, keep, unchanged top storage");

	const printed = await commit(async (tx) => {
		const { overflow } = await teamNewsIn(tx, newsTeam);
		const counts = (await tx.doc(Teams)).projects[newsProject]!.newsOverflow!;
		counts[otherNewsTeam] = overflow + 1;
		counts[newsProject] = overflow + 1; // Even a stray count under the top's id is not team overflow.
		return overflow;
	});
	const beforeAck = (await snapshot())!;
	await assert.rejects(commit(async (tx) => {
		const { news, overflow } = await teamNewsIn(tx, newsTeam);
		await takeTeamNewsIn(tx, newsTeam, [news[0]!.id]);
		await acknowledgeTeamNewsOverflowIn(tx, newsTeam, overflow);
		assert.deepEqual(await teamNewsIn(tx, newsTeam), { news: news.slice(1), overflow: 0 });
		throw new Error("roll back placement");
	}), { message: "roll back placement" });
	await restart();
	assert.deepEqual(await snapshot(), beforeAck, "a failed placement leaves both queued rows and overflow");

	const noOverflowWrites = async (run: Parameters<typeof commit>[0]) => {
		let writes = 0;
		const observer = read().observeCommits({ advance: ({ changes }) => { writes += changes.length; }, end() {} });
		try { await commit(run); }
		finally { observer.detach(); }
		assert.equal(writes, 0, "an unmatched acknowledgement publishes no writes");
	};
	await noOverflowWrites(async (tx) => {
		await acknowledgeTeamNewsOverflowIn(tx, newsTeam);
		await acknowledgeTeamNewsOverflowIn(tx, "t-nowhere", printed);
		await acknowledgeTeamNewsOverflowIn(tx, newsProject, printed + 1);
	});
	for (const [stored, supplied] of [[String(printed), printed], [0, 0], [-1, -1], [0.5, 0.5], [2 ** 53, 2 ** 53]] as const) {
		await commit(async (tx) => {
			(await tx.doc(Teams)).projects[newsProject]!.newsOverflow![newsTeam] = stored as number;
		});
		await noOverflowWrites((tx) => acknowledgeTeamNewsOverflowIn(tx, newsTeam, supplied));
		assert.equal((await snapshot())!.projects[newsProject]!.newsOverflow![newsTeam], stored);
	}
	await commit(async (tx) => {
		(await tx.doc(Teams)).projects[newsProject]!.newsOverflow![newsTeam] = printed;
	});

	const overlapOverflow = async (tx: Tx) => {
		// The earlier take freed one ordinary slot; fill it without creating overflow.
		await addTeamNews(tx, newsTeam, { kind: "work", text: "Fill the free slot.", ref: "10" });
		const { news, overflow } = await teamNewsIn(tx, newsTeam);
		assert.equal(overflow, printed);
		const adding = addTeamNews(tx, newsTeam, { kind: "work", text: "One more eviction.", ref: "11" });
		// Let the producer enter the Teams lookup first via the already acquired Projects draft,
		// then acknowledge while the producer is still pending in the very same transaction.
		await tx.doc(Projects);
		const [added] = await Promise.all([adding, acknowledgeTeamNewsOverflowIn(tx, newsTeam, overflow)]);
		const pending = await teamNewsIn(tx, newsTeam);
		assert.deepEqual(pending, { news: [...news.slice(1), added], overflow: printed + 1 }, "the stale acknowledgement leaves the new arrival and all overflow pending");
		return pending;
	};
	await assert.rejects(commit(async (tx) => {
		await overlapOverflow(tx);
		throw new Error("roll back overlapping overflow");
	}), { message: "roll back overlapping overflow" });
	await restart();
	assert.deepEqual(await snapshot(), beforeAck, "rolling back the overlap restores the exact queue and counts");

	const changed = await commit(overlapOverflow);
	await restart();
	const afterOverlap = structuredClone(beforeAck);
	const afterProject = afterOverlap.projects[newsProject]!;
	afterProject.news[newsTeam] = changed.news;
	afterProject.newsOverflow![newsTeam] = changed.overflow;
	assert.deepEqual(await snapshot(), { ...afterOverlap, nextNews: beforeAck.nextNews! + 2 }, "reopening preserves unprinted overflow and unrelated drafts");
	await noOverflowWrites((tx) => acknowledgeTeamNewsOverflowIn(tx, newsTeam, printed));
	assert.deepEqual(await commit((tx) => teamNewsIn(tx, newsTeam)), changed, "an old count cannot clear a newer one");

	const cleared = structuredClone((await snapshot())!);
	delete cleared.projects[newsProject]!.newsOverflow![newsTeam];
	const acknowledged = await commit(async (tx) => {
		const { overflow } = await teamNewsIn(tx, newsTeam);
		await acknowledgeTeamNewsOverflowIn(tx, newsTeam, overflow);
		return overflow;
	});
	assert.deepEqual(await snapshot(), cleared, "only the recipient's matching counter is removed, not either team's rows or other counters");
	const replayAck = () => noOverflowWrites((tx) => acknowledgeTeamNewsOverflowIn(tx, newsTeam, acknowledged));
	await replayAck();
	await restart();
	await replayAck();
	assert.deepEqual(await snapshot(), cleared, "the counter stays absent across restart");
	assert.deepEqual(await read().snapshot(Projects, context), top, "acknowledgement does not write top news");
	step("team news overflow in SQLite: exact acknowledgement only, with same-transaction overflow races, rollback, malformed counts, recipient isolation and replay after restart");
});
// The SQLite store has been closed; restore the stand-in feature's committed reads for the tests below.
await committed();

// ---- Legacy catch-up round trip below the top (15.11), with no delivery feature wired

{
	const home = mkdtempSync(join(process.env.PI2_SCRATCH || tmpdir(), "pi2-team-catchup-"));
	const context = BACKGROUND_CONTEXT;
	const Inputs = defineDoc<{ inputs: { input: string; catchUp: string }[] }>({
		kind: "test.teamCatchUpInputs", scope: "session", version: 1, initial: () => ({ inputs: [] }), checkpointWhen: () => true,
	});
	let db: Harness | undefined;
	const reopen = async () => {
		await db?.close(context);
		db = undefined;
		db = await Harness.open(await openNodeSqliteStorage(join(home, "session.sqlite")), { registry: createRegistry(), models: createModels() }, context);
	};
	const commit = <T>(run: (tx: Tx) => Promise<T>) => db!.commit(run, context);
	const readQueue = () => commit((tx) => teamNewsIn(tx, newsTeam));
	const readInputs = () => db!.snapshot(Inputs, context);
	try {
		await reopen();
		const { earlier } = await commit(async (tx) => {
			const ids = await projectIn(tx);
			await teamIn(tx, ids);
			return ids;
		});
		const { noRef, withRef, changes, unresolved, hidden } = await commit(async (tx) => {
			const message = { kind: "message", text: "Private message excerpt", ref: "9999", keep: true } as const;
			const noRef = await addTeamNews(tx, newsTeam, { ...message, at: 2 });
			const withRef = await addTeamNews(tx, newsTeam, { ...message, at: 1 });
			const change = { kind: "change", text: "Private setting prose", ref: "change:9999" } as const;
			// Retention drops these two older ordinary rows, not either keep.
			for (const at of [100, 101]) await addTeamNews(tx, newsTeam, { ...change, at });
			const changes = [];
			for (let at = 102; at <= 299; at++) changes.push(await addTeamNews(tx, newsTeam, { ...change, at }));
			const unresolved = await addTeamNews(tx, newsTeam, { ...change, at: 300, ref: "unresolved reference" });
			const hidden = await addTeamNews(tx, newsTeam, { ...change, at: 301, ref: "change:301", text: "Hidden setting prose" });
			return { noRef, withRef, changes, unresolved, hidden };
		});
		// Predetermined test proofs, not a resolver or a visibility check. Null is eligible with no id to show;
		// absent rows (including both newest ordinary rows) must not even reach formatting or remainder counting.
		const eligible = new Map<string, ResolvedLegacyTeamNewsId | null>([[noRef.id, null], [withRef.id, { kind: "message", number: earlier }]]);
		for (const [n, row] of changes.entries()) eligible.set(row.id, { kind: "change", number: n + 102 });
		const packIn = async (tx: Tx) => {
			const { news, overflow } = await teamNewsIn(tx, newsTeam);
			const lines = news.flatMap((row) => {
				const proof = eligible.get(row.id);
				if (proof === undefined) return [];
				const line = formatLegacyTeamNews(row, proof ?? undefined);
				assert.ok(line, "every chosen legacy row formats");
				return [line];
			});
			// The fixture authorizes this recipient's stored overflow; it does not establish real authorization.
			const packed = packTeamCatchUp(newsTeam, lines, { overflow });
			return { packed, printedOverflow: packed.overflowRepresented ? overflow : undefined };
		};
		// Stand in for placement with a test document, not a lead transcript or a production call site.
		const place = async (tx: Tx, input: string) => {
			const { packed, printedOverflow } = await packIn(tx);
			(await tx.doc(Inputs)).inputs.push({ input, catchUp: packed.text });
			await takeTeamNewsIn(tx, newsTeam, packed.givenIds);
			await acknowledgeTeamNewsOverflowIn(tx, newsTeam, printedOverflow);
			return { packed, remaining: await teamNewsIn(tx, newsTeam) };
		};

		const heading = `[pi² — what changed in team ${newsTeam} since your last input]`;
		const changeLines = Array.from({ length: 198 }, (_, n) => `- A setting changed (change:${299 - n}).`);
		// At 4,000 characters, both keeps and the newest 110 eligible ordinary rows fit with both footers.
		const first = {
			text: [heading, `- A message was placed (${earlier}).`, "- A message was placed.", ...changeLines.slice(0, 110),
				"(and 2 older changes not listed)", "…and 88 more, given at your next turn; reports and work list them now."].join("\n"),
			givenIds: [withRef.id, noRef.id, ...changes.slice(88).toReversed().map((row) => row.id)],
			overflowRepresented: true,
		};
		const second = {
			text: [heading, ...changeLines.slice(110)].join("\n"),
			givenIds: changes.slice(0, 88).toReversed().map((row) => row.id),
			overflowRepresented: false,
		};
		const before = { news: [noRef, withRef, ...changes, unresolved, hidden], overflow: 2 };
		const afterFirst = { news: [...changes.slice(0, 88), unresolved, hidden], overflow: 0 };
		const afterSecond = { news: [unresolved, hidden], overflow: 0 };
		const preview = await commit(packIn);
		assert.ok(preview.packed.text.length <= 4_000);
		assert.deepEqual(preview, { packed: first, printedOverflow: 2 }, "only fixture-eligible lines and ids, no stored prose or refs");
		assert.deepEqual(await readQueue(), before, "preview consumes neither rows nor printed overflow");
		assert.equal(await readInputs(), undefined);

		const rollback = new Error("roll back fixture input");
		await assert.rejects(commit(async (tx) => {
			assert.deepEqual(await place(tx, "first input"), { packed: first, remaining: afterFirst });
			throw rollback;
		}), (error) => error === rollback);
		await reopen();
		assert.deepEqual(await readQueue(), before, "rollback preserves the exact queue and overflow across reopen");
		assert.equal(await readInputs(), undefined, "the rolled-back input did not survive either");

		assert.deepEqual(await commit((tx) => place(tx, "first input")), { packed: first, remaining: afterFirst });
		await reopen();
		const firstInput = { input: "first input", catchUp: first.text };
		assert.deepEqual(await readInputs(), { inputs: [firstInput] });
		assert.deepEqual(await readQueue(), afterFirst, "only represented rows and printed overflow were taken; omitted rows are still queued");
		assert.deepEqual(await commit((tx) => place(tx, "next input")), { packed: second, remaining: afterSecond }, "no repeated ids, lines or overflow on the next input");
		await reopen();
		assert.deepEqual(await readInputs(), { inputs: [firstInput, { input: "next input", catchUp: second.text }] });
		assert.deepEqual(await readQueue(), afterSecond, "unresolved and hidden rows were never taken");
		assert.deepEqual(await commit(packIn), { packed: { text: "", givenIds: [], overflowRepresented: false }, printedOverflow: undefined });
		step("legacy team catch-up in SQLite: fixture-eligible lines only, preview leaves the queue intact, and placement round-trips without repeats");
	} finally {
		try { await db?.close(context); }
		finally { rmSync(home, { recursive: true, force: true }); }
	}
}

// ---- The event and teams.list

{
	docs.get(Teams).preview = { on: false, at: 1 };
	let feature = await committed();
	assert.deepEqual(feature.greeting!(), [{ event: "teams", preview: false, projects: {} }], "with the preview off, nothing of any team");
	assert.deepEqual(await feature.handlers!["teams.list"]!({}), { preview: false, projects: {} });

	docs.get(Teams).preview = { on: true, at: 1 };
	feature = await committed();
	const [event] = feature.greeting!() as any[];
	assert.deepEqual(Object.keys(event.projects), ["p1"], "only projects with a team record");
	const row = event.projects.p1;
	assert.equal(row.depth, 3);
	assert.equal(row.answerQuestions, false, "the orchestrator's switch, absent: off");
	assert.deepEqual(row.members, { web: T1, ui: T2, pixel: T3, api: T4, worker: T2 });
	assert.deepEqual(
		row.teams.map((one: any) => one.id),
		[T1, T2, T3, T4],
		"in tree order, the removed team left out",
	);
	const stored = docs.get(Teams).projects.p1.teams;
	const { outsideTextIn: _, ...web } = stored[T1];
	const project = defaultProjectSettings("new").withoutAsking;
	assert.deepEqual(row.teams[0], { ...web, level: 1, listNow: `pi2:${T1}`, folderNow: "/work/shop-web", effective: { ...project, fileWork: false, answerQuestions: true }, watcher: null }, "the record without outsideTextIn, and what is worked out now");
	assert.deepEqual(
		row.teams.map((one: any) => [one.level, one.listNow, one.folderNow, one.watcher]),
		[
			[1, `pi2:${T1}`, "/work/shop-web", null],
			[2, `pi2:${T1}`, "/work/shop-web", null],
			[3, "gh:acme/pixel", "/work/shop-web", null],
			[1, "pi2:p1", "/work/shop", null],
		],
	);
	for (const part of ["handoffs", "reports", "wakeups", "proposals", "answered"]) assert.equal(part in row, false, `${part} absent until its piece`);
	docs.get(Teams).projects.p1.answerQuestions = true;
	feature = await committed();
	const turned = ((await feature.handlers!["teams.list"]!({})) as any).projects.p1;
	assert.equal(turned.answerQuestions, true, "the orchestrator's switch on");
	assert.equal(turned.teams[1].effective.answerQuestions, true);
	delete docs.get(Teams).projects.p1.answerQuestions;
	feature = await committed();
	const { event: __, ...content } = event;
	assert.deepEqual(await feature.handlers!["teams.list"]!({}), content, "teams.list answers the event's content");

	// A later piece's parts, wired by a test part: each project's row gains them, and the event goes again when told.
	broadcasts.length = 0;
	let handoffs: unknown[] = [{ id: "h1" }];
	partValues.set("handoffs", (projectId) => (projectId === "p1" ? handoffs : undefined));
	const again = announcePart.get("handoffs")!;
	rowValues.set("watcher", async (one) => (one.id === T3 ? { why: ["it has the tool server Mail"] } : null));
	const watcherAgain = announceRow.get("watcher")!;
	again();
	const sent = await waitFor(() => broadcasts.at(-1));
	assert.deepEqual(sent.projects.p1.handoffs, [{ id: "h1" }]);
	assert.deepEqual(sent.projects.p1.teams[2].watcher, { why: ["it has the tool server Mail"] });
	assert.equal(sent.projects.p1.teams[0].watcher, null);
	assert.deepEqual(Object.keys(sent.projects.p1), ["depth", "answerQuestions", "teams", "members", "handoffs"]);
	watcherAgain();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(broadcasts.length, 1, "nothing changed: the event is not sent again");
	handoffs = [];
	again();
	assert.deepEqual((await waitFor(() => (broadcasts.length === 2 ? broadcasts[1] : undefined))).projects.p1.handoffs, []);
	assert.deepEqual(((await feature.handlers!["teams.list"]!({})) as any).projects.p1.handoffs, []);
	step("the teams event: nothing with the preview off; with it on, the tree's rows worked out, and the parts later pieces wire in");
}

/** Waits for what `check` answers, a few turns of the event loop at most. */
async function waitFor<T>(check: () => T | undefined): Promise<T> {
	for (let turn = 0; turn < 200; turn++) {
		const value = check();
		if (value !== undefined) return value;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error("Timed out");
}

// ---- teams.setPreview

{
	const feature = await committed();
	const setPreview = feature.handlers!["teams.setPreview"]!;
	for (const params of [{}, { on: "yes" }, { on: 1 }, { on: null }]) await assert.rejects(setPreview(params), { message: "on must be true or false" });
	// Exactly { on: boolean } and exactly {} (#1462's read): anything more is refused in fixed words, with nothing written.
	const beforeShapes = JSON.stringify(docs.get(Teams));
	for (const params of [{ on: false, extra: 1 }, { on: true, projectId: "p1" }, { extra: true }]) await assert.rejects(setPreview(params), { message: SET_PREVIEW_TAKES_ON });
	for (const params of [{ projectId: "p1" }, { on: true }]) await assert.rejects(feature.handlers!["teams.list"]!(params), { message: TEAMS_LIST_TAKES_NOTHING });
	assert.equal(JSON.stringify(docs.get(Teams)), beforeShapes, "nothing written");
	const at = docs.get(Teams).preview.at;
	assert.deepEqual(await setPreview({ on: true }), {});
	assert.equal(docs.get(Teams).preview.at, at, "on again changes nothing");
	await assert.rejects(setPreview({ on: false }), { message: PREVIEW_STAYS_ON });
	assert.equal(docs.get(Teams).preview.on, true);
	// With no team not removed, off is taken, and on again.
	for (const id of [T1, T2, T3, T4]) docs.get(Teams).projects.p1.teams[id].removedAt = 50;
	broadcasts.length = 0;
	assert.deepEqual(await setPreview({ on: false }), {});
	assert.equal(docs.get(Teams).preview.on, false);
	assert.ok(docs.get(Teams).preview.at > at);
	assert.deepEqual(await waitFor(() => broadcasts.at(-1)), { event: "teams", preview: false, projects: {} });
	let invalidated = false;
	const successful = wirePreviewWrite({ commit: async (edit) => edit(commitOver(docs)),
		in: async (tx, on) => { assert.equal(on, true); assert.equal((await storedProjectTeamsIn(tx, "p1")).preview, false); invalidated = true; } });
	try { assert.deepEqual(await setPreview({ on: true }), {}); }
	finally { successful(); }
	assert.equal(invalidated, true, "the preview change invalidates in the write, before the new value");
	assert.equal(docs.get(Teams).preview.on, true);
	assert.deepEqual((await waitFor(() => (broadcasts.length === 2 ? broadcasts[1] : undefined))).projects.p1.teams, [], "a project whose teams were all removed keeps its entry, with none listed");
	const threw = wirePreviewWrite({ commit: async (edit) => edit(commitOver(docs)), in: async () => { throw new Error("test invalidation"); } });
	try {
		await setPreview({ on: false });
		assert.equal(docs.get(Teams).preview.on, false, "an invalidation failure cannot block turning off");
		await assert.rejects(setPreview({ on: true }), /test invalidation/);
		assert.equal(docs.get(Teams).preview.on, false, "an invalidation failure cannot turn on");
	} finally { threw(); }
	await setPreview({ on: true });
	for (const id of [T1, T2, T3, T4]) delete docs.get(Teams).projects.p1.teams[id].removedAt;
	// Off is refused only for a lead the event shows: one under a removed team, or of a deleted project, is not counted,
	// so the refusal tells a phone nothing of what it is not sent; and it stays as stored, as inactive as before.
	const hiddenOnly = () => {
		for (const id of [T1, T3, T4]) docs.get(Teams).projects.p1.teams[id].removedAt = 51;
		const inDeleted = uuid();
		docs.get(Teams).projects.p3 = { teams: { [inDeleted]: team(inDeleted, "x", "p3", 1, { projectId: "p3" }) }, members: {}, news: {} };
	};
	hiddenOnly();
	assert.deepEqual(await setPreview({ on: false }), {}, "only hidden leads: off taken");
	const keptHidden = docs.get(Teams).projects;
	assert.equal(keptHidden.p1.teams[T2].removedAt, undefined, "the team under a removed one kept as stored");
	assert.equal(Object.keys(keptHidden.p3.teams).length, 1, "and the deleted project's");
	assert.deepEqual(await setPreview({ on: true }), {});
	const listedAgain = ((await feature.handlers!["teams.list"]!({})) as any).projects;
	assert.deepEqual([Object.keys(listedAgain), listedAgain.p1.teams], [["p1"], []], "neither shown again with it on");
	delete docs.get(Teams).projects.p1.teams[T1].removedAt;
	await assert.rejects(setPreview({ on: false }), { message: PREVIEW_STAYS_ON }, "with one lead shown, refused");
	// A damaged entry of another project does not let the preview go off while this sound lead is live (#1462's second
	// read): each project, and each team, is judged on its own.
	const damagedTeam = uuid();
	docs.get(Teams).projects.p2 = { teams: { [damagedTeam]: team(damagedTeam, "stranger", "p2", 1, { projectId: "p2", withoutAsking: undefined as never }) }, members: { stranger: damagedTeam }, news: {} };
	await assert.rejects(setPreview({ on: false }), { message: PREVIEW_STAYS_ON }, "a sound lead beside a damaged entry: refused");
	// Nor does a project stored before it whose team map cannot be read at all (#1462's third read): the lookups made in the
	// sound project's walk never stop at an earlier entry.
	const withSound = docs.get(Teams).projects;
	docs.get(Teams).projects = { p2: { teams: null, members: {}, news: {} }, ...Object.fromEntries(Object.entries(withSound).filter(([id]) => id !== "p2")) };
	assert.deepEqual(Object.keys(docs.get(Teams).projects)[0], "p2", "the unreadable entry first");
	await assert.rejects(setPreview({ on: false }), { message: PREVIEW_STAYS_ON }, "an unreadable team map stored before the sound project: refused");
	docs.get(Teams).projects = withSound;
	docs.get(Teams).projects.p1.teams[T1].removedAt = 52;
	assert.deepEqual(await setPreview({ on: false }), {}, "only the damaged one and hidden ones left: off taken, the way out");
	assert.deepEqual(await setPreview({ on: true }).catch((error: Error) => error.message), PREVIEW_UNREADABLE, "and on refused while it cannot be read");
	docs.get(Teams).preview.on = true;
	delete docs.get(Teams).projects.p2;
	delete docs.get(Teams).projects.p1.teams[T1].removedAt;
	for (const id of [T3, T4]) delete docs.get(Teams).projects.p1.teams[id].removedAt;
	delete docs.get(Teams).projects.p3;
	step("teams.setPreview: on must be true or false, exactly { on } and teams.list exactly {}; the same value changes nothing; off refused only while a lead the event shows is there");

	// With no team record there is nothing to read, and the commit does not open pi2.projects: a document read in a commit
	// is stored by it, so where there is none it would make one. Here there is none, and the stand-in's commit refuses to
	// make any document but pi2.teams.
	const kept = docs;
	docs = new Map([...kept].filter(([token]) => token !== Projects && token !== Teams));
	try {
		const bare = await committed();
		assert.deepEqual(await bare.handlers!["teams.setPreview"]!({ on: true }), {});
		assert.deepEqual(await bare.handlers!["teams.setPreview"]!({ on: false }), {});
		assert.equal(docs.has(Projects), false, "no pi2.projects made");
		assert.deepEqual(docs.get(Teams), { projects: {}, preview: { on: false, at: docs.get(Teams).preview.at } });
	} finally {
		docs = kept;
	}
	step("teams.setPreview with no team record opens no pi2.projects, so stores none where there is none");
}

const copyOf = (from: Map<unknown, any>) => new Map([...from].map(([token, doc]) => [token, structuredClone(doc)]));

// ---- Teams commit observation: no Session entry in advance, and no older read winning a race

{
	const documents = copyOf(docs);
	const web = documents.get(Teams).projects.p1.teams[T1];
	delete web.folder;
	const p1 = documents.get(Projects).projects.p1;
	const events: TeamsEvent[] = [];
	const snapshots: unknown[] = [];
	let observer: CommitObserver | undefined, inAdvance = false;
	let gate: { token: unknown; taken: boolean; wait: Promise<void>; release(): void } | undefined;
	const hold = (token: typeof Teams | typeof Projects) => {
		assert.equal(gate, undefined);
		let release!: () => void;
		const wait = new Promise<void>((resolve) => { release = resolve; });
		return gate = { token, taken: false, wait, release };
	};
	const harness = {
		snapshot: async (token: unknown) => {
			assert.equal(inAdvance, false, "advance must not snapshot");
			snapshots.push(token);
			const value = structuredClone(documents.get(token));
			if (gate !== undefined && gate.token === token) {
				const held = gate;
				gate = undefined;
				held.taken = true;
				await held.wait;
			}
			return value;
		},
		observeCommits: (next: CommitObserver) => {
			assert.equal(observer, undefined);
			observer = next;
			return { detach() { assert.equal(observer, next); observer = undefined; } };
		},
	};
	const standIn = { ...engine, harness: () => {
		assert.equal(inAdvance, false, "advance must not even get the harness");
		return harness;
	}, broadcast: (event: TeamsEvent) => events.push(event), log: (...args: unknown[]) => assert.fail(args.join(" ")) } as unknown as Engine;
	const publish = (token: typeof Teams | typeof Projects, type: "document" | "document.copy" = "document") => {
		assert.ok(observer, "the observer is attached before a snapshot can go stale");
		// Only the change kind and document kind matter to this observer.
		const publication = { changes: [{ type, record: { kind: token.definition.kind } }] } as unknown as CommitPublication;
		const count = snapshots.length;
		inAdvance = true;
		try { observer.advance(publication, BACKGROUND_CONTEXT); } finally { inAdvance = false; }
		assert.equal(snapshots.length, count, "the refresh is still queued when advance returns");
	};
	const row = () => events.at(-1)?.projects.p1?.teams[0];
	const feature = teams(host, standIn);
	const first = hold(Teams);
	let started = false;
	const starting = feature.start!().then(() => { started = true; });
	await setImmediate();
	assert.ok(first.taken);
	web.updatedAt = 21;
	const second = hold(Teams);
	publish(Teams);
	await setImmediate();
	assert.ok(second.taken);
	p1.folder = "/during-start";
	const third = hold(Projects);
	publish(Projects, "document.copy");
	await setImmediate();
	assert.ok(third.taken);
	first.release();
	second.release();
	await setImmediate();
	assert.equal(started, false, "start waits for the newer event rather than greeting with the default");
	assert.equal(events.length, 0, "superseded snapshots send nothing");
	third.release();
	await starting;
	assert.deepEqual([row()?.updatedAt, row()?.folderNow], [21, "/during-start"], "the projects-only refresh carries the pending Teams reload");
	assert.deepEqual(feature.greeting!(), events);

	p1.folder = "/after-start";
	const count = snapshots.length;
	publish(Projects);
	await setImmediate();
	assert.deepEqual(snapshots.slice(count), [Projects], "a projects-only commit ordinarily reads only Projects");
	assert.equal(row()?.folderNow, "/after-start");
	const oldProjects = hold(Projects);
	p1.folder = "/superseded";
	publish(Projects);
	announcePart.get("handoffs")!(true);
	await setImmediate();
	assert.ok(oldProjects.taken);
	p1.folder = "/after-start";
	publish(Projects);
	await setImmediate();
	assert.deepEqual(events, [events[0], events[1], events[1]], "a superseded force still sends once despite identical contents");
	oldProjects.release();
	await setImmediate();
	assert.equal(events.length, 3, "the superseded project snapshot cannot publish over the newer event");
	assert.deepEqual(feature.greeting!(), [events[2]]);
	publish(Teams, "document.copy");
	await setImmediate();
	assert.equal(events.length, 3, "unchanged copies do not send again");

	web.updatedAt = 22;
	const onEnd = hold(Teams);
	publish(Teams);
	await setImmediate();
	assert.ok(onEnd.taken);
	publish(Projects);
	const beforeEnd = snapshots.length;
	observer!.end({ kind: "failed", error: new Error("session closed") });
	observer = undefined;
	onEnd.release();
	await setImmediate();
	assert.equal(snapshots.length, beforeEnd, "end before the microtask prevents any queued read");
	assert.equal(events.length, 3);
	assert.equal(teamForLogLine(T1)?.updatedAt, 21, "end also discards an in-flight Teams snapshot");

	const retiring = teams(host, standIn);
	await retiring.start!();
	web.updatedAt = 23;
	const onReplace = hold(Teams);
	publish(Teams);
	await setImmediate();
	assert.ok(onReplace.taken);
	web.updatedAt = 24;
	const replacement = teams(host, standIn);
	await replacement.start!();
	const beforeRelease = events.length;
	onReplace.release();
	await setImmediate();
	assert.equal(events.length, beforeRelease, "the old feature cannot broadcast after replacement");
	assert.equal(teamForLogLine(T1)?.updatedAt, 24, "nor overwrite the replacement's cache");
	await replacement.stopping!();
	assert.equal(observer, undefined);
	step("teams observes before its first snapshot, defers both read paths, keeps the latest event and drops work on end or replacement");
}

// ---- What a paired device may see (#1462, 15.13): one lookup, as committed and in a commit

{
	assert.equal(docs.get(Teams).preview.on, true);
	await committed();
	assert.equal(deviceSees({ team: "p1" }), true, "a project's top team");
	assert.equal(deviceSees({ team: "p3" }), false, "a deleted project's");
	assert.equal(deviceSees({ team: "p9" }), false, "one that does not exist");
	for (const id of [T1, T2, T3, T4]) assert.equal(deviceSees({ team: id }), true);
	assert.equal(deviceSees({ team: GONE }), false, "a removed team");
	assert.equal(deviceSees({ team: "t-nowhere" }), false);
	for (const odd of [null, 5, {}, { team: 5 }, { list: null }, { wakeup: [] }, { other: "p1" }]) assert.equal(deviceSees(odd as never), false, JSON.stringify(odd));
	for (const [list, seen] of [
		["pi2:p1", true],
		[`pi2:${T1}`, true],
		["gh:acme/pixel", true],
		["gh:ACME/Pixel", true],
		["gh:acme/other", true],
		[`pi2:${GONE}`, false],
		["pi2:p3", false],
		["gh:acme/none", false],
		["elsewhere", false],
	] as const) assert.equal(deviceSees({ list }), seen, list);
	// A wake-up's team is piece 10's to say: unresolved, so unseen, until it is wired; as committed, only an answer given at once.
	assert.equal(deviceSees({ wakeup: "u1" }), false);
	wireWakeupTeam((id, tx) => (id === "u1" ? T2 : id === "u2" ? GONE : id === "u3" ? (tx === undefined ? Promise.resolve(T1) : T1) : undefined));
	assert.deepEqual(["u1", "u2", "u3", "u9"].map((wakeup) => deviceSees({ wakeup })), [true, false, false, false]);
	assert.equal(await deviceSeesIn(commitOver(docs), { wakeup: "u3" }), true, "in a commit, its answer is waited for");

	// In a commit, what the commit holds: a team removed there, and the teams under it, are not seen there.
	const draft = copyOf(docs);
	draft.get(Teams).projects.p1.teams[T2].removedAt = 60;
	const tx = commitOver(draft);
	assert.equal(await deviceSeesIn(tx, { team: T2 }), false);
	assert.equal(await deviceSeesIn(tx, { team: T3 }), false, "a team under a removed one");
	assert.equal(await deviceSeesIn(tx, { list: "gh:acme/pixel" }), false, "its list");
	assert.equal(await deviceSeesIn(tx, { wakeup: "u1" }), false, "its wake-up");
	assert.equal(await deviceSeesIn(tx, { team: T1 }), true);
	assert.equal(deviceSees({ team: T3 }), true, "as committed, still seen");
	draft.get(Projects).projects.p1.deletedAt = 61;
	assert.equal(await deviceSeesIn(tx, { team: T1 }), false, "a team of a project deleted in the commit");
	assert.equal(await deviceSeesIn(tx, { list: "pi2:p1" }), false);
	// A tree that cannot be read is no team: a loop, a missing link, a record that is not one. Nothing throws.
	const looped = copyOf(docs);
	looped.get(Teams).projects.p1.teams[T1].above = T3;
	assert.equal(await deviceSeesIn(commitOver(looped), { team: T2 }), false, "a loop");
	const broken = copyOf(docs);
	broken.get(Teams).projects.p1.teams[T2] = null;
	assert.equal(await deviceSeesIn(commitOver(broken), { team: T3 }), false, "a missing link");
	assert.equal(await deviceSeesIn(commitOver(broken), { team: T1 }), true, "a team whose own way up can be read");
	// The way up is walked by the keys records are kept under (#1462's read): a removed team's key holding a live record
	// with another id is not a live team, nor is a team under it.
	const mismatched = copyOf(docs);
	const under = uuid();
	mismatched.get(Teams).projects.p1.teams[GONE] = { ...mismatched.get(Teams).projects.p1.teams[T1] };
	mismatched.get(Teams).projects.p1.teams[under] = team(under, "deep", GONE, 30);
	assert.equal(await deviceSeesIn(commitOver(mismatched), { team: GONE }), false, "a record whose id is not its key");
	assert.equal(await deviceSeesIn(commitOver(mismatched), { team: under }), false, "nor a team under it");
	assert.equal(await deviceSeesIn(commitOver(mismatched), { list: `pi2:${under}` }), false, "nor its list");

	// The preview off: no team under the top, a project's own still.
	docs.get(Teams).preview.on = false;
	await committed();
	assert.deepEqual(
		[{ team: T1 }, { team: "p1" }, { list: "pi2:p1" }, { list: "gh:acme/other" }, { list: `pi2:${T1}` }, { list: "gh:acme/pixel" }, { wakeup: "u1" }].map((target) => deviceSees(target as never)),
		[false, true, true, true, false, false, false],
	);
	docs.get(Teams).preview.on = true;
	await committed();
	step("deviceSees: a project's top team and lists while it is not deleted; a team, its list and its wake-ups only with the preview on and nothing above removed; what cannot be resolved, never; deviceSeesIn the same from what a commit holds");
}

// ---- The projection a device is sent the teams event and teams.list's answer through (#1462, 15.4, 15.13)

{
	// A property the stored record holds that no field of the row names, a member of a removed team, and a deleted project's
	// team record (written as no request would, as the stand-in's documents allow).
	docs.get(Teams).projects.p1.teams[T1].secretly = "a stored property no projection names";
	docs.get(Teams).projects.p1.members.gone = GONE;
	const inDeleted = uuid();
	docs.get(Teams).projects.p3 = { teams: { [inDeleted]: team(inDeleted, "x", "p3", 1, { projectId: "p3" }) }, members: { x: inDeleted }, news: {} };
	let reports: unknown[] = [{ from: T1, to: "person", text: "seen" }, { from: GONE, to: "person", text: "hidden" }];
	partValues.set("reports", () => reports);
	partProjections.set("reports", (value, sees) => (value as any[]).filter((one) => sees({ team: one.from })).map((one) => ({ from: one.from, text: one.text })));
	const feature = await committed();
	const [event] = feature.greeting!() as any[];
	assert.deepEqual(Object.keys(event.projects), ["p1"], "the Mac's event too leaves a deleted project's teams out");
	assert.equal(event.projects.p1.teams[0].secretly, "a stored property no projection names", "the Mac's app is sent the record (2a)");
	assert.equal(event.projects.p1.members.gone, GONE);
	assert.deepEqual(event.projects.p1.handoffs, [], "a part wired with no projection, on the Mac");
	assert.equal(event.projects.p1.reports.length, 2);

	const shown = teamsForDevice(event) as any;
	assert.deepEqual(Object.keys(shown), ["preview", "projects"]);
	assert.equal(shown.preview, true);
	assert.deepEqual(Object.keys(shown.projects), ["p1"]);
	const row = shown.projects.p1;
	assert.ok(!JSON.stringify(shown).includes("secretly") && !JSON.stringify(shown).includes("outsideTextIn"), "no stored property the projection does not name");
	assert.deepEqual(Object.keys(row), ["depth", "answerQuestions", "teams", "members", "reports"], "handoffs, wired with no projection, left out");
	assert.deepEqual(row.members, { web: T1, ui: T2, pixel: T3, api: T4, worker: T2 }, "a member of a removed team left out");
	assert.deepEqual(row.reports, [{ from: T1, text: "seen" }], "a part through its own projection, its references filtered");
	const tx = commitOver(docs);
	const device = await teamsEventIn(tx, "device");
	assert.equal(JSON.stringify(device), JSON.stringify({ event: "teams", ...shown }), "existing parts write the same device bytes");
	const remove = wireTeamsPartIn("adoptions", (inTx, viewer, projectId, target) => {
		assert.equal(inTx, tx);
		assert.equal(projectId, "p1");
		return viewer === "mac" ? "Mac only" : viewer === "device" ? target.teams.map(({ id }) => id) : undefined;
	});
	try {
		assert.equal((await teamsEventIn(tx, "mac")).projects.p1?.adoptions, "Mac only");
		assert.equal((await teamsEventIn(tx, "socket")).projects.p1?.adoptions, undefined);
		assert.deepEqual((await teamsEventIn(tx, "device")).projects.p1?.adoptions, [T1, T2, T3, T4]);
		assert.equal((await feature.handlers!["teams.list"]!({}) as any).projects.p1.adoptions, undefined, "the common path never gets private values");
		const connection = {};
		const stopRead = wireTeamsReadFor((client) => teamsEventIn(tx, client === connection ? "mac" : "socket"));
		try {
			assert.equal((await feature.handlers!["teams.list"]!({}, connection) as any).projects.p1.adoptions, "Mac only");
			assert.equal((await feature.handlers!["teams.list"]!({}) as any).projects.p1.adoptions, undefined);
			assert.equal((feature.greeting!()[0] as any).projects.p1.adoptions, undefined, "the common greeting never carries the private part");
		} finally { stopRead(); }
	} finally { remove(); }
	wireTeamsPart("adoptions", (id) => partValues.get("adoptions")?.(id));
	assert.deepEqual(
		row.teams.map((one: any) => one.id),
		[T1, T2, T3, T4],
	);
	const { secretly: _, ...web } = event.projects.p1.teams[0];
	assert.deepEqual(row.teams[0], web, "every field of the row the contract names, as the Mac's");
	assert.deepEqual(row.teams[2].watcher, { why: ["it has the tool server Mail"] }, "a watcher's reasons, piece 11's words, rebuilt");
	const oddWatcher = structuredClone(event);
	oddWatcher.projects.p1.teams[2].watcher = { why: ["words", 5, { server: "x" }], server: "stdio --token" };
	assert.deepEqual((teamsForDevice(oddWatcher) as any).projects.p1.teams[2].watcher, { why: ["words"] }, "only its words, no other field");
	// A row that cannot be read, or names what the device does not see, is left out; the rest is sent.
	const damaged = structuredClone(event);
	delete damaged.projects.p1.teams[1].withoutAsking;
	damaged.projects.p1.teams[3].projectId = "p2";
	damaged.projects.p1.teams.push({ ...damaged.projects.p1.teams[0], id: GONE });
	damaged.projects.p1.teams[0].listNow = "pi2:t-nowhere";
	damaged.projects.p2 = { depth: 3, answerQuestions: false, teams: [], members: {} };
	damaged.projects.p3 = event.projects.p1;
	const rows = (teamsForDevice(damaged) as any).projects;
	assert.deepEqual(Object.keys(rows), ["p1", "p2"], "a deleted project's row left out");
	assert.deepEqual(
		rows.p1.teams.map((one: any) => one.id),
		[T3],
		"a row with no switches, one of another project, a removed team and one whose list does not resolve left out whole",
	);
	assert.deepEqual(rows.p1.members, { pixel: T3 }, "members only of the teams sent");
	for (const odd of [null, "teams", [], { preview: true, projects: null }, { preview: "yes", projects: event.projects }]) {
		assert.deepEqual(teamsForDevice(odd), { preview: (odd as any)?.preview === true, projects: {} }, JSON.stringify(odd));
	}
	assert.deepEqual(teamsForDevice({ event: "teams", preview: false, projects: event.projects }), { preview: false, projects: {} }, "with the preview off, nothing");
	// The preview as stored now, not the payload's bit: an event made before the preview went off shows nothing.
	docs.get(Teams).preview.on = false;
	await committed();
	assert.deepEqual(teamsForDevice(event), { preview: false, projects: {} }, "a stale payload whose preview bit is on");
	docs.get(Teams).preview.on = true;
	await committed();
	// Rows come from the records as kept under their keys (#1462's second read), in what is emitted: a record kept under
	// another key whose inner id is a visible team's is left out whole, in the greeting, teams.list and a device's copy.
	const intruder = uuid();
	docs.get(Teams).projects.p1.teams[intruder] = { ...structuredClone(docs.get(Teams).projects.p1.teams[T1]), lead: "deep", folder: "/elsewhere" };
	const keyed = await committed();
	const listedKeyed = (await keyed.handlers!["teams.list"]!({})) as any;
	for (const [what, rows] of [
		["the greeting", (keyed.greeting!() as any[])[0].projects.p1.teams],
		["teams.list", listedKeyed.projects.p1.teams],
		["a device's", (teamsForDevice(listedKeyed) as any).projects.p1.teams],
	] as const) {
		assert.deepEqual(
			rows.map((one: any) => one.id),
			[T1, T2, T3, T4],
			what,
		);
		assert.ok(rows[0].lead === "web" && !rows.some((one: any) => one.lead === "deep" || one.folder === "/elsewhere"), `${what}: nothing of the intruder`);
	}
	delete docs.get(Teams).projects.p1.teams[intruder];
	// A row whose effective list does not resolve to what the device sees is left out whole: here Pixel's repository is
	// claimed first by a team of another project that is under a removed one.
	const removedParent = uuid();
	const claimant = uuid();
	const projectsBefore = docs.get(Teams).projects;
	docs.get(Teams).projects = {
		p2: {
			teams: {
				[removedParent]: team(removedParent, "stranger", "p2", 1, { projectId: "p2", removedAt: 2 }),
				[claimant]: team(claimant, "orch2", removedParent, 3, { projectId: "p2", list: { owner: "acme", name: "pixel" } }),
			},
			members: {},
			news: {},
		},
		...projectsBefore,
	};
	const unresolved = await committed();
	const greetedRows = (unresolved.greeting!() as any[])[0].projects.p1.teams;
	assert.equal(greetedRows[2].listNow, "gh:acme/pixel", "the Mac's row as worked out");
	for (const content of [(unresolved.greeting!() as any[])[0], await unresolved.handlers!["teams.list"]!({})]) {
		assert.deepEqual(
			(teamsForDevice(content) as any).projects.p1.teams.map((one: any) => one.id),
			[T1, T2, T4],
			"a device's: Pixel's row left out whole",
		);
	}
	docs.get(Teams).projects = projectsBefore;
	await committed();
	// Every list a row names is looked up: one the device may not see leaves the row out.
	const badList = structuredClone(event);
	badList.projects.p1.teams[2].list = { owner: "nobody", name: "x" };
	assert.deepEqual(
		(teamsForDevice(badList) as any).projects.p1.teams.map((one: any) => one.id),
		[T1, T2, T4],
		"a row whose repository list fails the lookup",
	);
	// What is worked out for a row is never taken from the stored record (a restore, a mistake): only its filler sets it.
	Object.assign(docs.get(Teams).projects.p1.teams[T4], { sharedWithYou: [{ ownerTeam: T1, path: "notes.md" }], lookOverActive: "turn", level: 9, watcher: { why: ["stored"] }, effective: {} });
	const seeded = ((await committed()).greeting!() as any[])[0].projects.p1.teams[3];
	assert.deepEqual(["sharedWithYou" in seeded, "lookOverActive" in seeded, seeded.level, seeded.watcher, seeded.effective.merge], [false, false, 1, null, false], "the stored fields with no filler");
	for (const key of ["sharedWithYou", "lookOverActive", "level", "watcher", "effective"]) delete docs.get(Teams).projects.p1.teams[T4][key];
	await committed();
	// remote.ts's `forDevice`, every line a device is sent passes: the teams event through the projection alone; the teams
	// fields of the other events filtered there too.
	assert.deepEqual(JSON.parse(forDevice(JSON.stringify(event))!), { event: "teams", ...(teamsForDevice(event) as object) }, "the event as a device is sent it");
	const library = JSON.parse(forDevice(JSON.stringify({ event: "library", conversations: [{ id: 21, lead: { teamId: GONE, current: true } }], archived: [] }))!);
	assert.deepEqual(library.conversations, [{ id: 21 }], "library's lead of a team the device may not see");
	delete docs.get(Teams).projects.p1.teams[T1].secretly;
	delete docs.get(Teams).projects.p1.members.gone;
	delete docs.get(Teams).projects.p3;
	reports = [];
	step("teamsForDevice: field by field, a stored property never sent; members, parts and rows only of teams the device sees; a part or a watcher's reasons only through their piece's projection; what cannot be read left out; a deleted project's teams left out on the Mac too");

	// The parts and row fields later pieces wire, every one the contract lists, each in its place, with no edit here.
	// `spend` and `data` are records, not lists (15.4): a part is whatever its piece's value is.
	for (const [n, name] of TEAMS_PARTS.entries()) partValues.set(name, () => (name === "reports" ? [] : [{ n }]));
	partProjections.delete("reports");
	partValues.set("spend", () => ({ day: "2026-12-07", unattributed: { cost: 1, tokens: 2 }, hidden: GONE }));
	partProjections.set("spend", (value) => ({ day: (value as any).day, unattributed: (value as any).unattributed }));
	rowValues.set("sharedWithYou", (one) => (one.id === T1 ? [{ ownerTeam: T4, path: "notes.md", extra: 1 }, { ownerTeam: T4, path: "../outside.md" }, { ownerTeam: T4, path: "/etc/hosts" }, { ownerTeam: T4, path: "a/./b" }, { ownerTeam: GONE, path: "x.md" }, "garbled"] : undefined));
	rowValues.set("lookOverActive", (one) => (one.id === T1 ? "turn" : one.id === T2 ? "sideways" : undefined));
	const wired = (await committed()).greeting!() as any[];
	const full = wired[0].projects.p1;
	assert.deepEqual(Object.keys(full), ["depth", "answerQuestions", "teams", "members", ...TEAMS_PARTS]);
	assert.deepEqual(TEAMS_PARTS, ["handoffs", "reports", "wakeups", "proposals", "answered", "lookOvers", "removed", "releases", "loops", "spend", "data", "adoptions"]);
	assert.deepEqual([full.teams[0].sharedWithYou.length, full.teams[1].sharedWithYou, full.teams[0].lookOverActive], [6, undefined, "turn"], "the Mac's, as filled");
	const toDevice = (teamsForDevice(wired[0]) as any).projects.p1;
	assert.deepEqual(Object.keys(toDevice), ["depth", "answerQuestions", "teams", "members", "spend"], "no part with no projection reaches a device");
	assert.deepEqual(toDevice.spend, { day: "2026-12-07", unattributed: { cost: 1, tokens: 2 } }, "a record part through its own projection");
	assert.deepEqual(toDevice.teams[0].sharedWithYou, [{ ownerTeam: T4, path: "notes.md" }], "a shared file only from a team the device sees, by a path inside its owner's folder, rebuilt");
	assert.deepEqual([toDevice.teams[0].lookOverActive, "lookOverActive" in toDevice.teams[1]], ["turn", false], "the look-over route only as one of its two");
	partValues.clear();
	partProjections.clear();
	rowValues.delete("sharedWithYou");
	rowValues.delete("lookOverActive");
	step("every part of 15.4 and the row's later fields can be wired from outside teams.ts, each in its place on the Mac, and none reaches a device without its own projection");
}

// ---- The teams fields of other events and answers, as a device is sent them (#1462, 15.13)

{
	const library: any = {
		event: "library",
		conversations: [{ id: 21, projectId: "p1", lead: { teamId: T1, current: true, extra: 1 } }, { id: 22, projectId: "p1", lead: { teamId: GONE, current: false } }, { id: 23, projectId: "p1", lead: "garbled" }, { id: 24 }],
		archived: [{ id: 25, projectId: "p1", lead: { teamId: "t-nowhere", current: false } }, { id: 26, projectId: "p1", lead: { teamId: "p1", current: false } }],
	};
	teamsFieldsForDevice(library);
	assert.deepEqual(library.conversations, [{ id: 21, projectId: "p1", lead: { teamId: T1, current: true } }, { id: 22, projectId: "p1" }, { id: 23, projectId: "p1" }, { id: 24 }]);
	assert.deepEqual(library.archived, [{ id: 25, projectId: "p1" }, { id: 26, projectId: "p1", lead: { teamId: "p1", current: false } }]);
	// A row's pinned team (piece 3, #1373), as a conversation's state's: left out where it names what the device may not see.
	const pinnedRows: any = {
		event: "library",
		conversations: [{ id: 31, projectId: "p1", team: T1 }, { id: 32, projectId: "p1", team: GONE }, { id: 33, projectId: "p1", team: "t-nowhere" }, { id: 34, projectId: "p1", team: 7 }],
		archived: [{ id: 35, projectId: "p1", team: GONE }, { id: 36, projectId: "p1", team: T3 }],
	};
	teamsFieldsForDevice(pinnedRows);
	assert.deepEqual(
		[pinnedRows.conversations, pinnedRows.archived],
		[[{ id: 31, projectId: "p1", team: T1 }, { id: 32, projectId: "p1" }, { id: 33, projectId: "p1" }, { id: 34, projectId: "p1" }], [{ id: 35, projectId: "p1" }, { id: 36, projectId: "p1", team: T3 }]],
		"library rows' team",
	);
	// Checked against the row it is sent on (piece 3's correction): another project's team, or a row with no project, names none.
	const unrelated: any = { event: "library", conversations: [{ id: 41, projectId: "p2", team: T1, lead: { teamId: T1, current: true } }, { id: 42, team: T1, lead: { teamId: T1, current: true } }], archived: [] };
	teamsFieldsForDevice(unrelated);
	assert.deepEqual(unrelated.conversations, [{ id: 41, projectId: "p2" }, { id: 42 }], "a team of another project, or of no project the row says, is left out");
	const otherState: any = { event: "conversation", id: 1, items: [], state: { busy: false, project: { id: "p2" }, team: T1, lead: { teamId: T1, current: false } } };
	teamsFieldsForDevice(otherState);
	assert.deepEqual(otherState.state, { busy: false, project: { id: "p2" } }, "and on a conversation's state");
	const state = (team: unknown, lead: unknown) => ({ event: "conversation", id: 1, items: [], state: { busy: false, project: { id: "p1" }, team, lead } });
	const seen: any = state(T3, { teamId: T3, current: true });
	teamsFieldsForDevice(seen);
	assert.deepEqual([seen.state.team, seen.state.lead], [T3, { teamId: T3, current: true }]);
	const hidden: any = state(GONE, { teamId: GONE, current: true });
	teamsFieldsForDevice(hidden);
	assert.deepEqual(hidden.state, { busy: false, project: { id: "p1" } }, "a removed team's, left out");
	const asked = (team: unknown) => ({ id: "n1", kind: "question", askedIn: { team, line: "Web › Worker", watcher: false, more: 1 } });
	const needsEvent: any = { event: "needs", items: [asked(T1), asked(GONE), asked("t-nowhere"), { id: "n4", kind: "question" }, { id: "n5", askedIn: "x" }] };
	teamsFieldsForDevice(needsEvent);
	assert.deepEqual(
		needsEvent.items.map((item: any) => item.askedIn),
		[{ team: T1, line: "Web › Worker", watcher: false }, undefined, undefined, undefined, undefined],
	);
	const answer: any = { items: [asked(GONE)] };
	teamsFieldsForDevice(answer);
	assert.equal("askedIn" in answer.items[0], false, "needs.list's answer, as the event");
	for (const event of [undefined, "needs"]) {
		const card = (id: string, list: string) => ({ id, kind: "limit", projectId: "p1", start: { list, task: "Copied work text" } });
		const visible = [card("n6", `pi2:${T1}`), card("n7", "pi2:p1")];
		const message = { event, items: [...visible, card("n8", `pi2:${GONE}`), card("n9", "pi2:t-nowhere")] };
		teamsFieldsForDevice(message);
		assert.deepEqual(message.items, visible, "a hidden team-list limit card is omitted whole from both readings");
	}
	// `lists` reach a device only through piece 6's or 7's projection: until one is wired, none, whatever they hold.
	const listsOf = (event: string) => ({ event, projects: { p1: [] }, lists: { "pi2:p1": [{ id: 1, extra: "x" }], [`pi2:${T1}`]: [2], [`pi2:${GONE}`]: [3], "gh:acme/pixel": { projectId: "p2", items: [] }, "gh:nobody/x": [5] } });
	for (const event of ["work", "github"]) {
		const lists: any = listsOf(event);
		teamsFieldsForDevice(lists);
		assert.deepEqual([("lists" in lists), lists.projects], [false, { p1: [] }], `${event}: no lists with no projection`);
	}
	wireListsForDevice("github", (lists, sees) => Object.fromEntries(Object.keys(lists).filter((list) => sees({ list })).map((list) => [list, { shown: true }])));
	assert.throws(() => wireListsForDevice("github", () => ({})), { message: "The device's projection of github's lists is wired already: one piece owns it." });
	const github: any = listsOf("github");
	teamsFieldsForDevice(github);
	assert.deepEqual(github.lists, { "pi2:p1": { shown: true }, [`pi2:${T1}`]: { shown: true }, "gh:acme/pixel": { shown: true } }, "through piece 7's projection, as it builds them");
	const work: any = listsOf("work");
	teamsFieldsForDevice(work);
	assert.equal("lists" in work, false, "work's, still none");
	// With the preview off, no field only teams add survives, whatever it names, the top team's included.
	docs.get(Teams).preview.on = false;
	await committed();
	const off: any[] = [
		{ event: "library", conversations: [{ id: 10, lead: { teamId: "p1", current: true }, team: T1 }], archived: [] },
		{ event: "conversation", id: 10, items: [], state: { busy: false, lead: { teamId: "p1", current: true }, team: "p1" } },
		{ event: "needs", items: [asked("p1")] },
		listsOf("github"),
	];
	for (const message of off) teamsFieldsForDevice(message);
	assert.deepEqual([off[0].conversations[0], off[1].state, off[2].items[0].askedIn, "lists" in off[3]], [{ id: 10 }, { busy: false }, undefined, false]);
	docs.get(Teams).preview.on = true;
	await committed();
	const plain: any = { event: "library", conversations: [{ id: 1, title: "x" }], archived: [] };
	const before = JSON.stringify(plain);
	teamsFieldsForDevice(plain);
	assert.equal(JSON.stringify(plain), before, "an event with no teams field is as it was");
	// A team whose row the device is not sent (one it cannot read: who made it garbled) is not named to it, though nothing
	// above it is removed: the one rule of what is shown (`teamShown`), the same as its own event's.
	const madeBy = docs.get(Teams).projects.p1.teams[T4].madeBy;
	docs.get(Teams).projects.p1.teams[T4].madeBy = { kind: "garbled" };
	await committed();
	assert.equal(deviceSees({ team: T4 }), true, "its way up is there");
	assert.deepEqual([teamShown(T4, "p1", "device"), teamShown(T4, "p1", "mac"), teamShown(T1, "p1", "device")], [false, true, true]);
	const dropped: any = { event: "library", conversations: [{ id: 51, projectId: "p1", team: T4, lead: { teamId: T4, current: true } }], archived: [] };
	teamsFieldsForDevice(dropped);
	assert.deepEqual(dropped.conversations, [{ id: 51, projectId: "p1" }], "a team whose row the device is not sent: neither field");
	assert.equal(describeDeviceAction("teams.startFresh", { teamId: T4, conversation: 1, lead: "api" }).summary, "Started a fresh conversation with a team", "hidden as unknown");
	assert.equal(describeDeviceAction("teams.startFresh", { teamId: T1, conversation: 1, lead: "web" }).summary, `Started a fresh conversation with team ${T1.slice(0, 8)} (project p1)`);
	docs.get(Teams).projects.p1.teams[T4].madeBy = madeBy;
	await committed();
	step("the teams fields of other events and answers to a device: library's and a conversation's lead and team, needs' askedIn, work's and github's lists, each kept only where it names what the device sees, and rebuilt of its own fields");
}

// ---- The devices' log names what teams add by id, and only through deviceSees (#1462, iphone.md 4.6)

{
	await committed();
	assert.equal(teamNamed(T1), `team ${T1.slice(0, 8)}`, "a team by its id cut short, never its lead's name");
	assert.equal(teamNamed(GONE), `team “${GONE}”`, "a removed team by the id as sent, quoted, as one that does not exist");
	assert.equal(teamNamed("t-nowhere"), "team “t-nowhere”");
	assert.equal(teamNamed("t".repeat(100)), `team “${"t".repeat(59)}…”`, "cut as any text a device sent");
	assert.equal(teamNamed({ id: T1 }), "team “?”");
	// An id of 200 characters with a line break, a parenthesis and quotation marks: cleaned and masked, then cut to 60, and
	// quoted as what was sent, so that it never reads as the line's own words.
	const forged = `t-${"a".repeat(20)}\n) (project p1, list t-${"b".repeat(30)}” sk-ant-api03-${"k".repeat(40)} ${"c".repeat(100)}`;
	const forgedLine = teamNamed(forged);
	assert.ok(forgedLine.startsWith("team “t-") && forgedLine.endsWith("…”") && [...forgedLine.slice(6, -1)].length === 60, forgedLine);
	assert.ok(!/[\n”]/.test(forgedLine.slice(6, -1)) && !forgedLine.includes("sk-ant-api03-kkkk"), forgedLine);
	assert.equal(listNamed(`gh:acme/${"r".repeat(100)}`), `list “gh:acme/${"r".repeat(51)}…”`, "a repository spelling capped too");
	assert.equal(projectNamed("p1"), "project p1");
	assert.equal(listNamed(`pi2:${T1}`), `list ${T1.slice(0, 8)}`);
	assert.equal(listNamed("pi2:p1"), "list p1");
	assert.equal(listNamed("gh:acme/pixel"), "list acme/pixel", "a repository by GitHub's owner/name");
	assert.equal(listNamed(`pi2:${GONE}`), `list “pi2:${GONE}”`);
	assert.equal(listNamed("gh:nobody/x"), "list “gh:nobody/x”");
	assert.deepEqual([wakeupNamed("u1"), wakeupNamed("u2"), wakeupNamed("u".repeat(80))], ["wake-up u1", "wake-up “u2”", `wake-up “${"u".repeat(59)}…”`]);
	const close = (list?: string) => describeDeviceAction("work.act", { projectId: "p1", id: 3, action: "close", ...(list === undefined ? {} : { list }) }).summary;
	assert.equal(close(`pi2:${T1}`), `Acted on work (list ${T1.slice(0, 8)})`, "the visible list by id");
	assert.equal(close(`pi2:${GONE}`), "Acted on work", "a hidden list does not put supplied text in the action");
	assert.equal(describeDeviceAction("github.merge", { projectId: "p1", number: 9, list: "gh:acme/pixel" }).summary, "Merged a pull request (list acme/pixel)");
	assert.deepEqual(
		[{ on: true }, { on: false }, { on: "yes" }].map((params) => describeDeviceAction("teams.setPreview", params).summary),
		["Turned the teams preview on", "Turned the teams preview off", "Turned the teams preview ?"],
	);
	for (const line of [teamNamed(T1), listNamed(`pi2:${T1}`), close(`pi2:${T1}`)]) assert.ok(!/Web|UI|Pixel/.test(line), `no agent's name: ${line}`);
	// A device's work.* and github.* name only the project's own list until pieces 6 and 7 route by list (#1462's read).
	const refused = (method: string, params: Record<string, unknown>) => deviceListRefused(method, params);
	assert.deepEqual(
		[
			refused("work.act", { projectId: "p1", id: 3 }),
			refused("work.act", { projectId: "p1", list: "pi2:p1" }),
			refused("github.merge", { projectId: "p2", list: "gh:acme/other" }),
			refused("conversation.rename", { list: "anything" }),
		],
		[false, false, false, false],
		"no list, the project's own, its repository's, and anything but work.* and github.*",
	);
	assert.equal(refused("work.act", { projectId: "p1", list: `pi2:${T1}` }), false, "a team's own visible list, work only");
	for (const [method, params, what] of [
		["github.refresh", { projectId: "p1", list: `pi2:${T1}` }, "GitHub still does not route by team"],
		["work.act", { projectId: "p2", list: `pi2:${T1}` }, "a visible team list of another project"],
		["work.list", { projectId: "p1", list: "gh:acme/other" }, "another project's"],
		["work.act", { projectId: "p3", list: "pi2:p3" }, "a deleted project's"],
		["work.act", { projectId: "p1", list: ["pi2:p1"] }, "not text"],
		["github.merge", { projectId: "p2", list: "gh:ACME/other" }, "another spelling"],
	] as const) assert.equal(refused(method, params as never), true, what);
	assert.equal(unknownListWords(["pi2:p1"]), "Unknown list: ?");
	assert.equal(unknownListWords("x".repeat(70)), `Unknown list: ${"x".repeat(59)}…`);
	// The refusal's words are made from the value as sent, cleaned and masked before the cut: a key spanning the 60th
	// character is hidden whole, never left as a fragment the cut made unrecognisable.
	const spanning = `pi2:${"s".repeat(40)} sk-ant-api03-${"k".repeat(40)}`;
	const words = unknownListWords(spanning);
	assert.ok(words.startsWith(`Unknown list: pi2:${"s".repeat(40)} `) && !/sk-ant|kkk/.test(words) && [...words.slice("Unknown list: ".length)].length <= 60, words);
	step("the devices' log names a team, a list, a wake-up and a project by id, only through deviceSees, a hidden one as an unknown one; a list beside the project for work.* and github.*; the preview's line");
}

// ---- The seams later pieces fill (#1462, 15.14)

{
	await committed();
	// Watchers and Start fresh: nothing until piece 11 wires them.
	assert.equal(await isWatcher(T1), false);
	assert.equal(await isWatcher(T1, commitOver(docs)), false);
	let watching: string | undefined;
	const asked: unknown[] = [];
	wireWatcher((teamId, tx) => {
		asked.push([teamId, tx !== undefined]);
		return teamId === watching;
	});
	watching = T4;
	assert.deepEqual([await isWatcher(T4), await isWatcher(T1, commitOver(docs))], [true, false]);
	assert.deepEqual(asked, [[T4, false], [T1, true]]);
	watching = undefined;
	await freshMoved(commitOver(docs), T1, 50);
	const moved: unknown[] = [];
	wireFreshMoved(async (tx, teamId, conversation) => void moved.push([teamId, conversation, typeof (tx as any).doc]));
	await freshMoved(commitOver(docs), T1, 51);
	assert.deepEqual(moved, [[T1, 51, "function"]]);
	step("isWatcher answers no until piece 11 wires it, then asks it, as committed or in a commit; freshMoved does nothing until wired, then hands the commit on");

	// The retained reads (15.12's preview-off fence, 15.14): the records as stored, whatever the preview, removed teams too.
	const reader = (from: Map<unknown, any>) => ({ snapshot: async (token: unknown) => structuredClone(from.get(token)) }) as never;
	assert.deepEqual(await retainedTeamConversation(21, reader(docs)), { preview: true, lead: true, lookOver: false, marked: false }, "Web's current conversation");
	assert.deepEqual(await retainedTeamConversation(22, reader(docs)), { preview: true, lead: true, lookOver: false, marked: true }, "its earlier one, given outside text");
	assert.deepEqual(await retainedTeamConversation(10, reader(docs)), { preview: true, lead: false, lookOver: false, marked: false }, "the orchestrator's is no lead's");
	assert.deepEqual(await retainedTeamConversation(20, reader(docs)), { preview: true, lead: false, lookOver: false, marked: false }, "a worker's");
	const retained = copyOf(docs);
	retained.get(Teams).preview.on = false;
	retained.get(Teams).projects.p1.teams[GONE].conversation = 61;
	retained.get(Teams).projects.p1.teams[GONE].outsideTextIn = [62];
	const inRetained = commitOver(retained);
	assert.deepEqual(await retainedTeamConversationIn(inRetained, 21), { preview: false, lead: true, lookOver: false, marked: false }, "a current lead conversation, the preview off");
	assert.deepEqual(await retainedTeamConversationIn(inRetained, 22), { preview: false, lead: true, lookOver: false, marked: true }, "with the preview off, the same lineage");
	retained.get(Teams).projects.p1.teams[T1].removedAt = 63;
	assert.deepEqual(await retainedTeamConversationIn(inRetained, 21), { preview: false, lead: true, lookOver: false, marked: false }, "its team removed: still a lead's");
	assert.deepEqual(await retainedTeamConversationIn(inRetained, 22), { preview: false, lead: true, lookOver: false, marked: true }, "and still marked after its team is removed");
	assert.deepEqual(await retainedTeamConversation(21, reader(retained)), { preview: false, lead: true, lookOver: false, marked: false }, "as committed too");
	assert.deepEqual(await retainedTeamConversationIn(inRetained, 61), { preview: false, lead: true, lookOver: false, marked: false }, "a removed team's conversation");
	assert.deepEqual(await retainedTeamConversationIn(inRetained, 62), { preview: false, lead: false, lookOver: false, marked: true }, "a removed team's mark");
	assert.deepEqual(await retainedTeamConversation(21, reader(new Map([...docs].filter(([token]) => token !== Teams)))), { preview: false, lead: false, lookOver: false, marked: false }, "no pi2.teams: nothing");
	const unreadableTree = copyOf(docs);
	unreadableTree.get(Teams).projects.p1.teams[T2] = null;
	unreadableTree.get(Teams).projects.p2 = "garbled";
	assert.deepEqual(await retainedTeamConversation(22, reader(unreadableTree)), { preview: true, lead: true, lookOver: false, marked: true }, "a record that cannot be read is passed over, the rest read");
	const looked: unknown[] = [];
	wireRetainedLookOver((id, from) => {
		looked.push([id, Object.keys(from)[0]]);
		return id === 23;
	});
	assert.equal((await retainedTeamConversation(23, reader(docs))).lookOver, true);
	assert.equal((await retainedTeamConversationIn(commitOver(docs), 23)).lookOver, true);
	assert.deepEqual(looked, [[23, "read"], [23, "tx"]], "piece 20's check, given what to read");
	step("retainedTeamConversation and its In: a lead's current or earlier conversation, a mark, a look-over through piece 20's check, from the records as stored whatever the preview, removed teams too, never the orchestrator's");

	// References (15.6): the project's list is named by the project, a team's by its lead, a repository's by owner/name.
	assert.deepEqual(parseRef("p1", T2, "#12"), { list: `pi2:${T1}`, number: 12 }, "the caller's list: UI uses Web's");
	assert.deepEqual(parseRef("p1", "p1", " #3 "), { list: "pi2:p1", number: 3 });
	assert.deepEqual(parseRef("p1", T3, "#3"), { list: "gh:acme/pixel", number: 3 });
	assert.deepEqual(parseRef("p1", "p1", "Web #45"), { list: `pi2:${T1}`, number: 45 });
	assert.deepEqual(parseRef("p1", "p1", "web #45"), { list: `pi2:${T1}`, number: 45 }, "names in any case");
	assert.deepEqual(parseRef("p1", "p1", "acme/pixel #2"), { list: "gh:acme/pixel", number: 2 });
	assert.deepEqual(parseRef("p1", "p1", "p1 #2"), { list: "pi2:p1", number: 2 }, "the project's own, by its name");
	assert.deepEqual(parseRef("p1", T4, `pi2:${T1} #7`), { list: `pi2:${T1}`, number: 7 }, "by its id");
	assert.deepEqual(parseRef("p2", "p2", "#5"), { list: "gh:acme/other", number: 5 });
	assert.throws(() => parseRef("p1", "p1", "Nowhere #2"), { message: "Unknown list: Nowhere" });
	assert.throws(() => parseRef("p1", "p1", "acme/other #2"), { message: "Unknown list: acme/other" }, "another project's list");
	for (const text of ["Web 45", "#0", "#", "Web #4.5", "", 12]) assert.throws(() => parseRef("p1", "p1", text as never), /A work item is named by its list and its number/, String(text));
	assert.throws(() => parseRef("p1", "p2", "#1"), { message: "Unknown team: p2" }, "a caller of another project");
	assert.throws(() => parseRef("p1", GONE, "#1"), { message: `Unknown team: ${GONE}` }, "a removed caller");
	docs.get(Agents).agents.web.name = "P1";
	assert.throws(() => parseRef("p1", "p1", "p1 #2"), /names more than one list of this project: name it by its id/);
	docs.get(Agents).agents.web.name = "Web";
	assert.equal(refLine({ list: `pi2:${T1}`, number: 45 }), "Web #45");
	assert.equal(refLine({ list: "pi2:p1", number: 12 }), "p1 #12");
	assert.equal(refLine({ list: "gh:acme/pixel", number: 2 }), "acme/pixel #2");
	assert.equal(refLine({ list: "gh:acme/other", number: 3 }), "#3", "a project with one list, as today");
	assert.equal(refLine({ list: "pi2:t-nowhere", number: 4 }), "pi2:t-nowhere #4");
	docs.get(Teams).preview.on = false;
	await committed();
	assert.equal(refLine({ list: "pi2:p1", number: 12 }), "#12", "where teams are not on, as today");
	assert.deepEqual(parseRef("p1", "p1", "#12"), { list: "pi2:p1", number: 12 });
	assert.throws(() => parseRef("p1", T2, "#12"), { message: `Unknown team: ${T2}` }, "no team is a caller with the preview off");
	assert.throws(() => parseRef("p1", "p1", "Web #12"), { message: "Unknown list: Web" });
	docs.get(Teams).preview.on = true;
	await committed();
	step("parseRef and refLine: '#12' on the caller's list, a list by its name or id among the project's, refused when unknown, shared or another project's; '#12' alone where a project has one list");

	// The item resolver: the project's own list as work.ts reads it, read in the commit, until piece 6 fills it.
	const item = (id: number, title: string, state: string) => ({ id, title, text: "", state, tier: null, takenBy: null, notes: [], result: null, filedBy: { kind: "person" }, createdAt: 1, updatedAt: 1, closedAt: null });
	assert.equal(await resolveItem(commitOver(docs), { list: "pi2:p1", number: 12 }), undefined, "with no pi2.work, none, and the commit opens none (the stand-in refuses one)");
	docs.set(Work, { projects: { p1: { items: { 12: item(12, "Tidy the login form", "open") }, next: 13 } } });
	await committed();
	const draft = copyOf(docs);
	draft.get(Work).projects.p1.items[12].state = "done";
	assert.deepEqual(await resolveItem(commitOver(draft), { list: "pi2:p1", number: 12 }), { title: "Tidy the login form", state: "done" }, "as the commit holds it");
	for (const ref of [{ list: "pi2:p1", number: 13 }, { list: `pi2:${T1}`, number: 12 }, { list: "gh:acme/other", number: 12 }, { list: "pi2:p3", number: 12 }, { list: "nowhere", number: 1 }]) {
		assert.equal(await resolveItem(commitOver(draft), ref), undefined, JSON.stringify(ref));
	}
	wireItemResolver(async (_tx, ref) => (ref.list === `pi2:${T1}` ? { title: "A team's item", state: "blocked" } : undefined));
	assert.deepEqual(await resolveItem(commitOver(draft), { list: `pi2:${T1}`, number: 1 }), { title: "A team's item", state: "blocked" });
	assert.equal(await resolveItem(commitOver(draft), { list: "pi2:p1", number: 12 }), undefined, "piece 6's, for every list");
	docs.delete(Work);
	step("resolveItem: an item of the project's own list, read in the commit, and none of another until piece 6 wires its resolver");

	// A lead's standing (15.3), whatever the preview, and the check of a prospective top lead.
	for (const on of [true, false]) {
		docs.get(Teams).preview.on = on;
		const tx = commitOver(copyOf(docs));
		assert.equal(await leadRefusal(tx, "web"), "Web leads a team: remove its team first.");
		assert.equal(await leadRefusal(tx, "worker"), undefined);
		assert.equal(await leadRefusal(tx, "gone"), undefined, "a removed team's lead leads nothing");
		assert.equal(await topRefusalIn(tx, "p1", "web"), "Web leads a team: it cannot also be the orchestrator.");
		assert.equal(await topRefusalIn(tx, "p1", "worker"), "Worker works under UI: move it to the Orchestrator's team first.");
		assert.equal(await topRefusalIn(tx, "p1", "deep"), undefined, "an agent of the top team");
	}
	docs.get(Teams).preview.on = true;
	const tops: unknown[] = [];
	wireTopCheck(async (_tx, projectId, agentId) => {
		tops.push([projectId, agentId]);
		return agentId === "deep" ? "Deep has the tool server Gmail, which brings in outside text." : undefined;
	});
	assert.equal(await topRefusalIn(commitOver(docs), "p1", "deep"), "Deep has the tool server Gmail, which brings in outside text.");
	assert.equal(await topRefusalIn(commitOver(docs), "p1", "worker"), "Worker works under UI: move it to the Orchestrator's team first.");
	assert.deepEqual(tops, [["p1", "deep"]], "a check wired in runs after the top-team check");
	// Standing that cannot be read is not no standing (#1462's read): each way the stored teams of the agent's project can
	// fail to say where it stands refuses, in fixed words; a project with no entry is as today.
	const unreadableWays: [string, (doc: any) => void][] = [
		["teams not a record", (doc) => (doc.projects.p1.teams = null)],
		["a team record that is not one", (doc) => (doc.projects.p1.teams[T4] = "garbled")],
		["a record whose id is not its key", (doc) => (doc.projects.p1.teams[T4].id = T1)],
		["a lead that is not text", (doc) => (doc.projects.p1.teams[T4].lead = 5)],
		["members not a record", (doc) => (doc.projects.p1.members = [])],
		["the agent's link to no team", (doc) => (doc.projects.p1.members.worker = "t-nowhere")],
		["the project's entry not a record", (doc) => (doc.projects.p1 = "garbled")],
		["no members map beside team rows", (doc) => delete doc.projects.p1.members],
	];
	for (const [what, damage] of unreadableWays) {
		const garbled = copyOf(docs);
		damage(garbled.get(Teams));
		// A broken link of one agent's is that agent's standing alone; the rest make every agent of the project's unknown.
		const affected = what === "the agent's link to no team" ? ["worker"] : ["web", "worker", "deep"];
		for (const agentId of affected) assert.equal(await leadRefusal(commitOver(garbled), agentId), STANDING_UNREADABLE, `${what}: ${agentId}'s delete`);
		for (const agentId of affected) assert.equal(await topRefusalIn(commitOver(garbled), "p1", agentId), STANDING_UNREADABLE, `${what}: ${agentId} as orchestrator`);
		if (affected.length === 1) assert.equal(await leadRefusal(commitOver(garbled), "deep"), undefined, `${what}: another agent's standing still read`);
		assert.equal(await leadRefusal(commitOver(garbled), "stranger"), undefined, `${what}: an agent of a project with no entry, as today`);
		assert.equal(await topRefusalIn(commitOver(garbled), "p2", "stranger"), undefined);
		assert.equal(await leadRefusal(commitOver(garbled), "forge"), undefined, "a template stands nowhere");
	}
	assert.equal(await leadRefusal(commitOver(docs), "deep"), undefined, "readable, and of the top team: no refusal");
	// A document whose root is not a record: every project agent's standing is unknown; a template stands nowhere.
	for (const root of ["garbled", [], null]) {
		const rooted = copyOf(docs);
		rooted.set(Teams, root);
		for (const agentId of ["web", "deep", "stranger"]) assert.equal(await leadRefusal(commitOver(rooted), agentId), STANDING_UNREADABLE, `root ${JSON.stringify(root)}: ${agentId}`);
		assert.equal(await topRefusalIn(commitOver(rooted), "p1", "deep"), STANDING_UNREADABLE);
		assert.equal(await leadRefusal(commitOver(rooted), "forge"), undefined);
	}
	// No members map and no team rows: nothing to read, as today.
	const bare = copyOf(docs);
	bare.get(Teams).projects.p2 = { teams: {}, news: {} };
	assert.equal(await topRefusalIn(commitOver(bare), "p2", "stranger"), undefined, "an entry with no team and no members map");
	assert.equal(await topRefusalIn(commitOver(docs), "p1", "deep"), "Deep has the tool server Gmail, which brings in outside text.", "readable: the checks as before");
	step("leadRefusal and the top-team check, whatever the preview, with 15.3's words; a check of a prospective top lead wired in after them; standing that cannot be read refused in fixed words, a project with no entry as today");

	// The feature's own checks in an agent's commits (15.3, T22).
	const parts = await committed();
	const deleting = (agentId: string, from = docs) => {
		const draft = copyOf(from);
		return { draft, done: parts.agentDeletingIn!(commitOver(draft), agentId) };
	};
	assert.equal(await deleting("web").done, "Web leads a team: remove its team first.");
	const member = deleting("worker");
	assert.equal(await member.done, undefined);
	assert.equal(member.draft.get(Teams).projects.p1.members.worker, undefined, "a member deleted leaves its team in the same commit");
	const topAgent = deleting("deep");
	assert.equal(await topAgent.done, undefined);
	assert.deepEqual(topAgent.draft.get(Teams), docs.get(Teams), "an agent of the top team: nothing changed");
	const duplicating = async (sourceId: string, edit: (draft: Map<unknown, any>) => void = () => {}) => {
		const draft = copyOf(docs);
		draft.get(Agents).agents.copy = agent("copy", "Copy", draft.get(Agents).agents[sourceId].projectId);
		edit(draft);
		return { draft, refused: await parts.agentDuplicatingIn!(commitOver(draft), sourceId, "copy") };
	};
	const copied = await duplicating("worker");
	assert.equal(copied.refused, undefined);
	assert.equal(copied.draft.get(Teams).projects.p1.members.copy, T2, "a copy of a team's agent is put in its team, in the copy's commit");
	const ofLead = await duplicating("pixel");
	assert.equal(ofLead.draft.get(Teams).projects.p1.members.copy, T3, "a lead's copy is a member of the lead's team");
	const top = await duplicating("deep");
	assert.equal(top.draft.get(Teams).projects.p1.members.copy, undefined, "a top team agent's copy: no entry");
	const off = await duplicating("worker", (draft) => (draft.get(Teams).preview.on = false));
	assert.equal(off.draft.get(Teams).projects.p1.members.copy, undefined, "the preview off: a stored team is not an active one");
	const underRemoved = await duplicating("pixel", (draft) => (draft.get(Teams).projects.p1.teams[T2].removedAt = 70));
	assert.equal(underRemoved.draft.get(Teams).projects.p1.members.copy, undefined, "a team under a removed one is not active");
	const deleted = await duplicating("worker", (draft) => (draft.get(Projects).projects.p1.deletedAt = 71));
	assert.equal(deleted.draft.get(Teams).projects.p1.members.copy, undefined, "nor one of a deleted project");
	watching = T2;
	assert.equal((await duplicating("worker")).refused, "UI is a watcher: it can have no agents or leads under it.", "refused into a watcher's team");
	watching = undefined;
	step("the feature's checks in an agent's commits: a lead's delete refused and a member's entry dropped, whatever the preview; a copy of an agent of an active team put in it, refused for a watcher's, and of no team where teams are not on");
}

// ---- A conversation's team, pinned as it is made (#1485, 15.11, 15.14), and two reads that pass over what cannot be read

{
	await committed();
	const reader = (from: Map<unknown, any>) => ({ snapshot: async (token: unknown) => structuredClone(from.get(token)) }) as never;
	const pinsOf = (from: Map<unknown, any>) => from.get(Teams).projects.p1.conversationTeams;
	const draft = copyOf(docs);
	const tx = commitOver(draft);
	// Made in a team under the top: pinned to it, in its commit; a sub-chat, and a sub-chat of that, the pin its parent has.
	await pinTeamIn(tx, "p1", 50, { teamId: T2 });
	await pinTeamIn(tx, "p1", 51, { parentId: 50 });
	await pinTeamIn(tx, "p1", 52, { parentId: 51 });
	assert.deepEqual(pinsOf(draft), { 50: T2, 51: T2, 52: T2 }, "create, and sub-chats down");
	// Written once: never rewritten, by a placement or a parent.
	await pinTeamIn(tx, "p1", 50, { teamId: T4 });
	await pinTeamIn(tx, "p1", 60, { teamId: T4 });
	await pinTeamIn(tx, "p1", 51, { parentId: 60 });
	assert.deepEqual(pinsOf(draft), { 50: T2, 51: T2, 52: T2, 60: T4 }, "a pin is never rewritten");
	// None for a top or flat placement, a team not active, or a parent with none; a sub-chat's is never worked out again.
	await pinTeamIn(tx, "p1", 53, { teamId: "p1" });
	await pinTeamIn(tx, "p1", 54, { parentId: 53 });
	await pinTeamIn(tx, "p1", 55, { parentId: 20 });
	await pinTeamIn(tx, "p1", 56, { teamId: GONE });
	await pinTeamIn(tx, "p1", 57, { teamId: "t-nowhere" });
	await pinTeamIn(tx, "p2", 58, { teamId: "p2" });
	await pinTeamIn(tx, "p2", 59, { teamId: T1 });
	assert.deepEqual(pinsOf(draft), { 50: T2, 51: T2, 52: T2, 60: T4 }, "none for the top, a removed or unknown team, another project's, or a parent with none");
	assert.equal(Object.hasOwn(draft.get(Teams).projects, "p2"), false, "and no entry made for a flat project");
	const off = copyOf(draft);
	off.get(Teams).preview.on = false;
	await pinTeamIn(commitOver(off), "p1", 61, { teamId: T1 });
	assert.equal(Object.hasOwn(pinsOf(off), "61"), false, "none with the preview off: no team is active");
	const underGone = copyOf(draft);
	underGone.get(Teams).projects.p1.teams[T1].removedAt = 70;
	await pinTeamIn(commitOver(underGone), "p1", 62, { teamId: T2 });
	await pinTeamIn(commitOver(underGone), "p1", 63, { parentId: 50 });
	assert.deepEqual([pinsOf(underGone)["62"], pinsOf(underGone)["63"]], [undefined, T2], "none under a removed team; a sub-chat keeps its parent's lineage as stored");
	// A paused team is live (it keeps its standing and resumes): a conversation made in it is pinned, as one under it is.
	const paused = copyOf(draft);
	paused.get(Teams).projects.p1.teams[T1].paused = { at: 70, by: "person" };
	await pinTeamIn(commitOver(paused), "p1", 65, { teamId: T1 });
	await pinTeamIn(commitOver(paused), "p1", 66, { teamId: T2 });
	assert.deepEqual([pinsOf(paused)["65"], pinsOf(paused)["66"]], [T1, T2], "a paused team, and one under it, pinned");
	for (const placement of [{}, { teamId: T2, parentId: 50 }, { parentId: "50" }, { teamId: 5 }, null]) {
		await assert.rejects(pinTeamIn(tx, "p1", 64, placement as never), { message: "A conversation's team is pinned from exactly { teamId } or { parentId }." }, JSON.stringify(placement));
	}
	// Read as committed, through `read`.
	assert.equal(await pinnedTeamOf("p1", 52, reader(draft)), T2);
	assert.equal(await pinnedTeamOf("p1", 53, reader(draft)), undefined, "none on the top");
	assert.equal(await pinnedTeamOf("p2", 50, reader(draft)), undefined, "another project's conversation");
	assert.equal(await pinnedTeamOf("p1", 50, reader(new Map([...draft].filter(([token]) => token !== Teams)))), undefined, "no pi2.teams: none");
	step("pinTeamIn: a conversation made in a team under the top pinned to it in its commit, a sub-chat to its parent's pin, written once; none for the top, a flat project, the preview off, or a team not active");

	// A damaged map is no pin, and never throws through a create; what it holds is left as it is.
	const damages: [string, (doc: any) => void][] = [
		["the map not a record", (doc) => (doc.projects.p1.conversationTeams = "garbled")],
		["a pin naming no team", (doc) => (doc.projects.p1.conversationTeams = { 50: "t-nowhere" })],
		["a pin naming another project's team", (doc) => {
			doc.projects.p2 = { teams: { [OTHER]: team(OTHER, "stranger", "p2", 1, { projectId: "p2" }) }, members: { stranger: OTHER }, news: {} };
			doc.projects.p1.conversationTeams = { 50: OTHER };
		}],
		["a pin that is not text", (doc) => (doc.projects.p1.conversationTeams = { 50: 7 })],
		["a pin naming a record kept under another key", (doc) => {
			doc.projects.p1.teams[T4].id = T1;
			doc.projects.p1.conversationTeams = { 50: T4 };
		}],
	];
	for (const [what, damage] of damages) {
		const garbled = copyOf(docs);
		damage(garbled.get(Teams));
		const before = JSON.stringify(garbled.get(Teams).projects.p1.conversationTeams);
		assert.equal(await pinnedTeamOf("p1", 50, reader(garbled)), undefined, `${what}: no pin read`);
		await pinTeamIn(commitOver(garbled), "p1", 51, { parentId: 50 });
		await pinTeamIn(commitOver(garbled), "p1", 50, { teamId: T2 });
		if (what === "the map not a record") assert.equal(JSON.stringify(garbled.get(Teams).projects.p1.conversationTeams), before, `${what}: left as it is`);
		else assert.equal(Object.hasOwn(garbled.get(Teams).projects.p1.conversationTeams, "51"), false, `${what}: a sub-chat of it pinned to nothing`);
	}
	const entryGarbled = copyOf(docs);
	entryGarbled.get(Teams).projects.p1 = "garbled";
	assert.equal(await pinnedTeamOf("p1", 50, reader(entryGarbled)), undefined);
	await pinTeamIn(commitOver(entryGarbled), "p1", 51, { parentId: 50 });
	assert.equal(entryGarbled.get(Teams).projects.p1, "garbled", "an entry that cannot be read: nothing written, nothing thrown");
	step("a damaged pin map, or a pin naming no team of the project, is no pin: read as none, never thrown through a create, and left as it is");

	// A pin gives no standing, and nothing sends it to an app here: neither the event nor teams.list carries it.
	const saved = docs;
	docs = draft;
	const pinned = await committed();
	const sent = JSON.stringify([pinned.greeting!(), await pinned.handlers!["teams.list"]!({})]);
	assert.ok(!sent.includes("conversationTeams") && !sent.includes('"50"'), sent.slice(0, 300));
	assert.equal(await teamOfConversation(50), undefined, "a pinned conversation is no lead's");
	docs = saved;
	await committed();
	step("a pin is lineage alone: no app is sent it here, and it makes no conversation a lead's");

	// The way up a stored tree: a team whose link above is not there is not under the top, and cannot be read (#1477's read).
	const noAbove = copyOf(docs);
	delete noAbove.get(Teams).projects.p1.teams[T4].above;
	await assert.rejects(pathOf(T4, commitOver(noAbove)), { message: `The teams above ${T4} cannot be read` });
	await assert.rejects(levelOf(T4, commitOver(noAbove)), { message: `The teams above ${T4} cannot be read` });
	noAbove.get(Teams).projects.p1.teams[T1].above = 5;
	await assert.rejects(pathOf(T3, commitOver(noAbove)), { message: `The teams above ${T3} cannot be read` }, "nor a link that is not text, further up");
	assert.deepEqual(await pathOf(T3, commitOver(docs)), ["p1", T1, T2, T3], "a sound way up, as before");
	// The owner of a pi2: list passes over an earlier entry whose team map cannot be read, as `resolve` does.
	const earlier = copyOf(docs);
	earlier.get(Teams).projects = { p0: { teams: null, members: {}, news: {} }, ...earlier.get(Teams).projects };
	assert.equal(await listOwner(`pi2:${T1}`, commitOver(earlier)), T1, "found past an entry that cannot be read");
	assert.equal(await listOwner("pi2:t-nowhere", commitOver(earlier)), undefined);
	step("the way up a stored tree tells a link that is not there from the top; a list's owner is found past an entry whose team map cannot be read");
}

// ---- A check wired in

{
	const seen: string[] = [];
	wireTeamCheck(async (_tx, projectId) => {
		seen.push(projectId);
		return projectId === "p1" ? "Feedback is a watcher: it can have no agents but its lead." : undefined;
	});
	const draft = new Map([...docs].map(([token, doc]) => [token, structuredClone(doc)]));
	await assert.rejects(putMember(commitOver(draft), "p1", "deep", T1), { message: "Feedback is a watcher: it can have no agents but its lead." });
	await assert.rejects(putTeam(commitOver(draft), { ...docs.get(Teams).projects.p1.teams[T4], updatedAt: 99 }), { message: "Feedback is a watcher: it can have no agents but its lead." });
	assert.deepEqual(seen, ["p1", "p1"]);
	step("a check wired in runs in putTeam's and putMember's commit, and refuses it with its words");
}

// ---- A real engine

const home = mkdtempSync(join(tmpdir(), "pi2-teams-"));
/** A second data folder, where no project is ever made. */
const bare = mkdtempSync(join(tmpdir(), "pi2-teams-bare-"));
const work = realpathSync(mkdtempSync(join(tmpdir(), "pi2-teams-work-")));
const main = join(import.meta.dirname, "..", "src", "main.ts");
const KEYCHAIN_SERVICE = testKeychain(`dev.pi2.credentials.test-teams-${process.pid}`);
process.env.PI2_DEMO_TOKENS_PER_SECOND ??= "100000";
process.env.PI2_LOGIN_SHELL ??= "off";
// The engine takes changes to what the person set only from its app's connection (#513): this test's stands for it.
process.env.PI2_APP_BUNDLE = standInApp();
const env = { ...process.env, PI2_HOME: home, PI2_KEYCHAIN_SERVICE: KEYCHAIN_SERVICE };

let running: ChildProcess | undefined;
process.on("exit", () => {
	if (running !== undefined && running.exitCode === null && running.signalCode === null) running.kill("SIGKILL");
	rmSync(home, { recursive: true, force: true });
	rmSync(bare, { recursive: true, force: true });
	rmSync(work, { recursive: true, force: true });
	try {
		while (true) execFileSync("/usr/bin/security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE], { stdio: "ignore" });
	} catch {
		// None left.
	}
});

class Client extends EngineClient {
	/** Every event, as sent, in order. */
	sent: any[] = [];
	override receive(message: any): void {
		if (typeof message.event === "string") this.sent.push(message);
		super.receive(message);
	}
	/** What the demo model answers to `text`, once its run is over. */
	async answer(id: number, text: string): Promise<string> {
		const assistant = () => (this.conversations.get(id)?.items ?? []).filter((item: any) => item.kind === "assistant");
		const before = assistant().length;
		await this.call("submit", { id, text });
		await this.until(`answer to ${text}`, () => {
			const conv = this.conversations.get(id);
			return conv !== undefined && !conv.state.busy && assistant().length > before;
		});
		return assistant().at(-1).text as string;
	}
	/** The whole prompt and every tool declaration the model was sent, and what each system message changed. */
	async told(id: number): Promise<{ full: string; history: string }> {
		const full = await this.answer(id, "/system full");
		assert.ok(full.startsWith("FULL\n"), full.slice(0, 200));
		return { full, history: await this.answer(id, "/system history") };
	}
}

/** A document's value as last stored (each write of these is the whole of it, `checkpointWhen`), as text. */
function storedText(kind: string, folder = home, owner?: number): string | undefined {
	const db = new DatabaseSync(join(folder, "session.sqlite"), { readOnly: true });
	try {
		const row = db
			.prepare("SELECT r.content AS text FROM document_revisions r JOIN documents d ON d.id = r.document_id WHERE d.kind = ? AND d.retired_at IS NULL AND (? IS NULL OR d.owner_id = ?) ORDER BY r.document_id DESC, r.seq DESC LIMIT 1")
			.get(JSON.stringify(kind), owner ?? null, owner ?? null) as { text: string } | undefined;
		return row?.text;
	} finally {
		db.close();
	}
}
const storedOthers = () => JSON.stringify(["pi2.projects", "pi2.agents", "pi2.library"].map((kind) => storedText(kind)));

/** The events a new connection is greeted with, up to the `teams` event, the last (4.4). */
async function greeting(): Promise<any[]> {
	const client = await Client.connect(running!, home);
	try {
		await client.until("the teams event", () => client.events.teams);
		return client.sent.slice(0, client.sent.findIndex((one) => one.event === "teams") + 1);
	} finally {
		client.close();
	}
}
/** Each event of two greetings but `teams` the same, byte for byte, in the same order; the first that is not named. */
function sameBesidesTeams(actual: any[], expected: any[], what: string): void {
	const names = (events: any[]) => events.map((one) => one.event).filter((name) => name !== "teams");
	assert.deepEqual(names(actual), names(expected), what);
	// The disk's free space, in the `local` event, is what other programs on the Mac make it: left out of the comparison.
	const steady = (one: any) => (one.event === "local" && one.folder !== undefined ? { ...one, folder: { ...one.folder, free: null } } : one);
	const others = (events: any[]) => events.filter((one) => one.event !== "teams").map(steady);
	const [a, b] = [others(actual), others(expected)];
	for (let n = 0; n < a.length; n++) assert.equal(JSON.stringify(a[n]), JSON.stringify(b[n]), `${what}: the ${a[n].event} event`);
}

/**
 * Write `doc` as `pi2.teams`, with the engine stopped, as no request makes a team: in place of its last stored value,
 * which each write of it stores whole (`checkpointWhen`).
 */
function storeTeams(doc: unknown, folder = home, kind = "pi2.teams"): void {
	const db = new DatabaseSync(join(folder, "session.sqlite"));
	try {
		const changed = db
			.prepare(
				"UPDATE document_revisions SET content = ? WHERE kind = 'base' AND (document_id, seq) = (SELECT r.document_id, max(r.seq) FROM document_revisions r JOIN documents d ON d.id = r.document_id WHERE d.kind = ? AND d.retired_at IS NULL)",
			)
			.run(JSON.stringify(doc), JSON.stringify(kind));
		assert.equal(changed.changes, 1);
	} finally {
		db.close();
	}
}

/** What the engine started last wrote to its log (its standard error), passed on as it comes. */
let logged = "";
/** The engine started again on the same data folder, and a connection to it once it has greeted. */
async function startAgain(folder = home): Promise<Client> {
	logged = "";
	running = spawn(process.execPath, [main], { env: { ...env, PI2_HOME: folder }, stdio: ["ignore", "ignore", "pipe"] });
	running.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
		logged += chunk;
		process.stderr.write(chunk);
	});
	const connected = await Client.connect(running, folder);
	await connected.until("teams", () => connected.events.teams);
	return connected;
}

running = spawn(process.execPath, [main], { env, stdio: ["ignore", "ignore", "inherit"] });
let client = await Client.connect(running, home);
try {
	await client.until("teams", () => client.events.teams);
	assert.deepEqual(client.events.teams, { event: "teams", preview: false, projects: {} });
	const names = client.sent.map((one) => one.event);
	assert.ok(names.indexOf("teams") > names.indexOf("projects"), names.join(" "));
	assert.ok(names.indexOf("teams") > names.indexOf("github"), names.join(" "));
	assert.deepEqual(await client.call("teams.list"), { preview: false, projects: {} });
	step("a new data folder: the teams event, preview off and no project, after the projects' greetings; teams.list the same");

	const shop = join(work, "shop");
	mkdirSync(shop);
	const made = await client.call("projects.create", { folder: shop });
	const scout = (await client.call("projects.addAgent", { projectId: made.id, template: "scout" })).id as string;
	await client.call("conversation.open", { id: made.conversation });
	const before = await client.told(made.conversation);
	assert.ok(JSON.parse(before.full.slice(5)).tools.length > 4);
	assert.equal(storedText("pi2.teams"), undefined, "stored data: no pi2.teams document");
	assert.deepEqual(await client.call("teams.setPreview", { on: false }), {});
	assert.equal(storedText("pi2.teams"), undefined, "stored data: turning off a preview never on stores nothing");
	await assert.rejects(client.call("teams.setPreview", { on: "on" }), { message: "on must be true or false" });
	// told() waits for both replies to finish, but the greeting uses the separately batched usage summary.
	const tokens = client.conversations.get(made.conversation).state.usage.tokens;
	await client.until("usage from both prompt replies", () =>
		client.events.usage?.conversations?.some((row: { id: number; tokens: number }) => row.id === made.conversation && row.tokens === tokens),
	);
	const off = await greeting();
	const others = storedOthers();
	step("stored data: a project made, its conversation answered, the list read and the preview turned off: no pi2.teams document");

	// The preview on, with no team: only the teams event changes.
	assert.deepEqual(await client.call("teams.setPreview", { on: true }), {});
	assert.deepEqual(await client.until("the preview on", () => client.events.teams.preview === true && client.events.teams), { event: "teams", preview: true, projects: {} });
	assert.deepEqual(await client.call("teams.list"), { preview: true, projects: {} });
	assert.equal(JSON.parse(storedText("pi2.teams")!).preview.on, true);
	assert.equal(storedOthers(), others, "stored data: pi2.projects, pi2.agents and pi2.library as they were");
	const on = await greeting();
	sameBesidesTeams(on, off, "wire data: every other event of the greeting, byte for byte");
	assert.deepEqual(on.at(-1), { event: "teams", preview: true, projects: {} });
	step("a project with no teams, the preview on: only the teams event says so; the greeting and the other documents as before");

	assert.deepEqual(await client.call("teams.setPreview", { on: false }), {});
	await client.until("the preview off", () => client.events.teams.preview === false);
	const offAgain = await greeting();
	sameBesidesTeams(offAgain, off, "wire data: the greeting with the preview off again, byte for byte");
	assert.deepEqual(offAgain.at(-1), off.at(-1), "the teams event included");
	assert.equal(storedOthers(), others);
	assert.deepEqual(JSON.parse(storedText("pi2.teams")!), { projects: {}, preview: { on: false, at: JSON.parse(storedText("pi2.teams")!).preview.at } });
	step("the preview off again: the greeting byte for byte as before it was ever on");

	// What the model is told and offered, which answering changes nothing of: the same with the preview on.
	assert.deepEqual(await client.call("teams.setPreview", { on: true }), {});
	await client.until("the preview on", () => client.events.teams.preview === true);
	assert.deepEqual(await client.told(made.conversation), before, "wire data: the orchestrator's prompt and tools, byte for byte");
	assert.deepEqual(await client.call("teams.setPreview", { on: false }), {});
	await client.until("the preview off", () => client.events.teams.preview === false);
	step("a project with no teams, the preview on: the orchestrator's prompt and tools byte for byte as with it off");

	// Leads present in the document, the preview off: written into the store with the engine stopped, as no request makes one.
	await stop(running);
	client.close();
	const web = `t-${randomUUID()}`;
	const withLeads: TeamsDoc = {
		preview: { on: false, at: 1 },
		projects: { [made.id]: { teams: { [web]: { id: web, projectId: made.id, lead: scout, above: made.id, conversation: null, earlier: [], list: "own", withoutAsking: allOn({ merge: false }), madeBy: { kind: "person" }, createdAt: 2, updatedAt: 2 } }, members: { [scout]: web }, news: {} } },
	};
	storeTeams(withLeads);
	client = await startAgain();
	assert.deepEqual(client.events.teams, { event: "teams", preview: false, projects: {} }, "wire data: nothing of the leads");
	assert.deepEqual(await client.call("teams.list"), { preview: false, projects: {} });
	await client.call("conversation.open", { id: made.conversation });
	assert.deepEqual(await client.told(made.conversation), before, "wire data: the orchestrator's prompt and tools, byte for byte");
	assert.deepEqual(await client.call("teams.setPreview", { on: false }), {});
	step("leads present in the document with the preview off: the event, the list, the prompt and tools as before");

	// A conversation of a lead made, and forked, with the preview off: nothing pinned, pi2.teams byte for byte (#1485).
	const teamsBefore = storedText("pi2.teams");
	const { id: ofLead } = await client.call("conversation.create", { agentId: scout });
	const { id: leadFork } = await client.call("conversation.fork", { id: made.conversation, entryId: client.conversations.get(made.conversation).items.at(-1).id });
	assert.equal(typeof ofLead === "number" && typeof leadFork === "number", true);
	assert.equal(storedText("pi2.teams"), teamsBefore, "stored data: pi2.teams as it was");
	step("stored data: a lead's conversation made and a conversation forked with the preview off pin nothing: pi2.teams byte for byte");

	assert.deepEqual(await client.call("teams.setPreview", { on: true }), {});
	const shown = await client.until("the tree", () => client.events.teams.preview === true && client.events.teams);
	assert.deepEqual(Object.keys(shown.projects), [made.id]);
	const row = shown.projects[made.id];
	assert.equal(row.depth, 3);
	assert.equal(row.answerQuestions, false, "the orchestrator's switch, absent: off; the lead's own still holds");
	assert.deepEqual(row.members, { [scout]: web });
	assert.deepEqual(
		row.teams.map((one: any) => [one.id, one.lead, one.level, one.listNow, one.folderNow, one.effective.merge, one.effective.startAgents, one.effective.answerQuestions, one.watcher]),
		[[web, scout, 1, `pi2:${web}`, shop, false, true, true, null]],
	);
	await assert.rejects(client.call("teams.setPreview", { on: false }), { message: PREVIEW_STAYS_ON });
	assert.equal(client.events.teams.preview, true);
	step("the preview on with a lead: the event's row worked out from the project; turning it off refused while the lead is there");

	// No request can make a team setting change yet. Seed one in the typed changes record, then drive both Undo paths.
	const settingsCall = (args: Record<string, unknown>) => client.answer(made.conversation, `/tools ${JSON.stringify([{ name: "project_settings", arguments: args }])}`);
	await settingsCall({ action: "change", changes: { without_asking: { file_work: false } } });
	const seeded = JSON.parse(storedText("pi2.changes")!);
	const changeId = seeded.next++;
	const field = { name: "withoutAsking.merge", before: true, after: false };
	const op = { kind: "team.change", teamId: web, fields: [field] };
	seeded.projects[made.id].push({ id: changeId, at: 2, by: { kind: "person" }, summary: "Narrowed the team's merge switch", op, inverse: { ...op, fields: [{ ...field, before: false, after: true }] } });
	await stop(running);
	client.close();
	storeTeams(seeded, home, "pi2.changes");
	client = await startAgain();
	await client.call("conversation.open", { id: made.conversation });
	await settingsCall({ action: "undo", change: changeId });
	const pending = (await client.call("needs.list", { projectId: made.id })).items as any[];
	const undoCard = pending.find((item) => item.kind === "reach" && item.change?.undoes === changeId);
	assert.ok(undoCard, "the tool's widening Undo card");
	assert.equal(JSON.parse(storedText("pi2.teams")!).projects[made.id].teams[web].withoutAsking.merge, false);
	await client.call("changes.undo", { id: changeId });
	assert.equal(JSON.parse(storedText("pi2.teams")!).projects[made.id].teams[web].withoutAsking.merge, true);
	step("the tool's widening Undo asks without applying; the person's checked Undo applies the switch and records it");
	const { changes: [undoOfChange] } = await client.call("changes.list", { projectId: made.id, limit: 1 });
	await client.call("changes.undo", { id: undoOfChange.id });
	assert.equal(JSON.parse(storedText("pi2.teams")!).projects[made.id].teams[web].withoutAsking.merge, false, "the pending card's before-value holds again");
	const toldOf = () => (client.conversations.get(made.conversation)?.items ?? []).filter((item: any) => item.kind === "marker" && JSON.stringify(item).includes("Narrowed the team's merge switch"));
	const toldBefore = toldOf().length;
	await assert.rejects(client.call("needs.answer", { id: undoCard.id, answer: { kind: "reach", allow: true } }), { message: ASKED_CHANGED }, "the same Undo must still be pending, even when its before-value holds again");
	assert.equal(JSON.parse(storedText("pi2.teams")!).projects[made.id].teams[web].withoutAsking.merge, false);
	// The answer told the conversation that asked, and woke it (changes.ts, `tell`): its run ends before the engine is
	// stopped below, so that none is left to resume there and the greetings compared next are both taken with it idle.
	await client.until("the woken orchestrator's answer, and idle", () => {
		const conv = client.conversations.get(made.conversation);
		const told = toldOf().at(-1);
		return toldOf().length > toldBefore && conv.state.busy === false && conv.items.slice(conv.items.indexOf(told) + 1).some((item: any) => item.kind === "assistant");
	});
	step("an old widening Undo card cannot replay an Undo already taken, even after the setting returns to its before-value");

	// The actual watcher feature (piece 11), registered once in FEATURES and not taken out here as the two fixtures below
	// take it out, on this engine with the preview on (#1381). No kind registered yet supplies a find, so the lead's current
	// conversation is marked as given outside text in the store, with the engine stopped (15.9, reason 3): no tool server,
	// wake-up or provider is reached. The scripted demo model answers.
	await stop(running);
	client.close();
	const marked = JSON.parse(storedText("pi2.teams")!);
	Object.assign(marked.projects[made.id].teams[web], { conversation: ofLead, outsideTextIn: [ofLead] });
	assert.equal(marked.preview.on, true);
	storeTeams(marked);
	client = await startAgain();
	const OUTSIDE = "This conversation has already received text from outside the project.";
	const watcherRow = await client.until("the watcher's row", () => client.events.teams.projects[made.id]?.teams[0]?.watcher ?? undefined);
	assert.deepEqual(watcherRow, { why: [OUTSIDE] }, "the row says why, in piece 11's fixed words");
	assert.deepEqual((await client.call("teams.list")).projects[made.id].teams[0].watcher, { why: [OUTSIDE] });
	await client.call("conversation.open", { id: ofLead });
	const watcherTools = (JSON.parse((await client.told(ofLead)).full.slice(5)).tools as any[]).map((tool) => tool.name);
	assert.ok(watcherTools.includes("propose"), watcherTools.join(" "));
	assert.deepEqual(watcherTools.filter((name) => !["work", "propose", "team", "needs_you"].includes(name)), [], "the allow-list alone: no shell, files or other tool");
	const FORK_HELD = "This conversation holds text from outside the project, so it cannot be forked: a fork would read it with tools.";
	const lastOf = (id: number) => client.conversations.get(id).items.at(-1).id;
	const libraryBefore = storedText("pi2.library");
	await assert.rejects(client.call("conversation.fork", { id: ofLead, entryId: lastOf(ofLead) }), { message: FORK_HELD });
	assert.equal(storedText("pi2.library"), libraryBefore, "stored data: no fork made");
	// The flat control: the orchestrator's conversation, of no team, offered as before and forked as before.
	await client.call("conversation.open", { id: made.conversation });
	const flatTools = (JSON.parse((await client.told(made.conversation)).full.slice(5)).tools as any[]).map((tool) => tool.name);
	assert.ok(!flatTools.includes("propose") && flatTools.length > 4, flatTools.join(" "));
	assert.equal(typeof (await client.call("conversation.fork", { id: made.conversation, entryId: lastOf(made.conversation) })).id, "number");
	step("in a real engine, the preview on: the registered watcher feature makes a marked lead's conversation a watcher, offers it the allow-list alone and refuses its fork; the orchestrator's conversation as before");

	// The same documents with the preview off: nothing of the watcher shown, its conversation still held, the flat one not.
	await stop(running);
	client.close();
	storeTeams({ ...marked, preview: { on: false, at: marked.preview.at } });
	client = await startAgain();
	assert.deepEqual(client.events.teams, { event: "teams", preview: false, projects: {} }, "wire data: nothing of the watcher");
	assert.deepEqual(await client.call("teams.list"), { preview: false, projects: {} });
	await client.call("conversation.open", { id: ofLead });
	await client.call("conversation.open", { id: made.conversation });
	await assert.rejects(client.call("conversation.fork", { id: ofLead, entryId: lastOf(ofLead) }), { message: "Teams are off. Turn on the teams preview to write to this conversation." });
	assert.equal(typeof (await client.call("conversation.fork", { id: made.conversation, entryId: lastOf(made.conversation) })).id, "number");
	step("the preview off: the event and list show nothing of the watcher; its retained conversation is still not forked, the orchestrator's is");

	// A stored team that cannot be read (a restored or damaged document: its switches left out), the preview off.
	await stop(running);
	client.close();
	const { withoutAsking: _, ...unreadableTeam } = withLeads.projects[made.id]!.teams[web]!;
	const damaged = { preview: { on: false, at: 1 }, projects: { [made.id]: { ...withLeads.projects[made.id]!, teams: { [web]: unreadableTeam } } } };
	storeTeams(damaged);
	client = await startAgain();
	const offBefore = await greeting();
	assert.deepEqual(offBefore.at(-1), { event: "teams", preview: false, projects: {} });
	await assert.rejects(client.call("teams.setPreview", { on: true }), { message: PREVIEW_UNREADABLE });
	const offAfter = await greeting();
	sameBesidesTeams(offAfter, offBefore, "the greeting as before");
	assert.deepEqual(offAfter.at(-1), offBefore.at(-1), "the teams event as before: the preview off");
	assert.deepEqual(await client.call("teams.list"), { preview: false, projects: {} });
	assert.equal(storedText("pi2.teams"), JSON.stringify(damaged), "stored data: nothing changed or removed");
	step("a stored team that cannot be read: turning the preview on is refused in words of its own, and nothing changes");

	// The same, with the preview on in the store: an engine that starts so shows nothing of teams, says why, and lets the
	// preview be turned off, which changes nothing else.
	await stop(running);
	client.close();
	storeTeams({ ...damaged, preview: { on: true, at: 1 } });
	client = await startAgain();
	assert.deepEqual(client.events.teams, { event: "teams", preview: false, projects: {} }, "the greeting's event: the preview off");
	await assert.rejects(client.call("teams.list"), { message: PREVIEW_UNREADABLE });
	await assert.rejects(client.call("teams.list"), { message: PREVIEW_UNREADABLE });
	assert.deepEqual(await client.call("teams.setPreview", { on: false }), {});
	assert.deepEqual(await client.call("teams.list"), { preview: false, projects: {} });
	assert.deepEqual((await greeting()).at(-1), { event: "teams", preview: false, projects: {} });
	const after = JSON.parse(storedText("pi2.teams")!);
	assert.equal(after.preview.on, false);
	assert.deepEqual(after.projects, damaged.projects, "stored data: the team that cannot be read is still there, untouched");
	const said = logged.split("\n").filter((line) => line.includes("cannot be read, so they are shown as if the teams preview were off"));
	assert.equal(said.length, 1, said.join("\n"));
	step("an engine started with the preview on and a team that cannot be read: nothing shown, teams.list says why, the log once; turning the preview off is taken and leaves the team stored");

	// Stored data: a data folder where no project was ever made. Its engine stores pi2.projects at its first start (carrying
	// over's record), so what is checked here is that turning the preview on and off leaves it byte for byte; that a
	// commit of the preview with no team to read never opens pi2.projects, where there is none, is the stand-in's step.
	await stop(running);
	client.close();
	client = await startAgain(bare);
	const projectsBefore = storedText("pi2.projects", bare);
	assert.equal(storedText("pi2.teams", bare), undefined);
	assert.deepEqual(await client.call("teams.setPreview", { on: true }), {});
	assert.deepEqual(await client.call("teams.setPreview", { on: false }), {});
	assert.equal(storedText("pi2.projects", bare), projectsBefore, "stored data: pi2.projects as it was");
	const preview = JSON.parse(storedText("pi2.teams", bare)!);
	assert.deepEqual(preview, { projects: {}, preview: { on: false, at: preview.preview.at } }, "pi2.teams holds the preview alone");
	step("stored data: in a data folder with no project, turning the preview on and off leaves pi2.projects as it was, and pi2.teams holds only the preview");
} finally {
	client.close();
	if (running !== undefined) await stop(running);
}

// ---- The seams of main.ts, agentrequests.ts and orchestrator.ts, on a real engine with a feature of this test's own
// (#1462, 15.14). The feature is pushed into FEATURES by a module the engine's Node loads first (`--import`), so that
// nothing of the engine changes for it: it says what each seam handed it in a file, and refuses what a file tells it
// to. Without such a feature, the steps above show the engine as it was, byte for byte.

{
	const seams = mkdtempSync(join(tmpdir(), "pi2-teams-seams-"));
	process.on("exit", () => rmSync(seams, { recursive: true, force: true }));
	const seamsHome = join(seams, "home");
	mkdirSync(seamsHome);
	const shop = join(seams, "shop");
	mkdirSync(shop);
	const notApp = join(seams, "not-app");
	const source = (name: string) => JSON.stringify(pathToFileURL(join(import.meta.dirname, "..", "src", name)).href);
	const preload = join(seams, "feature.mjs");
	writeFileSync(
		preload,
		`import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FEATURES } from ${source("features.ts")};
import { retainedTeamConversation, retainedTeamConversationIn, wireTopCheck, wireWatcher } from ${source("teams.ts")};
import { watchers } from ${source("watchers.ts")};
import { Agents, Library } from ${source("state.ts")};
import { Projects } from ${source("projects.ts")};
const folder = process.env.TEAMS_SEAMS;
const said = (what) => appendFileSync(join(folder, "seen.jsonl"), JSON.stringify(what) + "\\n");
const control = () => { try { return JSON.parse(readFileSync(join(folder, "control.json"), "utf8")); } catch { return {}; } };
const mark = async (tx, id, what) => { const meta = (await tx.doc(Library)).conversations[String(id)]; if (meta !== undefined) meta.title = meta.title + " " + what; };
// This fixture stands in for piece 11's seams itself, so the actual watcher feature, registered once, is taken out of
// FEATURES by its identity before the engine starts; its own wiring would otherwise be refused as a second.
const watcherAt = FEATURES.indexOf(watchers);
if (watcherAt < 0 || FEATURES.indexOf(watchers, watcherAt + 1) >= 0) throw new Error("The actual watcher feature is not in FEATURES exactly once.");
FEATURES.splice(watcherAt, 1);
wireTopCheck(async (tx, projectId, agentId) => { said({ top: agentId, there: (await tx.doc(Agents)).agents[agentId] !== undefined, conversation: (await tx.doc(Projects)).projects[projectId]?.conversation ?? null, role: (await tx.doc(Agents)).agents[agentId]?.role ?? null }); return control().top === agentId ? "The test refuses this orchestrator." : undefined; });
wireWatcher((teamId, tx) => { said({ watcher: teamId, inCommit: tx !== undefined }); return control().watcher === teamId; });
FEATURES.push((host) => {
	const sampled = new Set();
	const parts = {
		start: async () => {
			const work = host.features.flatMap((feature) => feature.tools ?? []).find((tool) => tool.name === "work");
			if (work !== undefined) parts.teamTools = [{ ...work, description: work.description + " (the test's team variant)" }];
		},
		submitGateAppliesIn: async (tx, id) => {
			const change = control().gateChange;
			if (!change || id !== change.id) return true;
			const meta = (await tx.doc(Library)).conversations[String(id)];
			const next = sampled.has(change.stamp);
			sampled.add(change.stamp);
			const applies = meta !== undefined && (next ? change.after : change.before);
			said({ applies, id });
			return applies;
		},
		submitGate: async (tx, conversationId, from, kind, phase) => {
			if (phase === "accept") {
				said({ gate: conversationId, from, kind });
				said({ retainedIn: conversationId, value: await retainedTeamConversationIn(tx, conversationId) });
			}
			if (phase === "preflight") {
				await mark(tx, conversationId, "preflight-only");
				said({ preflightTitle: (await tx.doc(Library)).conversations[String(conversationId)]?.title });
			}
			if (phase === "accept") await mark(tx, conversationId, "gated");
			return control().gate === conversationId && phase === "accept" ? "The test's gate refuses this input." : undefined;
		},
		forkRefusalIn: async (tx, sourceId) => {
			said({ fork: sourceId });
			await mark(tx, sourceId, "forked");
			return control().fork === sourceId ? "The test refuses this fork." : undefined;
		},
		agentSavingIn: async (tx, before, after) => { said({ saving: after.name, before: before === undefined ? null : before.name, there: (await tx.doc(Agents)).agents[after.id]?.name === after.name }); return control().save === after.name ? "The test refuses this save." : undefined; },
		agentDuplicatingIn: async (tx, sourceId, copyId) => { said({ duplicating: sourceId, there: (await tx.doc(Agents)).agents[copyId] !== undefined }); return control().duplicate === sourceId ? "The test refuses this copy." : undefined; },
		deletingAgent: async (id) => { said({ cleaned: id, gone: host.agent(id) === undefined }); },
		agentDeletingIn: async (tx, id) => { said({ deleting: id, there: (await tx.doc(Agents)).agents[id] !== undefined }); return control().delete === id ? "The test refuses this delete." : undefined; },
		narrowTools: async (names, conversationId, read) => { said({ narrow: conversationId, offered: names.includes("work") }); said({ retained: conversationId, value: await retainedTeamConversation(conversationId, read) }); const keep = control().narrow; return Array.isArray(keep) ? new Set(keep) : undefined; },
	};
	return parts;
});
`,
	);
	const peer = standInApp(`#!/bin/sh\nif [ -f ${JSON.stringify(notApp)} ]; then echo '{"app":false,"why":"the test says not the app"}'; else echo '{"app":true,"why":"the stand-in"}'; fi\n`);
	const setControl = (value: Record<string, unknown>) => writeFileSync(join(seams, "control.json"), JSON.stringify(value));
	const seen = (): any[] => (existsSync(join(seams, "seen.jsonl")) ? readFileSync(join(seams, "seen.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
	const seenSince = (count: number) => seen().slice(count);
	let engine: ChildProcess | undefined;
	const start = async () => {
		engine = spawn(process.execPath, ["--import", pathToFileURL(preload).href, main], { env: { ...env, PI2_HOME: seamsHome, PI2_APP_BUNDLE: peer, TEAMS_SEAMS: seams }, stdio: ["ignore", "ignore", "inherit"] });
		const connected = await Client.connect(engine, seamsHome);
		await connected.until("teams", () => connected.events.teams);
		return connected;
	};
	let app = await start();
	try {
		setControl({});
		const made = await app.call("projects.create", { folder: shop });
		const scout = (await app.call("projects.addAgent", { projectId: made.id, template: "scout" })).id as string;
		const forge = (await app.call("projects.addAgent", { projectId: made.id, template: "forge" })).id as string;
		const conv = made.conversation as number;
		await app.call("conversation.open", { id: conv });
		await app.call("conversation.rename", { id: conv, title: "Seams" });
		const titleOf = async () => (await app.until("the conversation in the library", () => app.events.library?.conversations.find((row: any) => row.id === conv))).title as string;
		assert.ok(seen().some((one) => one.saving === "Scout" && one.before === null && one.there), "agentSavingIn, in the commit that makes the agent (projects.addAgent)");

		// What the request is given, with teams not on: the tool as registered, and narrowing asked.
		const first = await app.told(conv);
		const workTool = (told: { full: string }) => (JSON.parse(told.full.slice(5)).tools as any[]).find((tool) => tool.name === "work");
		assert.ok(workTool(first) !== undefined && !JSON.stringify(workTool(first)).includes("the test's team variant"), "where teams are not on, no variant");
		const needsYouOf = (told: { full: string }) => (JSON.parse(told.full.slice(5)).tools as any[]).filter((tool) => tool.name === "needs_you");
		const flatNeedsYou = needsYouOf(first);
		assert.equal(flatNeedsYou.length, 1, "the project's conversation is offered needs_you");
		assert.ok(!JSON.stringify(flatNeedsYou).includes("for_person") && !JSON.stringify(flatNeedsYou).includes("with teams"), "where teams are not on, needs_you as it was");
		assert.ok(seen().some((one) => one.narrow === conv && one.offered), "narrowTools is asked, with the names the request is given");

		// submit and continue: the gate in the commit that takes the input, which its refusal takes back whole.
		let count = seen().length;
		const titleNow = () => app.events.library?.conversations.find((row: any) => row.id === conv)?.title as string | undefined;
		const unmarked = titleNow();
		await app.answer(conv, "Through the gate");
		assert.deepEqual(seenSince(count).filter((one) => one.preflightTitle !== undefined), [{ preflightTitle: `${unmarked} preflight-only` }], "successful preflight made its test write");
		assert.equal(JSON.parse(storedText("pi2.library", seamsHome)!).conversations[conv].title, `${unmarked} gated`, "successful preflight rolled back before acceptance");
		assert.deepEqual(seenSince(count).filter((one) => one.gate !== undefined), [{ gate: conv, from: { person: true }, kind: "submit" }], "the app's own connection is the person");
		assert.equal(await app.until("the title marked", () => (titleNow() === `${unmarked} gated` ? "marked" : undefined), 60_000), "marked", "what the gate wrote in its commit is kept with the input");
		count = seen().length;
		await app.call("continue", { id: conv });
		await app.until("the run over", () => app.conversations.get(conv) !== undefined && !app.conversations.get(conv).state.busy, 60_000);
		assert.deepEqual(seenSince(count).filter((one) => one.gate !== undefined), [{ gate: conv, from: { person: true }, kind: "continue" }], "continue asks it too");
		setControl({ gate: conv });
		const users = () => (app.conversations.get(conv)?.items ?? []).filter((item: any) => item.kind === "user").length;
		const usersBefore = users();
		const titleBefore = await titleOf();
		await assert.rejects(app.call("submit", { id: conv, text: "Refused at the gate" }), { message: "The test's gate refuses this input." });
		await assert.rejects(app.call("continue", { id: conv }), { message: "The test's gate refuses this input." });
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(users(), usersBefore, "nothing of a refused input is taken");
		assert.equal(await titleOf(), titleBefore, "and what the gate wrote in the same commit is taken back with it");
		setControl({});
		writeFileSync(notApp, "");
		const other = await Client.connect(engine!, seamsHome);
		try {
			count = seen().length;
			await other.call("submit", { id: conv, text: "From a script" });
			assert.deepEqual(seenSince(count).filter((one) => one.gate !== undefined), [{ gate: conv, from: { person: false }, kind: "submit" }], "a connection the engine does not take for the app is not the person");
		} finally {
			other.close();
			rmSync(notApp);
		}
		await app.until("the run over", () => !app.conversations.get(conv).state.busy && users() > usersBefore, 60_000);
		for (const method of ["submit", "continue"] as const) {
			const before = users(), marker = await titleOf();
			count = seen().length;
			setControl({ gate: conv, gateChange: { id: conv, stamp: `${method}-promotion`, before: false, after: true } });
			await assert.rejects(app.call(method, { id: conv, text: "Standing changed" }), /The test's gate refuses this input/);
			assert.deepEqual(seenSince(count).filter((one) => one.id === conv).map((one) => one.applies), [false, true]);
			assert.equal(users(), before);
			assert.equal(await titleOf(), marker, "promotion refusal rolls back the acceptance write");
		}
		count = seen().length;
		setControl({ gate: conv, gateChange: { id: conv, stamp: "demotion", before: true, after: false } });
		await app.answer(conv, "Ordinary after demotion");
		assert.deepEqual(seenSince(count).filter((one) => one.id === conv).slice(0, 2).map((one) => one.applies), [true, false]);
		assert.equal(seenSince(count).some((one) => one.gate === conv), false, "a gate no longer applicable writes nothing at acceptance");
		setControl({});
		step("submitGate: asked by submit and continue in the commit that takes the input, told whether it is the person; its refusal takes nothing, and takes back what it wrote");

		// The fork: asked in the fork's own commit, which its refusal ends with nothing copied.
		const entryId = app.conversations.get(conv).items.at(-1).id;
		const conversations = () => app.events.library.conversations.length;
		const before = conversations();
		setControl({ fork: conv });
		const titled = await titleOf();
		await assert.rejects(app.call("conversation.fork", { id: conv, entryId }), { message: "The test refuses this fork." });
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(conversations(), before, "no fork made");
		assert.equal(await titleOf(), titled, "and nothing the check wrote in its commit kept");
		setControl({});
		const { id: forked } = await app.call("conversation.fork", { id: conv, entryId });
		assert.equal(typeof forked, "number");
		assert.ok(seen().filter((one) => one.fork === conv).length >= 2);
		step("forkRefusalIn: asked in the fork's own commit; a refusal there makes no fork and keeps nothing of the commit");

		// An agent's save, duplicate and delete: each asked in its own commit, which a refusal ends.
		setControl({ save: "Forge" });
		await assert.rejects(app.call("agents.save", { agent: { id: forge, name: "Forge", description: "Changed" } }), { message: "The test refuses this save." });
		assert.notEqual(app.events.agents.agents.find((one: any) => one.id === forge).description, "Changed");
		setControl({ duplicate: forge });
		await assert.rejects(app.call("agents.duplicate", { id: forge }), { message: "The test refuses this copy." });
		assert.ok(seen().some((one) => one.duplicating === forge && one.there), "with the copy there, in its commit");
		assert.ok(!app.events.agents.agents.some((one: any) => one.name === "Forge copy"), "no copy made");
		setControl({ delete: forge });
		await assert.rejects(app.call("agents.delete", { id: forge }), { message: "The test refuses this delete." });
		assert.ok(seen().some((one) => one.deleting === forge && one.there), "with the agent still there, in its commit");
		assert.ok(app.events.agents.agents.some((one: any) => one.id === forge), "the agent kept");
		setControl({});
		const { id: copyOfScout } = await app.call("agents.duplicate", { id: scout });
		// The retained reads, asked by the test's feature in each request and each input's commit of this flat project: all
		// false, and no pi2.teams made by them in a data folder that never used teams.
		const retainedSeen = seen().filter((one) => one.retained !== undefined || one.retainedIn !== undefined);
		assert.ok(retainedSeen.some((one) => one.retained === conv) && retainedSeen.some((one) => one.retainedIn === conv), "both reads were asked");
		for (const one of retainedSeen) assert.deepEqual(one.value, { preview: false, lead: false, lookOver: false, marked: false }, JSON.stringify(one));
		assert.equal(storedText("pi2.teams", seamsHome), undefined, "stored data: no pi2.teams document");
		step("retainedTeamConversation and its In, on a real engine: an ordinary conversation of a flat project reads all false, as committed and in the input's commit, and leaves no pi2.teams behind");
		step("agentSavingIn, agentDuplicatingIn and agentDeletingIn: each asked in its request's own commit, and a refusal there changes nothing");

		// Teams on: a lead (Scout) and a member (Forge), with the engine stopped, as no request makes a team yet.
		await app.call("teams.setPreview", { on: true });
		app.close();
		await stop(engine!);
		const web = `t-${randomUUID()}`;
		storeTeams(
			{
				preview: { on: true, at: 1 },
				projects: { [made.id]: { teams: { [web]: { id: web, projectId: made.id, lead: scout, above: made.id, conversation: null, earlier: [], list: "own", withoutAsking: allOn(), madeBy: { kind: "person" }, createdAt: 2, updatedAt: 2 } }, members: { [scout]: web, [forge]: web }, news: {} } },
			},
			seamsHome,
		);
		app = await start();
		await app.until("the team", () => app.events.teams.projects[made.id]);
		// The conversation told the tool before teams were on, and told again now (#1479): the changed declaration comes as
		// one system message that removes the name and adds it again, and the demo model replays it in that order, so the
		// tool is there, once, in its latest form.
		await app.call("conversation.open", { id: conv });
		const changed = await app.answer(conv, "/system full");
		assert.ok(changed.startsWith("FULL\n"), changed.slice(0, 200));
		const declarations = (JSON.parse(changed.slice(5)).tools ?? []) as any[];
		assert.match(JSON.stringify(declarations.find((tool) => tool.name === "work") ?? null), /the test's team variant/, `a tool changed since the conversation was told it is told in its latest form: ${declarations.map((tool) => tool.name).join(", ")}`);
		assert.equal(declarations.filter((tool) => tool.name === "work").length, 1, "and once");
		step("/system full: a tool removed and added again under the same name in one system message is there, in its latest form (#1479)");
		// A conversation begun now: the demo model reads its first tools whole.
		const { id: fresh } = await app.call("conversation.create", { agentId: forge });
		await app.call("conversation.open", { id: fresh });
		const teamed = await app.told(fresh);
		assert.match(JSON.stringify(workTool(teamed)) ?? JSON.stringify(JSON.parse(teamed.full.slice(5)).tools.map((tool: any) => tool.name)), /the test's team variant/, "where teams are on, the variant in place of the tool, under its own name");
		assert.equal((JSON.parse(teamed.full.slice(5)).tools as any[]).filter((tool) => tool.name === "work").length, 1);
		// The real team variant the needs feature registers: needs_you with for_person and its one sentence more, once.
		const teamNeedsYou = needsYouOf(teamed);
		assert.equal(teamNeedsYou.length, 1);
		assert.ok(JSON.stringify(teamNeedsYou[0].parameters ?? teamNeedsYou[0]).includes("for_person"), JSON.stringify(teamNeedsYou));
		assert.ok(teamNeedsYou[0].description.startsWith(`${flatNeedsYou[0].description}\n`) && teamNeedsYou[0].description.endsWith("In a project with teams, give for_person: true when only the person should answer, never a lead for them."), teamNeedsYou[0].description);
		setControl({ narrow: ["work", "read"] });
		const narrowed = await app.told(fresh);
		assert.deepEqual((JSON.parse(narrowed.full.slice(5)).tools as any[]).map((tool) => tool.name).sort(), ["read", "work"], "narrowing applied last, to what the model is offered");
		setControl({});
		step("teamTools and narrowTools in conversationAgent: the variant in place of its tool only where teams are on, then the narrowing, at each request");

		// The pin (#1485, 15.11): a conversation made of a member of a team under the top, and a fork of it, each pinned to that
		// team in the commit that makes it; one of an agent of the top team, and a fork of the orchestrator's, to nothing.
		const pins = () => JSON.parse(storedText("pi2.teams", seamsHome)!).projects[made.id].conversationTeams ?? {};
		assert.equal(pins()[String(fresh)], web, "made: its agent's team");
		const { id: freshFork } = await app.call("conversation.fork", { id: fresh, entryId: app.conversations.get(fresh).items.at(-1).id });
		assert.equal(pins()[String(freshFork)], web, "a fork: its own placement, its agent's team");
		const { id: chat } = await app.call("conversation.create", { chat: true, model: { provider: "demo", modelId: "demo-1" } });
		await app.call("conversation.open", { id: chat });
		await app.answer(chat, "A chat to carry on");
		const { id: continued } = await app.call("chat.continueWithAgent", { id: chat, projectId: made.id, agentId: forge, text: "Carry on" });
		assert.equal(pins()[String(continued)], web, "a chat continued with a member: its agent's team");
		const { id: ofTop } = await app.call("conversation.create", { agentId: copyOfScout });
		await app.call("conversation.open", { id: conv });
		const lastOfConv = await app.until("the orchestrator's conversation", () => app.conversations.get(conv)?.items.at(-1)?.id);
		const { id: topFork } = await app.call("conversation.fork", { id: conv, entryId: lastOfConv });
		assert.deepEqual(pins(), { [fresh]: web, [freshFork]: web, [continued]: web }, `none for the top team (${ofTop}, ${topFork})`);
		step("a conversation made, and one forked, in a team under the top: each pinned to it in its own commit; none of the top team");

		// The top team's check, in the role change's commit (15.3), with the check wired in after it.
		await assert.rejects(app.call("projects.setOrchestrator", { id: made.id, agentId: scout }), { message: "Scout leads a team: it cannot also be the orchestrator." });
		await assert.rejects(app.call("projects.setOrchestrator", { id: made.id, agentId: forge }), { message: "Forge works under Scout: move it to the Orchestrator's team first." });
		setControl({ top: copyOfScout });
		await assert.rejects(app.call("projects.setOrchestrator", { id: made.id, agentId: copyOfScout }), { message: "The test refuses this orchestrator." });
		const conversationBefore = app.events.projects.projects.find((one: any) => one.id === made.id).conversation;
		assert.ok(seen().some((one) => one.top === copyOfScout && one.there), "wireTopCheck's check, in the role change's commit");
		assert.deepEqual(seen().filter((one) => one.top === copyOfScout).map((one) => [one.conversation, one.role]), [[conversationBefore, null]], "before any field of the role change: the project's conversation and the roles as they were");
		assert.equal(app.events.projects.projects.find((one: any) => one.id === made.id).orchestratorId !== copyOfScout, true, "the roles as they were");
		setControl({});
		const roles = await app.call("projects.setOrchestrator", { id: made.id, agentId: copyOfScout });
		assert.equal(typeof roles.conversation, "number", "an agent of the top team becomes the orchestrator");
		step("projects.setOrchestrator: refused for a lead and for a member of a team under the top, and by a check wired in, in the role change's commit; an agent of the top team taken");

		// The feature's own checks in an agent's commits.
		// A refused delete keeps the agent and what features keep for it outside its profile (a stand-in of variables'
		// clean-up here): that clean-up runs only once the delete's commit has succeeded.
		const cleanedBefore = seen().filter((one) => one.cleaned !== undefined).length;
		await assert.rejects(app.call("agents.delete", { id: scout }), { message: "Scout leads a team: remove its team first." });
		assert.ok(app.events.agents.agents.some((one: any) => one.id === scout), "the lead's profile kept");
		assert.equal(seen().filter((one) => one.cleaned !== undefined).length, cleanedBefore, "and nothing cleaned up for it");
		const { id: forgeCopy } = await app.call("agents.duplicate", { id: forge });
		assert.equal((await app.until("the copy in the team", () => app.events.teams.projects[made.id].members[forgeCopy])) as string, web, "a copy of a member is in its team, from the copy's commit");
		setControl({ watcher: web });
		const agentsBefore = app.events.agents.agents.length;
		await assert.rejects(app.call("agents.duplicate", { id: forge }), { message: "Scout is a watcher: it can have no agents or leads under it." });
		assert.equal(app.events.agents.agents.length, agentsBefore, "no copy made into a watcher's team");
		setControl({});
		await app.call("agents.delete", { id: forgeCopy });
		assert.equal(await app.until("the member gone", () => (app.events.teams.projects[made.id].members[forgeCopy] === undefined ? "gone" : undefined)), "gone", "a member deleted leaves its team, in the delete's commit");
		assert.deepEqual(seen().filter((one) => one.cleaned !== undefined).slice(cleanedBefore), [{ cleaned: forgeCopy, gone: true }], "cleaned up once, after the delete's commit");
		step("in a real engine: a lead cannot be deleted, and nothing is cleaned up for it; a member's copy joins its team, refused into a watcher's; a member deleted leaves it, cleaned up after its commit");

		// The request shapes on the Mac's own connection too: exactly {} and exactly { on }, with nothing written.
		await assert.rejects(app.call("teams.list", { projectId: made.id }), { message: TEAMS_LIST_TAKES_NOTHING });
		await assert.rejects(app.call("teams.setPreview", { on: false, projectId: made.id }), { message: SET_PREVIEW_TAKES_ON });
		assert.equal(app.events.teams.preview, true);
		step("teams.list takes exactly {} and teams.setPreview exactly { on } from the Mac's app too");

		// Standing that cannot be read (#1462's read): a members map that is not one, stored with the engine stopped.
		const orchestratorOf = () => app.events.projects.projects.find((one: any) => one.id === made.id).orchestratorId as string;
		const orchestratorBefore = orchestratorOf();
		await app.call("teams.setPreview", { on: true });
		app.close();
		await stop(engine!);
		storeTeams(
			{ preview: { on: true, at: 1 }, projects: { [made.id]: { teams: { [web]: { id: web, projectId: made.id, lead: scout, above: made.id, conversation: null, earlier: [], list: "own", withoutAsking: allOn(), madeBy: { kind: "person" }, createdAt: 2, updatedAt: 2 } }, members: [scout, forge], news: {} } } },
			seamsHome,
		);
		app = await start();
		await app.until("the projects", () => app.events.projects?.projects?.length);
		await assert.rejects(app.call("projects.setOrchestrator", { id: made.id, agentId: forge }), { message: STANDING_UNREADABLE });
		await assert.rejects(app.call("agents.delete", { id: forge }), { message: STANDING_UNREADABLE });
		assert.equal(orchestratorOf(), orchestratorBefore, "the roles as they were");
		assert.ok(app.events.agents.agents.some((one: any) => one.id === forge), "the agent kept");
		step("standing that cannot be read: projects.setOrchestrator and agents.delete refused in fixed words, nothing changed");

		// The pin of a paused team's member, and of a removed team's (#1485's read): a paused team is live, so a conversation
		// made of its member, and a fork of it, are pinned to it; one of a removed team's member is pinned to nothing.
		const webTeam = (extra: Record<string, unknown>) => ({ id: web, projectId: made.id, lead: scout, above: made.id, conversation: null, earlier: [], list: "own", withoutAsking: allOn(), madeBy: { kind: "person" }, createdAt: 2, updatedAt: 2, ...extra });
		const restartWith = async (projectTeams: Record<string, unknown>) => {
			app.close();
			await stop(engine!);
			storeTeams({ preview: { on: true, at: 1 }, projects: { [made.id]: projectTeams } }, seamsHome);
			app = await start();
			await app.until("the projects", () => app.events.projects?.projects?.length);
		};
		const pinsHere = () => JSON.parse(storedText("pi2.teams", seamsHome)!).projects[made.id].conversationTeams ?? {};
		await restartWith({ teams: { [web]: webTeam({ paused: { at: 3, by: "person" } }) }, members: { [scout]: web, [forge]: web }, news: {} });
		const { id: ofPaused } = await app.call("conversation.create", { agentId: forge });
		await app.call("conversation.open", { id: ofPaused });
		await app.answer(ofPaused, "Hello");
		const { id: pausedFork } = await app.call("conversation.fork", { id: ofPaused, entryId: app.conversations.get(ofPaused).items.at(-1).id });
		assert.deepEqual(pinsHere(), { [ofPaused]: web, [pausedFork]: web }, "a paused team's member: made and forked, each pinned");
		await restartWith({ teams: { [web]: webTeam({ removedAt: 3 }) }, members: { [forge]: web }, news: {} });
		const { id: ofRemoved } = await app.call("conversation.create", { agentId: forge });
		assert.equal(Object.hasOwn(pinsHere(), String(ofRemoved)), false, "a removed team's member: none");
		step("a conversation of a paused team's member, made or forked, is pinned to it; one of a removed team's member is not");

		// Membership that cannot be read beside rows that can (#1485's read): the conversation is made, pinned to nothing.
		for (const members of [null, undefined]) {
			await restartWith({ teams: { [web]: webTeam({}) }, ...(members === undefined ? {} : { members }), news: {} });
			const { id: unread } = await app.call("conversation.create", { agentId: forge });
			assert.equal(typeof unread, "number", `members ${String(members)}: made`);
			assert.equal(Object.hasOwn(pinsHere(), String(unread)), false, `members ${String(members)}: pinned to nothing`);
		}
		step("a conversation made where the team's membership cannot be read is made, pinned to nothing");
	} finally {
		app.close();
		if (engine !== undefined) await stop(engine);
		rmSync(seams, { recursive: true, force: true });
	}
}

// ---- Piece 3 (#1373; docs/projects.md 15.11): starting afresh by itself, on the Mac's clock (decision 11), alone

{
	const monday = new Date(2026, 11, 7);
	while (monday.getDay() !== 1) monday.setDate(monday.getDate() + 1);
	const at = (days: number, hour: number, minute = 0) => new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + days, hour, minute).getTime();
	const begun = at(-1, 10);
	assert.equal(freshDue(at(0, 3, 59), "day", begun), false, "not before 04:00");
	assert.equal(freshDue(at(0, 4), "day", begun), true, "at 04:00");
	assert.equal(freshDue(at(0, 9, 30), "day", begun), true, "and at each hour after it that day while it was not begun afresh");
	assert.equal(freshDue(at(0, 9, 30), "day", at(0, 6)), false, "not once begun afresh since that day's 04:00, by pi² or by the person");
	assert.equal(freshDue(at(1, 4), "week", begun), false, "each week: Mondays alone");
	assert.equal(freshDue(at(0, 4), "week", begun), true);
	assert.equal(nextFreshLook(at(0, 2), "day", begun), at(0, 4));
	assert.equal(nextFreshLook(at(0, 4), "day", begun), at(0, 5), "refused at 04:00: tried again at 05:00");
	assert.equal(nextFreshLook(at(0, 23, 30), "day", begun), at(1, 4), "and else the next time");
	assert.equal(nextFreshLook(at(0, 6), "day", at(0, 5)), at(1, 4), "begun afresh today: tomorrow at 04:00");
	assert.equal(nextFreshLook(at(1, 2), "week", begun), at(7, 4), "each week: the next Monday");
	assert.equal(nextFreshLook(at(0, 10), "week", at(0, 4)), at(7, 4));
	assert.equal(freshBySelfLine("Web", "day"), "pi² started this conversation afresh, as the person set Web to each day.");
	step("starting afresh by itself: at 04:00 on a day it is due (each day, or each Monday), each hour after it that day until begun afresh, else the next time");
}

// ---- Piece 3 (#1373; docs/projects.md 15.11): a lead's permanent conversation, on a real engine. A feature of this
// test's own, loaded first as above (`--import`), stands for what a later piece does inside the engine: it makes a team
// and its lead's conversation in one commit (piece 16 will, through `makeLeadConversation`), sets a field of a team
// through `putTeam` (`startsFresh`, piece 16's to set), pins a sub-chat to its parent's team (piece 5's), puts what a
// conversation waits for in `pi2.wakes`, and drives the clock of starting afresh by itself (`tickFresh`). It answers
// each step through a file of the test's folder.

{
	const lead3 = realpathSync(mkdtempSync(join(tmpdir(), "pi2-teams-lead-")));
	process.on("exit", () => rmSync(lead3, { recursive: true, force: true }));
	const leadHome = join(lead3, "home");
	mkdirSync(leadHome);
	const shop = join(lead3, "shop");
	mkdirSync(shop);
	// The project's folder a repository, and the team's a folder in it, so that a lead whose own setting gives each
	// conversation a worktree, with a set-up command, would get both from the ordinary path (#1373's correction 4).
	const webFolder = join(shop, "web");
	mkdirSync(webFolder);
	writeFileSync(join(webFolder, "README"), "Web\n");
	const gitShop = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: shop, stdio: "pipe" });
	gitShop("init", "-q", "-b", "main");
	gitShop("add", ".");
	gitShop("commit", "-q", "-m", "first");
	const setupMark = join(lead3, "set-up-ran");
	const worktreesOf = () => execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: shop, encoding: "utf8" }).split("\n").filter((line) => line.startsWith("worktree ")).length;
	const flatFolder = join(lead3, "flat");
	mkdirSync(flatFolder);
	const source = (name: string) => JSON.stringify(pathToFileURL(join(import.meta.dirname, "..", "src", name)).href);
	const preload = join(lead3, "ops.mjs");
	writeFileSync(
		preload,
		`import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { defineTool, GenerationTask, hook, InboxDoc, LiveDoc } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-durable"))};
import { obj } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-schema"))};
import { FEATURES } from ${source("features.ts")};
import { pinTeamIn, putMember, putTeam, storedTeamIn, teamRecord, Teams, wireWatcher } from ${source("teams.ts")};
import { watchers } from ${source("watchers.ts")};
import { wireProjectSpend } from ${source("projectlimits.ts")};
import { Projects } from ${source("projects.ts")};
import { leadSubmitGate } from ${source("wakeadmission.ts")};
import { removeAgentIn } from ${source("projectagents.ts")};
import { agentRequests } from ${source("agentrequests.ts")};
import { USER_ENTRY_KIND, userContent, userEntryData } from ${source("attachments.ts")};
import { earlierLeadNow, leadConversationMade, makeLeadConversation, nextFreshAt, tickFresh, wireFreshClock } from ${source("orchestrator.ts")};
import { Agents, Library } from ${source("state.ts")};
import { Wakes } from ${source("wakes.ts")};
import { Background } from ${source("background.ts")};
import { Reports, settle } from ${source("reports.ts")};
const folder = process.env.LEAD_OPS;
// The clock of starting afresh by itself: the test's (set by a step, or in a file before the engine starts), else the Mac's.
let driven = null;
const fileClock = () => { try { return JSON.parse(readFileSync(join(folder, "clock.json"), "utf8")).at; } catch { return null; } };
wireFreshClock(() => driven ?? fileClock() ?? Date.now());
let watcher, unreadableStanding;
// This fixture stands in for piece 11's "who is a watcher" itself, so the actual watcher feature, registered once, is
// taken out of FEATURES by its identity before the engine starts; its own wiring would otherwise be refused as a second.
const watcherAt = FEATURES.indexOf(watchers);
if (watcherAt < 0 || FEATURES.indexOf(watchers, watcherAt + 1) >= 0) throw new Error("The actual watcher feature is not in FEATURES exactly once.");
FEATURES.splice(watcherAt, 1);
wireWatcher((teamId) => {
	if (teamId === unreadableStanding) throw new Error("The test's standing read failed.");
	return teamId === watcher;
});
FEATURES.push((host, engine) => {
	const commit = (edit) => engine.harness().commit(edit, engine.context());
	let observed, batches, queuedChecks = 0;
	let delegateRace, raceMark, startTrace, delegateQueue;
	const markDelegate = ({ teamId, removed }) => commit(async (tx) => {
		const row = await storedTeamIn(tx, teamId);
		await putTeam(tx, { ...row, ...(removed ? { removedAt: Date.now() } : { paused: { at: Date.now(), by: "person" } }) });
	});
	const send = host.sendToChat;
	host.sendToChat = async (id, task, ...rest) => {
		if (delegateRace?.at === "input" && task === delegateRace.title) {
			const race = delegateRace;
			delegateRace = undefined;
			if (race.accepted) {
				const chat = await engine.harness().conversation(id, engine.context());
				await chat.submit({ type: "input", content: "Already accepted" }, engine.context());
			} else if (race.attachment) {
				const chat = await engine.harness().conversation(id, engine.context());
				const attachments = [{ kind: "text", name: "note.txt", text: "Fixture attachment" }];
				await chat.submit({ type: "input", content: userContent("", attachments),
					entry: { kind: USER_ENTRY_KIND, data: userEntryData("", attachments) } }, engine.context());
			} else if (race.queued) {
				// A queued input without a run that could place it before the fence reads the inbox.
				delegateQueue = await commit(async (tx) => {
					const inbox = await tx.doc(InboxDoc, id);
					const { id: submission } = await tx.createSubmission({ conversationId: id, type: "input", status: "queued" });
					inbox.items.push({ id: submission, mode: "followUp", content: "Already queued" });
					return JSON.stringify(inbox);
				});
			}
			await markDelegate(race);
		}
		return send(id, task, ...rest);
	};
	const queueGate = Number(process.env.QUEUE_GATE);
	const queueFile = (name) => join(folder, "queue-" + name);
	const ops = {
		delegateRace: (race) => { delegateRace = race; raceMark = undefined; },
		delegateTrace: () => { const recorded = startTrace; startTrace = recorded === undefined ? [] : undefined; return recorded; },
		delegateMarked: async () => { await raceMark; return delegateRace === undefined; },
		delegateQueue: () => delegateQueue,
		inbox: async ({ conversation }) => JSON.stringify(await engine.harness().snapshot(InboxDoc, conversation, engine.context())),
		queueDirect: async ({ conversation, content, inputOrigin }) => {
			const chat = await engine.harness().conversation(conversation, engine.context());
			return (await chat.submit({ type: "input", content, inputOrigin }, engine.context())).id;
		},
		queueClock: ({ projectId, at }) => wireProjectSpend(async (_tx, id) => id === projectId && fileClock() >= at ? 2 : 0),
		queueLimit: ({ projectId, conversation, dailySpend }) => commit(async (tx) => {
			(await tx.doc(Projects)).projects[projectId].settings.limits.dailySpend = dailySpend;
			if (dailySpend !== null) (await tx.doc(Library)).conversations[conversation].allowEverything = true;
		}),
		observeAgentWrites: () => {
			batches = [];
			observed = engine.harness().observeCommits({ advance: ({ changes }) => {
				const kinds = changes.filter((change) => change.type === "document").map((change) => change.record.kind);
				if (kinds.includes("pi2.agents")) batches.push(kinds);
			}, end: () => {} });
		},
		agentWrites: () => { observed?.detach(); return batches; },
		projectAgentOffer: async ({ conversation, tool = "project_agents" }) => (await host.toolRefusal(conversation, tool)) === undefined,
		unreadableStanding: ({ teamId }) => { unreadableStanding = teamId; },
		saveAsFolderMoves: async ({ agent, teamId, folder }) => {
			const gate = new AsyncLocalStorage();
			const harness = engine.harness();
			const original = harness.commit;
			const handler = agentRequests["agents.save"];
			harness.commit = function (...args) {
				if (!gate.getStore()) return original.apply(this, args);
				return gate.exit(async () => {
					await commit(async (tx) => putTeam(tx, { ...(await storedTeamIn(tx, teamId)), folder }));
					return original.apply(this, args);
				});
			};
			try { return await gate.run(true, () => handler({ agent })); }
			finally { harness.commit = original; }
		},
		staleProjectAgentList: async ({ conversation }) => {
			const registration = host.features.flatMap((feature) => feature.tools ?? []).find((tool) => tool.name === "project_agents");
			return (await registration.execute({ action: "list" }, { conversationId: conversation }, engine.context())).output[0].text;
		},
		reportCall: async ({ conversation, action, chats, teamId }) => {
			const tool = host.features.flatMap((feature) => feature.tools ?? []).find((tool) => tool.name === "reports");
			const harness = engine.harness();
			const original = harness.commit;
			const gate = new AsyncLocalStorage();
			const change = () => commit(async (tx) => {
				const row = await storedTeamIn(tx, teamId);
				await putTeam(tx, { ...row, conversation: null, earlier: [...row.earlier, conversation] });
			});
			if (teamId !== undefined && action === "wake") harness.commit = function (...args) {
				if (!gate.getStore()) return original.apply(this, args);
				return gate.exit(async () => { await change(); return original.apply(this, args); });
			};
			try {
				return (await gate.run(true, () => tool.execute({ action, chats, when: "each" }, {
					conversationId: conversation, snapshot: async () => undefined,
					commit: async (edit) => { if (teamId !== undefined && action === "read") await change(); return commit(edit); },
				}, engine.context()))).output[0].text;
			} finally { harness.commit = original; }
		},
		reportWait: ({ submissionId, conversation }) => commit((tx) => settle(tx, submissionId, { by: "wait", conversationId: conversation })),
		queueReportWait: ({ conversation, reports }) => commit(async (tx) => {
			// Model a queue formed before the delivery check; sub_chats wait must recheck even queued reports.
			const wakes = await tx.doc(Wakes);
			wakes.arrived[String(conversation)] = reports.map((row) => ({ key: "report:" + row.submissionId, kind: "subchat",
				ref: String(row.conversationId), label: row.title, ended: "answered", text: row.title, at: row.ended.at, report: row.submissionId }));
		}),
		reportOfChat: async ({ chat, projectId }) => (await engine.harness().snapshot(Reports, engine.context()))?.projects[projectId]?.find((row) => row.conversationId === chat) ?? null,
		retireReportLead: async ({ id, retired }) => { await commit(async (tx) => { const agent = (await tx.doc(Agents)).agents[id]; if (retired) agent.removedAt = Date.now(); else delete agent.removedAt; }); },
		make: async ({ team }) => { const id = await commit(async (tx) => { await putTeam(tx, team); return makeLeadConversation(tx, team.id); }); await leadConversationMade(id); return id; },
		makeAgain: async ({ teamId }) => commit((tx) => makeLeadConversation(tx, teamId)),
		set: async ({ teamId, fields, unset = [] }) => { await commit(async (tx) => { const team = { ...(await storedTeamIn(tx, teamId)), ...fields }; for (const key of unset) delete team[key]; await putTeam(tx, team); }); return null; },
		member: async ({ projectId, agentId, teamId }) => { await commit((tx) => putMember(tx, projectId, agentId, teamId)); return null; },
		removeAgent: async ({ agentId }) => { await commit((tx) => removeAgentIn(tx, agentId)); return null; },
		markCarried: async ({ conversation, template, copy }) => { await commit(async (tx) => { const meta = (await tx.doc(Library)).conversations[String(conversation)]; meta.agentId = template; if (copy === undefined) delete meta.projectAgentId; else meta.projectAgentId = copy; }); return null; },
		subChat: async ({ parent, agentId }) => {
			const agent = host.agent(agentId);
			const change = await host.agentChange(agent, { subChat: true });
			const made = await engine.harness().createConversation({ ownership: { kind: "ownerless" }, agent: change, init: async (tx, id) => {
				const conversations = (await tx.doc(Library)).conversations;
				const projectId = conversations[String(parent)].projectId;
				conversations[String(id)] = { title: "A sub-chat", parent, projectId, agentId, createdAt: Date.now(), updatedAt: Date.now(), access: agent.access };
				await pinTeamIn(tx, projectId, Number(id), { parentId: parent });
			} }, engine.context());
			return Number(made.id);
		},
		wakes: async ({ conversation, woken, why = "cap" }) => { await commit(async (tx) => { const wakes = await tx.doc(Wakes); const at = Date.now(); wakes.arrived[String(conversation)] = [{ key: "test:arrived", kind: "answer", ref: "x", label: "an answer", ended: "answered", text: "It arrived.", at }]; wakes.woken[String(conversation)] = woken.map((ago) => at - ago); if (why !== null) wakes.held[String(conversation)] = { why, since: at }; }); return null; },
		clearWakes: async ({ conversation }) => { await commit(async (tx) => { const wakes = await tx.doc(Wakes); delete wakes.arrived[String(conversation)]; delete wakes.held[String(conversation)]; delete wakes.woken[String(conversation)]; }); return null; },
		wakesOf: async ({ conversations }) => { const doc = await engine.harness().snapshot(Wakes, engine.context()); return Object.fromEntries(conversations.map((id) => [id, { arrived: doc?.arrived[String(id)] ?? null, woken: doc?.woken[String(id)]?.length ?? 0, held: doc?.held[String(id)]?.why ?? null, watching: Object.values(doc?.watching ?? {}).filter((one) => one.conversationId === id).map((one) => ({ kind: one.kind, label: one.label })) }])); },
		freshPending: ({ conversation, backgroundFrom }) => commit(async (tx) => {
			const wakes = await tx.doc(Wakes);
			const live = await tx.doc(LiveDoc, conversation);
			return {
				watches: Object.values(wakes.watching).filter((watch) => watch.conversationId === conversation).length,
				arrivals: wakes.arrived[conversation]?.length ?? 0,
				runningCommands: Object.values((await tx.doc(Background)).running).filter((command) => command.conversationId === backgroundFrom).length,
				run: live.run !== undefined,
			};
		}),
		record: async ({ teamId }) => (await teamRecord(teamId)) ?? null,
		// A pin taken away, as a damaged or older store may have it: a lead is still found by its team's record.
		unpin: async ({ projectId, conversation }) => { await commit(async (tx) => { delete (await tx.doc(Teams)).projects[projectId].conversationTeams[String(conversation)]; }); return null; },
		earlierNow: async ({ conversation }) => (await earlierLeadNow(conversation)) ?? null,
		// The team's folder changed, and Start fresh asked at once, before the engine's other readings have caught up.
		folderThenFresh: async ({ teamId, folder }) => {
			await commit(async (tx) => { await putTeam(tx, { ...(await storedTeamIn(tx, teamId)), folder }); });
			const handler = host.features.find((feature) => feature.handlers?.["teams.startFresh"] !== undefined).handlers["teams.startFresh"];
			return (await handler({ teamId })).conversation;
		},
		// A summary held between its check and its admission (conversation.compact): compact() waits while compact-hold is there,
		// and says so in compact-held. A stand-in for a slow admission, so that a Start fresh can be asked in between.
		holdSummaries: async ({ conversation }) => {
			const proto = Object.getPrototypeOf(await engine.harness().conversation(conversation, engine.context()));
			if (proto.compact.held === undefined) {
				const admit = proto.compact;
				proto.compact = async function (...args) {
					if (existsSync(join(folder, "compact-hold"))) writeFileSync(join(folder, "compact-held"), "");
					while (existsSync(join(folder, "compact-hold"))) await new Promise((resolve) => setTimeout(resolve, 20));
					return admit.apply(this, args);
				};
				proto.compact.held = true;
			}
			writeFileSync(join(folder, "compact-hold"), "");
			return null;
		},
		// An agent's settings naming a folder its project does not have, as they were read before a commit that holds none.
		agentFolder: async ({ agentId, folder: cwd }) => { await commit(async (tx) => { (await tx.doc(Agents)).agents[agentId].cwd = cwd; }); return null; },
		watcher: ({ teamId }) => { watcher = teamId; },
		spend: ({ projectId }) => wireProjectSpend(async (_tx, id) => id === projectId ? 1 : 0),
		clock: async ({ at }) => { driven = at; return null; },
		// The clock set and the hour looked at in one step, so that no timer of the engine's looks at it first.
		tickAt: async ({ at }) => { driven = at; return tickFresh(); },
		armed: async () => nextFreshAt(),
	};
	return {
		...(queueGate ? {
			submitGateAppliesIn: (_tx, id) => id === queueGate,
			submitGate: async (tx, id, from, kind, phase) => {
				if (id !== queueGate) { writeFileSync(queueFile("gate-called-for-flat"), ""); return; }
				if (phase === "queued" && existsSync(queueFile("throw")) && ++queuedChecks === 2) throw new Error("The test's queued gate threw.");
				return leadSubmitGate(tx, id, from, kind, phase);
			},
			hooks: [hook(GenerationTask, { beforeRequest: async (_request, api) => {
				if (api.conversationId !== queueGate || !existsSync(queueFile("hold-request"))) return;
				writeFileSync(queueFile("post-tools"), "");
				while (existsSync(queueFile("hold-request"))) await new Promise((resolve) => setTimeout(resolve, 20));
			} })],
		} : {}),
		tools: [defineTool({ name: "resolved_test_tools", description: "Read the test conversation's resolved tools.", parameters: obj({}),
			execute: async (_args, api, context) => {
				if (existsSync(queueFile("hold"))) writeFileSync(queueFile("waiting"), "");
				while (existsSync(queueFile("hold"))) await new Promise((resolve) => setTimeout(resolve, 20));
				return { output: [{ type: "text", text: JSON.stringify((await api.agent(context)).tools.map((tool) => tool.name)) }] };
			} })],
		toolNames: () => ["resolved_test_tools"],
		start: async () => {
		engine.harness().observeCommits({ advance: ({ changes }) => {
			const kinds = changes.filter((c) => c.type === "document").map((c) => c.record.kind);
			if (startTrace !== undefined && changes.some((c) => c.type === "submission" && c.value.type === "input" && c.value.requestId?.startsWith("delegate:"))) {
				startTrace.push(kinds.includes("pi2.library"));
			}
			const race = delegateRace;
			if (race?.at === "worktree" && changes.some((c) => c.type === "conversation") || race?.at === "setup" && kinds.includes("pi2.worktrees")) {
				delegateRace = undefined;
				raceMark = markDelegate(race);
			}
		}, end: () => {} });
		setInterval(async () => {
			const file = join(folder, "op.json");
			const taken = join(folder, "op.taken.json");
			if (!existsSync(file)) return;
			try { renameSync(file, taken); } catch { return; }
			const { n, op, args } = JSON.parse(readFileSync(taken, "utf8"));
			let out;
			try { out = { n, result: (await ops[op](args)) ?? null }; } catch (error) { out = { n, error: error instanceof Error ? error.message : String(error) }; }
			writeFileSync(join(folder, "out.tmp"), JSON.stringify(out));
			renameSync(join(folder, "out.tmp"), join(folder, "out-" + n + ".json"));
		}, 20).unref();
	} };
});
`,
	);
	/** How long a wait on what this piece sends is given: past it, a change undone fails rather than waits ten minutes. */
	const SOON = 120_000;
	let ops = 0;
	/** One step of the test's feature, in the engine; its answer, or its refusal thrown. */
	const op = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
		const n = ++ops;
		writeFileSync(join(lead3, "op.tmp"), JSON.stringify({ n, op: name, args }));
		renameSync(join(lead3, "op.tmp"), join(lead3, "op.json"));
		const out = join(lead3, `out-${n}.json`);
		for (const started = Date.now(); !existsSync(out); ) {
			if (Date.now() - started > 120_000) throw new Error(`the test's feature did not answer ${name}`);
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		const answered = JSON.parse(readFileSync(out, "utf8"));
		if (answered.error !== undefined) throw new Error(answered.error);
		return answered.result;
	};

	class Lead extends Client {
		items(id: number, kind?: string): any[] {
			return (this.conversations.get(id)?.items ?? []).filter((item: any) => kind === undefined || item.kind === kind);
		}
		state(id: number): any {
			return this.conversations.get(id)?.state;
		}
		row(id: number): any {
			return this.events.library?.conversations.find((row: any) => row.id === id);
		}
		async open(id: number): Promise<void> {
			await this.call("conversation.open", { id });
			await this.until(`conversation ${id} open`, () => this.state(id));
		}
		/** The `project` section the model of conversation `id` is given now. */
		async section(id: number): Promise<string> {
			const said = await this.answer(id, "/system project");
			const found = /<project>\n([\s\S]*?)\n<\/project>/.exec(said);
			assert.ok(found !== null, said);
			return found[1]!;
		}
		/** Sends a message the demo model answers with tool calls, and gives their results once its answer is in. */
		async tools(id: number, text: string, count = 1): Promise<any[]> {
			const before = this.items(id, "tool").length;
			await this.call("submit", { id, text });
			return await this.until(`results of ${text.slice(0, 60)}`, () => {
				const results = this.items(id, "tool");
				if (this.state(id)?.busy !== false || results.length < before + count) return undefined;
				const after = this.items(id).slice(this.items(id).indexOf(results[before + count - 1]!) + 1);
				return after.some((item: any) => item.kind === "assistant") ? results.slice(before, before + count) : undefined;
			});
		}
	}
	const gates = join(lead3, "gates");
	mkdirSync(gates);
	const gate = (name: string) => ({ open: () => writeFileSync(join(gates, name), ""), wait: `until [ -e '${join(gates, name)}' ]; do sleep 0.05; done` });
	let engine: ChildProcess | undefined;
	const notApp = join(lead3, "not-app");
	const queuePeer = standInApp(`#!/bin/sh\nif [ -f ${JSON.stringify(notApp)} ]; then echo '{"app":false,"why":"the test says not the app"}'; else echo '{"app":true,"why":"the stand-in"}'; fi\n`);
	const start = async (preview?: boolean, queueGate?: number) => {
		engine = spawn(process.execPath, ["--import", pathToFileURL(preload).href, main], {
			// The summary gate, closed but for the steps that hold a summary (the demo model then one that thinks).
			env: { ...env, PI2_HOME: leadHome, LEAD_OPS: lead3, PI2_WAKES_PER_HOUR: "3", PI2_DEMO_COMPACTION_GATE: join(lead3, "summary"),
				...(queueGate === undefined ? {} : { QUEUE_GATE: String(queueGate), PI2_APP_BUNDLE: queuePeer }) },
			stdio: ["ignore", "ignore", "inherit"],
		});
		const connected = await Lead.connect(engine, leadHome);
		await connected.until("teams", () => connected.events.teams && connected.events.library && connected.events.agents);
		if (preview !== undefined) assert.equal(connected.events.teams.preview, preview);
		return connected;
	};
	let app = await start();
	try {
		const made = await app.call("projects.create", { folder: shop });
		const projectId = made.id as string;
		const flat = await app.call("projects.create", { folder: flatFolder });
		const orchestrator = app.events.agents.agents.find((one: any) => one.id === app.events.projects.projects.find((row: any) => row.id === projectId).orchestratorId).name as string;
		const forge = (await app.call("projects.addAgent", { projectId, agent: { name: "Forge", access: "full" } })).id as string;
		const web = (await app.call("projects.addAgent", { projectId, agent: { name: "Web", access: "full", delegates: [forge], worktree: true, setup: `touch '${setupMark}'` } })).id as string;
		const pixel = (await app.call("projects.addAgent", { projectId, agent: { name: "Pixel", access: "full" } })).id as string;
		const flatAgent = (await app.call("projects.addAgent", { projectId: flat.id, agent: { name: "Flatty", access: "full" } })).id as string;
		const team = `t-${randomUUID()}`;
		const record = (fields: Partial<Team> = {}): Team => ({ id: team, projectId, lead: web, above: projectId, conversation: null, earlier: [], folder: webFolder, list: "own", withoutAsking: allOn({ merge: false }), madeBy: { kind: "person" }, createdAt: Date.now(), updatedAt: Date.now(), ...fields });

		// The preview off: no lead's conversation can be made, and Start fresh for a team is a team that does not exist.
		await assert.rejects(op("make", { team: record() }), { message: `Unknown team: ${team}` });
		await assert.rejects(app.call("teams.startFresh", { teamId: team }), { message: `Unknown team: ${team}` });
		assert.equal(storedText("pi2.teams", leadHome), undefined, "stored data: nothing of teams written");
		assert.equal(await op("armed"), null, "no timer");
		step("the preview off: a lead's conversation is not made, teams.startFresh answers as for a team not there, nothing is written and no timer is set");

		// ---- 1: made with its team, in one commit
		await app.call("teams.setPreview", { on: true });
		const lc = (await op("make", { team: record() })) as number;
		await op("member", { projectId, agentId: forge, teamId: team });
		const stored = await op("record", { teamId: team });
		assert.equal(stored.conversation, lc, "the team's current conversation");
		assert.deepEqual(stored.earlier, []);
		assert.equal(JSON.parse(storedText("pi2.teams", leadHome)!).projects[projectId].conversationTeams[String(lc)], team, "pinned to its team in the commit that made it");
		await app.open(lc);
		await app.until("its row", () => app.row(lc)?.lead !== undefined, SOON);
		assert.deepEqual([app.row(lc).agentId, app.row(lc).projectId, app.row(lc).title], [web, projectId, ""]);
		assert.equal(app.state(lc).agent.cwd, webFolder, "in the team's folder now");
		assert.deepEqual([worktreesOf(), existsSync(setupMark)], [1, false], "its lead's own worktree setting made no checkout and ran no set-up command");
		await assert.rejects(op("makeAgain", { teamId: team }), { message: "This team has a conversation with its lead already: start afresh from it instead." });
		await assert.rejects(op("make", { team: { ...record(), id: `t-${randomUUID()}`, lead: pixel, above: `t-${randomUUID()}` } }), /Unknown team/);
		step("1: a lead's conversation is made in the commit that makes its team, of its lead, in its folder now, pinned and set as the team's; not twice");

		// ---- 5: library and state read the same pinned team (the contract's named case)
		const { id: worker } = await app.call("conversation.create", { agentId: forge });
		await app.open(worker);
		await app.answer(worker, "A worker's first message.");
		const { id: fork } = await app.call("conversation.fork", { id: worker, entryId: app.items(worker).at(-1).id });
		const sub = (await op("subChat", { parent: worker, agentId: forge })) as number;
		const { id: top } = await app.call("conversation.create", { agentId: pixel });
		const { id: flatOne } = await app.call("conversation.create", { agentId: flatAgent });
		for (const id of [fork, sub, top, flatOne, made.conversation]) await app.open(id);
		const pinnedOn = (id: number) => app.row(id)?.team !== undefined && app.state(id)?.team !== undefined;
		await app.until("each pin read", () => [lc, worker, fork, sub].every(pinnedOn), SOON);
		for (const [id, what] of [[lc, "lead"], [worker, "create"], [fork, "fork"], [sub, "sub-chat"]] as const) {
			assert.equal(app.row(id).team, team, `${what}: library`);
			assert.equal(app.state(id).team, team, `${what}: state, the same pin`);
		}
		assert.deepEqual(app.row(lc).lead, { teamId: team, current: true });
		assert.deepEqual(app.state(lc).lead, { teamId: team, current: true });
		for (const [id, what] of [[worker, "worker"], [fork, "fork"], [sub, "sub-chat"]] as const) assert.ok(!("lead" in app.row(id)) && !("lead" in app.state(id)), `${what}: no lead`);
		for (const [id, what] of [[top, "top"], [flatOne, "flat"], [made.conversation, "the orchestrator's"]] as const) {
			assert.ok(!("team" in app.row(id)) && !("lead" in app.row(id)), `${what}: nothing in library`);
			assert.ok(!("team" in app.state(id)) && !("lead" in app.state(id)), `${what}: nothing in state`);
		}
		step("library and state read the same pinned team: create, fork, lead, worker and sub-chat; no pin on top/flat");

		// ---- 6: the project section's texts
		const leadText = await app.section(lc);
		assert.equal(
			leadText,
			[
				`You are Web, the lead of the Web team of the pi² project “shop”, in ${webFolder}. You answer to ${orchestrator}, and the person may also write to you here; this is your team's one conversation with you.`,
				`Your team is you and the agents you hand work to: Forge. Hand work to your agents with delegate or work (assign). Give work to a lead directly under you with team (message), and tell ${orchestrator} what was done with team (report): only what you report reaches it.`,
				"Your team's work list is kept by pi². Keep it with the work tool, not with scripts or gh of your own.",
				"You may, without asking: start agents, file work, close work, make and change agents, add rules, answer your team's questions for the person. You ask first to: merge, release, go past a limit. What holds for you is your own switch and every one above it, except that answering for the person does not depend on the orchestrator's switch.",
				...(await op("projectAgentOffer", { conversation: lc, tool: "reports" }) ? ["A report from an agent does not wake you; it waits until you read it with reports. Choose otherwise for particular hand-offs with reports."] : []), // 5(c) checks presence and offering separately below.
				"When something happens in your team while you are not answering, pi² tells you at the start of your next turn.",
				"Put a decision that is the person's to them with needs_you and carry on; do not stop to wait for it.",
			].join("\n"),
		);
		const workerText = await app.section(worker);
		assert.equal(
			workerText,
			[`You are Forge, an agent of the Web team of the pi² project “shop”, in ${webFolder}. Web leads your team; ${orchestrator} is the project's orchestrator.`, "Your team's work list is kept by pi². Keep it with the work tool: take what you work on, note progress, and finish it with what was done."].join("\n"),
		);
		await app.open(made.conversation);
		const orchestratorText = await app.section(made.conversation);
		assert.match(orchestratorText, new RegExp(`\\nLeads under you: Web\\. Give them work with team \\(message\\), never with delegate, which hands work only to your own team's agents: Pixel\\.\\nYou may, without asking: `));
		const topText = await app.section(top);
		assert.equal(topText.split("\n")[0], `You are Pixel, an agent of the pi² project “shop”, in ${shop}. ${orchestrator} is its orchestrator.`, "an agent of the top team: 6.1's text");
		const flatText = await app.section(flatOne);
		assert.equal(flatText.split("\n")[0], `You are Flatty, an agent of the pi² project “flat”, in ${flatFolder}. ${app.events.agents.agents.find((one: any) => one.id === app.events.projects.projects.find((row: any) => row.id === flat.id).orchestratorId).name} is its orchestrator.`);
		step("6: the project section for a lead's current conversation, an agent of its team, and the orchestrator's line of leads; 6.1's texts for the top team and a flat project");

		// ---- 3: Start fresh for a lead, refused while it answers, has a message queued, or waits on the person
		const refused = (message: string, params: Record<string, unknown> = { teamId: team }) => assert.rejects(app.call("teams.startFresh", params), { message });
		await refused("Start Fresh needs both a conversation id and a lead id, or neither.", { teamId: team, conversation: lc });
		await refused("Start Fresh needs both a conversation id and a lead id, or neither.", { teamId: team, lead: web });
		await app.call("submit", { id: lc, text: "/ask Which endpoint?" });
		await app.until("its question", () => app.events.inbox?.items?.some((item: any) => item.conversationId === lc));
		await refused("Answer what Web is waiting for first.");
		await refused("Answer what Web is waiting for first.", { teamId: team, conversation: lc, lead: web });
		await app.call("abort", { id: lc });
		await app.until("idle", () => app.state(lc)?.busy === false && !app.events.inbox?.items?.some((item: any) => item.conversationId === lc));
		await app.call("submit", { id: lc, text: "/slow Take your time." });
		await app.until("answering", () => app.state(lc)?.busy === true);
		await refused("Web is answering. Let it finish, or stop it, first.");
		const queued = await app.call("submit", { id: lc, text: "Queued for later.", mode: "followUp" });
		assert.equal(storedText("pi.inbox", leadHome, lc), JSON.stringify([["p", ["items"], 0, 0, [{ id: queued.submissionId, mode: "followUp", content: "Queued for later.", inputOrigin: { person: true } }]]]), "a live lead keeps trusted provenance with the gate registered");
		await refused("Send or take back your queued message first.");
		await app.call("abort", { id: lc });
		await app.until("idle again", () => app.state(lc)?.busy === false && app.state(lc)?.queued?.length === 0);
		await refused("This team's lead has changed. Look at the team again before starting afresh.", { teamId: team, conversation: lc, lead: pixel });
		await refused("This team has a newer conversation with its lead. Start afresh from that one.", { teamId: team, conversation: lc + 1000, lead: web });
		// The person's Start fresh of a paused lead is no Resume: refused while paused, with the pair as shown or without.
		await op("set", { teamId: team, fields: { paused: { at: Date.now(), by: "person" } } });
		await refused("This lead is paused. Resume it first.", { teamId: team, conversation: lc, lead: web });
		await refused("This lead is paused. Resume it first.");
		await op("set", { teamId: team, fields: {}, unset: ["paused"] });
		assert.equal((await op("record", { teamId: team })).conversation, lc, "nothing started");
		step("3: teams.startFresh refused, in this order, while its lead waits on the person, answers, or has a message queued; and for a lead or a conversation not the one confirmed");

		// ---- 10(c): real busy queue, boundary, and restart, with the rule registered only by this fixture.
		const cutoff = Date.now();
		const restartQueue = async (gated: boolean) => {
			app.close();
			await stop(engine!);
			app = await start(true, gated ? lc : undefined);
			if (gated) await op("queueClock", { projectId, at: cutoff });
			await app.open(lc);
		};
		const queueFile = (name: string) => join(lead3, `queue-${name}`);
		const inbox = () => op("inbox", { conversation: lc });
		const setTime = (at: number) => writeFileSync(join(lead3, "clock.json"), JSON.stringify({ at }));
		const status = async (submissionId: number) => (await app.call("submission.get", { id: lc, submissionId })).submission.status;
		const seenInput = (text: string) => app.items(lc, "user").filter((item) => item.text === text).length;
		const setFlag = (file: string) => writeFileSync(file, "");
		const useScript = async (call: (script: Client) => Promise<void>) => {
			setFlag(notApp);
			const script = await Client.connect(engine!, leadHome);
			try { await call(script); } finally { script.close(); rmSync(notApp); }
		};
		await restartQueue(true);
		setTime(cutoff - 1);
		await op("queueLimit", { projectId, conversation: lc, dailySpend: 1 });
		setTime(cutoff);
		await useScript(async (script) => {
			for (const method of ["submit", "continue"]) await assert.rejects(script.call(method, { id: lc, text: "Not accepted" }), /Past the project's limit:/);
		});
		assert.equal(JSON.parse(storedText("pi2.library", leadHome)!).conversations[lc].allowEverything, true, "preflight refused before takeSwitch committed");
		setTime(cutoff - 1);
		const held: { id: number; mode: string; content: string; inputOrigin?: unknown }[] = [];
		setFlag(queueFile("hold"));
		try {
			await app.call("submit", { id: lc, text: "/tool resolved_test_tools {}" });
			await app.until("the boundary is waiting on the tool", () => existsSync(queueFile("waiting")), SOON);
			await assert.rejects(app.call("continue", { id: lc }), /busy/i);
			await useScript(async (script) => {
				for (const mode of ["steer", "followUp"]) {
					const text = `Held ${mode}`;
					const { submissionId: id } = await script.call("submit", { id: lc, text, mode, inputOrigin: { person: true }, person: true });
					assert.equal(await status(id), "queued");
					held.push({ id, mode, content: text, inputOrigin: { person: false } });
				}
			});
			for (const [content, inputOrigin] of [["Old input", undefined], ["Unreadable origin", { person: true, device: { mailbox: "bad" } }]] as const) {
				const id = await op("queueDirect", { conversation: lc, content, inputOrigin });
				held.push({ id, mode: "followUp", content, inputOrigin });
			}
			const { submissionId } = await app.call("submit", { id: lc, text: "From the person" });
			assert.equal(await inbox(), JSON.stringify({ items: [...held, { id: submissionId, mode: "followUp", content: "From the person", inputOrigin: { person: true } }] }), "the inbox stores trusted origin, not request fields");
			setTime(cutoff);
			// Arm only after the first model request reached the tool, so the hook stops the next request.
			setFlag(queueFile("hold-request"));
			rmSync(queueFile("hold"));
			await app.until("the first post-tools model request", () => existsSync(queueFile("post-tools")), SOON);
			assert.equal(await status(submissionId), "queued", "an allowed follow-up waits through the first post-tools model request");
			rmSync(queueFile("hold-request"));
			await app.until("the admitted sibling answered", () => app.state(lc)?.busy === false && seenInput("From the person") === 1, SOON);
			assert.equal(await status(submissionId), "done", "the final boundary placed the follow-up");
			for (const { id, content } of held) {
				assert.equal(await status(id), "queued", `the limit at placement holds: ${content}`);
				assert.equal(seenInput(content), 0);
			}
			assert.equal(await inbox(), JSON.stringify({ items: held }), "held items keep their bytes and order");
			assert.equal(Object.hasOwn(app.items(lc, "user").find((item) => item.text === "From the person"), "inputOrigin"), false);
		} finally {
			rmSync(queueFile("hold"), { force: true });
			rmSync(queueFile("hold-request"), { force: true });
		}
		await refused("Send or take back your queued message first.");
		await op("set", { teamId: team, fields: { paused: { at: cutoff, by: "person" } } });
		const paused = await app.call("submit", { id: lc, text: "Person held by Pause" });
		assert.equal(await status(paused.submissionId), "queued", "queued person input does not clear Pause");
		await restartQueue(true);
		await op("set", { teamId: team, fields: {}, unset: ["paused"] });
		const pendingBeforeScript = await inbox();
		await useScript(async (script) => {
			await assert.rejects(script.call("continue", { id: lc }), /Past the project's limit:/,
				"a stored person origin cannot authorize a live Continue from a script");
		});
		assert.equal(await status(paused.submissionId), "queued");
		assert.equal(await inbox(), pendingBeforeScript);
		await app.call("continue", { id: lc });
		await app.until("stored person origin passed the limit after restart", () => app.state(lc)?.busy === false && seenInput("Person held by Pause") === 1, SOON);
		assert.equal(await status(paused.submissionId), "done");
		const stillQueued = JSON.stringify({ items: held });
		assert.equal(await inbox(), stillQueued, "live Continue after restart cannot lend its origin to queued scripts");
		setTime(cutoff - 1);
		setFlag(queueFile("throw"));
		await assert.rejects(app.call("continue", { id: lc }), { message: "The test's queued gate threw." });
		assert.equal(await inbox(), stillQueued, "an unexpected throw rolls back placement of the first item too");
		for (const { id, content } of held) { assert.equal(await status(id), "queued"); assert.equal(seenInput(content), 0); }
		rmSync(queueFile("throw"));
		await app.call("continue", { id: lc });
		await app.until("the previously held queue is answered", () => app.state(lc)?.busy === false && held.every(({ content }) => seenInput(content) === 1), SOON);
		for (const { id } of held) assert.equal(await status(id), "done");
		await op("queueLimit", { projectId, dailySpend: null });
		rmSync(join(lead3, "clock.json"));
		const { conversation: flatChat } = await app.call("projects.create", { folder: null });
		const flatQueue = async () => {
			await app.open(flatChat);
			rmSync(queueFile("waiting"), { force: true });
			setFlag(queueFile("hold"));
			try {
				await app.call("submit", { id: flatChat, text: "/tool resolved_test_tools {}" });
				await app.until("flat conversation waiting on its tool", () => existsSync(queueFile("waiting")), SOON);
				const { submissionId } = await app.call("submit", { id: flatChat, text: "Flat input" });
				const stored = await op("inbox", { conversation: flatChat }) as string;
				assert.equal(stored, JSON.stringify({ items: [{ id: submissionId, mode: "followUp", content: "Flat input" }] }));
				return stored.replace(`"id":${submissionId}`, '"id":0');
			} finally { rmSync(queueFile("hold"), { force: true }); }
		};
		const withGate = await flatQueue();
		await app.until("flat queue placed", () => app.state(flatChat)?.busy === false, SOON);
		assert.equal(existsSync(queueFile("gate-called-for-flat")), false, "no gate check at preflight, acceptance or queued placement for a never-teamed project");
		await restartQueue(false);
		assert.equal(await flatQueue(), withGate, "except for the generated id, the flat project's inbox bytes match with or without registration");
		await app.until("ungated flat queue placed", () => app.state(flatChat)?.busy === false, SOON);
		step("10(c): stored origin, held at a boundary past the limit, and checked again after restart");

		// ---- Pending state survives Start fresh: what the old conversation waits for moves, for a lead
		const g = gate("sub");
		const [handed] = await app.tools(lc, `/tools ${JSON.stringify([{ name: "delegate", arguments: { agent: "Forge", task: `/timeout 600 ${g.wait}; echo handed`, title: "Gated", wait: false } }])}`);
		assert.equal(handed!.isError, false, handed!.text);
		const gatedChat = handed!.details.conversationId as number;
		const b = gate("background");
		await app.tools(lc, `/tool bash ${JSON.stringify({ command: `${b.wait}; echo done`, background: true, wake: true })}`);
		const asked = await app.tools(lc, `/tool needs_you ${JSON.stringify({ action: "ask", question: "Ship it on Friday?", choices: ["Yes", "No"] })}`);
		const need = /Put to the person as (n\d+)\./.exec(asked[0]!.text)?.[1];
		assert.ok(need !== undefined, asked[0]!.text);
		// Called through the engine where teams are on, needs_you is the variant: its provenance and for_person are kept.
		const reserved = await app.tools(lc, `/tool needs_you ${JSON.stringify({ action: "ask", question: "Rename the repository?", for_person: true })}`);
		const reservedId = /Put to the person as (n\d+)\./.exec(reserved[0]!.text)?.[1];
		assert.ok(reservedId !== undefined, reserved[0]!.text);
		const origins = JSON.parse(storedText("pi2.needs", leadHome)!).origins ?? {};
		assert.deepEqual([origins[need]?.asked, origins[need]?.forPerson, origins[reservedId]?.asked, origins[reservedId]?.forPerson], ["needs_you", undefined, "needs_you", true], JSON.stringify(origins));
		const withdrawn = await app.tools(lc, `/tool needs_you ${JSON.stringify({ action: "withdraw", id: reservedId })}`);
		assert.equal(withdrawn[0]!.text, `Withdrew ${reservedId}. The person no longer sees it.`);
		assert.equal(JSON.parse(storedText("pi2.needs", leadHome)!).origins?.[reservedId], undefined, "its origin goes with it");
		await op("wakes", { conversation: lc, woken: [1_000, 2_000, 3_000, 7_200_000] });
		const before = (await op("wakesOf", { conversations: [lc] }))[lc];
		assert.deepEqual(before.watching.map((one: any) => one.kind).sort(), ["background", "subchat"], JSON.stringify(before));
		const news = JSON.stringify(JSON.parse(storedText("pi2.teams", leadHome)!).projects[projectId].news);
		const { conversation: nc } = await app.call("teams.startFresh", { teamId: team, conversation: lc, lead: web });
		assert.notEqual(nc, lc);
		const after = await op("record", { teamId: team });
		assert.equal(after.conversation, nc);
		assert.deepEqual(after.earlier, [lc], "the old one at the end of earlier");
		const moved = await op("wakesOf", { conversations: [lc, nc] });
		assert.deepEqual({ ...moved[lc], woken: undefined }, { arrived: null, woken: undefined, held: null, watching: [] }, "nothing left to wake the old one (when it was woken stays its history)");
		assert.deepEqual(moved[nc].arrived.map((one: any) => one.key), ["test:arrived"], "what arrived moved");
		assert.equal(moved[nc].woken, 3, "the hour's wakes moved, not older ones");
		assert.equal(moved[nc].held, "cap", "and the hold for the cap");
		assert.deepEqual(moved[nc].watching.map((one: any) => one.kind).sort(), ["background", "subchat"], "the sub-chat's and the background command's watches");
		assert.ok(moved[nc].watching.find((one: any) => one.kind === "background").label.endsWith(", started in your earlier conversation"));
		assert.equal(JSON.stringify(JSON.parse(storedText("pi2.teams", leadHome)!).projects[projectId].news), news, "the team's news untouched, for its state block (piece 14)");
		assert.equal(JSON.parse(storedText("pi2.teams", leadHome)!).projects[projectId].conversationTeams[String(nc)], team, "the new one pinned");
		await app.open(nc);
		await app.until("the roles", () => app.row(lc)?.lead?.current === false && app.row(nc)?.lead?.current === true && app.state(lc)?.lead?.current === false, SOON);
		assert.equal(app.row(nc).freshFrom, lc);
		assert.equal(app.state(nc).agent.cwd, webFolder);
		assert.deepEqual([worktreesOf(), existsSync(setupMark)], [1, false], "nor did the person's Start fresh of it");
		await assert.rejects(app.call("submit", { id: lc, text: "Still there?" }), { message: "This is an earlier conversation with Web. Write in the current one." });
		await assert.rejects(app.call("continue", { id: lc }), { message: "This is an earlier conversation with Web. Write in the current one." });
		assert.ok(app.items(lc).length > 0 && app.row(lc).archivedAt === undefined, "readable, not archived");
		const listing = await app.tools(nc, '/tool sub_chats {"action":"list"}');
		assert.match(listing[0]!.text, new RegExp(`${gatedChat} \\(from your earlier conversation ${lc}\\)`), "sub_chats lists the earlier one's sub-chats");
		await app.call("needs.answer", { id: need, answer: { kind: "decision", choice: "c1" } });
		const wokenFor = (id: number) => app.items(id, "marker").filter((item: any) => JSON.stringify(item).includes("Ship it on Friday?"));
		await app.until("the answer wakes the current conversation", () => wokenFor(nc).length > 0 && app.state(nc)?.busy === false, SOON);
		assert.equal(wokenFor(lc).length, 0, "not the earlier one");
		step("pending state survives Start fresh, for a lead: its sub-chats' and background commands' watches, what arrived, the hour's wakes and the cap's hold move, an answer goes to the current one; the old one stays readable and refuses submit and continue");

		// ---- 1: "earlier" is the team's record's, decided in the commit that takes the input. Input before Start fresh was taken
		// by the current conversation (step 3, refused there while it answered); input after it reaches the commit with the
		// door's checks passed, and is refused there. With its pin taken away, nothing but the team's record says what it is.
		const earlierWords = "This is an earlier conversation with Web. Write in the current one.";
		await op("unpin", { projectId, conversation: lc });
		await app.until("no reading of it left", () => app.row(lc) !== undefined && !("lead" in app.row(lc)) && !("team" in app.row(lc)), SOON);
		const inputsBefore = app.items(lc).length;
		await assert.rejects(app.call("submit", { id: lc, text: "Still there?" }), { message: earlierWords });
		await assert.rejects(app.call("submit", { id: lc, text: "Steer it.", mode: "steer" }), { message: earlierWords });
		await assert.rejects(app.call("continue", { id: lc }), { message: earlierWords });
		await assert.rejects(app.call("conversation.compact", { id: lc }), { message: earlierWords }, "no summary made in it");
		assert.equal(await op("earlierNow", { conversation: lc }), earlierWords, "what Send back asks before it writes");
		assert.equal(await op("earlierNow", { conversation: nc }), null, "the current one takes input");
		assert.equal(app.items(lc).length, inputsBefore, "nothing placed in it");
		step("1: a lead's earlier conversation refuses submit, steer, continue and a summary in the commit, from its team's record, its pin taken away; Send back's check says so");

		// ---- 3: Start fresh refused while a summary of the lead's current conversation is queued or being made
		const summaryGate = join(lead3, "summary");
		const summaryWords = "A summary of this conversation is being made. Let it finish first.";
		const summaries = () => app.items(nc).filter((item: any) => item.details?.compaction?.trigger === "person").length;
		const history = async () => {
			await app.answer(nc, `/compaction-history ${"An old turn to summarize. ".repeat(4_000)}`);
			await app.answer(nc, "A recent turn.");
		};
		await history();
		writeFileSync(summaryGate, "hold");
		await app.call("conversation.compact", { id: nc });
		await app.until("the summary being made", () => existsSync(`${summaryGate}.started`), SOON);
		await refused(summaryWords);
		await refused(summaryWords, { teamId: team, conversation: nc, lead: web });
		rmSync(summaryGate);
		await app.until("summarised", () => summaries() === 1 && app.state(nc)?.compacting === false, SOON);
		assert.equal((await op("record", { teamId: team })).conversation, nc, "nothing started");
		step("3: teams.startFresh refused while a summary of the lead's current conversation is being made");

		// ---- 3: a summary asked for as a Start fresh commits lands in no earlier conversation. The summary is held between its
		// check and its admission (the test's stand-in), and Start fresh asked meanwhile waits its turn, then is refused, the
		// summary being made. Without that turn it would commit, and the summary go into what is then an earlier conversation.
		await history();
		rmSync(`${summaryGate}.started`);
		writeFileSync(summaryGate, "hold");
		await op("holdSummaries", { conversation: nc });
		const summaryAsked = app.call("conversation.compact", { id: nc }).then(
			() => "admitted",
			(error: Error) => error.message,
		);
		await app.until("the summary held before its admission", () => existsSync(join(lead3, "compact-held")), SOON);
		const freshAsked = app.call("teams.startFresh", { teamId: team, conversation: nc, lead: web }).then(
			(made: any) => made.conversation as number,
			(error: Error) => error.message,
		);
		// Time for a Start fresh that does not wait its turn to commit; one that waits is not answered before the release.
		await Promise.race([freshAsked, new Promise((resolve) => setTimeout(resolve, 2_000))]);
		rmSync(join(lead3, "compact-hold"));
		assert.deepEqual(await Promise.all([summaryAsked, freshAsked]), ["admitted", summaryWords], "the summary admitted while the conversation is current, and Start fresh refused while it is made");
		assert.equal((await op("record", { teamId: team })).conversation, nc, "nothing started");
		rmSync(summaryGate);
		await app.until("summarised again", () => summaries() === 2 && app.state(nc)?.compacting === false, SOON);
		rmSync(join(lead3, "compact-held"));
		step("3: a summary asked for while a Start fresh would commit takes its turn: admitted in the current conversation, and the Start fresh refused, never a summary in an earlier conversation");

		// ---- 4: starting afresh by itself, with a driven clock
		const today = new Date();
		const day = (days: number, hour: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + days, hour).getTime();
		assert.equal(await op("armed"), null, "no team set to: no timer");
		await op("clock", { at: day(1, 3) });
		await op("set", { teamId: team, fields: { startsFresh: { every: "day" } } });
		const armed = await (async () => {
			for (let tries = 0; tries < 500; tries++) {
				const at = await op("armed");
				if (at !== null) return at as number;
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			return null;
		})();
		assert.equal(armed, day(1, 4), "the timer is armed for 04:00");
		await app.until("its lead idle", () => app.state(nc)?.busy === false && !app.events.inbox?.items?.some((item: any) => item.conversationId === nc));
		assert.deepEqual(await op("tickAt", { at: day(1, 3) }), [], "nothing before 04:00");
		// The person's Stop on it, and something arrived for it, held by the Stop.
		await op("wakes", { conversation: nc, woken: [], why: "stopped" });
		const [first] = (await op("tickAt", { at: day(1, 4) })) as { teamId: string; conversation: number }[];
		assert.equal(first!.teamId, team);
		const bySelf = first!.conversation;
		await app.open(bySelf);
		await app.until("its first line", () => app.items(bySelf, "marker").some((item: any) => item.text === "pi² started this conversation afresh, as the person set Web to each day."), SOON);
		const kept = (await op("wakesOf", { conversations: [bySelf, nc] })) as Record<string, any>;
		assert.deepEqual([kept[bySelf].held, kept[bySelf].arrived?.map((one: any) => one.key), kept[nc].held], ["stopped", ["test:arrived"], null], "the Stop moved with what it held");
		await new Promise((resolve) => setTimeout(resolve, 500));
		assert.deepEqual([app.items(bySelf, "assistant").length, app.state(bySelf).busy, (await op("wakesOf", { conversations: [bySelf] }))[bySelf].arrived?.length], [0, false, 1], "no turn started: what moved waits");
		await op("clearWakes", { conversation: bySelf });
		assert.deepEqual((await op("record", { teamId: team })).earlier, [lc, nc]);
		const carried = (await op("wakesOf", { conversations: [bySelf] }))[bySelf].watching.find((one: any) => one.kind === "background").label as string;
		assert.equal(carried.split(", started in your earlier conversation").length, 2, `said once, however many times it moved: ${carried}`);
		await app.call("submit", { id: bySelf, text: "/ask Shall I?" });
		await app.until("its question", () => app.events.inbox?.items?.some((item: any) => item.conversationId === bySelf));
		assert.deepEqual(await op("tickAt", { at: day(2, 4) }), [{ teamId: team, refused: "Answer what Web is waiting for first." }], "refused at 04:00");
		assert.deepEqual(await op("tickAt", { at: day(2, 5) }), [{ teamId: team, refused: "Answer what Web is waiting for first." }], "tried again at 05:00");
		const question = app.events.inbox.items.find((item: any) => item.conversationId === bySelf);
		await app.call("inbox.answer", { id: question.id, text: "Yes." });
		await app.until("idle", () => app.state(bySelf)?.busy === false && !app.events.inbox?.items?.some((item: any) => item.conversationId === bySelf));
		const [retried] = (await op("tickAt", { at: day(2, 6) })) as { teamId: string; conversation: number }[];
		assert.equal(typeof retried!.conversation, "number", "and started at 06:00, once nothing holds it");
		assert.deepEqual((await op("record", { teamId: team })).earlier, [lc, nc, bySelf]);
		// ---- 5: the person's Start fresh crossing 04:00: begun at 03:59, it is due at 04:00; begun at 04:30, not that day.
		const minutes = 60_000;
		await op("clock", { at: day(3, 3) + 59 * minutes });
		const { conversation: crossing } = await app.call("teams.startFresh", { teamId: team });
		// Something arrived for it, held by nothing: started afresh by itself, pi² does not hand it over (4a).
		await op("wakes", { conversation: crossing, woken: [], why: null });
		const [crossed] = (await op("tickAt", { at: day(3, 4) })) as { conversation?: number }[];
		assert.equal(typeof crossed?.conversation, "number", "begun by the person at 03:59: started afresh at 04:00");
		await app.open(crossed!.conversation!);
		await new Promise((resolve) => setTimeout(resolve, 500));
		assert.deepEqual(
			[app.items(crossed!.conversation!, "assistant").length, (await op("wakesOf", { conversations: [crossed!.conversation!] }))[crossed!.conversation!].arrived?.length],
			[0, 1],
			"nothing handed over by pi²: it waits, held by nothing",
		);
		await op("clearWakes", { conversation: crossed!.conversation! });
		// Drain the gated work on this lead before making the conversation for the restart check. The last arrival can
		// disappear in the commit that starts its wake turn, while the app still says idle. Read both in the same commit;
		// stopping before that turn ends would leave a run for the new engine to resume at the first scheduled look.
		g.open();
		b.open();
		const settled = { watches: 0, arrivals: 0, runningCommands: 0, run: false };
		let pending;
		for (let tries = 0; tries < 6_000; tries++) {
			pending = await op("freshPending", { conversation: crossed!.conversation!, backgroundFrom: lc });
			if (Object.values(pending).every((value) => value === 0 || value === false)) break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.deepEqual(pending, settled, "gated work and any resulting wake turn settled before making the restart fixture");
		await op("clock", { at: day(3, 4) + 30 * minutes });
		const { conversation: beforeStart } = await app.call("teams.startFresh", { teamId: team });
		assert.deepEqual(await op("tickAt", { at: day(3, 5) }), [], "begun by the person at 04:30: not again that day");
		// ---- 5: an engine started at 04:00 looks at that hour once, at once, not first at 05:00.
		const scheduled = await op("record", { teamId: team });
		assert.equal(scheduled.conversation, beforeStart);
		assert.deepEqual(scheduled.startsFresh, { every: "day" });
		assert.equal(await op("armed"), day(4, 4), "the next look is at 04:00 the next day");
		app.close();
		await stop(engine!);
		writeFileSync(join(lead3, "clock.json"), JSON.stringify({ at: day(4, 4) }));
		app = await start(true);
		const atStart = await (async () => {
			for (let tries = 0; tries < 3_000; tries++) {
				const now = (await op("record", { teamId: team })).conversation as number;
				if (now !== beforeStart) return now;
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			return beforeStart;
		})();
		assert.notEqual(atStart, beforeStart, "started afresh by itself as the engine started at 04:00");
		rmSync(join(lead3, "clock.json"));
		await op("clock", { at: null });
		await op("set", { teamId: team, fields: {}, unset: ["startsFresh"] });
		await (async () => {
			for (let tries = 0; tries < 500 && (await op("armed")) !== null; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
		})();
		assert.equal(await op("armed"), null, "the setting cleared: no timer");
		step("4, 5: a lead set to start afresh each day is started at 04:00 by pi², with its line; refused while it waits on the person, tried again each hour, started once it can; the person's Start fresh just before 04:00 is started afresh at 04:00, one just after is not; an engine started at 04:00 looks at that hour at once; no timer without the setting");

		// ---- 4: the folder read in the commit that makes the new conversation
		const movedFolder = join(shop, "web-moved");
		mkdirSync(movedFolder);
		const inMoved = (await op("folderThenFresh", { teamId: team, folder: movedFolder })) as number;
		await app.open(inMoved);
		assert.equal(app.state(inMoved).agent.cwd, movedFolder, "the team's folder as the commit held it");
		step("4: Start fresh puts the new conversation in the team's folder as its own commit reads it, changed just before");

		// ---- 4: no folder as the commit holds it is no folder, as for the orchestrator of a project in none; never one read before
		const loose = await app.call("projects.create", { folder: null });
		const rover = (await app.call("projects.addAgent", { projectId: loose.id, agent: { name: "Rover", access: "full" } })).id as string;
		await op("agentFolder", { agentId: rover, folder: flatFolder });
		await app.until("its settings read", () => app.events.agents.agents.find((one: any) => one.id === rover)?.cwd === flatFolder, SOON);
		await app.open(loose.conversation);
		const noFolder = app.state(loose.conversation).agent.cwd;
		assert.notEqual(noFolder, flatFolder);
		const roverTeam = `t-${randomUUID()}`;
		const rc = (await op("make", { team: { ...record(), id: roverTeam, projectId: loose.id, lead: rover, above: loose.id, folder: undefined } })) as number;
		await app.open(rc);
		assert.equal(app.state(rc).agent.cwd, noFolder, "made in no folder, as the orchestrator's");
		const { conversation: rf } = await app.call("teams.startFresh", { teamId: roverTeam });
		await app.open(rf);
		assert.equal(app.state(rf).agent.cwd, noFolder, "started afresh in no folder, as the orchestrator's");
		step("4: a lead's conversation made, and started afresh, where the commit holds no folder is in none, as a project's orchestrator in no folder is; not in the folder its agent's settings named");

		// ---- With the preview off, what was made stays, and nothing of it is sent, refused or timed here
		await op("set", { teamId: team, fields: { startsFresh: { every: "day" } } });
		app.close();
		await stop(engine!);
		const doc = JSON.parse(storedText("pi2.teams", leadHome)!);
		storeTeams({ ...doc, preview: { on: false, at: 1 } }, leadHome);
		app = await start(false);
		for (const id of [lc, retried!.conversation, worker, fork]) await app.open(id);
		await app.until("rows", () => app.row(lc) && app.row(retried!.conversation));
		await new Promise((resolve) => setTimeout(resolve, 300));
		for (const id of [lc, retried!.conversation, worker, fork]) {
			assert.ok(!("lead" in app.row(id)) && !("team" in app.row(id)), `library ${id}`);
			assert.ok(!("lead" in app.state(id)) && !("team" in app.state(id)), `state ${id}`);
		}
		assert.equal(await op("armed"), null, "no timer with the preview off");
		await assert.rejects(app.call("teams.startFresh", { teamId: team }), { message: `Unknown team: ${team}` });
		await app.open(worker);
		assert.equal((await app.section(worker)).split("\n")[0], `You are Forge, an agent of the pi² project “shop”, in ${shop}. ${orchestrator} is its orchestrator.`, "6.1's text");
		step("the preview off with leads stored: no lead or team on library or state, no timer, teams.startFresh as for a team not there, 6.1's texts; an earlier lead conversation is piece 21's to fence");
		assert.equal(await op("projectAgentOffer", { conversation: (await op("record", { teamId: team })).conversation }), false);
		assert.doesNotMatch(await app.section(retried!.conversation), /project_agents/);
		assert.equal(await op("projectAgentOffer", { conversation: retried!.conversation, tool: "reports" }), false);
		assert.doesNotMatch(await app.section(retried!.conversation), /with reports/);
		step("5(c) offering: not a lead's conversation with the preview off, and no reports line");
		step("5(b) offering: an otherwise-current lead does not get project_agents with the preview off");

		// A team, and one under it, each with its conversation: the one above removed, neither is active, in the commit too.
		await app.call("teams.setPreview", { on: true });
		const api = (await app.call("projects.addAgent", { projectId, agent: { name: "Api", access: "full" } })).id as string;
		const under = `t-${randomUUID()}`;
		const ac = (await op("make", { team: { ...record(), id: under, lead: api, above: team, folder: undefined } })) as number;
		await app.open(ac);
		await app.until("its lead row", () => app.row(ac)?.lead?.current === true, SOON);
		// A team beside them that stays, so that teams stay on for the project.
		await op("make", { team: { ...record(), id: `t-${randomUUID()}`, lead: pixel, folder: undefined } });
		await op("set", { teamId: team, fields: { removedAt: Date.now() } });
		await app.until("no lead any more", () => app.row(ac) !== undefined && !("lead" in app.row(ac)) && !("team" in app.row(ac)) && !("lead" in app.state(ac)), SOON);
		// Its lead deleted for good, which a removed team's may be: still a team not there, never its lead's words.
		await app.call("agents.delete", { id: web });
		await assert.rejects(app.call("teams.startFresh", { teamId: under }), { message: `Unknown team: ${under}` });
		await assert.rejects(app.call("teams.startFresh", { teamId: under, conversation: ac, lead: api }), { message: `Unknown team: ${under}` });
		await assert.rejects(app.call("teams.startFresh", { teamId: team }), { message: `Unknown team: ${team}` });
		assert.equal((await op("record", { teamId: under })).conversation, ac, "nothing started");
		step("a team removed, and one under it: neither's conversation is a lead's on library or state, and teams.startFresh answers as for a team not there");

		// ---- Piece 5(a): the same engine fixtures, in a project that has had no team until now.
		const root = flat.conversation as number;
		const dept = flat.id as string;
		const add = async (name: string, delegates: string[] = []) => (await app.call("projects.addAgent", { projectId: dept, agent: { name, delegates, access: "full" } })).id as string;
		const deptWorker = await add("Builder", [flatAgent]);
		const makerTemplate = (await app.call("agents.save", { agent: { name: "Maker", access: "full" } })).id as string;
		const ownWorker = (await app.call("projects.addAgent", { projectId: dept, template: makerTemplate })).id as string;
		await app.call("agents.save", { agent: { id: ownWorker, name: "Maker", delegates: [deptWorker, flatAgent] } });
		const shopLead = await add("Shop Lead", [ownWorker]);
		const otherLead = await add("API");
		const setProject = (settings: object) => app.call("projects.set", { id: dept, settings });
		const delegateTo = (id: number, agent: string, title: string, options = {}) => app.tools(id, `/tools ${JSON.stringify([{ name: "delegate", arguments: { agent, title, task: title, ...options } }])}`).then(([result]) => result);
		const storedKids = (id: number) => Object.entries(JSON.parse(storedText("pi2.library", leadHome)!).conversations as Record<string, Meta>).filter(([, meta]) => meta.parent === id);
		await app.open(root);
		await setProject({ withoutAsking: { startAgents: true } });
		await op("delegateTrace");
		assert.match((await delegateTo(root, "Builder", "Flat as before")).text, /You said: "Flat as before"/);
		assert.deepEqual(await op("delegateTrace"), [false, false], "flat input admissions/settlement must not write Library in their commit");
		const flatChild = Number(storedKids(root).find(([, meta]) => meta.title === "Flat as before")![0]);
		const [flatContinued] = await app.tools(root, `/continue ${flatChild}: Flat continue as before`);
		assert.match(flatContinued.text, /You said: "Flat continue as before"/);
		assert.equal(JSON.parse(storedText("pi2.teams", leadHome)!).projects[dept], undefined, "a flat delegate stores no Teams data");
		step("5(a): a project that never had a team starts and continues sub-chats as before, without writing Teams data");
		const shopTeam = `t-${randomUUID()}`;
		const apiTeam = `t-${randomUUID()}`;
		const local = (await op("make", { team: record({ id: shopTeam, projectId: dept, lead: shopLead, above: dept, folder: undefined }) })) as number;
		await op("make", { team: record({ id: apiTeam, projectId: dept, lead: otherLead, above: shopTeam, folder: undefined }) });
		for (const agentId of [deptWorker, ownWorker]) await op("member", { projectId: dept, agentId, teamId: shopTeam });
		await app.open(local);
		const { id: own } = await app.call("conversation.create", { agentId: ownWorker });
		await app.open(own);
		const { id: retainedCaller } = await app.call("conversation.create", { agentId: ownWorker });
		await app.open(retainedCaller);
		const ownedTopChild = await op("subChat", { parent: retainedCaller, agentId: flatAgent });
		const switchTo = (value: boolean) => op("set", { teamId: shopTeam, fields: { withoutAsking: allOn({ startAgents: value, passLimits: false }) } });
		const approvals = () => app.events.inbox?.items?.find((item: any) => item.conversationId === local && item.projectSwitch === "startAgents");
		const approve = (item: any) => app.call("inbox.decide", { id: item.id, decision: "once" });
		const switchAsk = (pending: Promise<any>) => Promise.race([app.until("the team's startAgents approval", approvals), pending.then((result) => { throw new Error(`No team switch ask: ${result.text}`); })]);
		const failures: string[] = [...correctionFailures];
		const check = async (name: string, test: () => Promise<void>) => {
			try { await test(); step(`5(a): ${name}`); }
			catch (error) { const line = `${name}: ${(error as Error).message}`; failures.push(line); console.log(`FAIL 5(a): ${line}`); }
		};
		await check("a cross-team name is refused with its team's name", async () => {
			const result = await delegateTo(root, "API", "Not from the top");
			assert.equal(result.text, 'Unknown agent "API". Available: Flatty. API belongs to the API team: message its lead with team.');
			assert.ok(!storedKids(root).some(([, meta]) => meta.title === "Not from the top"));
		});
		await check("a lead can delegate to its own team's agent even if it does not name it", async () => {
			assert.match((await delegateTo(local, "Builder", "From our lead")).text, /You said: "From our lead"/);
		});
		await check("a worker's out-of-team delegate is not offered", async () => {
			const section = await app.answer(own, "/system agents");
			assert.match(section, /- Builder:/);
			assert.doesNotMatch(section, /- Flatty:/);
		});
		await check("a watcher is offered neither delegate nor sub_chats", async () => {
			await op("watcher", { teamId: shopTeam });
			try {
				const { full } = await app.told(local);
				const names = JSON.parse(full.slice(5)).tools.map((tool: any) => tool.name);
				assert.ok(!names.includes("delegate") && !names.includes("sub_chats"), JSON.stringify(names));
			} finally { await op("watcher"); }
		});
		await check("a caller cannot continue a sub-chat whose agent is now in another team", async () => {
			const [result] = await app.tools(root, `/continue ${flatChild}: Not after the move`);
			assert.match(result.text, /permission changed/);
		});
		await switchTo(false);
		await check("startAgents off in the lead's team asks even with the top on; the child inherits its parent's pin", async () => {
			const pending = delegateTo(local, "Builder", "Approved by the person");
			const item = await switchAsk(pending);
			assert.equal(item.question, "Start a new sub-chat with Builder, “Approved by the person”.");
			await approve(item);
			assert.match((await pending).text, /You said: "Approved by the person"/);
			const [child] = storedKids(local).find(([, meta]) => meta.title === "Approved by the person")!;
			assert.equal(JSON.parse(storedText("pi2.teams", leadHome)!).projects[dept].conversationTeams[child], shopTeam);
		});
		await check("a target moved after the switch ask is refused in the writing commit", async () => {
			const targetMoved = delegateTo(local, "Builder", "Moved while asking");
			const card = await switchAsk(targetMoved);
			await op("member", { projectId: dept, agentId: deptWorker, teamId: dept });
			try {
				await approve(card);
				assert.match((await targetMoved).text, /The project's permission changed/);
				assert.ok(!storedKids(local).some(([, meta]) => meta.title === "Moved while asking"));
			} finally { await op("member", { projectId: dept, agentId: deptWorker, teamId: shopTeam }); }
		});
		await switchTo(true);
		await check("a switch let through at first must still hold at the write", async () => {
			await app.call("conversation.configure", { id: local, access: "ask" });
			try {
				const args = { agent: "Builder", task: "Switch changed", title: "Switch changed", worktree: "never-made" };
				const running = app.tools(local, `/tools ${JSON.stringify([{ name: "delegate", arguments: args }])}`);
				const item = await Promise.race([
					app.until("the worktree approval after the switch let through", () => app.events.inbox?.items?.find((item: any) => item.conversationId === local && item.question?.startsWith("Make a git worktree"))),
					running.then(([result]) => { throw new Error(`No worktree approval: ${result.text}`); }),
				]);
				await switchTo(false);
				await approve(item);
				const [result] = await running;
				assert.match(result.text, /The project's permission changed/);
				assert.ok(!storedKids(local).some(([, meta]) => meta.title === "Switch changed"));
			} finally {
				await switchTo(true);
				await app.call("conversation.configure", { id: local, access: "full" });
			}
		});
		const fenceMark = join(lead3, "delegate-setup");
		const fenceWorker = await add("Fence Worker");
		await app.call("agents.save", { agent: { id: fenceWorker, name: "Fence Worker", setup: `touch '${fenceMark}'` } });
		await op("agentFolder", { agentId: fenceWorker, folder: shop });
		await op("member", { projectId: dept, agentId: fenceWorker, teamId: shopTeam });
		for (const [at, wait, removed] of [["worktree", true, false], ["setup", true, false], ["input", true, false], ["input", false, true]] as const) {
			await check(`10(d) fence at ${at}, ${wait ? "waited" : "detached"}`, async () => {
				const title = `Fenced ${at} ${wait}`;
				const branch = `fence-${at}`;
				const before = worktreesOf();
				await op("delegateRace", { at, teamId: shopTeam, title, removed });
				try {
					const result = await delegateTo(local, "Fence Worker", title, { wait, ...(at === "input" ? {} : { worktree: branch }) });
					assert.equal(await op("delegateMarked"), true);
					assert.equal(worktreesOf(), before + Number(at === "setup"), `10(d) checkout dispatch at ${at}`);
					if (at !== "input") assert.equal(existsSync(fenceMark), false, "10(d) setup was not dispatched");
					assert.equal(result.text, PERMISSION_CHANGED, `10(d) refusal at ${at}`);
					const [id, meta] = storedKids(local).find(([, each]) => each.title === title)!;
					assert.ok(meta.archivedAt !== undefined && meta.deleted !== true && meta.subChatTask === undefined);
					if (at === "setup") assert.equal(JSON.parse(storedText("pi2.worktrees", leadHome)!).conversations[id].branch, branch);
					await app.open(Number(id));
					assert.deepEqual(app.items(Number(id), "user"), []);
					if (at === "setup") assert.deepEqual(app.items(Number(id), "setup"), []);
				} finally { await op("set", { teamId: shopTeam, fields: {}, unset: ["paused", "removedAt"] }); }
			});
		}
		await check("10(d) refuses without archiving a child with accepted input or a continuation", async () => {
			const title = "Already has input";
			await op("delegateRace", { at: "input", teamId: shopTeam, title, accepted: true });
			try { assert.equal((await delegateTo(local, "Builder", title)).text, PERMISSION_CHANGED); }
			finally { await op("set", { teamId: shopTeam, fields: {}, unset: ["paused"] }); }
			const child = Number(storedKids(local).find(([, meta]) => meta.title === title)![0]);
			const continuation = "Do not start continuation";
			const existing = await op("subChat", { parent: local, agentId: deptWorker });
			await op("delegateRace", { at: "input", teamId: shopTeam, title: continuation });
			try { assert.ok((await delegateTo(local, "Builder", continuation, { chat: existing })).text.includes(PERMISSION_CHANGED)); }
			finally { await op("set", { teamId: shopTeam, fields: {}, unset: ["paused"] }); }
			for (const id of [child, existing]) {
				const meta = storedKids(local).find(([key]) => Number(key) === id)![1];
				assert.equal(meta.archivedAt, undefined);
				assert.notEqual(meta.deleted, true);
			}
			await app.open(existing);
			assert.deepEqual(app.items(existing, "user"), []);
			await app.open(child);
			assert.deepEqual(app.items(child, "user").map((item) => item.text), ["Already accepted"]);
		});
		for (const input of ["attachment", "queued"] as const) {
			await check(`10(d) refusal keeps a child with only ${input} input`, async () => {
				const title = `Only ${input} input`;
				await op("delegateRace", { at: "input", teamId: shopTeam, title, [input]: true });
				try {
					assert.equal((await delegateTo(local, "Builder", title)).text, PERMISSION_CHANGED);
					const [key, meta] = storedKids(local).find(([, each]) => each.title === title)!;
					assert.equal(meta.archivedAt, undefined, `10(d) ${input}-only child stays open`);
					assert.notEqual(meta.deleted, true);
					const child = Number(key);
					await app.open(child);
					const users = app.items(child, "user");
					if (input === "attachment") {
						assert.deepEqual(users.map((item) => [item.text, item.attachments?.map((file: any) => file.name)]), [["", ["note.txt"]]]);
					} else {
						assert.deepEqual(users, [], "no queued input was placed");
						const before = await op("delegateQueue");
						assert.equal(JSON.parse(before).items.length, 1);
						assert.equal(await op("inbox", { conversation: child }), before);
					}
				} finally { await op("set", { teamId: shopTeam, fields: {}, unset: ["paused"] }); }
			});
		}
		await op("member", { projectId: dept, agentId: fenceWorker, teamId: apiTeam });
		await op("spend", { projectId: dept });
		await setProject({ limits: { dailySpend: 0.01, planShare: null }, withoutAsking: { passLimits: false } });
		const limitCard = async (title: string) => {
			assert.match((await delegateTo(local, "Builder", title)).text, /Not started:/);
			return app.until(`the limit card for ${title}`, () => app.events.needs?.items?.find((item: any) => item.kind === "limit" && item.start.title === title));
		};
		const startAnyway = (card: any) => app.call("needs.answer", { id: card.id, answer: { kind: "limit", start: true } });
		await check("Start Anyway makes the same pinned child", async () => {
			const card = await limitCard("Held but allowed");
			await startAnyway(card);
			const [child] = storedKids(local).find(([, meta]) => meta.title === "Held but allowed")!;
			assert.equal(JSON.parse(storedText("pi2.teams", leadHome)!).projects[dept].conversationTeams[child], shopTeam);
		});
		await check("Start Anyway refuses a removed team even if no teams remain active", async () => {
			const held = await limitCard("Team removed while held");
			await op("set", { teamId: apiTeam, fields: { removedAt: Date.now() } });
			await op("set", { teamId: shopTeam, fields: { removedAt: Date.now() } });
			await assert.rejects(startAnyway(held), { message: PERMISSION_CHANGED });
			assert.ok(!storedKids(local).some(([, meta]) => meta.title === "Team removed while held"));
		});
		await setProject({ limits: { dailySpend: null, planShare: null } });
		await check("after the last team is removed, a fresh start with its retained agent is refused", async () => {
			const result = await delegateTo(root, "Builder", "Fresh after removal");
			assert.equal(result.text, 'Unknown agent "Builder". Available: Flatty.');
			assert.ok(!storedKids(root).some(([, meta]) => meta.title === "Fresh after removal"));
		});
		await check("after the last team is removed, its retained caller is offered no targets", async () => {
			const section = await app.answer(own, "/system agents");
			assert.doesNotMatch(section, /- (Builder|Flatty):/);
		});
		await check("after the last team is removed, its removed caller cannot continue its own top-team child", async () => {
			await op("removeAgent", { agentId: ownWorker });
			const [result] = await app.tools(retainedCaller, `/continue ${ownedTopChild}: Continue from removed caller`);
			assert.match(result.text, /The project's permission changed/);
		});
		await check("after the last team is removed, a carried caller cannot continue its own top-team child", async () => {
			// Seed carry-over's two identity fields without restarting this engine to run the migration.
			await op("markCarried", { conversation: retainedCaller, template: makerTemplate, copy: ownWorker });
			await app.call("agents.delete", { id: makerTemplate }); // Keep the caller's old tools even after it loses both profiles.
			const [result] = await app.tools(retainedCaller, `/continue ${ownedTopChild}: Continue from carried caller`);
			assert.match(result.text, /The project's permission changed/);
		});
		await check("after the last team is removed, a child of its retained agent cannot be continued", async () => {
			const [result] = await app.tools(root, `/continue ${flatChild}: Continue after removal`);
			assert.match(result.text, /The project's permission changed/);
		});

		// ---- Piece 5(b): the same top, leads, carried profiles and retained placements.
		const checkB = async (name: string, test: () => Promise<void>) => {
			try { await test(); step(`5(b): ${name}`); }
			catch (error) { const line = `${name}: ${(error as Error).message}`; failures.push(line); console.log(`FAIL 5(b): ${line}`); }
		};
		const manage = (id: number, args: object) => app.tools(id, `/tools ${JSON.stringify([{ name: "project_agents", arguments: args }])}`).then(([result]) => result.text as string);
		const names = async (id: number) => JSON.parse((await app.told(id)).full.slice(5)).tools.map((tool: { name: string }) => tool.name) as string[];
		const projectToolsOf = async (id: number) => (await names(id)).filter((name) => ["project_agents", "project_settings", "project_rules"].includes(name));
		const agentsDoc = () => JSON.parse(storedText("pi2.agents", leadHome)!).agents;
		const tree = () => JSON.parse(storedText("pi2.teams", leadHome)!).projects[dept];
		const changes = async () => (await app.call("changes.list", { projectId: dept })).changes as { id: number; op: { kind: string; team?: string; agent?: { id: string } }; inverse: { team?: string } }[];
		const place = (agentId: string, teamId: string) => op("member", { projectId: dept, agentId, teamId });
		const setLocal = (fields: object, unset?: string[]) => op("set", { teamId: shopTeam, fields, unset });
		const localFolder = join(flatFolder, "department");
		mkdirSync(localFolder);
		const flatty = { id: flatAgent, name: "Flatty" };
		const checkTopFolder = async () => {
			await app.call("agents.save", { agent: { ...flatty, cwd: flatFolder } });
			const { id } = await app.call("agents.duplicate", { id: flatAgent });
			try {
				assert.equal(agentsDoc()[flatAgent].cwd, flatFolder);
				assert.equal(agentsDoc()[id].cwd, flatFolder);
				await assert.rejects(app.call("agents.save", { agent: { ...flatty, cwd: localFolder } }), { message: AGENT_IN_FOLDER });
			} finally { await app.call("agents.delete", { id }); }
		};
		await checkB("flat save and duplication keep the project folder and wrong folders are refused", checkTopFolder);
		await checkB("Restore refuses an unavailable placement after the last live team is gone", async () => {
			const before = storedText("pi2.agents", leadHome);
			assert.equal(await manage(root, { action: "restore", agent: "Maker" }), PERMISSION_CHANGED);
			assert.equal(storedText("pi2.agents", leadHome), before);
		});
		await checkB("retained targets are not top agents, even after the last team is removed", async () => {
			const list = await manage(root, { action: "list" });
			assert.doesNotMatch(list, /- (Builder|Maker|Shop Lead|API)[: ]/);
			assert.equal(await manage(root, { action: "change", agent: "Builder", settings: { description: "Never applied" } }), PERMISSION_CHANGED);
		});
		const topAgent = (Object.values(agentsDoc()) as AgentProfile[]).find((agent) => agent.projectId === dept && agent.role === "orchestrator")!.id;
		for (const [field, agentId, copy] of [["agentId", ownWorker, topAgent], ["projectAgentId", topAgent, ownWorker]]) {
			await checkB(`${field} fences a carried caller, even when it runs as the top lead`, async () => {
				const original = JSON.parse(storedText("pi2.library", leadHome)!).conversations[root] as Meta;
				try {
					await op("markCarried", { conversation: root, template: agentId, copy });
					// A turn that kept the tool before the move must be refused at the call as well as the offer.
					assert.equal(await op("staleProjectAgentList", { conversation: root }), PERMISSION_CHANGED);
				} finally { await op("markCarried", { conversation: root, template: original.agentId, copy: original.projectAgentId }); }
			});
		}
		await setLocal({ folder: localFolder, withoutAsking: allOn() }, ["removedAt"]);
		await checkB("a removed team's placement grants no standing while another team is live", async () => {
			assert.equal(await manage(root, { action: "change", agent: "API" }), "API is not an agent of your team.");
		});
		await op("set", { teamId: apiTeam, fields: {}, unset: ["removedAt"] });
		await setProject({ withoutAsking: { makeAgents: true } });
		await checkB("top-team save and duplication keep the project folder and wrong folders are refused", checkTopFolder);
		await checkB("team save accepts the older project folder and stores the team's folder", async () => {
			await app.call("agents.save", { agent: { id: deptWorker, name: "Builder", cwd: flatFolder } });
			assert.equal(agentsDoc()[deptWorker].cwd, localFolder);
		});
		await checkB("team save accepts the team folder and refuses any other folder", async () => {
			await app.call("agents.save", { agent: { id: deptWorker, name: "Builder", cwd: localFolder } });
			assert.equal(agentsDoc()[deptWorker].cwd, localFolder);
			await assert.rejects(app.call("agents.save", { agent: { id: deptWorker, name: "Builder", cwd: shop } }), { message: AGENT_IN_FOLDER });
		});
		await checkB("team save stores the folder from the writing commit", async () => {
			try {
				await op("saveAsFolderMoves", { agent: { id: deptWorker, name: "Builder" }, teamId: shopTeam, folder: shop });
				assert.equal(tree().teams[shopTeam].folder, shop);
				assert.equal(agentsDoc()[deptWorker].cwd, shop);
			} finally { await setLocal({ folder: localFolder }); }
		});
		await checkB("resolved offering: the top keeps its three tools in order even when standing cannot be read", async () => {
			const resolved = async (id: number) => (JSON.parse((await app.tools(id, '/tool resolved_test_tools {}'))[0].text) as string[])
				.filter((name) => ["project_agents", "project_settings", "project_rules"].includes(name));
			assert.deepEqual(await resolved(local), ["project_agents"]);
			const expected = ["project_agents", "project_settings", "project_rules"];
			assert.deepEqual(await resolved(root), expected);
			await op("unreadableStanding", { teamId: dept });
			try { assert.deepEqual(await resolved(root), expected); }
			finally { await op("unreadableStanding"); }
		});
		await checkB("offering: not an agent's own conversation or a sub-chat", async () => {
			const { id } = await app.call("conversation.create", { agentId: shopLead });
			await app.open(id);
			assert.deepEqual(await projectToolsOf(id), []);
			assert.equal(await op("projectAgentOffer", { conversation: flatChild }), false);
		});
		await checkB("offering: not a watcher's current conversation", async () => {
			await op("watcher", { teamId: shopTeam });
			try { assert.deepEqual(await projectToolsOf(local), []); }
			finally { await op("watcher"); }
		});
		await checkB("offering: not a paused or a removed team's lead", async () => {
			for (const fields of [{ paused: { at: Date.now(), by: "person" } }, { removedAt: Date.now() }]) {
				await setLocal(fields);
				try { assert.equal(await op("projectAgentOffer", { conversation: local }), false); }
				finally { await setLocal({}, Object.keys(fields)); }
			}
		});
		const bTemplate = (await app.call("agents.save", { agent: { name: "B template" } })).id as string;
		const retiredTop = await add("Retired top");
		await op("removeAgent", { agentId: retiredTop });
		for (const [role, id, sameAgent, otherAgent, itself] of [
			["top", root, "Flatty", "Builder", agentsDoc()[topAgent].name as string], ["lead", local, "Builder", "Flatty", "Shop Lead"],
		] as const) {
			const inTeam = role === "top" ? dept : shopTeam;
			const agent = (await app.call("projects.addAgent", { projectId: dept, template: bTemplate })).id as string;
			const named = `Copy for ${role}`;
			await app.call("agents.save", { agent: { id: agent, name: named } });
			await place(agent, inTeam);
			await checkB(`${role} still lists templates`, async () => {
				assert.match(await manage(id, { action: "templates" }), /\n- B template(?::|\n|$)/);
			});
			await checkB(`${role} lists just its own team, removed agents last`, async () => {
				const list = await manage(id, { action: "list" });
				const lines = list.split("\n").slice(1);
				assert.deepEqual(lines.map((line) => /^- (.*?):/.exec(line)?.[1]?.replace(/ \(the orchestrator, you\)$/, "")), role === "top" ? [itself, sameAgent, named, "Retired top (removed)"] : [sameAgent, itself, named, "Maker (removed)"]);
			});
			await checkB(`${role} makes its own agent and records its team; Undo and Undo again keep standing`, async () => {
				const name = `Made by ${role}`;
				await op("observeAgentWrites");
				let made: string;
				let batches: string[][];
				try { made = await manage(id, { action: "make", settings: { name } }); }
				finally { batches = await op("agentWrites"); }
				assert.match(made, new RegExp(`^Made the agent ${name} `));
				const created = (await changes())[0]!;
				const madeId = created.op.agent!.id;
				assert.deepEqual([created.op.kind, created.op.team, created.inverse.team], ["agent.make", inTeam, inTeam]);
				const entry = role === "top" ? undefined : inTeam;
				const folder = role === "top" ? flatFolder : localFolder;
				assert.equal(tree().members[madeId], entry);
				assert.equal(agentsDoc()[madeId].cwd, folder);
				if (role === "lead") assert.ok(batches.some((kinds) => ["pi2.agents", "pi2.teams", "pi2.changes"].every((kind) => kinds.includes(kind))), JSON.stringify(batches));
				await app.call("changes.undo", { id: created.id });
				assert.equal(tree().members[madeId], entry);
				assert.equal(typeof agentsDoc()[madeId].removedAt, "number");
				assert.match(await manage(id, { action: "list" }), new RegExp(`\\n- ${name} \\(removed\\):`));
				const undone = (await changes())[0]!;
				assert.deepEqual([undone.op.kind, undone.op.team, undone.inverse.team], ["agent.remove", inTeam, inTeam]);
				await app.call("changes.undo", { id: undone.id });
				const redone = (await changes())[0]!;
				assert.deepEqual([redone.op.kind, redone.op.team, redone.inverse.team], ["agent.restore", inTeam, inTeam]);
				assert.equal(tree().members[madeId], entry);
				assert.equal(agentsDoc()[madeId].removedAt, undefined);
			});
			await checkB(`${role} changes its own agent in its team's folder`, async () => {
				assert.match(await manage(id, { action: "change", agent: named, settings: { description: "Edited here" } }), /^Changed /);
				assert.equal(agentsDoc()[agent].description, "Edited here");
				assert.equal(agentsDoc()[agent].cwd, role === "top" ? flatFolder : localFolder);
			});
			await checkB(`${role} previews and applies an update only to its own agent`, async () => {
				await app.call("agents.save", { agent: { id: bTemplate, name: "B template", description: `Template for ${role}` } });
				assert.match(await manage(id, { action: "update_from_template", agent: named }), /would change:/);
				assert.notEqual(agentsDoc()[agent].description, `Template for ${role}`);
				assert.match(await manage(id, { action: "update_from_template", agent: named, apply: true }), /^Updated /);
				assert.equal(agentsDoc()[agent].description, `Template for ${role}`);
			});
			await checkB(`${role} removes and restores its own agent without changing membership`, async () => {
				assert.match(await manage(id, { action: "remove", agent: named }), /^Removed /);
				assert.equal(typeof agentsDoc()[agent].removedAt, "number");
				assert.equal(tree().members[agent] ?? dept, inTeam);
				assert.match(await manage(id, { action: "restore", agent: named }), /^Restored /);
				assert.equal(agentsDoc()[agent].removedAt, undefined);
				assert.equal(tree().members[agent] ?? dept, inTeam);
			});
			for (const args of [{ action: "change" }, { action: "remove" }, { action: "restore" }, { action: "update_from_template" }, { action: "update_from_template", apply: true }]) {
				const label = args.action + (args.apply === true ? " (apply)" : "");
				await checkB(`${role} refuses ${label} outside its team`, async () => {
					assert.equal(await manage(id, { ...args, agent: otherAgent }), `${otherAgent} is not an agent of your team.`);
				});
				await checkB(`${role} refuses ${label} on any lead, itself included`, async () => {
					for (const lead of [itself, "API"]) assert.equal(await manage(id, { ...args, agent: lead }), `${lead} leads a team: only the person changes or removes a lead.`);
				});
			}
			for (const args of [{ action: "make" }, { action: "change", agent: named }]) {
				await checkB(`${role} refuses cross-team delegates on ${args.action}`, async () => {
					const before = storedText("pi2.agents", leadHome);
					assert.equal(await manage(id, { ...args, settings: { ...(args.action === "make" ? { name: `Refused ${role}` } : {}), delegates: [otherAgent] } }), `${otherAgent} is not an agent of your team.`);
					assert.equal(storedText("pi2.agents", leadHome), before);
				});
			}
		}
		const approving = (id: number, pending: Promise<string>) => Promise.race([
			app.until("the Make agents approval", () => app.events.inbox?.items?.find((item: any) => item.conversationId === id && item.projectSwitch === "makeAgents")),
			pending.then((result) => { throw new Error(`No Make agents approval: ${result}`); }),
		]);
		await setLocal({ withoutAsking: allOn({ makeAgents: false }) });
		await checkB("Restore checks the removed record even when a live teammate matches the same text", async () => {
			const retired = await add("Outside restore");
			await op("removeAgent", { agentId: retired });
			const teammate = await add(retired);
			await place(teammate, shopTeam);
			const before = [storedText("pi2.agents", leadHome), storedText("pi2.changes", leadHome)];
			try {
				const pending = manage(local, { action: "restore", agent: retired });
				const outcome = await Promise.race([pending, app.until("restore result or an unexpected approval", () => app.events.inbox?.items?.find((item: any) => item.conversationId === local && item.projectSwitch === "makeAgents"))]);
				if (typeof outcome !== "string") {
					// Never allow a wrong-team restoration, even when testing older code.
					await app.call("inbox.decide", { id: outcome.id, decision: "deny" });
					await pending;
				}
				assert.deepEqual([storedText("pi2.agents", leadHome), storedText("pi2.changes", leadHome)], before);
				assert.equal(typeof outcome === "string" ? outcome : `Unexpected approval: ${outcome.question}`, "Outside restore is not an agent of your team.");
			} finally { await app.call("agents.delete", { id: teammate }); await app.call("agents.delete", { id: retired }); }
		});
		await checkB("a named delegate moved while approval waits is refused without writes", async () => {
			const pending = manage(local, { action: "make", settings: { name: "New worker", delegates: ["Builder"] } });
			const card = await approving(local, pending);
			await place(deptWorker, dept);
			const before = [storedText("pi2.agents", leadHome), storedText("pi2.changes", leadHome)];
			try {
				await approve(card);
				assert.equal(await pending, PERMISSION_CHANGED);
				assert.deepEqual([storedText("pi2.agents", leadHome), storedText("pi2.changes", leadHome)], before);
			} finally { await place(deptWorker, shopTeam); }
		});
		await checkB("a target moved after the switch ask is refused in the writing commit", async () => {
			const pending = manage(local, { action: "change", agent: "Builder", settings: { description: "Not after a move" } });
			const card = await approving(local, pending);
			await place(deptWorker, dept);
			const before = [storedText("pi2.agents", leadHome), storedText("pi2.changes", leadHome)];
			try {
				await approve(card);
				assert.equal(await pending, PERMISSION_CHANGED);
				assert.deepEqual([storedText("pi2.agents", leadHome), storedText("pi2.changes", leadHome)], before);
			} finally { await place(deptWorker, shopTeam); }
		});
		await checkB("an earlier lead is not offered the tool and a waiting write loses standing", async () => {
			const pending = manage(local, { action: "make", settings: { name: "Stale call" } });
			const card = await approving(local, pending);
			await setLocal({ conversation: null, earlier: [local] });
			try {
				assert.equal(await op("projectAgentOffer", { conversation: local }), false);
				await approve(card);
				assert.equal(await pending, PERMISSION_CHANGED);
				assert.ok(!Object.values(agentsDoc()).some((row: any) => row.name === "Stale call"));
			} finally { await setLocal({ conversation: local, earlier: [] }); }
		});
		await checkB("removeAgentIn itself refuses the team's lead", async () => {
			await assert.rejects(op("removeAgent", { agentId: shopLead }), { message: "Shop Lead leads a team: only the person changes or removes a lead." });
		});

		// ---- Piece 5(c): real delegate runs and report tools, plus stale calls recovered after offering.
		const checkC = async (name: string, test: () => Promise<void>) => {
			try { await test(); step(`5(c): ${name}`); }
			catch (error) { const line = `${name}: ${(error as Error).message}`; failures.push(line); console.log(`FAIL 5(c): ${line}`); }
		};
		const refusal = "reports is for a lead, in its current conversation.";
		const reportTool = async (id: number, args: object) => (await app.tools(id, `/tool reports ${JSON.stringify(args)}`))[0];
		const directReport = (conversation: number, args: object = {}) => op("reportCall", { conversation, action: "list", ...args });
		const offer = (conversation: number) => op("projectAgentOffer", { conversation, tool: "reports" });
		const apiLead = (await op("record", { teamId: apiTeam })).conversation as number;
		const apiWorker = await add("API Worker");
		await place(apiWorker, apiTeam);
		await app.open(apiLead);
		const { id: reportWorker } = await app.call("conversation.create", { agentId: apiWorker });
		await app.open(reportWorker);
		await switchTo(true);
		await checkC("reports and its prompt line are offered to the current lead", async () => {
			assert.equal((await names(local)).includes("reports"), true);
			assert.match(await app.section(local), /Choose otherwise for particular hand-offs with reports\./);
		});
		for (const [kind, id, fields] of [
			["worker", reportWorker, {}], ["sub-chat", flatChild, {}], ["earlier lead", local, { conversation: null, earlier: [local] }],
			["paused team's lead", local, { paused: { at: Date.now(), by: "person" } }],
			["removed team's lead", local, { removedAt: Date.now() }], ["watcher", local, {}],
		] as const) {
			await checkC(`no offer and exact refusal: ${kind}`, async () => {
				if (kind === "watcher") await op("watcher", { teamId: shopTeam });
				else if (kind === "removed team's lead") {
					// Leave another reached team so this is the teams-on refusal.
					await op("set", { teamId: apiTeam, fields: { above: dept } });
					await setLocal(fields);
				} else if (Object.keys(fields).length > 0) await setLocal(fields);
				try {
					assert.equal(await offer(id), false);
					assert.equal(await directReport(id), refusal);
					if (kind === "watcher") assert.doesNotMatch(await app.section(id), /with reports/);
				} finally {
					if (kind === "watcher") await op("watcher");
					else if (kind === "earlier lead") await setLocal({ conversation: local, earlier: [] });
					else if (Object.keys(fields).length > 0) await setLocal({}, Object.keys(fields));
					if (kind === "removed team's lead") await op("set", { teamId: apiTeam, fields: { above: shopTeam } });
				}
			});
		}
		const savedReport = (chat: number) => JSON.parse(storedText("pi2.reports", leadHome) ?? "{}").projects?.[dept]?.find((one: any) => one.conversationId === chat);
		const heldReport = async (id: number, agent: string, title: string) => {
			const release = gate(title);
			try {
				const [result] = await app.tools(id, `/tool delegate ${JSON.stringify({ agent, title, wait: false, task: `/timeout 600 ${release.wait}; echo ${title}` })}`);
				assert.equal(result.isError, false, result.text);
				const chat = Number(storedKids(id).find(([, meta]) => meta.title === title)![0]);
				const read = () => savedReport(chat);
				const ending = async () => { release.open(); return app.until(`ended report for ${title}`, () => {
					const row = read();
					if (row?.ended) return row;
					if (!read() && !app.events.wakes?.items.some((one: any) => one.ref === String(chat))) assert.fail(`No report was stored for ${title}`);
				}, SOON); };
				return { chat, read, ending, release: release.open };
			} catch (error) { release.open(); throw error; }
		};
		const begin = (title: string) => heldReport(local, "Builder", title);
		const wokenForReport = async (run: Awaited<ReturnType<typeof begin>>, id: number) => {
			await run.ending();
			const row = await app.until(`wake for ${run.chat}`, () => {
				const row = run.read();
				return row?.delivered?.by ? row : undefined;
			}, SOON);
			assert.equal(row.delivered.by, "wake");
			assert.equal(row.delivered.conversationId, id);
			await app.until(`wake answered by ${id}`, () => app.state(id)?.busy === false && app.items(id, "marker").some((item) => item.text.startsWith("pi² woke the agent") && item.text.includes(String(run.chat))), SOON);
		};
		await setProject({ wakeOnReports: true });
		await checkC("a run wakes its current lead", async () => {
			await wokenForReport(await begin("ReportCurrentLead"), local);
		});
		await checkC("Start fresh routes an earlier parent's run to the new lead", async () => {
			const run = await begin("ReportEarlierLead");
			let fresh: number | undefined;
			try {
				fresh = (await app.call("teams.startFresh", { teamId: shopTeam, conversation: local, lead: shopLead })).conversation as number;
				await app.open(fresh);
				await wokenForReport(run, fresh);
			} finally { run.release(); if (fresh !== undefined) await setLocal({ conversation: local, earlier: [fresh] }); }
		});
		await setProject({ wakeOnReports: false });
		await checkC("lists, reads and wake choices stay with the owning lead; top reports and the event are unchanged", async () => {
			const localRun = await begin("ReportLocalOnly");
			try {
				const topRun = await heldReport(root, "Flatty", "ReportTopOnly");
				try {
					const otherRun = await heldReport(apiLead, "API Worker", "ReportAPIOnly");
					try {
						const wake = await reportTool(local, { action: "wake", chats: [topRun.chat, otherRun.chat], when: "each" });
						assert.match(wake.text, /have no run going now/);
						await Promise.all([localRun.ending(), topRun.ending(), otherRun.ending()]);
						const writes = await op("wakesOf", { conversations: [local, root, apiLead] });
						for (const run of [localRun, topRun, otherRun]) assert.equal(run.read().delivered, null);
						for (const value of Object.values(writes) as any[]) assert.equal(value.arrived, null);
						const watched = await app.until("the top's finished report event", () => {
							const list = app.events.reports?.projects[dept];
							return list?.some((row: any) => row.conversationId === topRun.chat && row.ended && !row.delivered) ? list : undefined;
						}, SOON);
						assert.ok(!watched.some((row: any) => [localRun.chat, otherRun.chat].includes(row.conversationId)));
						for (const [id, ownRun, name, not] of [[local, localRun, "Local", /ReportTopOnly|ReportAPIOnly/], [root, topRun, "Top", /ReportLocalOnly|ReportAPIOnly/], [apiLead, otherRun, "API", /ReportTopOnly|ReportLocalOnly/]] as const) {
							const list = await reportTool(id, { action: "list" });
							assert.match(list.text, new RegExp(`Report${name}Only`));
							assert.doesNotMatch(list.text, not);
							const read = await reportTool(id, { action: "read" });
							assert.match(read.text, new RegExp(`Report${name}Only`));
							assert.doesNotMatch(read.text, not);
							assert.equal(ownRun.read().delivered?.conversationId, id);
						}
					} finally { otherRun.release(); }
				} finally { topRun.release(); }
			} finally { localRun.release(); }
		});
		await checkC("a lead's own wake choice overrides wakeOnReports off", async () => {
			const run = await begin("ReportOwnChoice");
			try {
				const choice = await reportTool(local, { action: "wake", chats: [run.chat], when: "each" });
				assert.equal(choice.text, `You will be woken when sub-chat ${run.chat} ends.`);
				await wokenForReport(run, local);
			} finally { run.release(); }
		});
		await checkC("read, wait, and wake choices recheck standing where they write", async () => {
			const unread = await begin("ReportStaleRead");
			await unread.ending();
			try {
				assert.equal(await directReport(local, { action: "read", chats: [unread.chat], teamId: shopTeam }), PERMISSION_CHANGED);
				assert.equal((await op("reportWait", { submissionId: unread.read().submissionId, conversation: local })).give, false);
				assert.equal(unread.read().delivered, null);
			} finally { await setLocal({ conversation: local, earlier: [] }); }
			const going = await begin("ReportStaleChoice");
			try {
				assert.equal(await directReport(local, { action: "wake", chats: [going.chat], teamId: shopTeam }), PERMISSION_CHANGED);
				const row = app.events.wakes.items.find((one: any) => one.ref === String(going.chat));
				assert.equal(row?.wake, null);
			} finally { await setLocal({ conversation: local, earlier: [] }); await going.ending(); }
		});
		await setProject({ wakeOnReports: true });
		for (const [kind, id, agent, fields] of [
			["paused team", local, "Builder", { paused: { at: Date.now(), by: "person" } }],
			["last reached team removed", local, "Builder", { removedAt: Date.now() }],
			["under a removed team", apiLead, "API Worker", { removedAt: Date.now() }],
			["no longer in the team's lineage", local, "Builder", { conversation: null, earlier: [] }],
			["removed lead profile", local, "Builder", {}],
		] as const) {
			await checkC(`ends unread and wakes nobody: ${kind}`, async () => {
				const run = await heldReport(id, agent, `ReportUnavailable${id}-${kind.replaceAll(/[^a-z]/g, "")}`);
				try {
					if (kind === "removed lead profile") await op("retireReportLead", { id: shopLead, retired: true });
					else await setLocal(fields);
					await run.ending();
					assert.equal(run.read().delivered, null);
					const wakes = await op("wakesOf", { conversations: [local, apiLead, root] });
					for (const one of Object.values(wakes) as any[]) assert.equal(one.arrived, null);
					assert.doesNotMatch((await reportTool(root, { action: "list" })).text, /ReportUnavailable/);
				} finally {
					run.release();
					if (kind === "removed lead profile") await op("retireReportLead", { id: shopLead, retired: false });
					else if ("conversation" in fields) await setLocal({ conversation: local, earlier: [] });
					else await setLocal({}, Object.keys(fields));
				}
			});
		}
		await checkC("a carried lead's two ids are fenced, including a removed profile with unavailable placement", async () => {
			const template = await add("Report carried template");
			await place(template, apiTeam);
			await op("removeAgent", { agentId: template });
			try {
				await op("markCarried", { conversation: local, template, copy: shopLead });
				assert.equal(await offer(local), true, "the live copy has standing while both placements are reachable");
				await op("set", { teamId: apiTeam, fields: { removedAt: Date.now() } });
				assert.equal(await offer(local), false);
				assert.equal(await directReport(local), refusal);
			} finally {
				await op("markCarried", { conversation: local, template: shopLead });
				await op("set", { teamId: apiTeam, fields: {}, unset: ["removedAt"] });
			}
		});
		await setProject({ wakeOnReports: false });
		await checkC("delegate wait gives a lead's own report but refuses after standing is lost", async () => {
			for (const keepStanding of [true, false]) {
				const title = keepStanding ? "DelegateWaitOwn" : "DelegateWaitStale";
				const release = gate(title);
				const pending = app.tools(local, `/tool delegate ${JSON.stringify({ agent: "Builder", title, wait: true, task: `/timeout 600 ${release.wait}; echo ${title}` })}`);
				try {
					const chat = await app.until(`the staged report for ${title}`, () => {
						const child = storedKids(local).find(([, meta]) => meta.title === title);
						return child && savedReport(Number(child[0])) ? Number(child[0]) : undefined;
					}, SOON);
					if (!keepStanding) await setLocal({ paused: { at: Date.now(), by: "person" } });
					release.open();
					const [result] = await pending;
					if (keepStanding) {
						assert.equal(result.isError, false, result.text);
						assert.match(result.text, /DelegateWaitOwn/);
						assert.equal(savedReport(chat).delivered?.by, "wait");
						assert.equal(savedReport(chat).delivered?.conversationId, local);
					} else {
						assert.equal(result.text, PERMISSION_CHANGED);
						assert.equal(savedReport(chat).delivered, null);
					}
				} finally {
					release.open();
					if (!keepStanding) await setLocal({}, ["paused"]);
				}
			}
		});
		await checkC("sub_chats wait gives the lead's own report, not the other team's or the top's", async () => {
			const own = await (await begin("SubChatsWaitOwn")).ending();
			const other = await (await heldReport(apiLead, "API Worker", "SubChatsWaitOther")).ending();
			const top = await (await heldReport(root, "Flatty", "SubChatsWaitTop")).ending();
			await op("queueReportWait", { conversation: local, reports: [other, top] });
			const [result] = await app.tools(local, `/tool sub_chats ${JSON.stringify({ action: "wait", chats: [own.conversationId, other.conversationId, top.conversationId] })}`);
			assert.equal(result.isError, false, result.text);
			assert.match(result.text, /SubChatsWaitOwn/);
			assert.doesNotMatch(result.text, /SubChatsWaitOther|SubChatsWaitTop/);
			assert.equal(savedReport(own.conversationId).delivered?.by, "wait");
			for (const row of [other, top]) assert.equal(savedReport(row.conversationId).delivered, null);
		});
		await checkC("reports wake all cannot batch runs across teams in either direction", async () => {
			const runs: Awaited<ReturnType<typeof begin>>[] = [];
			const startRun = async (id: number, agent: string, title: string) => {
				const run = await heldReport(id, agent, title);
				runs.push(run);
				return run;
			};
			try {
				const a = await startRun(local, "Builder", "TeamBatchOwnA");
				const b = await startRun(local, "Builder", "TeamBatchOwnB");
				const other = await startRun(apiLead, "API Worker", "TeamBatchOther");
				const top = await startRun(root, "Flatty", "TeamBatchTop");
				const chats = runs.map((run) => run.chat);
				const leadChoice = await reportTool(local, { action: "wake", chats, when: "all" });
				assert.match(leadChoice.text, /when all two have ended/);
				const batch = a.read().batch;
				assert.ok(batch);
				assert.equal(b.read().batch, batch);
				assert.equal(other.read().batch, null);
				assert.equal(top.read().batch, null);
				const topChoice = await reportTool(root, { action: "wake", chats, when: "all" });
				assert.match(topChoice.text, new RegExp(`You will be woken when sub-chat ${top.chat} has ended\\.`));
				assert.equal(top.read().batch, null);
				assert.equal(other.read().batch, null);
				assert.equal(a.read().batch, batch);
				assert.equal(b.read().batch, batch);
			} finally { for (const run of runs) run.release(); }
		});
		assert.deepEqual(failures, []);
	} finally {
		app.close();
		if (engine !== undefined) await stop(engine);
	}
}

// The mark writer is a separate seam from replacing a team. It preserves the history, under preview off too.
{
	docs = fixture();
	const id = `t-${randomUUID()}`;
	const team = { id, projectId: "p1", lead: "web", conversation: 21, earlier: [17], outsideTextIn: [17] };
	docs.set(Teams, { projects: { p1: { teams: { [id]: team }, members: { web: id }, news: {} } } });
	const tx = commitOver(docs);
	assert.equal(await recordOutsideTextIn(tx, id, 22), false);
	assert.equal(await recordOutsideTextIn(tx, id, 21), true);
	assert.equal(await recordOutsideTextIn(tx, id, 21), true);
	assert.deepEqual(team.outsideTextIn, [17, 21]);
	assert.equal((await retainedTeamConversationIn(tx, 17)).marked, true);
	assert.equal((await retainedTeamConversationIn(tx, 21)).marked, true);
	assert.equal((await retainedTeamConversationIn(tx, 22)).marked, false);
	step("the outside-text mark writer is current-only and idempotent, without dropping earlier marks");
}
