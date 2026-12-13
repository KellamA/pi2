// A run-bound steer (#1621; engine/scripts/patch-inputs.ts): an input submitted with `boundToRun` steers the run that
// accepted it at a boundary within that run, and never another: when the run ends first it settles unanswered with no
// entry, in the commit that ends it. A real SQLite harness in a throwaway folder and pi-ai's faux model, whose every
// call waits for this file to answer it; no providers, sockets, Keychain or pi² engine. Nothing in pi² opts in yet.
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
type Call = { users: string[]; release: (message: Reply) => void };
const home = mkdtempSync(join(tmpdir(), "pi2-boundsteer-"));
const faux = fauxProvider({ provider: "stand-in", models: [{ id: "m" }] });
const models = createModels();
models.setProvider(faux.provider);
const calls: Call[] = [];
let waiting: ((call: Call) => void) | undefined;
const textOf = (content: unknown) => typeof content === "string" ? content : (content as { text?: string }[]).map((part) => part.text ?? "").join("");
faux.setResponses(Array.from({ length: 200 }, () => ((ctx: { messages: { role: string; content: unknown }[] }) => new Promise<Reply>((release) => {
	const call = { users: ctx.messages.filter((message) => message.role === "user").map((message) => textOf(message.content)), release };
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
const harness = await Harness.open(await openNodeSqliteStorage(join(home, "session.sqlite")), { registry, models, settings }, context);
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
		await harness.commit(async (tx) => {
			const item = (await tx.doc(InboxDoc, conversation.id)).items.find((queuedItem) => queuedItem.id === answer);
			assert.ok(item !== undefined && item.mode === "steer" && typeof item.boundRun === "number");
			item.boundRun = (item.boundRun + 1000) as SubmissionId;
		}, context);
		call.release(toolUse());
		const second = await nextCall();
		assert.ok(!second.users.includes("ANSWER-WRONG-RUN"));
		await ended(answer);
		second.release(fauxAssistantMessage("ok"));
		await conversation.waitForIdle(context);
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
