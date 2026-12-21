// One conversation with a project's orchestrator, what it is told of the project, and Start fresh (#466;
// docs/projects.md 6.1 and 6.3 to 6.6).
//
// First the catch-up's room and the state block's words alone. Then a real engine on a throwaway data folder, driven
// over its socket with the demo model: a conversation in no project, told the same prompt and given the same context,
// byte for byte, before the project is made and after everything below; a project whose orchestrator's first
// context begins with the state block; a turn with no news that adds nothing; ten finished reports given once in one
// catch-up, whose cost in tokens is printed; the person writing to a sub-chat, told at the orchestrator's next turn
// without waking it; a summary that ends with the state block and clears no news; Start fresh refused while the
// orchestrator answers, has a message queued or waits on the person, then made, with what was pending moved and the old
// conversation readable and taking no messages; the fresh conversation's first context (the rules, the notes and the
// state, and nothing of the old one); `sub_chats` and `delegate` reaching the earlier conversation's sub-chats; an answer
// to a question asked in the earlier one; a new orchestrator; `lastWords`, `lastLine`, `library`'s `orchestrator` and
// the conversation state's `project`.

import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { BACKGROUND_CONTEXT, type Context, withCancel } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { type ConversationId, createRegistry, defineDoc, defineTask, GenerationTask, Harness, type HarnessSettings, InboxDoc, LiveDoc, ReadAfterWrite, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Transaction } from "../node_modules/@earendil-works/pi-durable/dist/session/transaction.js";
import type { Host } from "../src/extensions.ts";
import type { Engine } from "../src/features.ts";
import { claim, GONE, needs, Needs, needsIn, personOnlyStateCardsIn, type StoredNeed, withdrawNeed } from "../src/needs.ts";
import type { CardOrigin } from "../src/needstree.ts";
import { CATCH_UP_ROOM, catchUp, type CountedTeamUnderRow, formatLegacyTeamNews, formatTeamHandoffs, formatTeamNeeds, formatTeamReports, formatTeamUnder, formatTeamWork, formatTeamWorking, NEWS_KEPT, packTeamCatchUp, projectTeamNeeds, type ResolvedLegacyTeamNewsId, type StateSnapshot, stateText, type TeamCardNeedEvidence, type TeamCatchUpLine, teamHandoffsIn, type TeamHandoffRow, teamLiveInboxNeedsIn, teamNeedsIn, type TeamNeedRow, type TeamOrdinaryNeedEvidence, teamOrdinaryNeedsIn, teamReportsIn, type TeamReportRow, teamUnderIn, type TeamUnderRow, teamWorkIn, teamWorkingIn, teamWorkingPlacementIdentityIn, type TeamWorkingRow, type TeamWorkSnapshot } from "../src/orchestrator.ts";
import { type News, Projects } from "../src/projects.ts";
import { type Report, Reports } from "../src/reports.ts";
import { Agents, ALLOWED_BY_EVERYTHING, Inbox, type InboxItem, Library, type Meta } from "../src/state.ts";
import { addTeamNews, isWatcher, pinTeamIn, putMember, putTeam, recordOutsideTextIn, storedTeamIn, Teams, wireWatcher, type WorkRef } from "../src/teams.ts";
import { type Handoff, Handoffs, recordTeamCallIn, TeamCallReceipts } from "../src/teamtool.ts";
import { teamArrival } from "../src/teamwake.ts";
import { TeamWork, resolveLocalWorkItemIn } from "../src/teamwork.ts";
import { wakeTargetIn } from "../src/wakeadmission.ts";
import { teamWatcherProofIn, topWatcherProofIn } from "../src/watchers.ts";
import { Wakeups } from "../src/wakeups.ts";
import { Wakes } from "../src/wakes.ts";
import { Work, type WorkItem } from "../src/work.ts";
import { EngineClient, exited, leaveOut, running, standInApp, stop, testKeychain } from "./patience.ts";
import { lead, otherLead, otherTeam, otherTeamFixture, projectId, projectIn, team, teamFixture, teamIn, top, withWakeStore } from "./wakefixtures.ts";

function step(name: string): void {
	console.log(`ok  ${name}`);
}

// ---- The catch-up's room, and the state block's words, alone

{
	const piece = (n: number, text = `Change ${n}.`, keep = false): News => ({ id: `w${n}`, at: n, kind: keep ? "message" : "change", text, ref: String(n), ...(keep ? { keep: true as const } : {}) });
	const ten = Array.from({ length: 10 }, (_, n) => piece(n + 1));
	const all = catchUp(ten);
	assert.deepEqual(
		all.given.map((news) => news.id),
		ten.map((news) => news.id),
	);
	assert.equal(all.text, ["[pi² — what changed in the project since your last turn]", ...ten.map((news) => `- ${news.text}`)].join("\n"));
	assert.equal(all.cleared.size, 10);
	// More than the room: every piece with keep goes in, then the newest of the rest; what does not fit waits.
	const long = Array.from({ length: 60 }, (_, n) => piece(n + 1, `Change ${n + 1}: ${"x".repeat(100)}`));
	const kept = piece(61, `The person wrote to Forge in sub-chat 3: “${"y".repeat(300)}”`, true);
	const crowded = [kept, ...long];
	const some = catchUp(crowded);
	assert.ok(some.text.length <= CATCH_UP_ROOM, `${some.text.length}`);
	assert.ok(some.given.includes(kept), "a message the person wrote is never left out");
	assert.ok(some.given.length < crowded.length);
	assert.ok(some.given.some((news) => news.id === "w60") && !some.given.some((news) => news.id === "w1"), "the newest go in first");
	assert.match(some.text, new RegExp(`\\n…and ${crowded.length - some.given.length} more, given at your next turn; reports and work list them now\\.$`));
	assert.equal(some.cleared.size, some.given.length, "what was not given stays");
	// Past NEWS_KEPT pieces without keep, the oldest go and are counted.
	const many = [...Array.from({ length: NEWS_KEPT + 40 }, (_, n) => piece(n + 1)), piece(9_999, "Kept.", true)];
	const counted = catchUp(many);
	assert.match(counted.text, /\n\(and 40 older changes not listed\)/);
	assert.ok(!counted.given.some((news) => Number(news.id.slice(1)) <= 40));
	assert.ok(["w1", "w40"].every((id) => counted.cleared.has(id)), "those dropped leave the news too");
	assert.ok(counted.given.some((news) => news.id === "w9999"));
	step("a catch-up holds every message the person wrote, then the newest of the rest within 4,000 characters; past 200 the oldest go, counted");

	const at = new Date(2026, 10, 19, 14, 20).getTime();
	const none: StateSnapshot = { at, working: [], needs: [], reports: [], work: { counts: {}, held: [] }, messages: [] };
	assert.equal(stateText(none), ["[pi² — the project as it stands, 19 November 14:20]", "Working now: none.", "Under Needs you: none.", "Reports not read: none.", "Work: none."].join("\n"));
	const busy: StateSnapshot = {
		at,
		working: [
			{ chat: 14, agent: "Forge", title: "Fix login", since: new Date(2026, 10, 19, 13, 40).getTime(), limitUntil: null },
			{ chat: 16, agent: "Scout", title: "Docs", since: at, limitUntil: new Date(2026, 10, 19, 15, 30).getTime() },
		],
		needs: [{ id: "n12", kind: "decision", line: "n12 decision “Merge now or after the release?”", conversation: 1 }],
		reports: [{ chat: 15, agent: "Scout", title: "Tests", outcome: "failed", at: new Date(2026, 10, 19, 14, 10).getTime() }],
		work: { counts: { open: 12, in_progress: 3 }, held: [{ id: 28, title: "", state: "in_progress", agent: "Forge" }] },
		messages: ["The person wrote to Forge in sub-chat 14: “Use the new endpoint instead.”"],
	};
	assert.equal(
		stateText(busy),
		[
			"[pi² — the project as it stands, 19 November 14:20]",
			"Working now: sub-chat 14 “Fix login” (Forge, since 13:40); sub-chat 16 “Docs” (Scout, waiting for its provider's limit until 15:30).",
			"Under Needs you: n12 decision “Merge now or after the release?”.",
			"Reports not read: sub-chat 15 “Tests” (Scout) failed at 14:10.",
			"Work: 12 open, 3 in progress. In progress: #28 Forge.",
			"The person wrote to Forge in sub-chat 14: “Use the new endpoint instead.”",
		].join("\n"),
	);
	const crowd = { ...none, working: Array.from({ length: 33 }, (_, n) => ({ chat: n + 1, agent: "W", title: "T", since: at, limitUntil: null })) };
	assert.match(stateText(crowd), /; and 3 more; sub_chats lists them\.\n/);
	step("the state block says none for each empty part, and lists whole up to 30 entries");
}

// ---- Inert state formatting below the top, from already proved rows (15.11)

{
	const at = (hour: number, minute: number) => new Date(2026, 10, 19, hour, minute).getTime();
	const prose = "DO NOT SHOW: title, display name, report, question or proposal text";
	const working = Object.freeze([
		Object.freeze({ conversation: 14, agent: "a1", since: at(13, 40), limitUntil: null, title: prose, name: prose }),
		Object.freeze({ conversation: 7, agent: "a-Mixed_2", since: at(13, 50), limitUntil: at(15, 30), error: prose }),
	]);
	const reports = Object.freeze([
		Object.freeze({ conversation: 15, at: at(14, 10), outcome: "failed", text: prose }),
		Object.freeze({ conversation: 15, at: at(14, 20), outcome: "answered", title: prose }),
		Object.freeze({ conversation: 5, at: at(14, 25), outcome: "stopped", agent: prose }),
	] as const satisfies readonly (TeamReportRow & Record<string, unknown>)[]);
	const under = Object.freeze([
		Object.freeze({ teamId: "t-123", state: "idle", needs: 1, proposals: 3, name: prose }),
		Object.freeze({ teamId: "t-001", state: "paused", needs: 0, proposals: 0, text: prose }),
		Object.freeze({ teamId: "t-012", state: "working", needs: 2, proposals: 1 }),
		Object.freeze({ teamId: "t-004", state: "waiting", needs: 1, proposals: 0 }),
	] as const satisfies readonly (CountedTeamUnderRow & Record<string, unknown>)[]);

	assert.equal(formatTeamWorking([]), "Working now: none.");
	assert.equal(formatTeamReports([]), "Reports not read: none.");
	assert.equal(formatTeamUnder([]), "Under: none.");
	assert.equal(formatTeamWorking(working), "Working now: conversation 14 (agent a1), since 13:40; conversation 7 (agent a-Mixed_2), held by a provider limit until 15:30.");
	assert.equal(formatTeamReports(reports), "Reports not read: sub-chat 15 failed at 14:10; sub-chat 15 answered at 14:20; sub-chat 5 was stopped at 14:25.");
	assert.equal(formatTeamUnder(under), [
		"Team t-123: idle; 1 needs the person; 3 proposals waiting.",
		"Team t-001: paused; 0 need the person; 0 proposals waiting.",
		"Team t-012: working; 2 need the person; 1 proposal waiting.",
		"Team t-004: waiting; 1 needs the person; 0 proposals waiting.",
	].join("\n"));

	const { teamId, state, needs, proposals } = under[0];
	const incomplete = [
		{ teamId, state, needs }, { teamId, state, proposals },
		{ teamId, state: "unknown", needs, proposals },
		...[null, "0", -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].flatMap((invalid) => [
			{ teamId, state, needs: invalid, proposals }, { teamId, state, needs, proposals: invalid },
		]),
	] as unknown as CountedTeamUnderRow[];
	assert.equal(formatTeamUnder(incomplete), undefined, "unknown evidence is not an empty part or a row with invented counts");
	assert.equal(formatTeamUnder([...incomplete, ...under]), formatTeamUnder(under));
	const noOutcome = { conversation: 2, at: at(14, 10), outcome: prose } as unknown as TeamReportRow;
	assert.equal(formatTeamReports([noOutcome]), undefined, "an unrecognized outcome is not 'was stopped'");
	const noLimitEvidence = { conversation: 2, agent: "a2", since: at(14, 10) } as TeamWorkingRow;
	assert.equal(formatTeamWorking([noLimitEvidence]), undefined, "an unproved limit field is not a proved absence of a limit");

	// Given order is creation order, not id order. Only eligible rows count toward either side of the cap.
	const ids = Array.from({ length: 33 }, (_, i) => 99 - i);
	const runs = ids.map((conversation) => ({ ...working[0]!, conversation }));
	const unread = ids.map((conversation) => ({ ...reports[0], conversation }));
	const children = ids.map((id) => ({ ...under[0], teamId: `t-${id}` }));
	const first = ids.slice(0, 30);
	const runText = `Working now: ${first.map((id) => `conversation ${id} (agent a1), since 13:40`).join("; ")}`;
	const reportText = `Reports not read: ${first.map((id) => `sub-chat ${id} failed at 14:10`).join("; ")}`;
	const underText = first.map((id) => `Team t-${id}: idle; 1 needs the person; 3 proposals waiting.`).join("\n");
	assert.equal(formatTeamWorking(runs.slice(0, 30)), `${runText}.`);
	assert.equal(formatTeamWorking([noLimitEvidence, ...runs]), `${runText}; and 3 more.`);
	assert.equal(formatTeamReports(unread.slice(0, 30)), `${reportText}.`);
	assert.equal(formatTeamReports([...unread.slice(0, 29), noOutcome, ...unread.slice(29)]), `${reportText}; and 3 more.`);
	assert.equal(formatTeamUnder(children.slice(0, 30)), underText);
	assert.equal(formatTeamUnder([...children.slice(0, 31), ...incomplete]), `${underText}\nand 1 more.`);
	assert.equal(formatTeamUnder([...children, ...incomplete]), `${underText}\nand 3 more.`);
	step("team state parts format ordered ids and proved statuses only, with an exact eligible remainder after 30");
}

{
	const list = "pi2:t-123", parentList = "pi2:p-321", repo = "gh:Example/Exact.repo";
	const prose = "DO NOT SHOW: work title, holder name, or hand-off thread\nHand-offs: invented";
	const counts = Object.freeze({ blocked: 1, waiting: 7, open: 12, in_progress: 3, done: 99 });
	const held = (number: number, state: TeamWorkSnapshot["held"][number]["state"], agent: string | null) => Object.freeze({
		ref: Object.freeze({ list, number, title: prose }), state, agent, title: prose, holderName: prose, notes: [prose],
	});
	const items = [held(2, "waiting", "a-Exact_1"), held(9, "blocked", null), held(10, "in_progress", "a2")];
	const work = Object.freeze({ list, counts, held: items, description: prose });
	Object.freeze(items);
	const workCounts = `Work on ${list}: 12 open, 3 in progress, 7 waiting, 1 blocked.`;
	assert.equal(formatTeamWork(), undefined);
	assert.equal(formatTeamWork({ list, counts: { open: 0, in_progress: 0, waiting: 0, blocked: 0 }, held: [] }),
		`Work on ${list}: 0 open, 0 in progress, 0 waiting, 0 blocked. Held: none.`);
	assert.equal(formatTeamWork({ ...work, list: parentList, held: [{ ...items[0]!, ref: { list: parentList, number: 2 } }] }),
		`Work on ${parentList}: 12 open, 3 in progress, 7 waiting, 1 blocked. Held: ${parentList} #2 (waiting, agent a-Exact_1).`);
	const workText = `${workCounts} Held: ${list} #2 (waiting, agent a-Exact_1); ${list} #9 (blocked, nobody); ${list} #10 (in progress, agent a2).`;
	assert.equal(formatTeamWork(work), workText, "keep the supplied order across held states and use the exact holder id");
	for (const invalid of [undefined, null, {}, { ...counts, open: "12" }, { ...counts, in_progress: NaN },
		{ ...counts, waiting: -1 }, { ...counts, blocked: 1.5 }, { ...counts, open: Number.MAX_SAFE_INTEGER + 1 }]) {
		assert.equal(formatTeamWork({ ...work, counts: invalid } as TeamWorkSnapshot), undefined, "never derive or fill in unknown counts");
	}
	for (const invalid of [undefined, "API", `${list}\n`, ` ${list}`, "pi2:API", "gh:example/..", prose]) {
		assert.equal(formatTeamWork({ ...work, list: invalid } as TeamWorkSnapshot), undefined, "never use an alias or prose as a list id");
	}
	assert.equal(formatTeamWork({ list, counts } as unknown as TeamWorkSnapshot), workCounts, "missing held evidence is not a proved empty list");
	const badHeld = [null, {}, { ...items[0], agent: undefined }, { ...items[0], agent: prose }, { ...items[0], state: "open" },
		{ ...items[0], ref: { list: parentList, number: 2 } }, { ...items[0], ref: { list, number: 0 } },
		{ ...items[0], ref: { list, number: "2" } }, { ...items[0], ref: undefined }] as TeamWorkSnapshot["held"];
	assert.equal(formatTeamWork({ ...work, held: badHeld }), workCounts, "unformattable rows neither become held details nor change the counts");
	assert.equal(formatTeamWork({ ...work, held: [...badHeld, ...items] }), workText);

	const handoff = (id: string, from = "t-123", to = "t-456", state: TeamHandoffRow["state"] = "open", refs: WorkRef[] = []) => {
		Object.freeze(refs);
		return Object.freeze({ id, from, to, state, refs, title: prose, text: prose, thread: [prose] });
	};
	const ref = (list: string, number: number) => Object.freeze({ list, number, title: prose, text: prose });
	const refs = [ref(repo, 2), ref(repo, 10), ref(list, 1)];
	const outgoing = handoff("h9", "t-123", "t-456", "blocked", refs);
	const incoming = handoff("h2", "p-321", "t-123");
	const outText = `h9 from team t-123 to team t-456: blocked (refs: ${repo} #2, ${repo} #10, ${list} #1)`;
	const inText = "h2 from team p-321 to team t-123: open";
	assert.equal(formatTeamHandoffs(), undefined);
	assert.equal(formatTeamHandoffs([]), "Hand-offs: none.");
	assert.equal(formatTeamHandoffs(Object.freeze([outgoing, incoming])), `Hand-offs: ${outText}; ${inText}.`);
	const invalidRows = [null, {}, { ...outgoing, id: "h0" }, { ...outgoing, from: prose }, { ...outgoing, to: undefined },
		{ ...outgoing, to: outgoing.from }, { ...outgoing, state: "done" }, { ...outgoing, id: "h9\n" }] as TeamHandoffRow[];
	assert.equal(formatTeamHandoffs(invalidRows), undefined, "bad evidence does not say none");
	const badRefs = [null, {}, ref("Exact.repo", 1), ref(prose, 2), ref(`${list}\n`, 3), ref(repo, 0), ref(repo, 1.5),
		ref(list, Number.MAX_SAFE_INTEGER + 1)] as WorkRef[];
	assert.equal(formatTeamHandoffs([...invalidRows, handoff("h9", outgoing.from, outgoing.to, outgoing.state, [...badRefs, ...refs]), incoming]),
		`Hand-offs: ${outText}; ${inText}.`, "malformed refs cannot substitute a name or prose for a list id or number");
	for (const noRefs of [undefined, prose, badRefs]) {
		assert.equal(formatTeamHandoffs([{ ...incoming, refs: noRefs } as TeamHandoffRow]), `Hand-offs: ${inText}.`, "no ref words without proof");
	}

	const numbers = Array.from({ length: 33 }, (_, n) => 9 + n);
	const first = numbers.slice(0, 30);
	const manyHeld = numbers.map((number) => held(number, "waiting", "a1"));
	const manyHandoffs = numbers.map((number) => handoff(`h${number}`));
	const manyRefs = numbers.map((number) => ref(list, number));
	const heldText = `${workCounts} Held: ${first.map((number) => `${list} #${number} (waiting, agent a1)`).join("; ")}`;
	const handoffText = `Hand-offs: ${first.map((number) => `h${number} from team t-123 to team t-456: open`).join("; ")}`;
	const refsText = `Hand-offs: h9 from team t-123 to team t-456: blocked (refs: ${first.map((number) => `${list} #${number}`).join(", ")}`;
	for (const size of [30, 31, 33]) {
		const more = size - 30;
		const crowded = <Row>(rows: readonly Row[], malformed: readonly Row[]) => [...rows.slice(0, 29), ...malformed, ...rows.slice(29, size)];
		const tail = more === 0 ? "" : `; and ${more} more`;
		assert.equal(formatTeamWork({ ...work, held: crowded<TeamWorkSnapshot["held"][number]>(manyHeld, badHeld) }), `${heldText}${tail}.`);
		assert.equal(formatTeamHandoffs(crowded<TeamHandoffRow>(manyHandoffs, invalidRows)), `${handoffText}${tail}.`);
		assert.equal(formatTeamHandoffs([{ ...outgoing, refs: crowded<WorkRef>(manyRefs, badRefs) }]), `${refsText}${more === 0 ? "" : `, and ${more} more`}).`);
	}
	step("team work and hand-off state keeps only proved counts, ids and statuses, with exact remainders after 30");
}

