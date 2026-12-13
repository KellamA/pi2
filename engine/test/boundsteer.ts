// A run-bound steer (#1621; engine/scripts/patch-inputs.ts): an input submitted with `boundToRun` steers the run that
// accepted it at a boundary within that run, and never another: when the run ends first it settles unanswered with no
// entry, in the commit that ends it. A real SQLite harness in a throwaway folder and pi-ai's faux model, whose every
// call waits for this file to answer it; no providers, sockets, Keychain or pi² engine. pi² opts in only for a worker's
// answer (engine/src/wakes.ts, `steer`), which legacyworkeranswers.ts and workerquestions.ts check; this is the patch.
// The last cases close the session while a bound steer waits and open it again from the same SQLite file, with and
// without the host's `checkQueuedInput` hook.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineTool, Harness, InboxDoc, LiveDoc, type HarnessSettings, type SubmissionDraft, type SubmissionId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";

type Reply = ReturnType<typeof fauxAssistantMessage>;
type Call = { users: string[]; signal?: AbortSignal; release: (message: Reply) => void };
const home = mkdtempSync(join(tmpdir(), "pi2-boundsteer-"));
const faux = fauxProvider({ provider: "stand-in", models: [{ id: "m" }] });
const models = createModels();
models.setProvider(faux.provider);
const calls: Call[] = [];
let waiting: ((call: Call) => void) | undefined;
const textOf = (content: unknown) => typeof content === "string" ? content : (content as { text?: string }[]).map((part) => part.text ?? "").join("");
faux.setResponses(Array.from({ length: 200 }, () => ((ctx: { messages: { role: string; content: unknown }[] }, options?: { signal?: AbortSignal }) => new Promise<Reply>((release) => {
	const call = { users: ctx.messages.filter((message) => message.role === "user").map((message) => textOf(message.content)), signal: options?.signal, release };
	if (waiting === undefined) calls.push(call);
	else { const take = waiting; waiting = undefined; take(call); }
})) as never));
const nextCall = () => calls.length > 0 ? Promise.resolve(calls.shift()!) : new Promise<Call>((resolve) => { waiting = resolve; });

const tool = (name: string, terminate: boolean) => defineTool({ name, description: "A stand-in tool.", parameters: obj({ note: str() }), replay: "safe",
	execute: async ({ note }) => ({ output: [{ type: "text" as const, text: `ran ${note}` }], ...(terminate ? { control: { terminate: true } } : {}) }) });
const extension = { name: "boundsteer", tools: [tool("work", false), tool("finish", true)] };
const registry = createRegistry();
registry.install(extension);
// Holds what was not the person's while `holding`, as pi²'s project limits do through `checkQueuedInput`.
let holding = false;
const settings: HarnessSettings = { checkQueuedInput: async (_tx, _id, origin) => !(holding && origin?.person === false) };
const open = async (chosen: HarnessSettings) => Harness.open(await openNodeSqliteStorage(join(home, "session.sqlite")), { registry, models, settings: chosen }, context);
let harness = await open(settings);
const model = { provider: "stand-in", modelId: "m" };
let made = 0;
const make = (maxTurns?: number) => (made++, harness).createConversation({ ownership: { kind: "ownerless" },
	agent: { model, extensions: [extension], ...(maxTurns === undefined ? {} : { maxTurns }) } as never }, context);
type Conversation = Awaited<ReturnType<typeof make>>;

const automatic = { person: false };
const bound = (text: string, origin?: typeof automatic) => ({ type: "input", content: text, entry: { kind: "pi2.wake", data: {} },
	whenBusy: "steer", whenIdle: "reject", boundToRun: true, ...(origin === undefined ? {} : { inputOrigin: origin }) }) as const;
const steer = (text: string, origin?: typeof automatic) => ({ type: "input", content: text, whenBusy: "steer", ...(origin === undefined ? {} : { inputOrigin: origin }) }) as const;
const followUp = (text: string) => ({ type: "input", content: text, whenBusy: "followUp" }) as const;
const submit = async (conversation: Conversation, draft: SubmissionDraft) => (await conversation.submit(draft, context)).id;
const record = (id: SubmissionId) => harness.commit(async (tx) => tx.submission(id), context) as Promise<Record<string, unknown>>;
const toolUse = (name = "work") => fauxAssistantMessage([fauxToolCall(name, { note: name })], { stopReason: "toolUse" });

