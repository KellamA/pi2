// Roll up already-attributed Usage deltas (projects.md 15.11–15.12). Nothing is read from current membership.
import { type Amount, noSpend } from "./projectspend.ts";

/** The current tree, with the project id as the top team and `above: null` there alone. */
export type SpendTeam = { id: string; above: string | null; lead?: string };
export type SpendDelta = {
	/** Stable conversation usage identity and delta revision, not an agent, team or run id. */
	key: string;
	projectId: string;
	day: string;
	/** The charged team, explicitly the project id for proven top placement. Missing is not top. */
	teamId?: string;
	agentId?: string;
	amount: Amount;
};
export type TeamSpendRow = {
	day: string;
	agents: Record<string, Amount>;
	leads: Record<string, Amount>;
	teams: Record<string, { own: Amount; total: Amount }>;
	unattributed: Amount;
};

function add(to: Amount, from: Amount): void {
	to.cost += from.cost;
	to.tokens += from.tokens;
}

export function projectTeamSpend(projectId: string, day: string, tree: readonly SpendTeam[], deltas: readonly SpendDelta[]): TeamSpendRow {
	const byId = new Map(tree.map((team) => [team.id, team]));
	const under = new Map<string, SpendTeam[]>();
	for (const team of byId.values()) {
		if (team.above === null) continue;
		const children = under.get(team.above);
		if (children === undefined) under.set(team.above, [team]);
		else children.push(team);
	}
	// Start at the top so a team whose chain above it has been removed cannot receive spend.
	const top = byId.get(projectId);
	const order = top?.above === null ? [top] : [];
	const teams = new Map<string, { own: Amount; total: Amount }>();
	for (const team of order) {
		teams.set(team.id, { own: noSpend(), total: noSpend() });
		for (const child of under.get(team.id) ?? []) order.push(child);
	}

	const unattributed = noSpend();
	const agents = new Map<string, Amount>();
	const counted = new Set<string>();
	for (const delta of deltas) {
		if (delta.projectId !== projectId || delta.day !== day || counted.has(delta.key)) continue;
		counted.add(delta.key);
		const team = delta.teamId === undefined ? undefined : teams.get(delta.teamId);
		if (team === undefined) {
			add(unattributed, delta.amount);
			continue;
		}
		add(team.own, delta.amount);
		if (delta.agentId === undefined) continue;
		const agent = agents.get(delta.agentId) ?? noSpend();
		add(agent, delta.amount);
		agents.set(delta.agentId, agent);
	}

	const leads = new Map<string, Amount>();
	// Children are visited before their parent here, and each has exactly one parent in the tree.
	for (const { id, above, lead } of order.reverse()) {
		const team = teams.get(id)!;
		add(team.total, team.own);
		if (above !== null) add(teams.get(above)!.total, team.total);
		const own = lead === undefined ? undefined : agents.get(lead);
		if (lead !== undefined && own !== undefined) leads.set(lead, { ...own });
	}
	return { day, agents: Object.fromEntries(agents), leads: Object.fromEntries(leads), teams: Object.fromEntries(teams), unattributed };
}
