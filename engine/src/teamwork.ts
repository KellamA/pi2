// Lists kept by pi² (projects.md 15.6), not yet wired to the work dispatcher.
import type { Context } from "@earendil-works/chord/context";
import { defineDoc, type DocumentReader, type Tx } from "@earendil-works/pi-durable";
import type { Project, Who } from "./projects.ts";
import type { ItemResolver, WorkRef } from "./teams.ts";
import { checkWorkTransition, isWorkTier, unknownItem, Work, type WorkAction, type WorkItem, type WorkState, workTransition, yoursAlready } from "./work.ts";

type List = { items: Record<string, WorkItem>; next: number };
export type TeamWorkDoc = { lists: Record<string, List> };
export const TeamWork = defineDoc<TeamWorkDoc>({ kind: "pi2.teamWork", version: 1, scope: "session", initial: () => ({ lists: {} }), checkpointWhen: () => true });

/** Already resolved and authorized by the dispatcher. The owner is the project or the team that owns the list, not a team sharing it. */
export type LocalWorkTarget = { project: Project; list: string; owner: string };
export type LocalWorkWrite = {
	/** The owning team's current lead, if any. The top list gets its lead from the project. */
	lead?: { agentId: string; conversationId: number };
	agentName?: (id: string) => string;
	assigned?: NonNullable<WorkItem["takenBy"]>;
};

function address(list: string) {
	if (list.startsWith("pi2:p-") && list.length > 6) return { kind: "project" as const, key: list.slice(4) };
	if (list.startsWith("pi2:t-") && list.length > 6) return { kind: "team" as const, key: list };
}
function checkedAddress({ project, list, owner }: LocalWorkTarget) {
	const found = address(list);
	if (found === undefined || list !== `pi2:${owner}` || (found.kind === "project") !== (owner === project.id)) {
		throw new Error("The list is not a work list kept by pi² for that owner.");
	}
	return found;
}
const positive = (id: number) => Number.isSafeInteger(id) && id > 0;
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));
function itemAt(list: List | undefined, id: number): WorkItem | undefined {
	const key = String(id);
	return list !== undefined && Object.hasOwn(list.items, key) ? list.items[key] : undefined;
}
function itemForRead(saved: WorkItem): WorkItem {
	const { class: _legacy, ...item } = copy(saved) as WorkItem & { class?: unknown };
	return isWorkTier(item.tier) ? item : { ...item, tier: null };
}

async function listSnapshot(read: DocumentReader, context: Context, target: LocalWorkTarget): Promise<List | undefined> {
	const { kind, key } = checkedAddress(target);
	return kind === "project" ? (await read.snapshot(Work, context))?.projects[key] : (await read.snapshot(TeamWork, context))?.lists[key];
}

/** Read the exact local list in tx, even a detached one. This may open an empty document; it does not authorize the read. */
export const resolveLocalWorkItemIn: ItemResolver = async (tx: Tx, ref: WorkRef) => {
	const found = address(ref.list);
	if (found === undefined || !positive(ref.number)) return undefined;
	const { kind, key } = found;
	const list = kind === "project" ? (await tx.doc(Work)).projects[key] : (await tx.doc(TeamWork)).lists[key];
	const item = itemAt(list, ref.number);
	return item === undefined ? undefined : { title: item.title, state: item.state };
};

async function listIn(tx: Tx, target: LocalWorkTarget): Promise<List | undefined> {
	const { kind, key } = checkedAddress(target);
	return kind === "project" ? (await tx.doc(Work)).projects[key] : (await tx.doc(TeamWork)).lists[key];
}
/** Read an already authorized exact list, without editing it. As with listIn, tx.doc can open an empty backing document.
 * The caller has not staged work changes in this transaction. */
