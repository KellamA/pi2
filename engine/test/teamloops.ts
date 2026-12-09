import assert from "node:assert/strict";
import { test } from "node:test";
import { checkNotice, exchangeNotice, foldCheck, foldExchange, type CheckEvent, type CheckState, type ExchangeEvent, type ExchangeState } from "../src/teamloops.ts";

const teams = ["above", "below"] as const;
const hour = 3_600_000;
const down = (at: number) => ({ kind: "delivery", from: teams[0], to: teams[1], at } as const);
const up = (at: number) => ({ kind: "delivery", from: teams[1], to: teams[0], at } as const);
const rounds = (n: number, start = 0) => Array.from({ length: n }, (_, i) => [down(start + 2 * i), up(start + 2 * i + 1)]).flat();
const exchange = (history: readonly ExchangeEvent[], now: number) => exchangeNotice(teams, history, now, "e1");
const step = (state: ExchangeState | undefined, event: ExchangeEvent, id = "e1") => foldExchange(state, teams, event, id);
const replay = (history: readonly ExchangeEvent[]) => history.reduce<ExchangeState | undefined>((state, event) => step(state, event).state, undefined);
const tick = (state: ExchangeState | undefined, at: number) => step(state, { kind: "tick", at }, "next");
const check = (history: readonly CheckEvent[]) => checkNotice("below", "w1", history, "c1");
const run = (state: CheckState | undefined, event: CheckEvent, id = "c1") => foldCheck(state, "below", "w1", event, id);
const found = (at: number) => ({ kind: "found", at } as const);
const runs = (n: number, start = 0) => Array.from({ length: n }, (_, i) => found(start + i));
const streak = (n: number) => runs(n).reduce<CheckState | undefined>((state, event) => run(state, event).state, undefined);

test("the tenth round trip posts the exact exchange row and words once", () => {
	const history = rounds(12);
	assert.equal(exchange(history.slice(0, 19), 18), undefined);
	const first = step(replay(history.slice(0, 19)), up(19));
	assert.equal(first.posted, true);
	assert.deepEqual(first.notice, {
		row: { id: "e1", kind: "exchange", teams: [...teams], since: 19, count: 10 },
		text: "These two leads have woken each other 10 times in an hour.",
	});
	const stored = JSON.stringify(first.state);
	const restored: ExchangeState = JSON.parse(stored);
	const next = step(step(restored, down(20), "other").state, up(21), "other");
	assert.equal(JSON.stringify(restored), stored);
	assert.equal(next.posted, undefined);
	assert.deepEqual(next.notice?.row, { ...first.notice?.row, count: 11 });
	assert.deepEqual(exchange(history, 23)?.row, { ...first.notice?.row, count: 12 });
});

test("only deliveries between these two distinct leads pair; each end is used once", () => {
	assert.equal(replay([down(0), up(1)])?.pending, undefined);
	const history = [...rounds(8), up(16), down(17), down(18)];
	assert.equal(exchange(history, 18), undefined);
	for (const wrong of [{ ...up(19), to: "other" }, { ...up(19), from: "other" }, { ...up(19), to: teams[1] }, { ...down(19), to: "other" }]) {
		const state = replay(history);
		const untouched = step(state, wrong);
		assert.equal(untouched.notice, undefined);
		assert.deepEqual(untouched.state, state);
		assert.equal(step(untouched.state, up(20)).notice?.row.count, 10);
	}
});

test("a delivery with both ends outside the pair neither opens nor completes a trip", () => {
	const outside = { kind: "delivery", from: "other-a", to: "other-b", at: 19 } as const;
	const empty = step(undefined, outside);
	assert.equal(empty.state.pending, undefined);
	assert.deepEqual(empty.state.trips, []);
	const pending = replay([...rounds(9), down(18)]);
	const unchanged = step(pending, outside);
	assert.deepEqual(unchanged.state, pending);
	assert.equal(unchanged.notice, undefined);
	assert.equal(step(unchanged.state, up(20)).notice?.row.count, 10);
});

test("only the latest duplicate opens; the opener, not the reply, ages out", () => {
	const state = replay([down(0), down(1), up(2), ...rounds(9, 3)]);
	assert.equal(tick(state, hour).notice?.row.count, 10);
	const ended = tick(state, hour + 1);
	assert.equal(ended.notice, undefined);
	assert.equal(ended.endedAt, hour + 1);
	assert.equal(tick(ended.state, hour + 2).endedAt, undefined);
});

test("an opener exactly an hour old cannot pair with a new delivery", () => {
	const history = [down(0), up(hour), ...rounds(9, hour + 1)];
	// With a fresh opener policy, the first down after up(hour) completes a reversed trip.
	assert.equal(exchange(history, hour + 18), undefined);
	assert.equal(exchange([...history, down(hour + 19)], hour + 19)?.row.count, 10);
	assert.equal(tick(replay([down(0)]), hour).state.pending, undefined);
});

test("the rolling count falls before expiry and a delayed tick reports the actual episode end", () => {
	const state = replay(rounds(12));
	assert.equal(tick(state, hour - 1).notice?.row.count, 12);
	assert.equal(tick(state, hour).notice?.row.count, 11);
	const live = tick(state, hour + 2);
	assert.equal(live.notice?.row.count, 10);
	assert.equal(live.endedAt, undefined);
	assert.equal(exchange(rounds(12), hour + 4), undefined);
	assert.equal(tick(state, hour + 500).endedAt, hour + 4);
});

