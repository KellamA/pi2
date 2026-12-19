// Reports, and when one wakes the orchestrator (#463; docs/projects.md 3.10, 5.6 and 8.2): a real engine on a throwaway
// data folder, driven over its socket with the demo model, as an app would drive it.
//
// The empty `reports` event, and `reports.wake` refused for an unknown project. Then a project whose orchestrator
// hands work out: with the project's default, ten sub-chats ending wake nobody and the orchestrator makes no request;
// their reports are listed and read, each once. `delegate` waiting takes its own run's report. Then each choice of
// `reports` `wake`: each, a batch woken once when all of it has ended, a batch woken only at its first failure (with a
// failure among answers), never; `sub_chats` with `wait` taking a report that woke nobody; the person's `reports.wake`;
// the project's switch on, which wakes as today; and an engine stopped and started again in the middle of a batch.

import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, type ConversationId, type SettledSubmissionRecord, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { wireDefaultModel } from "../src/defaultmodel.ts";
import type { Host } from "../src/extensions.ts";
import type { Engine } from "../src/features.ts";
import { heed } from "../src/heed.ts";
import { projectLimits, reportPastLimit, wakePastLimit, wireProjectSpend } from "../src/projectlimits.ts";
import { defaultProjectSettings, type Project, Projects, type ProjectsDoc, projects } from "../src/projects.ts";
import { type Report, Reports, type ReportsDoc, type ReportWake, reportOf, reports, setWakeChoicesIn, settle, stageReportRun, waitForRun } from "../src/reports.ts";
import { Agents, Inbox, Library, type Meta } from "../src/state.ts";
import type { Team, TeamsDoc } from "../src/teams.ts";
import { wakeAdmissionIn } from "../src/wakeadmission.ts";
import { nextSubChats, reportArrival, type Watch, Wakes, type WakesDoc, wakes as wakesFeature } from "../src/wakes.ts";
import { EngineClient, exited, running, standInApp, stop, testKeychain } from "./patience.ts";
import { lead as testLead, projectId as testProject, projectIn, team as testTeam, teamIn, withWakeStore } from "./wakefixtures.ts";

function step(name: string): void {
	console.log(`ok  ${name}`);
}

// ---- settle, alone: a stand-in engine and host, as projectseams.ts has them, and a stand-in commit
{
	const project: Project = {
		id: "p1",
		name: "p1",
		folder: null,
		repository: null,
		orchestratorId: "o",
		conversation: 1,
		earlier: [],
		settings: defaultProjectSettings("new"),
		createdAt: 1,
		updatedAt: 1,
	};
	const stored: ProjectsDoc = { projects: { p1: project }, carry: { ranAt: null, backup: null, folders: {}, copies: {}, notes: {}, secrets: [] }, news: {}, nextNews: 1 };
	const meta = (parent?: number): Meta => ({ title: "", createdAt: 1, updatedAt: 1, access: "ask", agentId: "a", projectId: "p1", ...(parent === undefined ? {} : { parent }) });
	const conversations: Record<string, Meta> = { 1: meta(), 11: meta(1), 12: meta(1), 13: meta(1), 14: meta(1) };
	const standIn = {
		harness: () => ({ snapshot: async () => structuredClone(stored), observeCommits: () => ({ detach() {} }) }),
		context: () => BACKGROUND_CONTEXT,
		setting: () => ({ preview: true }),
		saveSetting: () => {},
		broadcast: () => {},
		log: () => {},
		agents: () => ({}),
		library: () => ({ conversations }),
	} as unknown as Engine;
	const host = { inbox: new Inbox(async () => false), conversations: () => conversations, working: () => false, features: [], agent: () => ({ name: "Worker" }) } as unknown as Host;
	await projects(host, standIn).start!();
	reports(host, standIn);
	const report = (submissionId: number, conversationId: number, batch: string | null = null): Report => ({ submissionId, conversationId, agentId: "w", title: `T${conversationId}`, batch, work: null, ended: null, delivered: null });
	const watch = (submissionId: number, chat: number, wake?: ReportWake, batch?: string): Watch => ({
		key: `delegate:${submissionId}`,
		conversationId: 1,
		kind: "subchat",
		ref: String(chat),
		label: `sub-chat ${chat}`,
		startedAt: 1,
		submissionId,
		...(wake === undefined ? {} : { wake }),
		...(batch === undefined ? {} : { batch }),
	});
	const docs: { reports: ReportsDoc; wakes: WakesDoc; projects: ProjectsDoc } = {
		reports: { projects: { p1: [report(101, 11), report(102, 12, "b"), report(103, 13, "b"), report(104, 14, "b")] } },
		wakes: { watching: {}, arrived: {}, woken: {}, held: {}, seen: {} },
		projects: structuredClone(stored),
	};
	for (const each of [watch(101, 11), watch(102, 12, "all", "b"), watch(103, 13, "all", "b"), watch(104, 14, "all", "b")]) docs.wakes.watching[each.key] = each;
	const trace: string[] = [];
	const held = (kind: string) => ({ "pi2.reports": docs.reports, "pi2.wakes": docs.wakes, "pi2.projects": docs.projects })[kind];
	// What this store holds, as a commit says: no pi2.teams. `doc` alone is traced, the reads main's awaits are kept for.
	const tx = {
		doc: async ({ definition: { kind } }: { definition: { kind: string } }) => { trace.push(kind); return held(kind); },
		hasDoc: async ({ definition: { kind } }: { definition: { kind: string } }) => held(kind) !== undefined,
	} as never;
	const news = () => docs.projects.news.p1 ?? [];
	const end = (id: number, outcome: NonNullable<Report["ended"]>["outcome"]) => {
		const row = docs.reports.projects.p1!.find((row) => row.submissionId === id)!;
		return settle(tx, id, { by: "end", outcome, item: reportArrival(row, { failed: false, text: `run ${id}` }, 0) });
	};

	// The project's default (off): an end wakes nobody, and is news once.
	assert.deepEqual(await settle(tx, 101, { by: "end", outcome: "answered" }), { give: false, wake: [] });
	assert.equal(docs.reports.projects.p1![0]!.ended?.outcome, "answered");
	assert.equal(docs.wakes.watching["delegate:101"], undefined, "its watch is let go");
	assert.equal(news().length, 1);
	assert.match(news()[0]!.text, /^Sub-chat 11 “T11” \(Worker\) answered at \d\d:\d\d; not read yet\.$/);
	assert.deepEqual(await settle(tx, 101, { by: "end" }), { give: false, wake: [] });
	assert.equal(news().length, 1, "decided again, it is news once");
	// A read takes it, and its news goes; nothing gives it again.
	assert.deepEqual(await settle(tx, 101, { by: "read", conversationId: 1 }), { give: true, wake: [] });
	assert.equal(docs.reports.projects.p1![0]!.delivered?.by, "read");
	assert.equal(news().length, 0);
	for (const ask of [{ by: "read", conversationId: 1 }, { by: "wait", conversationId: 1 }, { by: "wake", conversationId: 1 }, { by: "wait", conversationId: 1, again: true }] as const) {
		assert.equal((await settle(tx, 101, ask)).give, false, ask.by);
	}
	// A batch of three with all: nothing until the last has ended, then every one not given, oldest first.
	assert.deepEqual(await end(103, "failed"), { give: false, wake: [] });
	assert.ok(docs.wakes.watching["delegate:103"], "an ended member keeps its watch until it has an arrival");
	assert.equal((await settle(tx, 102, { by: "read", conversationId: 1 })).give, false, "a run going is not read");
	assert.deepEqual(await end(102, "answered"), { give: false, wake: [] });
	assert.equal((await settle(tx, 102, { by: "read", conversationId: 1 })).give, true, "read meanwhile");
	assert.deepEqual(await end(104, "stopped"), { give: false, to: 1, wake: [103, 104] });
	assert.equal(news().length, 2, "each end not delivered then is news");
	// The wake carries them: each is given once, and its news goes.
	assert.equal((await settle(tx, 103, { by: "wake", conversationId: 1 })).give, true);
	assert.equal((await settle(tx, 103, { by: "wake", conversationId: 1 })).give, false);
	assert.equal((await settle(tx, 104, { by: "wait", conversationId: 1 })).give, true, "a wait that comes first takes it");
	assert.equal((await settle(tx, 104, { by: "wake", conversationId: 1 })).give, false, "and the wake then does not");
	assert.equal(news().length, 0);
	// A run with no report is given as today.
	assert.deepEqual(await settle(tx, 999, { by: "wake", conversationId: 1 }), { give: true, wake: [] });

	// failure: answers wake nobody; the first failure wakes with those before it; later runs nobody.
	docs.reports.projects.p1!.push(report(201, 11, "f"), report(202, 12, "f"), report(203, 13, "f"), report(204, 14));
	for (const each of [watch(201, 11, "failure", "f"), watch(202, 12, "failure", "f"), watch(203, 13, "failure", "f"), watch(204, 14, "each")]) docs.wakes.watching[each.key] = each;
	assert.deepEqual(await end(201, "answered"), { give: false, wake: [] });
	assert.deepEqual(await end(202, "failed"), { give: false, to: 1, wake: [201, 202] });
	assert.deepEqual(await end(203, "stopped"), { give: false, wake: [] });
	assert.deepEqual(docs.wakes.arrived[1]?.map((item) => item.report), [201, 202]);
	delete docs.wakes.arrived[1];
	// each, chosen for one run, overrides the project's switch.
	assert.deepEqual(await settle(tx, 204, { by: "end", outcome: "answered" }), { give: false, to: 1, wake: [204] });
	// The project's switch on: a run with no choice of its own wakes, as today.
	docs.reports.projects.p1!.push(report(301, 11));
	docs.wakes.watching["delegate:301"] = watch(301, 11);
	await projects(host, { ...standIn, harness: () => ({ snapshot: async () => ({ ...structuredClone(stored), projects: { p1: { ...project, settings: { ...project.settings, wakeOnReports: true } } } }), observeCommits: () => ({ detach() {} }) }) } as unknown as Engine).start!();
	assert.deepEqual(await settle(tx, 301, { by: "end", outcome: "answered" }), { give: false, to: 1, wake: [301] });
	step("settle: each end, read, wait and wake decided in one place; each report given once; news added and taken away");

	const notes: unknown[] = [];
	const waking = wakesFeature({ ...host, ready: new Promise(() => {}) }, {
		...standIn, harness: () => ({
			commit: async (fn: (value: typeof tx) => unknown) => fn(tx),
			snapshot: async ({ definition: { kind } }: { definition: { kind: string } }) => {
				trace.push(`snapshot ${kind}`);
				return kind === "pi2.wakes" ? docs.wakes : kind === "pi2.teams" ? { projects: { neighbor: {} } } : undefined;
			},
			conversation: async () => { trace.push("conversation"); return { submit: async (draft: unknown) => { notes.push(draft); trace.push("submit"); } }; },
			observeCommits: () => ({ detach() {} }),
		}) as never,
	});
	const toCancel = watch(303, 13, "all", "flat-batch");
	docs.wakes.watching[toCancel.key] = toCancel;
	docs.reports.projects.p1!.push(report(303, 13, "flat-batch"));
	await reports({ ...host, ready: new Promise(() => {}) }, {
		...standIn, harness: () => ({ snapshot: async () => ({ projects: { p1: [report(303, 13, "flat-batch")] } }), observeCommits: () => ({ detach() {} }) }),
	} as unknown as Engine).start!();
	assert.equal(reportOf(303)?.batch, "flat-batch", "the cancel gate sees a real flat report in the mirror");
	await waking.start!();
	// Main's flat end checks the limit before queuing and leaves news; placement checks it again.
	docs.projects.projects.p1!.settings.limits.dailySpend = 0;
	docs.reports.projects.p1!.push(report(302, 11));
	docs.wakes.watching["delegate:302"] = watch(302, 11, "each");
	trace.length = 0;
	assert.deepEqual(await end(302, "answered"), { give: false, wake: [] });
	assert.deepEqual(trace, ["pi2.reports", "pi2.wakes", "pi2.projects", "pi2.projects"]);
	trace.length = 0;
	assert.deepEqual(await settle(tx, 302, { by: "wake", conversationId: 1 }), { give: false, wake: [] });
	assert.deepEqual(trace, ["pi2.reports", "pi2.projects", "pi2.wakes", "pi2.projects"]);
	assert.equal(docs.reports.projects.p1!.at(-1)!.delivered, null);
	step("flat settle at a limit keeps main's document awaits and decisions");

	trace.length = 0;
	assert.deepEqual(await waking.handlers!["wakes.cancel"]!({ conversationId: 1, key: toCancel.key }, undefined as never), {});
	assert.deepEqual(trace, ["pi2.wakes", "snapshot pi2.wakes", "conversation", "submit"]);
	assert.deepEqual(notes, [{ type: "write", entry: { kind: "pi2.wake-note", data: { cancelled: [toCancel.label] } } }]);
	docs.wakes.arrived[1] = [{ key: "report:302", kind: "subchat", ref: "11", label: "Flat wait", at: 1, ended: "answered", text: "exact flat report", report: 302 }];
	trace.length = 0;
	assert.deepEqual(await nextSubChats(1, [11], BACKGROUND_CONTEXT), [{ text: "exact flat report" }]);
	assert.deepEqual(trace, ["pi2.wakes", "pi2.reports", "pi2.projects", "pi2.wakes", "pi2.projects", "snapshot pi2.wakes"]);
	assert.equal(docs.wakes.arrived[1], undefined);
	step("flat cancel and wait keep main's commands, document awaits, and bytes");

	docs.projects.projects.p1!.settings.limits.dailySpend = null;
	const a = report(401, 11), b = report(402, 12);
	docs.reports.projects.p1!.push(a, b);
	for (const row of [a, b]) {
		const watching = watch(row.submissionId, row.conversationId);
		docs.wakes.watching[watching.key] = watching;
	}
	await setWakeChoicesIn(tx, [a, b].map(({ submissionId }) => ({ submissionId, wake: "all", batch: "choice" })));
	assert.deepEqual(await end(a.submissionId, "answered"), { give: false, wake: [] });
	assert.ok(a.pending);
	await setWakeChoicesIn(tx, [{ submissionId: b.submissionId, wake: "each", batch: null }]);
	assert.equal(a.pending, undefined, "moving B settles A's prepared text in the choice commit");
	assert.equal(docs.wakes.watching["delegate:401"], undefined);
	assert.equal(docs.wakes.watching["delegate:402"]?.wake, "each");
	assert.equal(b.ended, null);
	assert.ok(Object.values(docs.wakes.arrived).flat().some((item) => item.report === a.submissionId));
	step("moving B to each queues prepared A in the same flat choice commit");
}

