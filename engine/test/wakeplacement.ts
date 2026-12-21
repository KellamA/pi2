// Real wake placement commits in an isolated SQLite harness: no sockets, providers or Keychain.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { mock } from "node:test";
import { fileURLToPath } from "node:url";
import { setImmediate as turn, setTimeout as wait } from "node:timers/promises";
import { ConversationIdle, ReadAfterWrite, ROOT_CONVERSATION_ID, type SubmissionId, type TaskId } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as context, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, ConversationBusy, createRegistry, defineTask, defineTool, GenerationTask, Harness, hook, type ConversationId, type HarnessSettings, InboxDoc, LiveDoc, ToolTask, type Tx, UserEntry } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Transaction } from "../node_modules/@earendil-works/pi-durable/dist/session/transaction.js";
// What `Conversation.compact()` commits, without the scheduler it also resumes: a summary an engine left being made.
import { createCompaction } from "../node_modules/@earendil-works/pi-durable/dist/harness/compaction.js";
import { BACKGROUND_ENTRY } from "../src/background.ts";
import { changes } from "../src/changes.ts";
import type { Client } from "../src/clients.ts";
import { conversationRequests, wireConversationEvents } from "../src/conversationevents.ts";
import { wireDefaultModel } from "../src/defaultmodel.ts";
import type { Host } from "../src/extensions.ts";
import { followAgent, nextInputModelIn } from "../src/followmodel.ts";
import type { Engine, FeatureParts } from "../src/features.ts";
import { setAgents, setLibrary } from "../src/indexes.ts";
import { claim, needs, putNeed } from "../src/needs.ts";
import { LEAD_PAUSED, orchestrator } from "../src/orchestrator.ts";
import { holdLimitConfirmation, projectLimits, wakePastLimit, wireProjectSpend } from "../src/projectlimits.ts";
import { defaultProjectSettings, type LimitReading, Projects, projects } from "../src/projects.ts";
import { cancelDestinationReportsIn, Reports, settle, stageReportRun } from "../src/reports.ts";
import { runScheduleNow, scheduleRequests, scheduleTimer, setSchedules, tickSchedules, wireSchedules } from "../src/scheduleruns.ts";
// Its own name for `Reports`, which #1619 imports from reports.ts too: a join then binds each name once.
import { latestReport, Reports as StoredReports, reports as reportsFeature } from "../src/reports.ts";
import { ScheduleWakeRuns, type Schedule, Schedules, wireScheduleLeadGate } from "../src/schedules.ts";
import { Agents, Library } from "../src/state.ts";
import { pinnedTeamOf, putMember, putTeam, scheduleLead, STANDING_UNREADABLE, storedProjectTeamsIn, Teams, teams, wireFreshMoved } from "../src/teams.ts";
import { Handoffs, recordTeamCallIn } from "../src/teamtool.ts";
import { teamArrival } from "../src/teamwake.ts";
import { wireUsage } from "../src/usage.ts";
import { checkQueuedWakeInput, leadSubmitGate, wakeTargetIn } from "../src/wakeadmission.ts";
import { leadCountsIn, wakePlacementsIn, wokenThisHour } from "../src/wakeuprows.ts";
import { runWakeupNow } from "../src/wakeuprequests.ts";
import { createWakeRunner, finishRunIn } from "../src/wakeupruns.ts";
import { defineWakeKind, saveWakeupIn, shownOf, Wakeups, wakeups } from "../src/wakeups.ts";
import { arrive, arrivedIn, arriveIn, reloadWakes, reportArrival, sentBackIn, wakeCapIn, WAKE_HOUR_MS, wakeUp, Wakes, WAKES_PER_HOUR, wakes as wakesFeature, watch, wireWatcherCheck } from "../src/wakes.ts";
import { markOutsideText, placeWatcherFindsIn, watcherCheckIn, watcherFindsMovedIn } from "../src/watchers.ts";
import { lead, otherLead, otherTeam, otherTeamFixture, projectId, projectIn, scope, team, teamIn, top, withWakeStore } from "./wakefixtures.ts";

const chat = (id: number) => id as unknown as ConversationId;
const item = (key: string, kind: "background" | "wakeup" | "answer") => ({ key, kind, ref: key, label: key, ended: "arrived", text: key });
const teamTask = defineTask({ name: "test.wake-placement-message", version: 1, initial: () => ({ phase: "held" as const }),
	phases: { held: async () => assert.fail("receipt fixture is not scheduled") }, abort: async () => assert.fail("receipt fixture is not aborted") });

async function queueTeamIn(tx: Tx, root: number, origin: number, text: string, to = team) {
	const task = await tx.createTask(teamTask, null, { ownership: { kind: "conversation" }, conversationId: chat(root) });
	const receipt = await recordTeamCallIn(tx, task, { kind: "message", projectId, inform: false, title: text, text, to,
		from: { team: projectId, agentId: top, conversationId: root, callId: text } }, () => "Kept");
	const arrival = teamArrival((await tx.doc(Handoffs)).messages[receipt.message]!);
	await arriveIn(tx, origin, arrival);
	return arrival.key;
}

async function fixture(setup: Parameters<typeof withWakeStore>[0], name: string, settings?: HarnessSettings) {
	if (process.argv[2] !== undefined && process.argv[2] !== name) return;
	try { await withWakeStore(setup, settings); }
	finally { mock.restoreAll(); }
	console.log(`ok  ${name}`);
}

async function eventually<T>(read: () => Promise<T>, when: (value: T) => boolean, because: string) {
	for (let i = 0; ; i++) {
		const value = await read();
		if (when(value)) return value;
		assert.ok(i < 400, because);
		await wait(5);
	}
}

async function placement(store: Parameters<Parameters<typeof withWakeStore>[0]>[0], teamed = true, start = Date.now(), hasSubmitGates?: () => boolean) {
	const { commit, preview, read } = store;
	const ids = await commit(projectIn);
	if (teamed) { await commit((tx) => teamIn(tx, ids)); await preview(); }
	const tomorrow = start + 86_400_000;
	let now = start, busy = false, budget: number | undefined;
	mock.method(Date, "now", () => now);
	const logs: string[] = [], events: unknown[] = [];
	let people: Awaited<ReturnType<typeof loadPeople>>;
	async function loadPeople() {
		return { library: (await read().snapshot(Library, context))!, agents: (await read().snapshot(Agents, context))!.agents };
	}
	const host = { features: [], ready: Promise.resolve(), inbox: { list: () => [], get: () => undefined }, conversations: () => people.library.conversations,
		agentChange: async () => ({}), working: () => busy } as unknown as Host;
	const engine = { harness: read, context: () => context, library: () => people.library, agents: () => people.agents, busy: () => busy, hasSubmitGates,
		log: (...args: unknown[]) => logs.push(args.join(" ")), overBudget: () => budget, broadcast: (event: unknown) => events.push(event), libraryChanged() {}, stateChanged() {} } as unknown as Engine;
	projectLimits(host, engine);
	wireProjectSpend(async () => Date.now() < tomorrow ? 10 : 0);
	await commit(async (tx) => { (await tx.doc(Projects)).projects[projectId]!.settings.limits.dailySpend = 5; });
	const boot = async () => {
		people = await loadPeople();
		await projects(host, engine).start!();
		const fresh = orchestrator(host, engine);
		const inbox = needs(host, engine);
		changes(host, engine);
		await inbox.start!();
		const waking = wakesFeature(host, engine);
		await waking.start!();
		return { waking, inbox, fresh };
	};
	const feature = await boot();
	const doc = async () => (await read().snapshot(Wakes, context))!;
	const queue = async (id: number) => (await doc()).arrived[id] ?? [];
	const held = (id: number, why: string, keys: string[], message: string) => eventually(() => queue(id),
		(list) => JSON.stringify(list.filter((i) => i.placementHold?.why === why).map((i) => i.key)) === JSON.stringify(keys), message);
	const entry = (id: number, key: string) => commit(async (tx) => {
		const got = await tx.submissionByRequest(chat(id), `wake:${id}:${key}`);
		return got !== undefined && "entry" in got && got.entry !== undefined ? tx.entry(got.entry) : undefined;
	});
	const given = async (id: number, key: string, because: string) => {
		const got = (await eventually(() => entry(id, key), Boolean, because))!;
		await (await read().conversation(chat(id), context))!.abort(context);
		return got;
	};
	const background = async (id: number, key: string) => {
		assert.equal(await watch({ key, conversationId: id, kind: "background", ref: "bg-1", label: "background command bg-1 (`printf done`)", startedAt: Date.now() }), undefined);
		await arrive(key, "exited with code 0", "Command output: done");
	};
	const answer = async (id: number, rule = false) => {
		const base = { projectId, conversationId: id, callId: null };
		const need = await commit((tx) => putNeed(tx, rule ? { ...base, kind: "rule", text: "Use tabs", binds: "everyone", why: null } : { ...base, kind: "question", question: "Continue?" }));
		await feature.inbox.start!();
		await claim(need.id, rule ? { kind: "rule", accept: false } : { kind: "question", text: "Proceed" });
		return `answer:${need.id}`;
	};
	return { ...feature, ...ids, host, engine, boot, doc, queue, held, entry, given, background, answer, logs, events, moveClock: () => { now = tomorrow; }, tick: () => { now++; }, setClock: (at: number) => { now = at; }, busy: (value: boolean) => { busy = value; }, budget: (value: number | undefined) => { budget = value; }, refresh: async () => { people = await loadPeople(); } };
}

// ---- A paused lead's queued input at a cold restart (#1384, #1693). First, before anything in this process writes or
// reads a team: teams.ts keeps whether `pi2.teams` exists in a flag of the module, set as its feature starts or a team is
// written, and an engine starts other features (background, wakes) before it. A separate process writes each store, so
// nothing here has set it; this process then reopens the store as a starting engine does: cold, then a store that never
// had a team (still cold, so a cold read that had set the flag would make the document there), then warm.
const COLD = "a paused lead's queued input at a cold restart", COLD_SEED = "--cold-restart-seed";
/** Each seeded store's folder, made in the system's temporary folder; the seeding child writes into no other. */
const SEED_PREFIX = { teamed: "pi2-wake-cold-teamed-", absent: "pi2-wake-cold-absent-" } as const;
type SeedKind = keyof typeof SEED_PREFIX;
const flatProject = "p-wake-flat", flatTop = "test-flat-top", flatAgent = "test-flat";
type FlatIds = { flatRoot: number; flat: number };
type ColdIds = Awaited<ReturnType<typeof projectIn>> & FlatIds & { queued: Record<"lead" | "flat", number>; summaries: Record<"lead" | "flat", string> };
type AbsentIds = FlatIds & { queued: { flat: number }; summaries: { flat: string } };

async function flatProjectIn(tx: Tx): Promise<FlatIds> {
	const { conversations } = await tx.doc(Library);
	const { agents } = await tx.doc(Agents);
	const make = async (id: string) => {
		const conversation = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
		agents[id] ??= { id, name: id, projectId: flatProject, description: "", color: "blue", model: null, thinkingLevel: null, instructions: "", access: "ask", cwd: null, delegates: [], maxTurns: null, createdAt: 1 };
		conversations[conversation] = { title: id, agentId: id, projectId: flatProject, access: "ask", createdAt: 1, updatedAt: 1 };
		return conversation;
	};
	const root = await make(flatTop), worker = await make(flatAgent);
	(await tx.doc(Projects)).projects[flatProject] = { id: flatProject, name: "Flat project", folder: null, repository: null, orchestratorId: flatTop, conversation: root, earlier: [], settings: defaultProjectSettings("new"), createdAt: 1, updatedAt: 1 };
	return { flatRoot: root, flat: worker };
}

/**
 * The seeding child's own arguments, or a refusal before anything is opened: exactly a kind and a folder that is a real,
 * empty directory directly in the system's temporary folder, named as `coldRestart` names it for that kind. So no command
 * line can point it at a data folder in use.
 */
function seedArguments(args: readonly string[]): { kind: SeedKind; home: string } {
	const [kind, given, ...rest] = args;
	if ((kind !== "teamed" && kind !== "absent") || given === undefined || rest.length > 0) throw new Error(`${COLD_SEED} takes teamed or absent, and a folder`);
	const home = realpathSync(given);
	if (!lstatSync(given).isDirectory() || dirname(home) !== realpathSync(tmpdir()) || !basename(home).startsWith(SEED_PREFIX[kind]) || readdirSync(home).length > 0) {
		throw new Error(`${COLD_SEED} writes only into an empty folder made for it in the temporary folder`);
	}
	return { kind, home };
}

/**
 * The child process: a flat project and, for "teamed", a teamed one whose lead is paused, the preview on; each with an
 * automatic input queued and a summary left. For "absent", nothing of teams is read or written: no `pi2.teams`.
 */
async function seedColdRestart(kind: SeedKind, home: string): Promise<void> {
	const open = async () => Harness.open(await openNodeSqliteStorage(join(home, "session.sqlite")), { registry: createRegistry(), models: createModels() }, context);
	let harness: Harness | undefined = await open();
	try {
		const commit = <T>(fn: (tx: Tx) => Promise<T>) => harness!.commit(fn, context);
		let ids: Awaited<ReturnType<typeof projectIn>> | undefined;
		if (kind === "teamed") {
			const feature = teams({} as Host, { home, harness: () => harness!, context: () => context, broadcast() {}, log() {} } as unknown as Engine);
			await feature.start!();
			ids = await commit(projectIn);
			const made = ids;
			await commit((tx) => teamIn(tx, made, { paused: { at: 1, by: "person" } }));
			await feature.handlers!["teams.setPreview"]!({ on: true }, undefined as never);
		}
		const flat = await commit(flatProjectIn);
		// Queued while each was busy, as an input that arrived during its summary is; left in its inbox with nothing running.
		const queue = async (id: number) => {
			const conv = (await harness!.conversation(chat(id), context))!;
			return Number(await commit(async (tx) => {
				const live = await tx.doc(LiveDoc, conv.id);
				live.compactions = [{ taskId: "test-cold-busy" as never, trigger: "manual", blocking: true, attempt: 1 }];
				const queued = await conv.submit(tx, { type: "input", content: `queued for ${id}`, inputOrigin: { person: false } });
				delete live.compactions;
				return queued;
			}));
		};
		const queued = { ...(ids === undefined ? {} : { lead: await queue(ids.current) }), flat: await queue(flat.flat) };
		const closing = harness;
		harness = undefined;
		await closing.close(context);
		// A Harness that never schedules records the summary each was making when the last engine stopped.
		harness = await open();
		const summaries = await commit(async (tx) => ({
			...(ids === undefined ? {} : { lead: String(await createCompaction(tx, chat(ids.current), { reason: "manual" })) }),
			flat: String(await createCompaction(tx, chat(flat.flat), { reason: "manual" })),
		}));
		writeFileSync(join(home, "ids.json"), JSON.stringify({ ...ids, ...flat, queued, summaries }));
	} finally {
		await harness?.close(context);
	}
}

if (process.argv[2] === COLD_SEED) {
	const { kind, home } = seedArguments(process.argv.slice(3));
	await seedColdRestart(kind, home);
	process.exit(0);
}

type Consulted = { conversation: number; gates: number; allowed: boolean };

/** main.ts's `checkQueuedInput` over `applicableInputGates` (main.ts is not imported by tests), with the wake-up feature's real parts. */
function queuedInputCheck(feature: FeatureParts, consulted: Consulted[]): NonNullable<HarnessSettings["checkQueuedInput"]> {
	return async (tx, id, origin) => {
		const conversationId = Number(id);
		const gates = feature.submitGate !== undefined && (feature.submitGateAppliesIn === undefined || await feature.submitGateAppliesIn(tx, conversationId)) ? [feature.submitGate] : [];
		let allowed = true;
		if (gates.length > 0 && typeof origin === "object" && origin !== null && "wakes" in origin) allowed = await checkQueuedWakeInput(tx, conversationId, origin as never, gates);
		else {
			const given = origin as { person?: unknown; device?: { mailbox?: unknown } } | undefined;
			const from = given?.person === true && (given.device === undefined || typeof given.device?.mailbox === "boolean") ? given as { person: true } : { person: false };
			for (const gate of gates) if (await gate(tx, conversationId, from, "submit", "queued") !== undefined) allowed = false;
		}
		consulted.push({ conversation: conversationId, gates: gates.length, allowed });
		return allowed;
	};
}

const rolledBack = Symbol("rolled back");
/** Reads in a real commit that is then thrown away: what the gates see, with nothing they acquire stored. */
async function readIn<T>(harness: Harness, read: (tx: Tx) => Promise<T>): Promise<T> {
	let value: T | undefined;
	try { await harness.commit(async (tx) => { value = await read(tx); throw rolledBack; }, context); }
	catch (error) { if (error !== rolledBack) throw error; }
	return value as T;
}

const kindOf = (standing: Awaited<ReturnType<typeof wakeTargetIn>>) => standing.kind === "hold" ? `hold:${standing.why}` : standing.kind;

/**
 * A seeded store reopened with main.ts's gate selection over the wake-up feature's real parts, and what it reads: each
 * conversation's inbox and summaries, and, once the Harness has scheduled, what became of a queued input.
 */
async function reopened<T>(home: string, warm: boolean, run: (h: Harness, lead: FeatureParts, reads: ReturnType<typeof storeReads>) => Promise<T>): Promise<T> {
	process.env.PI2_HOME = home;
	let harness: Harness | undefined;
	const engine = { home, harness: () => harness!, context: () => context, broadcast() {}, log() {} } as unknown as Engine;
	const consulted: Consulted[] = [];
	const lead = wakeups({} as Host, engine);
	harness = await Harness.open(await openNodeSqliteStorage(join(home, "session.sqlite")), { registry: createRegistry(), models: createModels(),
		settings: { checkQueuedInput: queuedInputCheck(lead, consulted) } }, context);
	try {
		if (warm) await teams({} as Host, engine).start!();
		return await run(harness, lead, storeReads(harness, consulted));
	} finally {
		await harness.close(context);
		harness = undefined;
	}
}

function storeReads(h: Harness, consulted: Consulted[]) {
	const inbox = async (id: number) => (await h.snapshot(InboxDoc, chat(id), context))?.items.length ?? 0;
	const summarizing = async (id: number) => (await h.snapshot(LiveDoc, chat(id), context))?.compactions?.length ?? 0;
	const entriesOf = async (id: number) => (await (await h.conversation(chat(id), context))!.entries({ order: "ascending" }, 50, undefined, context)).items;
	// The start's write: background.ts's note of a command the last engine left, in another conversation. It is display-only,
	// so it places nothing where it lands, but like any submit it lets the Harness schedule what the last engine left.
	const note = async (id: number) => {
		const noted = await (await h.conversation(chat(id), context))!.submit({ type: "write", entry: { kind: BACKGROUND_ENTRY,
			data: { id: "bg-1", command: "sleep 600", how: "ended when pi²’s engine stopped", seconds: 1 } } }, context);
		return async () => ({ status: (await noted.status(context)).status, kinds: (await entriesOf(id)).map((one) => one.kind), consulted: consulted.filter((one) => one.conversation === id).length });
	};
	const settled = async (ids: number[]) => {
		for (let i = 0; (await Promise.all(ids.map(summarizing))).some((count) => count > 0); i++) {
			assert.ok(i < 60_000, "the summaries the last engine left end once the Harness schedules");
			await wait(5);
		}
		for (const id of ids) await (await h.conversation(chat(id), context))!.waitForIdle(context);
	};
	const after = async (id: number, queued: number) => {
		const status = await readIn(h, async (tx) => (await tx.submission(queued as never))?.status);
		return { consulted: consulted.filter((one) => one.conversation === id).map(({ gates, allowed }) => ({ gates, allowed })),
			given: status !== "queued", inbox: await inbox(id), ran: (await entriesOf(id)).some((one) => one.kind === UserEntry.kind), status };
	};
	return { inbox, summarizing, note, settled, after };
}

/** One reopening of a teamed store, cold (nothing of teams read in this process yet) or after the teams feature started. */
async function reopenSeeded(home: string, ids: ColdIds, warm: boolean) {
	return reopened(home, warm, async (h, lead, { inbox, summarizing, note, settled, after }) => {
		const stored = (await h.snapshot(Teams, context))!;
		const before = { preview: stored.preview?.on, paused: stored.projects[projectId]?.teams[team]?.paused !== undefined,
			inbox: [await inbox(ids.current), await inbox(ids.flat)], summarizing: [await summarizing(ids.current), await summarizing(ids.flat)] };
		const direct = await readIn(h, async (tx) => {
			const kept = await storedProjectTeamsIn(tx, projectId);
			return { inStore: await tx.hasDoc(Teams), preview: kept.preview, entry: kept.entry !== undefined,
				applies: await lead.submitGateAppliesIn!(tx, ids.current), reserving: kindOf(await wakeTargetIn(tx, ids.current, true)), placing: kindOf(await wakeTargetIn(tx, ids.current)),
				queuedGate: await lead.submitGate!(tx, ids.current, { person: false }, "submit", "queued") ?? "passes", flatApplies: await lead.submitGateAppliesIn!(tx, ids.flat) };
		});
		const noted = await note(ids.other);
		await settled([ids.current, ids.flat]);
		return { before, direct, noted: await noted(), lead: await after(ids.current, ids.queued.lead), flat: await after(ids.flat, ids.queued.flat) };
	});
}

/**
 * A store that never had a team, reopened cold after a cold read of the teamed one: what was staged in a commit is read
 * there, a committed read makes no `pi2.teams`, and the flat conversation's queued input is placed as before teams.
 */
async function reopenAbsent(home: string, ids: AbsentIds) {
	return reopened(home, false, async (h, lead, { inbox, summarizing, note, settled, after }) => {
		const before = { teams: await h.snapshot(Teams, context), inbox: await inbox(ids.flat), summarizing: await summarizing(ids.flat) };
		// Staged in a commit thrown away, without teams.ts's writes (which would mark the document as stored for good).
		const staged = await readIn(h, async (tx) => {
			const missing = await tx.hasDoc(Teams);
			(await tx.doc(Teams)).projects[flatProject] = { teams: {}, members: {}, news: {} };
			const kept = await storedProjectTeamsIn(tx, flatProject);
			return { missing, inStore: await tx.hasDoc(Teams), preview: kept.preview, entry: kept.entry !== undefined };
		});
		const direct = await h.commit(async (tx) => {
			const kept = await storedProjectTeamsIn(tx, flatProject);
			const read = { preview: kept.preview, entry: kept.entry !== undefined, applies: await lead.submitGateAppliesIn!(tx, ids.flat),
				reserving: kindOf(await wakeTargetIn(tx, ids.flat, true)), placing: kindOf(await wakeTargetIn(tx, ids.flat)),
				queuedGate: await lead.submitGate!(tx, ids.flat, { person: false }, "submit", "queued") ?? "passes" };
			return { ...read, inStore: await tx.hasDoc(Teams) };
		}, context);
		const committed = await h.snapshot(Teams, context);
		const noted = await note(ids.flatRoot);
		await settled([ids.flat]);
		return { before, staged, direct, committed, noted: await noted(), flat: await after(ids.flat, ids.queued.flat), teams: await h.snapshot(Teams, context) };
	});
}

async function coldRestart(): Promise<void> {
	const before = process.env.PI2_HOME;
	const homes: string[] = [];
	const seed = (kind: SeedKind) => {
		const home = mkdtempSync(join(tmpdir(), SEED_PREFIX[kind]));
		homes.push(home);
		// Its own data folder from its first line, whatever this process was given; no flag of this process is passed on.
		const seeded = spawnSync(process.execPath, [fileURLToPath(import.meta.url), COLD_SEED, kind, home], { encoding: "utf8", env: { ...process.env, PI2_HOME: home } });
		assert.equal(seeded.status, 0, `the seeding process failed: ${seeded.stderr}${seeded.stdout}`);
		return { home, ids: JSON.parse(readFileSync(join(home, "ids.json"), "utf8")) as unknown };
	};
	try {
		const coldStore = seed("teamed"), warmStore = seed("teamed"), absentStore = seed("absent");
		const ids = coldStore.ids as ColdIds;
		assert.deepEqual(warmStore.ids, ids, "both teamed stores are seeded alike");
		// Cold first: nothing of teams has been read or written in this process. Then a store with no teams, still cold. Then
		// the same teamed store with the feature started.
		const cold = await reopenSeeded(coldStore.home, ids, false);
		const absent = await reopenAbsent(absentStore.home, absentStore.ids as AbsentIds);
		const warm = await reopenSeeded(warmStore.home, ids, true);
		assert.deepEqual([absent.before, absent.staged], [{ teams: undefined, inbox: 1, summarizing: 1 }, { missing: false, inStore: true, preview: false, entry: true }],
			"with no pi2.teams stored, a cold read in a commit follows what that commit staged");
		assert.deepEqual([absent.direct, absent.committed], [{ preview: false, entry: false, applies: false, reserving: "legacy", placing: "legacy", queuedGate: "passes", inStore: false }, undefined],
			"with no pi2.teams stored, a committed cold read is flat and makes none, after a cold read of a store that had one");
		assert.deepEqual([absent.noted.status, absent.noted.kinds.at(-1), absent.noted.consulted], ["done", BACKGROUND_ENTRY, 0], "the start's note is appended at once and asks no gate");
		const { status: _absentStatus, ...absentFlat } = absent.flat;
		assert.deepEqual([absentFlat, absent.teams], [{ consulted: [{ gates: 0, allowed: true }], given: true, inbox: 0, ran: true }, undefined],
			"with no pi2.teams stored, the flat conversation's queued input is placed at the summary's end, and none is made");
		const seeded = { preview: true, paused: true, inbox: [1, 1], summarizing: [1, 1] };
		assert.deepEqual([cold.before, warm.before], [seeded, seeded], "each store holds the paused lead, the preview on, both queued inputs and both summaries");
		for (const each of [cold, warm]) {
			assert.deepEqual([each.noted.status, each.noted.kinds.at(-1), each.noted.consulted], ["done", BACKGROUND_ENTRY, 0], "the start's note is appended at once and asks no gate");
			assert.equal(each.direct.flatApplies, false, "a flat project's conversation has no lead gate");
			const { status: _flatStatus, ...flat } = each.flat;
			assert.deepEqual(flat, { consulted: [{ gates: 0, allowed: true }], given: true, inbox: 0, ran: true }, "a flat conversation's queued input is placed at the summary's end, as before teams");
		}
		const held = { inStore: true, preview: true, entry: true, applies: true, reserving: "lead", placing: "hold:paused", queuedGate: false, flatApplies: false };
		const neverRuns = { consulted: [{ gates: 1, allowed: false }], given: false, inbox: 1, ran: false, status: "queued" };
		assert.deepEqual(warm.direct, held, "after the teams feature starts, the lead gate applies and holds the paused lead's queued input");
		assert.deepEqual(warm.lead, neverRuns, "after the teams feature starts, the paused lead never runs");
		// The same store, read before the feature started (#1693).
		assert.deepEqual({ direct: cold.direct, lead: cold.lead }, { direct: held, lead: neverRuns },
			"at a cold restart the paused lead's queued input is held exactly as after the teams feature starts");
	} finally {
		if (before === undefined) delete process.env.PI2_HOME;
		else process.env.PI2_HOME = before;
		for (const home of homes) rmSync(home, { recursive: true, force: true });
	}
}

