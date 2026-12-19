// The built-in work list, driven through a real engine with a throwaway home and the scripted demo model.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { type ConversationId, createRegistry, Harness, LiveDoc, MemoryStorage, SessionFailed } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { DEFAULT_ORCHESTRATOR, PERMISSION_CHANGED, type Project, PROJECT_ARCHIVED, Projects, type Who } from "../src/projects.ts";
import { isStorageFailure, markStorageCommits } from "../src/storagecommit.ts";
import { TEAM_SWITCHES, Teams, type Team } from "../src/teams.ts";
import { TeamWork } from "../src/teamwork.ts";
import { needsIn } from "../src/needs.ts";
import { makeScratch } from "../src/scratch.ts";
import { Agents, Library } from "../src/state.ts";
import { checkWorkTransition, githubListRechecked, recordWork, Work, type WorkAction, type WorkItem } from "../src/work.ts";
import { EngineClient, leaveOut, standInApp, stop, testKeychain, until } from "./patience.ts";

const home = mkdtempSync(join(tmpdir(), "pi2-work-"));
const service = testKeychain(`dev.pi2.credentials.test-work-${process.pid}`);
// A stand-in gh (gh-stand-in.mjs) that knows no repository: the project with one attached is never read from GitHub.
const ghFolder = mkdtempSync(join(tmpdir(), "pi2-work-gh-"));
const ghState = join(ghFolder, "state.json");
writeFileSync(ghState, JSON.stringify({ repos: {} }));
// Each says its process id first, which `exec` keeps, so that the test can wait for the last of them to end (#707, #746).
writeFileSync(join(ghFolder, "gh"), `#!/bin/sh\necho $$ >> '${ghState}.started'\nGH_STAND_IN_STATE='${ghState}' exec '${process.execPath}' '${join(import.meta.dirname, "gh-stand-in.mjs")}' "$@"\n`, { mode: 0o755 });
// A folder of its own for the git repositories assignments are given worktrees of (#596).
const repos = realpathSync(mkdtempSync(join(tmpdir(), "pi2-work-repos-")));
const env = { ...process.env, PI2_HOME: home, PI2_KEYCHAIN_SERVICE: service, PI2_LOGIN_SHELL: "off", PI2_DEMO_TOKENS_PER_SECOND: "100000", PI2_APP_BUNDLE: standInApp(), PI2_GH: join(ghFolder, "gh") };
const start = () => spawn(process.execPath, [join(import.meta.dirname, "../src/main.ts")], { env, stdio: ["ignore", "ignore", "inherit"] });
let engine = start();
process.on("exit", () => {
	if (engine.exitCode === null && engine.signalCode === null) engine.kill("SIGKILL");
	rmSync(home, { recursive: true, force: true });
	rmSync(ghFolder, { recursive: true, force: true });
	rmSync(repos, { recursive: true, force: true });
	try {
		while (true) execFileSync("/usr/bin/security", ["delete-generic-password", "-s", service], { stdio: "ignore" });
	} catch { /* None left. */ }
});

class Client extends EngineClient {
	order: string[] = [];
	override receive(message: any): void {
		if (typeof message.event === "string") this.order.push(message.event);
		super.receive(message);
	}
	async tool(id: number, action: string, args: Record<string, unknown> = {}) {
		const results = () => this.conversations.get(id)?.items.filter((item: any) => item.kind === "tool" && item.name === "work") ?? [];
		const before = results().length;
		await this.call("submit", { id, text: `/tool work ${JSON.stringify({ action, ...args })}` });
		return this.until(`work ${action} in ${id}`, () => !this.conversations.get(id)?.state.busy && results().length > before && results().at(-1));
	}
	async fullPrompt(id: number): Promise<string> {
		const answers = () => this.conversations.get(id)?.items.filter((item: any) => item.kind === "assistant") ?? [];
		const before = answers().length;
		await this.call("submit", { id, text: "/system full" });
		const answer = await this.until(`tools in ${id}`, () => !this.conversations.get(id)?.state.busy && answers().length > before && answers().at(-1).text);
		return answer;
	}
	async offered(id: number) {
		return JSON.parse((await this.fullPrompt(id)).slice(5)).tools.some((tool: { name: string }) => tool.name === "work");
	}
}

