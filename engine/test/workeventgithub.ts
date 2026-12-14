// A real checked listing and wake ticket over isolated SQLite and the two-repository gh stand-in. No engine process.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import { CheckSeen } from "../src/checks.ts";
import type { Client } from "../src/clients.ts";
import type { Host } from "../src/extensions.ts";
import type { Engine } from "../src/features.ts";
import { Github, type GithubDoc, GithubListRefusal, github, githubWorkSiteDigestIn, readGithubList, readGithubOpen, reconcileGithubList, resolveGithubListIn } from "../src/github.ts";
import { orchestrator } from "../src/orchestrator.ts";
import { Projects, projects } from "../src/projects.ts";
import { Agents, Library } from "../src/state.ts";
import { Teams } from "../src/teams.ts";
import { wireUsage } from "../src/usage.ts";
import { createWakeRunner, finishRunIn, type RunRequest } from "../src/wakeupruns.ts";
import { saveWakeupIn, wakeKind, Wakeups } from "../src/wakeups.ts";
import { wakes, Wakes } from "../src/wakes.ts";
import type { IndexedWorkSeen, WorkSeen, WorkWakeSpec } from "../src/workeventdelta.ts";
import { githubWorkWakeSource as source } from "../src/workeventgithub.ts";
import { registerWorkWakeKind } from "../src/workevents.ts";
import { lead, projectId, projectIn, scope, team, teamIn, top, withWakeStore } from "./wakefixtures.ts";

const a = { owner: "example", name: "work-a" }, b = { owner: "example", name: "work-b" };
const aName = `${a.owner}/${a.name}`, bName = `${b.owner}/${b.name}`, list = `gh:${bName}`;
const spec: WorkWakeSpec = { list, events: ["itemOpened", "pullOpened", "labelAdded"] };
const numbersOnly: WorkWakeSpec = { list, events: ["itemOpened"] };
const label = (id: string, name = "PRIVATE_LABEL") => ({ id, name, color: "ededed" });
const signal = () => new AbortController().signal;
function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => { resolve = done; });
	return { promise, resolve };
}
const shellWord = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function hasIssue(seen: IndexedWorkSeen | WorkSeen | undefined, number: number) {
	assert.ok(seen && !Array.isArray(seen.opened), "expected indexed work history");
	return seen.opened.issue.some(([first, last]) => first <= number && number <= last);
}