await withWakeStore(async ({ commit, read, preview }) => {
	const ids = await commit(projectIn);
	await preview();
	const model = { provider: "full-stand-in-plan", modelId: "stored" };
	const run = { submissionId: 123, conversationId: ids.other, agentId: testLead, title: "Placement report" };
	await commit(async (tx) => {
		await teamIn(tx, ids);
		(await tx.doc(Library)).conversations[ids.other]!.parent = ids.earlier;
		(await tx.doc(Agents)).agents[testLead]!.model = { provider: "demo", modelId: "demo-1" };
		(await tx.doc(Projects)).projects[testProject]!.settings.limits.planShare = 80;
		(await tx.doc(AgentDoc, ids.current as unknown as ConversationId)).model = model;
		await stageReportRun(tx, testProject, run, testTeam);
		await settle(tx, run.submissionId, { by: "end", outcome: "answered" });
	});
	let started!: () => void, finish!: (value: SettledSubmissionRecord) => void;
	const waiting = new Promise<void>((resolve) => { started = resolve; });
	const answer = new Promise<SettledSubmissionRecord>((resolve) => { finish = resolve; });
	const harness = {
		snapshot: read().snapshot.bind(read()), observeCommits: () => ({ detach() {} }),
		submission: async () => ({ wait: () => { started(); return answer; } }),
	};
	const library = await read().snapshot(Library, BACKGROUND_CONTEXT);
	const host = { ready: new Promise(() => {}), conversations: () => library!.conversations,
		features: [{ planLimits: () => [{ id: model.provider, reports: "usage", fetchedAt: Date.now(),
			windows: [{ id: "weekly", label: "This week", usedPercent: 95, resetsAt: null }] }] }] } as unknown as Host;
	const engine = { harness: () => harness, context: () => BACKGROUND_CONTEXT, broadcast() {}, log() {} } as unknown as Engine;
	wireDefaultModel({ settings: {}, saveSettings() {}, providers: { models: { getModel: () => ({}) } } as never,
		host, log() {}, followersChanged() {} });
	projectLimits(host, engine);
	await projects(host, engine).start!();
	await reports(host, engine).start!();
	heed(host, engine);
	const api = { callId: "tool/delegate", commit } as unknown as ToolExecutionApi;
	const waiter = waitForRun(api, ids.current, run, BACKGROUND_CONTEXT);
	await waiting;
	const byWake = (conversationId: number) => ({ by: "wake", conversationId } as const);
	await commit(async (tx) => {
		assert.equal((await wakeAdmissionIn(tx, ids.current)).kind, "lead");
		assert.equal(await reportPastLimit(tx, testProject, ids.current), true, "the stored model would veto the admitted wake");
		assert.equal((await settle(tx, run.submissionId, byWake(ids.current))).give, false, "an active delegate takes precedence over the admitted wake");
	});
	finish({ status: "done", type: "input" } as SettledSubmissionRecord);
	assert.equal((await waiter as { taken: boolean }).taken, true);
	step("an active delegate waiter wins over an admitted wake");
	await commit(async (tx) => {
		const another = { ...run, submissionId: 124 };
		await stageReportRun(tx, testProject, another, testTeam);
		await settle(tx, another.submissionId, { by: "end", outcome: "answered" });
		assert.equal((await settle(tx, another.submissionId, byWake(ids.earlier))).refused, true, "earlier lead loses at delivery");
		assert.equal((await settle(tx, another.submissionId, byWake(ids.root))).refused, true, "the top cannot take the lead's report");
		assert.equal((await wakeAdmissionIn(tx, ids.current)).kind, "lead");
		assert.equal(await reportPastLimit(tx, testProject, ids.current), true);
		assert.equal((await settle(tx, another.submissionId, byWake(ids.current))).give, true);
		const topRun = { ...run, submissionId: 129 };
		(await tx.doc(AgentDoc, ids.root as unknown as ConversationId)).model = model;
		await stageReportRun(tx, testProject, topRun);
		assert.equal((await settle(tx, topRun.submissionId, byWake(ids.root))).refused, true, "a top row with another lead's lineage cannot be given");
		const library = (await tx.doc(Library)).conversations;
		library[ids.other]!.parent = ids.root;
		assert.equal(await reportPastLimit(tx, testProject, ids.root), true);
		assert.equal((await settle(tx, topRun.submissionId, byWake(ids.root))).give, true, "the admitted top wake also ignores the stored model");
		library[ids.other]!.parent = ids.earlier;
	});
	step("an admitted tracked wake uses the next model, not the stored model, and rechecks ownership");
	await commit(async (tx) => {
		const wakes = await tx.doc(Wakes);
		for (const [id, chat] of [[125, ids.other], [126, ids.root], [127, ids.other], [128, ids.other]] as const) {
			const member = { ...run, submissionId: id, conversationId: chat };
			await stageReportRun(tx, testProject, member, testTeam);
			const row = (await tx.doc(Reports)).projects[testProject]!.find((row) => row.submissionId === id)!;
			row.batch = "late-batch";
			row.ended = { at: id, outcome: "answered" };
			const item = reportArrival(member, { failed: false, text: `from ${id}` }, id);
			row.pending = item;
			wakes.watching[item.key] = { key: item.key, conversationId: ids.earlier, submissionId: id, kind: "subchat", ref: item.ref, label: item.label, startedAt: 1, wake: "all" };
			// A wake saved under the earlier origin; a sibling that has already been given since text was prepared.
			if (id === 125) wakes.arrived[ids.earlier] = [item];
			if (id === 127) row.delivered = { by: "wait", at: Date.now(), conversationId: ids.current };
		}
		assert.deepEqual((await settle(tx, 128, { by: "end" })).wake, [128]);
		assert.deepEqual(Object.values(wakes.arrived).flat().map((item) => item.report).sort(), [125, 128]);
	});
	step("batch placement skips duplicate, already given, and no-longer-owned members");
	for (const mode of ["all", "failure"] as const) for (const by of ["read", "wait", "late end"] as const) {
		await commit(async (tx) => {
			const wakes = await tx.doc(Wakes);
			const a = { ...run, submissionId: 130 }, b = { ...run, submissionId: 131 };
			const doc = await tx.doc(Reports);
			doc.projects[testProject] = [];
			wakes.arrived = {};
			wakes.watching = {};
			for (const member of [a, b]) {
				await stageReportRun(tx, testProject, member, testTeam);
				const kept = doc.projects[testProject]!.find((row) => row.submissionId === member.submissionId)!;
				kept.batch = "departure";
				kept.ended = { at: member.submissionId, outcome: member === b && mode === "failure" ? "failed" : "answered" };
				const item = reportArrival(member, { failed: false, text: "prepared answer" }, kept.ended.at);
				if (member === a) kept.pending = item;
				wakes.watching[item.key] = { key: item.key, conversationId: ids.current, kind: "subchat", ref: item.ref, label: item.label, startedAt: 1, submissionId: member.submissionId, batch: kept.batch, wake: mode };
			}
			// A's text is ready; B committed its end, but has not entered the enqueue transaction.
			if (by === "late end") {
				doc.projects[testProject]!.find((row) => row.submissionId === b.submissionId)!.delivered = { at: Date.now(), by: "wait", conversationId: ids.current };
				delete wakes.watching[`report:${b.submissionId}`];
				assert.deepEqual(await settle(tx, b.submissionId, { by: "end" }), { give: false, to: ids.current, wake: [a.submissionId] });
			} else assert.deepEqual(await settle(tx, b.submissionId, { by, conversationId: ids.current }), { give: true, to: ids.current, wake: [a.submissionId] });
			assert.deepEqual(wakes.arrived[ids.current]?.map((item) => item.report), [a.submissionId]);
			assert.deepEqual(Object.keys(wakes.watching), []);
			assert.deepEqual((await settle(tx, b.submissionId, { by: "end" })).wake, [], "the late enqueue must not repeat the wake");
		});
		step(`${mode}: ${by} of the last relevant member queues only the prepared sibling in that commit`);
	}
	// The wait's list of candidates is already read when a sibling's text becomes ready.
	await commit(async (tx) => {
		const doc = await tx.doc(Reports), wakes = await tx.doc(Wakes);
		doc.projects[testProject] = [];
		wakes.arrived = {};
		wakes.watching = {};
		(await tx.doc(Library)).conversations[ids.other]!.parent = ids.current;
		for (const id of [132, 133]) {
			await stageReportRun(tx, testProject, { ...run, submissionId: id }, testTeam);
			const row = doc.projects[testProject]!.find((one) => one.submissionId === id)!;
			row.batch = "untargeted";
			if (id === 133) row.ended = { at: id, outcome: "answered" };
			wakes.watching[id] = { key: String(id), conversationId: ids.current, ref: String(ids.other), label: "Batch member", kind: "subchat", startedAt: 1, submissionId: id, batch: row.batch, wake: "all" };
		}
	});
	const current = await read().snapshot(Library, BACKGROUND_CONTEXT);
	const waitHost = { ...host, conversations: () => current!.conversations, meta: () => current!.conversations[ids.other], agent: () => ({ name: "Worker" }),
		answerText: async () => "the selected report", subChatUsage: async () => "" } as unknown as Host;
	const waitEngine = { ...engine, library: () => current, harness: () => ({ ...harness, commit }) } as unknown as Engine;
	await reports(waitHost, waitEngine).start!();
	await wakesFeature(waitHost, waitEngine).start!();
	await commit(async (tx) => {
		const row = (await tx.doc(Reports)).projects[testProject]!.find((one) => one.submissionId === 132)!;
		row.ended = { at: 132, outcome: "answered" };
		row.pending = reportArrival(row, { failed: false, text: "the prepared sibling" }, 132);
	});
	assert.match(JSON.stringify(await nextSubChats(ids.current, undefined, BACKGROUND_CONTEXT)), /the selected report/);
	assert.deepEqual((await read().snapshot(Wakes, BACKGROUND_CONTEXT))?.arrived[ids.current]?.map((item) => item.report), [132]);
	step("an untargeted wait keeps a newly queued sibling it did not take");

	for (const origin of ["pruned", "missing", "consumed"] as const) {
		await commit(async (tx) => {
			const library = (await tx.doc(Library)).conversations;
			const project = (await tx.doc(Projects)).projects[testProject]!;
			const make = async (meta: Meta) => {
				const id = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
				library[id] = meta;
				return id;
			};
			const topMeta = { ...library[ids.root]! };
			const old = await make({ ...topMeta });
			const top = await make(topMeta);
			project.conversation = top;
			project.earlier = [old];
			assert.equal((await wakeAdmissionIn(tx, top)).kind, "lead", "the Teams top is proved");
			const doc = await tx.doc(Reports), wakes = await tx.doc(Wakes);
			doc.projects[testProject] = [];
			wakes.arrived = {};
			wakes.watching = {};
			for (const [id, parent] of [[230, top], [231, old], [232, top], [233, top]] as const) {
				const member = { ...run, submissionId: id, conversationId: await make({ ...topMeta, parent }) };
				await stageReportRun(tx, testProject, member);
				const row = doc.projects[testProject]!.at(-1)!;
				row.batch = "top-failure";
				const item = reportArrival(row, { failed: false, text: "answer" }, id);
				if (id === 233) row.ended = { at: id, outcome: "answered" }; // Unread only, no pending text or watch.
				else wakes.watching[item.key] = { key: item.key, conversationId: top, kind: "subchat", ref: item.ref, label: item.label, startedAt: 1, submissionId: id, batch: row.batch, wake: "failure" };
			}
			const [a, b, c, unread] = doc.projects[testProject]!;
			const end = (row: Report, outcome: "answered" | "failed") => settle(tx, row.submissionId, { by: "end", outcome,
				item: reportArrival(row, outcome === "failed" ? { failed: true, text: "failure", withoutAdvice: "failure", usage: "" } : { failed: false, text: "answer" }, 0) });
			assert.deepEqual((await end(a!, "answered")).wake, []);
			if (origin === "consumed") {
				assert.deepEqual((await end(b!, "failed")).wake, [230, 231]);
				assert.equal((await settle(tx, b!.submissionId, { by: "read", conversationId: top })).give, true);
			}
			project.earlier = [];
			if (origin === "missing") delete library[old];
			else library[old]!.deleted = true;
			if (origin !== "consumed") {
				assert.deepEqual((await end(b!, "failed")).wake, []);
				assert.equal(b!.delivered, null);
				assert.equal(b!.batch, origin === "pruned" ? null : "top-failure");
			}
			const eligible = origin === "pruned";
			assert.deepEqual((await end(c!, "failed")).wake, eligible ? [230, 232] : []);
			assert.deepEqual(wakes.arrived[top]?.map((item) => item.report) ?? [], eligible ? [230, 232] : origin === "consumed" ? [230] : []);
			assert.equal(unread!.delivered, null);
			assert.equal(unread!.pending, undefined);
		});
	}
	step("top failure counts an owned consumed failure, but excludes a proved departure without reviving unread reports");
});