if (process.argv[2] === undefined || process.argv[2] === COLD) {
	await coldRestart();
	console.log(`ok  ${COLD}`);
}

await fixture(async (store) => {
	const f = await placement(store);
	const { commit, read } = store;
	wireUsage({ harness: read(), context, host: {} as never, settings: {}, providers: {} as never, log() {}, stopping: () => false });
	const kind = "fired-placement-test";
	const limit = (max: number) => commit(async (tx) => { (await tx.doc(Projects)).projects[projectId]!.settings.limits.dailySpend = max; });
	let started!: () => void, done!: () => void;
	const invoked = new Promise<void>((yes) => { started = yes; });
	const settled = new Promise<void>((yes) => { done = yes; });
	defineWakeKind(kind, { isCheck: false, carriesOutsideText: true, check: async () => {}, binding: async () => ({ digest: "bound", handle: null }),
		run: async () => { started(); await settled; return { found: ["outside text"] }; } });
	const { wakeup } = await commit((tx) => saveWakeupIn(tx, { ...scope, kind, title: "Check", words: "Look again.", spec: {}, every: 1, tell: "fired", on: true }));
	const runner = createWakeRunner({ commit, snapshot: (doc) => read().snapshot(doc, context) }, (line) => f.logs.push(line), finishRunIn);
	const confirmed = [(await commit((tx) => wakePastLimit(tx, projectId, f.current)))!];
	const issued = await runner.reserve({ ...scope, id: wakeup.id, revision: wakeup.revision, now: { from: { confirmed }, authorize: () => true } });
	assert.ok(issued.ok);
	const completion = runner.dispatch(issued.ticket);
	await Promise.race([invoked, completion.then((r) => assert.fail(`did not dispatch: ${JSON.stringify(r)}`))]);
	await limit(4); // The person confirmed 5, not this tighter limit.
	done();
	assert.deepEqual(await completion, { ok: true });
	const key = `wakeup:${wakeup.id}:${issued.ticket.runId}`;
	const [item] = await f.held(f.current, "limit", [key], "the runner's notification reaches placement; an uncovered limit holds it");
	assert.deepEqual(item!.confirmed, confirmed, "only the run's actual confirmed readings survive completion");
	assert.equal(item!.person, undefined);
	assert.equal(await f.entry(f.current, key), undefined);
	await commit((tx) => teamIn(tx, f, { paused: { at: Date.now(), by: "person" } }));
	await limit(5);
	await arrivedIn(f.current);
	await f.held(f.current, "paused", [key], "a pause after completion keeps the arrival, even after the limit lifts");
	await commit((tx) => teamIn(tx, f));
	await arrivedIn(f.current);
	await f.given(f.current, key, "Resume gives the same held arrival using its confirmed readings");
	assert.deepEqual(await f.queue(f.current), [], "the committed wake takes the arrival once");
	assert.deepEqual(f.logs, [`woke conversation ${f.current} for wake-up “Check”`], "only one wake placement was logged");
}, "fired check held after completion");

// Each schedule fixture starts two days after the last, at local noon. A Run Now confirms the project's spend for the
// Mac's local day (projects.md 8.3), and a fixture moves its clock minutes on before giving what it confirmed: from a
// start read off the wall clock that could cross midnight, a new decision (#1704). Whole days of milliseconds keep the
// start within an hour of noon across a change of the clock; "manual schedule receipt across midnight" crosses on purpose.
let scheduleClock = new Date().setHours(12, 0, 0, 0);
async function scheduled(store: Parameters<Parameters<typeof withWakeStore>[0]>[0], gated = true) {
	const f = await placement(store, true, scheduleClock += 2 * 86_400_000);
	const { read, commit } = store;
	const unwire = gated ? wireScheduleLeadGate(scheduleLead) : () => {};
	const doc = async () => (await read().snapshot(Schedules, context))!;
	const reservations = () => read().snapshot(ScheduleWakeRuns, context);
	const wire = (agentChange = async () => ({})) => {
		wireSchedules({ harness: read(), context, host: { features: [] } as never, log: (...args) => f.logs.push(args.join(" ")),
			takeSwitch: async () => {}, syncTools: async () => {}, agentChange });
		wireUsage({ harness: read(), context, settings: {}, providers: {} as never, host: {} as never, log() {}, stopping: () => false });
	};
	const sync = async () => setSchedules((await doc())?.schedules ?? {});
	const tick = async () => { await sync(); try { await tickSchedules(); } finally { clearTimeout(scheduleTimer); } };
	const put = async (schedule: Partial<Schedule> = {}) => commit(async (tx) => {
		const at = Date.now();
		const row: Schedule = { id: "s-test", title: "Check", prompt: "Do the check", agentId: lead, lead: team, repeat: { kind: "interval", minutes: 1 },
			enabled: true, nextRunAt: at, lastRunAt: null, lastConversationId: null, pending: null, createdAt: at, ...schedule };
		if (row.lead === undefined) delete row.lead;
		(await tx.doc(Schedules)).schedules[row.id] = row;
		return row;
	});
	setAgents((await read().snapshot(Agents, context))!.agents);
	wire();
	return { ...f, wakesDoc: f.doc, doc, reservations, wire, sync, tick, put, unwire, row: async () => (await doc()).schedules["s-test"]! };
}

await fixture(async (store) => {
	const f = await scheduled(store);
	const timeout = globalThis.setTimeout;
	mock.method(globalThis, "setTimeout", (fn: () => void, ms?: number) => timeout(fn, ms === 60_000 ? 20 : ms));
	try {
		f.moveClock();
		await f.put({ repeat: { kind: "once", at: Date.now() } });
		await f.sync();
		const snapshot = store.read().snapshot.bind(store.read());
		let movedKey: string | undefined;
		mock.method(store.read(), "snapshot", async (...args: Parameters<typeof snapshot>) => {
			if (Object.is(args[0], Wakes) && movedKey === undefined) {
				await store.commit(async (tx) => {
					const { arrived } = await tx.doc(Wakes);
					movedKey = arrived[f.current]![0]!.key;
					arrived[f.earlier] = JSON.parse(JSON.stringify(arrived[f.current]));
					delete arrived[f.current];
					await teamIn(tx, f, { conversation: f.earlier, earlier: [f.current] });
				});
				await f.sync();
				await reloadWakes({ from: f.current, to: f.earlier });
			}
			return snapshot(...args);
		});
		await tickSchedules();
		assert.ok(movedKey, "automatic Start fresh moved the reserved arrival before its first delivery");
		await f.given(f.earlier, movedKey, "the clock alone delivers a one-shot moved before its first attempt");
		assert.equal(await f.entry(f.current, movedKey), undefined);
	} finally { clearTimeout(scheduleTimer); f.unwire(); setAgents({}); setSchedules({}); }
}, "schedule moved before delivery");

await fixture(async (store) => {
	const f = await scheduled(store);
	try {
		await f.put({ id: "first", repeat: { kind: "once", at: Date.now() } });
		await f.put({ id: "disabled" }); await f.put({ id: "retimed" });
		const snapshot = store.read().snapshot.bind(store.read());
		let edited = false;
		mock.method(store.read(), "snapshot", async (...args: Parameters<typeof snapshot>) => {
			if (Object.is(args[0], Wakes) && !edited) {
				edited = true;
				await store.commit(async (tx) => {
					const { schedules } = await tx.doc(Schedules);
					schedules.disabled!.enabled = false;
					schedules.retimed!.nextRunAt = Date.now() + 60_000;
				});
				await f.sync();
			}
			return snapshot(...args);
		});
		await f.tick();
		assert.ok(edited);
		assert.deepEqual(Object.keys((await f.reservations())!.runs), ["first"], "rows disabled or retimed mid-tick reserve nothing");
		assert.deepEqual((await f.queue(f.current)).map((item) => item.ref), ["first"], "neither edited row arrives");
	} finally { f.unwire(); setAgents({}); setSchedules({}); }
}, "schedule due race");

await fixture(async (store) => {
	const f = await scheduled(store);
	try {
		f.moveClock();
		const normal = await store.commit(async (tx) => {
			const key = await queueTeamIn(tx, f.root, f.current, "Normal team message");
			await arriveIn(tx, f.current, item("schedule-wake:stale-origin", "wakeup"));
			await arriveIn(tx, f.earlier, item("schedule-wake:stale-sibling", "wakeup"));
			return key;
		});
		mock.method(store.read(), "conversation", async () => undefined);
		await arrivedIn(f.current);
		await eventually(() => f.queue(f.current), (items) => items.map((item) => item.key).join() === normal, "the missing handle still persists origin drops");
		await eventually(() => f.queue(f.earlier), (items) => items.length === 0, "targetless sibling drops are persisted");
	} finally { f.unwire(); setAgents({}); setSchedules({}); }
}, "schedule drop cleanup");

await fixture(async (store) => {
	const f = await scheduled(store);
	try {
		await store.commit(async (tx) => { delete (await tx.doc(Library)).conversations[f.current]!.projectId; });
		await f.refresh(); // The legacy path sees no project, though committed standing below is teamed again.
		await store.commit(async (tx) => {
			(await tx.doc(Library)).conversations[f.current]!.projectId = projectId;
			await arriveIn(tx, f.current, item("legacy-trigger", "background"));
		});
		await f.put();
		const conversation = store.read().conversation.bind(store.read());
		let reserved = false;
		mock.method(store.read(), "conversation", async (...args: Parameters<typeof conversation>) => {
			if (!reserved) { reserved = true; await f.tick(); }
			return conversation(...args);
		});
		await arrivedIn(f.current);
		const key = (await eventually(f.reservations, (doc) => doc?.runs["s-test"] !== undefined, "the reservation arrives during legacy lookup"))!.runs["s-test"]!.key;
		await f.held(f.current, "limit", ["legacy-trigger", key], "a legacy commit hands a concurrent reservation to teamed admission");
		assert.equal((await f.wakesDoc()).woken[f.current], undefined);
	} finally { f.unwire(); setAgents({}); setSchedules({}); }
}, "schedule legacy race");

await fixture(async (store) => {
	const f = await scheduled(store);
	try {
		f.moveClock(); f.busy(true);
		await f.put(); await f.tick();
		const state = async () => [await f.queue(f.current), await f.reservations(), await f.row(), (await f.wakesDoc()).woken];
		const before = await state();
		const key = (await f.reservations())!.runs["s-test"]!.key;
		const conv = (await store.read().conversation(chat(f.current), context))!;
		const submit = conv.submit.bind(conv);
		let refused = false;
		const racing = mock.method(conv, "submit", async (tx: Tx, draft: unknown) => {
			// Stage the busy state after wake admission; run pi-durable's actual submit against it.
			(await tx.doc(LiveDoc, conv.id)).compactions = [{ taskId: "racing-compaction" as never, trigger: "manual", blocking: false, attempt: 1 }];
			try { return await Reflect.apply(submit, undefined, [tx, draft]); }
			catch (error) { refused = error instanceof ConversationBusy; throw error; }
		});
		mock.method(store.read(), "conversation", async () => conv);
		f.busy(false); await arrivedIn(f.current);
		await eventually(async () => refused, Boolean, "the real submit refuses as busy after admission");
		assert.deepEqual(await state(), before, "the busy refusal rolls back queue, reservation, run fields, next time and count");
		racing.mock.restore();
		await arrivedIn(f.current);
		await f.given(f.current, key, "the busy reservation retries exactly once");
		assert.equal((await f.wakesDoc()).woken[f.current]?.length, 1);
		assert.deepEqual(await f.queue(f.current), []);
	} finally { f.unwire(); setAgents({}); setSchedules({}); }
}, "schedule busy rollback");

await fixture(async (store) => {
	const f = await scheduled(store, false);
	try {
		await store.commit(async (tx) => { (await tx.doc(Projects)).projects[projectId]!.settings.limits.dailySpend = null; });
		const row = await f.put();
		await f.tick();
		const ran = await f.row();
		assert.equal(JSON.stringify(await f.doc()), JSON.stringify({ schedules: { [row.id]: { ...row, nextRunAt: Date.now() + 60_000,
			lastRunAt: Date.now(), lastConversationId: ran.lastConversationId } } }), "gate off preserves the stored schedule bytes");
		assert.ok(ran.lastConversationId !== null && ran.lastConversationId !== f.current, "gate off still starts an ordinary conversation");
		await f.sync();
		const manual = await runScheduleNow({ id: row.id }, async () => { assert.fail("gate off must not resolve the proof"); });
		assert.ok(manual.conversationId !== null && manual.conversationId !== ran.lastConversationId && manual.conversationId !== f.current);
		assert.equal((await f.row()).nextRunAt, ran.nextRunAt);
		assert.equal(await f.reservations(), undefined, "gate off creates no reservation document");
	} finally { f.unwire(); setAgents({}); setSchedules({}); }
}, "schedule ungated");

await fixture(async (store) => {
	const f = await scheduled(store);
	const start = Date.now();
	const library = () => store.read().snapshot(Library, context);
	try {
		const before = Object.keys((await library())!.conversations);
		await f.put();
		await f.sync();
		await store.commit(async (tx) => { (await tx.doc(Teams)).preview!.on = false; });
		await f.tick();
		const run = (await f.reservations())!.runs["s-test"]!;
		await f.held(f.current, "preview", [run.key], "a stamped schedule waits without a holdReason while preview is off");
		assert.deepEqual(Object.keys((await library())!.conversations), before, "a stamped run creates no conversation");
		assert.equal((await f.row()).holdReason, undefined);
		assert.equal((await f.row()).nextRunAt, start + 60_000);
		assert.equal((await f.queue(f.current))[0]!.label, "schedule “Check”");
		await store.restart();
		const boot = await f.boot();
		f.wire();
		await store.preview();
		await f.held(f.current, "limit", [run.key], "the same reservation after reopen checks the project limit");
		const { conversation: fresh } = await boot.fresh.handlers!["teams.startFresh"]!({ teamId: team }, undefined as never) as { conversation: number };
		await f.held(fresh, "limit", [run.key], "Start fresh carries the scheduled wake to its current lineage");
		await f.refresh();
		await store.commit(async (tx) => { (await tx.doc(Teams)).projects[projectId]!.teams[team]!.paused = { at: start, by: "person" }; });
		await f.held(fresh, "paused", [run.key], "a pause keeps the schedule's wake reserved");
		f.moveClock();
		await f.tick();
		assert.equal((await f.reservations())!.runs["s-test"]!.key, run.key, "while held no second occurrence is queued");
		assert.equal((await f.row()).nextRunAt, start + 60_000, "while held nextRunAt does not advance again");
		f.budget(1);
		await store.commit(async (tx) => {
			(await tx.doc(Wakes)).woken[fresh] = Array(30).fill(Date.now() - 100);
			delete (await tx.doc(Teams)).projects[projectId]!.teams[team]!.paused;
		});
		await eventually(f.wakesDoc, (doc) => doc.held[fresh]?.why === "budget", "today's budget holds the reserved wake");
		f.budget(undefined);
		await arrivedIn(fresh);
		await eventually(f.wakesDoc, (doc) => doc.held[fresh]?.why === "cap", "the hourly cap delays the wake after Resume");
		assert.equal(await f.entry(fresh, run.key), undefined);
		await store.commit(async (tx) => { delete (await tx.doc(Wakes)).woken[fresh]; });
		await arrivedIn(fresh);
		await f.given(fresh, run.key, "when the cap lifts only the current lead receives the schedule");
		assert.equal(await f.entry(f.current, run.key), undefined);
		assert.equal((await f.row()).lastConversationId, fresh);
		assert.equal((await f.row()).lastRunAt, start);
		assert.equal((await f.row()).nextRunAt, Date.now() + 60_000, "times missed while held skip to the next occurrence");
		assert.equal((await f.reservations())!.runs["s-test"], undefined, "placement consumes the reservation");
		await store.restart();
		await f.boot(); f.wire(); await f.tick();
		assert.equal((await store.read().snapshot(Wakes, context))!.woken[fresh]?.length, 1, "no second submission after reopen");
		const at = Date.now() + 60_001;
		f.setClock(at);
		await f.put({ repeat: { kind: "once", at } });
		await store.commit(async (tx) => {
			const teams = await tx.doc(Teams);
			teams.preview!.on = false;
			const row = teams.projects[projectId]!.teams[team]!;
			row.conversation = null; row.earlier = [];
		});
		await f.tick();
		assert.equal((await f.row()).nextRunAt, null, "reservation exhausts a one-shot even without an address");
		const waiting = (await f.reservations())!.runs["s-test"]!;
		assert.equal(waiting.anchored, false);
		await store.commit(async (tx) => { (await tx.doc(Teams)).projects[projectId]!.teams[team]!.conversation = fresh; });
		await store.preview(); await f.sync();
		await assert.rejects(runScheduleNow({ id: "s-test" }, async () => true), { message: "This schedule already has a run waiting for its team." });
		assert.deepEqual((await f.reservations())!.runs["s-test"], waiting, "Run Now leaves the unanchored reservation for recovery");
		await f.tick();
		await f.given(fresh, waiting.key, "recovery hands off the disabled one-shot when it has an address");
	} finally { f.unwire(); setAgents({}); setSchedules({}); }
}, "schedule timed");

await fixture(async (store) => {
	const f = await scheduled(store);
	const promotion = "This schedule's agent now leads a team: allow this schedule again on its page.";
	const lost = "This schedule's agent no longer leads the team it was allowed for: allow this schedule again on its page.";
	const remove = (removed: boolean) => store.commit(async (tx) => {
		const row = (await tx.doc(Teams)).projects[projectId]!.teams[team]!;
		if (removed) row.removedAt = Date.now(); else delete row.removedAt;
	});
	const save = async () => { await f.sync(); await scheduleRequests["schedules.save"]!({ schedule: { ...(await f.row()), enabled: true } }); };
	try {
		await remove(true);
		f.wire(async () => { await remove(false); return {}; });
		await f.put({ lead: undefined });
		await f.tick();
		f.wire();
		assert.equal((await f.row()).holdReason, promotion, "init holds a stampless schedule after promotion");
		assert.equal((await f.row()).pending, null, "a refused init queues no ordinary run");
		await remove(true);
		await f.tick();
		assert.equal((await f.row()).holdReason, promotion, "returning to the old standing does not clear the hold");
		await save();
		assert.equal((await f.row()).holdReason, undefined, "a person's save clears the hold");
		await f.put({ id: "stamped" });
		await f.tick();
		assert.equal((await f.doc()).schedules.stamped!.holdReason, lost, "queue commit holds a stamped schedule after loss of standing");
		assert.equal((await f.doc()).schedules.stamped!.nextRunAt, Date.now(), "a queue-time mismatch never advances the schedule");
		await remove(false);
		await f.put({ lead: undefined, pending: { conversationId: f.earlier, runAt: Date.now() } });
		await store.restart(); f.wire(); await f.tick();
		assert.equal((await f.row()).holdReason, promotion, "delivery after restart holds a promoted ordinary pending run");
		await f.put({ pending: { conversationId: f.earlier, runAt: Date.now() } });
		await remove(true); await f.tick();
		assert.equal((await f.row()).holdReason, lost, "delivery after restart also fences a stamped legacy pending run");
		await remove(false);
		const boot = await f.boot();
		await f.put(); await f.tick();
		const key = (await f.reservations())!.runs["s-test"]!.key;
		await f.held(f.current, "limit", [key], "a matching stamped run was queued before its standing changed");
		await remove(true);
		await eventually(f.row, (row) => row.holdReason === lost, "placement holds a run when its lead loses standing after arrival");
		assert.equal((await f.reservations())!.runs["s-test"], undefined);
		assert.equal(await f.entry(f.current, key), undefined);
		await remove(false);
		const at = Date.now() + 60_001;
		f.setClock(at);
		const candidate = await f.put({ lead: undefined, repeat: { kind: "once", at } });
		await f.sync();
		const original = store.read().createConversation.bind(store.read());
		const interpose = mock.method(store.read(), "createConversation", async (...args: Parameters<typeof original>) => {
			try { return await original(...args); }
			catch (error) {
				await store.commit(async (tx) => { (await tx.doc(Teams)).preview!.on = false; });
				f.setClock(at - 1);
				await save();
				f.setClock(at);
				await store.preview();
				throw error;
			}
		});
		await f.tick();
		interpose.mock.restore();
		assert.equal(interpose.mock.callCount(), 1, "the old creation reached its guarded init before the save");
		assert.deepEqual(await f.row(), candidate, "a byte-identical concurrent save wins before the hold-only commit");
		await f.tick();
		assert.equal((await f.row()).holdReason, promotion, "the saved row is judged only by a fresh due attempt");
		for (const method of ["save", "delete"]) {
			await f.put({ id: `s-${method}` }); await f.tick();
			const key = (await f.reservations())!.runs[`s-${method}`]!.key;
			await f.held(f.current, "limit", [key], `a run waits before ${method}`);
			await f.sync();
			if (method === "save") await scheduleRequests["schedules.save"]!({ schedule: (await f.doc()).schedules[`s-${method}`] });
			else await scheduleRequests["schedules.delete"]!({ id: `s-${method}` });
			assert.equal((await f.reservations())!.runs[`s-${method}`], undefined, `${method} retires the reservation in its own commit`);
			boot.waking.usageChanged!();
			await eventually(() => f.queue(f.current), (items) => items.length === 0, `${method} retires the wake without submitting stale text`);
			assert.equal(await f.entry(f.current, key), undefined);
		}
		await store.commit(async (tx) => {
			await putMember(tx, projectId, otherLead, team);
			(await tx.doc(Projects)).projects[projectId]!.settings.limits.dailySpend = null;
		});
		await f.put({ id: "member", lead: undefined, agentId: otherLead });
		await f.tick();
		const member = (await f.doc()).schedules.member!;
		assert.equal(await pinnedTeamOf(projectId, member.lastConversationId!, store.read()), team, "gated ordinary member run pins its checked team");
	} finally { f.unwire(); setAgents({}); setSchedules({}); }
}, "schedule fences");

const person = async () => true;
const lostStamp = "This schedule's agent no longer leads the team it was allowed for: allow this schedule again on its page.";
const waitingRun = "This schedule already has a run waiting for its team.";
function limitOf(error: unknown): LimitReading {
	const limit = (error as { data?: { limit: LimitReading } }).data?.limit;
	assert.ok(limit?.id && limit.reason);
	assert.equal((error as Error).message, `Past the project's limit: ${limit.reason}. Work already running carries on.`);
	return limit;
}

await fixture(async (store) => {
	const f = await scheduled(store);
	const { commit } = store;
	const row = await f.put({ nextRunAt: Date.now() + 60_000 });
	const state = async () => [await f.doc(), await f.reservations(), await f.queue(f.current)];
	const teamRow = async (tx: Tx) => (await tx.doc(Teams)).projects[projectId]!.teams[team]!;
	const run = async (confirmLimit?: unknown) => { await f.sync(); return runScheduleNow({ id: row.id, confirmLimit }, person); };
	try {
		const before = await state();
		await f.sync();
		const notPerson = { message: "Only the person can run a lead's schedule now. Nothing was run." };
		await assert.rejects(scheduleRequests["schedules.runNow"]!({ id: row.id }), notPerson);
		assert.deepEqual(await state(), before, "the exported handler with no proof changes nothing stored");
		await assert.rejects(runScheduleNow({ id: row.id, person: true, device: {}, confirmLimit: {} }, async () => false), notPerson);
		assert.deepEqual(await state(), before, "an untrusted connection reserves nothing, even with forged caller fields");
		await f.put({ holdReason: lostStamp, pending: { conversationId: f.earlier, runAt: Date.now() } });
		await commit(async (tx) => { (await tx.doc(Teams)).preview!.on = false; });
		await assert.rejects(run({}), { message: lostStamp });
		await f.put({ pending: { conversationId: f.earlier, runAt: Date.now() } });
		await assert.rejects(run({}), { message: "Teams are off: turn Teams on to run this schedule." });
		await store.preview();
		await assert.rejects(run({}), { message: waitingRun });
		await f.put(); await f.tick();
		await f.held(f.current, "limit", [(await f.reservations())!.runs[row.id]!.key], "a timed run is outstanding");
		await assert.rejects(run({}), { message: waitingRun });
		await scheduleRequests["schedules.delete"]!({ id: row.id });
		await f.put(row);
		await commit(async (tx) => { (await teamRow(tx)).conversation = null; });
		await assert.rejects(run({}), { message: "This schedule's team has no conversation to wake yet. Nothing was run." });
		await commit(async (tx) => { const here = await teamRow(tx); here.conversation = f.current; here.removedAt = Date.now(); });
		await assert.rejects(run({}), { message: lostStamp });
		assert.equal((await f.row()).holdReason, lostStamp, "reservation-time loss is held durably before refusing");
		assert.deepEqual((await f.reservations())!.runs, {}, "all refusals reserve nothing");
	} finally { clearTimeout(scheduleTimer); f.unwire(); setAgents({}); setSchedules({}); }
}, "manual schedule guards");

await fixture(async (store) => {
	const f = await scheduled(store);
	const { commit } = store;
	const run = () => runScheduleNow({ id: "s-test" }, person);
	try {
		await f.put({ enabled: false, nextRunAt: null }); await f.sync();
		await commit(async (tx) => { (await tx.doc(Projects)).projects[projectId]!.settings.limits.dailySpend = null; });
		const before = [await f.row(), await f.reservations()];
		for (const archiveProject of [true, false]) {
			const archive = (on: boolean) => commit(async (tx) => {
				const target = archiveProject ? (await tx.doc(Projects)).projects[projectId]! : (await tx.doc(Library)).conversations[f.current]!;
				if (on) target.archivedAt = Date.now(); else delete target.archivedAt;
			});
			await archive(true);
			await assert.rejects(run(), { message: "This schedule's team cannot be woken now. Nothing was run." });
			assert.deepEqual([await f.row(), await f.reservations()], before, "an unavailable destination with a matching stamp writes nothing");
			await archive(false);
		}
		assert.deepEqual(await run(), { conversationId: f.current }, "restoring a destination allows Run Now without a save");
		await eventually(f.row, (row) => row.lastConversationId === f.current, "the restored destination receives the wake");
	} finally { clearTimeout(scheduleTimer); f.unwire(); setAgents({}); setSchedules({}); }
}, "manual schedule destination recovery");

await fixture(async (store) => {
	const f = await scheduled(store);
	const { commit, read } = store;
	try {
		await f.put({ enabled: false, nextRunAt: null });
		await commit(async (tx) => { (await tx.doc(Projects)).projects[projectId]!.settings.limits.dailySpend = null; });
		await f.tick();
		const before = scheduleTimer;
		const snapshot = read().snapshot.bind(read());
		const failure = mock.method(read(), "snapshot", async (...args: Parameters<typeof snapshot>) => {
			if (Object.is(args[0], Wakes)) throw new Error("notification failed after commit");
			return snapshot(...args);
		});
		assert.deepEqual(await runScheduleNow({ id: "s-test" }, person), { conversationId: f.current }, "a failed notification does not fail Run Now");
		failure.mock.restore();
		assert.ok(scheduleTimer !== undefined && scheduleTimer !== before, "the disabled schedule rearms after the failed notification");
		assert.ok(f.logs.some((line) => line.includes("arrival notification failed: Error: notification failed after commit")));
		const key = (await f.reservations())!.runs["s-test"]!.key;
		assert.deepEqual((await f.queue(f.current)).map((item) => item.key), [key], "reservation and arrival are already durable");
		await f.tick();
		await f.given(f.current, key, "the scheduler retries the failed notification");
	} finally { clearTimeout(scheduleTimer); f.unwire(); setAgents({}); setSchedules({}); }
}, "manual schedule notification failure");