test("unwired GitHub work wake source", async (t) => withWakeStore(async ({ commit, read, preview, restart }) => {
	assert.equal(wakeKind("work"), undefined, "importing does not register the kind");
	const home = realpathSync(process.env.PI2_HOME!);
	const folder = join(home, "team"), moved = join(home, "moved");
	mkdirSync(folder);
	mkdirSync(moved);
	const state = join(home, "stand-in.json"), shim = join(home, "gh");
	const openIssue = `issue list --repo ${bName} --state open`;
	writeFileSync(shim, `#!/bin/sh\nGH_STAND_IN_STATE=${shellWord(state)} exec ${shellWord(process.execPath)} ${shellWord(join(import.meta.dirname, "gh-stand-in.mjs"))} "$@"\n`, { mode: 0o700 });
	const previous = process.env.PI2_GH;
	process.env.PI2_GH = shim;
	let now = Date.now();
	t.mock.method(Date, "now", () => now);
	const advance = () => { now += 61_000; };
	const item = (repo: string, number: number, labels: object[] = [], kind = "issue") => ({
		number, state: "OPEN", title: "PRIVATE_TITLE", body: "PRIVATE_BODY", author: { login: "PRIVATE_LOGIN" }, authorAssociation: "OWNER",
		url: `https://github.com/${repo}/${kind === "issue" ? "issues" : "pull"}/${number}`, labels,
		createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), headRefName: "feature", baseRefName: "main",
	});
	const repo = (issues: ReturnType<typeof item>[]) => ({ defaultBranch: "main", issues, pulls: [] as ReturnType<typeof item>[] });
	const repos = { [aName]: repo([item(aName, 7)]), [bName]: repo([item(bName, 7, [label("LA_original")])]) };
	const keep = (options: object = {}) => {
		writeFileSync(`${state}.new`, JSON.stringify({ repos, delay: "0-0", ...options }));
		renameSync(`${state}.new`, state);
	};
	keep();
	const calls = (): { args: string[]; cwd: string }[] => existsSync(`${state}.log`)
		? readFileSync(`${state}.log`, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
	function batch(from: number, name = bName, cwd = folder) {
		const added = calls().slice(from);
		assert.equal(added.length, 4, "one normal listing batch and nothing else");
		for (const call of added) {
			assert.ok(call.args[0] === "issue" || call.args[0] === "pr");
			assert.deepEqual(call.args.slice(1, 4), ["list", "--repo", name]);
			assert.equal(call.cwd, cwd);
		}
	}
	function hold(name: string, match = openIssue) {
		keep({ block: { match, when: "before", name } });
		return {
			async entered() {
				const until = performance.now() + 60_000;
				while (!existsSync(`${state}.blocked.${name}`)) {
					assert.ok(performance.now() < until, "stand-in did not enter its read");
					await pause(5);
				}
			},
			release: () => writeFileSync(`${state}.release.${name}`, ""),
		};
	}

	try {
		const ids = await commit(projectIn);
		await commit(async (tx) => {
			Object.assign((await tx.doc(Projects)).projects[projectId]!, { repository: a, folder: home });
			await teamIn(tx, ids, { list: b, folder });
			const origin = { projectId, list, owner: team };
			(await tx.doc(Github) as unknown as GithubDoc).lists = { [list]: { projectId, owner: team, repository: b, openedBy: {}, intents: {
				seen: { id: "seen", action: "issue.create", state: "done", at: 1, args: {}, origin, result: { number: 7 }, created: { repository: b, kind: "issue", number: 7, author: "agent" } },
			} } };
		});
		await preview();
		const library = (await read().snapshot(Library, context))!;
		const agents = (await read().snapshot(Agents, context))!.agents;
		const host = { ready: new Promise(() => {}), conversations: () => library.conversations, inbox: { list: () => [] },
			agentChange: async () => ({}) } as unknown as Host;
		const engine = { home, harness: read, context: () => context, library: () => library, agents: () => agents,
			broadcast() {}, log() {}, libraryChanged() {}, stateChanged() {} } as unknown as Engine;
		// Only exercise GitHub reads and durable arrivals; no background GitHub observers or wake placement.
		const projectFeature = projects(host, engine);
		await projectFeature.start!();
		wakes(host, engine);
		let onGithubCommit: (() => void | Promise<void>) | undefined;
		let journalReads = 0;
		const backend = new Proxy(read(), { get(_unused, key) {
			const current = read();
			if (key === "commit") return async <T>(fn: (tx: Tx) => Promise<T>) => {
				const result = await commit((tx) => fn(new Proxy(tx, { get(target, property) {
					if (property === "doc") return new Proxy(target.doc, { apply(method, _self, args) {
						if (args[0] === Github) journalReads++;
						return Reflect.apply(method, target, args);
					} });
					return Reflect.get(target, property, target);
				} })));
				const after = onGithubCommit;
				onGithubCommit = undefined;
				const held = after?.();
				if (held !== undefined) await held;
				return result;
			};
			const value = Reflect.get(current, key, current);
			return typeof value === "function" ? value.bind(current) : value;
		} });
		// The backend's own log, kept: each recovery of a write it could not find says so once, when it ends.
		const logged: string[] = [];
		github(host, { ...engine, harness: () => backend, log: (...words: unknown[]) => { logged.push(words.join(" ")); } });
		registerWorkWakeKind(source); // This fixture alone, not a production activation.
		const target = { ...scope, lead, conversationId: ids.current };
		const bind = (input = spec, to = target) => commit((tx) => source.bindIn(tx, input, to));
		const site = await commit((tx) => resolveGithubListIn(tx, projectId, list));
		const bound = await bind();
		const plain = await bind(numbersOnly);
		const siteDigest = () => commit((tx) => githubWorkSiteDigestIn(tx, site));
		const seen = async () => (await read().snapshot(CheckSeen, context))?.items[wake.id];
		const last = async () => (await read().snapshot(Wakeups, context))?.items[wake.id]?.lastRun?.outcome;
		const queue = async () => (await read().snapshot(Wakes, context))?.arrived[ids.current] ?? [];
		const makeRunner = () => {
			wireUsage({ harness: read(), context, settings: {}, providers: {} as never, host, log() {}, stopping: () => false });
			return createWakeRunner({ commit, snapshot: (token) => read().snapshot(token, context) }, () => {}, finishRunIn);
		};
		let runner = makeRunner();
		const { wakeup: wake } = await commit((tx) => saveWakeupIn(tx, {
			...scope, kind: "work", title: "PRIVATE_WAKE_TITLE", words: "PRIVATE_WORDS", spec, every: 5, on: true, tell: "fired",
		}));
		const run = async (request: RunRequest = wake) => {
			const reserved = await runner.reserve(request);
			assert.ok(reserved.ok, JSON.stringify(reserved));
			assert.deepEqual(await runner.dispatch(reserved.ticket), { ok: true });
		};

		await t.test("only the exact GitHub list and current lead bind; same number is scoped to its repo", async () => {
			assert.equal(bound.digest, await siteDigest());
			assert.ok(Object.isFrozen(bound) && Object.isFrozen(bound.handle));
			assert.deepEqual(bound.handle, {}, "the pinned site is not exposed by the handle");
			for (const asked of [bName, ` ${list}`, list.toUpperCase(), `gh:EXAMPLE/${b.name}`, `pi2:${team}`, `gh:${aName}`])
				await assert.rejects(bind({ ...spec, list: asked }), /^Error: Choose a work list this lead can read\.$/);
			await assert.rejects(bind(spec, { ...target, lead: top }), /this lead can read/);
			await assert.rejects(bind(spec, { ...target, conversationId: ids.earlier }), /this lead can read/);
			assert.deepEqual(await source.read({ ...bound, handle: {} }, signal()), { state: "failed" });
			assert.deepEqual(await source.read({ ...bound, digest: "different" }, signal()), { state: "failed" });
			assert.deepEqual(await source.read(bound, AbortSignal.abort()), { state: "failed" });
			assert.equal(calls().length, 0, "binding and refused reads do not poll");
			const other = await bind({ ...spec, list: `gh:${aName}` }, { projectId, team: projectId, lead: top, conversationId: ids.root });
			assert.notEqual(other.digest, bound.digest);
			assert.deepEqual(await source.read(other, signal()), { state: "complete", rows: [{ kind: "issue", number: 7, labels: [] }] });
			batch(0, aName, home);
		});

		await t.test("one coalesced poll, a quiet first baseline, and abort during that poll", async () => {
			const count = calls().length;
			const gate = hold("coalesced"), polling = run();
			const abort = new AbortController();
			let joined: ReturnType<typeof source.read> | undefined;
			try {
				await gate.entered();
				const backendGate = new Promise<void>((resolve) => { onGithubCommit = resolve; });
				joined = source.read(bound, abort.signal);
				// The second reader has passed the separate pre-read reach commit and entered the backend.
				await Promise.race([backendGate, joined.then(() => assert.fail("second reader never reached GitHub's listing"))]);
				abort.abort();
			} finally { gate.release(); await polling; }
			assert.deepEqual(await joined, { state: "failed" });
			batch(count);
			assert.equal(await last(), "nothing");
			assert.deepEqual(await queue(), []);
			assert.deepEqual((await seen())?.workSeen, { opened: { issue: [[7, 7]], pull: [] }, labels: ['["issue",7,"LA_original"]'] });
			assert.deepEqual(await source.read(bound, signal()), { state: "complete", rows: [{ kind: "issue", number: 7, opener: { recorded: "agent" }, labels: [{ id: "LA_original" }] }] });
			assert.equal(calls().length, count + 4, "a warm read does not poll");
		});

		await t.test("durable baseline survives reopen; names and label actors are not inferred", async () => {
			const baseline = await seen();
			await restart();
			runner = makeRunner();
			assert.deepEqual(await seen(), baseline);
			advance();
			repos[bName]!.issues[0] = item(bName, 7, [label("LA_original", "PRIVATE_RENAMED")]);
			keep();
			await run();
			assert.equal(await last(), "nothing", "renaming an immutable label does not add one");
			assert.deepEqual(await queue(), []);
			assert.deepEqual(await seen(), baseline);
			advance();
			repos[bName]!.issues[0]!.labels.push(label("LA_new", "PRIVATE_RENAMED"));
			repos[bName]!.issues.push(item(bName, 8));
			repos[bName]!.pulls.push(item(bName, 9, [], "pull"));
			keep();
			await run();
			assert.equal(await last(), "found");
			assert.deepEqual((await queue()).map(({ workEvents }) => workEvents), [[
				{ kind: "itemOpened", list, number: 8, author: "unknown" },
				{ kind: "labelAdded", list, number: 7, author: "unknown" },
				{ kind: "pullOpened", list, number: 9, author: "unknown" },
			]]);
			assert.doesNotMatch(JSON.stringify(await queue()), /PRIVATE_|LA_original|LA_new/);
		});

		await t.test("partial and failed warm reads cannot advance the baseline", async () => {
			const before = await seen(), waiting = await queue();
			repos[bName]!.issues.push(item(bName, 10, [{ name: "PRIVATE_NO_ID" }]));
			keep();
			await readGithubList(site, true); // The ordinary listing refresh warms an incomplete observation.
			let count = calls().length;
			assert.deepEqual(await source.read(bound, signal()), { state: "partial" });
			const without = await source.read(plain, signal());
			assert.equal(without.state, "complete");
			assert.ok(without.rows.some(({ number }) => number === 10) && without.rows.every((row) => !("labels" in row)));
			await run();
			assert.equal(await last(), "failed");
			assert.deepEqual(await seen(), before);
			assert.equal(calls().length, count, "no query to fill in missing label ids");
			keep({ fail: { match: `pr list --repo ${bName} --state open`, kind: "unreachable" } });
			await assert.rejects(readGithubList(site, true), { kind: "unreachable" });
			keep();
			count = calls().length;
			assert.deepEqual(await source.read(plain, signal()), { state: "failed" });
			await run();
			assert.equal(await last(), "failed");
			assert.deepEqual(await seen(), before);
			assert.deepEqual(await queue(), waiting);
			assert.equal(calls().length, count, "a warm cached listing cannot stand for a failed observation");
		});

		await t.test("site or reach drift before reading refuses without polling; drift in flight fails the final gate", async () => {
			const before = await seen(), waiting = await queue();
			const setFolder = (value: string) => commit(async (tx) => { (await tx.doc(Teams)).projects[projectId]!.teams[team]!.folder = value; });
			const freeze = (value: boolean) => commit(async (tx) => {
				Object.assign((await tx.doc(Teams)).projects[projectId]!, { frozenConversations: value ? { [ids.current]: true } : {} });
			});
			advance();
			const count = calls().length;
			await setFolder(moved);
			assert.notEqual((await bind()).digest, bound.digest);
			assert.deepEqual(await source.read(bound, signal()), { state: "failed" });
			await setFolder(folder);
			await freeze(true);
			assert.equal(await siteDigest(), bound.digest, "the same checked site is not enough to prove the lead's reach");
			await assert.rejects(bind(), /this lead can read/);
			assert.deepEqual(await source.read(bound, signal()), { state: "failed" });
			assert.equal(calls().length, count);
			await freeze(false);
			repos[bName]!.issues.at(-1)!.labels = [];
			keep();
			await run(); // A complete read also clears the two earlier failures.
			assert.equal(await last(), "found", "#10 was not consumed by a partial or failed read");
			assert.deepEqual((await queue()).slice(waiting.length).map(({ workEvents }) => workEvents), [[{ kind: "itemOpened", list, number: 10, author: "unknown" }]]);
			assert.notDeepEqual(await seen(), before);

			advance();
			const complete = await seen(), queued = await queue(), from = calls().length;
			repos[bName]!.issues.push(item(bName, 11));
			const gate = hold("reach-drift"), polling = run();
			try { await gate.entered(); await freeze(true); } // Can commit while gh is still blocked.
			finally { gate.release(); await polling; }
			batch(from);
			assert.equal(await last(), "failed");
			assert.deepEqual(await seen(), complete);
			assert.deepEqual(await queue(), queued);
			await freeze(false);
			await run();
			assert.equal(await last(), "found", "the discarded poll did not consume #11");
			assert.equal(calls().length, from + 4);
		});

		await t.test("a timer's snapshot starts no recovery; an explicit cold read keeps its own, joined or not, once", async (recoveryTest) => {
			// #1389's review of #1625: a project-scope list's cold read used to recover every write in doubt on its ledger,
			// whoever asked. A pending close of A's #7 that GitHub does not show: each recovery looks once and leaves it pending.
			const listA = `gh:${aName}`, look = `issue view 7 --repo ${aName}`;
			const siteA = await commit((tx) => resolveGithubListIn(tx, projectId, listA));
			const timer = await bind({ ...spec, list: listA }, { projectId, team: projectId, lead: top, conversationId: ids.root });
			const pending = { id: "unrelated-close", action: "issue.close", args: { number: 7, reason: "completed", summary: "closing #7" }, at: 1, state: "pending",
				origin: { projectId, list: listA, owner: siteA.target.owner } } as const;
			const ledger = (intents: Record<string, unknown>) => commit(async (tx) => {
				const doc = await tx.doc(Github) as unknown as GithubDoc;
				doc.projects[projectId] ??= { repository: a, intents: {}, openedBy: {} };
				doc.projects[projectId]!.checked = { [listA]: { repository: a, intents: intents as never, openedBy: {} } };
			});
			const journal = async () => JSON.stringify((await read().snapshot(Github, context)) ?? null);
			const views = () => calls().filter(({ args }) => args.join(" ").startsWith(look)).length;
			const recoveries = () => logged.filter((line) => line.startsWith("could not settle a GitHub write:")).length;
			const listed = (from: number) => {
				const added = calls().slice(from).filter(({ args }) => args[1] === "list");
				assert.ok(added.every(({ args, cwd }) => args[2] === "--repo" && args[3] === aName && cwd === home));
				return added.length;
			};
			const until = async (what: string, done: () => boolean) => {
				const limit = performance.now() + 60_000;
				while (!done()) {
					assert.ok(performance.now() < limit, what);
					await pause(5);
				}
			};
			// Into the backend's listing: past its first commit, which checks the binding, then joined to the read under way.
			const entering = async <T>(start: () => Promise<T>) => {
				// Signal behind the commit's return, so its caller has entered the held listing before we proceed.
				const reached = new Promise<void>((resolve) => { onGithubCommit = () => queueMicrotask(resolve); });
				const started = start();
				await Promise.race([reached, started.then(() => assert.fail("never reached GitHub's listing"))]);
				return { started }; // Not awaited here: it ends only once the held read is let go.
			};
			await ledger({ [pending.id]: pending });
			try {
				const seeded = await journal();
				let gate = hold("timer-alone", look);
				advance();
				let from = calls().length;
				assert.equal((await source.read(timer, signal())).state, "complete");
				assert.equal(listed(from), 4, "the timer's snapshot read the list cold");
				assert.deepEqual([views(), recoveries(), await journal()], [0, 0, seeded], "no look and no settlement from the snapshot");
				// Were a look left running by the snapshot, it would hold the intent, and this recovery would pass it by.
				const explicit = reconcileGithubList(siteA, "active");
				await gate.entered();
				gate.release();
				await explicit;
				assert.deepEqual([views(), recoveries(), await journal()], [1, 1, seeded], "the one look is the recovery asked for");
				keep();

				advance();
				from = calls().length;
				await readGithubList(siteA);
				assert.equal(listed(from), 4);
				await until("an explicit cold read recovers", () => recoveries() === 2);
				assert.equal(views(), 2);

				// Explicit cold reads joining a timer's read under way get the recovery it left out, once between them.
				advance();
				gate = hold("timer-first", `issue list --repo ${aName} --state open`);
				from = calls().length;
				const first = source.read(timer, signal());
				const joined: Promise<void>[] = [];
				try {
					await gate.entered();
					for (let i = 0; i < 2; i++) joined.push((await entering(() => readGithubList(siteA))).started);
				} finally { gate.release(); }
				assert.equal((await first).state, "complete");
				await Promise.all(joined);
				assert.equal(listed(from), 4, "one read for all three");
				await until("the joined explicit reads recover", () => recoveries() === 3);
				keep();
				await reconcileGithubList(siteA, "active"); // Passed by only if a second recovery of the join still held it.
				assert.deepEqual([views(), recoveries()], [4, 4], "one recovery for the join, then the one asked for");

				// A timer joining an explicit cold read under way neither adds a recovery nor takes it away.
				advance();
				gate = hold("explicit-first", `issue list --repo ${aName} --state open`);
				from = calls().length;
				const started = readGithubList(siteA);
				let late: ReturnType<typeof source.read> | undefined;
				try {
					await gate.entered();
					late = (await entering(() => source.read(timer, signal()))).started;
				} finally { gate.release(); }
				await started;
				assert.equal((await late!).state, "complete");
				assert.equal(listed(from), 4);
				await until("the explicit read recovers", () => recoveries() === 5);
				keep();
				await reconcileGithubList(siteA, "active");
				assert.deepEqual([views(), recoveries()], [6, 6]);

				// Warm, neither reads nor recovers, as before.
				from = calls().length;
				await readGithubList(siteA);
				assert.equal((await source.read(timer, signal())).state, "complete");
				assert.equal(calls().length, from);
				assert.equal(recoveries(), 6);

				// As in test/github.ts, replace only the lazy device standing check, not the real list resolver or binding check.
				const standing = registerHooks({ resolve(specifier, ctx, next) {
					if (specifier !== "./remote.ts" || ctx.parentURL !== import.meta.resolve("../src/github.ts")) return next(specifier, ctx);
					return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent("export const liveDeviceStandingIn = (_, client) => client.standing();")}` };
				} });
				const deviceSite = async (id: string, postRead?: () => Promise<void>) => {
					let live = true, checks = 0;
					const client = {
						socket: { destroyed: false, write() {}, destroy() {} }, subscriptions: new Map(), shown: new Set<number>(),
						device: { id, session: "fixture" },
						async standing() {
							if (++checks === 3) await postRead?.(); // Resolve, pre-read, then post-read.
							return live ? undefined : "No live session";
						},
					} satisfies Client & { standing: () => Promise<string | undefined> };
					const site = await commit((tx) => resolveGithubListIn(tx, projectId, listA, client));
					return { site, checks: () => checks, revoke: () => { live = false; } };
				};
				try {
					for (const withValid of [false, true]) await recoveryTest.test(withValid ? "a refused joiner leaves recovery to the first valid proof" : "the only deliberate joiner loses standing", async () => {
						const refused = await deviceSite("refused");
						const valid = withValid ? [await deviceSite("first"), await deviceSite("second")] : [];
						advance();
						const from = calls().length, before = journalReads, looked = views(), settled = recoveries();
						const gate = hold(`standing-${withValid}`, `issue list --repo ${aName} --state open`);
						// This is the timer's listing path without the adapter's separate reads of the journal for attribution.
						const timerRead = readGithubOpen(siteA);
						const joined: Promise<void>[] = [];
						try {
							await gate.entered();
							joined.push((await entering(() => assert.rejects(readGithubList(refused.site), GithubListRefusal))).started);
							for (const { site } of valid) joined.push((await entering(() => readGithubList(site))).started);
							assert.deepEqual([refused, ...valid].map((device) => device.checks()), withValid ? [2, 2, 2] : [2]);
							refused.revoke();
						} finally { gate.release(); }
						assert.equal((await timerRead).state, "ok");
						await Promise.all(joined);
						const delta = withValid ? 1 : 0;
						// An unexpected look already entered the journal before the joined binding checks; drain it even on red.
						if (delta || journalReads > before) await until("the recovery finishes its lookup", () => recoveries() > settled);
						assert.equal(listed(from), 4);
						assert.deepEqual([journalReads - before, views() - looked, recoveries() - settled], [delta, delta, delta]);
						assert.deepEqual([refused, ...valid].map((device) => device.checks()), withValid ? [3, 4, 3] : [3], "only the first valid joiner's proof is checked at the recovery lookup");
					});

					await recoveryTest.test("at the publication boundary a valid joiner must finish its own binding check", async () => {
						const published = deferred(), finishPublication = deferred();
						const checking = deferred(), allow = deferred();
						const valid = await deviceSite("boundary", () => { checking.resolve(); return allow.promise; });
						advance();
						const from = calls().length, before = journalReads, looked = views(), settled = recoveries();
						const gate = hold("standing-boundary", `issue list --repo ${aName} --state open`);
						const timerRead = readGithubOpen(siteA);
						let joined: Promise<void> | undefined, premature: number | undefined;
						try {
							await gate.entered();
							// Join after the timer committed publication, before the shared read can finish.
							onGithubCommit = () => { published.resolve(); return finishPublication.promise; };
							gate.release();
							await Promise.race([published.promise, timerRead.then(() => assert.fail("the timer skipped publication"))]);
							joined = (await entering(() => readGithubList(valid.site))).started;
							finishPublication.resolve();
							await Promise.race([checking.promise, joined.then(() => assert.fail("the joiner skipped its post-read check"))]);
							premature = journalReads - before;
						} finally {
							gate.release();
							finishPublication.resolve();
							allow.resolve();
							await Promise.all([timerRead, joined]);
						}
						await until("the boundary join recovers", () => recoveries() > settled);
						assert.equal((await timerRead).state, "ok");
						assert.equal(listed(from), 4);
						assert.deepEqual([premature, journalReads - before, views() - looked, recoveries() - settled, valid.checks()], [0, 1, 1, 1, 4]);
					});
				} finally { standing.deregister(); }
				assert.equal(await journal(), seeded, "no recovery settled anything it could not find");
			} finally {
				keep();
				await ledger({});
			}
		});

		await t.test("a rejected poll preserves history for the exact earlier binding", async () => {
			// Set up a GitHub-list owner that inherits its folder. Exercise only projects.set for the moves.
			await commit((tx) => teamIn(tx, ids, { list: b }));
			const setProjectFolder = (value: string) => projectFeature.handlers!["projects.set"]!({ id: projectId, folder: value }, undefined as never);
			const draft = {
				...scope, kind: "work", title: "folder move", words: "PRIVATE_WORDS", spec: numbersOnly, every: 5, on: true, tell: "fired",
			} as const;
			const { wakeup } = await commit((tx) => saveWakeupIn(tx, draft));
			const history = async () => (await read().snapshot(CheckSeen, context))?.items[wakeup.id];
			const work = async () => (await read().snapshot(Wakeups, context))?.items[wakeup.id];
			const events = async () => (await queue()).filter(({ ref }) => ref === wakeup.id).flatMap(({ workEvents }) => workEvents ?? []);
			const issues = repos[bName]!.issues;
			const historical = issues.length;
			advance();
			issues.push(item(bName, 20));
			keep();
			await run(wakeup);
			advance();
			issues[historical] = { ...item(bName, 20), state: "CLOSED" };
			keep();
			await run(wakeup);
			const before = await history();
			assert.ok(hasIssue(before?.workSeen, 20), "the closed issue is retained in the baseline");
			assert.deepEqual(await events(), []);

			advance();
			issues.push(item(bName, 21));
			const from = calls().length;
			const gate = hold("inherited-folder"), polling = run(wakeup);
			try {
				await gate.entered();
				await setProjectFolder(moved);
				const live = await commit((tx) => resolveGithubListIn(tx, projectId, list));
				assert.deepEqual([live.cwd, live.target.list, live.target.owner, live.repository], [moved, list, team, b]);
			} finally { gate.release(); await polling; }
			batch(from, bName, home);
			assert.deepEqual(await events(), [], "do not deliver a poll across folder drift");
			const rejected = await work();
			assert.ok(rejected);
			assert.deepEqual(rejected.lastRun, { at: now, outcome: "failed", why: "The check could not finish." });
			assert.equal(rejected.failures, 1);
			assert.equal(rejected.nextRunAt, now + 5 * 60_000);
			assert.equal(rejected.revision, wakeup.revision);
			assert.deepEqual(rejected.allowed, wakeup.allowed);
			const afterDrift = await history();

			// Restore the original binding before another launch, still without editing the wake-up.
			await setProjectFolder(home);
			advance();
			keep();
			await run(wakeup);
			assert.equal((await work())?.failures, 0, "the first complete poll after return clears the failure");
			const afterReturn = await events();
			advance();
			issues[historical] = item(bName, 20);
			keep();
			await run(wakeup);
			const afterReopen = (await events()).slice(afterReturn.length);
			assert.equal((await work())?.revision, wakeup.revision);
			assert.deepEqual({ afterDrift, afterReturn, afterReopen }, {
				afterDrift: before,
				afterReturn: [{ kind: "itemOpened", list, number: 21, author: "unknown" }],
				afterReopen: [],
			});

			// If the changed binding is still present at admission, require approval again and reset.
			await setProjectFolder(moved);
			const beforeReserve = calls().length;
			assert.deepEqual(await runner.reserve(wakeup), { ok: false, why: "changed" });
			assert.equal(calls().length, beforeReserve);
			assert.equal((await work())?.allowed, null);
			assert.equal((await history())?.workSeen, undefined);

			// The person's save reapproves this non-check at the new binding. #22 is already open there.
			advance();
			issues[historical] = { ...item(bName, 20), state: "CLOSED" };
			issues.push(item(bName, 22));
			keep();
			const { wakeup: reapproved } = await commit((tx) => saveWakeupIn(tx, { ...draft, id: wakeup.id }));
			assert.ok(reapproved.allowed);
			assert.notEqual(reapproved.allowed.binding, wakeup.allowed?.binding);
			await run(reapproved);
			batch(beforeReserve, bName, moved);
			assert.equal((await work())?.lastRun?.outcome, "nothing");
			assert.deepEqual(await events(), afterReturn, "do not wake for items already open at reapproval");
			const baseline = await history();
			assert.equal(baseline?.revision, reapproved.revision);
			assert.ok(hasIssue(baseline?.workSeen, 22));
			assert.ok(!hasIssue(baseline?.workSeen, 20), "do not carry closed history from the old binding");

			advance();
			issues.push(item(bName, 23));
			keep();
			const beforeNew = calls().length;
			await run(reapproved);
			batch(beforeNew, bName, moved);
			assert.equal((await work())?.lastRun?.outcome, "found");
			assert.deepEqual(await events(), [...afterReturn, { kind: "itemOpened", list, number: 23, author: "unknown" }]);
		});

		await t.test("Start Fresh during a held poll preserves history for the same lead and list", async () => {
			const freshFeature = orchestrator(host, engine);
			const { cwd } = await commit((tx) => resolveGithubListIn(tx, projectId, list));
			const { wakeup } = await commit((tx) => saveWakeupIn(tx, {
				...scope, kind: "work", title: "Start Fresh", words: "PRIVATE_WORDS", spec, every: 5, on: true, tell: "fired",
			}));
			assert.ok(wakeup.allowed);
			const history = async () => (await read().snapshot(CheckSeen, context))?.items[wakeup.id];
			const work = async () => (await read().snapshot(Wakeups, context))?.items[wakeup.id];
			const arrivals = async (id: number) => ((await read().snapshot(Wakes, context))?.arrived[id] ?? [])
				.filter(({ ref }) => ref === wakeup.id).map(({ find, workEvents }) => ({ conversation: find?.conversation, workEvents }));
			const issues = repos[bName]!.issues;
			const oldIssue = issues.length;
			advance();
			issues.push(item(bName, 30));
			keep();
			await run(wakeup);
			advance();
			issues[oldIssue] = { ...item(bName, 30), state: "CLOSED" };
			keep();
			await run(wakeup);
			const before = await history();
			assert.ok(before?.workSeen);
			assert.ok(hasIssue(before.workSeen, 30), "history retains a closed issue");
			assert.ok(before.workSeen.labels.includes('["issue",7,"LA_original"]'), "history includes the last complete label snapshot");
			assert.deepEqual(await arrivals(ids.current), []);

			const due = (await work())?.nextRunAt;
			assert.ok(due);
			now = due;
			issues[oldIssue] = item(bName, 30); // Reopening old work must not wake the fresh conversation.
			issues.push(item(bName, 31));
			const from = calls().length;
			const gate = hold("start-fresh"), polling = run({ ...wakeup, due });
			let fresh: number;
			try {
				await gate.entered();
				({ conversation: fresh } = await freshFeature.handlers!["teams.startFresh"]!({ teamId: team, conversation: ids.current, lead }, undefined as never) as { conversation: number });
				assert.notEqual(fresh, ids.current);
				const row = (await read().snapshot(Teams, context))?.projects[projectId]?.teams[team];
				assert.deepEqual([row?.conversation, row?.lead, row?.earlier.at(-1)], [fresh, lead, ids.current]);
			} finally {
				advance(); // Rejection schedules from completion, not the old due time.
				gate.release();
				await polling;
			}
			batch(from, bName, cwd);
			const discarded = { history: await history(), old: await arrivals(ids.current), fresh: await arrivals(fresh) };
			const rejected = await work();
			assert.ok(rejected);
			assert.deepEqual(rejected.lastRun, { at: now, outcome: "failed", why: "The check could not finish." });
			assert.equal(rejected.failures, 1);
			assert.equal(rejected.nextRunAt, now + 5 * 60_000);
			assert.equal(rejected.heldDue, undefined);
			assert.equal(rejected.revision, wakeup.revision);
			assert.deepEqual(rejected.allowed, wakeup.allowed, "Start Fresh does not reapprove the work list");
			assert.deepEqual(await runner.reserve({ ...wakeup, due }), { ok: false, why: "changed" }, "the old occurrence is spent");

			now = rejected.nextRunAt;
			keep();
			await run({ ...wakeup, due: now });
			batch(from + 4, bName, cwd);
			const resumed = await work();
			assert.equal(resumed?.failures, 0, "the next successful occurrence clears the failure");
			const next = { outcome: resumed?.lastRun?.outcome, old: await arrivals(ids.current), fresh: await arrivals(fresh) };
			advance();
			await run(wakeup);
			const notice = { conversation: fresh, workEvents: [{ kind: "itemOpened", list, number: 31, author: "unknown" }] };
			assert.deepEqual({ discarded, next, repeated: (await work())?.lastRun?.outcome, queued: await arrivals(fresh) }, {
				discarded: { history: before, old: [], fresh: [] },
				next: { outcome: "found", old: [], fresh: [notice] },
				repeated: "nothing", queued: [notice],
			});

			const retained = await history(), waiting = await arrivals(fresh);
			const count = calls().length;
			advance();
			issues.push(item(bName, 32));
			const missing = hold("missing-current"), late = run(wakeup);
			const setCurrent = (conversation: number | null) => commit(async (tx) => {
				(await tx.doc(Teams)).projects[projectId]!.teams[team]!.conversation = conversation;
			});
			try {
				await missing.entered();
				await setCurrent(null); // The claimed poll no longer has a current conversation to deliver to.
			} finally {
				missing.release();
				try { await late; } finally { await setCurrent(fresh); }
			}
			batch(count, bName, cwd);
			const withoutCurrent = await work();
			assert.deepEqual(withoutCurrent?.lastRun, { at: now, outcome: "failed", why: "The check could not finish." });
			assert.equal(withoutCurrent?.failures, 1);
			assert.equal(withoutCurrent?.nextRunAt, now + 5 * 60_000);
			assert.deepEqual(await history(), retained);
			assert.deepEqual(await arrivals(ids.current), []);
			assert.deepEqual(await arrivals(fresh), waiting, "the discarded poll does not disturb committed arrivals");
		});
	} finally {
		if (previous === undefined) delete process.env.PI2_GH;
		else process.env.PI2_GH = previous;
	}
}));
