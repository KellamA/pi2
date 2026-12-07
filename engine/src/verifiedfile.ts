// Open a file approved by a path check, and give the caller only its verified descriptor.

import { constants } from "node:fs";
import { type FileHandle, lstat, open, realpath } from "node:fs/promises";

const OPEN_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;

export async function checkedFile(path: string, shown: string) {
	const changed = () => new Error(`"${shown}" changed before it could be read. Nothing from it was returned.`);
	const checked = await lstat(path, { bigint: true }).catch(() => { throw changed(); });
	if (!checked.isFile()) throw new Error(`"${shown}" is not a regular file.`);
	if (await realpath(path).catch(() => undefined) !== path) throw changed();
	return async (): Promise<FileHandle> => {
		const file = await open(path, OPEN_FLAGS).catch(() => { throw changed(); });
		try {
			const actual = await file.stat({ bigint: true });
			if (!actual.isFile() || actual.dev !== checked.dev || actual.ino !== checked.ino ||
				await realpath(path).catch(() => undefined) !== path) throw changed();
			return file;
		} catch {
			await file.close().catch(() => undefined);
			throw changed();
		}
	};
}
