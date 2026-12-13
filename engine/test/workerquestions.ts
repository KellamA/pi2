// A worker's question that does not hold it (#507; docs/projects.md 3.9, 5.5 and 6.4): a real engine on a throwaway
// data folder, driven over its socket with the demo model, as an app would drive it.
//
// A project whose orchestrator hands work to Worker, a project agent with full access. A worker is offered needs_you
// and ask_user, and told which to use when; a sub-chat of a conversation in no project is offered nothing new. A worker
// asks and carries on, and the answer reaches it while its run goes, steering it, with a line of news for the
// orchestrator. A worker asks and ends, and the answer goes to the orchestrator, with whose question it was and how to
// continue the sub-chat, and the worker is not started again. Two workers' questions answered in the other order each
// reach the worker that asked. A question withdrawn, and one whose sub-chat is archived, leave nothing waiting. An
// answer given to a run that ends before it takes it in, by answering or at its turn limit, is bound to that run
// (#1621): it goes to the orchestrator once, and neither starts the worker again nor waits for its Continue. An answer
// to an earlier run's question, given while a new run of the worker goes, goes to the orchestrator, and the new run
// is given only its own (#1621). So is an answer to a question asked in a run the person's own message started, after
// the handed-out run's report ended (#1621).

import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GONE } from "../src/needs.ts";
import { EngineClient, exited, leaveOut, running, standInApp, stop, testKeychain } from "./patience.ts";
// The engine takes answers for the person only from its app's connection (#504): this test's connection stands for it.
process.env.PI2_APP_BUNDLE = standInApp();

const home = mkdtempSync(join(tmpdir(), "pi2-wq-"));
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi2-wq-work-")));
const main = join(import.meta.dirname, "..", "src", "main.ts");
const KEYCHAIN_SERVICE = testKeychain(`dev.pi2.credentials.test-workerquestions-${process.pid}`);
process.env.PI2_DEMO_TOKENS_PER_SECOND ??= "100000";
process.env.PI2_LOGIN_SHELL ??= "off";
const env = { ...process.env, PI2_HOME: home, PI2_KEYCHAIN_SERVICE: KEYCHAIN_SERVICE };
const engineLog = join(home, "engine.log");

function step(name: string): void {
	console.log(`ok  ${name}`);
}