await fixture(async (store) => {
	const f = await scheduled(store);
	const { commit, read } = store;
	const start = Date.now(), due = start + 60_000;
	const schedule = await f.put({ nextRunAt: due });
	const run = (confirmLimit?: string, id = schedule.id) => runScheduleNow({ id, confirmLimit }, person);
	const limits = async (tx: Tx) => (await tx.doc(Projects)).projects[projectId]!.settings.limits;
	const teamRow = async (tx: Tx) => (await tx.doc(Teams)).projects[projectId]!.teams[team]!;
	let reading!: LimitReading;
	const refused = (token?: string, id?: string) => assert.rejects(run(token, id), (error) => { reading = limitOf(error); return true; });
	const setModel = (modelId: string) => commit(async (tx) => {
		(await tx.doc(Library)).conversations[f.current]!.ownModel = true;
		(await tx.doc(AgentDoc, chat(f.current))).model = { provider: "demo", modelId };
	});
	const plan = { id: "demo", name: "Demo", plan: null, note: null, reports: "usage", source: "usage", error: null, errorAt: null,
		windows: [{ id: "weekly", label: "This week", usedPercent: 90, resetsAt: null }] } as const;
	const plans = () => [{ ...plan, reports: "usage" as const, fetchedAt: Date.now(), windows: [...plan.windows] }];
	try {
		await setModel("demo-1"); await f.sync();
		await refused();
		assert.equal(reading.limit, "dailySpend");
		assert.deepEqual(await f.queue(f.current), []);
		assert.equal(await f.reservations(), undefined);
		const token = reading.id;
		await f.put({ ...schedule, id: "different" }); await f.sync(); await refused(token, "different");
		await scheduleRequests["schedules.delete"]!({ id: "different" });
		await f.put({ ...schedule, prompt: "Other prompt" }); await f.sync(); await refused(token);
		await f.put(schedule); await f.sync();
		await setModel("demo-2"); await refused(token); await setModel("demo-1");
		await commit((tx) => teamIn(tx, f, { conversation: f.earlier, earlier: [f.current] }));
		await refused(token);
		await commit((tx) => teamIn(tx, f));
		const changeTeam = (from: string, to: string) => commit(async (tx) => {
			const entry = (await tx.doc(Teams)).projects[projectId]!;
			entry.teams[to] = { ...entry.teams[from]!, id: to }; delete entry.teams[from];
			entry.members[lead] = to;
			(await tx.doc(Schedules)).schedules[schedule.id]!.lead = to;
		});
		await changeTeam(team, otherTeam); await f.sync(); await refused(token);
		await changeTeam(otherTeam, team); await f.sync();
		const changeLead = (from: string, to: string) => commit(async (tx) => {
			const { agents } = await tx.doc(Agents);
			agents[to] = { ...agents[from]!, id: to }; delete agents[from];
			const entry = (await tx.doc(Teams)).projects[projectId]!;
			entry.teams[team]!.lead = to; entry.members[to] = team; delete entry.members[from];
			for (const meta of Object.values((await tx.doc(Library)).conversations)) if (meta.agentId === from) meta.agentId = to;
			(await tx.doc(Schedules)).schedules[schedule.id]!.agentId = to;
		});
		await changeLead(lead, "replacement"); await f.sync(); await refused(token);
		await changeLead("replacement", lead); await f.sync();
		const changeProject = (from: string, to: string) => commit(async (tx) => {
			const { projects } = await tx.doc(Projects);
			projects[to] = { ...projects[from]!, id: to }; delete projects[from];
			const rows = (await tx.doc(Teams)).projects;
			rows[to] = rows[from]!; delete rows[from];
			for (const row of Object.values(rows[to]!.teams)) { row.projectId = to; if (row.above === from) row.above = to; }
			for (const agent of Object.values((await tx.doc(Agents)).agents)) if (agent.projectId === from) agent.projectId = to;
			for (const meta of Object.values((await tx.doc(Library)).conversations)) if (meta.projectId === from) meta.projectId = to;
		});
		await changeProject(projectId, "p-replacement"); await refused(token);
		await changeProject("p-replacement", projectId);
		// An edit between the snapshot and reservation is a race even when the row bytes stay identical.
		const snapshot = read().snapshot.bind(read());
		const race = mock.method(read(), "snapshot", async (...args: Parameters<typeof snapshot>) => {
			const value = await snapshot(...args);
			if (Object.is(args[0], ScheduleWakeRuns)) await commit(async (tx) => { (await tx.doc(ScheduleWakeRuns)).edits[schedule.id] = "new-edit"; });
			return value;
		});
		await assert.rejects(run(token), /schedule changed/);
		race.mock.restore();
		await refused(token);
		const confirmed = reading;
		await commit(async (tx) => { (await tx.doc(Teams)).preview!.on = false; });
		await assert.rejects(run(confirmed.id), { message: "Teams are off: turn Teams on to run this schedule." });
		await store.preview();
		await commit(async (tx) => { (await teamRow(tx)).paused = { at: start, by: "person" }; });
		const calls = await Promise.allSettled([run(confirmed.id), run(confirmed.id)]);
		assert.deepEqual(calls.filter((r) => r.status === "fulfilled"), [{ status: "fulfilled", value: { conversationId: f.current } }]);
		assert.equal((calls.find((r) => r.status === "rejected") as PromiseRejectedResult).reason.message, waitingRun);
		const key = (await f.reservations())!.runs[schedule.id]!.key;
		await f.held(f.current, "paused", [key], "a confirmed Run Now waits without resuming its team");
		assert.deepEqual((await f.queue(f.current))[0]!.confirmed, [confirmed]);
		assert.equal((await f.queue(f.current))[0]!.person, undefined);
		assert.equal((await f.row()).nextRunAt, due);
		await store.restart(); await f.boot(); f.wire();
		projectLimits({ features: [{ planLimits: plans }] } as unknown as Host, {} as Engine);
		await commit(async (tx) => { delete (await teamRow(tx)).paused; (await limits(tx)).planShare = 80; });
		const timeout = globalThis.setTimeout, delays = new Map<ReturnType<typeof setTimeout>, number | undefined>();
		const clock = mock.method(globalThis, "setTimeout", (fn: () => void, ms?: number) => {
			const timer = timeout(fn, ms); delays.set(timer, ms); return timer;
		});
		f.setClock(due + 120_000); await f.tick();
		assert.equal(delays.get(scheduleTimer!), 60_000, "an overdue time behind a manual run does not spin the timer");
		clock.mock.restore();
		await f.held(f.current, "limit", [key], "the receipt did not cover a newly breached plan window");
		await commit(async (tx) => { (await limits(tx)).planShare = null; });
		await arrivedIn(f.current);
		await f.given(f.current, key, "the durable receipt still covers spend after restart");
		assert.equal((await f.row()).nextRunAt, due, "manual placement does not eat a due occurrence");
		assert.equal((await f.reservations())!.runs[schedule.id], undefined);
		assert.equal((await f.wakesDoc()).woken[f.current]?.length, 1);
		await f.sync(); await refused(confirmed.id);
		await f.tick();
		const timed = (await f.reservations())!.runs[schedule.id]!;
		assert.notEqual(timed.key, key);
		await f.held(f.current, "limit", [timed.key], "the next tick reserves one new, automatic occurrence");
		assert.equal((await f.row()).nextRunAt, Date.now() + 60_000);
		assert.equal(Object.keys((await read().snapshot(Library, context))!.conversations).length, 4);
	} finally { clearTimeout(scheduleTimer); f.unwire(); setAgents({}); setSchedules({}); }
}, "manual schedule receipt and clock");

// The control for the noon above: a receipt for one day's spend, given after the Mac's midnight, is held as a new day's.
await fixture(async (store) => {
	const f = await scheduled(store);
	const { commit } = store;
	const midnight = new Date(Date.now()).setHours(24, 0, 0, 0);
	const paused = (on: boolean) => commit(async (tx) => {
		const row = (await tx.doc(Teams)).projects[projectId]!.teams[team]!;
		if (on) row.paused = { at: Date.now(), by: "person" }; else delete row.paused;
	});
	try {
		const schedule = await f.put({ nextRunAt: midnight + 3_600_000 });
		await commit(async (tx) => {
			(await tx.doc(Library)).conversations[f.current]!.ownModel = true;
			(await tx.doc(AgentDoc, chat(f.current))).model = { provider: "demo", modelId: "demo-1" };
		});
		await f.sync();
		f.setClock(midnight - 60_000);
		let reading!: LimitReading;
		await assert.rejects(runScheduleNow({ id: schedule.id }, person), (error) => { reading = limitOf(error); return true; });
		assert.equal(reading.resetsAt, midnight, "the reading is for the day before midnight");
		await paused(true);
		assert.deepEqual(await runScheduleNow({ id: schedule.id, confirmLimit: reading.id }, person), { conversationId: f.current });
		const key = (await f.reservations())!.runs[schedule.id]!.key;
		await f.held(f.current, "paused", [key], "the confirmed run waits for its team");
		f.setClock(midnight + 60_000);
		await paused(false);
		await arrivedIn(f.current);
		await f.held(f.current, "limit", [key], "a receipt for the day before midnight does not cover the day after");
		assert.equal(await f.entry(f.current, key), undefined);
	} finally { clearTimeout(scheduleTimer); f.unwire(); setAgents({}); setSchedules({}); }
}, "manual schedule receipt across midnight");

const queuedWakeGate: NonNullable<HarnessSettings["checkQueuedInput"]> = (tx, id, origin) =>
	origin !== undefined && "wakes" in origin ? checkQueuedWakeInput(tx, Number(id), origin, [leadSubmitGate])
		: leadSubmitGate(tx, Number(id), origin ?? { person: false }, "submit", "queued").then((refusal) => refusal === undefined);

const oldModel = { provider: "demo", modelId: "demo-1" }, newModel = { provider: "full-plan", modelId: "offered" };
const applyModel: HarnessSettings = { placeInput: async (tx, id) => { await followAgent(tx, Number(id)); } };

async function changeWakeModel({ commit }: Parameters<Parameters<typeof withWakeStore>[0]>[0], id: number) {
	wireDefaultModel({ settings: {}, saveSettings() {}, providers: { models: { getModel: () => ({}) } } as never,
		host: {} as Host, log() {}, followersChanged() {} });
	projectLimits({ features: [{ planLimits: () => [{ id: newModel.provider, name: "Full plan", plan: null, reports: "usage",
		fetchedAt: Date.now(), windows: [{ id: "weekly", label: "This week", usedPercent: 90, resetsAt: null }] }] }] } as unknown as Host, {} as Engine);
	const set = (model: typeof oldModel) => commit(async (tx) => { (await tx.doc(Agents)).agents[lead]!.model = model; });
	await commit(async (tx) => {
		const limits = (await tx.doc(Projects)).projects[projectId]!.settings.limits;
		limits.dailySpend = null;
		limits.planShare = 80;
		(await tx.doc(AgentDoc, chat(id))).model = oldModel;
	});
	await set(oldModel);
	return set;
}

for (const check of ["reservation", "placement"] as const) await fixture(async (store) => {
	const f = await scheduled(store);
	try {
		const set = await changeWakeModel(store, f.current);
		const row = await f.put(); await f.sync();
		const run = () => runScheduleNow({ id: row.id }, person);
		if (check === "reservation") {
			await set(newModel);
			await assert.rejects(run, (error) => limitOf(error).provider === newModel.provider);
			assert.equal(await f.reservations(), undefined);
			assert.deepEqual(await f.queue(f.current), []);
			await set(oldModel);
		}
		f.busy(true);
		await run();
		const key = (await f.reservations())!.runs[row.id]!.key;
		if (check === "placement") {
			await set(newModel);
			f.busy(false); await arrivedIn(f.current);
			await f.held(f.current, "limit", [key], "the reserved wake must check the newly selected provider");
			assert.equal(await f.entry(f.current, key), undefined);
			await set(oldModel);
		}
		f.busy(false); await arrivedIn(f.current);
		await f.given(f.current, key, "switching back releases the wake");
	} finally { clearTimeout(scheduleTimer); f.unwire(); setAgents({}); setSchedules({}); }
}, `schedule next model at ${check}`, applyModel);

await fixture(async (store) => {
	const f = await placement(store);
	const { commit, read } = store;
	const set = await changeWakeModel(store, f.current);
	const conv = (await read().conversation(chat(f.current), context))!;
	const queued = await commit(async (tx) => {
		const live = await tx.doc(LiveDoc, conv.id);
		live.compactions = [{ taskId: "test-busy" as never, trigger: "manual", blocking: true, attempt: 1 }];
		const inputOrigin = { person: false, wakes: [{ person: false }] };
		const id = await conv.submit(tx, { type: "input", content: "queued wake", inputOrigin });
		delete live.compactions;
		return id;
	});
	const drain = () => conv.submit({ type: "input", content: "drain" }, context);
	const inbox = async () => (await read().snapshot(InboxDoc, conv.id, context))!.items.map(({ id }) => id);
	assert.deepEqual(await inbox(), [queued]);
	await set(newModel);
	const later = await drain();
	assert.deepEqual(await inbox(), [queued, later.id], "the real queued boundary holds the wake on the new plan");
	await set(oldModel); await drain();
	assert.ok(!(await inbox()).includes(queued), "the same queued wake can be given after switching back");
	await conv.abort(context);
}, "queued wake next model", { ...applyModel, checkQueuedInput: queuedWakeGate });

