// Isolated SQLite harness for the unwired wake-up tests. No engine process, sockets, or Keychain.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, type HarnessSettings, type Tx } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Host } from "../src/extensions.ts";
import type { Engine } from "../src/features.ts";
import { defaultProjectSettings, Projects } from "../src/projects.ts";
import { Agents, Library } from "../src/state.ts";
import { putTeam, type Team, TEAM_SWITCHES, teams } from "../src/teams.ts";

export const projectId = "p-wake-test", team = "t-00000000-0000-0000-0000-000000000001", lead = "test-lead", top = "test-top";
export const scope = { projectId, team };
export const otherTeam = "t-00000000-0000-0000-0000-000000000002", otherLead = "test-other";
export const otherScope = { projectId, team: otherTeam };

export async function withWakeStore(run: (fixture: { commit: <T>(fn: (tx: Tx) => T | Promise<T>) => Promise<T>; read: () => Harness; restart: () => Promise<void>; preview: () => Promise<unknown> }) => Promise<void>, settings?: HarnessSettings): Promise<void> {
	const home = mkdtempSync(join(tmpdir(), "pi2-wake-store-"));
	const before = process.env.PI2_HOME;
	process.env.PI2_HOME = home;
	let harness: Harness | undefined;
	let feature: ReturnType<typeof teams>;
	const read = () => harness!;
	async function restart() {
		await harness?.close(context);
		harness = undefined;
		harness = await Harness.open(await openNodeSqliteStorage(join(home, "session.sqlite")), { registry: createRegistry(), models: createModels(), settings }, context);
		feature = teams({} as Host, { home, harness: read, context: () => context, broadcast() {}, log() {} } as unknown as Engine);
		await feature.start!();
	}
	try {
		await restart();
		await run({ commit: (fn) => read().commit(async (tx) => fn(tx), context), read, restart, preview: () => feature.handlers!["teams.setPreview"]!({ on: true }, undefined as never) });
	} finally {
		try { await harness?.close(context); }
		finally {
			if (before === undefined) delete process.env.PI2_HOME;
			else process.env.PI2_HOME = before;
			rmSync(home, { recursive: true, force: true });
		}
	}
}

export async function projectIn(tx: Tx) {
	const { conversations } = await tx.doc(Library);
	const { agents } = await tx.doc(Agents);
	async function make(id: string): Promise<number> {
		const conversation = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
		agents[id] ??= { id, name: id, projectId, description: "", color: "blue", model: null, thinkingLevel: null, instructions: "", access: "ask", cwd: null, delegates: [], maxTurns: null, createdAt: 1 };
		conversations[conversation] = { title: id, agentId: id, projectId, access: "ask", createdAt: 1, updatedAt: 1 };
		return conversation;
	}
	const root = await make(top), earlier = await make(lead), current = await make(lead), other = await make(otherLead);
	(await tx.doc(Projects)).projects[projectId] = { id: projectId, name: "Test project", folder: null, repository: null, orchestratorId: top, conversation: root, earlier: [], settings: defaultProjectSettings("new"), createdAt: 1, updatedAt: 1 };
	return { root, earlier, current, other };
}

type Ids = Awaited<ReturnType<typeof projectIn>>;
export function teamFixture({ earlier, current }: Ids, extra: Partial<Team> = {}): Team {
	return { id: team, projectId, above: projectId, lead, conversation: current, earlier: [earlier], list: "own", withoutAsking: Object.fromEntries(TEAM_SWITCHES.map((name) => [name, false])) as Team["withoutAsking"], madeBy: { kind: "person" }, createdAt: 1, updatedAt: 1, ...extra };
}
export const teamIn = (tx: Tx, ids: Ids, extra?: Partial<Team>) => putTeam(tx, teamFixture(ids, extra));
export const otherTeamFixture = (ids: Ids) => teamFixture(ids, { id: otherTeam, lead: otherLead, conversation: ids.other, earlier: [] });