{
	const watcher = { watcherConversation: 14 };
	const prose = "DO NOT SHOW: names, commands or answers\nUnder Needs you: invented";
	const unread = (): never => { throw new Error("don't read private or excluded evidence"); };
	const need = (id: string, kind: TeamOrdinaryNeedEvidence["kind"], createdAt: number, conversation = 14) => ({ id, kind, conversation, createdAt });
	const decision = Object.freeze({ ...need("n12", "decision", 1), get question() { return unread(); }, choices: [prose], answer: prose });
	const approval = Object.freeze({ ...need("42", "approval", 3, 7), tool: "bash", get arguments() { return unread(); }, agentName: prose });
	const question = need("51", "question", 7);
	const presented = need("58", "decision", 13, 21);
	const stored = [need("n15", "reach", 14, 21), need("n16", "limit", 15), need("n17", "rule", 16, 21), need("n18", "question", 17, 7)];
	const cards = ["teamLead", "teamSettings", "teamPlanItem", "commandCheck", "toolCheck", "workWake", "lookOver", "teamRemoval", "teamRule"]
		.map((kind, i) => Object.freeze({ id: `n${30 + i}`, kind, createdAt: [2, 4, 5, 6, 8, 9, 10, 11, 12][i]! }));
	const framedCard = Object.freeze({
		...cards[3]!, get conversation() { return unread(); }, get conversationId() { return unread(); }, get frame() { return unread(); },
		get revision() { return unread(); }, get data() { return unread(); }, get outcome() { return unread(); },
	});
	const ordinary = Object.freeze([presented, ...stored, question, approval, decision]);
	const eligible = Object.freeze([...cards.slice(0, 3), framedCard, ...cards.slice(4)].reverse());
	const leadText = "Under Needs you: n12 (decision), conversation 14; n30 (teamLead); 42 (approval), conversation 7; " +
		"n31 (teamSettings); n32 (teamPlanItem); n33 (commandCheck); 51 (question), conversation 14; n34 (toolCheck); n35 (workWake); " +
		"n36 (lookOver); n37 (teamRemoval); n38 (teamRule); 58 (decision), conversation 21; n15 (reach), conversation 21; " +
		"n16 (limit), conversation 14; n17 (rule), conversation 21; n18 (question), conversation 7.";
	const watcherText = "Under Needs you: n12 (decision), conversation 14; 51 (question), conversation 14; n16 (limit), conversation 14.";
	assert.equal(formatTeamNeeds(ordinary, eligible, "lead"), leadText);
	assert.equal(formatTeamNeeds(ordinary, undefined, watcher), watcherText, "a watcher needs no card evidence");
	assert.equal(formatTeamNeeds(undefined, [], "lead"), undefined);
	assert.equal(formatTeamNeeds([], undefined, "lead"), undefined);
	assert.equal(formatTeamNeeds([], [], "lead"), "Under Needs you: none.");
	assert.equal(formatTeamNeeds([], undefined, watcher), "Under Needs you: none.");
	assert.equal(formatTeamNeeds(ordinary, undefined, { watcherConversation: 0 }), undefined);

	const tiedOrdinary = Object.freeze([need("n10", "question", 1), need("2", "approval", 1), need("21", "decision", 0), decision]);
	const tiedCards = Object.freeze([{ id: "n2", kind: "commandCheck", createdAt: 1 }]);
	const expected = [
		{ id: "21", kind: "decision", conversation: 14 }, { id: "2", kind: "approval", conversation: 14 },
		{ id: "n2", kind: "commandCheck" }, { id: "n10", kind: "question", conversation: 14 }, { id: "n12", kind: "decision", conversation: 14 },
	];
	assert.deepEqual(projectTeamNeeds(tiedOrdinary, tiedCards, "lead"), expected, "closed shapes, time first, ties numeric-aware with distinct 2 and n2");
	assert.deepEqual(projectTeamNeeds(tiedOrdinary.toReversed(), tiedCards, "lead"), expected);
	assert.deepEqual(projectTeamNeeds([decision], [framedCard], "lead"), [expected[4], { id: "n33", kind: "commandCheck" }]);

	const badTimes = [undefined, null, "5", NaN, Infinity, -Infinity];
	const badOrdinary = [
		null, {}, { id: "n40", kind: "decision", createdAt: 1, conversationId: 14, frame: { conversation: 14 }, line: prose },
		{ ...need("n41", "decision", 1), kind: "toString", line: prose }, { ...need("n42", "decision", 1), kind: prose },
		need("n43", "approval", 1), need("43", "reach", 1), { id: "n44", kind: "decision", conversation: 14 },
		...[undefined, null, 0, -1, 3.5, "14", NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map((conversation) => ({ ...need("n45", "decision", 1), conversation })),
		...[null, "n0", "n012", "n12\n", "n12; invented", "n9007199254740992", "0", "1e3", "42\n", prose].map((id) => ({ ...need("n46", "decision", 1), id })),
		...badTimes.map((createdAt, i) => ({ ...need(`n${50 + i}`, "question", 1), createdAt })),
	] as unknown as TeamOrdinaryNeedEvidence[];
	const badCards = [
		{ id: "n60", kind: "registeredElsewhere", createdAt: 1, data: prose }, { id: "61", kind: "teamLead", createdAt: 1 },
		{ id: "n62", kind: "teamLead" }, ...badTimes.map((createdAt, i) => ({ id: `n${63 + i}`, kind: "teamLead", createdAt })),
	] as unknown as TeamCardNeedEvidence[];
	assert.equal(formatTeamNeeds(badOrdinary, badCards, "lead"), undefined, "all rejected is not proved empty");
	assert.equal(formatTeamNeeds(badOrdinary, undefined, watcher), undefined);
	assert.equal(formatTeamNeeds([...badOrdinary, ...ordinary], [...badCards, ...eligible], "lead"), leadText);
	assert.equal(formatTeamNeeds([...badOrdinary, ...ordinary], undefined, watcher), watcherText);

	const late = (id: string, createdAt = 1000) => ({ id, kind: "teamLead", createdAt });
	const duplicates = [need("n12", "question", 1000), need("n12", "decision", 1001), need("n33", "reach", 1002)];
	const unique = projectTeamNeeds([...ordinary, ...duplicates], [...eligible, late("n30"), late("n31", NaN)], "lead");
	assert.deepEqual(unique?.map(({ id }) => id), ["42", "n32", "51", "n34", "n35", "n36", "n37", "n38", "58", "n15", "n16", "n17", "n18"],
		"reject every copy within either source and across sources, even with one bad timestamp");
	assert.equal(formatTeamNeeds([decision], [late("n12")], "lead"), undefined);

	const hiddenOrdinary = Object.freeze({ kind: "question", conversation: 7, get id() { return unread(); }, get createdAt() { return unread(); } } as const);
	const hiddenCard = Object.freeze({ kind: "teamLead", get id() { return unread(); }, get createdAt() { return unread(); } });
	const elsewhere = need("n12", "question", 0, 7);
	const mixedWatcher = [...ordinary, elsewhere, hiddenOrdinary, framedCard as unknown as TeamOrdinaryNeedEvidence];
	assert.equal(formatTeamNeeds(mixedWatcher, [hiddenCard, late("n12")], watcher), watcherText, "exclude private rows before reading their IDs/order or looking for duplicates");
	assert.equal(formatTeamNeeds([elsewhere, hiddenOrdinary], [hiddenCard], watcher), "Under Needs you: none.");
	assert.equal(formatTeamNeeds([decision, ...duplicates], undefined, watcher), "Under Needs you: n33 (reach), conversation 14.");

	const many = Array.from({ length: 33 }, (_, i) => need(`n${100 - i}`, "question", 2 * i + 1));
	const manyCards = Array.from({ length: 33 }, (_, i) => late(`n${200 - i}`, 2 * i));
	const part = (lines: string[]) => `Under Needs you: ${lines.slice(0, 30).join("; ")}${lines.length > 30 ? `; and ${lines.length - 30} more` : ""}.`;
	const ordinaryLine = ({ id }: TeamOrdinaryNeedEvidence) => `${id} (question), conversation 14`;
	for (const [needsCount, cardsCount] of [[14, 15], [15, 15], [15, 16], [33, 33]] as const) {
		const needs = many.slice(0, needsCount);
		const visibleCards = manyCards.slice(0, cardsCount);
		const lines = visibleCards.flatMap(({ id }, i) => i < needsCount ? [`${id} (teamLead)`, ordinaryLine(needs[i]!)] : [`${id} (teamLead)`]);
		const crowded = [...needs.toReversed(), ...badOrdinary];
		assert.equal(formatTeamNeeds(crowded, visibleCards.toReversed(), "lead"), part(lines));
		assert.equal(formatTeamNeeds([...crowded, approval], visibleCards, watcher), part(needs.map(ordinaryLine)), "a watcher has its own cap and remainder");
	}
	assert.equal(formatTeamNeeds([...many, need("n100", "question", 1000)], manyCards, "lead"),
		part(manyCards.flatMap(({ id }, i) => i === 0 ? [`${id} (teamLead)`] : [`${id} (teamLead)`, ordinaryLine(many[i]!)])),
		"a duplicate beyond the joint cut still disqualifies the early row and neither copy counts");
	step("team Needs you state jointly orders uncut proved rows, projects closed shapes, and caps only unambiguous visible needs");
}

// ---- Inert catch-up packing below the top, from already rendered rows (15.11)

{
	const id = "t-123";
	const heading = `[pi² — what changed in team ${id} since your last input]`;
	const more = (count: number) => `…and ${count} more, given at your next turn; reports and work list them now.`;
	const overflowOne = "(and 1 older change not listed)";
	const empty = { text: "", givenIds: [], overflowRepresented: false };
	const row = (id: string, order: number, line = `- ${id}`, keep = false): TeamCatchUpLine =>
		Object.freeze({ id, order, line, ...(keep ? { keep: true as const } : {}) });
	assert.deepEqual(packTeamCatchUp(id, []), empty);
	assert.deepEqual(packTeamCatchUp(id, [], { overflow: 0 }), empty);
	for (const overflow of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
		assert.deepEqual(packTeamCatchUp(id, [], { overflow }), empty, "not an authorized count of older changes");
	}
	assert.deepEqual(packTeamCatchUp(id, [], { overflow: 1 }), { text: `${heading}\n${overflowOne}`, givenIds: [], overflowRepresented: true });
	const longId = id + "x".repeat(CATCH_UP_ROOM - heading.length - overflowOne.length - 1);
	assert.deepEqual(packTeamCatchUp(longId, [row("pending", 1)], { overflow: 1 }), {
		text: `[pi² — what changed in team ${longId} since your last input]\n${overflowOne}`, givenIds: [], overflowRepresented: true,
	});
	const longer = longId + "x";
	assert.deepEqual(packTeamCatchUp(longer, [], { overflow: 1 }), empty, "a footer that does not fit is not represented");
	const small = row("small", 1);
	assert.deepEqual(packTeamCatchUp(longer, [small], { overflow: 1 }), {
		text: `[pi² — what changed in team ${longer} since your last input]\n${small.line}`, givenIds: [small.id], overflowRepresented: false,
	});
	assert.deepEqual(packTeamCatchUp("x".repeat(CATCH_UP_ROOM), [small], { overflow: 1 }), empty);
	step("team catch-up has no empty heading and reports overflow only when its supplied count appears");

	const first = row("first", 1, "- café");
	const emojiRoom = CATCH_UP_ROOM - heading.length - first.line.length - 2;
	const unicode = row("unicode", 2, "- " + "🐙".repeat(Math.floor((emojiRoom - 2) / 2)) + "é".repeat(emojiRoom % 2));
	const full = packTeamCatchUp(id, [first, unicode]);
	assert.deepEqual(full, { text: `${heading}\n${unicode.line}\n${first.line}`, givenIds: [unicode.id, first.id], overflowRepresented: false });
	assert.equal(full.text.length, CATCH_UP_ROOM, "the full budget includes heading and separators in UTF-16 units");
	assert.deepEqual(packTeamCatchUp(id, [first, row(unicode.id, unicode.order, unicode.line + "é")]), {
		text: `${heading}\n${first.line}\n${more(1)}`, givenIds: [first.id], overflowRepresented: false,
	}, "one code unit over: never split a row to make room for the footer");

	const oversized = row("oversized", 99, "x".repeat(CATCH_UP_ROOM));
	assert.deepEqual(packTeamCatchUp(id, [oversized]), empty, "an oversized row is not given or dropped");
	const edgeRoom = CATCH_UP_ROOM - heading.length - overflowOne.length - more(9).length - 3;
	const edge = row("edge", 1, "x".repeat(edgeRoom));
	const nine = Array.from({ length: 9 }, (_, n) => row(`pending-${n}`, 2 + n, oversized.line));
	const partial = packTeamCatchUp(id, [...nine, edge], { overflow: 1 });
	assert.deepEqual(partial, { text: `${heading}\n${edge.line}\n${overflowOne}\n${more(9)}`, givenIds: [edge.id], overflowRepresented: true });
	assert.equal(partial.text.length, CATCH_UP_ROOM, "use the actual remainder count, not the two-digit candidate count");
	const many = Array.from({ length: NEWS_KEPT + 1 }, (_, n) => row(`t${n + 1}`, n));
	assert.deepEqual(packTeamCatchUp(id, many), {
		text: [heading, ...many.toReversed().map((row) => row.line)].join("\n"),
		givenIds: many.toReversed().map((row) => row.id), overflowRepresented: false,
	}, "the packer does not apply a retention limit or invent an overflow count");
	step("team catch-up fits whole Unicode rows at the exact limit and counts only the eligible remainder");

	const keep = row("keep", 0, "- The person wrote in conversation 14.", true);
	const keepTie = row("keep-tie", 0, "- The person wrote in conversation 15.", true);
	const newerKeep = row("keep-next", 1, "- The person wrote in conversation 16.", true);
	const ordinary = row("ordinary", 2), ordinaryTie = row("ordinary-tie", 2), oldest = row("oldest", 1);
	const report = row("m9", 3, "- Team t-999 reported on h12.");
	const reportTie = row("m10", 3, "- Team t-999 reported on h13.");
	const reportLater = row("m11", 4, "- Team t-999 reported on h14.");
	const news = Object.freeze([newerKeep, ordinary, keep, oldest, keepTie, ordinaryTie]);
	const reports = Object.freeze([reportLater, report, reportTie]);
	const ordered = [keep, keepTie, newerKeep, report, reportTie, reportLater, ordinaryTie, ordinary, oldest];
	assert.deepEqual(packTeamCatchUp(id, news, { deferredReports: reports }), {
		text: [heading, ...ordered.map((row) => row.line)].join("\n"), givenIds: ordered.map((row) => row.id), overflowRepresented: false,
	});

	const keepRoom = CATCH_UP_ROOM - [heading, "", more(2)].join("\n").length;
	const largeKeep = row("large-keep", 0, "x".repeat(keepRoom), true);
	const competing = row("competing", 2, "- " + "x".repeat(100));
	const crowded = [competing, newerKeep, largeKeep];
	const priority = packTeamCatchUp(id, crowded);
	assert.deepEqual(priority, { text: `${heading}\n${largeKeep.line}\n${more(2)}`, givenIds: [largeKeep.id], overflowRepresented: false });
	assert.deepEqual(packTeamCatchUp(id, crowded.filter((row) => !priority.givenIds.includes(row.id))), {
		text: `${heading}\n${newerKeep.line}\n${competing.line}`, givenIds: [newerKeep.id, competing.id], overflowRepresented: false,
	}, "unrepresented rows remain available to pack next time");
	const blockedKeep = row("blocked-keep", 0, oversized.line, true);
	const blockedReport = row("blocked-report", 3, oversized.line);
	const pendingNews = [ordinary, newerKeep, blockedKeep];
	const pendingReports = [reportLater, report, blockedReport];
	const packed = packTeamCatchUp(id, pendingNews, { deferredReports: pendingReports, overflow: 20 });
	assert.deepEqual(packed, {
		text: `${heading}\n${report.line}\n${ordinary.line}\n(and 20 older changes not listed)\n${more(4)}`,
		givenIds: [report.id, ordinary.id], overflowRepresented: true,
	}, "a deferred keep or report blocks later rows of its own kind, not unrelated ordinary news");
	const remaining = [...pendingNews, ...pendingReports].filter((row) => !packed.givenIds.includes(row.id));
	assert.deepEqual(remaining.map((row) => row.id), [newerKeep.id, blockedKeep.id, reportLater.id, blockedReport.id]);
	step("team catch-up orders keeps and reports oldest first, ordinary news newest first, and never skips ahead of a deferred report");
}

// ---- Inert formatting of eligible legacy team news (15.11, last column)

{
	const teamId = "t-123";
	const heading = "[pi² — what changed in team t-123 since your last input]";
	const unread = (): never => assert.fail("private news field was read");
	const legacy = (kind: News["kind"], id = "t1", at = 1, keep = false): News => Object.freeze({
		id, at, kind, ...(keep ? { keep: true as const } : {}),
		get text(): string { return unread(); },
		get ref(): string { return unread(); },
	});
	const pack = (row: News, resolved?: ResolvedLegacyTeamNewsId) => {
		const line = formatLegacyTeamNews(row, resolved);
		return packTeamCatchUp(teamId, line === undefined ? [] : [line]);
	};
	const expected = (line: string) => ({ text: `${heading}\n- ${line}`, givenIds: ["t1"], overflowRepresented: false });
	const local = "pi2:t-12345678-1234-1234-1234-123456789abc";
	const cases = [
		[{ kind: "report", number: 14 }, "A report was recorded.", "A report was recorded (14)."],
		[{ kind: "message", number: 15 }, "A message was placed.", "A message was placed (15)."],
		[{ kind: "change", number: 16 }, "A setting changed.", "A setting changed (change:16)."],
		[{ kind: "work", list: local, number: 17 }, "Work changed.", "Work changed (pi2:t-12345678-1234-1234-1234-123456789abc #17)."],
		[{ kind: "limit", number: 18 }, "A project limit was reached or answered.", "A project limit was reached or answered (n18)."],
		[{ kind: "need", number: 19 }, "An item under Needs you changed.", "An item under Needs you changed (n19)."],
		[{ kind: "team", target: "message", number: 20 }, "There was team news.", "There was team news (m20)."],
		[{ kind: "team", target: "proposal", number: 21 }, "There was team news.", "There was team news (q21)."],
	] as const satisfies readonly (readonly [ResolvedLegacyTeamNewsId, string, string])[];
	for (const [resolved, noRef, withRef] of cases) {
		const row = legacy(resolved.kind);
		assert.deepEqual(pack(row), expected(noRef));
		assert.deepEqual(pack(row, resolved), expected(withRef));
		for (const bad of ["001", "1\n", "1\u0000", "1\u202e", "1e2", 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
			assert.deepEqual(pack(row, { ...resolved, number: bad as number }), expected(noRef));
		}
	}
	assert.deepEqual(pack(legacy("report"), { kind: "report", number: Number.MAX_SAFE_INTEGER }), expected("A report was recorded (9007199254740991)."));
	assert.deepEqual(pack(legacy("need"), { kind: "limit", number: 19 }), expected("An item under Needs you changed."), "a proof for a different kind supplies no id");
	assert.deepEqual(pack(legacy("team"), { kind: "team", target: "handoff", number: 12 } as unknown as ResolvedLegacyTeamNewsId), expected("There was team news."));
	const work = legacy("work");
	assert.deepEqual(pack(work, { kind: "work", list: "pi2:p-12345678-1234-1234-1234-123456789abc", number: 12 }), expected("Work changed (pi2:p-12345678-1234-1234-1234-123456789abc #12)."));
	assert.deepEqual(pack(work, { kind: "work", list: "gh:Octo/Repo-1.2_ok", number: 12 }), expected("Work changed (gh:Octo/Repo-1.2_ok #12)."));
	for (const list of [
		"pi2:t-123", "pi2:P-12345678-1234-1234-1234-123456789abc", "acme/pixel",
		"gh:acme/..", "gh:acme/extra/pixel", "gh:acme/" + "r".repeat(101), "gh:acme/pixel #99", "gh:ac--me/pixel",
		...["\u0000", "\n", "\r", "\t", "\x1b", "\u2028", "\u2029", "\u202e", " "].map((control) => `gh:acme/pixel${control}`),
	]) {
		assert.deepEqual(pack(work, { kind: "work", list, number: 12 }), expected("Work changed."));
	}
	step("legacy team news packs the exact seven lines, and only includes a canonical id of the proved kind");

	const empty = { text: "", givenIds: [], overflowRepresented: false };
	for (const kind of ["unknown", "toString", "__proto__"]) assert.deepEqual(pack(legacy(kind as News["kind"])), empty);
	const resolved = { kind: "need", number: 19 } as const;
	const withSource = (source: unknown) => Object.freeze({ id: "t2", at: 2, kind: "need" as const, source,
		get text(): string { return unread(); }, get ref(): string { return unread(); },
	}) as News;
	for (const source of [undefined, null, false, "malformed", {}, { kind: "need", eventKey: "private", needId: "n19" }]) {
		assert.deepEqual(pack(withSource(source), resolved), empty, "a source field is never treated as legacy");
	}
	const sourced = Object.freeze({ id: "t2", at: 2, kind: "need" as const,
		get source(): never { return unread(); }, get text(): string { return unread(); }, get ref(): string { return unread(); },
	});
	assert.deepEqual(pack(sourced, resolved), empty, "do not even evaluate the source field");

	// Stand in for the future selection step: an unresolved/hidden row does not enter the formatter at all.
	const visible = legacy("message", "t3", 0, true);
	const queued = [legacy("report", "t4", 4), visible, withSource(null), legacy("need")];
	const selected = queued.filter((row) => row.id !== "t4");
	const rows = selected.flatMap((row) => {
		const line = formatLegacyTeamNews(row);
		return line === undefined ? [] : [line];
	});
	assert.deepEqual(packTeamCatchUp(teamId, rows), {
		text: `${heading}\n- A message was placed.\n- An item under Needs you changed.`, givenIds: ["t3", "t1"], overflowRepresented: false,
	}, "only selected eligible rows reach packing; even a visible row with no id can be represented");
	step("legacy team news excludes unknown, sourced and caller-filtered rows without reading or exposing private fields");
}

// ---- The dormant team state reads, from SQLite without an engine or model

await withWakeStore(async ({ commit, preview }) => {
	const chat = await commit(async (tx) => Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id));
	const nonWatcher = { watcherProofIn: async () => "non-watcher" as const };
	await commit(async (tx) => {
		assert.equal(await teamWorkIn(tx, chat, nonWatcher), undefined);
		assert.equal(await teamHandoffsIn(tx, chat, undefined, nonWatcher), undefined);
		assert.deepEqual([await tx.hasDoc(Library), await tx.hasDoc(Projects), await tx.hasDoc(Teams), await tx.hasDoc(Agents),
			await tx.hasDoc(Handoffs), await tx.hasDoc(Work), await tx.hasDoc(TeamWork)], Array(7).fill(false), "a cold read creates no singleton");
	});
	const leads = await commit(projectIn);
	await commit((tx) => teamIn(tx, leads));
	await preview();
	await commit(async (tx) => {
		(await tx.doc(Handoffs)).handoffs.h1 = { id: "h1", projectId, from: projectId, to: team, title: "Private hand-off",
			state: "open", refs: [], thread: [], createdAt: 1, updatedAt: 1, closedAt: null };
	});
	await commit(async (tx) => {
		assert.equal(await isWatcher(team, tx), false, "the unwired legacy predicate is not proof");
		assert.equal(await teamWorkIn(tx, leads.current), undefined);
		assert.equal(await teamHandoffsIn(tx, leads.current), undefined);
		const unknown = { watcherProofIn: async () => undefined };
		assert.equal(await teamWorkIn(tx, leads.current, unknown), undefined);
		assert.equal(await teamHandoffsIn(tx, leads.current, undefined, unknown), undefined);
		assert.equal((await teamWorkIn(tx, leads.current, nonWatcher))?.list, `pi2:${team}`, "explicit proof works without the legacy classifier");
	});
});
step("the dormant work and hand-off reads fail closed on cold storage and unwired watcher proof");

let watcher: string | undefined;
let readWatcherEvidence = false;
let workPolicyWatcher: ((id: string, tx: Tx) => Promise<boolean>) | undefined;
const WatcherEvidence = defineDoc<{ watcher: boolean }>({
	kind: "test.watcher-evidence", scope: "session", version: 1, initial: () => ({ watcher: false }), checkpointWhen: () => true,
});
wireWatcher(async (id, tx) => {
	assert.ok(tx);
	if (workPolicyWatcher !== undefined) return workPolicyWatcher(id, tx);
	return readWatcherEvidence ? (await tx.doc(WatcherEvidence)).watcher : watcher === id;
});

await withWakeStore(async ({ commit, preview, read, restart }) => {
	const cold = (tx: Tx) => teamOrdinaryNeedsIn(tx, 1, async () => assert.fail("unproved receiver"));
	assert.equal(await commit(cold), undefined);
	for (const token of [Library, Projects, Teams, Agents, Needs]) {
		assert.equal(await read().snapshot(token, BACKGROUND_CONTEXT), undefined, "a cold read must not create evidence");
	}
	const ids = await commit(projectIn);
	const { root, current, earlier, other } = ids;
	const worker = "test-ordinary-worker", secret = "Private Needs you words";
	const idFor = (id: number) => `t-00000000-0000-0000-0000-${String(id).padStart(12, "0")}`;
	const { eligible, excluded, sameAgent, subchat, missingRow } = await commit(async (tx) => {
		await teamIn(tx, ids);
		await putTeam(tx, { ...otherTeamFixture(ids), above: team });
		const { conversations } = await tx.doc(Library), { agents } = await tx.doc(Agents);
		const tree = (await tx.doc(Teams)).projects[projectId]!;
		const make = async (meta: Partial<Meta> = {}, pin = team) => {
			const chat = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
			conversations[chat] = { ...conversations[current]!, agentId: worker, ...meta };
			if (tree.conversationTeams === undefined) tree.conversationTeams = { [chat]: pin };
			else tree.conversationTeams[chat] = pin;
			return chat;
		};
		const workerChat = await make();
		agents[worker] = { ...agents[lead]!, id: worker };
		await putMember(tx, projectId, worker, team);
		const subchat = await make({ parent: current });
		const nested = await make({ parent: subchat });
		const sameAgent = await make({ agentId: lead });
		const unpinned = await make();
		delete tree.conversationTeams![unpinned];
		const removedAgent = "test-retired-worker";
		agents[removedAgent] = { ...agents[worker]!, id: removedAgent, removedAt: 1 };
		tree.members[removedAgent] = team;
		const hidden = await make();
		Object.assign(tree, { frozenConversations: { [hidden]: true } });
		const missingRow = 9_999_998;
		conversations[missingRow] = { ...conversations[workerChat]! };
		tree.conversationTeams![missingRow] = team;
		const removedParent = await make({ deleted: true });
		const loop = await make();
		conversations[loop]!.parent = loop;
		const childEarlier = await make({ agentId: otherLead }, otherTeam);
		tree.teams[otherTeam]!.earlier = [childEarlier];
		const excluded = [root, earlier, childEarlier, unpinned, hidden, missingRow, 9_999_999, loop,
			await make({ projectId: "p-foreign" }), await make({ parent: earlier }), await make({ parent: removedParent }),
			await make({ archivedAt: 1 }), await make({ archived: true }), await make({ agentId: removedAgent }),
			await make({ chat: true }), await make({ version: true }), await make({ sideChat: { projectId } }), await make({}, otherTeam)];
		for (const [n, above, removed] of [[3, projectId, false], [4, otherTeam, false], [5, team, true]] as const) {
			const id = idFor(n), agent = `test-lead-${n}`;
			agents[agent] = { ...agents[lead]!, id: agent };
			const chat = await make({ agentId: agent }, id);
			await putTeam(tx, teamFixture(ids, { id, above, lead: agent, conversation: chat, earlier: [], ...(removed ? { removedAt: 2 } : {}) }));
			excluded.push(chat);
		}
		return { eligible: [current, workerChat, subchat, nested, other], excluded, sameAgent, subchat, missingRow };
	});
	const inTx = (tx: Tx, chat = current) => teamOrdinaryNeedsIn(tx, chat, async (from, site) => {
		assert.equal(from, tx);
		assert.deepEqual(site, { projectId, teamId: team, lead, conversationId: current });
		if (!await from.hasDoc(WatcherEvidence)) return;
		return (await from.doc(WatcherEvidence)).watcher ? "watcher" : "non-watcher";
	});
	assert.equal(await commit((tx) => inTx(tx)), undefined, "preview off");
	await preview();
	await commit(async (tx) => {
		assert.equal(await teamOrdinaryNeedsIn(tx, current), undefined, "an unwired classifier is not proof");
		assert.equal(await inTx(tx), undefined, "missing classification is not empty");
		assert.equal(await tx.hasDoc(WatcherEvidence), false);
		assert.equal(await teamOrdinaryNeedsIn(tx, current, async () => { throw new Error("unreadable proof"); }), undefined);
		await tx.doc(WatcherEvidence);
		assert.deepEqual(await inTx(tx), []);
		assert.equal(await tx.hasDoc(Needs), false, "proved empty without allocating Needs");
		for (const id of [root, earlier, sameAgent, subchat, missingRow, 9_999_999]) {
			let consulted = false;
			assert.equal(await teamOrdinaryNeedsIn(tx, id, async () => { consulted = true; return "watcher"; }), undefined);
			assert.equal(consulted, false, "classification cannot lend standing to an unproved recipient");
		}
	});

	type Payload<N extends StoredNeed = StoredNeed> = N extends StoredNeed ? Omit<N, "id" | "projectId" | "conversationId" | "createdAt" | "callId"> : never;
	const question = { kind: "question", question: secret } as const;
	const want = await commit(async (tx) => {
		const doc = await needsIn(tx);
		const put = (conversation: number, createdAt: number, payload: Payload = question): TeamOrdinaryNeedEvidence => {
			const id = `n${doc.next++}`;
			doc.items[id] = { id, projectId, conversationId: conversation, callId: null, createdAt, ...payload };
			return { id, conversation, createdAt, kind: payload.kind };
		};
		const rows = [
			put(eligible[0]!, 9, { kind: "decision", question: secret, choices: [{ id: "pick", label: secret }], words: true }),
			put(eligible[1]!, 1, { kind: "reach", change: { summary: secret, target: { kind: "project" }, fields: [], op: secret }, why: secret }),
			put(eligible[2]!, 0, { kind: "rule", text: secret, binds: "everyone", why: secret }),
			put(eligible[3]!, 2, { kind: "limit", start: { by: { kind: "agent", agentId: worker, conversationId: subchat }, agentId: worker,
				agentName: secret, kind: "assign", parent: subchat, chat: null, work: 1, title: secret, task: secret, options: {} },
				limit: { id: "r1", limit: "dailySpend", reason: secret, provider: null, window: null, used: 2, max: 1, resetsAt: 3 } }),
			put(sameAgent, 3),
			...Array.from({ length: 32 }, () => put(other, 5)),
		];
		for (const chat of excluded) put(chat, 0);
		const foreign = put(current, 0);
		doc.items[foreign.id]!.projectId = "p-foreign";
		const duplicate = put(current, 0);
		const alias = put(root, 0);
		doc.items[alias.id]!.id = duplicate.id;
		const malformed = put(current, 0);
		Object.assign(doc.items[malformed.id]!, { createdAt: "0" });
		for (const bad of ["42", "n01", "n9007199254740992", "n999\n"]) {
			doc.items[bad] = { ...doc.items[malformed.id]!, id: bad, createdAt: 1 };
		}
		const row = { ...doc.items[malformed.id]!, createdAt: 1 };
		doc.items.n900 = { ...row, id: "n900", kind: "approval" } as never;
		doc.items.n901 = { ...row, id: "n901", kind: "teamLead" } as never;
		// Even an ordinary-looking row in the registered store cannot enter this read.
		doc.registeredItems = { n902: { ...row, id: "n902", kind: "question" } as never };
		return rows.sort((a, b) => a.createdAt - b.createdAt || Number(a.id.slice(1)) - Number(b.id.slice(1)));
	});
	await commit(async (tx) => {
		assert.deepEqual(await inTx(tx), want, "closed shapes, exact scope and more than 30 rows, ordered as stored");
	});
	const rollback = new Error("roll back ordinary evidence");
	const own = want.filter((row) => row.conversation === current);
	await assert.rejects(commit(async (tx) => {
		const evidence = await tx.doc(WatcherEvidence);
		evidence.watcher = true;
		assert.deepEqual(await inTx(tx), own, "watcher sees just its exact conversation, not even another chat of its agent");
		evidence.watcher = false;
		const tree = (await tx.doc(Teams)).projects[projectId]!;
		tree.teams[otherTeam]!.earlier.push(current);
		assert.equal(await inTx(tx), undefined, "a duplicate lineage claim is not standing");
		tree.teams[otherTeam]!.earlier.pop();
		tree.conversationTeams![current] = otherTeam;
		assert.equal(await inTx(tx), undefined, "a conflicting pin cannot prove a recipient");
		delete tree.conversationTeams![current];
		tree.teams[team]!.outsideTextIn = [current];
		assert.equal(await inTx(tx), undefined, "outside-text history contradicts non-watcher proof");
		delete tree.teams[team]!.outsideTextIn;
		tree.teams[otherTeam]!.removedAt = 1;
		assert.deepEqual(await inTx(tx), want.filter(({ conversation }) => conversation !== other));
		(await needsIn(tx)).items = [] as never;
		assert.equal(await inTx(tx), undefined, "unreadable store is not empty");
		await tx.retireDoc(Teams);
		assert.equal(await inTx(tx), undefined, "retired placement cannot prove a reader");
		assert.equal(await tx.hasDoc(Teams), false, "a read must not resurrect placement");
		throw rollback;
	}), rollback);
	await restart();
	await commit(async (tx) => assert.deepEqual(await inTx(tx), want, "reopen retains only committed placement and evidence"));
	const storedOrdinary = new Set<unknown>(["question", "decision", "reach", "rule", "limit"]);
	await commit(async (tx) => {
		(await tx.doc(WatcherEvidence)).watcher = true;
		assert.equal((await withdrawNeed(tx, own[0]!.id))?.id, own[0]!.id);
		assert.equal(await inTx(tx), undefined, "its own conversation's malformed and ambiguous rows alone are not a proved empty part");
		const doc = await needsIn(tx);
		for (const [key, row] of Object.entries(doc.items)) {
			if (row.projectId === projectId && row.conversationId === current && storedOrdinary.has(row.kind)) delete doc.items[key];
		}
		// What is left in its conversation is a foreign project's row, a stored approval, a card and a registered row.
		assert.deepEqual(await inTx(tx), [], "a proved watcher can have zero rows even while other needs wait");
	});
	await restart();
	await commit(async (tx) => assert.deepEqual(await inTx(tx), []));

	// Every valid row is gone from here on, so whatever a case adds decides between none, unknown and its own rows.
	await assert.rejects(commit(async (tx) => {
		const evidence = await tx.doc(WatcherEvidence);
		evidence.watcher = false;
		const doc = await needsIn(tx);
		for (const { id } of want) delete doc.items[id];
		const hiddenMalformed = [excluded[0]!, excluded[1]!].map((chat, n) => {
			const key = `n${930 + n}`;
			doc.items[key] = { id: key, projectId, conversationId: chat, callId: null, createdAt: "1" as never, ...question };
			return key;
		});
		doc.items.n940 = { id: "n940", projectId: "p-foreign", conversationId: eligible[1]!, callId: "", createdAt: 1, ...question };
		doc.items.n941 = { id: "n941", projectId, conversationId: eligible[1]!, callId: null, createdAt: 1, kind: "teamLead" } as never;
		doc.items.n942 = { id: "n942", projectId, conversationId: "14" as never, callId: null, createdAt: "1" as never, ...question };
		assert.deepEqual(await inTx(tx), [], "hidden, foreign, card and unplaceable rows, malformed or not, prove nothing and count nothing");

		const base = { projectId, conversationId: eligible[1]!, callId: null, createdAt: 1, ...question };
		const valid = { id: "n960", projectId, conversationId: eligible[2]!, callId: null, createdAt: 7, ...question };
		const validRow = { id: "n960", kind: "question", conversation: eligible[2]!, createdAt: 7 };
		const cases: [string, string, Record<string, unknown>][] = [
			["a time that is not a number", "n950", { ...base, id: "n950", createdAt: "1" }],
			["an empty call id", "n950", { ...base, id: "n950", callId: "" }],
			["a key that is not its id", "n950", { ...base, id: "n951" }],
			["a missing id", "n950", { ...base }],
			["a number that is not stored", "950", { ...base, id: "950" }],
			["a padded id", "n0950", { ...base, id: "n0950" }],
			["an unsafe id", "n9007199254740992", { ...base, id: "n9007199254740992" }],
		];
		for (const [label, key, record] of cases) {
			doc.items[key] = record as never;
			assert.equal(await inTx(tx), undefined, `${label}, in scope and alone, is unknown rather than none`);
			evidence.watcher = true;
			assert.deepEqual(await inTx(tx), [], `${label} in a conversation hidden from a watcher changes nothing for it`);
			evidence.watcher = false;
			doc.items.n960 = valid;
			assert.deepEqual(await inTx(tx), [validRow], `${label} beside a valid row is neither shown nor counted`);
			delete doc.items.n960;
			delete doc.items[key];
		}

		doc.items.n950 = { ...base, id: "n950" };
		assert.deepEqual(await inTx(tx), [{ id: "n950", kind: "question", conversation: eligible[1]!, createdAt: 1 }]);
		doc.items.n951 = { ...base, id: "n950", conversationId: root };
		assert.equal(await inTx(tx), undefined, "an in-scope row whose id is claimed twice is unknown, even by a hidden claimant");
		doc.items.n960 = valid;
		assert.deepEqual(await inTx(tx), [validRow], "the ambiguous row is not counted beside a valid one");
		delete doc.items.n960;
		delete doc.items.n950;
		assert.deepEqual(await inTx(tx), [], "the hidden claimant alone is neither shown nor unknown");
		for (const key of hiddenMalformed) assert.ok(doc.items[key], "the hidden malformed rows were there throughout");
		throw rollback;
	}), rollback);
	await commit(async (tx) => assert.deepEqual(await inTx(tx), []));
});
step("SQLite ordinary Needs evidence is uncut, wordless and scoped to proved live placement, including after rollback and reopen");

{
	const context = BACKGROUND_CONTEXT;
	const cid = (id: number) => id as unknown as ConversationId;
	const workerAgent = "test-placement-worker", privateText = "DO NOT SHOW: stored question wording";
	const kind = "test.ordinary-need-status";
	const input = (text: string) => ({ type: "input" as const, content: text, requestId: text });
	// Every Session table read a Tx offers. At placement the status read answers from documents, the original tx's
	// watcher proof and the invocation's conversationExists alone.
	const tableReads = ["conversation", "entry", "task", "scanConversations", "scanEntries", "scanTasks", "latestHeadMarker",
		"latestEntryId", "submission", "submissionByRequest"] as const;
	const withoutSessionReads = async <T>(tx: Tx, read: () => Promise<T>): Promise<T> => {
		const reads: string[] = [];
		const guarded = tx as unknown as Record<string, unknown>;
		for (const name of tableReads) {
			guarded[name] = () => {
				reads.push(name);
				return Promise.reject(new ReadAfterWrite(`Tx.${name}()`));
			};
		}
		try {
			return await read();
		} finally {
			for (const name of tableReads) delete guarded[name];
			assert.deepEqual(reads, [], "no Session table read (conversation, task or other) at placement");
		}
	};
	let place: HarnessSettings["placeInput"];
	await withWakeStore(async ({ commit, preview, read }) => {
		const leads = await commit(projectIn);
		const { root, current, earlier, other } = leads;
		await preview();
		const { worker, hidden, missing, childWorker } = await commit(async (tx) => {
			await teamIn(tx, leads);
			await putTeam(tx, { ...otherTeamFixture(leads), above: team });
			const { agents } = await tx.doc(Agents), { conversations } = await tx.doc(Library);
			agents[workerAgent] = { ...agents[lead]!, id: workerAgent };
			await putMember(tx, projectId, workerAgent, team);
			const make = async (meta: Partial<Meta>, teamId = team) => {
				const id = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
				conversations[id] = { ...conversations[current]!, agentId: workerAgent, ...meta };
				await pinTeamIn(tx, projectId, id, { teamId });
				return id;
			};
			const worker = await make({ parent: current });
			const hidden = await make({});
			const childWorker = await make({ agentId: otherLead, parent: other }, otherTeam);
			const missing = 9_999_999;
			const tree = (await tx.doc(Teams)).projects[projectId]!;
			Object.assign(tree, { frozenConversations: { [hidden]: true } });
			conversations[missing] = { ...conversations[worker]! };
			tree.conversationTeams![missing] = team;
			return { worker, hidden, missing, childWorker };
		});
		const conv = (await read().conversation(cid(current), context))!;
		const inbox = () => read().snapshot(InboxDoc, conv.id, context);
		const entries = async () => (await conv.entries({ order: "ascending" }, 20, undefined, context)).items;
		const enqueue = async (text: string) => {
			const queued = await commit(async (tx) => {
				const live = await tx.doc(LiveDoc, conv.id);
				live.compactions = [{ taskId: "test-needs-busy" as never, trigger: "manual", blocking: true, attempt: 1 }];
				const id = await conv.submit(tx, { ...input(text), whenBusy: "steer" });
				delete live.compactions;
				return id;
			});
			const pending = await inbox();
			assert.deepEqual(pending?.items.map(({ id }) => id), [queued]);
			return pending;
		};
		const savedState = () => Promise.all([read().snapshot(Needs, context), read().snapshot(Teams, context)]);
		const prove = (original: Tx): typeof teamWatcherProofIn => async (tx, site) => {
			assert.equal(tx, original, "use the original placement transaction");
			return teamWatcherProofIn(tx, site);
		};
		let placements = 0;
		place = async (tx, id, _now, placement) => {
			assert.equal(id, current);
			if (++placements === 2) await assert.rejects(tx.conversation(id), ReadAfterWrite);
			assert.deepEqual(await withoutSessionReads(tx, () => teamOrdinaryNeedsIn(tx, current, prove(tx), placement)), []);
			assert.equal(await tx.hasDoc(Needs), false);
		};
		await enqueue("first queued input");
		await conv.submit(input("drain without Needs"), context);
		await conv.waitForIdle(context);
		assert.equal(placements, 2);
		assert.equal(await read().snapshot(Needs, context), undefined, "proved absence did not allocate Needs");

		const expected = await commit(async (tx) => {
			const doc = await needsIn(tx);
			const put = (conversationId: number, createdAt: number): TeamOrdinaryNeedEvidence => {
				const id = `n${doc.next++}`;
				doc.items[id] = { id, kind: "question", projectId, conversationId, createdAt, callId: null, question: privateText };
				return { id, kind: "question", conversation: conversationId, createdAt };
			};
			const own = put(current, 2), workerNeed = put(worker, 1), childNeed = put(other, 1);
			for (const chat of [hidden, missing, childWorker, root, earlier]) put(chat, 0);
			return [workerNeed, childNeed, own];
		});
		assert.deepEqual(await commit((tx) => teamOrdinaryNeedsIn(tx, current, teamWatcherProofIn)), expected);
		place = undefined;
		const pending = await enqueue("second queued input");
		const before = await entries(), saved = await savedState();
		const rollback = new Error("discard ordinary Needs placement");
		const retry = () => conv.submit(input("drain with Needs"), context);
		let discard = true;
		placements = 0;
		place = async (tx, id, _now, placement) => {
			assert.equal(id, current);
			const status = (receiver = current) => teamOrdinaryNeedsIn(tx, receiver, prove(tx), placement);
			if (++placements === 2) {
				// Harness has already placed the queued input's entry in this commit.
				await assert.rejects(tx.conversation(id), ReadAfterWrite);
				assert.equal(await teamOrdinaryNeedsIn(tx, current, teamWatcherProofIn), undefined, "the ordinary read still stops at the table guard");
			}
			await withoutSessionReads(tx, async () => {
				const rows = await status();
				assert.deepEqual(rows, expected, "wordless rows from self, own worker and direct child lead only");
				if (placements !== 2) return;
				await tx.appendEntry(id, { kind, data: rows! });
				if (!discard) return;

				assert.equal(await teamOrdinaryNeedsIn(tx, current, undefined, placement), undefined, "existence alone gives no classification");
				assert.equal(await status(earlier), undefined, "a previous lead is not a receiver");
				assert.equal(await placement.conversationExists(cid(missing)), false);
				assert.equal(await placement.conversationExists(cid(hidden)), true);
				const tree = (await tx.doc(Teams)).projects[projectId]!;
				const site = tree.teams[team]!, child = tree.teams[otherTeam]!;
				child.earlier = [current];
				assert.equal(await status(), undefined, "a conflicting retained claim invalidates the receiver");
				child.earlier = [worker];
				assert.deepEqual(await status(), expected.slice(1), "a conflicting worker claim stays hidden");
				child.earlier = [];
				site.paused = { at: 1, by: "person" };
				assert.equal(await status(), undefined, "a paused lead has no placement standing");
				delete site.paused;
				const { agents } = await tx.doc(Agents);
				agents[lead]!.mcpServers = "damaged" as never;
				assert.equal(await status(), undefined, "unreadable watcher evidence is not an empty result");
				assert.equal(await teamOrdinaryNeedsIn(tx, current, async () => { throw new Error("unreadable proof"); }, placement), undefined,
					"a failing proof is unknown at placement, not a rejection");

				const { conversations } = await tx.doc(Library), { items } = await needsIn(tx);
				const workerNeed = items[expected[0]!.id]!, childNeed = items[expected[1]!.id]!;
				const staged = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
				assert.equal(await placement.conversationExists(cid(staged)), undefined);
				conversations[staged] = { ...conversations[worker]! };
				tree.conversationTeams![staged] = team;
				workerNeed.conversationId = staged;
				agents[lead]!.mcpServers = ["test-outside-source"];
				assert.deepEqual(await status(), expected.slice(2), "a real watcher reads only self, even with a staged worker");
				delete agents[lead]!.mcpServers;
				tree.conversationTeams![staged] = otherTeam;
				assert.deepEqual(await status(), expected.slice(1), "a staged worker already out of scope stays hidden, not unknown");
				tree.conversationTeams![staged] = team;
				assert.equal(await status(), undefined, "overlap for an otherwise eligible worker is unknown, not a partial list");
				workerNeed.conversationId = worker;
				conversations[worker]!.parent = staged;
				assert.equal(await status(), undefined, "overlap for a worker's live parent is unknown");
				conversations[worker]!.parent = current;
				assert.deepEqual(await status(), expected, "an unused staged conversation changes nothing");
				conversations[staged] = { ...conversations[other]! };
				tree.conversationTeams![staged] = otherTeam;
				child.conversation = staged;
				childNeed.conversationId = staged;
				assert.equal(await status(), undefined, "overlap for a direct child lead is unknown");
				child.conversation = other;
				conversations[staged] = { ...conversations[current]! };
				tree.conversationTeams![staged] = team;
				site.conversation = staged;
				site.earlier.push(current);
				assert.equal(await status(staged), undefined, "a staged replacement cannot prove receiver existence");
				throw rollback;
			});
		};
		await assert.rejects(retry(), rollback);
		assert.equal(placements, 2);
		assert.deepEqual(await entries(), before, "both placements rolled back");
		assert.deepEqual(await inbox(), pending, "the earlier input remains queued");
		assert.deepEqual(await savedState(), saved, "staged evidence changes rolled back");
		discard = false;
		placements = 0;
		await retry();
		await conv.waitForIdle(context);
		assert.equal(placements, 2);
		assert.deepEqual((await entries()).filter((entry) => entry.kind === kind).map(({ data }) => data), [expected]);
		assert.deepEqual((await inbox())?.items, []);
		assert.deepEqual(await savedState(), saved, "successful reads do not consume needs or change standing");
		assert.equal(await read().snapshot(Wakeups, context), undefined, "real watcher classification does not allocate Wakeups");
	}, { placeInput: async (...args) => place?.(...args) });
	step("dormant ordinary Needs use invocation evidence after queued writes, distinguish overlap from absence, and survive rollback and retry");
}

await withWakeStore(async ({ commit, preview, restart }) => {
	const ids = await commit(projectIn);
	const { root, current, earlier, other } = ids;
	await commit(async (tx) => {
		await teamIn(tx, ids);
		await putTeam(tx, { ...otherTeamFixture(ids), above: team });
	});
	await preview();

	const at = 1_789_000_123_456;
	// Ordinary scope and order evidence are supplied by the fixture, not read from Inbox or Needs here.
	const approval = { id: "42", kind: "approval", conversation: current } as const;
	const boundary = { id: "n901", kind: "decision", conversation: other } as const;
	const late = { id: "n902", kind: "question", conversation: current } as const;
	const ordinary: readonly TeamOrdinaryNeedEvidence[] = [
		{ ...late, createdAt: at + 65 }, { ...boundary, createdAt: at + 59 }, { ...approval, createdAt: at },
	];
	const checkIn = async (tx: Tx, want: readonly TeamNeedRow[], more: number) => {
		const cards = await personOnlyStateCardsIn(tx, current);
		assert.deepEqual(projectTeamNeeds(ordinary, cards, "lead"), want, "only closed rows, in joint order before the cut");
		const shown = want.slice(0, 30).map(({ id, kind, conversation }) =>
			conversation === undefined ? `${id} (${kind})` : `${id} (${kind}), conversation ${conversation}`);
		assert.equal(formatTeamNeeds(ordinary, cards, "lead"), `Under Needs you: ${shown.join("; ")}${more ? `; and ${more} more` : ""}.`);
	};
	await commit(async (tx) => {
		const absent = await personOnlyStateCardsIn(tx, current);
		assert.deepEqual(absent, [], "a proved lead with no Needs document has no cards");
		assert.equal(formatTeamNeeds([], absent, "lead"), "Under Needs you: none.");
		await checkIn(tx, [approval, boundary, late], 0);
		assert.equal(await tx.hasDoc(Needs), false, "reading the absent store did not create it");
		const unknown = await personOnlyStateCardsIn(tx, earlier);
		assert.equal(unknown, undefined, "the earlier lead is not a proved recipient");
		assert.equal(formatTeamNeeds([], unknown, "lead"), undefined, "unknown is not none");
	});

	// Seed retained cards and their private origins without registering or activating a card owner. The display
	// conversation and payload deliberately disagree with the origin; neither is evidence or part of the result.
	const childOrigin: CardOrigin = { projectId, team: otherTeam, by: { person: true } };
	const seed = async (tx: Tx, kind: string, createdAt: number, origin?: CardOrigin) => {
		const doc = await needsIn(tx);
		const id = `n${doc.next++}`;
		const record = { id, kind, projectId, conversationId: root, callId: null, createdAt, data: { text: "Private card words", team } } as never;
		if (doc.registeredItems === undefined) doc.registeredItems = { [id]: record };
		else doc.registeredItems[id] = record;
		if (origin !== undefined) {
			if (doc.origins === undefined) doc.origins = { [id]: { card: origin } };
			else doc.origins[id] = { card: origin };
		}
		return { id, kind };
	};
	const { bulk, first } = await commit(async (tx) => {
		const bulk = [];
		for (let i = 0; i < 30; i++) bulk.push(await seed(tx, "teamSettings", at + 4 + 2 * i, childOrigin));
		const first = await seed(tx, "teamLead", at, childOrigin);
		return { bulk, first };
	});
	// The approval ties with the late-inserted card. The next ordinary decision is just outside the combined cap.
	const want = [approval, first, ...bulk.slice(0, 28), boundary, ...bulk.slice(28), late];
	await commit((tx) => checkIn(tx, want, 4));
	await commit(async (tx) => {
		for (let i = 0; i < 30; i++) await seed(tx, "teamRule", at - 100 + i, { ...childOrigin, team });
		await seed(tx, "teamLead", at - 3, { ...childOrigin, by: { agentId: lead, conversationId: current } });
		await seed(tx, "teamSettings", at - 2);
		await checkIn(tx, want, 4);
	});
	await commit((tx) => checkIn(tx, want, 4));

	const receiver = { watcherConversation: current };
	const watcherText = `Under Needs you: 42 (approval), conversation ${current}; n902 (question), conversation ${current}.`;
	await commit(async (tx) => {
		const cards = await personOnlyStateCardsIn(tx, current);
		assert.equal(formatTeamNeeds(ordinary, cards, receiver), watcherText, "no card or other conversation affects watcher order or count");
		try {
			watcher = team;
			const unknown = await personOnlyStateCardsIn(tx, current);
			assert.equal(unknown, undefined, "the real card read cannot prove a watcher");
			assert.equal(formatTeamNeeds(ordinary, unknown, receiver), watcherText, "the watcher's own ordinary rows need no card proof");
		} finally { watcher = undefined; }
	});

	const withoutFirst = [approval, ...want.slice(2)];
	const withdrawIn = async (tx: Tx) => {
		assert.equal((await withdrawNeed(tx, first.id))?.id, first.id);
		await checkIn(tx, withoutFirst, 3); // The ordinary decision now makes the cut in the same transaction.
	};
	await assert.rejects(commit(async (tx) => {
		await withdrawIn(tx);
		throw new Error("roll back withdrawal");
	}), { message: "roll back withdrawal" });
	await commit((tx) => checkIn(tx, want, 4));
	await assert.rejects(commit(async (tx) => {
		(await needsIn(tx)).registeredItems = "damaged" as never;
		const unknown = await personOnlyStateCardsIn(tx, current);
		assert.equal(unknown, undefined, "the store is unreadable even for the proved lead");
		assert.equal(projectTeamNeeds(ordinary, unknown, "lead"), undefined);
		assert.equal(formatTeamNeeds(ordinary, unknown, "lead"), undefined, "no ordinary-only result from incomplete evidence");
		assert.equal(formatTeamNeeds([], unknown, "lead"), undefined, "no false empty part either");
		throw new Error("roll back damage");
	}), { message: "roll back damage" });
	await commit(withdrawIn);
	await restart();
	await commit((tx) => checkIn(tx, withoutFirst, 3));
});
step("SQLite card evidence joins ordinary Needs you before one cap, hiding private rows and following committed withdrawals");

{
	const cid = (id: number) => id as unknown as ConversationId;
	const worker = "test-worker", sibling = "test-sibling", foreign = "p-foreign";
	const title = "DO NOT SHOW: worker title or display name";
	const when = 1_000;
	const held = defineTask({ name: "test.working-row", version: 1, initial: () => ({ phase: "held" as const }),
		phases: { held: async () => assert.fail("the fixture task is not registered") }, abort: async () => assert.fail("the fixture never schedules a task") });
	const makeBusy = async (tx: Tx, id: number) => {
		const taskId = await tx.createTask(held, null, { ownership: { kind: "conversation" }, conversationId: cid(id) });
		(await tx.doc(LiveDoc, cid(id))).run = { taskId, inputs: [], turns: 0 };
	};
	await withWakeStore(async ({ commit, preview, read }) => {
		const leads = await commit(projectIn);
		const { root, current, earlier, other } = leads;
		await commit(async (tx) => { await teamIn(tx, leads); await putTeam(tx, otherTeamFixture(leads)); });
		const rows = (id = current) => commit((tx) => teamWorkingIn(tx, id));
		assert.equal(await rows(), undefined, "preview off grants no standing");
		await preview();

		const { limit, idle, first, same, bulk } = await commit(async (tx) => {
			const { agents } = await tx.doc(Agents);
			const projects = (await tx.doc(Projects)).projects;
			projects[foreign] = { ...projects[projectId]!, id: foreign, name: "Unrelated", conversation: null, earlier: [] };
			agents[worker] = { ...agents[lead]!, id: worker, name: title };
			agents[sibling] = { ...agents[worker]!, id: sibling };
			await putMember(tx, projectId, worker, team);
			await putMember(tx, projectId, sibling, otherTeam);
			const { conversations } = await tx.doc(Library);
			const make = async (fields: Partial<Meta> = {}, pin: string | null = team, busy = true) => {
				const id = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
				conversations[id] = { title, agentId: worker, projectId, access: "ask", createdAt: 50, updatedAt: when, ...fields };
				if (pin !== null) await pinTeamIn(tx, projectId, id, { teamId: pin });
				if (busy) await makeBusy(tx, id);
				return id;
			};
			// Even many lower ids in another team cannot crowd out an eligible row; the reader does not cap the list.
			for (let n = 0; n < 32; n++) await make({ agentId: sibling, createdAt: 0 }, otherTeam);
			for (const id of [root, current, earlier, other]) await makeBusy(tx, id);
			await make({ agentId: lead }); // Another conversation of the receiving lead is not a worker.
			await make({ agentId: top });
			await make({ agentId: otherLead });
			await make({ agentId: sibling }); // Pin and current membership disagree, in both directions.
			await make({}, otherTeam);
			await make({}, null); // A membership alone is not a placement.
			await make({ projectId: foreign });
			await make({ agentId: "missing-agent" });
			await make({ deleted: true });
			await make({ archivedAt: 2 });
			await make({ parent: 9_999_999 });
			const noTask = await make({}, team, false);
			(await tx.doc(LiveDoc, cid(noTask))).run = { taskId: "missing" as never, inputs: [], turns: 0 };
			const idle = await make({}, team, false);
			const limit = await make({ createdAt: 90 });
			(await tx.doc(LiveDoc, cid(limit))).generation = { attempt: 1, retry: { at: 2_000, error: "429: " + title } };
			const first = await make({ createdAt: 10, parent: earlier });
			(await tx.doc(LiveDoc, cid(first))).generation = { attempt: 1, retry: { at: 2_000, error: "connection lost" } };
			const same = await make({ createdAt: 10 });
			const bulk = [];
			for (let n = 0; n < 30; n++) bulk.push(await make());
			(await tx.doc(Wakes)).held[current] = { why: "stopped", since: when };
			await addTeamNews(tx, team, { kind: "change", text: title, ref: team });
			return { limit, idle, first, same, bulk };
		});
		const expected = [first, same, ...bulk, limit].map((conversation) => ({ conversation, agent: worker, since: when, limitUntil: conversation === limit ? 2_000 : null }));
		const writes: string[] = [];
		const observed = read().observeCommits({ advance: ({ changes }) => writes.push(...changes.map((change) => change.type)), end: () => {} });
		try {
			const result = await rows();
			assert.deepEqual(result, expected, "ordered by creation time then id, with the full filtered count");
			assert.ok(!JSON.stringify(result).includes(title));
			assert.deepEqual(await rows(), expected);
			assert.deepEqual(writes, [], "reading does not append entries, create documents, or consume anything");
		} finally { observed.detach(); }
		assert.equal(await rows(root), undefined, "unchanged top path");
		assert.equal(await rows(9_999_999), undefined, "missing durable conversation");
		assert.equal(await rows(idle), undefined, "an ordinary worker is not the receiving lead");
		assert.equal(await rows(earlier), undefined, "a former lead conversation cannot read even when a wake would follow it");
		assert.deepEqual(await commit((tx) => wakeTargetIn(tx, earlier)), { kind: "lead", target: { projectId, team, lead, conversationId: current } });
		watcher = team;
		assert.deepEqual(await rows(), [], "a watcher never gets worker details or counts");
		watcher = undefined;

		await commit(async (tx) => {
			const { conversations } = await tx.doc(Library);
			conversations[current]!.projectId = foreign;
			assert.equal(await teamWorkingIn(tx, current), undefined, "the receiver's project must still agree in the transaction");
			conversations[current]!.projectId = projectId;
			conversations[current]!.agentId = worker;
			assert.equal(await teamWorkingIn(tx, current), undefined, "a pin does not replace the lead's standing");
			conversations[current]!.agentId = lead;
			const record = (await storedTeamIn(tx, team))!;
			await putTeam(tx, { ...record, paused: { at: when, by: "person" } });
			assert.equal(await teamWorkingIn(tx, current), undefined);
			await putTeam(tx, record);
			const live = await tx.doc(LiveDoc, cid(limit));
			delete live.run;
			assert.equal((await teamWorkingIn(tx, current))?.some((row) => row.conversation === limit), false, "stopping the run wins over a leftover retry");
		});

		const fresh = await commit(async (tx) => {
			const next = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
			const { conversations } = await tx.doc(Library);
			conversations[next] = { ...conversations[current]!, freshFrom: current };
			await pinTeamIn(tx, projectId, next, { teamId: team });
			// Persist the same lineage change as Start Fresh, without scheduling anything in this harness.
			await putTeam(tx, teamFixture(leads, { conversation: next, earlier: [earlier, current] }));
			return next;
		});
		assert.equal(await rows(current), undefined);
		assert.deepEqual(await rows(fresh), expected.slice(0, -1), "a still-working child of an earlier lead is not itself earlier");
		await commit(async (tx) => {
			(await tx.doc(Teams)).preview!.on = false;
			assert.equal(await teamWorkingIn(tx, fresh), undefined, "the check sees preview changes in the same transaction");
		});
	});
	step("the dormant lead working read scopes committed runs, hides watcher detail, and never follows a stale receiver");
}

{
	const worker = "test-worker", sibling = "test-sibling", foreign = "p-foreign";
	const privateText = "DO NOT SHOW: report body, worker name, title, or task label";
	const context = BACKGROUND_CONTEXT;
	const cid = (id: number) => id as unknown as ConversationId;
	const input = (text: string) => ({ type: "input" as const, content: text, requestId: text });
	const statusKind = "test.report-status";
	let place: HarnessSettings["placeInput"];
	await withWakeStore(async ({ commit, preview, read, restart }) => {
		const leads = await commit(projectIn);
		const { root, current, earlier, other } = leads;
		await commit(async (tx) => { await teamIn(tx, leads); await putTeam(tx, otherTeamFixture(leads)); });
		const rows = (id = current) => commit((tx) => teamReportsIn(tx, id));
		assert.equal(await rows(), undefined, "the preview is required");
		await preview();
		assert.deepEqual(await rows(), [], "no reports yields no rows");
		assert.equal(await read().snapshot(Reports, context), undefined);
		let checked = false;
		place = async (tx, id, _now, placement) => {
			assert.equal(id, current);
			assert.equal(await teamReportsIn(tx, Number(id), placement), undefined, "a placement existence reader is not watcher proof");
			assert.deepEqual(await teamReportsIn(tx, Number(id), { conversationExists: placement.conversationExists, watcherProofIn: teamWatcherProofIn }), []);
			checked = true;
		};
		const first = (await read().conversation(cid(current), context))!;
		await first.submit(input("no reports"), context);
		await first.waitForIdle(context);
		assert.ok(checked);
		assert.equal(await read().snapshot(Reports, context), undefined, "placement does not create Reports");
		place = undefined;

		const { currentChild, earlierChild, archived, otherChild, receipt } = await commit(async (tx) => {
			const { projects } = await tx.doc(Projects);
			projects[foreign] = { ...projects[projectId]!, id: foreign, conversation: null, earlier: [] };
			const { agents } = await tx.doc(Agents);
			agents[worker] = { ...agents[lead]!, id: worker, name: privateText };
			agents[sibling] = { ...agents[worker]!, id: sibling };
			await putMember(tx, projectId, worker, team);
			await putMember(tx, projectId, sibling, otherTeam);
			const { conversations } = await tx.doc(Library);
			const make = async (parent: number | undefined, fields: Partial<Meta> = {}, pin: string | null = team) => {
				const id = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
				conversations[id] = { title: privateText, agentId: worker, projectId, access: "ask", createdAt: 1, updatedAt: 1, ...(parent === undefined ? {} : { parent }), ...fields };
				if (pin !== null) await pinTeamIn(tx, projectId, id, { teamId: pin });
				return id;
			};
			const currentChild = await make(current), earlierChild = await make(earlier), archived = await make(current, { archivedAt: 2 });
			const otherChild = await make(other, { agentId: sibling }, otherTeam);
			const reports: Report[] = [];
			let nextSubmission = 100;
			const add = (conversationId: number, fields: Partial<Report> = {}) => {
				const report: Report = { submissionId: ++nextSubmission, conversationId, agentId: worker, title: privateText,
					team, batch: null, work: 41, ended: { at: 20, outcome: "failed" }, delivered: null, ...fields };
				reports.push(report);
				return report;
			};
			add(earlierChild);
			const pending = { key: "private-wake", kind: "subchat", ref: String(currentChild), label: privateText,
				ended: "failed", text: privateText, at: 20, report: nextSubmission + 1 } as const;
			const receipt = add(currentChild, { pending });
			add(currentChild, { ended: { at: 10, outcome: "answered" } }); // Another run, not a duplicate.
			reports.push({ ...receipt });
			add(archived, { ended: { at: 25, outcome: "stopped" } }); // Archiving a stopped child need not give its report.
			for (let at = 30; at < 60; at++) add(currentChild, { ended: { at, outcome: "answered" } });
			for (const by of ["wake", "wait", "read"] as const) {
				const given = add(currentChild, { delivered: { by, at: 22, conversationId: current } });
				reports.push({ ...given, delivered: null });
			}
			add(currentChild, { ended: null });
			delete add(currentChild).team; // A flat report has no stored team field.
			add(currentChild, { team: otherTeam });
			add(currentChild, { agentId: sibling });
			add(otherChild, { team: otherTeam, agentId: sibling });
			add(await make(other)); // Same pin and worker, but a sibling lead owns the parent.
			add(await make(root));
			add(await make(await make(current))); // A nested sub-chat does not belong directly to the lead.
			add(await make(undefined));
			add(await make(current, {}, null));
			add(await make(current, {}, otherTeam));
			add(await make(current, { projectId: foreign }));
			add(await make(current, { deleted: true }));
			add(await make(current, { agentId: lead }), { agentId: lead });
			add(9_999_999);
			const doc = await tx.doc(Reports);
			doc.projects[projectId] = reports;
			doc.projects[foreign] = [{ ...receipt, submissionId: ++nextSubmission }];
			(await tx.doc(Wakes)).arrived[current] = [pending];
			await addTeamNews(tx, team, { kind: "report", text: privateText, ref: String(currentChild) });
			return { currentChild, earlierChild, archived, otherChild, receipt: receipt.submissionId };
		});
		const expected = [
			{ conversation: currentChild, at: 10, outcome: "answered" },
			{ conversation: currentChild, at: 20, outcome: "failed" },
			{ conversation: earlierChild, at: 20, outcome: "failed" },
			{ conversation: archived, at: 25, outcome: "stopped" },
			...Array.from({ length: 30 }, (_, i) => ({ conversation: currentChild, at: 30 + i, outcome: "answered" })),
		];
		const writes: string[] = [];
		const observed = read().observeCommits({ advance: ({ changes }) => writes.push(...changes.map((change) => change.type)), end: () => {} });
		try {
			assert.deepEqual(await rows(), expected, "only ordered status fields, with no cap or duplicate runs");
			assert.deepEqual(await rows(), expected, "reading leaves the same rows unread");
			assert.deepEqual(await rows(other), [{ conversation: otherChild, at: 20, outcome: "failed" }]);
			assert.equal(await rows(root), undefined);
			assert.equal(await rows(earlier), undefined);
			assert.equal(await rows(currentChild), undefined);
			assert.equal(await rows(9_999_999), undefined);
			watcher = team;
			assert.deepEqual(await rows(), [], "a watcher gets no rows or count");
			assert.deepEqual(writes, [], "no entries, deliveries, receipts, wakes, or news changed");
		} finally {
			watcher = undefined;
			observed.detach();
		}
		await restart();
		assert.deepEqual(await rows(), expected, "unread status persists across reopen");

		const conv = (await read().conversation(cid(current), context))!;
		const reportState = () => Promise.all([read().snapshot(Reports, context), read().snapshot(Teams, context), read().snapshot(Wakes, context)]);
		const saved = await reportState();
		const entries = async () => (await conv.entries({ order: "ascending" }, 20, undefined, context)).items;
		const inbox = () => read().snapshot(InboxDoc, conv.id, context);
		const queued = await commit(async (tx) => {
			const live = await tx.doc(LiveDoc, conv.id);
			live.compactions = [{ taskId: "test-report-busy" as never, trigger: "manual", blocking: true, attempt: 1 }];
			const id = await conv.submit(tx, { ...input("queued"), whenBusy: "steer" });
			delete live.compactions;
			return id;
		});
		const before = await entries();
		const pending = await inbox();
		assert.deepEqual(pending?.items.map(({ id }) => id), [queued]);
		const retry = () => conv.submit(input("drain"), context);
		const rollback = new Error("discard this placement after its status reads");
		let placements = 0;
		let discard = true;
		place = async (tx, id, _now, placement) => {
			assert.equal(id, current, "the read is for the real receiving conversation");
			const status = (receiver = Number(id)) => teamReportsIn(tx, receiver, { conversationExists: placement.conversationExists, watcherProofIn: teamWatcherProofIn });
			if (++placements === 2) {
				// The first queued input has already placed an entry in this transaction.
				await assert.rejects(tx.conversation(id), ReadAfterWrite);
				assert.equal(await teamReportsIn(tx, Number(id)), undefined, "the ordinary read still cannot pass the table guard");
			}
			const statuses = await status();
			assert.deepEqual(statuses, expected, "current and earlier parents both retain eligible unread status");
			if (placements !== 2) return; // The first hook leaves the earlier table write to Harness.
			await tx.appendEntry(id, { kind: statusKind, data: statuses! });
			if (!discard) return;

			assert.equal(await status(earlier), undefined, "do not route from an earlier receiver");
			const doc = await tx.doc(Teams);
			const siblingTeam = doc.projects[projectId]!.teams[otherTeam]!;
			siblingTeam.earlier = [current];
			assert.equal(await status(), undefined, "a retained claim conflicts with the exact receiver");
			siblingTeam.earlier = [];
			const { agents } = await tx.doc(Agents);
			agents[lead]!.mcpServers = ["test-outside-source"];
			assert.deepEqual(await status(), [], "a proved watcher gets no worker status");
			agents[lead]!.mcpServers = "damaged" as never;
			assert.equal(await status(), undefined, "unreadable watcher evidence is not an empty result");
			delete agents[lead]!.mcpServers;

			siblingTeam.conversation = earlier;
			doc.projects[foreign] = { teams: {}, members: {}, news: {}, conversationTeams: { [currentChild]: team } };
			assert.deepEqual(await status(), [{ conversation: archived, at: 25, outcome: "stopped" }],
				"a conflicting earlier parent and a foreign pin are both hidden");
			siblingTeam.conversation = other;
			delete doc.projects[foreign];

			const { conversations } = await tx.doc(Library);
			const teamEntry = doc.projects[projectId]!;
			const report = (await tx.doc(Reports)).projects[projectId]!.find((row) => row.submissionId === receipt)!;
			const missing = 9_999_999;
			conversations[missing] = { ...conversations[currentChild]! };
			teamEntry.conversationTeams![missing] = team;
			assert.deepEqual(await status(), expected, "a worker with Library and a pin but no SQLite conversation stays hidden");
			const staged = (await tx.createConversation({ ownership: { kind: "ownerless" } })).id;
			const stagedId = Number(staged);
			conversations[stagedId] = { ...conversations[currentChild]! };
			teamEntry.conversationTeams![stagedId] = team;
			report.conversationId = stagedId;
			assert.equal(await status(), undefined, "an overlapping worker creation is unknown, not absent");
			report.conversationId = currentChild;
			conversations[stagedId] = { ...conversations[earlier]! };
			teamEntry.teams[team]!.earlier = [stagedId];
			conversations[earlierChild]!.parent = stagedId;
			assert.equal(await status(), undefined, "an overlapping earlier parent creation is unknown");
			teamEntry.teams[team]!.conversation = stagedId;
			teamEntry.teams[team]!.earlier = [earlier, current];
			assert.equal(await status(stagedId), undefined, "a staged replacement cannot prove receiver existence");
			throw rollback;
		};
		await assert.rejects(retry(), rollback);
		assert.equal(placements, 2);
		assert.deepEqual(await entries(), before, "the first input and the second placement's status entry both rolled back");
		assert.deepEqual(await inbox(), pending, "the earlier input is still queued");
		assert.deepEqual(await reportState(), saved, "reports, pending wakes and news are untouched by rollback");
		discard = false;
		placements = 0;
		await retry();
		await conv.waitForIdle(context);
		assert.equal(placements, 2);
		assert.deepEqual((await entries()).filter(({ kind }) => kind === statusKind).map(({ data }) => data), [expected]);
		assert.deepEqual((await inbox())?.items, []);
		assert.deepEqual(await reportState(), saved, "committed status did not give a report, consume a wake, or clear news");
		place = undefined;

		const fresh = await commit(async (tx) => {
			const fresh = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
			const { conversations } = await tx.doc(Library);
			conversations[fresh] = { ...conversations[current]!, freshFrom: current };
			await putTeam(tx, teamFixture(leads, { conversation: fresh, earlier: [earlier, current] }));
			return fresh;
		});
		assert.equal(await rows(current), undefined, "no forwarding a stale receiver");
		assert.deepEqual(await rows(fresh), expected, "the new current conversation inherits the team's earlier parents");
		await commit(async (tx) => {
			const report = (await tx.doc(Reports)).projects[projectId]!.find((row) => row.submissionId === receipt)!;
			report.delivered = { by: "read", at: 99, conversationId: fresh };
			assert.deepEqual(await teamReportsIn(tx, fresh), expected.filter((row) => row.at !== 20 || row.conversation !== currentChild));
			// Loss of the earlier parent proof hides only its reports, even if the child is still pinned here.
			(await tx.doc(Library)).conversations[earlier]!.projectId = foreign;
			assert.deepEqual(await teamReportsIn(tx, fresh), expected.filter((row) => row.at !== 20));
			await putMember(tx, projectId, worker, otherTeam);
			assert.deepEqual(await teamReportsIn(tx, fresh), [], "a moved worker no longer has scope here");
			assert.deepEqual(await teamReportsIn(tx, other), [{ conversation: otherChild, at: 20, outcome: "failed" }], "a move does not retarget reports");
			assert.equal((await tx.doc(Reports)).projects[projectId]!.find((row) => row.conversationId === earlierChild)!.delivered, null);
			(await tx.doc(Teams)).preview!.on = false;
			assert.equal(await teamReportsIn(tx, fresh), undefined);
		});
	}, { placeInput: async (...args) => place?.(...args) });
	step("the dormant lead report read uses exact placement evidence even after queued writes, without giving reports");
}

{
	const context = BACKGROUND_CONTEXT;
	const worker = "test-run-worker", moved = "test-run-moved", removed = "test-run-removed", foreign = "p-foreign";
	const privateText = "DO NOT SHOW: worker title, retry, checkpoint, or task kind";
	const cid = (id: number) => id as unknown as ConversationId;
	const input = (text: string) => ({ type: "input" as const, content: text, requestId: text });
	const imitation = defineTask<Record<string, never>, { phase: "prepare"; attempt: number }, null>({
		name: "test.pi.generation", version: GenerationTask.definition.version, initial: () => ({ phase: "prepare", attempt: 1 }),
		phases: { prepare: async () => assert.fail("the impostor is never scheduled") },
		abort: async () => assert.fail("the impostor is never aborted") });
	const resultKind = "test.placed-worker-identity";
	let place: HarnessSettings["placeInput"];
	await withWakeStore(async ({ commit, preview, read, restart }) => {
		const ids = await commit(projectIn);
		const { root, earlier, current, other } = ids;
		await commit(async (tx) => { await teamIn(tx, ids); await putTeam(tx, otherTeamFixture(ids)); });
		await preview();
		const missingChat = Number.MAX_SAFE_INTEGER - 1;
		const missingTask = Number.MAX_SAFE_INTEGER as TaskId;
		const fixture = await commit(async (tx) => {
			const { projects } = await tx.doc(Projects);
			projects[foreign] = { ...projects[projectId]!, id: foreign, conversation: null, earlier: [] };
			const { agents } = await tx.doc(Agents);
			for (const agent of [worker, moved, removed]) {
				agents[agent] = { ...agents[lead]!, id: agent, name: privateText };
				await putMember(tx, projectId, agent, agent === moved ? otherTeam : team);
			}
			agents[removed]!.removedAt = 2;
			const { conversations } = await tx.doc(Library);
			const meta: Meta = { projectId, agentId: worker, title: privateText, access: "ask", createdAt: 1, updatedAt: 99 };
			const make = async (fields: Partial<Meta> = {}, pin: string | null = team) => {
				const chat = (await tx.createConversation({ ownership: { kind: "ownerless" } })).id;
				conversations[Number(chat)] = { ...meta, ...fields };
				if (pin !== null) await pinTeamIn(tx, projectId, Number(chat), { teamId: pin });
				return chat;
			};
			const create = (chat: ConversationId, owner?: TaskId) => tx.createTask(imitation, {}, {
				ownership: owner === undefined ? { kind: "conversation" } : { kind: "task", taskId: owner }, conversationId: chat,
			});
			const generation = (chat: ConversationId) => tx.createTask(GenerationTask, {}, {
				ownership: { kind: "conversation" }, conversationId: chat,
			});
			const point = async (chat: ConversationId, taskId: TaskId, afterRun = false) => {
				const inputs = afterRun ? [] : [(await tx.createSubmission({ conversationId: chat, type: "input", status: "queued" })).id];
				(await tx.doc(LiveDoc, chat)).run = { taskId, inputs, turns: 0, ...(afterRun ? { afterRun: {} } : {}) };
			};
			const linked = await make({ parent: earlier });
			const exact = await generation(linked);
			await point(linked, exact);
			const lookalike = await make({ parent: Number(linked) });
			const impostor = await create(lookalike);
			await point(lookalike, impostor);
			const wrong = await make({ parent: Number(linked) });
			await point(wrong, exact);
			const noRun = await make({ parent: current });
			(await tx.doc(LiveDoc, noRun)).generation = { attempt: 2, retry: { at: 123, error: "429: " + privateText } };
			const noDoc = await make();
			await tx.retireDoc(LiveDoc, noDoc);
			const unknown = await make();
			await point(unknown, 0 as TaskId);
			const afterRun = await make();
			const answered = await generation(afterRun);
			await point(afterRun, answered, true);
			// Persist identical checkpoints and eligible statuses for both kinds without running either task.
			const internal = tx as Tx & Pick<Transaction, "stagedTasks" | "setTask">;
			const until = Date.now() + 86_400_000;
			for (const task of internal.stagedTasks()) {
				if (task.id !== exact && task.id !== impostor && task.id !== answered) continue;
				assert.equal(task.state.status, "pending");
				assert.deepEqual(task.state.checkpoint, GenerationTask.definition.initial({}));
				internal.setTask({ ...task, state: { ...task.state, status: "sleeping", until } });
			}
			const stale = await make();
			await point(stale, missingTask);
			const ended = await make(), finishing = await make(), aborting = await make();
			const terminal = await create(ended), completing = await create(finishing), aborted = await create(aborting);
			await create(finishing, completing); // Ordinary owned work holds the completing receipt.
			await point(ended, terminal);
			await point(finishing, completing);
			await point(aborting, aborted);

			const conflicting = await make(), retained = await make(), outside = await make(), claimed = await make();
			const { projects: trees } = await tx.doc(Teams);
			trees[foreign] = { teams: {}, members: {}, news: {}, conversationTeams: { [Number(conflicting)]: team } };
			Object.assign(trees[projectId]!, { frozenConversations: { [Number(retained)]: true } });
			const sibling = trees[projectId]!.teams[otherTeam]!;
			sibling.earlier.push(Number(claimed));
			sibling.outsideTextIn = [Number(outside)];
			await make({ parent: other });
			await make({ parent: Number(retained) });
			await make({ projectId: foreign });
			await make({ projectAgentId: "unresolved-copy" });
			await make({ agentId: moved });
			await make({ agentId: removed });
			await make({ agentId: "missing-worker" });
			await make({ agentId: lead });
			await make({}, null);
			await make({}, otherTeam);
			conversations[missingChat] = meta;
			await pinTeamIn(tx, projectId, missingChat, { teamId: team });
			return { linked, exact, lookalike, impostor, wrong, noRun, noDoc, unknown, afterRun, stale, ended, finishing, aborting, terminal, completing, aborted };
		});
		const { linked, exact, lookalike, impostor, wrong, noRun, noDoc, unknown, afterRun, stale, ended, finishing, aborting, terminal, completing, aborted } = fixture;
		const replace = (tx: Tx, record: Parameters<Transaction["setTask"]>[0]) => (tx as Tx & Pick<Transaction, "setTask">).setTask(record);
		const [end, finish, abort] = await Promise.all([terminal, completing, aborted].map((id) => read().getTask(id, context)));
		const task = await read().getTask(exact, context), fake = await read().getTask(impostor, context);
		assert.equal(task?.kind, GenerationTask.definition.name);
		assert.equal(fake?.kind, imitation.definition.name);
		assert.deepEqual(fake?.state, task?.state, "a matching checkpoint and status cannot prove the registered kind");
		await commit((tx) => {
			replace(tx, { ...end!, state: { status: "terminal", outcome: { status: "completed", result: null } }, memos: undefined });
			replace(tx, { ...finish!, state: { status: "completing", outcome: { status: "completed", result: null } }, memos: undefined });
			replace(tx, { ...abort!, abortRequested: true });
		});
		assert.equal((await read().getTask(completing, context))?.state.status, "completing");
		assert.equal((await read().getTask(aborted, context))?.state.status, "pending");
		const accepted = [linked, lookalike, wrong, noRun, noDoc, unknown, afterRun, stale, ended, finishing, aborting];
		const labels = ["generation-match", "not-generation", "task-mismatch", "no-run", "no-live-doc", "unknown", "no-active-input",
			"task-mismatch", "task-mismatch", "task-mismatch", "task-mismatch"];
		const expected = { kind: "lead", workers: accepted.map((conversation, i) => ({ conversation: Number(conversation), agent: worker, evidence: labels[i] })) };
		const links = [exact, impostor, exact, missingTask, terminal, completing, aborted];
		const conv = () => read().conversation(cid(current), context).then((chat) => chat!);
		const entries = async () => (await (await conv()).entries({ order: "ascending" }, 50, undefined, context)).items;
		const inbox = () => read().snapshot(InboxDoc, cid(current), context);
		const save = () => Promise.all(accepted.map((chat) => read().snapshot(LiveDoc, chat, context)));
		const saved = await save();
		const receiving = await conv();
		const queued = await commit(async (tx) => {
			const live = await tx.doc(LiveDoc, receiving.id);
			live.compactions = [{ taskId: "test-identity-busy" as never, trigger: "manual", blocking: true, attempt: 1 }];
			const id = await receiving.submit(tx, { ...input("queued identity"), whenBusy: "steer" });
			delete live.compactions;
			return id;
		});
		const before = await entries(), pending = await inbox();
		assert.deepEqual(pending?.items.map(({ id }) => id), [queued]);
		const rollback = new Error("discard queued identity placement");
		let placements = 0, discard = true, reopened = false;
		place = async (tx, id, _now, placement) => {
			assert.equal(id, current);
			if (!reopened && ++placements !== 2) return; // The first queued input writes an entry before the second hook.
			if (!reopened) {
				await assert.rejects(tx.conversation(id), ReadAfterWrite);
				await assert.rejects(tx.task(exact), ReadAfterWrite);
			}
			const exists: ConversationId[] = [], runs: ConversationId[] = [], tasks: TaskId[] = [];
			const proof = {
				conversationExists: (chat: ConversationId) => { exists.push(chat); return placement.conversationExists(chat); },
				liveRunFacts: (chat: ConversationId) => { runs.push(chat); return placement.liveRunFacts(chat); },
				taskFacts: (taskId: TaskId) => { tasks.push(taskId); return placement.taskFacts(taskId); },
			};
			const identity = (receiver = Number(id)) => teamWorkingPlacementIdentityIn(tx, receiver, proof, teamWatcherProofIn);
			assert.equal(await identity(earlier), undefined, "not the new destination of an earlier lead");
			assert.equal(await identity(root), undefined, "top keeps its old state path");
			assert.equal(await identity(Number(linked)), undefined, "a worker cannot read lead state");
			assert.deepEqual(exists, []);
			const { agents } = await tx.doc(Agents);
			agents[lead]!.mcpServers = ["test-outside-source"];
			assert.deepEqual(await identity(), { kind: "watcher" }, "real watcher proof, not a wired boolean stub");
			assert.deepEqual(exists.splice(0), [id], "a watcher proves only its own existence");
			assert.deepEqual([runs, tasks], [[], []]);
			delete agents[lead]!.mcpServers;
			const observed = await identity();
			assert.deepEqual(observed, expected);
			assert.deepEqual(exists.splice(0), [id, linked, cid(earlier), ...accepted.slice(1), cid(missingChat)],
				"reject conflicting placement before probing a worker; prove each parent once, the earlier lead too");
			assert.deepEqual(runs.splice(0), accepted, "never inspect the receiver or a worker without a conversation row");
			assert.deepEqual(tasks.splice(0), links, "look up only the exact run's task, not any task of the worker");
			await tx.appendEntry(id, { kind: resultKind, data: observed! });
			if (!discard) return;

			// An injected classifier answers only watcher or not. It never decides that a chat, a version or a side chat is
			// a lead's conversation: the placement receiver refuses those before any classifier or existence probe.
			let classified = 0;
			const injected = async () => { classified++; return "non-watcher" as const; };
			const evidence = { conversationExists: proof.conversationExists, watcherProofIn: injected };
			const readers = {
				identity: () => teamWorkingPlacementIdentityIn(tx, Number(id), proof, injected),
				reports: () => teamReportsIn(tx, Number(id), evidence),
				work: () => teamWorkIn(tx, Number(id), evidence),
				handoffs: () => teamHandoffsIn(tx, Number(id), undefined, evidence),
				under: () => teamUnderIn(tx, Number(id), { watcherProofIn: injected }, { conversationExists: proof.conversationExists }),
			};
			for (const [name, reader] of Object.entries(readers)) {
				const before = classified;
				await reader();
				assert.ok(classified > before, `${name}: the injected non-watcher reaches the ordinary lead`);
			}
			assert.deepEqual(await readers.identity(), expected, "the injected non-watcher is otherwise taken as the live lead");
			const forget = () => { exists.splice(0); runs.splice(0); tasks.splice(0); };
			forget();
			classified = 0;
			const receiverMeta: Partial<Meta> = (await tx.doc(Library)).conversations[Number(id)]!;
			const kinds: Partial<Meta>[] = [{ chat: true }, { version: true }, { sideChat: { projectId } },
				{ chat: false as never }, { version: null as never }, { sideChat: null as never }];
			for (const kind of kinds) {
				Object.assign(receiverMeta, kind);
				for (const [name, reader] of Object.entries(readers)) {
					assert.equal(await reader(), undefined, `${name}: ${JSON.stringify(kind)} is never a live lead`);
				}
				for (const key of Object.keys(kind) as (keyof Meta)[]) delete receiverMeta[key];
			}
			assert.deepEqual([classified, exists, runs, tasks], [0, [], [], []], "refused before any classifier or existence probe");
			assert.deepEqual(await readers.identity(), expected, "the restored lead reads as before");
			forget();

			// The same receiver against the real classifier alone, no injected answer anywhere. A frozen, pinned or marked
			// receiver, in its own project or another, and a chat, version or side chat marker, damaged too, are refused by
			// every placed reader and by the classifier itself. Controls beside each prove the change, not the fixture, refuses.
			const receiver = Number(id);
			const site = { projectId, teamId: team, lead, conversationId: receiver };
			const realEvidence = { conversationExists: proof.conversationExists, watcherProofIn: teamWatcherProofIn };
			const real = {
				identity: () => teamWorkingPlacementIdentityIn(tx, receiver, proof, teamWatcherProofIn),
				reports: () => teamReportsIn(tx, receiver, realEvidence),
				work: () => teamWorkIn(tx, receiver, realEvidence),
				handoffs: () => teamHandoffsIn(tx, receiver, undefined, realEvidence),
				under: () => teamUnderIn(tx, receiver, { watcherProofIn: teamWatcherProofIn }, { conversationExists: proof.conversationExists }),
			};
			const proved = async (label: string) => {
				assert.equal(await teamWatcherProofIn(tx, site), "non-watcher", `${label}: the real classifier proves the lead`);
				for (const [name, reader] of Object.entries(real)) assert.notEqual(await reader(), undefined, `${name}: ${label} reads the lead`);
				assert.deepEqual(await real.identity(), expected, `${label}: the exact worker evidence`);
				forget();
			};
			await proved("positive control");
			const set = (target: object, key: string, value: unknown) => {
				const row = target as Record<string, unknown>;
				const had = Object.hasOwn(row, key), was = row[key];
				row[key] = value;
				return () => { if (had) row[key] = was; else delete row[key]; };
			};
			type Tree = { teams: Record<string, unknown>; conversationTeams?: Record<string, string>; frozenConversations?: Record<string, true> };
			const trees = (await tx.doc(Teams)).projects as unknown as Record<string, Tree>;
			const ownTree = trees[projectId]!, foreignTree = trees[foreign]!;
			const ownSibling = ownTree.teams[otherTeam] as { outsideTextIn?: number[] };
			const foreignTeam = "t-00000000-0000-0000-0000-0000000000f1";
			const foreignRow = teamFixture(ids, { id: foreignTeam, projectId: foreign, above: foreign, lead: otherLead, conversation: null, earlier: [] });
			const controls: [string, () => () => void][] = [
				["another project's live team, marking nothing here", () => set(foreignTree.teams, foreignTeam, foreignRow)],
				["another project's empty freeze map", () => set(foreignTree, "frozenConversations", {})],
				["its own team's pin restated", () => set(ownTree.conversationTeams!, String(receiver), team)],
			];
			const refusals: [string, () => () => void][] = [
				["frozen in its own project", () => set(ownTree, "frozenConversations", { ...ownTree.frozenConversations, [receiver]: true })],
				["frozen in another project", () => set(foreignTree, "frozenConversations", { [receiver]: true })],
				["pinned to another team of its project", () => set(ownTree.conversationTeams!, String(receiver), otherTeam)],
				["pinned in another project", () => set(foreignTree.conversationTeams!, String(receiver), team)],
				["marked by another team of its project", () => set(ownSibling, "outsideTextIn", [...ownSibling.outsideTextIn ?? [], receiver])],
				["marked by another project's team", () => set(foreignTree.teams, foreignTeam, { ...foreignRow, outsideTextIn: [receiver] })],
			];
			for (const [label, change] of controls) {
				const undo = change();
				await proved(label);
				undo();
			}
			for (const [label, change] of refusals) {
				const undo = change();
				assert.equal(await teamWatcherProofIn(tx, site), undefined, `the real classifier refuses a receiver ${label}`);
				for (const [name, reader] of Object.entries(real)) assert.equal(await reader(), undefined, `${name}: a receiver ${label}`);
				assert.deepEqual([runs, tasks], [[], []], `${label}: no worker probed`);
				forget();
				undo();
				await proved(`after ${label}`);
			}
			for (const kind of kinds) {
				Object.assign(receiverMeta, kind);
				const label = JSON.stringify(kind);
				assert.equal(await teamWatcherProofIn(tx, site), undefined, `the real classifier refuses a receiver ${label}`);
				for (const [name, reader] of Object.entries(real)) assert.equal(await reader(), undefined, `${name}: a receiver ${label}`);
				assert.deepEqual([exists, runs, tasks], [[], [], []], `${label}: refused before any existence probe`);
				for (const key of Object.keys(kind) as (keyof Meta)[]) delete receiverMeta[key];
				await proved(`after ${label}`);
			}

			{
				// A parent's metadata names it, but only its table row proves it: a worker parent or a permitted earlier
				// lead that is missing hides its children, and one written in this commit makes the whole read unknown.
				// Neither the child's run nor its task is read before its whole chain is proved.
				const { conversations } = await tx.doc(Library);
				const pins = (await tx.doc(Teams)).projects[projectId]!;
				const leadRow = pins.teams[team]!;
				const linkedMeta = conversations[Number(linked)]!, lookalikeMeta = conversations[Number(lookalike)]!;
				const without = (...gone: ConversationId[]) =>
					({ kind: "lead", workers: expected.workers.filter((row) => !gone.map(Number).includes(row.conversation)) });
				const rest = accepted.slice(3); // After linked, lookalike and wrong, every accepted worker is rootless or the receiver's.

				lookalikeMeta.parent = missingChat;
				assert.equal(await placement.conversationExists(cid(missingChat)), false);
				forget();
				assert.deepEqual(await identity(), without(lookalike), "a worker parent without a table row authorizes no child");
				assert.deepEqual(exists, [id, linked, cid(earlier), lookalike, cid(missingChat), wrong, ...rest], "the missing parent is asked once");
				assert.deepEqual(runs, [linked, wrong, ...rest], "no run of a child whose parent is missing");
				lookalikeMeta.parent = Number(linked);

				const ghost = Number.MAX_SAFE_INTEGER - 2;
				conversations[ghost] = { ...conversations[earlier]! };
				leadRow.earlier.push(ghost);
				linkedMeta.parent = ghost;
				assert.equal(await placement.conversationExists(cid(ghost)), false);
				forget();
				assert.deepEqual(await identity(), without(linked, lookalike, wrong), "an earlier lead without a table row authorizes no descendant");
				assert.deepEqual(exists, [id, linked, cid(ghost), lookalike, wrong, ...rest, cid(missingChat)]);
				assert.deepEqual(runs, rest, "no run under a missing earlier lead");
				leadRow.earlier.pop();
				delete conversations[ghost];
				linkedMeta.parent = earlier;

				const staged = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
				assert.equal(await placement.conversationExists(cid(staged)), undefined);
				conversations[staged] = { ...conversations[earlier]! };
				leadRow.earlier.push(staged);
				linkedMeta.parent = staged;
				forget();
				assert.equal(await identity(), undefined, "an earlier lead written in this commit is unknown, not an empty or partial list");
				assert.deepEqual([exists, runs, tasks], [[id, linked, cid(staged)], [], []]);
				leadRow.earlier.pop();
				linkedMeta.parent = earlier;

				const stagedMeta: Meta = { ...linkedMeta };
				delete stagedMeta.parent;
				conversations[staged] = stagedMeta;
				pins.conversationTeams![staged] = team;
				lookalikeMeta.parent = staged;
				forget();
				assert.equal(await identity(), undefined, "a worker parent written in this commit is unknown");
				assert.deepEqual(exists, [id, linked, cid(earlier), lookalike, cid(staged)]);
				assert.deepEqual(runs, [linked], "the child's run is not read before its parent is proved");
				lookalikeMeta.parent = Number(linked);
				delete pins.conversationTeams![staged];
				delete conversations[staged];
				forget();
				assert.deepEqual(await identity(), expected, "restored and unused, the staged conversation changes nothing");
				forget();
			}

			replace(tx, { ...task!, abortRequested: true });
			const overlap = expected.workers.map((row) => row.conversation === Number(linked) || row.conversation === Number(wrong)
				? { ...row, evidence: "unknown" } : row);
			assert.deepEqual(await identity(), { kind: "lead", workers: overlap }, "a staged task write is unknown, not a published mismatch");
			const staged = (await tx.createConversation({ ownership: { kind: "ownerless" } })).id;
			const { conversations } = await tx.doc(Library);
			conversations[Number(staged)] = { ...conversations[Number(linked)]! };
			await pinTeamIn(tx, projectId, Number(staged), { teamId: team });
			assert.equal(await identity(), undefined, "a staged eligible worker does not prove a conversation or an empty list");
			assert.ok(!runs.includes(staged));
			throw rollback;
		};
		const drain = async () => (await conv()).submit(input("drain identity"), context);
		await assert.rejects(drain(), rollback);
		assert.equal(placements, 2);
		assert.deepEqual(await entries(), before);
		assert.deepEqual(await inbox(), pending);
		assert.deepEqual(await save(), saved);
		assert.deepEqual(await read().getTask(exact, context), task);
		discard = false;
		placements = 0;
		await drain();
		await (await conv()).waitForIdle(context);
		assert.equal(placements, 2);
		const markers = async () => (await entries()).filter(({ kind }) => kind === resultKind).map(({ data }) => data);
		assert.deepEqual(await markers(), [expected]);
		assert.deepEqual((await inbox())?.items, []);
		assert.equal(await read().snapshot(LiveDoc, noDoc, context), undefined, "the missing LiveDoc was not created");
		await restart();
		reopened = true;
		assert.deepEqual(await markers(), [expected]);
		await (await conv()).submit(input("identity after reopen"), context);
		await (await conv()).waitForIdle(context);
		assert.deepEqual(await markers(), [expected, expected]);
		assert.deepEqual(await save(), saved, "identity observation never changes worker live documents");
	}, { placeInput: async (...args) => place?.(...args) });
	step("placed worker evidence proves the registered generation, not an impostor, execution or idle");
}

{
	const privateText = "DO NOT SHOW: hand-off title, message, or other private words";
	const own = `pi2:${team}`, childList = `pi2:${otherTeam}`, topList = `pi2:${projectId}`;
	const extraTeam = (n: number) => `t-00000000-0000-0000-0000-00000000000${n}`;
	const [sibling, grandchild, removed, unknown] = [3, 4, 5, 6].map(extraTeam) as [string, string, string, string];
	const held = defineTask({ name: "test.handoff-state", version: 1, initial: () => ({ phase: "held" as const }),
		phases: { held: async () => assert.fail("the fixture task is not registered") }, abort: async () => assert.fail("the fixture never schedules a task") });
	await withWakeStore(async ({ commit, preview, read, restart }) => {
		const leads = await commit(projectIn);
		const { root, earlier, current, other } = leads;
		await commit(async (tx) => {
			await teamIn(tx, leads);
			await putTeam(tx, { ...otherTeamFixture(leads), above: team });
			const { agents } = await tx.doc(Agents);
			for (const [id, above] of [[sibling, projectId], [grandchild, otherTeam], [removed, team]] as const) {
				const peer = `lead-${id}`;
				agents[peer] = { ...agents[lead]!, id: peer };
				await putTeam(tx, teamFixture(leads, { id, above, lead: peer, conversation: null, earlier: [], ...(id === removed ? { removedAt: 1 } : {}) }));
			}
		});
		let unknownPeer: string | undefined;
		const readersFor = (tx: Tx): NonNullable<Parameters<typeof teamHandoffsIn>[3]> => ({
			watcherProofIn: async (original, site) => {
				if (original !== tx || site.projectId !== projectId || !await original.hasDoc(Teams)) return;
				const row = (await original.doc(Teams)).projects[projectId]!.teams[site.teamId];
				if (row?.lead !== site.lead || row?.conversation !== site.conversationId || unknownPeer === site.teamId) return;
				return watcher === site.teamId ? "watcher" : "non-watcher";
			},
			topWatcherProofIn: async (original, site) => {
				if (original !== tx || site.projectId !== projectId || site.teamId !== projectId || site.lead !== top || site.conversationId !== root) return;
				return watcher === projectId ? "watcher" : "non-watcher";
			},
		});
		const status = (id = current) => commit((tx) => teamHandoffsIn(tx, id, undefined, readersFor(tx)));
		assert.equal(await status(), undefined, "preview off grants no standing");
		await preview();
		assert.deepEqual(await status(), []);
		const saved = () => read().snapshot(Handoffs, BACKGROUND_CONTEXT);
		assert.equal(await saved(), undefined, "the empty read does not create pi2.handoffs");

		const staged: TeamHandoffRow = { id: "h1", from: projectId, to: team, state: "blocked", refs: [] };
		const rollback = new Error("roll back the first hand-off");
		await assert.rejects(commit(async (tx) => {
			(await tx.doc(Handoffs)).handoffs[staged.id] = { ...staged, projectId, title: privateText, thread: [], createdAt: 1, updatedAt: 1, closedAt: null };
			assert.deepEqual(await teamHandoffsIn(tx, current, undefined, readersFor(tx)), [staged], "the read sees the hand-off before its first commit");
			throw rollback;
		}), rollback);
		assert.deepEqual(await status(), [], "the rolled-back hand-off is no longer visible");
		assert.equal(await saved(), undefined, "the rollback leaves no singleton behind");

		const probes: WorkRef[] = [];
		const hasRef = async (tx: Tx, ref: Readonly<WorkRef>) => {
			probes.push(ref);
			assert.ok(ref.list === own || ref.list === childList, "never look up a hidden, foreign, or retired list");
			return await tx.hasDoc(TeamWork) && await resolveLocalWorkItemIn(tx, ref) !== undefined;
		};
		const rowsIn = (tx: Tx, id = current) => teamHandoffsIn(tx, id, hasRef, readersFor(tx));
		const rows = (id = current) => commit((tx) => rowsIn(tx, id));
		const task = await commit(async (tx) => {
			const task = await tx.createTask(held, null, { ownership: { kind: "conversation" }, conversationId: root as unknown as ConversationId });
			const receipt = await recordTeamCallIn(tx, task, { kind: "message", projectId, from: { team: projectId, agentId: top, conversationId: root, callId: "opener" },
				to: team, text: privateText, refs: [{ list: topList, number: 1 }] }, () => privateText, 20);
			const doc = await tx.doc(Handoffs);
			(await tx.doc(Wakes)).arrived[current] = [{ ...teamArrival(doc.messages[receipt.message]!), at: 20 }];
			await addTeamNews(tx, team, { kind: "team", text: privateText, ref: "h1" });
			const { lists } = await tx.doc(TeamWork);
			for (const list of [own, childList, `pi2:${sibling}`, `pi2:${removed}`]) {
				const item = (id: number) => ({ id, title: privateText, text: privateText, state: "open" as const, tier: null, takenBy: null, notes: [], result: null,
					filedBy: { kind: "person" as const }, createdAt: 1, updatedAt: 1, closedAt: null });
				lists[list] = { items: { 1: item(1), 2: item(2) }, next: 3 };
			}
			const add = (n: number, fields: Partial<Handoff> = {}) => {
				const id = `h${n}`;
				return doc.handoffs[id] = { id, projectId, from: team, to: otherTeam, title: privateText, state: "open", refs: [],
					thread: [`m${n + 1}`], createdAt: 30, updatedAt: 31, closedAt: null, ...fields };
			};
			// Insert newest first, including two ids whose lexical and numeric order differ.
			for (let n = 73; n >= 40; n--) add(n, { createdAt: 30 + n, updatedAt: 31 + n });
			add(10, { createdAt: 10, state: "blocked", refs: [
				{ list: childList, number: 1 }, { list: own, number: 2 }, { list: own, number: 1 }, { list: own, number: 1 }, { list: own, number: 3 },
				{ list: `pi2:${sibling}`, number: 1 }, { list: `pi2:${removed}`, number: 1 }, { list: "pi2:p-foreign", number: 1 },
				{ list: childList, number: 0 }, { list: childList, number: 1.5 }, { list: privateText, number: 1 },
			] });
			Object.assign(doc.handoffs.h10!.refs[0]!, { title: privateText });
			add(9, { createdAt: 10 });
			add(100, { from: sibling, to: team });
			add(101, { to: grandchild });
			add(102, { from: otherTeam, to: grandchild });
			add(103, { to: removed });
			add(104, { to: unknown });
			add(105, { projectId: "p-foreign" });
			add(106, { state: "ended", closedAt: 30 });
			add(107, { state: "done", closedAt: 30 });
			add(108, { id: "h9" });
			add(109, { to: team });
			add(110, { closedAt: 30 });
			add(111, { createdAt: -1 });
			add(112);
			Object.assign(doc.handoffs.h112!, { refs: privateText });
			doc.next = 114;
			return task;
		});
		const expected: TeamHandoffRow[] = [
			{ id: "h9", from: team, to: otherTeam, state: "open", refs: [] },
			{ id: "h10", from: team, to: otherTeam, state: "blocked", refs: [{ list: own, number: 1 }, { list: own, number: 2 }, { list: childList, number: 1 }] },
			{ id: "h1", from: projectId, to: team, state: "open", refs: [] },
			...Array.from({ length: 34 }, (_, i): TeamHandoffRow => ({ id: `h${40 + i}`, from: team, to: otherTeam, state: "open", refs: [] })),
		];
		const watches = () => read().snapshot(Wakes, BACKGROUND_CONTEXT);
		const receipt = () => read().snapshot(TeamCallReceipts, task, BACKGROUND_CONTEXT);
		const before = await Promise.all([saved(), watches(), receipt()]);
		const writes: string[] = [];
		const observer = read().observeCommits({ advance: ({ changes }) => writes.push(...changes.map(({ type }) => type)), end: () => {} });
		try {
			assert.deepEqual(await rows(), expected, "exact projection with no title, body, nested extra fields, or cap");
			assert.deepEqual(probes, [{ list: childList, number: 1 }, { list: own, number: 2 }, { list: own, number: 1 }, { list: own, number: 3 }]);
			assert.deepEqual(await rows(), expected, "unread messages still leave the same status");
			assert.deepEqual(await status(), expected.map((row) => ({ ...row, refs: [] })), "without item proof only the statuses are read");
			assert.equal(await status(root), undefined);
			assert.equal(await status(earlier), undefined);
			assert.equal(await status(9_999_999), undefined);
			assert.equal((await rows(other))?.some(({ id }) => id === "h1"), false);
			assert.equal(await commit((tx) => teamHandoffsIn(tx, current, hasRef, { watcherProofIn: readersFor(tx).watcherProofIn })),
				undefined, "the non-top proof is not a fallback for an unproved top peer");
			unknownPeer = otherTeam;
			assert.equal(await rows(), undefined, "an unproved peer gives no status, even with a different proved peer");
			unknownPeer = undefined;
			watcher = team;
			assert.deepEqual(await status(), [], "a watcher cannot see any hand-off rows");
			watcher = otherTeam;
			assert.deepEqual(await rows(), [expected[2]], "a watcher cannot be a hand-off counterparty");
			watcher = projectId;
			assert.deepEqual(await rows(), expected.filter(({ id }) => id !== "h1"), "the top peer's watcher proof also hides its hand-off");
			assert.deepEqual(await Promise.all([saved(), watches(), receipt()]), before);
			assert.deepEqual(writes, [], "no entries, deliveries, new receipts, wakes, or news changed");
		} finally {
			watcher = undefined;
			observer.detach();
		}
		await restart();
		assert.deepEqual(await rows(), expected, "closing and reopening SQLite does not change status");
		await assert.rejects(commit(async (tx) => {
			const tree = (await tx.doc(Teams)).projects[projectId]!;
			tree.teams[otherTeam]!.paused = { by: "person", at: 1 };
			assert.deepEqual(await rowsIn(tx), expected, "a paused peer retains standing for status");
			(await tx.doc(Library)).conversations[other]!.agentId = lead;
			assert.deepEqual(await rowsIn(tx), [expected[2]], "a mismatched peer lead is not proved by its team record alone");
			Object.assign(await tx.doc(Handoffs), { handoffs: null });
			assert.equal(await rowsIn(tx), undefined, "a malformed singleton is not an empty result");
			throw rollback;
		}), rollback);
		const fresh = await commit(async (tx) => {
			await putTeam(tx, { ...otherTeamFixture(leads), above: team, list: "above" });
			const withoutChildList = expected.map((row) => ({ ...row, refs: row.refs.filter((ref) => ref.list !== childList) }));
			assert.deepEqual(await rowsIn(tx), withoutChildList, "a detached list is hidden, even with its items still stored");
			await putTeam(tx, otherTeamFixture(leads));
			assert.deepEqual(await rowsIn(tx), [expected[2]], "reparenting removes the hand-off relationship immediately");
			const fresh = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
			const { conversations } = await tx.doc(Library);
			conversations[fresh] = { ...conversations[current]!, freshFrom: current };
			await putTeam(tx, teamFixture(leads, { conversation: fresh, earlier: [earlier, current] }));
			return fresh;
		});
		assert.equal(await rows(current), undefined, "do not retarget a stale receiver");
		assert.deepEqual(await rows(fresh), [expected[2]], "the new exact lead can read its team's hand-off");
	});
	step("the dormant hand-off read follows SQLite and staged writes, without delivery, creation or watcher access");

	const context = BACKGROUND_CONTEXT;
	const cid = (id: number) => id as unknown as ConversationId;
	const input = (text: string) => ({ type: "input" as const, content: text, requestId: text });
	const statusKind = "test.handoff-status";
	// Every Session table read a Tx offers. After the placement's first table write each throws ReadAfterWrite.
	const tableReads = ["conversation", "entry", "task", "scanConversations", "scanEntries", "scanTasks", "latestHeadMarker",
		"latestEntryId", "submission", "submissionByRequest"] as const;
	let place: HarnessSettings["placeInput"];
	await withWakeStore(async ({ commit, preview, read }) => {
		const leads = await commit(projectIn);
		const { root, current, earlier, other } = leads;
		const siblingList = `pi2:${sibling}`;
		const task = await commit(async (tx) => {
			await teamIn(tx, leads);
			await putTeam(tx, { ...otherTeamFixture(leads), above: team });
			(await tx.doc(Agents)).agents["test-sibling"] = { ...(await tx.doc(Agents)).agents[lead]!, id: "test-sibling" };
			await putTeam(tx, teamFixture(leads, { id: sibling, lead: "test-sibling", conversation: null, earlier: [] }));
			const item: WorkItem = { id: 1, title: privateText, text: privateText, state: "open", tier: null, takenBy: null,
				notes: [], result: null, filedBy: { kind: "person" }, createdAt: 1, updatedAt: 1, closedAt: null };
			const { lists } = await tx.doc(TeamWork);
			for (const list of [own, childList, siblingList]) lists[list] = { items: { 1: { ...item } }, next: 2 };
			(await tx.doc(Work)).projects[projectId] = { items: { 1: { ...item } }, next: 2 };
			const task = await tx.createTask(held, null, { ownership: { kind: "conversation" }, conversationId: cid(root) });
			const incoming = await recordTeamCallIn(tx, task, { kind: "message", projectId, from: { team: projectId, agentId: top, conversationId: root, callId: "placement-opener" },
				to: team, text: privateText, refs: [{ list: topList, number: 1 }] }, () => privateText, 1);
			const doc = await tx.doc(Handoffs);
			(await tx.doc(Wakes)).arrived[current] = [{ ...teamArrival(doc.messages[incoming.message]!), at: 1 }];
			await addTeamNews(tx, team, { kind: "team", text: privateText, ref: "h1" });
			doc.handoffs.h2 = { id: "h2", projectId, from: team, to: otherTeam, state: "blocked", thread: [], title: privateText,
				createdAt: 2, updatedAt: 3, closedAt: null, refs: [
					{ list: childList, number: 1 }, { list: own, number: 2 }, { list: own, number: 1 },
					{ list: otherLead, number: 1 }, { list: siblingList, number: 1 },
				] };
			return task;
		});
		await preview();
		const incoming: TeamHandoffRow = { id: "h1", from: projectId, to: team, state: "open", refs: [] };
		const outgoing: TeamHandoffRow = { id: "h2", from: team, to: otherTeam, state: "blocked", refs: [{ list: own, number: 1 }, { list: childList, number: 1 }] };
		const conv = (await read().conversation(cid(current), context))!;
		const entries = async () => (await conv.entries({ order: "ascending" }, 20, undefined, context)).items;
		const inbox = () => read().snapshot(InboxDoc, conv.id, context);
		const saved = () => Promise.all([read().snapshot(Handoffs, context), read().snapshot(Wakes, context), read().snapshot(Teams, context),
			read().snapshot(TeamCallReceipts, task, context), read().snapshot(TeamWork, context), read().snapshot(Work, context), read().snapshot(Wakeups, context)]);
		const beforeStores = await saved();
		assert.equal(beforeStores[6], undefined, "the fixture has no wake-ups for the read to open");
		const queued = await commit(async (tx) => {
			const live = await tx.doc(LiveDoc, conv.id);
			live.compactions = [{ taskId: "test-handoff-busy" as never, trigger: "manual", blocking: true, attempt: 1 }];
			const id = await conv.submit(tx, { ...input("queued hand-off status"), whenBusy: "steer" });
			delete live.compactions;
			return id;
		});
		const before = await entries(), pending = await inbox();
		assert.deepEqual(pending?.items.map(({ id }) => id), [queued]);
		const rollback = new Error("discard the queued hand-off status placement");
		let placements = 0, discard = true;
		place = async (tx, id, _now, placement) => {
			assert.equal(id, current);
			if (++placements === 1) return; // Harness places the earlier queued input before the second read.
			assert.equal(placements, 2);
			await assert.rejects(tx.conversation(id), ReadAfterWrite);
			assert.equal(await teamHandoffsIn(tx, Number(id)), undefined, "the ordinary reader still stops at the table guard");
			assert.equal(await teamHandoffsIn(tx, Number(id), undefined, { watcherProofIn: teamWatcherProofIn, topWatcherProofIn }), undefined,
				"exact proofs without the placement's existence proof do not fall back past the table guard");

			// From here every status read must answer from documents, the original tx's proofs and conversationExists alone.
			const sessionReads: string[] = [];
			const guarded = tx as unknown as Record<string, unknown>;
			for (const name of tableReads) {
				guarded[name] = () => {
					sessionReads.push(name);
					return Promise.reject(new ReadAfterWrite(`Tx.${name}()`));
				};
			}
			const inspect = async () => {
				const evidence = { conversationExists: placement.conversationExists, watcherProofIn: teamWatcherProofIn, topWatcherProofIn };
				const probes: [boolean, WorkRef][] = [];
				const status = (receiver = Number(id)) => teamHandoffsIn(tx, receiver, async (from, ref) => {
					probes.push([from === tx, ref]);
					return await resolveLocalWorkItemIn(from, ref) !== undefined;
				}, evidence);
				const rows = await status();
				assert.deepEqual(rows, [incoming, outgoing]);
				assert.deepEqual(probes, [[true, { list: childList, number: 1 }], [true, { list: own, number: 2 }], [true, { list: own, number: 1 }]],
					"only exact readable lists reach the original transaction's item probe; a real hidden item or a list name is not a grant");
				await tx.appendEntry(id, { kind: statusKind, data: rows });
				if (!discard) return;

				assert.equal(await teamHandoffsIn(tx, Number(id), undefined, placement), undefined, "existence alone is not receiver proof");
				assert.equal(await teamHandoffsIn(tx, Number(id), undefined, { ...evidence, topWatcherProofIn: undefined }), undefined,
					"no fallback to the non-top proof or installed watcher predicate for the top peer");
				assert.equal(await teamHandoffsIn(tx, Number(id), undefined, { ...evidence, watcherProofIn: async () => { throw new Error("unreadable proof"); } }),
					undefined, "a failing proof is unknown at placement, not a rejection or an empty list");
				assert.deepEqual(await teamHandoffsIn(tx, Number(id), undefined, evidence), [incoming, { ...outgoing, refs: [] }]);
				assert.equal(await status(root), undefined, "unchanged top receiver path");
				assert.equal(await status(earlier), undefined, "an earlier receiver is not the binding");

				const { agents } = await tx.doc(Agents);
				agents[lead]!.mcpServers = ["outside-receiver"];
				assert.deepEqual(await status(), [], "a proved watcher receiver gets no hand-off details");
				agents[lead]!.mcpServers = "damaged" as never;
				assert.equal(await status(), undefined, "unknown receiver policy is not proved empty");
				delete agents[lead]!.mcpServers;
				agents[top]!.mcpServers = ["outside-top"];
				assert.deepEqual(await status(), [outgoing], "a proved top watcher is hidden");
				agents[otherLead]!.mcpServers = ["outside-child"];
				assert.deepEqual(await status(), [], "both peer watchers are known ineligible");
				delete agents[top]!.mcpServers;
				assert.deepEqual(await status(), [incoming], "a proved non-top watcher is hidden");
				agents[otherLead]!.mcpServers = "damaged" as never;
				assert.equal(await status(), undefined, "unreadable peer policy is not evidence that the peer is absent");
				delete agents[otherLead]!.mcpServers;

				const child = (await tx.doc(Teams)).projects[projectId]!.teams[otherTeam]!;
				child.paused = { at: 3, by: "person" };
				assert.deepEqual(await status(), [incoming, outgoing], "pause alone does not remove an adjacent peer");
				child.above = projectId;
				assert.deepEqual(await status(), [incoming], "a staged edge change hides the outgoing hand-off");
				child.above = team;
				delete child.paused;
				child.removedAt = 3;
				assert.deepEqual(await status(), [incoming], "a removed peer no longer has standing");
				delete child.removedAt;
				const { lists } = await tx.doc(TeamWork);
				delete lists[childList]!.items[1];
				assert.deepEqual(await status(), [incoming, { ...outgoing, refs: [{ list: own, number: 1 }] }], "item evidence sees staged list edits");

				const { conversations } = await tx.doc(Library);
				const project = (await tx.doc(Projects)).projects[projectId]!;
				const staged = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
				for (const [peer, previous, remaining] of [[project, root, outgoing], [child, other, incoming]] as const) {
					const missing = 9_999_999;
					conversations[previous]!.archivedAt = 3;
					assert.deepEqual((await status())?.map(({ id }) => id), [remaining.id], "a saved edge does not replace the peer's current standing");
					delete conversations[previous]!.archivedAt;
					conversations[missing] = { ...conversations[previous]! };
					peer.conversation = missing;
					assert.equal(await placement.conversationExists(cid(missing)), false);
					assert.deepEqual((await status())?.map(({ id }) => id), [remaining.id], "a peer proved absent is hidden: Library and lineage alone do not prove it exists");
					delete conversations[missing];
					conversations[staged] = { ...conversations[previous]! };
					peer.conversation = staged;
					assert.equal(await placement.conversationExists(cid(staged)), undefined);
					assert.equal(await status(), undefined, "an overlapping peer creation is unknown, not absent");
					peer.conversation = previous;
					delete conversations[staged];
				}
				conversations[staged] = { ...conversations[current]! };
				await teamIn(tx, leads, { conversation: staged, earlier: [earlier, current] });
				assert.equal(await status(staged), undefined, "a staged replacement receiver cannot prove its own existence");
				await teamIn(tx, leads);
				delete conversations[staged];
				Object.assign(await tx.doc(Handoffs), { handoffs: null });
				assert.equal(await status(), undefined, "an unreadable hand-off collection is not empty");
				throw rollback;
			};
			let failure: unknown;
			try { await inspect(); }
			catch (error) { failure = error; }
			finally { for (const name of tableReads) delete guarded[name]; }
			assert.deepEqual(sessionReads, [], "no Session table read (conversation, task or other) after the placement's writes");
			if (failure !== undefined) throw failure;
		};
		const retry = () => conv.submit(input("drain hand-off status"), context);
		await assert.rejects(retry(), rollback);
		assert.equal(placements, 2);
		assert.deepEqual(await entries(), before, "both placement entries rolled back");
		assert.deepEqual(await inbox(), pending, "the earlier input can still be dequeued");
		assert.deepEqual(await saved(), beforeStores);
		discard = false;
		placements = 0;
		await retry();
		await conv.waitForIdle(context);
		assert.equal(placements, 2);
		assert.deepEqual((await entries()).filter(({ kind }) => kind === statusKind).map(({ data }) => data), [[incoming, outgoing]]);
		assert.deepEqual((await inbox())?.items, []);
		assert.deepEqual(await saved(), beforeStores, "status does not give messages, change receipts, create wake-ups, or consume wakes or news");
	}, { placeInput: async (...args) => place?.(...args) });
	step("the dormant hand-off read proves both peers and optional refs after queued SQLite writes, without Session reads, with rollback and retry");
}

{
	const own = `pi2:${team}`, below = `pi2:${otherTeam}`, inherited = `pi2:${projectId}`;
	const privateText = "DO NOT SHOW: work title, body, notes, result, or holder display name";
	const item = (id: number, state: WorkItem["state"], takenBy: WorkItem["takenBy"] = null): WorkItem => ({
		id, state, takenBy, title: privateText, text: privateText, tier: null,
		filedBy: { kind: "person" }, notes: [{ at: 1, by: { kind: "person" }, text: privateText }], result: privateText,
		createdAt: 1, updatedAt: 1, closedAt: state === "done" || state === "dropped" ? 1 : null,
	});
	const list = (...items: WorkItem[]) => ({ items: Object.fromEntries(items.map((row) => [row.id, row])), next: Math.max(0, ...items.map((row) => row.id)) + 1 });
	const empty = { open: 0, in_progress: 0, waiting: 0, blocked: 0 };
	const emptyStatus = (list: string): TeamWorkSnapshot => ({ list, counts: empty, held: [] });
	await withWakeStore(async ({ commit, preview, read, restart }) => {
		const leads = await commit(projectIn);
		const { root, earlier, current, other } = leads;
		await commit(async (tx) => {
			await teamIn(tx, leads);
			await putTeam(tx, { ...otherTeamFixture(leads), above: team, list: "above" });
		});
		const statusIn = (tx: Tx, id = current) => teamWorkIn(tx, id, {
			watcherProofIn: async (original, site) => {
				const expectedTeam = id === current ? team : id === other ? otherTeam : undefined;
				if (original !== tx || site.projectId !== projectId || site.conversationId !== id || site.teamId !== expectedTeam ||
					site.lead !== (id === current ? lead : otherLead)) return;
				return watcher === site.teamId ? "watcher" : "non-watcher";
			},
		});
		const status = (id = current) => commit((tx) => statusIn(tx, id));
		assert.equal(await status(), undefined, "preview off grants no standing");
		await preview();
		assert.deepEqual(await status(), emptyStatus(own));
		const rollback = new Error("roll back the first work in both stores");
		await assert.rejects(commit(async (tx) => {
			await teamIn(tx, leads, { list: "above" });
			assert.deepEqual(await statusIn(tx), emptyStatus(inherited));
			assert.equal(await tx.hasDoc(Work), false);
			(await tx.doc(Work)).projects[projectId] = list(item(1, "open"));
			assert.deepEqual(await statusIn(tx), { ...emptyStatus(inherited), counts: { ...empty, open: 1 } }, "a first project filing in this transaction is visible");
			assert.equal(await tx.hasDoc(TeamWork), false, "reading the project list did not open the team store");
			await teamIn(tx, leads);
			(await tx.doc(TeamWork)).lists[own] = list(item(1, "waiting", { agentId: lead, conversationId: current }));
			assert.deepEqual(await statusIn(tx), { list: own, counts: { ...empty, waiting: 1 }, held: [
				{ ref: { list: own, number: 1 }, state: "waiting", agent: lead },
			] }, "a first team filing in this transaction is visible");
			throw rollback;
		}), rollback);
		assert.deepEqual(await status(), emptyStatus(own), "the staged filing and placement did not survive rollback");
		assert.equal(await read().snapshot(TeamWork, BACKGROUND_CONTEXT), undefined, "neither the cold read nor the rollback creates pi2.teamWork");
		assert.equal(await read().snapshot(Work, BACKGROUND_CONTEXT), undefined, "neither the cold read nor the rollback creates pi2.work");

		const bulk = Array.from({ length: 35 }, (_, n) => 5_000_000_000 + n);
		await commit(async (tx) => {
			const { lists } = await tx.doc(TeamWork);
			const who = { agentId: lead, conversationId: current };
			Object.assign(who, { name: privateText });
			lists[own] = list(...[...bulk].reverse().map((id) => item(id, "in_progress", who)),
				item(3, "blocked"), item(2, "waiting", who), item(1, "open"), item(4, "done"), item(5, "dropped"));
			// A retired list may still have records; it must never shadow the current binding.
			lists[below] = list(item(2, "blocked", { agentId: otherLead, conversationId: other }));
			(await tx.doc(Work)).projects[projectId] = list(item(2, "in_progress", { agentId: top, conversationId: root }), item(6, "open"), item(7, "open"));
			(await tx.doc(Agents)).agents[lead]!.name = privateText;
		});
		const expected: TeamWorkSnapshot = {
			list: own, counts: { ...empty, open: 1, in_progress: bulk.length, waiting: 1, blocked: 1 }, held: [
				{ ref: { list: own, number: 2 }, state: "waiting", agent: lead },
				{ ref: { list: own, number: 3 }, state: "blocked", agent: null },
				...bulk.map((number): TeamWorkSnapshot["held"][number] => ({ ref: { list: own, number }, state: "in_progress", agent: lead })),
			],
		};
		const topStatus: TeamWorkSnapshot = { list: inherited, counts: { ...empty, open: 2, in_progress: 1 }, held: [
			{ ref: { list: inherited, number: 2 }, state: "in_progress", agent: top },
		] };
		const writes: string[] = [];
		const observer = read().observeCommits({ advance: ({ changes }) => writes.push(...changes.map(({ type }) => type)), end: () => {} });
		try {
			assert.deepEqual(await status(), expected, "only status and recorded ids, sorted by number and not capped");
			assert.deepEqual(await status(other), expected, "an inheriting lead reads the ancestor's team list, not a retired list");
			assert.equal(await status(root), undefined, "no team rows for the top");
			assert.equal(await status(earlier), undefined, "no retargeting an earlier lead");
			assert.equal(await status(9_999_999), undefined, "no output for an unknown conversation");
			readWatcherEvidence = true;
			await commit(async (tx) => {
				assert.equal(await teamWorkIn(tx, current), undefined);
				assert.equal(await teamWorkIn(tx, current, { watcherProofIn: async () => { throw new Error("unreadable watcher evidence"); } }), undefined);
				assert.equal(await tx.hasDoc(WatcherEvidence), false, "missing proof stops the policy retry before it calls the legacy classifier");
			});
			readWatcherEvidence = false;
			watcher = team;
			assert.deepEqual(await status(), { ...topStatus, held: [] }, "a watcher gets the parent list's counts, not its own list or any refs");
			watcher = otherTeam;
			assert.deepEqual(await status(other), { ...expected, held: [] }, "a watcher can inherit the parent team's local list");
			assert.deepEqual(writes, [], "no changes, deliveries, or newly created documents");
		} finally {
			readWatcherEvidence = false;
			watcher = undefined;
			observer.detach();
		}
		await restart();
		assert.deepEqual(await status(), expected, "the same committed team status after reopening SQLite");
		await commit(async (tx) => {
			await teamIn(tx, leads, { list: "above" });
			assert.deepEqual(await statusIn(tx, other), topStatus, "the new inherited binding is visible before it commits");
			const projectWork = (await tx.doc(Work)).projects[projectId]!;
			projectWork.items[6]!.state = "done";
			assert.deepEqual(await statusIn(tx), { ...topStatus, counts: { ...topStatus.counts, open: 1 } }, "staged edits to stored project work count immediately");
			projectWork.items[6]!.state = "open";
		});
		assert.deepEqual(await status(), topStatus, "the new binding has the project list's different item at the same number");
		assert.deepEqual(await status(other), topStatus, "inheritance follows more than one level");
		const invalid = new Error("discard deliberately malformed work");
		await assert.rejects(commit(async (tx) => {
			Object.assign(await tx.doc(Work), { projects: [] });
			assert.equal(await statusIn(tx), undefined, "malformed project work does not fall back to stored team work");
			throw invalid;
		}), invalid);
		await commit(async (tx) => { (await tx.doc(Projects)).projects[projectId]!.repository = { owner: "example", name: "synthetic" }; });
		assert.equal(await status(), undefined, "no local fallback for an inherited GitHub list");
		assert.equal(await status(other), undefined);
		watcher = team;
		try { assert.equal(await status(), undefined, "no GitHub counts for a watcher either"); }
		finally { watcher = undefined; }
		await commit((tx) => teamIn(tx, leads));
		assert.deepEqual(await status(), expected, "reattaching the local list reads its exact stored records");
		const edited = { ...expected, counts: { ...expected.counts, open: 2, waiting: 0 }, held: [
			{ ref: { list: own, number: 2 }, state: "blocked", agent: lead }, ...expected.held.slice(2),
		] };
		await commit(async (tx) => {
			const { lists } = await tx.doc(TeamWork);
			lists[own]!.items[2]!.state = "blocked";
			lists[own]!.items[3]!.state = "open";
			assert.deepEqual(await statusIn(tx), edited, "staged edits to stored team work count immediately");
		});
		await assert.rejects(commit(async (tx) => {
			const saved = (await tx.doc(TeamWork)).lists[own]!;
			saved.items[2]!.id = 98;
			assert.equal(await statusIn(tx), undefined, "a malformed item makes even partial counts unknown");
			Object.assign(saved, { items: null });
			assert.equal(await statusIn(tx), undefined, "a malformed item map is not an empty list");
			throw invalid;
		}), invalid);
		assert.deepEqual(await status(), edited, "committed changes are not read from a mirror");
		await commit(async (tx) => { delete (await tx.doc(TeamWork)).lists[own]; });
		assert.deepEqual(await status(), emptyStatus(own), "a proven list with no row in its singleton has zero counts");
		await commit(async (tx) => { (await tx.doc(Library)).conversations[current]!.agentId = otherLead; });
		assert.equal(await status(), undefined, "a mismatched current lead cannot read status");
		await commit(async (tx) => {
			(await tx.doc(Library)).conversations[current]!.agentId = lead;
			Object.assign((await tx.doc(Teams)).projects[projectId]!, { frozenConversations: { [current]: true } });
		});
		assert.equal(await status(), undefined, "lost placement fences off even an otherwise current lead");
		await commit(async (tx) => { (await tx.doc(Teams)).preview!.on = false; });
		assert.equal(await status(other), undefined, "a stored list does not grant standing with preview off");
	});
	step("the dormant work read follows the exact local singleton and staged edits, with only parent counts for a watcher");

	const context = BACKGROUND_CONTEXT;
	const cid = (id: number) => id as unknown as ConversationId;
	const input = (text: string) => ({ type: "input" as const, content: text, requestId: text });
	const statusKind = "test.work-status";
	let place: HarnessSettings["placeInput"];
	await withWakeStore(async ({ commit, preview, read }) => {
		const leads = await commit(projectIn);
		const { root, earlier, current, other } = leads;
		// A published conversation with no Library row yet: the positive control for placement's existence proof.
		const spare = await commit(async (tx) => {
			await teamIn(tx, leads);
			await putTeam(tx, otherTeamFixture(leads));
			return Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
		});
		await preview();
		const conv = (await read().conversation(cid(current), context))!;
		const entries = async () => (await conv.entries({ order: "ascending" }, 20, undefined, context)).items;
		const inbox = () => read().snapshot(InboxDoc, conv.id, context);
		const queue = (text: string) => commit(async (tx) => {
			const live = await tx.doc(LiveDoc, conv.id);
			live.compactions = [{ taskId: "test-work-busy" as never, trigger: "manual", blocking: true, attempt: 1 }];
			const id = await conv.submit(tx, { ...input(text), whenBusy: "steer" });
			delete live.compactions;
			return id;
		});
		// The exact proof is an invocation input; the real list policy must independently agree on the caller's role.
		const classify = async (id: string, tx: Tx) => id === team &&
			await teamWatcherProofIn(tx, { projectId, teamId: team, lead, conversationId: current }) === "watcher";
		workPolicyWatcher = classify;
		try {
			let placements = 0;
			const afterTableWrite = (inspect: NonNullable<HarnessSettings["placeInput"]>): HarnessSettings["placeInput"] =>
				async (tx, id, now, placement) => {
					assert.equal(id, current);
					if (++placements === 1) return; // Let Harness place the first queued input before this read.
					assert.equal(placements, 2);
					await assert.rejects(tx.conversation(id), ReadAfterWrite);
					assert.equal(await teamWorkIn(tx, Number(id), { watcherProofIn: teamWatcherProofIn }), undefined,
						"the ordinary proved read still stops at the table guard");
					await inspect(tx, id, now, placement);
				};
			place = afterTableWrite(async (tx, id, _now, { conversationExists }) => {
				const evidence = { conversationExists, watcherProofIn: teamWatcherProofIn };
				assert.deepEqual(await teamWorkIn(tx, Number(id), evidence), emptyStatus(own));
				const agent = (await tx.doc(Agents)).agents[lead]!;
				agent.mcpServers = ["test-outside-source"];
				assert.deepEqual(await teamWorkIn(tx, Number(id), evidence), emptyStatus(inherited));
				delete agent.mcpServers;
			});
			await queue("queued empty work status");
			await conv.submit(input("drain empty work status"), context);
			await conv.waitForIdle(context);
			assert.equal(placements, 2);
			assert.equal(await read().snapshot(Work, context), undefined, "proved empty without creating project work");
			assert.equal(await read().snapshot(TeamWork, context), undefined, "proved empty without creating team work");
			assert.equal(await read().snapshot(Wakeups, context), undefined, "watcher classification does not create wakes");

			await commit(async (tx) => {
				const { lists } = await tx.doc(TeamWork);
				lists[own] = list(item(6, "blocked"), item(3, "waiting", { agentId: lead, conversationId: current }),
					item(4, "in_progress", { agentId: lead, conversationId: current }), item(2, "open"), item(7, "done"), item(5, "dropped"));
				lists[below] = list(item(6, "waiting", { agentId: otherLead, conversationId: other }));
				(await tx.doc(Work)).projects[projectId] = list(item(3, "blocked", { agentId: top, conversationId: root }), item(6, "open"), item(8, "open"));
			});
			const ordinary: TeamWorkSnapshot = { list: own, counts: { open: 1, in_progress: 1, waiting: 1, blocked: 1 }, held: [
				{ ref: { list: own, number: 3 }, state: "waiting", agent: lead },
				{ ref: { list: own, number: 4 }, state: "in_progress", agent: lead },
				{ ref: { list: own, number: 6 }, state: "blocked", agent: null },
			] };
			const watching: TeamWorkSnapshot = { list: inherited, counts: { ...empty, open: 2, blocked: 1 }, held: [] };
			const saved = () => Promise.all([read().snapshot(TeamWork, context), read().snapshot(Work, context),
				read().snapshot(Teams, context), read().snapshot(Agents, context), read().snapshot(Wakeups, context)]);
			const beforeStores = await saved();
			const queued = await queue("queued work status");
			const before = await entries(), pending = await inbox();
			assert.deepEqual(pending?.items.map(({ id }) => id), [queued]);
			const rollback = new Error("discard the queued work status placement");
			let discard = true;
			place = afterTableWrite(async (tx, id, _now, placement) => {
				const { conversationExists } = placement;
				const evidence = { conversationExists, watcherProofIn: teamWatcherProofIn };
				const status = (receiver = Number(id)) => teamWorkIn(tx, receiver, evidence);
				const ownStatus = await status();
				assert.deepEqual(ownStatus, ordinary, "only the effective list's counts and eligible held refs, without title or body");
				const agent = (await tx.doc(Agents)).agents[lead]!;
				agent.mcpServers = ["test-outside-source"];
				const parentStatus = await status();
				assert.deepEqual(parentStatus, watching, "the same transaction sees the watcher's source and gives only parent counts");
				if (discard) {
					workPolicyWatcher = undefined;
					try { assert.equal(await status(), undefined, "the list policy cannot authorize the proved watcher as an ordinary lead"); }
					finally { workPolicyWatcher = classify; }
					agent.mcpServers = "damaged" as never;
					assert.equal(await status(), undefined, "unknown watcher standing is not ordinary or empty");
					delete agent.mcpServers;
					workPolicyWatcher = async (policyTeam) => policyTeam === team;
					try { assert.equal(await status(), undefined, "the list policy cannot authorize a proved ordinary lead as a watcher"); }
					finally { workPolicyWatcher = classify; }
					assert.deepEqual(await status(), ordinary, "the same placement reads again once both classifiers agree");
				}
				delete agent.mcpServers;
				await tx.appendEntry(id, { kind: statusKind, data: [ownStatus, parentStatus] });
				if (!discard) return;

				assert.equal(await teamWorkIn(tx, Number(id), placement), undefined, "existence alone cannot prove a non-watcher");
				assert.equal(await status(earlier), undefined, "Start Fresh routing cannot substitute a current receiver");
				const project = (await tx.doc(Projects)).projects[projectId]!;
				project.repository = { owner: "example", name: "synthetic" };
				agent.mcpServers = ["test-outside-source"];
				assert.equal(await status(), undefined, "a watcher with a nonlocal parent list gets no fallback counts");
				delete agent.mcpServers;
				project.repository = null;
				const sibling = (await tx.doc(Teams)).projects[projectId]!.teams[otherTeam]!;
				sibling.earlier = [current];
				assert.equal(await status(), undefined, "a conflicting retained claim defeats receiver proof");
				sibling.earlier = [];
				const { conversations } = await tx.doc(Library);
				const teamsDoc = await tx.doc(Teams);
				conversations[current]!.agentId = otherLead;
				assert.equal(await status(), undefined, "a mismatched current lead cannot read status at placement");
				conversations[current]!.agentId = lead;
				teamsDoc.preview!.on = false;
				assert.equal(await status(), undefined, "a staged preview off grants no standing at placement");
				teamsDoc.preview!.on = true;
				assert.deepEqual(await status(), ordinary, "the restored lead and preview read again in the same placement");
				const work = (await tx.doc(TeamWork)).lists[own]!;
				work.items[7]!.state = "open";
				assert.deepEqual(await status(), { ...ordinary, counts: { ...ordinary.counts, open: 2 } }, "the read sees staged list edits");
				const { items } = work;
				Object.assign(work, { items: null });
				assert.equal(await status(), undefined, "a malformed backing is not proved empty");
				work.items = items;
				work.items[7]!.state = "done";
				assert.deepEqual(await status(), ordinary, "the restored backing reads again, so later refusals are not its");

				// Each receiver differs only in its existence evidence: published (spare), absent, or staged in this commit.
				const staged = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
				for (const [replacement, exists] of [[spare, true], [9_999_999, false], [staged, undefined]] as const) {
					conversations[replacement] = { ...conversations[current]! };
					await teamIn(tx, leads, { conversation: replacement, earlier: [earlier, current] });
					assert.equal(await conversationExists(cid(replacement)), exists, "the invocation's real existence evidence");
					for (const answer of [true, false, undefined]) {
						const claimed = await teamWorkIn(tx, replacement, { conversationExists: async () => answer, watcherProofIn: teamWatcherProofIn });
						assert.deepEqual(claimed, answer === true ? ordinary : undefined, "existence alone decides this receiver's standing");
					}
					assert.deepEqual(await status(replacement), exists === true ? ordinary : undefined,
						"only a published durable conversation grants standing; missing or overlapping staging does not");
					delete conversations[replacement];
				}
				throw rollback;
			});
			placements = 0;
			const retry = () => conv.submit(input("drain work status"), context);
			await assert.rejects(retry(), rollback);
			assert.equal(placements, 2);
			assert.deepEqual(await entries(), before, "both the input and the test status entry rolled back");
			assert.deepEqual(await inbox(), pending, "the earlier input is still queued");
			assert.deepEqual(await saved(), beforeStores);
			discard = false;
			placements = 0;
			await retry();
			await conv.waitForIdle(context);
			assert.equal(placements, 2);
			assert.deepEqual((await entries()).filter(({ kind }) => kind === statusKind).map(({ data }) => data), [[ordinary, watching]]);
			assert.deepEqual((await inbox())?.items, []);
			assert.deepEqual(await saved(), beforeStores, "successful status reads do not change work, news, standing or wakes");
		} finally { workPolicyWatcher = undefined; }
	}, { placeInput: async (...args) => place?.(...args) });
	step("the dormant work read uses exact placement and list proof after queued SQLite writes, with rollback and retry");
}

{
	const cid = (id: number) => id as unknown as ConversationId;
	const idFor = (n: number) => `t-00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
	const [paused, waiting, idle, grandchild, sibling, removed, foreign, missing, noState, failed, malformed] =
		Array.from({ length: 11 }, (_, i) => idFor(i + 3));
	const held = defineTask({ name: "test.under-state", version: 1, initial: () => ({ phase: "held" as const }),
		phases: { held: async () => assert.fail("the fixture task is not registered") }, abort: async () => assert.fail("the fixture never schedules a task") });
	await withWakeStore(async ({ commit, preview, read, restart }) => {
		assert.equal(await commit((tx) => teamUnderIn(tx, 1)), undefined);
		assert.equal(await read().snapshot(Library, BACKGROUND_CONTEXT), undefined, "a cold read creates no Library");
		assert.equal(await read().snapshot(Teams, BACKGROUND_CONTEXT), undefined, "a cold read creates no Teams");
		const leads = await commit(projectIn);
		const { root, current, earlier, other } = leads;
		const secret = "DO NOT SHOW: private team and lead words";
		const pause = { by: "person", at: 10 } as const;
		const childChats = await commit(async (tx) => {
			await teamIn(tx, leads);
			await putTeam(tx, { ...otherTeamFixture(leads), above: team, createdAt: 30 });
			const { agents } = await tx.doc(Agents);
			const { conversations } = await tx.doc(Library);
			const chats: Record<string, number> = { [otherTeam]: other };
			for (const [id, above, createdAt] of [[idle, team, 20], [waiting, team, 20], [paused, team, 5],
				[grandchild, otherTeam, 2], [sibling, projectId, 1], [removed, team, 1], [foreign, team, 1],
				[missing, team, 1], [noState, team, 1], [failed, team, 1], [malformed, team, 1]] as const) {
				const agent = `lead-${id}`;
				const chat = id === missing ? 9_999_999 : Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
				agents[agent] = { ...agents[lead]!, id: agent, name: secret };
				if (id !== missing) conversations[chat] = { ...conversations[current]!, agentId: agent, title: secret };
				await putTeam(tx, teamFixture(leads, { id, above, lead: agent, conversation: chat, earlier: [], createdAt,
					...(id === paused ? { paused: pause } : {}), ...(id === removed ? { removedAt: 1 } : {}) }));
				chats[id] = chat;
			}
			conversations[chats[foreign]!]!.projectId = "p-foreign";
			Object.assign((await tx.doc(Teams)).projects[projectId]!.teams[malformed]!, { paused: { by: secret, at: 1 } });
			return chats;
		});
		const row = (teamId: string, state: TeamUnderRow["state"]): TeamUnderRow => ({ teamId, state });
		const expected = [row(paused, "paused"), row(waiting, "waiting"), row(idle, "idle"), row(otherTeam, "idle")];
		const consulted: string[] = [];
		const readersFor = (tx: Tx, id = current): NonNullable<Parameters<typeof teamUnderIn>[2]> => ({
			watcherProofIn: async (from, site) => {
				assert.equal(from, tx, "the classifier must receive the original transaction");
				assert.deepEqual(site, { projectId, teamId: team, lead, conversationId: id });
				// The test classifier is wired above. Only call it when all its inputs are available.
				if (readWatcherEvidence && !await from.hasDoc(WatcherEvidence)) return;
				return await isWatcher(site.teamId, from) ? "watcher" : "non-watcher";
			},
			stateIn: async (from, site) => {
				consulted.push(site.teamId);
				if (from !== tx || site.projectId !== projectId || site.conversationId !== childChats[site.teamId] ||
					site.lead !== (site.teamId === otherTeam ? otherLead : `lead-${site.teamId}`)) return;
				if (site.teamId === failed) throw new Error("unreadable state source");
				if (site.teamId === noState) return;
				if (site.teamId === waiting) return "waiting"; // Fixture evidence; no claim about the runtime's waiting rules.
				if (site.teamId === otherTeam && (await from.doc(LiveDoc, cid(site.conversationId))).run !== undefined) return "working";
				return "idle";
			},
		});
		const statusIn = (tx: Tx, id = current) => teamUnderIn(tx, id, readersFor(tx, id));
		const status = (id = current) => commit((tx) => statusIn(tx, id));
		assert.equal(await status(), undefined, "preview off does not consult the source");
		await preview();
		const writes: string[] = [];
		const observer = read().observeCommits({ advance: ({ changes }) => writes.push(...changes.map(({ type }) => type)), end: () => {} });
		try {
			await commit(async (tx) => {
				const { watcherProofIn, stateIn } = readersFor(tx);
				assert.equal(await teamUnderIn(tx, current), undefined, "even a paused child is hidden without watcher proof");
				assert.equal(await teamUnderIn(tx, current, { stateIn }), undefined, "a state reader does not replace watcher proof");
				assert.equal(await teamUnderIn(tx, current, { stateIn, watcherProofIn: async () => { throw new Error("unreadable watcher evidence"); } }), undefined);
				assert.deepEqual(await teamUnderIn(tx, current, { watcherProofIn }), [row(paused, "paused")], "a proved non-watcher sees only stored pause without a state reader");
			});
			assert.deepEqual(await status(root), undefined);
			assert.deepEqual(await status(earlier), undefined);
			assert.deepEqual(await status(9_999_999), undefined);
			assert.deepEqual(consulted, []);
			watcher = team;
			assert.deepEqual(await status(), [], "watchers do not consult child status");
			assert.deepEqual(consulted, []);
			watcher = waiting;
			assert.deepEqual(await status(), expected, "only exact states and ids, including a child's watcher status without words");
			assert.deepEqual(consulted.splice(0).sort(), [otherTeam, waiting, idle, noState, failed].sort());
			readWatcherEvidence = true;
			assert.equal(await status(), undefined, "missing watcher evidence is not a non-watcher");
			assert.equal(await read().snapshot(WatcherEvidence, BACKGROUND_CONTEXT), undefined);
			assert.deepEqual(consulted, []);
			assert.deepEqual(writes, [], "no entries, wakes, cards, or documents are written");
		} finally {
			readWatcherEvidence = false;
			watcher = undefined;
			observer.detach();
		}
		const missingAgain = new Error("roll back staged watcher evidence");
		readWatcherEvidence = true;
		try {
			await assert.rejects(commit(async (tx) => {
				assert.equal(await statusIn(tx), undefined);
				const evidence = await tx.doc(WatcherEvidence);
				evidence.watcher = true;
				assert.deepEqual(await statusIn(tx), [], "the classifier sees a watcher staged in this transaction");
				assert.deepEqual(consulted, [], "no child status is read without positive non-watcher proof");
				evidence.watcher = false;
				assert.deepEqual(await statusIn(tx), expected, "the classifier sees changed, staged evidence on the original transaction");
				await tx.retireDoc(WatcherEvidence);
				assert.equal(await statusIn(tx), undefined, "retired evidence is not a non-watcher");
				throw missingAgain;
			}), missingAgain);
			assert.equal(await read().snapshot(WatcherEvidence, BACKGROUND_CONTEXT), undefined);
		} finally { readWatcherEvidence = false; }
		await restart();
		assert.deepEqual(await status(), expected);
		const discard = new Error("roll back staged status and placement changes");
		await assert.rejects(commit(async (tx) => {
			const taskId = await tx.createTask(held, null, { ownership: { kind: "conversation" }, conversationId: cid(other) });
			(await tx.doc(LiveDoc, cid(other))).run = { taskId, inputs: [], turns: 0 };
			assert.deepEqual(await statusIn(tx), [...expected.slice(0, -1), row(otherTeam, "working")], "staged source evidence uses this transaction");
			await putTeam(tx, otherTeamFixture(leads));
			assert.deepEqual(await statusIn(tx), expected.slice(0, -1), "a staged move removes visibility");
			const { conversations } = await tx.doc(Library);
			const fresh = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
			conversations[fresh] = { ...conversations[current]!, freshFrom: current };
			await teamIn(tx, leads, { conversation: fresh, earlier: [earlier, current] });
			assert.equal(await statusIn(tx), undefined, "do not redirect the old lead to its replacement");
			assert.deepEqual(await statusIn(tx, fresh), expected.slice(0, -1));
			(await tx.doc(Teams)).preview!.on = false;
			assert.equal(await statusIn(tx, fresh), undefined, "preview loss is visible in the same transaction");
			throw discard;
		}), discard);
		assert.deepEqual(await status(), expected, "no staged status or scope is kept after rollback");
	});
	step("the dormant under read shows only proved direct lead states without words, writes, counts or watcher reads");
}

{
	const context = BACKGROUND_CONTEXT;
	const cid = (id: number) => id as unknown as ConversationId;
	const idFor = (n: number) => `t-00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
	const waiting = idFor(3), retired = idFor(4);
	const pause = { by: "person", at: 10 } as const;
	const input = (text: string) => ({ type: "input" as const, content: text, requestId: text });
	const statusKind = "test.under-status";
	let place: HarnessSettings["placeInput"];
	await withWakeStore(async ({ commit, preview, read, restart }) => {
		const leads = await commit(projectIn);
		const { current, root, earlier, other } = leads;
		const addChild = async (tx: Tx, id: string, createdAt: number, above = team) => {
			const agent = `lead-${id}`;
			const { agents } = await tx.doc(Agents);
			const { conversations } = await tx.doc(Library);
			const chat = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
			agents[agent] = { ...agents[lead]!, id: agent };
			conversations[chat] = { ...conversations[current]!, agentId: agent };
			await putTeam(tx, teamFixture(leads, { id, above, lead: agent, conversation: chat, earlier: [], createdAt }));
			return chat;
		};
		const waitingChat = await commit(async (tx) => {
			await teamIn(tx, leads);
			const chat = await addChild(tx, waiting, 20);
			await putTeam(tx, { ...otherTeamFixture(leads), above: team, createdAt: 20, paused: pause });
			await addChild(tx, idFor(5), 1, otherTeam);
			await addChild(tx, idFor(6), 1, projectId);
			return chat;
		});
		await preview();
		const row = (teamId: string, state: TeamUnderRow["state"]): TeamUnderRow => ({ teamId, state });
		const expected = [row(otherTeam, "paused"), row(waiting, "waiting")];
		const conv = (await read().conversation(cid(current), context))!;
		const entries = () => conv.entries({ order: "ascending" }, 20, undefined, context).then(({ items }) => items);
		const inbox = () => read().snapshot(InboxDoc, conv.id, context);
		const saved = () => Promise.all([read().snapshot(Library, context), read().snapshot(Projects, context),
			read().snapshot(Agents, context), read().snapshot(Teams, context), read().snapshot(Wakeups, context)]);
		const beforeStores = await saved();
		const queued = await commit(async (tx) => {
			const live = await tx.doc(LiveDoc, conv.id);
			live.compactions = [{ taskId: "test-under-busy" as never, trigger: "manual", blocking: true, attempt: 1 }];
			const id = await conv.submit(tx, { ...input("queued under status"), whenBusy: "steer" });
			delete live.compactions;
			return id;
		});
		const before = await entries(), pending = await inbox();
		assert.deepEqual(pending?.items.map(({ id }) => id), [queued]);
		const rollback = new Error("discard the queued under status placement");
		let placements = 0, discard = true;
		place = async (tx, id, _now, placement) => {
			assert.equal(id, conv.id);
			if (++placements === 1) return; // Dequeuing the prior input stages table writes before the next placement.
			assert.equal(placements, 2);
			await assert.rejects(tx.conversation(id), ReadAfterWrite);
			await assert.rejects(tx.conversation(cid(other)), ReadAfterWrite);
			const proved: number[] = [], probed: number[] = [], consulted: number[] = [];
			const readers: NonNullable<Parameters<typeof teamUnderIn>[2]> = {
				watcherProofIn: (from, site) => {
					assert.equal(from, tx);
					assert.deepEqual(site, { projectId, teamId: team, lead, conversationId: current });
					proved.push(site.conversationId);
					return teamWatcherProofIn(from, site);
				},
				stateIn: async (from, site) => {
					assert.equal(from, tx);
					consulted.push(site.conversationId);
					assert.deepEqual(site, { projectId, teamId: waiting, lead: `lead-${waiting}`, conversationId: waitingChat });
					return "waiting";
				},
			};
			const evidence = { conversationExists: (chat: ConversationId) => {
				probed.push(Number(chat));
				return placement.conversationExists(chat);
			} };
			const status = (receiver = current) => teamUnderIn(tx, receiver, readers, evidence);
			const rows = await status();
			assert.deepEqual(rows, expected, "same-time children sort by team id, not fixture insertion order");
			assert.deepEqual(proved, [current], "only the receiver needs watcher classification");
			assert.deepEqual(probed.sort((a, b) => a - b), [current, other, waitingChat]);
			assert.deepEqual(consulted, [waitingChat], "no state probe for a paused child, sibling or grandchild");
			await tx.appendEntry(id, { kind: statusKind, data: rows });
			if (!discard) return;

			assert.deepEqual(await teamUnderIn(tx, current, readers), expected, "ordinary callers still have their document-scoped path");
			assert.equal(await teamUnderIn(tx, current, {}, placement), undefined, "existence alone does not classify the receiver");
			assert.equal(await status(root), undefined);
			assert.equal(await status(earlier), undefined);
			const { agents } = await tx.doc(Agents);
			agents[otherLead]!.mcpServers = ["outside-child"];
			assert.deepEqual(await status(), expected, "a child's watcher standing does not prevent wordless status");
			agents[lead]!.mcpServers = ["outside-receiver"];
			probed.length = consulted.length = 0;
			assert.deepEqual(await status(), [], "a proved watcher sees no children");
			assert.deepEqual(probed, [current]);
			assert.equal(consulted.length, 0);
			agents[lead]!.mcpServers = "damaged" as never;
			assert.equal(await status(), undefined, "unknown watcher classification is not a proved empty part");
			delete agents[lead]!.mcpServers;
			const { projects } = await tx.doc(Teams);
			const tree = projects[projectId]!;
			const child = tree.teams[otherTeam]!, receiver = tree.teams[team]!;
			receiver.paused = pause;
			assert.equal(await status(), undefined, "placement cannot show anything to a paused receiver");
			delete receiver.paused;
			assert.deepEqual(await teamUnderIn(tx, current, { watcherProofIn: teamWatcherProofIn }, placement), expected.slice(0, 1));
			assert.deepEqual(await teamUnderIn(tx, current, { watcherProofIn: teamWatcherProofIn, stateIn: async () => "paused" as never }, placement),
				expected.slice(0, 1), "only the proved stored pause gives paused");

			const remaining = expected.slice(1);
			const { conversations } = await tx.doc(Library);
			const meta = conversations[other]!;
			meta.archivedAt = 3;
			assert.deepEqual(await status(), remaining, "archived identity cannot contribute even a stored pause");
			delete meta.archivedAt;
			child.above = projectId;
			assert.deepEqual(await status(), remaining, "staged move takes the child out of scope");
			child.above = team;
			tree.teams[retired] = teamFixture(leads, { id: retired, lead: "retired-lead", conversation: null, earlier: [other], removedAt: 2 });
			assert.deepEqual(await status(), remaining, "retained earlier lineage contradicts a current claim");
			delete tree.teams[retired];
			tree.conversationTeams = { [other]: waiting };
			assert.deepEqual(await status(), remaining, "a conflicting local pin hides the child");
			tree.conversationTeams[other] = otherTeam;
			projects["p-retained"] = { teams: {}, members: {}, news: {}, conversationTeams: { [other]: otherTeam } };
			assert.deepEqual(await status(), remaining, "a matching pin cannot conceal a conflicting foreign claim");
			delete projects["p-retained"];
			Object.assign(tree, { frozenConversations: { [other]: true } });
			assert.deepEqual(await status(), remaining, "a frozen child is hidden even with a valid pin");
			Object.assign(tree, { frozenConversations: {} });

			const missing = 9_999_999;
			conversations[missing] = { ...meta };
			child.conversation = missing;
			assert.equal(await placement.conversationExists(cid(missing)), false);
			assert.deepEqual(await status(), remaining, "a proved table miss is not unknown");
			const staged = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
			conversations[staged] = { ...meta };
			child.conversation = staged;
			assert.equal(await placement.conversationExists(cid(staged)), undefined);
			assert.equal(await status(), undefined, "an overlapping creation makes the otherwise eligible paused row unknown");
			delete child.paused;
			consulted.length = 0;
			assert.equal(await status(), undefined, "an overlapping child without a pause is also unknown");
			assert.ok(!consulted.includes(staged), "injected state cannot stand in for existence proof");
			child.paused = pause;
			tree.conversationTeams[staged] = waiting;
			probed.length = 0;
			assert.deepEqual(await status(), remaining, "filter a known hidden child before asking for table evidence");
			assert.ok(!probed.includes(staged));
			child.removedAt = 3;
			delete tree.conversationTeams[staged];
			tree.teams[waiting]!.removedAt = 3;
			assert.deepEqual(await status(), [], "with only ineligible children, the part is proved empty");
			throw rollback;
		};
		const retry = () => conv.submit(input("drain under status"), context);
		await assert.rejects(retry(), rollback);
		assert.equal(placements, 2);
		assert.deepEqual(await entries(), before);
		assert.deepEqual(await inbox(), pending, "the earlier input can be dequeued again");
		assert.deepEqual(await saved(), beforeStores);
		discard = false;
		placements = 0;
		await retry();
		await conv.waitForIdle(context);
		assert.equal(placements, 2);
		assert.deepEqual((await entries()).filter(({ kind }) => kind === statusKind).map(({ data }) => data), [expected]);
		assert.deepEqual((await inbox())?.items, []);
		await restart();
		assert.deepEqual(await saved(), beforeStores, "no stored evidence changes or new policy documents after retry and reopen");
	}, { placeInput: async (...args) => place?.(...args) });
	step("the dormant under read proves exact direct children after queued SQLite writes, with rollback and retry");
}

// ---- Live Inbox evidence, apart from placement and the durable store

const defer = <T>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
};

