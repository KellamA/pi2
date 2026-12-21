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
//
// `tx.existingDoc(token [, taskId])` (#1377) takes exactly what `hasDoc()` takes and follows what it follows, but answers
// with the document: the same live draft `doc()` gives for one that exists, stored or staged here, and `undefined` for
// one missing or retired. It never creates, mints, retires or migrates, so a draft it opens and the caller leaves
// unchanged writes and publishes nothing, and a miss or a refusal the caller catches leaves the commit as it was. A
// stored version other than the token's is refused before anything loads it, since `doc()` would migrate it and store
// the migration as a base; a write staged here, or a terminal owner, met after any wait is followed or refused as
// `hasDoc()` does, and an acquisition of `doc()`'s that fails passes on its error. Nothing in the engine calls it yet.
//
// `tx.sameVersionDoc(token)` (#1383) is `existingDoc()` for a session singleton alone, by the same code, with one
// difference: a document stored, or cached by the Session, at a version other than the token's, older or newer, is a
// miss, `undefined`, rather than a refusal, found from the stored version before anything materializes, migrates,
// caches or stages it. A commit that must go on whatever a newer pi² left in a document it only follows (a
// cancellation that must not roll back over a document it cannot read) asks with it. What this transaction staged is
// followed as `existingDoc()` follows it, with what a token of another version staged a miss too: a draft is never
// handed out through a token of another version than the one it was opened with. Retirements, replacements, the key's
// gate, an acquisition's failure and Storage's errors are `existingDoc()`'s. Nothing in the engine calls it yet.
//
// `tx.existingDoc(token, conversationId)` (#1384) opens a conversation singleton of exactly that conversation, latest or
// rewindable, by the same code and on the same terms: one positive safe-integer conversation ID and nothing else, a
// conversation family refused with a TypeError before anything is read, another stored version refused unmigrated,
// and what this transaction staged followed, retirements and replacements included. Its answer is presence: the
// conversation itself is never read, so a document of a conversation that is missing, or created in this transaction
// and not yet given it, is a miss, where `doc()` would create it. A copy a fork of this transaction staged is opened as
// `doc()` opens it, from its source, once the source is found at the token's version and semantics, and refused, with
// nothing staged, otherwise. `hasDoc()` and `sameVersionDoc()` take no conversation document, as before.
const durable = "node_modules/@earendil-works/pi-durable/dist/";
const declaration = `    /** Patched by pi2 (#1642, #1377): whether a session singleton, or a task singleton of exactly this task, exists in this transaction, as stored or staged here; stages nothing. */
    hasDoc<T extends JsonObject>(token: SessionDocToken<T>): Promise<boolean>;
    hasDoc<T extends JsonObject>(token: TaskDocToken<T>, taskId: TaskId): Promise<boolean>;
    /** Patched by pi2 (#1377): the live draft doc() gives for a session singleton, or a task singleton of exactly this task, that exists here; undefined when missing or retired. Creates, retires and migrates nothing. */
    existingDoc<T extends JsonObject>(token: SessionDocToken<T>): Promise<Draft<T> | undefined>;
    existingDoc<T extends JsonObject>(token: TaskDocToken<T>, taskId: TaskId): Promise<Draft<T> | undefined>;
    /** Patched by pi2 (#1384): the live draft doc() gives for a conversation singleton of exactly this conversation that exists here; undefined when missing or retired. Reads no conversation. */
    existingDoc<T extends JsonObject>(token: ConversationDocToken<T>, conversationId: ConversationId): Promise<Draft<T> | undefined>;
    /** Patched by pi2 (#1383): existingDoc() for a session singleton, but undefined, not a refusal, when it is stored or staged at a version other than the token's, found before anything loads or migrates it. */
    sameVersionDoc<T extends JsonObject>(token: SessionDocToken<T>): Promise<Draft<T> | undefined>;
    retireDoc<T extends JsonObject>(token: SessionDocToken<T>): Promise<void>;`;
const anchor = `    retireDoc<T extends JsonObject>(token: SessionDocToken<T>): Promise<void>;`;