export async function localWorkSnapshotIn(tx: Tx, target: LocalWorkTarget): Promise<readonly { number: number; open: boolean; recorded?: "person" | "agent" }[] | undefined> {
	const list = await listIn(tx, target);
	const saved = list?.items;
	if (saved == null || typeof saved !== "object" || Array.isArray(saved)) return undefined;
	const items: { number: number; open: boolean; recorded?: "person" | "agent" }[] = [];
	for (const [key, item] of Object.entries(saved)) {
		if (item == null || !positive(item.id) || String(item.id) !== key) return undefined;
		const { id: number, state, filedBy: by } = item;
		const open = state === "open" || state === "in_progress" || state === "waiting" || state === "blocked";
		if (!open && state !== "done" && state !== "dropped") return undefined;
		const recorded = by?.kind === "person" ? "person"
			: by?.kind === "agent" && typeof by.agentId === "string" && by.agentId !== "" && positive(by.conversationId) ? "agent" : undefined;
		items.push(recorded === undefined ? { number, open } : { number, open, recorded });
	}
	return items;
}

const listedItems = (list: List | undefined, states?: WorkState[]) =>
	Object.values(list?.items ?? {}).filter((item) => states === undefined || states.includes(item.state)).map(itemForRead);
function shownItem(list: List | undefined, id: number): WorkItem {
	const item = itemAt(list, id);
	if (item === undefined) throw unknownItem(id);
	return itemForRead(item);
}

export const localWork = {
	async list(read: DocumentReader, context: Context, target: LocalWorkTarget, filter: { states?: WorkState[] } = {}): Promise<WorkItem[]> {
		return listedItems(await listSnapshot(read, context, target), filter.states);
	},
	async show(read: DocumentReader, context: Context, target: LocalWorkTarget, id: number): Promise<WorkItem> {
		return shownItem(positive(id) ? await listSnapshot(read, context, target) : undefined, id);
	},
	// Detached values from the same transaction in which the caller checked reach.
	async listIn(tx: Tx, target: LocalWorkTarget, filter: { states?: WorkState[] } = {}): Promise<WorkItem[]> {
		return listedItems(await listIn(tx, target), filter.states);
	},
	async showIn(tx: Tx, target: LocalWorkTarget, id: number): Promise<WorkItem> {
		return shownItem(positive(id) ? await listIn(tx, target) : undefined, id);
	},
	/** Only the stored transition: caller checks roles, reach and switches in tx, and stages any assignment in tx. */
	async applyIn(tx: Tx, target: LocalWorkTarget, action: WorkAction, id: number | null, by: Who, args: Record<string, unknown>, writing: LocalWorkWrite = {}): Promise<{ before: WorkItem | null; item: WorkItem }> {
		const { kind, key } = checkedAddress(target);
		if (action === "file" ? id !== null : id === null || !positive(id)) throw new Error("Give an item number for every work action except file.");
		// Validate a filing before creating its document. Parallel filings can share the draft, so allocate only after acquiring it.
		const filed = action === "file" ? workTransition(null, 1, action, by, args, 0) : undefined;
		const entries = kind === "project" ? (await tx.doc(Work)).projects : (await tx.doc(TeamWork)).lists;
		let list = entries[key];
		const before = id === null ? null : copy(itemAt(list, id) ?? null);
		if (id !== null && before === null) throw unknownItem(id);
		if (before !== null) {
			if (action === "take" && yoursAlready(before, by) !== undefined) return { before, item: itemForRead(before) };
			// The shared table's holder-or-orchestrator rows mean the owner's current lead in a list under the top.
			const owner = kind === "project" ? target.project : { ...target.project, orchestratorId: writing.lead?.agentId ?? "", conversation: writing.lead?.conversationId ?? null };
			checkWorkTransition(owner, before, action, by, writing.agentName);
		}
		const number = id ?? list?.next ?? 1;
		if (!positive(number) || (id === null && (!positive(number + 1) || itemAt(list, number) !== undefined))) throw new Error("This work list cannot give out another number.");
		const at = Date.now();
		const item = filed === undefined ? workTransition(before, number, action, by, args, at, writing.assigned) : { ...filed, id: number, createdAt: at, updatedAt: at };
		if (before !== null && JSON.stringify(before) === JSON.stringify(item)) return { before, item };
		if (list === undefined) {
			entries[key] = { items: {}, next: 1 };
			list = entries[key]!;
		}
		if (id === null) list.next = number + 1;
		list.items[String(number)] = copy(item);
		return { before, item };
	},
};
