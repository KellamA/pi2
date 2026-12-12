import { teamItemText, type GivenTeamItem, type TeamMessage } from "./teamtool.ts";
import type { Arrived } from "./wakes.ts";

export type TeamWakePart = {
	message: string;
	kind: TeamMessage["kind"];
	from: string;
	handoff: string | null;
	outcome?: NonNullable<TeamMessage["outcome"]>;
	text?: string;
};

const teamKey = (id: string) => `team:${id}`;

export function teamWakeId(item: Pick<Arrived, "kind" | "key" | "ref">): string | undefined {
	const { kind, key, ref } = item;
	if (kind === "team" && typeof ref === "string" && key === teamKey(ref) &&
		/^m[1-9][0-9]{0,15}$/u.test(ref) && Number.isSafeInteger(Number(ref.slice(1)))) return ref;
}

export function teamArrival(message: Readonly<TeamMessage>): Pick<Arrived, "key" | "kind" | "ref" | "label" | "ended" | "text"> {
	return { key: teamKey(message.id), kind: "team", ref: message.id, label: "team item", ended: "arrived", text: "" };
}

function wakePart({ id, kind, from, handoff, outcome, text }: Readonly<TeamMessage>): TeamWakePart {
	return {
		message: id, kind, from: from.team, handoff,
		...(kind === "report" && outcome !== undefined ? { outcome } : {}),
		...(handoff === null && (kind === "message" || kind === "report") && text.length >= 1 && text.length <= 20_000 ? { text } : {}),
	};
}

/** Join admitted items to the destination's wake receipts inside the giving commit, without reading the store. */
export function assembleTeamWake(items: readonly Arrived[], given: readonly GivenTeamItem[]): { item: Arrived; team?: TeamWakePart }[] {
	const byId = new Map<string, GivenTeamItem>();
	for (const receipt of given) {
		const { message } = receipt;
		if (message.given?.by === "wake" && message.to !== "person") byId.set(message.id, receipt);
	}
	const legacy: Arrived[] = [], matched: { item: Arrived; receipt: GivenTeamItem }[] = [];
	for (const item of items) {
		if (item.kind !== "team") { legacy.push(item); continue; }
		const id = teamWakeId(item);
		if (id === undefined) continue;
		const receipt = byId.get(id);
		if (receipt === undefined) continue;
		byId.delete(id);
		matched.push({ item, receipt });
	}
	// The queue clock is not the time of the message. Merge by age without sorting the non-team stream.
	matched.sort(({ receipt: a }, { receipt: b }) => a.message.at - b.message.at || Number(a.message.id.slice(1)) - Number(b.message.id.slice(1)));
	const entries: { item: Arrived; team?: TeamWakePart }[] = [];
	let next = 0;
	for (const { item, receipt } of matched) {
		while (legacy[next] !== undefined && legacy[next]!.at <= receipt.message.at) entries.push({ item: legacy[next++]! });
		entries.push({ item: { ...item, text: teamItemText(receipt) }, team: wakePart(receipt.message) });
	}
	for (; next < legacy.length; next++) entries.push({ item: legacy[next]! });
	return entries;
}
