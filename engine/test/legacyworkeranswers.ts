// A worker's answer steered by an engine from before #1621, left queued when the run it steered ended at an error with
// no run to take it (#1621). The wakes feature withdraws exactly such a steer, proved in one commit, and relays its
// answer to the worker's parent once, across a restart; it leaves a placed steer, a steer of a run still going, an
// ordinary steer and an unrelated follow-up as they were. A real SQLite harness in a throwaway folder and pi-ai's faux
// model, whose every call waits for this file to answer it; the feature runs on a stand-in engine. No providers,
// sockets, Keychain or pi² engine, and nothing imports main.ts.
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
import { WAKE_ENTRY, Wakes, wakes } from "../src/wakes.ts";

type Reply = ReturnType<typeof fauxAssistantMessage>;
type Call = { users: string[]; release: (message: Reply) => void };
const home = mkdtempSync(join(tmpdir(), "pi2-legacyanswers-"));
const before = process.env.PI2_HOME;
process.env.PI2_HOME = home;
const faux = fauxProvider({ provider: "stand-in", models: [{ id: "m" }] });
const models = createModels();
models.setProvider(faux.provider);
const calls: Call[] = [];
let waiting: ((call: Call) => void) | undefined;
const textOf = (content: unknown) => typeof content === "string" ? content : (content as { text?: string }[]).map((part) => part.text ?? "").join("");
faux.setResponses(Array.from({ length: 100 }, () => ((ctx: { messages: { role: string; content: unknown }[] }) => new Promise<Reply>((release) => {
	const call = { users: ctx.messages.filter((message) => message.role === "user").map((message) => textOf(message.content)), release };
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
harness.resume();
const make = () => harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "stand-in", modelId: "m" }, extensions: [extension] } as never }, context);
type Conversation = Awaited<ReturnType<typeof make>>;
const submit = async (conversation: Conversation, draft: SubmissionDraft) => (await conversation.submit(draft, context)).id;
const record = (id: SubmissionId) => harness.commit(async (tx) => tx.submission(id), context) as Promise<Record<string, unknown>>;
const queued = async (conversation: Conversation) => ((await harness.snapshot(InboxDoc, conversation.id, context))?.items ?? []).map((item) => item.id);
const stored = async () => (await harness.snapshot(Wakes, context))!;
const toolUse = () => fauxAssistantMessage([fauxToolCall("work", { note: "work" })], { stopReason: "toolUse" });
const refused = () => fauxAssistantMessage([fauxText("")], { stopReason: "error", errorMessage: "400 invalid request: stand-in refused" });
const followUp = (text: string) => ({ type: "input", content: text, whenBusy: "followUp" }) as const;

/** The answer as the engine before #1621 steered it (wakes.ts `steer`): no `boundToRun`, and its request id and entry. */
const answer = (key: string) => ({
	key, kind: "answer" as const, ref: key, label: `answer ${key}`, ended: "answered", text: `TOLD-${key}`, at: 1,
	relay: { label: `relayed ${key}`, text: `RELAYED-${key}`, news: { projectId: "none", text: "news" } },
});
const legacy = (worker: number, key: string): SubmissionDraft => ({ type: "input", content: `TOLD-${key}`, whenBusy: "steer", whenIdle: "reject", requestId: `steer:${worker}:${key}`,
	entry: { kind: WAKE_ENTRY, data: { items: [{ kind: "answer", ref: key, label: `answer ${key}`, ended: "answered" }], steered: true } } });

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
function start() {
	let ready!: () => void;
	const host = { ready: new Promise<void>((resolve) => { ready = resolve; }), conversations: () => library.conversations } as unknown as Host;
	// Over budget, so the parent is not run: what is relayed to it waits in its arrived list, where it can be counted.
	const feature = wakes(host, { harness: () => harness, context: () => context, library: () => library, busy: () => false,
		overBudget: () => "stand-in budget", broadcast() {}, log: (...words: unknown[]) => log.push(words.join(" ")) } as unknown as Engine);
	return { feature, ready };
}
const withdrawn = () => log.filter((line) => line.endsWith("with no run to take it: withdrawn")).length;
const relayedTexts = async (parent: number) => ((await stored()).arrived[String(parent)] ?? []).map((item) => item.text);
const guard = setTimeout(() => { console.error("legacyworkeranswers: no progress for 60 s"); process.exit(2); }, 60_000);

try {
	const parent = await make();
	const P = Number(parent.id);
	// Stranded, with an unrelated follow-up queued behind it, which stays.
	const lone = await stranded("w", followUp("KEPT"));
	assert.deepEqual(await queued(lone.conversation), [lone.steer, lone.kept]);
	// Stranded, and withdrawn by the last engine, which stopped before it relayed: the next start relays it.
	const cut = await stranded("c");
	assert.equal(await harness.abortSubmission(cut.steer, context, cut.conversation.id), "aborted");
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
	// A run still going with its legacy steer queued: not withdrawn; the run takes it at its next boundary.
	const live = await make();
	await submit(live, followUp("task l"));
	const liveCall = await nextCall();
	const liveSteer = await submit(live, legacy(Number(live.id), "l"));
	// A run still going at the start that then ends at an error without taking its legacy steer: withdrawn once it has.
	const ends = await make();
	await submit(ends, followUp("task e"));
	const endsCall = await nextCall();
	const endsSteer = await submit(ends, legacy(Number(ends.id), "e"));

	const workers = { w: lone.conversation, c: cut.conversation, p: placed, o: plainWorker, l: live, e: ends };
	const steers = { w: lone.steer, c: cut.steer, p: placedSteer, o: plain, l: liveSteer, e: endsSteer };
	await harness.commit(async (tx) => {
		const { conversations } = await tx.doc(Library);
		conversations[String(P)] = { title: "parent", createdAt: 1, updatedAt: 1 } as never;
		const doc = await tx.doc(Wakes);
		doc.steered = {};
		for (const [key, worker] of Object.entries(workers)) {
			conversations[String(worker.id)] = { title: `worker ${key}`, createdAt: 1, updatedAt: 1, parent: P } as never;
			// As the engine before #1621 kept it: no `at`.
			doc.steered[String(steers[key as keyof typeof steers])] = { conversationId: Number(worker.id), items: [answer(key)] };
		}
	}, context);
	library = (await harness.snapshot(Library, context)) as typeof library;

	// Start as main.ts does: features start, then their runs (the live worker is working), then ready.
	const one = start();
	await one.feature.start!();
	one.feature.runsChanged!(new Set([Number(live.id), Number(ends.id)]));
	one.ready();
	const texts = await until("relayed both", async () => {
		const now = await relayedTexts(P);
		return now.length >= 2 ? now : undefined;
	});
	assert.deepEqual([...texts].sort(), ["RELAYED-c", "RELAYED-w"], "each stranded answer goes to the parent once, in the relay's words");
	assert.ok(!(await stored()).arrived[String(P)]!.some((item) => item.relay !== undefined), "the relay's private fields stay behind");
	assert.equal(withdrawn(), 1, "only the steer still queued is withdrawn");
	const loneSettled = await record(lone.steer);
	assert.equal(loneSettled.status, "unanswered");
	assert.equal(loneSettled.reason, "aborted");
	assert.equal(loneSettled.entry, undefined);
	assert.deepEqual(await queued(lone.conversation), [lone.kept], "the unrelated follow-up stays queued");
	assert.equal((await record(lone.kept!)).status, "queued");
	await until("the placed steer forgotten", async () => (await stored()).steered?.[String(placedSteer)] === undefined ? true : undefined);
	assert.deepEqual(Object.keys((await stored()).steered ?? {}).sort(), [String(plain), String(liveSteer), String(endsSteer)].sort());
	assert.deepEqual(await queued(plainWorker), [plain], "no proof, so the ordinary steer is left as it was");
	assert.equal((await record(liveSteer)).status, "queued", "a run is going, so its steer is left to it");

	// Handled again: runs change with nothing working, and nothing more is withdrawn or relayed. The runs still going
	// show in their live document, whatever the working set says.
	one.feature.runsChanged!(new Set());
	one.feature.runsChanged!(new Set());
	await settledAll();
	assert.equal(withdrawn(), 1);
	assert.equal((await relayedTexts(P)).length, 2);
	assert.equal((await record(liveSteer)).status, "queued");
	assert.equal((await record(endsSteer)).status, "queued");
	assert.equal((await record(plain)).status, "queued");

	// The run that ends at an error leaves its steer queued; once its run has ended, it is withdrawn and relayed once.
	endsCall.release(refused());
	await ends.waitForIdle(context);
	one.feature.runsChanged!(new Set([Number(live.id)]));
	one.feature.runsChanged!(new Set([Number(live.id)]));
	await until("relayed the ended run's answer", async () => (await relayedTexts(P)).length >= 3 ? true : undefined);
	await settledAll();
	assert.equal(withdrawn(), 2);
	assert.deepEqual([...(await relayedTexts(P))].sort(), ["RELAYED-c", "RELAYED-e", "RELAYED-w"]);
	assert.deepEqual(await queued(ends), []);

	// The live run takes its steer at its next boundary; placed, it is forgotten and never relayed.
	liveCall.release(toolUse());
	const liveNext = await nextCall();
	assert.equal(liveNext.users.at(-1), "TOLD-l");
	liveNext.release(fauxAssistantMessage("done"));
	await live.waitForIdle(context);
	await until("the live steer forgotten", async () => (await stored()).steered?.[String(liveSteer)] === undefined ? true : undefined);
	assert.equal((await record(liveSteer)).status, "done");
	assert.deepEqual([...(await relayedTexts(P))].sort(), ["RELAYED-c", "RELAYED-e", "RELAYED-w"]);

	// Restart on the same file: nothing is withdrawn or relayed twice, and what was left stays as it was.
	await harness.close(context);
	harness = await open();
	const two = start();
	await two.feature.start!();
	two.feature.runsChanged!(new Set());
	two.ready();
	await settledAll();
	await settledAll();
	assert.equal(withdrawn(), 2);
	assert.deepEqual([...(await relayedTexts(P))].sort(), ["RELAYED-c", "RELAYED-e", "RELAYED-w"], "relayed once across the restart");
	assert.deepEqual(Object.keys((await stored()).steered ?? {}), [String(plain)]);
	assert.deepEqual(await queued(lone.conversation), [lone.kept]);
	assert.deepEqual(await queued(plainWorker), [plain]);
	assert.equal(calls.length, 0, "no run started for any worker or the parent");
	console.log("legacyworkeranswers: ok");
} catch (error) {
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
