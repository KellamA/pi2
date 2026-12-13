// A worker's answer steered by an engine from before #1621, left queued with no run bound to take it (#1621). Right after
// the harness opens, before anything can schedule, `withdrawLegacyAnswers` (main.ts awaits it there) withdraws exactly
// such a steer, proved in one commit, whether the worker's run ended or the last engine left it going, since no record
// says which run asked; the wakes feature then relays its answer to the worker's parent once, across a crash between
// the two and a restart. A placed steer, a bound one, an ordinary steer, one whose asker is recorded and an unrelated
// follow-up are left as they were. A real SQLite harness in a throwaway folder and pi-ai's faux model, whose every call
// waits for this file to answer it; the feature runs on a stand-in engine. No providers, sockets, Keychain or pi²
// engine, and nothing imports main.ts.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineTool, Harness, InboxDoc, LiveDoc, type SubmissionDraft, type SubmissionId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";
import type { Host } from "../src/extensions.ts";
import type { Engine } from "../src/features.ts";
import { Library } from "../src/state.ts";
import { WAKE_ENTRY, Wakes, wakes, withdrawLegacyAnswers } from "../src/wakes.ts";

type Reply = ReturnType<typeof fauxAssistantMessage>;
type Call = { users: string[]; signal?: AbortSignal; release: (message: Reply) => void };
const home = mkdtempSync(join(tmpdir(), "pi2-legacyanswers-"));
const before = process.env.PI2_HOME;
process.env.PI2_HOME = home;
const faux = fauxProvider({ provider: "stand-in", models: [{ id: "m" }] });
const models = createModels();
models.setProvider(faux.provider);
const calls: Call[] = [];
let waiting: ((call: Call) => void) | undefined;
const textOf = (content: unknown) => typeof content === "string" ? content : (content as { text?: string }[]).map((part) => part.text ?? "").join("");
faux.setResponses(Array.from({ length: 100 }, () => ((ctx: { messages: { role: string; content: unknown }[] }, options?: { signal?: AbortSignal }) => new Promise<Reply>((release) => {
	const call = { users: ctx.messages.filter((message) => message.role === "user").map((message) => textOf(message.content)), signal: options?.signal, release };
	if (waiting === undefined) calls.push(call);
	else { const take = waiting; waiting = undefined; take(call); }
})) as never));
const nextCall = () => calls.length > 0 ? Promise.resolve(calls.shift()!) : new Promise<Call>((resolve) => { waiting = resolve; });

const extension = { name: "legacyanswers", tools: [defineTool({ name: "work", description: "A stand-in tool.", parameters: obj({ note: str() }), replay: "safe",
	execute: async ({ note }) => ({ output: [{ type: "text" as const, text: `ran ${note}` }] }) })] };
const registry = createRegistry();
registry.install(extension);
const open = async () => Harness.open(await openNodeSqliteStorage(join(home, "session.sqlite")), { registry, models }, context);
let harness = await open();
const make = () => harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "stand-in", modelId: "m" }, extensions: [extension] } as never }, context);
type Conversation = Awaited<ReturnType<typeof make>>;
const submit = async (conversation: Conversation, draft: SubmissionDraft) => (await conversation.submit(draft, context)).id;
const record = (id: SubmissionId) => harness.commit(async (tx) => tx.submission(id), context) as Promise<Record<string, unknown>>;
const queued = async (conversation: Conversation) => ((await harness.snapshot(InboxDoc, conversation.id, context))?.items ?? []).map((item) => item.id);
const runOf = async (conversation: Conversation) => (await harness.snapshot(LiveDoc, conversation.id, context))?.run?.inputs[0];
const stored = async () => (await harness.snapshot(Wakes, context))!;
const toolUse = () => fauxAssistantMessage([fauxToolCall("work", { note: "work" })], { stopReason: "toolUse" });
const refused = () => fauxAssistantMessage([fauxText("")], { stopReason: "error", errorMessage: "400 invalid request: stand-in refused" });
const followUp = (text: string) => ({ type: "input", content: text, whenBusy: "followUp" }) as const;

