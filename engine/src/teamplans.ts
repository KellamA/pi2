// Teams, piece 16 (#1386; docs/projects.md 15.7). Inert comparisons, not requests or approvals.
import { moveWidens, teamFieldWidens, type MoveAuthority } from "./reach.ts";
import { TEAM_SWITCHES, type Team, type TeamSwitch, type WorkRef } from "./teams.ts";

export type TeamFields = Partial<{
	name: string;
	folder: string | null;
	list: Team["list"];
	withoutAsking: Partial<Record<TeamSwitch, boolean>>;
	wakeAbove: boolean;
	lookOver: "person" | "turn";
	startsFresh: NonNullable<Team["startsFresh"]> | null;
	watcherTools: string[];
	lead: string;
	members: { agentId: string; teamId: string }[];
	mcpServers: string[];
	sharedFiles: { path: string; readers: string[] }[];
	above: string;
	answerQuestions: boolean;
}>;

type TeamReleaseRow = { id: string; teamId: string; ref: WorkRef; state: "pending" | "released" | "unknown" | "failed" };
type Adoption = {
	sourceProject: string;
	destinationProject: string;
	id: string;
	from: string;
	to: string;
} & (
	| { kind: "schedule"; held?: true }
	| { kind: "agent" | "conversation" | "list" | "folder" | "worktree" | "rules" | "notes"; held?: never }
);
type Values = Omit<Required<TeamFields>, "withoutAsking"> & Record<`withoutAsking.${TeamSwitch}`, boolean> & {
	paused: boolean;
	removedAt: number;
	depth: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10;
	move: MoveAuthority;
	release: TeamReleaseRow;
	adoption: Adoption;
	endedHandoff: string;
};
type UnmarkedPlanChange = {
	[F in keyof Values]: { target: string; field: F; before: Values[F] | null; after: Values[F] | null };
}[keyof Values];
type Consequence = Extract<UnmarkedPlanChange, { field: "release" | "adoption" | "endedHandoff" }>;
export type TeamPlanChange = (Consequence & { widens: false }) | (Exclude<UnmarkedPlanChange, Consequence> & { widens: boolean });

function isConsequence(change: UnmarkedPlanChange): change is Consequence {
	return change.field === "release" || change.field === "adoption" || change.field === "endedHandoff";
}

type PlanItem = { key: string; need: string; state: "waiting" | "allowed" | "denied" };
export type TeamPlanRow = {
	plan: string;
	revision: number;
	action: "make" | "set" | "remove" | "removeTeam" | "restore" | "join" | "makeProjectAgain";
	projectId: string;
	target: string;
	expiresAt: number;
	ready: boolean;
	changes: TeamPlanChange[];
	items: PlanItem[];
	partHidden?: true;
};

const scalarFields = new Set<string>([
	"name", "folder", "wakeAbove", "lookOver", "lead", "above", "answerQuestions", "paused", "removedAt", "depth", "endedHandoff",
]);

function whenSet<T>(value: T | null, pick: (value: T) => T): T | null {
	return value === null ? null : pick(value);
}

function moveValue(value: MoveAuthority): MoveAuthority {
	const { switches, folder, list, read, file, note, ownerActions } = value;
	return {
		switches: Object.fromEntries(TEAM_SWITCHES.map((name) => [name, switches[name]])) as MoveAuthority["switches"],
		folder, list, read: [...read], file: [...file], note: [...note], ownerActions: [...ownerActions],
	};
}

/** Use only the wire fields, even when the internal comparison comes from a richer stored record. */
function wireChange(change: UnmarkedPlanChange): UnmarkedPlanChange {
	const { target, field, before, after } = change;
	switch (field) {
		case "list": {
			const pick = (list: Values["list"]) => typeof list === "string" ? list : { owner: list.owner, name: list.name };
			return { target, field, before: whenSet(before, pick), after: whenSet(after, pick) };
		}
		case "startsFresh": {
			const pick = ({ every }: NonNullable<Team["startsFresh"]>) => ({ every });
			return { target, field, before: whenSet(before, pick), after: whenSet(after, pick) };
		}
		case "watcherTools":
		case "mcpServers":
			return { target, field, before: whenSet(before, (ids) => [...ids]), after: whenSet(after, (ids) => [...ids]) };
		case "members": {
			const pick = (members: Values["members"]) => members.map(({ agentId, teamId }) => ({ agentId, teamId }));
			return { target, field, before: whenSet(before, pick), after: whenSet(after, pick) };
		}
		case "sharedFiles": {
			const pick = (shares: Values["sharedFiles"]) => shares.map(({ path, readers }) => ({ path, readers: [...readers] }));
			return { target, field, before: whenSet(before, pick), after: whenSet(after, pick) };
		}
		case "move":
			return { target, field, before: whenSet(before, moveValue), after: whenSet(after, moveValue) };
		case "release": {
			const pick = ({ id, teamId, ref, state }: TeamReleaseRow) => ({ id, teamId, ref: { list: ref.list, number: ref.number }, state });
			return { target, field, before: whenSet(before, pick), after: whenSet(after, pick) };
		}
		case "adoption": {
			const pick = ({ sourceProject, destinationProject, kind, id, from, to, held }: Adoption): Adoption => {
				const translation = { sourceProject, destinationProject, id, from, to };
				return kind === "schedule" && held === true ? { ...translation, kind, held } : { ...translation, kind };
			};
			return { target, field, before: whenSet(before, pick), after: whenSet(after, pick) };
		}
		default:
			if (!scalarFields.has(field) && !TEAM_SWITCHES.some((name) => field === `withoutAsking.${name}`)) {
				throw new Error("This plan is no longer available.");
			}
			// The original discriminant still pairs both values after selecting the four wire keys.
			return { target, field, before, after } as typeof change;
	}
}

/** Input is an engine comparison of validated values, not a request body. */
export function planChange(change: UnmarkedPlanChange): TeamPlanChange {
	const wire = wireChange(change);
	if (isConsequence(wire)) return { ...wire, widens: false };
	const { field, before, after } = wire;
	const widens = field === "move" ? moveWidens(before, after) : teamFieldWidens(field, before, after);
	return { ...wire, widens };
}

type PlanVisibility = {
	change: (change: TeamPlanChange) => boolean;
	item: (item: PlanItem) => boolean;
};

/** The caller has already checked the row's scope. Its predicates check all the refs and values of each entry. */
export function projectTeamPlan(row: TeamPlanRow, visible: PlanVisibility): TeamPlanRow {
	const { plan, revision, action, projectId, target, expiresAt } = row;
	const changes = row.changes.filter((change) => visible.change(change)).map((change): TeamPlanChange => {
		const wire = wireChange(change);
		return isConsequence(wire) ? { ...wire, widens: false } : { ...wire, widens: change.widens };
	});
	const items = row.items.filter((item) => visible.item(item)).map(({ key, need, state }) => ({ key, need, state }));
	const partHidden = row.partHidden === true || changes.length !== row.changes.length || items.length !== row.items.length;
	return { plan, revision, action, projectId, target, expiresAt, ready: !partHidden && row.ready, changes, items, ...(partHidden ? { partHidden } : {}) };
}