{
	const allow = defer<boolean>();
	const inbox = new Inbox(() => allow.promise);
	// Give claim a real Inbox, without starting Needs, registering tools or providing any store.
	needs({ inbox } as Host, {} as Engine);
	const secret = "Private Inbox words";
	const question: InboxItem = {
		id: "wait-1", kind: "question", conversationId: 14, callId: "call-1", tool: "ask_user",
		arguments: { question: secret }, question: secret, createdAt: 12,
	};
	const decision: InboxItem = {
		...question, id: "wait-2", callId: "call-2", tool: "present", createdAt: 11,
		choices: [{ id: "c1", label: secret }], presentation: { conversationId: 14, presentation: "private", version: 1 },
	};
	const approval: InboxItem = {
		...question, id: "wait-3", callId: "call-3", kind: "approval", conversationId: 15, tool: "bash", projectSwitch: "merge",
		arguments: { command: secret }, createdAt: 10,
	};
	const api = { memo: async () => assert.fail("a real wait must not memoize auto-allow") };
	const asking = inbox.ask(question, api, BACKGROUND_CONTEXT);
	const choosing = inbox.ask(decision, api, BACKGROUND_CONTEXT);
	const approving = inbox.ask(approval, api, BACKGROUND_CONTEXT);
	const samples = inbox.waitingMetadata();
	assert.deepEqual([...samples].sort((a, b) => a.createdAt - b.createdAt), [
		{ id: approval.id, kind: "approval", createdAt: 10, conversation: 15 },
		{ id: decision.id, kind: "decision", createdAt: 11, conversation: 14 },
		{ id: question.id, kind: "question", createdAt: 12, conversation: 14 },
	]);
	for (const row of samples) {
		assert.deepEqual(Reflect.ownKeys(row).sort(), ["conversation", "createdAt", "id", "kind"]);
		assert.equal(inbox.stillWaiting(row), true);
		assert.equal(inbox.stillWaiting({ ...row }), false, "the four fields alone are not proof");
	}
	const chosen = samples.find((row) => row.id === decision.id)!;
	await assert.rejects(claim(decision.id, { kind: "decision", choice: "missing" }), /There is no choice/);
	assert.equal(inbox.stillWaiting(chosen), true, "a refusal leaves the same attempt waiting across the scope read");
	const scope = defer<void>();
	const checked = scope.promise.then(() => inbox.stillWaiting(chosen));
	const claimed = claim(decision.id, { kind: "decision", choice: "c1" });
	assert.equal(inbox.stillWaiting(chosen), false, "claim takes it synchronously");
	scope.resolve();
	assert.equal(await checked, false);
	assert.deepEqual(await claimed, {});
	assert.deepEqual(JSON.parse(await choosing), { chose: secret, choice: "c1" });
	await assert.rejects(claim(decision.id, { kind: "decision", choice: "c1" }), { message: GONE });
	assert.equal(inbox.stillWaiting(chosen), false, "a claimed attempt stays unusable after its call has its answer");
	await claim(approval.id, { kind: "approval", decision: "deny" });
	await claim(question.id, { kind: "question", text: "first answer" });
	assert.deepEqual(await Promise.all([approving, asking]), ["deny", "first answer"]);
	assert.deepEqual(inbox.waitingMetadata(), []);
	for (const row of samples) assert.equal(inbox.stillWaiting(row), false, "no claimed sample is proof afterwards");

	const stopped = withCancel(BACKGROUND_CONTEXT);
	const cancelled = assert.rejects(inbox.ask(question, api, stopped.context), { name: "AbortError" });
	const [old] = inbox.waitingMetadata();
	const gap = defer<void>();
	const afterScope = gap.promise.then(() => {
		assert.equal(inbox.get(question.id), question, "the old item is still in the map before finally");
		assert.equal(inbox.stillWaiting(old!), false, "cancellation alone invalidates the sample");
		assert.deepEqual(inbox.waitingMetadata(), [], "do not sample a cancelled wait before finally either");
		// Replace it before its finally runs, using the very same id, item object and call id.
		return { answer: inbox.ask(question, api, BACKGROUND_CONTEXT) };
	});
	gap.resolve();
	stopped.cancel();
	const { answer: replacement } = await afterScope;
	await cancelled;
	const [current] = inbox.waitingMetadata();
	assert.deepEqual(current, old);
	assert.equal(inbox.stillWaiting(old!), false);
	assert.equal(inbox.stillWaiting(current!), true, "the old finally did not remove its replacement");
	await claim(question.id, { kind: "question", text: "replacement answer" });
	assert.equal(await replacement, "replacement answer");
	assert.equal(inbox.stillWaiting(old!), false, "the cancelled sample stays unusable after its replacement is answered");

	// A replay parks the same call again after it was taken, but old evidence cannot come back to life.
	const replay = inbox.ask(question, api, BACKGROUND_CONTEXT);
	const [replayed] = inbox.waitingMetadata();
	assert.deepEqual(replayed, current);
	assert.equal(inbox.stillWaiting(old!), false);
	assert.equal(inbox.stillWaiting(current!), false);
	assert.equal(inbox.stillWaiting(replayed!), true);
	await claim(question.id, { kind: "question", text: "replayed answer" });
	assert.equal(await replay, "replayed answer");

	const memoStarted = defer<void>();
	const memoDone = defer<void>();
	const bypass = inbox.ask({ ...approval, projectSwitch: undefined }, {
		async memo<T>(key: string, ...args: [Context] | [T, Context]): Promise<T> {
			assert.ok(args.length === 2);
			assert.deepEqual([key, ...args], [ALLOWED_BY_EVERYTHING, true, BACKGROUND_CONTEXT]);
			memoStarted.resolve();
			await memoDone.promise;
			return args[0];
		},
	}, BACKGROUND_CONTEXT);
	assert.deepEqual(inbox.waitingMetadata(), [], "not yet a real wait while checking auto-allow");
	allow.resolve(true);
	// Surface a bypass failure instead of hanging if it fails before reaching the memo.
	await Promise.race([memoStarted.promise, bypass]);
	assert.equal(inbox.get(approval.id), undefined);
	assert.deepEqual(inbox.waitingMetadata(), [], "not a wait while memoizing auto-allow");
	memoDone.resolve();
	assert.equal(await bypass, "once");
	assert.deepEqual(inbox.waitingMetadata(), []);
}
step("live Inbox metadata contains no words and rechecks the exact wait across claim, cancellation, replacement, replay and auto-allow");

