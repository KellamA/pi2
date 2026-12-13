// Team rules and notes share ordered, revisioned edits; their scope and writes are checked by the caller.
import { isDeepStrictEqual } from "node:util";

export type TeamCollection<T> = { revision: number; next: number; items: T[] };

export type TeamEdit =
	| { action: "add"; text: string }
	| { action: "edit"; id: string; text: string }
	| { action: "remove"; id: string }
	| { action: "move"; id: string; before: string | null };

export type TeamPatch<T> = {
	id: string;
	revision: number;
	before: { item: T; at: number } | null;
	after: { item: T; at: number } | null;
};

/**
 * Apply one receipt to plain stored values, leaving the book and receipt untouched. Positions are zero-based in
 * their respective lists. For a move, the caller resolves the anchor after taking the moving item out; null means
 * the length of that shortened list. Item values are shared, not copied: treat both snapshots as read-only.
 */
export function patchCollection<T extends { id: string }>(book: TeamCollection<T>, patch: TeamPatch<T>, cap: number): TeamCollection<T> {
	const { id, revision, before, after } = patch;
	if (revision !== book.revision) throw new Error("This collection changed. Read it again.");
	const at = book.items.findIndex((item) => item.id === id);
	if (before === null ? at !== -1 : at === -1 || at !== before.at || !isDeepStrictEqual(book.items[at], before.item)) {
		throw new Error("This collection changed. Read it again.");
	}
	if (before === null && after === null) throw new Error("The patch must name an item before or after the edit.");
	if (!Number.isSafeInteger(revision) || revision < 0 || revision === Number.MAX_SAFE_INTEGER) {
		throw new Error("Cannot advance the collection revision.");
	}

	let next = book.next;
	if (after !== null) {
		if (after.item.id !== id) throw new Error("The patch must keep the item's id.");
		const last = book.items.length - (before === null ? 0 : 1);
		if (!Number.isInteger(after.at) || after.at < 0 || after.at > last) {
			throw new Error(`Position must be a whole number from 0 to ${last}.`);
		}
		if (before === null) {
			if (book.items.length >= cap) throw new Error(`This collection already has ${cap} items, the most it can have. Remove one first.`);
			// A new item uses next; a restored one can be older. Neither it nor Undo releases an allocated id.
			if (/^[rn][1-9]\d*$/.test(id)) {
				next = Math.max(next, Number(id.slice(1)) + 1);
				if (!Number.isSafeInteger(next)) throw new Error("Cannot advance the collection's next id.");
			}
		}
	}

	const items = book.items.slice();
	if (before !== null) items.splice(at, 1);
	if (after !== null) items.splice(after.at, 0, after.item);
	return { revision: revision + 1, next, items };
}

/** Undo only at the revision the forward patch produced. Undo is itself a new revision, not a rewind. */
export function invertTeamPatch<T>(patch: TeamPatch<T>): TeamPatch<T> {
	return { id: patch.id, revision: patch.revision + 1, before: patch.after, after: patch.before };
}
