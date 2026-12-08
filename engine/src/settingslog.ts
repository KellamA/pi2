// The line engine.log keeps for each change the person makes to an agent's settings (#1155): a save in the app or from a
// paired device (`agents.save`), Allow everything turned on or off, an allowed command added or removed (in an agent's
// settings, or by an approval answered "rule"), the memory switch; and the other ways the person makes or changes an
// agent (#1190): a duplicate, an agent added to a project, Update from template, and a removed project agent put back.
// An agent the carry-over makes has one too, saying the carry-over made it and not the person (#1215); so does the
// orchestrator `projects.create` makes with its project (#1224).
// The agents document keeps only its latest revision and `pi2.changes` only the changes agents make through tools, so
// without this line nothing could say later whether, or when, an agent was allowed to act without asking.
//
// The line names the agent by its id and the settings that changed by name. For the settings that decide what it may
// reach (7.1 of docs/projects.md), it gives the value before and after, and for a list, what was added and what was
// removed, cut short. Never the text the person wrote: instructions, a description, a name, a set-up command, a
// reference file's path or note, a variable. Those are named as changed and nothing more.

import type { Client } from "./clients.ts";
import { agentValues, same } from "./reach.ts";
import type { AgentProfile } from "./state.ts";

/** At most this many entries of a list are named, each cut to `MAX_ENTRY` characters; the rest are counted. */
const MAX_ENTRIES = 5;
const MAX_ENTRY = 60;

/** Who made the change and from where: the Mac's app, or a paired device by its id (never its name, which the person typed). */
export function changedBy(client: Pick<Client, "device"> | undefined): string {
	return client?.device === undefined ? "by the person in the app" : `by the person from the paired device ${client.device.id}`;
}

/**
 * Who made the change when an approval was answered "rule", which keeps an allowed command: known to be the person,
 * but not whether they answered it in the app or from a paired device, so the line says only what is known (#1190).
 */
export const BY_APPROVAL = "by the person, answering an approval";

/**
 * Who made the change when the carry-over made the agent (#1215): neither the person nor one of their agents, but the
 * engine putting their agents into projects as it starts and as a conversation is made (carryover.ts, 9 of
 * docs/projects.md).
 */
export const BY_CARRY_OVER = "by the carry-over";

const onOff = (value: unknown) => (value === true ? "on" : "off");

/** One entry of a list as the line shows it: on one line, cut short. */
function entry(value: string): string {
	const flat = value.replace(/[\u0000-\u001f\u007f]+/g, " ");
	return flat.length > MAX_ENTRY ? `${flat.slice(0, MAX_ENTRY - 1)}…` : flat;
}

/**
 * `+a +b −c`, at most MAX_ENTRIES of them, then how many more. Entries are compared by `key` and shown by `shown`: an
 * allowed command by its folder and words, and shown by its words alone.
 */
export function listChange<T>(before: readonly T[], after: readonly T[], key: (one: T) => string = String, shown: (one: T) => string = String): string {
	const keys = (list: readonly T[]) => new Set(list.map(key));
	const [had, has] = [keys(before), keys(after)];
	const added = after.filter((one) => !had.has(key(one))).map((one) => `+${entry(shown(one))}`);
	const removed = before.filter((one) => !has.has(key(one))).map((one) => `−${entry(shown(one))}`);
	const all = [...added, ...removed];
	const named = all.slice(0, MAX_ENTRIES).join(" ");
	return all.length > MAX_ENTRIES ? `${named} and ${all.length - MAX_ENTRIES} more` : named;
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : []);
const object = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
/** The allowed commands, each by its folder and its words (`CommandRule`, rules.ts). */
const rules = (value: unknown): { folder: string; words: string[] }[] =>
	Array.isArray(value) ? value.map((rule) => ({ folder: String(object(rule).folder ?? ""), words: strings(object(rule).words) })) : [];
/** An allowed command as the line compares it: in its folder. */
export const ruleKey = (rule: { folder: string; words: readonly string[] }) => `${rule.folder}\u0000${rule.words.join(" ")}`;
/** And as the line shows it: by its words, as the person reads it in the agent's settings; the folder is a path, left out. */
export const ruleShown = (rule: { words: readonly string[] }) => rule.words.join(" ");

