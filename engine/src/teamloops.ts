// Loop notices (projects.md 15.12). The caller checks standing and records only committed automatic deliveries.
// Feed each scope its own facts in commit order, with nondecreasing integer millisecond times.

export type TeamLoopRow = { id: string; teams: string[]; since: number; count: number } & (
	{ kind: "exchange" } | { kind: "check"; wakeup: string }
);

type Pair = readonly [above: string, below: string];
type Active = { readonly id: string; readonly since: number };
type Opener = { readonly from: string; readonly at: number };
type Trips = { readonly at: number; readonly count: number };
export type ExchangeState = {
	// One bucket per occupied millisecond in the hour, not one record per delivery. No counting cap.
	readonly trips: readonly Trips[];
	readonly pending?: Opener;
	readonly active?: Active;
	readonly after?: number;
};
export type CheckState = { readonly count: number; readonly active?: Active };

export type ExchangeEvent =
	| { kind: "delivery"; from: string; to: string; at: number }
	| { kind: "reset"; team: string; at: number }
	| { kind: "scopeLost" | "tick"; at: number };
export type CheckEvent = { kind: "found" | "quiet" | "failed" | "scopeLost"; at: number };

const TEN = 10;
const HOUR = 3_600_000;
const exchangeText = "These two leads have woken each other 10 times in an hour.";
const checkText = "This check found something on each of its last 10 runs.";
type Notice = { row: TeamLoopRow; text: typeof exchangeText | typeof checkText };
type Step<S> = { state: S; notice?: Notice; posted?: true; endedAt?: number };

function expiry(trips: readonly Trips[]): number | undefined {
	// The tenth newest opener is the one whose expiry would first leave fewer than ten trips.
	for (let i = trips.length - 1, count = 0; i >= 0; i--) {
		const trip = trips[i]!;
		count += trip.count;
		if (count >= TEN) return trip.at + HOUR;
	}
}

/** A tick at the caller's now also expires notices without a new delivery. Only `posted` asks for a new post. */
export function foldExchange(previous: ExchangeState | undefined, teams: Pair, event: ExchangeEvent, id: string): Step<ExchangeState> {
	const { at } = event;
	const [above, below] = teams;
	let { active, pending, after } = previous ?? { trips: [] };
	let trips = previous?.trips ?? [];
	let endedAt: number | undefined;
	const expires = active && expiry(trips);
	if (expires !== undefined && expires <= at) {
		endedAt = after = expires;
		active = pending = undefined;
		trips = [];
	}
	if (event.kind === "scopeLost" || (event.kind === "reset" && teams.includes(event.team))) {
		if (active) endedAt = after = at;
		return { state: { trips: [], after }, endedAt };
	}

	trips = trips.filter((trip) => trip.at > at - HOUR);
	if (pending && pending.at <= at - HOUR) pending = undefined;
	if (event.kind === "delivery" && (after === undefined || at > after) &&
		((event.from === above && event.to === below) || (event.from === below && event.to === above))) {
		if (!pending || pending.from === event.from) {
			pending = { from: event.from, at };
		} else {
			const last = trips.at(-1);
			trips = last?.at === pending.at
				? [...trips.slice(0, -1), { at: pending.at, count: last.count + 1 }]
				: [...trips, { at: pending.at, count: 1 }];
			pending = undefined;
		}
	}
	const count = trips.reduce((sum, trip) => sum + trip.count, 0);
	const posted = active === undefined && count >= TEN ? true : undefined;
	if (posted) active = { id, since: at };
	const notice: Notice | undefined = active && { row: { ...active, kind: "exchange", teams: [...teams], count }, text: exchangeText };
	return { state: { trips, pending, active, after }, notice, posted, endedAt };
}

/** An episode has no clock expiry. Restore the state across restart and fold each completed outcome once. */
export function foldCheck(previous: CheckState | undefined, team: string, wakeup: string, event: CheckEvent, id: string): Step<CheckState> {
	if (event.kind !== "found") return { state: { count: 0 }, endedAt: previous?.active && event.at };
	let { active } = previous ?? { count: 0 };
	const count = (previous?.count ?? 0) + 1;
	const posted = count === TEN ? true : undefined;
	if (posted) active = { id, since: event.at };
	const notice: Notice | undefined = active && { row: { ...active, kind: "check", teams: [team], wakeup, count }, text: checkText };
	return { state: { count, active }, notice, posted };
}

/** Replay a pair's history through now. The supplied id labels the resulting notice, not earlier posts. */
export function exchangeNotice(teams: Pair, history: readonly ExchangeEvent[], now: number, id: string): Notice | undefined {
	let state: ExchangeState | undefined;
	for (const event of history) state = foldExchange(state, teams, event, id).state;
	return foldExchange(state, teams, { kind: "tick", at: now }, id).notice;
}

/** Replay one wake-up's outcomes, oldest first. The supplied id labels the resulting notice. */
export function checkNotice(team: string, wakeup: string, history: readonly CheckEvent[], id: string): Notice | undefined {
	let step: Step<CheckState> | undefined;
	for (const event of history) step = foldCheck(step?.state, team, wakeup, event, id);
	return step?.notice;
}
