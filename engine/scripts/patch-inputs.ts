// pi durable places every input through `appendInput`: the input that starts a run of an idle conversation, and a queued
// message or a steer at a boundary. A project's orchestrator is told what changed in the project in front of each input
// it is given (engine/src/orchestrator.ts, docs/projects.md 6.4), in the commit that places it, so the host is given a
// hook there: `placeInput(tx, conversationId, now)`, a setting like `compaction.checkpoint`, carried from the settings
// to every boundary. It may append entries; it must not read tables (`tx.entry`, `tx.scanEntries`…), which a commit
// that has written cannot do. Without the setting nothing changes.
//
// A run-bound steer (#1621, `boundToRun: true` on an input draft that steers when busy and is refused when idle) is for
// the run that accepted it and for no other: that run may take it at a boundary within it, and when the run ends
// without having taken it, in the commit that ends it, it settles `unanswered` (`run_ended`) with no entry and leaves
// the inbox, whatever `afterFailedRun` says, so it never starts a run or waits for the next one (a continue's too).
// The run is named by its first input (`LiveRun.inputs[0]`), which a continue's run does not share. pi² opts in only
// for a worker's answer given to the run that asked it (engine/src/wakes.ts, `steer`); every other input is as before.
const dir = "node_modules/@earendil-works/pi-durable/dist/harness/";
const patch = (file: string, why: string, find: string, replace: string) => ({ file: dir + file, why, find, replace });