await withWakeStore(async ({ commit, preview, read }) => {
	const inbox = new Inbox();
	needs({ inbox } as Host, {} as Engine); // Only supply the real Inbox to claim; do not start Needs.
	const inTx = (tx: Tx, receiver: number) => teamLiveInboxNeedsIn(tx, receiver, inbox, teamWatcherProofIn);
	const rows = (receiver: number) => commit((tx) => inTx(tx, receiver));
	assert.equal(await rows(1), undefined, "an empty Inbox without proved scope is unknown");
	for (const token of [Library, Projects, Teams, Agents, Wakeups, Needs]) {
		assert.equal(await read().snapshot(token, BACKGROUND_CONTEXT), undefined, "a cold read must not create evidence");
	}

	const leads = await commit(projectIn);
	const { root, current, earlier, other } = leads;
	await preview();
	const { ownWorker, childWorker } = await commit(async (tx) => {
		await teamIn(tx, leads);
		await putTeam(tx, { ...otherTeamFixture(leads), above: team });
		const { agents } = await tx.doc(Agents), { conversations } = await tx.doc(Library);
		const make = async (agentId: string, teamId: string, parent: number) => {
			agents[agentId] = { ...agents[lead]!, id: agentId };
			await putMember(tx, projectId, agentId, teamId);
			const chat = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
			conversations[chat] = { ...conversations[parent]!, agentId, parent };
			await pinTeamIn(tx, projectId, chat, { teamId });
			return chat;
		};
		return { ownWorker: await make("test-inbox-worker", team, current), childWorker: await make("test-inbox-child-worker", otherTeam, other) };
	});
	assert.equal(await commit((tx) => teamLiveInboxNeedsIn(tx, current, inbox)), undefined, "missing classifier is not empty");
	assert.deepEqual(await rows(current), [], "proved scope and no waits");
	assert.equal(await read().snapshot(Wakeups, BACKGROUND_CONTEXT), undefined, "the watcher proof does not create wake-ups");

	const secret = "Private wait payload";
	const item = (id: string, conversationId: number, createdAt: number, fields: Partial<InboxItem> = {}): InboxItem => ({
		id, conversationId, createdAt, kind: "question", callId: `call-${id}`, tool: "ask_user", arguments: { text: secret }, question: secret, ...fields,
	});
	const own = item("1", current, 20);
	const worker = item("10", ownWorker, 5, { kind: "approval", projectSwitch: "merge", tool: "bash", arguments: { command: secret } });
	const child = item("2", other, 5, { tool: "present", choices: [{ id: "c1", label: secret }] });
	const hidden = item("3", childWorker, 0);
	const replacement = item("11", ownWorker, 6);
	const cancelled = item("12", ownWorker, 7);
	// Not decimal task ids: never rows, whatever conversation they wait in.
	const odd = ["01", "1e3", "0x10", "-4", "1.0", " 5", "wait-6", "9007199254740993", "0"].map((id) => item(id, current, 1));
	const api = { memo: async () => assert.fail("an Inbox wait does not memoize auto-allow") };
	const pending: Promise<string>[] = [];
	const ask = (value: InboxItem) => pending.push(inbox.ask(value, api, BACKGROUND_CONTEXT));
	const row = ({ id, conversationId, createdAt, kind, choices }: InboxItem): TeamOrdinaryNeedEvidence => ({
		id, kind: kind === "question" && choices !== undefined ? "decision" : kind, conversation: conversationId, createdAt,
	});
	const writes: string[] = [];
	const observed = read().observeCommits({ advance: ({ changes }) => writes.push(...changes.map(({ type }) => type)), end: () => {} });
	const stop = withCancel(BACKGROUND_CONTEXT);
	const rejection = assert.rejects(inbox.ask(cancelled, api, stop.context), { name: "AbortError" });
	try {
		for (const value of [own, worker, replacement, hidden, child, item("4", root, 0), item("5", earlier, 0), ...odd]) ask(value);
		assert.deepEqual(await rows(current), [row(child), row(worker), row(replacement), row(cancelled), row(own)],
			"only own team and the exact child lead; decimal ids and metadata only, ordered by time then id");
		assert.deepEqual(await rows(other), [row(hidden), row(child)], "the child's worker is visible only in its own team's scope");
		for (const receiver of [root, earlier, ownWorker, childWorker]) assert.equal(await rows(receiver), undefined);
		for (const { id } of odd) inbox.answer(id, "done");

		const reached = defer<void>(), release = defer<void>();
		let checkedWorker = false;
		const reading = commit((tx) => inTx(new Proxy(tx, {
			get(target, key) {
				if (key === "conversation") return async (id: ConversationId) => {
					if (Number(id) === ownWorker) checkedWorker = true;
					if (Number(id) === other) {
						reached.resolve();
						await release.promise;
					}
					return target.conversation(id);
				};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}), current));
		try {
			await Promise.race([reached.promise, reading.then(() => assert.fail("the child's scope read was not reached"))]);
			assert.equal(checkedWorker, true, "the later scope read follows the worker's eligibility check");
			await claim(worker.id, { kind: "approval", decision: "deny" });
			await claim(replacement.id, { kind: "question", text: "old answer" });
			ask(replacement); // Exactly the same item and id, but a new wait.
		} finally {
			stop.cancel();
			release.resolve();
			await Promise.all([rejection, reading]);
		}
		assert.deepEqual(await reading, [row(child), row(own)], "claim, cancellation and replacement invalidate samples already in scope");
		assert.deepEqual(await rows(current), [row(child), row(replacement), row(own)], "only a new read can see the replacement");
		assert.deepEqual(writes, [], "live reads do not write or advance the transcript");

		await commit(async (tx) => { (await tx.doc(Agents)).agents[lead]!.mcpServers = ["test-outside-source"]; });
		assert.deepEqual(await rows(current), [row(own)], "the real classifier restricts a watcher to its exact conversation");
		inbox.answer(own.id, "done");
		assert.deepEqual(await rows(current), [], "proved empty for a watcher while other conversations wait");
		await commit(async (tx) => { (await tx.doc(Agents)).agents[lead]!.mcpServers = "damaged" as never; });
		assert.equal(await rows(current), undefined, "unreadable watcher evidence is not an empty result");
		assert.equal(await read().snapshot(Needs, BACKGROUND_CONTEXT), undefined);
		assert.equal(await read().snapshot(Wakeups, BACKGROUND_CONTEXT), undefined);
	} finally {
		observed.detach();
		stop.cancel();
		for (const { id } of inbox.waitingMetadata()) inbox.answer(id, "done");
		await Promise.all([rejection, ...pending]);
	}
});
step("live Inbox rows use committed SQLite scope and watcher evidence, then recheck wait identity after the last scope read");

{
	const context = BACKGROUND_CONTEXT;
	const home = mkdtempSync(join(tmpdir(), "pi2-inbox-placement-"));
	const inbox = new Inbox();
	const pending: Promise<string>[] = [];
	const ask = (item: InboxItem) => pending.push(inbox.ask(item, { memo: async () => assert.fail("no auto-allow") }, context, { personOnly: true }));
	const secret = "DO NOT SHOW: task, question or command words";
	const cid = (id: number) => id as unknown as ConversationId;
	const fixture = defineTask({ name: "test.inbox-placement", version: 1, initial: () => ({ phase: "held" as const }),
		phases: { held: async () => assert.fail("the fixture task is not registered") }, abort: async () => assert.fail("the fixture never runs") });
	const task = (tx: Tx, chat: number) => tx.createTask(fixture, secret, { ownership: { kind: "conversation" }, conversationId: cid(chat), background: true });
	const replaceTask = (tx: Tx, record: Parameters<Transaction["setTask"]>[0]) => (tx as Tx & Pick<Transaction, "setTask">).setTask(record);
	const input = (text: string) => ({ type: "input" as const, content: text, requestId: text });
	const kind = "test.live-inbox-status";
	let harness: Harness | undefined;
	let place: HarnessSettings["placeInput"];
	try {
		const storage = await openNodeSqliteStorage(join(home, "session.sqlite"));
		const h = harness = await Harness.open(storage, {
			registry: createRegistry(), models: createModels(), settings: { placeInput: async (...args) => place?.(...args) },
		}, context);
		const commit = <T>(fn: (tx: Tx) => Promise<T>) => h.commit(fn, context);
		const workerAgent = "test-inbox-placement-worker";
		const { current, other, earlier, root, worker } = await commit(async (tx) => {
			const ids = await projectIn(tx);
			(await tx.doc(Teams)).preview = { on: true, at: 0 };
			await teamIn(tx, ids);
			await putTeam(tx, { ...otherTeamFixture(ids), above: team });
			const { agents } = await tx.doc(Agents), { conversations } = await tx.doc(Library);
			agents[workerAgent] = { ...agents[lead]!, id: workerAgent };
			await putMember(tx, projectId, workerAgent, team);
			const worker = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
			conversations[worker] = { ...conversations[ids.current]!, agentId: workerAgent, parent: ids.current };
			await pinTeamIn(tx, projectId, worker, { teamId: team });
			return { ...ids, worker };
		});
		const [own, member, child, wrong, aborted, terminal, waitingToRun, unasked, hidden] = await commit(async (tx) => [
			await task(tx, current), await task(tx, worker), await task(tx, other), await task(tx, root),
			await task(tx, worker), await task(tx, worker), await task(tx, worker), await task(tx, worker), await task(tx, root),
		] as const);
		// Publish fixture task records independently of the real Inbox. Even a running task need not be asking.
		await commit(async (tx) => {
			const records = await Promise.all([own, member, child, wrong, aborted, terminal, unasked, hidden].map(async (id) => (await tx.task(id))!));
			for (const record of records) {
				if (record.id === terminal) replaceTask(tx, { ...record, memos: undefined, state: { status: "terminal", outcome: { status: "completed", result: null } } });
				else replaceTask(tx, { ...record, state: { status: "running", checkpoint: { phase: "held" } },
					...(record.id === aborted ? { abortRequested: true, abortReason: "restart" } : {}) });
			}
		});
		const item = (id: number, conversationId: number, createdAt = 0, extra: Partial<InboxItem> = {}): InboxItem => ({
			id: String(id), conversationId, createdAt, kind: "question", callId: secret, tool: "ask_user", arguments: { question: secret }, question: secret, ...extra,
		});
		const old = item(member, worker, 2, { kind: "approval", tool: "bash", arguments: { command: secret } });
		ask(old);
		ask(item(child, other, 1, { choices: [{ id: "choice", label: secret }] }));
		ask(item(own, current, 3));
		const missing = Number.MAX_SAFE_INTEGER as TaskId;
		// Each is in scope; none is corroborated: another conversation's task, an abort, an end, a task not yet running, none.
		for (const id of [wrong, aborted, terminal, waitingToRun, missing]) ask(item(id, worker));
		// Out of every receiver's scope below, though its task is published and running.
		ask(item(hidden, root));
		const childLive = { id: String(child), conversation: other, kind: "decision" } as const;
		const memberLive = { id: old.id, conversation: worker, kind: "approval" } as const;
		const ownLive = { id: String(own), conversation: current, kind: "question" } as const;
		const expected = [{ ...childLive, createdAt: 1 }, { ...memberLive, createdAt: 2 }, { ...ownLive, createdAt: 3 }];
		const conv = (await h.conversation(cid(current), context))!;
		const enqueue = (text: string) => commit(async (tx) => {
			const live = await tx.doc(LiveDoc, conv.id);
			live.compactions = [{ taskId: "test-inbox-busy" as never, trigger: "manual", blocking: true, attempt: 1 }];
			const id = await conv.submit(tx, { ...input(text), whenBusy: "steer" });
			delete live.compactions;
			return id;
		});
		const queued = await enqueue("queued live needs");
		const queue = async () => (await h.snapshot(InboxDoc, conv.id, context))?.items.map(({ id }) => id);
		const entries = async () => (await conv.entries({ order: "ascending" }, 20, undefined, context)).items;
		assert.deepEqual(await queue(), [queued]);
		const before = await entries();
		const rollback = new Error("discard live Inbox placement");
		let discard = true, calls = 0, staged: TaskId | undefined;
		place = async (tx, id, _now, placement) => {
			assert.equal(id, current);
			if (++calls !== 2) return;
			// Harness has already placed the queued input's entry in this commit: no Session table read may answer.
			await assert.rejects(tx.conversation(id), ReadAfterWrite);
			await assert.rejects(tx.task(member), ReadAfterWrite);
			assert.equal(await teamLiveInboxNeedsIn(tx, current, inbox, teamWatcherProofIn), undefined, "no table fallback");
			assert.deepEqual(await teamNeedsIn(tx, current, new Inbox(), teamWatcherProofIn, placement), { rows: [], text: "Under Needs you: none." },
				"proved empty for an ordinary lead with no stored Needs, no cards and no live waits");
			const status = (receiver = current) => teamLiveInboxNeedsIn(tx, receiver, inbox, async (original, site) => {
				assert.equal(original, tx, "watcher proof uses the original placement transaction");
				return teamWatcherProofIn(original, site);
			}, placement);

			let replaced = false;
			const readTask = storage.task.bind(storage);
			// The published tasks can be cached; the last sample's miss goes to SQLite after the other facts reads.
			const pointRead = discard ? mock.method(storage, "task", async (taskId: TaskId, ctx: Context) => {
				const row = await readTask(taskId, ctx);
				if (taskId === missing) {
					replaced = inbox.answer(old.id, "done");
					ask(old); // Same id and same item; a different in-memory attempt.
				}
				return row;
			}) : undefined;
			let rows;
			try { rows = await status(); }
			finally { pointRead?.mock.restore(); }
			if (discard) assert.ok(replaced, "the last task's point read replaced the first wait");
			assert.deepEqual(rows, discard ? [expected[0], expected[2]] : expected, "only corroborated attempts still waiting, with closed metadata");
			await tx.appendEntry(id, { kind, data: rows! });
			if (!discard) return;

			assert.equal(await status(earlier), undefined, "an earlier lead is not a receiver");
			staged = await task(tx, worker);
			ask(item(staged, worker));
			try {
				assert.equal(await status(), undefined, "a staged task is unknown, not a miss or a partial list");
				(await tx.doc(Agents)).agents[lead]!.mcpServers = ["test-outside-source"];
				assert.deepEqual(await status(), expected.slice(2), "a real watcher only checks its own wait, not a worker with overlapping staging");
			} finally { inbox.answer(String(staged), "done"); }
			throw rollback;
		};
		const drain = () => conv.submit(input("drain queued live needs"), context);
		await assert.rejects(drain(), rollback);
		assert.equal(calls, 2);
		assert.deepEqual(await entries(), before, "both placements rolled back");
		assert.deepEqual(await queue(), [queued], "the earlier input remains queued");
		assert.equal(await h.getTask(staged!, context), undefined, "the staged task rolled back");
		const waits = inbox.waitingMetadata();
		discard = false;
		calls = 0;
		await drain();
		await conv.waitForIdle(context);
		assert.equal(calls, 2);
		assert.deepEqual((await entries()).filter((entry) => entry.kind === kind).map(({ data }) => data), [expected]);
		assert.deepEqual(await queue(), []);
		assert.ok(waits.every((wait) => inbox.stillWaiting(wait)), "the reads neither answer nor replace any wait");
		assert.equal(await h.snapshot(Needs, context), undefined);
		assert.equal(await h.snapshot(Wakeups, context), undefined);
		step("queued SQLite placement corroborates real Inbox attempts with published task facts and rechecks them before rollback and retry");

		// Put the durable needs in after enqueue, so the combined part must read them at the actual placement.
		const queuedCombined = await enqueue("queued combined needs");
		const { ownStored, childStored, late, first, rest } = await commit(async (tx) => {
			const doc = await needsIn(tx);
			const stored = (conversationId: number, createdAt: number): TeamNeedRow => {
				const id = `n${doc.next++}`;
				doc.items[id] = { id, kind: "question", projectId, conversationId, createdAt, callId: null, question: secret };
				return { id, kind: "question", conversation: conversationId };
			};
			// Retained cards with private origins, neither registered nor activated; the frame names the wrong scope.
			const card = (kind: string, createdAt: number, origin?: CardOrigin): TeamNeedRow => {
				const id = `n${doc.next++}`;
				doc.registeredItems ??= {};
				doc.registeredItems[id] = { id, kind, projectId, conversationId: root, callId: null, createdAt, revision: 1,
					data: { team, text: secret } } as never;
				if (origin !== undefined) {
					doc.origins ??= {};
					doc.origins[id] = { card: origin };
				}
				return { id, kind };
			};
			const ownStored = stored(current, 2), childStored = stored(other, 45), late = stored(worker, 90);
			stored(root, 0);
			const origin: CardOrigin = { projectId, team: otherTeam, by: { person: true } };
			const first = card("teamSettings", 1, origin);
			const rest = Array.from({ length: 27 }, (_, i) => card("teamRule", 4 + i, origin));
			card("teamSettings", 0, { ...origin, team });
			card("teamSettings", 0, { ...origin, by: { agentId: lead, conversationId: earlier } });
			card("teamSettings", 0); // A card with a plausible display frame but no origin proves nothing.
			return { ownStored, childStored, late, first, rest };
		});
		const want = [childLive, first, memberLive, ownStored, ownLive, ...rest, childStored, late];
		const part = (rows: readonly TeamNeedRow[]) => {
			const shown = rows.slice(0, 30).map(({ id, kind, conversation }) =>
				conversation === undefined ? `${id} (${kind})` : `${id} (${kind}), conversation ${conversation}`);
			return { rows, text: `Under Needs you: ${shown.join("; ") || "none"}${rows.length > 30 ? `; and ${rows.length - 30} more` : ""}.` };
		};
		const savedNeeds = await h.snapshot(Needs, context);
		const combinedKind = "test.combined-needs-status";
		const beforeCombined = await entries();
		const discardCombined = new Error("discard combined Needs you placement");
		assert.deepEqual(await queue(), [queuedCombined]);
		discard = true;
		calls = 0;
		place = async (tx, id, _now, placement) => {
			assert.equal(id, current);
			if (++calls !== 2) return;
			await assert.rejects(tx.conversation(id), ReadAfterWrite);
			await assert.rejects(tx.task(member), ReadAfterWrite);
			const status = (receiver = current, evidence = placement, waits = inbox) => teamNeedsIn(tx, receiver, waits, async (original, site) => {
				assert.equal(original, tx, "watcher proof uses the original placement transaction");
				return teamWatcherProofIn(original, site);
			}, evidence);
			let readCards = false, sampledAfterCards = false, samples = 0, replaced = false;
			const sample = inbox.waitingMetadata.bind(inbox);
			const sampling = mock.method(inbox, "waitingMetadata", () => {
				samples++;
				sampledAfterCards = readCards;
				return sample();
			});
			workPolicyWatcher = async (teamId, original) => {
				assert.equal(original, tx, "the private-card reader uses the original placement transaction");
				assert.equal(teamId, team);
				readCards = true;
				return false;
			};
			let result;
			try {
				result = await status(current, { ...placement, taskFacts: async (taskId) => {
					assert.notEqual(taskId, hidden, "an out-of-scope wait's task is never looked up");
					const facts = await placement.taskFacts(taskId);
					if (discard && taskId === missing) {
						replaced = inbox.answer(old.id, "done");
						ask(old); // The published task still matches, but this is not the sampled attempt.
					}
					return facts;
				} });
			} finally {
				sampling.mock.restore();
				workPolicyWatcher = undefined;
			}
			assert.equal(samples, 1, "one Inbox sample");
			assert.ok(sampledAfterCards, "the live sample follows the durable reads");
			assert.equal(replaced, discard);
			assert.deepEqual(result, part(discard ? want.filter(({ id }) => id !== old.id) : want),
				"one ordered list and one cap, out-of-scope cards and waits left out, the exact live attempts rechecked");
			assert.ok(!JSON.stringify(result).includes(secret), "no words of a need, card or wait");
			await tx.appendEntry(id, { kind: combinedKind, data: JSON.parse(JSON.stringify(result)) });
			if (!discard) return;

			assert.equal(await status(root), undefined, "the top has its own reader");
			assert.equal(await status(earlier), undefined, "an earlier lead is not a receiver");
			const tree = (await tx.doc(Teams)).projects[projectId]!;
			const ancestor = tree.teams[team]!, childTeam = tree.teams[otherTeam]!;
			assert.deepEqual(await status(other), part([childLive, childStored]), "the child has standing before the ancestor pauses");
			ancestor.paused = { at: 3, by: "person" };
			assert.equal(await status(other), undefined, "a paused ancestor omits the child's whole part");
			delete ancestor.paused;

			tree.members[workerAgent] = otherTeam;
			assert.deepEqual(await status(), part(want.filter(({ conversation }) => conversation !== worker)),
				"the old pin cannot keep a moved worker's stored or live needs in scope");
			tree.members[workerAgent] = team;

			childTeam.removedAt = 3;
			assert.deepEqual(await status(), part([memberLive, ownStored, ownLive, late]),
				"the removed child contributes no stored needs, live waits, private cards or remainder");
			delete childTeam.removedAt;

			const stagedWait = await task(tx, worker);
			ask(item(stagedWait, worker));
			try { assert.equal(await status(), undefined, "a staged task is unknown, so the whole part is"); }
			finally { inbox.answer(String(stagedWait), "done"); }
			const doc = await needsIn(tx);
			delete doc.origins![first.id];
			assert.deepEqual(await status(), part(want.filter(({ id }) => id !== first.id)), "an unproved card is out before counting");
			doc.registeredItems = "damaged" as never;
			assert.equal(await status(), undefined, "unknown card evidence omits the ordinary lead's whole part");
			const agent = (await tx.doc(Agents)).agents[lead]!;
			agent.mcpServers = ["test-outside-source"];
			workPolicyWatcher = async () => assert.fail("a proved watcher must not call the private-card reader");
			try {
				assert.deepEqual(await status(), part([ownStored, ownLive]), "a watcher gets only its own stored and live rows, even with unreadable cards");
				delete doc.items[ownStored.id];
				assert.deepEqual(await status(current, placement, new Inbox()), part([]), "no own needs and no own waits is proved empty");
				agent.mcpServers = "damaged" as never;
				assert.equal(await status(), undefined, "unknown watcher standing is not proved empty");
			} finally { workPolicyWatcher = undefined; }
			throw discardCombined;
		};
		const drainCombined = () => conv.submit(input("drain queued combined needs"), context);
		await assert.rejects(drainCombined(), discardCombined);
		assert.equal(calls, 2);
		assert.deepEqual(await entries(), beforeCombined, "both placements rolled back");
		assert.deepEqual(await queue(), [queuedCombined], "the earlier input remains queued");
		assert.deepEqual(await h.snapshot(Needs, context), savedNeeds, "staged card and ordinary changes rolled back");
		const beforeRetry = inbox.waitingMetadata();
		discard = false;
		calls = 0;
		await drainCombined();
		await conv.waitForIdle(context);
		assert.equal(calls, 2);
		assert.deepEqual((await entries()).filter((entry) => entry.kind === combinedKind).map(({ data }) => data), [part(want)]);
		assert.deepEqual(await queue(), []);
		assert.deepEqual(await h.snapshot(Needs, context), savedNeeds, "the combined read consumes no stored needs or cards");
		assert.ok(beforeRetry.every((wait) => inbox.stillWaiting(wait)), "the combined read neither answers nor replaces any wait");
		assert.equal(await h.snapshot(Wakeups, context), undefined);
	} finally {
		for (const { id } of inbox.waitingMetadata()) inbox.answer(id, "done");
		await Promise.all(pending);
		try { await harness?.close(context); }
		finally { rmSync(home, { recursive: true, force: true }); }
	}
}
step("queued SQLite placement reads the combined Needs you part in the original transaction after writes, with rollback, retry and no consumption");

await withWakeStore(async ({ commit, preview, read, restart }) => {
	const inbox = new Inbox();
	const context = BACKGROUND_CONTEXT;
	// Opening SQLite storage runs its migrations; the durable session opened read-only refuses any commit with writes.
	const readOnly = async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
		const storage = await openNodeSqliteStorage(join(process.env.PI2_HOME!, "session.sqlite"));
		const session = await Harness.open(storage, { registry: createRegistry(), models: createModels(), readOnly: true }, context);
		try { return await session.commit(fn, context); }
		finally { await session.close(context); }
	};
	type Receiver = Parameters<typeof projectTeamNeeds>[2];
	type Gap = (sampled: readonly TeamOrdinaryNeedEvidence[] | undefined) => void | Promise<void>;
	// The test joins the three sources itself, in one read-only transaction; it relies on no engine reader that joins them.
	const evidenceIn = async (tx: Tx, conversation: number, receiver: Receiver, gap?: Gap) => {
		const ordinary = await teamOrdinaryNeedsIn(tx, conversation, teamWatcherProofIn);
		const cards = await personOnlyStateCardsIn(tx, conversation);
		// The Inbox is not part of the SQLite snapshot. Sample it last, after the durable evidence reads.
		const sampled = await teamLiveInboxNeedsIn(tx, conversation, inbox, teamWatcherProofIn);
		await gap?.(sampled);
		// A wait can end during any await after the reader's own recheck. Check every live row against the waits as they
		// are now, then join and project with no await in between.
		const waiting = inbox.waitingMetadata();
		const live = sampled?.filter((row) => waiting.some((wait) => wait.id === row.id && wait.kind === row.kind &&
			wait.conversation === row.conversation && wait.createdAt === row.createdAt && inbox.stillWaiting(wait)));
		const needs = ordinary === undefined || live === undefined ? undefined : [...ordinary, ...live];
		return { evidence: { ordinary, cards, live, needs }, rows: projectTeamNeeds(needs, cards, receiver), text: formatTeamNeeds(needs, cards, receiver) };
	};
	const checkIn = async (tx: Tx, conversation: number, receiver: Receiver, want: readonly TeamNeedRow[] | undefined, gap?: Gap) => {
		const { evidence, rows, text } = await evidenceIn(tx, conversation, receiver, gap);
		assert.deepEqual(rows, want, "exact eligible count, joint order and closed rows before the cut");
		const shown = want?.slice(0, 30).map(({ id, kind, conversation }) =>
			conversation === undefined ? `${id} (${kind})` : `${id} (${kind}), conversation ${conversation}`);
		const more = (want?.length ?? 0) - 30;
		assert.equal(text, shown === undefined ? undefined : `Under Needs you: ${shown.join("; ") || "none"}${more > 0 ? `; and ${more} more` : ""}.`);
		return evidence;
	};
	const unknown = { ordinary: undefined, cards: undefined, live: undefined, needs: undefined };
	await readOnly(async (tx) => {
		assert.deepEqual(await checkIn(tx, 1, "lead", undefined), unknown, "no standing is not proved empty");
		for (const token of [Library, Projects, Teams, Agents, Needs, Wakeups]) assert.equal(await tx.hasDoc(token), false, token.definition.kind);
	});

	const ids = await commit(projectIn);
	const { root, current, earlier, other } = ids;
	await preview();
	const { worker, sameAgent } = await commit(async (tx) => {
		await teamIn(tx, ids);
		await putTeam(tx, { ...otherTeamFixture(ids), above: team });
		const { agents } = await tx.doc(Agents), { conversations } = await tx.doc(Library);
		const workerId = "test-snapshot-worker";
		agents[workerId] = { ...agents[lead]!, id: workerId };
		await putMember(tx, projectId, workerId, team);
		const make = async (agentId: string, teamId: string) => {
			const id = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
			conversations[id] = { ...conversations[current]!, agentId };
			await pinTeamIn(tx, projectId, id, { teamId });
			return id;
		};
		const worker = await make(workerId, team), sameAgent = await make(otherLead, otherTeam);
		// A leaf with retained outside text is a watcher, without a live server, registered kind or watcher stub.
		assert.equal(await recordOutsideTextIn(tx, otherTeam, other), true);
		return { worker, sameAgent };
	});
	const watcher = { watcherConversation: other };
	await readOnly(async (tx) => {
		assert.deepEqual(await checkIn(tx, current, "lead", []), { ordinary: [], cards: [], live: [], needs: [] });
		assert.deepEqual(await checkIn(tx, other, watcher, []), { ordinary: [], cards: undefined, live: [], needs: [] });
		for (const id of [root, earlier, worker, sameAgent]) {
			assert.deepEqual(await checkIn(tx, id, "lead", undefined), unknown, "do not substitute a current lead for this conversation");
		}
		assert.equal(await tx.hasDoc(Needs), false);
		assert.equal(await tx.hasDoc(Wakeups), false);
	});

	const secret = "Private Needs you wording";
	const at = 1_789_000_123_456;
	const childOrigin: CardOrigin = { projectId, team: otherTeam, by: { person: true } };
	const { own, child, late, bulk, first } = await commit(async (tx) => {
		const doc = await needsIn(tx);
		const stored = (conversationId: number, createdAt: number, kind: "question" | "decision" = "question"): TeamNeedRow => {
			const id = `n${doc.next++}`;
			const frame = { id, conversationId, createdAt, callId: null, projectId, question: secret };
			doc.items[id] = kind === "question" ? { ...frame, kind } :
				{ ...frame, kind, choices: [{ id: "pick", label: secret }], words: true };
			return { id, kind, conversation: conversationId };
		};
		// Seed retained cards and private origins without registering or activating a card owner. The frame and payload
		// deliberately disagree with the origin so they cannot furnish the card's scope by accident.
		const card = (kind: string, createdAt: number, origin?: CardOrigin): TeamNeedRow => {
			const id = `n${doc.next++}`;
			doc.registeredItems ??= {};
			doc.registeredItems[id] = {
				id, kind, projectId, conversationId: root, callId: null, createdAt, revision: 1, data: { text: secret, team },
			} as never;
			if (origin !== undefined) {
				doc.origins ??= {};
				doc.origins[id] = { card: origin };
			}
			return { id, kind };
		};
		const own = stored(current, at, "decision");
		const child = stored(other, at + 57);
		const late = stored(worker, at + 65);
		for (const id of [root, earlier, sameAgent]) stored(id, at - 1);
		const bulk = Array.from({ length: 30 }, (_, i) => card("teamSettings", at + 4 + 2 * i, childOrigin));
		const first = card("teamLead", at, childOrigin);
		for (let i = 0; i < 30; i++) card("teamRule", at - 100 + i, { ...childOrigin, team });
		card("teamLead", at - 3, { ...childOrigin, by: { agentId: lead, conversationId: current } });
		card("teamSettings", at - 2);
		return { own, child, late, bulk, first };
	});
	const wait = (id: string, conversationId: number, createdAt: number, fields: Partial<InboxItem> = {}): InboxItem => ({
		id, conversationId, createdAt, callId: `call-${id}`, kind: "question", question: secret, tool: "ask_user",
		arguments: { question: secret }, ...fields,
	});
	// Decimal task ids, as the live reader takes them. Waits 3 and 4 are hidden from every receiver below.
	const waits = [
		wait("10", worker, at, { kind: "approval", tool: "bash", arguments: { command: secret } }),
		wait("11", current, at + 53, { tool: "present", choices: [{ id: "pick", label: secret }],
			presentation: { conversationId: current, presentation: "private", version: 1 } }),
		wait("2", other, at),
		wait("3", sameAgent, at - 1),
		wait("4", root, at - 1),
	];
	const approval = { id: "10", kind: "approval", conversation: worker } as const;
	const decision = { id: "11", kind: "decision", conversation: current } as const;
	const question = { id: "2", kind: "question", conversation: other } as const;
	const api = { memo: async () => assert.fail("an Inbox wait does not memoize auto-allow") };
	const answers = waits.map((item) => inbox.ask(item, api, context));
	// The first four tie across all three sources; the live decision at row 30 precedes the next stored card.
	const want = [question, approval, own, first, ...bulk.slice(0, 25), decision, ...bulk.slice(25, 27), child, ...bulk.slice(27), late];
	assert.equal(want.length, 37);
	const withoutFirst = want.filter(({ id }) => id !== first.id);
	try {
		await readOnly(async (tx) => {
			const result = await checkIn(tx, current, "lead", want);
			assert.deepEqual(result.ordinary?.map(({ id }) => id), [own.id, child.id, late.id]);
			assert.deepEqual(result.live?.map(({ id }) => id), [question.id, approval.id, decision.id]);
			assert.deepEqual(result.cards?.map(({ id }) => id), [first.id, ...bulk.map(({ id }) => id)]);
			const ownOnly = await checkIn(tx, other, watcher, [question, child]);
			assert.deepEqual(ownOnly.ordinary, [{ ...child, createdAt: at + 57 }]);
			assert.deepEqual(ownOnly.live, [{ ...question, createdAt: at }]);
			assert.equal(ownOnly.cards, undefined, "the persisted watcher mark excludes the private card reader");
			assert.deepEqual(projectTeamNeeds(result.needs, result.cards, watcher), [question, child],
				"even a full lead's evidence cannot give the exact watcher other waits, any card, or an excess count");
			assert.equal(await tx.hasDoc(Wakeups), false, "classification does not instantiate Wakeups");
		});

		const rollback = new Error("roll back withdrawal");
		const withdrawFirst = async (tx: Tx) => assert.equal((await withdrawNeed(tx, first.id))?.id, first.id);
		await assert.rejects(commit(async (tx) => { await withdrawFirst(tx); throw rollback; }), rollback);
		await readOnly((tx) => checkIn(tx, current, "lead", want));
		await commit(withdrawFirst);
		await restart();
		await readOnly((tx) => checkIn(tx, current, "lead", withoutFirst));

		// The reader sampled the child's wait and it was still waiting at its own recheck; it ends at the next await.
		await readOnly((tx) => checkIn(tx, current, "lead", withoutFirst.filter(({ id }) => id !== question.id), async (sampled) => {
			assert.deepEqual(sampled?.map(({ id }) => id), [question.id, approval.id, decision.id]);
			await Promise.resolve();
			assert.equal(inbox.answer(question.id, "answered"), true);
		}));
		assert.equal(await answers[2], "answered");
		await commit(async (tx) => assert.equal((await withdrawNeed(tx, child.id))?.id, child.id));
		await readOnly((tx) => checkIn(tx, other, watcher, []));
		await commit(async (tx) => { (await needsIn(tx)).registeredItems = "damaged" as never; });
		await readOnly(async (tx) => {
			const incomplete = await checkIn(tx, current, "lead", undefined);
			assert.ok(incomplete.ordinary?.length && incomplete.live?.length);
			assert.equal(incomplete.cards, undefined, "with two readable sources, an unreadable third must not yield a partial part");
		});
		assert.equal(await read().snapshot(Wakeups, context), undefined);
	} finally {
		for (const { id } of waits) inbox.answer(id, "done");
		await Promise.all(answers);
	}
});
step("read-only SQLite ordinary needs, private cards and live Inbox waits join before one cap, live rows rechecked after the last await");

