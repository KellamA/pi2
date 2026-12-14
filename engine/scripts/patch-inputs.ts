// pi durable places every input through `appendInput`: the input that starts a run of an idle conversation, and a queued
// message or a steer at a boundary. A project's orchestrator is told what changed in the project in front of each input
// it is given (engine/src/orchestrator.ts, docs/projects.md 6.4), in the commit that places it, so the host is given a
// hook there: `placeInput(tx, conversationId, now, placement)`, a setting like `compaction.checkpoint`, carried from
// the settings to every boundary. It may append entries; ordinary Tx table reads still cannot follow a table write.
// Only this hook gets scoped point reads of conversation existence and limited task and current-run facts (#1384),
// never a record. Run facts follow the same transaction's LiveDoc draft. Proofs must still hold at admission.
// Without the setting there is no placement lookup.
//
// A run-bound steer (#1621, `boundToRun: true` on an input draft that steers when busy and is refused when idle) is for
// the run that accepted it and for no other: that run may take it at a boundary within it, and when the run ends
// without having taken it, in the commit that ends it, it settles `unanswered` (`run_ended`) with no entry and leaves
// the inbox, whatever `afterFailedRun` says, so it never starts a run or waits for the next one (a continue's too).
// The run is named by its first input (`LiveRun.inputs[0]`), which a continue's run does not share. pi² opts in only
// for a worker's answer given to the run that asked it (engine/src/wakes.ts, `steer`); every other input is as before.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const durablePackage = "node_modules/@earendil-works/pi-durable";
const durable = durablePackage + "/dist/";
const patch = (file: string, why: string, find: string, replace: string) => ({ file: durable + "harness/" + file, why, find, replace });
const transaction = (why: string, find: string, replace: string) => ({ file: durable + "session/transaction.js", why, find, replace });

// Review the start and continuation paths on any version change, even if the exact replacement anchors still match.
export function checkInputPatchVersion(engine: string): void {
	const { version } = JSON.parse(readFileSync(join(engine, durablePackage, "package.json"), "utf8"));
	if (version !== "1.5.2") throw new Error("patch-dependencies: review the Harness run start stamp for pi-durable " + version + " (expected 1.5.2)");
}

