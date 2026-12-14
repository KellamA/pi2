// `tx.doc()` on a session singleton that is not stored creates it: the commit mints its id and writes its initial value.
// A commit that only needs to know whether the document is there, and must leave it absent when it is not, has no way to
// ask without that write. This adds `tx.hasDoc(token)` for session singletons (#1642), and `tx.hasDoc(token, taskId)`
// for task singletons of exactly that task (#1377): whether the document exists as this transaction would commit it, as
// stored or as staged earlier in the same transaction. It stages, creates, allocates and retires nothing, so a miss, or
// a refusal the caller catches, leaves the commit as it was.
//
// It reads as `retireDoc()` finds what it retires: after the key's gate, so a commit admitted earlier in the group and
// not yet published is waited for, then the Session's cache, then Storage's current record. What the transaction staged
// itself wins: a retirement staged here is absent, an acquisition is present once it has its draft, and its error, if
// it fails, is the caller's as it is `doc()`'s. Something staged while the read was under way is followed instead of
// the read. The operation is tracked like every other, so a callback that settles without awaiting it fails its commit.
//
// A task singleton's answer is presence, not the task's liveness: its task is never read, so a task that is missing,
// or terminal in Storage (whose documents its last commit retired), is simply a miss. What it shares with `doc()` is the
// one owner check `doc()` makes before anything else: a task this transaction has staged as terminal refuses, as
// `doc()` does, with "Task <id> is terminal", checked when called and again after every wait, since the terminal write
// may be staged while the lookup is under way. A conversation document, a family member, a task document without a
// positive safe-integer task id, and any argument beyond the token and that id are refused with a TypeError before
// anything is read. Nothing in the engine calls it yet.
const durable = "node_modules/@earendil-works/pi-durable/dist/";
const declaration = `    /** Patched by pi2 (#1642, #1377): whether a session singleton, or a task singleton of exactly this task, exists in this transaction, as stored or staged here; stages nothing. */
    hasDoc<T extends JsonObject>(token: SessionDocToken<T>): Promise<boolean>;
    hasDoc<T extends JsonObject>(token: TaskDocToken<T>, taskId: TaskId): Promise<boolean>;
    retireDoc<T extends JsonObject>(token: SessionDocToken<T>): Promise<void>;`;
const anchor = `    retireDoc<T extends JsonObject>(token: SessionDocToken<T>): Promise<void>;`;

export const DOCUMENT_PATCHES = [
	{
		why: "ask whether a session or task singleton exists without creating it (#1642, #1377)",
		file: `${durable}session/transaction.js`,
		find: `    retireDoc(token, ...args) {`,
		replace: `    /** Patched by pi2 (engine/scripts/patch-documents.ts, #1642, #1377): whether a session singleton, or a task singleton of exactly this task, exists in this transaction, as stored or as staged here. Stages, creates, allocates and retires nothing, and reads no task. */
    hasDoc(token, ...args) {
        try {
            this.#assertOpen();
            const definition = token.definition;
            const scope = definition.scope;
            if ((scope !== "session" && scope !== "task") || definition.family === true)
                throw new TypeError("Tx.hasDoc() takes a session or task singleton, not " + definition.kind);
            if (scope === "session" ? args.length !== 0 :
                args.length !== 1 || !Number.isSafeInteger(args[0]) || args[0] <= 0)
                throw new TypeError("Tx.hasDoc() takes " + definition.kind + (scope === "session" ? " alone" : " with one positive safe-integer task ID"));
            const resolved = resolveAddress(definition, args);
            this.#assertTaskDocumentsOpen(resolved); // the owner check doc() makes first
            return this.#track(this.#hasDoc(resolved));
        }
        catch (error) {
            return Promise.reject(error);
        }
    }
    async #hasDoc(resolved) {
        const { id, address } = resolved;
        // After every wait: settled, or this transaction staged the owner task as terminal meanwhile, as doc() refuses.
        const resumed = () => {
            this.#assertOpen();
            this.#assertTaskDocumentsOpen(resolved);
        };
        for (;;) {
            const latest = this.#latestDocumentByAddress.get(id);
            if (latest === undefined) {
                const gate = this.#host.touch(documentKey(id));
                if (gate !== undefined)
                    await gate;
                const found = this.#host.cached(id) !== undefined ||
                    (await this.#host.storage.findDocument(address, "current", this.#context)) !== undefined;
                resumed();
                if (!this.#latestDocumentByAddress.has(id))
                    return found;
                continue; // staged here while the read was under way: follow what was staged
            }
            if (latest.retireOnCommit)
                return false;
            await latest.draftPromise; // another call's acquisition: its error is that call's, passed on unchanged
            resumed();
            if (this.#latestDocumentByAddress.get(id) === latest && !latest.retireOnCommit)
                return true;
        }
    }
    retireDoc(token, ...args) {`,
	},
	{ why: "type Tx.hasDoc (#1642, #1377)", file: `${durable}types.d.ts`, find: anchor, replace: declaration },
	{ why: "type Transaction.hasDoc (#1642, #1377)", file: `${durable}session/transaction.d.ts`, find: anchor, replace: declaration },
];
