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