/** The answer settled it with no entry, so no model ever read it. */
async function ended(id: SubmissionId, reason = "run_ended") {
	const settled = await record(id);
	assert.equal(settled.status, "unanswered");
	assert.equal(settled.reason, reason);
	assert.equal(settled.entry, undefined);
}
/** The conversation goes idle with no further model call. */
async function idle(conversation: Conversation) {
	const first = await Promise.race([conversation.waitForIdle(context).then(() => "idle"), nextCall().then((call) => call)]);
	assert.equal(first, "idle", "no run may start");
	waiting = undefined;
	assert.equal((await harness.snapshot(LiveDoc, conversation.id, context))?.run, undefined);
}
const queued = async (conversation: Conversation) => ((await harness.snapshot(InboxDoc, conversation.id, context))?.items ?? []).map((item) => item.id);
const runOf = async (conversation: Conversation) => (await harness.snapshot(LiveDoc, conversation.id, context))?.run?.inputs[0];
/** Has the bound steer `id` name another run than the one it was accepted into, as a stale stored item would. */
const rebind = (conversation: Conversation, id: SubmissionId) => harness.commit(async (tx) => {
	const item = (await tx.doc(InboxDoc, conversation.id)).items.find((queuedItem) => queuedItem.id === id);
	assert.ok(item !== undefined && item.mode === "steer" && typeof item.boundRun === "number");
	item.boundRun = (item.boundRun + 1000) as SubmissionId;
}, context);

/**
 * Close the session while `call` waits on the stand-in model and open it again with `next`. The call is answered only
 * once the close has aborted it, so the answer is never taken and the run's task is written back to go on.
 */
async function restartDuring(call: Call, conversation: Conversation, next: HarnessSettings) {
	assert.ok(call.signal !== undefined, "the stand-in model is given the call's signal");
	const closing = harness.close(context);
	const signal = call.signal;
	if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
	call.release(fauxAssistantMessage("cut off"));
	await closing;
	harness = await open(next);
	harness.resume(); // as the engine does once it has opened the session: go on with the runs it left
	const reopened = await harness.conversation(conversation.id, context);
	assert.ok(reopened !== undefined);
	return reopened as Conversation;
}

/** A bound steer stored when the session restarts is still its run's alone: placed by it, once, or ended with it. */
async function restarts(label: string, next: HarnessSettings) {
	// Placed: the run it was bound to goes on after the restart and takes it at its next boundary, exactly once; a stored
	// bound steer naming another run is not placed with it, and ends at that boundary with no entry.
	{
		const conversation = await make();
		const task = await submit(conversation, followUp(`${label} task`));
		const call = await nextCall();
		const answer = await submit(conversation, bound(`${label}-KEPT`));
		const stale = await submit(conversation, bound(`${label}-STALE`));
		await rebind(conversation, stale);
		assert.equal(await runOf(conversation), task);
		const resumed = await restartDuring(call, conversation, next);
		assert.equal(await runOf(resumed), task, "the same run goes on");
		assert.deepEqual(await queued(resumed), [answer, stale]);
		assert.equal((await record(answer)).status, "queued");
		const again = await nextCall();
		assert.deepEqual(again.users, [`${label} task`], "the cut-off call is made again, with nothing placed yet");
		again.release(toolUse());
		const second = await nextCall();
		assert.equal(second.users.at(-1), `${label}-KEPT`);
		assert.equal(second.users.filter((text) => text === `${label}-KEPT`).length, 1);
		assert.ok(!second.users.includes(`${label}-STALE`));
		assert.equal((await record(answer)).status, "placed");
		await ended(stale);
		assert.deepEqual(await queued(resumed), []);
		second.release(fauxAssistantMessage("done"));
		await idle(resumed);
		const placed = await record(answer);
		assert.equal(placed.status, "done");
		assert.notEqual(placed.entry, undefined);
		await ended(stale);
	}
	// Not taken: the resumed run answers with no boundary in between, so the steer ends with it, with no entry, and
	// neither starts a run nor joins the person's next one.
	{
		const conversation = await make();
		const task = await submit(conversation, followUp(`${label} task`));
		const call = await nextCall();
		const answer = await submit(conversation, bound(`${label}-LOST`));
		const resumed = await restartDuring(call, conversation, next);
		assert.equal(await runOf(resumed), task);
		assert.deepEqual(await queued(resumed), [answer]);
		const again = await nextCall();
		assert.ok(!again.users.includes(`${label}-LOST`));
		again.release(fauxAssistantMessage("done"));
		await idle(resumed);
		await ended(answer);
		assert.deepEqual(await queued(resumed), []);
		await submit(resumed, followUp(`${label} next`));
		const after = await nextCall();
		assert.ok(!after.users.includes(`${label}-LOST`), "no later run takes it");
		after.release(fauxAssistantMessage("ok"));
		await resumed.waitForIdle(context);
		await ended(answer);
	}
}
const guard = setTimeout(() => { console.error(`boundsteer: no progress for 60 s, in case ${made}`); process.exit(2); }, 60_000);