export const INPUT_PATCHES = [
	patch(
		"agent.js",
		"keep the host's input hook in the resolved settings",
		`        afterFailedRun: settings?.afterFailedRun ?? "keep",`,
		`        afterFailedRun: settings?.afterFailedRun ?? "keep",
        // Patched by pi2 (engine/scripts/patch-inputs.ts): the host's hook as an input is placed.
        ...(settings?.placeInput === undefined ? {} : { placeInput: settings.placeInput }),
        ...(settings?.checkQueuedInput === undefined ? {} : { checkQueuedInput: settings.checkQueuedInput }),`,
	),
	patch(
		"inbox.js",
		"carry the input hook on a boundary",
		`        followUpMode: modes.followUpMode,
        head,
    };`,
		`        followUpMode: modes.followUpMode,
        head,
        // Patched by pi2 (engine/scripts/patch-inputs.ts).
        placeInput: modes.placeInput,
        ...(modes.checkQueuedInput === undefined ? {} : { checkQueuedInput: modes.checkQueuedInput }),
    };`,
	),
	patch(
		"inbox.js",
		"check queued inputs before placing them, leaving held items in the inbox",
		`    for (const index of users) {
        const item = items[index];
        const entry = await appendInput(tx, conversationId, item.content, item.entry, now);
        tx.placeSubmission(item.id, entry.id);
        placed.push(item.id);
        first ??= entry.id;
    }`,
		`    if (boundary.checkQueuedInput === undefined) {
        for (const index of users) {
            const item = items[index];
            const entry = await appendInput(tx, conversationId, item.content, item.entry, now, boundary.placeInput);
            tx.placeSubmission(item.id, entry.id);
            placed.push(item.id);
            first ??= entry.id;
        }
    } else {
        users.length = 0;
        const taken = new Set();
        for (let index = 0; index < items.length; index++) {
            const item = items[index];
            if (item.mode === "write" || (item.mode === "followUp" && !final) || taken.has(item.mode)) continue;
            // A hold takes no slot, even in one-at-a-time mode.
            if (!(await boundary.checkQueuedInput(tx, conversationId, item.inputOrigin))) continue;
            if ((item.mode === "steer" ? boundary.steeringMode : boundary.followUpMode) !== "all") taken.add(item.mode);
            users.push(index);
            const entry = await appendInput(tx, conversationId, item.content, item.entry, now, boundary.placeInput);
            tx.placeSubmission(item.id, entry.id);
            placed.push(item.id);
            first ??= entry.id;
        }
    }`,
	),
	patch(
		"inbox.js",
		"let the host append entries in front of an input as it is placed",
		`export function appendInput(tx, conversationId, content, entry, now) {
    const message = { role: "user", content, timestamp: now };`,
		`export async function appendInput(tx, conversationId, content, entry, now, placeInput) {
    // Patched by pi2 (engine/scripts/patch-inputs.ts): what the host puts in front of this input, in this commit.
    await placeInput?.(tx, conversationId, now);
    const message = { role: "user", content, timestamp: now };`,
	),
	patch(
		"submissions.js",
		"call the input hook for an input that starts a run",
		`    const entry = await appendInput(tx, conversationId, draft.content, draft.entry, now);`,
		`    const entry = await appendInput(tx, conversationId, draft.content, draft.entry, now, queueModes.placeInput);`,
	),
	patch(
		"submissions.js",
		"store the host's origin only on the queued input",
		`            items.push({ id, mode, content, ...entry });`,
		`            const bound = boundRun === undefined ? {} : { boundRun };
            if (draft.inputOrigin === undefined) items.push({ id, mode, content, ...entry, ...bound });
            else items.push({ id, mode, content, ...entry, inputOrigin: copyJson(draft.inputOrigin), ...bound });`,
	),
	patch(
		"submissions.js",
		"admit a run-bound steer only into a run that can still take it",
		`    if (busy && draft.type === "input" && draft.whenBusy === "reject")
        throw new ConversationBusy(conversationId);`,
		`    // Patched by pi2 (engine/scripts/patch-inputs.ts): a run-bound steer is for the run going now, or none (#1621).
    const boundRun = draft.type === "input" && draft.boundToRun === true ? boundRunOf(live) : undefined;
    if (draft.type === "input" && draft.boundToRun === true) {
        if (draft.whenBusy !== "steer" || draft.whenIdle !== "reject")
            throw new TypeError("A run-bound input steers when busy and is refused when idle");
        if (boundRun === undefined)
            throw new ConversationIdle(conversationId);
    }
    if (busy && draft.type === "input" && draft.whenBusy === "reject")
        throw new ConversationBusy(conversationId);`,
	),
	patch(
		"submissions.js",
		"import the run a run-bound steer is for",
		`import { appendInput, applyBoundary,`,
		`import { appendInput, applyBoundary, boundRunOf,`,
	),
	patch(
		"inbox.js",
		"end run-bound steers at a boundary their run cannot take them at",
		`    const { conversationId, inbox } = boundary;
    const items = inbox.items;
    const reset = hasQueuedReset(items);`,
		`    const { conversationId, inbox } = boundary;
    const items = inbox.items;
    // Patched by pi2 (engine/scripts/patch-inputs.ts): a final boundary, or a reset, ends the run or starts another, so
    // no run-bound steer is placed there; at another the run going now takes its own, and an ended run's end (#1621).
    if (items.some((item) => item.boundRun !== undefined)) {
        const { LiveDoc } = await import("./live.js");
        const keep = at === "final" || hasQueuedReset(items) ? undefined : boundRunOf(await tx.doc(LiveDoc, conversationId));
        await settleBoundInputs(tx, conversationId, keep);
    }
    const reset = hasQueuedReset(items);`,
	),
	patch(
		"inbox.js",
		"settle run-bound steers their run did not take",
		`/** Remove a withdrawn submission's item; the caller settles the submission. */`,
		`/**
 * Patched by pi2 (engine/scripts/patch-inputs.ts, #1621): the run a run-bound steer is for, named by its first input;
 * none once the run has answered and only waits for its afterRun tasks.
 */
export function boundRunOf(live) {
    return live.run !== undefined && live.run.afterRun === undefined ? live.run.inputs[0] : undefined;
}
/** Settle unanswered with no entry, and remove, every run-bound steer not for the run keep, in one pass. */
export async function settleBoundInputs(tx, conversationId, keep) {
    const items = (await tx.doc(InboxDoc, conversationId)).items;
    for (let index = items.length - 1; index >= 0; index--) {
        const item = items[index];
        if (item.boundRun === undefined || item.boundRun === keep)
            continue;
        tx.settleSubmission(item.id, { status: "unanswered", reason: "run_ended" });
        items.splice(index, 1);
    }
}
/** After a run ended in this commit: end the run-bound steers of every run but the one going now, if any. */
export async function settleEndedBoundInputs(tx, conversationId) {
    const { LiveDoc } = await import("./live.js");
    await settleBoundInputs(tx, conversationId, boundRunOf(await tx.doc(LiveDoc, conversationId)));
}
/** Remove a withdrawn submission's item; the caller settles the submission. */`,
	),
	patch(
		"generation.js",
		"import the settling of run-bound steers",
		`import { applyBoundary, hasQueuedReset, prepareBoundary, withdrawQueuedInputs } from "./inbox.js";`,
		`import { applyBoundary, hasQueuedReset, prepareBoundary, settleEndedBoundInputs, withdrawQueuedInputs } from "./inbox.js";`,
	),
	// The ends of a run with no final boundary: a failure (whatever `afterFailedRun` says), an abort, a cut-off answer.
	patch(
		"generation.js",
		"end run-bound steers with a failed run",
		`    endRun(tx, live, runtime.taskId, end);
    if (failure.policy === "withdraw")`,
		`    endRun(tx, live, runtime.taskId, end);
    await settleEndedBoundInputs(tx, conversationId); // Patched by pi2 (engine/scripts/patch-inputs.ts), #1621.
    if (failure.policy === "withdraw")`,
	),
	patch(
		"generation.js",
		"end run-bound steers with an aborted run",
		`            endRun(tx, live, runtime.taskId, { status: "unanswered", reason: "aborted" });
            return`,
		`            endRun(tx, live, runtime.taskId, { status: "unanswered", reason: "aborted" });
            await settleEndedBoundInputs(tx, conversationId); // Patched by pi2 (engine/scripts/patch-inputs.ts), #1621.
            return`,
	),
	patch(
		"generation.js",
		"end run-bound steers with a run cut off after its answer",
		`        endRun(tx, live, runtime.taskId, { status: "done", answer });
        const completed =`,
		`        endRun(tx, live, runtime.taskId, { status: "done", answer });
        await settleEndedBoundInputs(tx, runtime.conversationId); // Patched by pi2 (engine/scripts/patch-inputs.ts), #1621.
        const completed =`,
	),
	patch(
		"live.js",
		"end run-bound steers with a run its task left",
		`            settlement: { status: "unanswered", reason: outcome.reason },
        });
}`,
		`            settlement: { status: "unanswered", reason: outcome.reason },
        });
    // Patched by pi2 (engine/scripts/patch-inputs.ts), #1621.
    await (await import("./inbox.js")).settleEndedBoundInputs(tx, record.conversationId);
}`,
	),
	patch(
		"types.d.ts",
		"type the host's input origin on an input draft",
		`    readonly entry?: InputEntry;`,
		`    readonly entry?: InputEntry;
    readonly inputOrigin?: { person: boolean; device?: { mailbox: boolean } };
    /**
     * Patched by pi2 (engine/scripts/patch-inputs.ts, #1621): steer only the run going now, at a boundary within it.
     * Needs whenBusy "steer" and whenIdle "reject"; refused ConversationIdle when no run can take it; settled
     * unanswered (run_ended), with no entry, if that run ends first.
     */
    readonly boundToRun?: boolean;`,
	),
	patch(
		"inbox.d.ts",
		"type the stored input origin",
		`    entry?: JsonRepresentation<InputEntry>;`,
		`    entry?: JsonRepresentation<InputEntry>;
    inputOrigin?: InputSubmissionDraft["inputOrigin"];
    /** Patched by pi2: a run-bound steer's run, by its first input (#1621). */
    boundRun?: SubmissionId;`,
	),
	patch(
		"inbox.d.ts",
		"import the input draft type for the stored origin",
		`import type { InputEntry,`,
		`import type { InputEntry, InputSubmissionDraft,`,
	),
	patch(
		"types.d.ts",
		"type the input hooks",
		`    readonly restartLimit?: number;
};
/**
 * What a failed run does`,
		`    readonly restartLimit?: number;
    /**
     * Patched by pi2 (engine/scripts/patch-inputs.ts): called in the commit that places an input, before its entry is
     * appended, so the host may append entries in front of it. It must not read tables.
     */
    readonly placeInput?: (tx: Tx, conversationId: ConversationId, now: number) => Promise<void>;
    /** Read-only check in the boundary commit. False leaves the input queued. */
    readonly checkQueuedInput?: (tx: Tx, conversationId: ConversationId, origin: InputSubmissionDraft["inputOrigin"]) => Promise<boolean>;
};
/**
 * What a failed run does`,
	),
];
