import type { Context } from "@earendil-works/chord/context";
import { type CommitResult, SessionFailed, type Storage, StorageRequestError } from "@earendil-works/pi-durable";

const failures = new WeakSet<Error>();
/** A Storage call besides a commit that failed: pi-durable fails the Session for it as for a commit (#1254). */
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
				// What pi-durable lets fail that read alone, as saying nothing of the store, stays as it is.
				const context = args.at(-1) as Partial<Context> | undefined;
				if (error instanceof StorageRequestError || context?.abortSignal?.aborted === true) throw error;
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
 * by whatever error, so that nothing more is saved until the engine opens it again.
 */
export function isStorageFailure(error: unknown): boolean {
	return error instanceof SessionFailed || (error instanceof Error && (failures.has(error) || readFailures.has(error)));
}
