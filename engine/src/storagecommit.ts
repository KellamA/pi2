import type { Context } from "@earendil-works/chord/context";
import { type CommitResult, SessionFailed, type Storage, StorageRequestError } from "@earendil-works/pi-durable";

const failures = new WeakSet<Error>();
/**
 * A Storage call besides a commit that failed (#1254): pi-durable fails the Session for it as for a commit, unless the
 * read's caller had cancelled it by then, when it fails that read alone and still rethrows the store's own error.
 */
const readFailures = new WeakSet<Error>();

/** The Storage calls pi-durable guards besides commit, each with its read's context last, if it has one. */
const STORE_READS = [
	"mintId", "conversation", "scanConversations", "entry", "findLatestHeadMarker", "scanEntries", "task", "scanTasks",
	"submission", "scanSubmissions", "submissionByRequest", "findDocument", "document", "scanDocuments",
] as const satisfies readonly (keyof Storage)[];

/** Mark errors at the store, not around Harness.commit: its edit may refuse in the engine's own words. */
export function markStorageCommits<T extends Storage>(storage: T, log: (...parts: unknown[]) => void): T {
	const mark = (thrown: unknown, kept: WeakSet<Error>, what: string): Error => {
		// Keep the original message, code, stack and any rollback error for the Mac and pi-durable.
		const error = thrown instanceof Error ? thrown : new Error(String(thrown), { cause: thrown });
		kept.add(error);
		log(what, error);
		return error;
	};
	const commit = storage.commit.bind(storage);
	storage.commit = async (...args) => {
		let result: CommitResult;
		try {
			result = await commit(...args);
		} catch (error) {
			throw mark(error, failures, "storage: a commit could not be written:");
		}
		return "refused" in result ? { ...result, refused: mark(result.refused, failures, "storage: a commit could not be written:") } : result;
	};
	const calls = storage as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
	for (const name of STORE_READS) {
		const read = calls[name]!.bind(storage);
		calls[name] = async (...args) => {
			try {
				return await read(...args);
			} catch (error) {
				// An invalid read, in pi-durable's own words of what was asked, says nothing of the store: it stays as it is.
				if (error instanceof StorageRequestError) throw error;
				const signal = (args.at(-1) as Partial<Context> | undefined)?.abortSignal;
				if (signal?.aborted === true) {
					// The cancellation itself stays the cancellation, for pi-durable and for whoever asked.
					if (error === signal.reason || (error instanceof Error && error.name === "AbortError")) throw error;
					// A real failure of the store that came as its read was cancelled: pi-durable lets it fail that read alone,
					// by the signal, whatever is marked here, and rethrows it to whoever asked, so it is marked to be told in
					// fixed words, as any failed read is, and not in SQLite's, which can name the Mac's path.
					throw mark(error, readFailures, "storage: a read failed as it was cancelled:");
				}
				throw mark(error, readFailures, "storage: a read failed:");
			}
		};
	}
	return storage;
}

/** Recognize the same failure if pi-durable reports that the session already failed because of it. */
export function isStorageCommitFailure(error: unknown): boolean {
	const original = error instanceof SessionFailed ? error.cause : error;
	return original instanceof Error && failures.has(original);
}

/**
 * Whether the store failed under a request (#1254): a commit or a read failed, or pi-durable's Session had failed already,
 * by whatever error, so that nothing more is saved until the engine opens it again. A read that failed as it was
 * cancelled counts too, though it did not fail the Session: its error is still the store's own.
 */
export function isStorageFailure(error: unknown): boolean {
	return error instanceof SessionFailed || (error instanceof Error && (failures.has(error) || readFailures.has(error)));
}

// ---- What engine.log says of a failed store (#1254): here, since remote.ts and devices.ts each say it of their own.

/**
 * The most characters of a fault's own words that one line is said with: a fault can carry a deep stack, or a value a
 * phone chose, and engine.log is never rotated. The line's fixed words come on top of it.
 */
export const MAX_FAULT_DETAIL = 4096;

/** What a fault is said with when it is an error that has neither a stack nor a message: fixed words of our own. */
const ERROR_WITH_NO_WORDS = "an error with no words";

/** What a fault is said with when it is an object, an array or a function: never its own text, which can throw or be vast. */
const NOT_AN_ERROR = "a value that is not an error";

/** What a fault is said with when even reading it threw: a getter on `stack`, say. */
const UNSPEAKABLE_FAULT = "a fault that could not be put in words";