export const INPUT_PATCHES = [
	transaction(
		"keep the placement capability private to one invocation (#1384)",
		`const TABLE_JSON_COPY_OPTIONS = { omitUndefinedProperties: true };`,
		`const TABLE_JSON_COPY_OPTIONS = { omitUndefinedProperties: true };
// Internal to the Harness, not on Tx. Installed by the class for access to its private state.
export let withInputPlacement;
export let runStartTime;
function placementSleepUntil(state) {
    // Match the locked scheduler's clock validation, but not its test for whether a sleep is still active.
    return state.status === "sleeping" && Number.isFinite(state.until) && state.until >= 0 ? state.until : undefined;
}
const NO_LIVE_DOCUMENT = { facts: null };
const NO_LIVE_RUN = Object.freeze({ kind: "noRun" });
function placementRunProof(id, definition, record, version, value) {
    // LiveDoc v1–3 differ only in fields outside this projection. Do not migrate or expose the payload.
    if (record === undefined || addressId(record) !== id || record.retiredAt !== undefined ||
        record.history !== definition.history || record.fork !== definition.fork ||
        !Number.isSafeInteger(version) || version < 1 || version > definition.version ||
        value === null || typeof value !== "object" || Array.isArray(value))
        return undefined;
    const run = value.run;
    if (run === undefined)
        return { documentId: record.id, facts: NO_LIVE_RUN };
    if (!Number.isSafeInteger(run?.taskId) || run.taskId <= 0 || !Array.isArray(run.inputs))
        return undefined;
    const firstSubmissionId = run.inputs.length === 0 ? null : run.inputs[0];
    if (run.inputs.length !== 0 && (!Number.isSafeInteger(firstSubmissionId) || firstSubmissionId <= 0))
        return undefined;
    const { startedAt } = run;
    // Compare the well-formed stored stamp even when this invocation cannot use it as timing evidence.
    return {
        documentId: record.id,
        facts: Object.freeze({ kind: "run", taskId: run.taskId, firstSubmissionId }),
        startedAt: Number.isSafeInteger(startedAt) && startedAt >= 0 ? startedAt : undefined,
        answered: run.afterRun !== undefined,
    };
}
function samePlacementRunProof(before, after) {
    return after !== undefined && before.documentId === after.documentId &&
        before.facts?.kind === after.facts?.kind && before.facts?.taskId === after.facts?.taskId &&
        before.facts?.firstSubmissionId === after.facts?.firstSubmissionId && before.startedAt === after.startedAt;
}
function placementDirectTool(record, definition, conversationId, generationId, toolId) {
    if (record?.id !== toolId || record.kind !== definition.name || record.conversationId !== conversationId ||
        record.abortRequested !== false || record.state.status !== "running" || record.background !== false)
        return false;
    // The scheduler reserves the running invocation with the current version. A nested call might be
    // awaited by its caller, but that is not the generation's durable wait edge.
    if (record.version !== definition.version || record.input?.kind !== "model")
        return undefined;
    const phase = record.state.checkpoint?.phase;
    // beforeTool (including approvals) runs in call; ask_user runs after the execute intent is committed.
    return record.owner === generationId && (phase === "call" || phase === "execute");
}
function placementGenerationWait(record, definition, conversationId, generationId, toolId) {
    if (record?.id !== generationId || record.kind !== definition.name || record.conversationId !== conversationId ||
        record.owner !== undefined || record.abortRequested !== false || record.background !== false || record.state.status !== "waiting")
        return false;
    // The locked generation migration preserves the v1 tools checkpoint. The round's tools can include
    // finished calls (sequential mode), and a later wait in the same phase can be for compaction instead.
    const { checkpoint, on, policy } = record.state;
    return Number.isSafeInteger(record.version) && record.version >= 1 && record.version <= definition.version &&
        checkpoint?.phase === "tools" && Array.isArray(checkpoint.tools) && checkpoint.tools.includes(toolId) &&
        policy === "allSettled" && Array.isArray(on) && on.includes(toolId);
}`,
	),
	transaction(
		"track placement proofs without changing ordinary table reads (#1384)",
		`    constructor(host, context, scope = {}) {`,
		`    #creatingConversations;
    #placementMisses;
    #creatingTasks = 0;
    #placementTaskProofs;
    #placementTaskConflict;
    #placementToolWaitProofs;
    #placementRunProofs;
    #placementRunConflict;
    static {
        runStartTime = (tx) => {
            tx.#assertOpen();
            return tx.#host.now();
        };
        withInputPlacement = async (tx, conversationId, now, placeInput, liveDoc, generation, tool) => {
            let open = true;
            const assertOpen = () => {
                if (!open)
                    throw new Error("Input placement has settled");
                tx.#assertOpen();
            };
            assertOpen();
            const pending = new Set();
            const lookup = (read) => {
                try {
                    assertOpen();
                    const operation = tx.#track(read());
                    pending.add(operation);
                    const settled = () => pending.delete(operation);
                    operation.then(settled, settled);
                    return operation;
                }
                catch (error) {
                    return Promise.reject(error);
                }
            };
            const placement = Object.freeze({
                conversationExists: (id) => lookup(() => {
                    if (!Number.isSafeInteger(id) || id <= 0)
                        throw new TypeError("conversationExists() requires a positive safe-integer conversation ID");
                    return tx.#placementConversationExists(id, assertOpen);
                }),
                taskFacts: (id) => lookup(() => {
                    if (!Number.isSafeInteger(id) || id <= 0)
                        throw new TypeError("taskFacts() requires a positive safe-integer task ID");
                    return tx.#placementTaskFacts(id, assertOpen, generation.name);
                }),
                liveRunFacts: (id) => lookup(() => {
                    if (!Number.isSafeInteger(id) || id <= 0)
                        throw new TypeError("liveRunFacts() requires a positive safe-integer conversation ID");
                    return tx.#placementLiveRunFacts(liveDoc.definition, id, now, assertOpen);
                }),
                generationWaitsOnTool: (id, generationId, toolId) => lookup(() => {
                    if (![id, generationId, toolId].every((key) => Number.isSafeInteger(key) && key > 0))
                        throw new TypeError("generationWaitsOnTool() requires positive safe-integer IDs");
                    return tx.#placementGenerationWaitsOnTool(liveDoc.definition, id, generation, generationId, tool, toolId, assertOpen);
                }),
            });
            try {
                await placeInput(tx, conversationId, now, placement);
                if (pending.size !== 0)
                    throw new Error("Input placement settled before its pending lookups");
            }
            finally {
                open = false;
            }
        };
    }
    #overlapsConversationCreation(id) {
        if (this.#createdConversationIds.has(id))
            return true;
        for (const creation of this.#creatingConversations ?? EMPTY_OPERATIONS) {
            if (creation.id === undefined || creation.id === id)
                return true; // Until minting returns, we cannot prove the pending creation is for a different id.
        }
        return false;
    }
    async #placementConversationExists(id, assertOpen) {
        if (this.#overlapsConversationCreation(id))
            return undefined;
        // GatedStorage touches only conversationKey(id), and waits for any earlier admitted writer to publish.
        const found = (await this.#host.storage.conversation(id, this.#context)) !== undefined;
        assertOpen();
        if (this.#overlapsConversationCreation(id))
            return undefined;
        if (!found)
            (this.#placementMisses ??= new Set()).add(id);
        return found;
    }
    #overlapsTaskWrite(id) {
        // A creation has no known id until mint returns; from then through staging there is no await.
        return this.#creatingTasks !== 0 || this.#tasksById.get(id)?.write !== undefined;
    }
    async #placementTaskFacts(id, assertOpen, generationKind) {
        if (this.#overlapsTaskWrite(id))
            return undefined;
        // Only taskKey(id), publication-gated. Never consult the scheduler or the transaction's candidate.
        const record = await this.#committedTask(id);
        assertOpen();
        if (this.#overlapsTaskWrite(id))
            return undefined;
        const sleepUntil = record === undefined ? undefined : placementSleepUntil(record.state);
        const facts = record === undefined ? null : Object.freeze({
            id: record.id,
            conversationId: record.conversationId,
            status: record.state.status,
            abortRequested: record.abortRequested,
            isGeneration: record.kind === generationKind,
            ...(sleepUntil === undefined ? {} : { sleepUntil }),
        });
        (this.#placementTaskProofs ??= new Map()).set(id, { facts, generationKind });
        return facts;
    }
    #rememberPlacementToolWait(id, project, result) {
        const proofs = (this.#placementToolWaitProofs ??= new Map());
        if (!proofs.has(id))
            proofs.set(id, []);
        proofs.get(id).push((record) => project(record) === result);
    }
    async #placementGenerationWaitsOnTool(definition, conversationId, generation, generationId, tool, toolId, assertOpen) {
        // Both keys must remain clear across all awaits, not just at their respective point reads.
        const overlaps = () => this.#overlapsTaskWrite(toolId) || this.#overlapsTaskWrite(generationId);
        if (overlaps())
            return undefined;
        const toolProof = (record) => placementDirectTool(record, tool, conversationId, generationId, toolId);
        const direct = toolProof(await this.#committedTask(toolId));
        assertOpen();
        if (overlaps() || direct === undefined)
            return undefined;
        if (!direct) {
            this.#rememberPlacementToolWait(toolId, toolProof, false);
            return false;
        }
        const genProof = (record) => placementGenerationWait(record, generation, conversationId, generationId, toolId);
        const waiting = genProof(await this.#committedTask(generationId));
        assertOpen();
        if (overlaps())
            return undefined;
        if (!waiting) {
            this.#rememberPlacementToolWait(generationId, genProof, false);
            return false;
        }
        const location = resolveAddress(definition, [conversationId]);
        const run = await this.#readPlacementRunProof(definition, location, assertOpen);
        assertOpen();
        if (overlaps() || run === undefined)
            return undefined;
        this.#rememberPlacementRunProof(location.id, run, definition, conversationId, true);
        const matches = run.facts?.taskId === generationId && run.answered === false;
        if (matches) {
            this.#rememberPlacementToolWait(toolId, toolProof, true);
            this.#rememberPlacementToolWait(generationId, genProof, true);
        }
        return matches;
    }
    async #readPlacementRunProof(definition, { id, address }, assertOpen) {
        let proof;
        for (;;) {
            const latest = this.#latestDocumentByAddress.get(id);
            if (latest !== undefined) {
                const retired = latest.retireOnCommit;
                let value;
                try {
                    value = await (latest.draftPromise ?? latest.retirementPromise);
                }
                catch (error) {
                    assertOpen();
                    if (this.#latestDocumentByAddress.get(id) !== latest || latest.retireOnCommit !== retired)
                        continue;
                    throw error;
                }
                assertOpen();
                if (this.#latestDocumentByAddress.get(id) !== latest || latest.retireOnCommit !== retired)
                    continue;
                const target = latest.target;
                proof = retired ? NO_LIVE_DOCUMENT : target?.kind === "loaded"
                    ? placementRunProof(id, definition, target.document.record, latest.definition.version, value)
                    : placementRunProof(id, definition, target?.record, latest.definition?.version, value);
                break;
            }
            // The Session can have a stale cache until an earlier write to this address is published.
            const gate = this.#host.touch(documentKey(id));
            if (gate !== undefined) {
                await gate;
                assertOpen();
                if (this.#latestDocumentByAddress.has(id))
                    continue;
            }
            const cached = this.#host.cached(id);
            if (cached !== undefined) {
                proof = placementRunProof(id, definition, cached.record, cached.valueVersion, cached.tracker.value);
                break;
            }
            const record = await this.#host.storage.findDocument(address, "current", this.#context);
            assertOpen();
            if (this.#latestDocumentByAddress.has(id))
                continue;
            if (record === undefined) {
                proof = NO_LIVE_DOCUMENT;
                break;
            }
            const stored = await this.#host.storage.document(record.id, "current", this.#context);
            assertOpen();
            if (this.#latestDocumentByAddress.has(id))
                continue;
            if (stored?.record.id === record.id)
                proof = placementRunProof(id, definition, stored.record, stored.version, stored.value);
            break;
        }
        return proof;
    }
    #rememberPlacementRunProof(id, proof, definition, conversationId, checkAnswered = false) {
        const proofs = (this.#placementRunProofs ??= new Map());
        const earlier = proofs.get(id);
        if (earlier === undefined)
            proofs.set(id, { proof, definition, conversationId, checkAnswered });
        else if (!samePlacementRunProof(earlier.proof, proof) || (earlier.checkAnswered && earlier.proof.answered !== proof.answered))
            this.#placementRunConflict ??= conversationId;
        else if (checkAnswered && !earlier.checkAnswered)
            proofs.set(id, { proof, definition, conversationId, checkAnswered });
    }
    async #placementLiveRunFacts(definition, conversationId, now, assertOpen) {
        const location = resolveAddress(definition, [conversationId]);
        const proof = await this.#readPlacementRunProof(definition, location, assertOpen);
        assertOpen();
        if (proof !== undefined)
            this.#rememberPlacementRunProof(location.id, proof, definition, conversationId);
        return proof?.startedAt !== undefined && Number.isFinite(now) && proof.startedAt <= now
            ? Object.freeze({ ...proof.facts, startedAt: proof.startedAt }) : proof?.facts;
    }
    #checkPlacementLiveRunProofs(plans) {
        if (this.#placementRunProofs === undefined)
            return;
        const contradicted = (id) => new Error("Conversation " + id + " live run facts at input placement were contradicted in the same commit");
        if (this.#placementRunConflict !== undefined)
            throw contradicted(this.#placementRunConflict);
        // Prepared values include direct draft mutations. Only the last effective plan at each address survives.
        const final = new Map();
        for (const plan of plans) {
            if (this.#placementRunProofs.has(plan.addressId))
                final.set(plan.addressId, plan);
        }
        for (const [id, plan] of final) {
            const { proof, definition, conversationId, checkAnswered } = this.#placementRunProofs.get(id);
            const after = plan.retire ? NO_LIVE_DOCUMENT :
                placementRunProof(id, definition, plan.record, plan.change?.version, plan.change?.prepared.value);
            if (!samePlacementRunProof(proof, after) || (checkAnswered && proof.answered !== after.answered))
                throw contradicted(conversationId);
        }
    }
    async #trackTaskCreation(stage) {
        this.#creatingTasks++;
        try {
            return await stage();
        }
        finally {
            this.#creatingTasks--;
        }
    }
    #checkPlacementTaskWrite(record) {
        if (this.#placementToolWaitProofs?.get(record.id)?.some((holds) => !holds(record)))
            this.#placementTaskConflict ??= record.id;
        const evidence = this.#placementTaskProofs?.get(record.id);
        if (evidence === undefined)
            return;
        const { facts, generationKind } = evidence;
        if (facts === null || facts.conversationId !== record.conversationId ||
            facts.status !== record.state.status || facts.abortRequested !== record.abortRequested ||
            facts.isGeneration !== (record.kind === generationKind) || facts.sleepUntil !== placementSleepUntil(record.state)) {
            // Remember even a contrary write superseded by a later one. Only settlement rejects the commit.
            this.#placementTaskConflict ??= record.id;
        }
    }
    constructor(host, context, scope = {}) {`,
	),
	transaction(
		"notice same-transaction creation from mint through staging, including root and fork (#1384)",
		`        const ownerTaskId = ownership.kind === "task" ? ownership.taskId : undefined;
        const id = reservedId ?? (await this.#host.storage.mintId());
        this.#assertOpen();`,
		`        const ownerTaskId = ownership.kind === "task" ? ownership.taskId : undefined;
        const creating = (this.#creatingConversations ??= new Set());
        const creation = { id: reservedId };
        creating.add(creation);
        try {
            creation.id ??= await this.#host.storage.mintId();
            return await this.#stageMintedConversation(parent, ownerTaskId, creation.id);
        }
        finally {
            creating.delete(creation);
        }
    }
    async #stageMintedConversation(parent, ownerTaskId, id) {
        this.#assertOpen();`,
	),
	transaction(
		"notice task creation from the start of staging until its id is known (#1384)",
		`    createTask(task, input, options) {
        return this.#write(async () => {`,
		`    createTask(task, input, options) {
        return this.#write(() => this.#trackTaskCreation(async () => {`,
	),
	transaction(
		"remember a creation that contradicts a task proof (#1384)",
		`            this.#tasksById.set(id, { write: { kind: "create", record } });
            return id;
        });`,
		`            this.#tasksById.set(id, { write: { kind: "create", record } });
            this.#checkPlacementTaskWrite(record);
            return id;
        }));`,
	),
	transaction(
		"remember a task replacement, including a scheduler abort, that contradicts a task proof (#1384)",
		`            record: copyJson(this.#stampTimes(value, candidate), TABLE_JSON_COPY_OPTIONS),
        };`,
		`            record: copyJson(this.#stampTimes(value, candidate), TABLE_JSON_COPY_OPTIONS),
        };
        this.#checkPlacementTaskWrite(task.write.record);`,
	),
	transaction(
		"follow an already staged retirement without doing another load (#1384)",
		`            return this.#track(this.#findRetirement(entry));`,
		`            entry.retirementPromise = this.#track(this.#findRetirement(entry));
            return entry.retirementPromise;`,
	),
	transaction(
		"compare LiveDoc proofs with the final prepared document plans before admission (#1384)",
		`        this.#rejectForkSourceWrites(plans);`,
		`        this.#checkPlacementLiveRunProofs(plans);
        this.#rejectForkSourceWrites(plans);`,
	),
	transaction(
		"refuse admission when later staging contradicts a placement proof (#1384)",
		`    async #assemble() {
        const storage = this.#host.storage;`,
		`    async #assemble() {
        // Abort the whole commit, including writes made on the strength of a contradicted proof.
        if (this.#placementTaskConflict !== undefined)
            throw new Error("Task " + this.#placementTaskConflict + " facts at input placement were contradicted in the same commit");
        // Conversations are add-only, so only a miss can be contradicted.
        for (const id of this.#placementMisses ?? EMPTY_OPERATIONS) {
            if (this.#createdConversationIds.has(id))
                throw new Error("Conversation " + id + " was found absent at input placement but created in the same commit");
        }
        const storage = this.#host.storage;`,
	),
	patch(
		"inbox.js",
		"import the internal placement adapter (#1384)",
		`import { UserEntry } from "../entries.js";`,
		`import { UserEntry } from "../entries.js";
import { withInputPlacement } from "../session/transaction.js";`,
	),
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
    // Every registry reserves these definitions: neither is supplied by the host or inferred from a phase.
    await (placeInput == null ? undefined : withInputPlacement(
        tx, conversationId, now, placeInput, (await import("./live.js")).LiveDoc,
        (await import("./generation.js")).GenerationTask.definition, (await import("./tool.js")).ToolTask.definition));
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
		"live.d.ts",
		"type the optional Harness run start stamp (#1384)",
		`export type LiveRun = {
    /** The task that settles the run's inputs: its generation, handed from one to the next. */`,
		`export type LiveRun = {
    /** Patched by pi2: the Harness clock at startRun, in Unix milliseconds; absent if not recorded (#1384). */
    startedAt?: number;
    /** The task that settles the run's inputs: its generation, handed from one to the next. */`,
	),
	patch(
		"generation.js",
		"use the transaction's Harness clock for the run start stamp (#1384)",
		`import { defineTask } from "../tasks.js";`,
		`import { defineTask } from "../tasks.js";
import { runStartTime } from "../session/transaction.js";`,
	),
	patch(
		"generation.js",
		"stamp new runs at startRun, not at enqueue or on handOver (#1384)",
		`export async function startRun(tx, conversationId, live, run, options) {
    const { inputs, first } = run;
    const taskId = await createGeneration(tx, conversationId, { submissionIds: inputs });
    live.run = { taskId, inputs, turns: 0, ...(first === undefined ? {} : { first }) };
    if (options?.keepFailure !== true)
        delete live.runFailure;
}
/** A generation owned by its conversation. */
function createGeneration(tx, conversationId, telemetry = {}) {
    return tx.createTask(GenerationTask, {}, { ownership: { kind: "conversation" }, conversationId, ...telemetry });
}
/** Hand run control from \`from\` to \`to\`; the run's inputs move with it. */
export function handOver(live, from, to) {
    if (live.run?.taskId === from)
        live.run.taskId = to;
}`,
		`export async function startRun(tx, conversationId, live, run, options) {
    const { inputs, first } = run;
    const taskId = await createGeneration(tx, conversationId, { submissionIds: inputs });
    // Patched by pi2 (#1384): use the Harness clock here, after placement, not the input's or task's time.
    const startedAt = runStartTime(tx);
    live.run = { taskId, inputs, turns: 0, ...(first === undefined ? {} : { first }),
        ...(Number.isSafeInteger(startedAt) && startedAt >= 0 ? { startedAt } : {}) };
    if (options?.keepFailure !== true)
        delete live.runFailure;
}
/** A generation owned by its conversation. */
function createGeneration(tx, conversationId, telemetry = {}) {
    return tx.createTask(GenerationTask, {}, { ownership: { kind: "conversation" }, conversationId, ...telemetry });
}
/** Hand run control from \`from\` to \`to\`; the run's inputs move with it. */
export function handOver(live, from, to) {
    if (live.run?.taskId === from)
        live.run.taskId = to;
}`,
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
     * appended, so the host may append entries in front of it. Ordinary Tx table-read guards still apply.
     * Only during this invocation, conversationExists proves published presence (true) or absence (false).
     * Only during this invocation, taskFacts proves the published task facts below or absence (null).
     * Overlapping same-transaction staging gives undefined (unknown), not an absence proof, for those two lookups.
     * liveRunFacts instead follows the current LiveDoc, including this commit's draft or retirement: null for no
     * document, noRun for a document with no run, undefined if unknown, or the run's identity (not a status read).
     * Only a valid stored run start stamp at or before placement's now is returned; no start time is inferred.
     * Later staging which contradicts a proof, including its stored stamp, rejects the commit before admission.
     */
    readonly placeInput?: (tx: Tx, conversationId: ConversationId, now: number, placement: {
        readonly conversationExists: (id: ConversationId) => Promise<boolean | undefined>;
        readonly taskFacts: (id: TaskId) => Promise<Readonly<{
            id: TaskId;
            conversationId: ConversationId;
            status: TaskState<JsonValue, JsonValue>["status"];
            abortRequested: boolean;
            /** The stored kind is the Harness's built-in generation kind. Not proof of run ownership or executability. */
            isGeneration: boolean;
            /** Valid stored Harness-clock deadline for a sleeping task, not evidence of a provider limit or active wait. */
            sleepUntil?: number;
        }> | null | undefined>;
        /** A retained run with no submissions (after its answer) still has a task identity. */
        readonly liveRunFacts: (id: ConversationId) => Promise<Readonly<
            { kind: "noRun" } | { kind: "run"; taskId: TaskId; firstSubmissionId: SubmissionId | null; startedAt?: number }
        > | null | undefined>;
        /** Exact unanswered live generation and its durable wait for a running direct tool in that conversation.
         * False disproves the relation; undefined is unknown (e.g. a nested call or overlapping task staging).
         * This does not prove the tool is waiting on the person, or identify its current in-memory attempt. */
        readonly generationWaitsOnTool?: (id: ConversationId, generationId: TaskId, toolId: TaskId) => Promise<boolean | undefined>;
    }) => Promise<void>;
    /** Read-only check in the boundary commit. False leaves the input queued. */
    readonly checkQueuedInput?: (tx: Tx, conversationId: ConversationId, origin: InputSubmissionDraft["inputOrigin"]) => Promise<boolean>;
};
/**
 * What a failed run does`,
	),
];