/** An answer as `steer` keeps it; `asked`: the run that asked, which every answer steered since #1621 records. */
const answer = (key: string, asked?: number, relayed = `RELAYED-${key}`) => ({
	key, kind: "answer" as const, ref: key, label: `answer ${key}`, ended: "answered", text: `TOLD-${key}`, at: 1,
	relay: { label: `relayed ${key}`, text: relayed, news: { projectId: "none", text: "news" }, ...(asked === undefined ? {} : { submissionId: asked }) },
});
/** What `relayWords` (needs.ts) gave the parent before #1621 for `worker`'s answer: its last paragraph says the run had ended. */
const saidEnded = (worker: number) => `The person answered the question Worker asked in sub-chat ${worker}: “Which tag?”\n\nTheir answer: v2.\n\n` +
	`Worker's run had ended, so it has not been told. To carry on with the answer, continue the sub-chat: delegate with chat: ${worker}.`;
/** The answer as the engine before #1621 steered it (wakes.ts `steer`): no `boundToRun`, and its request id and entry. */
const legacy = (worker: number, key: string): SubmissionDraft => ({ type: "input", content: `TOLD-${key}`, whenBusy: "steer", whenIdle: "reject", requestId: `steer:${worker}:${key}`,
	entry: { kind: WAKE_ENTRY, data: { items: [{ kind: "answer", ref: key, label: `answer ${key}`, ended: "answered" }], steered: true } } });
/** The same answer as `steer` gives it now, bound to the run that accepts it. */
const bound = (worker: number, key: string): SubmissionDraft => ({ ...legacy(worker, key), boundToRun: true } as SubmissionDraft);

/** A worker whose run ends at an error with its legacy steer `key` still queued, and `then` queued after it. */
async function stranded(key: string, then?: SubmissionDraft) {
	const conversation = await make();
	await submit(conversation, followUp(`task ${key}`));
	const call = await nextCall();
	const steer = await submit(conversation, legacy(Number(conversation.id), key));
	const kept = then === undefined ? undefined : await submit(conversation, then);
	call.release(refused());
	await conversation.waitForIdle(context);
	assert.equal((await harness.snapshot(LiveDoc, conversation.id, context))?.run, undefined);
	assert.equal((await record(steer)).status, "queued", "before the fix the steer outlives its run");
	return { conversation, steer, kept };
}
/** A worker in its model call, `call`, with `draft` queued as its steer. */
async function working(key: string, draft: (worker: number, key: string) => SubmissionDraft) {
	const conversation = await make();
	const task = await submit(conversation, followUp(`task ${key}`));
	const call = await nextCall();
	const steer = await submit(conversation, draft(Number(conversation.id), key));
	return { conversation, task, call, steer };
}

/** Close the session, the stand-in calls `cut` answered only once the close has aborted them, and open it again unresumed. */
async function reopen(cut: Call[] = []) {
	const closing = harness.close(context);
	for (const call of cut) {
		const signal = call.signal!;
		if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
		call.release(fauxAssistantMessage("cut off"));
	}
	await closing;
	harness = await open();
}