/** The settings named only, never with their values: the person's own text, or nothing that widens reach. */
const NAMED_ONLY: [keyof ReturnType<typeof agentValues>, string][] = [
	["name", "name"],
	["description", "description"],
	["color", "colour"],
	["instructions", "instructions"],
	["model", "model"],
	["thinkingLevel", "thinking level"],
	["maxTurns", "turn limit"],
	["compactionTokens", "early summarizing"],
	["codeMode", "code mode"],
	["files", "reference files"],
	["readFolders", "folders it may read"],
	["setup", "set-up command"],
];

/**
 * What changed between two states of an agent, one part a setting: `access: ask → full`, `computer apps: +com.example.notes`,
 * `instructions: changed`. Empty when nothing did. `before` undefined: a new agent, compared with one saved with nothing set.
 */
export function settingsChanged(before: AgentProfile | undefined, after: AgentProfile, memory: { before: boolean; after: boolean } = { before: false, after: false }): string[] {
	const blank: AgentProfile = { id: after.id, name: "", description: "", color: "violet", model: null, thinkingLevel: null, instructions: "", access: "none", cwd: null, delegates: [], maxTurns: null, createdAt: 0 };
	const was = agentValues(before ?? blank, memory.before);
	const now = agentValues(after, memory.after);
	const parts: string[] = [];
	const value = (name: string, from: unknown, to: unknown, show: (one: unknown) => string = String) => {
		if (!same(from, to)) parts.push(`${name}: ${show(from)} → ${show(to)}`);
	};
	const list = (name: string, from: string[], to: string[]) => {
		const change = listChange(from, to);
		if (change !== "") parts.push(`${name}: ${change}`);
	};
	value("access", was.access, now.access);
	value("Allow everything", was.allowEverything, now.allowEverything, onOff);
	// The built-in tools as one list: a key in toolsOff is a tool turned off, one in toolsOn a tool turned on (builtins.ts).
	const tools = (values: typeof was) => [...strings(values.toolsOff).map((key) => `${key} off`), ...strings(values.toolsOn).map((key) => `${key} on`)];
	list("built-in tools", tools(was), tools(now));
	const [computerWas, computerNow] = [object(was.computer), object(now.computer)];
	value("computer use", computerWas.enabled, computerNow.enabled, onOff);
	value("computer ask before each action", computerWas.ask, computerNow.ask, onOff);
	list("computer apps", strings(computerWas.apps), strings(computerNow.apps));
	value("computer test copies", computerWas.testCopies, computerNow.testCopies, onOff);
	const [browserWas, browserNow] = [object(was.browser), object(now.browser)];
	value("browser", browserWas.enabled, browserNow.enabled, onOff);
	value("browser ask before each action", browserWas.ask, browserNow.ask, onOff);
	list("MCP servers", strings(was.mcpServers), strings(now.mcpServers));
	list("delegates", strings(was.delegates), strings(now.delegates));
	value("schedule", object(was.schedule).enabled, object(now.schedule).enabled, onOff);
	value("worktree", was.worktree, now.worktree, onOff);
	const commands = listChange(rules(was.commandRules), rules(now.commandRules), ruleKey, ruleShown);
	if (commands !== "") parts.push(`allowed commands: ${commands}`);
	value("memory", was.memory, now.memory, onOff);
	for (const [key, name] of NAMED_ONLY) if (!same(was[key], now[key])) parts.push(`${name}: changed`);
	// The folder is a path on this Mac: named, never given.
	if ((before?.cwd ?? null) !== (after.cwd ?? null)) parts.push("folder: changed");
	return parts;
}

/**
 * The line for engine.log, without the engine's tag, or null when nothing changed: `agent forge: settings changed by the
 * person in the app: access: ask → full; instructions: changed`, or, with `made`, and `by` the carry-over,
 * `agent forge: made by the carry-over: access: none → read; instructions: changed`.
 */
export function settingsLine(agentId: string, parts: readonly string[], by: string, made = false): string | null {
	if (parts.length === 0) return null;
	return `agent ${agentId}: ${made ? "made" : "settings changed"} ${by}: ${parts.join("; ")}`;
}

/**
 * The line for a removed project agent the person puts back: `agent forge: restored by the person in the app: access: read`.
 * What the agent may reach is named as it is for a new agent, since a restore is the agent's reach coming back (#1190).
 */
export function restoredLine(agentId: string, agent: AgentProfile, by: string): string {
	const parts = settingsChanged(undefined, agent);
	return `agent ${agentId}: restored ${by}${parts.length === 0 ? "" : `: ${parts.join("; ")}`}`;
}