// ---- A real engine

const home = mkdtempSync(join(tmpdir(), "pi2-orch-"));
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi2-orch-work-")));
const main = join(import.meta.dirname, "..", "src", "main.ts");
const KEYCHAIN_SERVICE = testKeychain(`dev.pi2.credentials.test-orchestrator-${process.pid}`);
// A summary gate that is never closed: the demo model answers `/compaction-history` briefly, and summarises at once.
const env = { ...process.env, PI2_HOME: home, PI2_KEYCHAIN_SERVICE: KEYCHAIN_SERVICE, PI2_DEMO_TOKENS_PER_SECOND: "100000", PI2_LOGIN_SHELL: "off", PI2_DEMO_COMPACTION_GATE: join(home, "summary"), PI2_APP_BUNDLE: standInApp() };
const engineLog = join(home, "engine.log");
const work = join(scratch, "work");
const folder = join(scratch, "project");
mkdirSync(work);
mkdirSync(folder);
const all = join(scratch, "all-gates");
let gates = 0;
const gate = () => {
	const path = join(scratch, `gate-${++gates}`);
	return { open: () => writeFileSync(path, ""), wait: `until [ -e '${path}' ] || [ -e '${all}' ]; do sleep 0.05; done` };
};

type Event = Record<string, any>;
class Client extends EngineClient {
	items(id: number, kind?: string): Event[] {
		return (this.conversations.get(id)?.items ?? []).filter((item: Event) => kind === undefined || item.kind === kind);
	}
	markers(id: number, prefix: string): Event[] {
		return this.items(id, "marker").filter((item) => typeof item.text === "string" && item.text.startsWith(prefix));
	}
	state(id: number): Event | undefined {
		return this.conversations.get(id)?.state;
	}
	row(id: number): Event | undefined {
		return this.events.library?.conversations.find((row: Event) => row.id === id);
	}
	project(id: string): Event | undefined {
		return this.events.projects?.projects.find((row: Event) => row.id === id);
	}
	async open(id: number): Promise<void> {
		await this.call("conversation.open", { id });
		await this.until(`conversation ${id} open`, () => this.state(id));
	}
	/** Sends a message and waits for its own answer; gives its text. */
	async answer(id: number, text: string): Promise<string> {
		const previous = this.items(id).at(-1)?.id ?? 0;
		const { submissionId } = await this.call("submit", { id, text });
		await this.until(`answer to ${text.slice(0, 40)} in ${id}`, () => this.state(id)?.busy === false && this.items(id).some((item) => item.kind === "assistant" && item.id > previous));
		const { submission } = await this.call("submission.get", { id, submissionId });
		assert.equal(submission.status, "done", JSON.stringify(submission));
		return this.items(id).find((item) => item.id === submission.answer)!.text;
	}
	/** What the model was sent as the person's side of the conversation, one message at a time (the demo model's `/context`). */
	async context(id: number): Promise<string[]> {
		const said = await this.answer(id, "/context");
		assert.ok(said.startsWith("CONTEXT\n"), said);
		return said.slice(8).split("\n");
	}
	async prompt(id: number): Promise<string> {
		const full = await this.answer(id, "/system full");
		assert.ok(full.startsWith("FULL\n"));
		return full;
	}
	/** Sends a message the demo model answers with `count` tool calls, and returns their results once the answer is in. */
	async tools(id: number, text: string, count = 1): Promise<Event[]> {
		const before = this.items(id, "tool").length;
		await this.call("submit", { id, text });
		return await this.until(`results of ${text.slice(0, 60)}`, () => {
			const results = this.items(id, "tool");
			if (this.state(id)?.busy !== false || results.length < before + count) return undefined;
			const after = this.items(id).slice(this.items(id).indexOf(results[before + count - 1]!) + 1);
			return after.some((item) => item.kind === "assistant") ? results.slice(before, before + count) : undefined;
		});
	}
}