type Event = Record<string, any>;
class Client extends EngineClient {
	items(id: number, kind: string): Event[] {
		return this.conversations.get(id)?.items.filter((item: Event) => item.kind === kind) ?? [];
	}
	markers(id: number, prefix: string): Event[] {
		return this.items(id, "marker").filter((item) => (item.text as string).startsWith(prefix));
	}
	idle(id: number): boolean {
		const conv = this.conversations.get(id);
		return conv !== undefined && !conv.state.busy;
	}
	get needs(): Event[] {
		return this.events.needs?.items ?? [];
	}
	needFrom(chat: number): Event | undefined {
		return this.needs.find((item) => item.conversationId === chat);
	}
	/** Whether an answer waits in pi2.wakes to be given to conversation `id`. */
	waitingFor(id: number): boolean {
		return (this.events.wakes?.items ?? []).some((item: Event) => item.conversationId === id && item.state === "arrived");
	}
	reportOf(projectId: string, chat: number): Event | undefined {
		return (this.events.reports?.projects?.[projectId] ?? []).filter((report: Event) => report.conversationId === chat).at(-1);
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
}

/** Every command here waits for a file of its own, or for the one that lets them all go when the test ends. */
const all = join(scratch, "all-gates");
let gates = 0;
const gate = (): { open: () => void; wait: string } => {
	const path = join(scratch, `gate-${++gates}`);
	return { open: () => writeFileSync(path, ""), wait: `until [ -e '${path}' ] || [ -e '${all}' ]; do sleep 0.05; done` };
};
const folder = join(scratch, "project");
const work = join(scratch, "work");
mkdirSync(folder);
mkdirSync(work);

/** A worker's task: put `question` under Needs you and, with a gate, carry on with a command that waits for it. */
const asks = (question: string, g?: { wait: string }, choices?: string[]) =>
	`/tools ${JSON.stringify([
		{ name: "needs_you", arguments: { action: "ask", question, ...(choices === undefined ? {} : { choices }) } },
		...(g === undefined ? [] : [{ name: "bash", arguments: { command: `${g.wait}; echo built`, timeout: 600 } }]),
	])}`;
const handOff = (task: string, title: string) => ({ name: "delegate", arguments: { agent: "Worker", task, title, wait: false } });

const boot = () => {
	const log = openSync(engineLog, "a");
	try {
		return spawn(process.execPath, [main], { env, stdio: ["ignore", "ignore", log] });
	} finally {
		closeSync(log);
	}
};
let passed = false;
const engine: ChildProcess = boot();
let client: Client | undefined;
try {
	client = await Client.connect(engine, home);
	const c = client;
	await c.until("first events", () => c.events.providers && c.events.wakes && c.events.reports && c.events.agents && c.events.needs);

	const worker = (await c.call("agents.save", { agent: { name: "Worker", description: "Does the work", access: "full", cwd: work } })).id as string;
	const lead = (await c.call("agents.save", { agent: { name: "Lead", description: "Hands out work", access: "full", cwd: work, delegates: [worker] } })).id as string;

	// ---- A sub-chat of a conversation in no project is offered nothing new

	// In no project: the project carrying over makes for it is deleted (#458, `leaveOut`).
	const plain = (await c.call("conversation.create", { agentId: lead })).id as number;
	await leaveOut(c);
	await c.call("conversation.open", { id: plain });
	const outside = await c.tool(plain, `/tool delegate ${JSON.stringify({ agent: "Worker", task: "/system none" })}`);
	assert.match(outside.text, /TOOLS: /);
	assert.doesNotMatch(outside.text, /needs_you/, "not offered needs_you outside a project");

	const made = await c.call("projects.create", { folder });
	const projectId = made.id as string;
	const oc = made.conversation as number;
	const copy = (await c.call("projects.addAgent", { projectId, template: worker })).id as string;
	await c.until("the project's Worker", () => c.events.agents.agents.find((agent: Event) => agent.id === copy));
	await c.call("conversation.open", { id: oc });
	await c.until("open", () => c.conversations.get(oc)?.state !== undefined);

	const still = await c.tool(plain, `/tool delegate ${JSON.stringify({ agent: "Worker", task: "/system none" })}`);
	assert.doesNotMatch(still.text, /needs_you/, "nor beside a project made since");
	assert.match(still.text, /ask_user/);
	step("a sub-chat of a conversation in no project is offered nothing new, before a project is made or after");

	// ---- A worker is offered both ways to ask, and told which to use when

	const told = await c.tool(oc, `/tool delegate ${JSON.stringify({ agent: "Worker", task: "/system project", title: "Prompt" })}`);
	assert.match(told.text, /TOOLS: [^\n]*\bneeds_you\b/);
	assert.match(told.text, /TOOLS: [^\n]*\bask_user\b/);
	assert.match(
		told.text,
		/When something is the person's to decide and your work can go on without it, put it to them with needs_you and carry on: their answer comes to you as you work, or, once you have finished, to the agent that handed you this work\. Use ask_user only when your next step needs the answer and there is nothing else to do meanwhile\./,
	);
	const described = await c.tool(oc, `/tool delegate ${JSON.stringify({ agent: "Worker", task: "/system tools needs_you", title: "Tools" })}`);
	assert.match(described.text, /When your next step needs the answer and you have nothing else to do meanwhile, use ask_user instead, which waits for it\./);
	step("a worker in a project is offered needs_you and ask_user, and the section and the tool say which to use when");

	// ---- A worker asks and carries on: the answer reaches it while its run goes

	const g1 = gate();
	const [started] = await c.tools(oc, `/tools ${JSON.stringify([handOff(asks("Blue or green?", g1), "Colours")])}`);
	const colours = started!.details.conversationId as number;
	const asked = await c.until("the worker's question", () => c.needFrom(colours));
	assert.equal(asked.kind, "question");
	assert.equal(asked.question, "Blue or green?");
	assert.equal(asked.rootConversationId, oc);
	assert.equal(asked.title, "Colours");
	assert.equal(asked.agentName, "Worker");
	assert.equal(asked.agentId, copy);
	assert.equal(asked.blocking, false, "it does not hold the worker");
	assert.equal(asked.work, undefined, "a run handed out with delegate has no piece of work");
	await c.until("the worker still working", () => c.reportOf(projectId, colours)?.ended === null);
	await c.call("conversation.open", { id: colours });
	await c.until("the worker's transcript", () => c.items(colours, "tool").some((item) => item.name === "needs_you"));
	assert.match(c.items(colours, "tool").find((item) => item.name === "needs_you")!.text, /^Put to the person as n\d+\. Carry on/);
	await c.call("needs.answer", { id: asked.id, answer: { kind: "question", text: "Green" } });
	await c.until("given to the worker's run", () => !c.waitingFor(colours) && c.needFrom(colours) === undefined);
	assert.equal(c.reportOf(projectId, colours)!.ended, null, "while its run still goes");
	g1.open();
	await c.until("the run ended", () => c.reportOf(projectId, colours)?.ended?.outcome === "answered");
	const steered = await c.until("the line in the worker's transcript", () => c.markers(colours, "pi² told the agent as it worked")[0]);
	assert.equal(steered.text, "pi² told the agent as it worked: the question “Blue or green?” was answered");
	assert.equal(steered.details.wake.text, "The person answered your question “Blue or green?”: Green.");
	assert.equal(c.markers(oc, "pi² woke").length, 0, "the orchestrator is not woken for it");
	const read = await c.tool(oc, `/tool reports ${JSON.stringify({ action: "read", chats: [colours] })}`);
	assert.match(read.text, /You said: "The person answered your question “Blue or green\?”: Green\."/, "the run read the answer and answered it");
	const items = c.conversations.get(colours).items as Event[];
	const built = items.findIndex((item) => item.kind === "tool" && item.name === "bash" && /built/.test(item.text));
	assert.ok(built >= 0 && items.indexOf(steered) > built, "given after the step it was taking, in the same run");
	const caught = c.markers(oc, "pi² told the orchestrator what changed").at(-1)!;
	assert.match(caught.details.wake.text, new RegExp(`- The person answered Worker's question in sub-chat ${colours}: “Green”`), "and the orchestrator is told in its catch-up");
	step("a worker asks and carries on; the answer is given to its run as it works, and the orchestrator is told at its next turn");

	// ---- A worker asks and ends: the answer goes to the orchestrator, and the worker stays ended

	const [shipping] = await c.tools(oc, `/tools ${JSON.stringify([handOff(asks("Ship on Friday?", undefined, ["Yes", "No"]), "Shipping")])}`);
	const ship = shipping!.details.conversationId as number;
	const decision = await c.until("the worker's decision", () => c.needFrom(ship));
	assert.equal(decision.kind, "decision");
	await c.until("its run ended", () => c.reportOf(projectId, ship)?.ended?.outcome === "answered");
	await c.call("conversation.open", { id: ship });
	await c.until("its transcript", () => c.idle(ship) && c.items(ship, "assistant").length > 0);
	const answersBefore = c.items(ship, "assistant").length;
	const runBefore = c.reportOf(projectId, ship)!.submissionId;
	const wakesBefore = c.markers(oc, "pi² woke").length;
	await c.call("needs.answer", { id: decision.id, answer: { kind: "decision", choice: "c2" } });
	await c.until("the orchestrator woken with it", () => c.markers(oc, "pi² woke").length === wakesBefore + 1 && c.idle(oc));
	const relayed = c.markers(oc, "pi² woke").at(-1)!;
	assert.equal(relayed.text, `pi² woke the agent: Worker's question “Ship on Friday?” in sub-chat ${ship} was answered`);
	assert.equal(
		relayed.details.wake.text,
		"[pi² woke you: this ended while you were not answering.]\n\n" +
			`The person answered the question Worker asked in sub-chat ${ship} “Shipping”: “Ship on Friday?”\n\n` +
			"Their answer: No.\n\n" +
			// Its run did end, yet the words say only what is sure: the worker was not given it, so check before continuing.
			`This answer has not been given to Worker, whose sub-chat may still be working: check whether it is before you continue it. ` +
			`To carry on with the answer, continue the sub-chat: delegate with chat: ${ship}.`,
	);
	assert.deepEqual(relayed.details.answers, [{ need: decision.id, ended: "was answered", label: `Worker's question “Ship on Friday?” in sub-chat ${ship}` }]);
	assert.ok(c.idle(ship), "the worker is not started again");
	assert.equal(c.items(ship, "assistant").length, answersBefore);
	assert.equal(c.markers(ship, "pi² ").length, 0, "and is given nothing");
	assert.equal(c.reportOf(projectId, ship)!.submissionId, runBefore, "no new run");
	step("a worker asks and ends; the answer wakes the orchestrator with whose question it was and how to continue, and the worker stays ended");

	// ---- Two workers' questions answered in the other order: each reaches the worker that asked

	const ga = gate();
	const gb = gate();
	const pair = await c.tools(oc, `/tools ${JSON.stringify([handOff(asks("Which port?", ga), "Port"), handOff(asks("Which name?", gb), "Name")])}`, 2);
	const port = c.events.library.conversations.find((row: Event) => row.parent === oc && row.title === "Port").id as number;
	const name = c.events.library.conversations.find((row: Event) => row.parent === oc && row.title === "Name").id as number;
	assert.equal(pair.length, 2);
	const [askedPort, askedName] = await c.until("both questions", () => {
		const both = [c.needFrom(port), c.needFrom(name)];
		return both.every((one) => one !== undefined) ? both : undefined;
	});
	await c.call("needs.answer", { id: askedName!.id, answer: { kind: "question", text: "Lantern" } });
	await c.call("needs.answer", { id: askedPort!.id, answer: { kind: "question", text: "8080" } });
	await c.until("both given", () => !c.waitingFor(port) && !c.waitingFor(name) && c.needs.length === 0);
	ga.open();
	gb.open();
	await c.until("both ended", () => c.reportOf(projectId, port)?.ended !== null && c.reportOf(projectId, name)?.ended !== null);
	const both = await c.tool(oc, `/tool reports ${JSON.stringify({ action: "read", chats: [port, name] })}`);
	const [portReport, nameReport] = [port, name].map((chat) => both.text.split("\n\n---\n\n").find((each: string) => each.startsWith(`Sub-chat ${chat} `))!);
	assert.match(portReport!, /“Which port\?”: 8080\./);
	assert.doesNotMatch(portReport!, /Lantern/);
	assert.match(nameReport!, /“Which name\?”: Lantern\./);
	assert.doesNotMatch(nameReport!, /8080/);
	step("two workers' questions answered in the other order: each answer reaches the worker that asked it");

	// ---- Given to a run that is stopped before it took the answer in: it goes to the orchestrator instead

	const gs = gate();
	const again = gate();
	const [stopping] = await c.tools(oc, `/tools ${JSON.stringify([handOff(asks("Tabs or spaces?", gs), "Style")])}`);
	const style = stopping!.details.conversationId as number;
	const styleQuestion = await c.until("its question", () => c.needFrom(style));
	const beforeStop = c.markers(oc, "pi² woke").length;
	await c.call("needs.answer", { id: styleQuestion.id, answer: { kind: "question", text: "Tabs" } });
	await c.until("given to its run", () => !c.waitingFor(style));
	await c.call("abort", { id: style });
	// The worker is given a new run at once, which holds until the end: the lost answer must not be steered into it (#1621).
	await c.call("submit", { id: style, text: `/tools ${JSON.stringify([{ name: "bash", arguments: { command: `${again.wait}; echo again`, timeout: 600 } }])}` });
	const tabs = (row: Event) => /Worker's question “Tabs or spaces\?”/.test(row.text);
	await c.until("the orchestrator woken with it instead", () => c.markers(oc, "pi² woke").some((row, index) => index >= beforeStop && tabs(row)));
	const instead = c.markers(oc, "pi² woke").find(tabs)!;
	assert.match(instead.details.wake.text, new RegExp(`The person answered the question Worker asked in sub-chat ${style} “Style”: “Tabs or spaces\\?”\n\nTheir answer: Tabs\.`));
	await c.until("the orchestrator idle", () => c.idle(oc));
	await c.call("conversation.open", { id: style });
	await c.until("the worker's new run holding", () => c.conversations.get(style)?.state?.busy === true);
	again.open();
	await c.until("the worker's new run ended", () => c.idle(style) && c.items(style, "tool").some((item) => /again/.test(item.text)));
	assert.equal(c.markers(style, "pi² told the agent").length, 0, "the worker never took it in, in the stopped run or the new one");
	assert.equal(c.markers(oc, "pi² woke").filter(tabs).length, 1, "the orchestrator is woken with it once");
	const steers = readFileSync(engineLog, "utf8").split("\n").filter((line) => line.includes(`gave sub-chat ${style} while it worked`));
	assert.equal(steers.length, 1, `steered once, not again after the Stop:\n${steers.join("\n")}`);
	await c.until("the orchestrator idle", () => c.idle(oc));
	step("an answer given to a run that is stopped before it took it in goes to the orchestrator once, and never to the worker's next run");

	// ---- A run handed a piece of work: the card names it, and so does the answer that goes to the orchestrator

	const filed = await c.tool(oc, `/tool work ${JSON.stringify({ action: "file", title: "Fix login", text: "The login times out." })}`);
	assert.equal(filed.isError, false, filed.text);
	const item = Number(/^Filed #(\d+) “Fix login”/.exec(filed.text)![1]);
	const assigned = await c.tool(oc, `/tool work ${JSON.stringify({ action: "assign", id: item, agent: "Worker", title: "Login", task: asks("Keep the old endpoint?") })}`);
	assert.equal(assigned.isError, false, assigned.text);
	const login = c.events.library.conversations.find((row: Event) => row.parent === oc && row.title === "Login").id as number;
	const onWork = await c.until("the assigned worker's question", () => c.needFrom(login));
	assert.equal(onWork.work, item, "the card can name the piece of work");
	await c.until("its run ended", () => typeof c.reportOf(projectId, login)?.ended?.at === "number");
	assert.equal(c.reportOf(projectId, login)!.work, item);
	const woke = c.markers(oc, "pi² woke").length;
	await c.call("needs.answer", { id: onWork.id, answer: { kind: "question", text: "No, the new one.\nIt is faster." } });
	await c.until("the orchestrator woken", () => c.markers(oc, "pi² woke").length === woke + 1 && c.idle(oc));
	assert.match(
		c.markers(oc, "pi² woke").at(-1)!.details.wake.text,
		new RegExp(`The person answered the question Worker asked in sub-chat ${login} “Login” \\(on #${item}\\): “Keep the old endpoint\\?”\n\nTheir answer:\n\nNo, the new one\.\nIt is faster\.\n\nThis answer has not been given to Worker, whose sub-chat may still be working`),
	);
	step("a run handed a piece of work: its question carries the work's number, and the answer that goes to the orchestrator names it");

	// ---- Withdrawn, and the sub-chat archived before the answer: nothing waits, nobody is told

	const [withdrawing] = await c.tools(oc, `/tools ${JSON.stringify([handOff(asks("Keep the old flag?"), "Flags")])}`);
	const flags = withdrawing!.details.conversationId as number;
	const flag = await c.until("its question", () => c.needFrom(flags));
	await c.until("its run ended", () => c.reportOf(projectId, flags)?.ended !== null && c.reportOf(projectId, flags)?.ended !== undefined);
	const listed = await c.tool(oc, `/tool delegate ${JSON.stringify({ agent: "Worker", chat: flags, task: '/tool needs_you {"action":"list"}' })}`);
	assert.match(listed.text, new RegExp(`- ${flag.id}: “Keep the old flag\\?”`));
	const withdrawn = await c.tool(oc, `/tool delegate ${JSON.stringify({ agent: "Worker", chat: flags, task: `/tool needs_you {"action":"withdraw","id":"${flag.id}"}` })}`);
	assert.match(withdrawn.text, new RegExp(`Withdrew ${flag.id}\\. The person no longer sees it\\.`));
	await c.until("gone from the list", () => c.needFrom(flags) === undefined);
	await assert.rejects(c.call("needs.answer", { id: flag.id, answer: { kind: "question", text: "Yes" } }), { message: GONE });

	const [archiving] = await c.tools(oc, `/tools ${JSON.stringify([handOff(asks("Rename the table?"), "Tables")])}`);
	const tables = archiving!.details.conversationId as number;
	const table = await c.until("its question", () => c.needFrom(tables));
	await c.until("its run ended", () => typeof c.reportOf(projectId, tables)?.ended?.at === "number");
	const quiet = c.markers(oc, "pi² woke").length;
	const put = await c.tool(oc, `/tool sub_chats ${JSON.stringify({ action: "archive", chats: [tables] })}`);
	assert.equal(put.isError, false, put.text);
	await c.until("withdrawn with its sub-chat", () => c.needFrom(tables) === undefined);
	await assert.rejects(c.call("needs.answer", { id: table.id, answer: { kind: "question", text: "Yes" } }), { message: GONE });
	assert.equal(c.markers(oc, "pi² woke").length, quiet, "nobody is woken");
	assert.ok(!c.waitingFor(oc) && !c.waitingFor(tables), "and nothing waits to be given");
	step("a question withdrawn, and one whose sub-chat is archived before the answer, leave nothing waiting and wake nobody");

	// The cases below look for their own lines only, so a report that wakes the orchestrator beside them changes nothing.
	const steersOf = (chat: number) => readFileSync(engineLog, "utf8").split("\n").filter((line) => line.includes(`gave sub-chat ${chat} while it worked`)).length;

	// ---- Two answers given to a run with one boundary left: it takes the first there, and the second ends with it (#1621)

	// Steers are placed one a boundary: both wait for the step the worker is taking, the first is placed after it, and the
	// second waits for the next boundary, which the run's answer makes its last.
	const gr = gate();
	const release = (await c.tools(oc, `/tools ${JSON.stringify([handOff(`/tools ${JSON.stringify([
		{ name: "needs_you", arguments: { action: "ask", question: "Which branch?" } },
		{ name: "needs_you", arguments: { action: "ask", question: "Which tag?" } },
		{ name: "bash", arguments: { command: `${gr.wait}; echo built`, timeout: 600 } },
	])}`, "Release")])}`))[0]!.details.conversationId as number;
	const [branch, tag] = await c.until("both its questions", () => {
		const mine = ["Which branch?", "Which tag?"].map((question) => c.needs.find((need) => need.conversationId === release && need.question === question));
		return mine.every((need) => need !== undefined) ? mine : undefined;
	});
	await c.until("the worker at its step", () => c.reportOf(projectId, release)?.ended === null);
	await c.call("needs.answer", { id: branch!.id, answer: { kind: "question", text: "main" } });
	await c.until("the first given to its run", () => steersOf(release) === 1);
	await c.call("needs.answer", { id: tag!.id, answer: { kind: "question", text: "v2.0" } });
	await c.until("the second given to its run", () => steersOf(release) === 2);
	const runOfRelease = c.reportOf(projectId, release)!.submissionId;
	const tagged = (row: Event) => /Worker's question “Which tag\?”/.test(row.text);
	gr.open();
	await c.until("the run answered", () => c.reportOf(projectId, release)?.ended?.outcome === "answered");
	await c.until("the orchestrator woken with the second", () => c.markers(oc, "pi² woke").some(tagged));
	assert.match(
		c.markers(oc, "pi² woke").find(tagged)!.details.wake.text,
		new RegExp(`The person answered the question Worker asked in sub-chat ${release} “Release”: “Which tag\\?”\n\nTheir answer: v2\\.0\\.\n\nThis answer has not been given to Worker, whose sub-chat may still be working: check whether it is before you continue it\\.`),
	);
	await c.until("the orchestrator idle", () => c.idle(oc));
	await c.call("conversation.open", { id: release });
	await c.until("the worker's transcript, ended", () => c.idle(release) && c.items(release, "assistant").some((item) => /^You said: "The person answered your question “Which branch\?”/.test(item.text)));
	assert.deepEqual(c.markers(release, "pi² told the agent").map((row) => row.text), ["pi² told the agent as it worked: the question “Which branch?” was answered"], "the run took the first in, and only the first");
	assert.equal(c.reportOf(projectId, release)!.submissionId, runOfRelease, "the second started no run of the worker");
	assert.equal(c.markers(oc, "pi² woke").filter(tagged).length, 1, "the orchestrator is woken with it once");
	assert.ok(!c.waitingFor(release), "and nothing waits for the worker");
	step("of two answers given to a run with one boundary left, it takes the first, and the second goes to the orchestrator once as the run ends");

	// ---- Given to a run that fails at its turn limit before taking it in: the orchestrator gets it, Continue does not (#1621)

	const limitedTemplate = (await c.call("agents.save", { agent: { name: "Limited", description: "One turn", access: "full", cwd: work, maxTurns: 1 } })).id as string;
	const limited = (await c.call("projects.addAgent", { projectId, template: limitedTemplate })).id as string;
	await c.until("the project's Limited", () => c.events.agents.agents.find((agent: Event) => agent.id === limited));
	const gl = gate();
	const ports = (await c.tools(oc, `/tools ${JSON.stringify([{ name: "delegate", arguments: { agent: "Limited", task: asks("Which port range?", gl), title: "Ports", wait: false } }])}`))[0]!.details.conversationId as number;
	const range = await c.until("its question", () => c.needFrom(ports));
	await c.until("the worker at its step", () => c.reportOf(projectId, ports)?.ended === null);
	await c.call("conversation.open", { id: ports });
	await c.call("needs.answer", { id: range.id, answer: { kind: "question", text: "9000 to 9100" } });
	await c.until("given to its run", () => steersOf(ports) === 1);
	const ranged = (row: Event) => /Limited's question “Which port range\?”/.test(row.text);
	gl.open();
	await c.until("stopped at its turn limit", () => c.idle(ports) && c.conversations.get(ports)?.state?.failure?.reason === "turn_limit");
	await c.until("the orchestrator woken with it", () => c.markers(oc, "pi² woke").some(ranged));
	assert.match(
		c.markers(oc, "pi² woke").find(ranged)!.details.wake.text,
		new RegExp(`The person answered the question Limited asked in sub-chat ${ports} “Ports”: “Which port range\\?”\n\nTheir answer: 9000 to 9100\\.\n\nThis answer has not been given to Limited, whose sub-chat may still be working: check whether it is before you continue it\\.`),
	);
	await c.until("the orchestrator idle", () => c.idle(oc));
	assert.ok(!c.waitingFor(ports), "nothing waits for the worker");
	const answered = c.items(ports, "assistant").length;
	await c.call("continue", { id: ports });
	await c.until("the continued run ended", () => c.idle(ports) && c.items(ports, "assistant").length > answered);
	assert.match(c.items(ports, "assistant").at(-1)!.text, /^Done\. The tool returned: [^]*built/, "Continue goes on from the step, with no answer placed");
	assert.equal(c.markers(ports, "pi² told the agent").length, 0, "the worker never took it in, in the failed run or its Continue");
	assert.equal(c.markers(oc, "pi² woke").filter(ranged).length, 1, "the orchestrator is woken with it once");
	assert.equal(steersOf(ports), 1, "steered once");
	step("an answer given to a run that fails at its turn limit before taking it in goes to the orchestrator once, and Continue does not bring it back");

	// ---- A new run goes when the earlier run's question is answered: the orchestrator gets that one, the run its own (#1621)

	const storage = (await c.tools(oc, `/tools ${JSON.stringify([handOff(asks("Which database?"), "Storage")])}`))[0]!.details.conversationId as number;
	const database = await c.until("the first run's question", () => c.needFrom(storage));
	await c.until("the first run ended", () => typeof c.reportOf(projectId, storage)?.ended?.at === "number");
	const firstRun = c.reportOf(projectId, storage)!.submissionId;
	await c.until("the orchestrator idle", () => c.idle(oc));
	const gn = gate();
	const continued = await c.tool(oc, `/tool delegate ${JSON.stringify({ agent: "Worker", chat: storage, task: asks("Which cache?", gn), wait: false })}`);
	assert.equal(continued.isError, false, continued.text);
	const cache = await c.until("the new run's question", () => c.needs.find((need) => need.conversationId === storage && need.question === "Which cache?"));
	await c.until("the new run at its step", () => c.reportOf(projectId, storage)?.submissionId !== firstRun && c.reportOf(projectId, storage)?.ended === null);
	assert.equal(c.needFrom(storage)!.id, database.id, "the first run's question still waits");
	const databased = (row: Event) => /Worker's question “Which database\?”/.test(row.text);
	// Answered together, so the first run's may wait for the worker beside the new run's: each still goes where it belongs.
	await c.call("needs.answer", { id: database.id, answer: { kind: "question", text: "Postgres" } });
	await c.call("needs.answer", { id: cache.id, answer: { kind: "question", text: "Redis" } });
	// Given to the new run instead, it would never reach the orchestrator: that ends the wait at once.
	const intoNewRun = () => readFileSync(engineLog, "utf8").split("\n").some((line) => line.includes(`gave sub-chat ${storage} while it worked`) && line.includes("Which database?"));
	await c.until("the orchestrator woken with the first run's", () => {
		if (intoNewRun()) throw new Error("The first run's answer was steered into the new run");
		return c.markers(oc, "pi² woke").some(databased);
	});
	await c.until("the new run given its own", () => steersOf(storage) === 1 && !c.waitingFor(storage));
	const toOrchestrator = c.markers(oc, "pi² woke").find(databased)!.details.wake.text as string;
	assert.match(
		toOrchestrator,
		new RegExp(`The person answered the question Worker asked in sub-chat ${storage} “Storage”: “Which database\\?”\n\nTheir answer: Postgres\\.\n\nThis answer has not been given to Worker, whose sub-chat may still be working: check whether it is before you continue it\\.`),
	);
	assert.doesNotMatch(toOrchestrator, /Redis|Which cache/, "the new run's answer does not go with it");
	assert.equal(c.reportOf(projectId, storage)!.ended, null, "while the new run still goes");
	await c.until("the orchestrator idle", () => c.idle(oc));
	gn.open();
	await c.until("the new run answered", () => c.reportOf(projectId, storage)?.ended?.outcome === "answered");
	await c.call("conversation.open", { id: storage });
	await c.until("the worker's transcript, ended", () => c.idle(storage) && c.items(storage, "assistant").some((item) => /^You said: "The person answered your question “Which cache\?”: Redis\."/.test(item.text)));
	assert.deepEqual(c.markers(storage, "pi² told the agent").map((row) => row.text), ["pi² told the agent as it worked: the question “Which cache?” was answered"], "the new run took its own in, and only its own");
	assert.doesNotMatch(JSON.stringify(c.conversations.get(storage).items), /Postgres/, "the worker is never given the first run's answer");
	assert.equal(c.markers(oc, "pi² woke").filter(databased).length, 1, "the orchestrator is woken with it once");
	assert.equal(steersOf(storage), 1, "steered once");
	assert.ok(!c.waitingFor(storage) && c.needFrom(storage) === undefined, "and nothing waits");
	step("an earlier run's question answered while a new run goes goes to the orchestrator once, and the new run is given only its own answer");

	// ---- The person's own message starts a run of a worker whose handed-out run has ended: that run's answer steers it (#1621)

	// The worker's latest report is the ended run's, and the person's run has none: the run that asked decides.
	const regions = (await c.tools(oc, `/tools ${JSON.stringify([handOff("Look at the regions.", "Regions")])}`))[0]!.details.conversationId as number;
	await c.until("the handed-out run ended", () => c.reportOf(projectId, regions)?.ended?.outcome === "answered");
	const handedRun = c.reportOf(projectId, regions)!.submissionId;
	await c.until("the orchestrator idle", () => c.idle(oc));
	await c.call("conversation.open", { id: regions });
	const gm = gate();
	await c.call("submit", { id: regions, text: asks("Which region?", gm) });
	const region = await c.until("the person's run's question", () => c.needFrom(regions));
	await c.until("the person's run at its step", () => c.conversations.get(regions)?.state?.busy === true && c.items(regions, "tool").some((item) => item.name === "needs_you"));
	const regioned = (row: Event) => /Worker's question “Which region\?”/.test(row.text);
	await c.call("needs.answer", { id: region.id, answer: { kind: "question", text: "Frankfurt" } });
	await c.until("given to the person's run", () => {
		if (c.markers(oc, "pi² woke").some(regioned)) throw new Error("The answer went to the orchestrator while the run that asked went");
		return steersOf(regions) === 1 && !c.waitingFor(regions);
	});
	assert.equal(c.reportOf(projectId, regions)!.submissionId, handedRun, "the latest report is still the ended run's");
	gm.open();
	await c.until("the person's run answered", () => c.idle(regions) && c.items(regions, "assistant").some((item) => /^You said: "The person answered your question “Which region\?”: Frankfurt\."/.test(item.text)));
	assert.deepEqual(c.markers(regions, "pi² told the agent").map((row) => row.text), ["pi² told the agent as it worked: the question “Which region?” was answered"], "the run that asked took it in");
	assert.equal(c.markers(oc, "pi² woke").filter(regioned).length, 0, "the orchestrator is not woken with it");
	assert.equal(steersOf(regions), 1, "steered once");
	assert.ok(!c.waitingFor(regions) && c.needFrom(regions) === undefined, "and nothing waits");
	step("a run the person's own message started, after the handed-out run ended, is given the answer to its own question");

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