// ---- The unscoped list names the limit that holds its own conversation's wakes (#1713): the orchestrator on one
// subscription, its worker on another, then the project's daily spending.
await withWakeStore(async ({ commit, read }) => {
	const ids = await commit(projectIn);
	const held = { provider: "held-plan", modelId: "m" }, free = { provider: "free-plan", modelId: "m" };
	const view = (id: string, name: string, plan: string | null, usedPercent: number) => ({ id, name, plan, note: null, reports: "usage", fetchedAt: Date.now(), source: "usage",
		error: null, errorAt: null, refreshing: false, account: "acct-secret-1713", windows: [{ id: "weekly", label: "This week", usedPercent, resetsAt: null }] });
	let views = [view(held.provider, "Held Co", "Max", 95), view(free.provider, "Free Co", null, 10)];
	let spent = 0;
	wireProjectSpend(async () => spent);
	const run = { submissionId: 1713, conversationId: ids.other, agentId: testLead, title: "Limited" };
	const setModels = (top: typeof held, worker: typeof held) => commit(async (tx) => {
		(await tx.doc(AgentDoc, ids.root as unknown as ConversationId)).model = top;
		(await tx.doc(AgentDoc, ids.other as unknown as ConversationId)).model = worker;
	});
	await commit(async (tx) => {
		(await tx.doc(Projects)).projects[testProject]!.settings.limits = { planShare: 80, dailySpend: 5 };
		(await tx.doc(Library)).conversations[ids.other]!.parent = ids.root;
		await stageReportRun(tx, testProject, run);
		await settle(tx, run.submissionId, { by: "end", outcome: "answered" });
	});
	const library = await read().snapshot(Library, BACKGROUND_CONTEXT);
	const host = { ready: new Promise(() => {}), conversations: () => library!.conversations, agent: () => ({ name: "Worker" }),
		features: [{ planLimits: () => views }] } as unknown as Host;
	const harness = { snapshot: read().snapshot.bind(read()), observeCommits: () => ({ detach() {} }) };
	const engine = { harness: () => harness, context: () => BACKGROUND_CONTEXT, agents: () => ({}), broadcast() {}, log() {} } as unknown as Engine;
	projectLimits(host, engine);
	await projects(host, engine).start!();
	const feature = reports(host, engine);
	await feature.start!();
	const list = async () => {
		const result = await feature.tools![0]!.execute({ action: "list" } as never, { conversationId: ids.root, taskId: 1, callId: "list", commit, snapshot: read().snapshot.bind(read()) } as never, BACKGROUND_CONTEXT);
		assert.notEqual(result.isError, true, JSON.stringify(result));
		const said = (result.output as { text: string }[])[0]!.text;
		assert.match(said, /^Reports not read yet \(1\):\n- Sub-chat \d+ “Limited” \(.+\) answered at \d\d:\d\d\.\nreports with action read gives them\./, "the unread count and guidance stay");
		assert.doesNotMatch(said, /acct-secret|95%|\$|Free Co/, "no account, reading, cost or other subscription");
		return said;
	};
	const after = "So no report wakes you now: they wait for you unread.";

	await setModels(held, free);
	assert.ok((await list()).endsWith(`\n\nThe project's plan limit holds report wakes for this conversation: the Held Co subscription (Max), which this conversation runs on, is past the share of its plan windows the project allows. ${after} This limit does not hold agents on another subscription.`));
	assert.equal(await commit((tx) => wakePastLimit(tx, testProject, ids.other)), null, "the worker's subscription is not held");
	step("orchestrator past its plan limit, worker on another subscription: the list names the orchestrator's subscription");

	await setModels(free, held);
	assert.doesNotMatch(await list(), /limit|wakes you now/);
	step("worker's subscription past its plan limit, orchestrator's not: the list says nothing holds its wakes");

	views = [{ ...view(held.provider, "", null, 95) }, views[1]!];
	await setModels(held, free);
	assert.ok((await list()).endsWith(`\n\nThe project's plan limit holds report wakes for this conversation: the subscription this conversation runs on is past the share of its plan windows the project allows. ${after} This limit does not hold agents on another subscription.`));
	step("a plan with no name: generic words");

	spent = 6;
	assert.ok((await list()).endsWith(`\n\nTwo of the project's limits hold report wakes for this conversation: its plan limit, since the subscription this conversation runs on is past the share of its plan windows the project allows, and its daily spending limit, which holds the whole project. ${after}`));
	views = [view(held.provider, "Held Co", "Max", 95), views[1]!];
	await setModels(free, held);
	const spend = await list();
	assert.ok(spend.endsWith(`\n\nThe project's daily spending limit holds report wakes for this conversation: the project has reached it, and it holds the whole project, whatever subscription its agents run on. ${after}`));
	assert.doesNotMatch(spend, /Held Co|6\.00|5\.00/);
	step("daily spending: the project's daily limit, with no cost; both limits: each named");
	wireProjectSpend(async () => 0);
});

