import type { HandoffsDoc } from "./teamtool.ts";
import type { TeamWakePart } from "./teamwake.ts";
import type { DeviceTarget } from "./teams.ts";
import type { TeamSlotContext } from "./remote.ts";

const SCOPE_ID = /^[pt]-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const HANDOFF_ID = /^h[1-9][0-9]{0,14}$/u;

export function isMessageId(id: unknown): id is string {
	return typeof id === "string" && /^m[1-9][0-9]{0,15}$/u.test(id) && Number.isSafeInteger(Number(id.slice(1)));
}

function isTeamIn(id: unknown, projectId: string): id is string {
	return id === projectId || (typeof id === "string" && id.startsWith("t-") && SCOPE_ID.test(id));
}

function field(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, key)
		? (value as Record<string, unknown>)[key] : undefined;
}

function isWakeReceipt(value: unknown): boolean {
	const conversationId = field(value, "conversationId"), at = field(value, "at");
	return field(value, "by") === "wake" && typeof conversationId === "number" && Number.isSafeInteger(conversationId) && conversationId > 0 &&
		typeof at === "number" && Number.isSafeInteger(at) && at >= 0;
}

/** For an already visible entry; its caller supplies the committed view and applies ordinary masks afterwards. */
export function projectTeamWakePart(value: unknown, doc: Readonly<HandoffsDoc> | undefined,
	sees: (target: DeviceTarget) => boolean): TeamWakePart | undefined {
	return project(value, doc, sees);
}

/**
 * As `projectTeamWakePart`, on a device's page, where `wake` is what the page path proved of the enclosing wake
 * (remote.ts's `TeamSlotContext`): absent, the slot is left out; present, the message must be its and the committed
 * receipt's conversation must be the one that wake was committed in and is shown, so a slot copied onto another wake, or
 * a parent's wake shown under a fork, projects nothing.
 */
export function projectPagedTeamWakePart(value: unknown, doc: Readonly<HandoffsDoc> | undefined,
	sees: (target: DeviceTarget) => boolean, wake: TeamSlotContext | undefined): TeamWakePart | undefined {
	return wake === undefined ? undefined : project(value, doc, sees, wake);
}

function project(value: unknown, doc: Readonly<HandoffsDoc> | undefined,
	sees: (target: DeviceTarget) => boolean, wake?: TeamSlotContext): TeamWakePart | undefined {
	try {
		const message = field(value, "message"), kind = field(value, "kind"), handoff = field(value, "handoff");
		const from = field(value, "from"), outcome = field(value, "outcome"), text = field(value, "text");
		if (!isMessageId(message) || (kind !== "message" && kind !== "report" && kind !== "ask" && kind !== "cancel")) return undefined;
		if (outcome !== undefined && (kind !== "report" ||
			(outcome !== "done" && outcome !== "failed" && outcome !== "blocked" && outcome !== "progress"))) return undefined;
		if (handoff === null) {
			if (kind !== "message" && kind !== "report") return undefined;
			if (text !== undefined && (typeof text !== "string" || text.length < 1 || text.length > 20_000)) return undefined;
		} else if (typeof handoff !== "string" || !HANDOFF_ID.test(handoff) || text !== undefined) return undefined;

		const row = field(field(doc, "messages"), message);
		if (field(row, "id") !== message || field(row, "kind") !== kind || field(field(row, "from"), "team") !== from ||
			field(row, "handoff") !== handoff || field(row, "outcome") !== outcome || !isWakeReceipt(field(row, "given"))) return undefined;
		if (wake !== undefined && (wake.message !== message || field(field(row, "given"), "conversationId") !== wake.conversation)) return undefined;
		const projectId = field(row, "projectId"), to = field(row, "to");
		// Top teams are project ids. Unqualified checks could resolve either end in a different project.
		if (typeof projectId !== "string" || !projectId.startsWith("p-") || !SCOPE_ID.test(projectId) ||
			!isTeamIn(from, projectId) || !isTeamIn(to, projectId) || from === to) return undefined;

		if (handoff !== null) {
			const link = field(field(doc, "handoffs"), handoff), thread = field(link, "thread");
			if (field(link, "id") !== handoff || field(link, "projectId") !== projectId || !Array.isArray(thread) ||
				(kind === "message" ? thread[0] !== message : !thread.includes(message)) ||
				field(link, "from") !== (kind === "report" ? to : from) || field(link, "to") !== (kind === "report" ? from : to)) return undefined;
		}
		if (sees({ team: from, projectId }) !== true || sees({ team: to, projectId }) !== true) return undefined;

		// The current row provides identities, not words. An absent snapshot body stays absent.
		const part: TeamWakePart = { message, kind, from, handoff };
		if (outcome !== undefined) part.outcome = outcome;
		if (text !== undefined) part.text = text;
		return part;
	} catch {
		// A failed read, including of visibility, does not make any part of the link safe to send.
		return undefined;
	}
}