try {
	// Red case 1: a bound steer queued during the run's last model call never starts another run.
	{
		const conversation = await make();
		await submit(conversation, followUp("task one"));
		const call = await nextCall();
		const answer = await submit(conversation, bound("ANSWER-LAST"));
		assert.equal((await record(answer)).status, "queued");
		call.release(fauxAssistantMessage("done"));
		await idle(conversation);
		await ended(answer);
		assert.deepEqual(await queued(conversation), []);
		// Idle, or without the steer's settings, it is refused before anything is written.
		await assert.rejects(conversation.submit(bound("LATE"), context), (error: Error) => error.constructor.name === "ConversationIdle");
		await assert.rejects(conversation.submit({ ...bound("WRONG"), whenBusy: "followUp" }, context), TypeError);
		await submit(conversation, followUp("person's next"));
		const next = await nextCall();
		assert.ok(!next.users.some((text) => text.includes("ANSWER") || text.includes("LATE") || text.includes("WRONG")), "no stranded answer");
		next.release(fauxAssistantMessage("ok"));
		await conversation.waitForIdle(context);
	}

	// Control: an ordinary steer queued at the same point starts the next run with it, as before.
	{
		const conversation = await make();
		await submit(conversation, followUp("task"));
		const call = await nextCall();
		const plain = await submit(conversation, steer("PLAIN-STEER"));
		call.release(fauxAssistantMessage("done"));
		const next = await nextCall();
		assert.equal(next.users.at(-1), "PLAIN-STEER");
		next.release(fauxAssistantMessage("ok"));
		await conversation.waitForIdle(context);
		assert.equal((await record(plain)).status, "done");
	}

	// Mixed, at intermediate boundaries: bound and ordinary steers placed one at a time in order, the follow-up at the end;
	// the bound steer the run did not reach ends with it and does not join the follow-up's run.
	{
		const conversation = await make();
		await submit(conversation, followUp("task"));
		const first = await nextCall();
		const follow = await submit(conversation, followUp("FOLLOW"));
		const one = await submit(conversation, bound("BOUND-1"));
		const plain = await submit(conversation, steer("STEER"));
		const two = await submit(conversation, bound("BOUND-2"));
		first.release(toolUse());
		const second = await nextCall();
		assert.equal(second.users.at(-1), "BOUND-1");
		assert.ok(!second.users.includes("STEER") && !second.users.includes("FOLLOW"));
		assert.equal((await record(one)).status, "placed");
		second.release(toolUse());
		const third = await nextCall();
		assert.equal(third.users.at(-1), "STEER");
		assert.ok(!third.users.includes("BOUND-2"));
		third.release(fauxAssistantMessage("answered"));
		const following = await nextCall();
		assert.equal(following.users.at(-1), "FOLLOW");
		assert.ok(!following.users.includes("BOUND-2"));
		await ended(two);
		assert.equal((await record(one)).status, "done");
		assert.equal((await record(plain)).status, "done");
		following.release(fauxAssistantMessage("ok"));
		await conversation.waitForIdle(context);
		assert.equal((await record(follow)).status, "done");
	}

	// Red case 2: a run that fails at its turn limit, kept queue or not, takes its bound steer with it; Continue does not
	// bring it back.
	{
		const conversation = await make(1);
		await submit(conversation, followUp("task"));
		const call = await nextCall();
		const answer = await submit(conversation, bound("ANSWER-LIMIT"));
		call.release(toolUse());
		await idle(conversation);
		assert.equal((await harness.snapshot(LiveDoc, conversation.id, context))?.runFailure?.reason, "turn_limit");
		await ended(answer);
		assert.deepEqual(await queued(conversation), []);
		await submit(conversation, { type: "continue" });
		const next = await nextCall();
		assert.ok(!next.users.includes("ANSWER-LIMIT"));
		next.release(fauxAssistantMessage("ok"));
		await conversation.waitForIdle(context);
	}

	// A model error: the bound steer ends with the run while an ordinary follow-up stays kept for the person's next input.
	{
		const conversation = await make();
		await submit(conversation, followUp("task"));
		const call = await nextCall();
		const answer = await submit(conversation, bound("ANSWER-ERROR"));
		const kept = await submit(conversation, followUp("KEPT"));
		call.release(fauxAssistantMessage([fauxText("")], { stopReason: "error", errorMessage: "400 invalid request: stand-in refused" }));
		await idle(conversation);
		await ended(answer);
		assert.deepEqual(await queued(conversation), [kept]);
		await submit(conversation, followUp("NEW"));
		// One follow-up at a time: the kept one runs first, then the new one.
		const next = await nextCall();
		assert.equal(next.users.at(-1), "KEPT");
		assert.ok(!next.users.includes("ANSWER-ERROR"));
		next.release(fauxAssistantMessage("ok"));
		const last = await nextCall();
		assert.equal(last.users.at(-1), "NEW");
		assert.ok(!last.users.includes("ANSWER-ERROR"));
		last.release(fauxAssistantMessage("ok"));
		await conversation.waitForIdle(context);
	}

	// Held: a held bound steer is not placed, and ends with its run; a held ordinary steer stays queued for later.
	{
		holding = true;
		const conversation = await make();
		await submit(conversation, followUp("task"));
		const call = await nextCall();
		const answer = await submit(conversation, bound("HELD-BOUND", automatic));
		const plain = await submit(conversation, steer("HELD-STEER", automatic));
		call.release(toolUse());
		const second = await nextCall();
		assert.ok(!second.users.includes("HELD-BOUND") && !second.users.includes("HELD-STEER"));
		assert.equal((await record(answer)).status, "queued");
		second.release(fauxAssistantMessage("done"));
		await idle(conversation);
		await ended(answer);
		assert.deepEqual(await queued(conversation), [plain]);
		holding = false;
		await submit(conversation, followUp("NEW"));
		const next = await nextCall();
		assert.ok(next.users.includes("HELD-STEER") && !next.users.includes("HELD-BOUND"));
		next.release(fauxAssistantMessage("ok"));
		await conversation.waitForIdle(context);
	}

	// Terminal boundaries: a round that terminates the run, and Stop.
	{
		const conversation = await make();
		await submit(conversation, followUp("task"));
		const call = await nextCall();
		const answer = await submit(conversation, bound("ANSWER-TERMINATE"));
		call.release(toolUse("finish"));
		await idle(conversation);
		await ended(answer);
	}
	{
		const conversation = await make();
		await submit(conversation, followUp("task"));
		const call = await nextCall();
		const answer = await submit(conversation, bound("ANSWER-STOP"));
		// The stand-in model does not hear the abort, so it is answered while Stop waits for the run to end.
		const stopping = conversation.abort(context);
		call.release(fauxAssistantMessage("late"));
		await stopping;
		await conversation.waitForIdle(context);
		const settled = await record(answer);
		assert.equal(settled.status, "unanswered");
		assert.equal(settled.entry, undefined);
		assert.deepEqual(await queued(conversation), []);
	}

	// A bound steer that names another run is not placed in this one, and ends at its first boundary.
	{
		const conversation = await make();
		await submit(conversation, followUp("task"));
		const call = await nextCall();
		const answer = await submit(conversation, bound("ANSWER-WRONG-RUN"));
		await rebind(conversation, answer);
		call.release(toolUse());
		const second = await nextCall();
		assert.ok(!second.users.includes("ANSWER-WRONG-RUN"));
		await ended(answer);
		second.release(fauxAssistantMessage("ok"));
		await conversation.waitForIdle(context);
	}

	// Restarts, with the hook, then as a control with none: the boundary's own placement, which no case above reaches.
	await restarts("HOOKED", settings);
	await harness.close(context);
	harness = await open({});
	await restarts("PLAIN", {});
	// Without the hook, a bound steer is placed within its run as with it, and ends with a run that ends first. `holding`
	// is on and the steers are not the person's, so their placement shows that no hook was asked.
	{
		holding = true;
		const conversation = await make();
		await submit(conversation, followUp("task"));
		const first = await nextCall();
		const one = await submit(conversation, bound("PLAIN-BOUND-1", automatic));
		const two = await submit(conversation, bound("PLAIN-BOUND-2", automatic));
		first.release(toolUse());
		const second = await nextCall();
		assert.equal(second.users.at(-1), "PLAIN-BOUND-1");
		assert.ok(!second.users.includes("PLAIN-BOUND-2"), "one steer a boundary");
		second.release(fauxAssistantMessage("done"));
		await idle(conversation);
		assert.equal((await record(one)).status, "done");
		await ended(two);
		assert.deepEqual(await queued(conversation), []);
		holding = false;
	}
	console.log("boundsteer: ok");
} catch (error) {
	// Printed before closing: a harness with a run still waiting on the stand-in model cannot close.
	console.error(error);
	process.exitCode = 1;
	throw error;
} finally {
	clearTimeout(guard);
	await harness.close(context);
	rmSync(home, { recursive: true, force: true });
}
