// Lists kept by pi² (projects.md 15.6), not yet wired to the work dispatcher.
import type { Context } from "@earendil-works/chord/context";
import { defineDoc, type DocumentReader, type JsonObject, type SessionDocToken, type Tx } from "@earendil-works/pi-durable";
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

const absent = Symbol("work document absent");
function localDocument<T extends JsonObject>(token: SessionDocToken<T>) {
	// Tx has no optional document read; a snapshot can see old data (or queue behind this commit). At the same address,
	// an initial function that declines creation lets Tx find existing drafts without making an absent document.
	const existing = defineDoc<T>({ ...token.definition, initial: () => { throw absent; } });
	return {
		async read(tx: Tx) {
			try { return await tx.doc(existing); }
			catch (error) { if (error !== absent) throw error; }
		},
		async create(tx: Tx) {
			// Only after a miss above: discard the failed acquisition so Tx can acquire the address with a real initial
			// value. The failed acquisition has no incarnation to retire, and no retirement is stored.
			try { await tx.retireDoc(existing); }
			catch (error) { if (error !== absent) throw error; }
			return tx.doc(token);
		},
	};
}
const teamDocument = localDocument(TeamWork);
const projectDocument = localDocument(Work);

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

/** Resolve the exact stored local list, including a detached one. Not a check that the caller may read it. */
export const resolveLocalWorkItemIn: ItemResolver = async (tx: Tx, ref: WorkRef) => {
	const found = address(ref.list);
	if (found === undefined || !positive(ref.number)) return undefined;
	const { kind, key } = found;
	const list = kind === "project" ? (await projectDocument.read(tx))?.projects[key] : (await teamDocument.read(tx))?.lists[key];
	const item = itemAt(list, ref.number);
	return item === undefined ? undefined : { title: item.title, state: item.state };
};

export const localWork = {
	async list(read: DocumentReader, context: Context, target: LocalWorkTarget, filter: { states?: WorkState[] } = {}): Promise<WorkItem[]> {
		const list = await listSnapshot(read, context, target);
		return Object.values(list?.items ?? {}).filter((item) => filter.states === undefined || filter.states.includes(item.state)).map(itemForRead);
	},
	async show(read: DocumentReader, context: Context, target: LocalWorkTarget, id: number): Promise<WorkItem> {
		const item = positive(id) ? itemAt(await listSnapshot(read, context, target), id) : undefined;
		if (item === undefined) throw unknownItem(id);
		return itemForRead(item);
	},
	/** Only the stored transition: caller checks roles, reach and switches in tx, and stages any assignment in tx. */
	async applyIn(tx: Tx, target: LocalWorkTarget, action: WorkAction, id: number | null, by: Who, args: Record<string, unknown>, writing: LocalWorkWrite = {}): Promise<{ before: WorkItem | null; item: WorkItem }> {
		const { kind, key } = checkedAddress(target);
		if (action === "file" ? id !== null : id === null || !positive(id)) throw new Error("Give an item number for every work action except file.");
		const projects = kind === "project" ? (await projectDocument.read(tx))?.projects : undefined;
		const lists = kind === "team" ? (await teamDocument.read(tx))?.lists : undefined;
		let list = (projects ?? lists)?.[key];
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
		const item = workTransition(before, number, action, by, args, Date.now(), writing.assigned);
		if (before !== null && JSON.stringify(before) === JSON.stringify(item)) return { before, item };
		if (list === undefined) {
			const entries = kind === "project" ? projects ?? (await projectDocument.create(tx)).projects : lists ?? (await teamDocument.create(tx)).lists;
			entries[key] = { items: {}, next: 1 };
			list = entries[key]!;
		}
		if (id === null) list.next = number + 1;
		list.items[String(number)] = copy(item);
		return { before, item };
	},
};
