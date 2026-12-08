import { type CommitResult, SessionFailed, type Storage } from "@earendil-works/pi-durable";

const failures = new WeakSet<Error>();

/** Mark errors at the store, not around Harness.commit: its edit may refuse in the engine's own words. */
export function markStorageCommits<T extends Storage>(storage: T, log: (...parts: unknown[]) => void): T {
	const mark = (thrown: unknown): Error => {
		// Keep the original message, code, stack and any rollback error for the Mac and pi-durable.
		const error = thrown instanceof Error ? thrown : new Error(String(thrown), { cause: thrown });
		failures.add(error);
		log("storage: a commit could not be written:", error);
		return error;
	};
	const commit = storage.commit.bind(storage);
	storage.commit = async (...args) => {
		let result: CommitResult;
		try {
			result = await commit(...args);
		} catch (error) {
			throw mark(error);
		}
		return "refused" in result ? { ...result, refused: mark(result.refused) } : result;
	};
	return storage;
}

/** Recognize the same failure if pi-durable reports that the session already failed because of it. */
export function isStorageCommitFailure(error: unknown): boolean {
	const original = error instanceof SessionFailed ? error.cause : error;
	return original instanceof Error && failures.has(original);
}
