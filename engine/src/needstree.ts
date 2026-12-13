// Needs you in a tree (projects.md 15.10). The caller supplies facts from one reading of standing; in a claim or
// news delivery this must be the reading in the write's transaction. No live tool, event, or store uses this yet.

export type NeedTeamName = { id: string; confirmedName?: string };

export type NeedAsker = {
	projectId: string;
	/** Current team path, from directly under the top to the asker's team. Empty at the top. Not a conversation pin. */
	path: readonly NeedTeamName[];
	watcher: boolean;
	/** A worker's separately attributed name, never used as a team's confirmed name. */
	agentName?: string;
	source:
		| { kind: "lead"; current: boolean }
		| { kind: "subchat"; id: number; ownerTeamId: string; runGoing: boolean }
		| { kind: "agent" };
};

/** No site if Teams are off or standing cannot be proved. `team: null` is the top, not an unresolved team. */
export type NeedAnswerSite = {
	projectId: string;
	team: NeedTeamName | null;
	current: boolean;
	/** The effective switch; for the orchestrator, its own switch only. */
	answerQuestions: boolean;
};

/** A view of a still-waiting card, not the stored or wire item. Provenance comes from the engine beside that item. */
export type LeadNeed = {
	projectId: string | null;
	kind: string;
	/** Fixed words of the kind (e.g. "a request for more reach"), including for later registered kinds. */
	named: string;
	blocking: boolean;
	asked?: "needs_you";
	forPerson?: true;
	asker?: NeedAsker;
};

// These are never owned by the conversation that their card names, even without Teams or a registered kind (15.4).
export const PERSON_ONLY_KINDS: ReadonlySet<string> = new Set([
	"teamLead", "teamSettings", "teamPlanItem", "commandCheck", "toolCheck", "workWake", "lookOver", "teamRemoval", "teamRule",
]);

/**
 * Who a card of the nine person-only kinds (15.4) came from: the exact project and team it is for, and the person, or
 * the agent and the conversation that proposed it. Never read from the card's payload or display frame; a card without
 * one is unresolved, and model reads leave it out (`personOnlyCardFor`). Not sent, counted or shown anywhere.
 */
export type CardOrigin = { projectId: string; team: string; by: { person: true } | { agentId: string; conversationId: number } };

const shownName = ({ id, confirmedName }: NeedTeamName): string => confirmedName || id;
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
const agentName = (asker: NeedAsker): string => oneLine(asker.agentName ?? "") || "An agent";
const teamSpeaker = (asker: NeedAsker): string => {
	const team = asker.path.at(-1);
	return team === undefined ? "Orchestrator" : shownName(team);
};

/** The one test for both listing and taking a card as a lead, in the contract's refusal order.
 * `need` is undefined for a gone id; the caller checks the form of the answer only after this accepts.
 */
export function leadNeedRefusal(id: string | undefined, by: NeedAnswerSite | undefined, need: LeadNeed | undefined): string | undefined {
	if (id === undefined || id.trim() === "") return "Name the item to answer: need, as n12.";
	const notYours = `${id} was not asked in your team: only the person answers it.`;
	if (by === undefined || !by.current) return notYours;
	const callerTeam = by.team?.id;
	if (need === undefined || need.projectId !== by.projectId || (callerTeam !== undefined &&
		(need.asker?.projectId !== by.projectId || !need.asker.path.some((team) => team.id === callerTeam)))) {
		return "This is no longer waiting: it was answered or withdrawn.";
	}
	if (!by.answerQuestions) return `Answering for the person is off for ${by.team === null ? "Orchestrator" : shownName(by.team)}: ${id} waits for the person.`;

	const asker = need.asker;
	const question = need.kind === "question" || need.kind === "decision";
	const sameProject = asker !== undefined && need.projectId === by.projectId && asker.projectId === by.projectId;
	if (question && by.team === null && sameProject && asker.source.kind === "lead" && asker.path.length > 0) {
		return `${id} was asked by a lead under you: only the person answers it.`;
	}
	if (need.blocking && need.kind === "question") return `${id} is a question its agent waits on: only the person answers it.`;
	if (!question) return `${id} is ${need.named}: only the person answers it.`;
	if (need.blocking || need.asked !== "needs_you") return `${id} was not put with needs_you: only the person answers it.`;
	if (!sameProject) return notYours;

	const teamId = by.team?.id ?? by.projectId;
	const path = asker.path;
	const team = path.at(-1);
	const source = asker.source;
	const ownedSubchat = source.kind === "subchat" && source.ownerTeamId === teamId && (team?.id ?? by.projectId) === teamId;
	const directlyUnder = source.kind === "lead" && source.current && by.team !== null && path.at(-2)?.id === teamId;
	if (!ownedSubchat && !directlyUnder) {
		// An ordinary conversation has no candidate. A sub-chat must still belong to the team that owns its run.
		const closest = source.kind === "lead" && source.current ? path.at(-2)
			: source.kind === "subchat" && source.runGoing && source.ownerTeamId === team?.id ? team : undefined;
		const level = by.team === null ? -1 : path.findIndex((row) => row.id === teamId);
		if ((by.team === null || level >= 0) && closest !== undefined && path.indexOf(closest) > level) {
			const name = shownName(closest);
			return `${id} was asked under ${name}: ${name} answers it, if the person allowed it, or the person.`;
		}
		return notYours;
	}
	if (asker.watcher) return `${id} was asked by ${teamSpeaker(asker)}, which reads outside text: only the person answers it.`;
	if (need.forPerson === true) return `${id} is for the person alone, as its asker said.`;
	if (source.kind === "subchat" && !source.runGoing) {
		return `Sub-chat ${source.id}'s run has ended, so your answer would come back to you: continue the sub-chat with delegate, or leave ${id} for the person.`;
	}
}

