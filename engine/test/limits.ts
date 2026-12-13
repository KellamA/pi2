// The refresh handler's minimum interval, on the tracker's own clock. The real-engine checks in engine.ts use
// interval zero: no pair of socket round trips on a busy Mac has to fit inside a short window.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import type { Engine } from "../src/features.ts";
import { limits } from "../src/limits.ts";
import { forDevice } from "../src/remote.ts";
import { sideChat } from "../src/sidechat.ts";
import type { Meta } from "../src/state.ts";

test("limits.refresh suppresses requests until the minimum interval ends", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "pi2-limits-clock-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	let now = Date.now();
	t.mock.method(Date, "now", () => now);
	let hits = 0;
	t.mock.method(globalThis, "fetch", async (url: string) => {
		assert.equal(url, "https://api.anthropic.com/api/oauth/usage");
		hits++;
		return new Response(JSON.stringify({ five_hour: { utilization: 47 }, seven_day: null }));
	});
	// Only the usage-address path is needed here: no provider stream, Keychain or real network request.
	const providers = {
		subscriptionProviders: async () => new Set(["anthropic"]),
		models: {
			getProviders: () => [{ id: "anthropic", auth: {} }],
			getProvider: () => ({ name: "Anthropic" }),
			getAuth: async () => ({ source: "OAuth", auth: { apiKey: "limits-test-not-a-real-token" } }),
		},
	};
	const feature = limits({} as Parameters<typeof limits>[0], { home, providers: () => providers, broadcast: () => {}, log: () => {} } as unknown as Engine);
	const refresh = () => feature.handlers!["limits.refresh"]!({});
	// Joins the first look started by the tracker, and waits for the reading itself, not a timer or a broadcast.
	await refresh();
	assert.equal(hits, 1, "the first look asks once");
	await refresh();
	assert.equal(hits, 1, "another refresh at the same instant sends nothing");
	now += 59_999;
	await refresh();
	assert.equal(hits, 1, "still suppressed just before the minute ends");
	now++;
	await refresh();
	assert.equal(hits, 2, "allowed at the exact boundary");
	await refresh();
	assert.equal(hits, 2, "the successful refresh starts another interval");
});

test("stop during sign-in sends no usage request and schedules no persistence or report", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "pi2-limits-stop-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	let hits = 0, arms = 0;
	t.mock.method(globalThis, "fetch", async () => {
		hits++;
		return new Response(JSON.stringify({ five_hour: { utilization: 47 } }));
	});
	t.mock.method(globalThis, "setTimeout", () => { arms++; return { unref() {} }; });
	let announce!: () => void;
	const entered = new Promise<void>((resolve) => { announce = resolve; });
	let release!: (value: unknown) => void;
	const auth = new Promise<unknown>((resolve) => { release = resolve; });
	const models = { getProviders: () => [{ id: "anthropic", auth: {} }], getProvider: () => ({ name: "Anthropic" }),
		getAuth: () => { announce(); return auth; } };
	const feature = limits({} as never, { home, providers: () => ({ models, subscriptionProviders: async () => new Set(["anthropic"]) }), log: () => {}, broadcast: () => {} } as unknown as Engine);
	await entered;
	await feature.stopping!();
	const before = arms;
	release({ source: "OAuth", auth: { apiKey: "fixture-only" } });
	await turn();
	assert.equal(hits, 0);
	assert.equal(arms, before);
	await feature.stopping!();
	assert.equal(existsSync(join(home, "limits.json")), false);
});

for (const privateFirst of [true, false]) {
	for (const through of ["broadcast", "limits.refresh", ...(privateFirst ? ["reload"] as const : [])] as const) {
		test(`${through} counts only visible limit runs (${privateFirst ? "visible run beyond the cap" : "private run beyond the cap"})`, async (t) => {
			const home = mkdtempSync(join(tmpdir(), "pi2-limits-device-"));
			const ids = Array.from({ length: 14 }, (_, i) => i + 1);
			const hidden = privateFirst ? ids.slice(0, 13) : ids.slice(-1);
			const visible = ids.filter((id) => !hidden.includes(id));
			const conversations: Record<string, Meta> = Object.fromEntries(ids.map((id) => [id, { title: hidden.includes(id) ? "Side chat" : `Visible ${id}`, createdAt: 0, updatedAt: 0, access: "read", ...(hidden.includes(id) ? { sideChat: { projectId: `p-${id}` } } : {}) }]));
			const providers = { subscriptionProviders: async () => new Set(), models: { getProviders: () => [] } };
			let latest: any;
			const engine = { home, library: () => ({ conversations }), agents: () => ({}), providers: () => providers, broadcast: (event: unknown) => { latest = event; }, log: () => {} } as unknown as Engine;
			sideChat({} as never, engine);
			const feature = limits({} as never, engine);
			t.after(async () => {
				await feature.stopping!();
				rmSync(home, { recursive: true, force: true });
			});
			const at = Date.now();
			feature.limitEpisode!({ phase: "reached", at, episode: { provider: "fixture", providerName: "Fixture", since: at, until: at + 60_000, told: true, waiting: ids, runs: ids } });
			let mac = latest;
			if (through === "limits.refresh") mac = await feature.handlers!["limits.refresh"]!({});
			if (through === "reload") {
				await feature.stopping!();
				const reopened = limits({} as never, engine);
				t.after(() => reopened.stopping!());
				mac = reopened.greeting!()[0];
			}
			assert.deepEqual([mac.notices[0].runs.length, mac.notices[0].more, mac.notices[0].waiting], [12, 2, 14]);
			const reply = through === "limits.refresh";
			const wire = JSON.parse(forDevice(JSON.stringify(reply ? { id: 1, result: mac } : mac))!);
			const notice = (reply ? wire.result : wire).notices[0];
			assert.ok(notice, "a visible run is not lost just because it was after the Mac's cap");
			assert.deepEqual(notice.runs.map((run: { conversationId: number }) => run.conversationId), visible.slice(0, 12));
			assert.equal(notice.more, visible.length > 12 ? visible.length - 12 : undefined);
			assert.equal(notice.waiting, visible.length);
		});
	}
}