{
	const calls: ConversationId[] = [];
	let probe: "direct" | "conversation" | "task" | "placement" = "direct";
	let taskId: TaskId;
	const hookKind = "test.placement-hook", inputKind = "test.placement-input";
	await fixture(async ({ commit, read }) => {
		const { root, current } = await commit(projectIn);
		taskId = await commit((tx) => tx.createTask(teamTask, null, { ownership: { kind: "conversation" }, conversationId: chat(root) }));
		const conv = (await read().conversation(chat(current), context))!;
		const input = (text: string) => ({ type: "input" as const, content: text, requestId: text, entry: { kind: inputKind, data: text } });
		const inbox = async () => (await read().snapshot(InboxDoc, conv.id, context))!.items.map(({ id, mode }) => ({ id, mode }));
		const entries = async () => (await conv.entries({ order: "ascending" }, 20, undefined, context)).items
			.filter(({ kind }) => kind === hookKind || kind === inputKind).map(({ data }) => data);
		await conv.submit(input("direct"), context);
		await conv.waitForIdle(context); // No model is configured; nothing makes a request.
		assert.deepEqual(calls.splice(0), [conv.id]);
		const direct = ["hook 1", "direct"];
		assert.deepEqual(await entries(), direct);

		// Hold placement without running a task, then let an idle submit drain the inbox in its own commit.
		const queued = await commit(async (tx) => {
			const live = await tx.doc(LiveDoc, conv.id);
			live.compactions = [{ taskId: "test-placement-busy" as never, trigger: "manual", blocking: true, attempt: 1 }];
			const id = await conv.submit(tx, { ...input("queued"), whenBusy: "steer" });
			delete live.compactions;
			return id;
		});
		const pending = [{ id: queued, mode: "steer" }];
		assert.deepEqual(await inbox(), pending);
		assert.deepEqual(calls, [], "enqueue is not placement");
		const later = () => conv.submit(input("later"), context);
		for (const method of ["conversation", "task"] as const) {
			probe = method;
			await assert.rejects(later, (error) => error instanceof ReadAfterWrite &&
				error.message === `Tx.${method}() cannot read tables after the first table write`);
			assert.deepEqual(calls.splice(0), [conv.id, conv.id], "the guard aborts the second placement callback");
			assert.deepEqual(await entries(), direct, "even the earlier queued input's append rolled back");
			assert.deepEqual(await inbox(), pending);
			await commit(async (tx) => {
				assert.equal((await tx.submission(queued))?.status, "queued");
				assert.equal(await tx.submissionByRequest(conv.id, "later"), undefined);
			});
		}
		probe = "placement";
		await later();
		await conv.waitForIdle(context);
		assert.deepEqual(calls, [conv.id, conv.id]);
		assert.deepEqual(await entries(), [...direct, "hook 1", "queued", "hook 2", "later"]);
		assert.deepEqual(await inbox(), []);
	}, "placement hook table read order", { placeInput: async (tx, id) => {
		calls.push(id);
		if (probe === "conversation" || probe === "task") {
			// The first hook does not write: only Harness placement can have staged table edits here.
			if (calls.length === 2) await (probe === "conversation" ? tx.conversation(id) : tx.task(taskId));
			return;
		}
		if (probe === "direct") {
			assert.equal((await tx.conversation(id))?.id, id);
			assert.equal((await tx.task(taskId))?.id, taskId);
		}
		await tx.appendEntry(id, { kind: hookKind, data: `hook ${calls.length}` });
	} });
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

if (process.argv[2] === undefined || process.argv[2] === "placement exact generation tool wait") {
	const home = mkdtempSync(join(tmpdir(), "pi2-placement-tool-wait-"));
	const approval = deferred<TaskId>(), allow = deferred<void>(), nested = deferred<TaskId>(), finish = deferred<void>();
	const clock = new AbortController();
	const deadline = wait(10 * 60_000, undefined, { signal: clock.signal }).then(() => assert.fail("missing tool wait checkpoint"));
	deadline.catch(() => {});
	const reached = <T>(promise: Promise<T>) => Promise.race([promise, deadline]);
	let harness: Harness | undefined;
	try {
		const faux = fauxProvider({ provider: "tool-wait-fixture", models: [{ id: "test" }] });
		faux.setResponses([fauxAssistantMessage([fauxToolCall("first", {}), fauxToolCall("outer", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("Done")]);
		const models = createModels(); models.setProvider(faux.provider);
		const registry = createRegistry();
		let finishedTool!: TaskId;
		const extension = { name: "tool-wait-fixture", tools: [
			defineTool({ name: "first", description: "Finish without a wait.", parameters: obj({}),
				execute: async (_args, api) => { finishedTool = api.taskId; return { output: [] }; } }),
			defineTool({ name: "outer", description: "Wait, then call another tool.", parameters: obj({}),
				execute: async (_args, api, ctx) => { await api.executeTool("inner", {}, ctx); return { output: [] }; } }),
			defineTool({ name: "inner", description: "A nested wait.", parameters: obj({}), callers: ["tools"],
				execute: async (_args, api) => { nested.resolve(api.taskId); await finish.promise; return { output: [] }; } }),
		], hooks: [hook(ToolTask, { beforeTool: async (call, api) => {
			if (call.name === "outer") { approval.resolve(api.taskId); await allow.promise; }
		} })] };
		registry.install(extension);
		type Place = NonNullable<HarnessSettings["placeInput"]>;
		type Prove = NonNullable<Parameters<Place>[3]["generationWaitsOnTool"]>;
		let place: (tx: Tx, id: ConversationId, now: number, proof: { generationWaitsOnTool: Prove }) => Promise<void> = async () => {};
		const storage = await openNodeSqliteStorage(join(home, "session.sqlite"));
		const h = harness = await Harness.open(storage, { registry, models, settings: {
			toolExecution: "sequential", placeInput: (tx, id, now, { generationWaitsOnTool }) => {
				assert.ok(generationWaitsOnTool);
				return place(tx, id, now, { generationWaitsOnTool });
			},
		} }, context);
		const ownership = { kind: "ownerless" } as const;
		const owner = await h.createConversation({ ownership, agent: { model: { provider: "tool-wait-fixture", modelId: "test" }, extensions: [extension] } }, context);
		const receiver = await h.createConversation({ ownership }, context);
		await owner.submit({ type: "input", content: "Start the tool round" }, context);
		const tool = await reached(approval.promise);
		const generation = (await h.snapshot(LiveDoc, owner.id, context))!.run!.taskId;
		const [toolRecord, genRecord] = await h.commit(async (tx) => [(await tx.task(tool))!, (await tx.task(generation))!], context);
		const { state } = genRecord;
		assert.equal(state.status, "waiting");
		assert.deepEqual(state.on, [tool]);
		assert.deepEqual((state.checkpoint as { tools: TaskId[] }).tools, [finishedTool, tool]);
		const draft = (requestId: string) => ({ type: "input" as const, content: requestId, requestId });
		const submit = (requestId: string) => receiver.submit(draft(requestId), context);
		const probe = async (label: string) => { await submit(label); await receiver.waitForIdle(context); };
		const mark = "test.exact-tool-wait";
		let escaped!: Prove;
		place = async (tx, id, _now, { generationWaitsOnTool: prove }) => {
			assert.ok(!("generationWaitsOnTool" in tx));
			await tx.appendEntry(id, { kind: mark, data: "first proof" });
			await assert.rejects(tx.task(tool), ReadAfterWrite);
			assert.equal(await prove(owner.id, generation, tool), true, "a beforeTool approval is already a running direct wait");
			assert.equal(await prove(owner.id, generation, finishedTool), false, "historical round membership is not a wait");
			assert.equal(await prove(owner.id, finishedTool, tool), false, "exact owner required in the same conversation");
			assert.equal(await prove(receiver.id, generation, tool), false, "conversation must match");
			assert.equal(await prove(owner.id, generation, generation), false, "not the registered tool kind");
			assert.equal(await prove(owner.id, generation, Number.MAX_SAFE_INTEGER as TaskId), false);
			await assert.rejects(prove(owner.id, generation, 0 as TaskId), TypeError);
			escaped = prove;
		};
		await probe("running approval");
		await assert.rejects(escaped(owner.id, generation, tool), /Input placement has settled/);

		const replace = (tx: Tx, record: Parameters<Transaction["setTask"]>[0]) => (tx as Tx & Pick<Transaction, "setTask">).setTask(record);
		for (const changed of ["owner", "abort", "on", "tools", "live"] as const) {
			place = async (tx, id, _now, { generationWaitsOnTool: prove }) => {
				assert.equal(await prove(owner.id, generation, tool), true);
				if (changed === "owner") {
					replace(tx, { ...toolRecord, owner: undefined });
					replace(tx, toolRecord); // A superseding write cannot erase a task contradiction.
				} else if (changed === "abort") replace(tx, { ...toolRecord, abortRequested: true });
				else if (changed === "on") replace(tx, { ...genRecord, state: { ...state, on: [finishedTool] } });
				else if (changed === "tools") replace(tx, { ...genRecord, state: { ...state, checkpoint: { phase: "tools", tools: [finishedTool] } } });
				else (await tx.doc(LiveDoc, owner.id)).run!.taskId = finishedTool;
				assert.equal(await prove(owner.id, generation, tool), changed === "live" ? false : undefined);
				await tx.appendEntry(id, { kind: mark, data: changed });
			};
			await assert.rejects(submit(changed), /facts at input placement were contradicted in the same commit/);
			assert.equal(await h.commit((tx) => tx.submissionByRequest(receiver.id, changed), context), undefined);
		}
		assert.deepEqual(await h.commit(async (tx) => [await tx.task(tool), await tx.task(generation)], context), [toolRecord, genRecord]);
		assert.equal((await h.snapshot(LiveDoc, owner.id, context))!.run!.taskId, generation);
		// Suspend the gated point read above the Session's published task cache, which already holds this generation.
		const taskReads = (h as Harness & { readonly storage: Pick<typeof storage, "task"> }).storage;
		const readTask = taskReads.task.bind(taskReads), entered = deferred<void>(), releaseRead = deferred<void>();
		const holdRead = mock.method(taskReads, "task", async (id: TaskId, ctx: Context) => {
			if (id === generation) { entered.resolve(); await releaseRead.promise; }
			return readTask(id, ctx);
		});
		const discard = new Error("discard the overlapping write");
		place = async (tx, _id, _now, { generationWaitsOnTool: prove }) => {
			const proof = prove(owner.id, generation, tool);
			try {
				await reached(Promise.race([entered.promise, proof.then(() => assert.fail("did not reach generation read"))]));
				replace(tx, { ...toolRecord, abortRequested: true });
			} finally { releaseRead.resolve(); }
			assert.equal(await proof, undefined, "recheck the tool after awaiting the generation");
			throw discard;
		};
		try { await assert.rejects(submit("overlap"), discard); }
		finally { releaseRead.resolve(); holdRead.mock.restore(); }

		allow.resolve();
		const inner = await reached(nested.promise);
		place = async (_tx, _id, _now, { generationWaitsOnTool: prove }) => {
			assert.equal(await prove(owner.id, generation, tool), true, "execute intent also proves the direct wait");
			assert.equal(await prove(owner.id, generation, inner), undefined, "even a known nested tool is not a direct wait");
		};
		await probe("nested wait");

		const stored = deferred<void>(), publish = deferred<void>(), checking = deferred<void>();
		let proved = false, published = false;
		const observation = h.observeCommits({ advance: ({ changes }) => {
			if (changes.some((c) => c.type === "task" && c.value.id === tool && c.value.state.status === "terminal")) published = true;
		}, end() {} });
		const persist = storage.commit.bind(storage);
		const holdPublish = mock.method(storage, "commit", async (...args: Parameters<typeof persist>) => {
			const result = await persist(...args);
			if (args[0].some((batch) => batch.some((w) => w.type === "task" && w.value.id === tool && w.value.state.status === "terminal"))) {
				stored.resolve(); await publish.promise;
			}
			return result;
		});
		place = async (_tx, _id, _now, { generationWaitsOnTool: prove }) => {
			const proof = prove(owner.id, generation, tool);
			checking.resolve();
			assert.equal(await proof, false, "the stale running record cannot corroborate a wait");
			assert.ok(published);
			proved = true;
		};
		let placing: Promise<void> | undefined;
		try {
			finish.resolve();
			await reached(stored.promise);
			assert.equal((await storage.task(tool, context))?.state.status, "terminal", "stored, not yet published");
			placing = probe("published tool completion");
			await reached(Promise.race([checking.promise, placing.then(() => assert.fail("placement did not check the wait"))]));
			await turn();
			assert.equal(published, false);
			assert.equal(proved, false);
			publish.resolve();
			await reached(placing);
			await reached(owner.waitForIdle(context));
		} finally {
			publish.resolve();
			await Promise.allSettled([placing]);
			holdPublish.mock.restore(); observation.detach();
		}
		assert.deepEqual((await receiver.entries({ order: "ascending" }, 20, undefined, context)).items.filter(({ kind }) => kind === mark).map(({ data }) => data), ["first proof"]);
		console.log("ok  placement exact generation tool wait");
	} finally {
		clock.abort(); allow.resolve(); finish.resolve();
		try { await harness?.close(context); }
		finally { rmSync(home, { recursive: true, force: true }); }
	}
}

if (process.argv[2] === undefined || process.argv[2] === "Harness run start stamp") {
	const home = mkdtempSync(join(tmpdir(), "pi2-run-start-"));
	const path = join(home, "session.sqlite");
	const faux = fauxProvider({ provider: "run-start-fixture", models: [{ id: "test" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	const extension = { name: "run-start-fixture", tools: [defineTool({
		name: "hand_off", description: "Continue the run in a new context.", parameters: obj({}), replay: "safe",
		execute: async () => ({ output: [], control: { handoff: "Continue here." } }),
	})] };
	registry.install(extension);
	const replies = Array.from({ length: 3 }, () => deferred<ReturnType<typeof fauxAssistantMessage>>());
	faux.setResponses(replies.map(({ promise }) => () => promise));
	const start = 1_800_000_000_000;
	let clock = start, placeDelay = 1;
	const delayPlacement = async () => { clock += placeDelay; };
	let placeInput: NonNullable<HarnessSettings["placeInput"]> = delayPlacement;
	const options = { models, registry, now: () => clock, settings: { placeInput: (...args: Parameters<typeof placeInput>) => placeInput(...args) } };
	const open = async () => Harness.open(await openNodeSqliteStorage(path), options, context);
	const ownership = { kind: "ownerless" } as const;
	const model = { provider: "run-start-fixture", modelId: "test" };
	let h: Harness | undefined;
	try {
		const harness = h = await open();
		const conv = await harness.createConversation({ ownership, agent: { model, extensions: [extension] } }, context);
		const run = () => harness.snapshot(LiveDoc, conv.id, context).then((live) => live?.run);
		const draft = { type: "input", content: "Start the run", requestId: "start-stamp" } as const;
		const rollback = new Error("roll back after startRun staged the stamp");
		let discarded: TaskId | undefined;
		await assert.rejects(harness.commit(async (tx) => {
			const id = await conv.submit(tx, draft);
			const staged = (await tx.doc(LiveDoc, conv.id)).run!;
			assert.equal(staged.startedAt, start + 1, "stamp the run in the placing commit, after the placement hook");
			assert.deepEqual([...staged.inputs], [id]);
			discarded = staged.taskId;
			throw rollback;
		}, context), rollback);
		assert.equal(await run(), undefined, "the rejected commit left no run or stamp");
		assert.deepEqual(await harness.commit(async (tx) => [await tx.submissionByRequest(conv.id, draft.requestId), await tx.task(discarded!)], context), [undefined, undefined]);

		const asked = (n: number) => eventually(async () => faux.state.callCount, (count) => count >= n, `the stand-in was not asked for response ${n}`);
		clock = start + 100;
		const first = await conv.submit(draft, context);
		await asked(1);
		const original = (await run())!;
		assert.equal(original.startedAt, start + 101, "the retried direct start records the new clock, not the rolled-back stamp");
		assert.deepEqual(original.inputs, [first.id]);

		// A different conversation's placement sees the actual admitted Harness start, without any run payload.
		const probe = await harness.createConversation({ ownership }, context);
		placeInput = async (_tx, id, now, { liveRunFacts }) => {
			assert.equal(id, probe.id);
			assert.equal(now, original.startedAt, "a start exactly at placement time is not in the future");
			assert.deepEqual(await liveRunFacts(conv.id), { kind: "run", taskId: original.taskId, firstSubmissionId: first.id, startedAt: original.startedAt });
		};
		await probe.submit({ type: "input", content: "Read the live start" }, context);
		await probe.waitForIdle(context);
		placeInput = delayPlacement;

		const enqueueAt = clock = start + 200;
		const follow = await conv.submit({ type: "input", content: "Next run", whenBusy: "followUp" }, context);
		const steer = await conv.submit({ type: "input", content: "Same run", whenBusy: "steer" }, context);
		for (const item of [follow, steer]) assert.equal((await item.status(context)).status, "queued");
		assert.deepEqual(await run(), original, "enqueue changes neither the run nor its start stamp");

		clock = start + 300;
		replies[0]!.resolve(fauxAssistantMessage([fauxToolCall("hand_off", {})], { stopReason: "toolUse" }));
		await asked(2);
		const continued = (await run())!;
		assert.notEqual(continued.taskId, original.taskId, "a successor generation took the run");
		assert.deepEqual(continued.inputs, [first.id, steer.id], "the post-tools boundary placed the steer in the same run");
		assert.equal(continued.startedAt, original.startedAt);
		assert.equal((await follow.status(context)).status, "queued");

		clock = start + 400;
		placeDelay = 10;
		replies[1]!.resolve(fauxAssistantMessage("Finished the first run"));
		await asked(3);
		const next = (await run())!;
		assert.equal((await first.status(context)).status, "done");
		assert.deepEqual(next.inputs, [follow.id]);
		assert.notEqual(next.taskId, continued.taskId);
		assert.equal(next.startedAt, start + 410, "the delayed follow-up starts a new run at its own boundary, after placement");
		assert.notEqual(next.startedAt, enqueueAt);
		const closing = harness.close(context);
		replies[2]!.resolve(fauxAssistantMessage("Cut off by restart"));
		await closing;
		clock = start + 500;
		h = await open();
		assert.deepEqual((await h.snapshot(LiveDoc, conv.id, context))?.run, next, "reopen keeps the admitted run's original stamp");

		// Mirror the direct LiveRun writers: even a real generation and a placed entry do not prove a Harness start.
		const legacy = await h.createConversation({ ownership }, context);
		const oldRun = await h.commit(async (tx) => {
			const entry = await tx.appendEntry(UserEntry, legacy.id, { model: [{ role: "user", content: "Old run", timestamp: start }] });
			const submission = await tx.createSubmission({ conversationId: legacy.id, type: "input", status: "placed", entry: entry.id });
			const taskId = await tx.createTask(GenerationTask, {}, { ownership: { kind: "conversation" }, conversationId: legacy.id });
			const value = { taskId, inputs: [submission.id], turns: 0, first: entry.id };
			(await tx.doc(LiveDoc, legacy.id)).run = value;
			return value;
		}, context);
		await h.close(context);
		h = await open();
		assert.deepEqual((await h.snapshot(LiveDoc, legacy.id, context))?.run, oldRun, "reopening an unstamped run neither migrates it nor infers a stamp");
		console.log("ok  Harness run start stamp");
	} finally {
		const closing = h?.close(context);
		for (const reply of replies) reply.resolve(fauxAssistantMessage("Fixture done"));
		try { await closing; }
		finally { rmSync(home, { recursive: true, force: true }); }
	}
}

if (process.argv[2] === undefined || process.argv[2] === "placement live run identity") {
	const home = mkdtempSync(join(tmpdir(), "pi2-placement-live-run-"));
	let harness: Harness | undefined;
	try {
		const path = join(home, "session.sqlite");
		type Place = NonNullable<HarnessSettings["placeInput"]>;
		type Facts = Parameters<Place>[3]["liveRunFacts"];
		let place: Place = async () => {};
		const startedAt = 123;
		const options = { registry: createRegistry(), models: createModels(), now: () => startedAt, settings: { placeInput: (...args: Parameters<Place>) => place(...args) } };
		const setup = harness = await Harness.open(await openNodeSqliteStorage(path), options, context);
		const make = () => setup.createConversation({ ownership: { kind: "ownerless" } }, context);
		const { id: receiving } = await make(), { id: target } = await make(), { id: empty } = await make(), { id: missing } = await make();
		const { id: legacy } = await make();
		const [taskId, otherTask, first, second, legacyFacts] = await setup.commit(async (tx) => {
			const task = () => tx.createTask(teamTask, null, { ownership: { kind: "conversation" }, conversationId: target });
			const submission = () => tx.createSubmission({ conversationId: target, type: "input", status: "queued" });
			const ids = [await task(), await task(), (await submission()).id, (await submission()).id] as const;
			const live = await tx.doc(LiveDoc, target);
			live.run = { taskId: ids[0], inputs: [ids[2], ids[3]], turns: 3, startedAt };
			live.generation = { attempt: 2, retry: { at: 123, error: "private retry text" } };
			await tx.retireDoc(LiveDoc, missing);
			const entry = await tx.appendEntry(UserEntry, legacy, { model: [{ role: "user", content: "Legacy input", timestamp: startedAt - 10 }] });
			const placed = await tx.createSubmission({ conversationId: legacy, type: "input", status: "placed", entry: entry.id });
			const taskId = await tx.createTask(teamTask, null, { ownership: { kind: "conversation" }, conversationId: legacy });
			(await tx.doc(LiveDoc, legacy)).run = { taskId, inputs: [placed.id], turns: 0, first: entry.id };
			return [...ids, { kind: "run", taskId, firstSubmissionId: placed.id }] as const;
		}, context);
		await setup.close(context);
		const storage = await openNodeSqliteStorage(path);
		const h = harness = await Harness.open(storage, options, context);
		const conv = (await h.conversation(receiving, context))!;
		const address = (conversationId: ConversationId) => ({ kind: LiveDoc.definition.kind, scope: { kind: "conversation" as const, conversationId } });
		const record = (id: ConversationId) => storage.findDocument(address(id), "current", context);
		const targetRecord = (await record(target))!;
		const input = (requestId: string) => ({ type: "input" as const, content: requestId, requestId });
		const submit = async (label: string) => { await conv.submit(input(label), context); await conv.waitForIdle(context); };
		const queue = (label: string) => h.commit(async (tx) => {
			const live = await tx.doc(LiveDoc, receiving);
			live.compactions = [{ taskId: taskId as never, trigger: "manual", blocking: true, attempt: 1 }];
			const id = await conv.submit(tx, { ...input(label), whenBusy: "steer" });
			delete live.compactions;
			return id;
		}, context);
		const expired = /Input placement has settled/;
		const expected = { kind: "run", taskId, firstSubmissionId: first, startedAt };
		const noRun = { kind: "noRun" };
		const absent = chat(Number.MAX_SAFE_INTEGER);
		let placements = 0, escaped: Facts | undefined;
		place = async (tx, id, _now, { liveRunFacts }) => {
			assert.ok(!("liveRunFacts" in tx));
			if (escaped !== undefined) await assert.rejects(escaped(target), expired);
			await tx.appendEntry(id, { kind: "test.run-read", data: ++placements });
			await assert.rejects(tx.conversation(target), ReadAfterWrite);
			const mint = mock.method(storage, "mintId");
			try {
				const facts = await liveRunFacts(target);
				assert.deepEqual(facts, expected);
				assert.deepEqual(Reflect.ownKeys(facts!), ["kind", "taskId", "firstSubmissionId", "startedAt"]);
				assert.ok(Object.isFrozen(facts));
				assert.notEqual(await liveRunFacts(target), facts);
				const old = await liveRunFacts(legacy);
				assert.deepEqual(old, legacyFacts, "entry and task times do not give a legacy run a stamp");
				assert.deepEqual(Reflect.ownKeys(old!), ["kind", "taskId", "firstSubmissionId"]);
				assert.deepEqual(await liveRunFacts(empty), noRun);
				assert.equal(await liveRunFacts(missing), null, "existing conversation with a retired LiveDoc");
				assert.equal(await liveRunFacts(absent), null, "no conversation or LiveDoc");
				for (const invalid of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, String(id), null]) {
					await assert.rejects(liveRunFacts(invalid as ConversationId), TypeError);
				}
				assert.equal(mint.mock.callCount(), 0, "reads do not allocate any identities");
			} finally { mint.mock.restore(); }
			escaped = liveRunFacts;
		};
		await submit("direct live identity");
		assert.equal(placements, 1);
		await assert.rejects(escaped!(target), expired);
		await queue("queued live identity");
		assert.equal(placements, 1, "enqueue does not get placement evidence");
		await submit("drain live identity");
		assert.equal(placements, 3);
		assert.equal(await record(missing), undefined);
		assert.equal(await record(absent), undefined);

		place = async (_tx, _id, _now, { liveRunFacts }) => {
			assert.deepEqual(await liveRunFacts(legacy), legacyFacts, "a damaged or future stamp does not erase identity or prove time");
		};
		for (const [index, stamp] of [null, String(startedAt), -1, 1.5, Number.MAX_SAFE_INTEGER + 1, startedAt + 1].entries()) {
			await h.commit(async (tx) => {
				(await tx.doc(LiveDoc, legacy)).run!.startedAt = stamp as number;
				await conv.submit(tx, input(`unusable stamp ${index}`));
			}, context);
			await conv.waitForIdle(context);
		}
		await h.commit(async (tx) => { delete (await tx.doc(LiveDoc, legacy)).run!.startedAt; }, context);

		const marker = "test.run-contradiction";
		const markers = async () => (await conv.entries({ order: "ascending" }, 100, undefined, context)).items.filter(({ kind }) => kind === marker);
		const contradiction = /live run facts at input placement were contradicted in the same commit/;
		for (const change of ["create", "clear", "task", "first", "retire", "replace", "reobserve",
			"change stamp", "remove stamp", "add stamp", "add future stamp", "reobserve stamp"] as const) {
			const adding = change === "add stamp" || change === "add future stamp";
			const queried = change === "create" ? missing : adding ? legacy : target;
			const factsBefore = change === "create" ? null : adding ? legacyFacts : expected;
			const liveBefore = await h.snapshot(LiveDoc, queried, context);
			const draft = input(`contradicted live run ${change}`);
			const queued = change === "task" ? await queue("queued before contradiction") : undefined;
			let count = 0;
			place = async (tx, id, _now, { liveRunFacts }) => {
				assert.deepEqual(await liveRunFacts(queried), factsBefore);
				await tx.appendEntry(id, { kind: marker, data: change });
				if (queued !== undefined && ++count === 1) return;
				if (change === "retire" || change === "replace") await tx.retireDoc(LiveDoc, queried);
				if (change === "replace") (await tx.doc(LiveDoc, queried)).run = { taskId, inputs: [first], turns: 0, startedAt };
				if (change === "create") await tx.doc(LiveDoc, queried);
				if (change === "clear" || change === "reobserve") {
					const live = await tx.doc(LiveDoc, queried);
					delete live.run;
					if (change === "reobserve") {
						assert.deepEqual(await liveRunFacts(queried), noRun);
						live.run = { taskId, inputs: [first], turns: 0, startedAt };
					}
				}
				if (change === "task") (await tx.doc(LiveDoc, queried)).run!.taskId = otherTask;
				if (change === "remove stamp") delete (await tx.doc(LiveDoc, queried)).run!.startedAt;
				if (adding) (await tx.doc(LiveDoc, queried)).run!.startedAt = change === "add stamp" ? startedAt : startedAt + 1;
				if (change === "reobserve stamp") {
					const run = (await tx.doc(LiveDoc, queried)).run!;
					run.startedAt = startedAt - 1;
					assert.deepEqual(await liveRunFacts(queried), { ...expected, startedAt: startedAt - 1 });
					run.startedAt = startedAt; // A matching final plan must not erase the repeated-read conflict.
				}
			};
			const placing = change === "first" || change === "change stamp" ? h.commit(async (tx) => {
				await conv.submit(tx, draft);
				const run = (await tx.doc(LiveDoc, queried)).run!; // After placement has closed.
				if (change === "first") run.inputs[0] = second;
				else run.startedAt = startedAt + 1;
			}, context) : conv.submit(draft, context);
			await assert.rejects(placing, contradiction);
			assert.equal(await h.commit((tx) => tx.submissionByRequest(receiving, draft.requestId), context), undefined);
			assert.deepEqual(await markers(), []);
			assert.deepEqual(await record(target), targetRecord);
			assert.equal(await record(missing), undefined);
			assert.deepEqual(await h.snapshot(LiveDoc, queried, context), liveBefore, "the contrary write did not survive either");
			if (queued !== undefined) {
				assert.equal(count, 2, "a later placement contradicts the first placement in the same commit");
				assert.deepEqual((await h.snapshot(InboxDoc, receiving, context))!.items.map(({ id }) => id), [queued]);
			}
			place = async (tx, _id, _now, { liveRunFacts }) => {
				assert.deepEqual(await liveRunFacts(queried), factsBefore);
				(await tx.doc(LiveDoc, target)).run!.turns++; // Outside the proof, so not a contradiction.
			};
			const retried = await conv.submit(draft, context);
			await conv.waitForIdle(context);
			assert.equal((await h.commit((tx) => tx.submissionByRequest(receiving, draft.requestId), context))?.id, retried.id);
		}

		// Hold the exact stored-incarnation read while this transaction stages a clear. Reopen for a cold lookup.
		await h.close(context);
		const cold = await openNodeSqliteStorage(path);
		const restarted = harness = await Harness.open(cold, options, context);
		const receivingAgain = (await restarted.conversation(receiving, context))!;
		const entered = deferred<void>(), release = deferred<void>();
		const document = cold.document.bind(cold);
		let held = false;
		const holdDocument = mock.method(cold, "document", async (...args: Parameters<typeof document>) => {
			if (args[0] === targetRecord.id && !held) { held = true; entered.resolve(); await release.promise; }
			return document(...args);
		});
		place = async (tx, _id, _now, { liveRunFacts }) => {
			const reading = liveRunFacts(target);
			try {
				await Promise.race([entered.promise, reading.then(() => assert.fail("did not read the exact stored incarnation"))]);
				delete (await tx.doc(LiveDoc, target)).run;
			} finally { release.resolve(); }
			assert.deepEqual(await reading, noRun, "the clear staged during the read supersedes the stored run");
		};
		try { await receivingAgain.submit(input("clear during cold read"), context); await receivingAgain.waitForIdle(context); }
		finally { release.resolve(); holdDocument.mock.restore(); }

		place = async (tx, _id, _now, { liveRunFacts }) => {
			const minting = deferred<void>(), allowMint = deferred<void>();
			const mint = cold.mintId.bind(cold);
			const holdMint = mock.method(cold, "mintId", async () => { minting.resolve(); await allowMint.promise; return mint(); }, { times: 1 });
			const acquiring = tx.doc(LiveDoc, missing);
			try {
				await minting.promise;
				const reading = liveRunFacts(missing);
				const retiring = tx.retireDoc(LiveDoc, missing);
				const replacement = await tx.doc(LiveDoc, missing);
				replacement.run = { taskId: otherTask, inputs: [], turns: 0, afterRun: {} };
				allowMint.resolve();
				await retiring;
				assert.deepEqual(await reading, { kind: "run", taskId: otherTask, firstSubmissionId: null }, "follow the replacement, not the pending retired draft");
				await tx.retireDoc(LiveDoc, target);
				assert.equal(await liveRunFacts(target), null, "a staged retirement is not a no-run document");
				(await tx.doc(LiveDoc, empty)).run = { taskId: 0 as TaskId, inputs: [first], turns: 0 };
				assert.equal(await liveRunFacts(empty), undefined, "an unprovable identity is not evidence of absence");
				delete (await tx.doc(LiveDoc, empty)).run;
			} finally { allowMint.resolve(); holdMint.mock.restore(); await acquiring; }
		};
		await receivingAgain.submit(input("replace pending acquisition"), context);
		await receivingAgain.waitForIdle(context);

		const lookupEntered = deferred<void>(), allowRead = deferred<void>();
		const find = cold.findDocument.bind(cold);
		const holdFind = mock.method(cold, "findDocument", async (...args: Parameters<typeof find>) => {
			if (args[0].scope.kind === "conversation" && args[0].scope.conversationId === absent) {
				lookupEntered.resolve(); await allowRead.promise;
			}
			return find(...args);
		});
		const leaving = deferred<void>();
		let pending: ReturnType<Facts> | undefined;
		place = async (_tx, _id, _now, { liveRunFacts }) => {
			pending = liveRunFacts(absent);
			await Promise.race([lookupEntered.promise, pending.then(() => assert.fail("did not reach the held lookup"))]);
			escaped = liveRunFacts;
			leaving.resolve();
		};
		let settled = false;
		const rejected = assert.rejects(receivingAgain.submit(input("unfinished live lookup"), context), /settled before its pending lookups/)
			.finally(() => { settled = true; });
		try {
			await Promise.race([leaving.promise, rejected.then(() => assert.fail("placement did not reach the held read"))]);
			await turn();
			await assert.rejects(escaped!(target), expired);
			assert.equal(settled, false, "transaction settlement drains the outstanding lookup");
		} finally { allowRead.resolve(); await rejected; holdFind.mock.restore(); }
		await assert.rejects(pending!, expired);
		console.log("ok  placement live run identity");
	} finally {
		mock.restoreAll();
		try { await harness?.close(context); }
		finally { rmSync(home, { recursive: true, force: true }); }
	}
}

for (const change of ["cold creation", "warmed replacement", "warmed stamp change", "warmed clear", "warmed retirement", "warmed retirement and recreation"] as const) {
	const name = `placement live run facts wait for publication (${change})`;
	if (process.argv[2] !== undefined && process.argv[2] !== name) continue;
	const home = mkdtempSync(join(tmpdir(), "pi2-placement-run-publication-"));
	let harness: Harness | undefined;
	try {
		const path = join(home, "session.sqlite");
		const cold = change === "cold creation";
		const ownership = { kind: "ownerless" } as const;
		let placeInput: NonNullable<HarnessSettings["placeInput"]>;
		const options = { registry: createRegistry(), models: createModels(), settings: {
			documentRetentionMs: Infinity, placeInput: (...args: Parameters<typeof placeInput>) => placeInput(...args),
		} };
		const setup = harness = await Harness.open(await openNodeSqliteStorage(path), options, context);
		const { id: receiving } = await setup.createConversation({ ownership }, context);
		const { id: target } = await setup.createConversation({ ownership }, context);
		const { id: empty } = await setup.createConversation({ ownership }, context);
		const { id: missing } = await setup.createConversation({ ownership }, context);
		const [before, next] = await setup.commit(async (tx) => {
			const run = async () => ({
				taskId: await tx.createTask(teamTask, null, { ownership: { kind: "conversation" }, conversationId: target }),
				inputs: [(await tx.createSubmission({ conversationId: target, type: "input", status: "queued" })).id], turns: 0,
			});
			const old = { ...await run(), startedAt: 123 };
			const replacement = { ...(change === "warmed stamp change" ? old : await run()), startedAt: 124 };
			await tx.retireDoc(LiveDoc, missing);
			if (cold) await tx.retireDoc(LiveDoc, target);
			else (await tx.doc(LiveDoc, target)).run = old;
			return [old, replacement];
		}, context);
		await setup.close(context);
		const storage = await openNodeSqliteStorage(path);
		const h = harness = await Harness.open(storage, options, context);
		const conv = (await h.conversation(receiving, context))!;
		const liveRecord = (conversationId: ConversationId) => storage.findDocument({
			kind: LiveDoc.definition.kind, scope: { kind: "conversation", conversationId },
		}, "current", context);
		const original = await liveRecord(target);
		if (cold) assert.equal(original, undefined, "the reopened target has no LiveDoc");
		else assert.deepEqual((await h.snapshot(LiveDoc, target, context))?.run, before, "warm the Session with the old run");

		const removed = change === "warmed retirement";
		const retires = removed || change === "warmed retirement and recreation";
		const adoptedRun = removed || change === "warmed clear" ? undefined : next;
		const expected = removed ? null : adoptedRun === undefined ? { kind: "noRun" }
			: { kind: "run", taskId: adoptedRun.taskId, firstSubmissionId: adoptedRun.inputs[0], startedAt: adoptedRun.startedAt };
		const stored = deferred<void>(), release = deferred<void>(), unrelated = deferred<void>();
		const rollback = new Error("roll back placement after live run proof");
		const hookKind = "test.placement-published-live-run";
		let published = false, matchingSettled = false, failPlacement = true;
		placeInput = async (tx, id, _now, { liveRunFacts }) => {
			const mint = mock.method(storage, "mintId");
			let facts;
			try {
				const matching = liveRunFacts(target).finally(() => { matchingSettled = true; });
				[facts] = await Promise.all([matching, (async () => {
					assert.deepEqual(await liveRunFacts(empty), { kind: "noRun" });
					assert.equal(await liveRunFacts(missing), null, "an unrelated retired LiveDoc stays absent");
					unrelated.resolve(); // Inside placement; this input has not reached the writer yet.
				})()]);
				assert.equal(mint.mock.callCount(), 0, "neither the matching nor the unrelated reads mint a document");
			} finally { mint.mock.restore(); }
			assert.ok(published, "the matching lookup must see Session adoption, not just SQLite's commit");
			assert.deepEqual<unknown>(facts, expected, "the proof reflects the adopted LiveDoc, or its absence");
			assert.ok(facts !== undefined, "unknown is not proof of absence");
			await tx.appendEntry(id, { kind: hookKind, data: facts });
			await assert.rejects(tx.conversation(target), ReadAfterWrite);
			await assert.rejects(tx.task(next.taskId), ReadAfterWrite);
			if (failPlacement) throw rollback;
		};
		const isTarget = ({ kind, scope }: Pick<NonNullable<typeof original>, "kind" | "scope">) => kind === LiveDoc.definition.kind &&
			scope.kind === "conversation" && scope.conversationId === target;
		const observation = h.observeCommits({ advance: ({ changes }) => {
			if (changes.some((entry) => entry.type === "document" && isTarget(entry.record) && entry.kind === (removed ? "retire" : "change"))) published = true;
		}, end() {} });
		const persist = storage.commit.bind(storage);
		mock.method(storage, "commit", async (...args: Parameters<typeof persist>) => {
			const result = await persist(...args);
			if (args[0].some((batch) => batch.some((write) =>
				(write.type === "document.create" && isTarget(write.record)) ||
				((write.type === "document.change" || write.type === "document.retire") && write.id === original?.id)))) {
				// SQLite has committed; only the Session writer's adoption of this address is held.
				stored.resolve();
				await release.promise;
			}
			return result;
		});
		const earlier = h.commit(async (tx) => {
			if (retires) await tx.retireDoc(LiveDoc, target);
			if (removed) return;
			const live = await tx.doc(LiveDoc, target);
			if (adoptedRun === undefined) delete live.run;
			else live.run = adoptedRun;
		}, context);
		const clock = new AbortController();
		const deadline = wait(10 * 60_000, undefined, { signal: clock.signal }).then(() => assert.fail(`did not reach the ${change} publication checkpoint`));
		let placing: Promise<void> | undefined;
		const input = { type: "input", content: name, requestId: "probe-live-run-publication" } as const;
		const entries = async () => (await conv.entries({ order: "ascending" }, 20, undefined, context)).items;
		try {
			await Promise.race([stored.promise, deadline, earlier.then(() => assert.fail("LiveDoc update did not stop before adoption"))]);
			const record = await liveRecord(target);
			const durable = record === undefined ? undefined : await storage.document(record.id, "current", context);
			if (removed) assert.equal(record, undefined, "SQLite already has no LiveDoc at the address");
			else {
				assert.ok(durable, "the LiveDoc already exists in SQLite");
				assert.deepEqual(durable.value.run, adoptedRun, "SQLite already has the replacement identity or clear");
			}
			if (retires) {
				assert.ok(original);
				assert.equal(await storage.document(original.id, "current", context), undefined, "SQLite already retired the old incarnation");
				if (!removed) assert.notEqual(record?.id, original.id, "recreation at the same address has a distinct incarnation");
			}
			if (!cold) assert.deepEqual(await Promise.race([h.snapshot(LiveDoc, target, context), deadline]).then((live) => live?.run),
				before, "the Session still has the old cached run while SQLite has the committed change");

			const rejected = placing = assert.rejects(conv.submit(input, context), (error) => error === rollback);
			await Promise.race([unrelated.promise, deadline, rejected.then(() => assert.fail("placement ended before the unrelated reads"))]);
			await turn(); // Drain continuations of any unblocked SQLite or cached read, not a timed wait for publication.
			assert.equal(published, false);
			assert.equal(matchingSettled, false, "only the lookup of the matching LiveDoc waits for adoption");
			release.resolve();
			await Promise.race([Promise.all([earlier, rejected]), deadline]);
			assert.deepEqual(await h.snapshot(LiveDoc, target, context), durable?.value, "the Session evicted or updated the old cached document");
			assert.deepEqual(await liveRecord(target), record, "placement rollback leaves the adopted address intact");
			if (record !== undefined) assert.deepEqual(await storage.document(record.id, "current", context), durable, "placement rollback leaves the adopted value intact");
			assert.equal(await h.commit((tx) => tx.submissionByRequest(receiving, input.requestId), context), undefined);
			assert.deepEqual(await entries(), [], "neither the hook entry nor the input survived rollback");

			failPlacement = false;
			const retried = await conv.submit(input, context);
			await conv.waitForIdle(context);
			assert.equal((await h.commit((tx) => tx.submissionByRequest(receiving, input.requestId), context))?.id, retried.id);
			assert.deepEqual((await entries()).filter(({ kind }) => kind === hookKind).map(({ data }) => data), [expected]);
			assert.equal((await liveRecord(target))?.id, record?.id, "retry neither created nor replaced a LiveDoc at the target");
			assert.equal(await liveRecord(missing), undefined, "neither attempt created the unrelated missing LiveDoc");
		} finally {
			clock.abort();
			release.resolve();
			await Promise.allSettled([earlier, placing]);
			observation.detach();
		}
		console.log(`ok  ${name}`);
	} finally {
		mock.restoreAll();
		try { await harness?.close(context); }
		finally { rmSync(home, { recursive: true, force: true }); }
	}
}

{
	const hookKind = "test.placement-receiving-run";
	let proveOwnRun = true;
	await fixture(async ({ commit, read }) => {
		const h = read();
		const { id } = await h.createConversation({ ownership: { kind: "ownerless" } }, context);
		const conv = (await h.conversation(id, context))!;
		const liveBefore = await h.snapshot(LiveDoc, id, context);
		assert.ok(liveBefore);
		assert.equal(liveBefore.run, undefined);
		const input = { type: "input", content: "start an idle conversation", requestId: "probe-receiving-run" } as const;
		const submission = () => commit((tx) => tx.submissionByRequest(id, input.requestId));
		const entries = async () => (await conv.entries({ order: "ascending" }, 20, undefined, context)).items;

		await assert.rejects(conv.submit(input, context), /live run facts at input placement were contradicted in the same commit/);
		assert.equal(await submission(), undefined, "the failed start did not keep a submission");
		assert.deepEqual(await entries(), [], "neither the hook entry nor the input survived rollback");
		assert.deepEqual(await h.snapshot(LiveDoc, id, context), liveBefore, "the receiving conversation stayed idle");

		proveOwnRun = false;
		const retried = await conv.submit(input, context);
		await conv.waitForIdle(context);
		assert.equal((await submission())?.id, retried.id);
		assert.deepEqual((await entries()).slice(0, 2).map(({ kind }) => kind), [hookKind, "pi.user"]);
	}, "placement cannot prove no run for its own idle receiving conversation", { placeInput: async (tx, id, _now, { liveRunFacts }) => {
		// An idle direct input starts a run after the hook. Production placement must not depend on this self-read.
		if (proveOwnRun) assert.deepEqual(await liveRunFacts(id), { kind: "noRun" });
		await tx.appendEntry(id, { kind: hookKind, data: true });
	} });
}

{
	type Exists = Parameters<NonNullable<HarnessSettings["placeInput"]>>[3]["conversationExists"];
	const expired = /Input placement has settled/;
	const absent = chat(Number.MAX_SAFE_INTEGER);
	const calls: Awaited<ReturnType<Exists>>[][] = [];
	let other: ConversationId;
	let escaped: Exists | undefined;
	await fixture(async ({ commit, read, restart }) => {
		const ids = await commit(projectIn);
		other = chat(ids.other);
		await restart(); // Read the other conversation from SQLite, not an earlier creation's cached record.
		const conv = (await read().conversation(chat(ids.current), context))!;
		const input = (content: string) => ({ type: "input" as const, content });
		await conv.submit(input("direct"), context);
		await conv.waitForIdle(context);
		assert.deepEqual(calls.splice(0), [[true, false]]);
		await assert.rejects(escaped!(other), expired);

		await commit(async (tx) => {
			const live = await tx.doc(LiveDoc, conv.id);
			live.compactions = [{ taskId: "test-exists-busy" as never, trigger: "manual", blocking: true, attempt: 1 }];
			await conv.submit(tx, { ...input("queued"), whenBusy: "steer" });
			delete live.compactions;
		});
		assert.deepEqual(calls, [], "enqueue gets no capability");
		await conv.submit(input("drain"), context);
		await conv.waitForIdle(context);
		assert.deepEqual(calls, [[true, false], [true, false]], "both queued inputs prove presence and absence");
		await assert.rejects(escaped!(absent), expired);
	}, "placement conversation existence and invocation lifetime", { placeInput: async (tx, id, _now, placement) => {
		const { conversationExists } = placement;
		assert.deepEqual(Reflect.ownKeys(placement), ["conversationExists", "taskFacts", "liveRunFacts", "generationWaitsOnTool"]);
		assert.ok(!("conversationExists" in tx));
		if (escaped !== undefined) await assert.rejects(escaped(id), expired, "the previous callback has closed even in this transaction");
		calls.push([await conversationExists(other), await conversationExists(absent)]);
		for (const invalid of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, String(id), null]) {
			await assert.rejects(conversationExists(invalid as ConversationId), TypeError);
		}
		escaped = conversationExists;
	} });

	if (process.argv[2] === undefined || process.argv[2] === "placement conversation existence overlap") {
		const home = mkdtempSync(join(tmpdir(), "pi2-placement-exists-"));
		let harness: Harness | undefined;
		try {
			const storage = await openNodeSqliteStorage(join(home, "session.sqlite"));
			let placeInput: NonNullable<HarnessSettings["placeInput"]> = async () => {};
			const h = harness = await Harness.open(storage, {
				registry: createRegistry(), models: createModels(), settings: { placeInput: (...args) => placeInput(...args) },
			}, context);
			const ownership = { kind: "ownerless" } as const;
			const conv = await h.createConversation({ ownership }, context);
			const input = (requestId: string) => ({ type: "input" as const, content: requestId, requestId });
			const mintId = storage.mintId.bind(storage);
			// Reserve a real SQLite id before starting the submission, then give it to the chosen creation call.
			const createWithId = (tx: Tx, id: ConversationId, waitForMint?: Promise<void>) => {
				const mint = mock.method(storage, "mintId", async () => { await waitForMint; return id as Awaited<ReturnType<typeof mintId>>; }, { times: 1 });
				const creation = tx.createConversation({ ownership });
				assert.equal(mint.mock.callCount(), 1);
				return creation;
			};
			const heldRead = (target: ConversationId) => {
				const started = deferred<void>(), release = deferred<void>();
				const pointRead = storage.conversation.bind(storage);
				const stub = mock.method(storage, "conversation", async (id: ConversationId, ctx: Context) => {
					if (id === target) { started.resolve(); await release.promise; }
					return pointRead(id, ctx);
				});
				return { started: started.promise, release: release.resolve, restore: () => stub.mock.restore() };
			};

			placeInput = async (tx, id, _now, { conversationExists }) => {
				const created = await tx.createConversation({ ownership });
				assert.equal(await conversationExists(created.id), undefined, "a fully staged conversation is not published");
				assert.equal(await conversationExists(id), true, "a different staged id does not obscure an exact read");
			};
			await conv.submit(input("already staged"), context);
			await conv.waitForIdle(context);

			for (const stillMinting of [false, true]) {
				const id = chat(Number(await mintId()));
				const gate = heldRead(id), minted = deferred<void>();
				placeInput = async (tx, _id, _now, { conversationExists }) => {
					const proof = conversationExists(id);
					let creating: ReturnType<Tx["createConversation"]> | undefined;
					try {
						await Promise.race([gate.started, proof.then(() => assert.fail("lookup did not use the SQLite point read"))]);
						creating = createWithId(tx, id, minted.promise);
						if (!stillMinting) { minted.resolve(); await creating; }
						gate.release();
						assert.equal(await proof, undefined, stillMinting ? "minting may produce the queried id" : "the id was staged during the read");
					} finally { gate.release(); minted.resolve(); await creating; }
				};
				try { await conv.submit(input(`overlap ${stillMinting}`), context); }
				finally { gate.release(); gate.restore(); }
				await conv.waitForIdle(context);
				assert.equal((await h.conversation(id, context))?.id, id, "unknown is not a false proof and permits creation");
			}

			const late = chat(Number(await mintId()));
			const hookKind = "test.placement-miss";
			const draft = input("invalidated miss");
			placeInput = async (tx, id, _now, { conversationExists }) => {
				assert.equal(await conversationExists(late), false);
				await tx.appendEntry(id, { kind: hookKind, data: "based on the miss" });
			};
			await assert.rejects(h.commit(async (tx) => {
				await conv.submit(tx, draft);
				await createWithId(tx, late); // A later create, after the capability has expired.
			}, context), /was found absent at input placement but created in the same commit/);
			assert.equal(await h.conversation(late, context), undefined);
			assert.equal(await h.commit((tx) => tx.submissionByRequest(conv.id, draft.requestId), context), undefined);
			assert.ok(!(await conv.entries({ order: "ascending" }, 20, undefined, context)).items.some(({ kind }) => kind === hookKind));

			const gate = heldRead(late);
			const invoked = deferred<Exists>();
			let pending: ReturnType<Exists> | undefined;
			placeInput = async (_tx, _id, _now, { conversationExists }) => {
				pending = conversationExists(late);
				await Promise.race([gate.started, pending.then(() => assert.fail("lookup did not reach the held read"))]);
				invoked.resolve(conversationExists);
				// Return without the lookup, which is still waiting for the SQLite read.
			};
			let settled = false;
			const rejected = assert.rejects(conv.submit(input("unfinished lookup"), context), /settled before its pending lookups/)
				.finally(() => { settled = true; });
			try {
				const exists = await Promise.race([invoked.promise, rejected.then(() => assert.fail("placement did not run"))]);
				await assert.rejects(exists(conv.id), expired);
				assert.equal(settled, false, "transaction settlement drains the outstanding lookup");
			} finally { gate.release(); await rejected; gate.restore(); }
			await assert.rejects(pending!, expired, "in-flight work cannot deliver a proof after expiry");
			console.log("ok  placement conversation existence overlap");
		} finally {
			mock.restoreAll();
			try { await harness?.close(context); }
			finally { rmSync(home, { recursive: true, force: true }); }
		}
	}
}

for (const kind of ["reserved root", "fork"] as const) {
	const name = `placement conversation existence overlaps ${kind} creation`;
	if (process.argv[2] !== undefined && process.argv[2] !== name) continue;
	const home = mkdtempSync(join(tmpdir(), "pi2-placement-root-fork-"));
	let harness: Harness | undefined;
	try {
		const storage = await openNodeSqliteStorage(join(home, "session.sqlite"));
		let placeInput: NonNullable<HarnessSettings["placeInput"]>;
		const h = harness = await Harness.open(storage, {
			registry: createRegistry(), models: createModels(), settings: { placeInput: (...args) => placeInput(...args) },
		}, context);
		const ownership = { kind: "ownerless" } as const;
		const conv = await h.createConversation({ ownership }, context);
		const at = kind === "fork" ? (await h.commit((tx) => tx.appendEntry(conv.id, { kind: "test.fork-point", data: "parent history" }), context)).id : undefined;
		// Harness.root opens its own commit. Its typed Transaction bootstrap method is the same path inside this commit.
		const create = (tx: Tx) => at === undefined
			? (tx as Tx & Pick<Transaction, "createRootConversation">).createRootConversation()
			: tx.forkConversation(conv.id, at, { ownership });
		// Locked Node SQLite allocates consecutive ids. Probe the next mint without substituting an id or writing a row.
		const nextTarget = async () => at === undefined ? ROOT_CONVERSATION_ID : chat(Number(await storage.mintId()) + 1);
		const absent = chat(Number.MAX_SAFE_INTEGER);
		const input = (requestId: string) => ({ type: "input" as const, content: requestId, requestId });
		const entries = async () => (await conv.entries({ order: "ascending" }, 20, undefined, context)).items;

		const before = await entries();
		const contradicted = input("contradicted miss");
		let target: ConversationId;
		const createAtTarget = async (tx: Tx) => assert.equal((await create(tx)).id, target, "the later creation must name the exact miss");
		placeInput = async (tx, id, _now, { conversationExists }) => {
			await tx.appendEntry(id, { kind: "test.creation-miss", data: kind });
			target = await nextTarget();
			assert.equal(await conversationExists(target), false, "there is a committed miss before creation begins");
			// A fork mints its id; create before input placement itself mints entries, the submission and the run.
			if (at !== undefined) await createAtTarget(tx);
		};
		await assert.rejects(h.commit(async (tx) => {
			await conv.submit(tx, contradicted);
			if (at === undefined) await createAtTarget(tx); // The reserved id is known even after the placement hook expires.
		}, context), /was found absent at input placement but created in the same commit/);
		assert.equal(await storage.conversation(target!, context), undefined, "the contradicted creation did not reach SQLite");
		assert.equal(await h.commit((tx) => tx.submissionByRequest(conv.id, contradicted.requestId), context), undefined);
		assert.deepEqual(await entries(), before, "neither the hook's entry nor the input survived");

		placeInput = async (tx, id, _now, { conversationExists }) => {
			target = await nextTarget();
			const reading = conversationExists(target);
			const creating = create(tx);
			const earlyOther = conversationExists(id);
			try {
				assert.equal(await conversationExists(target), undefined, "a lookup started during creation has no proof");
				assert.equal(await earlyOther, at === undefined ? true : undefined, "only the reserved root id is known as soon as creation starts");
				assert.equal(await reading, undefined, "a point read started before creation must recheck for overlap");
				assert.equal(await conversationExists(id), true, "the known creation id does not obscure unrelated presence");
				assert.equal(await conversationExists(absent), false, "the known creation id does not obscure unrelated absence");
				assert.equal((await creating).id, target, "the overlap must name the exact creation");
				assert.equal(await conversationExists(target), undefined, "a fully staged creation is not published presence or absence");
			} finally { await Promise.allSettled([reading, creating, earlyOther]); }
		};
		await conv.submit(input("overlapping creation"), context);
		await conv.waitForIdle(context);
		assert.deepEqual(await storage.conversation(target!, context), at === undefined
			? { id: ROOT_CONVERSATION_ID } : { id: target!, parent: { conversationId: conv.id, at } });
		placeInput = async (_tx, _id, _now, { conversationExists }) => {
			assert.equal(await conversationExists(target), true, "the next placement can prove published presence");
		};
		await conv.submit(input("published creation"), context);
		await conv.waitForIdle(context);
		console.log(`ok  ${name}`);
	} finally {
		try { await harness?.close(context); }
		finally { rmSync(home, { recursive: true, force: true }); }
	}
}

if (process.argv[2] === undefined || process.argv[2] === "placement conversation existence waits for publication") {
	const home = mkdtempSync(join(tmpdir(), "pi2-placement-publication-"));
	let harness: Harness | undefined;
	try {
		const storage = await openNodeSqliteStorage(join(home, "session.sqlite"));
		const stored = deferred<void>(), release = deferred<void>();
		const unrelated = deferred<boolean | undefined>();
		const absent = chat(Number.MAX_SAFE_INTEGER);
		let target!: ConversationId;
		let published = false, matchingSettled = false;
		const h = harness = await Harness.open(storage, {
			registry: createRegistry(), models: createModels(), settings: { placeInput: async (_tx, _id, _now, { conversationExists }) => {
				const matching = conversationExists(target).finally(() => { matchingSettled = true; }).then((found) => {
					assert.ok(published, "the matching proof cannot precede publication");
					assert.equal(found, true, "the matching lookup sees the published creation");
				});
				// Both reads run in the very same placement callback, before its submission can be admitted.
				await Promise.all([matching, conversationExists(absent).then(unrelated.resolve)]);
			} },
		}, context);
		const ownership = { kind: "ownerless" } as const;
		const conv = await h.createConversation({ ownership }, context);
		const observation = h.observeCommits({ advance: ({ changes }) => {
			if (changes.some((change) => change.type === "conversation" && change.value.id === target)) published = true;
		}, end() {} });
		const persist = storage.commit.bind(storage);
		mock.method(storage, "commit", async (...args: Parameters<typeof persist>) => {
			const result = await persist(...args);
			if (args[0].some((batch) => batch.some((write) => write.type === "conversation" && write.value.id === target))) {
				// SQLite has committed and released its transaction; only the Session writer's publication is held.
				stored.resolve();
				await release.promise;
			}
			return result;
		});
		const earlier = h.commit(async (tx) => { target = (await tx.createConversation({ ownership })).id; }, context);
		let submission: Promise<unknown> | undefined;
		const clock = new AbortController();
		const deadline = wait(10 * 60_000, undefined, { signal: clock.signal }).then(() => assert.fail("did not reach the pre-publication lookup checkpoint"));
		try {
			await Promise.race([stored.promise, deadline, earlier.then(() => assert.fail("creation did not stop before publication"))]);
			assert.equal((await storage.conversation(target, context))?.id, target, "the row is already readable in SQLite");
			const placing = submission = conv.submit({ type: "input", content: "probe publication" }, context);
			assert.equal(await Promise.race([unrelated.promise, deadline, placing.then(() => assert.fail("placement did not run"))]), false,
				"an unrelated lookup completes before the earlier creation is published");
			await turn(); // Drain the continuations of any unblocked Node SQLite read, not a timed wait for publication.
			assert.equal(published, false);
			assert.equal(matchingSettled, false, "only the matching lookup is still pending");
			release.resolve();
			await earlier;
			await placing;
			await conv.waitForIdle(context);
		} finally {
			clock.abort();
			release.resolve();
			await Promise.allSettled([earlier, submission]);
			observation.detach();
		}
		console.log("ok  placement conversation existence waits for publication");
	} finally {
		mock.restoreAll();
		try { await harness?.close(context); }
		finally { rmSync(home, { recursive: true, force: true }); }
	}
}

{
	type Facts = Parameters<NonNullable<HarnessSettings["placeInput"]>>[3]["taskFacts"];
	let target!: TaskId, impostor!: TaskId, owner!: ConversationId, first!: SubmissionId;
	const until = Date.now() + 86_400_000.5;
	type SleepProjection = { status: "pending" | "terminal" | "sleeping"; sleepUntil?: number };
	const otherFacts = new Map<TaskId, SleepProjection>();
	const imitation = defineTask({ name: "test.pi.generation", version: GenerationTask.definition.version,
		initial: () => ({ phase: "prepare" as const, attempt: 1 }),
		phases: { prepare: async () => assert.fail("the impostor is never scheduled") },
		abort: async () => assert.fail("the impostor is never aborted") });
	let escaped: Facts | undefined;
	let placements = 0;
	const absent = Number.MAX_SAFE_INTEGER as TaskId;
	await fixture(async ({ commit, read, restart }) => {
		const { root, current } = await commit(projectIn);
		owner = chat(root);
		await commit(async (tx) => {
			const options = { ownership: { kind: "conversation" }, conversationId: owner } as const;
			target = await tx.createTask(GenerationTask, {}, options);
			impostor = await tx.createTask(imitation, {}, options);
			const internal = tx as Tx & Pick<Transaction, "stagedTasks" | "setTask">;
			// Both sleepers have the real generation's initial checkpoint; only the exact registered kind is evidence.
			for (const record of internal.stagedTasks()) {
				assert.equal(record.state.status, "pending");
				assert.deepEqual(record.state.checkpoint, GenerationTask.definition.initial({}));
				internal.setTask({ ...record, state: { ...record.state, status: "sleeping", until } });
			}
			const checkpoint = { phase: "held", until };
			const stage = async (state: unknown, expected: SleepProjection) => {
				const id = await tx.createTask(teamTask, null, options);
				const task = internal.stagedTasks().find((record) => record.id === id)!;
				// Exercise old or malformed stored shapes, not the scheduler's sleep API.
				internal.setTask({ ...task, state } as typeof task);
				otherFacts.set(id, expected);
			};
			await stage({ status: "pending", checkpoint, until }, { status: "pending" });
			await stage({ status: "terminal", outcome: { status: "failed", error: { message: "fixture detail" } } }, { status: "terminal" });
			await stage({ status: "sleeping", checkpoint, until: 0 }, { status: "sleeping", sleepUntil: 0 });
			await stage({ status: "sleeping", checkpoint }, { status: "sleeping" });
			for (const invalid of [-1, String(until), null]) {
				await stage({ status: "sleeping", checkpoint, until: invalid }, { status: "sleeping" });
			}
			first = (await tx.createSubmission({ conversationId: owner, type: "input", status: "queued" })).id;
			const live = await tx.doc(LiveDoc, owner);
			live.run = { taskId: target, inputs: [first], turns: 0 };
		});
		await restart();
		const conv = (await read().conversation(chat(current), context))!;
		await conv.submit({ type: "input", content: "direct task facts" }, context);
		await conv.waitForIdle(context);
		assert.equal(placements, 1);
		await assert.rejects(escaped!(target), /Input placement has settled/);

		await commit(async (tx) => {
			const live = await tx.doc(LiveDoc, conv.id);
			live.compactions = [{ taskId: "test-facts-busy" as never, trigger: "manual", blocking: true, attempt: 1 }];
			(await tx.doc(LiveDoc, owner)).run!.taskId = impostor;
			await conv.submit(tx, { type: "input", content: "queued task facts", whenBusy: "steer" });
			delete live.compactions;
		});
		assert.equal(placements, 1, "enqueue is not placement");
		await conv.submit({ type: "input", content: "drain" }, context);
		await conv.waitForIdle(context);
		assert.equal(placements, 3, "both queued placements looked up facts after table writes");
		await assert.rejects(escaped!(absent), /Input placement has settled/);
	}, "placement committed task facts direct and queued", { placeInput: async (tx, _id, _now, { taskFacts, liveRunFacts }) => {
		assert.ok(!("taskFacts" in tx));
		if (escaped !== undefined) await assert.rejects(escaped(target), /Input placement has settled/);
		const isGeneration = placements === 0;
		const taskId = isGeneration ? target : impostor;
		assert.deepEqual(await liveRunFacts(owner), { kind: "run", taskId, firstSubmissionId: first });
		const facts = await taskFacts(taskId);
		assert.deepEqual(facts, { id: taskId, conversationId: owner, status: "sleeping", abortRequested: false, isGeneration, sleepUntil: until });
		assert.deepEqual(Reflect.ownKeys(facts!), ["id", "conversationId", "status", "abortRequested", "isGeneration", "sleepUntil"]);
		assert.ok(Object.isFrozen(facts));
		for (const [id, expected] of otherFacts) {
			const projected = await taskFacts(id);
			assert.deepEqual(projected, { id, conversationId: owner, abortRequested: false, isGeneration: false, ...expected });
			if (!("sleepUntil" in expected)) assert.ok(!Object.hasOwn(projected!, "sleepUntil"));
		}
		assert.notEqual(await taskFacts(taskId), facts, "facts are copied, not the cached record");
		assert.equal(await taskFacts(absent), null, "a committed miss is distinct from unknown");
		for (const invalid of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, String(target), null]) {
			await assert.rejects(taskFacts(invalid as TaskId), TypeError);
		}
		escaped = taskFacts;
		placements++;
	} });

	if (process.argv[2] === undefined || process.argv[2] === "placement task facts wait for publication") {
		const home = mkdtempSync(join(tmpdir(), "pi2-placement-task-publication-"));
		let harness: Harness | undefined;
		try {
			const storage = await openNodeSqliteStorage(join(home, "session.sqlite"));
			const stored = deferred<void>(), release = deferred<void>(), unrelated = deferred<void>();
			const hookKind = "test.placement-published-task-facts";
			const rollback = new Error("roll back placement after its proof");
			let failPlacement = true, published = false, matchingSettled = false, sleepSettled = false;
			let placeInput: NonNullable<HarnessSettings["placeInput"]>;
			const h = harness = await Harness.open(storage, {
				registry: createRegistry(), models: createModels(), settings: { placeInput: (...args) => placeInput(...args) },
			}, context);
			const ownership = { kind: "ownerless" } as const;
			const conv = await h.createConversation({ ownership }, context);
			const { id: owning } = await h.createConversation({ ownership }, context);
			const create = (tx: Tx) => tx.createTask(teamTask, null, { ownership: { kind: "conversation" }, conversationId: owning });
			const [matchingId, other, sleeper] = await h.commit(async (tx) => {
				const ids = [await create(tx), await create(tx), await create(tx)] as const;
				const internal = tx as Tx & Pick<Transaction, "stagedTasks" | "setTask">;
				const task = internal.stagedTasks().find((record) => record.id === ids[2])!;
				internal.setTask({ ...task, state: { status: "sleeping", checkpoint: { phase: "held" }, until } });
				return ids;
			}, context);
			const before = (await storage.task(matchingId, context))!;
			const sleepingBefore = (await storage.task(sleeper, context))!;
			const { state: sleepingState } = sleepingBefore;
			assert.equal(sleepingState.status, "sleeping");
			assert.equal(sleepingState.until, until);
			const retimed = until + 60_000;
			assert.equal(before.state.status, "pending");
			assert.equal(before.abortRequested, false);
			const expected = { id: matchingId, conversationId: owning, status: "terminal", abortRequested: true, isGeneration: false };
			placeInput = async (tx, id, _now, { taskFacts, conversationExists }) => {
				const matching = taskFacts(matchingId).finally(() => { matchingSettled = true; });
				const sleep = taskFacts(sleeper).finally(() => { sleepSettled = true; });
				const [facts, sleepFacts] = await Promise.all([matching, sleep, (async () => {
					assert.deepEqual(await taskFacts(other), { id: other, conversationId: owning, status: "pending", abortRequested: false, isGeneration: false });
					assert.equal(await conversationExists(owning), true);
					unrelated.resolve(); // Inside placement, before the submission can proceed to admission.
				})()]);
				assert.ok(published, "the matching proof cannot precede publication");
				assert.deepEqual(facts, expected, "no stale task status or abort flag");
				assert.deepEqual(sleepFacts, { id: sleeper, conversationId: owning, status: "sleeping", abortRequested: false,
					isGeneration: false, sleepUntil: retimed }, "no stale deadline even though the status did not change");
				assert.deepEqual(Reflect.ownKeys(facts!), ["id", "conversationId", "status", "abortRequested", "isGeneration"]);
				assert.ok(Object.isFrozen(facts));
				await tx.appendEntry(id, { kind: hookKind, data: facts! });
				if (failPlacement) throw rollback;
			};
			const observation = h.observeCommits({ advance: ({ changes }) => {
				if (changes.some((change) => change.type === "task" && change.value.id === matchingId && change.value.state.status === "terminal")) published = true;
			}, end() {} });
			const persist = storage.commit.bind(storage);
			mock.method(storage, "commit", async (...args: Parameters<typeof persist>) => {
				const result = await persist(...args);
				if (args[0].some((batch) => batch.some((write) => write.type === "task" && write.value.id === matchingId))) {
					// COMMIT returned; only publication by the Session writer is held, not SQLite itself.
					stored.resolve();
					await release.promise;
				}
				return result;
			});
			// Stage the records without scheduling either fixture or running an abort handler.
			const earlier = h.commit(async (tx) => {
				const internal = tx as Tx & Pick<Transaction, "setTask">;
				internal.setTask({ ...before, abortRequested: true, memos: undefined, state: { status: "terminal", outcome: { status: "aborted" } } });
				internal.setTask({ ...sleepingBefore, state: { ...sleepingState, until: retimed } });
			}, context);
			const clock = new AbortController();
			const deadline = wait(10 * 60_000, undefined, { signal: clock.signal }).then(() => assert.fail("did not reach the task publication checkpoint"));
			let rejected: Promise<void> | undefined;
			const input = { type: "input", content: "probe task publication", requestId: "probe-task-publication" } as const;
			const markers = async () => (await conv.entries({ order: "ascending" }, 20, undefined, context)).items.filter(({ kind }) => kind === hookKind);
			try {
				await Promise.race([stored.promise, deadline, earlier.then(() => assert.fail("task update did not stop before publication"))]);
				const updated = (await storage.task(matchingId, context))!;
				assert.equal(updated.state.status, "terminal", "SQLite already holds the new status");
				assert.equal(updated.abortRequested, true);
				const sleepingUpdated = (await storage.task(sleeper, context))!;
				assert.deepEqual(sleepingUpdated.state, { ...sleepingBefore.state, until: retimed }, "SQLite already holds the new deadline");
				const placing = rejected = assert.rejects(conv.submit(input, context), (error) => error === rollback);
				await Promise.race([unrelated.promise, deadline, placing.then(() => assert.fail("placement exited before the unrelated lookups"))]);
				await turn(); // Drain any unblocked Node SQLite read, not a timed wait for publication.
				assert.equal(published, false);
				assert.equal(matchingSettled, false, "only the matching task proofs wait in placement, not in admission");
				assert.equal(sleepSettled, false, "the sleep deadline cannot be read before publication either");
				release.resolve();
				await Promise.race([Promise.all([earlier, placing]), deadline]);
				assert.deepEqual(await storage.task(matchingId, context), updated, "rolling back placement leaves the earlier commit intact");
				assert.deepEqual(await storage.task(sleeper, context), sleepingUpdated);
				assert.equal(await h.commit((tx) => tx.submissionByRequest(conv.id, input.requestId), context), undefined);
				assert.deepEqual(await markers(), []);

				failPlacement = false;
				await conv.submit(input, context);
				await conv.waitForIdle(context);
				assert.deepEqual((await markers()).map(({ data }) => data), [expected]);
			} finally {
				clock.abort();
				release.resolve();
				await Promise.allSettled([earlier, rejected]);
				observation.detach();
			}
			console.log("ok  placement task facts wait for publication");
		} finally {
			mock.restoreAll();
			try { await harness?.close(context); }
			finally { rmSync(home, { recursive: true, force: true }); }
		}
	}

	if (process.argv[2] === undefined || process.argv[2] === "placement task facts overlap and rollback") {
		const home = mkdtempSync(join(tmpdir(), "pi2-placement-task-facts-"));
		let harness: Harness | undefined;
		let placeInput: NonNullable<HarnessSettings["placeInput"]> = async () => {};
		try {
			const path = join(home, "session.sqlite");
			const options = { registry: createRegistry(), models: createModels(), settings: { placeInput: (...args: Parameters<typeof placeInput>) => placeInput(...args) } };
			const setup = harness = await Harness.open(await openNodeSqliteStorage(path), options, context);
			const ownership = { kind: "ownerless" } as const;
			const { id: receiving } = await setup.createConversation({ ownership }, context);
			const { id: owning } = await setup.createConversation({ ownership }, context);
			const create = (tx: Tx) => tx.createTask(teamTask, null, { ownership: { kind: "conversation" }, conversationId: owning });
			// Reproduce a scheduler write in this exact transaction, without exporting a new Tx operation.
			const replace = (tx: Tx, record: Parameters<Transaction["setTask"]>[0]) => (tx as Tx & Pick<Transaction, "setTask">).setTask(record);
			const known = await setup.commit(async (tx) => {
				const id = await create(tx);
				const [record] = (tx as Tx & Pick<Transaction, "stagedTasks">).stagedTasks();
				replace(tx, { ...record!, state: { status: "sleeping", checkpoint: { phase: "held" }, until } });
				return id;
			}, context);
			const before = (await setup.getTask(known as TaskId<JsonValue>, context))!;
			const { state } = before;
			assert.equal(state.status, "sleeping");
			const withDeadline = (until: number) => ({ ...before, state: { ...state, until } });
			await setup.close(context);
			const storage = await openNodeSqliteStorage(path);
			const h = harness = await Harness.open(storage, options, context);
			const conv = (await h.conversation(receiving, context))!;
			const input = (requestId: string) => ({ type: "input" as const, content: requestId, requestId });
			const submit = async (label: string) => { await conv.submit(input(label), context); await conv.waitForIdle(context); };
			const mintId = storage.mintId.bind(storage);
			const reserved = () => mintId() as Promise<TaskId<JsonValue>>;
			const createWithId = async (tx: Tx, id: TaskId, release?: Promise<void>) => {
				const mint = mock.method(storage, "mintId", async () => { await release; return id; }, { times: 1 });
				try { assert.equal(await create(tx), id); assert.equal(mint.mock.callCount(), 1); }
				finally { mint.mock.restore(); }
			};
			const heldRead = (target: TaskId) => {
				const started = deferred<void>(), release = deferred<void>();
				const pointRead = storage.task.bind(storage);
				const stub = mock.method(storage, "task", async (id: TaskId, ctx: Context) => {
					if (id === target) { started.resolve(); await release.promise; }
					return pointRead(id, ctx);
				});
				return { started: started.promise, release: release.resolve, restore: () => stub.mock.restore() };
			};

			const update = heldRead(known);
			placeInput = async (tx, _id, _now, { taskFacts }) => {
				const proof = taskFacts(known);
				try {
					await Promise.race([update.started, proof.then(() => assert.fail("lookup did not use the SQLite point read"))]);
					replace(tx, withDeadline(until + 60_000));
					replace(tx, before);
				} finally { update.release(); }
				assert.equal(await proof, undefined, "a retime overlapping the read gives no proof even if superseded");
				assert.equal(await taskFacts(known), undefined, "a prior replacement gives no proof either");
				assert.equal(await taskFacts(absent), null, "a staged write to another task does not obstruct this id");
			};
			try { await submit("concurrent replacement"); }
			finally { update.release(); update.restore(); }

			const missing = await reserved();
			const creation = heldRead(missing), minted = deferred<void>();
			placeInput = async (tx, _id, _now, { taskFacts }) => {
				const proof = taskFacts(missing);
				let creating: Promise<void> | undefined;
				try {
					await Promise.race([creation.started, proof.then(() => assert.fail("lookup did not use the SQLite point read"))]);
					creating = createWithId(tx, missing, minted.promise);
					creation.release();
					assert.equal(await proof, undefined, "an unfinished mint could still create this id");
					minted.resolve();
					await creating;
					assert.equal(await taskFacts(missing), undefined, "a fully staged creation is not published");
					assert.equal(await taskFacts(absent), null);
				} finally { creation.release(); minted.resolve(); await creating; }
			};
			try { await submit("concurrent creation"); }
			finally { creation.release(); creation.restore(); }
			const committed = (await h.getTask(missing, context))!;
			assert.equal(committed.state.status, "pending", "unknown does not prevent publication");

			const late = await reserved();
			const hookKind = "test.placement-task-proof";
			for (const contradiction of ["create", "abort", "status", "superseded", "kind", "superseded kind", "deadline", "superseded deadline", "invalid deadline"] as const) {
				const draft = input(`contradicted ${contradiction}`);
				const queued = contradiction === "abort" ? await h.commit(async (tx) => {
					const live = await tx.doc(LiveDoc, conv.id);
					live.compactions = [{ taskId: "test-facts-busy" as never, trigger: "manual", blocking: true, attempt: 1 }];
					const id = await conv.submit(tx, { ...input("queued before abort"), whenBusy: "steer" });
					delete live.compactions;
					return id;
				}, context) : undefined;
				let finished = false, placements = 0;
				placeInput = async (tx, id, _now, { taskFacts }) => {
					if (queued !== undefined && ++placements === 1) {
						assert.equal((await taskFacts(missing))?.abortRequested, false);
						await tx.appendEntry(id, { kind: hookKind, data: "first queued placement" });
						return;
					}
					if (contradiction === "create") {
						assert.equal(await taskFacts(late), null);
						await createWithId(tx, late);
					} else if (contradiction.endsWith("deadline")) {
						assert.equal((await taskFacts(known))?.sleepUntil, until);
						replace(tx, withDeadline(contradiction === "invalid deadline" ? -1 : until + 60_000));
						if (contradiction === "superseded deadline") replace(tx, before);
						assert.equal(await taskFacts(known), undefined, "staged sleep deadlines are not published facts");
					} else {
						if (queued === undefined) {
							const proof = await taskFacts(missing);
							assert.equal(proof?.abortRequested, false);
							assert.equal(proof?.isGeneration, false);
						}
						if (contradiction === "kind" || contradiction === "superseded kind") {
							replace(tx, { ...committed, kind: GenerationTask.definition.name });
						} else {
							replace(tx, contradiction === "status" ? { ...committed, state: { status: "sleeping", checkpoint: { phase: "held" }, until: 0 } }
								: { ...committed, abortRequested: true });
						}
						if (contradiction === "superseded" || contradiction === "superseded kind") replace(tx, committed);
						assert.equal(await taskFacts(missing), undefined, "a later lookup must not license stale facts");
					}
					assert.equal(await taskFacts(absent), null, "an unrelated lookup does not reject the commit early");
					await tx.appendEntry(id, { kind: hookKind, data: contradiction });
					finished = true;
				};
				await assert.rejects(conv.submit(draft, context), /facts at input placement were contradicted in the same commit/);
				assert.ok(finished, "rejection happens only after placement finishes");
				assert.equal(await h.getTask(late, context), undefined);
				assert.deepEqual(await h.getTask(missing, context), committed);
				assert.deepEqual(await h.getTask(known, context), before);
				assert.equal(await h.commit((tx) => tx.submissionByRequest(receiving, draft.requestId), context), undefined);
				assert.ok(!(await conv.entries({ order: "ascending" }, 20, undefined, context)).items.some(({ kind }) => kind === hookKind));
				if (queued !== undefined) {
					assert.equal(placements, 2, "a later placement contradicted the first placement's proof");
					assert.deepEqual((await h.snapshot(InboxDoc, receiving, context))!.items.map(({ id }) => id), [queued]);
					await conv.abort(context);
				}
			}
			placeInput = async (tx, _id, _now, { taskFacts }) => {
				assert.equal((await taskFacts(known))?.sleepUntil, until);
				replace(tx, { ...before, input: "not a task fact" });
			};
			await submit("noncontrary replacement");
			assert.equal((await h.getTask(known, context))?.input, "not a task fact");

			const pendingRead = heldRead(late);
			let pending!: ReturnType<Facts>;
			placeInput = async (_tx, _id, _now, { taskFacts }) => {
				pending = taskFacts(late);
				await Promise.race([pendingRead.started, pending.then(() => assert.fail("lookup did not reach the held read"))]);
			};
			let settled = false;
			const rejected = assert.rejects(conv.submit(input("unfinished task facts"), context), /settled before its pending lookups/)
				.finally(() => { settled = true; });
			try {
				await Promise.race([pendingRead.started, rejected.then(() => assert.fail("placement did not read"))]);
				await turn();
				assert.equal(settled, false, "transaction settlement drains its pending task lookup");
			} finally { pendingRead.release(); await rejected; pendingRead.restore(); }
			await assert.rejects(pending, /Input placement has settled/);
			console.log("ok  placement task facts overlap and rollback");
		} finally {
			mock.restoreAll();
			try { await harness?.close(context); }
			finally { rmSync(home, { recursive: true, force: true }); }
		}
	}
}

await fixture(async (store) => {
	const f = await placement(store, false);
	const { commit, read } = store;
	const set = await changeWakeModel(store, f.current);
	const syncAgents = async () => setAgents((await read().snapshot(Agents, context))!.agents);
	setLibrary((await read().snapshot(Library, context))!);
	try {
		await syncAgents();
		await set(newModel); // The committed profile and old watch intentionally disagree.
		const conv = (await read().conversation(chat(f.earlier), context))!;
		const model = await commit(async (tx) => {
			assert.deepEqual(await nextInputModelIn(tx, f.current), newModel);
			await conv.submit(tx, { type: "input", content: "ordinary append in the same commit" });
			return { ...(await tx.doc(AgentDoc, conv.id)).model };
		});
		assert.deepEqual(model, oldModel, "an ordinary append does not read another conversation's choice");
		await commit(async (tx) => {
			await followAgent(tx, f.other);
			const latest = { ...(await tx.doc(Agents)).agents[lead]!, id: otherLead };
			setAgents({ [otherLead]: latest });
			await followAgent(tx, f.other);
			assert.deepEqual((await tx.doc(AgentDoc, chat(f.other))).model, newModel, "an ordinary append does not memoize its choice");
		});
	} finally { setAgents({}); setLibrary({ conversations: {} }); }
}, "ordinary append has no admission choice", applyModel);

for (const receipt of [false, true]) await fixture(async (store) => {
	let gates = false;
	const f = await placement(store, true, Date.now(), () => gates);
	const { commit, read } = store;
	const conversation = async (id: unknown) => (await read().conversation(chat(Number(id)), context))!;
	wireConversationEvents({ providers: { models: {} } as never, host: { features: [] } as never, context, log() {}, conversation,
		followedModel: () => undefined, chatWeb: () => false });
	setLibrary((await read().snapshot(Library, context))!);
	const see = async (id: number) => {
		const events: { event: string; items: { id: number; kind: string }[]; state: { queued: unknown[] } }[] = [];
		const client: Client = { socket: { destroyed: false, destroy() {}, write: (line) => events.push(JSON.parse(line)) }, shown: new Set(), subscriptions: new Map() };
		await conversationRequests["conversation.open"]!({ id }, client);
		await conversationRequests["conversation.close"]!({ id }, client);
		return events.find((evt) => evt.event === "conversation")!;
	};
	const confirmed = receipt ? [(await commit((tx) => wakePastLimit(tx, projectId, f.current)))!] : undefined;
	// The two stores assign their own entry IDs and wall-clock timestamps.
	const comparable = (value: unknown) => JSON.stringify(value, (key, item) => key === "timestamp" ? undefined : item);
	const key = "same-wake", wake = { ...item(key, receipt ? "wakeup" : "answer"), ...(confirmed === undefined ? {} : { confirmed }) };
	const from = receipt ? undefined : { person: true } as const;
	const given = async () => (await eventually(() => f.entry(f.current, key), Boolean, "the wake must pass the real queued boundary"))!;
	const automatic = async () => (await read().snapshot(InboxDoc, chat(f.current), context))!.items;
	try {
		const conv = await conversation(f.current);
		const submit = conv.submit.bind(conv);
		const captured = mock.method(conv, "submit", async (tx: Tx, draft: object) => {
			assert.ok(!("inputOrigin" in draft), "no gate means no stored wake provenance even in the draft");
			return Reflect.apply(submit, undefined, [tx, draft]);
		});
		const lookup = mock.method(read(), "conversation", async () => conv);
		await commit((tx) => arriveIn(tx, f.current, wake, from)); await arrivedIn(f.current);
		const plain = await given();
		assert.deepEqual(plain.data, { items: [{ kind: wake.kind, ref: wake.ref, label: wake.label, ended: wake.ended }] });
		assert.equal(captured.mock.callCount(), 1);
		lookup.mock.restore(); captured.mock.restore();
		const first = await see(f.current);
		assert.equal(first.items.length, 1);
		// Use a fresh store for the gated sample so submissions, entry IDs and the hourly cap cannot alias.
		await withWakeStore(async (fresh) => {
			gates = true;
			const b = await placement(fresh, true, Date.now(), () => gates);
			const to = (await fresh.read().conversation(chat(b.current), context))!;
			await fresh.commit(async (tx) => {
				const live = await tx.doc(LiveDoc, to.id);
				live.compactions = [{ taskId: "test-busy" as never, trigger: "manual", blocking: true, attempt: 1 }];
				await to.submit(tx, { type: "input", content: "held automatic" });
				delete live.compactions;
			});
			assert.equal((await fresh.read().snapshot(InboxDoc, to.id, context))!.items.length, 1);
			await fresh.commit((tx) => arriveIn(tx, b.current, wake, from));
			await arrivedIn(b.current);
			const placed = (await eventually(() => b.entry(b.current, key), Boolean, "provenance places the wake behind wholly held input"))!;
			const { id: _old, ...plainEntry } = plain, { id: _new, ...placedEntry } = placed;
			assert.equal(comparable(placedEntry), comparable({ ...plainEntry, data: receipt ? { ...(plain.data as object), automatic: true } : plain.data }),
				"only an automatic gated batch marks its transcript entry");
			assert.equal((await fresh.commit((tx) => leadCountsIn(tx, Date.now())))?.[b.current]?.today, receipt ? 1 : 0);
			wireConversationEvents({ providers: { models: {} } as never, host: { features: [] } as never, context, log() {}, conversation: async () => to,
				followedModel: () => undefined, chatWeb: () => false });
			const event = await see(b.current);
			assert.equal(comparable(event.items.map(({ id: _, ...data }) => data)), comparable(first.items.map(({ id: _, ...data }) => data)));
			assert.equal(event.state.queued.length, 1);
			assert.ok(!JSON.stringify(event).includes("inputOrigin"));
			await arrivedIn(b.current);
			assert.equal((await b.doc()).woken[b.current]?.length, 1);
			assert.deepEqual(await b.queue(b.current), []);
		}, { checkQueuedInput: queuedWakeGate });
		assert.deepEqual(await automatic(), []);
		await conv.abort(context);
	} finally { setLibrary({ conversations: {} }); }
}, receipt ? "receipt wake queued provenance" : "person wake queued provenance");

await fixture(async (store) => {
	const { commit } = store;
	const f = await placement(store, true, Date.now(), () => true);
	await commit(async (tx) => {
		(await tx.doc(Projects)).projects[projectId]!.settings.limits.dailySpend = 11;
		await arriveIn(tx, f.current, item("automatic", "wakeup"));
		await arriveIn(tx, f.current, item("person", "answer"), { person: true });
	});
	await arrivedIn(f.current);
	const entry = await f.given(f.current, "automatic", "give automatic and personal items together");
	assert.deepEqual(entry.data, { automatic: true, items: [
		{ kind: "wakeup", ref: "automatic", label: "automatic", ended: "arrived" },
		{ kind: "answer", ref: "person", label: "person", ended: "arrived" },
	] });
	// The store captured its clock before placement froze Date.now(). Read at the committed wake's own time.
	const now = entry.model![0]!.timestamp;
	const counts = () => commit((tx) => leadCountsIn(tx, now));
	assert.deepEqual((await counts())?.[f.current], { thisHour: 1, today: 1 });
	assert.equal(await commit(async (tx) => wokenThisHour("automatic", (await wakePlacementsIn(tx, f.current, now))!, now)), 1);
	const { conversation: fresh } = await f.fresh.handlers!["teams.startFresh"]!({ teamId: team }, undefined as never) as { conversation: number };
	await store.restart();
	assert.deepEqual((await counts())?.[fresh], { thisHour: 1, today: 0 }, "Start fresh inherits cap stamps, not the day");
	assert.ok(!Object.hasOwn((await counts())!, f.current));
	assert.equal(await commit(async (tx) => wokenThisHour("automatic", (await wakePlacementsIn(tx, fresh, now))!, now)), 0);
}, "mixed gated wake counts and Start fresh", { checkQueuedInput: queuedWakeGate });

for (const gated of [false, true]) await fixture(async ({ commit, read, ...store }) => {
	const f = await placement({ commit, read, ...store }, true, Date.now(), () => gated);
	const conv = (await read().conversation(chat(f.other), context))!;
	const key = "steered";
	await commit(async (tx) => {
		(await tx.doc(Library)).conversations[f.other]!.parent = f.root;
		(await tx.doc(LiveDoc, conv.id)).compactions = [{ taskId: "test-busy" as never, trigger: "manual", blocking: true, attempt: 1 }];
		await arriveIn(tx, f.other, item(key, "wakeup"));
	});
	await f.refresh(); f.busy(true);
	await arrivedIn(f.other);
	await eventually(() => read().snapshot(InboxDoc, conv.id, context), (doc) => doc?.items.length === 1, "the steer waits in the inbox");
	assert.deepEqual(await commit((tx) => wakePlacementsIn(tx, f.other)), [], "a queued steer is not yet a wake placement");
	await commit(async (tx) => {
		delete (await tx.doc(LiveDoc, conv.id)).compactions;
		await conv.submit(tx, { type: "continue" });
	});
	const got = await commit(async (tx) => {
		const submission = await tx.submissionByRequest(conv.id, `steer:${f.other}:${key}`);
		assert.ok(submission?.entry !== undefined);
		return tx.entry(submission.entry);
	});
	assert.deepEqual(got?.data, { items: [{ kind: "wakeup", ref: key, label: key, ended: "arrived" }], steered: true,
		...(gated ? { automatic: true } : {}) });
	assert.equal((await commit((tx) => wakePlacementsIn(tx, f.other)))?.[0]?.automatic, gated);
	await conv.abort(context);
}, gated ? "gated steer marks its placed entry" : "ungated steer keeps its entry data");

await fixture(async (store) => {
	const f = await placement(store);
	for (const [id, key] of [[f.current, "lead-end"], [f.root, "top-end"]] as const) {
		await f.background(id, key);
		await f.held(id, "limit", [key], `${key}: background end waits behind the project limit`);
		assert.equal(await f.entry(id, key), undefined);
	}
	await store.restart();
	const restarted = await f.boot();
	await f.held(f.current, "limit", ["lead-end"], "held end survives SQLite reopen");
	const { conversation: fresh } = await restarted.fresh.handlers!["teams.startFresh"]!({ teamId: team }, undefined as never) as { conversation: number };
	await f.held(fresh, "limit", ["lead-end"], "Start fresh moves a held end without releasing it");
	assert.deepEqual(await f.queue(f.current), []);
	assert.equal(await f.entry(fresh, "lead-end"), undefined);
	f.moveClock();
	restarted.waking.usageChanged!();
	await f.given(fresh, "lead-end", "fresh lead gets its held command end");
	await f.given(f.root, "top-end", "orchestrator gets its held command end");
	assert.deepEqual((await f.doc()).arrived, {});
	assert.equal((await f.doc()).woken[fresh]?.length, 1);
	assert.equal((await f.doc()).woken[f.root]?.length, 1);
}, "background");

await fixture(async (store) => {
	const f = await placement(store);
	f.moveClock();
	const now = Date.now(), hour = 3_600_000;
	const cap = (id: number) => store.commit((tx) => wakeCapIn(tx, id));
	await store.commit(async (tx) => {
		const { woken } = await tx.doc(Wakes);
		woken[f.current] = Array.from({ length: 29 }, (_, i) => now - 100 + i);
		assert.equal(await wakeCapIn(tx, f.current), null);
		woken[f.current]!.push(now);
		assert.equal(await wakeCapIn(tx, f.current), now - 100 + hour, "the reader sees this transaction's uncommitted stamps");
		woken[f.current]!.pop();
	});
	assert.equal(await cap(f.current), null);
	await f.background(f.current, "thirtieth");
	await f.given(f.current, "thirtieth", "29 wakes still allow one placement");
	assert.equal(await cap(f.current), now - 100 + hour);
	const { conversation: fresh } = await f.fresh.handlers!["teams.startFresh"]!({ teamId: team }, undefined as never) as { conversation: number };
	assert.equal(await cap(fresh), now - 100 + hour, "Start fresh inherits the cap");
	await f.refresh();
	await f.background(fresh, "capped");
	await eventually(f.doc, (doc) => doc.held[fresh]?.why === "cap", "30 wakes hold placement in the new conversation");
	assert.equal(await f.entry(fresh, "capped"), undefined);
	f.setClock(now - 100 + hour);
	assert.equal(await cap(fresh), null);
	await arrivedIn(fresh);
	await f.given(fresh, "capped", "placement agrees when the oldest wake leaves the window");
}, "transactional cap agrees with placement and follows Start fresh");

await fixture(async (store) => {
	const f = await placement(store);
	await store.commit(async (tx) => {
		await arriveIn(tx, f.current, { ...item("automatic", "wakeup"), person: true } as ReturnType<typeof item>);
		await arriveIn(tx, f.current, item("old-answer", "answer"));
	});
	const person = await f.answer(f.current);
	await f.given(f.current, person, "a question's trusted answer passes a crossed limit");
	await f.held(f.current, "limit", ["automatic", "old-answer"], "a mixed wake leaves unmarked items, even older answers, behind");
	const rule = await f.answer(f.current, true);
	await f.given(f.current, rule, "a rule's trusted answer passes a crossed limit");
	assert.equal((await f.doc()).woken[f.current]?.length, 2, "both person batches were placed only once");
	f.moveClock();
	f.waking.usageChanged!();
	const wake = await f.given(f.current, "automatic", "automatic items retry when the limit lifts");
	assert.deepEqual((wake.data as { items: { ref: string }[] }).items.map((i) => i.ref), ["automatic", "old-answer"]);
	assert.deepEqual(await f.queue(f.current), []);
	assert.equal((await f.doc()).woken[f.current]?.length, 1, "only one automatic batch was placed after the clock advanced");
}, "mixed");

await fixture(async (store) => {
	const f = await placement(store);
	f.moveClock();
	// Follow the report's existing end admission, then pause in between enqueue and placement.
	const message = await store.commit(async (tx) => {
		(await tx.doc(Wakes)).watching.sub = { key: "sub", conversationId: f.current, kind: "subchat", ref: String(f.other), label: "sub-chat", startedAt: Date.now(), submissionId: 42, wake: "each" };
		(await tx.doc(Library)).conversations[f.other]!.parent = f.current;
		const report = { submissionId: 42, conversationId: f.other, title: "Report", agentId: lead };
		await stageReportRun(tx, projectId, report, team);
		assert.deepEqual((await settle(tx, 42, { by: "end", outcome: "answered" })).wake, [42]);
		(await tx.doc(Wakes)).arrived[f.current] = [reportArrival(report, { failed: false, text: "Sub-chat answer" }, Date.now())];
		return queueTeamIn(tx, f.root, f.current, "Team message");
	});
	await store.commit((tx) => teamIn(tx, f, { paused: { at: 2, by: "person" } }));
	const person = await f.answer(f.current);
	f.tick();
	const earlierMessage = await store.commit((tx) => queueTeamIn(tx, f.root, f.earlier, "Earlier message"));
	await arrivedIn(f.earlier);
	await f.held(f.earlier, "paused", [earlierMessage], "pause holds an earlier conversation's arrival too");
	await f.held(f.current, "paused", ["report:42", message, person], "pause holds every item even with person provenance");
	await store.commit((tx) => teamIn(tx, f));
	const wake = await f.given(f.current, "report:42", "Resume gives the paused batch");
	assert.equal((wake.data as { items: unknown[] }).items.length, 4, "Resume places one wake from both origins, including the tracked report");
	await store.commit(async (tx) => { (await tx.doc(Agents)).agents[lead]!.removedAt = 3; });
	const later = await f.answer(f.current);
	await f.held(f.current, "standing", [later], "person provenance does not bypass lost standing");
	await store.commit(async (tx) => { delete (await tx.doc(Agents)).agents[lead]!.removedAt; });
	await f.given(f.current, later, "standing back releases the answer");
	const previewMessage = await store.commit(async (tx) => {
		// A restored database can contain a retained lead while the preview is off.
		(await tx.doc(Teams)).preview!.on = false;
		return queueTeamIn(tx, f.root, f.current, "Preview message");
	});
	await arrivedIn(f.current);
	await f.held(f.current, "preview", [previewMessage], "preview-off fences a retained lead");
	await store.preview();
	await f.given(f.current, previewMessage, "restoring the preview releases the held item");
}, "pause");

await fixture(async (store) => {
	const f = await placement(store);
	f.moveClock();
	await store.commit(async (tx) => {
		assert.equal(await sentBackIn(tx, f.earlier, { key: "sent", by: "Orchestrator", number: 12, reason: "Try again" }), true);
		(await tx.doc(Library)).conversations[f.earlier]!.archivedAt = 2;
		(await tx.doc(Teams)).projects[projectId]!.members[lead] = "missing";
	});
	const before = await f.doc();
	await arrivedIn(f.earlier);
	await eventually(async () => f.logs, (lines) => lines.some((line) => line.includes(STANDING_UNREADABLE)), "unreadable standing throws instead of falling through to legacy");
	assert.deepEqual(await f.doc(), before, "the throwing commit neither drops nor delivers anything");
	await store.commit((tx) => teamIn(tx, f));
	wakeUp(f.earlier);
	const given = await f.given(f.current, "sent", "Send back reaches the current conversation, not the earlier one");
	assert.match(JSON.stringify(given.model), /Orchestrator sent back pull request #12: Try again/);
	assert.equal(await f.entry(f.earlier, "sent"), undefined);
	assert.deepEqual(await f.queue(f.earlier), []);
}, "earlier");

await fixture(async (store) => {
	const f = await placement(store, false);
	f.busy(true);
	const person = await f.answer(f.root);
	const queued = await f.doc();
	const at = queued.seen[person];
	assert.equal(JSON.stringify(queued), JSON.stringify({ watching: {}, arrived: { [f.root]: [{ key: person, kind: "answer", ref: person.slice(7), label: "the question “Continue?”", ended: "was answered", text: "The person answered your question “Continue?”: Proceed.", at: queued.arrived[f.root]![0]!.at }] }, woken: {}, held: {}, seen: { [person]: at } }), "legacy wake document bytes");
	const commits = mock.method(store.read(), "commit");
	f.busy(false);
	wakeUp(f.root);
	await eventually(async () => f.logs, (lines) => lines.some((line) => line.startsWith("woke conversation")), "legacy wake succeeds");
	assert.equal(commits.mock.callCount(), 1, "legacy placement takes one commit, as on main");
	const given = await f.given(f.root, person, "legacy answer wakes the orchestrator as before");
	assert.deepEqual(given.model?.[0]?.content, "[pi² woke you: this ended while you were not answering.]\n\nThe person answered your question “Continue?”: Proceed.");
}, "legacy");

await fixture(async (store) => {
	const f = await placement(store, false);
	const conversation = store.read().conversation.bind(store.read());
	let added = false;
	mock.method(store.read(), "conversation", async (id: ConversationId, ctx: Context) => {
		if (id === chat(f.root) && !added) {
			added = true;
			await store.commit((tx) => teamIn(tx, f));
			await store.preview();
		}
		return conversation(id, ctx);
	});
	await f.background(f.root, "gate-race");
	await f.held(f.root, "limit", ["gate-race"], "the legacy commit diverts when a teams entry appears after the gate");
	assert.equal(await f.entry(f.root, "gate-race"), undefined);
	assert.equal((await f.doc()).woken[f.root], undefined);
}, "gate-race");

await fixture(async (store) => {
	const f = await placement(store);
	await store.commit(async (tx) => { delete (await tx.doc(Library)).conversations[f.other]!.projectId; });
	await f.refresh();
	const harness = store.read(), commit = harness.commit.bind(harness);
	let reads = 0;
	mock.method(harness, "commit", (fn: (tx: Tx) => unknown, ctx: Context) => commit(async (tx) => {
		const doc = tx.doc.bind(tx);
		const reader = mock.method(tx, "doc", (...args: unknown[]) => {
			if (args[0] === Teams) { reads++; throw new Error("unexpected teams read"); }
			return Reflect.apply(doc, tx, args);
		});
		try { return await fn(tx); } finally { reader.mock.restore(); }
	}, ctx));
	await f.background(f.other, "no-project");
	await f.given(f.other, "no-project", "a conversation with no project wakes without a teams read");
	assert.equal(reads, 0);
}, "no-project");

await fixture(async (store) => {
	const f = await placement(store);
	await store.commit((tx) => teamIn(tx, f, { paused: { at: 2, by: "person" } }));
	await f.background(f.current, "held");
	const [paused] = await f.held(f.current, "paused", ["held"], "paused queue");
	f.tick();
	await store.commit((tx) => teamIn(tx, f));
	const limited = await f.held(f.current, "limit", ["held"], "Resume changes the hold to limit");
	assert.equal(limited.length, 1);
	assert.ok(limited[0]!.placementHold!.since > paused!.placementHold!.since, "changing hold kind resets since");
	await store.commit(async (tx) => { delete (await tx.doc(Library)).conversations[f.current]; });
	await f.refresh();
	f.waking.putAwayChanged!();
	await f.held(f.current, "standing", ["held"], "cleanup keeps a held item whose holder disappeared");
	assert.equal(await f.entry(f.current, "held"), undefined);
}, "missing-holder");

await fixture(async (store) => {
	const f = await placement(store);
	const { commit, read } = store;
	await commit(async (tx) => {
		const { conversations } = await tx.doc(Library);
		const doc = await tx.doc(Wakes);
		for (const [submissionId, parent] of [[11, f.current], [12, f.earlier], [13, f.root], [14, f.current]] as const) {
			const worker = await tx.createConversation({ ownership: { kind: "ownerless" } });
			const run = { submissionId, conversationId: Number(worker.id), agentId: lead, title: `Report ${submissionId}` };
			conversations[run.conversationId] = { ...conversations[parent]!, parent };
			await stageReportRun(tx, projectId, run, parent === f.root ? undefined : team);
			const report = (await tx.doc(Reports)).projects[projectId]!.at(-1)!;
			const prepared = reportArrival(report, { failed: false, text: run.title }, Date.now());
			if (submissionId !== 12) {
				report.ended = { at: prepared.at, outcome: "answered" };
				if (submissionId !== 14) report.pending = prepared;
			}
			if (submissionId === 14) doc.arrived[parent] = [prepared, { ...item("other-work", "background"), at: prepared.at }];
			else {
				const key = `delegate:${submissionId}`;
				doc.watching[key] = { key, conversationId: parent, kind: "subchat", ref: String(run.conversationId), label: run.title, startedAt: 1, submissionId };
			}
		}
	});
	const state = async () => ({ reports: (await read().snapshot(Reports, context))!.projects[projectId]!, wakes: await f.doc() });
	const before = await state();
	const putAway = (id: number, operation: "archive" | "delete") => commit(async (tx) => {
		const meta = (await tx.doc(Library)).conversations[id]!;
		await cancelDestinationReportsIn(tx, id, meta);
		if (operation === "archive") meta.archivedAt = Date.now();
		else meta.deleted = true;
	});
	await putAway(f.earlier, "archive");
	assert.deepEqual(await state(), before, "archiving an earlier holder does not cancel its current destination's reports");
	await commit(async (tx) => { (await tx.doc(Teams)).projects[projectId]!.teams[team]!.above = "missing"; });
	await putAway(f.current, "archive");
	assert.deepEqual(await state(), before, "an unreadable route does not authorize report cancellation");
	await commit((tx) => teamIn(tx, f, { paused: { at: Date.now(), by: "person" } }));
	await putAway(f.current, "delete");
	const after = await state();
	assert.deepEqual(after.reports, before.reports.map((row) => {
		if (row.team !== team) return row;
		const { pending: _, ...kept } = row;
		return kept;
	}));
	assert.deepEqual(after.wakes.watching, { "delegate:13": before.wakes.watching["delegate:13"] });
	assert.deepEqual(after.wakes.seen, { "delegate:11": Date.now(), "delegate:12": Date.now() });
	assert.deepEqual(after.wakes.arrived[f.current], before.wakes.arrived[f.current]!.slice(1));
}, "definite current destination cancellation");

await fixture(async (store) => {
	const f = await placement(store);
	const timeout = globalThis.setTimeout;
	mock.method(globalThis, "setTimeout", (fn: () => void, ms?: number) => timeout(fn, ms === 60_000 ? 20 : ms));
	let failing = true;
	wireProjectSpend(async () => { if (failing) throw new Error("spend read failed"); return 0; });
	await f.background(f.current, "clock-retry");
	await eventually(async () => f.logs, (lines) => lines.some((line) => line.includes("spend read failed")), "failed admission throws");
	assert.equal((await f.queue(f.current))[0]?.placementHold, undefined);
	assert.equal(await f.entry(f.current, "clock-retry"), undefined);
	failing = false;
	await f.given(f.current, "clock-retry", "the clock alone retries a throwing admission");
}, "clock-only");

await fixture(async (store) => {
	const f = await placement(store);
	wireProjectSpend(async () => { throw new Error("moved reading failed"); });
	const unmarked = await store.commit((tx) => queueTeamIn(tx, f.root, f.current, "Unmarked"));
	await store.commit(async (tx) => {
		const doc = await tx.doc(Wakes);
		doc.arrived[f.earlier] = doc.arrived[f.current]!;
		delete doc.arrived[f.current];
		await teamIn(tx, f, { conversation: f.earlier, earlier: [f.current] });
	});
	await reloadWakes({ from: f.current, to: f.earlier });
	await eventually(async () => f.logs, (lines) => lines.includes(`could not wake conversation ${f.earlier} moved reading failed`), "Start fresh's reload checks the unmarked item at its new holder");
	assert.equal((await f.queue(f.earlier))[0]?.key, unmarked);
}, "moved-unmarked");

await fixture(async (store) => {
	const f = await placement(store, true, Date.now(), () => true);
	let unavailable = true, failedReads = 0;
	wireProjectSpend(async () => {
		if (unavailable) { failedReads++; throw new Error("earlier spend reading failed"); }
		return 0;
	});
	const key = await store.commit(async (tx) => {
		const key = await queueTeamIn(tx, f.root, f.earlier, "Earlier automatic message");
		await arriveIn(tx, f.current, item("person-answer", "answer"), { person: true });
		return key;
	});
	const pending = await f.queue(f.earlier);
	await arrivedIn(f.current);
	const person = await f.given(f.current, "person-answer", "a sibling's failed admission must not block the person's answer");
	assert.ok(failedReads > 0, "placement tried the earlier sibling's spend reading");
	assert.deepEqual(person.data, { items: [{ kind: "answer", ref: "person-answer", label: "person-answer", ended: "arrived" }] });
	assert.deepEqual(await f.queue(f.current), []);
	assert.deepEqual(await f.queue(f.earlier), pending, "the failed sibling is neither taken nor rewritten");
	assert.equal((await f.doc()).woken[f.current]?.length, 1);

	unavailable = false;
	await arrivedIn(f.earlier);
	const automatic = await f.given(f.current, key, "the earlier item is given after its reading recovers");
	assert.match(JSON.stringify(automatic.model), /Earlier automatic message/);
	assert.equal(await f.entry(f.earlier, key), undefined, "the earlier conversation isn't started");
	assert.deepEqual((await f.doc()).arrived, {});
	assert.equal((await f.doc()).woken[f.current]?.length, 2, "each item was given in exactly one wake");
}, "sibling admission read failure");

await fixture(async (store) => {
	const f = await placement(store);
	f.moveClock();
	const goodOrigin = await store.commit(async (tx) => {
		await putTeam(tx, otherTeamFixture(f));
		await queueTeamIn(tx, f.root, f.other, "Bad sibling", otherTeam);
		const key = await queueTeamIn(tx, f.root, f.current, "Good origin");
		(await tx.doc(Teams)).projects[projectId]!.members[otherLead] = "missing";
		return key;
	});
	const sibling = await f.queue(f.other);
	await arrivedIn(f.current);
	await f.given(f.current, goodOrigin, "unreadable sibling does not block a valid wake");
	assert.deepEqual(await f.queue(f.other), sibling);
}, "sibling");

await fixture(async (store) => {
	const f = await placement(store);
	await f.background(f.current, "ageing");
	await f.held(f.current, "limit", ["ageing"], "lead is held first");
	f.moveClock();
	const at = Date.now() - 8 * 86_400_000;
	await store.commit(async (tx) => {
		const doc = await tx.doc(Wakes);
		doc.seen.ageing = at;
		doc.held[f.current] = { why: "stopped", since: Date.now() };
	});
	f.waking.usageChanged!();
	await eventually(() => f.queue(f.current), (list) => list.length === 1 && list[0]!.placementHold === undefined, "Stop leaves a queued item without its old limit marker");
	await f.background(f.root, "prunes");
	await f.given(f.root, "prunes", "another teamed wake prunes seen");
	assert.equal((await f.doc()).seen.ageing, at, "pruning keeps an old unmarked queued key without renewing it");
	await store.commit((tx) => arriveIn(tx, f.current, item("ageing", "background")));
	assert.equal((await f.queue(f.current)).length, 1);
}, "seen");

await fixture(async (store) => {
	wireWatcherCheck(watcherCheckIn);
	wireFreshMoved(watcherFindsMovedIn);
	const start = Date.now(), f = await placement(store, true, start);
	const { commit, read } = store;
	wireUsage({ harness: read(), context, host: {} as never, settings: {}, providers: {} as never, log() {}, stopping: () => false });
	const kind = "found-placement-test", secret = "outside fixture text";
	let binding = "bound", output = [secret], spent = 0;
	let beforeResult: (() => Promise<void>) | undefined;
	wireProjectSpend(async () => spent);
	defineWakeKind(kind, {
		isCheck: false, carriesOutsideText: true, check: async () => {}, binding: async () => ({ digest: binding, handle: null }),
		run: async () => { await beforeResult?.(); return { found: output }; }, markFoundIn: (tx, target) => markOutsideText(tx, target.team, target.conversationId),
	});
	const runner = createWakeRunner({ commit, snapshot: (doc) => read().snapshot(doc, context) }, (line) => f.logs.push(line), finishRunIn);
	const make = () => commit(async (tx) => {
		const { wakeup } = await saveWakeupIn(tx, { ...scope, kind, title: "Check", words: "Allowed words", spec: {}, every: 1, tell: "fired", on: true });
		const row = (await tx.doc(Wakeups)).items[wakeup.id]!;
		row.tell = "found"; row.allowed!.shown = shownOf(row);
		return { ...scope, id: row.id, revision: row.revision };
	});
	const run = async (req: Awaited<ReturnType<typeof make>>) => {
		const reserved = await runner.reserve(req);
		assert(reserved.ok, JSON.stringify(reserved));
		assert((await runner.dispatch(reserved.ticket)).ok);
		return `wakeup:${req.id}:${reserved.ticket.runId}`;
	};
	const row = async (id: string) => (await read().snapshot(Wakeups, context))!.items[id]!;
	const conv = async (id: number) => (await read().conversation(chat(id), context))!;
	const entries = async (id: number) => (await (await conv(id)).entries({}, 100, undefined, context)).items;
	const finds = async (id: number) => (await entries(id)).filter((entry) => JSON.stringify(entry.model).includes(secret));
	const ordinary = async (id: number) => {
		const current = await conv(id);
		await current.submit({ type: "input", content: "Ordinary input" }, context);
		await current.abort(context);
	};
	const marks = async () => (await read().snapshot(Teams, context))!.projects[projectId]!.teams[team]!.outsideTextIn;
	f.busy(true);
	const first = await make(), due = (await row(first.id)).nextRunAt!;
	f.setClock(due);
	let entered!: () => void, release!: () => void;
	const invoked = new Promise<void>((yes) => { entered = yes; });
	const finishA = new Promise<void>((yes) => { release = yes; });
	beforeResult = () => { entered(); return finishA; };
	const a = await runner.reserve({ ...first, due });
	assert(a.ok);
	output = [secret + " from A"];
	const pendingA = runner.dispatch(a.ticket), key = `wakeup:${first.id}:${a.ticket.runId}`;
	await Promise.race([invoked, pendingA.then(() => assert.fail("scheduled run A did not start"))]);
	spent = 10; release(); await pendingA; beforeResult = undefined;
	const [notice] = await f.held(f.current, "limit", [key], "A finishes and is held when the limit is reached");
	assert.equal(notice!.text, "Allowed words");
	assert(await commit((tx) => watcherCheckIn(tx, f.current, notice!)), "the notice has a valid fence");
	assert.deepEqual(await marks(), [f.current], "the committed arrival and mark are both present");

	output = [secret + " from B"];
	const runNow = (confirmLimit?: string) => runWakeupNow({ ...runner, commit, holdLimitConfirmation, nextInputModelIn, overBudget: () => undefined },
		{ provePerson: () => true }, { id: first.id, ...(confirmLimit === undefined ? {} : { confirmLimit }) });
	let confirmation = "";
	await assert.rejects(runNow(), (error) => { confirmation = limitOf(error).id; return true; });
	assert.deepEqual(await runNow(confirmation), { ran: true, found: 1 });
	const b = (await f.queue(f.current)).find((item) => item.key !== key)!;
	assert(b.confirmed?.length && !notice!.confirmed?.length);
	await commit(async (tx) => {
		const { seen } = await tx.doc(Wakes), old = Date.now() - 8 * 86_400_000;
		seen[key] = seen[b.key] = seen.expired = old;
		seen.recent = Date.now();
	});
	await ordinary(f.current);
	const deliveredB = await finds(f.current);
	assert.equal(deliveredB.length, 1);
	assert.match(JSON.stringify(deliveredB), /from B/);
	assert.doesNotMatch(JSON.stringify(deliveredB), /from A/);
	assert.deepEqual((await row(first.id)).pending.map(({ text }) => text), [secret + " from A"]);
	assert.deepEqual((await f.queue(f.current)).map(({ key }) => key), [key], "B's confirmation does not consume A's held notice");
	const seen = (await f.doc()).seen;
	assert.deepEqual(Object.keys(seen).sort(), [key, "recent"].sort(), "the ordinary drain expires old keys but protects a live arrival");
	await commit((tx) => arriveIn(tx, f.current, notice!));
	assert.equal((await f.queue(f.current)).length, 1, "an old live key still deduplicates");

	await store.restart(); let restarted = await f.boot();
	assert.deepEqual(await marks(), [f.current]);
	const pause = (on: boolean) => commit(async (tx) => {
		const lead = (await tx.doc(Teams)).projects[projectId]!.teams[team]!;
		if (on) lead.paused = { at: Date.now(), by: "person" };
		else delete lead.paused;
	});
	await pause(true);
	await f.held(f.current, "paused", [key], "pause holds the reopened find queue");
	await commit((tx) => placeWatcherFindsIn(tx, f.current, Date.now()));
	assert.equal((await row(first.id)).pending[0]?.text, secret + " from A");
	spent = 0; f.busy(false); await pause(false);
	assert.deepEqual(await marks(), [f.current]);
	await arrivedIn(f.current); await f.given(f.current, key, "the real wake places A after Resume");
	assert.equal((await finds(f.current)).length, 2);
	assert.deepEqual((await row(first.id)).pending, []);
	assert.equal(await commit(async (tx) => wokenThisHour(first.id, (await wakePlacementsIn(tx, f.current))!, Date.now())), 1);
	assert(!JSON.stringify([...f.logs, ...f.events, ...(await entries(f.current)).map((entry) => entry.data)]).includes(secret));
	await store.restart(); restarted = await f.boot();
	assert.deepEqual(await marks(), [f.current]);
	await ordinary(f.current);
	assert.equal((await finds(f.current)).length, 2, "reopening after delivery cannot replay the text");
	assert.deepEqual(await f.queue(f.current), []);

	f.busy(true);
	const stale = await make(), staleKey = await run(stale);
	await commit(async (tx) => { (await tx.doc(Wakeups)).items[stale.id]!.allowed!.revision++; });
	await ordinary(f.current);
	assert.equal((await finds(f.current)).length, 2, "the actual input fence rejects stale approval at the same destination");
	f.busy(false); await arrivedIn(f.current);
	await eventually(() => f.queue(f.current), (queue) => queue.length === 0, "the stale notice is dropped");
	assert.equal(await f.entry(f.current, staleKey), undefined, "the wake attempt cannot place a stale notice at the same destination");
	const fresh = async () => {
		const result = await restarted.fresh.handlers!["teams.startFresh"]!({ teamId: team }, undefined as never) as { conversation: number };
		await f.refresh();
		return result.conversation;
	};
	f.busy(false);
	const next = await fresh();
	assert.deepEqual(await marks(), [f.current], "a moved notice with stale approval does not mark Start Fresh");
	await ordinary(next);
	assert.deepEqual(await finds(next), []);

	f.busy(true);
	const good = await make(); output = [secret + " A" + "a".repeat(3900), secret + " B" + "b".repeat(3900)];
	await run(good);
	await commit(async (tx) => {
		const wake = (await tx.doc(Wakeups)).items[good.id]!;
		wake.on = false; wake.nextRunAt = null; wake.generation++; // The same approval survives the find cap.
	});
	f.busy(false); spent = 10; // Hold automatic wakes while Start Fresh moves them.
	const last = await fresh();
	assert.deepEqual(await marks(), [f.current, next, last], "Start Fresh marks a moved valid queue in its own commit");
	await ordinary(last);
	assert.equal((await row(good.id)).pending.length, 2, "ordinary input cannot pass the find's limit");
	f.busy(true); spent = 0; binding = "drift";
	await ordinary(last);
	assert.deepEqual(await finds(last), [], "a changed live binding cannot give pending text");
	binding = "bound";
	await ordinary(last);
	assert.equal((await row(good.id)).pending.length, 1);
	assert.match(JSON.stringify(await finds(last)), /and 1 more find, given at your next wake/);
	assert.deepEqual(await f.queue(last), [], "there is no wake just for leftovers");
	await ordinary(last); await ordinary(last);
	assert.deepEqual((await row(good.id)).pending, []);
	assert.equal((await finds(last)).length, 2, "one bounded prefix per ordinary placement, with no replay");
}, "outside finds at actual input placement", { placeInput: (tx, id, now) => placeWatcherFindsIn(tx, Number(id), now) });

// A worker's answers in one batch, at once (#1621): one an older run asked, one whose card kept no asking run (put
// before #1621), and one the run going now asked. Only the last steers that run; the other two go to the worker's
// parent once, in the commit that sees the run, and are never held behind the run, its budget or its hourly cap. The
// run is staged in the worker's committed `pi.live` record, as the other tests here stage a compaction: its first input
// is all `steer` and the run-bound steer read, and nothing drives it, so it stays going until this test ends it.
for (const why of [undefined, "cap", "budget"] as const) await fixture(async (store) => {
	const { commit, read } = store;
	const f = await placement(store);
	f.moveClock(); // Past the project's spend limit: only the worker's rules decide.
	const start = Date.now();
	const worker = f.other, parent = f.root, run = 9001, older = 9000;
	const conv = (await read().conversation(chat(worker), context))!;
	const answer = (name: string, asked: number | undefined) => ({ key: `answer:${name}`, kind: "answer" as const, ref: name, label: `the ${name} question`,
		ended: "was answered", text: `Your ${name} answer.`, relay: { label: `${name} for the parent`, text: `The ${name} answer, for the parent.`,
			news: { projectId, text: `${name} news` }, ...(asked === undefined ? {} : { submissionId: asked }) } });
	const inbox = async () => (await read().snapshot(InboxDoc, conv.id, context))?.items ?? [];
	const keys = (list: { key: string }[] | undefined) => (list ?? []).map((each) => each.key);
	const news = async () => ((await read().snapshot(Projects, context))!.news[projectId] ?? []).filter((each) => each.kind === "need").map((each) => each.text);
	const handed = () => f.logs.filter((line) => line === `sub-chat ${worker} was not given the person's answer; it goes to conversation ${parent}`).length;
	const steeredLines = () => f.logs.filter((line) => line.startsWith(`gave sub-chat ${worker} while it worked`));
	await commit(async (tx) => {
		(await tx.doc(Library)).conversations[worker]!.parent = parent;
		(await tx.doc(LiveDoc, conv.id)).run = { taskId: "test-run" as never, inputs: [run as never], turns: 0 };
		if (why === "cap") (await tx.doc(Wakes)).woken[worker] = Array.from({ length: WAKES_PER_HOUR }, () => start);
		// Interleaved, so that what goes where is chosen by asking run, not by place in the queue.
		await arriveIn(tx, worker, answer("old", older), { person: true });
		await arriveIn(tx, worker, answer("matching", run), { person: true });
		await arriveIn(tx, worker, answer("legacy", undefined), { person: true });
	});
	await f.refresh();
	f.busy(true); // Every conversation is busy: the worker runs, and the parent keeps what it is handed, to be read here.
	if (why === "budget") f.budget(1);
	await arrivedIn(worker);
	const parentGot = ["answer:old", "answer:legacy"];
	if (why === undefined) await eventually(f.doc, (doc) => Object.keys(doc.steered ?? {}).length === 1, "the matching answer steers the run");
	else {
		const doc = await eventually(f.doc, (doc) => doc.held[worker]?.why === why, `the worker is held for its ${why}`);
		assert.deepEqual(keys(doc.arrived[worker]), ["answer:matching"], "only the run's own answer waits behind the hold");
		assert.deepEqual(keys(doc.arrived[parent]), parentGot, "stale answers do not wait behind the worker's hold");
		assert.deepEqual(doc.steered ?? {}, {}, "nothing steered while held");
		assert.equal(doc.woken[worker]?.length, why === "cap" ? WAKES_PER_HOUR : undefined, "the worker's count is unchanged while held");
		assert.deepEqual(await inbox(), [], "the held run is given nothing");
		assert.equal(handed(), 1);
		assert.deepEqual(steeredLines(), []);
		if (why === "budget") { f.budget(undefined); f.waking.usageChanged!(); }
		else { f.setClock(start + WAKE_HOUR_MS); wakeUp(worker); }
		await eventually(f.doc, (doc) => Object.keys(doc.steered ?? {}).length === 1, `the matching answer steers the run once the ${why} lifts`);
	}
	const doc = await f.doc();
	const [steerId, steered] = Object.entries(doc.steered!)[0]!;
	assert.equal(steered.conversationId, worker);
	assert.deepEqual(keys(steered.items), ["answer:matching"], "only the matching answer is steered");
	assert.equal(doc.arrived[worker], undefined);
	assert.equal(doc.held[worker], undefined);
	assert.deepEqual(doc.woken[worker], [steered.at], "the steer counts once for the worker");
	const queued = await inbox();
	assert.equal(queued.length, 1);
	const [first] = queued as unknown as { id: number; mode: string; boundRun?: number; content: unknown }[];
	assert.deepEqual({ id: first!.id, mode: first!.mode, boundRun: first!.boundRun, content: first!.content },
		{ id: Number(steerId), mode: "steer", boundRun: run, content: "Your matching answer." }, "bound to the run that asked, carrying its answer alone");
	const moved = doc.arrived[parent] ?? [];
	assert.deepEqual(moved.map(({ key, label, text }) => ({ key, label, text })), [
		{ key: "answer:old", label: "old for the parent", text: "The old answer, for the parent." },
		{ key: "answer:legacy", label: "legacy for the parent", text: "The legacy answer, for the parent." },
	], "the old and the unproved answers reach the parent once, in its words");
	assert.ok(moved.every((each) => !("relay" in each)), "the private relay is stripped");
	assert.equal(doc.woken[parent], undefined, "the parent is not counted until its wake is placed");
	assert.deepEqual(await news(), ["matching news"], "news only for the answer given to the worker");
	assert.equal(handed(), 1, "handed on in one commit");
	assert.deepEqual(steeredLines(), [`gave sub-chat ${worker} while it worked: the matching question`]);
	// Looking again changes nothing: each answer went once.
	await arrivedIn(worker);
	assert.deepEqual(await f.doc(), doc);
	// The run ends without taking the steer in, as the run-bound steer settles then: the answer goes to the parent too,
	// and the worker's count for it is taken back, so it counts once, where its wake is placed.
	await commit(async (tx) => {
		delete (await tx.doc(LiveDoc, conv.id)).run;
		(await tx.doc(InboxDoc, conv.id)).items = [];
		tx.settleSubmission(Number(steerId) as never, { status: "unanswered", reason: "run_ended" } as never);
	});
	const after = await eventually(f.doc, (each) => each.steered?.[steerId] === undefined, "the lost steer is let go");
	assert.deepEqual(keys(after.arrived[parent]), [...parentGot, "answer:matching"], "the lost answer follows the others to the parent, once");
	assert.equal(after.woken[worker], undefined, "its count is taken back");
	assert.equal(handed(), 2);
	f.busy(false);
	wakeUp(parent);
	const wake = await f.given(parent, "answer:old", "the parent is woken with all three");
	assert.deepEqual((wake.data as { items: { label: string }[] }).items.map((each) => each.label), ["old for the parent", "legacy for the parent", "matching for the parent"]);
	assert.equal((await f.doc()).woken[parent]?.length, 1, "one wake for the parent");
	assert.deepEqual((await f.doc()).arrived, {});
}, `worker answers in one batch${why === undefined ? "" : `, held for its ${why}`}`);

const workerAnswer = (name: string, asked: number | undefined) => ({ key: `answer:${name}`, kind: "answer" as const, ref: name, label: `the ${name} question`,
	ended: "was answered", text: `Your ${name} answer.`, relay: { label: `${name} for the parent`, text: `The ${name} answer, for the parent.`,
		news: { projectId, text: `${name} news` }, ...(asked === undefined ? {} : { submissionId: asked }) } });

// The same batch, with every flag the worker's run is read from stale (#1621): the engine reads every conversation idle,
// and the worker's latest report is an earlier run's, ended, as when the person's own message started the run going
// now, which has none. The committed run decides, not those: the answer it asked steers it, and only the other two go
// to the parent. Before this, the flags sent all three to the parent without looking at the run.
await fixture(async (store) => {
	const { commit, read } = store;
	const f = await placement(store);
	f.moveClock();
	const worker = f.other, parent = f.root, run = 9001, older = 9000;
	const conv = (await read().conversation(chat(worker), context))!;
	const keys = (list: { key: string }[] | undefined) => (list ?? []).map((each) => each.key);
	await commit(async (tx) => {
		(await tx.doc(Library)).conversations[worker]!.parent = parent;
		await stageReportRun(tx, projectId, { submissionId: older, conversationId: worker, agentId: lead, title: "Earlier" });
		const report = (await tx.doc(StoredReports)).projects[projectId]!.find((each) => each.submissionId === older)!;
		report.ended = { at: Date.now(), outcome: "answered" };
		(await tx.doc(LiveDoc, conv.id)).run = { taskId: "test-run" as never, inputs: [run as never], turns: 0 };
		await arriveIn(tx, worker, workerAnswer("old", older), { person: true });
		await arriveIn(tx, worker, workerAnswer("matching", run), { person: true });
		await arriveIn(tx, worker, workerAnswer("legacy", undefined), { person: true });
	});
	// The reports as the engine reads them; never ready, so it follows no run of its own here.
	await reportsFeature({ ...f.host, ready: new Promise(() => {}) } as Host, f.engine).start!();
	assert.equal(latestReport(worker)?.ended?.outcome, "answered", "the worker's latest report is an earlier run's, ended");
	await f.refresh();
	f.busy(false);
	await arrivedIn(worker);
	const doc = await eventually(f.doc, (each) => Object.keys(each.steered ?? {}).length === 1, "the run's own answer steers it, stale flags or not");
	const [steerId, steered] = Object.entries(doc.steered!)[0]!;
	assert.deepEqual(keys(steered.items), ["answer:matching"], "only the run's own answer is steered");
	assert.equal(doc.arrived[worker], undefined);
	assert.deepEqual(doc.woken[worker], [steered.at], "the steer counts once for the worker");
	const queued = (await read().snapshot(InboxDoc, conv.id, context))?.items as unknown as { id: number; mode: string; boundRun?: number; content: unknown }[];
	assert.deepEqual(queued.map(({ id, mode, boundRun, content }) => ({ id, mode, boundRun, content })),
		[{ id: Number(steerId), mode: "steer", boundRun: run, content: "Your matching answer." }], "bound to the run that asked");
	// The parent, idle too, is woken once with the other two, in its words.
	const wake = await f.given(parent, "answer:old", "the parent is woken with the old and the unproved answers");
	assert.deepEqual((wake.data as { items: { label: string }[] }).items.map((each) => each.label), ["old for the parent", "legacy for the parent"]);
	// The log says only that the worker was not given them: its run is still going (#1621).
	assert.equal(f.logs.filter((line) => line === `sub-chat ${worker} was not given the person's answer; it goes to conversation ${parent}`).length, 1);
	assert.deepEqual(f.logs.filter((line) => line.startsWith(`gave sub-chat ${worker} while it worked`)), [`gave sub-chat ${worker} while it worked: the matching question`]);
	const after = await f.doc();
	await arrivedIn(worker);
	assert.deepEqual(await f.doc(), after, "looking again changes nothing");
}, "worker answers in one batch, with stale flags");

// A steer refused as the run ended between looking and steering (#1621): what it tried to give goes to the parent, and
// an answer that arrived meanwhile for the run going then (a sibling) is not sent with it, but steers that run. The
// refusal is staged by the worker's handle, and the sibling arrives just before the commit that sends the rest away.
await fixture(async (store) => {
	const { commit, read } = store;
	const f = await placement(store);
	f.moveClock();
	const worker = f.other, parent = f.root, run = 9001;
	const harness = read();
	const conv = (await harness.conversation(chat(worker), context))!;
	const keys = (list: { key: string }[] | undefined) => (list ?? []).map((each) => each.key);
	await commit(async (tx) => {
		(await tx.doc(Library)).conversations[worker]!.parent = parent;
		(await tx.doc(LiveDoc, conv.id)).run = { taskId: "test-run" as never, inputs: [run as never], turns: 0 };
		await arriveIn(tx, worker, workerAnswer("first", run), { person: true });
	});
	await f.refresh();
	f.busy(true); // The parent keeps what it is handed, to be read here.
	const commitOf = harness.commit.bind(harness), conversationOf = harness.conversation.bind(harness);
	let refuse = true, sibling = false;
	mock.method(harness, "commit", async (...args: Parameters<typeof commitOf>) => {
		if (sibling) {
			sibling = false;
			await commitOf(async (tx) => arriveIn(tx, worker, workerAnswer("sibling", run), { person: true }), context);
		}
		return commitOf(...args);
	});
	mock.method(harness, "conversation", async (...args: Parameters<typeof conversationOf>) => {
		const got = await conversationOf(...args);
		if (got === undefined || Number(args[0]) !== worker) return got;
		return { id: got.id, submit: async (tx: Tx, draft: never) => {
			if (!refuse) return got.submit(tx, draft);
			refuse = false;
			sibling = true;
			throw new ConversationIdle(got.id);
		} };
	});
	await arrivedIn(worker);
	const doc = await eventually(f.doc, (each) => Object.keys(each.steered ?? {}).length === 1 && each.arrived[parent] !== undefined, "the sibling steers the run");
	assert.equal(refuse, false, "the first steer was refused");
	const steered = Object.values(doc.steered!)[0]!;
	assert.deepEqual(keys(steered.items), ["answer:sibling"], "the sibling steers the run going, alone");
	assert.deepEqual(doc.arrived[parent]!.map(({ key, label }) => ({ key, label })), [{ key: "answer:first", label: "first for the parent" }], "what the steer was refused for goes to the parent once");
	assert.equal(doc.arrived[worker], undefined, "nothing is left for the worker");
	assert.deepEqual(doc.woken[worker], [steered.at], "only the steer given counts for the worker");
	assert.deepEqual(f.logs.filter((line) => line.startsWith(`gave sub-chat ${worker} while it worked`)), [`gave sub-chat ${worker} while it worked: the sibling question`]);
}, "a refused worker steer keeps a later sibling");

// A lead's answer for the person to a sub-chat's question (15.10), as needs.ts's `leadAnswerArrivalIn` will make it once
// a producer is wired (none is yet): no `person` or `confirmed` mark, no news, and the run that asked in its private relay.
const leadAnswer = (name: string, asked: number) => ({ key: `answer:${name}`, kind: "answer" as const, ref: name, label: `Answer to ${name}`,
	ended: "was answered", text: `Answered by Web, your lead, not by the person. Your ${name} answer.`,
	relay: { label: `${name} for the parent`, text: `Web's ${name} answer, for the parent.`, submissionId: asked } });

// Mixed with the person's answers in one queue (#1383, P5f2a): the lead's answer the run going asked steers that run on
// #1621's bound path, alongside the person's, as an automatic input where gates apply, with news for the person's alone
// and no new start. What an older run asked goes to the parent at once, the person's passing the project's limit there
// and the lead's held by it. The steer lost as the run ends goes to the parent once, as does what the run asked after it
// ended, with no run or a later one going: never to that later run. The log never calls the lead's answer the person's.
for (const gated of [false, true]) await fixture(async (store) => {
	const { commit, read } = store;
	const f = await placement(store, true, Date.now(), () => gated); // Past the project's spend limit until moveClock.
	const worker = f.other, parent = f.root, run = 9001, older = 9000, later = 9002;
	const conv = (await read().conversation(chat(worker), context))!;
	const keys = (list: { key: string }[] | undefined) => (list ?? []).map((each) => each.key);
	const inbox = async () => ((await read().snapshot(InboxDoc, conv.id, context))?.items ?? []) as unknown as { id: number; mode: string; boundRun?: number; content: unknown; entry?: { data?: { automatic?: true } } }[];
	const news = async () => ((await read().snapshot(Projects, context))!.news[projectId] ?? []).filter((each) => each.kind === "need").map((each) => each.text);
	const inputs = async () => (await read().snapshot(LiveDoc, conv.id, context))?.run?.inputs;
	const logged = (whose: string) => f.logs.filter((line) => line === `sub-chat ${worker} was not given ${whose}; it goes to conversation ${parent}`).length;
	const unmarked = (each: { person?: true; confirmed?: unknown; relay?: unknown } | undefined) =>
		assert.ok(each !== undefined && each.person === undefined && each.confirmed === undefined && each.relay === undefined, "a lead's answer is not marked the person's");
	await commit(async (tx) => {
		(await tx.doc(Library)).conversations[worker]!.parent = parent;
		(await tx.doc(LiveDoc, conv.id)).run = { taskId: "test-run" as never, inputs: [run as never], turns: 0 };
		await arriveIn(tx, worker, workerAnswer("person-old", older), { person: true });
		await arriveIn(tx, worker, leadAnswer("lead-same", run));
		await arriveIn(tx, worker, leadAnswer("lead-old", older));
		await arriveIn(tx, worker, workerAnswer("person-same", run), { person: true });
	});
	const arrived = (await f.doc()).arrived[worker]!;
	assert.equal(arrived.find((each) => each.key === "answer:lead-same")?.person, undefined, "arriveIn adds no mark the caller did not give");
	await f.refresh();
	f.busy(true); // The parent keeps what it is handed, to be read here.
	await arrivedIn(worker);
	const doc = await eventually(f.doc, (each) => Object.keys(each.steered ?? {}).length === 1 && each.arrived[parent] !== undefined, "the run's own answers steer it");
	const [steerId, steered] = Object.entries(doc.steered!)[0]!;
	assert.deepEqual(keys(steered.items), ["answer:lead-same", "answer:person-same"], "the run's answers, the lead's and the person's, steer it together");
	assert.equal(steered.items[0]!.person, undefined);
	assert.equal(steered.items[1]!.person, true);
	const [queued, ...more] = await inbox();
	assert.deepEqual(more, []);
	assert.deepEqual({ id: queued!.id, mode: queued!.mode, boundRun: queued!.boundRun, content: queued!.content, automatic: queued!.entry?.data?.automatic }, {
		id: Number(steerId), mode: "steer", boundRun: run, automatic: gated ? true : undefined,
		content: "Answered by Web, your lead, not by the person. Your lead-same answer.\n\n---\n\nYour person-same answer.",
	}, "bound to the run that asked, with no person's privilege for the lead's answer");
	assert.deepEqual(await inputs(), [run], "no new start");
	assert.deepEqual(await news(), ["person-same news"], "news only for the person's answer");
	assert.deepEqual(keys(doc.arrived[parent]), ["answer:person-old", "answer:lead-old"], "what an older run asked goes to the parent at once");
	assert.equal(doc.arrived[parent]![0]!.person, true);
	unmarked(doc.arrived[parent]![1]);
	assert.deepEqual([logged("an answer"), logged("the person's answer")], [1, 0], "a mixed relay is logged as answers alone");
	f.busy(false);
	wakeUp(parent);
	await f.given(parent, "answer:person-old", "the person's relayed answer passes the project's limit");
	await f.held(parent, "limit", ["answer:lead-old"], "the lead's relayed answer is held by it, as an automatic input");
	// The run ends without taking the steer in: both answers go to the parent once, and the worker's count is taken back.
	await commit(async (tx) => {
		delete (await tx.doc(LiveDoc, conv.id)).run;
		(await tx.doc(InboxDoc, conv.id)).items = [];
		tx.settleSubmission(Number(steerId) as never, { status: "unanswered", reason: "run_ended" } as never);
	});
	const lost = await eventually(f.doc, (each) => each.steered?.[steerId] === undefined, "the lost steer is let go");
	assert.equal(lost.woken[worker], undefined, "its count is taken back");
	assert.deepEqual([logged("an answer"), logged("the person's answer")], [2, 0]);
	await f.given(parent, "answer:person-same", "the person's lost answer passes the limit at the parent");
	await f.held(parent, "limit", ["answer:lead-old", "answer:lead-same"], "the lead's lost answer is held there, once");
	unmarked((await f.queue(parent)).find((each) => each.key === "answer:lead-same"));
	// What the ended run asked goes to the parent, with no run going and with a later one: never to that later run.
	for (const [name, going] of [["late", undefined], ["after", later]] as const) {
		await commit(async (tx) => {
			if (going !== undefined) (await tx.doc(LiveDoc, conv.id)).run = { taskId: "test-later" as never, inputs: [going as never], turns: 0 };
			await arriveIn(tx, worker, leadAnswer(name, run));
		});
		await arrivedIn(worker);
		await f.held(parent, "limit", ["answer:lead-old", "answer:lead-same", "answer:late", ...(name === "after" ? ["answer:after"] : [])], `${name}: relayed once, held as automatic`);
	}
	assert.deepEqual(await inbox(), [], "the later run is given nothing");
	assert.deepEqual(await inputs(), [later], "and nothing new starts");
	assert.equal((await f.doc()).arrived[worker], undefined);
	assert.deepEqual((await f.doc()).steered ?? {}, {});
	assert.deepEqual([logged("an answer"), logged("the person's answer")], [4, 0], "each lead-only relay is logged as an answer");
	assert.deepEqual(await news(), ["person-same news"], "no news for any lead's answer");
	f.moveClock();
	f.waking.usageChanged!();
	const wake = await f.given(parent, "answer:lead-old", "the lead's answers are placed once the limit lifts");
	const data = wake.data as { items: { label: string }[]; automatic?: true };
	assert.deepEqual(data.items.map((each) => each.label), ["lead-old for the parent", "lead-same for the parent", "late for the parent", "after for the parent"]);
	assert.equal(data.automatic, gated ? true : undefined, "placed as an automatic wake where gates apply");
	assert.deepEqual((await f.doc()).arrived, {});
}, `a lead's answer to a worker, mixed with the person's${gated ? ", gated" : ""}`);

// A sub-chat that lead conversation `parent` handed work to (#1383, P5f2c): its agent is a worker of its own, which
// leads no team, and nothing makes it a lead's conversation.
async function subChatIn(tx: Tx, parent: number): Promise<number> {
	const id = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id), agentId = "test-worker";
	(await tx.doc(Agents)).agents[agentId] ??= { id: agentId, name: "Forge", projectId, description: "", color: "blue", model: null, thinkingLevel: null, instructions: "", access: "ask", cwd: null, delegates: [], maxTurns: null, createdAt: 1 };
	(await tx.doc(Library)).conversations[id] = { title: "Forge's task", agentId, projectId, access: "ask", parent, createdAt: 1, updatedAt: 1 };
	return id;
}

// What a sub-chat of a lead is not given, and how a lead's answer for the person reads there: no person's mark, no news.
async function leadParent(store: Parameters<Parameters<typeof withWakeStore>[0]>[0], gated = false) {
	const f = await placement(store, true, Date.now(), () => gated); // Past the project's spend limit until moveClock.
	const worker = await store.commit((tx) => subChatIn(tx, f.current));
	await f.refresh();
	const keys = async (id: number) => (await f.queue(id)).map((each) => each.key);
	const inbox = async () => (await store.read().snapshot(InboxDoc, chat(worker), context))?.items ?? [];
	const inputs = async () => (await store.read().snapshot(LiveDoc, chat(worker), context))?.run?.inputs;
	const news = async () => ((await store.read().snapshot(Projects, context))!.news[projectId] ?? []).filter((each) => each.kind === "need");
	const logged = (to: number) => ["an answer", "the person's answer"].map((whose) => f.logs.filter((line) => line === `sub-chat ${worker} was not given ${whose}; it goes to conversation ${to}`).length);
	const unmarked = async (id: number, key: string, name: string) => {
		const each = (await f.queue(id)).find((one) => one.key === key);
		assert.ok(each !== undefined && each.person === undefined && each.confirmed === undefined && each.relay === undefined, "a lead's answer is not marked the person's");
		assert.deepEqual({ label: each.label, text: each.text }, { label: `${name} for the parent`, text: `Web's ${name} answer, for the parent.` }, "in the words for the parent");
	};
	const startFresh = async (feature = f.fresh) => {
		const { conversation } = await feature.handlers!["teams.startFresh"]!({ teamId: team }, undefined as never) as { conversation: number };
		await f.refresh();
		return conversation;
	};
	return { ...f, worker, keys, inbox, inputs, news, logged, unmarked, startFresh };
}

// A lead's answer relayed from the lead's sub-chat whose asking run has ended (#1383, P5f2c) goes to the lead's current
// conversation once, unmarked and with no news, and waits there as any automatic input: held by the project's limit,
// then by a pause, through which the person's Start fresh is refused, then by the limit again after Resume and a reopen
// of the store. Start fresh moves it to the new conversation, still held, leaving nothing at the old one, and an answer
// the ended run asked that arrives after Start fresh, while a later run of the sub-chat is going, goes to the new one
// too: never to that later run. Once the limit lifts, both are placed in one wake there, once.
for (const gated of [false, true]) await fixture(async (store) => {
	const { commit } = store;
	const f = await leadParent(store, gated);
	const { worker } = f, asked = 9000, later = 9002;
	await commit((tx) => arriveIn(tx, worker, leadAnswer("ended", asked)));
	await arrivedIn(worker);
	await f.held(f.current, "limit", ["answer:ended"], "the relayed lead's answer is held by the project's limit at the lead");
	await f.unmarked(f.current, "answer:ended", "ended");
	assert.deepEqual(await f.keys(worker), [], "nothing is left for the sub-chat");
	assert.deepEqual(f.logged(f.current), [1, 0], "logged as an answer, not the person's");
	await commit((tx) => teamIn(tx, f, { paused: { at: Date.now(), by: "person" } }));
	await arrivedIn(f.current);
	await f.held(f.current, "paused", ["answer:ended"], "a pause holds it too");
	await assert.rejects(f.startFresh(), { message: LEAD_PAUSED }, "the person's Start fresh of a paused lead is refused");
	assert.deepEqual(await f.keys(f.current), ["answer:ended"], "and moves nothing");
	await commit((tx) => teamIn(tx, f));
	await arrivedIn(f.current);
	await f.held(f.current, "limit", ["answer:ended"], "Resume does not pass the project's limit");
	await store.restart();
	const restarted = await f.boot();
	await f.held(f.current, "limit", ["answer:ended"], "the hold survives a reopen of the store");
	const fresh = await f.startFresh(restarted.fresh);
	await f.held(fresh, "limit", ["answer:ended"], "Start fresh moves the held answer without releasing it");
	await f.unmarked(fresh, "answer:ended", "ended");
	assert.deepEqual(await f.keys(f.current), [], "nothing stays at the old conversation");
	// A later run of the sub-chat is going, one the delegate with chat started; the ended run's answer is not its.
	await commit(async (tx) => {
		(await tx.doc(LiveDoc, chat(worker))).run = { taskId: "test-later" as never, inputs: [later as never], turns: 0 };
		await arriveIn(tx, worker, leadAnswer("after", asked));
	});
	await arrivedIn(worker);
	await f.held(fresh, "limit", ["answer:ended", "answer:after"], "after Start fresh, the sub-chat's parent lineage is the new conversation");
	await f.unmarked(fresh, "answer:after", "after");
	assert.deepEqual([await f.keys(f.current), await f.keys(worker)], [[], []], "neither the old conversation nor the sub-chat keeps it");
	assert.deepEqual(await f.inbox(), [], "the later run is given nothing");
	assert.deepEqual(await f.inputs(), [later], "and nothing new starts");
	assert.deepEqual((await f.doc()).steered ?? {}, {});
	assert.deepEqual([f.logged(f.current), f.logged(fresh)], [[1, 0], [1, 0]], "each relay logged once, as an answer");
	f.moveClock();
	restarted.waking.usageChanged!();
	const wake = await f.given(fresh, "answer:ended", "the new conversation is woken once the limit lifts");
	const data = wake.data as { items: { label: string }[]; automatic?: true };
	assert.deepEqual(data.items.map((each) => each.label), ["ended for the parent", "after for the parent"], "both in one wake");
	assert.equal(data.automatic, gated ? true : undefined, "placed as an automatic wake where gates apply");
	assert.equal(await f.entry(f.current, "answer:ended"), undefined, "never placed at the old conversation");
	assert.equal((await f.doc()).woken[fresh]?.length, 1, "one wake");
	assert.deepEqual((await f.doc()).arrived, {});
	assert.deepEqual([await f.inbox(), await f.news()], [[], []], "no steer for the later run, and no news");
}, `a lead's answer relayed to its lead, held, and Start fresh${gated ? ", gated" : ""}`);

// A lead's answer the sub-chat's run going asked, queued at the sub-chat behind today's budget (#1383, P5f2c), through
// the lead's Start fresh, which leaves it where it is: then the person's Stop, the sub-chat archived, or a reopen of the
// store and the run ending without taking it in. Each time it goes once to the lead's current conversation, the new one,
// unmarked, with no news, held by the project's limit, and is placed there once it lifts; never at the old one.
for (const how of ["stop", "archive", "restart"] as const) await fixture(async (store) => {
	const { commit } = store;
	const f = await leadParent(store);
	const { worker } = f, run = 9001;
	await commit(async (tx) => {
		(await tx.doc(LiveDoc, chat(worker))).run = { taskId: "test-run" as never, inputs: [run as never], turns: 0 };
		await arriveIn(tx, worker, leadAnswer("queued", run));
	});
	f.budget(1);
	await arrivedIn(worker);
	const queued = async (because: string) => {
		const doc = await eventually(f.doc, (each) => each.held[worker]?.why === "budget", because);
		assert.deepEqual(doc.arrived[worker]?.map((each) => each.key), ["answer:queued"], "kept for the run that asked");
		assert.deepEqual(doc.steered ?? {}, {});
		assert.deepEqual(await f.inbox(), []);
	};
	await queued("the run's own answer waits behind the budget at the sub-chat");
	assert.deepEqual(await f.keys(f.current), []);
	const fresh = await f.startFresh();
	await queued("Start fresh of the lead leaves the sub-chat's queue as it was");
	assert.deepEqual([await f.keys(f.current), await f.keys(fresh)], [[], []], "nothing reaches the lead yet");
	let waking = f.waking;
	if (how === "stop") waking.stopped!(worker);
	else if (how === "archive") {
		await commit(async (tx) => { (await tx.doc(Library)).conversations[worker]!.archivedAt = Date.now(); });
		await f.refresh();
		waking.putAwayChanged!();
	} else {
		await store.restart();
		waking = (await f.boot()).waking;
		await queued("after a reopen, the run still going keeps it");
		assert.deepEqual(await f.keys(fresh), []);
		await commit(async (tx) => void delete (await tx.doc(LiveDoc, chat(worker))).run);
		wakeUp(worker);
	}
	await f.held(fresh, "limit", ["answer:queued"], `${how}: it goes to the lead's new conversation, held by the limit`);
	await f.unmarked(fresh, "answer:queued", "queued");
	const doc = await f.doc();
	assert.deepEqual([doc.arrived[worker], doc.arrived[f.current], doc.held[worker], doc.woken[worker]], [undefined, undefined, undefined, undefined], "once: nothing left at the sub-chat or the old conversation");
	assert.deepEqual([await f.inbox(), doc.steered ?? {}, await f.news()], [[], {}, []], "never steered, and no news");
	assert.deepEqual([f.logged(f.current), f.logged(fresh)], [[0, 0], [1, 0]], "logged once, as an answer");
	f.budget(undefined);
	f.moveClock();
	waking.usageChanged!();
	const wake = await f.given(fresh, "answer:queued", `${how}: placed once the limit lifts`);
	assert.deepEqual((wake.data as { items: { label: string }[] }).items.map((each) => each.label), ["queued for the parent"]);
	assert.equal(await f.entry(f.current, "answer:queued"), undefined, "never placed at the old conversation");
	assert.equal((await f.doc()).woken[fresh]?.length, 1, "one wake");
	await arrivedIn(worker);
	assert.deepEqual([(await f.doc()).arrived, await f.inbox()], [{}, []], "looking again gives the sub-chat nothing");
}, `a lead's answer queued at its sub-chat through Start fresh, then ${how}`);

console.log("Wake placement checks passed.");