/** The optional framing on an already visible card. Top-team cards are unchanged. */
export function askedInOf(asker: NeedAsker): { team: string; line: string; watcher: boolean } | undefined {
	const team = asker.path.at(-1);
	if (team === undefined) return undefined;
	const names = asker.path.map(shownName);
	if (asker.source.kind !== "lead") names.push(agentName(asker));
	return { team: team.id, line: names.join(" › "), watcher: asker.watcher };
}

/** A status-only line for the contract's kinds. An eligible question gets an attributed quote at placement instead. */
export function needStatus(asker: NeedAsker, kind: string): string | undefined {
	if (asker.watcher) return `${teamSpeaker(asker)} asked the person a question.`;
	const who = asker.source.kind === "subchat" ? `${agentName(asker)}'s sub-chat ${asker.source.id}`
		: asker.source.kind === "lead" ? teamSpeaker(asker) : "An agent";
	switch (kind) {
		case "approval": return `${who} asked the person for approval.`;
		case "reach": return `${who} asked the person for more reach.`;
		case "rule": return `${who} proposed a rule to the person.`;
		case "limit": return `${who} is held by the project's limit.`;
		case "question":
		case "decision": return `${who} asked the person a question only the person answers.`;
	}
}

// ---- A person-only card in a model's read (15.4, Agent tools and state; 15.11's teamSnapshot; #1383)
//
// Not wired yet: the model reads that will use it (6.4's state block, `teamSnapshot`, 6.7's brief, `team` list totals and
// catch-up) build both sides' facts in their one transaction. The answer is the card's id and kind, or nothing: never
// its payload, frame, revision or outcome, and no authority to answer it, which stays the person's.

/** A card as read in one transaction: facts only, never its payload or display frame. */
export type PersonOnlyCardFacts = {
	/** The transaction (or another token of that one reading) the facts come from; the reader's must be the same. */
	read: object;
	id: string;
	kind: string;
	projectId: string;
	/** Still stored and waiting in this reading. */
	pending: boolean;
	/** `origins[id].card` as stored, its own or inherited from a proposal; undefined when there is none. */
	origin: CardOrigin | undefined;
	/** The origin's team as the records hold it: the live teams from directly under the top down to it, the top `[]`. */
	target: { projectId: string; path: readonly string[] } | undefined;
	/** An agent's origin as the records hold it: its conversation's project and agent, then the conversation and each above it. */
	proposer: { projectId: string; agentId: string; chain: readonly number[] } | undefined;
};

/** Who reads, from the same transaction. */
export type PersonOnlyCardReader = {
	read: object;
	projectId: string;
	/** Teams are on for the project. */
	on: boolean;
	/** The team whose lead reads; null for the orchestrator at the top. */
	team: string | null;
	/** The reading conversation is that team's (or the project's) current one, with its standing proved. */
	current: boolean;
	watcher: boolean;
	agentId: string;
	conversationId: number;
	/** The reading conversation, then each conversation above it to its top. */
	chain: readonly number[];
	/** That team's (or the orchestrator's) earlier conversations, left by Start fresh: they spoke as this lead. */
	earlier: readonly number[];
};