export const DOCUMENT_PATCHES = [
	{
		why: "ask whether a session or task singleton exists, or open it, or a conversation singleton, only if it does, without creating it, or a session singleton only at its own version (#1642, #1377, #1383, #1384)",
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
    /** Patched by pi2 (engine/scripts/patch-documents.ts, #1377, #1384): a session singleton, or a conversation or task singleton of exactly that conversation or task, as this transaction would commit it: the live draft doc() gives, or undefined when missing or retired. Creates, allocates, retires and migrates nothing, and reads no conversation or task; a draft left unchanged writes and publishes nothing. */
    existingDoc(token, ...args) {
        try {
            this.#assertOpen();
            const definition = token.definition;
            const scope = definition.scope;
            if ((scope !== "session" && scope !== "conversation" && scope !== "task") || definition.family === true)
                throw new TypeError("Tx.existingDoc() takes a session, conversation or task singleton, not " + definition.kind);
            if (scope === "session" ? args.length !== 0 :
                args.length !== 1 || !Number.isSafeInteger(args[0]) || args[0] <= 0)
                throw new TypeError("Tx.existingDoc() takes " + definition.kind + (scope === "session" ? " alone" : " with one positive safe-integer " + scope + " ID"));
            const resolved = resolveAddress(definition, args);
            this.#assertTaskDocumentsOpen(resolved); // the owner check doc() makes first
            return this.#track(this.#existingDoc(definition, resolved, false));
        }
        catch (error) {
            return Promise.reject(error);
        }
    }
    /** Patched by pi2 (engine/scripts/patch-documents.ts, #1383): existingDoc() for a session singleton, by the same code, but a document stored, cached or staged here at a version other than the token's is a miss, undefined, found before anything materializes, migrates, caches or stages it, rather than a refusal. */
    sameVersionDoc(token, ...args) {
        try {
            this.#assertOpen();
            const definition = token.definition;
            if (definition.scope !== "session" || definition.family === true)
                throw new TypeError("Tx.sameVersionDoc() takes a session singleton, not " + definition.kind);
            if (args.length !== 0)
                throw new TypeError("Tx.sameVersionDoc() takes " + definition.kind + " alone");
            return this.#track(this.#existingDoc(definition, resolveAddress(definition, args), true));
        }
        catch (error) {
            return Promise.reject(error);
        }
    }
    // otherVersionMisses: sameVersionDoc()'s answer, undefined, for another version where existingDoc() refuses it.
    async #existingDoc(definition, resolved, otherVersionMisses) {
        const { id, address } = resolved;
        // After every wait: settled, or the owner task staged as terminal, refuse; true when something was staged meanwhile.
        const resumed = () => {
            this.#assertOpen();
            this.#assertTaskDocumentsOpen(resolved);
            return this.#latestDocumentByAddress.has(id);
        };
        // Opening another version would migrate it, and the commit would store the migration as a base. False only for
        // sameVersionDoc(), whose callers then answer undefined with nothing loaded, installed or staged.
        const sameVersion = (record, version) => {
            if (version === definition.version)
                return true;
            if (otherVersionMisses)
                return false;
            throw new Error("Document " + record.id + " (" + record.kind + ") is at version " + version + ", not " + definition.version + ": Tx.existingDoc() does not migrate it");
        };
        for (;;) {
            const latest = this.#latestDocumentByAddress.get(id);
            if (latest !== undefined) {
                if (latest.retireOnCommit)
                    return undefined;
                const copy = latest.draftPromise === undefined && latest.target?.kind === "fork-copy" ? latest.target : undefined;
                if (copy !== undefined) {
                    // A fork of this transaction staged a copy of its parent's document, still unopened: open it as
                    // doc() does, from its source, but only at the token's own version, so that nothing is migrated.
                    checkRecordScope(definition, copy.record);
                    const stored = await this.#host.storage.document(copy.source.id, copy.source.at, this.#context);
                    resumed();
                    if (this.#latestDocumentByAddress.get(id) !== latest || latest.retireOnCommit || latest.draftPromise !== undefined || latest.target !== copy)
                        continue; // opened by doc(), retired or replaced meanwhile: follow that
                    if (stored === undefined)
                        throw new Error("Fork source document " + copy.source.id + " cannot be read");
                    if (stored.record.scope.kind !== "conversation" || stored.record.kind !== copy.record.kind || stored.record.key !== copy.record.key ||
                        stored.record.history !== copy.record.history || stored.record.fork !== copy.record.fork)
                        throw new Error("Fork source document " + copy.source.id + " does not match the copied record");
                    if (!sameVersion(stored.record, stored.version))
                        return undefined;
                    // As #acquireForkCopy() stages it, with nothing awaited since the last check.
                    const tracker = track(materializeDocumentValue(definition, copy.record, stored.version, stored.value));
                    latest.definition = definition;
                    latest.target = { kind: "created", record: copy.record, version: definition.version, tracker };
                    latest.change = tracker.beginChange();
                    latest.draftPromise = Promise.resolve(latest.change.state);
                    return latest.change.state;
                }
                let draft;
                try {
                    draft = await latest.draftPromise;
                }
                catch (error) {
                    resumed();
                    if (this.#latestDocumentByAddress.get(id) === latest && !latest.retireOnCommit)
                        throw error; // the acquisition failed: its error, passed on unchanged
                    continue;
                }
                resumed();
                if (this.#latestDocumentByAddress.get(id) === latest && !latest.retireOnCommit)
                    // A draft opened through a token of another version is not handed out through this one.
                    return otherVersionMisses && latest.definition.version !== definition.version ? undefined : draft;
                continue; // retired or replaced while it was acquired: follow that
            }
            const gate = this.#host.touch(documentKey(id));
            if (gate !== undefined) {
                await gate;
                if (resumed())
                    continue;
            }
            // Never host.load(), which migrates another version, and which a doc() of this transaction could race:
            // two loads would install two trackers for one address. The cached document is what it returns.
            let loaded = this.#host.cached(id);
            if (loaded === undefined) {
                const record = await this.#host.storage.findDocument(address, "current", this.#context);
                if (resumed())
                    continue;
                if (record === undefined)
                    return undefined;
                const stored = await this.#host.storage.document(record.id, "current", this.#context);
                if (resumed() || this.#host.cached(id) !== undefined)
                    continue; // staged or loaded meanwhile: follow that
                if (stored === undefined)
                    throw new Error("Current document " + record.id + " (" + record.kind + ") cannot be read");
                if (!sameVersion(stored.record, stored.version))
                    return undefined; // sameVersionDoc(): nothing materialized, migrated, cached or staged
                // As host.load() caches it, at the same version, with nothing awaited between this and the staging.
                const value = materializeDocumentValue(definition, stored.record, stored.version, stored.value);
                loaded = { addressId: id, record: stored.record, storedVersion: stored.version, valueVersion: definition.version,
                    deltasSinceBase: stored.deltasSinceBase, tracker: track(value) };
                this.#host.install(loaded);
            }
            checkRecordScope(definition, loaded.record);
            if (!sameVersion(loaded.record, loaded.storedVersion) || !sameVersion(loaded.record, loaded.valueVersion))
                return undefined; // sameVersionDoc(): the cached document is left as it is, and nothing is staged
            // Staged only now, with nothing awaited since the last check: a miss or a refusal has staged nothing.
            const entry = { addressId: id, address, definition, retireOnCommit: false, target: { kind: "loaded", document: loaded } };
            entry.change = loaded.tracker.beginChange();
            entry.draftPromise = Promise.resolve(entry.change.state);
            this.#documents.push(entry);
            this.#latestDocumentByAddress.set(id, entry);
            return entry.change.state;
        }
    }
    retireDoc(token, ...args) {`,
	},
	{ why: "type Tx.hasDoc, Tx.existingDoc and Tx.sameVersionDoc (#1642, #1377, #1383, #1384)", file: `${durable}types.d.ts`, find: anchor, replace: declaration },
	{ why: "type Transaction.hasDoc, Transaction.existingDoc and Transaction.sameVersionDoc (#1642, #1377, #1383, #1384)", file: `${durable}session/transaction.d.ts`, find: anchor, replace: declaration },
];
