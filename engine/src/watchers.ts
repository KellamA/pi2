// Pure watcher policy (projects.md 15.9). Part 3 supplies the committed reads and wires teams.ts's isWatcher.

export type WatcherFacts = {
	readonly teamsOn: boolean;
	readonly wakeups: readonly { on: boolean; tell: "fired" | "found"; carriesOutsideText?: boolean }[];
	readonly mcpServers: readonly string[];
	readonly ownData?: Readonly<Record<string, number>>;
	readonly currentConversation: number | null;
	readonly outsideTextIn?: readonly number[];
};

/** Reasons for the current lead to be a watcher. An empty list means it isn't one, not that its history is safe. */
export function watcherReasons({ teamsOn, wakeups, mcpServers, ownData = {}, currentConversation, outsideTextIn }: WatcherFacts): readonly string[] {
	if (!teamsOn) return [];
	// One fixed sentence per kind of reason; the row must not quote any source or agent-supplied words.
	const why: string[] = [];
	if (wakeups.some((wake) => wake.on && wake.tell === "found" && wake.carriesOutsideText === true)) {
		why.push("A wake-up gives this lead text from outside the project.");
	}
	if (mcpServers.some((server) => !Object.hasOwn(ownData, server))) {
		why.push("A tool server can give this lead text from outside the project.");
	}
	if (currentConversation !== null && outsideTextIn?.includes(currentConversation)) {
		why.push("This conversation has already received text from outside the project.");
	}
	return why;
}

const builtins = new Set(["work", "propose", "team", "needs_you"]);

/**
 * Narrow resolved names for a watcher, never add to them. `tools` is the live MCP catalogue for this lead's configured
 * servers alone, using their registered tool names. Callers still check standing, action, scope and dispatch identity.
 */
export function watcherToolNames(
	names: readonly string[],
	allowed: ReadonlySet<string>,
	tools: readonly { name: string; readOnly?: boolean }[],
): ReadonlySet<string> {
	const readOnly = new Set(tools.filter((tool) => tool.readOnly === true).map((tool) => tool.name));
	return new Set(names.filter((name) => builtins.has(name) || (name.startsWith("mcp__") && allowed.has(name) && readOnly.has(name))));
}