export type PersonOnlyCardRow = { id: string; kind: string };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isConversation = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const hasExactly = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
	isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const distinct = (values: readonly unknown[]): boolean => new Set(values).size === values.length;
/** A chain of distinct conversations that begins with `first`, or nothing. */
const chainFrom = (value: unknown, first: number): readonly number[] | undefined =>
	Array.isArray(value) && value[0] === first && value.every(isConversation) && distinct(value) ? value : undefined;

/** The origin, if its form is exactly a stored one's. */
function originOf(value: unknown): CardOrigin | undefined {
	if (!hasExactly(value, ["projectId", "team", "by"]) || !isText(value.projectId) || !isText(value.team)) return;
	const { by } = value;
	if (hasExactly(by, ["person"]) && by.person === true) return value as CardOrigin;
	if (hasExactly(by, ["agentId", "conversationId"]) && isText(by.agentId) && isConversation(by.conversationId)) return value as CardOrigin;
}

/**
 * Whether a model's read may show this card, and then only as its id and kind: to the current lead directly above the
 * team the card is for (the orchestrator, for a team directly under the top), never to the agent or conversation that
 * proposed it, a watcher, or a run speaking as the proposer (a conversation in the proposer's chain, or one the reader's
 * place left at Start fresh). The person's origin is shown as any other; a missing one is not. Anything not proved by
 * the facts, a built-in kind among them (whose reads are as before), gives nothing.
 */
export function personOnlyCardFor(card: PersonOnlyCardFacts, reader: PersonOnlyCardReader): PersonOnlyCardRow | undefined {
	try {
		return scopedCard(card, reader);
	} catch {
		return undefined;
	}
}

function scopedCard(card: PersonOnlyCardFacts, reader: PersonOnlyCardReader): PersonOnlyCardRow | undefined {
	if (!isRecord(card) || !isRecord(reader) || typeof card.read !== "object" || card.read === null || card.read !== reader.read) return;
	const { projectId } = reader;
	if (reader.on !== true || reader.current !== true || reader.watcher !== false || !isText(projectId) || !isText(reader.agentId)) return;
	const readerChain = chainFrom(reader.chain, reader.conversationId);
	if (readerChain === undefined || !Array.isArray(reader.earlier) || !reader.earlier.every(isConversation)) return;
	if (reader.team !== null && (!isText(reader.team) || reader.team === projectId)) return;

	const { id, kind } = card;
	if (card.pending !== true || typeof kind !== "string" || !PERSON_ONLY_KINDS.has(kind) || typeof id !== "string" || !/^n[1-9][0-9]*$/.test(id)) return;
	const origin = originOf(card.origin);
	if (card.projectId !== projectId || origin === undefined || origin.projectId !== projectId) return;

	// The team the card is for, resolved down from the top. Nothing is above the top.
	const target = card.target;
	if (!hasExactly(target, ["projectId", "path"]) || target.projectId !== projectId || !Array.isArray(target.path)) return;
	const path: readonly unknown[] = target.path;
	if (path.length === 0 || !path.every(isText) || !distinct(path) || path.includes(projectId) || path.at(-1) !== origin.team) return;
	if (reader.team !== (path.length === 1 ? null : path.at(-2))) return;

	if ("person" in origin.by) {
		if (card.proposer !== undefined) return;
	} else {
		const { agentId, conversationId } = origin.by;
		const proposer = card.proposer;
		if (!hasExactly(proposer, ["projectId", "agentId", "chain"]) || proposer.projectId !== projectId || proposer.agentId !== agentId) return;
		const chain = chainFrom(proposer.chain, conversationId);
		if (chain === undefined || reader.agentId === agentId) return;
		const spoke = new Set([...readerChain, ...reader.earlier]);
		if (chain.some((conversation) => spoke.has(conversation))) return;
	}
	return { id, kind };
}

/** The cards a model's read may show, in the order given. Count only what this gives; an id given twice gives neither. */
export function personOnlyCardsFor(cards: readonly PersonOnlyCardFacts[], reader: PersonOnlyCardReader): PersonOnlyCardRow[] {
	if (!Array.isArray(cards)) return [];
	const ids = cards.map((card) => {
		try {
			return isRecord(card) ? card.id : undefined;
		} catch {
			return undefined;
		}
	});
	return cards.flatMap((card, index) => {
		if (ids.indexOf(ids[index]) !== ids.lastIndexOf(ids[index])) return [];
		const row = personOnlyCardFor(card, reader);
		return row === undefined ? [] : [row];
	});
}
