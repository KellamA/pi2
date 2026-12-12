// Wake-up finds (projects.md 15.8). The caller supplies an admitted find and the current, oldest-first queue.

import type { LimitReading } from "./projects.ts";

export type WatcherFind = { at: number; text: string; run?: FindReceipt & { confirmed?: LimitReading[] } };

/** Private receipt for already admitted finds, not a launch ticket. Pause and the cap may advance generation. */
export type FindReceipt = { key: string; revision: number; binding: string; lead: string; conversation: number };

export const findKey = (id: string, runId: string) => `wakeup:${id}:${runId}`;

const FIND_LIMIT = 4_000;
const PENDING_LIMIT = 50;
const partLine = (part: number, total: number): string => `Part ${part} of ${total} of one find:\n`;

function chunkFind(find: WatcherFind, room: number): { chunks: WatcherFind[]; total: number } {
	const { text } = find;
	// The total's digit width changes the payload capacity; lay it out again whenever that width grows.
	let total = 1;
	for (;;) {
		const kept: string[] = [];
		let count = 0;
		for (let start = 0; start < text.length;) {
			let end = Math.min(start + FIND_LIMIT - partLine(++count, total).length, text.length);
			if (/[\ud800-\udbff][\udc00-\udfff]/.test(text.slice(end - 1, end + 1))) end--;
			if (count <= room) kept.push(text.slice(start, end));
			start = end;
		}
		if (String(count).length === String(total).length) {
			return { chunks: kept.map((part, i) => ({ ...find, text: partLine(i + 1, count) + part })), total: count };
		}
		total = count;
	}
}

/** Leave an over-cap queue intact. `unqueued` counts the pieces that did not fit, not text or runs. */
export function queueWatcherFind(pending: readonly WatcherFind[], find: WatcherFind, confirmedTeamName: string): {
	pending: WatcherFind[]; unqueued: number; turnOff: boolean; offBecause: string | undefined;
} {
	const room = PENDING_LIMIT - pending.length;
	const { chunks, total } = find.text.length <= FIND_LIMIT
		? { chunks: room > 0 ? [find] : [], total: 1 }
		: chunkFind(find, room);
	const next = [...pending, ...chunks];
	const turnOff = next.length >= PENDING_LIMIT;
	return {
		pending: next, unqueued: total - chunks.length, turnOff,
		offBecause: turnOff ? `50 finds are waiting for ${confirmedTeamName}: it was turned off until they are given.` : undefined,
	};
}

/** Take a whole prefix of the admitted chunks. A held run does not stand in the way of an admitted one. */
export function takeWatcherFinds(pending: readonly WatcherFind[], admitted: (find: WatcherFind) => boolean = () => true) {
	let length = 0;
	const given: WatcherFind[] = [], remaining: WatcherFind[] = [];
	for (const find of pending) {
		if (admitted(find)) {
			length += find.text.length;
			if (length <= FIND_LIMIT) { given.push(find); continue; }
		}
		remaining.push(find);
	}
	const closing = remaining.length === 0 || given.length === 0 ? ""
		: `\nand ${remaining.length} more ${remaining.length === 1 ? "find" : "finds"}, given at your next wake`;
	return { text: given.map(({ text }) => text).join("\n\n") + closing, pending: remaining, given };
}

/** Keep the finds block (including its closing line) apart from the fixed words, for outside-text marking. */
export function composeWatcherWake({ tell, words }: { tell: "fired" | "found"; words: string }, finds: string): {
	words: string; finds?: string;
} {
	return tell === "fired" ? { words } : { words, finds };
}