test("a late tick or delivery records the actual expiry and lets the late delivery open", () => {
	const state = replay(rounds(10));
	const lateAt = hour + 100;
	const lateTick = tick(state, lateAt);
	const lateDelivery = step(state, down(lateAt));
	assert.equal(lateTick.endedAt, hour);
	assert.equal(lateTick.state.after, hour);
	assert.equal(lateDelivery.endedAt, hour);
	assert.equal(lateDelivery.state.after, hour);
	for (const fresh of [lateDelivery, step(lateTick.state, down(lateAt))]) {
		assert.deepEqual(fresh.state.pending, { from: teams[0], at: lateAt });
		assert.deepEqual(step(fresh.state, up(lateAt + 1)).state.trips, [{ at: lateAt, count: 1 }]);
	}
});

test("after expiry even surviving trips and the pending opener cannot carry over", () => {
	const state = replay([...rounds(10), down(20)]);
	const end = step(state, down(hour));
	assert.equal(end.endedAt, hour);
	let fresh = step(end.state, up(hour + 1));
	assert.equal(fresh.state.trips.length, 0);
	assert.deepEqual(fresh.state.pending, { from: teams[1], at: hour + 1 });
	fresh = step(fresh.state, down(hour + 2));
	assert.equal(fresh.notice, undefined);
	for (const event of rounds(8, hour + 3)) fresh = step(fresh.state, event);
	assert.equal(fresh.notice, undefined);
	fresh = step(step(fresh.state, down(hour + 19)).state, up(hour + 20), "next");
	assert.equal(fresh.posted, true);
	assert.deepEqual(fresh.notice?.row, { id: "next", kind: "exchange", teams: [...teams], since: hour + 20, count: 10 });
});

test("a reset for either lead clears trips and openers, but a reset for another lead does not", () => {
	const history = [...rounds(9), down(18)];
	assert.equal(exchange([...history, { kind: "reset", team: "other", at: 19 }, up(20)], 20)?.row.count, 10);
	for (const team of teams) {
		const reset = { kind: "reset", team, at: 19 } as const;
		const cleared = step(replay(history), reset);
		assert.deepEqual(cleared.state.trips, []);
		assert.equal(cleared.state.pending, undefined);
		assert.equal(cleared.endedAt, undefined);
		const end = step(replay(rounds(10)), { ...reset, at: 20 });
		assert.equal(end.notice, undefined);
		assert.equal(end.endedAt, 20);
	}
});

test("a person resetting a live episode fences out an opener in the same millisecond", () => {
	const end = step(replay(rounds(10)), { kind: "reset", team: teams[0], at: 20 });
	assert.equal(end.state.after, 20);
	const sameTime = step(end.state, down(20));
	assert.equal(sameTime.state.pending, undefined);
	const reply = step(sameTime.state, up(21));
	assert.deepEqual(reply.state.trips, []);
	assert.deepEqual(reply.state.pending, { from: teams[1], at: 21 });
});

test("scope loss ends the exchange and only a strictly later opener counts", () => {
	const end = step(replay(rounds(10)), { kind: "scopeLost", at: 20 });
	assert.equal(end.endedAt, 20);
	assert.equal(end.notice, undefined);
	const sameTime = step(end.state, down(20));
	assert.equal(sameTime.state.pending, undefined);
	assert.equal(step(sameTime.state, up(21)).state.trips.length, 0);
});

test("many same-time round trips fit one bucket without capping the live count", () => {
	const state = replay(Array.from({ length: 80 }, () => [up(0), down(0)]).flat());
	assert.deepEqual(state?.trips, [{ at: 0, count: 80 }]);
	assert.equal(tick(state, 0).notice?.row.count, 80);
	assert.equal(tick(state, hour).endedAt, hour);
});

test("the tenth found run posts the exact check row and words once, even across restart", () => {
	assert.equal(check(runs(9)), undefined);
	const first = run(JSON.parse(JSON.stringify(streak(9))), found(9));
	assert.equal(first.posted, true);
	assert.deepEqual(first.notice, {
		row: { id: "c1", kind: "check", teams: ["below"], wakeup: "w1", since: 9, count: 10 },
		text: "This check found something on each of its last 10 runs.",
	});
	const next = run(JSON.parse(JSON.stringify(first.state)), found(hour * 2), "other");
	assert.equal(next.posted, undefined);
	assert.deepEqual(next.notice?.row, { ...first.notice?.row, count: 11 });
	assert.deepEqual(check(runs(12))?.row, { ...first.notice?.row, count: 12 });
});

for (const kind of ["quiet", "failed", "scopeLost"] as const) {
	test(`${kind} clears a check streak and ends a posted episode`, () => {
		const broken = { kind, at: 10 };
		assert.equal(check([...runs(9), broken, ...runs(9, 11)]), undefined);
		assert.equal(check([...runs(10), broken]), undefined);
		const end = run(streak(10), broken);
		assert.equal(end.endedAt, 10);
		assert.equal(run(streak(9), broken).endedAt, undefined);
		const after = runs(10, 11).reduce((step, event) => run(step.state, event, "next"), end);
		assert.equal(after.posted, true);
		assert.deepEqual(after.notice?.row, { id: "next", kind: "check", teams: ["below"], wakeup: "w1", since: 20, count: 10 });
	});
}