let polls = 0;
async function until<T>(label: string, check: () => Promise<T | undefined>): Promise<T> {
	for (;;) {
		const value = await check();
		if (value !== undefined) return value;
		if (++polls > 3000) throw new Error(`legacyworkeranswers: never ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}
/** Every commit started before this one has settled (the session runs commits in order), and what each led to. */
const settledAll = async () => {
	for (let round = 0; round < 3; round++) {
		await harness.commit(async () => {}, context);
		await new Promise((resolve) => setImmediate(resolve));
	}
};

const log: string[] = [];
let library: { conversations: Record<string, unknown> } = { conversations: {} };
const engine = { harness: () => harness, context: () => context, library: () => library, busy: () => false,
	// Over budget, so the parent is not run: what is relayed to it waits in its arrived list, where it can be counted.
	overBudget: () => "stand-in budget", broadcast() {}, log: (...words: unknown[]) => log.push(words.join(" ")) } as unknown as Engine;
/** As main.ts starts, after the pass: features start, then their runs, then ready, and only then `resume()`. */
async function start(working: number[]) {
	let ready!: () => void;
	const host = { ready: new Promise<void>((resolve) => { ready = resolve; }), conversations: () => library.conversations } as unknown as Host;
	const feature = wakes(host, engine);
	await feature.start!();
	feature.runsChanged!(new Set(working));
	ready();
	harness.resume();
	return feature;
}
const withdrawn = () => log.filter((line) => line.endsWith("with no run proven to have asked it: withdrawn")).length;
const relayedTexts = async (parent: number) => ((await stored()).arrived[String(parent)] ?? []).map((item) => item.text);
const guard = setTimeout(() => { console.error("legacyworkeranswers: no progress for 60 s"); process.exit(2); }, 60_000);

try {
	// An ordinary start reads the one document and withdraws nothing.
	await withdrawLegacyAnswers(engine);
	assert.equal(log.length, 0);
	harness.resume();
	const parent = await make();
	const P = Number(parent.id);
	// Stranded, with an unrelated follow-up queued behind it, which stays.
	const lone = await stranded("w", followUp("KEPT"));
	assert.deepEqual(await queued(lone.conversation), [lone.steer, lone.kept]);
	// Stranded, and withdrawn by the last engine, which stopped before it relayed: the next start relays it.
	const cut = await stranded("c");
	assert.equal(await harness.abortSubmission(cut.steer, context, cut.conversation.id), "aborted");
	// Stranded, but its kept answer records the run that asked: not from before #1621, so not this pass's.
	const recorded = await stranded("s");
	// Placed before its run was stopped: a model read it, so it is never relayed, though it ended unanswered.
	const placed = await make();
	await submit(placed, followUp("task p"));
	const first = await nextCall();
	const placedSteer = await submit(placed, legacy(Number(placed.id), "p"));
	first.release(toolUse());
	const second = await nextCall();
	assert.equal(second.users.at(-1), "TOLD-p");
	const stopping = placed.abort(context);
	second.release(fauxAssistantMessage("late"));
	await stopping;
	await placed.waitForIdle(context);
	assert.notEqual((await record(placedSteer)).entry, undefined);
	// An ordinary steer, with no steer request id or mark, kept under `steered` by mistake: no proof, left queued.
	const plainWorker = await make();
	await submit(plainWorker, followUp("task o"));
	const plainCall = await nextCall();
	const plain = await submit(plainWorker, { type: "input", content: "TOLD-o", whenBusy: "steer" });
	plainCall.release(refused());
	await plainWorker.waitForIdle(context);
	assert.equal((await record(plain)).status, "queued");
	// In its model call as the last engine stopped, its legacy steer queued: the run that goes on is not proven to have
	// asked it, so it is withdrawn before the run can reach its next boundary.
	const live = await working("l", legacy);
	// The control: in its model call with an answer steered as now, bound to the run that asked it. It stays the run's.
	const held = await working("b", bound);
	const heldItem = (await harness.snapshot(InboxDoc, held.conversation.id, context))?.items[0];
	assert.ok(heldItem?.mode === "steer" && heldItem.boundRun === held.task, "bound to the run that accepted it");

	const workers = { w: lone.conversation, c: cut.conversation, s: recorded.conversation, p: placed, o: plainWorker, l: live.conversation, b: held.conversation };
	const steers = { w: lone.steer, c: cut.steer, s: recorded.steer, p: placedSteer, o: plain, l: live.steer, b: held.steer };
	const asked: Partial<Record<keyof typeof workers, number>> = { s: Number(recorded.steer), b: Number(held.task) };
	await harness.commit(async (tx) => {
		const { conversations } = await tx.doc(Library);
		conversations[String(P)] = { title: "parent", createdAt: 1, updatedAt: 1 } as never;
		const doc = await tx.doc(Wakes);
		doc.steered = {};
		for (const [key, worker] of Object.entries(workers)) {
			conversations[String(worker.id)] = { title: `worker ${key}`, createdAt: 1, updatedAt: 1, parent: P } as never;
			// As the engine before #1621 kept it, with no `at`; the recorded and bound ones as now.
			// The live run's, kept in the words pi² wrote before #1621, which say its run had ended.
			const words = key === "l" ? saidEnded(Number(worker.id)) : undefined;
			doc.steered[String(steers[key as keyof typeof steers])] = { conversationId: Number(worker.id), items: [answer(key, asked[key as keyof typeof asked], words)] };
		}
	}, context);
	// Its run may still be going, so a note says so after those words, which stay as they were, the person's answer
	// and how to continue included; the other unproven answers' own text is not touched.
	const L = Number(live.conversation.id);
	const relayedL = `${saidEnded(L)}\n\n(pi² cannot tell which run of sub-chat ${L} asked this, so that run may not have ended: check whether the sub-chat is still working before you continue it.)`;
	const relayedAll = ["RELAYED-c", relayedL, "RELAYED-w"].sort();
	library = (await harness.snapshot(Library, context)) as typeof library;

	// The last engine stops while two runs wait on the model; this one opens the file and runs nothing yet.
	await reopen([live.call, held.call]);
	assert.equal(await runOf(live.conversation), live.task, "the run the last engine left is still there to go on");
	assert.equal(await runOf(held.conversation), held.task);

	// A commit that fails stops the pass, and so the start: nothing is withdrawn, and nothing scheduled meanwhile.
	const failing = new Proxy(harness, { get(target, name) {
		if (name === "abortSubmission") return async () => { throw new Error("stand-in storage failure"); };
		const value = Reflect.get(target, name, target);
		return typeof value === "function" ? value.bind(target) : value;
	} });
	await assert.rejects(withdrawLegacyAnswers({ ...engine, harness: () => failing } as Engine), /stand-in storage failure/);
	assert.equal((await record(lone.steer)).status, "queued");
	assert.equal((await record(live.steer)).status, "queued");

	// The pass, before any feature starts or anything resumes: both legacy steers still queued are withdrawn, the live
	// run's too; nothing else is touched, and no model is called.
	await withdrawLegacyAnswers(engine);
	assert.equal(withdrawn(), 2, "the stranded steer and the live run's");
	for (const id of [lone.steer, live.steer]) {
		const settled = await record(id);
		assert.equal(settled.status, "unanswered");
		assert.equal(settled.reason, "aborted");
		assert.equal(settled.entry, undefined);
	}
	assert.deepEqual(await queued(live.conversation), [], "withdrawn from the queue before the run can go on");
	assert.deepEqual(await queued(lone.conversation), [lone.kept], "the unrelated follow-up stays queued");
	assert.deepEqual(await queued(held.conversation), [held.steer], "the bound steer stays its run's");
	assert.deepEqual(await queued(plainWorker), [plain], "no proof, so the ordinary steer is left as it was");
	assert.deepEqual(await queued(recorded.conversation), [recorded.steer], "its asker is recorded, so it is not from before #1621");
	assert.equal((await record(held.steer)).status, "queued");
	assert.equal(calls.length + (waiting === undefined ? 0 : 1), 0, "nothing ran");

	// A crash between the withdrawal and the relay: the next start finds nothing more to withdraw, and relays them.
	await reopen();
	await withdrawLegacyAnswers(engine);
	assert.equal(withdrawn(), 2);
	const one = await start([Number(live.conversation.id), Number(held.conversation.id)]);
	const texts = await until("relayed all three", async () => {
		const now = await relayedTexts(P);
		return now.length >= 3 ? now : undefined;
	});
	assert.deepEqual([...texts].sort(), relayedAll, "each withdrawn answer goes to the parent once, in the relay's words");
	assert.ok(!(await stored()).arrived[String(P)]!.some((item) => item.relay !== undefined), "the relay's private fields stay behind");

	// The two runs go on from their cut-off calls. At their next boundary the bound steer is placed in its run, once;
	// the live run, which would have taken its legacy steer there, gets nothing.
	const resumed = new Map<string, Call>();
	for (let each = 0; each < 2; each++) {
		const call = await nextCall();
		resumed.set(call.users[0]!, call);
	}
	assert.deepEqual(resumed.get("task l")?.users, ["task l"], "the cut-off call is made again");
	assert.deepEqual(resumed.get("task b")?.users, ["task b"]);
	resumed.get("task l")!.release(toolUse());
	resumed.get("task b")!.release(toolUse());
	const after = new Map<string, Call>();
	for (let each = 0; each < 2; each++) {
		const call = await nextCall();
		after.set(call.users[0]!, call);
	}
	assert.ok(!after.get("task l")!.users.includes("TOLD-l"), "the live run never takes the withdrawn answer");
	assert.equal(after.get("task b")!.users.at(-1), "TOLD-b");
	assert.equal(after.get("task b")!.users.filter((text) => text === "TOLD-b").length, 1);
	after.get("task l")!.release(fauxAssistantMessage("done"));
	after.get("task b")!.release(fauxAssistantMessage("done"));
	// The handles made before the restarts belong to the closed session: wait through this one.
	await (await harness.conversation(live.conversation.id, context))!.waitForIdle(context);
	await (await harness.conversation(held.conversation.id, context))!.waitForIdle(context);
	assert.equal((await record(held.steer)).status, "done");
	await until("the placed steers forgotten", async () => {
		const kept = (await stored()).steered ?? {};
		return kept[String(placedSteer)] === undefined && kept[String(held.steer)] === undefined ? true : undefined;
	});
	await settledAll();
	assert.deepEqual(Object.keys((await stored()).steered ?? {}).sort(), [String(plain), String(recorded.steer)].sort());
	assert.deepEqual([...(await relayedTexts(P))].sort(), relayedAll);
	one.runsChanged!(new Set());
	await settledAll();
	assert.equal((await record(lone.kept!)).status, "queued");
	assert.equal((await record(plain)).status, "queued");
	assert.equal((await record(recorded.steer)).status, "queued");

	// Restart on the same file: nothing is withdrawn or relayed twice, and what was left stays as it was.
	await reopen();
	await withdrawLegacyAnswers(engine);
	const two = await start([]);
	two.runsChanged!(new Set());
	await settledAll();
	await settledAll();
	assert.equal(withdrawn(), 2);
	assert.deepEqual([...(await relayedTexts(P))].sort(), relayedAll, "relayed once across the restarts");
	assert.deepEqual(Object.keys((await stored()).steered ?? {}).sort(), [String(plain), String(recorded.steer)].sort());
	assert.deepEqual(await queued(lone.conversation), [lone.kept]);
	assert.deepEqual(await queued(plainWorker), [plain]);
	assert.deepEqual(await queued(recorded.conversation), [recorded.steer]);
	assert.equal(calls.length, 0, "no run started for any worker or the parent");
	console.log("legacyworkeranswers: ok");
} catch (error) {
	// Printed before closing: a harness with a run still waiting on the stand-in model cannot close.
	console.error(error);
	process.exitCode = 1;
	throw error;
} finally {
	clearTimeout(guard);
	await harness.close(context);
	if (before === undefined) delete process.env.PI2_HOME;
	else process.env.PI2_HOME = before;
	rmSync(home, { recursive: true, force: true });
}