/**
 * A fault's own words, always a string of at most `MAX_FAULT_DETAIL` characters, and never a throw of its own: a fault
 * is `unknown` out of a `catch`, so it can be anything a step threw, and `engine.log` is never rotated.
 *
 * An error is said by its `stack`, its `message` when the stack is no string, or `ERROR_WITH_NO_WORDS`; a string, a
 * number, a boolean, a bigint, a symbol, `undefined` and `null` by `String` of themselves (which does not throw for any
 * of them); anything else — an object, an array, a function — by `NOT_AN_ERROR`, never `String(value)` or
 * `JSON.stringify(value)`, since an object's own `toString` can throw and its keys can number in the hundreds of
 * thousands, which `util.inspect` in `log` writes out (devices.ts's `said` refuses an object's text for the same
 * reason). Reading a fault's `stack` can throw as well, so the whole is in a `try`.
 */
export function faultWords(error: unknown): string {
	try {
		const words =
			error instanceof Error
				? typeof error.stack === "string"
					? error.stack
					: typeof error.message === "string"
						? error.message
						: ERROR_WITH_NO_WORDS
				: typeof error === "string" || typeof error === "number" || typeof error === "boolean" || typeof error === "bigint" || typeof error === "symbol" || error === undefined || error === null
					? String(error)
					: NOT_AN_ERROR;
		return words.slice(0, MAX_FAULT_DETAIL);
	} catch {
		return UNSPEAKABLE_FAULT;
	}
}

/** When the first count of one failed store's repeats is said, after its first line. */
const FAILED_STORE_FIRST_MS = 60_000;

/** The longest wait between two counts of one failed store: past the first hour, at most a line an hour. */
const FAILED_STORE_MOST_MS = 3_600_000;

/** The most characters of a failed store's cause its first line says: the store's own line has it whole. */
export const MAX_FAILED_STORE_CAUSE = 300;

/** Of one failed store: when its first line was said, when its last, the wait before the next, and the repeats since. */
type FailedStoreSaid = { first: number; at: number; every: number; more: number };

/**
 * A failed store's cause in one short line: an error's message, never its stack, with control characters and line and
 * paragraph separators made one space, and at most `MAX_FAILED_STORE_CAUSE` characters. Never a throw of its own.
 */
function causeInOneLine(cause: unknown): string {
	let words: string;
	try {
		words = cause instanceof Error ? (typeof cause.message === "string" && cause.message !== "" ? cause.message : ERROR_WITH_NO_WORDS) : faultWords(cause);
	} catch {
		words = UNSPEAKABLE_FAULT;
	}
	const line = words.slice(0, MAX_FAULT_DETAIL).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();
	if (line.length <= MAX_FAILED_STORE_CAUSE) return line;
	// Not half a character at the cut.
	return `${line.slice(0, MAX_FAILED_STORE_CAUSE).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/**
 * A tally of one kind of line engine.log says when something meets the Mac's failed store (#1254): it answers what to
 * say of each SessionFailed met, or null while nothing more is to be said. A failed Session stays failed until the engine
 * opens it again, and whatever polls meets it every time: a line each would grow engine.log, which is never rotated,
 * without end. So the first to meet a store's failure is said, as `first` and the failure's cause in one short line
 * (`causeInOneLine`; the store's own line, said as it failed, has it whole); those after it are only counted, and
 * `counted` says how many, with when the first was said, once a minute has passed, then after twice as long each time,
 * up to an hour: six lines the first hour the store stays failed, then one an hour.
 *
 * Each tally keeps its own, by the cause pi-durable keeps for the failed Session: every SessionFailed of one Session holds
 * the same error as its cause, and another failure's is said as its own first. A WeakMap, so that nothing of who met it
 * is kept, and an entry goes with the Session's failure. A cause that is no object, which a store's own failure never is
 * (`markStorageCommits` makes it an error), is counted in one entry.
 */
export function failedStoreTally(counted: (more: number, first: string) => string): (first: string, error: SessionFailed, now?: number) => string | null {
	const said = new WeakMap<object, FailedStoreSaid>();
	let causeless: FailedStoreSaid | undefined;
	return (first, error, now = Date.now()) => {
		const cause: unknown = error.cause;
		const keyed = (typeof cause === "object" && cause !== null) || typeof cause === "function";
		const known = keyed ? said.get(cause as object) : causeless;
		if (known === undefined) {
			const entry: FailedStoreSaid = { first: now, at: now, every: FAILED_STORE_FIRST_MS, more: 0 };
			if (keyed) said.set(cause as object, entry);
			else causeless = entry;
			return `${first} ${causeInOneLine(cause)}`;
		}
		known.more += 1;
		if (now - known.at < known.every) return null;
		const more = known.more;
		known.at = now;
		known.more = 0;
		known.every = Math.min(known.every * 2, FAILED_STORE_MOST_MS);
		return counted(more, new Date(known.first).toISOString());
	};
}