// Stand in for the app's connection (#513), after the isolated transaction tests have finished.
process.env.PI2_APP_BUNDLE = standInApp();
const home = mkdtempSync(join(tmpdir(), "pi2-rep-"));
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi2-rep-work-")));
const main = join(import.meta.dirname, "..", "src", "main.ts");
const KEYCHAIN_SERVICE = testKeychain(`dev.pi2.credentials.test-reports-${process.pid}`);
process.env.PI2_DEMO_TOKENS_PER_SECOND ??= "100000";
process.env.PI2_LOGIN_SHELL ??= "off";
const env = { ...process.env, PI2_HOME: home, PI2_KEYCHAIN_SERVICE: KEYCHAIN_SERVICE, PI2_DEMO_COST: "10000" };
const engineLog = join(home, "engine.log");

type Event = Record<string, any>;
class Client extends EngineClient {
	/** The events' names, in the order they came. */
	order: string[] = [];
	override receive(message: any): void {
		if (typeof message.event === "string") this.order.push(message.event);
		super.receive(message);
	}
	static async attach(engine: ChildProcess): Promise<Client> {
		const client = await Client.connect(engine, home);
		await client.until("first events", () => client.events.providers && client.events.wakes && client.events.reports && client.events.agents);
		return client;
	}
	items(id: number, kind: string): Event[] {
		return this.conversations.get(id)?.items.filter((item: Event) => item.kind === kind) ?? [];
	}
	wakes(id: number): string[] {
		return this.items(id, "marker")
			.map((item) => item.text as string)
			.filter((text) => text.startsWith("pi² woke the agent"));
	}
	watched(id: number): Event[] {
		return (this.events.wakes?.items ?? []).filter((item: Event) => item.conversationId === id);
	}
	idle(id: number): boolean {
		const conv = this.conversations.get(id);
		return conv !== undefined && !conv.state.busy;
	}
	/** Every report of project `projectId`, as the `reports` event has it. */
	reports(projectId: string): Event[] {
		return this.events.reports?.projects?.[projectId] ?? [];
	}
	reportOf(projectId: string, chat: number): Event | undefined {
		return this.reports(projectId)
			.filter((report) => report.conversationId === chat)
			.at(-1);
	}
	/** Whether the run of sub-chat `chat` has ended, as the `reports` event says. */
	ended(projectId: string, chat: number): boolean {
		return (this.reportOf(projectId, chat)?.ended ?? null) !== null;
	}
	/** Sends a message the demo model answers with `count` tool calls, and returns their results once the answer is in. */
	async tools(id: number, text: string, count = 1): Promise<Event[]> {
		const before = this.items(id, "tool").length;
		await this.call("submit", { id, text });
		return await this.until(`results of ${text.slice(0, 80)}`, () => {
			const conv = this.conversations.get(id);
			const results = this.items(id, "tool");
			if (conv === undefined || conv.state.busy || results.length < before + count) return undefined;
			const after = conv.items.slice(conv.items.indexOf(results[before + count - 1]) + 1);
			return after.some((item: Event) => item.kind === "assistant") ? results.slice(before, before + count) : undefined;
		});
	}
	async tool(id: number, text: string): Promise<Event> {
		return (await this.tools(id, text))[0]!;
	}
	/** Waits for the agent to have been woken `count` times in all, and for that answer to be over. */
	async woken(id: number, count: number): Promise<string> {
		await this.until(`wake ${count} of conversation ${id}`, () => this.wakes(id).length >= count && this.idle(id));
		assert.equal(this.wakes(id).length, count, `woken exactly ${count} times: ${JSON.stringify(this.wakes(id))}`);
		return this.wakes(id)[count - 1]!;
	}
}

/** Every command here waits for a file of its own, or for the one that lets them all go when the test ends. */
const all = join(scratch, "all-gates");
let gates = 0;
const gate = (): { path: string; open: () => void; wait: string } => {
	const path = join(scratch, `gate-${++gates}`);
	return { path, open: () => writeFileSync(path, ""), wait: `until [ -e '${path}' ] || [ -e '${all}' ]; do sleep 0.05; done` };
};
const work = join(scratch, "work");
const folder = join(scratch, "project");
mkdirSync(work);
mkdirSync(folder);
/** A sub-chat's task: a command that waits for `g`, then says `word`. */
const task = (g: { wait: string }, word: string) => `/timeout 600 ${g.wait}; echo ${word}`;
const handOffCall = (text: string, title: string, wait = false, agent = "Worker") => ({ name: "delegate", arguments: { agent, task: text, title, ...(wait ? {} : { wait: false }) } });

