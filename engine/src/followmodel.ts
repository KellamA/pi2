// A project's conversations follow their agents. Admission and append must agree on what that means.
import { AgentDoc, type ConversationId, LiveDoc, type Tx } from "@earendil-works/pi-durable";
import { isPutAway } from "./archive.ts";
import { isChat } from "./chat.ts";
import { defaultModelThinking, defaultNow, heldChoice, offersModel, sameModel } from "./defaultmodel.ts";
import { agents, library } from "./indexes.ts";
import { inProject, type Project, Projects } from "./projects.ts";
import { defaultThinking } from "./providers.ts";
import { sideChatNext } from "./sidechat.ts";
import { agentOf, type AgentProfile, Agents, Library, type Meta, type ModelRef } from "./state.ts";

type Followed = { model: ModelRef; thinkingLevel: string | null };
const choices = new WeakMap<Tx, Map<number, Followed | null>>();

/** What a conversation takes at its next message, as last stored (docs/projects.md, 3.4 and 6.7). */
export function followedModel(id: number, meta: Meta | undefined): Followed | undefined {
	return choice(id, meta, library.conversations, () => inProject(id), () => agentOf(meta, agents));
}

function choice(id: number, meta: Meta | undefined, conversations: Record<string, Meta>, projectOf: () => Project | undefined,
	agentFor: () => AgentProfile | undefined): Followed | undefined {
	if (meta?.sideChat !== undefined) return isPutAway(meta) ? undefined : sideChatNext(meta.sideChat.projectId).next;
	if (meta === undefined || meta.ownModel === true || isChat(meta) || meta.version === true || isPutAway(meta)) return undefined;
	if (meta.parent !== undefined && isPutAway(conversations[String(meta.parent)])) return undefined;
	const project = projectOf();
	if (project === undefined || project.earlier.includes(id)) return undefined;
	const agent = agentFor();
	if (agent === undefined) return undefined;
	// A model of the agent's own that ran on this Mac, or was added by hand and cannot be set up now, is held, not passed
	// by for the default (#1736, #1751).
	const own = agent.model !== null && (offersModel(agent.model) || heldChoice(agent.model));
	const model = own ? agent.model! : defaultNow;
	return { model, thinkingLevel: agent.thinkingLevel ?? (own ? defaultThinking(model) : defaultModelThinking(model)) };
}

/** Read the model for admitted lead input. Reservations forecast an idle append without setting its choice. */
export async function nextInputModelIn(tx: Tx, id: number, when: "append" | "nextIdle" = "append"): Promise<ModelRef | undefined> {
	const conversationId = id as unknown as ConversationId;
	const stored = async () => (await tx.doc(AgentDoc, conversationId)).model;
	if (when === "append" && (await tx.doc(LiveDoc, conversationId)).run !== undefined) return stored();
	let chosen = when === "append" ? choices.get(tx)?.get(id) : undefined;
	if (chosen === undefined) {
		const { conversations } = await tx.doc(Library);
		const meta = conversations[String(id)];
		const { projects } = await tx.doc(Projects);
		const project = meta?.projectId === undefined ? undefined : projects[meta.projectId];
		const { agents } = await tx.doc(Agents);
		chosen = choice(id, meta, conversations, () => project?.archivedAt === undefined && project?.deletedAt === undefined ? project : undefined,
			() => agentOf(meta, agents)) ?? null;
		if (when === "append") {
			let byId = choices.get(tx);
			if (byId === undefined) choices.set(tx, byId = new Map());
			byId.set(id, chosen);
		}
	}
	return chosen?.model ?? stored();
}

/** Take the followed model and thinking when input is placed and no run is under way. */
export async function followAgent(tx: Tx, id: number): Promise<boolean> {
	const chosen = choices.get(tx)?.get(id);
	const wanted = chosen === undefined ? followedModel(id, (await tx.doc(Library)).conversations[String(id)]) : chosen;
	if (wanted == null) return false;
	const conversationId = id as unknown as ConversationId;
	if ((await tx.doc(LiveDoc, conversationId)).run !== undefined) return false;
	const agent = await tx.doc(AgentDoc, conversationId);
	if (sameModel(agent.model, wanted.model) && (agent.thinkingLevel ?? null) === wanted.thinkingLevel) return false;
	agent.model = { ...wanted.model };
	if (wanted.thinkingLevel === null) delete agent.thinkingLevel;
	else agent.thinkingLevel = wanted.thinkingLevel as never;
	return true;
}
