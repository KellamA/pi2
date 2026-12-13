// `tx.doc()` on a session singleton that is not stored creates it: the commit mints its id and writes its initial value.
// A commit that only needs to know whether the document is there, and must leave it absent when it is not, has no way to
// ask without that write. This adds `tx.hasDoc(token)` for session singletons alone (#1642): whether the document
// exists as this transaction would commit it, as stored or as staged earlier in the same transaction. It stages,
// creates, allocates and retires nothing, so a miss leaves the commit as it was.
//
// It reads as `retireDoc()` finds what it retires: after the key's gate, so a commit admitted earlier in the group and
// not yet published is waited for, then the Session's cache, then Storage's current record. What the transaction staged
// itself wins: a retirement staged here is absent, an acquisition is present once it has its draft, and its error, if
// it fails, is the caller's as it is `doc()`'s. Something staged while the read was under way is followed instead of
// the read. The operation is tracked like every other, so a callback that settles without awaiting it fails its commit.
// A conversation or task document, or a family member, is refused: those need their owner's checks, which this does not
// make. Nothing in the engine calls it yet.
const durable = "node_modules/@earendil-works/pi-durable/dist/";
const declaration = `    /** Patched by pi2 (#1642): whether a session singleton exists in this transaction, as stored or staged here; stages nothing. */
    hasDoc<T extends JsonObject>(token: SessionDocToken<T>): Promise<boolean>;
    retireDoc<T extends JsonObject>(token: SessionDocToken<T>): Promise<void>;`;
const anchor = `    retireDoc<T extends JsonObject>(token: SessionDocToken<T>): Promise<void>;`;

export const DOCUMENT_PATCHES = [
	{
		why: "ask whether a session singleton exists without creating it (#1642)",
		file: `${durable}session/transaction.js`,
		find: `    retireDoc(token, ...args) {`,
		replace: `    /** Patched by pi2 (engine/scripts/patch-documents.ts, #1642): whether a session singleton exists in this transaction, as stored or as staged here. Stages, creates, allocates and retires nothing. */
    hasDoc(token) {
        try {
            this.#assertOpen();
            const definition = token.definition;
            if (definition.scope !== "session" || definition.family === true)
                throw new TypeError("Tx.hasDoc() takes a session singleton, not " + definition.kind);
            return this.#track(this.#hasDoc(resolveAddress(definition, [])));
        }
        catch (error) {
            return Promise.reject(error);
        }
    }
    async #hasDoc({ id, address }) {
        for (;;) {
            const latest = this.#latestDocumentByAddress.get(id);
            if (latest === undefined) {
                const gate = this.#host.touch(documentKey(id));
                if (gate !== undefined)
                    await gate;
                const found = this.#host.cached(id) !== undefined ||
                    (await this.#host.storage.findDocument(address, "current", this.#context)) !== undefined;
                this.#assertOpen();
                if (!this.#latestDocumentByAddress.has(id))
                    return found;
                continue; // staged here while the read was under way: follow what was staged
            }
            if (latest.retireOnCommit)
                return false;
            await latest.draftPromise; // another call's acquisition: its error is that call's, passed on unchanged
            this.#assertOpen();
            if (this.#latestDocumentByAddress.get(id) === latest && !latest.retireOnCommit)
                return true;
        }
    }
    retireDoc(token, ...args) {`,
	},
	{ why: "type Tx.hasDoc (#1642)", file: `${durable}types.d.ts`, find: anchor, replace: declaration },
	{ why: "type Transaction.hasDoc (#1642)", file: `${durable}session/transaction.d.ts`, find: anchor, replace: declaration },
];