const boot = () => {
	const log = openSync(engineLog, "a");
	try {
		return spawn(process.execPath, [main], { env, stdio: ["ignore", "ignore", log] });
	} finally {
		closeSync(log);
	}
};
let passed = false;
let engine: ChildProcess = boot();
let client: Client | undefined;
try {
	client = await Client.attach(engine);
	const c = () => client!;

	// ---- A new data folder

	assert.deepEqual(c().events.reports, { event: "reports", projects: {} });
	assert.ok(c().order.indexOf("reports") > c().order.indexOf("projects"), c().order.join(" "));
	await assert.rejects(c().call("reports.wake", { projectId: "p-x", chats: [1], when: "each" }), { message: "Unknown project: p-x" });
	step("the empty reports event after the projects event, and reports.wake refused for an unknown project");

	// ---- A project whose orchestrator hands work out

	const worker = (await c().call("agents.save", { agent: { name: "Worker", description: "Does the work", access: "full", cwd: work } })).id as string;
	const lead = (await c().call("agents.save", { agent: { name: "Lead", description: "Hands out work", access: "full", cwd: work, delegates: [worker] } })).id as string;
	const made = await c().call("projects.create", { folder });
	const projectId = made.id as string;
	const oc = made.conversation as number;
	await c().until("the project", () => c().events.projects.projects.find((row: Event) => row.id === projectId));
	// The orchestrator hands work to the project's agents (#457): a copy of Worker, named Worker too.
	const copy = (await c().call("projects.addAgent", { projectId, template: worker })).id as string;
	await c().until("the project's Worker", () => c().events.agents.agents.find((agent: Event) => agent.id === copy));
	await c().call("conversation.open", { id: oc });
	await c().until("open", () => c().conversations.get(oc)?.state !== undefined);
	assert.equal(c().events.projects.projects.find((row: Event) => row.id === projectId).settings.wakeOnReports, false, "off for a new project");
	const empty = await c().tool(oc, '/tool reports {"action":"list"}');
	assert.equal(empty.isError, false, empty.text);
	assert.match(empty.text, /^No report is waiting to be read\.$/);
	// Nowhere else: a conversation in no project is not offered it.
	const plain = (await c().call("conversation.create", { agentId: lead })).id as number;
	await c().call("conversation.open", { id: plain });
	const unknown = await c().tool(plain, '/tool reports {"action":"list"}');
	assert.equal(unknown.isError, true);
	assert.doesNotMatch(unknown.text, /report is waiting/);
	step("the orchestrator is offered reports, and a conversation in no project is not");

	// ---- With the project's default: ten sub-chats ending wake nobody

	const ten = gate();
	const started = await c().tools(oc, `/tools ${JSON.stringify(Array.from({ length: 10 }, (_, n) => handOffCall(task(ten, `done-${n + 1}`), `Part ${n + 1}`)))}`, 10);
	for (const result of started) {
		assert.equal(result.isError, false, result.text);
		assert.match(result.text, /is working on it\. Its report waits for you unread; you are not woken for it \(the project's setting\)\. To be woken, use reports with action wake\./);
	}
	// The results come in the order the calls ended; the sub-chats are known by their titles.
	const titled = (title: string) => c().events.library.conversations.find((row: Event) => row.parent === oc && row.title === title).id as number;
	const parts = started.map((_, n) => titled(`Part ${n + 1}`));
	await c().until("ten reports, running", () => parts.every((chat) => c().reportOf(projectId, chat)?.ended === null));
	for (const chat of parts) {
		const report = c().reportOf(projectId, chat)!;
		assert.equal(report.batch, null);
		assert.equal(report.work, null);
		assert.equal(report.delivered, null);
		assert.equal(report.agentId, copy);
	}
	const flatWatches = c().watched(oc);
	assert.equal(flatWatches.length, 10);
	assert.ok(flatWatches.every((item) => item.projectId === projectId && item.wake === null && item.batch === null), JSON.stringify(flatWatches[0]));
	const listedSubChats = await c().tool(oc, '/tool sub_chats {"action":"list"}');
	assert.doesNotMatch(listedSubChats.text, /its answer will come to you as a message/, "sub_chats does not say the answer comes as a message");
	const answers = c().items(oc, "assistant").length;
	ten.open();
	await c().until("ten reports ended", () => parts.every((chat) => c().reportOf(projectId, chat)?.ended?.outcome === "answered"));
	await c().until("nothing left to wake it for", () => c().watched(oc).length === 0);
	assert.equal(c().wakes(oc).length, 0, "not woken");
	assert.equal(c().items(oc, "assistant").length, answers, "and no request made by the orchestrator");
	assert.ok(parts.every((chat) => c().reportOf(projectId, chat)!.delivered === null), "undelivered");
	step("with the project's default, ten sub-chats ending wake nobody: their reports wait unread and the orchestrator makes no request");

	const listed = await c().tool(oc, '/tool reports {"action":"list"}');
	assert.match(listed.text, /^Reports not read yet \(10\):\n(- Sub-chat \d+ “Part \d+” \(Worker\) answered at \d\d:\d\d\.\n){10}reports with action read gives them\.$/);
	const two = await c().tool(oc, `/tool reports ${JSON.stringify({ action: "read", chats: parts.slice(0, 2) })}`);
	assert.equal(two.isError, false, two.text);
	const given: string[] = two.text.split("\n\n---\n\n");
	assert.equal(given.length, 2);
	// Oldest first, by when each run ended, which is in no fixed order here.
	const first = given.find((each) => each.includes("“Part 1”"))!;
	assert.match(first, new RegExp(`^Sub-chat ${parts[0]} “Part 1” answered:[\\s\\S]*done-1[\\s\\S]*call delegate again with chat: ${parts[0]}\\.\\)[\\s\\S]*Used: `));
	assert.ok(given.some((each) => /done-2/.test(each)));
	await c().until("two delivered by read", () => parts.slice(0, 2).every((chat) => c().reportOf(projectId, chat)?.delivered?.by === "read"));
	assert.equal(c().reportOf(projectId, parts[0]!)!.delivered.conversationId, oc);
	const rest = await c().tool(oc, '/tool reports {"action":"read"}');
	assert.equal(rest.text.split("\n\n---\n\n").length, 8);
	assert.doesNotMatch(rest.text, /done-1\b|done-2\b/, "a report read is not given again");
	for (let n = 3; n <= 10; n++) assert.match(rest.text, new RegExp(`done-${n}\\b`));
	assert.match((await c().tool(oc, '/tool reports {"action":"read"}')).text, /^No report is waiting to be read\.$/);
	await c().until("every one delivered", () => parts.every((chat) => c().reportOf(projectId, chat)?.delivered?.by === "read"));
	step("reports list names the reports not read; read gives each once, as delegate would have, and the event says so");

	// ---- delegate waiting takes its own run's report

	const waitedFor = await c().tool(oc, `/tool delegate ${JSON.stringify({ agent: "Worker", task: "/bash echo waited-answer", title: "Waited" })}`);
	assert.match(waitedFor.text, /waited-answer/);
	const waitedChat = waitedFor.details.conversationId as number;
	await c().until("delivered by the wait", () => c().reportOf(projectId, waitedChat)?.delivered?.by === "wait");
	assert.equal(c().reportOf(projectId, waitedChat)!.ended.outcome, "answered");
	assert.match((await c().tool(oc, '/tool reports {"action":"read"}')).text, /^No report is waiting to be read\.$/);
	step("delegate waiting for its run takes its report, which is then given to no one else");

	// ---- each

	const g1 = gate();
	const [one] = await c().tools(oc, `/tools ${JSON.stringify([handOffCall(task(g1, "each-answer"), "Each")])}`);
	const eachChat = one!.details.conversationId as number;
	const chosen = await c().tool(oc, `/tool reports ${JSON.stringify({ action: "wake", chats: [eachChat], when: "each" })}`);
	assert.equal(chosen.text, `You will be woken when sub-chat ${eachChat} ends.`);
	assert.equal(c().watched(oc)[0]!.wake, "each");
	g1.open();
	assert.equal(await c().woken(oc, 1), `pi² woke the agent: sub-chat ${eachChat} “Each” answered`);
	assert.match(c().items(oc, "assistant").at(-1)!.text, /each-answer/);
	await c().until("delivered by the wake", () => c().reportOf(projectId, eachChat)?.delivered?.by === "wake");
	step("reports wake each: the run's report wakes the orchestrator, as a wake does today");

	// ---- all: one batch, woken once when all of it has ended

	const batchGates = [gate(), gate(), gate()];
	const batch = await c().tools(oc, `/tools ${JSON.stringify(batchGates.map((g, n) => handOffCall(task(g, `all-${n + 1}`), `All ${n + 1}`)))}`, 3);
	const allChats = batch.map((_, n) => titled(`All ${n + 1}`));
	const setAll = await c().tool(oc, `/tool reports ${JSON.stringify({ action: "wake", chats: allChats, when: "all" })}`);
	assert.equal(setAll.text, `Sub-chats ${allChats[0]}, ${allChats[1]} and ${allChats[2]} are one batch: you will be woken once, when all three have ended.`);
	const batchId = c().reportOf(projectId, allChats[0]!)!.batch as string;
	assert.match(batchId, /^b-/);
	assert.ok(allChats.every((chat) => c().reportOf(projectId, chat)!.batch === batchId));
	assert.ok(c().watched(oc).every((item) => item.wake === "all" && item.batch === batchId));
	const batchList = await c().tool(oc, '/tool reports {"action":"list"}');
	assert.match(batchList.text, /you will be woken once all of its batch have ended \(one batch with sub-chats/);
	// One after the other, so that the wake's order, oldest first, is known.
	batchGates[0]!.open();
	await c().until("the first of the batch ended", () => c().ended(projectId, allChats[0]!));
	batchGates[1]!.open();
	await c().until("two of the batch ended", () => allChats.slice(0, 2).every((chat) => c().ended(projectId, chat)));
	assert.equal(c().wakes(oc).length, 1, "not woken before the batch has ended");
	batchGates[2]!.open();
	const batchWake = await c().woken(oc, 2);
	assert.equal(batchWake, `pi² woke the agent: ${allChats.map((chat, n) => `sub-chat ${chat} “All ${n + 1}” answered`).join("; ")}`);
	assert.match(c().items(oc, "assistant").at(-1)!.text, /these 3 ended while you were not answering, oldest first/);
	await c().until("the batch delivered by the wake", () => allChats.every((chat) => c().reportOf(projectId, chat)?.delivered?.by === "wake"));
	step("reports wake all: a batch of three wakes the orchestrator once, when all three have ended, with every report");

	// ---- failure: a batch with one failure among answers

	const failGates = [gate(), gate(), gate()];
	const failing = await c().tools(oc, `/tools ${JSON.stringify(failGates.map((g, n) => handOffCall(task(g, `fail-${n + 1}`), `Fail ${n + 1}`)))}`, 3);
	const failChats = failing.map((_, n) => titled(`Fail ${n + 1}`));
	const setFailure = await c().tool(oc, `/tool reports ${JSON.stringify({ action: "wake", chats: failChats, when: "failure" })}`);
	assert.match(setFailure.text, /are one batch: you will be woken only if one fails or is stopped, once/);
	failGates[0]!.open();
	await c().until("the first answered", () => c().reportOf(projectId, failChats[0]!)?.ended?.outcome === "answered");
	assert.equal(c().wakes(oc).length, 2, "an answer wakes nobody");
	await c().call("conversation.open", { id: failChats[1] });
	await c().until("the second working", () => c().conversations.get(failChats[1]!)?.state?.busy);
	await c().call("abort", { id: failChats[1] });
	const failWake = await c().woken(oc, 3);
	assert.equal(failWake, `pi² woke the agent: sub-chat ${failChats[0]} “Fail 1” answered; sub-chat ${failChats[1]} “Fail 2” stopped without answering`);
	assert.equal(c().reportOf(projectId, failChats[1]!)!.ended.outcome, "stopped");
	await c().call("conversation.open", { id: failChats[2] });
	await c().until("the third working", () => c().conversations.get(failChats[2]!)?.state?.busy);
	await c().call("abort", { id: failChats[2] });
	await c().until("the third ended", () => c().reportOf(projectId, failChats[2]!)?.ended?.outcome === "stopped");
	await c().until("nothing watched", () => c().watched(oc).length === 0);
	assert.equal(c().wakes(oc).length, 3, "the batch's later runs wake nobody");
	assert.equal(c().reportOf(projectId, failChats[2]!)!.delivered, null);
	const late = await c().tool(oc, '/tool reports {"action":"read"}');
	assert.match(late.text, new RegExp(`^Sub-chat ${failChats[2]} “Fail 3” stopped without an answer:`));
	step("reports wake failure: an answer wakes nobody, the first run stopped wakes with those before it, the later ones wake nobody");

	// ---- sub_chats wait takes a report that woke nobody

	const g2 = gate();
	const [quiet] = await c().tools(oc, `/tools ${JSON.stringify([handOffCall(task(g2, "quiet-answer"), "Quiet")])}`);
	const quietChat = quiet!.details.conversationId as number;
	g2.open();
	await c().until("ended, unread", () => c().ended(projectId, quietChat));
	const taken = await c().tool(oc, `/tool sub_chats ${JSON.stringify({ action: "wait", chats: [quietChat] })}`);
	assert.match(taken.text, /quiet-answer/);
	await c().until("delivered by the wait", () => c().reportOf(projectId, quietChat)?.delivered?.by === "wait");
	step("sub_chats with wait takes a report that woke nobody, once");

	// ---- The person's choice: reports.wake

	const g3 = gate();
	const [personal] = await c().tools(oc, `/tools ${JSON.stringify([handOffCall(task(g3, "person-chose"), "Person")])}`);
	const personalChat = personal!.details.conversationId as number;
	await assert.rejects(c().call("reports.wake", { projectId: "p-nothing", chats: [personalChat], when: "each" }), { message: "Unknown project: p-nothing" });
	await assert.rejects(c().call("reports.wake", { projectId, chats: [personalChat], when: "sometimes" }), { message: "when must be each, all, failure or never" });
	await assert.rejects(c().call("reports.wake", { projectId, chats: [], when: "each" }), { message: "chats must be a list of sub-chats' numbers" });
	await assert.rejects(c().call("reports.wake", { projectId, chats: [eachChat], when: "each" }), /has no run going now/);
	assert.deepEqual(await c().call("reports.wake", { projectId, chats: [personalChat], when: "each" }), {});
	g3.open();
	assert.equal(await c().woken(oc, 4), `pi² woke the agent: sub-chat ${personalChat} “Person” answered`);
	step("the person's reports.wake chooses for a run going now, and refuses what is not one");

	// ---- The project's switch on: as today

	await c().call("projects.set", { id: projectId, settings: { wakeOnReports: true } });
	const g4 = gate();
	const [today] = await c().tools(oc, `/tools ${JSON.stringify([handOffCall(task(g4, "switch-on"), "Switch")])}`);
	assert.match(today!.text, /is working on it\. Its answer will come to you as a message when it is done, waking you if you are not answering then;/);
	g4.open();
	assert.equal(await c().woken(oc, 5), `pi² woke the agent: sub-chat ${today!.details.conversationId} “Switch” answered`);
	step("with the project's switch on, a report wakes the orchestrator as today");

	// ---- An engine stopped and started again in the middle of a batch

	await c().call("projects.set", { id: projectId, settings: { wakeOnReports: false } });
	const restartGates = [gate(), gate()];
	const restarting = await c().tools(oc, `/tools ${JSON.stringify(restartGates.map((g, n) => handOffCall(task(g, `restart-${n + 1}`), `Restart ${n + 1}`)))}`, 2);
	const restartChats = restarting.map((_, n) => titled(`Restart ${n + 1}`));
	await c().tool(oc, `/tool reports ${JSON.stringify({ action: "wake", chats: restartChats, when: "all" })}`);
	restartGates[0]!.open();
	await c().until("the first ended", () => c().ended(projectId, restartChats[0]!));
	assert.ok(!Object.hasOwn(c().reportOf(projectId, restartChats[0]!)!, "pending"), "prepared text is not on the flat report event");
	const before = c().events.reports.projects[projectId].length;
	c().close();
	engine.kill("SIGTERM");
	await exited(engine);
	restartGates[1]!.open();
	engine = boot();
	client = await Client.attach(engine);
	await c().call("conversation.open", { id: oc });
	const restartWake = await c().woken(oc, 6);
	assert.equal(restartWake, `pi² woke the agent: ${restartChats.map((chat, n) => `sub-chat ${chat} “Restart ${n + 1}” answered`).join("; ")}`);
	await c().until("both delivered by the wake", () => restartChats.every((chat) => c().reportOf(projectId, chat)?.delivered?.by === "wake"));
	assert.equal(c().reports(projectId).length, before, "every report kept");
	assert.ok(
		c()
			.reports(projectId)
			.every((report) => report.ended !== null && report.delivered !== null),
		"none lost: each delivered once",
	);
	step("an engine stopped in the middle of a batch: the batch wakes once after the restart, and no report is lost");

	const last = c().reports(projectId).at(-1)!;
	assert.equal(JSON.stringify(last), JSON.stringify({ submissionId: last.submissionId, conversationId: last.conversationId, agentId: last.agentId, title: last.title, batch: last.batch, work: last.work, ended: last.ended, delivered: last.delivered }));
	assert.deepEqual(Object.keys(c().events.reports), ["event", "projects"]);
	const sqlite = new DatabaseSync(join(home, "session.sqlite"), { readOnly: true });
	try { assert.equal(sqlite.prepare("SELECT 1 FROM documents WHERE kind = ?").get(JSON.stringify("pi2.teams")), undefined); }
	finally { sqlite.close(); }
	step("a project that never had a team keeps the original reports wire shape and writes no Teams document");

	// ---- Real tracked runs, a seeded team, and a never-teamed neighbor.
	const stored = <T>(kind: string): T => {
		const db = new DatabaseSync(join(home, "session.sqlite"), { readOnly: true });
		try {
			const row = db.prepare("SELECT r.content FROM document_revisions r JOIN documents d ON d.id = r.document_id WHERE d.kind = ? AND d.retired_at IS NULL ORDER BY r.seq DESC LIMIT 1").get(JSON.stringify(kind));
			return JSON.parse(String(row!.content));
		} finally { db.close(); }
	};
	const restart = async (open: number[], patch?: [string, unknown]) => {
		c().close();
		engine.kill("SIGTERM");
		await exited(engine);
		if (patch !== undefined) {
			const [kind, value] = patch;
			const seed = new DatabaseSync(join(home, "session.sqlite"));
			try {
				const result = seed.prepare("UPDATE document_revisions SET content = ? WHERE kind = 'base' AND (document_id, seq) = (SELECT r.document_id, max(r.seq) FROM document_revisions r JOIN documents d ON d.id = r.document_id WHERE d.kind = ? AND d.retired_at IS NULL)").run(JSON.stringify(value), JSON.stringify(kind));
				assert.equal(result.changes, 1);
			} finally { seed.close(); }
		}
		engine = boot();
		client = await Client.attach(engine);
		for (const id of open) await c().call("conversation.open", { id });
	};
	const queue = () => stored<WakesDoc>("pi2.wakes").arrived;
	const list = (id: number) => c().tool(id, '/tool reports {"action":"list"}');
	const prepare = async (id: number, title: string, agent?: string) => {
		const result = await c().tool(id, `/tools ${JSON.stringify([handOffCall(`/ask Release ${title}?`, title, false, agent)])}`);
		assert.equal(result.isError, false, result.text);
		const chat = result.details.conversationId as number;
		const ask = await c().until(`question from ${title}`, () => c().events.inbox?.items.find((row: Event) => row.kind === "question" && row.conversationId === chat));
		return { chat, release: () => c().call("inbox.answer", { id: ask.id, text: `original-${title}` }) };
	};
	const limit = (id: string, dailySpend: number | null) => c().call("projects.set", { id, settings: { limits: { dailySpend, planShare: null } } });
	await c().call("projects.set", { id: projectId, settings: { wakeOnReports: true } });
	const flat = await prepare(oc, "FlatLimited");
	await limit(projectId, 0.01);
	await flat.release();
	await c().until("flat report ends unread", () => c().ended(projectId, flat.chat));
	assert.equal(c().reportOf(projectId, flat.chat)!.delivered, null);
	assert.equal(queue()[oc], undefined);
	const flatEvent = JSON.stringify(c().events.reports);
	const flatList = (await list(oc)).text;
	assert.match(flatList, /^Reports not read yet \(1\):\n- Sub-chat \d+ “FlatLimited” \(Worker\) answered at \d\d:\d\d\.\nreports with action read gives them\.\n\nThe project's daily spending limit holds report wakes for this conversation: the project has reached it, and it holds the whole project, whatever subscription its agents run on\. So no report wakes you now: they wait for you unread\.$/);
	assert.doesNotMatch(flatList, /\$|subscription \(|plan limit/, "no cost or subscription for a spending limit");

	const teamFolder = join(scratch, "teamed-project");
	mkdirSync(teamFolder);
	const { id: teamed, conversation: top } = await c().call("projects.create", { folder: teamFolder });
	const add = async (template: string) => (await c().call("projects.addAgent", { projectId: teamed, template })).id as string;
	const leadAgent = await add(lead), workerAgent = await add(worker);
	const topWorker = (await c().call("agents.save", { agent: { name: "Top Worker", access: "full", cwd: work } })).id as string;
	await add(topWorker);
	const { id: local } = await c().call("conversation.create", { agentId: leadAgent });
	await c().call("teams.setPreview", { on: true });
	const team = "t-00000000-0000-4000-8000-000000000001";
	const stalePin = "t-00000000-0000-4000-8000-000000000002";
	const row: Team = { id: team, projectId: teamed, above: teamed, lead: leadAgent, conversation: local, earlier: [], list: "above",
		withoutAsking: { ...defaultProjectSettings("new").withoutAsking, answerQuestions: false }, wakeAbove: false, madeBy: { kind: "person" }, createdAt: 1, updatedAt: 1 };
	const teams: TeamsDoc = { preview: { on: true, at: 1 }, projects: { [teamed]: {
		teams: { [team]: row, [stalePin]: { ...row, id: stalePin, conversation: null, removedAt: 1 } },
		members: { [leadAgent]: team, [workerAgent]: team }, news: {}, conversationTeams: { [local]: stalePin },
	} } };
	// As in teams.ts's fixture: no request makes a team yet. The lead's pin and its committed standing disagree.
	await restart([oc, local, top], ["pi2.teams", teams]);
	await c().call("projects.set", { id: teamed, settings: { wakeOnReports: true } });
	const saved = (chat: number) => stored<ReportsDoc>("pi2.reports").projects[teamed]?.find((row) => row.conversationId === chat);
	const held = async (chat: number, owner: number, isTop = false) => {
		const report = await c().until(`ended report for ${chat}`, () => saved(chat)?.ended ? saved(chat) : undefined);
		assert.equal(report.team, isTop ? undefined : team);
		assert.equal(report.delivered, null);
		const queued = () => queue()[owner]?.filter((item) => item.report === report.submissionId);
		await c().until(`report ${chat} held by the limit`, () => queued()?.some((item) => item.placementHold?.why === "limit"), 8_000);
		assert.equal(queued()?.length, 1, "the queue has only one copy of this run");
		return report;
	};
	const verifyWake = async (owner: number, n: number, chat: number, title: string) => {
		assert.equal(await c().woken(owner, n), `pi² woke the agent: sub-chat ${chat} “${title}” answered`);
		assert.match(c().items(owner, "assistant").at(-1)!.text, new RegExp(`original-${title}`));
		assert.equal(saved(chat)!.delivered?.by, "wake");
		assert.equal(saved(chat)!.delivered?.conversationId, owner);
		assert.equal(queue()[owner], undefined);
	};
	const run = await prepare(local, "LeadLimited");
	await limit(teamed, 0.01);
	await run.release();
	await held(run.chat, local);
	assert.equal(c().wakes(local).length, 0);
	assert.match((await list(local)).text, /“LeadLimited”.*; wake held by a project limit\./);
	// A later turn in the worker must not replace the tracked submission's answer.
	await c().call("conversation.open", { id: run.chat });
	await c().call("submit", { id: run.chat, text: "later-untracked-answer" });
	await c().until("the worker answered a later turn", () => c().idle(run.chat) && c().items(run.chat, "assistant").at(-1)?.text.includes("later-untracked-answer"));
	assert.equal(JSON.stringify(c().events.reports), flatEvent);
	assert.equal((await list(oc)).text, flatList);
	assert.equal(queue()[oc], undefined);
	const heldQueue = JSON.stringify(queue()[local]);
	await restart([oc, local, top]);
	assert.equal(JSON.stringify(queue()[local]), heldQueue, "the held arrival survives startup unchanged");
	assert.equal(c().wakes(local).length, 0);
	await limit(teamed, null);
	await verifyWake(local, 1, run.chat, "LeadLimited");
	step("a tracked report already held by a limit survives restart");
	step("real delegated sub-chat ends past limit; clearing it wakes its current lead once with that run's text");
	step("a never-teamed project's report event and limited list are byte-for-byte unchanged with a teamed neighbor");

	const readRun = await prepare(local, "LeadRead");
	const waitRun = await prepare(local, "LeadWait");
	const quietRun = await prepare(local, "NotQueued");
	await c().tool(local, `/tool reports ${JSON.stringify({ action: "wake", when: "all", chats: [readRun.chat, waitRun.chat] })}`);
	await c().tool(local, `/tool reports ${JSON.stringify({ action: "wake", when: "never", chats: [quietRun.chat] })}`);
	await limit(teamed, 0.01);
	await readRun.release();
	await c().until("the first text is prepared", () => saved(readRun.chat)?.pending, 8_000);
	assert.equal(queue()[local], undefined, "all waits for the rest of the batch even past a limit");
	await waitRun.release();
	await quietRun.release();
	await held(readRun.chat, local);
	await held(waitRun.chat, local);
	const watching = (chat: number) => Object.values(stored<WakesDoc>("pi2.wakes").watching).some((watch) => watch.submissionId === saved(chat)?.submissionId);
	await c().until("report that chose never is left unread", () => saved(quietRun.chat)?.ended && !watching(quietRun.chat));
	assert.match((await list(local)).text, /“NotQueued”.*; no wake queued\./);
	for (const [run, by, call] of [[readRun, "read", "reports"], [waitRun, "wait", "sub_chats"]] as const) {
		const tool = `/tool ${call} ${JSON.stringify({ action: by, chats: [run.chat] })}`;
		assert.match((await c().tool(local, tool)).text, /original-Lead(Read|Wait)/);
		assert.equal(saved(run.chat)!.delivered?.by, by);
		assert.doesNotMatch((await c().tool(local, tool)).text, /original-Lead(Read|Wait)/);
	}
	assert.equal(queue()[local], undefined);
	await limit(teamed, null);
	assert.equal(c().wakes(local).length, 1);
	step("read or wait takes held report before release, no later wake");

	const earlier = await prepare(local, "EarlierOwner");
	assert.equal(stored<TeamsDoc>("pi2.teams").projects[teamed]?.conversationTeams?.[earlier.chat], stalePin);
	const { conversation: fresh } = await c().call("teams.startFresh", { teamId: team, conversation: local, lead: leadAgent });
	await limit(teamed, 0.01);
	// Start fresh normally moves the watch too. Restore its earlier target to test that the watch isn't authority.
	const wakes = stored<WakesDoc>("pi2.wakes");
	const oldWatch = Object.values(wakes.watching).find((watch) => watch.submissionId === saved(earlier.chat)!.submissionId)!;
	oldWatch.conversationId = local;
	await restart([local, fresh, top], ["pi2.wakes", wakes]);
	await earlier.release();
	await held(earlier.chat, fresh);
	assert.equal(queue()[local], undefined);
	assert.equal(queue()[top], undefined);
	await limit(teamed, null);
	await verifyWake(fresh, 1, earlier.chat, "EarlierOwner");
	assert.equal(c().wakes(local).length, 1);
	assert.deepEqual(c().wakes(top), []);
	assert.deepEqual(c().reports(teamed), []);
	assert.ok(!(stored<ProjectsDoc>("pi2.projects").news[teamed] ?? []).some((item) => item.kind === "report"));
	step("earlier owner routes to current, not pin or top");

	let owner = fresh as number;
	for (const replace of [false, true]) {
		const suffix = replace ? "Fresh" : "Restart";
		const late = await prepare(owner, `Late${suffix}`);
		const last = await prepare(owner, `Last${suffix}`);
		const choice = await c().tool(owner, `/tool reports ${JSON.stringify({ action: "wake", when: "all", chats: [late.chat, last.chat] })}`);
		assert.match(choice.text, /can wake you separately later/);
		// Recover the cut between recording the earlier end and obtaining its text. Its demo question gates the text.
		const reports = stored<ReportsDoc>("pi2.reports");
		reports.projects[teamed]!.find((row) => row.conversationId === late.chat)!.ended = { at: Date.now(), outcome: "answered" };
		await restart([owner, top], ["pi2.reports", reports]);
		const n = c().wakes(owner).length;
		await last.release();
		await verifyWake(owner, n + 1, last.chat, `Last${suffix}`);
		assert.ok(watching(late.chat), "unprepared member still has its watch after the deciding wake");
		const earlier = owner;
		if (replace) {
			owner = (await c().call("teams.startFresh", { teamId: team, conversation: owner, lead: leadAgent })).conversation;
			const wakes = stored<WakesDoc>("pi2.wakes");
			Object.values(wakes.watching).find((watch) => watch.submissionId === saved(late.chat)!.submissionId)!.conversationId = earlier;
			await restart([earlier, owner, top], ["pi2.wakes", wakes]);
		} else await restart([owner, top]);
		assert.ok(watching(late.chat));
		if (replace) await limit(teamed, 0.01);
		await late.release();
		if (replace) {
			await held(late.chat, owner);
			assert.equal(queue()[earlier], undefined);
			await limit(teamed, null);
		}
		await verifyWake(owner, replace ? 1 : n + 2, late.chat, `Late${suffix}`);
		assert.ok(!watching(late.chat));
		if (replace) assert.equal(c().wakes(earlier).length, n + 1);
		step(`late batch member keeps its watch after the deciding wake and gives once after ${replace ? "Start Fresh and restart" : "restart"}`);
	}

	const prior = await prepare(owner, "BeforeFailure");
	const failed = await prepare(owner, "FirstFailure");
	const after = await prepare(owner, "AfterFailure");
	await c().tool(owner, `/tool reports ${JSON.stringify({ action: "wake", when: "failure", chats: [prior.chat, failed.chat, after.chat] })}`);
	const n = c().wakes(owner).length;
	await prior.release();
	await c().until("prepared earlier answer", () => saved(prior.chat)?.pending, 8_000);
	assert.equal(queue()[owner], undefined);
	await c().call("abort", { id: failed.chat });
	assert.equal(await c().woken(owner, n + 1), `pi² woke the agent: sub-chat ${prior.chat} “BeforeFailure” answered; sub-chat ${failed.chat} “FirstFailure” stopped without answering`);
	await c().call("abort", { id: after.chat });
	await c().until("later failure deliberately not queued", () => saved(after.chat)?.ended && !watching(after.chat), 8_000);
	assert.equal(saved(after.chat)!.delivered, null);
	assert.equal(queue()[owner], undefined);
	assert.equal(c().wakes(owner).length, n + 1);
	step("failure below the top wakes once with the prepared earlier answer and leaves later runs unread");

	for (const road of ["cancel", "choice", "Undo"] as const) {
		const a = await prepare(owner, `Prepared${road}`);
		const b = await prepare(owner, `Departing${road}`);
		const chosen = await c().tool(owner, `/tool reports ${JSON.stringify({ action: "wake", when: "all", chats: [a.chat, b.chat] })}`);
		assert.equal(chosen.isError, false, chosen.text);
		const before = c().wakes(owner).length;
		await a.release();
		await c().until("the earlier text is prepared", () => saved(a.chat)?.pending, 8_000);
		assert.equal(queue()[owner], undefined);
		if (road === "cancel") {
			const watch = Object.values(stored<WakesDoc>("pi2.wakes").watching).find((watch) => watch.submissionId === saved(b.chat)!.submissionId)!;
			await c().call("wakes.cancel", { conversationId: owner, key: watch.key });
		} else if (road === "choice") {
			const change = await c().tool(owner, `/tool reports ${JSON.stringify({ action: "wake", when: "never", chats: [b.chat] })}`);
			assert.equal(change.isError, false, change.text);
		} else await c().call("changes.undo", { id: chosen.details.change });
		await c().until(`${road} released the prepared sibling`, () => saved(a.chat)?.delivered?.by === "wake", 8_000);
		await verifyWake(owner, before + 1, a.chat, `Prepared${road}`);
		assert.equal(saved(b.chat)!.ended, null, "the departure does not wait for the other run to end");
		await b.release();
		if (road === "Undo") await verifyWake(owner, before + 2, b.chat, `Departing${road}`);
		else {
			await c().until("the departed member ended unread", () => saved(b.chat)?.ended && !watching(b.chat), 8_000);
			assert.equal(saved(b.chat)!.delivered, null);
			assert.equal(c().wakes(owner).length, before + 1);
		}
		step(`${road} of a member releases the prepared sibling without waiting for that member's end`);
	}

	const topRun = await prepare(top, "TopLimited", "Top Worker");
	await limit(teamed, 0.01);
	await topRun.release();
	await held(topRun.chat, top, true);
	assert.equal(c().wakes(top).length, 0);
	const topList = (await list(top)).text;
	assert.match(topList, /“TopLimited”.*; wake held by a project limit\./);
	assert.doesNotMatch(topList, /no report wakes you now/);
	await limit(teamed, null);
	await verifyWake(top, 1, topRun.chat, "TopLimited");
	step("teams-on top gets its real report once on limit clear");

	const topWait = await prepare(top, "TopWait", "Top Worker");
	await limit(teamed, 0.01);
	await topWait.release();
	await held(topWait.chat, top, true);
	assert.match((await c().tool(top, `/tool sub_chats ${JSON.stringify({ action: "wait", chats: [topWait.chat] })}`)).text, /original-TopWait/);
	assert.equal(saved(topWait.chat)!.delivered?.by, "wait");
	await limit(teamed, null);
	assert.equal(queue()[top], undefined);
	assert.equal(c().wakes(top).length, 1);
	step("a wait takes a held top report without a later wake");

	let freshTop = top;
	for (const [id, pid, agent, suffix] of [[oc, projectId, "Worker", "Flat"], [top, teamed, "Top Worker", "Top"]] as const) {
		await c().call("conversation.open", { id });
		if (id === oc) {
			assert.equal(JSON.stringify(c().reports(projectId)), JSON.stringify(JSON.parse(flatEvent).projects[projectId]));
			assert.equal((await list(oc)).text, flatList);
			await limit(projectId, null);
			assert.equal(c().wakes(oc).length, 6);
			assert.equal(queue()[oc], undefined);
			assert.equal(c().reportOf(projectId, flat.chat)!.delivered, null);
		}
		const late = await prepare(id, `Late${suffix}`, agent);
		const last = await prepare(id, `Last${suffix}`, agent);
		await c().tool(id, `/tool reports ${JSON.stringify({ action: "wake", when: "all", chats: [late.chat, last.chat] })}`);
		// Simulate a committed end while the text lookup has not finished. Startup must not wait for that text to queue the sibling.
		const reports = stored<ReportsDoc>("pi2.reports");
		const lateRow = reports.projects[pid]!.find((row) => row.conversationId === late.chat)!;
		lateRow.ended = { at: Date.now(), outcome: "answered" };
		await restart([id], ["pi2.reports", reports]);
		const n = c().wakes(id).length;
		if (id === top) await limit(teamed, 0.01);
		await last.release();
		const stillWatched = () => Object.values(stored<WakesDoc>("pi2.wakes").watching).some((watch) => watch.submissionId === lateRow.submissionId);
		let recipient: number = id;
		if (id === top) {
			await held(last.chat, top, true);
			recipient = freshTop = (await c().call("projects.startFresh", { id: teamed })).conversation;
			await c().call("conversation.open", { id: recipient });
			await held(last.chat, recipient, true);
			assert.match((await c().tool(recipient, `/tool reports ${JSON.stringify({ action: "read", chats: [last.chat] })}`)).text, /original-LastTop/);
			assert.equal(saved(last.chat)!.delivered?.by, "read");
			assert.equal(saved(last.chat)!.delivered?.conversationId, recipient);
		} else assert.match(await c().woken(id, n + 1), /“LastFlat” answered/);
		assert.ok(stillWatched(), "only the member whose text was ready could lose its watch");
		const wakes = stored<WakesDoc>("pi2.wakes");
		// As if recovery still had the earlier watch target. It is not authority for the teams-on retry.
		Object.values(wakes.watching).find((watch) => watch.submissionId === lateRow.submissionId)!.conversationId = id;
		await restart([...new Set([id, recipient])], ["pi2.wakes", wakes]);
		await late.release();
		if (id === top) {
			await held(late.chat, recipient, true);
			assert.equal(queue()[top], undefined);
			await limit(teamed, null);
			await verifyWake(recipient, 1, late.chat, "LateTop");
			assert.equal(c().wakes(top).length, n);
		} else assert.match(await c().woken(id, n + 2), /“LateFlat” answered/);
		assert.ok(!stillWatched());
		step(`${suffix} top: late batch member survives restart and wakes once${id === top ? " at the fresh top, without repeating the read sibling" : ""}`);
	}

	for (const [id, pid, agent, suffix] of [[oc, projectId, "Worker", "Flat"], [freshTop, teamed, "Top Worker", "Top"]] as const) {
		await c().call("conversation.open", { id });
		const row = (chat: number) => stored<ReportsDoc>("pi2.reports").projects[pid]!.find((row) => row.conversationId === chat)!;
		const watch = (chat: number) => Object.values(stored<WakesDoc>("pi2.wakes").watching).find((watch) => watch.submissionId === row(chat).submissionId);
		const choose = (when: ReportWake, chats: number[]) => c().tool(id, `/tool reports ${JSON.stringify({ action: "wake", when, chats })}`);
		await c().call("projects.set", { id: pid, settings: { wakeOnReports: true } });
		for (const road of ["Choice", "Cancel", "Undo", "Failure"] as const) {
			const aTitle = `Surviving${road}${suffix}`, bTitle = `Departing${road}${suffix}`;
			const a = await prepare(id, aTitle, agent), b = await prepare(id, bTitle, agent);
			const picked = await choose(road === "Failure" ? "failure" : "all", [a.chat, b.chat]);
			assert.equal(picked.isError, false, picked.text);
			const n = c().wakes(id).length;
			await a.release();
			await c().until("the old batch has prepared A", () => row(a.chat).pending);
			assert.ok(watch(a.chat));
			assert.equal(queue()[id], undefined);
			if (road === "Choice") assert.equal((await choose("each", [b.chat])).isError, false);
			else if (road === "Undo") await c().call("changes.undo", { id: picked.details.change });
			else await c().call("wakes.cancel", { conversationId: id, key: watch(b.chat)!.key });
			const givesA = road !== "Failure", givesB = road === "Choice" || road === "Undo";
			assert.equal(row(a.chat).pending, undefined, `${road} settles A in the choice commit, without B ending or an engine restart`);
			assert.equal(watch(a.chat), undefined);
			assert.equal(row(b.chat).ended, null);
			if (givesA) assert.equal(await c().woken(id, n + 1), `pi² woke the agent: sub-chat ${a.chat} “${aTitle}” answered`);
			else assert.equal(row(a.chat).delivered, null);
			if (road === "Choice" || road === "Failure") await restart([oc, freshTop]);
			assert.equal(watch(a.chat), undefined, "startup has no old watch to retry");
			if (road === "Failure") await c().call("abort", { id: b.chat });
			else await b.release();
			if (givesB) assert.equal(await c().woken(id, n + 2), `pi² woke the agent: sub-chat ${b.chat} “${bTitle}” answered`);
			else {
				await c().until("the cancelled run ends unread", () => row(b.chat).ended);
				assert.equal(watch(b.chat), undefined);
				assert.equal(row(b.chat).delivered, null);
				if (!givesA) {
					assert.equal(row(b.chat).ended?.outcome, "stopped");
					assert.match((await c().tool(id, `/tool reports ${JSON.stringify({ action: "read", chats: [a.chat] })}`)).text, new RegExp(`original-${aTitle}`));
					assert.equal(row(a.chat).delivered?.by, "read");
				}
				assert.equal(c().wakes(id).length, n + Number(givesA));
			}
			step(`${suffix} top: ${road} settles the old batch at the change, not on restart`);
		}
	}

	for (const mode of ["failure", "all"] as const) {
		const oldTop = freshTop;
		const title = `Pruned-${mode}`;
		const b = await prepare(oldTop, `${title}-B`, "Top Worker");
		const currentTop = freshTop = (await c().call("projects.startFresh", { id: teamed })).conversation as number;
		await c().call("conversation.open", { id: currentTop });
		const a = await prepare(currentTop, `${title}-A`, "Top Worker");
		const third = await prepare(currentTop, `${title}-C`, "Top Worker");
		const picked = await c().tool(currentTop, `/tool reports ${JSON.stringify({ action: "wake", when: mode, chats: [a.chat, b.chat, third.chat] })}`);
		assert.equal(picked.isError, false, picked.text);
		assert.match(picked.text, /are one batch/);
		const batch = saved(a.chat)!.batch;
		assert.ok(batch && saved(b.chat)!.batch === batch && saved(third.chat)!.batch === batch);
		const earlier = () => stored<ProjectsDoc>("pi2.projects").projects[teamed]!.earlier;
		assert.ok(earlier().includes(oldTop));
		await limit(teamed, 0.01);
		await a.release();
		await c().until("A is prepared in the batch", () => saved(a.chat)?.pending);
		if (mode === "all") {
			await third.release();
			await c().until("C is prepared while B is still owned", () => saved(third.chat)?.pending);
		}
		assert.equal(queue()[currentTop], undefined);
		await c().call("conversation.delete", { id: oldTop });
		await c().until("B's deleted parent is pruned from earlier", () => !earlier().includes(oldTop));
		const library = stored<{ conversations: Record<string, Meta> }>("pi2.library").conversations;
		assert.equal(library[oldTop]?.deleted, true);
		assert.equal(library[b.chat]?.parent, oldTop);
		assert.ok(watching(b.chat), "B's live watch moved with Start Fresh");
		await c().call("abort", { id: b.chat });
		await c().until("B ends and loses its watch", () => saved(b.chat)?.ended && !watching(b.chat));
		assert.equal(saved(b.chat)!.delivered, null);
		if (mode === "failure") {
			assert.ok(saved(a.chat)?.pending, "B is not an eligible failure");
			assert.equal(queue()[currentTop], undefined);
			await c().call("abort", { id: third.chat });
			await c().until("C's failure settlement finished", () => saved(third.chat)?.ended && !watching(third.chat));
		}
		const expected = [saved(a.chat)!.submissionId, saved(third.chat)!.submissionId];
		assert.deepEqual(queue()[currentTop]?.map((item) => item.report) ?? [], expected,
			mode === "failure" ? "C, not B, decides the surviving failure batch" : "B's departure queues both prepared siblings in the same commit");
		assert.equal(queue()[oldTop], undefined);
		if (mode === "failure") {
			await restart([currentTop]);
			assert.deepEqual(queue()[currentTop]?.map((item) => item.report), expected);
		}
		await limit(teamed, null);
		assert.equal(await c().woken(currentTop, 1), `pi² woke the agent: sub-chat ${a.chat} “${title}-A” answered; sub-chat ${third.chat} “${title}-C” ${mode === "failure" ? "stopped without answering" : "answered"}`);
		assert.match(c().items(currentTop, "assistant").at(-1)!.text, new RegExp(`original-${title}-A`));
		const delivered = [a, third].map(({ chat }) => saved(chat)!.delivered);
		assert.ok(delivered.every((one) => one?.by === "wake" && one.conversationId === currentTop));
		if (mode === "failure") {
			await restart([currentTop]);
			assert.doesNotMatch((await list(currentTop)).text, new RegExp(`${title}-[ABC]`));
			assert.deepEqual([a, third].map(({ chat }) => saved(chat)!.delivered), delivered);
		}
		assert.equal(c().wakes(currentTop).length, 1);
		assert.equal(saved(b.chat)!.delivered, null);
		assert.deepEqual([a, b, third].map(({ chat }) => watching(chat)), [false, false, false]);
		assert.equal(queue()[currentTop], undefined);
		step(`teams-on top: ${mode} excludes a run whose earlier parent was deleted and pruned, and delivers A and C once`);
	}

	for (const [operation, mode] of [["archive", "all"], ["archive", "failure"], ["delete", "all"]] as const) {
		const title = `${operation}-${mode}`;
		const a = await prepare(freshTop, `${title}-A`, "Top Worker");
		const b = await prepare(freshTop, `${title}-B`, "Top Worker");
		const picked = await c().tool(freshTop, `/tool reports ${JSON.stringify({ action: "wake", when: mode, chats: [a.chat, b.chat] })}`);
		assert.equal(picked.isError, false, picked.text);
		await a.release();
		await c().until("A's report is prepared", () => saved(a.chat)?.pending);
		assert.equal(queue()[freshTop], undefined);
		assert.equal(saved(b.chat)?.ended, null);
		assert.ok(watching(a.chat) && watching(b.chat));
		const n = c().wakes(freshTop).length;
		await c().call(`conversation.${operation}`, { id: freshTop });
		assert.equal(saved(a.chat)?.pending, undefined, "putting the destination away clears prepared text in its commit");
		assert.ok(!watching(a.chat) && !watching(b.chat));
		// Archive cleanup may already have stopped B; both orders must leave its report unread.
		await c().call("abort", { id: b.chat });
		await c().until("B's report settled with its destination put away", () => saved(b.chat)?.ended);
		assert.equal(saved(b.chat)?.ended?.outcome, "stopped");
		if (operation === "archive") await c().call("conversation.unarchive", { id: freshTop });
		await restart(operation === "archive" ? [freshTop] : []);
		assert.ok(!watching(a.chat) && !watching(b.chat));
		assert.equal(queue()[freshTop], undefined);
		assert.equal(saved(a.chat)?.delivered, null);
		assert.equal(saved(b.chat)?.delivered, null);
		if (operation === "archive") {
			assert.equal(c().wakes(freshTop).length, n);
			assert.match((await c().tool(freshTop, `/tool reports ${JSON.stringify({ action: "read", chats: [a.chat] })}`)).text, new RegExp(`original-${title}-A`));
			assert.match((await c().tool(freshTop, `/tool reports ${JSON.stringify({ action: "read", chats: [b.chat] })}`)).text, /stopped without an answer/);
			assert.equal(c().wakes(freshTop).length, n);
		}
		step(`${operation} of the current teamed top cancels ${mode} before anything arrives, including across restart`);
	}

	console.log("PASS");
	passed = true;
} finally {
	writeFileSync(all, "");
	client?.close();
	if (running(engine)) {
		engine.kill("SIGTERM");
		await Promise.race([exited(engine), new Promise((resolve) => setTimeout(resolve, 8_000))]);
		await stop(engine, "SIGKILL");
	}
	if (!passed && existsSync(engineLog)) process.stderr.write(readFileSync(engineLog, "utf8"));
	rmSync(home, { recursive: true, force: true });
	rmSync(scratch, { recursive: true, force: true });
	try {
		while (true) execFileSync("/usr/bin/security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE], { stdio: "ignore" });
	} catch {
		// None left.
	}
}
process.exit(0);