let client: Client | undefined;
let peer: Client | undefined;
const offline = async (edit: (harness: Harness) => Promise<void>) => {
	client?.close();
	peer?.close();
	await stop(engine);
	const storage = await openNodeSqliteStorage(join(home, "session.sqlite"));
	const harness = await Harness.open(storage, { registry: createRegistry(), models: createModels() }, context);
	try {
		await edit(harness);
	} finally {
		await harness.close(context);
	}
	engine = start();
	client = await Client.connect(engine, home);
};
const step = (text: string) => console.log(`ok  ${text}`);
/** What an action answered (#636): a line saying what was done, never the item whole. */
const answered = (tool: { isError: boolean; text: string }) => {
	assert.equal(tool.isError, false, tool.text);
	assert.ok(!tool.text.includes("{"), `no JSON: ${tool.text}`);
	return tool.text as string;
};
/** The number of the item a `file` answer names. */
const filedId = (tool: { isError: boolean; text: string }) => Number(/^Filed #(\d+) /.exec(answered(tool))![1]);
const refusal = (tool: { isError: boolean; text: string }, why: RegExp) => {
	assert.equal(tool.isError, true, tool.text);
	assert.match(tool.text, why);
};

{
	// The shared transition check (P4b2 of #1377): on a checked list the owner's committed check supplies the caller's
	// lead role, true or false, in place of the project's top; left out, the flat rule holds. A pure check: nothing runs.
	const project = { id: "p-role", orchestratorId: "orch", conversation: 5 } as unknown as Project;
	const agent = (agentId: string, conversationId: number): Who => ({ kind: "agent", agentId, conversationId });
	const top = agent("orch", 5), lead = agent("lead", 9), holder = agent("worker", 12), person: Who = { kind: "person" };
	const item = (state: WorkItem["state"], takenBy: WorkItem["takenBy"]): WorkItem => ({ id: 3, title: "Role", text: "", state, tier: null, takenBy, notes: [],
		result: null, filedBy: person, createdAt: 1, updatedAt: 1, closedAt: null });
	const held = item("in_progress", { agentId: "worker", conversationId: 12 }), outside = item("in_progress", null);
	const paused = { ...held, state: "waiting" as const };
	const outcome = (on: WorkItem, action: WorkAction, by: Who, role?: boolean) => {
		const before = JSON.stringify(on);
		try {
			checkWorkTransition(project, on, action, by, (id) => id, role);
			return "ok";
		} catch (error) {
			return (error as Error).message;
		} finally {
			assert.equal(JSON.stringify(on), before, "the check changes nothing");
		}
	};
	const holderOnly = "Only the holder can release #3. Tell the orchestrator in your report.";
	// The flat rule, left as it was: the project's orchestrator releases and resumes; any other agent only what it holds.
	assert.deepEqual([outcome(held, "release", top), outcome(held, "release", lead), outcome(held, "release", holder), outcome(held, "release", person)],
		["ok", holderOnly, "ok", "ok"]);
	// The owner's lead, given true, acts as the orchestrator does; the project's orchestrator, given false, does not.
	assert.deepEqual([outcome(held, "release", lead, true), outcome(paused, "resume", lead, true), outcome(held, "release", top, false), outcome(paused, "resume", top, false), outcome(held, "release", holder, false)],
		["ok", "ok", holderOnly, "Only the holder can resume #3. Tell the orchestrator in your report.", "ok"]);
	assert.equal(outcome(paused, "resume", top), "ok");
	// A role loosens no holder-only row and no take of what is held, and changes nothing for the person.
	assert.deepEqual(["wait", "block", "finish"].map((action) => outcome(held, action as WorkAction, lead, true)),
		["wait", "block", "finish"].map((action) => `Only the holder can ${action} #3. Tell the orchestrator in your report.`));
	assert.match(outcome(held, "take", lead, true), /^#3 is taken by worker/);
	assert.deepEqual([outcome(held, "release", person, false), outcome(held, "release", person, true), outcome(held, "wait", holder, false)], ["ok", "ok", "ok"]);
	// Taken outside the tool: the given role decides who may hand it over, and what the refusal tells the caller to do.
	assert.deepEqual([outcome(outside, "release", lead, true), outcome(outside, "release", top, undefined)], ["ok", "ok"]);
	assert.match(outcome(outside, "release", top, false), /Keep it with what took it, or ask the orchestrator to release it/);
	assert.match(outcome(outside, "take", lead, true), /Release it first/);
	assert.match(outcome(outside, "take", top, false), /Keep it with what took it/);
	// Only a literal true is a lead: no other value is read as one.
	assert.equal(outcome(held, "release", lead, "yes" as unknown as boolean), holderOnly);
	step("the shared transition check takes the owner's lead role, true or false, and keeps the flat rule without one");
}

{
	// The person's read of a team's GitHub list (#1254): the site is checked again after GitHub answered or failed. Stand-ins
	// for both, and a real Harness on a marked MemoryStorage for a store that fails under the read: no GitHub, no engine.
	// `device`: the reader is a paired device's session; any other connection, the Mac's app among them, is answered with a
	// refusal's own message, so it is told a changed permission for every failed check, the store's included, as before.
	const items = [{ id: 45, title: "Listed" }];
	const github = new Error("gh: HTTP 502 for https://api.github.com/repos/acme/private at /Users/someone/acme");
	const diagnostic = "disk I/O error at /Users/someone/Library/Application Support/pi2/session.sqlite";
	const readers = [[true, "a device"], [false, "another connection"]] as const;
	const outcome = async (read: () => Promise<unknown>, recheck: () => Promise<unknown>, device: boolean) => {
		let checked = 0;
		try {
			return { value: await githubListRechecked(read, async () => { checked++; return recheck(); }, device) };
		} catch (error) {
			return { error };
		} finally {
			assert.equal(checked, 1, "checked again once, after the read, whatever came of it");
		}
	};
	const answers = async () => items, fails = async () => { throw github; }, stands = async () => undefined;
	const lost = (why: unknown) => async () => { throw why; };
	const withheld = (result: { value?: unknown; error?: unknown }, what: string) => {
		assert.equal(result.value, undefined, `${what}: no items`);
		assert.ok(result.error instanceof Error && result.error.message === PERMISSION_CHANGED, `${what}: ${String(result.error)}`);
		assert.notEqual(result.error, github, `${what}: not GitHub's error`);
		assert.equal(result.error.cause, undefined, `${what}: nothing underneath`);
	};
	// Standing: the items, or GitHub's own error, as before, for either reader.
	for (const [device, who] of readers) {
		assert.deepEqual(await outcome(answers, stands, device), { value: items }, who);
		assert.deepEqual(await outcome(fails, stands, device), { error: github }, who);
	}
	// Lost access, a changed binding, a list no longer seen, and any other failure of the check: fail closed as before.
	const refusals = [new Error(PERMISSION_CHANGED), new Error("This iPhone is no longer paired with this Mac."), new Error("Unknown list: gh:acme/shop"),
		new TypeError("Cannot read properties of undefined"), "not an Error", undefined, new Error(diagnostic),
		// Not traversed: a store's failure only as the cause of another error is that error's, not the store's.
		new Error("wrapped", { cause: new SessionFailed(new Error(diagnostic)) })];
	for (const [device, who] of readers) {
		for (const [index, why] of refusals.entries()) {
			withheld(await outcome(answers, lost(why), device), `${who}: refusal ${index} after items`);
			withheld(await outcome(fails, lost(why), device), `${who}: refusal ${index} after GitHub failed`);
		}
	}
	// The store failing under the check: told a device as the store's, the same error the check met, which
	// deviceRequestRefusal tells a phone in the 4.2 Reading row's words, STORAGE_READ_FAILED, for work.list as for every
	// reading (engine/test/devices.ts, storageReadWords), never that access changed; no items, no GitHub error. Any other
	// connection is told a changed permission, with nothing underneath, as before: never the store's own words.
	const harnesses: Harness[] = [];
	const openStore = async () => {
		const memory = new MemoryStorage(), fail = { writes: false, reads: false };
		const write = memory.commit.bind(memory), find = memory.findDocument.bind(memory);
		memory.commit = async (...args) => { if (fail.writes) throw new Error(diagnostic); return write(...args); };
		memory.findDocument = async (...args) => { if (fail.reads) throw new Error(diagnostic); return find(...args); };
		const harness = await Harness.open(markStorageCommits(memory, () => {}), { registry: createRegistry(), models: createModels() }, context);
		harnesses.push(harness);
		// Each check reads a document, as the site's does; a failed read is of one the Session has not read before.
		const check = (firstRead = false) => harness.commit(async (tx) => { await (firstRead ? tx.doc(Projects) : tx.doc(Work)); }, context);
		return { harness, fail, check };
	};
	const storeFailed = (result: { value?: unknown; error?: unknown }, met: unknown, what: string) => {
		assert.equal(result.value, undefined, `${what}: no items`);
		assert.equal(result.error, met, `${what}: the error the check met, as it was`);
		assert.ok(isStorageFailure(result.error), what);
		assert.notEqual(result.error, github, `${what}: not GitHub's error`);
	};
	try {
		let met: unknown;
		const meeting = (check: () => Promise<unknown>) => () => check().catch((error: unknown) => { met = error; throw error; });
		// A read of the store that fails in the check, after items and after GitHub failed; a store each, since a failed read
		// fails the Session, and the next check would meet that instead.
		for (const [device, who] of readers) {
			for (const [read, what] of [[answers, "after items"], [fails, "after GitHub failed"]] as const) {
				const store = await openStore();
				assert.deepEqual(await outcome(answers, () => store.check(), device), { value: items }, `${who}: a working store ${what}`);
				store.fail.reads = true;
				met = undefined;
				const result = await outcome(read, meeting(() => store.check(true)), device);
				assert.ok(isStorageFailure(met), `${who} ${what}: ${String(met)}`);
				if (device) storeFailed(result, met, `${who}: a failed read in the check ${what}`);
				else withheld(result, `${who}: a failed read in the check ${what}`);
			}
		}
		// A Session failed since by a commit of anything else: the check meets pi-durable's SessionFailed.
		const store = await openStore();
		store.fail.writes = true;
		await assert.rejects(store.harness.commit(async (tx) => { (await tx.doc(Work)).projects["p-store"] = { items: {}, next: 1 }; }, context), (error) => isStorageFailure(error));
		for (const [device, who] of readers) {
			for (const [read, what] of [[answers, "after items"], [fails, "after GitHub failed"]] as const) {
				met = undefined;
				const result = await outcome(read, meeting(() => store.check()), device);
				assert.ok(met instanceof SessionFailed, `${who} ${what}: ${String(met)}`);
				if (device) storeFailed(result, met, `${who}: a failed Session ${what}`);
				else withheld(result, `${who}: a failed Session ${what}`);
			}
		}
	} finally {
		for (const harness of harnesses) await harness.close(context).catch(() => {});
	}
	step("a team's GitHub list read for the person: withheld as a changed permission when the check fails, and as the store's failure when the store failed under a device's read alone");
}

try {
	client = await Client.connect(engine, home);
	assert.deepEqual(await client.until("greetings", () => client!.events.work), { event: "work", projects: {} });
	assert.ok(client.order.indexOf("projects") < client.order.indexOf("work"));
	// A conversation in no project: one whose project was deleted, since carrying over puts every other in one (#458;
	// `leaveOut`).
	const { id: plain } = await client.call("conversation.create", { agentId: "forge" });
	await leaveOut(client);
	const { id: projectId, conversation: parent }: { id: string; conversation: number } = await client.call("projects.create", { folder: null, name: "Local" });
	const { id: other } = await client.call("projects.create", { folder: null, name: "Other" });
	const { id: github } = await client.call("projects.create", { folder: null, name: "GitHub" });
	await offline(async (harness) => {
		assert.equal(await harness.snapshot(Work, context), undefined, "no work document before the first file");
		// Keep stable worker IDs in this test. #468 will attach a repo; seed it only in this test's own database.
		await harness.commit(async (tx) => {
			const { memory: _, ...settings } = DEFAULT_ORCHESTRATOR;
			(await tx.doc(Agents)).agents.worker = { ...settings, id: "worker", name: "Worker", projectId, cwd: null, createdAt: 1, access: "full", instructions: "", model: { provider: "demo", modelId: "demo-1" } };
			(await tx.doc(Projects)).projects[github]!.repository = { owner: "example", name: "unread" };
		}, context);
	});
	const socket = client;
	const call = (name: string, params: Record<string, unknown> = {}) => socket.call(`work.${name}`, { projectId, ...params });
	const create = async (title: string, args: Record<string, unknown> = {}): Promise<number> => (await call("create", { title, ...args })).id;
	const act = async (id: number, action: string, args: Record<string, unknown> = {}) => call("act", { id, action, ...args });
	const list = async (args?: Record<string, unknown>): Promise<WorkItem[]> => (await call("list", args)).items;
	const show = async (id: number) => (await list()).find((item) => item.id === id)!;
	const { id: worker } = await socket.call("conversation.create", { agentId: "worker" });
	await Promise.all([parent, worker, plain].map((id) => socket.call("conversation.open", { id })));
	assert.equal(await socket.offered(parent), true);
	assert.equal(await socket.offered(worker), true);
	assert.equal(await socket.offered(plain), false);
	// The child's first turn must follow its parent, rather than gaining work from the target profile.
	// #457 also filters project workers out of ordinary delegation.
	await socket.call("agents.save", { agent: { id: "forge", name: "Forge", delegates: ["worker"] } });
	await socket.call("submit", { id: plain, text: "/delegate Worker: /system full" });
	const handoff = await socket.until("out-of-project delegation", () => !socket.conversations.get(plain)?.state.busy && socket.conversations.get(plain)?.items.find((item: any) => item.kind === "tool" && item.name === "delegate"));
	if (!handoff.isError) {
		await socket.call("conversation.open", { id: handoff.details.conversationId });
		const initial = await socket.until("first answer in the child", () => socket.conversations.get(handoff.details.conversationId)?.items.find((item: any) => item.kind === "assistant")?.text);
		assert.equal(JSON.parse(initial.slice(5)).tools.some((tool: { name: string }) => tool.name === "work"), false);
	}
	assert.deepEqual(await call("list"), { items: [], readAt: null });
	// The project with a repository attached is GitHub's (#468): never the list kept by pi² instead.
	await assert.rejects(call("list", { projectId: github }), /GitHub refused it: .*Could not resolve to a Repository/);
	await assert.rejects(call("create", { projectId: github, title: "No fallback" }), /Could not resolve to a Repository/);
	await assert.rejects(call("list", { projectId: "__proto__" }), /Unknown project/);
	await assert.rejects(create(" "), /1 to 200/);
	await assert.rejects(create("a".repeat(201)), /1 to 200/);
	await assert.rejects(create("Too much", { text: "a".repeat(20_001) }), /20,000/);
	await assert.rejects(call("list", { states: ["all"] }), /states must/);
	refusal(await socket.tool(parent, "pull_request"), /kept by pi², which has no pull requests/);
	refusal(await socket.tool(parent, "update_pull_request", { id: 1, text: "New text" }), /kept by pi², which has no pull requests/);
	step("greeting order, project-only tools, validation, and no GitHub fallback");

	const id = await create("  Race  ", { text: "Work description", tier: 4 });
	assert.equal(id, 1);
	assert.equal((await call("create", { projectId: other, title: "Independent" })).id, 1);
	const first = await show(id);
	assert.deepEqual(first, { id, title: "Race", text: "Work description", state: "open", tier: 4, takenBy: null, notes: [], result: null, filedBy: { kind: "person" }, createdAt: first.createdAt, updatedAt: first.createdAt, closedAt: null });
	peer = await Client.connect(engine, home);
	await peer.until("saved work in the greeting", () => peer?.events.work?.projects[projectId]?.length === 1);
	const [a, b] = await Promise.all([socket.tool(parent, "take", { id }), socket.tool(worker, "take", { id })]);
	assert.notEqual(a.isError, b.isError, "exactly one gets the item");
	assert.equal(answered(a.isError ? b : a), `Took #${id} “Race”: in progress, held by you.`);
	const holder = (await show(id)).takenBy!;
	const winner = a.isError ? worker : parent;
	const loser = a.isError ? parent : worker;
	assert.equal(holder.conversationId, winner);
	assert.equal((a.isError ? a : b).text, `#${id} is taken by ${winner === parent ? "Orchestrator" : "Worker"}, in sub-chat ${winner}`);
	await peer.until("the other app sees the winner", () => peer?.events.work?.projects[projectId]?.[0]?.takenBy?.conversationId === winner);
	refusal(await socket.tool(loser, "wait", { id }), /Only the holder/);
	assert.equal(answered(await socket.tool(winner, "wait", { id, text: "Waiting for a response" })), `Marked #${id} “Race” waiting, held by you, with your reason as a note (1 note).`);
	assert.equal((await show(id)).state, "waiting");
	// Taking what it holds is no error, and says how to go on (#604).
	const mine = await socket.tool(winner, "take", { id });
	assert.equal(mine.isError, false, mine.text);
	assert.match(mine.text, new RegExp(`^#${id} is yours already, and waiting: use resume to go on\\.\\n#${id} waiting · tier 4 · .+ · Race$`));
	assert.equal(answered(await socket.tool(winner, "block", { id, text: "Blocked on the response" })), `Marked #${id} “Race” blocked, held by you, with your reason as a note (2 notes).`);
	assert.equal((await act(id, "resume")).item.state, "in_progress");
	assert.deepEqual((await show(id)).takenBy, holder);
	assert.equal(answered(await socket.tool(loser, "note", { id, text: "I can leave a note too" })), `Noted on #${id} “Race” (3 notes).`);
	assert.equal((await show(id)).notes.length, 3);
	await assert.rejects(act(id, "finish", { text: "not the person" }), /person cannot use finish/);
	assert.equal(answered(await socket.tool(winner, "finish", { id, text: "Checked the result" })), `Finished #${id} “Race”: done, with your summary.`);
	const done = await show(id);
	assert.deepEqual([done.state, done.takenBy, done.result], ["done", null, "Checked the result"]);
	assert.equal(typeof done.closedAt, "number");
	refusal(await socket.tool(loser, "take", { id }), /#1 is done\. Reopen it first\./);
	// `list` and `show` answer in plain lines, never the item whole (#595).
	const empty = await socket.tool(worker, "list");
	assert.equal(empty.isError, false, empty.text);
	assert.equal(empty.text, "0 items.");
	const closed = await socket.tool(worker, "list", { states: ["done"] });
	assert.match(closed.text, new RegExp(`^#${id} done · tier 4 · nobody · changed .+ · Race$`, "m"));
	assert.match(closed.text, /^1 item: 1 done\.$/m);
	const shown = await socket.tool(worker, "show", { id });
	assert.match(shown.text, new RegExp(`^#${id} done .* · Race$`, "m"));
	assert.match(shown.text, /Work description/, "the item's own text");
	assert.match(shown.text, /Done: Checked the result/);
	const reopened = (await act(id, "reopen")).item;
	assert.deepEqual([reopened.state, reopened.result, reopened.closedAt], ["open", null, null]);
	assert.equal(answered(await socket.tool(worker, "take", { id })), `Took #${id} “Race”: in progress, held by you.`);
	assert.equal(answered(await socket.tool(parent, "release", { id })), `Released #${id} “Race”: open, held by nobody.`);
	assert.equal((await show(id)).takenBy, null);
	assert.equal((await act(id, "edit", { title: "Edited", text: "New description" })).item.text, "New description");
	assert.equal((await act(id, "classify", { tier: 2 })).item.tier, 2);
	assert.equal((await act(id, "note", { text: "Person's note" })).item.notes.at(-1).by.kind, "person");
	assert.equal((await act(id, "close", { as: "dropped" })).item.state, "dropped");
	// The orchestrator's own actions answer in a line too (#636).
	refusal(await socket.tool(worker, "classify", { id, tier: 3 }), /Only the orchestrator can classify work/);
	for (const tier of [0, 5, 2.5, "3", true]) {
		await assert.rejects(act(id, "classify", { tier }), /tier must be 1, 2, 3, 4, or null/);
	}
	refusal(await socket.tool(parent, "classify", { id, tier: 5 }), /tier must be 1, 2, 3, or 4/);
	assert.equal((await act(id, "classify", { tier: null })).item.tier, null);
	assert.equal(answered(await socket.tool(parent, "reopen", { id })), `Reopened #${id} “Edited”: open, held by nobody.`);
	assert.equal(answered(await socket.tool(parent, "classify", { id, tier: 4 })), `Classified #${id} “Edited”: tier 4.`);
	assert.equal(answered(await socket.tool(parent, "edit", { id, text: "Edited again" })), `Edited #${id} “Edited”: its text.`);
	assert.equal(answered(await socket.tool(parent, "edit", { id, title: "Race" })), `Edited #${id} “Race”: its title.`);
	assert.equal(answered(await socket.tool(parent, "close", { id, as: "dropped" })), `Closed #${id} “Race” as dropped.`);
	assert.deepEqual([(await show(id)).state, (await show(id)).tier, (await show(id)).text], ["dropped", 4, "Edited again"]);
	step("concurrent tools claim once, report the holder, and persist state, notes, tier and result");

	// Only the orchestrator classifies: a worker's item is filed without a tier, and told so in a line (#604).
	const unclassed = await socket.tool(worker, "file", { title: "With a tier", tier: 4 });
	assert.equal(unclassed.isError, false, unclassed.text);
	const unclassedId = filedId(unclassed);
	assert.equal(unclassed.text, `Filed #${unclassedId} “With a tier”, no tier.\nFiled without a tier: only the orchestrator sets tiers.`);
	assert.equal((await show(unclassedId)).tier, null);
	const classed = await socket.tool(parent, "file", { title: "Tier set by the orchestrator", tier: 2 });
	assert.equal(classed.text, `Filed #${filedId(classed)} “Tier set by the orchestrator”, tier 2.`, "the orchestrator's tier is kept");
	assert.equal((await show(filedId(classed))).tier, 2);
	for (const item of [unclassedId, filedId(classed)]) await act(item, "close", { as: "dropped" });

	// A long text from a file (#662): from the scratch folder, as `$PI2_SCRATCH/…` and as its real path; refused with a
	// text as well, from outside the conversation's two folders, and when missing; a path given as the text refused.
	const scratch = makeScratch(home, worker);
	writeFileSync(join(scratch, "body.md"), "A body\nwritten to a file.");
	const fromFile = await socket.tool(worker, "file", { title: "From a file", text_file: "$PI2_SCRATCH/body.md" });
	const fromFileId = filedId(fromFile);
	assert.equal((await show(fromFileId)).text, "A body\nwritten to a file.");
	assert.equal(answered(await socket.tool(worker, "note", { id: fromFileId, text_file: realpathSync(join(scratch, "body.md")) })), `Noted on #${fromFileId} “From a file” (1 note).`);
	assert.equal((await show(fromFileId)).notes[0]!.text, "A body\nwritten to a file.");
	refusal(await socket.tool(worker, "note", { id: fromFileId, text: "Both", text_file: "$PI2_SCRATCH/body.md" }), /^Give text or text_file, not both\.$/);
	refusal(await socket.tool(worker, "note", { id: fromFileId, text_file: join(ghFolder, "state.json") }), /^text_file: ".*state\.json" is outside this conversation's folder \(.*\)\. text_file reads a file inside it, or in its scratch folder under \$PI2_SCRATCH\.$/);
	refusal(await socket.tool(worker, "note", { id: fromFileId, text_file: "$PI2_SCRATCH/missing.md" }), /^text_file: Not found: /);
	for (const path of ["$PI2_SCRATCH/body.md", " @notes/body.md ", join(scratch, "body.md")]) {
		refusal(await socket.tool(worker, "note", { id: fromFileId, text: path }), /^text is only the path of a file: give the path as text_file, which reads the file, or put the words themselves in text\.$/);
	}
	assert.equal(answered(await socket.tool(worker, "note", { id: fromFileId, text: "@Worker: done." })), `Noted on #${fromFileId} “From a file” (2 notes).`, "a text that is no path is noted");
	assert.equal((await show(fromFileId)).notes.length, 2, "no path noted");
	await act(fromFileId, "close", { as: "dropped" });
	step("a text from a file in the scratch folder, and refused: both given, a file outside the two folders, a missing one, and a path as the text");

	const projectSettings = (withoutAsking: Record<string, boolean>) => socket.call("projects.set", { id: projectId, settings: { withoutAsking } });
	await socket.call("conversation.configure", { id: worker, access: "none" });
	assert.match((await socket.tool(worker, "show", { id })).text, new RegExp(`^#${id} `), "an agent with no access may still read it");
	refusal(await socket.tool(worker, "note", { id, text: "No tools" }), /access does not let it change/);
	await socket.call("conversation.configure", { id: worker, access: "read" });
	assert.equal((await socket.tool(worker, "list")).text, "0 items.");
	refusal(await socket.tool(worker, "file", { title: "Read only" }), /access does not let it change/);
	await socket.call("conversation.configure", { id: worker, access: "ask" });
	const open = await create("Assign this", { text: "Read the assignment's body" });
	refusal(await socket.tool(worker, "assign", { id: open, agent: "Worker" }), /Only the orchestrator assigns work/);
	refusal(await socket.tool(worker, "reopen", { id }), /Only the orchestrator/);
	await projectSettings({ fileWork: false, closeWork: false, startAgents: false });
	const decide = async (which: string, decision: string) => {
		const approval = await socket.until(`project switch ${which}`, () => socket.events.inbox?.items?.find((item: any) => item.projectSwitch === which));
		await socket.call("inbox.decide", { id: approval.id, decision });
	};
	const pendingFile = socket.tool(worker, "file", { title: "Filed with approval" });
	await decide("fileWork", "once");
	const filed = await show(filedId(await pendingFile));
	assert.equal((filed.filedBy as { agentId: string }).agentId, "worker");
	const pendingClose = socket.tool(parent, "close", { id: filed.id, as: "done" });
	await decide("closeWork", "deny");
	refusal(await pendingClose, /person declined/);
	assert.equal((await show(filed.id)).state, "open");
	step("access levels, current orchestrator role, and project switch approvals");

	const count = () => socket.events.library?.conversations?.filter((row: any) => row.parent === parent).length ?? 0;
	const children = count();
	const before = await show(open);
	const pending = socket.tool(parent, "assign", { id: open, agent: "Worker", title: "Assigned child", task: "Extra directions" });
	await decide("startAgents", "deny");
	refusal(await pending, /person declined/);
	assert.deepEqual(await show(open), before);
	assert.equal(count(), children);
	await assert.rejects(act(open, "assign", { agentId: "forge" }), /Unknown agent: forge/);
	assert.deepEqual(await show(open), before);

	// A different tool wins while the assignment waits on the person's approval: no child or second news is created.
	const waiting = socket.tool(parent, "assign", { id: open, agent: "Worker" });
	await socket.until("assignment is asking", () => socket.events.inbox?.items?.some((item: any) => item.projectSwitch === "startAgents"));
	assert.equal(answered(await socket.tool(worker, "take", { id: open })), `Took #${open} “Assign this”: in progress, held by you.`);
	await decide("startAgents", "once");
	refusal(await waiting, /is taken by Worker/);
	assert.equal(count(), children);
	await act(open, "release");
	const assign = socket.tool(parent, "assign", { id: open, agent: "Worker", title: "Assigned child", task: "Extra directions" });
	await decide("startAgents", "once");
	const handed = await assign;
	assert.equal(handed.isError, false, handed.text);
	assert.match(handed.text, /“Assigned child”, with Worker, is working on it/);
	const child = handed.details.conversationId;
	assert.deepEqual((await show(open)).takenBy, { agentId: "worker", conversationId: child });
	await socket.call("conversation.open", { id: child });
	await socket.until("child gets assignment and answers", () => socket.conversations.get(child)?.items.some((item: any) => item.kind === "assistant" && /Read the assignment's body[\s\S]*Extra directions/.test(item.text)) && !socket.conversations.get(child)?.state.busy);
	assert.match(handed.text, /Its report waits for you unread/);
	const report = await socket.until("assignment report remains unread with waking off", () => socket.events.reports?.projects[projectId]?.find((row: any) => row.conversationId === child && row.ended?.outcome === "answered"));
	assert.equal(report.work, open);
	assert.equal(report.delivered, null);
	refusal(await socket.tool(child, "assign", { id: filed.id, agent: "Worker" }), /Only the orchestrator assigns work/);
	// The assigned sub-chat that takes its own work is told it is its already (#604).
	const ownTake = await socket.tool(child, "take", { id: open });
	assert.equal(ownTake.isError, false, ownTake.text);
	assert.match(ownTake.text, new RegExp(`^#${open} is yours already: carry on\\.`));
	assert.equal(answered(await socket.tool(child, "note", { id: open, text: "From its own sub-chat" })), `Noted on #${open} “Assign this” (1 note).`);
	const finish = socket.tool(child, "finish", { id: open, text: "Assigned work complete" });
	await decide("closeWork", "once");
	assert.equal(answered(await finish), `Finished #${open} “Assign this”: done, with your summary.`);
	assert.equal((await show(open)).result, "Assigned work complete");
	await socket.call("projects.set", { id: projectId, settings: { wakeOnReports: true } });
	const byPerson = await act(filed.id, "assign", { agentId: "worker" });
	assert.equal(byPerson.item.takenBy.conversationId, byPerson.conversation);
	await socket.until("the second assignment wakes the orchestrator with waking on", () => socket.conversations.get(parent)?.items.some((item: any) => item.kind === "marker" && item.details?.wake?.text?.includes(`Sub-chat ${byPerson.conversation} “Filed with approval” answered:`)) && !socket.conversations.get(parent)?.state.busy);
	step("assign refuses without a claim or child, races a take, and starts a durable sub-chat for agent and person");

	// ---- A list of six long items answers in a few hundred characters an item, and `show` gives one item's words (#595)
	const long = "The whole of this piece of work, said at length. ".repeat(120);
	for (let n = 0; n < 6; n++) await create(`Backlog ${n + 1}`, { text: `${long}${n}` });
	const many = await socket.tool(worker, "list");
	assert.equal(many.isError, false, many.text);
	const lines = many.text.split("\n").filter((line: string) => /· Backlog \d+$/.test(line));
	assert.equal(lines.length, 6, many.text);
	for (const line of lines) assert.ok(line.length < 300, `a few hundred characters an item: ${line.length}\n${line}`);
	assert.ok(!many.text.includes("said at length"), "none of the text");
	assert.match(many.text, /^7 items: 6 open, 1 in progress\.$/m);
	const one = lines.find((line: string) => line.endsWith("Backlog 3"))!;
	const backlogId = Number(/#(\d+)/.exec(one)![1]);
	const showed = await socket.tool(worker, "show", { id: backlogId });
	assert.match(showed.text, /said at length/, "show gives the text");
	assert.match(showed.text, /more characters of the text; the project's Work tab shows it/, "and says where the rest is");
	assert.ok(showed.text.length < 4_500, `a cut text: ${showed.text.length}`);
	// A long item's notes come newest first, and the answer says how many more there are.
	for (let n = 0; n < 14; n++) await act(backlogId, "note", { text: `Note ${n + 1}. ${"said at length ".repeat(20)}` });
	const noted = await socket.tool(worker, "show", { id: backlogId });
	assert.match(noted.text, /^Notes \(14\), newest first:$/m);
	assert.match(noted.text, /Note 14\./, "the newest note first");
	assert.ok(!noted.text.includes("Note 1\."), "not the oldest ones");
	assert.match(noted.text, /\[2 more notes; the project's Work tab shows it\]/, "and how many more there are");
	// A note added to that long item answers in one line, not with its text and every note again (#636).
	assert.equal(answered(await socket.tool(worker, "note", { id: backlogId, text: "One line more" })), `Noted on #${backlogId} “Backlog 3” (15 notes).`);
	// One note longer than a note's cut is cut itself, and says so.
	const longNote = await create("A long note", {});
	await act(longNote, "note", { text: "x".repeat(2_000) });
	assert.match((await socket.tool(worker, "show", { id: longNote })).text, /\[\+\d+ characters\]/, "a long note is cut and says so");
	step("a list of six long items stays a few hundred characters a line, and show gives one item's text and cut notes");

	// ---- An assignment in a project whose folder is a git repository gives its sub-chat a worktree (#596)
	const repo = join(repos, "widgets");
	mkdirSync(repo);
	const gitIn = (...args: string[]) =>
		execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: repo, stdio: "pipe" }).toString().trim();
	gitIn("init", "-q", "-b", "main");
	gitIn("commit", "-q", "--allow-empty", "-m", "first");
	const demo = { provider: "demo", modelId: "demo-1" };
	const { id: repoProject, conversation: repoParent }: { id: string; conversation: number } = await socket.call("projects.create", { folder: repo, name: "Repository" });
	await socket.call("projects.addAgent", { projectId: repoProject, agent: { name: "Hand", access: "full", model: demo } });
	// An agent whose own setting gives every conversation a worktree: it gets its one, never a second.
	await socket.call("projects.addAgent", { projectId: repoProject, agent: { name: "Own", access: "full", model: demo, worktree: true } });
	await socket.call("conversation.open", { id: repoParent });
	await socket.call("conversation.configure", { id: repoParent, access: "full" });
	const repoCall = (name: string, params: Record<string, unknown> = {}) => socket.call(`work.${name}`, { projectId: repoProject, ...params });
	const repoItem = async (title: string, text = "") => (await repoCall("create", { title, text })).id;
	/** The worktree an assignment's answer says its sub-chat works in, checked as the checkout git made. */
	const worktreeIn = (said: string) => {
		const found = /working in a worktree of its own at (.+), on the branch (\S+)\./.exec(said) ?? /worktree of its own at (.+), on the branch (\S+)\./.exec(said);
		assert.ok(found, said);
		return { path: found![1]!, branch: found![2]! };
	};

	// With no `worktree`: a branch named for the work, and the answer says so.
	const login = await repoItem("Tidy the login form");
	const said = await socket.tool(repoParent, "assign", { id: login, agent: "Hand" });
	assert.equal(said.isError, false, said.text);
	const made = worktreeIn(said.text);
	assert.equal(made.branch, `work-${login}-tidy-the-login-form`);
	assert.ok(existsSync(made.path), made.path);
	assert.equal(gitIn("-C", made.path, "rev-parse", "--abbrev-ref", "HEAD"), made.branch);
	assert.match(said.text, /, with Hand, is working on it/);

	// `worktree` names its branch, as `delegate`'s does.
	const second = await repoItem("Fix the logout button");
	const chosen = await socket.tool(repoParent, "assign", { id: second, agent: "Hand", worktree: "logout-fix" });
	assert.equal(chosen.isError, false, chosen.text);
	assert.equal(worktreeIn(chosen.text).branch, "logout-fix");
	assert.equal(gitIn("-C", worktreeIn(chosen.text).path, "rev-parse", "--abbrev-ref", "HEAD"), "logout-fix");

	// `worktree: false` asks for the project's folder itself.
	const third = await repoItem("Read the docs");
	const here = await socket.tool(repoParent, "assign", { id: third, agent: "Hand", worktree: false });
	assert.equal(here.isError, false, here.text);
	assert.ok(!/worktree of its own/.test(here.text), here.text);
	const thirdChild = here.details.conversationId;
	await socket.until("the third sub-chat in the project's own folder", () => {
		const status = socket.events.branches?.conversations?.[String(thirdChild)];
		return status !== undefined && status.branch === "main" && status.worktree === false && status;
	});

	// An agent whose own setting is on gets its one worktree, on the branch pi² suggests, and not a second one.
	const fourth = await repoItem("Change the footer");
	const theirs = await socket.tool(repoParent, "assign", { id: fourth, agent: "Own" });
	assert.equal(theirs.isError, false, theirs.text);
	assert.match(worktreeIn(theirs.text).branch, /^pi2\//, theirs.text);

	// A worktree that cannot be made refuses the assignment, with the reason, and nothing is claimed.
	const fifth = await repoItem("Try the same branch twice");
	const twice = await socket.tool(repoParent, "assign", { id: fifth, agent: "Hand", worktree: "logout-fix" });
	assert.equal(twice.isError, true, twice.text);
	assert.match(twice.text, /^No worktree could be made for the sub-chat, so nothing was handed over: /);
	const left = (await repoCall("list")).items.find((item: any) => item.id === fifth);
	assert.deepEqual([left.state, left.takenBy], ["open", null]);

	// A folder that is not a git repository gets no worktree and no error.
	const plainFolder = join(repos, "plain");
	mkdirSync(plainFolder);
	const { id: plainProject, conversation: plainParent }: { id: string; conversation: number } = await socket.call("projects.create", { folder: plainFolder, name: "Plain" });
	const { id: plainWorker } = await socket.call("projects.addAgent", { projectId: plainProject, agent: { name: "Plain hand", access: "full", model: demo } });
	await socket.call("conversation.open", { id: plainParent });
	const plainItem = (await socket.call("work.create", { projectId: plainProject, title: "No repository here" })).id;
	const noRepo = await socket.tool(plainParent, "assign", { id: plainItem, agent: "Plain hand" });
	assert.equal(noRepo.isError, false, noRepo.text);
	assert.ok(!/worktree of its own/.test(noRepo.text), noRepo.text);
	assert.equal((await socket.call("work.list", { projectId: plainProject })).items[0].takenBy.agentId, plainWorker);
	step("assign gives its sub-chat a worktree named for the work, as asked, or none, and refuses when it cannot be made");

	// The orchestrator is told of the person's assignment at its next turn (#466), in a catch-up in front of the wake; its
	// own assignment is not news to it (#468).
	const told = (socket.conversations.get(parent)?.items ?? [])
		.filter((item: any) => item.kind === "marker" && typeof item.text === "string" && item.text.startsWith("pi² told the orchestrator what changed"))
		.flatMap((item: any) => String(item.details?.wake?.text ?? "").split("\n"))
		.filter((line: string) => /\(assign\)\.$/.test(line));
	assert.equal(told.length, 1, "the person's assignment told to the orchestrator, and not its own");
	const beforeRestart = await list();
	assert.deepEqual(socket.events.work.projects[projectId], beforeRestart);
	// Retry the worktree failure from above. The demo worker waits on a question so the run is still live on disk.
	const retryFrom = Date.now();
	const retried = await socket.tool(repoParent, "assign", { id: fifth, agent: "Hand", worktree: "retry-fifth", task: "/ask Ready to carry on?" });
	assert.equal(retried.isError, false, retried.text);
	const retryChild: number = retried.details.conversationId;
	await socket.until("the assigned worker is waiting", () => socket.events.inbox?.items?.some((item: any) => item.kind === "question" && item.conversationId === retryChild));
	const retryUntil = Date.now();
	await offline(async (harness) => {
		const children = (await harness.snapshot(Library, context))!.conversations;
		const failedChildren = Object.entries(children).filter(([id, meta]) => Number(id) !== retryChild && meta.parent === repoParent && meta.title === left.title);
		assert.equal(failedChildren.length, 1, "only one child was prepared for the refused attempt");
		const [failed, failedMeta] = failedChildren[0]!;
		assert.equal(failedMeta.deleted, true);
		assert.equal((await harness.snapshot(LiveDoc, Number(failed) as ConversationId, context))?.run, undefined);
		const run = (await harness.snapshot(LiveDoc, retryChild as ConversationId, context))?.run;
		const startedAt = run?.startedAt;
		assert.ok(startedAt !== undefined && Number.isSafeInteger(startedAt) && startedAt >= retryFrom && startedAt <= retryUntil, "the retry stores its own start time");
		assert.deepEqual(run?.inputs, [children[retryChild]!.subChatTask]);
		const stored = await harness.snapshot(Projects, context);
		const news = stored?.news[projectId] ?? [];
		assert.equal(news.filter((item) => item.kind === "work" && /\(assign\)/.test(item.text)).length, 0, "and the news told is cleared");
		const item = beforeRestart[0]!;
		// #465 owns record(op): for now the unconnected operation does not even ask for another document.
		await recordWork(new Proxy({}, { get: () => { throw new Error("recordWork used the transaction before #465"); } }) as never, { projectId, by: { kind: "person" }, action: "file", before: null, after: item });
		// Simulate a saved item from before tiers. Neither a list nor an event should infer one from its old class.
		const noTier = beforeRestart.find((one) => one.tier === null)!;
		await harness.commit(async (tx) => {
			const saved = (await tx.doc(Work)).projects[projectId]!.items[String(noTier.id)]!;
			const old = saved as Partial<WorkItem> & { class?: string };
			delete old.tier;
			old.class = "local";
		}, context);
	});
	await client.until("work after restart", () => client?.events.work);
	assert.deepEqual(client.events.work.projects[projectId], beforeRestart);
	assert.deepEqual((await client.call("work.list", { projectId })).items, beforeRestart);
	await client.call("projects.archive", { id: projectId });
	assert.deepEqual((await client.call("work.list", { projectId })).items, beforeRestart);
	await assert.rejects(client.call("work.create", { projectId, title: "Archived" }), { message: PROJECT_ARCHIVED });
	await client.call("projects.delete", { id: projectId });
	await assert.rejects(client.call("work.list", { projectId }), /Unknown project/);
	step("work and news survive restart, and archived/deleted projects cannot change work");

	// A held assignment's limit card on a list kept by pi² (#1694). Start Anyway starts it while the project lists the list
	// it was held on. Once the project lists a repository instead, or for a card that names no list, held before its list
	// was kept, it is refused in the card's commit: the card stays waiting, nothing is claimed or started, and the person
	// may leave it, and assign the item again.
	{
		const now = () => client!;
		const demo = { provider: "demo", modelId: "demo-1" };
		const { id: heldProject, conversation: heldLead }: { id: string; conversation: number } = await now().call("projects.create", { folder: null, name: "Held" });
		const { id: keeper } = await now().call("projects.addAgent", { projectId: heldProject, agent: { name: "Keeper", access: "full", model: demo } });
		for (const title of ["Started anyway", "Held before a repository", "Held before its list was kept"]) await now().call("work.create", { projectId: heldProject, title });
		// Nothing spends in this test: a daily limit of nothing holds every start back.
		await offline(async (harness) => {
			await harness.commit(async (tx) => {
				(await tx.doc(Projects)).projects[heldProject]!.settings.limits = { planShare: null, dailySpend: 0 };
			}, context);
		});
		await now().call("conversation.open", { id: heldLead });
		const cardOf = (n: number) => now().events.needs?.items?.find((item: any) => item.kind === "limit" && item.projectId === heldProject && item.start?.work === n);
		const cards: Record<number, string> = {};
		for (const n of [1, 2, 3]) {
			refusal(await now().tool(heldLead, "assign", { id: n, agent: "Keeper" }), /^Not started: the project has spent \$0\.00 today/);
			cards[n] = (await now().until(`the card for #${n}`, () => cardOf(n))).id;
		}
		const answer = (n: number, start = true) => now().call("needs.answer", { id: cards[n], answer: { kind: "limit", start } }).then((result: unknown) => ({ result }), (error: Error) => ({ refused: error.message }));
		const waiting = (n: number) => now().events.needs?.items?.some((item: any) => item.id === cards[n]) ? "waiting" : "gone";
		const subChats = () => now().events.library.conversations.filter((row: any) => row.parent === heldLead);
		const items = async () => Object.fromEntries((await now().call("work.list", { projectId: heldProject })).items.map((item: WorkItem) => [item.id, [item.state, item.takenBy?.agentId ?? null]]));
		const startChanged = "The list changed while this was being started. Look at it again.";

		// On the list it was held on: started, with its task.
		assert.deepEqual(await answer(1), { result: {} });
		const first = await now().until("the first sub-chat", () => subChats()[0]);
		await now().call("conversation.open", { id: first.id });
		assert.equal(await now().until("its task", () => now().conversations.get(first.id)?.items.find((item: any) => item.kind === "user")?.text), "Work #1: Started anyway");
		assert.deepEqual(await items(), { 1: ["in_progress", keeper], 2: ["open", null], 3: ["open", null] });

		// The project lists a repository now, and card 3 is made one held before its list was kept.
		await offline(async (harness) => {
			await harness.commit(async (tx) => {
				(await tx.doc(Projects)).projects[heldProject]!.repository = { owner: "example", name: "moved" };
				const stored = (await needsIn(tx)).items;
				const [two, three] = [2, 3].map((n) => Object.values(stored).find((need) => need.id === cards[n]));
				assert.ok(two?.kind === "limit" && three?.kind === "limit");
				assert.deepEqual([two.start.list, three.start.list], [`pi2:${heldProject}`, `pi2:${heldProject}`], "held on the list kept by pi²");
				delete three.start.list;
			}, context);
		});
		await now().call("conversation.open", { id: heldLead });
		assert.deepEqual([await answer(2), waiting(2), subChats().length], [{ refused: startChanged }, "waiting", 1], "refused on the repository's list, the card left waiting, nothing started");
		assert.deepEqual([await answer(2, false), waiting(2), subChats().length], [{ result: {} }, "gone", 1], "and left by the person");

		// Back on its own list, the card that names none is refused as well, and left; the person assigns the item again.
		await offline(async (harness) => {
			await harness.commit(async (tx) => {
				(await tx.doc(Projects)).projects[heldProject]!.repository = null;
			}, context);
		});
		await now().call("conversation.open", { id: heldLead });
		assert.deepEqual([await answer(3), waiting(3), subChats().length], [{ refused: startChanged }, "waiting", 1], "a card that names no list proves none");
		assert.deepEqual([await answer(3, false), waiting(3)], [{ result: {} }, "gone"]);
		assert.deepEqual(await items(), { 1: ["in_progress", keeper], 2: ["open", null], 3: ["open", null] }, "nothing claimed by a refused or left card");
		const assign = { projectId: heldProject, id: 3, action: "assign", agentId: keeper };
		let limit: { id: string } | undefined;
		await assert.rejects(now().call("work.act", assign), (error: Error & { data?: { limit: { id: string } } }) => {
			limit = error.data?.limit;
			return /^Past the project's limit: /.test(error.message);
		});
		assert.equal(typeof (await now().call("work.act", { ...assign, confirmLimit: limit!.id })).conversation, "number", "the person's confirmation starts it");
		assert.deepEqual(await items(), { 1: ["in_progress", keeper], 2: ["open", null], 3: ["in_progress", keeper] });
		assert.equal(subChats().length, 2);
		step("Start Anyway on an assignment's card on a list kept by pi²: started on that list; once the project lists a repository, or for a card that names no list, refused as a list that changed, the card left waiting to be left, and the person assigns again (#1694)");
	}

	const { id: compatible, conversation } = await client.call("projects.create", { folder: null, name: "Compatibility" });
	await client.call("work.create", { projectId: compatible, title: "Compatibility item" });
	await client.call("conversation.open", { id: conversation });
	const beforePrompt = await client.fullPrompt(conversation);
	const greeting = async (connection: Client) => JSON.stringify(await connection.until("compatibility greeting", () => connection.events.work?.projects[compatible] && connection.events.work));
	const beforeGreeting = await greeting(client);
	await client.call("teams.setPreview", { on: true });
	assert.equal(await client.fullPrompt(conversation), beforePrompt, "preview on, project never teamed: prompt and tool definitions");
	const flat = await Client.connect(engine, home);
	try { assert.equal(await greeting(flat), beforeGreeting, "preview on, project never teamed: work wire bytes"); }
	finally { flat.close(); }
	let workBytes!: string;
	await offline(async (harness) => {
		workBytes = JSON.stringify(await harness.snapshot(Work, context));
		await harness.commit(async (tx) => {
			const doc = await tx.doc(Teams), id = "t-10000000-0000-4000-8000-000000000001";
			const project = (await tx.doc(Projects)).projects[compatible]!;
			doc.preview = { on: false, at: 1 };
			doc.projects[compatible] = { members: {}, news: {}, teams: { [id]: { id, projectId: compatible, lead: project.orchestratorId,
				above: compatible, conversation: null, earlier: [], list: "own", madeBy: { kind: "person" }, createdAt: 1, updatedAt: 1,
				withoutAsking: Object.fromEntries(TEAM_SWITCHES.map((key) => [key, false])) as Team["withoutAsking"] } } };
		}, context);
	});
	assert.equal(await greeting(client), beforeGreeting, "preview off with retained teams: work wire bytes");
	await client.call("conversation.open", { id: conversation });
	assert.equal(await client.fullPrompt(conversation), beforePrompt, "preview off with retained teams: prompt and tool definitions");
	await offline(async (harness) => {
		assert.equal(JSON.stringify(await harness.snapshot(Work, context)), workBytes, "stored work bytes unchanged");
		assert.equal(await harness.snapshot(TeamWork, context), undefined);
	});
	step("flat and preview-off work greetings, prompts and stored bytes are unchanged");
} finally {
	peer?.close();
	client?.close();
	await stop(engine);
	// A `gh` the engine started a moment before it stopped outlives it, as the real one would, and writes its line to the
	// stand-in's log as it ends: into the folder the exit removes, which failed once in CI with "directory not empty"
	// (#746, as github.ts in #707). So the test ends once every one has.
	const started = () => (existsSync(`${ghState}.started`) ? readFileSync(`${ghState}.started`, "utf8").trim().split("\n").map(Number).filter((pid) => pid > 0) : []);
	const runs = (pid: number) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	};
	await until("every gh the engines started to have ended", () => started().every((pid) => !runs(pid)));
}