const boot = () => {
	const log = openSync(engineLog, "a");
	try {
		return spawn(process.execPath, [main], { env, stdio: ["ignore", "ignore", log] });
	} finally {
		closeSync(log);
	}
};
const handOff = (task: string, title: string) => ({ name: "delegate", arguments: { agent: "Worker", task, title, wait: false } });
const STATE = "pi² told the orchestrator how the project stands";
const CAUGHT_UP = "pi² told the orchestrator what changed";
const TOLD = "The orchestrator will be told";

let passed = false;
const engine: ChildProcess = boot();
let client: Client | undefined;
try {
	const c = (client = await Client.connect(engine, home));
	await c.until("first events", () => c.events.agents && c.events.projects && c.events.library);

	// ---- A conversation in no project: the project carrying over makes for `plain` is deleted, which leaves it in none
	// (#458, `leaveOut`)

	const worker = (await c.call("agents.save", { agent: { name: "Worker", description: "Does the work", access: "full", cwd: work } })).id as string;
	const lead = (await c.call("agents.save", { agent: { name: "Lead", description: "Hands out work", access: "full", cwd: work, delegates: [worker] } })).id as string;
	const plain = (await c.call("conversation.create", { agentId: lead })).id as number;
	await leaveOut(c);
	await c.open(plain);
	await c.answer(plain, "A first message, in no project.");
	const plainPrompt = await c.prompt(plain);
	const plainContext = await c.context(plain);
	assert.equal(c.row(plain)!.orchestrator, null);
	assert.equal("project" in c.state(plain)!, false, "the state of a conversation in no project has nothing new");
	/** What the plain conversation is told now is what it was told before anything here: prompt, tools and context. */
	const unchanged = async (when: string) => {
		assert.equal(await c.prompt(plain), plainPrompt, `the prompt ${when}`);
		const now = await c.context(plain);
		assert.deepEqual(now.slice(0, plainContext.length), plainContext, `the context ${when}`);
		assert.equal(c.markers(plain, "pi² told").length + c.markers(plain, TOLD).length, 0, `nothing told ${when}`);
		assert.equal("project" in c.state(plain)!, false);
	};

	// ---- A project: the orchestrator's first context begins with the state block

	await unchanged("before the project is made");
	const made = await c.call("projects.create", { folder });
	const projectId = made.id as string;
	const oc = made.conversation as number;
	await c.until("the project", () => c.project(projectId));
	const copy = (await c.call("projects.addAgent", { projectId, template: worker })).id as string;
	await c.until("the project's Worker", () => c.events.agents.agents.find((agent: Event) => agent.id === copy));
	const rule = "Run the engine's tests before every commit.";
	await c.call("projects.rules.add", { projectId, text: rule, binds: "everyone" });
	const note = "The release is on Friday.";
	await c.call("memory.add", { projectId, text: note });
	await c.open(oc);
	await c.until("its library row", () => c.row(oc)?.orchestrator === "current");
	assert.deepEqual(c.state(oc)!.project, { id: projectId, orchestrator: "current" });

	const first = await c.context(oc);
	assert.equal(c.markers(oc, STATE).length, 1);
	const block = c.markers(oc, STATE)[0]!.details.wake.text as string;
	assert.match(block, /^\[pi² — the project as it stands, \d+ \w+ \d\d:\d\d\]\nWorking now: none\.\nUnder Needs you: none\.\nReports not read: none\.\nWork: none\.$/);
	assert.deepEqual(first, [...block.split("\n"), "/context"], "the state block, then the message");
	const sections = await c.answer(oc, "/system project project_rules memory");
	assert.match(sections, /<<project>>\n<project>\nYou are the orchestrator of the pi² project “project”, in .+\. The person talks to you here; this is the project's one conversation with you\./);
	assert.match(sections, /You may, without asking: start agents, file work, close work, make and change agents, add rules\. You ask first to: merge, release, go past a limit\. “Release” is the person's policy/);
	assert.match(sections, /Limits: no new agent starts while a plan window it would run on is 90% used or more\. Past a limit/);
	assert.match(sections, /A report from an agent does not wake you; it waits until you read it with reports\. Choose otherwise for particular hand-offs with reports\./);
	assert.match(sections, /Put a decision that is the person's to them with needs_you/);
	assert.match(sections, /\nIts work list is kept by pi²\. Keep it with the work tool, not with scripts or gh of your own\.\n/);
	// #465's tools are offered to it, and so named; before they landed, nothing was said of them.
	assert.match(sections, /\nChange the project with project_agents, project_settings and project_rules; each change shows here with Undo for the person\. A change that lets agents do more is never made by a tool: it is put to the person, who allows or refuses it\.\n/);
	assert.ok(sections.includes(rule) && sections.includes(note));
	step("a new project's orchestrator: its first context is the state block and its message; the project section, the rules and the notes are in its prompt");

	// ---- A turn with no news adds nothing

	const quiet = await c.context(oc);
	assert.equal(c.markers(oc, CAUGHT_UP).length, 0);
	assert.equal(c.markers(oc, STATE).length, 1);
	assert.equal(quiet.filter((line) => line.startsWith("[pi²")).length, 1, "only the first state block");
	step("a turn with no news adds nothing to the context");

	// ---- Ten finished reports: one catch-up, given once

	const ten = await c.tools(oc, `/tools ${JSON.stringify(Array.from({ length: 10 }, (_, n) => handOff(`/bash echo done-${n + 1}`, `Part ${n + 1}`)))}`, 10);
	for (const result of ten) assert.equal(result.isError, false, result.text);
	// The results come in the order the calls ended; the sub-chats are known by their titles.
	const titled = (title: string) => c.events.library.conversations.find((row: Event) => row.parent === oc && row.title === title).id as number;
	const parts = ten.map((_, n) => titled(`Part ${n + 1}`));
	await c.until("ten reports ended", () => parts.every((chat) => (c.events.reports?.projects?.[projectId] ?? []).some((report: Event) => report.conversationId === chat && report.ended !== null)));
	assert.equal(c.markers(oc, "pi² woke").length, 0, "not woken");
	const answers = c.items(oc, "assistant").length;
	const caught = await c.context(oc);
	assert.equal(c.markers(oc, CAUGHT_UP).length, 1);
	const catchUpRow = c.markers(oc, CAUGHT_UP)[0]!;
	assert.equal(catchUpRow.text, `${CAUGHT_UP} (10)`);
	const told = catchUpRow.details.wake.text as string;
	const lines = told.split("\n");
	assert.equal(lines[0], "[pi² — what changed in the project since your last turn]");
	assert.equal(lines.length, 11);
	for (const [n, chat] of parts.entries()) assert.ok(lines.some((line) => new RegExp(`^- Sub-chat ${chat} “Part ${n + 1}” \\(Worker\\) answered at \\d\\d:\\d\\d; not read yet\\.$`).test(line)), told);
	assert.deepEqual(caught.slice(-12), [...lines, "/context"], "the catch-up just before the message");
	const tokens = Math.ceil(told.length / 4);
	console.log(`    a catch-up of ten finished reports: ${told.length} characters, about ${tokens} tokens, given once`);
	assert.ok(tokens < 400, `${tokens}`);
	const again = await c.context(oc);
	assert.equal(c.markers(oc, CAUGHT_UP).length, 1, "news is given once");
	assert.equal(again.filter((line) => line === lines[0]).length, 1, "and is in the context once");
	assert.equal(c.items(oc, "assistant").length, answers + 2);
	step("ten finished reports come in one catch-up in front of the next message, once, and not again");

	// ---- The person writes to a sub-chat: told at the orchestrator's next turn, without waking it

	const part = parts[0]!;
	await c.open(part);
	const before = c.items(oc).length;
	await c.answer(part, "Use the new endpoint instead.");
	assert.equal(c.markers(part, TOLD).length, 1, "the line in the sub-chat");
	assert.equal(c.items(oc).length, before, "the orchestrator is not woken");
	const withMessage = await c.context(oc);
	const message = `- The person wrote to Worker in sub-chat ${part}: “Use the new endpoint instead.”`;
	assert.ok(withMessage.includes(message), withMessage.join("\n"));
	assert.equal(c.markers(oc, CAUGHT_UP).at(-1)!.text, `${CAUGHT_UP} (1)`);
	step("a message the person sends to another agent is told to the orchestrator at its next turn, without waking it");

	// ---- A summary ends with the state block, and clears no news

	await c.answer(oc, `/compaction-history ${"An old turn to summarize. ".repeat(4_000)}`);
	await c.answer(oc, "A recent turn.");
	await c.answer(part, "Keep the old endpoint for the tests.");
	await c.call("conversation.compact", { id: oc });
	const tooLittle = "There is too little here to summarise yet.";
	await c.until("a summary", () => c.items(oc).some((item) => item.details?.compaction?.trigger === "person" || item.text === tooLittle) && c.state(oc)?.compacting === false);
	assert.ok(!c.items(oc).some((item) => item.text === tooLittle), "summarised");
	const summarised = await c.context(oc);
	const summary = summarised.findIndex((line) => line.startsWith("[pi² — the project as it stands"));
	assert.ok(summary >= 0, summarised.join("\n"));
	assert.ok(summarised.slice(0, summary).some((line) => line.includes("The demo model's summary")), "at the end of the summary");
	assert.ok(summarised.includes("The person wrote to Worker in sub-chat " + part + ": “Keep the old endpoint for the tests.”"), "the message kept, in the state block");
	assert.ok(summarised.includes(`- The person wrote to Worker in sub-chat ${part}: “Keep the old endpoint for the tests.”`), "and still in the next catch-up");
	const kept = await c.answer(oc, "/system project project_rules memory");
	assert.ok(kept.includes(rule) && kept.includes(note) && kept.includes("You are the orchestrator of the pi² project"), "the rules, the notes and the project section after it");
	step("a summary of the orchestrator's conversation ends with the state block and clears no news");

	// ---- Start fresh is refused while the orchestrator answers, has a message queued, or waits on the person

	const refused = (message: string) => assert.rejects(c.call("projects.startFresh", { id: projectId }), { message });
	await c.call("submit", { id: oc, text: "/ask Which endpoint?" });
	await c.until("its question", () => c.events.inbox?.items?.some((item: Event) => item.conversationId === oc));
	await refused("Answer what the orchestrator is waiting for first.");
	await c.call("abort", { id: oc });
	await c.until("idle", () => c.state(oc)?.busy === false && !c.events.inbox?.items?.some((item: Event) => item.conversationId === oc));
	await c.call("submit", { id: oc, text: "/slow Take your time." });
	await c.until("answering", () => c.state(oc)?.busy === true);
	await refused("The orchestrator is answering. Let it finish, or stop it, first.");
	await c.call("submit", { id: oc, text: "Queued for later.", mode: "followUp" });
	await refused("Send or take back your queued message first.");
	await c.call("abort", { id: oc });
	await c.until("idle again", () => c.state(oc)?.busy === false);
	await assert.rejects(c.call("projects.startFresh", { id: "p-missing" }), { message: "Unknown project: p-missing" });
	step("Start fresh is refused while the orchestrator answers, has a message queued, or waits on an answer");

	// ---- What is pending when Start fresh comes

	const g = gate();
	const [gated] = await c.tools(oc, `/tools ${JSON.stringify([handOff(`/timeout 600 ${g.wait}; echo gated`, "Gated")])}`);
	const gatedChat = gated!.details.conversationId as number;
	await c.until("its watch", () => c.events.wakes?.items?.some((item: Event) => item.conversationId === oc && item.ref === String(gatedChat)));
	await c.until("its last line in Activity", () => c.events.activity?.runs?.find((run: Event) => run.conversationId === gatedChat)?.lastLine === "Running that command.");
	const asked = await c.tools(oc, `/tool needs_you ${JSON.stringify({ action: "ask", question: "Ship it on Friday?", choices: ["Yes", "No"] })}`);
	const need = /Put to the person as (n\d+)\./.exec(asked[0]!.text)![1]!;
	await c.answer(part, "Before the fresh start.");
	await c.call("work.create", { projectId, title: "Write the release notes" });
	const words = c.project(projectId)!.lastWords;
	assert.equal(typeof words?.text, "string");
	assert.equal(typeof words?.at, "number");

	const orchestratorId = c.project(projectId)!.orchestratorId as string;
	const confirmed = { id: projectId, conversation: oc, orchestratorId };
	const { conversation: nc } = await c.call("projects.startFresh", confirmed);
	assert.notEqual(nc, oc);
	await c.until("the fresh conversation in the project", () => c.project(projectId)?.conversation === nc);
	assert.deepEqual(c.project(projectId)!.earlier, [oc]);
	await c.until("the library says so", () => c.row(oc)?.orchestrator === "earlier" && c.row(nc)?.orchestrator === "current");
	assert.equal(c.row(nc)!.freshFrom, oc);
	await c.until("the old state says so", () => c.state(oc)?.project?.orchestrator === "earlier");
	assert.ok(c.events.wakes.items.some((item: Event) => item.conversationId === nc && item.ref === String(gatedChat)), "the sub-chat's watch moved");
	assert.ok(!c.events.wakes.items.some((item: Event) => item.conversationId === oc), "nothing left to wake the old one");
	await assert.rejects(c.call("submit", { id: oc, text: "Still there?" }), { message: "This is an earlier conversation with the orchestrator. Write in the current one." });
	await assert.rejects(c.call("continue", { id: oc }), { message: "This is an earlier conversation with the orchestrator. Write in the current one." });
	assert.ok(c.items(oc).length > 0, "the old conversation stays readable");
	assert.equal(c.row(oc)!.archivedAt, undefined);

	await c.open(nc);
	assert.deepEqual(c.state(nc)!.project, { id: projectId, orchestrator: "current" });
	const fresh = await c.context(nc);
	const freshBlock = c.markers(nc, STATE)[0]!.details.wake.text as string;
	assert.deepEqual(fresh, [...freshBlock.split("\n"), "/context"], "nothing of the old conversation: the state block and the message");
	assert.match(freshBlock, new RegExp(`Working now: sub-chat ${gatedChat} “Gated” \\(Worker, since \\d\\d:\\d\\d\\)\\.`));
	assert.match(freshBlock, new RegExp(`Under Needs you: ${need} decision “Ship it on Friday\\?”\\.`));
	assert.match(freshBlock, /\nWork: 1 open, 0 in progress, 0 waiting, 0 blocked\.\n/);
	assert.match(freshBlock, new RegExp(`\\nReports not read: (sub-chat \\d+ “Part \\d+” \\(Worker\\) answered at \\d\\d:\\d\\d; ){9}sub-chat \\d+ “Part \\d+” \\(Worker\\) answered at \\d\\d:\\d\\d\\.\\n`), "told of, not read");
	assert.match(freshBlock, new RegExp(`\\nThe person wrote to Worker in sub-chat ${part}: “Before the fresh start\\.”$`), "a message not yet given is in it");
	const freshSections = await c.answer(nc, "/system project project_rules memory");
	assert.ok(freshSections.includes(rule) && freshSections.includes(note) && freshSections.includes("You are the orchestrator of the pi² project"));
	assert.equal(c.markers(nc, CAUGHT_UP).length, 0, "the state block stood for the news");
	step("Start fresh with the current pair: a new conversation begins with the state block, and the old one stays readable, taking no messages");

	const conversationChanged = "This project has a newer conversation with its orchestrator. Start afresh from that one.";
	const orchestratorChanged = "This project's orchestrator has changed. Look at the project again before starting afresh.";
	await assert.rejects(c.call("projects.startFresh", confirmed), { message: conversationChanged });
	assert.equal(c.project(projectId)!.conversation, nc);
	assert.deepEqual(c.project(projectId)!.earlier, [oc]);
	step("Start fresh with a stale conversation is refused, without starting another");

	// ---- The earlier conversation's sub-chats, and an answer to what it asked

	const listing = await c.tools(nc, '/tool sub_chats {"action":"list"}');
	assert.match(listing[0]!.text, new RegExp(`- ${gatedChat} \\(from your earlier conversation ${oc}\\): Worker, “Gated”`));
	assert.match(listing[0]!.text, new RegExp(`- ${part} \\(from your earlier conversation ${oc}\\): Worker, “Part 1”.*Its last report has not been read yet\\.`));
	g.open();
	await c.until("the gated run ended", () => (c.events.reports?.projects?.[projectId] ?? []).some((report: Event) => report.conversationId === gatedChat && report.ended !== null));
	const later = await c.context(nc);
	assert.ok(later.some((line) => new RegExp(`^- Sub-chat ${gatedChat} “Gated” \\(Worker\\) answered at`).test(line)), later.join("\n"));
	const continued = await c.tools(nc, `/continue ${part}: /bash echo again`);
	assert.equal(continued[0]!.isError, false, continued[0]!.text);
	assert.doesNotMatch(continued[0]!.text, /There is no sub-chat/);
	await c.call("needs.answer", { id: need, answer: { kind: "decision", choice: "c1" } });
	await c.until("the answer wakes the fresh conversation", () => c.markers(nc, "pi² woke the agent").length === 1 && c.state(nc)?.busy === false);
	assert.equal(c.markers(oc, "pi² woke the agent").length, 0);
	step("sub_chats lists the earlier conversation's sub-chats and delegate continues one; their reports, and an answer to what it asked, come to the fresh one");

	// ---- Another agent as the orchestrator

	const planner = (await c.call("projects.addAgent", { projectId, agent: { name: "Planner", access: "ask" } })).id as string;
	await assert.rejects(c.call("projects.setOrchestrator", { id: projectId, agentId: lead }), { message: "Lead is not an agent of this project" });
	await assert.rejects(c.call("projects.setOrchestrator", { id: projectId, agentId: orchestratorId }), /is the project's orchestrator already/);
	const { conversation: pc } = await c.call("projects.setOrchestrator", { id: projectId, agentId: planner });
	await c.until("Planner orchestrates", () => c.project(projectId)?.orchestratorId === planner && c.project(projectId)?.conversation === pc);
	assert.deepEqual(c.project(projectId)!.earlier, [oc, nc]);
	await c.until("the roles", () => c.events.agents.agents.find((agent: Event) => agent.id === planner)?.role === "orchestrator");
	assert.equal(c.events.agents.agents.find((agent: Event) => agent.id === orchestratorId).role, undefined);
	await c.until("its row", () => c.row(pc)?.agentId === planner && c.row(pc)?.freshFrom === nc);
	await c.open(pc);
	const planned = await c.context(pc);
	assert.equal(planned.at(-1), "/context");
	assert.ok(planned[0]!.startsWith("[pi² — the project as it stands"));
	step("setOrchestrator: another agent of the project orchestrates, with a fresh conversation, the roles changed in the same commit");

	await assert.rejects(c.call("projects.startFresh", { ...confirmed, conversation: pc }), { message: orchestratorChanged });
	await assert.rejects(c.call("projects.startFresh", confirmed), { message: orchestratorChanged });
	assert.equal(c.project(projectId)!.conversation, pc);
	assert.deepEqual(c.project(projectId)!.earlier, [oc, nc]);
	step("Start fresh with a stale orchestrator is refused, even with the current conversation");

	const malformed = [
		{ conversation: pc }, { orchestratorId: planner }, { conversation: null, orchestratorId: planner },
		{ conversation: String(pc), orchestratorId: planner }, { conversation: 1.5, orchestratorId: planner },
		{ conversation: 0, orchestratorId: planner }, { conversation: Number.MAX_SAFE_INTEGER + 1, orchestratorId: planner },
		{ conversation: pc, orchestratorId: 1 }, { conversation: pc, orchestratorId: "" },
	];
	for (const pair of malformed) {
		await assert.rejects(c.call("projects.startFresh", { id: projectId, ...pair }), {
			message: "Start Fresh needs both a conversation id and an orchestrator id, or neither.",
		});
	}
	assert.equal(c.project(projectId)!.conversation, pc);
	assert.deepEqual(c.project(projectId)!.earlier, [oc, nc]);
	step(`Start fresh refuses ${malformed.length} malformed pairs, changing nothing`);

	const { conversation: legacy } = await c.call("projects.startFresh", { id: projectId });
	await c.until("Start fresh without a pair", () => c.project(projectId)?.conversation === legacy);
	assert.notEqual(legacy, pc);
	assert.deepEqual(c.project(projectId)!.earlier, [oc, nc, pc]);
	step("Start fresh without a pair keeps the old behaviour");

	const samePair = { id: projectId, conversation: legacy, orchestratorId: planner };
	const simultaneous = () => c.call("projects.startFresh", samePair);
	const attempts = await Promise.allSettled([simultaneous(), simultaneous()]);
	const accepted = attempts.filter((attempt) => attempt.status === "fulfilled");
	const rejected = attempts.filter((attempt) => attempt.status === "rejected");
	assert.equal(accepted.length, 1);
	assert.deepEqual(rejected.map((attempt) => attempt.reason.message), [conversationChanged]);
	await c.until("only one simultaneous Start fresh succeeded", () => c.project(projectId)?.conversation === accepted[0]!.value.conversation);
	assert.deepEqual(c.project(projectId)!.earlier, [oc, nc, pc, legacy]);
	step("of two confirmations for the same pair, only one starts a conversation");

	await unchanged("after all of it");
	step("a conversation in no project is told the same, byte for byte, after all of it");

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
