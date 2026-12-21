// Work from an attached GitHub repository (#468), driven through a real engine with a throwaway home, the scripted demo
// model, and a stand-in gh (gh-stand-in.mjs) that keeps its repositories in a file and never reaches the network.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, defineTask, Harness, ToolTask, type Tx } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Changes } from "../src/changes.ts";
import type { Client as Connection } from "../src/clients.ts";
import type { Host } from "../src/extensions.ts";
import type { Engine } from "../src/features.ts";
import { Handoffs } from "../src/teamtool.ts";
import { GhOutputError, Github, type GithubDoc, github, type GithubItemObservation, githubListNote, GithubListRefusal, type GithubListSite, type GithubOpenRead, type GithubWorkSnapshot, githubWorkSiteDigestIn, type Intent, issueItem, openObservation, recordedGithubAuthor, observedGithubItemIn, prepareGithubItem, prepareRetainedGithubItem, pull, pullLines, type RetainedRefCheck, readGithubList, readGithubOpen, readGithubWorkSnapshot, readListing, reconcileDetachedGithubList, type DetachedLedgerCheck, reconcileGithubList, resolveGithubListIn, retainedGithubItemIn, retireSettledGithubLists } from "../src/github.ts";
import { allProjects, defaultProjectSettings, PERMISSION_CHANGED, PROJECT_ARCHIVED, type Project, projects, Projects } from "../src/projects.ts";
import { makeScratch } from "../src/scratch.ts";
import { Agents, Library } from "../src/state.ts";
import { listNow, TEAM_SWITCHES, teams, Teams, type Team } from "../src/teams.ts";
import { type Call, checkWorkTransition, type PullAction, Work, type WorkItem, workReceiptOf } from "../src/work.ts";
import { EngineClient, standInApp, stop, testKeychain, until } from "./patience.ts";
import { editedIssueBody, filingOf, pullOf, REPOSITORY_HAS_LIST, setRepositoryIn } from "../src/github.ts";
import { deviceRequestRefusal } from "../src/remote.ts";
import { GONE, Needs, type NeedsDoc } from "../src/needs.ts";

const home = mkdtempSync(join(tmpdir(), "pi2-github-"));
// The stand-in's folder, inside one of its own, so that the exit can take it away whole before removing it (#707, #1701).
const ghRoot = mkdtempSync(join(tmpdir(), "pi2-github-gh-"));
const ghFolder = join(ghRoot, "gh");
const folder = realpathSync(mkdtempSync(join(tmpdir(), "pi2-github-repo-")));
const service = testKeychain(`dev.pi2.credentials.test-github-${process.pid}`);
/**
 * A stand-in gh in `dir`, for `PI2_GH`: a shell script that names the stand-in's state file and holds at the gates the
 * checks below open. Each run has a file of its own in `runs`, made by `mktemp` and never used again (#1701): `.started`
 * lists its name, the stand-in ends it where it is held on `<run>.abort` or `runs/closing`, and it says it has ended in
 * `<run>.ended` (gh-stand-in.mjs). No process id is kept: the system gives a process id to another process once its own
 * has ended, and a test that waited on one, or signalled it, could wait on or kill that other process (#1694).
 */
function standInGh(dir: string) {
	const state = join(dir, "state.json"), runs = join(dir, "runs"), shim = join(dir, "gh");
	const mergeGate = join(dir, "merge-check"), finishGate = join(dir, "finish-check"), finishRestartGate = join(dir, "finish-restart-check"), reviewGate = join(dir, "review-standing");
	mkdirSync(runs, { recursive: true });
	writeFileSync(shim, `#!/bin/sh
[ -e '${runs}/closing' ] && exit 75
run=$(mktemp '${runs}/gh.XXXXXXXX') || exit 75
id=\${run##*/}
quit() { { echo "$1" > "$run.ending" && mv "$run.ending" "$run.ended"; } 2>/dev/null; exit 137; }
trap 'quit signal' TERM
# Waits while the gate is shut. Told to end meanwhile, or with the test's folder gone, the run ends there, writing nothing more.
shut() {
    while [ -d "$1" ] && [ ! -f "$1/go" ]; do
        if [ -e "$run.abort" ]; then quit abort; fi
        if [ ! -e "$run" ] || [ -e '${runs}/closing' ]; then quit closing; fi
        sleep 0.05
    done
}
echo "$id" >> '${state}.started'
if [ -f '${state}.capture-argv' ]; then printf '%s\\0' "$PWD" "$@" > '${state}.argv.'"$id"; fi
if [ "$1" = pr ] && [ "$2" = view ] && [ "$3" = 2 ] && [ -d '${mergeGate}' ]; then
    # The first view precedes requireSwitch; the second precedes the write intent.
    if mkdir '${mergeGate}/first' 2>/dev/null; then :
    elif mkdir '${mergeGate}/second' 2>/dev/null; then shut '${mergeGate}'
    fi
fi
if [ "$1" = issue ] && [ "$2" = view ]; then
    for gate in '${finishGate}' '${finishRestartGate}'; do
        [ -f "$gate/number" ] && [ "$3" = "$(cat "$gate/number")" ] || continue
        # Hold the backend's read after work has checked the switch and before its first intent.
        if mkdir "$gate/first" 2>/dev/null; then :
        elif mkdir "$gate/second" 2>/dev/null; then
            if [ "$gate" = '${finishRestartGate}' ]; then printf '%s' "$id" > "$run.blocked" && mv "$run.blocked" '${state}.blocked'; fi
            shut "$gate"
        fi
    done
fi
if [ "$1" = pr ] && [ "$2" = view ] && [ -f '${reviewGate}/number' ] && [ "$3" = "$(cat '${reviewGate}/number')" ]; then
    touch '${reviewGate}/reading'
    shut '${reviewGate}'
fi
GH_STAND_IN_STATE='${state}' GH_STAND_IN_RUN="$run" exec '${process.execPath}' '${join(import.meta.dirname, "gh-stand-in.mjs")}' "$@"
`, { mode: 0o755 });
	return { state, runs, shim, mergeGate, finishGate, finishRestartGate, reviewGate };
}
const { state, runs, shim, mergeGate, finishGate, finishRestartGate, reviewGate } = standInGh(ghFolder);
/** A run's name, as the shim's `mktemp` makes it. */
const RUN = /^gh\.[A-Za-z0-9]{8}$/;
/** The run a stand-in says it holds in `blocked`, refused unless it is a run's name: never a process id (#1701). */
function heldRun(blocked: string): string {
	const id = readFileSync(blocked, "utf8");
	assert.match(id, RUN, `${blocked} names no run of the stand-in`);
	return id;
}
/**
 * Ends the run held in `blocked` where it is, as a kill would have ended it: held before its write, it makes none, and
 * after it, it answers and logs nothing. Nothing is signalled: the run reads the marker named after it, which no other
 * run reads. Waits until the run says it has ended, after which it writes nothing more (#707, #1701).
 */
async function endHeld(blocked: string, at = runs): Promise<string> {
	const id = heldRun(blocked);
	writeFileSync(join(at, `${id}.abort`), "");
	await until(`gh run ${id} to end where it is held`, () => existsSync(join(at, `${id}.ended`)));
	return id;
}
/** Each run in `at`, with how it ended ("ended", "abort", "closing" or "signal"), or undefined while it has not. */
const runsIn = (at: string) => new Map(readdirSync(at).filter((name) => RUN.test(name)).map((name) => {
	const ended = join(at, `${name}.ended`);
	return [name, existsSync(ended) ? readFileSync(ended, "utf8").trim() : undefined] as const;
}));
const empty = () => ({ defaultBranch: "main", issues: [], pulls: [], labels: [], next: 1 });
writeFileSync(state, JSON.stringify({ repos: { "example/widgets": empty(), "example/other": empty() } }));

const gitIn = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: folder, stdio: "pipe" }).toString().trim();
gitIn("init", "-q", "-b", "main");
gitIn("commit", "-q", "--allow-empty", "-m", "first");
gitIn("remote", "add", "origin", "https://github.com/example/widgets.git");
gitIn("remote", "add", "fork", "git@github.com:someone/widgets.git");
gitIn("checkout", "-q", "-b", "feature");
gitIn("config", "branch.feature.remote", "origin");
gitIn("config", "branch.feature.merge", "refs/heads/feature");

const env = {
	...process.env,
	PI2_HOME: home,
	PI2_KEYCHAIN_SERVICE: service,
	PI2_LOGIN_SHELL: "off",
	PI2_DEMO_TOKENS_PER_SECOND: "100000",
	PI2_DEMO_COST: "10000",
	PI2_APP_BUNDLE: standInApp(),
	PI2_GH: shim,
};
let reviewFixture: string | undefined;
const start = () => spawn(process.execPath, [...(reviewFixture === undefined ? [] : ["--import", reviewFixture]), join(import.meta.dirname, "../src/main.ts")], { env, stdio: ["ignore", "ignore", "inherit"] });
let engine = start();
process.on("exit", () => {
	if (engine.exitCode === null && engine.signalCode === null) engine.kill("SIGKILL");
	// A run still held ends itself on this, writing nothing more; none is signalled (#1701). The folder is then taken
	// away whole before it is removed, so that a run ending meanwhile finds none of its paths rather than writing into a
	// folder being removed (#707), and a run still held finds its own file gone and ends too.
	try {
		writeFileSync(join(runs, "closing"), "");
		renameSync(ghFolder, join(ghRoot, "gone"));
	} catch {
		// Never made, or gone already.
	}
	for (const path of [home, ghRoot, folder]) rmSync(path, { recursive: true, force: true });
	try {
		while (true) execFileSync("/usr/bin/security", ["delete-generic-password", "-s", service], { stdio: "ignore" });
	} catch {
		// None left.
	}
});

// ---- The stand-in's repositories, read and changed as it changes them (under its lock)

type Repo = { issues: any[]; pulls: any[]; labels: { name: string }[] };
const repos = (): Record<string, Repo> => JSON.parse(readFileSync(state, "utf8")).repos;
const widgets = () => repos()["example/widgets"]!;
function changeStandIn(edit: (whole: any) => void): void {
	const lock = `${state}.lock`;
	for (;;) {
		try {
			mkdirSync(lock);
			break;
		} catch {
			if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > 10_000) rmSync(lock, { recursive: true, force: true });
		}
	}
	try {
		const whole = JSON.parse(readFileSync(state, "utf8"));
		edit(whole);
		// Whole, as the stand-in writes it: one running now reads it without the lock.
		writeFileSync(`${state}.test`, JSON.stringify(whole, null, "\t"));
		renameSync(`${state}.test`, state);
	} finally {
		rmSync(lock, { recursive: true, force: true });
	}
}
const calls = (): { args: string[]; cwd: string }[] => readFileSync(`${state}.log`, "utf8").trim().split("\n").map((line) => JSON.parse(line));
const listingFile = join(home, "github.json");
const issueFields = "number,title,body,state,stateReason,labels,url,createdAt,updatedAt,closedAt,comments";
const pullFields = "number,title,url,headRefName,headRepositoryOwner,isCrossRepository,baseRefName,author,state,isDraft,statusCheckRollup,mergeable,body,comments";
// A checked read asks the same questions, its open pull requests with their labels too (#1389's open observation).
const listArgs = (readAt: number, name: string, checked = false) => {
	const since = `closed:>=${new Date(readAt - 7 * 86_400_000).toISOString().slice(0, 10)}`;
	return [
		["issue", "list", "--repo", name, "--state", "open", "--limit", "1000", "--json", issueFields],
		["issue", "list", "--repo", name, "--state", "closed", "--search", since, "--limit", "200", "--json", "number,title,state,stateReason,labels,url,createdAt,updatedAt,closedAt"],
		["pr", "list", "--repo", name, "--state", "open", "--limit", "200", "--json", checked ? `${pullFields},labels` : pullFields],
		["pr", "list", "--repo", name, "--state", "closed", "--search", since, "--limit", "200", "--json", "number,title,url,headRefName,headRepositoryOwner,isCrossRepository,baseRefName,author,state,isDraft"],
	];
};
// A checked read's open issues come with their labels as well as their numbers.
const changeArgs = (readAt: number, name: string, checked = false) => {
	const since = `updated:>=${new Date(readAt - 10 * 60_000).toISOString().replace(/\.\d{3}Z$/, "+00:00")}`;
	return [
		["issue", "list", "--repo", name, "--state", "open", "--limit", "1000", "--json", checked ? "number,labels" : "number"],
		["issue", "list", "--repo", name, "--state", "all", "--search", since, "--limit", "200", "--json", issueFields],
		listArgs(readAt, name, checked)[2]!,
		["pr", "list", "--repo", name, "--state", "closed", "--search", since, "--limit", "200", "--json", pullFields],
	];
};

class Client extends EngineClient {
	order: string[] = [];
	/** The projects a `github` event has said a read is under way for (#599). */
	readingSeen = new Set<string>();
	/** Each project's `readAt`s, in the order the events said them: when each read that landed began (#903). */
	readAts = new Map<string, number[]>();
	override receive(message: any): void {
		if (typeof message.event === "string") this.order.push(message.event);
		if (message.event === "github") {
			for (const [id, one] of Object.entries<any>(message.projects ?? {})) {
				if (one.reading === true) this.readingSeen.add(id);
				const seen = this.readAts.get(id) ?? [];
				if (typeof one.readAt === "number" && seen.at(-1) !== one.readAt) this.readAts.set(id, [...seen, one.readAt]);
			}
		}
		super.receive(message);
	}
	results(id: number, name: string) {
		return this.conversations.get(id)?.items.filter((item: any) => item.kind === "tool" && item.name === name) ?? [];
	}
	/** Has the demo model call `name` with `args` in conversation `id`, and gives its result. */
	async use(id: number, name: string, args: Record<string, unknown>) {
		const before = this.results(id, name).length;
		await this.call("submit", { id, text: `/tool ${name} ${JSON.stringify(args)}` });
		return this.until(`${name} ${String(args.action)} in ${id}`, () => !this.conversations.get(id)?.state.busy && this.results(id, name).length > before && this.results(id, name).at(-1));
	}
	work(id: number, action: string, args: Record<string, unknown> = {}) {
		return this.use(id, "work", { action, ...args });
	}
	github(projectId: string) {
		return this.events.github?.projects?.[projectId];
	}
}

const step = (text: string) => console.log(`ok  ${text}`);
/** What an action answered (#636): a line saying what was done, never the item whole. */
const said = (tool: { isError: boolean; text: string }) => {
	assert.equal(tool.isError, false, tool.text);
	assert.ok(!tool.text.includes("{"), `no JSON: ${tool.text}`);
	return tool.text as string;
};
/** The number of the item a `file` answer names. */
const filedId = (tool: { isError: boolean; text: string }) => Number(/^Filed #(\d+) /.exec(said(tool))![1]);
const refusal = (tool: { isError: boolean; text: string }, why: RegExp) => {
	assert.equal(tool.isError, true, tool.text);
	assert.match(tool.text, why);
};

let client = await Client.connect(engine, home);
/** Look at or change the database of the engine, stopped. */
const inStore = async (edit: (harness: Harness) => Promise<void>) => {
	const storage = await openNodeSqliteStorage(join(home, "session.sqlite"));
	const harness = await Harness.open(storage, { registry: createRegistry(), models: createModels() }, context);
	try {
		await edit(harness);
	} finally {
		await harness.close(context);
	}
};
/** Stop the engine, look at or change its database, and start it again. */
const offline = async (edit: (harness: Harness) => Promise<void>) => {
	client.close();
	await stop(engine);
	await inStore(edit);
	engine = start();
	client = await Client.connect(engine, home);
};

/** An error's first line, or a thrown value that is not an error, said. */
const firstLine = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0];
/**
 * Runs `cleanup` after the test's body, which threw `failure.error` or, with no `failure`, passed; then throws what
 * failed. A cleanup that failed after the body had failed used to be thrown in its place, hiding the body's error and its
 * stack (#1726): then both are thrown together, the body's first, each the object that was thrown, with its own stack. A
 * failure of only one of them is thrown as it was, the very object, and nothing is thrown when neither failed.
 */
async function settle(failure: { error: unknown } | undefined, cleanup: () => Promise<void>): Promise<void> {
	try {
		await cleanup();
	} catch (cleanupError) {
		if (failure === undefined) throw cleanupError;
		throw new AggregateError([failure.error, cleanupError], `The test failed (${firstLine(failure.error)}), and then its cleanup failed too (${firstLine(cleanupError)}). Both errors follow, the test's first (#1726).`);
	}
	if (failure !== undefined) throw failure.error;
}

let passed = false;
/** What the test's body threw, kept for `settle`, so that a cleanup failing after it cannot hide it (#1726). */
let failure: { error: unknown } | undefined;
try {
	// ---- The test's body failing, its cleanup failing, both or neither (#1726): each failure is thrown, and with its stack,
	// never one in place of the other. Neither starts anything or waits for anything.
	{
		const body = new Error("the body's check\nwith a second line"), cleanup = new Error("the cleanup's wait");
		const stacks = [body.stack!, cleanup.stack!];
		let cleanups = 0;
		const fine = async () => { cleanups++; };
		const fails = async () => { cleanups++; throw cleanup; };
		const thrown = async (run: Promise<void>) => {
			try {
				await run;
			} catch (error) {
				return { error };
			}
			return undefined;
		};
		assert.equal(await thrown(settle(undefined, fine)), undefined, "neither failed: nothing thrown");
		assert.equal((await thrown(settle({ error: body }, fine)))?.error, body, "the body alone failed: its own error");
		assert.equal((await thrown(settle(undefined, fails)))?.error, cleanup, "the cleanup alone failed: its own error");
		const both = (await thrown(settle({ error: body }, fails)))?.error;
		assert.ok(both instanceof AggregateError, "both failed: both thrown");
		assert.equal(both.errors.length, 2);
		assert.equal(both.errors[0], body, "the body's error first");
		assert.equal(both.errors[1], cleanup, "then the cleanup's");
		assert.equal(both.message, "The test failed (the body's check), and then its cleanup failed too (the cleanup's wait). Both errors follow, the test's first (#1726).");
		assert.deepEqual([body.stack, cleanup.stack], stacks, "each stack as it was");
		// As Node shows a failure that ends the test: every line of both stacks, the body's before the cleanup's.
		const shown = inspect(both);
		for (const stack of stacks) for (const line of stack.split("\n")) assert.ok(shown.includes(line.trim()), `shown: ${line}`);
		assert.ok(shown.indexOf("Error: the body's check") < shown.indexOf("Error: the cleanup's wait"), shown);
		const plain = (await thrown(settle({ error: "not an error" }, fails)))?.error;
		assert.ok(plain instanceof AggregateError);
		assert.deepEqual([plain.errors[0], plain.errors[1] === cleanup], ["not an error", true], "a thrown value that is no error is kept too");
		assert.equal(cleanups, 5, "the cleanup ran each time");
	}
	step("a cleanup that fails after the test failed hides neither failure, each kept whole with its stack; one failure alone is thrown as it was, and none when neither failed (#1726)");

	// ---- A run of the stand-in ends by a file of its own, never by a process id (#1701): a stand-in of its own, run by
	// this test as the engine runs gh, through its own child handles, which are never signalled.
	{
		const labFolder = join(ghFolder, "lifetime");
		const lab = standInGh(labFolder);
		const labState = (block?: object) => {
			writeFileSync(`${lab.state}.next`, JSON.stringify({ repos: { "example/widgets": JSON.parse(readFileSync(lab.state, "utf8")).repos["example/widgets"] }, ...(block === undefined ? {} : { block }) }));
			renameSync(`${lab.state}.next`, lab.state);
		};
		writeFileSync(lab.state, JSON.stringify({ repos: { "example/widgets": empty() } }));
		const gh = (...args: string[]) => {
			const child = spawn(lab.shim, args, { cwd: folder, stdio: ["ignore", "pipe", "pipe"] });
			let out = "";
			child.stdout.on("data", (chunk) => { out += chunk; });
			child.stderr.resume();
			return once(child, "close").then(([code, signal]) => ({ code, signal, out }));
		};
		const create = (title: string) => gh("issue", "create", "--repo", "example/widgets", "--title", title);
		const blocked = (name?: string) => `${lab.state}.blocked${name === undefined ? "" : `.${name}`}`;
		const held = (name?: string) => until(`the lab's gh held ${name ?? "at its gate"}`, () => existsSync(blocked(name)) && blocked(name));
		const how = (id: string) => readFileSync(join(lab.runs, `${id}.ended`), "utf8").trim();
		const logged = () => (existsSync(`${lab.state}.log`) ? readFileSync(`${lab.state}.log`, "utf8").trim().split("\n").length : 0);
		const titles = () => JSON.parse(readFileSync(lab.state, "utf8")).repos["example/widgets"].issues.map((issue: { title: string }) => issue.title);
		const killed = { code: 137, signal: null, out: "" };

		// Held before its write and told to end: nothing made, answered or logged, as a kill would have left it.
		labState({ name: "early", match: "Ended early", when: "before" });
		const early = create("Ended early");
		const earlyId = await endHeld(await held("early"), lab.runs);
		assert.deepEqual(await early, killed);
		assert.deepEqual([how(earlyId), titles(), logged()], ["abort", [], 0]);
		rmSync(blocked("early"));
		// The same hold again is a new run, which the first one's marker, still there, does not end; let go, it writes.
		const again = create("Ended early");
		const againId = heldRun(await held("early"));
		assert.notEqual(againId, earlyId);
		assert.ok(existsSync(join(lab.runs, `${earlyId}.abort`)));
		writeFileSync(`${lab.state}.release.early`, "");
		assert.deepEqual(await again, { code: 0, signal: null, out: "https://github.com/example/widgets/issues/1\n" });
		assert.deepEqual([how(againId), titles(), logged()], ["ended", ["Ended early"], 1]);
		for (const end of ["blocked", "release"]) rmSync(`${lab.state}.${end}.early`);

		// Held after its write and told to end: the write stands, and nothing is answered or logged.
		labState({ name: "late", match: "Ended late", when: "after" });
		const late = create("Ended late");
		const lateId = await endHeld(await held("late"), lab.runs);
		assert.deepEqual(await late, killed);
		assert.deepEqual([how(lateId), titles(), logged()], ["abort", ["Ended early", "Ended late"], 1]);

		// Held by the shim at a gate, before the stand-in runs: told to end, it never runs it.
		labState();
		mkdirSync(lab.finishRestartGate);
		writeFileSync(join(lab.finishRestartGate, "number"), "1");
		const view = ["issue", "view", "1", "--repo", "example/widgets", "--json", "number"];
		assert.deepEqual(await gh(...view), { code: 0, signal: null, out: "{\"number\":1}\n" }, "the gate's first read goes by");
		const gated = gh(...view);
		const gatedId = await endHeld(await held(), lab.runs);
		assert.deepEqual(await gated, killed);
		assert.deepEqual([how(gatedId), logged()], ["abort", 2]);
		rmSync(lab.finishRestartGate, { recursive: true });

		// A record that names no run, a process id among them, is refused before anything is written. The process whose id
		// it names is this test's own child, which runs on, and ends itself once its input closes.
		const bystander = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
		try {
			await once(bystander, "spawn");
			const aborts = () => readdirSync(lab.runs).filter((name) => name.endsWith(".abort")).sort();
			const before = aborts();
			for (const forged of [String(bystander.pid), "0", "-1", "", `${earlyId}\n`, `${earlyId}/../x`]) {
				writeFileSync(blocked("forged"), forged);
				await assert.rejects(endHeld(blocked("forged"), lab.runs), /names no run of the stand-in/, JSON.stringify(forged));
			}
			assert.deepEqual(aborts(), before, "no run told to end");
			assert.deepEqual([bystander.exitCode, bystander.signalCode], [null, null], "the child still runs");
		} finally {
			bystander.stdin.end();
			await once(bystander, "close");
		}
		assert.equal(bystander.signalCode, null, "the child ended by itself");

		// Held at the end of a test: `closing` ends it, and a run started after starts nothing.
		labState({ name: "left", match: "Left held", when: "before" });
		const left = create("Left held");
		const leftId = heldRun(await held("left"));
		writeFileSync(join(lab.runs, "closing"), "");
		assert.deepEqual(await left, killed);
		assert.equal(how(leftId), "closing");
		const startedBefore = readFileSync(`${lab.state}.started`, "utf8");
		assert.deepEqual(await gh("issue", "list", "--repo", "example/widgets"), { code: 75, signal: null, out: "" });
		assert.equal(readFileSync(`${lab.state}.started`, "utf8"), startedBefore);
		// Six runs, the gate's first read among them, each named once, by its file.
		const named = startedBefore.trim().split("\n");
		assert.deepEqual([named.length, new Set(named).size, named.every((id) => RUN.test(id))], [6, 6, true]);
		assert.deepEqual([earlyId, againId, lateId, gatedId, leftId].filter((id) => !named.includes(id)), []);
		rmSync(join(lab.runs, "closing"));
		assert.deepEqual([...runsIn(lab.runs)].filter(([, ended]) => ended === undefined), [], "every run has ended");

		// Held when the folder is taken away, as the exit does: it ends, and writes nothing into the folder.
		labState({ name: "gone", match: "Folder gone", when: "before" });
		const gone = create("Folder gone");
		await held("gone");
		const away = join(ghFolder, "lifetime-gone");
		renameSync(labFolder, away);
		const within = (at: string): string[] => readdirSync(at, { recursive: true }).map(String).sort();
		const left0 = within(away);
		assert.deepEqual(await gone, killed);
		assert.deepEqual(within(away), left0, "nothing written after the folder went");
		rmSync(away, { recursive: true });
	}
	step("a held run of the stand-in ends where it is on a file of its own, before or after its write and at the shim's gate, writing nothing more; a record naming no run, a process id among them, is refused; a run held at the end, or whose folder went, ends too (#1701)");

	// ---- Whose comments are pi²'s (#1624): only the one an intent posted on that very item, by one rule everywhere
	{
		type Issue = Parameters<typeof issueItem>[0];
		type Comment = NonNullable<Issue["comments"]>[number];
		const t = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
		const forge = { kind: "agent", agentId: "forge", conversationId: 14 }, anvil = { kind: "agent", agentId: "anvil", conversationId: 15 };
		const intents: Record<string, Intent> = {};
		let ids = 0;
		const address = (kind: string, number: number, repo = "example/widgets") => `https://github.com/${repo}/${kind}/${number}#issuecomment-${++ids}`;
		/** A comment as pi² posts it and the intent that posted it, its address recorded unless `recorded` is false (an older record, or a write on its way). */
		const post = (id: string, number: number, role: string, by: typeof forge, text: string, minute: number, { pull = false, recorded = true, state = "done" as Intent["state"], repo = "example/widgets" } = {}): Comment => {
			const body = `*From ${by.agentId}, an agent of the pi² project “Widgets”.*\n\n${text}\n\n<!-- pi2:${id} -->`;
			const url = address(pull ? "pull" : "issues", number, repo);
			const holder = role === "take" || role === "release" ? { holder: { agentId: by.agentId, conversationId: by.conversationId } } : {};
			const review = role === "review" ? { verdict: "approve", agentName: by.agentId } : {};
			intents[id] = { id, action: pull ? "pr.comment" : "issue.comment", args: { by, number, role, body, ...holder, ...review }, at: minute, state, ...(recorded ? { result: { url } } : {}) };
			return { body, createdAt: t(minute), url };
		};
		/** The same text posted by someone else, on `number`, later. */
		const copied = (comment: Comment, number: number, minute: number, pull = false): Comment => ({ ...comment, createdAt: t(minute), url: address(pull ? "pull" : "issues", number) });
		const issue = (number: number, comments: Comment[], closed = false): Issue => ({
			number, title: `Issue ${number}`, body: "", state: closed ? "CLOSED" : "OPEN", stateReason: closed ? "COMPLETED" : null, labels: closed ? [] : [{ name: "in progress" }],
			url: `https://github.com/example/widgets/issues/${number}`, createdAt: t(0), updatedAt: t(0), comments,
		} as Issue);
		const held = (one: Issue, from = intents) => issueItem(one, from).takenBy;
		const forgeHolds = { agentId: "forge", conversationId: 14 }, anvilHolds = { agentId: "anvil", conversationId: 15 };

		const take1 = post("1000000000000001", 1, "take", forge, "Taken by forge, in conversation 14.", 1);
		const one = issue(1, [take1]);
		const two = issue(2, [copied(take1, 2, 2)]);
		assert.deepEqual(held(one), forgeHolds);
		assert.equal(held(two), null, "another issue's take, copied, holds nothing");
		assert.deepEqual(issueItem(two, intents).notes.map(({ by, text }) => [by.kind, text]), [["person", "Taken by forge, in conversation 14."]], "and is the person's note");
		const closedTwo = issue(2, [copied(take1, 2, 2)], true);
		assert.equal(issueItem(closedTwo, intents).heldAtClose, undefined, "nor held when it closed");

		// The same issue: a later copy of a take that was released counts for nothing; a release copied from elsewhere releases nothing.
		const take3 = post("1000000000000003", 3, "take", forge, "Taken by forge, in conversation 14.", 1);
		const release3 = post("1000000000000004", 3, "release", forge, "Released: forge no longer works on it.", 5);
		assert.equal(held(issue(3, [take3, release3, copied(take3, 3, 9)])), null, "a duplicate of a released take");
		assert.equal(held(issue(3, [take3, release3, { ...copied(take3, 3, 9), body: `> ${take3.body}` }])), null, "a quote of it");
		const take6 = post("1000000000000006", 6, "take", forge, "Taken by forge, in conversation 14.", 1);
		assert.deepEqual(held(issue(6, [take6, copied(release3, 6, 5)])), forgeHolds, "another issue's release lets go of nothing here");

		// No address recorded: a take still on its way, or an older record, counts by its text, once; an edited one does not.
		const take4 = post("1000000000000007", 4, "take", anvil, "Taken by anvil, in conversation 15.", 1, { recorded: false, state: "pending" });
		const later4 = post("1000000000000008", 4, "take", forge, "Taken by forge, in conversation 14.", 3, { recorded: false, state: "pending" });
		assert.deepEqual(held(issue(4, [take4, later4])), anvilHolds, "the earlier take on its way holds, as the race check weighs it");
		const old5 = post("1000000000000009", 5, "take", forge, "Taken by forge, in conversation 14.", 1, { recorded: false });
		assert.deepEqual(held(issue(5, [old5])), forgeHolds, "an older record with no address still holds");
		assert.equal(held(issue(5, [{ ...old5, body: old5.body!.replace("Taken by forge", "Taken by forge (edited)") }])), null, "but not with other text");
		const release5 = post("100000000000000a", 5, "release", forge, "Released: forge no longer works on it.", 4, { recorded: false });
		assert.equal(held(issue(5, [old5, release5, copied(old5, 5, 6)])), null, "a later copy of an unrecorded take is not it, nor is it");

		// Two or more exact copies with no address recorded cannot be told apart (#1624), whichever came first: none holds,
		// lets go or is pi²'s, as a comment's recovery leaves such a write unresolved. With an address recorded, only the
		// comment there counts, its copies being the person's, after a rename too.
		const kinds = (one: Issue) => issueItem(one, intents).notes.map(({ by }) => by.kind);
		const pending11 = post("100000000000000d", 11, "take", anvil, "Taken by anvil, in conversation 15.", 1, { recorded: false, state: "pending" });
		assert.equal(held(issue(11, [pending11, copied(pending11, 11, 2)])), null, "a take on its way, copied");
		const old12 = post("100000000000000e", 12, "take", forge, "Taken by forge, in conversation 14.", 1, { recorded: false });
		assert.equal(held(issue(12, [old12, copied(old12, 12, 2)])), null, "an older record, copied");
		assert.equal(held(issue(12, [old12, copied(old12, 12, 2), copied(old12, 12, 3)])), null, "three times");
		assert.equal(issueItem(issue(12, [old12, copied(old12, 12, 2)], true), intents).heldAtClose, undefined, "nor held when it closed");
		assert.deepEqual(held(issue(4, [take4, copied(take4, 4, 2), later4])), forgeHolds, "a copied take on its way gives no earlier hold to a later take's display");
		const take13 = post("100000000000000f", 13, "take", forge, "Taken by forge, in conversation 14.", 1);
		assert.deepEqual(held(issue(13, [copied(take13, 13, 0), take13, copied(take13, 13, 2)])), forgeHolds, "a recorded take holds by its address, copies before and after");
		assert.equal(held(issue(13, [copied(take13, 13, 2), copied(take13, 13, 3)])), null, "its copies alone, the comment at its address gone");
		const release14 = post("1000000000000010", 14, "release", forge, "Released: forge no longer works on it.", 4, { recorded: false, state: "pending" });
		const take14 = post("1000000000000011", 14, "take", forge, "Taken by forge, in conversation 14.", 1);
		assert.deepEqual(held(issue(14, [take14, release14, copied(release14, 14, 5)])), forgeHolds, "a release on its way, copied, lets go of nothing");
		const release15 = post("1000000000000012", 15, "release", forge, "Released: forge no longer works on it.", 4);
		const take15 = post("1000000000000013", 15, "take", forge, "Taken by forge, in conversation 14.", 1);
		assert.equal(held(issue(15, [take15, release15, copied(release15, 15, 5)])), null, "a recorded release, copied, lets go");
		const note16 = post("1000000000000014", 16, "note", forge, "A note.", 1, { recorded: false });
		assert.deepEqual(kinds(issue(16, [note16])), ["agent"], "one note with no address is pi²'s");
		assert.deepEqual(kinds(issue(16, [note16, copied(note16, 16, 2)])), ["person", "person"], "copied, neither is");
		const note17 = post("1000000000000015", 17, "note", forge, "A note.", 1);
		assert.deepEqual(kinds(issue(17, [copied(note17, 17, 0), note17, copied(note17, 17, 2)])), ["person", "agent", "person"], "a recorded note is the one at its address");

		// A renamed repository keeps its comments' ids: a recorded take still holds.
		const take10 = post("100000000000000b", 10, "take", forge, "Taken by forge, in conversation 14.", 1, { repo: "example/old-widgets" });
		assert.deepEqual(held(issue(10, [{ ...take10, url: take10.url!.replace("old-widgets", "widgets") }])), forgeHolds);
		assert.deepEqual(held(issue(10, [{ ...take10, url: take10.url!.replace("old-widgets", "widgets") }, copied(take10, 10, 2)])), forgeHolds, "its exact copy after it is the person's");

		// Kind: a pull request's finding is the pull request's, not an issue's of the same number, nor another pull request's.
		const finding = post("100000000000000c", 8, "review", anvil, "**Approved.** Looks right.", 2, { pull: true });
		const pullRequest = (number: number, comments: Comment[]) => pullOf({ number, title: "P", url: `https://github.com/example/widgets/pull/${number}`, headRefName: "f", baseRefName: "main", state: "OPEN", body: "", comments } as Parameters<typeof pullOf>[0], intents, undefined);
		assert.deepEqual(pullRequest(8, [finding]).findings.map(({ agentName, verdict, text }) => [agentName, verdict, text]), [["anvil", "approve", "Looks right."]]);
		assert.deepEqual(pullRequest(9, [copied(finding, 9, 3, true)]).findings, [], "copied onto another pull request");
		assert.deepEqual(issueItem(issue(8, [copied(finding, 8, 3)]), intents).notes.map(({ by }) => by.kind), ["person"], "copied onto the issue of its number");
		assert.deepEqual(pullRequest(8, [finding, copied(finding, 8, 3, true)]).findings.map(({ url }) => url), [finding.url], "copied onto its own pull request: the one at its address");
		const unrecorded = post("1000000000000016", 18, "review", anvil, "**Approved.** Looks right.", 2, { pull: true, recorded: false });
		assert.deepEqual(pullRequest(18, [unrecorded]).findings.map(({ agentName }) => agentName), ["anvil"], "one with no address recorded");
		assert.deepEqual(pullRequest(18, [unrecorded, copied(unrecorded, 18, 3, true)]).findings, [], "two that cannot be told apart");

		// A checked list's ledger keeps its intents with their origin: the same rule.
		const ledger = Object.fromEntries(Object.entries(intents).map(([id, intent]) => [id, { ...intent, origin: { projectId: "p", list: "gh:example/widgets", owner: "t" } }]));
		assert.deepEqual([held(one, ledger), held(two, ledger), held(issue(6, [take6, copied(release3, 6, 5)]), ledger)], [forgeHolds, null, forgeHolds]);
		step("a comment is pi²'s only on the item its intent commented on, and only the comment it posted (#1624)");

		// A genuine comment quoting earlier markers ahead of its own is its own (#1624): every marker it carries is weighed,
		// and the one intent proved by its recorded address or its one exact text names it; the quoted markers are text.
		const quote = (...quoted: string[]) => quoted.map((id) => `> <!-- pi2:${id} -->`).join("\n");
		const take40 = post("3000000000000040", 40, "take", anvil, "Taken by anvil, in conversation 15.", 1);
		const note40 = post("3000000000000041", 40, "note", forge, `${quote("3000000000000040", "1000000000000001")}\n\nAs quoted.`, 2);
		const note42 = post("3000000000000042", 40, "note", forge, `${quote("3000000000000041", "3000000000000042")}\n\nNo address.`, 3, { recorded: false });
		const notes = (one: Issue, from = intents) => issueItem(one, from).notes.map(({ by, text }) => [by.kind, text]);
		const ours = [["agent", `${quote("3000000000000040", "1000000000000001")}\n\nAs quoted.`], ["agent", `${quote("3000000000000041", "3000000000000042")}\n\nNo address.`]];
		assert.deepEqual(notes(issue(40, [take40, note40, note42])), ours, "recorded, and with no address quoting its own marker too: each its agent's, its text as posted");
		assert.deepEqual(held(issue(40, [take40, note40, note42])), anvilHolds, "a quoted take is no take");
		assert.deepEqual(notes(issue(40, [note40, note42]), Object.fromEntries(Object.entries(intents).map(([id, intent]) => [id, { ...intent, origin: { projectId: "p", list: "gh:example/widgets", owner: "t" } }]))), ours, "a checked list's ledger");
		const everyMarker = { body: quote(...Object.keys(intents)), createdAt: t(4), url: address("issues", 40) };
		assert.deepEqual(kinds(issue(40, [note40, everyMarker, copied(note40, 40, 5)])), ["agent", "person", "person"], "every marker copied, and an exact copy of a recorded one, are the person's");
		assert.deepEqual(kinds(issue(40, [note42, copied(note42, 40, 5)])), ["person", "person"], "two exact copies with no address");
		assert.deepEqual(kinds(issue(41, [copied(note40, 41, 2), copied(note42, 41, 3)])), ["person", "person"], "another issue's");
		post("3000000000000043", 40, "note", forge, "Recorded where another is.", 6);
		intents["3000000000000043"] = { ...intents["3000000000000043"]!, result: { url: note40.url } };
		assert.deepEqual(kinds(issue(40, [{ ...note40, body: `${quote("3000000000000043")}\n\n${note40.body}` }])), ["person"], "a comment two intents would prove is no one's");
		const finding44 = post("3000000000000044", 44, "review", anvil, `**Approved.** ${quote("100000000000000c")}\n\nAs it said.`, 2, { pull: true });
		const finding45 = post("3000000000000045", 44, "review", anvil, `**Approved.** ${quote("3000000000000044")}\n\nNo address.`, 3, { pull: true, recorded: false });
		assert.deepEqual(pullRequest(44, [finding44, finding45]).findings.map(({ url, text }) => [url, text]), [[finding44.url, `${quote("100000000000000c")}\n\nAs it said.`], [finding45.url, `${quote("3000000000000044")}\n\nNo address.`]], "findings quoting an earlier one");
		assert.deepEqual(pullRequest(44, [finding44, copied(finding45, 44, 4, true), finding45, copied(finding44, 44, 5, true)]).findings.map(({ url }) => url), [finding44.url], "copied: the recorded one at its address");
		assert.deepEqual(pullRequest(46, [copied(finding44, 46, 4, true)]).findings, [], "on another pull request");
		step("a genuine note or finding quoting earlier markers ahead of its own is pi²'s by the one intent that proves it; copies, every marker copied, another item and a comment two intents prove are the person's (#1624)");

		// Who filed an issue: only the create that answered this very number, never the marker alone (#1624).
		const create = (id: string, number: number, extra: Partial<Intent> = {}) => {
			intents[id] = { id, action: "issue.create", args: { by: forge, title: "T", body: `x <!-- pi2:${id} -->` }, at: 1, state: "done", result: { number, url: `https://github.com/example/widgets/issues/${number}` }, ...extra };
			return `*From forge, an agent of the pi² project “Widgets”.*\n\nText.\n\n<!-- pi2:${id} -->`;
		};
		const filer = (number: number, body: string, from = intents) => issueItem({ ...issue(number, []), body }, from).filedBy;
		const person = { kind: "person" };
		const filed20 = create("2000000000000020", 20, { created: { repository: { owner: "example", name: "widgets" }, kind: "issue", number: 20, author: "agent" } });
		assert.deepEqual(filer(20, filed20), forge, "its own create, with its evidence");
		assert.deepEqual(filer(21, filed20), person, "copied onto another issue");
		const older22 = create("2000000000000022", 22);
		assert.deepEqual(filer(22, older22), forge, "an older record with no evidence, by the number it answered");
		assert.deepEqual(filer(22, `${older22.replace("Text.", "Edited on GitHub.")}`), forge, "its text edited, its marker kept, as an edit keeps it");
		assert.deepEqual(filer(22, `> quoting ${filed20}\n\n${older22}`), forge, "another issue's marker quoted before its own");
		const pull23 = create("2000000000000023", 23, { action: "pr.create" });
		assert.deepEqual(filer(23, pull23), person, "a pull request's create, of the same number");
		assert.deepEqual(filer(3, take3.body!), person, "a comment's intent, of an issue's own take");
		const edit24 = create("2000000000000024", 24, { action: "issue.edit", result: {} });
		assert.deepEqual(filer(24, edit24), person, "an edit's intent");
		for (const [index, state] of (["pending", "unknown", "failed"] as const).entries()) {
			const unresolved = create(`200000000000004${index}`, 25, { state, ...(state === "pending" ? { result: undefined } : {}) });
			assert.deepEqual(filer(25, unresolved), person, `an unresolved create (${state})`);
		}
		assert.deepEqual(filer(26, "x\n\n<!-- pi2:20000000000000ff -->"), person, "no record of it");
		assert.deepEqual(filer(27, create("2000000000000027", 27, { result: { number: "27" } })), person, "a number that is not one");
		assert.deepEqual(filer(28, create("2000000000000028", 28, { created: { repository: { owner: "example", name: "widgets" }, kind: "pull", number: 28, author: "agent" } })), person, "evidence of another kind");
		assert.deepEqual(filer(29, create("2000000000000029", 29, { args: { by: { kind: "agent", conversationId: 14 } } })), person, "no actor it can name");
		create("2000000000000030", 30, { args: { by: anvil } });
		const twice = `${create("2000000000000031", 30)}\n<!-- pi2:2000000000000030 -->`;
		assert.deepEqual(filer(30, twice), person, "two creates of one number that disagree");
		assert.deepEqual(filer(20, filed20, {}), person, "no ledger");
		const checked = Object.fromEntries(Object.entries(intents).map(([id, intent]) => [id, { ...intent, origin: { projectId: "p", list: "gh:example/widgets", owner: "t" } }]));
		assert.deepEqual([filer(20, filed20, checked), filer(21, filed20, checked), filer(22, older22, checked), filer(23, pull23, checked)], [forge, person, forge, person], "a checked list's ledger, the same rule");
		step("an issue is pi²'s filing only by the create that answered its own number (#1624)");

		// Which marker an edit keeps (#1624): the filing's its listing shows, by the same rule, so an edit never changes who
		// filed it. `edited` is the flat edit's own text (editedIssueBody), with no text for a title alone. The stand-ins
		// of the rules it replaced rebuilt a title alone from the text as read, around the first marker (`prior`) or, at
		// 842e42ef, around filingOf's (`rebuilt`).
		const agentLine = /^\*From .*?, an agent of the pi² project “[^”]*”\.\*\s*\n?/;
		const tailed = (body: string, text: string, tail: string | undefined) => `${agentLine.exec(body)?.[0] ?? ""}${text}${tail === undefined ? "" : `\n\n<!-- pi2:${tail} -->`}`;
		const textOf = (number: number, body: string) => issueItem({ ...issue(number, []), body }, intents).text;
		const edited = (number: number, body: string, text?: string, from = intents) => editedIssueBody(body, number, from, text);
		const prior = (number: number, body: string, text = textOf(number, body)) => tailed(body, text, /<!-- pi2:([0-9a-f]{16}) -->/.exec(body)?.[1]);
		const rebuilt = (number: number, body: string) => tailed(body, textOf(number, body), filingOf(body, number, intents).marker);
		const count = (body: string, id: string) => body.split(`<!-- pi2:${id} -->`).length - 1;
		const kept = (number: number, body: string, from = intents) => filingOf(body, number, from).marker;
		const quoting = older22.replace("Text.", "Text quoting <!-- pi2:2000000000000020 --> and <!-- pi2:0123456789abcdef -->.");
		assert.deepEqual([filer(22, quoting), kept(22, quoting)], [forge, "2000000000000022"], "a genuine filing quoting markers ahead of its own");
		assert.equal(edited(22, quoting), quoting, "a title alone leaves its text as it was");
		assert.deepEqual([filer(22, edited(22, quoting, "New.")), filer(22, edited(22, quoting, "New.", checked), checked)], [forge, forge], "its text edited, still its filing");
		assert.deepEqual([filer(22, prior(22, quoting)), filer(22, prior(22, quoting, "New."))], [person, person], "the first marker lost it, title alone too");
		const after = `${older22}\n\n> later, quoting <!-- pi2:2000000000000020 -->`;
		assert.deepEqual([filer(22, after), kept(22, after), filer(22, edited(22, after, "New."))], [forge, "2000000000000022", forge], "its own ahead of a quote put after it");
		assert.deepEqual([edited(22, after), count(edited(22, after), "2000000000000022"), count(edited(22, after), "2000000000000020")], [after, 1, 1], "a title alone: its own once, the quote after it kept");
		assert.deepEqual([prior(22, after), rebuilt(22, after)].map((body) => [count(body, "2000000000000022"), count(body, "2000000000000020")]), [[2, 0], [2, 0]], "rebuilt, its own was put in twice and the quote dropped");
		assert.deepEqual([kept(22, older22), edited(22, older22), edited(22, older22, "Text.")], ["2000000000000022", older22, older22], "its own alone, at the end, as it was, a title alone or the same text");
		// A blank text is a text, as workTransition has it, put between the line and the marker as compose puts them around
		// one (#1377): once, so a blank again is the very same text, which writes nothing and a lost answer can be found by.
		const line22 = "*From forge, an agent of the pi² project “Widgets”.*", blank22 = `${line22}\n\n<!-- pi2:2000000000000022 -->`;
		assert.deepEqual([edited(22, older22, ""), filer(22, edited(22, older22, ""))], [blank22, forge], "a blank text is a text, as workTransition has it");
		assert.deepEqual([edited(22, blank22, ""), edited(22, edited(22, blank22, ""), ""), filer(22, edited(22, blank22, ""))], [blank22, blank22, forge], "blank again: the same text, still its filing");
		assert.deepEqual([edited(22, blank22, "Text."), edited(22, blank22)], [older22, blank22], "then a text: as filed; a title alone: as it is");
		const grown22 = `${line22}\n\n\n\n<!-- pi2:2000000000000022 -->`;
		assert.deepEqual([edited(22, grown22, ""), edited(22, grown22, "Text."), edited(22, grown22)], [blank22, older22, grown22], "the blank lines a blank text once added are not kept by a text, and a title alone leaves them");
		const indented = edited(22, older22, "\n\nIndented.");
		assert.deepEqual([indented, edited(22, indented, "\n\nIndented.")], [`${line22}\n\n\n\nIndented.\n\n<!-- pi2:2000000000000022 -->`, indented], "a text that begins with blank lines, the same again: the same text");
		const unsure51 = create("2000000000000051", 51, { state: "unknown" }), blank51 = `${line22}\n\n<!-- pi2:2000000000000051 -->`;
		assert.deepEqual([edited(51, unsure51, ""), edited(51, blank51, ""), filer(51, blank51), edited(51, blank51, "Text.")], [blank51, blank51, person, unsure51], "an unresolved create's marker: left at the end, the same again, no one's");
		const bare = "x\n\n<!-- pi2:20000000000000ff -->";
		assert.deepEqual([edited(26, bare, ""), edited(26, edited(26, bare, ""), ""), filer(26, edited(26, bare, ""))], ["<!-- pi2:20000000000000ff -->", "<!-- pi2:20000000000000ff -->", person], "no line: the marker alone, as compose posts a person's blank text");
		assert.deepEqual([edited(60, `${line22}\n\nNo marker.`, ""), edited(60, line22, ""), edited(60, "No marker.", "")], [line22, line22, ""], "no marker: the line alone, or nothing");
		const home = process.env.HOME ?? "";
		if (home.length > 1) {
			const atHome = older22.replace("Text.", `Notes in ${home}/notes.`);
			assert.deepEqual([edited(22, atHome), edited(22, atHome, `Moved from ${home}/notes.`)], [older22.replace("Text.", "Notes in ~/notes."), older22.replace("Text.", "Moved from ~/notes.")], "the home folder turned into ~, a title alone too");
		}
		// What proves nothing stays where it was and proves nothing after; nothing is moved to the end or added.
		const outside = "Filed on GitHub, quoting <!-- pi2:2000000000000022 --> in passing.";
		assert.deepEqual([kept(50, outside), edited(50, outside, "New."), filer(50, prior(50, outside, "New."))], [undefined, "New.", person], "filed outside pi², a quote in its text is never moved to the end");
		assert.deepEqual([kept(21, filed20), filer(21, edited(21, filed20, "New."))], ["2000000000000020", person], "another issue's marker copied to the end: left there, no one's");
		assert.deepEqual([kept(26, "x\n\n<!-- pi2:20000000000000ff -->"), kept(20, filed20, {}), filer(20, edited(20, filed20, "New.", {}), {})], ["20000000000000ff", "2000000000000020", person], "no record of it, or none left: left where it was, no one's");
		assert.deepEqual([kept(25, create("2000000000000049", 25, { state: "unknown" })), kept(60, "No marker."), edited(60, "No marker.", "New.")], ["2000000000000049", undefined, "New."], "an unresolved create's left where it was; none is never one");
		assert.deepEqual([kept(30, twice), filer(30, edited(30, twice, "New."))], [undefined, person], "records that disagree: neither is put back, and the issue stays no one's");
		assert.deepEqual([edited(30, twice), filer(30, edited(30, twice))], [twice, person], "a title alone: both left where they were, still no one's");
		assert.deepEqual([filer(30, prior(30, twice)), filer(30, rebuilt(30, twice)), count(prior(30, twice), "2000000000000031")], [forge, forge, 2], "rebuilt, the marker left in the text gave the other filer sole credit");
		const disagreeing = `${twice}\n\n> quoting <!-- pi2:0123456789abcdef -->`;
		assert.deepEqual([kept(30, disagreeing), filer(30, edited(30, disagreeing, "New."))], ["0123456789abcdef", person], "or a marker that proves nothing, at the end");
		const agreeing = `${create("2000000000000032", 32)}\n<!-- pi2:2000000000000033 -->`;
		create("2000000000000033", 32);
		assert.deepEqual([filer(32, agreeing), kept(32, agreeing), filer(32, edited(32, agreeing, "New."))], [forge, "2000000000000033", forge], "two records that agree: the one at the end");
		step("an edit keeps the marker of the filing its listing shows, never a quote ahead of it; what proves nothing is never moved to the end or added, and two records that disagree are neither kept (#1624)");
	}

	// ---- A checked finish or close run again (P4d3 of #1377): its own closing comment exactly, and the state and holder before its effects
	{
		// A second instance of the module, in this process only, exposing its private evidence; it shares every module it imports.
		const privateUrl = `${import.meta.resolve("../src/github.ts")}?closing-evidence`;
		const exposing = registerHooks({ load(url, options, next) {
			if (url !== privateUrl) return next(url, options);
			return { format: "module-typescript", shortCircuit: true, source: `${readFileSync(new URL(url.replace(/\?.*$/, "")), "utf8")}\nexport { checkedOwnerRow, checkedWrites };` };
		} });
		const { checkedOwnerRow, checkedWrites } = await import(privateUrl).finally(() => exposing.deregister());
		type Issue = Parameters<typeof issueItem>[0];
		type Comment = NonNullable<Issue["comments"]>[number];
		type Agent = { kind: "agent"; agentId: string; conversationId: number };
		type Asked = { action: "finish" | "close"; as: "done" | "dropped"; text: string | undefined };
		type Evidence = { kind: "fresh" | "own"; before: WorkItem } | { kind: "unproven"; why: string };
		const origin = { projectId: "p-shop", list: "gh:example/widgets", owner: "t-api" };
		const keysFor = (call: string) => ({ origin, call, step: (name: string) => createHash("sha256").update(`${call}\n${name}`).digest("hex").slice(0, 16) });
		const own = keysFor("c100000000000001");
		const forge: Agent = { kind: "agent", agentId: "forge", conversationId: 14 }, anvil: Agent = { kind: "agent", agentId: "anvil", conversationId: 15 };
		const lead: Agent = { kind: "agent", agentId: "lead", conversationId: 9 }, forgeHolds = { agentId: "forge", conversationId: 14 };
		const t = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
		let ids = 0;
		const address = () => `https://github.com/example/widgets/issues/7#issuecomment-${++ids}`;
		const bodyOf = (by: Agent, text: string, id: string) => `*From ${by.agentId}, an agent of the pi² project “Shop”.*\n\n${text}\n\n<!-- pi2:${id} -->`;
		/** A comment as pi² posted it, with its record in `ledger`, its address recorded unless `recorded` is false. */
		const post = (ledger: Record<string, Intent>, id: string, args: Record<string, unknown>, by: Agent, text: string, minute: number, recorded = true): Comment => {
			const body = bodyOf(by, text, id), url = address();
			ledger[id] = { id, action: "issue.comment", args: { number: 7, by, body, ...args }, at: minute, state: "done", ...(recorded ? { result: { url } } : {}), origin };
			return { body, createdAt: t(minute), url };
		};
		const take = (ledger: Record<string, Intent>, by = forge, id = "3000000000000001", minute = 1, recorded = true) =>
			post(ledger, id, { role: "take", holder: { agentId: by.agentId, conversationId: by.conversationId } }, by, `Taken by ${by.agentId}, in conversation ${by.conversationId}.`, minute, recorded);
		const words = (asked: Asked) => `**${asked.as === "done" ? "Done" : "Dropped"}.**${asked.text ? ` ${asked.text}` : ""}`;
		const finish: Asked = { action: "finish", as: "done", text: "Shipped." }, dropping: Asked = { action: "close", as: "dropped", text: "Not needed." };
		/** This call's own closing comment, as P4d4 will record it. */
		const closing = (ledger: Record<string, Intent>, asked = finish, by = forge, more: Record<string, unknown> = {}, recorded = true) =>
			post(ledger, own.step("done"), { role: asked.as, action: asked.action, summary: "commenting on #7", call: own.call, ...more }, by, words(asked), 5, recorded);
		const labelsOff = (ledger: Record<string, Intent>, as = "done", remove = ["in progress"]) => {
			const id = own.step("labels:closed");
			ledger[id] = { id, action: "issue.labels", args: { number: 7, want: { state: as, tier: "unchanged", extra: [] }, add: [], remove, summary: "labelling #7", call: own.call }, at: 6, state: "done", origin };
		};
		const closed = (ledger: Record<string, Intent>, as = "done", was: Record<string, unknown> = { state: "in_progress" }) => {
			const id = own.step("close");
			ledger[id] = { id, action: "issue.close", args: { number: 7, reason: as === "done" ? "completed" : "not planned", was, summary: "closing #7", call: own.call }, at: 7, state: "done", origin };
		};
		const issue = (comments: Comment[], state: "open" | "done" | "dropped" = "open", labels = state === "open" ? ["in progress"] : []): Issue => ({
			number: 7, title: "Seven", body: "", state: state === "open" ? "OPEN" : "CLOSED", stateReason: state === "open" ? null : state === "done" ? "COMPLETED" : "NOT_PLANNED",
			labels: labels.map((name) => ({ name })), url: "https://github.com/example/widgets/issues/7", createdAt: t(0), updatedAt: t(0), closedAt: state === "open" ? null : t(8), comments,
		} as Issue);
		const claimed = (labels = false, close = false, comment = true) => ({ comment, labels, close });
		/** `one` with `reason` as GitHub's reason for its state, or with none given at all for "absent". */
		const reasoned = (one: Issue, reason: unknown): Issue => {
			const { stateReason: _given, ...rest } = one;
			return (reason === "absent" ? rest : { ...rest, stateReason: reason }) as Issue;
		};
		// A closed issue's reasons that prove no state: none, none given, one GitHub may add, a duplicate, and not a string.
		const unprovenReasons: unknown[] = [null, "absent", "UNKNOWN", "DUPLICATE", 1];
		const evidence = (one: Issue, ledger: Record<string, Intent>, claims = claimed(), asked = finish, by: Agent = forge, mine: typeof own | null = own): Evidence =>
			checkedWrites.closing(one, ledger, mine ?? undefined, by, asked, claims);
		const shown = (found: Evidence) => found.kind === "unproven" ? found.why : [found.kind, found.before.state, found.before.takenBy, found.before.heldAtClose ?? null, found.before.closedAt];
		/** Who may act from what the evidence restored: the list's own row under the role the owner's check gave, then the table. */
		const may = (found: Evidence | WorkItem, action: "finish" | "close", by: Agent, role = false) => {
			const before = "kind" in found ? found.kind === "unproven" ? undefined : found.before : found;
			if (before === undefined) return "nothing restored";
			try {
				checkedOwnerRow(role, by, action);
				checkWorkTransition({} as Project, before, action, by, (id) => id, role);
				return "ok";
			} catch (error) { return (error as Error).message; }
		};

		// Nothing claimed, or the person's own action with no call: the issue as every read reads it.
		let ledger: Record<string, Intent> = {};
		const held = issue([take(ledger)]);
		assert.deepEqual(shown(evidence(held, ledger, claimed(false, false, false))), ["fresh", "in_progress", forgeHolds, null, null]);
		assert.equal(shown(evidence(held, ledger, claimed(true, false, false))), "record", "labels claimed before any comment");
		closing(ledger);
		assert.deepEqual(shown(evidence(held, ledger, claimed(false, false, false), finish, forge, null)), ["fresh", "in_progress", forgeHolds, null, null], "no call, no own");
		step("a checked closing run again: nothing claimed reads the issue as it is; a later step claimed before the comment proves nothing");

		// The holder's finish, cut off after each step: its own Done left out, the state its own steps changed put back.
		ledger = {};
		const taken = take(ledger), done = closing(ledger);
		const posted = issue([taken, done]);
		assert.equal(issueItem(posted, ledger).takenBy, null, "read whole, its own Done ends the hold it is checked against");
		assert.match(may(issueItem(posted, ledger), "finish", forge), /taken outside the work tool/);
		assert.deepEqual(shown(evidence(posted, ledger)), ["own", "in_progress", forgeHolds, null, null], "the comment alone");
		assert.deepEqual([may(evidence(posted, ledger), "finish", forge), may(evidence(posted, ledger), "finish", anvil)], ["ok", "Only the holder can finish #7. Tell the orchestrator in your report."]);
		labelsOff(ledger);
		assert.deepEqual(shown(evidence(issue([taken, done], "open", ["agent"]), ledger, claimed(true))), ["own", "in_progress", forgeHolds, null, null], "its labels off, put back");
		assert.deepEqual(shown(evidence(issue([taken, done], "open", ["waiting"]), ledger, claimed(true))), ["own", "waiting", forgeHolds, null, null], "one put on since is GitHub's word");
		closed(ledger);
		const shut = evidence(issue([taken, done], "done"), ledger, claimed(true, true));
		assert.deepEqual([shown(shut), may(shut, "finish", forge)], [["own", "in_progress", forgeHolds, null, null], "ok"], "closed by its own close: the open state it pinned");
		assert.equal(shown(evidence(issue([taken, done]), ledger, claimed(true, true))), "state", "its close claimed, open again");
		assert.equal(shown(evidence(issue([taken, done], "dropped"), ledger, claimed(true, true))), "state", "or closed as another reason");
		for (const reason of unprovenReasons) assert.equal(shown(evidence(reasoned(issue([taken, done], "done"), reason), ledger, claimed(true, true))), "state", `its close claimed, closed with the reason ${String(reason)}`);
		assert.deepEqual(shown(evidence(reasoned(issue([taken, done], "done"), "completed"), ledger, claimed(true, true))), ["own", "in_progress", forgeHolds, null, null], "its own reason, in any case, as look proves it");
		step("a holder's finish run again: its own exact Done left out, its labels and close undone from its own records, the holder from the comments");

		for (const name of ["done", "labels:closed", "close"]) {
			const id = own.step(name), one = ledger[id]!;
			for (const state of ["pending", "done"] as const) {
				for (const [eligible, refused, expected] of [[false, undefined, "record"], ["true", undefined, "record"], [1, undefined, "record"],
					[true, true, "record"], [undefined, true, "record"], [true, undefined, "own"], [undefined, undefined, "own"]] as const) {
					const intents = { ...ledger, [id]: { ...one, state, dispatchEligible: eligible as Intent["dispatchEligible"], dispatchRefused: refused } };
					const found = evidence(issue([taken, done], "done"), intents, claimed(true, true));
					assert.equal(found.kind === "unproven" ? found.why : found.kind, expected, `${name} ${state}: ${JSON.stringify([eligible, refused])}`);
				}
			}
		}
		assert.deepEqual(issueItem(posted, { ...ledger, [own.step("done")]: { ...ledger[own.step("done")]!, dispatchEligible: false } }).takenBy, forgeHolds,
			"even a done record with the exact comment URL does not give the outside comment credit for ending the hold");

		// Closed by a merge's "Fixes #N" before the call, or after its comment: GitHub's word, and the merge-closed exception kept.
		ledger = {};
		const merged = issue([take(ledger), closing(ledger)], "done");
		assert.equal(issueItem(merged, ledger).heldAtClose, undefined, "read whole, its own Done ends the hold at close");
		assert.equal(may(issueItem(merged, ledger), "finish", forge), "#7 is done. Reopen it first.");
		const mergedBefore = (claims: ReturnType<typeof claimed>) => {
			const found = evidence(merged, ledger, claims);
			assert.deepEqual(shown(found), ["own", "done", null, forgeHolds, Date.parse(t(8))]);
			assert.deepEqual([may(found, "finish", forge), may(found, "finish", anvil), may(found, "close", lead, true)], ["ok", "Only the holder can finish #7. Tell the orchestrator in your report.", "#7 is done. Reopen it first."]);
		};
		mergedBefore(claimed());
		labelsOff(ledger);
		mergedBefore(claimed(true));
		assert.equal(may(evidence(issue(merged.comments!, "dropped"), ledger, claimed(true)), "finish", forge), "#7 is dropped. Reopen it first.", "closed as not planned by someone else: no exception");
		for (const reason of unprovenReasons) assert.equal(shown(evidence(reasoned(merged, reason), ledger, claimed(true))), "state", `closed by someone else with the reason ${String(reason)}: no hold at close inferred`);
		assert.deepEqual(shown(evidence(reasoned(merged, "completed"), ledger, claimed(true))), ["own", "done", null, forgeHolds, Date.parse(t(8))], "a positive COMPLETED, in any case, keeps it");
		assert.deepEqual(unprovenReasons.slice(0, 4).map((reason) => issueItem(reasoned(merged, reason), ledger).state), ["done", "done", "done", "dropped"], "every read's own mapping is unchanged");
		step("a finish of an issue a merge closed, run again: the hold at close restored for its holder alone, from its own exact Done");

		// The lead's close as dropped: its own Dropped left out, under the role the owner's check gives, never the holder's.
		ledger = {};
		const dropped = issue([take(ledger), closing(ledger, dropping, lead)], "dropped");
		labelsOff(ledger, "dropped");
		closed(ledger, "dropped");
		const byLead = evidence(dropped, ledger, claimed(true, true), dropping, lead);
		assert.deepEqual(shown(byLead), ["own", "in_progress", forgeHolds, null, null]);
		assert.deepEqual(shown(evidence(reasoned(dropped, "not_planned"), ledger, claimed(true, true), dropping, lead)), ["own", "in_progress", forgeHolds, null, null], "its own NOT_PLANNED, in any case");
		for (const reason of [...unprovenReasons, "COMPLETED"]) assert.equal(shown(evidence(reasoned(dropped, reason), ledger, claimed(true, true), dropping, lead)), "state", `its close as not planned claimed, closed with the reason ${String(reason)}`);
		assert.deepEqual([may(byLead, "close", lead, true), may(byLead, "close", lead, false), may(byLead, "close", forge, false)], ["ok", "Only this list's lead can close its work. Tell it in your report.", "Only this list's lead can close its work. Tell it in your report."]);
		assert.deepEqual([dropping, finish, { ...dropping, as: "done" as const }, { ...dropping, text: "Other words." }].map((asked) => shown(evidence(dropped, ledger, claimed(true, true), asked, asked === dropping ? forge : lead))), ["record", "record", "record", "record"], "another actor, a finish, another reason or other words");
		step("a lead's close run again: its own Dropped left out, the close its lead's alone by the role checked now; another actor, action, reason or words prove nothing");

		// Records that are not this call's exact closing: each proves nothing, and nothing is restored.
		const variants: [string, (ledger: Record<string, Intent>) => void, ReturnType<typeof claimed>?][] = [
			["a close's record for a finish", (l) => { l[own.step("done")]!.args.action = "close"; }],
			["another number", (l) => { l[own.step("done")]!.args.number = 8; }],
			["another call", (l) => { l[own.step("done")]!.args.call = "c100000000000002"; }],
			["another list", (l) => { l[own.step("done")]!.origin = { ...origin, list: "gh:example/other" }; }],
			["an observation only", (l) => { l[own.step("done")]!.observationOnly = true; }],
			["refused", (l) => { l[own.step("done")]!.state = "failed"; }],
			["another marker last", (l) => { const one = l[own.step("done")]!; one.args.body = (one.args.body as string).replace(/[0-9a-f]{16}(?= -->$)/, "0123456789abcdef"); }],
			["gone", (l) => { delete l[own.step("done")]; }],
			["labels of a close as dropped", (l) => labelsOff(l, "dropped"), claimed(true)],
			["labels that took off no status", (l) => labelsOff(l, "done", ["agent"]), claimed(true)],
			["a close as not planned", (l) => { labelsOff(l); closed(l, "dropped"); }, claimed(true, true)],
			["a close from done", (l) => { labelsOff(l); closed(l, "done", { state: "done" }); }, claimed(true, true)],
			["a close pinning a holder", (l) => { labelsOff(l); closed(l, "done", { state: "in_progress", holder: forgeHolds }); }, claimed(true, true)],
			["labels and close that disagree", (l) => { labelsOff(l, "done", ["waiting"]); closed(l); }, claimed(true, true)],
			["a close claimed, its record gone", () => {}, claimed(false, true)],
		];
		for (const [name, change, claims] of variants) {
			ledger = {};
			const one = issue([take(ledger), closing(ledger)], claims?.close ? "done" : "open");
			change(ledger);
			assert.equal(shown(evidence(one, ledger, claims ?? claimed())), "record", name);
		}
		ledger = {};
		assert.equal(shown(evidence(issue([take(ledger), closing(ledger)]), ledger, claimed(), finish, anvil)), "record", "asked by another agent");
		step("another action, number, call, list, observation, refusal, marker, record gone, or labels and close not this closing's: nothing restored");

		// The comment as GitHub holds it: edited, its marker changed, missing, copied or ambiguous proves nothing.
		ledger = {};
		const first = take(ledger), mine = closing(ledger);
		const comments: [string, Comment[]][] = [
			["edited", [first, { ...mine, body: mine.body!.replace("Shipped.", "Shipped, mostly.") }]],
			["its marker changed", [first, { ...mine, body: mine.body!.replace(/[0-9a-f]{16}(?= -->$)/, "0123456789abcdef") }]],
			["missing", [first]],
			["only a copy, the comment at its address gone", [first, { ...mine, url: address() }]],
		];
		for (const [name, list] of comments) assert.equal(shown(evidence(issue(list), ledger)), "comment", name);
		assert.deepEqual(shown(evidence(issue([first, { ...mine, url: address(), createdAt: t(4) }, mine]), ledger)), ["own", "in_progress", forgeHolds, null, null], "copied before it, its address still proves it");
		assert.equal(shown(evidence(issue([first, mine, { ...mine, url: address(), createdAt: t(9) }]), ledger)), "after", "copied after it, a summary's words follow it");
		ledger = {};
		const first2 = take(ledger), unaddressed = closing(ledger, finish, forge, {}, false);
		assert.deepEqual(shown(evidence(issue([first2, unaddressed]), ledger)), ["own", "in_progress", forgeHolds, null, null], "no address recorded, its one exact text");
		assert.equal(shown(evidence(issue([first2, unaddressed, { ...unaddressed, url: address() }]), ledger)), "comment", "two exact copies cannot be told apart");
		assert.equal(shown(evidence(issue([first2, { ...unaddressed, body: unaddressed.body!.replace("\n\n**Done.**", "\r\n\r\n**Done.**") }]), ledger)), "comment", "another line end is not the exact text");
		step("its own Done edited, its marker changed, missing, copied or ambiguous: nothing restored; a copy before the one at its address changes nothing, one after it does");

		// What follows it: a rival's or any claim, a release, a summary by hand, or copies of a take end what it could restore.
		ledger = {};
		const before = take(ledger), ours = closing(ledger);
		const pending = take(ledger, anvil, "3000000000000009", 6, false);
		const after: [string, Comment[]][] = [
			["a rival's take", [take(ledger, anvil, "3000000000000002", 6)]],
			["the holder's take again", [take(ledger, forge, "3000000000000003", 6)]],
			["a release", [post(ledger, "3000000000000004", { role: "release", holder: forgeHolds }, forge, "Released: forge no longer works on it.", 6)]],
			["a summary by hand", [{ body: "**Done.** By hand.", createdAt: t(6), url: address() }]],
			["copies of a take on its way", [pending, { ...pending, url: address() }]],
		];
		for (const [name, list] of after) assert.equal(shown(evidence(issue([before, ours, ...list]), ledger)), "after", name);
		assert.deepEqual(shown(evidence(issue([before, ours, { body: "Thanks!", createdAt: t(6), url: address() }]), ledger)), ["own", "in_progress", forgeHolds, null, null], "a person's note after it is no claim");
		step("a rival's or any later claim, a release, a summary by hand or a take's copies after its Done: nothing restored");

		// The holder is the comments' word under the committed ledger, never a record's: its take gone or edited, none holds.
		ledger = {};
		const lost = take(ledger), recorded = closing(ledger, finish, forge, { holder: forgeHolds });
		labelsOff(ledger);
		closed(ledger);
		for (const list of [[recorded], [{ ...lost, body: lost.body!.replace(/\s*<!-- pi2:[0-9a-f]{16} -->$/, "") }, recorded]]) {
			const found = evidence(issue(list, "done"), ledger, claimed(true, true));
			assert.deepEqual(shown(found), ["own", "in_progress", null, null, null]);
			assert.match(may(found, "finish", forge), /taken outside the work tool/);
		}
		delete ledger["3000000000000001"];
		assert.deepEqual(shown(evidence(issue([lost, recorded], "done"), ledger, claimed(true, true))), ["own", "in_progress", null, null, null], "a take with no record left holds nothing");
		step("the holder before a closing is the comments' under the committed ledger: a take gone, its marker taken out or unrecorded holds nothing, whatever a record pins");
	}

	// ---- A new data folder
	assert.deepEqual(await client.until("greetings", () => client.events.github), { event: "github", projects: {} });
	assert.ok(client.order.indexOf("work") < client.order.indexOf("github"), "github comes after work (4.4)");
	step("the empty github event, after work");

	// ---- Attaching
	const { id: projectId, conversation: parent }: { id: string; conversation: number } = await client.call("projects.create", { folder, name: "Widgets" });
	const { id: local, conversation: localParent }: { id: string; conversation: number } = await client.call("projects.create", { folder: null, name: "Local" });
	const demo = { provider: "demo", modelId: "demo-1" };
	const { id: workerId } = await client.call("projects.addAgent", { projectId, agent: { name: "Worker", access: "full", model: demo } });
	const { id: reviewerId } = await client.call("projects.addAgent", { projectId, agent: { name: "Reviewer", access: "ask", model: demo } });
	const { id: localWorkerId } = await client.call("projects.addAgent", { projectId: local, agent: { name: "Helper", access: "full", model: demo } });
	const { id: worker } = await client.call("conversation.create", { agentId: workerId });
	const { id: reviewer } = await client.call("conversation.create", { agentId: reviewerId });
	const { id: localWorker } = await client.call("conversation.create", { agentId: localWorkerId });
	for (const id of [parent, worker, reviewer, localParent, localWorker]) await client.call("conversation.open", { id });

	await assert.rejects(client.call("github.attach", { projectId: local }), /This project has no folder/);
	await assert.rejects(client.call("github.attach", { projectId, repository: "example/missing" }), /gh cannot reach example\/missing: GraphQL: Could not resolve to a Repository/);
	await assert.rejects(client.call("github.attach", { projectId, repository: "not a name" }), /owner\/name/);
	const { id: leftOver } = await client.call("work.create", { projectId, title: "Left in the list kept by pi²" });
	await assert.rejects(client.call("github.attach", { projectId }), /Close or move this project's open work first: #1 “Left in the list kept by pi²”/);
	await client.call("work.act", { projectId, id: leftOver, action: "close", as: "dropped" });

	// For an agent, attaching is a reach request (7.1), which the person allows.
	const asked = await client.use(parent, "project_settings", { action: "change", changes: { repository: "example/widgets" }, why: "The work is tracked there." });
	assert.equal(asked.isError, false, asked.text);
	assert.match(asked.text, /put to the person as n\d+/);
	const need = await client.until("the reach request", () => client.events.needs?.items?.find((item: any) => item.kind === "reach" && item.projectId === projectId));
	assert.match(need.change.summary, /repository example\/widgets \(now none\)/);
	const beforeAttach = calls().length;
	await client.call("needs.answer", { id: need.id, answer: { kind: "reach", allow: true } });
	await client.until("the repository attached", () => client.events.projects.projects.find((row: any) => row.id === projectId)?.repository?.name === "widgets");
	const listed = await client.until("the first listing", () => client.github(projectId)?.state === "ok" && client.github(projectId));
	assert.deepEqual([listed.repository, listed.issues, listed.pulls, listed.unknown, listed.error], [{ owner: "example", name: "widgets" }, [], [], [], null]);
	assert.equal(typeof listed.readAt, "number");
	// The list queries run in parallel; their order of exit is not part of the sequence.
	assert.deepEqual(calls().slice(beforeAttach).map(({ args }) => args).sort(), listArgs(listed.readAt, "example/widgets").sort());
	assert.equal(readFileSync(listingFile, "utf8"), `{"${projectId}":{"example/widgets":{"readAt":${listed.readAt},"fullAt":${listed.readAt},"issues":[],"pulls":[]}}}`);
	step("flat attach and listing: exact argv and github.json bytes");
	await client.call("projects.watch", { projectId, tabs: ["work"] });
	await assert.rejects(client.call("projects.watch", { projectId, tabs: ["board"] }), /tabs must be/);
	await client.call("projects.watch", { projectId: null, tabs: [] });
	step("attaching: refused without a folder, for a repository gh cannot see and over open work; an agent's request allowed by the person");

	// ---- An agent files an issue, two take it at once, and the holder opens a pull request
	// A worker's tier is left for the orchestrator (#604), and the tool says so in a line after the item.
	const filedAnswer = await client.work(worker, "file", { title: "Make widgets blue", text: "They are grey.", tier: 2 });
	// A line saying what was filed, with its new page (#636).
	assert.equal(said(filedAnswer), "Filed #1 “Make widgets blue”, no tier.\nIts page: https://github.com/example/widgets/issues/1\nFiled without a tier: only the orchestrator sets tiers.");
	const filed = await client.until("the filed issue listed", () => client.github(projectId)?.issues?.find((one: any) => one.id === 1));
	assert.deepEqual([filed.state, filed.tier, filed.filedBy, filed.text], ["open", null, { kind: "agent", agentId: workerId, conversationId: worker }, "They are grey."]);
	const issue = widgets().issues[0];
	assert.match(issue.body, /^\*From Worker, an agent of the pi² project “Widgets”\.\*\n\nThey are grey\.\n\n<!-- pi2:[0-9a-f]{16} -->$/);
	// An agent's issue carries the `agent` label, as scripts/issue's do (#604).
	assert.deepEqual(issue.labels.map((label: any) => label.name).sort(), ["agent", "backlog"]);
	assert.deepEqual(widgets().labels.map((label) => label.name).sort(), ["agent", "backlog", "blocked", "in progress", "tier 1", "tier 2", "tier 3", "tier 4", "waiting"]);
	assert.equal(said(await client.work(parent, "classify", { id: 1, tier: 2 })), "Classified #1 “Make widgets blue”: tier 2.", "the orchestrator classifies it");
	// Old labels alone do not imply a tier. Classifying replaces only tier labels, not old or unrelated labels.
	const issueLabels = (labels: string[]) => changeStandIn((whole) => {
		whole.repos["example/widgets"].issues[0].labels = labels.map((name) => ({ name }));
	});
	issueLabels(["agent", "backlog", "cloud model"]);
	assert.match(said(await client.work(reviewer, "show", { id: 1 })), /^#1 open · no tier ·/);
	issueLabels(["agent", "backlog", "cloud model", "tier 4", "tier 3"]);
	assert.match(said(await client.work(reviewer, "show", { id: 1 })), /^#1 open · tier 3 ·/, "show the harder tier when there are two");
	refusal(await client.work(worker, "classify", { id: 1, tier: 1 }), /Only the orchestrator can classify work/);
	assert.match(said(await client.work(parent, "classify", { id: 1, tier: 2 })), /: tier 2\.$/);
	assert.deepEqual(widgets().issues[0].labels.map((label: any) => label.name).sort(), ["agent", "backlog", "cloud model", "tier 2"]);
	const cleared = await client.call("work.act", { projectId, id: 1, action: "classify", tier: null });
	assert.equal(cleared.item.tier, null);
	assert.deepEqual(widgets().issues[0].labels.map((label: any) => label.name).sort(), ["agent", "backlog", "cloud model"]);
	issueLabels(["agent", "backlog", "tier 2"]);
	await client.work(reviewer, "show", { id: 1 });
	// An edit keeps the marker of the filing the listing shows, not the first in the text (#1624): filed quoting a marker
	// ahead of its own, the issue is still the Worker's after its title, then its text, are edited, and edited back.
	{
		const original = widgets().issues[0].body as string;
		const own = /<!-- pi2:([0-9a-f]{16}) -->$/.exec(original)![1]!;
		const quoted = "<!-- pi2:0123456789abcdef -->";
		const quoting = original.replace("They are grey.", `They are grey, as ${quoted} says.`);
		changeStandIn((whole) => {
			whole.repos["example/widgets"].issues[0].body = quoting;
		});
		const filer = { kind: "agent", agentId: workerId, conversationId: worker };
		const titled = await client.call("work.act", { projectId, id: 1, action: "edit", title: "Make widgets blue, quoted" });
		assert.deepEqual([titled.item.filedBy, titled.item.title, widgets().issues[0].body], [filer, "Make widgets blue, quoted", quoting], "a title alone: the text as it was");
		const texted = await client.call("work.act", { projectId, id: 1, action: "edit", text: `Still grey, as ${quoted} says.` });
		assert.deepEqual([texted.item.filedBy, widgets().issues[0].body], [filer, `*From Worker, an agent of the pi² project “Widgets”.*\n\nStill grey, as ${quoted} says.\n\n<!-- pi2:${own} -->`]);
		assert.equal(said(await client.work(parent, "edit", { id: 1, title: "Make widgets blue", text: "They are grey." })).startsWith("Edited #1"), true);
		assert.deepEqual([widgets().issues[0].body, widgets().issues[0].title], [original, "Make widgets blue"], "edited back by the orchestrator, as filed");
		const issueEdits = () => calls().filter(({ args }) => args[0] === "issue" && args[1] === "edit").length;
		const edits = issueEdits();
		assert.equal((await client.call("work.act", { projectId, id: 1, action: "edit", title: "Make widgets blue" })).item.filedBy.agentId, workerId);
		assert.equal(issueEdits(), edits, "the same title alone: nothing written");

		// A title alone leaves the text whole: the filing's own marker ahead of a quote put after it is not put in twice
		// and the quote is not dropped, where the text rebuilt from what a person reads of it did both.
		const later = `${original}\n\n> later, quoting ${quoted}`;
		changeStandIn((whole) => {
			whole.repos["example/widgets"].issues[0].body = later;
		});
		const laterTitled = await client.call("work.act", { projectId, id: 1, action: "edit", title: "Make widgets blue, quoted later" });
		assert.deepEqual([laterTitled.item.filedBy, widgets().issues[0].body, issueEdits()], [filer, later, edits + 1], "a title alone after a quote put after its own: the text whole");

		// Two records that disagree about who filed #1 name no one, and a title alone leaves them so (#1624): rebuilt, the
		// marker left in what a person reads gave the Worker sole credit. The Reviewer's record is made here as no tool can.
		const other = "0fedcba987654321";
		await offline(async (harness) => {
			await harness.commit(async (tx) => {
				const entry = ((await tx.doc(Github)) as unknown as GithubDoc).projects[projectId]!;
				entry.intents[other] = { id: other, action: "issue.create", args: { by: { kind: "agent", agentId: reviewerId, conversationId: reviewer }, title: "Make widgets blue", body: "" }, at: 1, state: "done", result: { number: 1, url: widgets().issues[0].url } };
			}, context);
		});
		for (const id of [parent, worker, reviewer, localParent, localWorker]) await client.call("conversation.open", { id });
		const disputed = `${original}\n<!-- pi2:${other} -->`;
		changeStandIn((whole) => {
			whole.repos["example/widgets"].issues[0].body = disputed;
		});
		const disputedTitled = await client.call("work.act", { projectId, id: 1, action: "edit", title: "Make widgets blue, disputed" });
		assert.deepEqual([disputedTitled.item.filedBy, widgets().issues[0].body, issueEdits()], [{ kind: "person" }, disputed, edits + 2], "a title alone: both markers once, where they were, and no one's still");
		const disputedTexted = await client.call("work.act", { projectId, id: 1, action: "edit", text: "They are grey." });
		assert.deepEqual([disputedTexted.item.filedBy, widgets().issues[0].body], [{ kind: "person" }, original.replace(/\n\n<!-- pi2:[0-9a-f]{16} -->$/, "")], "a text: neither put back, no one's still");
		changeStandIn((whole) => {
			Object.assign(whole.repos["example/widgets"].issues[0], { body: original, title: "Make widgets blue" });
		});
		assert.deepEqual((await client.call("work.act", { projectId, id: 1, action: "edit", title: "Make widgets blue" })).item.filedBy, filer, "put back as filed on GitHub, the Worker's again");
		step("an edit keeps the filing's own marker after a quoted one, its title alone and its text, and the issue stays its filer's; a title alone keeps the text whole, two filers that disagree no one's (#1624)");

		// A blank text, twice, then a text (#1377): the line and the filing's marker around it as compose puts them, so the
		// second blank is the same text and writes nothing, and the issue stays the Worker's. A marker no filing of #1 proves
		// stays at the end, the same way, and no one's.
		const line = "*From Worker, an agent of the pi² project “Widgets”.*";
		const blankAt = issueEdits();
		const blanks: unknown[] = [];
		for (const text of ["", "", "They are grey."]) {
			const { item } = await client.call("work.act", { projectId, id: 1, action: "edit", text });
			blanks.push([item.filedBy, item.text, widgets().issues[0].body, issueEdits() - blankAt]);
		}
		assert.deepEqual(blanks, [[filer, "", `${line}\n\n<!-- pi2:${own} -->`, 1], [filer, "", `${line}\n\n<!-- pi2:${own} -->`, 1], [filer, "They are grey.", original, 2]], "blank, blank again (nothing written), then a text as filed");
		changeStandIn((whole) => {
			whole.repos["example/widgets"].issues[0].body = `${line}\n\nCopied.\n\n${quoted}`;
		});
		const copiedBlanks: unknown[] = [];
		for (const text of ["", ""]) {
			const { item } = await client.call("work.act", { projectId, id: 1, action: "edit", text });
			copiedBlanks.push([item.filedBy, item.text, widgets().issues[0].body, issueEdits() - blankAt]);
		}
		assert.deepEqual(copiedBlanks, [[{ kind: "person" }, "", `${line}\n\n${quoted}`, 3], [{ kind: "person" }, "", `${line}\n\n${quoted}`, 3]], "a copied marker: left at the end, blank again writes nothing, no one's");
		changeStandIn((whole) => {
			whole.repos["example/widgets"].issues[0].body = original;
		});
		assert.deepEqual((await client.call("work.act", { projectId, id: 1, action: "edit", title: "Make widgets blue" })).item.filedBy, filer, "put back as filed, the Worker's again");
		step("a flat blank text sits between the line and the filing's marker as compose puts them: blank again writes nothing, the next text is as filed, and a copied marker stays at the end, no one's (#1377)");
	}
	const { items, readAt } = await client.call("work.list", { projectId });
	assert.equal(items[0].tier, 2);
	assert.deepEqual(items.map((item: any) => item.id), [1]);
	assert.equal(typeof readAt, "number");
	const listing = await client.work(reviewer, "list");
	assert.match(listing.text, /\(GitHub's listing of example\/widgets, read /);
	assert.match(listing.text, /^1 item: 1 open\.$/m, "a line an item, a count, and no text (#595)");

	// Two take it at once, in the order that once failed on CI by luck (#928): the Worker's take is held between its claim
	// and its read-back until the Reviewer has claimed too, and the Reviewer's between its read-back and its letting go
	// until the Worker has answered. The Worker reads back both claims standing, and holds it: the earlier claim stands.
	const hold = (name: string) => client.until(`the stand-in held the ${name}`, () => existsSync(`${state}.blocked.${name}`) && heldRun(`${state}.blocked.${name}`));
	const letGo = (name: string) => writeFileSync(`${state}.release.${name}`, "");
	changeStandIn((whole) => void (whole.block = [{ name: "worker", match: "Taken by Worker", when: "after" }, { name: "reviewer", match: "Released: Reviewer", when: "before" }]));
	const workerTake = client.work(worker, "take", { id: 1 });
	await hold("worker");
	const reviewerTake = client.work(reviewer, "take", { id: 1 });
	// A check failing before it is awaited is what the run reports, not this wait ending with the connection.
	reviewerTake.catch(() => {});
	await hold("reviewer");
	letGo("worker");
	assert.equal(said(await workerTake), "Took #1 “Make widgets blue”: in progress, held by you.");
	// The listing says so too while the Reviewer's claim still stands, before it lets go.
	const whileBoth = await client.until("the issue listed in progress", () => client.github(projectId)?.issues?.find((one: any) => one.id === 1 && one.state === "in_progress"));
	assert.deepEqual(whileBoth.takenBy, { agentId: workerId, conversationId: worker }, "the earlier claim holds while the later one has not let go yet");
	assert.equal(widgets().issues[0].comments.filter((comment: any) => comment.body.includes("Released")).length, 0, "the Reviewer has not let go yet");
	letGo("reviewer");
	const refused = await reviewerTake;
	assert.equal(refused.isError, true, refused.text);
	assert.equal(refused.text, `#1 is taken by Worker, in sub-chat ${worker}`);
	changeStandIn((whole) => delete whole.block);
	for (const name of ["worker", "reviewer"]) for (const end of ["blocked", "release"]) rmSync(`${state}.${end}.${name}`);
	await client.until("the holder listed", () => client.github(projectId)?.issues?.find((one: any) => one.id === 1 && one.takenBy?.agentId === workerId && one.takenBy.conversationId === worker));
	// Both claimed and the later one let go: one claim stands.
	const comments = widgets().issues[0].comments.map((comment: any) => comment.body.split("\n\n")[1]);
	assert.deepEqual(comments.map((text: string) => text.split(",")[0].split(":")[0]), ["Taken by Worker", "Taken by Reviewer", "Released"], comments.join(" / "));
	assert.deepEqual(widgets().issues[0].labels.map((label: any) => label.name).sort(), ["agent", "in progress", "tier 2"]);
	// A take that won, but reads the issue back after it changed hands, is refused, naming the holder (#928): the Worker's
	// take is held after its labels while the orchestrator lets it go and the Reviewer takes it.
	said(await client.work(parent, "release", { id: 1 }));
	changeStandIn((whole) => void (whole.block = [{ name: "late", match: "--add-label", when: "after" }]));
	const lateTake = client.work(worker, "take", { id: 1 });
	lateTake.catch(() => {});
	await hold("late");
	changeStandIn((whole) => delete whole.block);
	said(await client.work(parent, "release", { id: 1 }));
	assert.equal(said(await client.work(reviewer, "take", { id: 1 })), "Took #1 “Make widgets blue”: in progress, held by you.");
	letGo("late");
	const late = await lateTake;
	assert.equal(late.isError, true, late.text);
	assert.equal(late.text, `#1 is taken by Reviewer, in sub-chat ${reviewer}`);
	for (const end of ["blocked", "release"]) rmSync(`${state}.${end}.late`);
	said(await client.work(reviewer, "release", { id: 1 }));
	// A take on its way whose comment was copied exactly before it recorded its address (#1624): no read names it the
	// holder, yet a take meanwhile gives way to it rather than both holding, and it holds once its address is recorded.
	changeStandIn((whole) => void (whole.block = [{ name: "copied", match: "Taken by Reviewer", when: "after" }]));
	const copiedTake = client.work(reviewer, "take", { id: 1 });
	copiedTake.catch(() => {});
	await hold("copied");
	changeStandIn((whole) => {
		delete whole.block;
		const one = whole.repos["example/widgets"].issues[0];
		one.comments.push({ ...one.comments.at(-1), id: "IC_copied", author: { login: "someone" }, url: `${one.url}#issuecomment-copied` });
	});
	const copies = widgets().issues[0].comments.filter((comment: any) => comment.body.includes("Taken by Reviewer, in conversation"));
	assert.equal(new Set(copies.slice(-2).map((comment: any) => comment.body)).size, 1, "two exact copies");
	const gaveWay = await client.work(worker, "take", { id: 1 });
	const gaveWayLast = widgets().issues[0].comments.at(-1).body.split("\n\n")[1];
	// Let go before checking, so that a failure here ends the run rather than leaving the Reviewer's command held.
	letGo("copied");
	assert.equal(gaveWay.isError, true, gaveWay.text);
	assert.equal(gaveWay.text, `#1 is taken by Reviewer, in sub-chat ${reviewer}`);
	assert.equal(gaveWayLast, "Released: Worker did not take it after all.");
	assert.equal(said(await copiedTake), "Took #1 “Make widgets blue”: in progress, held by you.");
	for (const end of ["blocked", "release"]) rmSync(`${state}.${end}.copied`);
	changeStandIn((whole) => {
		const one = whole.repos["example/widgets"].issues[0];
		one.comments = one.comments.filter((comment: any) => comment.id !== "IC_copied");
	});
	await client.until("the copied take's holder listed", () => client.github(projectId)?.issues?.find((one: any) => one.id === 1 && one.state === "in_progress" && one.takenBy?.agentId === reviewerId && one.takenBy.conversationId === reviewer));
	said(await client.work(reviewer, "release", { id: 1 }));
	assert.equal(said(await client.work(worker, "take", { id: 1 })), "Took #1 “Make widgets blue”: in progress, held by you.");
	// Taking what it holds already is no error (#604).
	const commentsBefore = widgets().issues[0].comments.length;
	const again = await client.work(worker, "take", { id: 1 });
	assert.equal(again.isError, false, again.text);
	assert.match(again.text, /^#1 is yours already: carry on\.\n#1 in progress · tier 2 · Worker, sub-chat \d+ · changed .+ · Make widgets blue$/);
	assert.equal(widgets().issues[0].comments.length, commentsBefore, "nothing posted");
	// `show` answers in plain lines: its line, its text, and its notes (#595).
	const shown = (await client.work(reviewer, "show", { id: 1 })).text;
	assert.match(shown, /^#1 in progress · tier 2 · (Worker|Reviewer), sub-chat \d+ · changed .+ · Make widgets blue$/m);
	assert.match(shown, /\n\nThey are grey\./);
	assert.ok(!shown.includes("Notes ("), "no notes yet");
	step("an agent files an issue (labels made as scripts/issue makes them), two take it at once and the earlier holds it, said so before the later lets go; a take read back after it changed hands is refused; a take gives way to one on its way whose comment was copied (#1624)");

	const opened = await client.work(worker, "pull_request", { id: 1, title: "Blue widgets" });
	assert.equal(opened.isError, false, opened.text);
	assert.match(opened.text, /^Opened pull request #2 from feature into main: https:\/\/github\.com\/example\/widgets\/pull\/2$/);
	assert.equal(typeof opened.details?.change, "number", "a change with no Undo");
	const pr = widgets().pulls[0];
	assert.deepEqual([pr.headRefName, pr.isCrossRepository, pr.baseRefName], ["feature", false, "main"]);
	assert.match(pr.body, /Fixes #1\n\n<!-- pi2:/);
	gitIn("config", "branch.feature.remote", "fork");
	const fromFork = await client.work(worker, "pull_request", { title: "From the fork", base: "main" });
	assert.match(fromFork.text, /^Opened pull request #3 from someone:feature into main/);
	assert.deepEqual([widgets().pulls[1].headRepositoryOwner.login, widgets().pulls[1].isCrossRepository], ["someone", true]);
	gitIn("config", "branch.feature.remote", "origin");
	gitIn("checkout", "-q", "-b", "loose");
	refusal(await client.work(worker, "pull_request", { title: "Not pushed" }), /^Push the branch first: it has no upstream\.$/);
	gitIn("checkout", "-q", "feature");
	const pulls = await client.until("the pull requests listed", () => client.github(projectId)?.pulls?.length === 2 && client.github(projectId).pulls);
	const two = pulls.find((one: any) => one.number === 2);
	assert.deepEqual([two.head, two.base, two.state, two.work, two.openedBy, two.checks, two.mergeable], ["feature", "main", "open", 1, { conversationId: worker }, "none", "yes"]);
	assert.equal(pulls.find((one: any) => one.number === 3).head, "someone:feature");
	step("the holder opens a pull request that fixes it, one from a fork's branch, and none from a branch with no upstream");

	// ---- The failing checks of the roll-up are named and counted (#573)
	changeStandIn((whole) => {
		// One of each shape GitHub answers, a check run and a commit status, beside one that passed.
		whole.repos["example/widgets"].pulls[0].statusCheckRollup = [
			{ name: "build", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci.example.invalid/build" },
			{ name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci.example.invalid/test" },
			{ context: "lint", state: "FAILURE", targetUrl: "https://ci.example.invalid/lint" },
		];
	});
	// The listing is read at most once a minute, so the orchestrator's classify of #1 as what it already is changes
	// nothing there and makes the read that brings the roll-up in.
	said(await client.work(parent, "classify", { id: 1, tier: 2 }));
	const named = await client.until("the failing checks named", () => {
		const failing = client.github(projectId)?.pulls?.find((one: any) => one.number === 2)?.failingChecks;
		return Array.isArray(failing) && failing.length === 2 ? failing : undefined;
	});
	assert.deepEqual(named, [
		{ name: "test", url: "https://ci.example.invalid/test" },
		{ name: "lint", url: "https://ci.example.invalid/lint" },
	]);
	assert.deepEqual((client.github(projectId)?.pulls ?? []).map((one: any) => [one.number, one.checks, one.failingChecks]), [[3, "none", []], [2, "failing", named]]);
	assert.match((await client.work(reviewer, "list")).text, /^#2 pull request open · checks failing · no review · Blue widgets$/m, "a pull request's checks, in a word (#595)");
	changeStandIn((whole) => void (whole.repos["example/widgets"].pulls[0].statusCheckRollup = []));
	said(await client.work(parent, "classify", { id: 1, tier: 2 }));
	const calmed = await client.until("none failing", () => {
		const pull = client.github(projectId)?.pulls?.find((one: any) => one.number === 2);
		return pull?.checks === "none" && pull.failingChecks?.length === 0 ? pull : undefined;
	});
	assert.deepEqual([calmed.checks, calmed.failingChecks], ["none", []]);
	step("the checks that failed are named and counted, and none failing is an empty list");

	// ---- A second agent's finding, Send back, and merging under the switch
	const found = await client.work(reviewer, "review", { id: 2, verdict: "changes", text: "Use a darker blue." });
	assert.equal(found.isError, false, found.text);
	const finding = await client.until("the finding", () => client.github(projectId)?.pulls?.find((one: any) => one.number === 2)?.findings?.[0]);
	assert.deepEqual([finding.agentName, finding.verdict, finding.text], ["Reviewer", "changes", "Use a darker blue."]);
	assert.match(widgets().pulls[0].comments[0].body, /^\*From Reviewer, an agent of the pi² project “Widgets”\.\*\n\n\*\*Changes requested\.\*\* Use a darker blue\./);
	assert.match((await client.work(reviewer, "list")).text, /^#2 pull request open · no checks · changes requested · Blue widgets$/m, "and its review, in a word");
	refusal(await client.work(worker, "send_back", { id: 2, text: "Not mine to send" }), /Only the orchestrator can send a pull request back/);
	refusal(await client.work(worker, "merge", { id: 2 }), /Only the orchestrator can merge a pull request/);

	const sent = await client.work(parent, "send_back", { id: 2, text: "Darker, please." });
	assert.match(sent.text, new RegExp(`Conversation ${worker}, which opened it, was given it`));
	const line = await client.until("the input sent back", () => client.conversations.get(worker)?.items.find((item: any) => item.kind === "marker" && item.text.includes("sent back")));
	assert.equal(line.text, "Orchestrator sent back pull request #2: Darker, please.");
	await client.until("the worker answered it", () => !client.conversations.get(worker)?.state.busy && client.conversations.get(worker)?.items.at(-1)?.kind === "assistant");
	assert.ok(!client.conversations.get(worker)!.items.some((item: any) => item.kind === "user" && /Darker/.test(item.text)), "not a message the person typed");

	const decide = async (decision: string) => {
		const approval = await client.until("the merge switch asks", () => client.events.inbox?.items?.find((item: any) => item.projectSwitch === "merge"));
		await client.call("inbox.decide", { id: approval.id, decision });
	};
	const pending = client.work(parent, "merge", { id: 2 });
	await decide("deny");
	refusal(await pending, /The person declined this action/);
	assert.equal(widgets().pulls[0].state, "OPEN", "refused when the switch says ask");
	await client.call("projects.set", { id: projectId, settings: { withoutAsking: { merge: true } } });
	mkdirSync(mergeGate);
	const drifted = client.work(parent, "merge", { id: 2 });
	try {
		await until("the second pull request read, after the switch check", () => existsSync(join(mergeGate, "second")));
		await client.call("projects.set", { id: projectId, settings: { withoutAsking: { merge: false } } });
	} finally {
		writeFileSync(join(mergeGate, "go"), "");
	}
	refusal(await drifted, /The project's permission changed/);
	assert.equal(widgets().pulls[0].state, "OPEN", "merge refused before any GitHub effect");
	assert.ok(!calls().some(({ args }) => args[0] === "pr" && args[1] === "merge"));
	step("a merge switch turned off after preflight refuses in the intent commit, before anything goes to GitHub");
	await client.call("projects.set", { id: projectId, settings: { withoutAsking: { merge: true } } });
	const merged = await client.work(parent, "merge", { id: 2 });
	assert.equal(merged.text, "Merged pull request #2 “Blue widgets”.");
	assert.equal(widgets().pulls[0].state, "MERGED");
	const closed = await client.until("the issue it fixed closed", () => client.github(projectId)?.issues?.find((one: any) => one.id === 1 && one.state === "done"));
	assert.equal(closed.takenBy, null);
	// The holder still posts its summary on the issue the merge closed, and the status label comes off (#604).
	assert.deepEqual(closed.heldAtClose, { agentId: workerId, conversationId: worker });
	refusal(await client.work(reviewer, "finish", { id: 1, text: "Not mine" }), /^Only the holder can finish #1\./);
	assert.equal(said(await client.work(worker, "finish", { id: 1, text: "Blue now; tested by hand." })), "Finished #1 “Make widgets blue”: done, with your summary.");
	const summed = await client.until("the summary listed", () => client.github(projectId)?.issues?.find((one: any) => one.id === 1 && one.result === "Blue now; tested by hand."));
	assert.deepEqual([summed.state, summed.heldAtClose], ["done", undefined]);
	const one = widgets().issues[0];
	assert.deepEqual([one.state, one.stateReason], ["CLOSED", "COMPLETED"]);
	assert.deepEqual(one.labels.map((label: any) => label.name).sort(), ["agent", "tier 2"]);
	assert.match(one.comments.at(-1).body, /^\*From Worker, an agent of the pi² project “Widgets”\.\*\n\n\*\*Done\.\*\* Blue now; tested by hand\./);
	assert.equal(calls().filter(({ args }) => args[0] === "issue" && args[1] === "close" && args[2] === "1").length, 0, "not closed again");
	refusal(await client.work(worker, "finish", { id: 1, text: "Twice" }), /^#1 is done\. Reopen it first\.$/);
	changeStandIn((whole) => void (whole.repos["example/widgets"].pulls[1].mergeable = "CONFLICTING"));
	await assert.rejects(client.call("github.merge", { projectId, number: 3 }), /Pull request #3 cannot be merged: it conflicts with main/);
	await client.call("github.sendBack", { projectId, number: 3, reason: "Rebase it first." });
	assert.match(widgets().pulls[1].comments.at(-1).body, /^\*\*Sent back\.\*\* Rebase it first\./);
	assert.match((await client.call("github.diff", { projectId, number: 3 })).diff, /^diff --git/);
	step("a reviewing agent's finding is attached; Send back reaches the conversation that opened it; merging asks while the switch is off, is refused, then merges");

	// ---- A long diff comes back whole through github.diff, and one over the engine's 2 MB comes back cut (#977)
	const hunk = (i: number) => `diff --git a/file${i}.txt b/file${i}.txt\n--- a/file${i}.txt\n+++ b/file${i}.txt\n@@ -1 +1 @@\n-old line ${i}\n+new line ${i}\n`;
	const longDiff = Array.from({ length: 3_000 }, (_, i) => hunk(i)).join("") + "last line of the long diff\n";
	assert.ok(Buffer.byteLength(longDiff) > 300_000 && Buffer.byteLength(longDiff) < 400_000);
	changeStandIn((whole) => void (whole.repos["example/widgets"].diff = longDiff));
	const long = (await client.call("github.diff", { projectId, number: 3 })).diff;
	assert.equal(long.length, longDiff.length, "the diff came back whole");
	assert.ok(long.endsWith("last line of the long diff\n"), "to its last line");
	const bigDiff = Array.from({ length: 36_000 }, (_, i) => hunk(i)).join("");
	assert.ok(Buffer.byteLength(bigDiff) > 2 * 1024 * 1024);
	changeStandIn((whole) => void (whole.repos["example/widgets"].diff = bigDiff));
	const cut = (await client.call("github.diff", { projectId, number: 3 })).diff;
	assert.ok(cut.startsWith(bigDiff.slice(0, 2 * 1024 * 1024)), "cut at the engine's limit");
	assert.match(cut, /\n\[pi² cut the diff here: it is longer than 2 MB\. gh pr diff 3 --repo example\/widgets shows all of it\.\]$/);
	changeStandIn((whole) => delete whole.repos["example/widgets"].diff);
	step("a diff of a few hundred KB comes back whole through github.diff, and one over 2 MB comes back cut with the engine's line");

	// ---- Every command names the repository
	for (const { args } of calls()) {
		if (args[0] === "repo" && args[1] === "view") assert.match(args[2]!, /^example\/(widgets|missing)$/, args.join(" "));
		else assert.equal(args[args.indexOf("--repo") + 1], "example/widgets", args.join(" "));
	}
	step("every gh command names the repository with --repo (gh repo view, as its argument)");

	// ---- What the orchestrator did itself is not news to it, for both kinds of list
	said(await client.work(worker, "file", { title: "Second" }));
	said(await client.work(worker, "take", { id: 4 }));
	said(await client.work(parent, "note", { id: 4, text: "The orchestrator's note" }));
	said(await client.work(worker, "note", { id: 4, text: "The worker's note" }));
	const { id: localItem } = await client.call("work.create", { projectId: local, title: "Local work" });
	said(await client.work(localParent, "note", { id: localItem, text: "The orchestrator's note" }));
	said(await client.work(localWorker, "note", { id: localItem, text: "The helper's note" }));
	await offline(async (harness) => {
		const news = (await harness.snapshot(Projects, context))!.news;
		const notes = (id: string) => (news[id] ?? []).filter((item) => item.kind === "work" && item.text.endsWith("(note)."));
		assert.equal(notes(projectId).length, 1, "on GitHub, only the worker's note");
		assert.equal(notes(local).length, 1, "kept by pi², only the helper's note");
	});
	for (const id of [parent, worker, reviewer]) await client.call("conversation.open", { id });
	step("an action by the orchestrator adds no news for the orchestrator, on GitHub and in the list kept by pi²");

	// ---- The admission check comes before a GitHub assignment claims an item
	said(await client.work(worker, "file", { title: "Held back" }));
	await client.until("spending counted", () => client.events.usage?.projects?.find((row: any) => row.id === projectId && row.today.cost > 0));
	await client.call("projects.set", { id: projectId, settings: { limits: { planShare: null, dailySpend: 0.01 } } });
	refusal(await client.work(parent, "assign", { id: 5, agent: "Worker" }), /^Not started: the project has spent \$/);
	assert.deepEqual(widgets().issues.find((one) => one.number === 5).comments, [], "nothing claimed");
	// Nor a worktree made and removed again: admission comes first (#604). The first one made makes the folder.
	assert.ok(!existsSync(join(home, "worktrees")), "no worktree made for a start held back");
	// Once nothing is spending: a card whose reading spending has passed since stays, with the new reading (#464).
	const card = await client.until("the limit card", () => client.events.needs?.items?.find((item: any) => item.kind === "limit" && item.projectId === projectId));
	await client.until("nothing spending", () => [parent, worker, reviewer].every((id) => !client.conversations.get(id)?.state.busy) || undefined);
	const cardNow = () => client.events.needs?.items?.find((item: any) => item.id === card.id);
	for (let tries = 0; ; tries++) {
		assert.ok(tries < 5, "the card is taken once nothing spends");
		const reading = cardNow().limit.id;
		await client.call("needs.answer", { id: card.id, answer: { kind: "limit", start: true } });
		if ((await client.until("the card taken, or kept with a new reading", () => (cardNow() === undefined ? "taken" : cardNow().limit.id !== reading ? "again" : undefined))) === "taken") break;
	}
	const assigned = await client.until("claimed and started", () => client.github(projectId)?.issues?.find((one: any) => one.id === 5 && one.state === "in_progress" && one.takenBy?.conversationId !== parent));
	assert.equal(assigned.takenBy.agentId, workerId);
	assert.equal(client.events.library.conversations.find((row: any) => row.id === assigned.takenBy.conversationId)?.parent, parent);
	assert.match(widgets().issues.find((one) => one.number === 5).comments[0].body, /Taken by Worker, assigned by the person\./);
	await client.until("the start allowed has its worktree", () => existsSync(join(home, "worktrees")) || undefined);
	await client.call("projects.set", { id: projectId, settings: { limits: { dailySpend: null } } });
	step("an assignment past a limit is refused before it claims anything; Start Anyway claims it on GitHub and starts the sub-chat");

	// ---- The state block of a fresh conversation reads GitHub's work
	const { conversation: fresh } = await client.call("projects.startFresh", { id: projectId });
	await client.call("conversation.open", { id: fresh });
	await client.call("submit", { id: fresh, text: "Where do we stand?" });
	const block = await client.until("the state block", () => client.conversations.get(fresh)?.items.find((item: any) => item.kind === "marker" && item.text === "pi² told the orchestrator how the project stands"));
	assert.match(block.details.wake.text, /Work: 0 open, 2 in progress, 0 waiting, 0 blocked\. In progress: #4 Worker; #5 Worker\./);
	await client.until("the fresh conversation is idle", () => !client.conversations.get(fresh)?.state.busy);
	step("the state block of a fresh conversation counts the repository's work (wireWorkState)");

	// ---- A read asks its questions together, and only for what changed since the last (#599)
	const logged = calls().length;
	const readBefore = client.github(projectId).readAt;
	// Each command takes a third of a second, as the real gh takes more; #5 is renamed where no question for changes sees it.
	changeStandIn((whole) => {
		whole.delay = "300-300";
		const five = whole.repos["example/widgets"].issues.find((one: any) => one.number === 5);
		Object.assign(five, { title: "Renamed quietly", updatedAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString() });
	});
	client.readingSeen.clear();
	await client.call("work.act", { projectId, id: 4, action: "note", text: "Read behind" });
	// The read that saw the note: a read already under way when it was posted may land first (#903).
	const landed = await client.until("the read landed", () => {
		const now = client.github(projectId);
		return now?.reading === false && now.readAt !== readBefore && now.issues.find((one: any) => one.id === 4)?.notes.at(-1)?.text === "Read behind" && now;
	});
	const read = calls().slice(logged).filter((one) => ["issue list", "pr list"].includes(one.args.slice(0, 2).join(" ")));
	// Its four questions: asked once it began, and before any read after it, which begins only once it has landed.
	const lastRead = read.filter((one: any) => one.at >= landed.readAt).sort((x: any, y: any) => x.at - y.at).slice(0, 4);
	const flag = (one: { args: string[] }, name: string) => (one.args.includes(`--${name}`) ? one.args[one.args.indexOf(`--${name}`) + 1] : undefined);
	assert.deepEqual(lastRead.map((one) => `${one.args[0]} ${flag(one, "state")} ${flag(one, "json") === "number" ? "numbers" : (flag(one, "search") ?? "").replace(/[\dT:+-]+$/, "")}`).sort(), [
		"issue all updated:>=",
		"issue open numbers",
		"pr closed updated:>=",
		"pr open ",
	]);
	// Since ten minutes before the read before it began, as that read was recorded to begin, to the second GitHub's
	// search takes: never a window on the test's clock, which a loaded Mac can overrun (#903).
	const changesSince = Date.parse(flag(lastRead.find((one) => flag(one, "state") === "all")!, "search")!.replace("updated:>=", ""));
	const readAts = client.readAts.get(projectId)!;
	const lastBegan = readAts[readAts.indexOf(landed.readAt) - 1]!;
	assert.ok(lastBegan >= readBefore, "the read before it is the last one before the note, or one after");
	assert.equal(changesSince, Math.floor((lastBegan - 10 * 60_000) / 1000) * 1000, "changes since ten minutes before the last read began");
	const times = lastRead as unknown as { at: number; ended: number }[];
	assert.ok(Math.max(...times.map((one) => one.at)) < Math.min(...times.map((one) => one.ended)), "the four questions of one read ran at the same time");
	assert.equal(landed.issues.find((one: any) => one.id === 5).title, "Held back", "an issue GitHub does not count as changed is not read again");
	assert.equal(landed.issues.find((one: any) => one.id === 4).notes.at(-1).text, "Read behind");
	assert.ok(client.readingSeen.has(projectId), "the event said a read was under way");
	changeStandIn((whole) => {
		delete whole.delay;
		whole.repos["example/widgets"].issues.find((one: any) => one.number === 5).updatedAt = new Date().toISOString();
	});
	await client.call("work.act", { projectId, id: 4, action: "note", text: "And again" });
	await client.until("the rename read", () => client.github(projectId)?.issues?.find((one: any) => one.id === 5 && one.title === "Renamed quietly"));
	step("a read asks its four questions at once, says it is reading meanwhile, and reads again only what GitHub says changed");

	// ---- GitHub unreachable, and its rate limit
	const before = client.github(projectId).issues;
	changeStandIn((whole) => void (whole.fail = { kind: "unreachable" }));
	refusal(await client.work(worker, "note", { id: 4, text: "While offline" }), /^GitHub cannot be reached: error connecting to api\.github\.com/);
	const down = await client.until("unreachable", () => client.github(projectId)?.state === "unreachable" && client.github(projectId));
	assert.match(down.error, /error connecting to api\.github\.com/);
	assert.deepEqual([down.issues, down.unknown], [before, []]);
	const cached = await client.work(worker, "list");
	assert.deepEqual([...cached.text.matchAll(/^#(\d+) (?!pull request)/gm)].map((match) => Number(match[1])), [5, 4]);
	assert.match(cached.text, /It is not newer: GitHub cannot be reached/);
	changeStandIn((whole) => void (whole.fail = { kind: "rate_limited" }));
	assert.match((await client.work(worker, "show", { id: 4 })).text, /^#4 /, "the cached item, while GitHub refuses");
	assert.match((await client.until("rate limited", () => client.github(projectId)?.state === "rate_limited" && client.github(projectId))).error, /rate limit/);
	changeStandIn((whole) => delete whole.fail);
	said(await client.work(worker, "note", { id: 4, text: "Back again" }));
	await client.until("read again", () => client.github(projectId)?.state === "ok");
	step("with GitHub unreachable or its rate limit reached, the listing stays as it was, saying why, and a write fails without being unknown");

	// ---- The engine killed between an intent and its write, and between the write and its record
	const restartAtWrite = async (meanwhile?: () => void | Promise<void>) => {
		client.close();
		await stop(engine, "SIGKILL");
		// The gh it was running ends where it is held, as a kill would have ended it (#1701).
		await endHeld(`${state}.blocked`);
		rmSync(`${state}.blocked`);
		changeStandIn((whole) => delete whole.block);
		await meanwhile?.();
		engine = start();
		client = await Client.connect(engine, home);
	};
	const crash = async (title: string, when: "before" | "after", chat = worker, text = `/tool work ${JSON.stringify({ action: "file", title })}`, meanwhile?: () => void) => {
		changeStandIn((whole) => void (whole.block = { match: title, when }));
		await client.call("submit", { id: chat, text });
		await client.until(`the stand-in held ${when} its write`, () => existsSync(`${state}.blocked`) || undefined);
		await restartAtWrite(meanwhile);
		await client.call("conversation.open", { id: chat });
		return client.until(`the call run again for “${title}”`, () => !client.conversations.get(chat)?.state.busy && client.results(chat, "work").find((item: any) => item.text.includes(title)));
	};
	const lost = await crash("Lost before the write", "before");
	refusal(lost, /^pi² could not tell whether GitHub took this \(filing “Lost before the write”\)\. Look at the repository before trying again\.$/);
	const unknown = await client.until("the unknown write", () => client.github(projectId)?.unknown?.[0]);
	assert.equal(unknown.summary, "filing “Lost before the write”");
	assert.equal(widgets().issues.filter((one) => one.title === "Lost before the write").length, 0);
	// A script or a test copy asks for what only the event carried before (#573).
	assert.deepEqual((await client.call("github.unknown", { projectId })).unknown, [unknown]);
	await client.call("github.settle", { projectId, intent: unknown.intent, happened: false });
	await client.until("settled", () => client.github(projectId)?.unknown?.length === 0);
	assert.deepEqual((await client.call("github.unknown", { projectId })).unknown, []);
	said(await client.work(worker, "file", { title: "Lost before the write" }));
	assert.equal(widgets().issues.filter((one) => one.title === "Lost before the write").length, 1, "filed once, by hand, after it was settled");

	const kept = await crash("Made before the crash", "after");
	assert.match(said(kept), /^Filed #\d+ “Made before the crash”, no tier\.\nIts page: https:\/\/github\.com\/example\/widgets\/issues\/\d+$/);
	assert.equal(widgets().issues.filter((one) => one.title === "Made before the crash").length, 1, "found by its marker, not made again");
	assert.deepEqual(client.github(projectId)?.unknown ?? (await client.until("listing", () => client.github(projectId))).unknown, []);
	const durable = await client.until("pull requests after restarts", () => client.github(projectId)?.pulls?.find((one: any) => one.number === 2));
	assert.deepEqual(durable.openedBy, { conversationId: worker }, "openedBy kept durably");
	step("killed between an intent and its write: unknown, reported, settled by the person; between the write and its record: found, not made twice");

	// An issue made before the crash and copied or quoted before the restart (#1624): two exact issues cannot be told
	// apart, so the create is unknown and not made again; a later issue quoting it is not it, and the one it made is found.
	const sameAgain = (how: "copied" | "quoted", title: string) => () => changeStandIn((whole) => {
		const repo = whole.repos["example/widgets"];
		const made = repo.issues.find((one: any) => one.title === title);
		const number = repo.next;
		repo.next = number + 1;
		repo.issues.push({ ...made, number, comments: [], url: `https://github.com/example/widgets/issues/${number}`, body: how === "copied" ? made.body : `> ${made.body}\n\nSee above.` });
	});
	const copied = await crash("Copied before the restart", "after", worker, undefined, sameAgain("copied", "Copied before the restart"));
	refusal(copied, /^pi² could not tell whether GitHub took this \(filing “Copied before the restart”\)\. Look at the repository before trying again\.$/);
	const twins = widgets().issues.filter((one) => one.title === "Copied before the restart");
	assert.deepEqual([twins.length, twins[0].body], [2, twins[1].body], "two exact issues, and none made again");
	const doubt = await client.until("the copied create unknown", () => client.github(projectId)?.unknown?.find((one: any) => one.summary === "filing “Copied before the restart”"));
	await client.call("github.settle", { projectId, intent: doubt.intent, happened: false });
	await client.until("settled", () => client.github(projectId)?.unknown?.length === 0);
	const quoted = await crash("Quoted before the restart", "after", worker, undefined, sameAgain("quoted", "Quoted before the restart"));
	const [original, quote] = widgets().issues.filter((one) => one.title === "Quoted before the restart");
	assert.ok(quote.number > original.number && quote.body.includes(original.body), "a later issue quoting it whole, marker and all");
	assert.match(said(quoted), new RegExp(`^Filed #${original.number} “Quoted before the restart”`), "the one it made, not the later quote");
	const theirs = new Set([twins[1].number, quote.number]);
	changeStandIn((whole) => { whole.repos["example/widgets"].issues = whole.repos["example/widgets"].issues.filter((one: any) => !theirs.has(one.number)); });
	step("an issue made before a crash and copied before the restart is unknown and not made again; quoted, the one it made is found (#1624)");

	// A note's comment made before the crash is found again by its one exact text; quoted, changed or copied before the
	// restart, it is not taken for it: the write is unknown, and nothing is posted again (#1624).
	// One that quotes an earlier note's marker ahead of its own is found the same way, and read as the agent's.
	for (const how of ["exact", "quoting", "quoted", "changed", "twice"] as const) {
		const earlier = how === "quoting" ? /<!-- pi2:[0-9a-f]{16} -->/.exec(widgets().issues.find((one) => one.number === 4).comments.find((one: any) => one.body.includes("Noted before the crash: exact.")).body)![0] : undefined;
		const text = earlier === undefined ? `Noted before the crash: ${how}.` : `> ${earlier}\n\nNoted before the crash: ${how}.`;
		const before = client.results(worker, "work").length;
		changeStandIn((whole) => void (whole.block = { match: text, when: "after" }));
		await client.call("submit", { id: worker, text: `/tool work ${JSON.stringify({ action: "note", id: 4, text })}` });
		await client.until("the stand-in held after the comment", () => existsSync(`${state}.blocked`) || undefined);
		const mine = () => widgets().issues.find((one) => one.number === 4).comments.filter((one: any) => one.body.includes(text));
		assert.equal(mine().length, 1, "posted once before the crash");
		client.close();
		await stop(engine, "SIGKILL");
		await endHeld(`${state}.blocked`);
		rmSync(`${state}.blocked`);
		changeStandIn((whole) => {
			delete whole.block;
			const comments = whole.repos["example/widgets"].issues.find((one: any) => one.number === 4).comments;
			const posted = comments.find((one: any) => one.body.includes(text));
			if (how === "quoted") posted.body = `> ${posted.body.replaceAll("\n", "\n> ")}`;
			if (how === "changed") posted.body = posted.body.replace("Noted before", "Edited before");
			if (how === "twice") comments.push({ ...posted, id: `${posted.id}-copy`, url: `${posted.url}0` });
		});
		const count = mine().length;
		engine = start();
		client = await Client.connect(engine, home);
		await client.call("conversation.open", { id: worker });
		const answer = await client.until(`the note run again (${how})`, () => !client.conversations.get(worker)?.state.busy && client.results(worker, "work").length > before && client.results(worker, "work").at(-1));
		const found = how === "exact" || how === "quoting";
		if (found) said(answer);
		else refusal(answer, /^pi² could not tell whether GitHub took this \(commenting on #4\)\. Look at the repository before trying again\.$/);
		assert.equal(mine().length, count, `not posted again (${how})`);
		const unknowns = (await client.call("github.unknown", { projectId })).unknown;
		assert.equal(unknowns.length, found ? 0 : 1);
		if (how === "quoting") {
			const note = await client.until("the quoting note listed", () => client.github(projectId)?.issues?.find((one: any) => one.id === 4)?.notes.find((one: any) => one.text.endsWith("Noted before the crash: quoting.")));
			assert.deepEqual([note.by.kind, note.text], ["agent", text], "the note it recovered is read as the agent's, its quote kept");
		}
		for (const one of unknowns) await client.call("github.settle", { projectId, intent: one.intent, happened: true });
		await client.until("settled", () => client.github(projectId)?.unknown?.length === 0);
	}
	step("a note made before a crash is found by its one exact text, one quoting an earlier marker too, and read as the agent's; quoted, changed or copied, it is unknown and not posted again (#1624)");

	// ---- An issue taken with scripts/issue, resuming, closing, and paths from this Mac (#604)
	let scripted = 0;
	changeStandIn((whole) => {
		const repo = whole.repos["example/widgets"];
		const number = repo.next;
		repo.next += 1;
		scripted = number;
		const at = new Date().toISOString();
		const url = `https://github.com/example/widgets/issues/${number}`;
		const comments = [{ id: "IC_1", author: { login: "stand-in" }, body: "Picked up by an agent session on branch `fix-it`.", createdAt: at, url: `${url}#issuecomment-1` }];
		// The Worker's own take of #1, copied here and quoted, names no holder of this one (#1624).
		const take = repo.issues.find((one: any) => one.number === 1).comments.findLast((one: any) => one.body.includes("Taken by Worker"));
		comments.push({ ...take, id: "IC_2", createdAt: at, url: `${url}#issuecomment-2` }, { ...take, id: "IC_3", body: `> ${take.body}`, createdAt: at, url: `${url}#issuecomment-3` });
		repo.issues.push({ number, title: "Taken with the script", body: "_Opened by an agent session on branch `fix-it`._", state: "OPEN", stateReason: null, labels: [{ name: "agent" }, { name: "in progress" }], url, createdAt: at, updatedAt: at, closedAt: null, comments, author: { login: "stand-in" } });
	});
	const outside = /was taken outside the work tool \(with scripts\/issue, or on GitHub by hand\), so the tool knows no holder for it\./;
	for (const action of ["take", "wait", "finish"]) {
		const refused = await client.work(worker, action, { id: scripted, text: "Mine?" });
		refusal(refused, outside);
		assert.match(refused.text, /ask the orchestrator to release it, which hands it over to the work tool\.$/);
	}
	// The orchestrator's conversation is the fresh one now.
	await client.call("conversation.open", { id: fresh });
	const byOrchestrator = await client.work(fresh, "assign", { id: scripted, agent: "Worker" });
	refusal(byOrchestrator, outside);
	assert.match(byOrchestrator.text, /Release it first: that hands it over to the work tool\.$/);
	said(await client.work(fresh, "release", { id: scripted }));
	const released = widgets().issues.find((one) => one.number === scripted);
	assert.match(released.comments.at(-1).body, /\n\nReleased: it was taken outside the work tool, and is open again\./);
	assert.deepEqual(released.labels.map((label: any) => label.name).sort(), ["agent", "backlog"]);
	said(await client.work(worker, "take", { id: scripted }));

	// resume posts one line, which is no note.
	said(await client.work(worker, "wait", { id: scripted, text: "On the person" }));
	assert.equal(said(await client.work(worker, "resume", { id: scripted })), `Resumed #${scripted} “Taken with the script”: in progress, held by you.`);
	const resumed = await client.until("resumed in the listing", () => client.github(projectId)?.issues?.find((one: any) => one.id === scripted && one.state === "in_progress" && one.notes.some((note: any) => note.text === "On the person")));
	assert.match(widgets().issues.find((one) => one.number === scripted).comments.at(-1).body, new RegExp(`\\n\\nResumed by Worker, in conversation ${worker}\\.\\n\\n<!-- pi2:`));
	assert.deepEqual(resumed.notes.map((note: any) => note.text).filter((text: string) => !text.startsWith("Picked up") && !/Taken by Worker/.test(text)), ["On the person"], "the line is no note");
	assert.deepEqual(resumed.notes.filter((note: any) => /Taken by Worker/.test(note.text)).map((note: any) => note.by.kind), ["person", "person"], "the copied take and its quote are the person's notes");
	assert.deepEqual(resumed.takenBy, { agentId: workerId, conversationId: worker });

	// A path in this Mac's home folder is posted as ~, in a note, a title and a text.
	const homeFolder = process.env.HOME!;
	said(await client.work(worker, "note", { id: scripted, text: `The log is at ${homeFolder}/Library/Logs/widgets.log.` }));
	assert.match(widgets().issues.find((one) => one.number === scripted).comments.at(-1).body, /The log is at ~\/Library\/Logs\/widgets\.log\./);
	const pathy = { id: filedId(await client.work(worker, "file", { title: `Clean ${homeFolder}/tmp`, text: `Files in ${homeFolder}/tmp pile up.` })) };
	const pathIssue = widgets().issues.find((one) => one.number === pathy.id);
	assert.equal(pathIssue.title, "Clean ~/tmp");
	assert.match(pathIssue.body, /\n\nFiles in ~\/tmp pile up\.\n\n/);
	assert.ok(!JSON.stringify(widgets()).includes(homeFolder), "no home folder anywhere in the repository");

	// finish and close take the status label off.
	assert.equal(said(await client.work(worker, "finish", { id: scripted, text: "Done with it." })), `Finished #${scripted} “Taken with the script”: done, with your summary.`);
	assert.deepEqual(widgets().issues.find((one) => one.number === scripted).labels.map((label: any) => label.name), ["agent"]);
	said(await client.work(worker, "take", { id: pathy.id }));
	said(await client.work(worker, "block", { id: pathy.id, text: "On something else" }));
	assert.match(said(await client.work(fresh, "close", { id: pathy.id, as: "dropped" })), new RegExp(`^Closed #${pathy.id} “.+” as dropped\\.$`));
	const dropped = widgets().issues.find((one) => one.number === pathy.id);
	assert.deepEqual([dropped.state, dropped.stateReason, dropped.labels.map((label: any) => label.name)], ["CLOSED", "NOT_PLANNED", ["agent"]]);
	step("an issue taken with scripts/issue is refused saying so until the orchestrator releases it; resume posts a line; the home folder is posted as ~; finish and close take the status label off");

	// ---- A pull request's body from a file, and a path given as the text refused rather than posted (#662)
	const scratch = makeScratch(home, worker);
	writeFileSync(join(scratch, "pr-body.md"), `What changed, in ${homeFolder}/widgets.\n\nTested by hand.`);
	const pullsBefore = widgets().pulls.length;
	refusal(await client.work(worker, "pull_request", { id: pathy.id, title: "From a file", text: "$PI2_SCRATCH/pr-body.md" }), /^text is only the path of a file: give the path as text_file, which reads the file, or put the words themselves in text\.$/);
	refusal(await client.work(worker, "pull_request", { id: pathy.id, title: "From a file", text: join(scratch, "pr-body.md") }), /^text is only the path of a file: give the path as text_file/);
	refusal(await client.work(worker, "pull_request", { title: "Both", text: "A body", text_file: "$PI2_SCRATCH/pr-body.md" }), /^Give text or text_file, not both\.$/);
	refusal(await client.work(worker, "pull_request", { title: "Outside", text_file: state }), /^text_file: ".*state\.json" is outside this conversation's folder \(.*\)\. text_file reads a file inside it, or in its scratch folder under \$PI2_SCRATCH\.$/);
	assert.equal(widgets().pulls.length, pullsBefore, "no pull request opened by a refusal");
	const fromFile = await client.work(worker, "pull_request", { id: pathy.id, title: "From a file", text_file: "$PI2_SCRATCH/pr-body.md" });
	const fromFileNumber = Number(/^Opened pull request #(\d+) from feature into main: /.exec(said(fromFile))![1]);
	const bodyFromFile = widgets().pulls.find((one) => one.number === fromFileNumber).body;
	assert.match(bodyFromFile, new RegExp(`^\\*From Worker, an agent of the pi² project “Widgets”\\.\\*\\n\\nWhat changed, in ~/widgets\\.\\n\\nTested by hand\\.\\n\\nFixes #${pathy.id}\\n\\n<!-- pi2:[0-9a-f]{16} -->$`));
	// A file in the conversation's folder, by a path relative to it.
	writeFileSync(join(folder, "finding.md"), "Looks right.");
	await client.call("conversation.open", { id: reviewer });
	const reviewed = await client.work(reviewer, "review", { id: fromFileNumber, verdict: "approve", text_file: "finding.md" });
	rmSync(join(folder, "finding.md"));
	assert.match(said(reviewed), /^Posted your finding \(approved\) on pull request #\d+/);
	assert.match(widgets().pulls.find((one) => one.number === fromFileNumber).comments.at(-1).body, /\n\n\*\*Approved\.\*\* Looks right\.\n\n<!-- pi2:/);
	step("a pull request's body and a finding from a file, with the agent's line and the home folder as ~; refused: a path as the text, both given, a file outside the two folders");

	// ---- An open pull request's text replaced, keeping what opening added: its agent's line, Fixes and marker (#823)
	const fromFilePull = () => widgets().pulls.find((one) => one.number === fromFileNumber);
	const openingMarker = /<!-- pi2:[0-9a-f]{16} -->$/.exec(fromFilePull().body)![0];
	const prEdits = () => calls().filter(({ args }) => args[0] === "pr" && args[1] === "edit").length;
	const pullUrl = `https://github.com/example/widgets/pull/${fromFileNumber}`;
	writeFileSync(join(scratch, "pr-update.md"), `What changed, in ${homeFolder}/widgets.\n\nTested by hand, and the suite passed while CI ran.\n`);
	const updated = await client.work(worker, "update_pull_request", { id: fromFileNumber, title: "From a file, tested", text_file: "$PI2_SCRATCH/pr-update.md" });
	assert.equal(said(updated), `Updated the title and text of pull request #${fromFileNumber} “From a file, tested”, keeping the line naming its agent, Fixes #${pathy.id} and pi²'s marker: ${pullUrl}`);
	assert.equal(typeof updated.details?.change, "number", "a change with no Undo");
	assert.equal(fromFilePull().title, "From a file, tested");
	assert.equal(fromFilePull().body, `*From Worker, an agent of the pi² project “Widgets”.*\n\nWhat changed, in ~/widgets.\n\nTested by hand, and the suite passed while CI ran.\n\nFixes #${pathy.id}\n\n${openingMarker}`);
	const listedUpdate = await client.until("the update listed", () => client.github(projectId)?.pulls?.find((one: any) => one.number === fromFileNumber && one.title === "From a file, tested"));
	assert.deepEqual([listedUpdate.work, listedUpdate.openedBy], [pathy.id, { conversationId: worker }], "it still fixes its issue, and is still the worker's");
	// The orchestrator may update it too: the line still names the agent that opened it, and a text that closes the issue in
	// its own words is not given a second Fixes line.
	const rewritten = await client.work(fresh, "update_pull_request", { id: fromFileNumber, text: `Rewritten by the orchestrator. Closes #${pathy.id}.` });
	assert.equal(said(rewritten), `Updated the text of pull request #${fromFileNumber} “From a file, tested”, keeping the line naming its agent, Fixes #${pathy.id} and pi²'s marker: ${pullUrl}`);
	assert.equal(fromFilePull().body, `*From Worker, an agent of the pi² project “Widgets”.*\n\nRewritten by the orchestrator. Closes #${pathy.id}.\n\n${openingMarker}`);
	// The title alone leaves the text as it is; the same again changes nothing.
	const textBefore = fromFilePull().body;
	assert.equal(said(await client.work(worker, "update_pull_request", { id: fromFileNumber, title: "From a file" })), `Updated the title of pull request #${fromFileNumber} “From a file”: ${pullUrl}`);
	assert.deepEqual([fromFilePull().title, fromFilePull().body], ["From a file", textBefore]);
	const editsMade = prEdits();
	assert.equal(editsMade, 3, "one gh pr edit for each change");
	assert.equal(said(await client.work(worker, "update_pull_request", { id: fromFileNumber, title: "From a file" })), `Pull request #${fromFileNumber} “From a file” already says that: nothing changed.`);

	// Refused, with nothing edited: another agent's conversation, a merged and a closed one, one with no marker, one whose
	// marker this project has no record of (the orchestrator's too), no text or title, no number, and a list kept by pi².
	let byHand = 0;
	let foreign = 0;
	changeStandIn((whole) => {
		const repo = whole.repos["example/widgets"];
		repo.pulls.find((one: any) => one.number === 3).state = "CLOSED";
		const at = new Date().toISOString();
		for (const [name, body] of [["by-hand", "Made on GitHub by hand."], ["foreign", "From another pi².\n\n<!-- pi2:0123456789abcdef -->"]] as const) {
			const number = repo.next;
			repo.next = number + 1;
			if (name === "by-hand") byHand = number;
			else foreign = number;
			repo.pulls.push({
				number, title: name, url: `https://github.com/example/widgets/pull/${number}`, headRefName: name, headRepositoryOwner: { login: "example" }, isCrossRepository: false,
				baseRefName: "main", author: { login: "stand-in" }, state: "OPEN", isDraft: false, statusCheckRollup: [], mergeable: "MERGEABLE", body, comments: [],
				createdAt: at, updatedAt: at, closedAt: null, mergedAt: null,
			});
		}
	});
	const bodies = () => JSON.stringify(widgets().pulls.map((one) => [one.number, one.title, one.body]));
	const bodiesBefore = bodies();
	refusal(await client.work(reviewer, "update_pull_request", { id: fromFileNumber, text: "Mine now" }), new RegExp(`^Only conversation ${worker}, which opened pull request #${fromFileNumber}, or the orchestrator can update it\\. Tell the orchestrator in your report\\.$`));
	refusal(await client.work(worker, "update_pull_request", { id: 2, text: "Too late" }), /^Pull request #2 is merged, so its text stays as it is\.$/);
	refusal(await client.work(worker, "update_pull_request", { id: 3, text: "Too late" }), /^Pull request #3 is closed, so its text stays as it is\.$/);
	refusal(await client.work(worker, "update_pull_request", { id: byHand, text: "Not the tool's" }), new RegExp(`^Pull request #${byHand} was not opened with the work tool: its text has no pi² marker, so there is nothing of the tool's to keep\\. Edit it on GitHub, or with gh pr edit\\.$`));
	refusal(await client.work(fresh, "update_pull_request", { id: foreign, text: "Not this project's" }), new RegExp(`^Pull request #${foreign} was not opened by this project's work tool: pi² has no record of it, so update_pull_request leaves it alone\\.`));
	refusal(await client.work(worker, "update_pull_request", { id: fromFileNumber }), /^Give the pull request's new text, in text or text_file, or a new title\.$/);
	refusal(await client.work(worker, "update_pull_request", { text: "Which one?" }), /^id must be the pull request's number$/);
	await client.call("conversation.open", { id: localWorker });
	refusal(await client.work(localWorker, "update_pull_request", { id: 1, text: "None here" }), /^This project's work is kept by pi², which has no pull requests\.$/);
	assert.equal(prEdits(), editsMade, "no gh pr edit for a refusal");
	assert.equal(bodies(), bodiesBefore, "every pull request as it was");
	// Open again, as the lists of merged and closed pull requests below count it.
	changeStandIn((whole) => void (whole.repos["example/widgets"].pulls.find((one: any) => one.number === 3).state = "OPEN"));
	step("update_pull_request replaces an open pull request's text and title, keeping its agent's line, Fixes and marker, for its own conversation and the orchestrator; refused: another's, merged, closed, no marker, no record, nothing given, no number, no pull requests");

	// ---- A text that names an issue with a closing word in passing says so, and a "Part of #N" line takes the Fixes off (#1044)
	// Each pull request from a branch of its own: the stand-in refuses a second open one from the same branch.
	const onBranch = (name: string) => {
		gitIn("checkout", "-q", "-b", name);
		gitIn("config", `branch.${name}.remote`, "origin");
		gitIn("config", `branch.${name}.merge`, `refs/heads/${name}`);
	};
	onBranch("passing");
	const inPassing = await client.work(worker, "pull_request", { title: "In passing", text: `Do not close #${pathy.id}: more remains.` });
	const inPassingNumber = Number(/^Opened pull request #(\d+) from passing into main: /.exec(said(inPassing))![1]);
	assert.match(said(inPassing), new RegExp(`GitHub will close #${pathy.id} when this merges, because the text says "close #${pathy.id}"\\. If that is not meant, reword it and use update_pull_request\\.`));
	const parted = await client.work(worker, "update_pull_request", { id: inPassingNumber, text: `Part of #${pathy.id}.\n\nWhat changed. The rest of #${pathy.id} is done elsewhere.` });
	assert.match(said(parted), new RegExp(`keeping the line naming its agent, no longer fixing #${pathy.id} and pi²'s marker`));
	const partedPull = widgets().pulls.find((one: any) => one.number === inPassingNumber);
	assert.equal(partedPull.body.includes(`Fixes #${pathy.id}`), false, "the Part of line takes the Fixes off");
	assert.match(partedPull.body, new RegExp(`\\n\\nPart of #${pathy.id}\\.\\n\\nWhat changed\\. The rest of #${pathy.id} is done elsewhere\\.\\n\\n<!-- pi2:[0-9a-f]{16} -->$`));
	// Without a Part of line, the Fixes for the issue the pull request was opened with is put back as before.
	onBranch("passing-two");
	const withId = await client.work(worker, "pull_request", { id: pathy.id, title: "With an id", text: "What changed." });
	const withIdNumber = Number(/^Opened pull request #(\d+) from passing-two into main: /.exec(said(withId))![1]);
	const withIdPull = () => widgets().pulls.find((one: any) => one.number === withIdNumber);
	const withIdMarker = /<!-- pi2:[0-9a-f]{16} -->$/.exec(withIdPull().body)![0];
	const keptFixes = await client.work(worker, "update_pull_request", { id: withIdNumber, text: "What changed, and more of it." });
	assert.match(said(keptFixes), new RegExp(`keeping the line naming its agent, Fixes #${pathy.id} and pi²'s marker`));
	assert.equal(withIdPull().body, `*From Worker, an agent of the pi² project “Widgets”.*\n\nWhat changed, and more of it.\n\nFixes #${pathy.id}\n\n${withIdMarker}`);
	gitIn("checkout", "-q", "feature");
	step("a pull request whose text closes an issue in passing says so; a Part of line takes the Fixes off and says so; without it Fixes is kept");

	// ---- Every Fixes line the text has stays, whatever the new text says, unless a Part of line takes one off (#1216)
	const agentLineText = "*From Worker, an agent of the pi² project “Widgets”.*";
	onBranch("fixes-one");
	const other = filedId(await client.work(worker, "file", { title: "The other half", text: "Left for later." }));
	const third = filedId(await client.work(worker, "file", { title: "A third thing", text: "Not fixed here." }));
	const openedTwo = await client.work(worker, "pull_request", { id: pathy.id, title: "Two fixes", text: `What changed.\n\nFixes #${other}.` });
	const twoNumber = Number(/^Opened pull request #(\d+) from fixes-one into main: /.exec(said(openedTwo))![1]);
	const twoPull = () => widgets().pulls.find((one: any) => one.number === twoNumber);
	const twoMarker = /<!-- pi2:[0-9a-f]{16} -->$/.exec(twoPull().body)![0];
	const twoUrl = `https://github.com/example/widgets/pull/${twoNumber}`;
	assert.equal(twoPull().body, `${agentLineText}\n\nWhat changed.\n\nFixes #${other}.\n\nFixes #${pathy.id}\n\n${twoMarker}`, "opened with two Fixes lines");
	// A title alone leaves the text as it is.
	const twoTextBefore = twoPull().body;
	assert.equal(said(await client.work(worker, "update_pull_request", { id: twoNumber, title: "Two fixes, retitled" })), `Updated the title of pull request #${twoNumber} “Two fixes, retitled”: ${twoUrl}`);
	assert.deepEqual([twoPull().title, twoPull().body], ["Two fixes, retitled", twoTextBefore]);
	// A text with no Fixes line of its own, and no title, keeps both.
	assert.equal(said(await client.work(worker, "update_pull_request", { id: twoNumber, text: "Tested by hand." })), `Updated the text of pull request #${twoNumber} “Two fixes, retitled”, keeping the line naming its agent, Fixes #${other}, Fixes #${pathy.id} and pi²'s marker: ${twoUrl}`);
	assert.equal(twoPull().body, `${agentLineText}\n\nTested by hand.\n\nFixes #${other}\n\nFixes #${pathy.id}\n\n${twoMarker}`);
	// A text with a different Fixes line of its own keeps both, and says the new one closes its issue when this merges.
	const withThird = await client.work(worker, "update_pull_request", { id: twoNumber, title: "Two fixes, tested", text: `Tested, and more.\n\nFixes #${third}.` });
	assert.equal(said(withThird), `Updated the title and text of pull request #${twoNumber} “Two fixes, tested”, keeping the line naming its agent, Fixes #${other}, Fixes #${pathy.id} and pi²'s marker: ${twoUrl}\nGitHub will close #${third} when this merges, because the text says "Fixes #${third}". If that is not meant, reword it and use update_pull_request.`);
	assert.equal(twoPull().body, `${agentLineText}\n\nTested, and more.\n\nFixes #${third}.\n\nFixes #${other}\n\nFixes #${pathy.id}\n\n${twoMarker}`);
	// A title with a text that has none of its own keeps all three.
	assert.equal(said(await client.work(worker, "update_pull_request", { id: twoNumber, title: "Two fixes, finally", text: "Tested again." })), `Updated the title and text of pull request #${twoNumber} “Two fixes, finally”, keeping the line naming its agent, Fixes #${third}, Fixes #${other}, Fixes #${pathy.id} and pi²'s marker: ${twoUrl}`);
	assert.equal(twoPull().body, `${agentLineText}\n\nTested again.\n\nFixes #${third}\n\nFixes #${other}\n\nFixes #${pathy.id}\n\n${twoMarker}`);

	// A text with several Fixes lines of its own takes the Fixes the body had beside them, once, and not twice.
	onBranch("fixes-two");
	const withSeveral = await client.work(worker, "pull_request", { id: pathy.id, title: "Several", text: "What changed." });
	const severalNumber = Number(/^Opened pull request #(\d+) from fixes-two into main: /.exec(said(withSeveral))![1]);
	const severalPull = () => widgets().pulls.find((one: any) => one.number === severalNumber);
	const severalMarker = /<!-- pi2:[0-9a-f]{16} -->$/.exec(severalPull().body)![0];
	const severalUrl = `https://github.com/example/widgets/pull/${severalNumber}`;
	const several = await client.work(worker, "update_pull_request", { id: severalNumber, text: `Both halves.\n\nFixes #${other}\n\nFixes #${third}.` });
	assert.equal(said(several), `Updated the text of pull request #${severalNumber} “Several”, keeping the line naming its agent, Fixes #${pathy.id} and pi²'s marker: ${severalUrl}\nGitHub will close #${other} when this merges, because the text says "Fixes #${other}". If that is not meant, reword it and use update_pull_request.\nGitHub will close #${third} when this merges, because the text says "Fixes #${third}". If that is not meant, reword it and use update_pull_request.`);
	assert.equal(severalPull().body, `${agentLineText}\n\nBoth halves.\n\nFixes #${other}\n\nFixes #${third}.\n\nFixes #${pathy.id}\n\n${severalMarker}`);
	// A Part of line for an issue of its own takes that one's Fixes off, and leaves the others standing.
	assert.equal(said(await client.work(worker, "update_pull_request", { id: severalNumber, text: `Part of #${pathy.id}.\n\nThe rest of #${pathy.id} is done elsewhere, and Fixes #${other} stays.` })), `Updated the text of pull request #${severalNumber} “Several”, keeping the line naming its agent, Fixes #${other}, Fixes #${third}, no longer fixing #${pathy.id} and pi²'s marker: ${severalUrl}`);
	assert.equal(severalPull().body, `${agentLineText}\n\nPart of #${pathy.id}.\n\nThe rest of #${pathy.id} is done elsewhere, and Fixes #${other} stays.\n\nFixes #${third}\n\n${severalMarker}`);
	// A Part of line for a longer number is not one for the issue the body fixes.
	onBranch("fixes-three");
	const withPartPrefix = await client.work(worker, "pull_request", { id: pathy.id, title: "Part of a longer number", text: "What changed." });
	const prefixNumber = Number(/^Opened pull request #(\d+) from fixes-three into main: /.exec(said(withPartPrefix))![1]);
	const prefixPull = () => widgets().pulls.find((one: any) => one.number === prefixNumber);
	const prefixMarker = /<!-- pi2:[0-9a-f]{16} -->$/.exec(prefixPull().body)![0];
	const longer = Number(`${pathy.id}0`);
	assert.equal(said(await client.work(worker, "update_pull_request", { id: prefixNumber, text: `Part of #${longer} only.` })), `Updated the text of pull request #${prefixNumber} “Part of a longer number”, keeping the line naming its agent, Fixes #${pathy.id} and pi²'s marker: https://github.com/example/widgets/pull/${prefixNumber}`);
	assert.equal(prefixPull().body, `${agentLineText}\n\nPart of #${longer} only.\n\nFixes #${pathy.id}\n\n${prefixMarker}`);
	gitIn("checkout", "-q", "feature");
	step("update_pull_request keeps every Fixes line whatever the new text says, with or without a title, and a Part of line for another number takes none off; a Part of line for its own takes that one off");

	// ---- The marker and opener update_pull_request keeps are this pull request's own (#1624): never the first marker in its
	// text when that is a quote, nor an opening of another number or one not finished; a stored opener alone still counts.
	{
		const idOf = (mark: string) => /pi2:([0-9a-f]{16})/.exec(mark)![1]!;
		const bodyOf = (number: number) => widgets().pulls.find((one: any) => one.number === number).body as string;
		const setBody = (number: number, body: string) => changeStandIn((whole) => void (whole.repos["example/widgets"].pulls.find((one: any) => one.number === number).body = body));
		const handPull = (name: string, body: string) => {
			let number = 0;
			changeStandIn((whole) => {
				const repo = whole.repos["example/widgets"];
				number = repo.next;
				repo.next = number + 1;
				const at = new Date().toISOString();
				repo.pulls.push({
					number, title: name, url: `https://github.com/example/widgets/pull/${number}`, headRefName: name, headRepositoryOwner: { login: "example" }, isCrossRepository: false,
					baseRefName: "main", author: { login: "stand-in" }, state: "OPEN", isDraft: false, statusCheckRollup: [], mergeable: "MERGEABLE", body, comments: [],
					createdAt: at, updatedAt: at, closedAt: null, mergedAt: null,
				});
			});
			return number;
		};
		const url = (number: number) => `https://github.com/example/widgets/pull/${number}`;
		const noRecord = (number: number) => new RegExp(`^Pull request #${number} was not opened by this project's work tool: pi² has no record of it`);

		// Its own marker after a quoted one of another pull request this project opened: its own is kept, and the quote goes
		// with the old text, where the first marker was kept before.
		setBody(fromFileNumber, `${agentLineText}\n\n> As #${twoNumber} said: ${twoMarker}\n\n${openingMarker}`);
		assert.equal(said(await client.work(worker, "update_pull_request", { id: fromFileNumber, text: "Its own marker." })), `Updated the text of pull request #${fromFileNumber} “From a file”, keeping the line naming its agent and pi²'s marker: ${pullUrl}`);
		assert.equal(bodyOf(fromFileNumber), `${agentLineText}\n\nIts own marker.\n\n${openingMarker}`);
		refusal(await client.work(reviewer, "update_pull_request", { id: fromFileNumber, title: "Mine" }), new RegExp(`^Only conversation ${worker}, which opened pull request #${fromFileNumber}, or the orchestrator`));

		// A pull request made by hand quoting a marker of an opening of another number: the quote grants no one, the
		// conversation that opened that one and the orchestrator alike.
		const quoting = handPull("quoting", `Made by hand, like #${twoNumber}.\n\n${twoMarker}`);
		const editsBefore = prEdits();
		for (const who of [worker, fresh]) {
			refusal(await client.work(who, "update_pull_request", { id: quoting, text: "Mine now" }), noRecord(quoting));
			refusal(await client.work(who, "update_pull_request", { id: quoting, title: "Mine now" }), noRecord(quoting));
		}
		// Its own marker taken off, a quote left: the opening is known, and not carried.
		const fromFileBody = bodyOf(fromFileNumber);
		setBody(fromFileNumber, `${agentLineText}\n\nEdited by hand.\n\n> ${twoMarker}`);
		refusal(await client.work(worker, "update_pull_request", { id: fromFileNumber, title: "Gone" }), new RegExp(`^Pull request #${fromFileNumber}'s text no longer has the marker pi² opened it with, only markers of something else`));
		setBody(fromFileNumber, fromFileBody);

		// The ledger changed as older or odd records leave it: an opener with no stored record, a stored opener the opening
		// does not name, an opening whose intent was let go, an opening not finished, and two openings of one number.
		const unfinished = handPull("unfinished", "Opened, maybe.\n\n<!-- pi2:1624000000000001 -->");
		const forge = (id: string, number: number, state: Intent["state"], extra: Partial<Intent> = {}): Intent => ({
			id, action: "pr.create", at: Date.now(), state, result: { number, url: url(number) },
			args: { by: { kind: "agent", agentId: workerId, conversationId: worker }, role: "pull_request", head: "x", base: "main", title: "x", body: `x\n\n<!-- pi2:${id} -->`, openedBy: worker },
			...extra,
		});
		// Openings with no stored opener, each its pull request's only record: an older one that kept no address, and ones
		// whose address is another repository's, malformed, or right beside evidence of another repository; one whose
		// address differs from the ledger's only in case; and a renamed repository's, beside a stored opener.
		const odd = { old: "1624000000000003", elsewhere: "1624000000000004", malformed: "1624000000000005", evidence: "1624000000000006", cased: "1624000000000007", renamed: "1624000000000008" } as const;
		const oddPulls = Object.fromEntries(Object.entries(odd).map(([name, id]) => [name, handPull(name, `Opened as ${name}.\n\n<!-- pi2:${id} -->`)])) as Record<keyof typeof odd, number>;
		const oddIntents: Record<keyof typeof odd, Partial<Intent>> = {
			old: { result: { number: oddPulls.old } },
			elsewhere: { result: { number: oddPulls.elsewhere, url: `https://github.com/example/other/pull/${oddPulls.elsewhere}` } },
			malformed: { result: { number: oddPulls.malformed, url: `example/widgets#${oddPulls.malformed}` } },
			evidence: { created: { repository: { owner: "example", name: "other" }, kind: "pull", number: oddPulls.evidence, author: "agent" } },
			cased: { result: { number: oddPulls.cased, url: `https://github.com/Example/WIDGETS/pull/${oddPulls.cased}` } },
			renamed: { result: { number: oddPulls.renamed, url: `https://github.com/example/widgets-renamed/pull/${oddPulls.renamed}` } },
		};
		await offline(async (harness) => {
			await harness.commit(async (tx) => {
				const entry = ((await tx.doc(Github)) as unknown as GithubDoc).projects[projectId]!;
				assert.equal(entry.openedBy[String(withIdNumber)]?.conversationId, worker);
				delete entry.openedBy[String(withIdNumber)];
				entry.openedBy[String(severalNumber)]!.conversationId = reviewer;
				assert.equal(entry.intents[idOf(prefixMarker)]?.state, "done");
				delete entry.intents[idOf(prefixMarker)];
				entry.intents["1624000000000001"] = forge("1624000000000001", unfinished, "unknown");
				entry.intents["1624000000000002"] = forge("1624000000000002", inPassingNumber, "done");
				for (const name of Object.keys(odd) as (keyof typeof odd)[]) entry.intents[odd[name]] = forge(odd[name], oddPulls[name], "done", oddIntents[name]);
				entry.openedBy[String(oddPulls.renamed)] = { conversationId: worker, at: Date.now() };
			}, context);
		});
		for (const id of [worker, fresh, reviewer]) await client.call("conversation.open", { id });

		// No stored opener: the opening that answered this number names its conversation.
		assert.equal(said(await client.work(worker, "update_pull_request", { id: withIdNumber, text: "Opener from its opening." })), `Updated the text of pull request #${withIdNumber} “With an id”, keeping the line naming its agent, Fixes #${pathy.id} and pi²'s marker: ${url(withIdNumber)}`);
		assert.equal(bodyOf(withIdNumber), `${agentLineText}\n\nOpener from its opening.\n\nFixes #${pathy.id}\n\n${withIdMarker}`);
		refusal(await client.work(reviewer, "update_pull_request", { id: withIdNumber, title: "Mine" }), new RegExp(`^Only conversation ${worker}, which opened`));

		// Records that disagree name nobody, the orchestrator included: a stored opener the opening does not name, two openings.
		const disagree = (number: number) => new RegExp(`^pi²'s records disagree about who opened pull request #${number}, so update_pull_request leaves it alone\\.`);
		for (const who of [worker, reviewer, fresh]) {
			refusal(await client.work(who, "update_pull_request", { id: severalNumber, title: "Whose?" }), disagree(severalNumber));
			refusal(await client.work(who, "update_pull_request", { id: inPassingNumber, text: "Whose?" }), disagree(inPassingNumber));
			// An opening not finished proves nothing, though its marker is the text's and it names a number.
			refusal(await client.work(who, "update_pull_request", { id: unfinished, text: "Mine now" }), noRecord(unfinished));
		}
		assert.equal(prEdits(), editsBefore + 1, "no gh pr edit for a refusal");
		// Settled as not made, as the person would, so that later counts of what is unknown are as they were.
		const unsure = (await client.call("github.unknown", { projectId })).unknown;
		assert.deepEqual(unsure.map((one: any) => one.intent), ["1624000000000001"]);
		await client.call("github.settle", { projectId, intent: "1624000000000001", happened: false });
		assert.deepEqual((await client.call("github.unknown", { projectId })).unknown, []);

		// With no stored opener, an opening counts only by an address of this repository's pull request of that number, or
		// by its number where an older record kept no address; another repository's, a malformed one, or evidence of
		// another repository proves nothing, for its conversation and the orchestrator alike.
		const oddMark = (name: keyof typeof odd) => `<!-- pi2:${odd[name]} -->`;
		assert.equal(said(await client.work(worker, "update_pull_request", { id: oddPulls.old, text: "An older record." })), `Updated the text of pull request #${oddPulls.old} “old”, keeping the line naming its agent and pi²'s marker: ${url(oddPulls.old)}`);
		assert.equal(bodyOf(oddPulls.old), `${agentLineText}\n\nAn older record.\n\n${oddMark("old")}`, "the line from its opening, its own marker");
		const unproved = JSON.stringify((["elsewhere", "malformed", "evidence"] as const).map((name) => widgets().pulls.find((one: any) => one.number === oddPulls[name])));
		for (const name of ["elsewhere", "malformed", "evidence"] as const) {
			for (const who of [worker, fresh]) {
				refusal(await client.work(who, "update_pull_request", { id: oddPulls[name], text: "Mine now" }), noRecord(oddPulls[name]));
				refusal(await client.work(who, "update_pull_request", { id: oddPulls[name], title: "Mine now" }), noRecord(oddPulls[name]));
			}
		}
		assert.equal(JSON.stringify((["elsewhere", "malformed", "evidence"] as const).map((name) => widgets().pulls.find((one: any) => one.number === oddPulls[name]))), unproved, "each as it was");
		assert.equal(said(await client.work(worker, "update_pull_request", { id: oddPulls.cased, title: "Cased" })), `Updated the title of pull request #${oddPulls.cased} “Cased”: ${url(oddPulls.cased)}`);
		refusal(await client.work(reviewer, "update_pull_request", { id: oddPulls.cased, title: "Mine" }), new RegExp(`^Only conversation ${worker}, which opened`));
		// A renamed repository's answer, beside the opener stored from it, is still its opening: its marker is kept.
		assert.equal(said(await client.work(worker, "update_pull_request", { id: oddPulls.renamed, text: "Renamed since." })), `Updated the text of pull request #${oddPulls.renamed} “renamed”, keeping the line naming its agent and pi²'s marker: ${url(oddPulls.renamed)}`);
		assert.equal(bodyOf(oddPulls.renamed), `${agentLineText}\n\nRenamed since.\n\n${oddMark("renamed")}`);
		assert.equal(prEdits(), editsBefore + 4, "one gh pr edit for each change made, none for a refusal");

		// An older opening whose intent was let go: the stored opener alone says who may, and its marker is the one in the
		// text no record claims for anything else, after a quote of another opening's too.
		const prefixUrl = url(prefixNumber);
		setBody(prefixNumber, `${agentLineText}\n\n> ${twoMarker}\n\nFixes #${pathy.id}\n\n${prefixMarker}`);
		assert.equal(said(await client.work(worker, "update_pull_request", { id: prefixNumber, title: "Legacy" })), `Updated the title of pull request #${prefixNumber} “Legacy”: ${prefixUrl}`);
		assert.equal(said(await client.work(fresh, "update_pull_request", { id: prefixNumber, text: "Legacy text." })), `Updated the text of pull request #${prefixNumber} “Legacy”, keeping the line naming its agent, Fixes #${pathy.id} and pi²'s marker: ${prefixUrl}`);
		assert.equal(bodyOf(prefixNumber), `${agentLineText}\n\nLegacy text.\n\nFixes #${pathy.id}\n\n${prefixMarker}`);
		refusal(await client.work(reviewer, "update_pull_request", { id: prefixNumber, title: "Mine" }), new RegExp(`^Only conversation ${worker}, which opened`));
		// Two markers no record claims: which is its own cannot be told, so the title may change and the text may not.
		const twoUnclaimed = `${agentLineText}\n\n> <!-- pi2:0123456789abcdef -->\n\nFixes #${pathy.id}\n\n${prefixMarker}`;
		setBody(prefixNumber, twoUnclaimed);
		const titleOf = (number: number) => widgets().pulls.find((one: any) => one.number === number).title as string;
		const editsThen = prEdits();
		refusal(await client.work(worker, "update_pull_request", { id: prefixNumber, title: "Legacy, again", text: "Which marker?" }), new RegExp(`^pi² cannot tell which marker in pull request #${prefixNumber}'s text is the one it was opened with, so nothing was changed\\. Ask for a new title alone to change only its title; edit its text on GitHub, or with gh pr edit\\.$`));
		assert.deepEqual([titleOf(prefixNumber), bodyOf(prefixNumber), prEdits()], ["Legacy", twoUnclaimed, editsThen], "neither its title nor its text changed");
		assert.equal(said(await client.work(worker, "update_pull_request", { id: prefixNumber, title: "Legacy, again" })), `Updated the title of pull request #${prefixNumber} “Legacy, again”: ${prefixUrl}`);
		assert.equal(bodyOf(prefixNumber), twoUnclaimed, "its text as it was");
		// Only markers of something else: its own is gone.
		setBody(prefixNumber, `${agentLineText}\n\n> ${twoMarker}`);
		refusal(await client.work(worker, "update_pull_request", { id: prefixNumber, title: "Gone" }), new RegExp(`^Pull request #${prefixNumber}'s text no longer has the marker pi² opened it with`));
		assert.equal(titleOf(prefixNumber), "Legacy, again");
		assert.equal(prEdits(), editsBefore + 7, "one gh pr edit for each change made");
		step("update_pull_request keeps the marker and opener of this very opening: a quote ahead of its own is dropped and grants no one; an opener stored alone, or an opening alone by this repository's address or an older record's number, counts, and a renamed repository's beside a stored opener; records that disagree, an unfinished opening, one alone with another repository's or a malformed address or evidence, two unclaimed markers for a text (nothing changed), or its own marker gone are refused (#1624)");
	}

	// ---- A first read reads everything, and what is closed comes brief until it is opened (#599). The second project reads
	// a copy of example/widgets, as it is now: example/widgets itself is Widgets' list, so attaching it to a second project,
	// in any case, is refused in the commit and changes nothing (15.6, #1694), and Widgets can attach it again below.
	const anewName = "example/widgets-anew";
	changeStandIn((whole) => void (whole.repos[anewName] = JSON.parse(JSON.stringify(whole.repos["example/widgets"]).replaceAll("github.com/example/widgets/", `github.com/${anewName}/`))));
	const secondFolder = realpathSync(mkdtempSync(join(tmpdir(), "pi2-github-anew-")));
	const { id: anew } = await client.call("projects.create", { folder: secondFolder, name: "Widgets anew" });
	for (const name of ["example/widgets", "Example/WIDGETS"]) {
		await assert.rejects(client.call("github.attach", { projectId: anew, repository: name }), (error: Error) => error.message === REPOSITORY_HAS_LIST, name);
	}
	assert.equal((await client.until("Widgets anew made", () => client.events.projects?.projects?.find((row: any) => row.id === anew))).repository, null, "Widgets anew attached nothing");
	assert.equal(client.github(anew), undefined, "and lists nothing");
	assert.equal(client.github(projectId).repository.name, "widgets", "Widgets keeps its list");
	await client.call("github.attach", { projectId: anew, repository: anewName });
	const whole = await client.until("the first read", () => client.github(anew)?.state === "ok" && client.github(anew));
	const brief = whole.issues.find((one: any) => one.id === 1);
	assert.deepEqual([brief.state, brief.partial, brief.text, brief.notes], ["done", true, "", []]);
	assert.equal(whole.issues.find((one: any) => one.id === 4).partial, undefined, "an open issue comes whole");
	const briefPull = whole.pulls.find((one: any) => one.number === 2);
	assert.deepEqual([briefPull.state, briefPull.partial, briefPull.findings], ["merged", true, []]);
	const shownIssue = (await client.call("github.show", { projectId: anew, number: 1 })).item;
	assert.deepEqual([shownIssue.partial, shownIssue.text], [undefined, "They are grey."]);
	const shownPull = (await client.call("github.show", { projectId: anew, number: 2, pull: true })).pull;
	assert.deepEqual([shownPull.partial, shownPull.head, shownPull.work], [undefined, "feature", 1]);
	await client.until("both whole in the listing", () => {
		const now = client.github(anew);
		return now.issues.find((one: any) => one.id === 1)?.text === "They are grey." && now.pulls.find((one: any) => one.number === 2)?.partial === undefined;
	});
	await assert.rejects(client.call("github.show", { projectId: anew, number: 99 }), /#99/);
	await client.call("projects.archive", { id: anew });
	rmSync(secondFolder, { recursive: true, force: true });
	step("a second project cannot attach a repository another lists, in any case (#1694); a first read reads everything, what is closed comes brief, and github.show reads one whole into the listing");

	// ---- The tool's list leaves merged and closed pull requests out unless asked for, then gives them a page at a time (#790)
	const added: number[] = [];
	changeStandIn((whole) => {
		const repo = whole.repos["example/widgets"];
		const at = new Date().toISOString();
		for (let i = 0; i < 35; i++) {
			const number = repo.next;
			repo.next = number + 1;
			added.push(number);
			repo.pulls.push({
				number, title: `Ended ${i}`, url: `https://github.com/example/widgets/pull/${number}`, headRefName: `ended-${i}`, headRepositoryOwner: { login: "example" }, isCrossRepository: false,
				baseRefName: "main", author: { login: "stand-in" }, state: i === 0 ? "CLOSED" : "MERGED", isDraft: false, statusCheckRollup: [], mergeable: "UNKNOWN", body: "", comments: [],
				createdAt: at, updatedAt: at, closedAt: at, mergedAt: i === 0 ? null : at,
			});
		}
	});
	await client.call("work.act", { projectId, id: 1, action: "note", text: "Read the ended pull requests" });
	const listedPulls: any[] = await client.until("the ended pull requests listed", () => {
		const pulls = client.github(projectId)?.pulls ?? [];
		return added.every((number) => pulls.some((one: any) => one.number === number)) && pulls;
	});
	const openPulls = listedPulls.filter((one) => one.state === "open").map((one) => one.number).sort((a, b) => b - a);
	const endedPulls = listedPulls.filter((one) => one.state !== "open").map((one) => one.number).sort((a, b) => b - a);
	assert.ok(openPulls.length > 0 && endedPulls.length > 35, `${openPulls.length} open, ${endedPulls.length} ended`);
	const pullRows = (text: string) => [...text.matchAll(/^#(\d+) pull request (open|merged|closed)\b/gm)].map((match) => ({ number: Number(match[1]), state: match[2] }));
	const itemRows = (text: string) => [...text.matchAll(/^#(\d+) (?!pull request)/gm)].length;

	const board = said(await client.work(reviewer, "list"));
	assert.deepEqual(pullRows(board).map((row) => row.number), openPulls, "the open pull requests only, by default");
	assert.ok(pullRows(board).every((row) => row.state === "open"));
	assert.match(board, new RegExp(`^\\d+ items?: .* ${listedPulls.length} pull requests, ${openPulls.length} of them open\\.$`, "m"), "the count of them all, as before");
	assert.match(board, new RegExp(`^${endedPulls.length} merged or closed in the last seven days are left out: list with states \\["merged", "closed"\\] for them\\.$`, "m"));
	assert.equal(board.split("\n").length, itemRows(board) + openPulls.length + 3, "a line an item, a line an open pull request, the count, what is left out and when it was read");

	const first = said(await client.work(reviewer, "list", { states: ["merged", "closed"] }));
	assert.deepEqual(pullRows(first).map((row) => row.number), endedPulls.slice(0, 30), "the newest thirty, newest first");
	assert.equal(itemRows(first), 0, "no items: none is merged or closed");
	const more = new RegExp(`^${endedPulls.length - 30} more pull requests merged or closed: list again with the same states and cursor "${endedPulls[29]}"\\.$`, "m");
	assert.match(first, more);
	assert.doesNotMatch(first, /left out/);
	const rest = said(await client.work(reviewer, "list", { states: ["merged", "closed"], cursor: String(endedPulls[29]) }));
	assert.deepEqual(pullRows(rest).map((row) => row.number), endedPulls.slice(30), "the rest from the cursor");
	assert.doesNotMatch(rest, / more pull requests /);
	assert.match(rest, new RegExp(`^0 items\\. ${listedPulls.length} pull requests, ${openPulls.length} of them open\\.$`, "m"));
	const mergedOnly = said(await client.work(reviewer, "list", { states: ["open", "merged"] }));
	const mergedRows = pullRows(mergedOnly);
	assert.deepEqual(mergedRows.filter((row) => row.state === "open").map((row) => row.number), openPulls, "open with the open ones");
	assert.ok(mergedRows.some((row) => row.state === "merged") && !mergedRows.some((row) => row.state === "closed"), "merged without the closed one");
	assert.ok(itemRows(mergedOnly) > 0, "and the open items");
	assert.match(mergedOnly, /^1 merged or closed in the last seven days is left out: /m);
	refusal(await client.work(reviewer, "list", { cursor: "5" }), /^cursor goes on through merged and closed pull requests/);
	refusal(await client.work(reviewer, "list", { states: ["merged"], cursor: "#5" }), /^cursor must be the one a list gave/);
	refusal(await client.work(reviewer, "list", { states: ["shipped"] }), /^states must be a list of work states \(.*\), or of pull requests' states, merged and closed$/);
	await client.call("conversation.open", { id: localParent });
	refusal(await client.work(localParent, "list", { states: ["merged"] }), /^merged and closed are states of pull requests, and this project's work is kept by pi², which has none\.$/);
	step("the tool's list gives the open pull requests and the count of all; merged and closed ones when asked, thirty at a time, newest first, with a cursor");

	// ---- Detaching
	await client.call("github.detach", { projectId });
	await client.until("detached", () => client.github(projectId) === undefined);
	assert.deepEqual((await client.call("work.list", { projectId })).items.map((item: any) => item.id), [leftOver], "the list kept by pi² as it was left");
	await client.call("github.attach", { projectId, repository: "Example/Widgets" });
	await client.until("attached again", () => client.github(projectId)?.state === "ok");
	assert.equal(client.github(projectId).repository.name, "widgets");
	step("detaching goes back to the list kept by pi², and attaching again reads it again");

	// CloseWork is checked in the first intent. Once Done is posted, finish the same action's labels and close.
	const closeWork = (on: boolean) => client.call("projects.set", { id: projectId, settings: { withoutAsking: { closeWork: on } } });
	const id = filedId(await client.work(worker, "file", { title: "Finish as one action" }));
	said(await client.work(worker, "take", { id }));
	const finishing = () => widgets().issues.find((one) => one.number === id);
	await closeWork(true);
	mkdirSync(finishGate);
	writeFileSync(join(finishGate, "number"), String(id));
	const beforeFinish = structuredClone(finishing());
	const early = client.work(worker, "finish", { id, text: "Too early" });
	try {
		await until("finish preflight has passed", () => existsSync(join(finishGate, "second")));
		await closeWork(false);
	} finally {
		writeFileSync(join(finishGate, "go"), "");
	}
	refusal(await early, /The project's permission changed/);
	assert.deepEqual(finishing(), beforeFinish, "narrowing before the first intent writes nothing");
	step("Close work off before the first finish intent refuses without touching the issue");

	const whileGhWaits = async (name: string, match: string, when: "before" | "after", run: () => ReturnType<Client["work"]>, drift: () => Promise<unknown>) => {
		changeStandIn((whole) => { whole.block = { name, match, when }; });
		const pending = run();
		try {
			await until(`the stand-in holds ${name}`, () => existsSync(`${state}.blocked.${name}`));
			await drift();
		} finally {
			writeFileSync(`${state}.release.${name}`, "");
			changeStandIn((whole) => { delete whole.block; });
		}
		return pending;
	};
	await closeWork(true);
	const done = await whileGhWaits("after-done", "Done.** Checked", "after", () => client.work(worker, "finish", { id, text: "Checked" }), async () => {
		assert.match(finishing().comments.at(-1).body, /Done\.\*\* Checked/);
		assert.equal(finishing().state, "OPEN");
		await closeWork(false);
	});
	assert.match(said(done), /^Finished /);
	assert.equal(finishing().state, "CLOSED", "narrowing after Done does not strand the issue open");
	assert.ok(!finishing().labels.some((label: any) => label.name === "in progress"));
	step("Close work off after Done still lets that finish close the issue and remove the status label");

	// These actions have no switch: after the initial read but before the first intent, remove the caller's write access.
	await client.call("conversation.open", { id: fresh });
	const access = (value: string) => client.call("conversation.configure", { id: fresh, access: value });
	for (const action of ["edit", "reopen"] as const) {
		await access("ask");
		// With the open label already in place, the reopen itself (not a label change) is the first intent.
		if (action === "reopen") changeStandIn((whole) => whole.repos["example/widgets"].issues.find((one: any) => one.number === id).labels.push({ name: "backlog" }));
		const prior = structuredClone(finishing());
		const attempted = await whileGhWaits(action, `issue view ${id} --repo`, "before", () => client.work(fresh, action, { id, ...(action === "edit" ? { title: "Do not edit" } : {}) }), () => access("read"));
		assert.equal(attempted.isError, true, `${action} must recheck standing in its first intent: ${attempted.text}`);
		assert.deepEqual(finishing(), prior, `${action} writes nothing after access narrowed`);
	}
	step("edit and reopen recheck the caller in their first intents, even without a switch");

	// Chat Completions IDs are not unique; tell two calls apart even when they share an answer.
	let next: { title: string; id?: string }[] | undefined;
	let replay: { calls: string[]; results: string[] } | undefined;
	const endpoint = createServer(async (request, response) => {
		let body = "";
		for await (const part of request) body += part;
		const { messages } = JSON.parse(body);
		response.setHeader("content-type", "text/event-stream");
		const chunk = (delta: object, finish_reason: string | null) => response.write(`data: ${JSON.stringify({ id: "completion", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
		if (next !== undefined) {
			const calls = next;
			next = undefined;
			for (const [index, { title, id }] of calls.entries()) {
				chunk({ tool_calls: [{ index, id, type: "function", function: { name: "work", arguments: JSON.stringify({ action: "file", title }) } }] }, null);
			}
			chunk({}, "tool_calls");
		} else {
			replay = {
				calls: messages.flatMap((message: any) => (message.tool_calls ?? []).map((call: any) => call.id)),
				results: messages.flatMap((message: any) => typeof message.tool_call_id === "string" ? [message.tool_call_id] : []),
			};
			chunk({ content: "Done with this request." }, "stop");
		}
		response.end("data: [DONE]\n\n");
	});
	await new Promise<void>((ready, reject) => endpoint.once("error", reject).listen(0, "127.0.0.1", ready));
	try {
		const address = endpoint.address();
		assert.ok(address !== null && typeof address !== "string");
		const { id: provider } = await client.call("endpoints.save", { name: "Work fixture", baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions", models: [{ id: "fixture" }] });
		const model = { provider, modelId: "fixture" };
		const { id: chat } = await client.call("conversation.create", { agentId: workerId, model });
		await client.call("conversation.open", { id: chat });
		const submit = async (calls: NonNullable<typeof next>, id = chat) => {
			next = calls;
			const before = client.conversations.get(id)?.items.at(-1)?.id ?? 0;
			await client.call("submit", { id, text: "Run the fixture." });
			await client.until("the fixture answered", () => {
				const view = client.conversations.get(id);
				return view?.state.busy === false && view.items.some((item: any) => item.id > before && item.kind === "assistant" && item.text === "Done with this request.");
			});
			const tools = client.results(id, "work").filter((item: any) => item.id > before);
			assert.equal(tools.length, calls.length, `one result per model call: ${calls.map((call) => call.title).join(", ")}`);
			return tools;
		};
		for (const pair of [
			[{ title: "ID omitted" }, { title: "ID empty", id: "" }],
			[{ title: "Repeated A", id: "call_reused" }, { title: "Repeated B", id: "call_reused" }],
			[{ title: "Repeated next turn", id: "call_reused" }],
		]) {
			const results = await submit(pair);
			for (const { title } of pair) {
				const filed = results.find((one: any) => one.text.includes(`“${title}”`));
				assert.ok(filed !== undefined, `no result for ${title}: ${results.map((one: any) => one.text).join(" | ")}`);
				assert.equal(widgets().issues.find((issue) => issue.number === filedId(filed))?.title, title);
			}
			assert.ok(replay?.calls.includes("call_reused") || pair[0]!.id === undefined, "keep the provider's usable ID on the wire");
			assert.equal(new Set(replay?.calls).size, replay?.calls.length, "send distinct call IDs to the model");
			assert.deepEqual([...replay!.results].sort(), [...replay!.calls].sort(), "results sent with their call's wire ID");
		}
		const { id: otherChat } = await client.call("conversation.create", { agentId: workerId, model });
		await client.call("conversation.open", { id: otherChat });
		assert.match(said((await submit([{ title: "Repeated in another conversation", id: "call_reused" }], otherChat))[0]), /Filed .*Repeated in another conversation/);
		step("an endpoint's omitted and repeated IDs file distinct issues in one turn, across turns and across conversations");

		next = [{ title: "No ID at restart" }];
		const recovered = await crash("No ID at restart", "after", chat, "Run the fixture before restarting.");
		assert.equal(widgets().issues.filter((issue) => issue.title === "No ID at restart").length, 1);
		assert.equal(widgets().issues.find((issue) => issue.number === filedId(recovered))?.title, "No ID at restart");
		step("an omitted ID survives restart and reconciles the same issue without filing twice");

		await client.call("projects.set", { id: projectId, settings: { withoutAsking: { fileWork: false } } });
		const askFile = (title: string) => client.until(`Allow Once for ${title}`, () => client.events.inbox?.items?.find((item: any) => item.projectSwitch === "fileWork" && item.arguments?.title === title));
		const first = submit([{ title: "Allowed by the person", id: "call_reused" }]);
		const allowed = await askFile("Allowed by the person");
		await client.call("inbox.decide", { id: allowed.id, decision: "once" });
		assert.match(said((await first)[0]), /Filed .*Allowed by the person/);
		const second = submit([{ title: "Not allowed by the person", id: "call_reused" }]);
		const denied = await askFile("Not allowed by the person");
		assert.notEqual(denied.id, allowed.id, "a different approval task");
		assert.notEqual(denied.callId, allowed.callId, "a different call with the same provider ID");
		await client.call("inbox.decide", { id: denied.id, decision: "deny" });
		refusal((await second)[0], /person declined/);
		assert.ok(!widgets().issues.some((issue) => issue.title === "Not allowed by the person"));
			step("Allow Once is tied to one file call even when the server reuses its ID");
	} finally {
		await new Promise<void>((done) => endpoint.close(() => done()));
	}
	await client.call("projects.set", { id: projectId, settings: { withoutAsking: { fileWork: true, closeWork: true } } });
	await client.call("conversation.open", { id: worker });
	const startFinish = async (title: string, hold: (number: number) => void) => {
		await closeWork(true);
		const number = filedId(await client.work(worker, "file", { title }));
		said(await client.work(worker, "take", { id: number }));
		const issue = () => widgets().issues.find((one) => one.number === number);
		const before = issue();
		const lastWork = client.results(worker, "work").at(-1).id;
		hold(number);
		await client.call("submit", { id: worker, text: `/tool work ${JSON.stringify({ action: "finish", id: number, text: title })}` });
		await until(`finish held at ${title}`, () => existsSync(`${state}.blocked`));
		const result = () => !client.conversations.get(worker)?.state.busy && client.results(worker, "work").find((item: any) => item.id > lastWork);
		return { number, issue, before, result };
	};
	const restartFinish = async () => {
		await restartAtWrite();
		await client.call("conversation.open", { id: worker });
	};
	const denyResumedFinish = async (run: Awaited<ReturnType<typeof startFinish>>) => {
		const seen = await client.until("the resumed finish asked or answered", () => {
			const approval = client.events.inbox?.items?.find((item: any) => item.projectSwitch === "closeWork" && item.arguments?.id === run.number);
			return approval === undefined ? (run.result() ? { asked: false } : undefined) : { asked: true, id: approval.id };
		});
		assert.equal(run.issue().state, "OPEN", "no close before the person answers");
		if (seen.asked) await client.call("inbox.decide", { id: seen.id, decision: "deny" });
		const result = await client.until("the resumed finish answered", run.result);
		console.log(`    Close work off (asked: ${seen.asked}): ${result.text}`);
		return { asked: seen.asked, result };
	};
	const afterDone = (title: string) => startFinish(title, () => {
		changeStandIn((whole) => { whole.block = { match: `Done.** ${title}`, when: "after" }; });
	});

	const unrecorded = await startFinish("Restart before the first finish intent", (number) => {
		// Keep both gates until gh has drained; a child may still be creating a marker.
		mkdirSync(finishRestartGate);
		writeFileSync(join(finishRestartGate, "number"), String(number));
	});
	await closeWork(false);
	await restartFinish();
	const unadmitted = await denyResumedFinish(unrecorded);
	assert.equal(unadmitted.asked, true);
	refusal(unadmitted.result, /The person declined this action/);
	assert.deepEqual(unrecorded.issue(), unrecorded.before, "without a first finish intent, nothing has been written");
	step("a finish restarted before its first intent still needs approval when Close work is turned off");

	const needsApproval = await afterDone("Restart with Close work off");
	await closeWork(false);
	await restartFinish();
	const notAllowed = await denyResumedFinish(needsApproval);
	assert.equal(needsApproval.issue().state, "OPEN");
	assert.ok(needsApproval.issue().labels.some((label: any) => label.name === "in progress"));
	assert.equal(needsApproval.issue().comments.length, needsApproval.before.comments.length + 1);

	await closeWork(true);
	const newer = await client.work(worker, "finish", { id: needsApproval.number, text: "A different finish call" });
	console.log(`    A different finish call: ${newer.text}`);
	refusal(newer, /it was taken outside the work tool/);
	assert.equal(needsApproval.issue().state, "OPEN");
	assert.equal(needsApproval.issue().comments.length, needsApproval.before.comments.length + 1);
	step("an older Done comment from the same agent does not admit a different finish call");

	const interrupted = await afterDone("Restart with Close work on");
	await restartFinish();
	const retryResult = await client.until("the resumed finish answered", interrupted.result);
	console.log(`    Close work on: ${retryResult.text}`);
	assert.deepEqual(
		{ asked: notAllowed.asked, denied: /The person declined this action/.test(notAllowed.result.text), resumed: !retryResult.isError },
		{ asked: true, denied: true, resumed: true },
	);
	step("a finish restarted after its Done comment asks again when Close work is turned off");
	assert.match(said(retryResult), /^Finished /);
	assert.equal(interrupted.issue().state, "CLOSED");
	assert.ok(!interrupted.issue().labels.some((label: any) => label.name === "in progress"));
	assert.equal(interrupted.issue().comments.length, interrupted.before.comments.length + 1);
	step("a finish restarted after its own Done comment removes the status label and closes without posting twice");

	// Its Done changed on GitHub before the replay, keeping its marker and address: its write recorded no address yet, so
	// changed text is no proof of it, and the replay is told it cannot tell, rather than admitted by it (#1624).
	const changed = await afterDone("Restart after the Done changed");
	changeStandIn((whole) => {
		const done = whole.repos["example/widgets"].issues.find((one: any) => one.number === changed.number).comments.at(-1);
		done.body = done.body.replace("Done.** Restart after the Done changed", "Done.** Restart after the Done changed, and edited");
	});
	const doneUrl = changed.issue().comments.at(-1).url;
	await restartFinish();
	const changedResult = await client.until("the resumed finish answered", changed.result);
	refusal(changedResult, new RegExp(`^pi² could not tell whether GitHub took this \\(commenting on #${changed.number}\\)\\. Look at the repository before trying again\\.$`));
	const changedUnknown = (await client.call("github.unknown", { projectId })).unknown;
	assert.equal(changedUnknown.length, 1);
	await client.call("github.settle", { projectId, intent: changedUnknown[0].intent, happened: true });
	await client.until("settled", () => client.github(projectId)?.unknown?.length === 0);
	assert.equal(changed.issue().state, "OPEN");
	assert.ok(changed.issue().labels.some((label: any) => label.name === "in progress"));
	assert.equal(changed.issue().comments.length, changed.before.comments.length + 1, "nothing posted again");
	assert.deepEqual([changed.issue().comments.at(-1).url, /, and edited\n\n<!-- pi2:[0-9a-f]{16} -->$/.test(changed.issue().comments.at(-1).body)], [doneUrl, true]);
	step("a finish replayed after its Done was changed at the same address and marker is not admitted by it: it cannot tell, and posts nothing again");

	await closeWork(true);
	const outcomes = [];
	for (const [name, method] of [["stop", "abort"], ["archive", "conversation.archive"]] as const) {
		const number = filedId(await client.work(worker, "file", { title: `Finish during ${name}` }));
		said(await client.work(worker, "take", { id: number }));
		const currentIssue = () => widgets().issues.find((one) => one.number === number);
		// Both RPCs wait for the abort to drain. Observe its durable mark before letting the comment's gh return.
		const database = new DatabaseSync(join(home, "session.sqlite"), { readOnly: true });
		const abortMark = database.prepare("SELECT 1 FROM tasks WHERE conversation_id = ? AND kind = ? AND abort_requested = 1 AND status <> 'terminal'");
		let stopped: Promise<unknown> | undefined;
		try {
			changeStandIn((whole) => { whole.block = { name, match: `Done.** Before ${name}`, when: "after" }; });
			await client.call("submit", { id: worker, text: `/tool work ${JSON.stringify({ action: "finish", id: number, text: `Before ${name}` })}` });
			await until(`Done posted before ${name}`, () => existsSync(`${state}.blocked.${name}`));
			assert.equal(currentIssue().state, "OPEN");
			assert.ok(currentIssue().labels.some((label: any) => label.name === "in progress"));
			stopped = client.call(method, { id: worker });
			await until(`${name} has marked the work task for abort`, () => abortMark.get(worker, JSON.stringify(ToolTask.definition.name)) !== undefined);
		} finally {
			database.close();
			writeFileSync(`${state}.release.${name}`, "");
			changeStandIn((whole) => { delete whole.block; });
			await stopped;
		}
		const issue = currentIssue();
		assert.ok(issue.comments.at(-1).body.includes(`**Done.** Before ${name}`));
		outcomes.push({ name, state: issue.state, labels: issue.labels.map((label: any) => label.name) });
	}
	assert.deepEqual(outcomes, [
		{ name: "stop", state: "CLOSED", labels: ["agent"] },
		{ name: "archive", state: "CLOSED", labels: ["agent"] },
	], "Stop and Archive leave an admitted finish to remove its status label and close");
	step("Stop and Archive during a GitHub write let the admitted action finish its remaining steps");

	// ---- The Mac's own request that fails after a write started (#1492)
	// A change whose read-back fails cannot say whether GitHub took it, so the Mac is told to look, with gh's line after it.
	const couldNotTell = "pi² could not tell whether GitHub took this change. Look at the repository before trying again.";
	const unreachable = "GitHub cannot be reached: error connecting to api.github.com";

	// A `work.create` GitHub takes, whose read-back fails.
	changeStandIn((whole) => void (whole.fail = { kind: "unreachable", match: "issue view" }));
	await assert.rejects(client.call("work.create", { projectId, title: "Filed while the read-back fails" }), { message: `${couldNotTell} (${unreachable})` });
	assert.equal(widgets().issues.filter((one) => one.title === "Filed while the read-back fails").length, 1, "GitHub took the issue, and the Mac says it cannot tell");
	changeStandIn((whole) => delete whole.fail);

	// A `work.act` whose note posts, and whose read-back after it fails: held after the comment so that the test can set
	// the failure exactly there.
	changeStandIn((whole) => void (whole.block = { name: "posted", match: "issue comment", when: "after" }));
	const posting = client.call("work.act", { projectId, id: 4, action: "note", text: "Posted before the read-back fails" });
	await until("the note is on the issue", () => existsSync(`${state}.blocked.posted`));
	changeStandIn((whole) => {
		delete whole.block;
		whole.fail = { kind: "unreachable", match: "issue view" };
	});
	writeFileSync(`${state}.release.posted`, "");
	await assert.rejects(posting, { message: `${couldNotTell} (${unreachable})` });
	assert.match(widgets().issues.find((one) => one.number === 4).comments.at(-1).body, /Posted before the read-back fails/, "the note is posted");

	// A failure before any write keeps the words it had, whole.
	await assert.rejects(client.call("work.act", { projectId, id: 4, action: "note", text: "Fails before it writes" }), { message: unreachable });
	changeStandIn((whole) => delete whole.fail);
	assert.ok(!widgets().issues.find((one) => one.number === 4).comments.some((one: any) => one.body.includes("Fails before it writes")), "nothing was written");
	step("a Mac request that fails after a write started says pi² could not tell and to look, with gh's line after; before a write it keeps gh's line alone");

	// ---- Three takes (#1624): X, a take with no address recorded, exactly copied, so it holds at no read; C, the
	// Worker's, five minutes after X; and the person's assignment A, eleven after X, which saw X but not C. The
	// ordinary check gives A's way to C, which it had not seen. Weighing X's first copy as X, C gives way to X and A,
	// having seen X long before, does not: that exception may only add a rival, never clear the ordinary one.
	{
		const at = Date.now(), minutes = (n: number) => new Date(at + n * 60_000).toISOString();
		const xId = "1624000000000a01", cId = "1624000000000a02";
		let three = 0, url = "";
		const xBody = `Taken by Reviewer, in conversation ${reviewer}.\n\n<!-- pi2:${xId} -->`, cBody = `Taken by Worker, in conversation ${worker}.\n\n<!-- pi2:${cId} -->`;
		changeStandIn((whole) => {
			const repo = whole.repos["example/widgets"];
			three = repo.next++;
			url = `https://github.com/example/widgets/issues/${three}`;
			const comments = [
				{ id: "IC_x1624", author: { login: "stand-in" }, body: xBody, createdAt: minutes(-11), url: `${url}#issuecomment-x1624` },
				{ id: "IC_xcopy1624", author: { login: "someone" }, body: xBody, createdAt: minutes(-10), url: `${url}#issuecomment-xcopy1624` },
			];
			repo.issues.push({ number: three, title: "Three takes", body: "Three at once.", state: "OPEN", stateReason: null, labels: [{ name: "backlog" }], url, createdAt: minutes(-12), updatedAt: minutes(-10), closedAt: null, comments, author: { login: "stand-in" } });
		});
		const take = (agentId: string, conversationId: number, body: string, seen: string[], result?: { url: string }) =>
			({ action: "issue.comment" as const, args: { by: { kind: "agent", agentId, conversationId }, number: three, role: "take", body, holder: { agentId, conversationId }, seen }, at, state: "done" as const, ...(result === undefined ? {} : { result }) });
		await offline(async (harness) => {
			await harness.commit(async (tx) => {
				const entry = ((await tx.doc(Github)) as unknown as GithubDoc).projects[projectId]!;
				entry.intents[xId] = { id: xId, ...take(reviewerId, reviewer, xBody, []) };
				entry.intents[cId] = { id: cId, ...take(workerId, worker, cBody, [`${url}#issuecomment-x1624`, `${url}#issuecomment-xcopy1624`], { url: `${url}#issuecomment-c1624` }) };
			}, context);
		});
		const conversationsBefore = (await client.until("the library", () => client.events.library)).conversations.length;
		const logged = calls().length;
		changeStandIn((whole) => void (whole.block = [{ name: "three", match: "Taken by Worker, assigned by the person", when: "before" }]));
		const assigning = client.call("work.act", { projectId, id: three, action: "assign", agentId: workerId });
		assigning.catch(() => {});
		const early = (why: string) => assert.fail(`answered before its claim: ${why}`);
		await Promise.race([hold("three"), assigning.then(() => early("assigned"), (error: Error) => early(error.message))]);
		// C lands after A's first read and before its claim.
		changeStandIn((whole) => {
			delete whole.block;
			whole.repos["example/widgets"].issues.find((one: any) => one.number === three).comments.push({ id: "IC_c1624", author: { login: "stand-in" }, body: cBody, createdAt: minutes(-6), url: `${url}#issuecomment-c1624` });
		});
		letGo("three");
		const assigned = await assigning.then(() => "assigned", (error: Error) => error.message);
		for (const end of ["blocked", "release"]) rmSync(`${state}.${end}.three`);
		const issueNow = widgets().issues.find((one) => one.number === three);
		const writes = calls().slice(logged).filter(({ args }) => args[0] === "issue" && args[1] === "edit");
		assert.equal(assigned, `#${three} is taken by Worker, in sub-chat ${worker}`, "refused in favour of C");
		assert.equal(issueNow.comments.at(-1).body.split("\n\n")[0], "Released: Worker did not take it after all.");
		assert.deepEqual(writes, [], "no status written");
		assert.deepEqual(issueNow.labels.map((label: any) => label.name), ["backlog"]);
		// The sub-chat made before the claim (#596) is put away again, never started.
		await client.until("the sub-chat made for it put away", () => client.events.library.conversations.length === conversationsBefore);
		step("a take with no address, exactly copied, then two later takes: the assignment that saw it but not the other gives way to the other, and starts nothing (#1624)");
	}

	// ---- One work list per repository (15.6, #1694): attaching a repository another project lists is refused in the
	// writing commit, after its last read, with 15.6's words alone, naming no project and changing nothing. The bindings
	// of archived projects count, those of deleted ones do not; a project attaching what it has already makes no second
	// list; and a duplicate an older version left is neither detached nor repaired. On a store of its own, through the
	// one function every path uses (github.attach, an agent's allowed request and its Undo, changes.ts).
	{
		const seam = await Harness.open(await openNodeSqliteStorage(join(home, "attach-seam.sqlite")), { registry: createRegistry(), models: createModels() }, context);
		try {
			const repo = (full: string) => ({ owner: full.split("/")[0]!, name: full.split("/")[1]! });
			const row = (id: string, full: string | null, more: Partial<Project> = {}): Project => ({
				id, name: id, folder, repository: full === null ? null : repo(full), orchestratorId: `${id}-lead`, conversation: null, earlier: [],
				settings: defaultProjectSettings("new"), createdAt: 1, updatedAt: 1, ...more,
			});
			await seam.commit(async (tx) => {
				const rows = (await tx.doc(Projects)).projects;
				for (const one of [
					row("p-new", null), row("p-other", null), row("p-race-a", null), row("p-race-b", null), row("p-busy", null),
					row("p-archived", null, { archivedAt: 2 }), row("p-loose", null, { folder: null }), row("p-held", "Example/Held"),
					row("p-shelved", "example/shelved", { archivedAt: 2 }), row("p-gone", "example/gone", { deletedAt: 2 }),
					row("p-twice-a", "example/twice"), row("p-twice-b", "example/twice"),
				]) rows[one.id] = one;
				(await tx.doc(Work)).projects["p-busy"] = { items: { 1: { id: 1, title: "Open here", state: "open" } }, next: 2 } as never;
			}, context);
			const bindings = async () => Object.fromEntries(Object.entries((await seam.snapshot(Projects, context))!.projects)
				.map(([id, one]) => [id, one.repository === null ? null : `${one.repository.owner}/${one.repository.name}`]));
			const attach = (id: string, full: string | null) => seam.commit((tx) => setRepositoryIn(tx, id, full === null ? null : repo(full)), context);
			const refused = async (id: string, full: string, why = REPOSITORY_HAS_LIST) => {
				const before = await bindings();
				let thrown: unknown;
				await assert.rejects(attach(id, full), (error: Error) => {
					thrown = error;
					return error.message === why;
				}, `${id} attaching ${full}`);
				assert.deepEqual(await bindings(), before, `${id} attaching ${full}: nothing written`);
				return thrown as Error;
			};
			const attached = async (id: string, full: string | null) => {
				await attach(id, full);
				assert.equal((await bindings())[id], full, `${id} attached ${full}`);
			};

			// The gates there were come first, each with its own words, for a repository listed elsewhere too.
			await refused("p-gone", "example/fresh", "Unknown project: p-gone");
			await refused("p-archived", "example/held", PROJECT_ARCHIVED);
			await refused("p-loose", "example/held", "This project has no folder. Give it the repository's folder first.");
			await refused("p-busy", "example/held", "Close or move this project's open work first: #1 “Open here”.");
			// Another project's binding, compared without case; an archived project's counts.
			const listed = await refused("p-new", "example/held");
			for (const full of ["EXAMPLE/HELD", "Example/Held", "example/twice", "example/shelved", "Example/SHELVED"]) await refused("p-new", full);
			// The same refusal on a paired device: its own words, never a stand-in for them. As a device's line gives it: no
			// GitHub write started (the attach only reads the repository first), and a request the devices' log records.
			assert.deepEqual(deviceRequestRefusal("github.attach", listed, false, true), { error: REPOSITORY_HAS_LIST });
			assert.deepEqual(Object.keys(listed), [], "the refusal carries nothing but its words");
			// A deleted project's binding is let go; then a changed binding is checked as a new one is, and a project's own
			// repository again, in another case, is no second list.
			await attached("p-new", "example/gone");
			await refused("p-new", "Example/Held");
			await attached("p-new", "Example/Gone");
			await attached("p-new", "example/fresh");
			await attached("p-held", "example/held");
			await refused("p-other", "example/fresh");
			await attached("p-other", "example/gone");
			// A duplicate left by an older version: each may attach its own again and is left bound, the other too; neither
			// lets a third in, nor changes to a repository listed elsewhere; detaching one leaves the other's list.
			await attached("p-twice-a", "example/twice");
			await attached("p-twice-b", "Example/Twice");
			assert.deepEqual([(await bindings())["p-twice-a"], (await bindings())["p-twice-b"]], ["example/twice", "Example/Twice"], "both still bound");
			await refused("p-twice-a", "example/held");
			await attached("p-twice-b", null);
			await refused("p-other", "example/twice");
			await attached("p-twice-a", null);
			await attached("p-other", "example/twice");
			// Two attaches at once of one repository: the commit that comes second sees the first.
			const both = await Promise.allSettled([attach("p-race-a", "example/race"), attach("p-race-b", "Example/Race")]);
			assert.deepEqual(both.map((one) => one.status).sort(), ["fulfilled", "rejected"], "one of two");
			assert.equal((both.find((one) => one.status === "rejected") as PromiseRejectedResult).reason.message, REPOSITORY_HAS_LIST);
			const now = await bindings();
			assert.deepEqual(Object.values(now).filter((full) => full?.toLowerCase() === "example/race").length, 1, "one list");
			assert.deepEqual(now, {
				...now, "p-new": "example/fresh", "p-other": "example/twice", "p-held": "example/held", "p-shelved": "example/shelved", "p-gone": "example/gone",
				"p-twice-a": null, "p-twice-b": null, "p-busy": null, "p-archived": null, "p-loose": null,
			}, "every other binding as it was left");
			step("one work list per repository, in the attach's commit: gates first, then another project's binding, archived too and in any case, refused in 15.6's words alone, the same on a device; a deleted one's let go; a changed binding checked; a project's own again allowed; an older duplicate left as it is; of two at once, one (#1694)");
		} finally {
			await seam.close(context);
		}
	}

	// ---- The same through github.attach, from a clone's origin and by name. Then the duplicate an older version could
	// leave, made in the store as such a version left it (#1694's second part): two flat projects already attached to one
	// repository, whose takes of one issue at once could both be told they hold it (#1377). Neither makes a new claim,
	// take or assignment, there: refused in 15.6's words before anything is written on GitHub, and before the backend
	// reads anything for the claim (the work tool's take reads the issue once first, its own `show`), and again in the
	// commit that records the claim; what either holds already stays its holder's, and a detach lifts it.
	{
		const sharedName = "example/shared";
		changeStandIn((whole) => {
			for (const name of [sharedName, "example/race"]) whole.repos[name] = empty();
		});
		assert.deepEqual(client.events.teams, { event: "teams", preview: false, projects: {} }, "the flat path: teams are off");
		const clone = (name: string) => {
			const at = join(ghFolder, name);
			mkdirSync(at);
			const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: at, stdio: "pipe" });
			git("init", "-q", "-b", "main");
			// A first commit, so that an assignment's worktree can be made from it.
			git("commit", "-q", "--allow-empty", "-m", "first");
			git("remote", "add", "origin", "https://github.com/example/shared.git");
			return realpathSync(at);
		};
		const made: string[] = [], deleted: string[] = [];
		// Each project's orchestrator's conversation, which an assignment's sub-chat is made under.
		const leads = new Map<string, number>();
		const make = async (name: string, at: string) => {
			const { id, conversation }: { id: string; conversation: number } = await client.call("projects.create", { folder: at, name });
			made.push(id);
			leads.set(id, conversation);
			return id;
		};
		const attachOf = (projectId: string, repository?: string) => client.call("github.attach", { projectId, ...(repository === undefined ? {} : { repository }) });
		const hasList = (error: Error) => error.message === REPOSITORY_HAS_LIST;
		const boundTo = (id: string, full: string | null) => client.until(`project ${id} attached to ${full}`, () => {
			const found = client.events.projects?.projects?.find((one: any) => one.id === id);
			return found !== undefined && (found.repository === null ? null : `${found.repository.owner}/${found.repository.name}`) === full && found;
		});
		const aFolder = clone("shared-a"), bFolder = clone("shared-b");
		const aId = await make("Shared A", aFolder), bId = await make("Shared B", bFolder);
		assert.deepEqual((await attachOf(aId)).repository, { owner: "example", name: "shared" });
		await client.until("Shared A listed", () => client.github(aId)?.state === "ok");
		const writesBefore = calls().filter(({ args }) => args[0] === "label" || args[1] === "comment" || args[1] === "create" || args[1] === "edit").length;
		await assert.rejects(attachOf(bId), hasList, "from its origin, a clone of the same repository");
		await assert.rejects(attachOf(bId, "Example/SHARED"), hasList, "by name, in another case");
		await boundTo(bId, null);
		assert.equal(client.github(bId), undefined, "Shared B lists nothing");
		// A changed binding is checked as a new one is.
		await attachOf(bId, "example/other");
		await boundTo(bId, "example/other");
		await assert.rejects(attachOf(bId, sharedName), hasList, "changed to a listed repository");
		await boundTo(bId, "example/other");
		await client.call("github.detach", { projectId: bId });
		await boundTo(bId, null);
		// An archived project's binding counts.
		await client.call("projects.archive", { id: aId });
		await assert.rejects(attachOf(bId), hasList, "Shared A archived");
		await client.call("projects.unarchive", { id: aId });
		await boundTo(aId, sharedName);
		// Two attaches at once: one list. The winner attaching its own again is no second list; once it is deleted, the
		// other may attach it.
		const raceFolders = ["race-c", "race-d"].map((name) => {
			mkdirSync(join(ghFolder, name));
			return realpathSync(join(ghFolder, name));
		});
		const racers = [await make("Race C", raceFolders[0]!), await make("Race D", raceFolders[1]!)];
		const both = await Promise.allSettled([attachOf(racers[0]!, "example/race"), attachOf(racers[1]!, "Example/Race")]);
		assert.deepEqual(both.map((one) => one.status).sort(), ["fulfilled", "rejected"], "one of two attaches at once");
		const won = both.findIndex((one) => one.status === "fulfilled");
		assert.equal((both[1 - won] as PromiseRejectedResult).reason.message, REPOSITORY_HAS_LIST);
		const [winner, loser] = [racers[won]!, racers[1 - won]!];
		await boundTo(winner, "example/race");
		await boundTo(loser, null);
		assert.deepEqual((await attachOf(winner, "EXAMPLE/race")).repository, { owner: "example", name: "race" }, "its own again");
		await client.call("projects.delete", { id: winner });
		deleted.push(winner);
		assert.deepEqual((await attachOf(loser, "example/race")).repository, { owner: "example", name: "race" }, "a deleted project's list let go");
		assert.equal(calls().filter(({ args }) => args[0] === "label" || args[1] === "comment" || args[1] === "create" || args[1] === "edit").length, writesBefore, "no write to GitHub");
		step("github.attach: a second project's attach of a listed repository, from a clone's origin or by name in another case, changed to from another, or listed by an archived project, is refused in 15.6's words; of two at once, one; its own again allowed; a deleted project's let go (#1694)");

		// The duplicate an older version could leave, or a restored store bring back: Shared B bound to example/shared too,
		// as no attach can bind it now. A feature of the test's own binds it in the running engine's store, as such a version
		// left it, so that it can land between a take's first check and its claim's commit.
		const bindTwice = join(ghFolder, "bind-twice");
		const bindPreload = join(ghFolder, "bind-twice.mjs");
		const srcOf = (name: string) => JSON.stringify(pathToFileURL(join(import.meta.dirname, "..", "src", name)).href);
		writeFileSync(bindPreload, `
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { FEATURES } from ${srcOf("features.ts")};
import { Projects, reloadProjects } from ${srcOf("projects.ts")};
FEATURES.push((_host, engine) => ({ start: async () => {
  setInterval(async () => {
    if (!existsSync(${JSON.stringify(bindTwice)})) return;
    const { projectId, repository } = JSON.parse(readFileSync(${JSON.stringify(bindTwice)}, 'utf8'));
    rmSync(${JSON.stringify(bindTwice)});
    let said = '';
    try {
      await engine.harness().commit(async (tx) => { (await tx.doc(Projects)).projects[projectId].repository = repository; }, engine.context());
      await reloadProjects();
    } catch (error) { said = String(error); }
    writeFileSync(${JSON.stringify(`${bindTwice}.done`)}, said);
  }, 10).unref();
} }));`);
		reviewFixture = pathToFileURL(bindPreload).href;
		await offline(async () => {});
		reviewFixture = undefined;
		const bindInStore = async (projectId: string, repository: { owner: string; name: string }) => {
			rmSync(`${bindTwice}.done`, { force: true });
			writeFileSync(`${bindTwice}.next`, JSON.stringify({ projectId, repository }));
			renameSync(`${bindTwice}.next`, bindTwice);
			await until("the binding made in the store", () => existsSync(`${bindTwice}.done`));
			assert.equal(readFileSync(`${bindTwice}.done`, "utf8"), "", "bound in the store");
		};
		type Side = { projectId: string; folder: string; agent: string; agentId: string; conversation: number; lead: number };
		const sides: Side[] = [];
		for (const [projectId, at, agent] of [[aId, aFolder, "Smith"], [bId, bFolder, "Jones"]] as const) {
			const { id: agentId } = await client.call("projects.addAgent", { projectId, agent: { name: agent, access: "full", model: demo } });
			const { id: conversation } = await client.call("conversation.create", { agentId });
			await client.call("conversation.open", { id: conversation });
			await client.call("conversation.open", { id: leads.get(projectId)! });
			sides.push({ projectId, folder: at, agent, agentId, conversation, lead: leads.get(projectId)! });
		}
		const [a, b] = sides as [Side, Side];
		assert.notEqual(a.folder, b.folder);
		const newIssue = (title: string, name = sharedName) => {
			let number = 0;
			changeStandIn((whole) => {
				const repo = whole.repos[name];
				number = repo.next++;
				const at = new Date().toISOString();
				repo.issues.push({ number, title, body: "One repository, two projects.", state: "OPEN", stateReason: null, labels: [{ name: "backlog" }], url: `https://github.com/${name}/issues/${number}`, createdAt: at, updatedAt: at, closedAt: null, comments: [], author: { login: "stand-in" } });
			});
			return number;
		};
		const issueOf = (number: number) => repos()[sharedName]!.issues.find((one) => one.number === number);
		const postedOn = (number: number) => issueOf(number).comments.map((comment: any) => comment.body.split("\n\n")[1]);
		const claimOf = (side: Side) => `Taken by ${side.agent}, in conversation ${side.conversation}.`;
		const writesSince = (logged: number) => calls().slice(logged).filter(({ args }) => args[0] === "label" || (["issue", "pr"].includes(args[0]!) && ["comment", "edit", "create", "close", "reopen", "merge"].includes(args[1]!)));
		const refusedShared = (tool: { isError: boolean; text: string }, what: string) => assert.deepEqual([tool.isError, tool.text], [true, REPOSITORY_HAS_LIST], what);
		const holderIn = async (side: Side, number: number) => (await client.call("github.show", { projectId: side.projectId, number })).item.takenBy;
		const held = newIssue("Held before"), number = newIssue("Shared work");

		// Before the duplicate: Shared A alone lists it, and Smith takes one issue.
		await client.call("github.refresh", { projectId: aId });
		await client.until("Shared A listed", () => client.github(aId)?.state === "ok");
		assert.equal(said(await client.work(a.conversation, "take", { id: held })), `Took #${held} “Held before”: in progress, held by you.`);
		// And a start Shared A's limit holds back: its card waits under Needs you (#464), for Start Anyway after the duplicate.
		const limited = newIssue("Held by a limit");
		await client.until("Shared A's spending counted", () => client.events.usage?.projects?.find((row: any) => row.id === aId && row.today.cost >= 0.01));
		await client.call("projects.set", { id: aId, settings: { limits: { planShare: null, dailySpend: 0.01 } } });
		refusal(await client.work(a.lead, "assign", { id: limited, agent: a.agent }), /^Not started: the project has spent \$/);
		const limitCards = () => (client.events.needs?.items ?? []).filter((item: any) => item.kind === "limit" && item.projectId === aId);
		const limitCard = await client.until("Shared A's limit card", () => limitCards()[0]);
		assert.deepEqual(postedOn(limited), [], "nothing claimed for a start held back");

		// The duplicate made while Smith's take of the other is past its first check, at the backend's read of the issue
		// (the tool's own read is the first): the commit that records the claim refuses it, and nothing is posted.
		rmSync(finishGate, { recursive: true, force: true });
		mkdirSync(finishGate);
		writeFileSync(join(finishGate, "number"), String(number));
		let logged = calls().length;
		const late = client.work(a.conversation, "take", { id: number });
		late.catch(() => {});
		try {
			await Promise.race([
				until("Smith's take past its first check, at the backend's read", () => existsSync(join(finishGate, "second"))),
				late.then((answer) => assert.fail(`answered before the backend's read: ${answer.text}`)),
			]);
			await bindInStore(bId, { owner: "example", name: "shared" });
		} finally {
			writeFileSync(join(finishGate, "go"), "");
		}
		refusedShared(await late, "refused in the claim's commit");
		rmSync(finishGate, { recursive: true, force: true });
		assert.deepEqual(writesSince(logged), [], "nothing written");
		assert.deepEqual(postedOn(number), [], "no claim posted");
		await boundTo(bId, sharedName);
		await boundTo(aId, sharedName);
		await client.call("github.refresh", { projectId: bId });
		await client.until("Shared B listed", () => client.github(bId)?.state === "ok");
		// Left as it is: each attaches its own again, and a third is still refused.
		assert.deepEqual((await attachOf(aId)).repository, { owner: "example", name: "shared" }, "Shared A attaches its own again");
		await assert.rejects(attachOf(loser, sharedName), hasList, "a third project");
		step("an older duplicate binding made while a take is past its first check: the commit that records its claim refuses it in 15.6's words, and nothing is posted (#1694)");

		// Two takes of one issue at once, both after the duplicate (#1377). Each claim is held by the stand-in before it
		// could reach GitHub; each wait ends with its take's answer as well, so that neither waits for a claim never made.
		logged = calls().length;
		const claimNames = ["shared-a", "shared-b"];
		changeStandIn((whole) => void (whole.block = sides.map((side, i) => ({ name: claimNames[i], match: claimOf(side), when: "before" }))));
		const answered = new Set<number>();
		const takes = sides.map((side, i) => client.work(side.conversation, "take", { id: number }).finally(() => answered.add(i)));
		for (const take of takes) take.catch(() => {});
		let claimsHeld: (string | null)[] = [];
		try {
			claimsHeld = await Promise.all(sides.map((side, i) => until(`${side.agent}'s claim held, or its answer`, () => {
				const blocked = `${state}.blocked.${claimNames[i]}`;
				return existsSync(blocked) ? heldRun(blocked) : answered.has(i) ? null : undefined;
			})));
		} finally {
			changeStandIn((whole) => delete whole.block);
			for (const name of claimNames) letGo(name);
		}
		const answers = await Promise.all(takes);
		for (const name of claimNames) for (const end of ["blocked", "release"]) rmSync(`${state}.${end}.${name}`, { force: true });
		assert.deepEqual(claimsHeld, [null, null], "neither claim reached GitHub");
		for (const [i, answer] of answers.entries()) refusedShared(answer, `${sides[i]!.agent}'s take`);
		// Each read the issue once, the tool's own read, and its take read nothing more: no holder of the other's named.
		const views = calls().slice(logged).filter(({ args }) => args[0] === "issue" && args[1] === "view" && args[2] === String(number));
		assert.deepEqual(sides.map((side) => views.filter(({ cwd }) => cwd === side.folder).length), [1, 1], "one read each, before the refusal");
		assert.deepEqual(writesSince(logged), [], "nothing written");
		assert.deepEqual(postedOn(number), [], "no claim posted");
		for (const side of sides) assert.equal(await holderIn(side, number), null, `${side.agent}'s project names no holder`);
		step("an older duplicate binding: of two takes of one issue at once, neither is posted, both are refused in 15.6's words, and neither project names a holder (#1377, #1694)");

		// Assignments, by an orchestrator and by the person, in the project's folder and in a worktree, past Shared A's limit,
		// and of an item Smith holds: refused alike, before the item is read, so that no holder is named, and before a
		// sub-chat, a worktree or a limit's card is made, even for a moment: a sub-chat made and put away again stays in the
		// store, marked deleted, which is looked at once the engine is stopped below.
		logged = calls().length;
		const conversationsNow = () => client.events.library.conversations.length;
		const conversationsBefore = await client.until("the library", () => client.events.library && conversationsNow());
		refusedShared(await client.work(a.lead, "assign", { id: number, agent: a.agent, worktree: false }), "Shared A's orchestrator assigning");
		await assert.rejects(client.call("work.act", { projectId: aId, id: number, action: "assign", agentId: a.agentId, worktree: false }), hasList, "the person assigning in Shared A");
		await assert.rejects(client.call("work.act", { projectId: bId, id: number, action: "assign", agentId: b.agentId }), hasList, "the person assigning in Shared B, with a worktree");
		refusedShared(await client.work(a.lead, "assign", { id: number, agent: a.agent }), "Shared A's orchestrator assigning past its limit, with a worktree");
		await assert.rejects(client.call("work.act", { projectId: aId, id: number, action: "assign", agentId: a.agentId }), hasList, "the person assigning past Shared A's limit, with a worktree");
		refusedShared(await client.work(a.lead, "assign", { id: held, agent: a.agent }), "Shared A's orchestrator assigning what Smith holds");
		await assert.rejects(client.call("work.act", { projectId: aId, id: held, action: "assign", agentId: a.agentId }), hasList, "the person assigning what Smith holds");
		await assert.rejects(client.call("work.act", { projectId: bId, id: held, action: "assign", agentId: b.agentId, worktree: false }), hasList, "the person assigning in Shared B what Smith holds");
		// Start Anyway on the card held back before the duplicate: refused in the card's commit, so the card stays waiting.
		await assert.rejects(client.call("needs.answer", { id: limitCard.id, answer: { kind: "limit", start: true } }), hasList, "Start Anyway");
		assert.deepEqual(limitCards().map((card: any) => card.id), [limitCard.id], "no card made, and the one held back still waits");
		assert.deepEqual(calls().slice(logged).filter(({ args }) => args[0] === "issue" && args[1] === "view").map(({ args }) => args[2]), [], "no issue read");
		await client.until("no sub-chat left", () => conversationsNow() === conversationsBefore);
		const gitOut = (at: string, ...args: string[]) => execFileSync("git", args, { cwd: at, stdio: "pipe" }).toString();
		for (const side of sides) {
			assert.deepEqual(gitOut(side.folder, "branch", "--list", "--format=%(refname:short)").trim().split("\n"), ["main"], `${side.agent}'s folder: no branch left`);
			assert.equal(gitOut(side.folder, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length, 1, `${side.agent}'s folder: no worktree left`);
		}
		assert.deepEqual(writesSince(logged), [], "nothing written");
		assert.deepEqual([number, limited].map(postedOn), [[], []], "no claim posted");
		assert.deepEqual(postedOn(held), [claimOf(a)], "Smith's claim alone");
		for (const side of sides) assert.equal(await holderIn(side, number), null, `${side.agent}'s project names no holder`);
		// The card left unstarted, and the limit lifted, for what follows.
		await client.call("needs.answer", { id: limitCard.id, answer: { kind: "limit", start: false } });
		await client.until("the card answered", () => limitCards().length === 0);
		await client.call("projects.set", { id: aId, settings: { limits: { dailySpend: null } } });
		step("an older duplicate binding: an orchestrator's and the person's assignments, with a worktree or without, past a limit or of an item held, and Start Anyway on a card held back before, are refused in 15.6's words before the item is read, with nothing posted and no sub-chat, worktree or card made (#1694)");

		// What is held already stays its holder's: a note, and a release, which posts as before. Taking it again is a new
		// claim. An archived project's binding counts; a detach lets the other claim again.
		said(await client.work(a.conversation, "note", { id: held, text: "Still mine." }));
		assert.equal(said(await client.work(a.conversation, "release", { id: held })), `Released #${held} “Held before”: open, held by nobody.`);
		assert.deepEqual(postedOn(held), [claimOf(a), "Still mine.", "Released: Smith no longer works on it."]);
		assert.deepEqual(issueOf(held).labels.map((label: any) => label.name).sort(), ["agent", "backlog"]);
		refusedShared(await client.work(a.conversation, "take", { id: held }), "taking it again");
		await client.call("projects.archive", { id: bId });
		refusedShared(await client.work(a.conversation, "take", { id: number }), "Shared B archived");
		await client.call("projects.unarchive", { id: bId });
		await client.call("github.detach", { projectId: bId });
		await boundTo(bId, null);
		assert.equal(said(await client.work(a.conversation, "take", { id: number })), `Took #${number} “Shared work”: in progress, held by you.`);
		assert.deepEqual(postedOn(number), [claimOf(a)]);
		assert.deepEqual(await holderIn(a, number), { agentId: a.agentId, conversationId: a.conversation });
		step("an older duplicate binding: what is held stays its holder's to note and release, taking again is refused, an archived project's binding counts, and a detach lets the other claim again (#1694)");
		// No assignment here started, so neither orchestrator has a sub-chat, not even one put away again.
		await offline(async (harness) => {
			const conversations = Object.entries((await harness.snapshot(Library, context))?.conversations ?? {});
			assert.deepEqual(conversations.filter(([, meta]) => meta.parent === a.lead || meta.parent === b.lead).map(([id]) => id), [], "no sub-chat was ever made");
		});
		step("an older duplicate binding: no refused assignment made a sub-chat, even for a moment (#1694)");

		// A claim the call recorded already, run again after a restart, is no new claim, unless GitHub refused it (3.11, #1694).
		// Smith's take is held by the stand-in at a step of its own while Shared A alone lists the repository; the engine is
		// killed there, and started again on a store where Shared B lists it too, as a restored store could bring it back. The
		// same call, run again, finds what it recorded. Listing reads fail meanwhile: the engine's own look once it is ready
		// waits on one, so only the call run again settles the claim it left, in the state the store held at the restart.
		for (const id of [a.conversation, b.conversation]) await client.call("conversation.open", { id });
		const takeAcrossRestart = async (n: number, hold: () => Promise<unknown>, settle: (claim: Intent) => void) => {
			const prompt = `/tool work ${JSON.stringify({ action: "take", id: n })}`;
			await client.call("submit", { id: a.conversation, text: prompt });
			await hold();
			const logged = calls().length;
			await restartAtWrite(async () => {
				changeStandIn((whole) => void (whole.fail = { kind: "unreachable", match: `issue list --repo ${sharedName}` }));
				await inStore((harness) => harness.commit(async (tx) => {
					const claims = Object.values(((await tx.doc(Github)) as unknown as GithubDoc).projects[aId]?.intents ?? {})
						.filter((one) => one.action === "issue.comment" && one.args.role === "take" && one.args.number === n);
					assert.equal(claims.length, 1, `one claim of #${n} recorded`);
					settle(claims[0]!);
					(await tx.doc(Projects)).projects[bId]!.repository = { owner: "example", name: "shared" };
				}, context));
			});
			for (const id of [a.conversation, b.conversation]) await client.call("conversation.open", { id });
			// Its answer is the work result after its own prompt: the take of `n` was asked once.
			const answer = await client.until(`the take of #${n} run again`, () => {
				const conversation = client.conversations.get(a.conversation);
				const items: any[] = conversation?.items ?? [];
				const asked = items.findLastIndex((item) => item.kind === "user" && item.text === prompt);
				return !conversation?.state.busy && asked >= 0 && items.slice(asked + 1).find((item) => item.kind === "tool" && item.name === "work");
			});
			changeStandIn((whole) => delete whole.fail);
			await boundTo(bId, sharedName);
			return { answer, logged };
		};
		const heldAt = (what: string, name = "") => until(`Smith's take held ${what}`, () => existsSync(`${state}.blocked${name}`));
		const postedSince = (logged: number) => writesSince(logged).filter(({ args }) => args[1] === "comment");
		const smithHolds = { agentId: a.agentId, conversationId: a.conversation };

		// Pending: its claim posted, and the engine killed before it was marked. Found, not posted again, and the take ends.
		const pendingN = newIssue("Claimed before a restart");
		changeStandIn((whole) => void (whole.block = { match: claimOf(a), when: "after" }));
		const pending = await takeAcrossRestart(pendingN, () => heldAt("after its claim"), (claim) => assert.equal(claim.state, "pending", "the claim pending at the restart"));
		assert.equal(said(pending.answer), `Took #${pendingN} “Claimed before a restart”: in progress, held by you.`);
		assert.deepEqual([postedOn(pendingN), postedSince(pending.logged)], [[claimOf(a)], []], "posted once, before the restart");
		assert.deepEqual(await holderIn(a, pendingN), smithHolds);
		// Another call is a new claim, Smith's of another issue and Jones's of this one: refused while both lists stand.
		const another = newIssue("Not claimed by the call run again");
		logged = calls().length;
		refusedShared(await client.work(a.conversation, "take", { id: another }), "another call of Smith's");
		refusedShared(await client.work(b.conversation, "take", { id: pendingN }), "Jones's take of what Smith holds");
		assert.deepEqual([writesSince(logged), postedOn(another), postedOn(pendingN)], [[], [], [claimOf(a)]], "nothing written");
		step("an older duplicate binding: a take's claim posted and pending at a restart is found by the same call run again, not refused or posted again; another call is refused (#1694)");

		// Done: its claim marked, and the engine killed at the take's next step, its read back of the issue.
		await client.call("github.detach", { projectId: bId });
		await boundTo(bId, null);
		const doneN = newIssue("Claim marked before a restart");
		changeStandIn((whole) => void (whole.block = [{ name: "claimed", match: claimOf(a), when: "after" }]));
		const done = await takeAcrossRestart(doneN, async () => {
			await heldAt("after its claim", ".claimed");
			changeStandIn((whole) => void (whole.block = { match: `issue view ${doneN} --repo ${sharedName}`, when: "before" }));
			writeFileSync(`${state}.release.claimed`, "");
			await heldAt("at its read back");
			for (const end of ["blocked", "release"]) rmSync(`${state}.${end}.claimed`, { force: true });
		}, (claim) => assert.equal(claim.state, "done", "the claim marked done before the restart"));
		assert.equal(said(done.answer), `Took #${doneN} “Claim marked before a restart”: in progress, held by you.`);
		assert.deepEqual([postedOn(doneN), postedSince(done.logged)], [[claimOf(a)], []], "posted once, before the restart");
		assert.deepEqual(await holderIn(a, doneN), smithHolds);
		step("an older duplicate binding: a take's claim marked done before a restart goes on in the same call run again, not refused or posted again (#1694)");

		// Failed: GitHub refused the claim, as `run` marks a refused write, and the engine was gone before the call answered.
		// No command the stand-in holds falls between that mark and the answer, so the store is given it while the engine is
		// down, in place of a claim held before it was sent. Run again, the call's claim is a new one, and refused.
		await client.call("github.detach", { projectId: bId });
		await boundTo(bId, null);
		const failedN = newIssue("Claim refused before a restart");
		changeStandIn((whole) => void (whole.block = { match: claimOf(a), when: "before" }));
		const failed = await takeAcrossRestart(failedN, () => heldAt("before its claim"), (claim) => {
			assert.equal(claim.state, "pending", "the claim pending, never sent");
			Object.assign(claim, { state: "failed", result: { error: "GitHub refused the comment." } });
		});
		refusedShared(failed.answer, "the same call run again after its claim failed");
		assert.deepEqual([writesSince(failed.logged), postedOn(failedN)], [[], []], "nothing written");
		assert.equal(await holderIn(a, failedN), null);
		step("an older duplicate binding: a take's claim GitHub refused is a new claim when the same call runs again after a restart, refused with nothing posted (#1694)");

		// The person's assignment and Start Anyway while the project's repository changes under them (#1694). Drift C lists
		// example/drift-x and asks there; while the backend reads the issue, or once the claim is posted, Drift C is moved to
		// example/drift-y and Drift D attaches example/drift-x, each through github.attach. One list per repository holds
		// throughout, so only the repository the call began on can stop it: the claim's commit and the start's check it, the
		// person's as an agent's, so that nothing is posted on the list Drift D has now and no sub-chat starts.
		{
			const [xName, yName] = ["example/drift-x", "example/drift-y"];
			changeStandIn((whole) => {
				for (const name of [xName, yName]) whole.repos[name] = empty();
			});
			const cId = await make("Drift C", clone("drift-c")), dId = await make("Drift D", clone("drift-d"));
			const cLead = leads.get(cId)!;
			await client.call("conversation.open", { id: cLead });
			assert.deepEqual((await attachOf(cId, xName)).repository, { owner: "example", name: "drift-x" });
			const { id: drifter } = await client.call("projects.addAgent", { projectId: cId, agent: { name: "Drifter", access: "full", model: demo } });
			const drift = async () => {
				assert.deepEqual((await attachOf(cId, yName)).repository, { owner: "example", name: "drift-y" }, "Drift C moved");
				assert.deepEqual((await attachOf(dId, xName)).repository, { owner: "example", name: "drift-x" }, "Drift D attached what Drift C had");
			};
			const back = async () => {
				await client.call("github.detach", { projectId: dId });
				await attachOf(cId, xName);
				await boundTo(dId, null);
				await boundTo(cId, xName);
			};
			// What GitHub shows of an issue: its comments' words, without the agent's line and the marker, and its labels.
			const shown = (name: string, n: number) => {
				const issue = repos()[name]!.issues.find((one) => one.number === n);
				return issue === undefined ? null : {
					comments: issue.comments.map((comment: any) => comment.body.split("\n\n").find((part: string) => !part.startsWith("*From ") && !part.startsWith("<!-- pi2:"))),
					labels: issue.labels.map((label: any) => label.name).sort(),
				};
			};
			const issueWrites = (logged: number) => writesSince(logged).filter(({ args }) => args[0] !== "label");
			const subChats = () => client.events.library.conversations.filter((row: any) => row.parent === cLead).length;
			const gateAt = (n: number) => {
				rmSync(finishGate, { recursive: true, force: true });
				mkdirSync(finishGate);
				writeFileSync(join(finishGate, "number"), String(n));
			};
			/** Moves the repositories while `asked` is held at the backend's read of the issue (the second; work's own is the first). */
			const atRead = async (asked: Promise<unknown>, what: string) => {
				asked.catch(() => {});
				try {
					await Promise.race([
						until(`${what} at the backend's read`, () => existsSync(join(finishGate, "second"))),
						asked.then((answer) => assert.fail(`${what} answered before the backend's read: ${JSON.stringify(answer)}`), (error: Error) => assert.fail(`${what} refused before the backend's read: ${error.message}`)),
					]);
					await drift();
				} finally {
					writeFileSync(join(finishGate, "go"), "");
				}
				const answer = await asked.then(() => "answered", (error: Error) => error.message);
				rmSync(finishGate, { recursive: true, force: true });
				return answer;
			};
			const outcomes: Record<string, unknown> = {};
			const expected: Record<string, unknown> = {};
			const untouched = { comments: [], labels: ["backlog"] };

			// The person's assignment, moved at the backend's read: refused in the claim's commit, before anything is posted.
			const atClaim = newIssue("Assigned as it moves", xName);
			gateAt(atClaim);
			let logged = calls().length;
			const person = await atRead(client.call("work.act", { projectId: cId, id: atClaim, action: "assign", agentId: drifter, worktree: false }), "the person's assignment");
			outcomes.atClaim = { answer: person, x: shown(xName, atClaim), y: shown(yName, atClaim), writes: issueWrites(logged).length, subChats: subChats() };
			expected.atClaim = { answer: PERMISSION_CHANGED, x: untouched, y: null, writes: 0, subChats: 0 };
			await back();

			// Moved once its claim is posted on example/drift-x, while that was still Drift C's: the start's check refuses it,
			// so no sub-chat starts, and the claim is let go where it was posted, as a start refused for any reason is.
			const atStart = newIssue("Moved before its start", xName);
			const claimed = "Taken by Drifter, assigned by the person.";
			changeStandIn((whole) => void (whole.block = [{ name: "drift", match: claimed, when: "after" }]));
			const late = client.call("work.act", { projectId: cId, id: atStart, action: "assign", agentId: drifter, worktree: false });
			late.catch(() => {});
			try {
				await Promise.race([
					until("the claim posted and held", () => existsSync(`${state}.blocked.drift`)),
					late.then(() => assert.fail("answered before its claim"), (error: Error) => assert.fail(`refused before its claim: ${error.message}`)),
				]);
				changeStandIn((whole) => delete whole.block);
				await drift();
			} finally {
				changeStandIn((whole) => delete whole.block);
				letGo("drift");
			}
			const started = await late.then(() => "answered", (error: Error) => error.message);
			for (const end of ["blocked", "release"]) rmSync(`${state}.${end}.drift`, { force: true });
			outcomes.atStart = { answer: started, x: shown(xName, atStart), y: shown(yName, atStart), subChats: subChats() };
			expected.atStart = { answer: PERMISSION_CHANGED, x: { comments: [claimed, "Released: Drifter could not be started."], labels: ["backlog"] }, y: null, subChats: 0 };
			await back();

			// Start Anyway on a card the limit held back while Drift C listed example/drift-x, moved at the backend's read.
			const anyway = newIssue("Started anyway as it moves", xName);
			await client.work(cLead, "list");
			await client.until("Drift C's spending counted", () => client.events.usage?.projects?.find((row: any) => row.id === cId && row.today.cost >= 0.01));
			await client.call("projects.set", { id: cId, settings: { limits: { planShare: null, dailySpend: 0.01 } } });
			gateAt(anyway);
			refusal(await client.work(cLead, "assign", { id: anyway, agent: "Drifter" }), /^Not started: the project has spent \$/);
			const cards = () => (client.events.needs?.items ?? []).filter((item: any) => item.kind === "limit" && item.projectId === cId);
			const card = await client.until("Drift C's limit card", () => cards()[0]);
			logged = calls().length;
			const answer = await atRead(client.call("needs.answer", { id: card.id, answer: { kind: "limit", start: true } }), "Start Anyway");
			// Moved after the card's commit, which took the card as allowed: the claim's commit refuses, so the card is gone, not
			// left waiting to be started or left as when the list changed before that commit (below), and Leave It finds nothing.
			// Drift D, whose list has example/drift-x now, shows the issue unheld.
			const writes = issueWrites(logged).length;
			const cardNow = cards().some((item: any) => item.id === card.id) ? "waiting" : "gone";
			const leave = await client.call("needs.answer", { id: card.id, answer: { kind: "limit", start: false } }).then(() => "left", (error: Error) => error.message);
			const { state: onDState, takenBy: onDHolder } = (await client.call("github.show", { projectId: dId, number: anyway })).item;
			outcomes.anyway = { answer, card: cardNow, leave, x: shown(xName, anyway), y: shown(yName, anyway), onD: { state: onDState, takenBy: onDHolder }, writes, subChats: subChats() };
			expected.anyway = { answer: PERMISSION_CHANGED, card: "gone", leave: GONE, x: untouched, y: null, onD: { state: "open", takenBy: null }, writes: 0, subChats: 0 };
			await client.call("projects.set", { id: cId, settings: { limits: { dailySpend: null } } });
			await back();

			assert.deepEqual(outcomes, expected, "each refused with the project's permission changed, nothing posted on the list that has the repository now, and no sub-chat");
			await offline(async (harness) => {
				const conversations = Object.values((await harness.snapshot(Library, context))?.conversations ?? {});
				assert.deepEqual(conversations.filter((meta) => meta.parent === cLead).length, 0, "no sub-chat was ever made");
				const needs = await harness.snapshot(Needs, context);
				assert.equal([...Object.values(needs?.items ?? {}), ...Object.values(needs?.registeredItems ?? {})].some((need) => need.id === card.id), false, "the late Start Anyway's card is not kept");
				const lines = ((await harness.snapshot(Projects, context))?.news[cId] ?? []).filter((item) => item.kind === "limit" && (item.ref === card.id || item.ref === String(anyway))).map((item) => item.text);
				assert.match(lines[0] ?? "", /^Start with Drifter held: /);
				assert.deepEqual(lines.slice(1), [
					`The person allowed work #${anyway} to start with Drifter; it starts once it is claimed on GitHub.`,
					`Work #${anyway} could not start with Drifter after all: ${PERMISSION_CHANGED}`,
				], "the card taken as allowed, then the start refused after all");
			});
			step("the person's assignment and Start Anyway, the project moved to another repository and its old one attached by another meanwhile: refused with the permission changed at the claim, or once claimed at the start, letting go of its own claim; nothing posted on the other list and no sub-chat; Start Anyway's card, taken in its commit before the move, gone, with nothing left to leave (#1694)");

			// Start Anyway on a card the limit held back while Drift C listed example/drift-x, answered only once Drift C has
			// moved to example/drift-y, which has an issue of the same number (#1694). Not a move during the answer, as above:
			// the answer begins on drift-y, with a card made for drift-x's issue, its title and its task. No second project
			// lists either repository, so one list per repository has nothing to refuse: the list the card was held on does,
			// in the card's commit, so the card stays waiting, nothing is claimed or started on drift-y's issue of that number,
			// and drift-x's task is handed to no sub-chat there. Back on drift-x, a card that names no list, as one held before
			// it was kept, is refused the same way; one that names drift-x, in another case, starts there.
			{
				// The engine was started again above, so this connection follows the orchestrator's conversation anew.
				await client.call("conversation.open", { id: cLead });
				const heldN = newIssue("Held on drift-x", xName);
				changeStandIn((whole) => void (whole.repos[yName].next = heldN));
				const twinN = newIssue("Same number on drift-y", yName);
				assert.equal(twinN, heldN, "one number on both repositories");
				await client.call("projects.set", { id: cId, settings: { limits: { planShare: null, dailySpend: 0.01 } } });
				refusal(await client.work(cLead, "assign", { id: heldN, agent: "Drifter" }), /^Not started: the project has spent \$/);
				let card = await client.until("Drift C's card for drift-x's issue", () => cards().find((item: any) => item.start?.work === heldN));
				assert.deepEqual([shown(xName, heldN), shown(yName, heldN), subChats()], [untouched, untouched, 0], "nothing claimed or started before the move");
				assert.deepEqual((await attachOf(cId, yName)).repository, { owner: "example", name: "drift-y" }, "Drift C moved before the card is answered");
				await boundTo(cId, yName);
				assert.equal(cards().find((item: any) => item.id === card.id)?.start.title, "Held on drift-x", "the card still waits, for drift-x's issue");
				const startChanged = "The list changed while this was being started. Look at it again.";
				const twin = { title: "Same number on drift-y", state: "open", takenBy: null };
				/** Start Anyway on the card (Leave It with `start` false), and what is left of it live: the answer, the card, both issues, what was written and the sub-chats. */
				const anyway = async (start = true) => {
					const since = calls().length;
					const answer = await client.call("needs.answer", { id: card.id, answer: { kind: "limit", start } }).then((result: unknown) => ({ result }), (error: Error) => ({ refused: error.message }));
					const { title, state, takenBy } = (await client.call("github.show", { projectId: cId, number: heldN })).item;
					return {
						answer, card: cards().some((item: any) => item.id === card.id) ? "waiting" : "gone", x: shown(xName, heldN), y: shown(yName, heldN),
						shownItem: { title, state, takenBy }, writes: issueWrites(since).map(({ args }) => args.slice(0, 5).join(" ")), subChats: subChats(),
					};
				};
				/** What the store keeps of the card and of the sub-chats under Drift C's orchestrator, and then `edit` of the card's start. */
				const storedThen = async (edit?: (start: Record<string, unknown>) => void) => {
					let kept: unknown;
					await offline(async (harness) => {
						const find = (doc: unknown) => Object.values((doc as NeedsDoc | undefined)?.items ?? {}).find((need) => need.id === card.id);
						const stored = find(await harness.snapshot(Needs, context));
						kept = {
							card: stored?.kind === "limit" ? { work: stored.start.work, title: stored.start.title, list: stored.start.list } : stored ?? null,
							subChats: Object.values((await harness.snapshot(Library, context))?.conversations ?? {}).filter((meta) => meta.parent === cLead && meta.deleted !== true).length,
						};
						if (edit !== undefined) await harness.commit(async (tx) => {
							const need = find(await tx.doc(Needs));
							assert.equal(need?.kind, "limit");
							edit((need as { start: Record<string, unknown> }).start);
						}, context);
					});
					await client.call("conversation.open", { id: cLead });
					return kept;
				};
				const keptOnX = { card: { work: heldN, title: "Held on drift-x", list: `gh:${xName}` }, subChats: 0 };

				// Answered on drift-y: refused in the card's commit, which is not made.
				assert.deepEqual(await anyway(), { answer: { refused: startChanged }, card: "waiting", x: untouched, y: untouched, shownItem: twin, writes: [], subChats: 0 },
					"refused as a list that changed, the card left waiting, nothing claimed or started on drift-y's issue of the same number");
				// Still the person's to leave, unlike the card a list changed after its commit took (above): Leave It drops it, with
				// nothing claimed or started on either issue. The item is held again on drift-x for what follows.
				assert.deepEqual(await anyway(false), { answer: { result: {} }, card: "gone", x: untouched, y: untouched, shownItem: twin, writes: [], subChats: 0 },
					"left on drift-y: dropped, nothing claimed or started");
				// Back on drift-x, the card held before its list was kept, which names none: refused the same way.
				assert.deepEqual((await attachOf(cId, xName)).repository, { owner: "example", name: "drift-x" });
				await boundTo(cId, xName);
				refusal(await client.work(cLead, "assign", { id: heldN, agent: "Drifter" }), /^Not started: the project has spent \$/);
				card = await client.until("Drift C's card again, on drift-x", () => cards().find((item: any) => item.start?.work === heldN));
				assert.deepEqual(await storedThen((start) => void delete start.list), keptOnX, "the card kept as it was held, and no sub-chat stored");
				const onX = { title: "Held on drift-x", state: "open", takenBy: null };
				assert.deepEqual(await anyway(), { answer: { refused: startChanged }, card: "waiting", x: untouched, y: untouched, shownItem: onX, writes: [], subChats: 0 },
					"a card that names no list proves none: refused, left waiting, nothing claimed or started");
				// The card naming drift-x in another case, as GitHub spells a repository either way: its list, so it starts there.
				assert.deepEqual(await storedThen((start) => void (start.list = "gh:Example/DRIFT-X")), { ...keptOnX, card: { ...keptOnX.card, list: undefined } }, "the card left waiting with no list");
				let started = await anyway();
				for (let tries = 0; (started.answer as { result?: { held?: boolean } }).result?.held === true; tries++) {
					assert.ok(tries < 5, "the card is taken once its reading covers the limit");
					started = await anyway();
				}
				assert.deepEqual([started.answer, started.card, started.y], [{ result: {} }, "gone", untouched], "started on drift-x's issue, nothing on drift-y's");
				const child = await client.until("Drifter's sub-chat", () => client.events.library.conversations.find((row: any) => row.parent === cLead));
				await client.until("the claim on drift-x", () => shown(xName, heldN)?.comments.includes(claimed) || undefined);
				assert.deepEqual((await client.call("github.show", { projectId: cId, number: heldN })).item.takenBy, { agentId: drifter, conversationId: child.id });
				await client.call("conversation.open", { id: child.id });
				const task = await client.until("the sub-chat's task", () => client.conversations.get(child.id)?.items.find((item: any) => item.kind === "user")?.text);
				assert.match(task, new RegExp(`^Work #${heldN}: Held on drift-x`), "drift-x's task, on drift-x");
				await client.until("the sub-chat answered", () => !client.conversations.get(child.id)?.state.busy && client.conversations.get(child.id)?.items.some((item: any) => item.kind === "assistant") || undefined);
				assert.deepEqual(shown(yName, heldN), untouched, "drift-y's issue of the same number untouched throughout");
				await client.call("projects.set", { id: cId, settings: { limits: { dailySpend: null } } });
				step("Start Anyway on an assignment's card held back on one repository: answered once the project lists another with an issue of the same number, or with no list on the card, refused as a list that changed in the card's commit, the card left waiting, still the person's to leave, nothing claimed, posted or started; on its own list, in any case, it starts there (#1694)");
			}
		}
		for (const id of made) if (!deleted.includes(id)) await client.call("projects.archive", { id });
	}

	const team = "t-20000000-0000-4000-8000-000000000001";
	let beforeReview!: string;
	const source = (module: string) => JSON.stringify(pathToFileURL(join(import.meta.dirname, "..", "src", module)).href);
	const reviewPreload = join(ghFolder, "review-stand-in.mjs");
	writeFileSync(reviewPreload, `
import { existsSync, writeFileSync } from 'node:fs';
import { FEATURES } from ${source("features.ts")};
import { Teams } from ${source("teams.ts")};
FEATURES.push((_host, engine) => ({ start: async () => {
  const timer = setInterval(async () => {
    if (!existsSync(${JSON.stringify(join(reviewGate, "reading"))})) return;
    clearInterval(timer);
    await engine.harness().commit(async (tx) => {
      (await tx.doc(Teams)).projects[${JSON.stringify(projectId)}].teams[${JSON.stringify(team)}].list = 'own';
    }, engine.context());
    writeFileSync(${JSON.stringify(join(reviewGate, "go"))}, '');
  }, 10).unref();
} }));`);
	reviewFixture = pathToFileURL(reviewPreload).href;
	await offline(async (harness) => {
		beforeReview = JSON.stringify(await harness.snapshot(Github, context));
		await harness.commit(async (tx) => {
			const tree = await tx.doc(Teams);
			tree.preview = { on: true, at: 1 };
			tree.projects[projectId] = { members: { [workerId]: team, [reviewerId]: team }, news: {}, teams: {
				[team]: { id: team, projectId, above: projectId, lead: reviewerId, conversation: reviewer, earlier: [], list: "above",
					withoutAsking: Object.fromEntries(TEAM_SWITCHES.map((key) => [key, true])) as Team["withoutAsking"], madeBy: { kind: "person" }, createdAt: 1, updatedAt: 1 },
			} };
		}, context);
	});
	const { id: teamReviewer } = await client.call("conversation.create", { agentId: workerId });
	await client.call("conversation.open", { id: teamReviewer });
	const reviewNumber = widgets().pulls[0]!.number;
	const writesBeforeReview = calls().filter(({ args }) => args[0] === "pr" && args[1] === "comment").length;
	mkdirSync(reviewGate);
	writeFileSync(join(reviewGate, "number"), String(reviewNumber));
	try {
		const drift = await client.work(teamReviewer, "review", { id: reviewNumber, text: "Must not post", verdict: "comment" });
		assert.equal(existsSync(join(reviewGate, "go")), true, "the team changed during the read, after the tool's standing check");
		refusal(drift, /Unknown list: gh:example\/widgets|permission changed/);
		assert.equal(calls().filter(({ args }) => args[0] === "pr" && args[1] === "comment").length, writesBeforeReview);
	} finally { rmSync(reviewGate, { recursive: true, force: true }); }
	reviewFixture = undefined;
	await offline(async (harness) => {
		assert.equal(JSON.stringify(await harness.snapshot(Github, context)), beforeReview, "made no intent");
	});
	step("a team member who loses the attached list during the PR read leaves no comment or intent");

	// Test the callback seam against the real intent writer and SQLite, not a fake gh backend or a new engine process.
	await stop(engine);
	gitIn("checkout", "-qb", "intent-guard-fixture");
	gitIn("config", "branch.intent-guard-fixture.remote", "origin");
	gitIn("config", "branch.intent-guard-fixture.merge", "refs/heads/intent-guard-fixture");
	const previousGh = process.env.PI2_GH;
	process.env.PI2_GH = shim;
	const openHarness = async () => Harness.open(await openNodeSqliteStorage(join(home, "pr-seam.sqlite")), { registry: createRegistry(), models: createModels() }, context);
	let harness = await openHarness();
	const commit = <T>(edit: (tx: Tx) => Promise<T>) => harness.commit(edit, context);
	const settings = defaultProjectSettings("new");
	settings.withoutAsking.merge = true;
	const project: Project = { id: "p-intent-fixture", name: "Intent fixture", folder, repository: { owner: "example", name: "widgets" }, orchestratorId: "intent-lead", conversation: null, earlier: [], settings, createdAt: 1, updatedAt: 1 };
	const task = defineTask({ name: "test.intentReceipt", version: 1, initial: () => ({ phase: "held" as const }),
		phases: { held: async () => assert.fail("fixture task must not be scheduled") }, abort: async () => assert.fail("fixture task must not be aborted") });
	let afterListingCommit: (() => void | Promise<void>) | undefined;
	let afterGithubSnapshot: (() => Promise<void>) | undefined;
	let observing = false;
	const listingHarness = new Proxy(harness, { get(_target, key) {
		const target = harness;
		if (observing) assert.notEqual(key, "snapshot", "an exact observation takes no harness snapshot");
		if (key === "commit" && afterListingCommit !== undefined) return async <T>(edit: (tx: Tx) => Promise<T>): Promise<T> => {
			const observe = afterListingCommit!;
			const result = await commit(edit);
			await observe(); // Before the publisher receives the commit's result, but after the mutation line is free.
			return result;
		};
		if (key === "snapshot" && afterGithubSnapshot !== undefined) return async (...args: Parameters<typeof target.snapshot>) => {
			const value = await target.snapshot(...args);
			if (Object.is(args[0], Github) && afterGithubSnapshot !== undefined) {
				const hold = afterGithubSnapshot;
				afterGithubSnapshot = undefined;
				await hold();
			}
			return value;
		};
		const value = Reflect.get(target, key, target);
		return typeof value === "function" ? value.bind(target) : value;
	} });
	const engineFixture = { home, harness: () => listingHarness, context: () => context, agents: () => ({}), library: () => ({ conversations: {} }), broadcast() {}, log() {} } as unknown as Engine;
	const listingFeature = github({ ready: new Promise(() => {}) } as Host, engineFixture);
	try {
		const { conversationId, taskId } = await commit(async (tx) => {
			const { id: conversationId } = await tx.createConversation({ ownership: { kind: "ownerless" } });
			project.conversation = Number(conversationId);
			(await tx.doc(Projects)).projects[project.id] = project;
			(await tx.doc(Agents)).agents[project.orchestratorId] = { id: project.orchestratorId, name: "Lead", projectId: project.id } as never;
			(await tx.doc(Library)).conversations[String(conversationId)] = { title: "Lead", projectId: project.id, agentId: project.orchestratorId, access: "full", createdAt: 1, updatedAt: 1 };
			return { conversationId, taskId: await tx.createTask(task, null, { ownership: { kind: "conversation" }, conversationId }) };
		});
		const by = { kind: "agent", agentId: project.orchestratorId, conversationId: Number(conversationId) } as const;
		const callFor = (callId: string) => ({ context, api: { taskId, conversationId, callId, snapshot: harness.snapshot.bind(harness), commit } }) as unknown as Call;
		const intentWrites = () => calls().filter(({ args: [first, verb] }) => first === "pr" && ["create", "edit", "comment", "merge"].includes(verb!));
		const stored = async () => JSON.stringify([await harness.snapshot(Github, context), await harness.snapshot(Projects, context), await harness.snapshot(Changes, context)]);
		let number!: number;
		for (const action of ["pull_request", "review", "update_pull_request", "send_back", "merge"] satisfies PullAction[]) {
			const call = callFor(`test-intent:${action}`);
			const args = action === "pull_request" ? { title: "Intent check", base: "main" } : { id: number, ...(action === "update_pull_request" ? { title: "Intent check edited" } : { text: `Test ${action}` }) };
			const writes = intentWrites().length;
			const before = await stored();
			const prior = JSON.parse(before)[0]?.projects[project.id];
			const intentsBefore = Object.keys(prior?.intents ?? {}).length;
			const refused = new Error(`Intent guard refused ${action}`);
			let checks = 0;
			const guard = async (tx: Tx) => {
				checks++;
				assert.equal(intentWrites().length, writes, "the external write has not happened");
				const ledger = (await tx.doc(Github)).projects as Record<string, { intents: Record<string, unknown> }>;
				assert.equal(Object.keys(ledger[project.id]?.intents ?? {}).length, intentsBefore, "the new intent is not staged yet");
				// A side effect through the very same transaction must roll back with a refused intent.
				const found = (await tx.doc(Projects)).projects[project.id]!;
				found.updatedAt++;
				// This would fail merge's legacy check if the added check ran first.
				if (action === "merge") found.settings.withoutAsking.merge = false;
			};
			await assert.rejects(pull(project, action, by, args, call, async (tx) => { await guard(tx); throw refused; }), (error) => error === refused);
			assert.equal(checks, 1, action);
			assert.equal(await stored(), before, action);
			assert.equal(await workReceiptOf(call), undefined, action);
			assert.equal(intentWrites().length, writes, action);
			const result = await pull(project, action, by, args, call, guard);
			assert.equal(checks, 2, action);
			assert.equal(intentWrites().length, writes + 1, action);
			if (action === "pull_request") number = Number(/^Opened pull request #(\d+)/.exec(result.text)![1]);
			assert.deepEqual(await pull(project, action, by, args, call, async () => assert.fail("replay must not check again")), result);
			assert.equal(intentWrites().length, writes + 1, action);
			await readListing(project); // Let the refresh kicked off by the write finish before the next case.
			step(`${action}: checked before writing its intent, refusal rolls back, receipt replay does not check again`);
		}
		// A review replay that found its intent but hasn't recovered its receipt yet doesn't recheck either.
		const received = callFor("test-intent:review");
		const withoutReceipt = { ...received, api: { ...received.api, snapshot: async () => undefined } } as Call;
		const writes = intentWrites().length;
		await pull(project, "review", by, { id: number, text: "Test review" }, withoutReceipt, async () => assert.fail("existing intent must not check again"));
		assert.equal(intentWrites().length, writes);
		await readListing(project, true); // Also wait behind any forced refreshes queued by the intent fixture.

		// Use the same SQLite fixture, with a real committed team tree. No engine handler calls this seam yet.
		const top = "p-list-fixture", foreign = "p-wrong-project";
		const attached = { ...project, id: top, repository: { owner: "example", name: "list-a" } };
		const owner = "t-20000000-0000-4000-8000-000000000002", inherits = "t-20000000-0000-4000-8000-000000000003";
		const aName = "example/list-a", bName = "example/list-b", aList = `gh:${aName}`, bList = `gh:${bName}`;
		const bRepo = { owner: "example", name: "list-b" }, marker = "0000111122223333";
		const person = { kind: "person" }, agent = { kind: "agent", agentId: "list-a-agent", conversationId: 101 };
		const ownerFolder = join(folder, "owner"), childFolder = join(folder, "child");
		mkdirSync(ownerFolder);
		mkdirSync(childFolder);
		const teamRow = (id: string, above: string, ownFolder: string, list: Team["list"]): Team => ({
			id, above, projectId: top, lead: id, conversation: null, earlier: [], folder: ownFolder, list,
			withoutAsking: Object.fromEntries(TEAM_SWITCHES.map((key) => [key, true])) as Team["withoutAsking"], madeBy: { kind: "person" }, createdAt: 1, updatedAt: 1,
		});
		await commit(async (tx) => {
			const rows = (await tx.doc(Projects)).projects;
			rows[top] = attached;
			rows[foreign] = { ...project, id: foreign, repository: null };
			const tree = await tx.doc(Teams);
			tree.preview = { on: true, at: 1 };
			tree.projects[top] = { teams: {
				[owner]: teamRow(owner, top, ownerFolder, bRepo),
				[inherits]: teamRow(inherits, owner, childFolder, "above"),
			}, members: {}, news: {} };
			const journal = await tx.doc(Github);
			journal.projects = { ...(journal.projects as object), [top]: { repository: attached.repository,
				intents: { [marker]: { id: marker, action: "issue.create", args: { by: agent }, at: 1, state: "done" } },
				openedBy: { 8: { conversationId: 101, at: 1 } } } };
		});
		await projects({} as Host, engineFixture).start!();
		await teams({} as Host, engineFixture).start!();
		changeStandIn((whole) => {
			for (const [name, text, fixes] of [[aName, "A", 7], [bName, "B", 70]] as const) {
				const repo: Repo = whole.repos[name] = empty();
				const stamped = new Date().toISOString();
				// Labels as gh answers them, with GitHub's opaque ids, which only a checked read's private observation reads.
				const labels = [{ id: `LA_kwDOfixture${text}7`, name: "triage", description: "", color: "ededed" }];
				repo.issues = [{ number: 7, title: text, body: `${text} issue text\n\n<!-- pi2:${marker} -->`, state: "OPEN", labels, url: `https://github.com/${name}/issues/7`, createdAt: stamped, updatedAt: stamped }];
				repo.pulls = [{ number: 8, title: text, body: `Fixes #${fixes}`, state: "OPEN", labels: [{ ...labels[0], id: `LA_kwDOfixture${text}8` }], url: `https://github.com/${name}/pull/8`, headRefName: "feature", baseRefName: "main", updatedAt: stamped }];
			}
		});
		const resolve = (list: unknown, id = top, connection?: Connection) => commit((tx) => resolveGithubListIn(tx, id, list, connection));
		const a = await resolve(aList);
		const b = await resolve(bList);
		const inherited = await commit(async (tx) => resolveGithubListIn(tx, top, await listNow(inherits, tx)));
		assert.deepEqual([a.scope, a.target.owner, a.cwd], ["project", top, folder]);
		for (const site of [b, inherited]) assert.deepEqual([site.scope, site.target.owner, site.cwd], ["team", owner, ownerFolder]);
		const disk = () => readFileSync(listingFile, "utf8");
		const buckets = () => JSON.parse(disk())[top];
		const aReply = () => (listingFeature.greeting!()[0] as any).projects[top];
		const assertCommands = (from: number, argv: string[][], cwd: string) =>
			assert.deepEqual(calls().slice(from).map(({ args, cwd }) => [args, cwd]).sort(), argv.map((args) => [args, cwd]).sort());
		// What a checked read saw open stays with the read: no label id, label or observation in a row, on disk, in an event or a note.
		const assertOpenUnexposed = async (site: GithubListSite) => {
			const shown = [disk(), JSON.stringify(listingFeature.greeting!()), await githubListNote(site)].join("\n");
			assert.doesNotMatch(shown, /LA_kwDOfixture/, "a label id reached a listing, an event or a note");
			for (const bucket of Object.values<any>(buckets())) {
				assert.ok(!Object.hasOwn(bucket, "open"));
				for (const row of [...bucket.issues, ...bucket.pulls]) for (const key of ["labels", "open", "items"]) assert.ok(!Object.hasOwn(row, key), `a row has ${key}`);
			}
		};
		const started = () => readFileSync(`${state}.started`, "utf8");
		const held = (name: string) => until(`the stand-in holds ${name}`, () => existsSync(`${state}.blocked.${name}`));
		const repositories = JSON.stringify(repos());
		const holdIssue = (name: string, repo: string, state = "open") => changeStandIn((whole) => {
			whole.block = { match: `issue list --repo ${repo} --state ${state}`, when: "before", name };
		});
		const clearGh = () => changeStandIn((whole) => { delete whole.fail; delete whole.block; });
		const setProject = async (edit: (row: Project) => void, id = top) => {
			const next = await commit(async (tx) => { const row = (await tx.doc(Projects)).projects[id]!; edit(row); return JSON.parse(JSON.stringify(row)) as Project; });
			await until(`project ${id} read back`, () => JSON.stringify(allProjects()[id]) === JSON.stringify(next));
			return next;
		};
		const setTeam = (edit: (row: Team) => void, id = owner) => commit(async (tx) => edit((await tx.doc(Teams)).projects[top]!.teams[id]!));

		// Without an independent checked slot the checked read waits for this held, unchecked producer.
		holdIssue("flat-reading", aName);
		const flat = readListing(attached, true);
		let checked: Promise<void> | undefined;
		let checkedBytes: string | undefined;
		try {
			await held("flat-reading");
			clearGh();
			let checks = 0, answered = false;
			const before = disk();
			afterListingCommit = () => {
				if (++checks !== 2) return;
				assert.equal(aReply().reading, true, "the checked read did not take the flat slot");
				assert.equal(aReply().issues[0]?.text, "A issue text", "checked publication was already in memory on the mutation line");
				assert.equal(disk(), before, "disk follows the in-memory commit");
			};
			checked = readGithubList(a).finally(() => { answered = true; });
			void checked.catch(() => {});
			await until("the checked listing while the flat one is held", () => answered);
			await checked;
			checkedBytes = disk();
			assert.equal(checks, 2);
		} finally {
			afterListingCommit = undefined;
			letGo("flat-reading");
			await Promise.all([checked, flat]);
		}
		assert.equal(disk(), checkedBytes, "the older flat read did not replace the newer checked row");
		const aCached = buckets()[aName];
		assert.ok(!Object.hasOwn(aCached, "projectionOwner"));
		step("a checked top read is independent of an unchecked read and publishes in memory on the mutation line");

		const refusedWithoutGh = async (list: string, run: () => Promise<unknown>) => {
			const before = started(), bytes = disk();
			await assert.rejects(run, { constructor: GithubListRefusal, message: `Unknown list: ${list}` });
			assert.equal(started(), before, "no command started, even a read");
			assert.equal(disk(), bytes);
		};
		await refusedWithoutGh("gh:example/unseen", () => resolve("gh:example/unseen"));
		await refusedWithoutGh("gh:Example/list-b", () => resolve("gh:Example/list-b"));
		step("unknown list never starts gh");
		const device = { device: { id: "fixture", session: "live" } } as Connection;
		// Stand in only for the protected module's lazy standing check, not for the resolver's list visibility.
		const standing = registerHooks({ resolve(specifier, ctx, next) {
			if (specifier !== "./remote.ts" || ctx.parentURL !== JSON.parse(source("github.ts"))) return next(specifier, ctx);
			return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent("export const liveDeviceStandingIn = async (_, client) => client.device.session === 'live' ? undefined : 'No live session';")}` };
		} });
		try {
			assert.equal((await resolve(bList, top, device)).target.owner, owner, "the fixture has standing for a visible list");
			await refusedWithoutGh("gh:example/unseen", () => resolve("gh:example/unseen", top, device));
			await refusedWithoutGh(bList, () => resolve(bList, foreign, device));
			await refusedWithoutGh(bList, () => resolve(bList, top, { device: { id: "fixture", session: "unseen" } } as Connection));
		} finally { standing.deregister(); }
		await refusedWithoutGh(bList, () => readGithubList(structuredClone(b), true));
		await setTeam((row) => { row.folder = childFolder; });
		await refusedWithoutGh(bList, () => readGithubList(b, true));
		await setTeam((row) => { row.folder = ownerFolder; });
		step("unseen/wrong-project or stale binding never starts gh");
		await setProject((row) => { row.repository = attached.repository; }, foreign);
		assert.equal((await resolve(aList, foreign)).target.owner, foreign, "an earlier project's claim is not this project's owner");
		await setTeam((row) => { row.list = { owner: "Example", name: "LIST-A" }; });
		await refusedWithoutGh(aList, () => resolve(aList));
		await setTeam((row) => { row.list = bRepo; });
		await setTeam((row) => { row.list = bRepo; }, inherits);
		await refusedWithoutGh(bList, () => resolve(bList));
		await setTeam((row) => { row.list = "above"; }, inherits);
		await setProject((row) => { row.repository = null; }, foreign);
		step("same-project duplicate claims refuse; another project's claim does not affect the exact local owner");

		{
			const before = calls().length, bytes = disk(), documents = await stored();
			const note = await githubListNote(b), reply = JSON.stringify(aReply());
			const view = (number: number, repository = bName) => ["issue", "view", String(number), "--repo", repository, "--json", issueFields];
			const bIssues = repos()[bName]!.issues;
			changeStandIn((whole) => { whole.repos[bName].issues[0].labels = [{ name: "waiting" }]; });
			const beforeRepos = repos();
			const resolveItem = (site: GithubListSite, observation: GithubItemObservation) => commit(async (tx) => {
				const guarded = new Proxy(tx, { get(target, key) {
					if (key === "doc") return new Proxy(target.doc, { apply(method, _self, args) {
						assert.ok(args[0] === Projects || args[0] === Teams, "only live binding documents may be read");
						return Reflect.apply(method, target, args);
					} });
					return Reflect.get(target, key, target);
				} });
				const commands = started();
				observing = true;
				try { return await observedGithubItemIn(guarded, site, observation); }
				finally { observing = false; assert.equal(started(), commands, "no gh in the commit"); }
			});
			const observation = await prepareGithubItem(b, 7);
			assert.ok(observation);
			assert.deepEqual(observation, { projectId: top, list: bList, number: 7, item: { title: "B", state: "waiting" } });
			assert.deepEqual(await resolveItem(inherited, observation), { title: "B", state: "waiting" });
			assert.equal(await resolveItem(a, observation), undefined, "the project's list has its own #7");
			await setProject((row) => { row.repository = bRepo; }, foreign);
			assert.equal(await resolveItem(await resolve(bList, foreign), observation), undefined, "even the same repo in another project");
			await setProject((row) => { row.repository = null; }, foreign);
			const aObservation = await prepareGithubItem(a, 7);
			assert.ok(aObservation);
			assert.deepEqual(await resolveItem(a, aObservation), { title: "A", state: "open" });

			for (const [key, value] of [["number", 8], ["list", aList], ["projectId", foreign]] as const) {
				assert.equal(Reflect.set(observation, key, value), false);
				assert.equal(await resolveItem(b, { ...observation, [key]: value }), undefined);
			}
			assert.equal(Reflect.set(observation.item, "title", "Not B"), false);
			assert.equal(await resolveItem(b, { ...observation }), undefined);
			step("exact item resolution in a commit never calls gh or creates a document on miss");

			const detach = () => setTeam((row) => { row.list = "above"; });
			const attach = () => setTeam((row) => { row.list = bRepo; });
			await detach();
			assert.equal(await resolveItem(b, observation), undefined);
			await refusedWithoutGh(bList, () => prepareGithubItem(b, 7));
			await attach();
			await refusedWithoutGh(bList, () => prepareGithubItem(structuredClone(b), 7));
			const name = "exact-item-binding";
			changeStandIn((whole) => { whole.block = { match: view(7).join(" "), when: "before", name }; });
			const pending = assert.rejects(prepareGithubItem(b, 7), GithubListRefusal);
			try { await held(name); await detach(); }
			finally { letGo(name); await pending; clearGh(); await attach(); }
			step("an exact issue is refused if its live binding is lost before or during the read");

			changeStandIn((whole) => { whole.fail = { kind: "unreachable", match: view(7).join(" ") }; });
			try { await assert.rejects(prepareGithubItem(b, 7), { kind: "unreachable" }); }
			finally { clearGh(); }
			assert.equal(await prepareGithubItem(b, 999), undefined, "no such issue");
			assert.equal(await prepareGithubItem(b, 8), undefined, "a pull request is not an issue");
			changeStandIn((whole) => { delete whole.repos[bName].issues[0].title; });
			try { await assert.rejects(prepareGithubItem(b, 7), GhOutputError); }
			finally { changeStandIn((whole) => { whole.repos[bName].issues = beforeRepos[bName]!.issues; }); }

			// Real gh can return a PR as successful issue-view JSON; model those replies as issues in the stand-in.
			const otherAnswers = [
				{ number: 81, state: "OPEN", url: `https://github.com/${bName}/pull/81` },
				{ number: 82, state: "MERGED", url: `https://github.com/${bName}/pull/82` },
				{ number: 83, state: "OPEN", url: `https://github.com/${aName}/pull/83` },
				{ number: 84, state: "OPEN", url: undefined },
			];
			changeStandIn((whole) => {
				const issues = whole.repos[bName].issues;
				issues.push(...otherAnswers.map((answer) => ({ ...issues[0], ...answer })));
			});
			try {
				const seeded = repos();
				assert.equal(await prepareGithubItem(b, 81), undefined, "an open pull request is not an issue");
				assert.equal(await prepareGithubItem(b, 82), undefined, "a merged pull request is not an issue");
				await assert.rejects(prepareGithubItem(b, 83), GhOutputError, "a foreign address is unreadable");
				await assert.rejects(prepareGithubItem(b, 84), GhOutputError, "a missing address is unreadable");
				assert.deepEqual(repos(), seeded);
			} finally { changeStandIn((whole) => { whole.repos[bName].issues = beforeRepos[bName]!.issues; }); }
			assert.deepEqual(calls().slice(before).map(({ args, cwd }) => [args, cwd]), [
				[view(7), ownerFolder], [view(7, aName), folder], [view(7), ownerFolder],
				[view(7), ownerFolder], [view(999), ownerFolder], [view(8), ownerFolder], [view(7), ownerFolder],
				...otherAnswers.map(({ number }) => [view(number), ownerFolder]),
			]);
			assert.deepEqual(repos(), beforeRepos);
			assert.equal(disk(), bytes);
			assert.equal(JSON.stringify(aReply()), reply);
			assert.equal(await githubListNote(b), note);
			assert.equal(await stored(), documents);
			changeStandIn((whole) => { whole.repos[bName].issues = bIssues; });
			step("exact observation distinguishes failed, absent and PR-only answers without publishing");
		}

		const beforeB = calls().length;
		const replyBeforeB = JSON.stringify(aReply());
		changeStandIn((whole) => { whole.block = { match: `issue list --repo ${bName} --state open`, when: "before", name: "team-list" }; });
		const blocked = readGithubList(inherited);
		let shared: Promise<void> | undefined;
		try {
			await held("team-list");
			shared = readGithubList(b);
			let aAnswered = false;
			void readGithubList(a).then(() => { aAnswered = true; });
			await until("A answers from cache while B is held", () => aAnswered);
			assert.equal(JSON.stringify(aReply()), replyBeforeB);
			assert.deepEqual(buckets()[aName], aCached);
		} finally {
			letGo("team-list");
			await Promise.all([blocked, shared]);
		}
		const bCached = buckets()[bName];
		assertCommands(beforeB, listArgs(bCached.readAt, bName, true), ownerFolder);
		step("owner cwd and explicit --repo, including an inherited list");
		assert.deepEqual(Object.keys(buckets()).sort(), [bName, aName].sort());
		assert.deepEqual([aCached, bCached].map(({ issues, pulls }) => [issues[0].id, issues[0].text, issues[0].filedBy, pulls[0].number, pulls[0].work, pulls[0].openedBy]),
			[[7, "A issue text", person, 8, 7, null], [7, "B issue text", person, 8, 70, null]]);
		const afterB = started();
		await readGithubList(b);
		assert.equal(started(), afterB, "the inherited list warmed its owner's cache");
		step("same # in two repositories reads into two buckets");
		await assertOpenUnexposed(b);
		step("a checked whole read asks open pull requests' labels and keeps them from rows, disk, events and notes");

		{
			const label = (id: unknown, name = "triage") => ({ id, name, description: "", color: "ededed" });
			const [newer, older] = ["LA_kwDOAbCd1234", "MDU6TGFiZWwxMjM0NTY3OA=="];
			const seen = openObservation([{ number: 7, title: "T", labels: [label(older, "in progress"), label(newer)] }, { number: 9, labels: [] }], [{ number: 8, author: { login: "someone" }, labels: [label(newer)] }]);
			assert.deepEqual(seen, { items: [{ kind: "issue", number: 7, labels: [newer, older].sort() }, { kind: "issue", number: 9, labels: [] }, { kind: "pull", number: 8, labels: [newer] }], labels: true });
			assert.ok(Object.isFrozen(seen) && Object.isFrozen(seen!.items) && seen!.items.every((item) => Object.isFrozen(item) && Object.isFrozen(item.labels)));
			assert.doesNotMatch(JSON.stringify(seen), /triage|in progress|someone|title|author/, "only kind, number and label ids");
			const fine = { number: 1, labels: [] };
			const many = (length: number, from = 1) => Array.from({ length }, (_, at) => ({ number: from + at, labels: [] }));
			for (const [issues, pulls, why] of [
				[{}, [], "issues not a list"], [[], null, "pulls not a list"], [[{ number: 0, labels: [] }], [], "zero"], [[{ number: -3 }], [], "negative"],
				[[{ number: 1.5 }], [], "fraction"], [[{ number: "7" }], [], "text"], [[{ number: Number.NaN }], [], "NaN"], [[{ number: 2 ** 53 }], [], "unsafe"],
				[[null], [], "null item"], [[{ labels: [] }], [], "no number"], [[fine, fine], [], "an issue twice"], [[], [fine, fine], "a pull twice"],
				[[fine], [fine], "an issue and a pull share a number"], [many(1000), [], "1000 open issues may be cut short"], [[], many(200), "200 open pulls may be cut short"],
			] as [unknown, unknown, string][]) assert.equal(openObservation(issues, pulls), undefined, why);
			assert.equal(openObservation(many(999), many(199, 1000))?.labels, true, "just under both limits is whole");
			for (const [labels, why] of [
				[undefined, "missing"], [null, "null"], [newer, "not a list"], [[{ name: "triage" }], "a name, never an id"], [[label("")], "empty id"],
				[[label(7)], "id not text"], [[label("LA kw")], "id with a space"], [[label(newer), label(newer)], "one id twice"], [[null], "null label"],
				[Array.from({ length: 100 }, (_, at) => label(`LA_${at}`)), "100 labels may be cut short"],
			] as [unknown, string][]) {
				assert.deepEqual(openObservation([{ number: 5, labels }], [{ number: 6, labels: [] }]),
					{ items: [{ kind: "issue", number: 5 }, { kind: "pull", number: 6, labels: [] }], labels: false }, `labels unavailable, numbers kept: ${why}`);
			}
			assert.equal(openObservation([{ number: 5, labels: Array.from({ length: 99 }, (_, at) => label(`LA_${at}`)) }], [])?.labels, true);
		}
		step("an open observation counts numbers and label ids only when whole; labels unavailable is not numbers incomplete");

		const failPull = (gate: string) => {
			holdIssue(gate, bName, "all");
			changeStandIn((whole) => { whole.fail = { match: `pr list --repo ${bName} --state open`, kind: "rate_limited" }; });
		};
		const failedPullExited = (from: number) => until("B's failed query exited", () => calls().slice(from).some(({ args }) => args.slice(0, 6).join(" ") === `pr list --repo ${bName} --state open`));
		failPull("failure-sibling");
		const beforeFailure = calls().length, bytesBeforeFailure = disk();
		const failure = assert.rejects(readGithubList(b, true), { kind: "rate_limited" });
		void failure.catch(() => {});
		let joined: Promise<void> | undefined;
		try {
			await held("failure-sibling");
			await failedPullExited(beforeFailure);
			joined = assert.rejects(readGithubList(inherited), { kind: "rate_limited" });
			void joined.catch(() => {});
			assert.doesNotMatch(await githubListNote(b), /rate limit/);
			assert.equal(disk(), bytesBeforeFailure);
			assert.equal(JSON.stringify(aReply()), replyBeforeB);
		} finally {
			letGo("failure-sibling");
			await Promise.all([failure, joined]);
		}
		assertCommands(beforeFailure, changeArgs(bCached.readAt, bName, true), ownerFolder);
		const rateNote = await githubListNote(b);
		assert.match(rateNote, /It is not newer: GitHub's rate limit is reached/);
		assert.equal(await githubListNote(inherited), rateNote);
		assert.doesNotMatch(await githubListNote(a), /rate limit/);
		await setTeam((row) => { row.folder = childFolder; });
		assert.doesNotMatch(await githubListNote(await resolve(bList)), /rate limit/, "a new folder does not inherit the old binding's failure");
		await setTeam((row) => { row.folder = ownerFolder; });
		assert.equal(JSON.stringify(aReply()), replyBeforeB);
		const beforeA = calls().length;
		await readListing(attached, true);
		assertCommands(beforeA, changeArgs(aCached.readAt, aName), folder);
		assert.deepEqual(buckets()[bName], bCached, "a flat save keeps an attached team's bucket");
		assert.equal(JSON.stringify(repos()), repositories, "listing never changes either repository");
		step("a blocked or rate-limited read in B neither replaces nor throttles A; its lease and note are B's");

		clearGh();
		const missing = join(folder, "missing");
		renameSync(ownerFolder, missing);
		try {
			const before = started();
			await assert.rejects(readGithubList(b), { kind: "unreachable", message: "pi² cannot find this list's folder." });
			assert.equal(started(), before);
			assert.match(await githubListNote(b), /pi² cannot find this list's folder/);
		} finally { renameSync(missing, ownerFolder); }
		const oldA = buckets()[aName];
		const noFolder = await setProject((row) => { row.folder = missing; });
		const beforeFallback = calls().length;
		await readListing(noFolder, true);
		assertCommands(beforeFallback, changeArgs(oldA.readAt, aName), realpathSync(home));
		await setProject((row) => { row.folder = folder; });
		const beforeClean = calls().length, sinceClean = buckets()[bName].readAt;
		await readGithubList(b, true);
		assertCommands(beforeClean, changeArgs(sinceClean, bName, true), ownerFolder);
		await assertOpenUnexposed(b);
		const cleanNote = await githubListNote(b), cleanReadAt = buckets()[bName].readAt;
		assert.doesNotMatch(cleanNote, /not newer/);
		step("a missing owner folder refuses checked reads without gh; flat reads still use engine home");

		const detachWhile = async (gate: string) => {
			const before = calls().length, bytes = disk();
			const stale = assert.rejects(readGithubList(b, true), { constructor: GithubListRefusal, message: `Unknown list: ${bList}` });
			void stale.catch(() => {});
			try {
				await held(gate);
				await setTeam((row) => { row.list = "own"; });
			} finally {
				letGo(gate);
				await stale;
			}
			assertCommands(before, changeArgs(cleanReadAt, bName, true), ownerFolder);
			assert.equal(disk(), bytes);
			await setTeam((row) => { row.list = bRepo; });
			assert.equal(await githubListNote(b), cleanNote, "restoring the binding reveals no uncommitted read or failure");
			const count = started();
			await readGithubList(b);
			assert.equal(started(), count, "restoring the binding finds the original warm cache");
		};
		holdIssue("detach-success", bName, "all");
		await detachWhile("detach-success");
		failPull("detach-failed");
		await detachWhile("detach-failed");
		clearGh();
		// An open number older than the incremental horizon makes the incremental read inconclusive.
		changeStandIn((whole) => whole.repos[bName].issues.push({ ...whole.repos[bName].issues[0], number: 9, updatedAt: new Date(0).toISOString() }));
		holdIssue("detach-fallback", bName, "all");
		await detachWhile("detach-fallback");
		clearGh();
		step("a stale read publishes neither a success nor a failure and never starts a full fallback");

		{
			// #1389's open observation: only the newest checked read of the exact binding, and never a read to fill a gap.
			const savedRepos = repos();
			const count = () => started().trim().split("\n").length;
			const ids = (labels: { id: string }[]) => labels.map(({ id }) => id).sort();
			const seenIn = (name: string) => {
				const { issues, pulls } = repos()[name] as any;
				return [...issues.filter((one: any) => one.state === "OPEN").map((one: any) => ({ kind: "issue", number: one.number, labels: ids(one.labels) })),
					...pulls.filter((one: any) => one.state === "OPEN").map((one: any) => ({ kind: "pull", number: one.number, labels: ids(one.labels) }))]
					.sort((x, y) => x.number - y.number);
			};
			const answered = async (site: GithubListSite, state: GithubOpenRead["state"]) => {
				const before = count();
				const answer = await readGithubOpen(site);
				assert.equal(count(), before, "no gh within the minute, to fill a gap or otherwise");
				assert.equal(answer.state, state);
				assert.ok(Object.isFrozen(answer));
				return answer.state === "ok" ? answer.open : undefined;
			};
			// The work snapshot (#1389's adapter seam) judges currency with the same commit: stale is partial, with no read again.
			const workPartial = async (site: GithubListSite) => {
				const before = count();
				for (const labels of [false, true]) assert.deepEqual(await readGithubWorkSnapshot(site, { labels }), { state: "partial" });
				assert.equal(count(), before, "a stale snapshot starts no gh");
			};
			const whole = async (site: GithubListSite, name: string) => {
				const open = (await answered(site, "ok"))!;
				assert.ok(Object.isFrozen(open) && Object.isFrozen(open.items));
				assert.deepEqual([...open.items].sort((x, y) => x.number - y.number), seenIn(name));
				assert.equal(open.labels, true);
				return open;
			};
			try {
				await readGithubList(b, true); // Whole once more, since the open #9 older than the last read was not in it.
				let from = count();
				await readGithubList(b, true);
				const oneRead = count() - from;
				const seen = await whole(b, bName);
				assert.equal(await answered(inherited, "ok"), seen, "an inherited list is the same exact binding");
				await assertOpenUnexposed(b);

				// A read under way is joined, not repeated, and what it saw is what is answered.
				changeStandIn((w) => { w.repos[bName].pulls[0].labels = [{ id: "LA_kwDOfixtureJoined", name: "joined", description: "", color: "ededed" }]; });
				holdIssue("open-joined", bName);
				from = count();
				const forced = readGithubList(b, true);
				let joined: Promise<GithubOpenRead> | undefined;
				try {
					await held("open-joined");
					clearGh();
					joined = readGithubOpen(b);
				} finally { letGo("open-joined"); }
				await forced;
				const after = await joined!;
				assert.equal(count() - from, oneRead, "the accessor joined the read under way");
				assert.ok(after.state === "ok" && after.open !== seen);
				assert.deepEqual(await whole(b, bName), after.open);
				step("a checked read's open observation is answered from the newest read of the exact binding, joined, frozen and off disk");

				changeStandIn((w) => { w.fail = { match: `pr list --repo ${bName} --state open`, kind: "rate_limited" }; });
				await assert.rejects(readGithubList(b, true), { kind: "rate_limited" });
				clearGh();
				await answered(b, "failed");
				await answered(inherited, "failed");
				const missing = join(folder, "missing-open");
				renameSync(ownerFolder, missing);
				try { await answered(b, "failed"); }
				finally { renameSync(missing, ownerFolder); }
				await readGithubList(b, true);
				await whole(b, bName);
				step("a failed read answers failed until a later one succeeds, never the earlier good observation");

				changeStandIn((w) => { w.repos[bName].pulls[0].number = 7; });
				await readGithubList(b, true);
				await answered(b, "partial");
				changeStandIn((w) => {
					w.repos[bName].pulls = savedRepos[bName]!.pulls;
					w.repos[bName].issues[0].labels = Array.from({ length: 100 }, (_, at) => ({ id: `LA_kwDOfixtureCut${at}`, name: `cut ${at}`, description: "", color: "ededed" }));
				});
				await readGithubList(b, true);
				const cut = (await answered(b, "ok"))!;
				assert.equal(cut.labels, false);
				assert.deepEqual(cut.items.find(({ kind, number }) => kind === "issue" && number === 7), { kind: "issue", number: 7 });
				await assertOpenUnexposed(b);
				changeStandIn((w) => { w.repos = structuredClone(savedRepos); });
				step("numbers not whole answer partial; labels not whole are said, with no ids for that item");

				await readGithubList(b, true);
				await whole(b, bName);
				holdIssue("open-detached", bName);
				const stale = assert.rejects(readGithubList(b, true), GithubListRefusal);
				void stale.catch(() => {});
				try {
					await held("open-detached");
					clearGh();
					await setTeam((row) => { row.list = "own"; });
					await assert.rejects(readGithubOpen(b), GithubListRefusal);
				} finally {
					letGo("open-detached");
					await stale;
				}
				await setTeam((row) => { row.list = bRepo; });
				await answered(b, "partial");
				await workPartial(b);
				step("a detach retires the observation: a restored binding answers partial from its warm cache until its next read");

				await readGithubList(a, true);
				await whole(a, aName);
				holdIssue("open-older", aName, "all");
				const older = readGithubList(a, true);
				try {
					await held("open-older");
					clearGh();
					await readListing(attached, true);
				} finally { letGo("open-older"); }
				await older;
				await answered(a, "partial");
				await workPartial(a);
				await readGithubList(a, true);
				await whole(a, aName);
				await pullLines(attached, 8, (text) => text);
				await answered(a, "partial");
				await workPartial(a);
				step("a newer flat read or single row, even under an older checked read that ends later, leaves partial, not the old success");
			} finally {
				clearGh();
				changeStandIn((w) => { w.repos = savedRepos; });
			}
		}

		// A new owner cannot inherit freshness or unchanged closed rows, even with the exact same repo spelling.
		changeStandIn((whole) => {
			const rows = whole.repos[bName].issues;
			rows.pop();
			const stamp = new Date().toISOString();
			rows.push({ ...rows[0], number: 9, state: "CLOSED", closedAt: stamp, updatedAt: stamp });
		});
		await readGithubList(b, true);
		assert.equal(buckets()[bName].issues[0].id, 9);
		changeStandIn((whole) => whole.repos[bName].issues.pop());
		await setTeam((row) => { row.list = "own"; });
		await setTeam((row) => { row.list = bRepo; }, inherits);
		const otherOwner = await resolve(bList);
		assert.match(await githubListNote(otherOwner), /never read/);
		let from = calls().length;
		await readGithubList(otherOwner);
		assertCommands(from, listArgs(buckets()[bName].readAt, bName, true), childFolder);
		assert.deepEqual(buckets()[bName].issues.map((row: any) => row.id), [7]);
		await setTeam((row) => { row.list = "above"; }, inherits);
		const topB = await setProject((row) => { row.repository = bRepo; });
		assert.equal(aReply().readAt, null, "the flat event does not expose a team's cache after a transfer");
		from = calls().length;
		await readListing(topB);
		assertCommands(from, listArgs(buckets()[bName].readAt, bName), folder);
		assert.ok(!Object.hasOwn(buckets()[bName], "projectionOwner"));
		await setProject((row) => { row.repository = attached.repository; });
		await setTeam((row) => { row.list = bRepo; });
		assert.match(await githubListNote(b), /never read/);
		from = calls().length;
		await readGithubList(b);
		assertCommands(from, listArgs(buckets()[bName].readAt, bName, true), ownerFolder);
		assert.equal(buckets()[bName].projectionOwner, owner);
		assert.equal(buckets()[bName].pulls[0].openedBy, null);
		step("transfer between team owners, team to top and top to team each rebuilds the projection whole");

		let saves = 0;
		afterListingCommit = async () => {
			if (++saves === 2) await setTeam((row) => { row.list = "own"; });
		};
		try { await readGithubList(b, true); }
		finally { afterListingCommit = undefined; }
		assert.ok(!Object.hasOwn(buckets() ?? {}, bName), "the save sees the detach after the successful in-memory publish");
		await setTeam((row) => { row.list = bRepo; });
		assert.match(await githubListNote(b), /never read/);

		holdIssue("old-folder", bName);
		const oldFolder = assert.rejects(readGithubList(b), GithubListRefusal);
		void oldFolder.catch(() => {});
		let moved: Promise<void> | undefined;
		try {
			await held("old-folder");
			await setTeam((row) => { row.folder = childFolder; });
			clearGh();
			const newSite = await resolve(bList);
			let answered = false;
			moved = readGithubList(newSite).finally(() => { answered = true; });
			void moved.catch(() => {});
			await until("the new binding reads while the former cwd is held", () => answered);
			await moved;
			assert.equal(buckets()[bName].projectionOwner, owner);
		} finally {
			letGo("old-folder");
			await Promise.all([oldFolder, moved]);
		}
		await setTeam((row) => { row.list = "own"; });

		// A flat read started under the old spelling is accepted by sameRepository, but main saves only the exact key.
		await readListing(attached, true);
		const flatBytes = JSON.parse(disk());
		delete flatBytes[top];
		holdIssue("flat-case", aName, "all");
		const oldSpelling = readListing(attached, true);
		try {
			await held("flat-case");
			await setProject((row) => { row.repository = { owner: "Example", name: "List-A" }; });
		} finally {
			letGo("flat-case");
			await oldSpelling;
		}
		assert.equal(disk(), JSON.stringify(flatBytes));
		step("pruning uses the save-time attachment; the flat case-only rename keeps main's exact bytes");

		await setProject((row) => { row.repository = attached.repository; });
		const originalIssue = repos()[aName]!.issues[0];
		const closedDate = new Date(Date.now() - 3_600_000).toISOString();
		const closedBeforeIndex = { ...originalIssue, title: "Closed projection", state: "CLOSED", stateReason: "COMPLETED", closedAt: closedDate, updatedAt: closedDate };
		holdIssue("close-during-list", aName, "closed");
		let first = calls().length;
		const split = readListing(attached, true);
		void split.catch(() => {});
		try {
			await held("close-during-list");
			await until("the open query returned before the close", () => calls().slice(first).some(({ args }) => args.join(" ").startsWith(`issue list --repo ${aName} --state open `)));
			changeStandIn((whole) => { whole.repos[aName].issues[0] = closedBeforeIndex; });
		} finally { letGo("close-during-list"); await split; clearGh(); }
		assert.deepEqual(buckets()[aName].issues.map(({ title }: { title: string }) => title), [originalIssue.title, closedBeforeIndex.title]);

		const incrementalLikeMain = async (changed: Parameters<typeof issueItem>[0][]) => {
			const before = buckets()[aName];
			first = calls().length;
			await readListing(attached, true);
			assertCommands(first, changeArgs(before.readAt, aName), folder);
			const after = buckets()[aName];
			// The issue half of main's incremental merge, before any publication ordering is applied.
			const issues = new Map<number, ReturnType<typeof issueItem>>(before.issues.map((item: ReturnType<typeof issueItem>) => [item.id, item]));
			for (const issue of changed) issues.set(issue.number, issueItem(issue, {}));
			for (const [id, item] of issues) {
				if ((item.state === "done" || item.state === "dropped") && (item.closedAt ?? 0) < after.readAt - 7 * 86_400_000) issues.delete(id);
			}
			const expected = [...issues.values()].sort((a, b) => b.id - a.id);
			assert.equal(JSON.stringify(after.issues), JSON.stringify(expected));
			assert.equal(JSON.stringify(aReply().issues), JSON.stringify(expected));
		};
		await incrementalLikeMain([]); // No indexed change; main keeps the last (closed) projection of #7.
		assert.deepEqual(buckets()[aName].issues.map(({ title }: { title: string }) => title), [closedBeforeIndex.title]);
		const indexed = { ...originalIssue, title: "Reopened", body: "Reopened without a marker", closedAt: null, updatedAt: new Date().toISOString() };
		const another = { ...indexed, number: 9, title: "Second issue" };
		changeStandIn((whole) => { whole.repos[aName].issues = [indexed, another]; });
		await incrementalLikeMain([indexed, another]);
		const expiring = { ...indexed, title: "Closed and indexed", state: "CLOSED", stateReason: "COMPLETED", closedAt: new Date(Date.now() - 7 * 86_400_000 + 60_000).toISOString() };
		changeStandIn((whole) => { whole.repos[aName].issues[0] = expiring; });
		await incrementalLikeMain([expiring, another]);
		const realNow = Date.now;
		try { Date.now = () => realNow() + 120_000; await incrementalLikeMain([expiring, another]); }
		finally { Date.now = realNow; }
		assert.deepEqual(buckets()[aName].issues.map(({ id }: { id: number }) => id), [9]);
		changeStandIn((whole) => { whole.repos[aName].issues = [originalIssue]; });
		await readListing(attached, true);
		step("flat incremental bytes and order match main across duplicate projections, reopen, indexed close and expiry");

		const holdProjection = () => {
			let got!: () => void, release!: () => void;
			const held = new Promise<void>((resolve) => { got = resolve; });
			const wait = new Promise<void>((resolve) => { release = resolve; });
			afterGithubSnapshot = async () => { got(); await wait; };
			return { held, release };
		};
		const show = (number: number, pull = false) => Promise.resolve(listingFeature.handlers!["github.show"]!({ projectId: top, number, pull }, undefined as never));
		const setIssueTitle = (title: string) => changeStandIn((whole) => { whole.repos[aName].issues[0].title = title; });
		for (const newer of ["batch", "failure", "show"] as const) {
			const title = `Old for ${newer}`;
			setIssueTitle(title);
			const gate = holdProjection();
			const older = readGithubList(a, true);
			try {
				await Promise.race([gate.held, older.then(() => assert.fail("batch was not held"))]);
				setIssueTitle(`New ${newer}`);
				const before = disk();
				if (newer === "failure") {
					changeStandIn((whole) => { whole.fail = { match: `pr list --repo ${aName} --state open`, kind: "rate_limited" }; });
					await assert.rejects(readListing(attached, true), { kind: "rate_limited" });
					assert.equal(disk(), before);
				} else if (newer === "show") await show(7);
				else await readListing(attached, true);
				const bytes = disk();
				clearGh();
				gate.release();
				await older;
				assert.equal(buckets()[aName].issues[0].title, newer === "failure" ? title : `New ${newer}`);
				if (newer === "batch") assert.equal(disk(), bytes, "the older checked batch did not replace the flat row");
			} finally { clearGh(); gate.release(); await older; }
		}
		const removed = { ...repos()[aName]!.issues[0], title: "A" };
		const gate = holdProjection(), showing = show(7);
		try {
			await Promise.race([gate.held, showing.then(() => assert.fail("show was not held"))]);
			changeStandIn((whole) => { whole.repos[aName].issues = []; });
			await readGithubList(a, true);
			assert.deepEqual(buckets()[aName].issues, [], "full fallback removed the issue");
		} finally { gate.release(); await showing; }
		assert.deepEqual(aReply().issues, [], "the older show cannot reinsert a removed row");
		const openA = repos()[aName]!.pulls[0];
		const staleDate = new Date(Date.now() - 3_600_000).toISOString();
		const heldSeven = () => {
			const gate = holdProjection(), result = show(7);
			return { ...gate, result, ready: Promise.race([gate.held, result.then(() => assert.fail("show #7 was not held"))]) };
		};
		for (const showAfter of [false, true]) {
			changeStandIn((whole) => {
				whole.repos[aName].issues = [removed];
				whole.repos[aName].pulls[0] = { ...openA, state: "CLOSED", closedAt: staleDate, updatedAt: staleDate };
			});
			await readListing(attached, true);
			let seven = showAfter ? undefined : heldSeven();
			let full: Promise<void> | undefined;
			const gate = `full-absence-${showAfter}`;
			try {
				await seven?.ready;
				changeStandIn((whole) => { whole.repos[aName].issues = []; });
				holdIssue(gate, aName, "closed");
				const from = calls().length;
				full = readGithubList(a, true);
				await Promise.race([held(gate), full.then(() => assert.fail("full refresh was not held"))]);
				await until("full open query returned without #7", () => calls().slice(from).some(({ args }) => args.join(" ").startsWith(`issue list --repo ${aName} --state open --limit 1000 --json number,title`)));
				await show(8, true); // A newer single-row publication overtakes the full refresh.
				if (showAfter) {
					changeStandIn((whole) => { whole.repos[aName].issues = [{ ...removed, title: "New show of #7" }]; });
					seven = heldSeven();
					await seven.ready;
				}
				letGo(gate);
				await full;
				assert.deepEqual(buckets()[aName].issues, [], "an overtaken full refresh still publishes absence");
				assert.equal(buckets()[aName].pulls[0].work, 7, "the newer full detail of #8 survived");
			} finally {
				letGo(gate);
				seven?.release();
				await Promise.all([full, seven?.result]);
				clearGh();
			}
			assert.deepEqual(aReply().issues.map(({ title }: { title: string }) => title), showAfter ? ["New show of #7"] : []);
		}
		step("overtaken full refresh fences an older show of #7, not a newer one");
		changeStandIn((whole) => { whole.repos[aName].issues = [removed]; whole.repos[aName].pulls[0] = openA; });
		await readListing(attached, true);
		changeStandIn((whole) => {
			whole.repos[aName].issues = [removed];
			whole.repos[aName].pulls[0] = { ...openA, state: "CLOSED", closedAt: staleDate, updatedAt: staleDate };
		});
		await readListing(attached, true);
		assert.equal(buckets()[aName].pulls[0].partial, true);
		const detail = holdProjection(), viewingPull = show(8, true);
		try {
			await Promise.race([detail.held, viewingPull.then(() => assert.fail("PR show was not held"))]);
			const start = calls().length;
			const since = buckets()[aName].readAt;
			await readGithubList(a, true);
			assertCommands(start, changeArgs(since, aName, true), folder);
			assert.equal(buckets()[aName].pulls[0].partial, true);
		} finally { detail.release(); await viewingPull; }
		assert.equal(aReply().pulls[0].partial, undefined);
		assert.equal(aReply().pulls[0].work, 7, "an incremental carry-forward did not replace a held whole PR");
		changeStandIn((whole) => { whole.repos[aName].pulls[0] = openA; });
		step("batch, single row, removal and carry-forward publish only what they decided");

		// Run the actual writer in a killable SQLite fixture. Expose its internals in that process only, not in the engine.
		const githubUrl = import.meta.resolve("../src/github.ts");
		const writerSource = `
			import { registerHooks } from "node:module";
			import { readFileSync, writeFileSync, renameSync } from "node:fs";
			import { Harness, createRegistry, defineDoc } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-durable"))};
			import { createModels } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"))};
			import { openNodeSqliteStorage } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-durable/storage/sqlite/node"))};
			import { BACKGROUND_CONTEXT as context } from ${JSON.stringify(import.meta.resolve("@earendil-works/chord/context"))};
			const { db, home, projectId, list, action, args, seed, admission, taskId } = JSON.parse(readFileSync(process.argv[2], "utf8"));
			const githubUrl = ${JSON.stringify(githubUrl)};
			registerHooks({ load(url, options, next) {
				if (url !== githubUrl) return next(url, options);
				let source = readFileSync(new URL(url), "utf8");
				if (admission === "lost-worker" || admission === "bad-answer") {
					const error = admission === "lost-worker"
						? { code: null, signal: null, killed: false, message: "the engine's worker for programs stopped" }
						: { code: 1, signal: null, killed: false, message: "invalid character x looking for beginning of value" };
					source = source.replace('import { runOffThread } from "./offthread.ts";',
						'import { runOffThread as actual } from "./offthread.ts";\\n' +
						'async function runOffThread(...args) { const result = await actual(...args); ' +
						'return args[1][1] === "edit" && result.error === null ? { error: ' + JSON.stringify(error) + ', stdout: "", stderr: "" } : result; }');
				}
				// A checked issue read (P4a2): something may happen just after a gh command answers, before its caller goes on.
				if (admission === "issue" || admission === "backend" || admission === "note" || admission === "labels" || admission === "make-label" || admission === "closing-read") source = source.replace('import { runOffThread } from "./offthread.ts";',
					'import { runOffThread as actual } from "./offthread.ts";\\n' +
					'async function runOffThread(...args) { const result = await actual(...args); await globalThis.afterGh?.(args[1]); return result; }');
				if (admission.startsWith("rebase-")) source = source.replace('return { issues: [...issues.values()].sort(byNumber.issues),',
					'await globalThis.afterIncrementalSnapshot(); return { issues: [...issues.values()].sort(byNumber.issues),');
				return {format: "module-typescript", shortCircuit: true,
					source: source + "\\nexport { write, keysOf, checkedWrites, checkedWorkReceiptIn, reconcileAll, GithubCall, callSiteOf, ledgerIn };"};
			}});
			const { github, Github, readListing, readGithubList, resolveGithubListIn, reconcileGithubList, githubListNote, write, keysOf, checkedWrites, checkedWorkReceiptIn, reconcileAll, GithubCall, callSiteOf, ledgerIn } = await import(githubUrl);
			const assertSame = (a, b) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error("replay did not share the admitted result"); };
			const { Teams, teams } = await import(${JSON.stringify(import.meta.resolve("../src/teams.ts"))});
			const { projects } = await import(${JSON.stringify(import.meta.resolve("../src/projects.ts"))});
			const harness = await Harness.open(await openNodeSqliteStorage(db), { registry: createRegistry(), models: createModels() }, context);
			const Claim = defineDoc({kind: "test.githubClaim", version: 1, scope: "task", initial: () => ({ steps: {} }), checkpointWhen: () => true});
			let probed, rollBackNextCommit = false;
			const testHarness = new Proxy(harness, { get(target, key) {
				if (key === "commit") return async (edit, ...rest) => {
					if (rollBackNextCommit) {
						rollBackNextCommit = false;
						return target.commit(async tx => { await edit(tx); throw new Error("test: interrupted before refusal persistence"); }, ...rest);
					}
					const result = await target.commit(edit, ...rest);
					if (probed) { const signal = probed; probed = undefined; signal(); }
					return result;
				};
				// The engine's mirror of pi2.github, made to differ from what is committed (P4c7): only readMirror snapshots it.
				if (key === "snapshot") return async (...args) => {
					const value = await target.snapshot(...args);
					return args[0]?.definition?.kind === "pi2.github" && value !== undefined && globalThis.mirrorAs !== undefined ? globalThis.mirrorAs(structuredClone(value)) : value;
				};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			}});
			const fixture = { home, harness: () => testHarness, context: () => context, agents: () => ({}), library: () => ({ conversations: {} }), broadcast() {}, log() {} };
			const feature = github({ready: new Promise(() => {})}, fixture);
			await projects({}, fixture).start();
			await teams({}, fixture).start();
			try {
				let reply = "done";
				const site = await harness.commit(tx => resolveGithubListIn(tx, projectId, list), context);
				const keys = keysOf(site, seed), id = keys.step(action);
				if (action.endsWith(".create")) args.body += "\\n\\n<!-- pi2:" + id + " -->";
				args.call = keys.call;
				let guards = 0;
				const check = async tx => {
					if (admission === "drift") (await tx.doc(Teams)).projects[projectId].teams[site.target.owner].list = "own";
					if (admission === "refuse" || (admission.startsWith("revoke") && ++guards > 1)) throw new Error("not public: old lead");
				};
				const claim = async tx => {
					const doc = await tx.doc(Claim, taskId), original = JSON.stringify([seed, action]);
					if (doc.steps[original]) return false;
					doc.steps[original] = true;
					return true;
				};
				if (admission === "receipt") await harness.commit(tx => checkedWorkReceiptIn(tx, site, {api: {taskId, callId: seed}, context}, {item: null, text: "Done"}), context);
				else if (admission === "flat") await write(site.target.project, id, action, args);
				else if (admission === "flat-recovery") { await feature.start(); await reconcileAll(site.target.project); }
				else if (admission.startsWith("rebase-")) {
					await feature.start();
					const checkedFirst = admission === "rebase-checked";
					let held, release;
					const heldSnapshot = new Promise(resolve => { held = resolve; });
					const resume = new Promise(resolve => { release = resolve; });
					globalThis.afterIncrementalSnapshot = () => { globalThis.afterIncrementalSnapshot = () => {}; held(); return resume; };
					Date.now = () => args.base + 120000;
					const older = checkedFirst ? readGithubList(site, true) : readListing(site.target.project, true);
					try {
						await Promise.race([heldSnapshot, older.then(() => { throw new Error("older batch never took an incremental snapshot"); })]);
						// All older commands have returned. Remove the extra indexed row before starting the newer queries.
						const stateFile = ${JSON.stringify(state)};
						const saved = JSON.parse(readFileSync(stateFile, "utf8"));
						const repo = saved.repos[site.repository.owner + "/" + site.repository.name];
						repo.issues = repo.issues.filter(issue => issue.number !== 11);
						writeFileSync(stateFile + ".rebase", JSON.stringify(saved));
						renameSync(stateFile + ".rebase", stateFile);
						Date.now = () => args.base + 240000;
						await (checkedFirst ? readListing(site.target.project, true) : readGithubList(site, true));
						const current = JSON.parse(readFileSync(home + "/github.json", "utf8"))[projectId][site.repository.owner + "/" + site.repository.name];
						assertSame(current.issues, []);
					} finally { release(); await older; }
				}
				else if (admission === "issue") {
					// Checked issue reads and refreshes (P4a2), each on the list it names, as it is bound at that moment.
					await feature.start();
					const out = [];
					const drift = () => harness.commit(async tx => { (await tx.doc(Teams)).projects[projectId].teams[site.target.owner].list = "own"; }, context);
					for (const one of args.reads) {
						if (one.folder !== undefined) {
							await harness.commit(async tx => { (await tx.doc(Teams)).projects[projectId].teams[site.target.owner].folder = one.folder; }, context);
							continue;
						}
						try {
							const at = await harness.commit(tx => resolveGithubListIn(tx, projectId, one.list ?? list), context);
							if (one.drift === "before") await drift();
							if (one.drift === "during") globalThis.afterGh = () => { globalThis.afterGh = undefined; return drift(); };
							if (one.refresh) {
								const note = one.drift === undefined ? () => githubListNote(at) : async () => "";
								const before = await note();
								out.push({ refreshed: await checkedWrites.refresh(at) ?? null, before, after: await note() });
								continue;
							}
							const issue = await checkedWrites.issue(at, one.number);
							out.push({ number: issue.number, title: issue.title, url: issue.url, state: issue.state });
						} catch (error) { out.push("refused" + (error.kind ? " (" + error.kind + ")" : "") + ": " + error.message); }
						finally { globalThis.afterGh = undefined; }
					}
					reply = JSON.stringify(out);
				}
				else if (admission === "labels") {
					// A checked read of label availability (P4c1), on the list each read names, as it is bound at that moment.
					const out = [];
					const drift = () => harness.commit(async tx => { (await tx.doc(Teams)).projects[projectId].teams[site.target.owner].list = "own"; }, context);
					for (const one of args.reads) {
						if (one.folder !== undefined) {
							await harness.commit(async tx => { (await tx.doc(Teams)).projects[projectId].teams[site.target.owner].folder = one.folder; }, context);
							continue;
						}
						try {
							const at = await harness.commit(tx => resolveGithubListIn(tx, projectId, one.list ?? list), context);
							if (one.drift === "before") await drift();
							if (one.drift === "during") globalThis.afterGh = () => { globalThis.afterGh = undefined; return drift(); };
							const told = await checkedWrites.labels(at, one.names);
							out.push({ told: told.map(({ name, standing }) => [name, standing]), frozen: Object.isFrozen(told) && told.every(Object.isFrozen) });
						} catch (error) { out.push("refused" + (error.kind ? " (" + error.kind + ")" : "") + ": " + error.message); }
						finally { globalThis.afterGh = undefined; }
					}
					reply = JSON.stringify(out);
				}
				else if (admission === "make-label") {
					// One of pi²'s labels made on a checked list (P4c2), or an issue's labels changed (P4c3): one invocation of a
					// task's call, its steps in turn, or the person's own action with no call.
					const task = args.task, call = args.person ? undefined : { api: { taskId: task, callId: seed }, context };
					let checks = 0;
					const authority = async tx => { const at = ++checks; if (args.deny === at) throw new Error("not public: narrowed"); };
					const step = checkedWrites.run(call, authority), out = [];
					const drift = () => harness.commit(async tx => { (await tx.doc(Teams)).projects[projectId].teams[site.target.owner].list = "own"; }, context);
					// Another creator, between this call's read and its make: straight into the stand-in's state, as GitHub would have it.
					const stateFile = ${JSON.stringify(state)};
					const theirs = label => {
						const saved = JSON.parse(readFileSync(stateFile, "utf8"));
						saved.repos[site.repository.owner + "/" + site.repository.name].labels.push(label);
						writeFileSync(stateFile + ".theirs", JSON.stringify(saved));
						renameSync(stateFile + ".theirs", stateFile);
					};
					for (const one of args.steps) {
						if (one.after !== undefined) globalThis.afterGh = async (argv) => {
							if (argv?.[0] !== (one.after.group ?? "label") || argv?.[1] !== one.after.on) return;
							globalThis.afterGh = undefined;
							if (one.after.drift) await drift();
							else if (one.after.theirs) theirs(one.after.theirs);
							else throw new Error("the answer was lost");
						};
						try {
							const at = await harness.commit(tx => resolveGithubListIn(tx, projectId, one.list ?? list), context);
							out.push(one.labels !== undefined ? await checkedWrites.changeLabels(step, at, one.labels.name ?? "status", one.labels.number ?? 7, one.labels.want)
								: one.label !== undefined ? await checkedWrites.makeLabel(step, at, one.label)
								: one.state !== undefined ? await checkedWrites.issueState(step, at, one.state.number ?? 7, one.state.want, ...(one.state.more === undefined ? [] : [one.state.more])) : await step(at, one.name, one.action, () => one.args));
						} catch (error) { out.push("refused: " + error.message); }
						finally { globalThis.afterGh = undefined; }
					}
					const steps = (await harness.snapshot(GithubCall, task, context))?.steps;
					reply = JSON.stringify({ out, checks, claims: steps === undefined || Object.keys(steps).length === 0 ? null : steps });
				}
				else if (admission === "backend") {
					// The read side of a checked list's backend (P4b1), on the target each read names, as it is bound at that moment.
					await feature.start();
					const backend = checkedWrites.lists(), out = [], person = { kind: "person" };
					const drift = () => harness.commit(async tx => { (await tx.doc(Teams)).projects[projectId].teams[site.target.owner].list = "own"; }, context);
					const shown = item => ({ id: item.id, title: item.title, state: item.state, filedBy: item.filedBy.kind, takenBy: item.takenBy, origin: Object.hasOwn(item, "origin") });
					for (const one of args.reads) {
						if (one.folder !== undefined) {
							await harness.commit(async tx => { (await tx.doc(Teams)).projects[projectId].teams[site.target.owner].folder = one.folder; }, context);
							continue;
						}
						const now = Date.now;
						// A minute on, so a list read asks GitHub rather than answering from the listing it read just now.
						if (one.later) Date.now = () => now() + 120000;
						try {
							const target = { project: { ...site.target.project, ...one.project }, list: one.list ?? list, owner: one.owner ?? site.target.owner };
							if (one.drift === "before") await drift();
							if (one.drift === "during") globalThis.afterGh = () => { globalThis.afterGh = undefined; return drift(); };
							if (one.op === "list") out.push((await backend.list(target, one.states === undefined ? {} : { states: one.states })).map(shown));
							else if (one.op === "show") out.push(shown(await backend.show(target, one.number)));
							else if (one.op === "finish") out.push(shown(await backend.show(target, one.number, { by: person, call: { api: { taskId, callId: seed }, context } })));
							else out.push(shown(await backend.apply(target, one.op, one.number ?? null, person, { text: "A note" })));
						} catch (error) { out.push("refused" + (error.kind ? " (" + error.kind + ")" : "") + ": " + error.message); }
						finally { globalThis.afterGh = undefined; Date.now = now; }
					}
					reply = JSON.stringify(out);
				}
				else if (admission === "contract") {
					// The writing contract of a checked list (P4b2), inert: nothing in the engine passes one yet.
					const out = [], seen = [], call = { api: { taskId, callId: seed }, context };
					const writing = (role, more = {}) => ({ call, ...more,
						checkIn: async () => { seen.push("check"); if (role instanceof Error) throw role; return role; },
						appliedIn: async (tx, at, result) => { seen.push("applied:" + (at === site) + ":" + result.item.id); if (more.failApplied) throw new Error("not public: staging failed"); return more.staged; } });
					const tried = async (run) => { try { await run(); out.push("ok"); } catch (error) { out.push("refused: " + error.message); } };
					const project = site.target.project, agent = (agentId, conversationId) => ({ kind: "agent", agentId, conversationId });
					const top = agent(project.orchestratorId, project.conversation), lead = agent("lead-b", 91), worker = agent("worker-b", 92);
					const item = { id: 7, title: "Held", text: "", state: "in_progress", tier: null, takenBy: { agentId: "worker-b", conversationId: 92 }, notes: [], result: null, filedBy: { kind: "person" }, createdAt: 1, updatedAt: 1, closedAt: null };
					const transition = (role, by, action = "release", at = site) => tried(() => harness.commit(tx => checkedWrites.transitionIn(tx, at, role === undefined ? undefined : writing(role), item, action, by), context));
					// The unconnected writes are refused even with the contract in hand, before its owner's check or any gh.
					const backend = checkedWrites.lists(writing({ lead: true }));
					for (const [op, number] of [["take", 7], ["assign", 7], ["file", null], ["release", 7]]) await tried(() => backend.apply({ project, list, owner: site.target.owner }, op, number, lead, { text: "A note" }));
					out.push(seen.splice(0));
					// The role the owner's check gave in this commit decides the rows the orchestrator may make, never the project's top.
					await transition({ lead: true }, lead);
					await transition({ lead: false }, top);
					await transition({ lead: true }, lead, "wait");
					await transition({ lead: false }, worker);
					await transition(undefined, top);
					await transition({ lead: "yes" }, lead);
					await transition({}, lead);
					await transition(new Error("not public: not this list's lead"), lead);
					await transition({ lead: true }, lead, "release", { ...site });
					out.push(seen.splice(0));
					// The receipt and the owner's staging of the result land in one commit, or neither does.
					const result = { before: item, item: { ...item, state: "open", takenBy: null } }, receipt = { item: result.item, text: "Released #7." };
					const applied = (given) => tried(() => harness.commit(tx => checkedWrites.appliedIn(tx, site, given, result, receipt), context));
					const { workReceiptOf } = await import(${JSON.stringify(import.meta.resolve("../src/work.ts"))});
					const receiptNow = async () => { const kept = await workReceiptOf({ api: { taskId, callId: seed, snapshot: harness.snapshot.bind(harness) }, context }); return kept === undefined ? null : [kept.list, kept.listName, kept.text, kept.item?.state, kept.change ?? null]; };
					await applied(writing({ lead: true }, { failApplied: true }));
					await applied(writing({ lead: true }, { staged: { change: 0 } }));
					out.push(seen.splice(0), await receiptNow());
					await applied(undefined);
					// The person's own action: staged under the owner's check with no call, and no receipt made up for it.
					const { call: _call, ...person } = writing({ lead: true });
					await applied(person);
					await applied(writing(new Error("not public: not this list's lead")));
					out.push(seen.splice(0), await receiptNow());
					await applied(writing({ lead: false }, { staged: { change: 41 } }));
					out.push(seen.splice(0), await receiptNow());
					reply = JSON.stringify(out);
				}
				else if (admission === "note") {
					// A note on a checked list (P4b3): each run is one invocation of the backend's apply, on the target it names.
					await feature.start();
					const { workReceipt, workReceiptOf } = await import(${JSON.stringify(import.meta.resolve("../src/work.ts"))});
					const out = [];
					const drift = () => harness.commit(async tx => { (await tx.doc(Teams)).projects[projectId].teams[site.target.owner].list = "own"; }, context);
					const staged = async () => (await harness.snapshot(Claim, taskId, context))?.steps.staged ?? 0;
					for (const one of args.runs) {
						const seen = [], call = one.task === undefined ? undefined : { api: { taskId: one.task, callId: one.seed, snapshot: harness.snapshot.bind(harness), commit: harness.commit.bind(harness) }, context };
						const stated = one.op === "wait" || one.op === "block" || one.op === "resume" || one.op === "reopen";
						let checks = 0;
						const writing = { ...(call === undefined ? {} : { call }),
							checkIn: async () => {
								const at = ++checks;
								seen.push("check");
								if (one.deny === at) {
									rollBackNextCommit = one.interruptRefusal === true;
									throw new Error("not public: not this list's lead");
								}
								return one.role ?? { lead: false };
							},
							appliedIn: async (tx, at, result) => {
								seen.push("applied:" + at.target.list + ":" + result.item.id + ":" + (one.op === "edit" ? result.before.title + ">" + result.item.title : one.op === "classify" ? result.before.tier + ">" + result.item.tier
									: stated ? result.before.state + ">" + result.item.state + ":" + result.item.notes.length + ":" + result.item.takenBy?.agentId : result.item.notes.length));
								const doc = await tx.doc(Claim, taskId);
								doc.steps.staged = (doc.steps.staged ?? 0) + 1;
								// A probe's staging is refused, so it leaves no receipt, but says the notes it would have staged.
								if (one.probe) one.staging = result.item.notes.map(note => [note.by.kind, note.text]);
								// Whose the staged item is, before and after: its holder, filer and notes' authors.
								if (one.whole) one.wholeStaged = [result.before, result.item].map(whose);
								if (one.failApplied || one.probe) throw new Error("not public: staging failed");
								return one.change === undefined ? undefined : { change: one.change };
							} };
						if (one.legacy) await harness.commit(tx => workReceipt(tx, call, { item: null, text: "A legacy answer" }), context);
						// A mirror older than the commit (its take, or filing, not read yet), or one whose take names another holder (a filing, filer).
						if (one.mirror !== undefined) globalThis.mirrorAs = (doc) => {
							for (const entry of Object.values(doc.lists ?? {})) {
								const take = entry.intents[one.mirror.take];
								if (take === undefined) continue;
								if (one.mirror.as === "stale") delete entry.intents[one.mirror.take];
								else take.args = { ...take.args, by: { kind: "agent", agentId: "worker-c", conversationId: 93 }, holder: { agentId: "worker-c", conversationId: 93 } };
							}
							return doc;
						};
						if (one.drift) await drift();
						let skip = one.after?.skip ?? 0;
						if (one.after !== undefined) globalThis.afterGh = async (argv) => {
							if (argv?.[1] !== one.after.on || skip-- > 0) return;
							globalThis.afterGh = undefined;
							if (one.after.drift) await drift();
							// Model an outside change just after the command answered, in the stand-in only.
							else if (one.after.reopened || one.after.set) {
								const stateFile = ${JSON.stringify(state)}, saved = JSON.parse(readFileSync(stateFile, "utf8"));
								Object.assign(saved.repos[site.repository.owner + "/" + site.repository.name].issues.find(issue => issue.number === 7),
									one.after.set ?? { state: "OPEN", stateReason: "REOPENED", closedAt: null });
								writeFileSync(stateFile + ".theirs", JSON.stringify(saved));
								renameSync(stateFile + ".theirs", stateFile);
							}
							else throw new Error("not public: the answer was lost");
						};
						const whose = (item) => item == null ? null : { holder: item.takenBy?.agentId ?? null, filedBy: item.filedBy.kind === "agent" ? item.filedBy.agentId : item.filedBy.kind, notes: item.notes.map(note => [note.by.kind, note.text]) };
						const before = await staged(), target = { project: site.target.project, list: one.list ?? list, owner: one.owner ?? site.target.owner };
						const by = one.by === "person" ? { kind: "person" } : one.by === "other" ? { kind: "agent", agentId: "worker-c", conversationId: 93 } : { kind: "agent", agentId: "worker-b", conversationId: 92 };
						if (one.overlap !== undefined) {
							// P4d15 probe: the first invocation held at its staging commit, the only commit it makes through the call's own
							// api, so after every step is confirmed and outside any transaction; the same call run again whole meanwhile.
							let reached, go;
							const atStaging = new Promise(resolve => { reached = resolve; }), held = new Promise(resolve => { go = resolve; });
							const gated = { ...writing, call: { ...call, api: { ...call.api, commit: async (...given) => { reached(); await held; return call.api.commit(...given); } } } };
							const again = { ...writing, appliedIn: async (...given) => { await writing.appliedIn(...given); return { change: one.overlap.change }; } };
							const settle = (running) => running.then(item => ({ state: item.state }), error => ({ refused: error.message }));
							const receiptNow = async () => { const kept = await workReceiptOf(call); return kept === undefined ? null : { change: kept.change ?? null, item: kept.item }; };
							// The first's answer whole, to tell the winner's item, the replay's receipt, from one the first made up itself.
							const canon = (value) => JSON.stringify(value, (_key, part) => part !== null && typeof part === "object" && !Array.isArray(part) ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => a < b ? -1 : 1)) : part);
							const firstRun = checkedWrites.lists(gated).apply(target, one.op, 7, by, one.args ?? {}), first = settle(firstRun);
							const paused = await Promise.race([atStaging.then(() => true), first.then(() => false)]);
							const stagedPaused = await staged() - before;
							const second = paused ? await settle(checkedWrites.lists(again).apply(target, one.op, 7, by, one.args ?? {})) : null;
							const between = await receiptNow(), stagedBetween = await staged() - before;
							go();
							const firstDone = await first, firstItem = await firstRun.catch(() => null), after = await receiptNow();
							out.push({ paused, stagedPaused, second, stagedBetween, between: between?.change ?? null, first: firstDone, staged: await staged() - before,
								after: after?.change ?? null, receiptKept: between !== null && JSON.stringify(between) === JSON.stringify(after),
								firstIsWinner: firstItem !== null && between !== null && canon(firstItem) === canon(between.item) });
							continue;
						}
						let ran;
						try {
							const item = await checkedWrites.lists(one.unwritten ? undefined : writing).apply(target, one.op ?? "note", one.number === undefined ? 7 : one.number, by, one.args ?? { text: one.text ?? "A checked note" });
							ran = one.op === "edit" ? { id: item.id, title: item.title, text: item.text, ...(one.filer ? { filedBy: item.filedBy } : {}) } : one.op === "classify" ? { id: item.id, tier: item.tier, ...(one.whole ? { whose: whose(item) } : {}) }
								: stated ? { id: item.id, state: item.state, holder: item.takenBy?.agentId ?? null, notes: item.notes.map(note => [note.by.kind, note.text]) }
								: { id: item.id, notes: item.notes.map(note => [note.by.kind, note.text]) };
						} catch (error) { ran = { refused: error.message }; }
						finally { globalThis.afterGh = undefined; globalThis.mirrorAs = undefined; }
						const kept = call === undefined ? undefined : await workReceiptOf(call);
						out.push({ ...ran, ...(one.probe ? { staging: one.staging ?? null } : {}), ...(one.whole ? { wholeStaged: one.wholeStaged ?? null, wholeReceipt: whose(kept?.item) } : {}), seen, staged: await staged() - before,
							receipt: kept === undefined ? null : { list: kept.list ?? null, listName: kept.listName ?? null, change: kept.change ?? null, notes: kept.item?.notes.length ?? null, ...(one.op === "classify" ? { tier: kept.item?.tier ?? null } : {}), ...(stated ? { state: kept.item?.state ?? null } : {}) } });
					}
					reply = JSON.stringify(out);
				}
				else if (admission === "claim-evidence" || admission === "claim-race") {
					// Only fixture seeding writes. The helper gets a checked site and each case's separately committed ledger.
					const before = (await harness.snapshot(Github, context)).lists[list].intents;
					const set = intents => harness.commit(async tx => { (await tx.doc(Github)).lists[list].intents = intents; }, context);
					const out = [];
					try {
						for (const one of args.cases) {
							const expected = { site, call: keys.call, ...args.expected, ...one.expected };
							const intents = { ...before, ...one.others };
							if (one.record !== undefined) intents[keys.step("claim")] = { ...one.record, args: { site: callSiteOf(site), ...one.record.args } };
							await set(intents);
							out.push(await harness.commit(async tx => {
								const ledger = await ledgerIn(tx, site);
								if (admission === "claim-evidence") return checkedWrites.claimEvidence(one.issue, ledger, expected);
								// A case with a wire reply is decoded first (P4e4), on this site's repository and the expected number.
								const read = Object.hasOwn(one, "wire") ? checkedWrites.claimRaceRead(one.wire, { ...one.pins, repository: site.repository, number: expected.number }) : one.read;
								// The whole race, so each case names its kind, its claim, the winner and any defensive rival exactly.
								return checkedWrites.claimRace(read, ledger, expected);
							}, context));
						}
					} finally { await set(before); }
					reply = JSON.stringify(out);
				}
				else if (admission === "closing-read") {
					// A checked finish's or close's deciding read (P4d4). A run may first post a closing's own steps, or a note, as one
					// invocation of the real step runner of its task's call; then the read alone, which writes nothing. A run with op
					// "comment" makes the closing's first step instead (P4d5), and with then one more step through the step it answers.
					// With op "done" the whole closing runs through the private backend (P4d10). The owner's staging is counted
					// in its commit, so a staging refused (failApplied) counts nothing; narrow: from that check on, not the lead.
					await feature.start();
					const { workReceiptOf } = await import(${JSON.stringify(import.meta.resolve("../src/work.ts"))});
					const staged = async () => (await harness.snapshot(Claim, taskId, context))?.steps.staged ?? 0;
					const out = [];
					const drift = () => harness.commit(async tx => { (await tx.doc(Teams)).projects[projectId].teams[site.target.owner].list = "own"; }, context);
					for (const one of args.runs) {
						const call = one.task === undefined ? undefined : { api: { taskId: one.task, callId: one.seed, snapshot: harness.snapshot.bind(harness), commit: harness.commit.bind(harness) }, context };
						const by = one.by === "person" ? { kind: "person" } : one.by;
						let checks = 0;
						// rebind: the list bound otherwise inside that check's own commit, which the commit must then refuse whole.
						const writing = { ...(call === undefined ? {} : { call }), checkIn: async (tx) => {
							const at = ++checks;
							if (one.rebind === at) (await tx.doc(Teams)).projects[projectId].teams[site.target.owner].list = "own";
							if (one.deny === at) {
								rollBackNextCommit = one.interruptRefusal === true;
								throw new Error("not public: not this list's lead");
							}
							return one.narrow !== undefined && at >= one.narrow ? { lead: false } : one.role ?? { lead: false };
						}, ...(one.op !== "done" ? {} : { appliedIn: async (tx, at, result) => {
							const doc = await tx.doc(Claim, taskId);
							doc.steps.staged = (doc.steps.staged ?? 0) + 1;
							one.stagedAs = [at.target.list, ...[result.before, result.item].map(item => [item.state, item.takenBy?.agentId ?? null, item.heldAtClose?.agentId ?? null, item.result])];
							if (one.failApplied) throw new Error("not public: staging failed");
							return one.change === undefined ? undefined : { change: one.change };
						} }) };
						const stagedBefore = await staged();
						try {
							const at = await harness.commit(tx => resolveGithubListIn(tx, projectId, one.list ?? list), context);
							const line = by.kind === "agent" ? "*From an agent that was deleted, an agent of the pi² project “" + at.target.project.name + "”.*\\n\\n" : "";
							const posted = (text, id) => line + text + "\\n\\n<!-- pi2:" + id + " -->";
							if (one.post !== undefined) {
								const step = checkedWrites.run(call, async () => {}), asked = one.asked;
								const words = "**" + (asked.as === "done" ? "Done" : "Dropped") + ".**" + (asked.text ? " " + asked.text : "");
								if (one.post.includes("note")) await step(at, "note", "issue.comment", id => ({ number: 7, role: "note", by, body: posted("A note", id), summary: "commenting on #7" }));
								if (one.post.includes("comment")) await step(at, "done", "issue.comment", id => ({ number: 7, role: asked.as, action: asked.action, by, body: posted(words, id), summary: "commenting on #7" }));
								if (one.post.includes("labels")) await checkedWrites.changeLabels(step, at, "closed", 7, { state: asked.as, tier: "unchanged", extra: [] });
								if (one.post.includes("close")) await checkedWrites.issueState(step, at, 7, asked.as === "done" ? "completed" : "not planned", { was: { state: one.was ?? "in_progress" } });
							}
							// This call's own ids as the read will look for them, beside those the step runner recorded under.
							const own = call === undefined ? null : checkedWrites.closingOwn(at, call), keys = keysOf(at, one.seed ?? "");
							const ids = own === null ? null : { origin: own.origin, call: own.call === keys.call ? own.call : null, steps: Object.fromEntries(["done", "labels:closed", "close"].map(name => [name, own.step(name) === keys.step(name) ? own.step(name) : null])) };
							// Just after a gh command of this run answered: the list bound otherwise, #7 changed by someone else on GitHub
							// (a comment dropped by its index, one pushed, fields set: straight into the stand-in's state), or its answer lost.
							// skip: that many such commands answer first. mutate: what was asked, and who asks, changed in the caller's own
							// objects after the first command, which must change nothing of what the call goes on with.
							let skip = one.after?.skip ?? 0;
							const asked = { ...one.asked }, actor = by.kind === "agent" ? { ...by } : by;
							if (one.mutate) globalThis.afterGh = async () => {
								globalThis.afterGh = undefined;
								Object.assign(asked, { action: "close", as: "dropped", text: "Changed." });
								if (actor.kind === "agent") Object.assign(actor, { agentId: "worker-c", conversationId: 93 });
							};
							if (one.after !== undefined) globalThis.afterGh = async (argv) => {
								if (argv?.[1] !== one.after.on || skip-- > 0) return;
								globalThis.afterGh = undefined;
								if (one.after.drift) await drift();
								else if (one.after.change !== undefined) {
									const stateFile = ${JSON.stringify(state)}, saved = JSON.parse(readFileSync(stateFile, "utf8")), { drop, push, set } = one.after.change;
									const issue = saved.repos[site.repository.owner + "/" + site.repository.name].issues.find(row => row.number === 7);
									if (drop !== undefined) issue.comments.splice(drop, 1);
									if (push !== undefined) issue.comments.push(push);
									Object.assign(issue, set ?? {});
									writeFileSync(stateFile + ".theirs", JSON.stringify(saved));
									renameSync(stateFile + ".theirs", stateFile);
								}
								else throw new Error("not public: the answer was lost");
							};
							if (one.op === "replay") {
								const name = one.step ?? "done";
								const kind = name === "done" ? "issue.comment" : name === "close" ? "issue.close" : "issue.labels";
								out.push({ result: await checkedWrites.write(at, keys.step(name), kind, {}) });
								continue;
							}
							if (one.op === "done") {
								if (one.forgetBinding || one.forgetInvocation) await harness.commit(async tx => {
									const claims = await tx.doc(GithubCall, call.api.taskId);
									if (one.forgetBinding) claims.site = "";
									if (one.forgetInvocation) delete claims.stateInvocation;
								}, context);
								if (one.overlap !== undefined) {
									// Two invocations of one call at once (P4d15 probe): the first held at its staging commit, the only commit it
									// makes through the call's own api, so after every step is confirmed and outside any transaction; the same
									// task's call run again whole meanwhile, its staging answering another change; then the first let go.
									let reached, go;
									const atStaging = new Promise(resolve => { reached = resolve; }), held = new Promise(resolve => { go = resolve; });
									const gated = { ...writing, call: { ...call, api: { ...call.api, commit: async (...given) => { reached(); await held; return call.api.commit(...given); } } } };
									const again = { ...writing, appliedIn: async (...given) => { await writing.appliedIn(...given); return { change: one.overlap.change }; } };
									const { action, ...rest } = asked;
									const settle = (running) => running.then(item => ({ state: item.state, result: item.result }), error => ({ refused: error.message }));
									const receiptNow = async () => { const kept = await workReceiptOf(call); return kept === undefined ? null : { change: kept.change ?? null, item: kept.item }; };
									// The first's answer whole, to tell the winner's item, the replay's receipt, from one the first made up itself.
									const canon = (value) => JSON.stringify(value, (_key, part) => part !== null && typeof part === "object" && !Array.isArray(part) ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => a < b ? -1 : 1)) : part);
									const firstRun = checkedWrites.lists(gated).apply(at.target, action, 7, actor, rest), first = settle(firstRun);
									const paused = await Promise.race([atStaging.then(() => true), first.then(() => false)]);
									const stagedPaused = await staged() - stagedBefore;
									const second = paused ? await settle(checkedWrites.lists(again).apply(at.target, action, 7, actor, rest)) : null;
									const between = await receiptNow(), stagedBetween = await staged() - stagedBefore;
									go();
									const firstDone = await first, firstItem = await firstRun.catch(() => null), after = await receiptNow();
									out.push({ paused, stagedPaused, second, stagedBetween, between: between?.change ?? null, first: firstDone, staged: await staged() - stagedBefore,
										after: after?.change ?? null, receiptKept: between !== null && JSON.stringify(between) === JSON.stringify(after),
										firstIsWinner: firstItem !== null && between !== null && canon(firstItem) === canon(between.item) });
									continue;
								}
								let item;
								try {
									const { action, ...args } = asked;
									const backend = checkedWrites.lists(one.unwritten ? undefined : writing);
									item = await backend.apply(at.target, action, one.number === undefined ? 7 : one.number, actor, args);
								} catch (error) { item = { refused: error.message }; }
								const kept = call === undefined ? undefined : await workReceiptOf(call);
								const shownItem = item.refused !== undefined ? item : { state: item.state, holder: item.takenBy?.agentId ?? null, heldAtClose: item.heldAtClose?.agentId ?? null, result: item.result,
									notes: item.notes.map(note => note.text), closedAt: item.closedAt };
								out.push({ ...shownItem, checks, staged: await staged() - stagedBefore, stagedAs: one.stagedAs ?? null,
									receipt: kept === undefined ? null : { list: kept.list ?? null, listName: kept.listName ?? null, change: kept.change ?? null, state: kept.item?.state ?? null, result: kept.item?.result ?? null } });
								continue;
							}
							const decided = await (one.op === "comment" ? checkedWrites.closingComment : one.op === "labels" ? checkedWrites.closingLabels : one.op === "state" ? checkedWrites.closingState : checkedWrites.closingRead)(at, one.number ?? 7, actor, asked, writing);
							let then;
							if (one.then !== undefined) {
								// The labels' change as a later piece will make it, or a bare step that asks for no proof of its own.
								try { then = one.then === "labels" ? await checkedWrites.changeLabels(decided.step, at, "closed", 7, { state: one.asked.as, tier: "unchanged", extra: [] })
									: await decided.step(at, "labels:closed", "issue.labels", () => ({ number: 7, want: { state: one.asked.as, tier: "unchanged", extra: [] }, add: [], remove: ["in progress"], summary: "labelling #7" })); }
								catch (error) { then = "refused: " + error.message; }
							}
							out.push({ kind: decided.kind, state: decided.before.state, holder: decided.before.takenBy?.agentId ?? null, heldAtClose: decided.before.heldAtClose?.agentId ?? null,
								claims: decided.claims, frozen: Object.isFrozen(decided) && Object.isFrozen(decided.claims), checks, ids, ...(then === undefined ? {} : { then }), ...(decided.labels === undefined ? {} : { labels: decided.labels }), ...(decided.state === undefined ? {} : { closed: decided.state }) });
						} catch (error) { out.push({ refused: error.message, checks }); }
						finally { globalThis.afterGh = undefined; }
					}
					reply = JSON.stringify(out);
				}
				else if (admission === "run" || admission === "run-nocall") {
					// One invocation of the step runner: with the task's call, or as the person's action with none.
					const call = admission === "run" ? {api: {taskId, callId: seed}, context} : undefined;
					let checks = 0;
					const authority = async tx => {
						const at = ++checks;
						if (args.drift === at) (await tx.doc(Teams)).projects[projectId].teams[site.target.owner].list = "own";
						else if (args.deny === at) throw new Error("not public: narrowed");
					};
					const step = checkedWrites.run(call, authority), out = [];
					for (const one of args.steps) {
						if (one.folder !== undefined) {
							await harness.commit(async tx => { (await tx.doc(Teams)).projects[projectId].teams[site.target.owner].folder = one.folder; }, context);
							continue;
						}
						try {
							const at = await harness.commit(tx => resolveGithubListIn(tx, projectId, one.list ?? list), context);
							out.push(await step(at, one.name, one.action, id => one.action.endsWith("comment") ? { ...one.args, body: one.args.body + "\\n\\n<!-- pi2:" + id + " -->" } : one.args));
						} catch (error) { out.push("refused: " + error.message); }
					}
					reply = JSON.stringify({ out, checks, claims: call === undefined ? null : (await harness.snapshot(GithubCall, taskId, context)) ?? null });
				}
				else if (["original", "drift", "race", "revoke-original", "lost-worker", "bad-answer"].includes(admission)) {
					const admit = ["issue.create", "pr.create", "issue.comment", "pr.comment"].includes(action) ? checkedWrites.admitCreateIn : checkedWrites.admitWriteIn;
					const ticket = await admit(site, id, action, args, check, claim);
					try {
						if (admission === "race") {
							await reconcileGithubList(site, "active");
							const prepared = new Promise(resolve => { probed = resolve; });
							const replay = write(site, id, action, args, check);
							void replay.catch(() => {});
							await prepared;
							assertSame(await ticket.dispatch(), await replay);
						} else await ticket.dispatch();
					} finally { ticket.abandon(); }
				} else await write(site, id, action, args, admission === "none" ? undefined : check);
				process.send(reply);
			} catch (error) { process.send(error.message); }
			finally { await harness.close(context); process.disconnect(); }
		`;
		const writerFile = join(ghFolder, "journal-writer.mjs");
		writeFileSync(writerFile, writerSource);
		writeFileSync(`${state}.capture-argv`, "");
		// Each writer's input is a file of its own in the stand-in's folder, never its argv: Linux caps one argument at 128 KiB
		// (MAX_ARG_STRLEN), and the claim cases together passed it (E2BIG). The folder goes with the stand-in's at exit (#1701).
		const writerInputs = join(ghFolder, "journal-writer-inputs");
		mkdirSync(writerInputs);
		let writerInput = 0;
		const startWriter = (action: string, args: object, seed: string, admission = "allow", list = bList) => {
			const input = join(writerInputs, `${++writerInput}.json`);
			writeFileSync(input, JSON.stringify({ db: join(home, "pr-seam.sqlite"), home, projectId: top, list, action, args, seed, admission, taskId }), { flag: "wx" });
			return spawn(process.execPath, [writerFile, input], { env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
		};
		const writerReply = (writer: ReturnType<typeof startWriter>) => {
			let reply: string | undefined;
			writer.on("message", (message) => { reply = String(message); });
			return () => reply;
		};
		const reopenWriterHarness = async () => {
			harness = await openHarness();
			await projects({} as Host, engineFixture).start!();
			await teams({} as Host, engineFixture).start!();
		};
		const writeResult = async (...args: Parameters<typeof startWriter>) => {
			await harness.close(context);
			try {
				const writer = startWriter(...args), reply = writerReply(writer);
				assert.deepEqual(await once(writer, "close"), [0, null]);
				return reply();
			} finally { await reopenWriterHarness(); }
		};
		const interrupted = async (when: "before" | "after", argv: string[], ...args: Parameters<typeof startWriter>) => {
			await harness.close(context);
			const name = `journal-${args[2]}`;
			changeStandIn((whole) => { whole.block = { match: argv.join(" "), when, name }; });
			const writer = startWriter(args[0], args[1], args[2], args[3] ?? "original", args[4]), reply = writerReply(writer);
			try {
				await until(`the writer holds ${name}`, () => existsSync(`${state}.blocked.${name}`), {
					over: () => writer.exitCode !== null || writer.signalCode !== null ? reply() ?? "writer exited without a reply" : undefined,
				});
				const id = heldRun(`${state}.blocked.${name}`);
				try { assert.deepEqual(readFileSync(`${state}.argv.${id}`, "utf8").split("\0"), [args[4] === aList ? folder : ownerFolder, ...argv, ""]); }
				finally { await stop(writer, "SIGKILL"); await endHeld(`${state}.blocked.${name}`); }
			} finally {
				await stop(writer, "SIGKILL");
				clearGh();
				await reopenWriterHarness();
			}
		};
		const originalIssues = repos()[aName]!.issues;
		const realTime = Date.now;
		for (const [index, side] of ["rebase-checked", "rebase-flat"].entries()) {
			const base = realTime() + (index + 1) * 31 * 60_000;
			const closed = (number: number, until: number) => ({ ...originalIssues[0], number, title: `Closed #${number}`,
				state: "CLOSED", stateReason: "COMPLETED", closedAt: new Date(until - 7 * 86_400_000).toISOString(), updatedAt: new Date(until - 7 * 86_400_000).toISOString() });
			changeStandIn((whole) => { whole.repos[aName].issues = [closed(7, base + 180_000), closed(9, base + 60_000)]; });
			try { Date.now = () => base; await readListing(attached, true); }
			finally { Date.now = realTime; }
			assert.deepEqual(buckets()[aName].issues.map(({ id }: { id: number }) => id), [9, 7]);
			changeStandIn((whole) => { whole.repos[aName].issues.push({ ...closed(11, base + 3600_000), updatedAt: new Date(base).toISOString() }); });
			const before = calls().length, since = buckets()[aName].readAt;
			assert.equal(await writeResult("issue.edit", { base }, side, side, aList), "done");
			assertCommands(before, [...changeArgs(since, aName), ...changeArgs(since, aName, true)], folder);
			assert.deepEqual(buckets()[aName].issues.map(({ id }: { id: number }) => id), [11], "only the older batch's fetched row can land after expiry");
		}
		changeStandIn((whole) => { whole.repos[aName].issues = originalIssues; });
		step("overtaken checked and flat batches both rebase after newer expiry");

		{
			const flatDoc = JSON.stringify(await harness.snapshot(Github, context)), gh = started();
			assert.equal((JSON.parse(flatDoc) as GithubDoc).lists, undefined, "no team ledger yet");
			let commits = 0;
			afterListingCommit = () => { commits++; };
			try { assert.deepEqual(await retireSettledGithubLists(Date.now() + 3650 * 86_400_000), []); }
			finally { afterListingCommit = undefined; }
			assert.deepEqual([commits, started(), JSON.stringify(await harness.snapshot(Github, context))], [0, gh, flatDoc]);
			step("with no team ledger, retiring commits nothing and leaves pi2.github's bytes as they were");
		}
		const journal = async () => await harness.snapshot(Github, context) as unknown as GithubDoc;
		const bEntry = async () => (await journal()).lists?.[bList];
		const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
		const intentId = (seed: string, action: string) => hash(`${hash(JSON.stringify([top, bList, seed]))}\n${action}`);
		const bodyFor = (text: string, seed: string, action: string) => `${text}\n\n<!-- pi2:${intentId(seed, action)} -->`;
		const bOrigin = { projectId: top, list: bList, owner };
		await setProject((row) => { row.repository = attached.repository; });
		await setTeam((row) => { row.list = bRepo; row.folder = ownerFolder; });
		await readListing(attached, true);
		const liveB = await resolve(bList);
		await commit(async (tx) => {
			const doc = await tx.doc(Github) as unknown as GithubDoc;
			Object.assign(doc.projects[top]!.intents, {
				oldPending: { id: "oldPending", action: "issue.close", args: { finish: true, number: 7 }, state: "pending", at: 1 },
				oldUnknown: { id: "oldUnknown", action: "issue.create", args: {}, state: "unknown", at: 1 },
			});
		});
		const oldProject = JSON.stringify((await journal()).projects);
		const aRepo = JSON.stringify(repos()[aName]);
		assert.equal((await journal()).lists, undefined);
		from = calls().length;
		const beforeRefusal = started();
		for (const admission of ["none", "drift"]) assert.equal(await writeResult("issue.create", { title: "Not admitted", body: "" }, admission, admission), `Unknown list: ${bList}`);
		assert.equal(started(), beforeRefusal);
		assert.equal((await journal()).lists, undefined);
		assert.equal(JSON.stringify(repos()[bName]), JSON.stringify(JSON.parse(repositories)[bName]));
		changeStandIn((whole) => { whole.repos[bName].next = 9; });
		const bAuthor = { kind: "agent", agentId: "list-b-agent", conversationId: 202 };
		const create = async (when: "after" | "before", title: string, seed: string) => {
			await interrupted(when, ["issue", "create", "--repo", bName, "--title", title, "--body", bodyFor(title, seed, "issue.create")],
				"issue.create", { title, body: title, by: bAuthor }, seed, "original");
			assert.equal((await bEntry())?.intents[intentId(seed, "issue.create")]?.state, "pending");
		};
		const issueLook = ["issue", "list", "--repo", bName, "--state", "all", "--limit", "30", "--json", "number,title,body,url"];
		await create("after", "Made in B", "once");
		await reconcileGithubList(liveB, "active");
		await reconcileGithubList(liveB, "active");
		assertCommands(from, [issueLook], ownerFolder);
		assert.deepEqual((await bEntry())?.intents[intentId("once", "issue.create")]?.result, { number: 9, url: `https://github.com/${bName}/issues/9` });
		assert.equal((await bEntry())?.intents[intentId("once", "issue.create")]?.created, undefined, "a look's find is no direct evidence");
		assert.equal(recordedGithubAuthor(await journal(), { projectId: top, list: bList, owner, repository: bRepo, kind: "issue", number: 9 }), "unknown");
		assert.deepEqual(repos()[bName]!.issues.map((issue) => issue.title), ["B", "Made in B"]);
		assert.equal(JSON.stringify(repos()[aName]), aRepo);
		step("crash after B takes a write recovers its marker once, with no command against A");

		await create("before", "Lost in B", "lost");
		const lostId = intentId("lost", "issue.create");
		from = calls().length;
		await reconcileGithubList(liveB, "observation");
		assert.equal((await bEntry())?.intents[lostId]?.state, "pending");
		await reconcileGithubList(liveB, "active");
		assert.equal((await bEntry())?.intents[lostId]?.state, "pending");
		assert.match(String(await writeResult("issue.create", { title: "Lost in B", body: "Lost in B" }, "lost", "none")), /could not tell whether GitHub took this/);
		assertCommands(from, [issueLook, issueLook, issueLook], ownerFolder);
		assert.deepEqual(repos()[bName]!.issues.map((issue) => issue.title), ["B", "Made in B"]);
		step("a missing create marker leaves the first attempt pending without repeating it");

		// Only the create's own words are its issue (#1624): one that carries its marker with its text changed is not, so
		// the lost create stays pending, unknown and not made again, as when nothing carries it.
		const bIssues = JSON.stringify(repos()[bName]!.issues);
		const bIssue = (number: number, title: string, body: string, createdAt = new Date().toISOString()) =>
			({ ...JSON.parse(bIssues)[1], number, title, body, comments: [], createdAt, url: `https://github.com/${bName}/issues/${number}` });
		const lands = (...items: unknown[]) => changeStandIn((whole) => { whole.repos[bName].issues = [...JSON.parse(bIssues), ...items]; });
		lands(bIssue(40, "Lost in B", bodyFor("Lost in B, changed", "lost", "issue.create")));
		from = calls().length;
		await reconcileGithubList(liveB, "active");
		assert.equal((await bEntry())?.intents[lostId]?.state, "pending", "a changed text carrying its marker is not its create");
		assert.match(String(await writeResult("issue.create", { title: "Lost in B", body: "Lost in B" }, "lost", "none")), /could not tell whether GitHub took this/);
		assertCommands(from, [issueLook, issueLook], ownerFolder);
		assert.equal(repos()[bName]!.issues.length, 3, "nothing made again");

		// A create landed late among other items carrying its marker: only the one exact first carrier at a valid address
		// is its own. Copies, a text changed before its copy, another title, a quote alone or another kind's address leave it
		// unresolved, and nothing is made again; with the original first and only a quote after it, the original is found.
		const doubtId = intentId("doubt", "issue.create"), doubtBody = bodyFor("Doubt in B", "doubt", "issue.create");
		await create("before", "Doubt in B", "doubt");
		const doubtful: [string, unknown[]][] = [
			["copied", [bIssue(41, "Doubt in B", doubtBody), bIssue(42, "Doubt in B", doubtBody)]],
			["copied with other line ends", [bIssue(41, "Doubt in B", doubtBody), bIssue(42, "Doubt in B", `${doubtBody.replace(/\n/g, "\r\n")}\n`)]],
			["changed, after a copy as it was", [bIssue(41, "Doubt in B", `${doubtBody}\n\nEdited.`), bIssue(42, "Doubt in B", doubtBody)]],
			["retitled", [bIssue(41, "Doubt in B, retitled", doubtBody)]],
			["quoted alone", [bIssue(41, "Doubt in B", `> ${doubtBody}`)]],
			["at a pull request's address", [{ ...bIssue(41, "Doubt in B", doubtBody), url: `https://github.com/${bName}/pull/41` }]],
			["in another repository", [{ ...bIssue(41, "Doubt in B", doubtBody), url: "https://github.com/example/elsewhere/issues/41" }]],
			// A malformed or foreign row beside the one exact item: the reply is not whole, so it proves nothing.
			["beside a number given as text", [bIssue(41, "Doubt in B", doubtBody), { ...bIssue(43, "Other", "Other"), number: "43" }]],
			["beside a row with no address", [bIssue(41, "Doubt in B", doubtBody), { ...bIssue(43, "Other", "Other"), url: undefined }]],
			["beside an address of another number", [bIssue(41, "Doubt in B", doubtBody), { ...bIssue(43, "Other", "Other"), url: `https://github.com/${bName}/issues/44` }]],
			["beside a number given twice", [bIssue(41, "Doubt in B", doubtBody), bIssue(43, "Other", "Other"), bIssue(43, "Again", "Again")]],
			["beside a row with no text", [bIssue(41, "Doubt in B", doubtBody), { ...bIssue(43, "Other", "Other"), body: null }]],
			["beside another repository's row", [bIssue(41, "Doubt in B", doubtBody), { ...bIssue(43, "Other", "Other"), url: "https://github.com/example/elsewhere/issues/43" }]],
		];
		for (const [how, items] of doubtful) {
			lands(...items);
			from = calls().length;
			assert.match(String(await writeResult("issue.create", { title: "Doubt in B", body: "Doubt in B" }, "doubt", "none")), /could not tell whether GitHub took this/, how);
			assertCommands(from, [issueLook], ownerFolder);
			assert.equal((await bEntry())?.intents[doubtId]?.state, "pending", how);
			assert.equal(repos()[bName]!.issues.length, 2 + items.length, `${how}: nothing made again`);
		}
		lands(bIssue(41, "Doubt in B", doubtBody), bIssue(42, "Doubt in B", `> ${doubtBody}\n\nSee #41.`));
		assert.equal(await writeResult("issue.create", { title: "Doubt in B", body: "Doubt in B" }, "doubt", "none"), "done");
		assert.deepEqual([(await bEntry())?.intents[doubtId]?.result, (await bEntry())?.intents[doubtId]?.created], [{ number: 41, url: `https://github.com/${bName}/issues/41` }, undefined]);
		step("a create is recovered only by its one exact first item of a whole reply: changed, copied, retitled, quoted alone, at another address or repository, or beside a malformed row, it stays pending and is not made again (#1624)");

		// The look reads GitHub's 30 newest, and an item it did not read is not absent: a full or overfull reply may have left
		// out the original of the one exact item it shows, so it proves nothing, whatever the times of its items and whether
		// the clock that recorded the create ran ahead of GitHub's or behind it. A partial reply proves its one exact item.
		const windowId = intentId("window", "issue.create"), windowBody = bodyFor("Window in B", "window", "issue.create");
		await create("before", "Window in B", "window");
		const day = 86_400_000, recordedAt = (await bEntry())!.intents[windowId]!.at;
		const recordAt = (at: number) => commit(async (tx) => { (await tx.doc(Github) as unknown as GithubDoc).lists![bList]!.intents[windowId]!.at = at; });
		// With B's own two issues: 26 fillers make a partial reply of 29, 27 a full one of 30, 28 an overfull 31 cut to 30.
		const window = (fillers: number, made: number) => [bIssue(41, "Window in B", windowBody, new Date(made).toISOString()),
			...Array.from({ length: fillers }, (_, i) => bIssue(50 + i, `Filler ${i}`, `Filler ${i}`, new Date(made).toISOString()))];
		for (const fillers of [27, 28]) for (const skew of [day, -day]) {
			await recordAt(recordedAt + skew);
			lands(...window(fillers, recordedAt - skew));
			from = calls().length;
			assert.match(String(await writeResult("issue.create", { title: "Window in B", body: "Window in B" }, "window", "none")), /could not tell whether GitHub took this/, `${fillers} fillers, ${skew}`);
			assertCommands(from, [issueLook], ownerFolder);
			assert.equal((await bEntry())?.intents[windowId]?.state, "pending");
			assert.equal(repos()[bName]!.issues.filter((issue) => issue.title === "Window in B").length, 1, "nothing made again");
		}
		await recordAt(recordedAt);
		lands(...window(26, recordedAt));
		from = calls().length;
		assert.equal(await writeResult("issue.create", { title: "Window in B", body: "Window in B" }, "window", "none"), "done");
		assertCommands(from, [issueLook], ownerFolder);
		assert.deepEqual((await bEntry())?.intents[windowId]?.result, { number: 41, url: `https://github.com/${bName}/issues/41` });
		lands();
		step("a full or overfull reply of the look proves nothing, whichever way the clocks run; a partial one finds the one exact item (#1624)");

		const editArgs = (title: string) => ["issue", "edit", "7", "--repo", bName, "--title", title, "--body", title];
		const view = ["issue", "view", "7", "--repo", bName, "--json", "title,body,state,stateReason,labels"];
		const lookPr = ["pr", "view", "8", "--repo", bName, "--json", "title,body"];
		for (const action of ["issue.edit", "pr.edit"] as const) {
			const isPR = action === "pr.edit", seed = `late:${action}`, title = `Landed late: ${action}`;
			const change = { number: isPR ? 8 : 7, title, body: title };
			const lookup = isPR ? lookPr : view;
			const before = JSON.stringify(repos()[bName]);
			await interrupted("before", isPR ? ["pr", "edit", "8", "--repo", bName, "--title", title, "--body", title] : editArgs(title), action, change, seed);
			const pending = (await bEntry())?.intents[intentId(seed, action)];
			assert.equal(pending?.state, "pending");
			from = calls().length;
			await reconcileGithubList(liveB, "active");
			assertCommands(from, [issueLook, lookup], ownerFolder);
			assert.deepEqual((await bEntry())?.intents[intentId(seed, action)], pending);
			from = calls().length;
			assert.match(String(await writeResult(action, change, seed)), /could not tell whether GitHub took this/);
			assertCommands(from, [lookup], ownerFolder);
			assert.equal(JSON.stringify(repos()[bName]), before);
			assert.deepEqual((await bEntry())?.intents[intentId(seed, action)], pending);
			// Model the first gh surviving the crash and landing after both misses.
			changeStandIn((whole) => Object.assign((isPR ? whole.repos[bName].pulls : whole.repos[bName].issues)[0], { title, body: title }));
			from = calls().length;
			await reconcileGithubList(liveB, "active");
			assertCommands(from, [issueLook, lookup], ownerFolder);
			assert.equal((await bEntry())?.intents[intentId(seed, action)]?.state, "done");
		}
		const finish = { number: 7, title: "Finish state", body: "Finish state", finish: true };
		await interrupted("before", editArgs(finish.title), "issue.edit", finish, "finish-trim");
		assert.equal(JSON.stringify(repos()[aName]), aRepo);
		step("restart and same-call replay observe late issue and PR edits without repeating them");

		changeStandIn((whole) => { whole.repos[bName].pulls = []; whole.repos[bName].next = 8; });
		const pr = { title: "Opened in B", body: "Fixes #70", head: "feature-b", base: "main", openedBy: 202 };
		await interrupted("after", ["pr", "create", "--repo", bName, "--head", pr.head, "--base", pr.base, "--title", pr.title,
			"--body", bodyFor(pr.body, "opener", "pr.create")], "pr.create", pr, "opener", "original");
		// A copy of it on the same branch leaves it unresolved; once the later one only quotes it, it is found (#1624).
		const openerId = intentId("opener", "pr.create"), opening = repos()[bName]!.pulls[0];
		const prLookB = ["pr", "list", "--repo", bName, "--state", "all", "--head", pr.head, "--limit", "30", "--json", "number,title,body,url"];
		changeStandIn((whole) => { whole.repos[bName].pulls.push({ ...opening, number: 30, url: `https://github.com/${bName}/pull/30`, state: "CLOSED" }); });
		from = calls().length;
		await reconcileGithubList(liveB, "active");
		assertCommands(from, [issueLook, prLookB], ownerFolder);
		assert.equal((await bEntry())?.intents[openerId]?.state, "pending", "two exact pull requests cannot be told apart");
		assert.equal(repos()[bName]!.pulls.length, 2, "none opened again");
		changeStandIn((whole) => { whole.repos[bName].pulls[1].body = `> ${opening.body}\n\nQuoted.`; });
		from = calls().length;
		await reconcileGithubList(liveB, "active");
		assertCommands(from, [issueLook, prLookB], ownerFolder);
		assert.deepEqual([repos()[bName]!.pulls[0].number, repos()[bName]!.pulls[0].title], [8, pr.title]);
		assert.deepEqual((await bEntry())?.intents[openerId]?.result, { number: 8, url: `https://github.com/${bName}/pull/8` }, "the one it opened, not the later quote");
		changeStandIn((whole) => { whole.repos[bName].pulls.splice(1); });
		const review = { number: 8, body: bodyFor("**Approve.** B's review", "finding", "pr.comment"), role: "review", agentName: "B Reviewer", verdict: "approve" };
		from = calls().length;
		assert.equal(await writeResult("pr.comment", review, "finding", "original"), "done");
		assertCommands(from, [["pr", "comment", "8", "--repo", bName, "--body", review.body]], ownerFolder);
		assert.deepEqual(repos()[bName]!.pulls[0].comments.map(({ body }: { body: string }) => body), [review.body]);
		await readGithubList(liveB, true);
		assert.deepEqual(buckets()[bName].pulls[0].findings.map(({ agentName }: { agentName: string }) => agentName), [review.agentName]);
		assert.deepEqual(buckets()[bName].pulls[0].openedBy, { conversationId: 202 });
		assert.deepEqual(buckets()[bName].issues.find((issue: any) => issue.id === 9).filedBy, bAuthor);
		assert.deepEqual(buckets()[aName].pulls[0].openedBy, { conversationId: 101 });
		step("restart restores B's PR #n opener, never A's");
		assert.equal(JSON.stringify((await journal()).projects), oldProject);
		assert.deepEqual(aReply().unknown.map(({ intent }: { intent: string }) => intent), ["oldUnknown"]);
		step("old pending/unknown and opener still read from the untouched project bucket");

		const merge = ["pr", "merge", "8", "--repo", bName, "--merge"];
		const mergeLook = ["pr", "view", "8", "--repo", bName, "--json", "state"];
		await interrupted("before", merge, "pr.merge", { number: 8 }, "merge-missing");
		from = calls().length;
		await reconcileGithubList(liveB, "active");
		assertCommands(from, [issueLook, mergeLook], ownerFolder);
		assert.equal(repos()[bName]!.pulls[0].state, "OPEN");
		const mergeId = intentId("merge-missing", "pr.merge");
		assert.equal((await bEntry())?.intents[mergeId]?.state, "pending");
		step("a pending merge is observed but never retried at startup");

		const madeId = intentId("once", "issue.create"), trimFinish = intentId("finish-trim", "issue.edit");
		const seedLedger = async (edit: (entry: NonNullable<GithubDoc["lists"]>[string]) => void) => commit(async (tx) => {
			edit((await tx.doc(Github) as unknown as GithubDoc).lists![bList]!);
		});
		await seedLedger((entry) => {
			delete entry.intents[mergeId];
			for (let i = 0; i < 2000; i++) entry.intents[`trim${i}`] = { id: `trim${i}`, action: "issue.edit", args: {}, at: 0, state: "done", origin: bOrigin, settled: entry.settledThrough = (entry.settledThrough ?? 0) + 1 };
			entry.intents[trimFinish]!.at = entry.intents[lostId]!.at = 0;
		});
		from = calls().length;
		assert.equal(await writeResult("issue.edit", { number: 7, title: "Trim", body: "Trim" }, "trim", "original"), "done");
		assertCommands(from, [editArgs("Trim")], ownerFolder);
		const trimmed = (await bEntry())!.intents;
		assert.equal(Object.values(trimmed).filter((intent) => intent.state === "done" && intent.action === "issue.edit").length, 2000);
		assert.deepEqual([trimmed[lostId]?.state, trimmed[trimFinish]?.state, trimmed[madeId]?.state], ["pending", "pending", "done"]);
		assert.equal(trimmed.trim0, undefined);
		assert.equal(trimmed[intentId("trim", "issue.edit")]?.state, "done", "the intent settled in this commit survived");
		assert.equal(await workReceiptOf(callFor("once")), undefined);
		// Simulate the journal an older build left after a later settlement evicted the recovered create too soon.
		await seedLedger((entry) => { delete entry.intents[madeId]; });
		changeStandIn((whole) => { whole.repos[bName].issues[1].body = "marker removed"; });
		const beforeMiss = JSON.stringify(repos()[bName]);
		from = calls().length;
		assert.match(String(await writeResult("issue.create", { title: "Made in B", body: "Made in B" }, "once")), /could not tell whether GitHub took this/);
		assertCommands(from, [issueLook], ownerFolder);
		assert.equal((await bEntry())?.intents[madeId]?.state, "pending");
		assert.equal(JSON.stringify(repos()[bName]), beforeMiss);
		assert.equal(JSON.stringify(repos()[aName]), aRepo);
		await seedLedger((entry) => { entry.intents[madeId] = trimmed[madeId]!; });
		assert.equal(await writeResult("issue.create", { body: "" }, "once", "receipt"), "done");
		assert.equal((await workReceiptOf(callFor("once")))?.list, bList);
		assert.equal((await bEntry())?.intents[madeId]?.receipted, true);
		assert.equal(await writeResult("issue.edit", { number: 7, title: "Trim later", body: "Trim later" }, "later-trim", "original"), "done");
		assert.equal((await bEntry())?.intents[madeId], undefined, "later settlement evicts the oldest once receipted");
		const bBeforeMiss = JSON.stringify(repos()[bName]);
		step("a recovered create survives until its receipt; a later marker miss cannot recreate it");

		await commit(async (tx) => {
			const entry = (await tx.doc(Github) as unknown as GithubDoc).projects[top]!;
			entry.intents[lostId] = { id: lostId, action: "issue.close", args: { number: 7 }, at: 1, state: "pending" };
		});
		const legacy = JSON.stringify((await journal()).projects);
		holdIssue("journal-lock", bName, "all");
		const bLook = reconcileGithubList(liveB, "active");
		void bLook.catch(() => {});
		try {
			await held("journal-lock");
			from = calls().length;
			await reconcileGithubList(a, "observation");
			assertCommands(from, [], folder);
		} finally {
			letGo("journal-lock");
			await bLook;
			clearGh();
		}
		assert.equal(JSON.stringify((await journal()).projects), legacy);
		assert.equal(JSON.stringify(repos()[aName]), aRepo);
		step("the same intent id can be observed in A while B's observation is held");

		const bLedger = JSON.stringify(await bEntry());
		await setTeam((row) => { row.list = "own"; });
		await setTeam((row) => { row.list = bRepo; }, inherits);
		const transferred = await resolve(bList);
		await readGithubList(transferred, true);
		assert.equal(buckets()[bName].pulls[0].openedBy, null);
		assert.deepEqual(buckets()[bName].pulls[0].findings, []);
		from = calls().length;
		const noCommands = started();
		await reconcileGithubList(transferred, "active");
		assert.equal(await writeResult("issue.edit", { number: 7, title: "Refused", body: "Refused" }, "populated"), `Unknown list: ${bList}`);
		assert.equal(started(), noCommands);
		assert.equal(JSON.stringify(await bEntry()), bLedger);
		assert.equal(JSON.stringify(repos()[bName]), bBeforeMiss);
		await setTeam((row) => { row.list = "above"; }, inherits);
		await setTeam((row) => { row.list = bRepo; });
		const alias = { owner: "Example", name: "List-A" }, aliasList = "gh:Example/List-A";
		await setProject((row) => { row.repository = alias; });
		const aliasSite = await resolve(aliasList);
		await readGithubList(aliasSite, true);
		assert.deepEqual([buckets()["Example/List-A"].issues[0].filedBy, buckets()["Example/List-A"].pulls[0].openedBy], [person, null]);
		await refusedWithoutGh(aliasList, async () => {
			await reconcileGithubList(aliasSite, "active");
			const result = await writeResult("issue.edit", { number: 7, title: "Refused" }, "old-top", "allow", aliasList);
			if (result === `Unknown list: ${aliasList}`) throw new GithubListRefusal(aliasList);
		});
		assert.equal(JSON.stringify((await journal()).projects), legacy);
		await setProject((row) => { row.repository = attached.repository; });
		step("a transferred journal and a case-different top journal cannot be borrowed or reset");

		const preview = (on: boolean) => commit(async (tx) => { (await tx.doc(Teams)).preview = { on, at: 1 }; });
		const pendingEdit = "live-retry";
		await seedLedger((entry) => { entry.intents[pendingEdit] = { id: pendingEdit, action: "issue.edit", args: { number: 7, title: "Never retry", body: "Never retry" }, at: 1, state: "pending", origin: bOrigin }; });
		const beforeLiveCheck = started();
		afterListingCommit = async () => { afterListingCommit = undefined; await preview(false); };
		try { await reconcileGithubList(liveB, "active"); }
		finally { afterListingCommit = undefined; await preview(true); }
		assert.equal(started(), beforeLiveCheck, "standing was lost after entry but before the per-intent look");
		for (const change of ["rebind", "preview-off"]) {
			changeStandIn((whole) => { whole.block = { match: view.join(" "), when: "before", name: change }; });
			from = calls().length;
			const retry = reconcileGithubList(liveB, "active");
			void retry.catch(() => {});
			try {
				await held(change);
				if (change === "rebind") await setTeam((row) => { row.list = "own"; });
				else await preview(false);
			} finally {
				letGo(change);
				await retry;
				clearGh();
			}
			assertCommands(from, [issueLook, view], ownerFolder);
			assert.equal((await bEntry())?.intents[pendingEdit]?.state, "pending");
			assert.equal(JSON.stringify(repos()[bName]), bBeforeMiss);
			await setTeam((row) => { row.list = bRepo; });
			await preview(true);
		}
		await seedLedger((entry) => { delete entry.intents[pendingEdit]; });
		step("checked recovery revalidates before each look and never writes");

		await setProject((row) => { row.repository = null; });
		await setTeam((row) => { row.list = attached.repository; }, inherits);
		await commit(async (tx) => {
			const doc = await tx.doc(Github) as unknown as GithubDoc;
			doc.lists![aList] = { repository: attached.repository!, projectId: top, owner: inherits, openedBy: {},
				intents: { [lostId]: { id: lostId, action: "issue.create", args: {}, at: 1, state: "unknown", origin: { projectId: top, list: aList, owner: inherits } } } };
		});
		const otherTeam = await resolve(aList);
		holdIssue("team-lock", bName, "all");
		const heldTeam = reconcileGithubList(liveB, "active");
		void heldTeam.catch(() => {});
		try {
			await held("team-lock");
			from = calls().length;
			await reconcileGithubList(otherTeam, "observation");
			assertCommands(from, [issueLook.map((arg) => arg === bName ? aName : arg)], childFolder);
		} finally { letGo("team-lock"); await heldTeam; clearGh(); }
		assert.equal((await journal()).lists![aList]!.intents[lostId]?.state, "unknown");
		// #9 is another create's issue, its text since changed to carry the lost create's marker: not that create's words,
		// so not taken for it (#1624), where the first marker alone once was. Nor is the lost create's own issue, landed late,
		// while that earlier item carries its marker in other words: from this read it could as well be the original, changed
		// since, and the later exact one its copy. Once the marker is only in its own issue, that is found.
		changeStandIn((whole) => { whole.repos[bName].issues[1].body = bodyFor("Now seen in B", "lost", "issue.create"); });
		from = calls().length;
		await reconcileGithubList(liveB, "observation");
		assertCommands(from, [issueLook, view], ownerFolder); // A held finish state can be observed, never retried.
		assert.equal((await bEntry())?.intents[lostId]?.state, "pending", "another issue carrying its marker in changed words is not its create");
		changeStandIn((whole) => {
			const issues = whole.repos[bName].issues;
			issues.push({ ...issues[1], number: 60, title: "Lost in B", body: bodyFor("Lost in B", "lost", "issue.create"), comments: [], url: `https://github.com/${bName}/issues/60` });
		});
		for (const left of ["an earlier item carrying its marker in other words", undefined]) {
			if (left === undefined) changeStandIn((whole) => { whole.repos[bName].issues[1].body = "marker removed"; });
			from = calls().length;
			await reconcileGithubList(liveB, "observation");
			assertCommands(from, [issueLook, view], ownerFolder);
			if (left !== undefined) assert.equal((await bEntry())?.intents[lostId]?.state, "pending", left);
		}
		assert.deepEqual([(await bEntry())?.intents[lostId]?.state, (await bEntry())?.intents[lostId]?.result], ["done", { number: 60, url: `https://github.com/${bName}/issues/60` }]);
		assert.equal(JSON.stringify(repos()[aName]), aRepo);
		step("team locks do not collide, and observation can recover a previously unknown marker");

		{
			// A comment's write is recovered only by P1's proof (#1624): the comment at its recorded address, else the one on
			// its item whose text is exactly its own. A quote, changed text, a miss or two such comments leave it unresolved.
			const kept = JSON.stringify(repos()[bName]);
			const who = { kind: "agent", agentId: "list-b-agent", conversationId: 202 };
			// A genuine comment quoting another's marker ahead of its own is recovered, and read, as its own: once, recorded or not.
			const cases = ["exact", "changed", "quoted", "missing", "twice", "recorded", "recorded-copy", "recorded-elsewhere", "quoting", "quoting-twice", "recorded-quoting"] as const;
			const made: Record<string, string | undefined> = {};
			for (const pull of [false, true]) {
				const action = pull ? "pr.comment" : "issue.comment", number = pull ? 8 : 7;
				const item = (whole: any) => pull ? whole.repos[bName].pulls[0] : whole.repos[bName].issues[0];
				const address = (n: number) => `${item({ repos: repos() }).url}#issuecomment-${9000 + n}`;
				const comments: any[] = [], ids: Record<string, string> = {};
				let n = 0;
				const add = (body: string) => { const url = address(++n); comments.push({ id: `IC_${9000 + n}`, author: { login: "stand-in" }, body, createdAt: new Date().toISOString(), url }); return url; };
				await seedLedger((entry) => {
					for (const name of cases) {
						const quoting = name.endsWith("quoting") || name === "quoting-twice" ? `> <!-- pi2:${ids.exact} --> <!-- pi2:${ids.recorded} -->\n\n` : "";
						const id = ids[name] = intentId(`comment:${name}`, action), body = bodyFor(`${quoting}A note: ${name}.`, `comment:${name}`, action);
						const recorded = name.startsWith("recorded");
						if (name === "exact" || name === "recorded" || name === "quoting" || name === "recorded-quoting") made[`${action} ${name}`] = add(body);
						if (name === "quoting-twice") { add(body); add(body); }
						if (name === "changed") add(body.replace("A note", "An edited note"));
						if (name === "quoted") add(`> ${body.replaceAll("\n", "\n> ")}\n\nQuoted.`);
						if (name === "twice" || name === "recorded-copy") { add(body); add(body); }
						// The recorded address is not this item's comment: an exact copy here does not stand in for it.
						const url = name === "recorded" || name === "recorded-quoting" ? made[`${action} ${name}`] : name === "recorded-copy" ? comments.at(-1).url : name === "recorded-elsewhere" ? (add(body), address(500)) : undefined;
						// An unresolved write that recorded its address, as an unknown one recovered by observation.
						entry.intents[id] = { id, action, args: { by: who, number, role: "note", body, summary: `commenting on #${number}` }, at: 1, state: recorded ? "unknown" : "pending", origin: bOrigin, ...(url === undefined ? {} : { result: { url } }) };
					}
				});
				changeStandIn((whole) => { item(whole).comments = comments; });
				const before = JSON.stringify(repos()[bName]), gh = started();
				from = calls().length;
				await reconcileGithubList(liveB, "active");
				assert.ok(calls().slice(from).every(({ args }) => args[1] === "view" || args[1] === "list"), "recovery only looks");
				assert.ok(calls().slice(from).some(({ args }) => args.join(" ") === [pull ? "pr" : "issue", "view", String(number), "--repo", bName, "--json", "comments"].join(" ")));
				assert.notEqual(started(), gh);
				assert.equal(JSON.stringify(repos()[bName]), before, "nothing written");
				const ledger = (await bEntry())!.intents;
				assert.deepEqual(Object.fromEntries(cases.map((name) => [name, ledger[ids[name]!]?.state])), {
					exact: "done", changed: "pending", quoted: "pending", missing: "pending", twice: "pending", recorded: "done", "recorded-copy": "done", "recorded-elsewhere": "unknown",
					quoting: "done", "quoting-twice": "pending", "recorded-quoting": "done",
				}, action);
				assert.deepEqual(ledger[ids.quoting!]!.result, { url: made[`${action} quoting`] }, "the quoting comment's own address");
				assert.deepEqual(ledger[ids.exact!]!.result, { url: made[`${action} exact`] }, "the genuine comment's own address");
				assert.deepEqual(ledger[ids.recorded!]!.result, { url: made[`${action} recorded`] });
				assert.equal(ledger[ids.exact!]!.created, undefined, "a look's find is no direct evidence");
				// Read as a work item by the same rule (#1624): the two copies with no address are neither pi²'s, as recovery
				// leaves that write unresolved, and of the recorded one's copies only the one at its address is.
				if (!pull) {
					const read = issueItem({ ...item({ repos: repos() }), labels: [] }, ledger);
					assert.deepEqual(read.notes.map(({ by }) => by.kind), ["agent", "person", "person", "person", "person", "agent", "person", "agent", "person", "agent", "person", "person", "agent"]);
				} else {
					// The same rule on a pull request, read with these notes as findings: the recovered ones, and only those, are pi²'s.
					const asFindings = Object.fromEntries(Object.entries(ledger).map(([id, intent]) => [id, { ...intent, args: { ...intent.args, role: "review", verdict: "comment", agentName: "list-b-agent" } }]));
					const pullRead = pullOf({ ...item({ repos: repos() }), comments }, asFindings, undefined);
					assert.deepEqual(pullRead.findings.map(({ url }) => url), [made[`${action} exact`], made[`${action} recorded`], comments[7].url, made[`${action} quoting`], made[`${action} recorded-quoting`]]);
				}
				await seedLedger((entry) => { for (const name of cases) delete entry.intents[ids[name]!]; });
			}
			changeStandIn((whole) => { whole.repos[bName] = JSON.parse(kept); });
			assert.equal(JSON.stringify(repos()[bName]), kept);
		}
		step("a comment's recovery confirms only its recorded address or its one exact text; a quote, changed text, a miss or two copies stay unresolved and are not written again (#1624)");

		const unchangedB = JSON.stringify(repos()[bName]);
		const beforeRevoked = started();
		assert.match(String(await writeResult("pr.edit", { number: 8, title: "Forbidden edit", body: "Forbidden edit" }, "pr-edit-fresh", "revoke-original")), /permission changed/);
		assert.equal(started(), beforeRevoked);
		assert.equal(JSON.stringify(repos()[bName]), unchangedB);
		step("first PR edit dispatch still rechecks the guard");

		for (const action of ["pr.edit", "issue.edit"] as const) {
			const prEdit = action === "pr.edit", seed = `failed-look:${action}`;
			const want = { number: prEdit ? 8 : 7, title: `Applied ${action}`, body: "Applied before crash" };
			const argv = prEdit ? ["pr", "edit", "8", "--repo", bName, "--title", want.title, "--body", want.body]
				: ["issue", "edit", "7", "--repo", bName, "--title", want.title, "--body", want.body];
			await interrupted("after", argv, action, want, seed);
			const lookup = prEdit ? lookPr : view;
			const applied = JSON.stringify(repos()[bName]);
			from = calls().length;
			if (prEdit) changeStandIn((whole) => { whole.fail = { kind: "unreachable", match: lookup.join(" ") }; });
			else changeStandIn((whole) => { whole.repos[bName].issues[0].state = "unreadable"; });
			try {
				assert.match(String(await writeResult(action, want, seed)), /could not tell whether GitHub took this/);
				assert.equal((await bEntry())?.intents[intentId(seed, action)]?.state, "pending");
			} finally { changeStandIn((whole) => { delete whole.fail; whole.repos[bName] = JSON.parse(applied); }); }
			assert.equal(await writeResult(action, want, seed), "done");
			assertCommands(from, [lookup, lookup], ownerFolder);
			assert.equal((await bEntry())?.intents[intentId(seed, action)]?.state, "done");
			assert.equal(JSON.stringify(repos()[bName]), applied);
		}
		step("checked PR and issue edits look again after a failed observation, without writing twice");
		for (const action of ["pr.edit", "issue.edit"] as const) {
			const prEdit = action === "pr.edit", seed = `lost-worker:${action}`;
			const want = { number: prEdit ? 8 : 7, title: `Lost answer ${action}`, body: "Applied, but the worker died" };
			const argv = prEdit ? ["pr", "edit", "8", "--repo", bName, "--title", want.title, "--body", want.body]
				: ["issue", "edit", "7", "--repo", bName, "--title", want.title, "--body", want.body];
			from = calls().length;
			assert.match(String(await writeResult(action, want, seed, "lost-worker")), /worker for programs stopped/);
			assert.equal((await bEntry())?.intents[intentId(seed, action)]?.state, "pending");
			const applied = repos()[bName]!;
			assert.equal((prEdit ? applied.pulls : applied.issues)[0].title, want.title);
			assert.equal(await writeResult(action, want, seed), "done");
			assertCommands(from, [argv, prEdit ? lookPr : view], ownerFolder);
			assert.equal((await bEntry())?.intents[intentId(seed, action)]?.state, "done");
			assert.equal(JSON.stringify(repos()[bName]), JSON.stringify(applied));
		}
		step("checked PR and issue edits keep a lost command outcome pending and look before replay");
		for (const [action, absent] of [["pr.edit", false], ["issue.edit", false], ["issue.edit", true]] as const) {
			const prEdit = action === "pr.edit", seed = `bad-answer:${action}:${absent}`;
			const want = { number: prEdit ? 8 : 7, title: seed, body: "Applied before the decode error" };
			const argv = prEdit ? ["pr", "edit", "8", "--repo", bName, "--title", want.title, "--body", want.body]
				: ["issue", "edit", "7", "--repo", bName, "--title", want.title, "--body", want.body];
			const lookup = prEdit ? lookPr : view;
			const before = JSON.stringify(repos()[bName]);
			from = calls().length;
			assert.match(String(await writeResult(action, want, seed, "bad-answer")), /invalid character.*looking for beginning of value/);
			assert.equal((await bEntry())?.intents[intentId(seed, action)]?.state, "failed");
			const applied = repos()[bName]!;
			assert.equal((prEdit ? applied.pulls : applied.issues)[0].title, want.title);
			if (absent) {
				changeStandIn((whole) => { whole.repos[bName] = JSON.parse(before); });
				assert.match(String(await writeResult(action, want, seed)), /could not tell whether GitHub took this/);
				assert.equal((await bEntry())?.intents[intentId(seed, action)]?.state, "failed");
				assert.equal(JSON.stringify(repos()[bName]), before);
			} else {
				assert.equal(await writeResult(action, want, seed), "done");
				assert.equal((await bEntry())?.intents[intentId(seed, action)]?.state, "done");
			}
			assertCommands(from, [argv, lookup], ownerFolder);
		}
		step("a failed checked edit only observes, even when its effect is absent");
		changeStandIn((whole) => { whole.repos[bName] = JSON.parse(unchangedB); });

		const missingState = { number: 7, title: "Never observed", body: "Never observed" };
		from = calls().length;
		assert.match(String(await writeResult("issue.edit", missingState, "missing-state")), /could not tell whether GitHub took this/);
		assertCommands(from, [view], ownerFolder);
		const missingId = intentId("missing-state", "issue.edit"), observationId = intentId("crash-observation", "issue.edit");
		assert.equal((await bEntry())?.intents[missingId]?.state, "pending");
		await seedLedger((entry) => { delete entry.intents[missingId]; });
		await interrupted("before", view, "issue.edit", missingState, "crash-observation", "allow");
		assert.deepEqual([(await bEntry())?.intents[observationId]?.state, (await bEntry())?.intents[observationId]?.observationOnly], ["pending", true]);
		from = calls().length;
		await reconcileGithubList(liveB, "active");
		assertCommands(from, [view], ownerFolder);
		assert.equal((await bEntry())?.intents[observationId]?.state, "pending");
		await seedLedger((entry) => { delete entry.intents[observationId]; });
		assert.equal(JSON.stringify(repos()[bName]), unchangedB);
		step("missing state intent only observes, including after a crash during that observation");

		// Re-enter the original-admission seam after the earlier receipt and trim; the caller's task claim survives both.
		from = calls().length;
		assert.match(String(await writeResult("issue.create", { title: "Made in B", body: "Made in B" }, "once", "original")), /could not tell whether GitHub took this/);
		assertCommands(from, [issueLook], ownerFolder);
		assert.equal((await bEntry())?.intents[madeId]?.state, "pending");
		await seedLedger((entry) => { delete entry.intents[madeId]; });
		assert.equal(JSON.stringify(repos()[bName]), unchangedB);
		step("original caller claim survives a restart and journal trim");

		changeStandIn((whole) => { whole.repos[bName].next = 10; });
		const raceTitle = "Only the admitted dispatch";
		from = calls().length;
		assert.equal(await writeResult("issue.create", { title: raceTitle, body: raceTitle }, "reservation", "race"), "done");
		assertCommands(from, [["issue", "create", "--repo", bName, "--title", raceTitle, "--body", bodyFor(raceTitle, "reservation", "issue.create")]], ownerFolder);
		assert.equal(repos()[bName]!.issues.filter((issue) => issue.title === raceTitle).length, 1);
		step("background recovery and same-call replay defer to the reserved admission");

		{
			// A checked call's steps (P4a1), in the real task's claim document, across killed and restarted writers.
			const bSaved = JSON.stringify(repos()[bName]), ledger = new Set(Object.keys((await bEntry())!.intents));
			type Ran = { out: unknown[]; checks: number; claims: { call: string; site: string; steps: Record<string, string> } | null };
			const run = async (admission: string, steps: object[], more: object = {}) =>
				JSON.parse(String(await writeResult("run", { steps, ...more }, "runner", admission))) as Ran;
			const note = { name: "note", action: "pr.comment", args: { number: 8, body: "Runner note" } };
			const title = { name: "title", action: "issue.edit", args: { number: 7, title: "Runner title", body: "Runner title" } };
			const close = { name: "close", action: "issue.close", args: { number: 7, reason: "completed" } };
			const refusedB = `refused: Unknown list: ${bList}`, refusedA = `refused: Unknown list: ${aList}`, narrowed = "refused: not public: narrowed";
			const noteArgv = ["pr", "comment", "8", "--repo", bName, "--body", bodyFor("Runner note", "runner", "note")];
			const untouched = async (ran: Ran, out: unknown[], checks: number, claims: Ran["claims"], why: string) => {
				assert.deepEqual([ran.out, ran.checks, ran.claims], [out, checks, claims], why);
				assert.equal(calls().length, from, `${why}: no command`);
			};
			const moved = join(folder, "owner-moved");
			mkdirSync(moved);

			from = calls().length;
			const none = (await run("run", [note, title], { deny: 1 })).claims;
			assert.ok(none === null || (none.site === "" && Object.keys(none.steps).length === 0), "a narrowed first step claimed nothing");
			await untouched(await run("run", [note, title], { deny: 1 }), [narrowed, narrowed], 1, none, "narrowed, and the invocation stops");
			await untouched(await run("run", [note], { drift: 1 }), [refusedB], 1, none, "the check's own change and the claim roll back together");
			assert.equal((await resolve(bList)).target.owner, owner);
			assert.equal((await bEntry())?.intents[intentId("runner", "note")], undefined);
			step("narrowing at a call's first new step rolls back: no claim, intent or command");

			let ran = await run("run", [note, note, title, { ...close, list: aList }]);
			assertCommands(from, [noteArgv, editArgs("Runner title")], ownerFolder);
			const [made] = ran.out as { url: string }[];
			assert.match(made!.url, new RegExp(`^https://github.com/${bName}/pull/8#issuecomment-`));
			assert.deepEqual([ran.out, ran.checks], [[made, made, {}, refusedA], 2], "authority before the first new step and its dispatch only");
			const pinned = { call: "runner", site: ran.claims!.site, steps: { note: "pr.comment", title: "issue.edit" } };
			assert.match(pinned.site, /^[0-9a-f]{64}$/);
			assert.deepEqual(ran.claims, pinned);
			assert.ok(!ran.claims!.site.includes(ownerFolder) && !JSON.stringify(ran.claims).includes(bName), "the binding is opaque");
			assert.equal((await bEntry())?.intents[intentId("runner", "title")]?.args.call, hash(JSON.stringify([top, bList, "runner"])));
			step("one invocation dispatches each new step once, repeats observe, and the call stays on B");

			from = calls().length;
			for (const steps of [[{ ...close, list: aList }], [{ ...note, list: aList }]]) await untouched(await run("run", steps), [refusedA], 0, pinned, "a restarted call cannot move to A");
			await setTeam((row) => { row.folder = moved; });
			try {
				for (const one of [note, close]) await untouched(await run("run", [one]), [refusedB], 0, pinned, "B bound otherwise");
			} finally { await setTeam((row) => { row.folder = ownerFolder; }); }
			step("a call pinned to B refuses A and a changed B binding, for its own and new steps, with nothing done");

			await untouched(await run("run", [note, title, close], { deny: 1 }), [made, {}, narrowed], 1, pinned, "a resumed call rechecks before its first new step");
			ran = await run("run", [note, close]);
			assertCommands(from, [["issue", "close", "7", "--repo", bName, "--reason", "completed"]], ownerFolder);
			assert.deepEqual([ran.out, ran.checks, ran.claims], [[made, {}], 2, { ...pinned, steps: { ...pinned.steps, close: "issue.close" } }]);
			assert.equal(repos()[bName]!.pulls[0].comments.filter(({ body }: { body: string }) => body === noteArgv[6]).length, 1);
			step("a restarted call observes its recorded steps without dispatching them, and rechecks its authority first");

			const reopen = { name: "reopen", action: "issue.reopen", args: { number: 7 } };
			const unconfirmed = /^refused: pi² could not tell whether GitHub took this/;
			const claimedAll = { ...pinned, steps: { ...pinned.steps, close: "issue.close" } };
			const stops = (ran: Ran, why: string) => {
				assert.equal(ran.out.length, 2, why);
				assert.match(String(ran.out[0]), unconfirmed, why);
				assert.deepEqual([ran.out[1], ran.checks, ran.claims], [ran.out[0], 0, claimedAll], `${why}: the later step is refused, nothing claimed`);
			};
			const titleId = intentId("runner", "title"), closeId = intentId("runner", "close");
			const kept = (await bEntry())!.intents[titleId]!;
			await seedLedger((entry) => { delete entry.intents[titleId]; });
			from = calls().length;
			const gone = await run("run", [{ ...title, args: { number: 7, title: "Changed", body: "Changed" } }, reopen]);
			stops(gone, "a pruned claimed step");
			const changed = await run("run", [{ ...note, args: { number: 9, body: "Runner note" } }, reopen]);
			stops(changed, "another number than the recorded one");
			assert.equal(calls().length, from, "no look and no write");
			assert.equal((await bEntry())?.intents[titleId], undefined, "no record made from the new arguments");
			await seedLedger((entry) => { entry.intents[titleId] = kept; });
			step("a claimed step whose recorded intent is gone or another's stops unconfirmed: no gh, no new record, no later step");

			changeStandIn((whole) => Object.assign(whole.repos[bName].issues.find((one: { number: number }) => one.number === 7), { state: "OPEN", stateReason: null }));
			for (const state of ["pending", "unknown"] as const) {
				await seedLedger((entry) => { entry.intents[closeId]!.state = state; });
				from = calls().length;
				stops(await run("run", [close, reopen]), `a ${state} claimed step`);
				assertCommands(from, [view], ownerFolder);
				assert.equal((await bEntry())?.intents[closeId]?.state, state);
			}
			step("a pending or unknown claimed step whose look misses stops the call; nothing is dispatched");

			from = calls().length;
			ran = await run("run-nocall", [note, note, { ...title, list: aList }]);
			const [person] = ran.out as { url: string }[];
			assert.deepEqual([ran.out, ran.checks, ran.claims], [[person, person, refusedA], 2, null]);
			assert.notEqual(person!.url, made!.url);
			ran = await run("run-nocall", [note, { folder: moved }, title]);
			await setTeam((row) => { row.folder = ownerFolder; });
			assert.deepEqual(ran.out.slice(1), [refusedB]);
			assert.deepEqual(calls().slice(from).map(({ args, cwd }) => [args.slice(0, 5), cwd]), [0, 1].map(() => [["pr", "comment", "8", "--repo", bName], ownerFolder]));
			step("without a task, one invocation is the call: a random seed, one dispatch a step, pinned to its first binding");

			changeStandIn((whole) => { whole.repos[bName] = JSON.parse(bSaved); });
			await seedLedger((entry) => { for (const id of Object.keys(entry.intents)) if (!ledger.has(id)) delete entry.intents[id]; });
		}

		{
			// A checked issue read, and the read of the list again after a confirmed checked effect (P4a2), in the writer's process.
			type Found = { number: number; title: string; url: string; state: string };
			type Refreshed = { refreshed: null; before: string; after: string };
			const reads = async (list: object[]) => JSON.parse(String(await writeResult("issue.view", { reads: list }, "reader", "issue"))) as (Found | Refreshed | string)[];
			const issueView = (number: number, repository = bName) => ["issue", "view", String(number), "--repo", repository, "--json", issueFields];
			const found = (repository: string, number: number) => {
				const issue = repos()[repository]!.issues.find((one: { number: number }) => one.number === number);
				return { number, title: issue.title, url: `https://github.com/${repository}/issues/${number}`, state: issue.state };
			};
			const unknown = (number: unknown) => `refused: Unknown work item: #${number}`;
			const ran = (since: number) => calls().slice(since).map(({ args, cwd }) => [args, cwd]);
			const bSaved = JSON.stringify(repos()[bName]), aSaved = JSON.stringify(repos()[aName]);
			const ledgerBefore = JSON.stringify(await journal()), listed = disk(), first = calls().length;

			from = calls().length;
			let out = await reads([{ number: 7 }, { number: 7, list: aList }, { number: 8 }, { number: 999 },
				{ number: 0 }, { number: -7 }, { number: 1.5 }, { number: "7" }, { number: 2 ** 53 }]);
			assert.deepEqual(out, [found(bName, 7), found(aName, 7), unknown(8), unknown(999), unknown(0), unknown(-7), unknown(1.5), unknown("7"), unknown(2 ** 53)]);
			assert.notEqual((out[0] as Found).title, (out[1] as Found).title, "the two lists' #7 are different issues");
			assert.deepEqual(ran(from), [[issueView(7), ownerFolder], [issueView(7, aName), (await resolve(aList)).cwd], [issueView(8), ownerFolder], [issueView(999), ownerFolder]]);
			step("a checked issue read is its own list's exact issue, from its folder, in one read; a pull request, no such issue or a bad number is unknown");

			const moved = join(folder, "issue-moved"), missing = join(folder, "issue-missing");
			mkdirSync(moved);
			from = calls().length;
			try { out = await reads([{ folder: moved }, { number: 7 }, { folder: missing }, { number: 7 }]); }
			finally { await setTeam((row) => { row.folder = ownerFolder; }); }
			assert.deepEqual(out, [found(bName, 7), "refused (unreachable): pi² cannot find this list's folder."]);
			assert.deepEqual(ran(from), [[issueView(7), moved]]);
			step("a checked issue read runs in the list's folder as bound now, and a missing folder is no answer, with no command");

			changeStandIn((whole) => {
				const issues = whole.repos[bName].issues, seven = issues.find((one: { number: number }) => one.number === 7);
				const untitled = { ...seven, number: 87, url: `https://github.com/${bName}/issues/87` };
				delete untitled.title;
				issues.push({ ...seven, number: 85, url: `https://github.com/${bName}/issues/86` }, { ...seven, number: 86, url: `https://github.com/${aName}/issues/86` }, untitled);
				whole.fail = { kind: "unreachable", match: issueView(7).join(" ") };
			});
			from = calls().length;
			try { out = await reads([{ number: 85 }, { number: 86 }, { number: 87 }, { number: 7 }]); }
			finally { clearGh(); changeStandIn((whole) => { whole.repos[bName] = JSON.parse(bSaved); }); }
			const unreadable = "refused: GitHub did not give the requested issue or pull request's address and number.";
			assert.deepEqual(out.slice(0, 3), [unreadable, unreadable, "refused: GitHub did not give the requested issue's title and state."]);
			assert.match(String(out[3]), /^refused \(unreachable\): /);
			assert.deepEqual(ran(from), [85, 86, 87, 7].map((number) => [issueView(number), ownerFolder]));
			step("another number, another repository's address, no title or a failed read is no answer, never an unknown item");

			for (const drift of ["before", "during"]) {
				for (const read of [{ number: 7 }, { refresh: true }]) {
					from = calls().length;
					try { out = await reads([{ ...read, drift }]); }
					finally { await setTeam((row) => { row.list = bRepo; }); }
					const commands = ran(from);
					if ("number" in read) assert.deepEqual([out, commands], [[`refused: Unknown list: ${bList}`], drift === "before" ? [] : [[issueView(7), ownerFolder]]]);
					else {
						assert.deepEqual(out, [{ refreshed: null, before: "", after: "" }], "a refresh on a list bound otherwise neither fails nor answers");
						if (drift === "before") assert.deepEqual(commands, []);
						else assert.ok(commands.length > 0 && commands.every(([args, cwd]) => args[1] === "list" && args[3] === bName && cwd === ownerFolder));
					}
					assert.equal(disk(), listed, `nothing published after drift ${drift} a ${"number" in read ? "read" : "refresh"}`);
				}
			}
			step("a binding changed before or during a checked read gives no issue, and a refresh then publishes nothing");

			changeStandIn((whole) => { whole.fail = { kind: "unreachable", match: `--repo ${bName}` }; });
			from = calls().length;
			try { out = await reads([{ refresh: true }]); }
			finally { clearGh(); }
			const failed = out[0] as Refreshed;
			assert.equal(failed.refreshed, null);
			assert.doesNotMatch(failed.before, /It is not newer/);
			assert.match(failed.after, /It is not newer: /, "the listing's own failure words");
			assert.ok(ran(from).length > 0 && ran(from).every(([args, cwd]) => args[1] === "list" && args[3] === bName && cwd === ownerFolder));
			assert.equal(disk(), listed, "a failed refresh leaves the listing as it was");
			const readAt = buckets()[bName]?.readAt ?? 0;
			from = calls().length;
			out = await reads([{ refresh: true }]);
			assert.equal((out[0] as Refreshed).refreshed, null);
			assert.doesNotMatch((out[0] as Refreshed).after, /It is not newer/);
			assert.ok(ran(from).length > 0 && ran(from).every(([args, cwd]) => args[1] === "list" && args[3] === bName && cwd === ownerFolder));
			assert.ok(buckets()[bName]?.readAt > readAt, "the checked listing itself read B again and kept it");
			step("a failed refresh resolves and leaves the listing with its failure; a good one reads B through the checked listing");

			assert.deepEqual(calls().slice(first).filter(({ args }) => args[1] !== "view" && args[1] !== "list"), [], "no write");
			assert.deepEqual([JSON.stringify(repos()[bName]), JSON.stringify(repos()[aName]), JSON.stringify(await journal())], [bSaved, aSaved, ledgerBefore]);
			step("checked issue reads and refreshes write nothing to GitHub or the journal");
		}

		{
			// Label availability on a checked list (P4c1), in the writer's process: no caller in the engine yet.
			type Told = { told: [string, string][]; frozen: boolean };
			const reads = async (list: object[]) => JSON.parse(String(await writeResult("label.list", { reads: list }, "labels", "labels"))) as (Told | string)[];
			const labelList = (repository = bName) => ["label", "list", "--repo", repository, "--limit", "1000", "--json", "name"];
			const ran = (since: number) => calls().slice(since).map(({ args, cwd }) => [args, cwd]);
			const told = (...pairs: [string, string][]): Told => ({ told: pairs, frozen: true });
			const named = (...names: string[]) => names.map((name) => ({ name, color: "ededed", description: "Theirs" }));
			const setLabels = (repository: string, labels: object[]) => changeStandIn((whole) => { whole.repos[repository].labels = labels; });
			const bSaved = JSON.stringify(repos()[bName]), aSaved = JSON.stringify(repos()[aName]);
			const ledgerBefore = JSON.stringify(await journal()), listed = disk(), first = calls().length;
			const aFolder = (await resolve(aList)).cwd;
			const wanted = ["agent", "in progress", "tier 1", "backlog", "__proto__", " agent"];
			try {
				setLabels(bName, named("agent", "In Progress", "tier 1", "triage"));
				setLabels(aName, named("backlog"));
				from = calls().length;
				let out = await reads([{ names: wanted }, { names: ["backlog", "agent"], list: aList }, { names: ["agent"] }]);
				assert.deepEqual(out, [
					told(["agent", "present"], ["in progress", "clash"], ["tier 1", "present"], ["backlog", "absent"], ["__proto__", "absent"], [" agent", "absent"]),
					told(["backlog", "present"], ["agent", "absent"]),
					told(["agent", "present"]),
				]);
				assert.deepEqual(ran(from), [[labelList(), ownerFolder], [labelList(aName), aFolder], [labelList(), ownerFolder]], "each read asks again, by its own list's repository from its folder: nothing is kept by name");
				step("a checked label read tells each exact name present, absent or clashing with another spelling, by its own list, asking every time");

				const many = (count: number, ...extra: string[]) => [...named(...extra), ...Array.from({ length: count - extra.length }, (_, at) => ({ name: `filler ${at}`, color: "ededed", description: "" }))];
				setLabels(bName, many(999, "agent"));
				out = await reads([{ names: ["agent", "backlog"] }]);
				assert.deepEqual(out, [told(["agent", "present"], ["backlog", "absent"])], "fewer than asked for is whole");
				setLabels(bName, many(1000, "agent", "In Progress"));
				out = await reads([{ names: ["agent", "in progress", "backlog"] }]);
				assert.deepEqual(out, [told(["agent", "present"], ["in progress", "clash"], ["backlog", "unknown"])]);
				setLabels(bName, [...many(1000), ...named("agent", "backlog")]);
				out = await reads([{ names: ["agent", "backlog", "filler 3"] }]);
				assert.deepEqual(out, [told(["agent", "unknown"], ["backlog", "unknown"], ["filler 3", "present"])], "a label past the first thousand is not told absent");
				step("an answer as long as was asked for may be cut short: a name not in it is unknown, never absent, and no first page is taken as all");

				from = calls().length;
				out = await reads([{ names: [] }, { names: [""] }, { names: ["agent", "agent"] }, { names: [7] }, { names: "agent" }]);
				assert.deepEqual(out, Array(5).fill("refused: The labels to look for must be distinct names, at least one."));
				assert.deepEqual(ran(from), [], "no command for names it cannot look for");
				const unreadable = "refused: GitHub did not give the repository's labels.";
				for (const labels of [[{ color: "ededed" }, ...named("agent")], [...named("agent"), ...named("agent")], [{ name: "" }], [{ name: 7 }]]) {
					setLabels(bName, labels);
					assert.deepEqual(await reads([{ names: ["agent", "backlog"] }]), [unreadable], JSON.stringify(labels));
				}
				setLabels(bName, named("agent"));
				changeStandIn((whole) => { whole.fail = { kind: "unreachable", match: labelList().join(" ") }; });
				try { out = await reads([{ names: ["agent", "backlog"] }]); }
				finally { clearGh(); }
				assert.match(String(out[0]), /^refused \(unreachable\): /, "a failed read tells no name, absent least of all");
				step("bad names start no command; a malformed, repeated or failed answer tells nothing");

				const moved = join(folder, "labels-moved"), missing = join(folder, "labels-missing");
				mkdirSync(moved);
				from = calls().length;
				try { out = await reads([{ folder: moved }, { names: ["agent"] }, { folder: missing }, { names: ["agent"] }]); }
				finally { await setTeam((row) => { row.folder = ownerFolder; }); }
				assert.deepEqual(out, [told(["agent", "present"]), "refused (unreachable): pi² cannot find this list's folder."]);
				assert.deepEqual(ran(from), [[labelList(), moved]]);
				for (const drift of ["before", "during"]) {
					from = calls().length;
					try { out = await reads([{ names: ["agent", "backlog"], drift }]); }
					finally { await setTeam((row) => { row.list = bRepo; }); }
					assert.deepEqual([out, ran(from)], [[`refused: Unknown list: ${bList}`], drift === "before" ? [] : [[labelList(), ownerFolder]]], `drift ${drift}`);
				}
				step("a checked label read runs in the list's folder as bound now; a missing folder or a binding changed before or during it answers nothing");
			} finally {
				changeStandIn((whole) => { whole.repos[bName] = JSON.parse(bSaved); whole.repos[aName] = JSON.parse(aSaved); });
			}
			assert.deepEqual(calls().slice(first).filter(({ args }) => !(args[0] === "label" && args[1] === "list")), [], "no command but label list: nothing made, edited or forced");
			assert.deepEqual([JSON.stringify(await journal()), disk()], [ledgerBefore, listed]);
			step("checked label reads write nothing to GitHub, the journal or the listing");
		}

		{
			// One of pi²'s labels made on a checked list (P4c2), in the writer's process: no caller in the engine yet.
			type Made = { out: unknown[]; checks: number; claims: Record<string, string> | null };
			// A task of its own for each call, made once: the call run again is the same task's.
			const tasks = new Map<string, number>();
			const taskOf = async (seed: string) => {
				if (!tasks.has(seed)) tasks.set(seed, Number(await commit((tx) => tx.createTask(task, null, { ownership: { kind: "conversation" }, conversationId }))));
				return tasks.get(seed)!;
			};
			const make = async (seed: string, steps: object[], more: object = {}) =>
				JSON.parse(String(await writeResult("label.make", { steps, ...more, task: await taskOf(seed) }, seed, "make-label"))) as Made;
			const table: Record<string, [string, string]> = {
				backlog: ["ededed", "Not started; a candidate for later"], waiting: ["c5def5", "Waiting on a decision or review"], blocked: ["b60205", "Cannot go on until something else changes"],
				"tier 1": ["b60205", "Difficulty tier 1 (hardest)"], "tier 2": ["d93f0b", "Difficulty tier 2"], "tier 3": ["fbca04", "Difficulty tier 3"],
			};
			const labelList = ["label", "list", "--repo", bName, "--limit", "1000", "--json", "name"];
			const createArgs = (name: string) => ["label", "create", name, "--repo", bName, "--color", table[name]![0], "--description", table[name]![1]];
			const editArgs = (title: string) => ["issue", "edit", "7", "--repo", bName, "--title", title, "--body", title];
			const ran = (since: number) => calls().slice(since).map(({ args, cwd }) => [args, cwd]);
			const labelsRan = (since: number) => ran(since).filter(([args]) => args[0] === "label");
			const only = (...argv: string[][]) => argv.map((args) => [args, ownerFolder]);
			const named = (...names: string[]) => names.map((name) => ({ name, color: "ededed", description: "Theirs" }));
			const setLabels = (labels: object[]) => changeStandIn((whole) => { whole.repos[bName].labels = labels; });
			const labelsNow = () => repos()[bName]!.labels;
			const intentFor = async (seed: string, name: string) => (await bEntry())?.intents[intentId(seed, `label:${name.replace(" ", "-")}`)];
			const own = "refused: pi² makes only its own labels.";
			const clash = (name: string) => `refused: ${bName} has a label spelt otherwise than “${name}”, which GitHub takes as the same: pi² neither makes nor uses it. Rename it first.`;
			const unsure = (name: string) => `refused: pi² could not tell whether ${bName} has the label “${name}”: it has more labels than pi² reads. Make it by hand first.`;
			const gone = (name: string) => `refused: The label “${name}” pi² made on ${bName} is not there now. Look at the repository before trying again.`;
			const unconfirmed = (name: string) => `refused: pi² could not tell whether GitHub took this (making the label “${name}”). Look at the repository before trying again.`;
			const cut = [...named("agent"), ...Array.from({ length: 999 }, (_, at) => ({ name: `filler ${at}`, color: "ededed", description: "" }))];
			const bSaved = JSON.stringify(repos()[bName]), ledger = new Set(Object.keys((await bEntry())!.intents));
			const flatBefore = JSON.stringify((await journal()).projects), first = calls().length;
			let made: Made;
			try {
				setLabels(named("agent"));
				from = calls().length;
				made = await make("labels-own", [{ label: "triage" }, { label: "__proto__" }, { label: "Agent" }, { label: " backlog" }, { label: 7 }]);
				assert.deepEqual([made.out, made.checks, made.claims, ran(from)], [Array(5).fill(own), 0, null, []]);
				step("only one of pi²'s own labels may be made: any other name starts no read, check or claim");

				setLabels(named("agent", "In Progress"));
				from = calls().length;
				made = await make("labels-standing", [{ label: "agent" }, { label: "in progress" }, { label: "backlog" }]);
				assert.deepEqual([made.out, made.checks, made.claims, ran(from)], [["present", clash("in progress"), clash("in progress")], 0, null, only(labelList, labelList)]);
				setLabels(cut);
				from = calls().length;
				made = await make("labels-unsure", [{ label: "backlog" }]);
				assert.deepEqual([made.out, made.checks, made.claims, ran(from)], [[unsure("backlog")], 0, null, only(labelList)]);
				assert.equal(JSON.stringify(labelsNow()), JSON.stringify(cut), "nothing made or restyled");
				step("a label present is used as it is; one clashing or not told absent stops the call, with nothing admitted or made");

				setLabels(named("agent"));
				from = calls().length;
				const title = { name: "title", action: "issue.edit", args: { number: 7, title: "Labelled", body: "Labelled" } };
				made = await make("labels-made", [title, { label: "backlog" }, { label: "backlog" }, { label: "agent" }]);
				assert.deepEqual([made.out, made.checks, made.claims], [[{}, "made", "present", "present"], 4, { title: "issue.edit", "label:backlog": "label.create" }],
					"the make reproves the call's authority at its admission and its send, after the edit was admitted");
				assert.deepEqual(ran(from), only(editArgs("Labelled"), labelList, createArgs("backlog"), labelList, labelList));
				assert.deepEqual(labelsNow(), [...named("agent"), { name: "backlog", color: "ededed", description: "Not started; a candidate for later" }]);
				assert.equal((await intentFor("labels-made", "backlog"))?.state, "done");
				step("a label read absent in the same invocation is made once, as scripts/issue makes it, without --force; the claim is then observed and read again");

				from = calls().length;
				const denied = { ...title, args: { number: 7, title: "Denied", body: "Denied" } };
				made = await make("labels-deny-admit", [denied, { label: "waiting" }, { label: "blocked" }], { deny: 3 });
				assert.deepEqual([made.out, made.checks, made.claims], [[{}, "refused: not public: narrowed", "refused: not public: narrowed"], 3, { title: "issue.edit" }]);
				assert.equal(await intentFor("labels-deny-admit", "waiting"), undefined);
				made = await make("labels-deny-send", [denied, { label: "waiting" }], { deny: 4 });
				assert.deepEqual([made.out, made.checks, made.claims], [[{}, `refused: ${PERMISSION_CHANGED}`], 4, { title: "issue.edit", "label:waiting": "label.create" }]);
				assert.deepEqual([(await intentFor("labels-deny-send", "waiting"))?.state, (await intentFor("labels-deny-send", "waiting"))?.result], ["unknown", { error: PERMISSION_CHANGED }]);
				assert.deepEqual(ran(from), only(editArgs("Denied"), labelList, editArgs("Denied"), labelList));
				assert.deepEqual(labelsNow(), [...named("agent"), { name: "backlog", color: "ededed", description: "Not started; a candidate for later" }]);
				step("authority refused at a make's admission or its send, though another step was admitted, makes nothing");

				setLabels(named("agent"));
				from = calls().length;
				const theirs = { name: "blocked", color: "123456", description: "Made by someone else" };
				made = await make("labels-race", [{ label: "blocked", after: { on: "list", theirs } }, { label: "agent" }]);
				assert.deepEqual([made.out, made.checks, made.claims], [["present", "present"], 2, { "label:blocked": "label.create" }]);
				assert.deepEqual(ran(from), only(labelList, createArgs("blocked"), labelList, labelList));
				assert.deepEqual(labelsNow(), [...named("agent"), theirs], "the other creator's label stands as it made it");
				assert.equal((await intentFor("labels-race", "blocked"))?.state, "failed");
				setLabels(named("agent"));
				from = calls().length;
				const otherwise = { ...theirs, name: "Blocked" };
				made = await make("labels-race-clash", [{ label: "blocked", after: { on: "list", theirs: otherwise } }]);
				assert.equal(made.out.length, 1);
				assert.match(String(made.out[0]), /^refused: GitHub refused it: label with name "blocked" already exists/);
				assert.deepEqual(ran(from), only(labelList, createArgs("blocked"), labelList));
				assert.deepEqual(labelsNow(), [...named("agent"), otherwise]);
				step("a creator racing between the read and the make keeps its label as it made it: used when exact, never changed, its refusal standing otherwise");

				setLabels(named("agent"));
				from = calls().length;
				made = await make("labels-lost", [{ label: "tier 1", after: { on: "create" } }, { label: "agent" }]);
				assert.equal(made.out.length, 2);
				assert.match(String(made.out[0]), /^refused: GitHub did not answer clearly: the answer was lost$/);
				assert.equal(made.out[1], made.out[0], "a make in doubt stops the invocation");
				assert.equal((await intentFor("labels-lost", "tier 1"))?.state, "pending");
				made = await make("labels-lost", [{ label: "tier 1" }]);
				assert.deepEqual([made.out, made.checks], [["present"], 0], "the claim is observed, though the label is there now");
				assert.equal((await intentFor("labels-lost", "tier 1"))?.state, "done");
				assert.deepEqual(ran(from), only(labelList, createArgs("tier 1"), labelList, labelList));

				setLabels(named("agent"));
				from = calls().length;
				await interrupted("after", createArgs("tier 2"), "label.make", { steps: [{ label: "tier 2" }], task: await taskOf("labels-restart") }, "labels-restart", "make-label");
				assert.equal((await intentFor("labels-restart", "tier 2"))?.state, "pending");
				assert.deepEqual(labelsRan(from), only(labelList), "the killed make's own command never ended");
				from = calls().length;
				made = await make("labels-restart", [{ label: "tier 2" }]);
				assert.deepEqual([made.out, made.checks, made.claims], [["present"], 0, { "label:tier-2": "label.create" }]);
				assert.equal((await intentFor("labels-restart", "tier 2"))?.state, "done");
				assert.deepEqual(ran(from), only(labelList, labelList));
				assert.equal(labelsNow().filter(({ name }) => name === "tier 2").length, 1);
				step("a make whose answer was lost, or whose writer was killed, is observed by the call run again or restarted, and never sent again");

				setLabels(named("agent"));
				await interrupted("before", createArgs("tier 3"), "label.make", { steps: [{ label: "tier 3" }], task: await taskOf("labels-pending") }, "labels-pending", "make-label");
				const pending = await intentFor("labels-pending", "tier 3");
				assert.equal(pending?.state, "pending");
				for (const [labels, why] of [[named("agent", "Tier 3"), "a clash"], [cut, "an answer cut short"]] as const) {
					setLabels([...labels]);
					from = calls().length;
					await reconcileGithubList(liveB, "active");
					assert.deepEqual(await intentFor("labels-pending", "tier 3"), pending, `${why} confirms nothing`);
					assert.deepEqual(labelsRan(from), only(labelList), `${why}: looked for, never made`);
				}
				setLabels(named("agent"));
				from = calls().length;
				made = await make("labels-pending", [{ label: "tier 3" }, { label: "agent" }]);
				assert.deepEqual([made.out, made.checks], [[unconfirmed("tier 3"), unconfirmed("tier 3")], 0]);
				assert.deepEqual(ran(from), only(labelList), "a claimed make still missing is not sent again");
				setLabels([...named("agent"), { name: "tier 3", color: "fbca04", description: "Difficulty tier 3" }]);
				from = calls().length;
				await reconcileGithubList(liveB, "active");
				assert.equal((await intentFor("labels-pending", "tier 3"))?.state, "done", "the first make landing late is found by its exact name");
				assert.deepEqual(labelsRan(from), only(labelList));
				step("a pending make is reconciled by its exact name alone: a clash or an answer cut short confirms nothing, and nothing is sent again");

				setLabels(named("agent"));
				from = calls().length;
				made = await make("labels-made", [{ label: "backlog" }]);
				assert.deepEqual([made.out, made.checks], [[gone("backlog")], 0]);
				setLabels(named("agent", "Backlog"));
				made = await make("labels-made", [{ label: "backlog" }]);
				assert.deepEqual([made.out, made.checks], [[clash("backlog")], 0]);
				made = await make("labels-made", [{ label: "waiting", list: aList }]);
				assert.deepEqual([made.out, made.checks], [[`refused: Unknown list: ${aList}`], 0], "a call pinned to B makes nothing on A");
				assert.deepEqual(ran(from), only(labelList, labelList));
				assert.deepEqual(labelsNow(), named("agent", "Backlog"));
				step("a label the call made and confirmed that is gone since is never taken as there, nor made again");

				setLabels(named("agent"));
				from = calls().length;
				try { made = await make("labels-drift", [{ label: "waiting", after: { on: "list", drift: true } }]); }
				finally { await setTeam((row) => { row.list = bRepo; }); }
				assert.deepEqual([made.out, made.checks, made.claims], [[`refused: Unknown list: ${bList}`], 0, null]);
				assert.deepEqual(ran(from), only(labelList));
				step("a binding changed during the make's read admits nothing");
			} finally {
				changeStandIn((whole) => { whole.repos[bName] = JSON.parse(bSaved); });
				await seedLedger((entry) => { for (const id of Object.keys(entry.intents)) if (!ledger.has(id)) delete entry.intents[id]; });
			}
			assert.ok(calls().slice(first).every(({ args }) => !args.includes("--force") && (args[0] !== "label" || args[1] === "list" || args[1] === "create")), "never --force, never a label edited or deleted");
			assert.equal(JSON.stringify((await journal()).projects), flatBefore, "the project's own ledger is untouched");
			step("checked label makes never force or change a label, and leave the flat ledger alone");
		}

		{
			// An exact issue's labels changed on a checked list (P4c3), in the writer's process: no caller in the engine yet.
			type Changed = { out: unknown[]; checks: number; claims: Record<string, string> | null };
			const tasks = new Map<string, number>();
			const taskOf = async (seed: string) => {
				if (!tasks.has(seed)) tasks.set(seed, Number(await commit((tx) => tx.createTask(task, null, { ownership: { kind: "conversation" }, conversationId }))));
				return tasks.get(seed)!;
			};
			const change = async (seed: string, steps: object[], more: object = {}) =>
				JSON.parse(String(await writeResult("label.make", { steps, ...more, task: await taskOf(seed) }, seed, "make-label"))) as Changed;
			const labels = (want: object, more: object = {}) => ({ labels: { want, ...more } });
			const labelList = ["label", "list", "--repo", bName, "--limit", "1000", "--json", "name"];
			const view = ["issue", "view", "7", "--repo", bName, "--json", issueFields];
			const looked = ["issue", "view", "7", "--repo", bName, "--json", "title,body,state,stateReason,labels"];
			const edit = (add: string[], remove: string[]) => ["issue", "edit", "7", "--repo", bName, ...(add.length === 0 ? [] : ["--add-label", add.join(",")]), ...(remove.length === 0 ? [] : ["--remove-label", remove.join(",")])];
			const ran = (since: number) => calls().slice(since).map(({ args, cwd }) => [args, cwd]);
			const only = (...argv: string[][]) => argv.map((args) => [args, ownerFolder]);
			const named = (...names: string[]) => names.map((name) => ({ name, color: "ededed", description: "Theirs" }));
			const setRepoLabels = (...names: string[]) => changeStandIn((whole) => { whole.repos[bName].labels = named(...names); });
			const setIssueLabels = (...names: string[]) => changeStandIn((whole) => { whole.repos[bName].issues.find((one: { number: number }) => one.number === 7).labels = names.map((name) => ({ name })); });
			const issueLabels = () => repos()[bName]!.issues.find((one: { number: number }) => one.number === 7).labels.map(({ name }: { name: string }) => name);
			const intentFor = async (seed: string, name = "status") => (await bEntry())?.intents[intentId(seed, `labels:${name}`)];
			const everyLabel = ["agent", "bug", "backlog", "in progress", "blocked", "tier 2", "tier 3"];
			const unconfirmed = "refused: pi² could not tell whether GitHub took this (labelling #7). Look at the repository before trying again.";
			const bSaved = JSON.stringify(repos()[bName]), ledger = new Set(Object.keys((await bEntry())!.intents));
			const flatBefore = JSON.stringify((await journal()).projects), first = calls().length;
			let out: Changed;
			try {
				setRepoLabels(...everyLabel);
				setIssueLabels("bug", "in progress");
				from = calls().length;
				out = await change("labels-own", [labels({ extra: ["bug"] }), labels({ extra: ["agent", "agent"] }), labels({ state: "shipped" }), labels({ tier: 5 }), labels({ tier: "2" }),
					{ labels: { want: null } }, labels({ state: "open" }, { name: "Status" }), labels({ state: "open" }, { number: 0 })]);
				assert.deepEqual([out.out, out.checks, out.claims, ran(from)], [[...Array(6).fill("refused: pi² changes only its own labels."), "refused: A label change needs a step name of its own.", "refused: Unknown work item: #0"], 0, null, []]);
				step("a label change asks only for pi²'s own labels, by a step name of its own and an issue's number: anything else starts no read, check or claim");

				setIssueLabels("bug", "agent", "in progress");
				from = calls().length;
				out = await change("labels-noop", [labels({ state: "in_progress", extra: ["agent"] })]);
				assert.deepEqual([out.out, out.checks, out.claims, ran(from)], [["unchanged"], 0, null, only(view)]);
				assert.equal(await intentFor("labels-noop"), undefined);
				step("an issue that already reads as asked, with no claim of the change, is read whole and left: nothing admitted, checked or written");

				setRepoLabels("agent", "bug", "in progress", "tier 2", "tier 3");
				setIssueLabels("bug", "in progress", "tier 3");
				from = calls().length;
				const asked = { state: "waiting", tier: 2, extra: ["agent"] };
				out = await change("labels-changed", [labels(asked)]);
				assert.deepEqual([out.out, out.checks, out.claims], [["changed"], 4, { "label:waiting": "label.create", "labels:status": "issue.labels" }],
					"the make and the change each prove the call's authority at their admission and their send");
				assert.deepEqual(ran(from), only(view, labelList, labelList, ["label", "create", "waiting", "--repo", bName, "--color", "c5def5", "--description", "Waiting on a decision or review"], labelList,
					edit(["agent", "waiting", "tier 2"], ["in progress", "tier 3"])));
				assert.deepEqual(issueLabels(), ["bug", "agent", "waiting", "tier 2"], "a label pi² does not keep is never touched");
				const recorded = await intentFor("labels-changed");
				assert.deepEqual([recorded?.state, recorded?.action, recorded?.args.number, recorded?.args.want, recorded?.args.add, recorded?.args.remove],
					["done", "issue.labels", 7, { state: "waiting", tier: 2, extra: ["agent"] }, ["agent", "waiting", "tier 2"], ["in progress", "tier 3"]]);
				step("a change adds only the labels it needs, each found or made first, and takes off only pi²'s own, by name, in one step pinned to the issue and what was asked");

				from = calls().length;
				out = await change("labels-changed", [labels(asked)]);
				assert.deepEqual([out.out, out.checks, ran(from)], [["changed"], 0, []], "the claimed change is its record's, though a delta made now would be empty");
				for (const other of [labels({ ...asked, state: "blocked" }), labels(asked, { number: 8 })]) {
					out = await change("labels-changed", [other, labels(asked)]);
					assert.deepEqual([out.out, out.checks], [[unconfirmed, unconfirmed], 0], "told by the record's own words, and the invocation stops");
				}
				assert.deepEqual(ran(from), [], "a call run again with other arguments observes nothing and sends nothing");
				assert.deepEqual(issueLabels(), ["bug", "agent", "waiting", "tier 2"]);
				step("the same task run again observes the change it recorded, by its own number and arguments, and never one made anew");

				setRepoLabels(...everyLabel);
				setIssueLabels("bug", "backlog");
				from = calls().length;
				out = await change("labels-lost", [{ ...labels({ state: "in_progress" }), after: { group: "issue", on: "edit" } }, labels({ state: "blocked" }, { name: "later" })]);
				assert.equal(out.out.length, 2);
				assert.match(String(out.out[0]), /^refused: GitHub did not answer clearly: the answer was lost$/);
				assert.equal(out.out[1], out.out[0], "a change in doubt stops the invocation");
				assert.deepEqual(ran(from), only(view, labelList, edit(["in progress"], ["backlog"])));
				assert.equal((await intentFor("labels-lost"))?.state, "pending");
				setIssueLabels("bug", "backlog");
				from = calls().length;
				out = await change("labels-lost", [labels({ state: "in_progress" })]);
				assert.deepEqual([out.out, out.checks, ran(from)], [[unconfirmed], 0, only(looked)], "a claimed change not found is looked for, never sent again");
				setIssueLabels("bug", "in progress");
				from = calls().length;
				out = await change("labels-lost", [labels({ state: "in_progress" })]);
				assert.deepEqual([out.out, out.checks, ran(from)], [["changed"], 0, only(looked)], "found by its record, though the issue now reads as asked");
				assert.equal((await intentFor("labels-lost"))?.state, "done");
				assert.deepEqual(issueLabels(), ["bug", "in progress"]);
				step("a change whose answer was lost is observed by the call run again, confirmed only once it holds, and never sent twice");

				setIssueLabels("bug", "backlog");
				from = calls().length;
				out = await change("labels-deny-admit", [labels({ state: "blocked" })], { deny: 1 });
				assert.deepEqual([out.out, out.checks, out.claims], [["refused: not public: narrowed"], 1, null]);
				assert.equal(await intentFor("labels-deny-admit"), undefined);
				out = await change("labels-deny-send", [labels({ state: "blocked" })], { deny: 2 });
				assert.deepEqual([out.out, out.checks, out.claims], [[`refused: ${PERMISSION_CHANGED}`], 2, { "labels:status": "issue.labels" }]);
				assert.deepEqual([(await intentFor("labels-deny-send"))?.state, (await intentFor("labels-deny-send"))?.result], ["unknown", { error: PERMISSION_CHANGED }]);
				out = await change("labels-deny-send", [labels({ state: "blocked" })]);
				assert.deepEqual([out.out, out.checks], [[unconfirmed], 0], "a send refused locally stays in doubt: looked for, never sent");
				assert.deepEqual(ran(from), only(view, labelList, view, labelList, looked));
				setRepoLabels("agent", "bug", "backlog", "Blocked");
				from = calls().length;
				out = await change("labels-clash", [labels({ state: "blocked" }), labels({ state: "open" }, { name: "later" })]);
				const clash = `refused: ${bName} has a label spelt otherwise than “blocked”, which GitHub takes as the same: pi² neither makes nor uses it. Rename it first.`;
				assert.deepEqual([out.out, out.checks, out.claims, ran(from)], [[clash, clash], 0, null, only(view, labelList)]);
				assert.deepEqual(issueLabels(), ["bug", "backlog"]);
				step("authority refused at the change's admission or its send, or a label it needs clashing, changes nothing; a refused send is never taken as done");

				setRepoLabels(...everyLabel);
				from = calls().length;
				try { out = await change("labels-drift", [{ ...labels({ state: "blocked" }), after: { group: "issue", on: "view", drift: true } }]); }
				finally { await setTeam((row) => { row.list = bRepo; }); }
				assert.deepEqual([out.out, out.checks, out.claims, ran(from)], [[`refused: Unknown list: ${bList}`], 0, null, only(view)]);
				out = await change("labels-changed", [{ ...labels(asked), list: aList }]);
				assert.deepEqual([out.out, out.checks], [[`refused: Unknown list: ${aList}`], 0], "a call pinned to B changes nothing on A");
				assert.deepEqual(ran(from), only(view));
				assert.deepEqual(issueLabels(), ["bug", "backlog"]);
				step("a binding changed during the issue's read, or another list than the call's, admits nothing");

				// gh gives an issue's first 100 labels and no more: an answer that long may hide a status label past it.
				const fillers = (count: number) => Array.from({ length: count }, (_, at) => `filler ${at}`);
				const partial = "refused: GitHub did not give the issue's labels whole: pi² changes them only when it can read them all.";
				const setIssueAnswer = (labels: object[]) => changeStandIn((whole) => { whole.repos[bName].issues.find((one: { number: number }) => one.number === 7).labels = labels; });
				from = calls().length;
				setIssueLabels("in progress", "agent", ...fillers(98));
				out = await change("labels-cut-noop", [labels({ state: "in_progress", extra: ["agent"] })]);
				assert.deepEqual([out.out, out.checks, out.claims], [[partial], 0, null], "a full page that reads as asked is no no-op");
				setIssueLabels("backlog", ...fillers(99));
				out = await change("labels-cut-change", [labels({ state: "blocked" })]);
				assert.deepEqual([out.out, out.checks, out.claims], [[partial], 0, null], "nor a delta made from it");
				for (const answer of [[{ name: "backlog" }, { name: "backlog" }], [{ name: "backlog" }, { name: "" }], [{ name: "backlog" }, { color: "ededed" }]]) {
					setIssueAnswer(answer);
					out = await change("labels-cut-odd", [labels({ state: "blocked" })]);
					assert.deepEqual([out.out, out.checks, out.claims], [[partial], 0, null], JSON.stringify(answer));
				}
				assert.deepEqual(ran(from), only(view, view, view, view, view), "read, then nothing: no label read, make or edit");
				setIssueLabels("backlog", ...fillers(98));
				from = calls().length;
				out = await change("labels-cut-control", [labels({ state: "blocked" })]);
				assert.deepEqual([out.out, out.checks, ran(from)], [["changed"], 2, only(view, labelList, edit(["blocked"], ["backlog"]))], "99 labels are all of them");
				assert.deepEqual(issueLabels(), [...fillers(98), "blocked"]);
				step("an issue's labels as long as gh's page, or with an empty or repeated name, make no no-op and no delta; fewer are whole");

				setIssueLabels("bug", "backlog");
				from = calls().length;
				out = await change("labels-cut-lost", [{ ...labels({ state: "in_progress" }), after: { group: "issue", on: "edit" } }]);
				assert.match(String(out.out[0]), /^refused: GitHub did not answer clearly: the answer was lost$/);
				assert.deepEqual(ran(from), only(view, labelList, edit(["in progress"], ["backlog"])));
				const pendingCut = await intentFor("labels-cut-lost");
				assert.equal(pendingCut?.state, "pending");
				// The taken-off "backlog" may be the 101st label: absent from a full page proves nothing.
				setIssueLabels("in progress", ...fillers(99));
				from = calls().length;
				out = await change("labels-cut-lost", [labels({ state: "in_progress" })]);
				assert.deepEqual([out.out, out.checks], [[unconfirmed], 0], "a call run again confirms nothing from a full page");
				for (const mode of ["active", "observation"] as const) await reconcileGithubList(liveB, mode);
				assert.deepEqual(await intentFor("labels-cut-lost"), pendingCut, "nor does reconciling, active or observing");
				assert.ok(ran(from).every(([args]) => args[1] === "view" || args[1] === "list"), "looked for, never sent again");
				assert.ok(ran(from).filter(([args]) => JSON.stringify(args) === JSON.stringify(looked)).length >= 3, "the call and both reconcilings looked");
				setIssueLabels("bug", "in progress");
				from = calls().length;
				out = await change("labels-cut-lost", [labels({ state: "in_progress" })]);
				assert.deepEqual([out.out, out.checks, ran(from)], [["changed"], 0, only(looked)], "a whole answer then confirms it");
				assert.equal((await intentFor("labels-cut-lost"))?.state, "done");
				step("a pending removal is never confirmed by its label's absence from a full page, in a call run again or reconciling, and is once the answer is whole");
				setIssueLabels("bug", "backlog");

				from = calls().length;
				out = await change("labels-person", [labels({ state: "blocked", tier: null })], { person: true });
				assert.deepEqual([out.out, out.checks, out.claims], [["changed"], 2, null]);
				assert.deepEqual(issueLabels(), ["bug", "blocked"]);
				out = await change("labels-person", [labels({ state: "blocked", tier: null })], { person: true });
				assert.deepEqual([out.out, out.checks, out.claims], [["unchanged"], 0, null], "the person's next action is a new one, and the issue reads as asked");
				assert.deepEqual(ran(from), only(view, labelList, edit(["blocked"], ["backlog"]), view));
				step("the person's own change, with no call, proves authority at its admission and send, and is not remembered past its invocation");
			} finally {
				changeStandIn((whole) => { whole.repos[bName] = JSON.parse(bSaved); });
				await seedLedger((entry) => { for (const id of Object.keys(entry.intents)) if (!ledger.has(id)) delete entry.intents[id]; });
			}
			assert.ok(calls().slice(first).every(({ args }) => !args.includes("--force") && (args[0] !== "issue" || args[1] !== "edit" || args.every((arg) => !["--title", "--body", "--label"].includes(arg)))),
				"never --force, and an issue edited only by the labels it adds and takes off");
			assert.equal(JSON.stringify((await journal()).projects), flatBefore, "the project's own ledger is untouched");
			step("checked label changes leave unrelated labels and the flat ledger alone");
		}

		{
			// An exact issue closed or reopened on a checked list (P4d1), in the writer's process: no caller in the engine yet.
			type Ended = { out: unknown[]; checks: number; claims: Record<string, string> | null };
			const tasks = new Map<string, number>();
			const taskOf = async (seed: string) => {
				if (!tasks.has(seed)) tasks.set(seed, Number(await commit((tx) => tx.createTask(task, null, { ownership: { kind: "conversation" }, conversationId }))));
				return tasks.get(seed)!;
			};
			const end = async (seed: string, steps: object[], more: object = {}) =>
				JSON.parse(String(await writeResult("label.make", { steps, ...more, task: await taskOf(seed) }, seed, "make-label"))) as Ended;
			const ending = (want: unknown, more: object = {}) => ({ state: { want, ...more } });
			const view = ["issue", "view", "7", "--repo", bName, "--json", issueFields];
			const looked = ["issue", "view", "7", "--repo", bName, "--json", "title,body,state,stateReason,labels"];
			const closing = (reason: string) => ["issue", "close", "7", "--repo", bName, "--reason", reason];
			const reopening = ["issue", "reopen", "7", "--repo", bName];
			const ran = (since: number) => calls().slice(since).map(({ args, cwd }) => [args, cwd]);
			const only = (...argv: string[][]) => argv.map((args) => [args, ownerFolder]);
			const seven = (repository = bName) => repos()[repository]!.issues.find((one: { number: number }) => one.number === 7);
			const setIssue = (state: string, stateReason: string | null) => changeStandIn((whole) => {
				Object.assign(whole.repos[bName].issues.find((one: { number: number }) => one.number === 7), { state, stateReason, closedAt: state === "CLOSED" ? new Date().toISOString() : null });
			});
			const issueNow = () => [seven().state, seven().stateReason];
			const intentFor = async (seed: string, name = "close") => (await bEntry())?.intents[intentId(seed, name)];
			const unconfirmed = (what = "closing #7") => `refused: pi² could not tell whether GitHub took this (${what}). Look at the repository before trying again.`;
			const bSaved = JSON.stringify(repos()[bName]), aSaved = JSON.stringify(seven(aName)), ledger = new Set(Object.keys((await bEntry())!.intents));
			const flatBefore = JSON.stringify((await journal()).projects), first = calls().length;
			let out: Ended;
			try {
				setIssue("OPEN", null);
				from = calls().length;
				const shape = "refused: pi² closes an issue only as completed or not planned, or reopens it.";
				out = await end("state-own", [ending("closed"), ending("duplicate"), ending(null), ending("completed", { number: 0 })]);
				assert.deepEqual([out.out, out.checks, out.claims, ran(from)], [[shape, shape, shape, "refused: Unknown work item: #0"], 0, null, []]);
				step("a close asks for completed or not planned, a reopen for open, on an issue's number: anything else starts no read, check or claim");

				from = calls().length;
				const kept = "refused: pi² keeps only what the issue was beside its state's change.";
				out = await end("state-override", [ending("completed", { more: { pinned: { number: 8, reason: "not planned" } } }), ending("completed", { more: { number: 8 } }),
					ending("open", { more: { summary: "other" } }), ending("completed", { more: { was: [1] } }), ending("completed", { more: { was: null } }), ending("completed", { more: { after: 1 } })]);
				assert.deepEqual([out.out, out.checks, out.claims, ran(from)], [Array(6).fill(kept), 0, null, []]);
				out = await end("state-was", [ending("not planned", { more: { was: { state: "open", number: 8, reason: "completed", summary: "other" } } })]);
				assert.deepEqual([out.out, out.claims, issueNow(), ran(from)], [["changed"], { close: "issue.close" }, ["CLOSED", "NOT_PLANNED"], only(view, closing("not planned"))]);
				assert.deepEqual((await intentFor("state-was"))?.args, { number: 7, reason: "not planned", was: { state: "open", number: 8, reason: "completed", summary: "other" }, summary: "closing #7", call: hash(JSON.stringify([top, bList, "state-was"])) });
				setIssue("OPEN", null);
				step("what a caller keeps beside a state's change is `was` alone, under its own key: it can never stand for the number, the reason or the summary, and anything else is refused before any read");

				from = calls().length;
				out = await end("state-completed", [ending("completed")]);
				assert.deepEqual([out.out, out.checks, out.claims, issueNow()], [["changed"], 2, { close: "issue.close" }, ["CLOSED", "COMPLETED"]]);
				out = await end("state-reopen", [ending("open")]);
				assert.deepEqual([out.out, out.checks, out.claims, issueNow()], [["changed"], 2, { reopen: "issue.reopen" }, ["OPEN", "REOPENED"]]);
				out = await end("state-dropped", [ending("not planned")]);
				assert.deepEqual([out.out, out.checks, out.claims, issueNow()], [["changed"], 2, { close: "issue.close" }, ["CLOSED", "NOT_PLANNED"]]);
				out = await end("state-person", [ending("open")], { person: true });
				assert.deepEqual([out.out, out.checks, out.claims, issueNow()], [["changed"], 2, null, ["OPEN", "REOPENED"]]);
				assert.deepEqual(ran(from), only(view, closing("completed"), view, reopening, view, closing("not planned"), view, reopening));
				const dropped = await intentFor("state-dropped");
				assert.deepEqual([dropped?.state, dropped?.action, dropped?.args.number, dropped?.args.reason], ["done", "issue.close", 7, "not planned"]);
				step("an issue is closed as completed or not planned, or reopened, once, from its own list's repository and folder, after its state is read afresh, under the call's authority at its admission and its send");

				from = calls().length;
				out = await end("state-open", [ending("open")]);
				assert.deepEqual([out.out, out.checks, out.claims], [["unchanged"], 0, null]);
				// As a merge's "Fixes #7" leaves it: closed as completed, whatever reason is asked now.
				setIssue("CLOSED", "COMPLETED");
				out = await end("state-merged", [ending("not planned"), ending("completed")]);
				assert.deepEqual([out.out, out.checks, out.claims], [["unchanged", "unchanged"], 0, null]);
				assert.deepEqual([ran(from), await intentFor("state-open", "reopen"), await intentFor("state-merged"), issueNow()], [only(view, view, view), undefined, undefined, ["CLOSED", "COMPLETED"]]);
				step("an issue already open, or closed as anything, by a merge too, with no claim of the step, is read and left: nothing admitted, checked or written");

				setIssue("CLOSED", "NOT_PLANNED");
				from = calls().length;
				out = await end("state-completed", [ending("completed")]);
				assert.deepEqual([out.out, out.checks], [["changed"], 0], "its recorded close answers, though the issue reads otherwise now");
				for (const [seed, other, what] of [["state-completed", ending("not planned"), undefined], ["state-completed", ending("completed", { number: 8 }), undefined],
					["state-completed", ending("open"), undefined], ["state-reopen", ending("completed"), "reopening #7"]] as const) {
					out = await end(seed, [other, ending("open")]);
					assert.deepEqual([out.out, out.checks], [[unconfirmed(what), unconfirmed(what)], 0], JSON.stringify(other));
				}
				assert.deepEqual([ran(from), issueNow()], [[], ["CLOSED", "NOT_PLANNED"]], "a call run again with another action, number or reason reads nothing and sends nothing");
				step("a call run again observes the very write it recorded, by its action, number and reason; asked otherwise it stops unconfirmed, reading and sending nothing");

				setIssue("OPEN", null);
				from = calls().length;
				out = await end("state-lost", [{ ...ending("not planned"), after: { group: "issue", on: "close" } }, ending("open")]);
				assert.equal(out.out.length, 2);
				assert.match(String(out.out[0]), /^refused: GitHub did not answer clearly: the answer was lost$/);
				assert.equal(out.out[1], out.out[0], "a close in doubt stops the invocation");
				assert.deepEqual([ran(from), (await intentFor("state-lost"))?.state], [only(view, closing("not planned")), "pending"]);
				// Reopened since, or closed for another reason (a merge's), the look proves nothing, and nothing is sent again.
				for (const [state, reason] of [["OPEN", "REOPENED"], ["CLOSED", "COMPLETED"]] as const) {
					setIssue(state, reason);
					from = calls().length;
					out = await end("state-lost", [ending("not planned")]);
					assert.deepEqual([out.out, out.checks, ran(from), (await intentFor("state-lost"))?.state, issueNow()], [[unconfirmed()], 0, only(looked), "pending", [state, reason]]);
				}
				setIssue("CLOSED", "NOT_PLANNED");
				from = calls().length;
				out = await end("state-lost", [ending("not planned")]);
				assert.deepEqual([out.out, out.checks, ran(from), (await intentFor("state-lost"))?.state], [["changed"], 0, only(looked), "done"], "found by its reason");
				step("a close whose answer was lost is looked for by the call run again: reopened since or closed for another reason it stays unconfirmed, as asked it is confirmed, and it is never sent twice");

				setIssue("OPEN", null);
				from = calls().length;
				out = await end("state-deny", [ending("completed")], { deny: 1 });
				assert.deepEqual([out.out, out.checks, out.claims], [["refused: not public: narrowed"], 1, null]);
				out = await end("state-deny", [ending("completed")], { deny: 2 });
				assert.deepEqual([out.out, out.checks, out.claims], [[`refused: ${PERMISSION_CHANGED}`], 2, { close: "issue.close" }]);
				out = await end("state-deny", [ending("completed")]);
				assert.deepEqual([out.out, out.checks], [[unconfirmed()], 0], "a send refused locally stays in doubt: looked for, never sent");
				assert.deepEqual([ran(from), issueNow()], [only(view, view, looked), ["OPEN", null]]);
				step("authority refused at the step's admission or its send closes nothing, and a refused send is never taken as done");

				from = calls().length;
				try { out = await end("state-drift", [{ ...ending("completed"), after: { group: "issue", on: "view", drift: true } }]); }
				finally { await setTeam((row) => { row.list = bRepo; }); }
				assert.deepEqual([out.out, out.checks, out.claims], [[`refused: Unknown list: ${bList}`], 0, null]);
				out = await end("state-dropped", [{ ...ending("not planned"), list: aList }, { ...ending("open"), list: aList }]);
				assert.deepEqual([out.out, out.checks], [Array(2).fill(`refused: Unknown list: ${aList}`), 0], "a call pinned to B closes or reopens nothing on A");
				assert.deepEqual([ran(from), issueNow(), JSON.stringify(seven(aName))], [only(view), ["OPEN", null], aSaved]);
				step("a binding changed during the state's read, or another list than the call's, admits and sends nothing, in either repository");

				for (const state of ["MERGED", undefined]) {
					changeStandIn((whole) => { whole.repos[bName].issues.find((one: { number: number }) => one.number === 7).state = state; });
					from = calls().length;
					out = await end(`state-unsure-${state}`, [ending("completed"), ending("open")]);
					const unsure = "refused: GitHub did not give the requested issue's title and state.";
					assert.deepEqual([out.out, out.checks, out.claims, ran(from)], [[unsure, unsure], 0, null, only(view)], String(state));
				}
				step("an issue whose state GitHub did not give as open or closed is no answer: nothing admitted, closed or reopened");
			} finally {
				changeStandIn((whole) => { whole.repos[bName] = JSON.parse(bSaved); });
				await seedLedger((entry) => { for (const id of Object.keys(entry.intents)) if (!ledger.has(id)) delete entry.intents[id]; });
			}
			assert.ok(calls().slice(first).every(({ args, cwd }) => args[0] === "issue" && args[2] === "7" && args.includes(bName) && cwd === ownerFolder), "only B's #7, from B's folder");
			assert.equal(JSON.stringify((await journal()).projects), flatBefore, "the project's own ledger is untouched");
			step("checked closes and reopens touch only their own list's issue, and leave the flat ledger alone");
		}

		{
			// The read side of a checked list's backend (P4b1), in the writer's process: no caller in the engine yet.
			type Shown = { id: number; title: string; state: string; filedBy: string; takenBy: unknown; origin: boolean };
			const reads = async (list: object[]) => JSON.parse(String(await writeResult("issue.view", { reads: list }, "backend", "backend"))) as (Shown[] | Shown | string)[];
			const issueView = (number: number, repository = bName) => ["issue", "view", String(number), "--repo", repository, "--json", issueFields];
			const ran = (since: number) => calls().slice(since).map(({ args, cwd }) => [args, cwd]);
			const onlyReads = (since: number, repository: string, cwd: string) => ran(since).every(([args, at]) => ["list", "view"].includes(args[1] as string) && args.includes(repository) && at === cwd);
			const ids = (rows: { id: number }[]) => rows.map((row) => row.id).sort((x, y) => x - y);
			const bSaved = JSON.stringify(repos()[bName]), aSaved = JSON.stringify(repos()[aName]);
			const ledgerBefore = JSON.stringify(await journal()), first = calls().length;
			// Here A is the list of the team that inherits, with no repository attached to the project.
			const aSite = await resolve(aList), aTarget = { list: aList, owner: aSite.target.owner }, aFolder = aSite.cwd;
			const titleOf = (repository: string) => repos()[repository]!.issues.find((one: { number: number }) => one.number === 7).title;
			assert.deepEqual([aSite.scope, aSite.target.owner === owner, aFolder !== ownerFolder, titleOf(aName) !== titleOf(bName)], ["team", false, true, true]);
			const unknownB = `refused: Unknown list: ${bList}`, readOnly = "refused: This team's GitHub work list cannot be changed here yet.";

			from = calls().length;
			let out = await reads([{ op: "list" }, { op: "list", ...aTarget }, { op: "list", states: ["open"] }, { op: "list", states: ["done", "dropped"] },
				{ op: "show", number: 7 }, { op: "show", number: 7, ...aTarget }, { op: "show", number: 7, ...aTarget, project: { repository: bRepo } }]);
			const [bRows, aRows, open, closed] = out as Shown[][];
			const listed = buckets();
			assert.ok([bRows, aRows, open, closed].every(Array.isArray), JSON.stringify(out));
			assert.deepEqual(ids(bRows!), ids(listed[bName].issues), "B's rows are B's checked listing");
			assert.deepEqual(ids(aRows!), ids(listed[aName].issues), "A's rows are A's listing");
			assert.deepEqual([bRows!.find((row) => row.id === 7)?.title, aRows!.find((row) => row.id === 7)?.title], [titleOf(bName), titleOf(aName)]);
			assert.ok([...bRows!, ...aRows!].every((row) => !row.origin), "no origin leaves the backend");
			assert.deepEqual(open, bRows!.filter((row) => row.state === "open"));
			assert.deepEqual(closed, bRows!.filter((row) => row.state === "done" || row.state === "dropped"));
			assert.ok(open!.some((row) => row.id === 7) && !closed!.some((row) => row.id === 7));
			assert.deepEqual(out.slice(4).map((one) => [(one as Shown).id, (one as Shown).title]), [[7, titleOf(bName)], [7, titleOf(aName)], [7, titleOf(aName)]], "the list's own #7, never a target's repository");
			const views = ran(from).filter(([args]) => args[0] === "issue" && args[1] === "view");
			assert.deepEqual(views, [[issueView(7), ownerFolder], [issueView(7, aName), aFolder], [issueView(7, aName), aFolder]]);
			assert.ok(ran(from).every(([args, cwd]) => args.includes(bName) ? cwd === ownerFolder : args.includes(aName) && cwd === aFolder));
			step("a checked list's backend lists and shows the exact list it names, with states, from its own repository and folder");

			from = calls().length;
			out = await reads([{ op: "list", owner: top }, { op: "show", number: 7, owner: top }, { op: "show", number: 7, list: aList }, { op: "list", project: { id: foreign } },
				{ op: "list", list: "gh:example/list-c" }, { op: "show", number: 7, list: 7 }, { op: "note", number: 7 }, { op: "file" }, { op: "finish", number: 7 },
				{ op: "list", drift: "before" }, { op: "show", number: 7, drift: "before" }]);
			assert.deepEqual(out.slice(0, 6).map((one) => String(one).replace(/: Unknown list: .*/, "")), Array(6).fill("refused"));
			assert.deepEqual(out.slice(6, 9), [readOnly, readOnly, readOnly]);
			assert.deepEqual(out.slice(9), [unknownB, unknownB]);
			await setTeam((row) => { row.list = bRepo; });
			assert.deepEqual(ran(from), [], "a wrong owner, project or list, a write or finish, or a list bound otherwise, starts no gh");
			step("a target not exactly the list bound now, and every write or finish, is refused before any command");

			const listedBytes = disk();
			for (const read of [{ op: "list" }, { op: "show", number: 7 }]) {
				from = calls().length;
				try { out = await reads([{ ...read, drift: "during", later: true }]); }
				finally { await setTeam((row) => { row.list = bRepo; }); }
				assert.deepEqual(out, [unknownB], `${read.op} answers nothing once the list is bound otherwise`);
				assert.ok(ran(from).length > 0 && onlyReads(from, bName, ownerFolder));
				assert.equal(disk(), listedBytes, "nothing published after drift");
			}
			step("a binding changed while a backend read runs gives no rows or issue, stale or fresh, and publishes nothing");

			const missing = join(folder, "backend-missing");
			changeStandIn((whole) => { whole.fail = { kind: "unreachable", match: issueView(7).join(" ") }; });
			from = calls().length;
			try { out = await reads([{ op: "show", number: 7 }, { op: "show", number: 999 }, { folder: missing }, { op: "list", states: ["open"] }, { op: "show", number: 7 }, { op: "list", drift: "before" }]); }
			finally { clearGh(); await setTeam((row) => { row.folder = ownerFolder; row.list = bRepo; }); }
			assert.deepEqual(out.slice(0, 2), [bRows!.find((row) => row.id === 7), "refused: Unknown work item: #999"], "gh's failure leaves the listed row; a missing one is unknown");
			assert.deepEqual(out.slice(2), [open, open!.find((row) => row.id === 7), unknownB], "a missing folder is a read failure, until the list is bound otherwise");
			assert.deepEqual(ran(from), [[issueView(7), ownerFolder], [issueView(999), ownerFolder]]);
			assert.equal(disk(), listedBytes);
			step("only gh's own failure answers from the list's last listing, and never once the list is bound otherwise");

			const seven = (edit: (issue: any, issues: any[]) => void) => changeStandIn((whole) => {
				const issues = whole.repos[bName].issues;
				edit(issues.find((one: { number: number }) => one.number === 7), issues);
			});
			for (const [how, edit] of [["a pull request's", (issue: any) => { issue.url = `https://github.com/${bName}/pull/7`; }],
				["gone", (issue: any, issues: any[]) => { issues.splice(issues.indexOf(issue), 1); }]] as const) {
				seven(edit);
				from = calls().length;
				try { out = await reads([{ op: "show", number: 7 }, { op: "show", number: 8 }]); }
				finally { changeStandIn((whole) => { whole.repos[bName] = JSON.parse(bSaved); }); }
				assert.deepEqual(out, [7, 8].map((number) => `refused: Unknown work item: #${number}`), `listed #7, now ${how}, is never given from the listing`);
				assert.deepEqual(ran(from), [[issueView(7), ownerFolder], [issueView(8), ownerFolder]]);
				assert.equal(disk(), listedBytes);
			}
			step("an issue GitHub no longer has, or a pull request's number, is unknown, with no stale row");

			// A project's checked list shares its bucket with the flat listing, whose rows the flat ledger attributes. Seed one as
			// a flat read leaves it (no origin, a filer and a holder of its own), rather than reading flat, which settles flat writes.
			const kept = disk(), seeded = JSON.parse(kept), held = { agentId: "list-a-agent", conversationId: 101 };
			const { projectionOwner: _owner, ...flatBucket } = seeded[top][aName];
			seeded[top][aName] = { ...flatBucket, pulls: [], issues: flatBucket.issues.map(({ origin: _origin, ...row }: any) =>
				row.id === 7 ? { ...row, state: "in_progress", filedBy: { kind: "agent", ...held }, takenBy: held } : row) };
			await setTeam((row) => { row.list = "above"; }, inherits);
			await setProject((row) => { row.repository = attached.repository; });
			writeFileSync(listingFile, JSON.stringify(seeded));
			changeStandIn((whole) => { whole.fail = { kind: "unreachable", match: issueView(7, aName).join(" ") }; });
			from = calls().length;
			try { out = await reads([{ op: "show", number: 7, list: aList, owner: top }]); }
			finally {
				clearGh();
				writeFileSync(listingFile, kept);
				await setProject((row) => { row.repository = null; });
				await setTeam((row) => { row.list = attached.repository; }, inherits);
			}
			assert.deepEqual(ran(from), [[issueView(7, aName), folder]]);
			assert.deepEqual(out, [{ id: 7, title: titleOf(aName), state: "in_progress", filedBy: "person", takenBy: null, origin: false }], "no other origin's filer or holder reaches the checked list");
			step("a row another origin published in a shared bucket is given with this list's attribution alone");

			assert.deepEqual(calls().slice(first).filter(({ args }) => args[1] !== "view" && args[1] !== "list"), [], "no write");
			assert.deepEqual([JSON.stringify(repos()[bName]), JSON.stringify(repos()[aName]), JSON.stringify(await journal())], [bSaved, aSaved, ledgerBefore]);
			step("the checked backend's reads write nothing to GitHub or the journal");
		}

		{
			// The writing contract of a checked list (P4b2), in the writer's process: nothing in the engine passes one yet.
			const readOnly = "refused: This team's GitHub work list cannot be changed here yet.", unknownB = `refused: Unknown list: ${bList}`;
			const holderOnly = (action: string) => `refused: Only the holder can ${action} #7. Tell the orchestrator in your report.`;
			const bSaved = JSON.stringify(repos()[bName]), aSaved = JSON.stringify(repos()[aName]), ledgerBefore = JSON.stringify(await journal()), first = calls().length;
			assert.equal(await workReceiptOf(callFor("contract")), undefined);
			const out = JSON.parse(String(await writeResult("issue.view", {}, "contract", "contract"))) as unknown[];
			const checks = (count: number) => Array(count).fill("check");
			assert.deepEqual(out.slice(0, 5), [readOnly, readOnly, readOnly, readOnly, []], "unconnected writes are refused before the owner's check");
			assert.deepEqual(out.slice(5, 15), ["ok", holderOnly("release"), holderOnly("wait"), "ok", readOnly, unknownB, unknownB, "refused: not public: not this list's lead", unknownB, checks(8)],
				"the owner's lead, given true, releases what another holds; the project's orchestrator, given false, does not; no role, no write");
			step("a checked transition takes the lead role from the owner's check in its commit, never the project's top or a clone of the site");

			const staging = ["check", "applied:true:7"];
			assert.deepEqual(out.slice(15), ["refused: not public: staging failed", "refused: A checked list's staging answered no change number.", [...staging, ...staging], null,
				readOnly, "ok", "refused: not public: not this list's lead", [...staging, "check"], null,
				"ok", staging, [bList, "example/list-b", "Released #7.", "open", 41]]);
			assert.equal((await workReceiptOf(callFor("contract")))?.list, bList);
			step("a checked call's receipt, with its staging's change and its list's name, and its owner's staging land in one commit, only under the owner's check");
			step("the person's own checked result is staged under the owner's check with no call and no receipt");

			assert.deepEqual(calls().slice(first), [], "no gh at all");
			assert.deepEqual([JSON.stringify(repos()[bName]), JSON.stringify(repos()[aName]), JSON.stringify(await journal())], [bSaved, aSaved, ledgerBefore]);
			step("the writing contract writes nothing to GitHub or the journal");
		}

		{
			// A note on a checked list (P4b3), in the writer's process: nothing in the engine passes the writing contract yet.
			type Ran = { id?: number; notes?: [string, string][]; refused?: string; seen: string[]; staged: number; receipt: { list: string | null; listName: string | null; change: number | null; notes: number | null } | null };
			const notes = async (runs: object[]) => JSON.parse(String(await writeResult("issue.comment", { runs }, "note", "note"))) as Ran[];
			const newTask = () => commit((tx) => tx.createTask(task, null, { ownership: { kind: "conversation" }, conversationId }));
			const ran = (since: number) => calls().slice(since).map(({ args, cwd }) => [args, cwd] as const);
			const reads = (since: number) => ran(since).filter(([args]) => args[1] !== "list");
			const listed = (since: number) => ran(since).filter(([args]) => args[1] === "list");
			const issueView = (repository = bName) => ["issue", "view", "7", "--repo", repository, "--json", issueFields];
			const look = ["issue", "view", "7", "--repo", bName, "--json", "comments"];
			const commentsOn = (repository: string) => (repos()[repository]!.issues.find((one: { number: number }) => one.number === 7).comments ?? []) as { body: string }[];
			const commented = (body: string, repository = bName) => [["issue", "comment", "7", "--repo", repository, "--body", body], repository === bName ? ownerFolder : aFolder] as const;
			const bSaved = JSON.stringify(repos()[bName]), aSaved = JSON.stringify(repos()[aName]);
			const ledger = new Set(Object.keys((await bEntry())!.intents)), aLedger = (await journal()).lists?.[aList];
			const aSite = await resolve(aList), aTarget = { list: aList, owner: aSite.target.owner }, aFolder = aSite.cwd, projectName = aSite.target.project.name;
			const unknownB = `Unknown list: ${bList}`, readOnly = "This team's GitHub work list cannot be changed here yet.";
			const unconfirmed = /^pi² could not tell whether GitHub took this \(commenting on #7\)/;
			const checks = (count: number) => Array(count).fill("check");
			const applied = (count: number, list = bList) => `applied:${list}:7:${count}`;
			const agentBody = (seed: string, text = "A checked note") => `*From an agent that was deleted, an agent of the pi² project “${projectName}”.*\n\n${text}\n\n<!-- pi2:${intentId(seed, "note")} -->`;
			const bReceipt = (count: number, change: number | null = null) => ({ list: bList, listName: bName, change, notes: count });
			const restore = () => setTeam((row) => { row.list = bRepo; });
			changeStandIn((whole) => { for (const name of [aName, bName]) whole.repos[name].issues.find((one: { number: number }) => one.number === 7).comments = []; });
			const first = calls().length;

			from = calls().length;
			let out = await notes([{ by: "person" }, { by: "person", ...aTarget, text: "A note on A" }]);
			const [bNote] = commentsOn(bName), [aNote] = commentsOn(aName);
			assert.deepEqual([commentsOn(bName).length, commentsOn(aName).length], [1, 1]);
			assert.match(bNote!.body, /^A checked note\n\n<!-- pi2:[0-9a-f]{16} -->$/);
			assert.match(aNote!.body, /^A note on A\n\n<!-- pi2:[0-9a-f]{16} -->$/);
			assert.deepEqual(out, [
				{ id: 7, notes: [["person", "A checked note"]], seen: [...checks(5), applied(1)], staged: 1, receipt: null },
				{ id: 7, notes: [["person", "A note on A"]], seen: [...checks(5), applied(1, aList)], staged: 1, receipt: null }]);
			assert.deepEqual(reads(from), [[issueView(), ownerFolder], commented(bNote!.body), [issueView(aName), aFolder], commented(aNote!.body, aName)]);
			const order = ran(from).map(([args]) => args[1] === "list" ? args[3] : args[1]);
			assert.deepEqual(order.filter((one, at) => one !== order[at - 1]), ["view", "comment", bName, "view", "comment", aName], "each list is read again only after its own comment");
			assert.ok(listed(from).every(([args, cwd]) => args[3] === bName ? cwd === ownerFolder : args[3] === aName && cwd === aFolder));
			step("a note goes on its own list's #7, of two, from that list's repository and folder, then reads that list again");
			step("the person's note is staged under the owner's check, with no call and no receipt made up for it");

			from = calls().length;
			const legacy = await newTask();
			out = await notes([{ unwritten: true }, { op: "take" }, { op: "assign" }, { op: "file", number: null }, { op: "release" },
				{ text: "  " }, { number: 0 }, { number: 8.5 }, { owner: top }, { deny: 1 }, { role: { lead: "yes" } }, { task: legacy, seed: "note-legacy", legacy: true }]);
			assert.deepEqual(out.map(({ refused, seen, staged }) => [refused, seen.length, staged]), [...Array(5).fill([readOnly, 0, 0]),
				["text must say what to note", 0, 0], ["Unknown work item: #0", 0, 0], ["Unknown work item: #8.5", 0, 0], [unknownB, 0, 0],
				["not public: not this list's lead", 1, 0], [unknownB, 1, 0], [PERMISSION_CHANGED, 1, 0]]);
			assert.deepEqual(ran(from), [], "no command");
			step("unconnected writes, a note with no contract, bad text or number, another owner, a refused role or a legacy receipt are refused before any read");

			const replayed = await newTask(), call = { task: replayed, seed: "note-replayed" };
			changeStandIn((whole) => { whole.fail = { kind: "unreachable", match: `issue list --repo ${bName}` }; });
			from = calls().length;
			try { out = await notes([{ ...call, change: 41 }, { ...call, change: 99 }, { ...call, text: "Other words" }, { ...call, deny: 1 }, { ...call, ...aTarget }, { ...call, number: 8 }]); }
			finally { clearGh(); }
			const made = { id: 7, notes: [["person", "A checked note"], ["agent", "A checked note"]] };
			assert.deepEqual(out, [
				{ ...made, seen: [...checks(5), applied(2)], staged: 1, receipt: bReceipt(2, 41) },
				{ ...made, seen: ["check"], staged: 0, receipt: bReceipt(2, 41) },
				{ ...made, seen: ["check"], staged: 0, receipt: bReceipt(2, 41) },
				{ refused: "not public: not this list's lead", seen: ["check"], staged: 0, receipt: bReceipt(2, 41) },
				{ refused: PERMISSION_CHANGED, seen: ["check"], staged: 0, receipt: bReceipt(2, 41) },
				{ refused: PERMISSION_CHANGED, seen: ["check"], staged: 0, receipt: bReceipt(2, 41) }]);
			assert.deepEqual(reads(from), [[issueView(), ownerFolder], commented(agentBody("note-replayed"))]);
			assert.ok(listed(from).length > 0 && listed(from).every(([args, cwd]) => args[3] === bName && cwd === ownerFolder), "the refresh was tried, and failed");
			step("a call answered once is given its own receipt of this list after the owner's check, never another list's, item's or without the check; a failed refresh writes nothing more");

			const rolled = await newTask(), again = { task: rolled, seed: "note-rolled" };
			from = calls().length;
			out = await notes([{ ...again, failApplied: true }, { ...again }, { ...again }]);
			const three = [...made.notes, ["agent", "A checked note"]];
			assert.deepEqual(out, [
				{ refused: "not public: staging failed", seen: [...checks(5), applied(3)], staged: 0, receipt: null },
				{ id: 7, notes: three, seen: [...checks(3), applied(3)], staged: 1, receipt: bReceipt(3) },
				{ id: 7, notes: three, seen: ["check"], staged: 0, receipt: bReceipt(3) }]);
			const rolledRan = ran(from).map(([args]) => args[1] === "list" ? "list" : args[1]);
			assert.deepEqual(rolledRan.filter((one, at) => one !== rolledRan[at - 1]), ["view", "comment", "view", "list"], "no refresh until the result is staged");
			assert.deepEqual(reads(from), [[issueView(), ownerFolder], commented(agentBody("note-rolled")), [issueView(), ownerFolder]]);
			step("a staging rolled back keeps no receipt and no staging, and the call run again stages once, by its recorded comment, sent once");

			const changed = await newTask(), other = { task: changed, seed: "note-changed" };
			from = calls().length;
			out = await notes([{ ...other, failApplied: true, text: "First words" }, { ...other, text: "Other words" }]);
			assert.deepEqual(out.map(({ refused, seen, staged, receipt }) => [refused, seen, staged, receipt]), [
				["not public: staging failed", [...checks(5), applied(4)], 0, null], [out[1]!.refused, checks(2), 0, null]]);
			assert.match(String(out[1]!.refused), unconfirmed);
			assert.deepEqual(reads(from), [[issueView(), ownerFolder], commented(agentBody("note-changed", "First words")), [issueView(), ownerFolder]]);
			assert.deepEqual(listed(from), []);
			assert.equal((await bEntry())?.intents[intentId("note-changed", "note")]?.args.body, agentBody("note-changed", "First words"));
			assert.ok(!JSON.stringify(repos()[bName]).includes("Other words"));
			step("a call run again with other words stops unconfirmed: nothing sent, staged or answered as if the new words were posted");

			const lost = await newTask(), unsure = { task: lost, seed: "note-lost" };
			from = calls().length;
			out = await notes([{ ...unsure, after: { on: "comment" } }, { ...unsure }]);
			const five = [...three, ["agent", "First words"], ["agent", "A checked note"]];
			assert.deepEqual([out[0]!.seen, out[0]!.staged, out[0]!.receipt], [checks(4), 0, null]);
			assert.match(String(out[0]!.refused), /the answer was lost/);
			assert.deepEqual(out[1], { id: 7, notes: five, seen: [...checks(3), applied(5)], staged: 1, receipt: bReceipt(5) });
			assert.deepEqual(reads(from), [[issueView(), ownerFolder], commented(agentBody("note-lost")), [issueView(), ownerFolder], [look, ownerFolder]]);
			assert.equal((await bEntry())?.intents[intentId("note-lost", "note")]?.state, "done");
			step("a comment whose answer was lost is found by its marker when the call runs again, never sent again, then staged once");

			const drifted = await newTask(), moved = { task: drifted, seed: "note-drifted" };
			from = calls().length;
			try { out = await notes([{ ...moved, after: { on: "comment", drift: true } }, { ...moved }]); }
			finally { await restore(); }
			assert.deepEqual(out, [{ refused: unknownB, seen: checks(5), staged: 0, receipt: null }, { refused: unknownB, seen: [], staged: 0, receipt: null }]);
			assert.deepEqual([reads(from), listed(from)], [[[issueView(), ownerFolder], commented(agentBody("note-drifted"))], []]);
			from = calls().length;
			out = await notes([{ ...moved }]);
			assert.deepEqual(out, [{ id: 7, notes: [...five, ["agent", "A checked note"]], seen: [...checks(3), applied(6)], staged: 1, receipt: bReceipt(6) }]);
			assert.deepEqual(reads(from), [[issueView(), ownerFolder]]);
			step("a list bound otherwise after its comment wins over the result: nothing staged or read again, until it is bound as it was");

			const refused = await newTask(), late = { task: refused, seed: "note-late" };
			from = calls().length;
			try { out = await notes([{ ...late, deny: 4 }, { ...late }, { by: "person", after: { on: "view", drift: true } }]); }
			finally { await restore(); }
			assert.deepEqual(out.map(({ refused, seen, staged, receipt }) => [refused, seen, staged, receipt]), [
				[PERMISSION_CHANGED, checks(4), 0, null], [out[1]!.refused, checks(2), 0, null], [unknownB, ["check"], 0, null]]);
			assert.match(String(out[1]!.refused), unconfirmed);
			assert.deepEqual(reads(from), [[issueView(), ownerFolder], [issueView(), ownerFolder], [look, ownerFolder], [issueView(), ownerFolder]]);
			assert.equal((await bEntry())?.intents[intentId("note-late", "note")]?.state, "unknown");
			step("the owner's check refusing at dispatch sends nothing, and the call run again only looks; a list bound otherwise during the read writes nothing");

			// A person has no call to run again: once GitHub took the note, a staging that fails says so, in words of its own.
			const unrecorded = "GitHub took the note, but pi² could not record it. Check the repository before posting again.";
			const mayHavePosted = `${unknownB} GitHub may have taken the note already: check the repository before posting again.`;
			const personBody = /^A checked note\n\n<!-- pi2:[0-9a-f]{16} -->$/;
			from = calls().length;
			try { out = await notes([{ by: "person", deny: 1 }, { by: "person", failApplied: true }, { by: "person", deny: 5 }, { by: "person", after: { on: "comment", drift: true } }]); }
			finally { await restore(); }
			assert.deepEqual(out, [
				{ refused: "not public: not this list's lead", seen: ["check"], staged: 0, receipt: null },
				{ refused: unrecorded, seen: [...checks(5), applied(7)], staged: 0, receipt: null },
				{ refused: unrecorded, seen: checks(5), staged: 0, receipt: null },
				{ refused: mayHavePosted, seen: checks(5), staged: 0, receipt: null }], "before the send a refusal keeps its words; after it, none says nothing landed");
			const personNotes = commentsOn(bName).slice(-3).map(({ body }) => body);
			assert.ok(personNotes.every((body) => personBody.test(body)) && new Set(personNotes).size === 3);
			assert.deepEqual(reads(from), [...personNotes.flatMap((body) => [[issueView(), ownerFolder], commented(body)])]);
			assert.deepEqual(listed(from), [], "no refresh and no resend");
			assert.equal(commentsOn(bName).length, 9);
			step("a person's note GitHub took whose staging fails says so in fixed words, once, with no staging, receipt, refresh or resend");

			// P4d16: the common staging guard on another checked action, a note run again whole while its first invocation,
			// its comment confirmed, waits before its staging commit.
			from = calls().length;
			const [overlapped] = await notes([{ task: await newTask(), seed: "note-overlap", op: "note", args: { text: "A checked note" }, change: 41, overlap: { change: 42 } }]) as unknown as
				{ paused: boolean; stagedPaused: number; second: object | null; stagedBetween: number; between: number | null; first: object; staged: number; after: number | null; receiptKept: boolean; firstIsWinner: boolean }[];
			assert.deepEqual([overlapped!.paused, overlapped!.stagedPaused, overlapped!.stagedBetween, overlapped!.between, overlapped!.staged, overlapped!.after, overlapped!.receiptKept],
				[true, 0, 1, 42, 1, 42, true], `the replay staged once and its receipt stays: ${JSON.stringify(overlapped)}`);
			assert.deepEqual([overlapped!.first, overlapped!.firstIsWinner], [overlapped!.second, true], "the first answers the winner's own item");
			assert.deepEqual(reads(from).filter(([args]) => args[1] === "comment"), [commented(agentBody("note-overlap"))], "the comment sent once");
			step("a note run again while its first invocation waits before its staging stages once, and the first answers the winner's receipt");

			assert.deepEqual(calls().slice(first).filter(({ args }) => args[1] !== "view" && args[1] !== "list").map(({ args }) => args.slice(0, 5)),
				[bName, aName, bName, bName, bName, bName, bName, bName, bName, bName, bName].map((repository) => ["issue", "comment", "7", "--repo", repository]), "comments alone, one each");
			changeStandIn((whole) => { whole.repos[bName] = JSON.parse(bSaved); whole.repos[aName] = JSON.parse(aSaved); });
			await seedLedger((entry) => { for (const id of Object.keys(entry.intents)) if (!ledger.has(id)) delete entry.intents[id]; });
			await commit(async (tx) => {
				const doc = await tx.doc(Github) as unknown as GithubDoc;
				if (aLedger === undefined) delete doc.lists![aList];
				else doc.lists![aList] = aLedger;
			});
			step("a checked note writes one comment a confirmed call, and nothing else");
		}

		{
			// An edit on a checked list (P4b4), in the writer's process: nothing in the engine passes the writing contract yet.
			type Ran = { id?: number; title?: string; text?: string; filedBy?: object; refused?: string; seen: string[]; staged: number; receipt: { list: string | null; listName: string | null; change: number | null; notes: number | null } | null };
			const edits = async (runs: object[]) => JSON.parse(String(await writeResult("issue.edit", { runs: runs.map((run) => ({ op: "edit", ...run })) }, "edit", "note"))) as Ran[];
			const newTask = () => commit((tx) => tx.createTask(task, null, { ownership: { kind: "conversation" }, conversationId }));
			const ran = (since: number) => calls().slice(since).map(({ args, cwd }) => [args, cwd] as const);
			const reads = (since: number) => ran(since).filter(([args]) => args[1] !== "list");
			const listed = (since: number) => ran(since).filter(([args]) => args[1] === "list");
			const sent = (since: number) => ran(since).filter(([args]) => args[1] === "edit");
			const bSaved = JSON.stringify(repos()[bName]), aSaved = JSON.stringify(repos()[aName]);
			const ledger = new Set(Object.keys((await bEntry())!.intents)), aLedger = (await journal()).lists?.[aList];
			const aSite = await resolve(aList), aTarget = { list: aList, owner: aSite.target.owner }, aFolder = aSite.cwd;
			const issueView = (repository = bName) => ["issue", "view", "7", "--repo", repository, "--json", issueFields];
			const look = ["issue", "view", "7", "--repo", bName, "--json", "title,body,state,stateReason,labels"];
			const head = `*From Forge, an agent of the pi² project “${aSite.target.project.name}”.*\n\n`, tail = "<!-- pi2:0123456789abcdef -->";
			const bodyOf = (text: string) => `${head}${text}\n\n${tail}`;
			const edited = (title: string, body: string, repository = bName) => [["issue", "edit", "7", "--repo", repository, "--title", title, "--body", body], repository === bName ? ownerFolder : aFolder] as const;
			const issueNow = (repository = bName) => repos()[repository]!.issues.find((one: { number: number }) => one.number === 7) as { title: string; body: string };
			const unknownB = `Unknown list: ${bList}`, lead = { lead: true };
			const unconfirmed = /^pi² could not tell whether GitHub took this \(editing #7\)/;
			const checks = (count: number) => Array(count).fill("check");
			const applied = (was: string, now: string, list = bList) => `applied:${list}:7:${was}>${now}`;
			const receipts = (out: Ran[]) => out.map(({ receipt }) => receipt === null ? null : [receipt.list, receipt.listName, receipt.change]);
			const restore = () => setTeam((row) => { row.list = bRepo; });
			changeStandIn((whole) => {
				Object.assign(whole.repos[bName].issues.find((one: { number: number }) => one.number === 7), { title: "Seven", body: bodyOf("Old words") });
				Object.assign(whole.repos[aName].issues.find((one: { number: number }) => one.number === 7), { title: "Seven A", body: "Old words A" });
			});
			const first = calls().length;

			from = calls().length;
			let out = await edits([{ by: "person", args: { title: "New B", text: "New words" } }, { by: "person", ...aTarget, args: { title: "New A" } }]);
			assert.deepEqual([issueNow(), issueNow(aName)], [{ ...issueNow(), title: "New B", body: bodyOf("New words") }, { ...issueNow(aName), title: "New A", body: "Old words A" }]);
			assert.deepEqual(out, [
				{ id: 7, title: "New B", text: "New words", seen: [...checks(5), applied("Seven", "New B")], staged: 1, receipt: null },
				{ id: 7, title: "New A", text: "Old words A", seen: [...checks(5), applied("Seven A", "New A", aList)], staged: 1, receipt: null }]);
			assert.deepEqual(reads(from), [[issueView(), ownerFolder], edited("New B", bodyOf("New words")), [issueView(aName), aFolder], edited("New A", "Old words A", aName)]);
			const order = ran(from).map(([args]) => args[1] === "list" ? args[3] : args[1]);
			assert.deepEqual(order.filter((one, at) => one !== order[at - 1]), ["view", "edit", bName, "view", "edit", aName], "each list is read again only after its own edit");
			step("an edit goes on its own list's #7, of two, keeping the line and the marker it was filed with, then reads that list again");

			from = calls().length;
			const quiet = await newTask();
			out = await edits([{ by: "person", args: { title: "New B", text: "New words" } }, { by: "person", failApplied: true, args: { text: "New words" } },
				{ task: quiet, seed: "edit-quiet", role: lead, args: { title: "New B" } }, { task: quiet, seed: "edit-quiet", role: lead, args: { title: "Other" } }]);
			assert.deepEqual(out, [
				{ id: 7, title: "New B", text: "New words", seen: [...checks(3), applied("New B", "New B")], staged: 1, receipt: null },
				{ refused: "not public: staging failed", seen: [...checks(3), applied("New B", "New B")], staged: 0, receipt: null },
				{ id: 7, title: "New B", text: "New words", seen: [...checks(3), applied("New B", "New B")], staged: 1, receipt: { list: bList, listName: bName, change: null, notes: 0 } },
				{ id: 7, title: "New B", text: "New words", seen: ["check"], staged: 0, receipt: { list: bList, listName: bName, change: null, notes: 0 } }]);
			assert.deepEqual([reads(from), listed(from)], [Array(3).fill([issueView(), ownerFolder]), []]);
			assert.equal((await bEntry())?.intents[intentId("edit-quiet", "edit")], undefined);
			step("an edit that changes nothing, with no claim before it, writes nothing and reads nothing again; its failed staging keeps its own words");

			from = calls().length;
			out = await edits([{ args: { title: "Not mine" } }, { role: lead, args: { title: "" } }, { role: lead, args: { text: 5 } }, { role: lead, number: 0, args: { title: "x" } }]);
			assert.deepEqual(out.map(({ refused, seen, staged }) => [refused === undefined, seen.length, staged]), [[false, 1, 0], [false, 0, 0], [false, 0, 0], [false, 0, 0]]);
			assert.deepEqual([out[0]!.refused, out[3]!.refused], ["Only this list's lead can edit its work. Tell it in your report.", "Unknown work item: #0"]);
			assert.deepEqual(ran(from), [], "no command");
			step("an agent the owner's check does not make its lead, a title or text out of shape and a bad number are refused before any read");

			from = calls().length;
			const lost = await newTask(), unsure = { task: lost, seed: "edit-lost", role: lead, args: { title: "Lost title" } };
			out = await edits([{ ...unsure, after: { on: "edit" } }, unsure, unsure]);
			assert.deepEqual([out[0]!.seen, out[0]!.staged, out[0]!.receipt], [checks(4), 0, null]);
			assert.match(String(out[0]!.refused), /the answer was lost/);
			assert.deepEqual(out.slice(1).map(({ title, seen, staged }) => [title, seen, staged]), [["Lost title", [...checks(3), applied("New B", "Lost title")], 1], ["Lost title", ["check"], 0]]);
			assert.deepEqual(receipts(out), [null, [bList, bName, null], [bList, bName, null]]);
			assert.deepEqual(reads(from), [[issueView(), ownerFolder], edited("Lost title", bodyOf("New words")), [issueView(), ownerFolder], [look, ownerFolder]]);
			assert.equal((await bEntry())?.intents[intentId("edit-lost", "edit")]?.state, "done");
			step("an edit whose answer was lost reads as a no-op when the call runs again, but is the claimed step: looked for, never sent again, staged once as the change it made");

			from = calls().length;
			const changed = await newTask(), other = { task: changed, seed: "edit-changed", role: lead };
			out = await edits([{ ...other, failApplied: true, args: { title: "First title" } }, { ...other, args: { title: "Other title" } }]);
			assert.deepEqual(out.map(({ refused, seen, staged, receipt }) => [refused, seen, staged, receipt]), [
				["not public: staging failed", [...checks(5), applied("Lost title", "First title")], 0, null], [out[1]!.refused, checks(2), 0, null]]);
			assert.match(String(out[1]!.refused), unconfirmed);
			const later = await newTask(), mine = { task: later, seed: "edit-later", role: lead, args: { title: "Mine" } };
			const mid = calls().length;
			out = await edits([{ ...mine, after: { on: "edit" } }]);
			changeStandIn((whole) => { whole.repos[bName].issues.find((one: { number: number }) => one.number === 7).title = "By hand"; });
			out = [...out, ...await edits([mine])];
			assert.deepEqual(out.map(({ seen, staged, receipt }) => [seen, staged, receipt]), [[checks(4), 0, null], [checks(2), 0, null]]);
			assert.match(String(out[1]!.refused), unconfirmed);
			const denied = await newTask(), doubt = { task: denied, seed: "edit-denied", role: lead, args: { title: "Denied" } };
			out = await edits([{ ...doubt, deny: 4 }, doubt]);
			assert.deepEqual(out.map(({ refused, seen, staged }) => [refused, seen, staged]), [[PERMISSION_CHANGED, checks(4), 0], [out[1]!.refused, checks(2), 0]]);
			assert.match(String(out[1]!.refused), unconfirmed);
			assert.deepEqual(sent(from), [edited("First title", bodyOf("New words")), edited("Mine", bodyOf("New words"))], "nothing sent again");
			assert.deepEqual(reads(mid).filter(([args]) => args[1] === "view" && args.at(-1) !== issueFields), [[look, ownerFolder], [look, ownerFolder]]);
			assert.deepEqual([issueNow().title, listed(from)], ["By hand", []]);
			const states = await Promise.all(["edit-changed", "edit-later", "edit-denied"].map(async (seed) => (await bEntry())?.intents[intentId(seed, "edit")]?.state));
			assert.deepEqual(states, ["done", "pending", "unknown"], "a miss changes no record");
			step("a call run again with other words, after a later edit or after a write in doubt stops unconfirmed: nothing sent again, overwritten or staged");

			from = calls().length;
			const drifted = await newTask(), moved = { task: drifted, seed: "edit-drifted", role: lead, args: { title: "Drift title" } };
			try { out = await edits([{ ...moved, after: { on: "edit", drift: true } }, moved]); }
			finally { await restore(); }
			assert.deepEqual(out, [{ refused: unknownB, seen: checks(5), staged: 0, receipt: null }, { refused: unknownB, seen: [], staged: 0, receipt: null }]);
			const mid2 = calls().length;
			out = await edits([moved]);
			assert.deepEqual(out.map(({ title, seen, staged }) => [title, seen, staged]), [["Drift title", [...checks(3), applied("By hand", "Drift title")], 1]]);
			assert.deepEqual([reads(from), listed(mid2).length > 0], [[[issueView(), ownerFolder], edited("Drift title", bodyOf("New words")), [issueView(), ownerFolder]], true]);
			step("a list bound otherwise after its edit wins over the result: nothing staged, until it is bound as it was, and then staged with no look");

			// A person has no call to run again: once GitHub took the edit, a staging that fails says so, in words of its own.
			from = calls().length;
			try { out = await edits([{ by: "person", failApplied: true, args: { text: "Person words" } }, { by: "person", args: { text: "Person words" } }, { by: "person", after: { on: "edit", drift: true }, args: { text: "Drifted words" } }]); }
			finally { await restore(); }
			assert.deepEqual(out, [
				{ refused: "GitHub took the edit, but pi² could not record it. Check the issue before editing it again.", seen: [...checks(5), applied("Drift title", "Drift title")], staged: 0, receipt: null },
				{ id: 7, title: "Drift title", text: "Person words", seen: [...checks(3), applied("Drift title", "Drift title")], staged: 1, receipt: null },
				{ refused: `${unknownB} GitHub may have taken the edit already: check the issue before editing it again.`, seen: checks(5), staged: 0, receipt: null }]);
			assert.deepEqual(sent(from), [edited("Drift title", bodyOf("Person words")), edited("Drift title", bodyOf("Drifted words"))]);
			assert.deepEqual(listed(from), [], "no refresh and no resend");
			step("a person's edit GitHub took whose staging fails says so in fixed words, where a no-op's failed staging keeps its own; tried again, it is a no-op");

			assert.equal(calls().slice(first).filter(({ args }) => args[1] === "edit").length, 8, "each edit sent once");

			// Who filed #7, and so the marker an edit keeps (P4c10), is the deciding commit's own ledger's word, by the flat
			// edit's own words (editedIssueBody): a finished create of this list that answered #7, seeded as one leaves it.
			// The head and the marker above were never such evidence. A marker alone, quoted or copied, proves nothing, and a
			// mirror that has not read the filing yet, or names another filer, changes nothing.
			const forge = { kind: "agent", agentId: "forge-b", conversationId: 94 }, rival = { kind: "agent", agentId: "worker-c", conversationId: 93 }, person = { kind: "person" };
			const filing = "1111222233334444", rivalFiling = "5555666677778888", eightFiling = "77778888aaaabbbb";
			const mark = (id: string) => `<!-- pi2:${id} -->`, quoted = mark("9999aaaabbbbcccc"), copied = mark("0123456789abcdef");
			const created = (id: string, by: object, number = 7): Intent => ({ id, action: "issue.create", args: { by, title: "Seven", body: "" }, at: 1, state: "done",
				result: { number, url: `https://github.com/${bName}/issues/${number}` }, origin: bOrigin, created: { repository: bRepo, kind: "issue", number, author: "agent" } });
			await seedLedger((entry) => { entry.intents[filing] = created(filing, forge); entry.intents[eightFiling] = created(eightFiling, forge, 8); });
			const setIssue = (body: string, title = "Seven") => changeStandIn((whole) => { Object.assign(whole.repos[bName].issues.find((one: { number: number }) => one.number === 7), { title, body }); });
			const credit = async () => filingOf(issueNow().body, 7, (await bEntry())!.intents).by;
			const shown = (out: Ran[]) => out.map(({ title, text, filedBy, staged, refused }) => refused ?? [title, text, filedBy, staged]);
			const quoting = `${head}Quoting ${quoted} first.\n\n${mark(filing)}\n\n> later, quoting ${copied}`;

			setIssue(quoting);
			from = calls().length;
			out = await edits([{ by: "person", filer: true, mirror: { take: filing, as: "stale" }, args: { text: "Filed words" } }]);
			assert.deepEqual(shown(out), [["Seven", "Filed words", forge, 1]]);
			assert.deepEqual(sent(from), [edited("Seven", `${head}Filed words\n\n${mark(filing)}`)], "its filing's marker, never the quote ahead of it");
			assert.deepEqual(await credit(), forge);
			step("a checked edit's text keeps the marker of the filing its commit's ledger proves, not a quote ahead of it, though the mirror has not read the filing");

			setIssue(quoting);
			from = calls().length;
			out = await edits([{ by: "person", filer: true, mirror: { take: filing, as: "other" }, args: { title: "Seven, titled" } }, { by: "person", filer: true, args: { title: "Seven, titled" } }]);
			assert.deepEqual(out.map(({ filedBy, seen, staged }) => [filedBy, seen, staged]), [[forge, [...checks(5), applied("Seven", "Seven, titled")], 1], [forge, [...checks(3), applied("Seven, titled", "Seven, titled")], 1]]);
			assert.deepEqual([sent(from), issueNow().body, await credit()], [[edited("Seven, titled", quoting)], quoting, forge], "a title alone: the text whole, every marker where it was, then a real no-op");
			step("a checked title alone keeps the text whole, with quotes before and after its filing's marker, whoever the mirror names; the same again writes nothing");

			setIssue(`${head}Old words\n\n${mark(filing)}`);
			from = calls().length;
			out = await edits([{ by: "person", filer: true, args: { text: "" } }]);
			const blank = [...shown(out), await credit()];
			setIssue(`${head}Old words\n\n${mark(filing)}`);
			out = await edits([{ by: "person", filer: true, args: { title: "Seven", text: "Same words" } }, { by: "person", filer: true, args: { title: "Seven", text: "Same words" } }]);
			assert.deepEqual([...blank, ...shown(out), await credit()], [["Seven", "", forge, 1], forge, ["Seven", "Same words", forge, 1], ["Seven", "Same words", forge, 1], forge]);
			assert.deepEqual(sent(from), [edited("Seven", `${head}${mark(filing)}`), edited("Seven", `${head}Same words\n\n${mark(filing)}`)], "a blank text is a text, as compose puts it; the same words again, nothing");
			step("a checked blank text replaces the text, between the line and its filing's marker; the same title and text again is a real no-op");

			// A blank text whose answer was lost (#1377): made again from the issue as posted, it is the very words recorded, as
			// compose puts a blank between the line and the marker, so it is looked for and staged once, never sent again; a
			// blank again after it is a real no-op, and the next text is as filed. A marker no filing of #7 proves, the same way.
			for (const [seed, end, filer] of [["edit-blank", mark(filing), forge], ["edit-blank-copied", copied, person]] as const) {
				setIssue(`${head}Old words\n\n${end}`);
				from = calls().length;
				const blankTask = await newTask(), again = { task: blankTask, seed, role: lead, filer: true, args: { text: "" } };
				out = await edits([{ ...again, after: { on: "edit" } }, again, again, { by: "person", filer: true, args: { text: "" } }, { by: "person", filer: true, args: { text: "Old words" } }]);
				assert.match(String(out[0]!.refused), /the answer was lost/);
				assert.deepEqual(shown(out.slice(1)), [["Seven", "", filer, 1], ["Seven", "", filer, 0], ["Seven", "", filer, 1], ["Seven", "Old words", filer, 1]]);
				assert.deepEqual(receipts(out), [null, [bList, bName, null], [bList, bName, null], null, null]);
				const blankBody = `${head}${end}`;
				assert.deepEqual(reads(from), [[issueView(), ownerFolder], edited("Seven", blankBody), [issueView(), ownerFolder], [look, ownerFolder], [issueView(), ownerFolder],
					[issueView(), ownerFolder], edited("Seven", `${head}Old words\n\n${end}`)], "sent once, looked for once, then blank again nothing, and a text as filed");
				assert.deepEqual([issueNow().body, await credit(), (await bEntry())?.intents[intentId(seed, "edit")]?.state], [`${head}Old words\n\n${end}`, filer, "done"]);
			}
			step("a checked blank text whose answer was lost, run again, remakes the very words it recorded: observed once, staged once, never sent again; blank again writes nothing, and credit stays as its filing proves (#1377)");

			from = calls().length;
			const cases = [`Filed by hand, quoting ${quoted} in passing.`, `${head}Copied.\n\n${copied}`, `${head}Copied from #8.\n\n${mark(eightFiling)}`];
			const unproved: unknown[] = [];
			for (const body of cases) {
				setIssue(body);
				unproved.push(...shown(await edits([{ by: "person", filer: true, args: { text: "New." } }])), await credit());
			}
			assert.deepEqual(unproved, [["Seven", "New.", person, 1], person, ["Seven", "New.", person, 1], person, ["Seven", "New.", person, 1], person]);
			assert.deepEqual(sent(from), [edited("Seven", "New."), edited("Seven", `${head}New.\n\n${copied}`), edited("Seven", `${head}New.\n\n${mark(eightFiling)}`)]);
			step("a checked edit of an issue no filing of #7 proves: a quote is never moved to the end, a copied marker or another issue's filing stays where it was, and none is anyone's");

			await seedLedger((entry) => { entry.intents[rivalFiling] = created(rivalFiling, rival); });
			const both = `${head}Both.\n\n${mark(filing)}\n${mark(rivalFiling)}`;
			setIssue(both);
			from = calls().length;
			out = await edits([{ by: "person", filer: true, args: { title: "Seven, disputed" } }, { by: "person", filer: true, args: { text: "Neither." } }]);
			assert.deepEqual(shown(out), [["Seven, disputed", "Both.\n\n" + mark(filing), person, 1], ["Seven, disputed", "Neither.", person, 1]]);
			assert.deepEqual(sent(from), [edited("Seven, disputed", both), edited("Seven, disputed", `${head}Neither.`)], "a title alone: both where they were; a text: neither put back");
			assert.deepEqual(await credit(), person);
			await seedLedger((entry) => { delete entry.intents[rivalFiling]; });
			step("two filings of #7 that disagree name no one: a checked title alone leaves both where they were, a text puts neither back");

			setIssue(quoting);
			from = calls().length;
			const replayed = await newTask(), again = { task: replayed, seed: "edit-filed", role: lead, filer: true, args: { text: "Replayed words" } };
			out = await edits([{ ...again, after: { on: "edit" } }, again, again]);
			assert.match(String(out[0]!.refused), /the answer was lost/);
			assert.deepEqual(shown(out.slice(1)), [["Seven", "Replayed words", forge, 1], ["Seven", "Replayed words", forge, 0]]);
			assert.deepEqual(receipts(out), [null, [bList, bName, null], [bList, bName, null]]);
			const replayedBody = `${head}Replayed words\n\n${mark(filing)}`;
			assert.deepEqual(reads(from), [[issueView(), ownerFolder], edited("Seven", replayedBody), [issueView(), ownerFolder], [look, ownerFolder]], "made again from the issue as posted, the very words recorded: looked for, never sent again");
			assert.deepEqual([issueNow().body, await credit(), (await bEntry())?.intents[intentId("edit-filed", "edit")]?.state], [replayedBody, forge, "done"]);
			step("a checked edit of a filed issue whose answer was lost, run again, remakes the very words it recorded, though the issue reads as asked: observed once, staged once, still its filer's");
			changeStandIn((whole) => { whole.repos[bName] = JSON.parse(bSaved); whole.repos[aName] = JSON.parse(aSaved); });
			await seedLedger((entry) => { for (const id of Object.keys(entry.intents)) if (!ledger.has(id)) delete entry.intents[id]; });
			await commit(async (tx) => {
				const doc = await tx.doc(Github) as unknown as GithubDoc;
				if (aLedger === undefined) delete doc.lists![aList];
				else doc.lists![aList] = aLedger;
			});
			step("a checked edit writes one edit a confirmed call, and nothing else");
		}

		{
			// A classify on a checked list (P4c4), in the writer's process: nothing in the engine passes the writing contract yet.
			type Ran = { id?: number; tier?: number | null; refused?: string; seen: string[]; staged: number; receipt: { list: string | null; listName: string | null; change: number | null; tier?: number | null } | null };
			const classifies = async (runs: object[]) => JSON.parse(String(await writeResult("issue.labels", { runs: runs.map((run) => ({ op: "classify", ...run })) }, "classify", "note"))) as Ran[];
			const newTask = () => commit((tx) => tx.createTask(task, null, { ownership: { kind: "conversation" }, conversationId }));
			const ran = (since: number) => calls().slice(since).map(({ args, cwd }) => [args, cwd] as const);
			const views = (since: number) => ran(since).filter(([args]) => args[1] === "view");
			const sent = (since: number) => ran(since).filter(([args]) => args[1] === "edit" || args[1] === "create");
			const refreshed = (since: number) => ran(since).filter(([args]) => args[0] !== "label" && args[1] === "list");
			const bSaved = JSON.stringify(repos()[bName]), aSaved = JSON.stringify(repos()[aName]);
			const ledger = new Set(Object.keys((await bEntry())!.intents)), aLedger = (await journal()).lists?.[aList];
			const aSite = await resolve(aList), aTarget = { list: aList, owner: aSite.target.owner }, aFolder = aSite.cwd;
			const issueView = (repository = bName) => [["issue", "view", "7", "--repo", repository, "--json", issueFields], repository === bName ? ownerFolder : aFolder] as const;
			const look = [["issue", "view", "7", "--repo", bName, "--json", "title,body,state,stateReason,labels"], ownerFolder] as const;
			const labelled = (add: string[], remove: string[], repository = bName) => [["issue", "edit", "7", "--repo", repository,
				...(add.length === 0 ? [] : ["--add-label", add.join(",")]), ...(remove.length === 0 ? [] : ["--remove-label", remove.join(",")])], repository === bName ? ownerFolder : aFolder] as const;
			const everyLabel = ["agent", "bug", "backlog", "in progress", "waiting", "blocked", "tier 1", "tier 2", "tier 3", "tier 4"].map((name) => ({ name, color: "ededed", description: "Theirs" }));
			const setLabels = (labels: string[], repository = bName) => changeStandIn((whole) => { whole.repos[repository].issues.find((one: { number: number }) => one.number === 7).labels = labels.map((name) => ({ name })); });
			const labelsOf = (repository = bName) => repos()[repository]!.issues.find((one: { number: number }) => one.number === 7).labels.map(({ name }: { name: string }) => name);
			const unknownB = `Unknown list: ${bList}`, lead = { lead: true }, readOnly = "This team's GitHub work list cannot be changed here yet.";
			const unconfirmed = /^pi² could not tell whether GitHub took this \(labelling #7\)/;
			const checks = (count: number) => Array(count).fill("check");
			const applied = (was: number | null, now: number | null, list = bList) => `applied:${list}:7:${was}>${now}`;
			const receipt = (tier: number | null, change: number | null = null) => ({ list: bList, listName: bName, change, notes: 0, tier });
			const restore = () => setTeam((row) => { row.list = bRepo; });
			changeStandIn((whole) => { for (const name of [aName, bName]) whole.repos[name].labels = everyLabel; });
			setLabels(["bug", "in progress", "tier 3"]);
			setLabels(["backlog"], aName);
			const first = calls().length;

			from = calls().length;
			let out = await classifies([{ by: "person", args: { tier: 2 } }, { by: "person", ...aTarget, args: { tier: 1 } }]);
			assert.deepEqual(out, [
				{ id: 7, tier: 2, seen: [...checks(5), applied(3, 2)], staged: 1, receipt: null },
				{ id: 7, tier: 1, seen: [...checks(5), applied(null, 1, aList)], staged: 1, receipt: null }]);
			assert.deepEqual([labelsOf(), labelsOf(aName)], [["bug", "in progress", "tier 2"], ["backlog", "tier 1"]], "the status and unrelated labels stay");
			assert.deepEqual([views(from), sent(from)], [[issueView(), issueView(), issueView(aName), issueView(aName)], [labelled(["tier 2"], ["tier 3"]), labelled(["tier 1"], [], aName)]]);
			const order = ran(from).map(([args]) => args[0] !== "label" && args[1] === "list" ? args[3] : args[1]);
			assert.deepEqual(order.filter((one, at) => one !== order[at - 1]), ["view", "list", "edit", bName, "view", "list", "edit", aName], "each list is read again only after its own change");
			step("a classify sets the tier of its own list's #7, of two, by its tier labels alone, then reads that list again");

			from = calls().length;
			const cleared = await newTask(), clear = { task: cleared, seed: "classify-clear", role: lead, args: { tier: null } };
			out = await classifies([{ ...clear, change: 41 }, { ...clear, args: { tier: 4 } }]);
			assert.deepEqual(out, [
				{ id: 7, tier: null, seen: [...checks(5), applied(2, null)], staged: 1, receipt: receipt(null, 41) },
				{ id: 7, tier: null, seen: ["check"], staged: 0, receipt: receipt(null, 41) }]);
			assert.deepEqual([labelsOf(), views(from), sent(from)], [["bug", "in progress"], [issueView(), issueView()], [labelled([], ["tier 2"])]]);
			assert.ok(refreshed(from).length > 0);
			step("the list's lead clears a tier, keeping the status; its call run again is given its own receipt, not a tier asked anew");

			// Two tier labels read as the hardest: asking for it is no no-op, since the other comes off.
			setLabels(["bug", "tier 2", "tier 3"]);
			from = calls().length;
			out = await classifies([{ by: "person", args: { tier: 2 } }]);
			assert.deepEqual(out, [{ id: 7, tier: 2, seen: [...checks(5), applied(2, 2)], staged: 1, receipt: null }]);
			assert.deepEqual([labelsOf(), sent(from)], [["bug", "tier 2"], [labelled([], ["tier 3"])]]);
			assert.equal(refreshed(from).length > 0 && refreshed(from).every(([args]) => args[3] === bName), true);
			from = calls().length;
			const quiet = await newTask();
			out = await classifies([{ by: "person", args: { tier: 2 } }, { by: "person", failApplied: true, args: { tier: 2 } }, { task: quiet, seed: "classify-quiet", role: lead, args: { tier: 2 } }]);
			assert.deepEqual(out, [
				{ id: 7, tier: 2, seen: [...checks(3), applied(2, 2)], staged: 1, receipt: null },
				{ refused: "not public: staging failed", seen: [...checks(3), applied(2, 2)], staged: 0, receipt: null },
				{ id: 7, tier: 2, seen: [...checks(3), applied(2, 2)], staged: 1, receipt: receipt(2) }]);
			assert.deepEqual(ran(from), Array(6).fill(issueView()), "a no-op reads the issue whole, and nothing again");
			assert.equal((await bEntry())?.intents[intentId("classify-quiet", "labels:tier")], undefined);
			step("a tier another tier label hides is changed, never taken as a no-op; a real no-op writes and reads nothing again, and its failed staging keeps its own words");

			from = calls().length;
			out = await classifies([{ args: { tier: 1 } }, { role: lead, args: { tier: 5 } }, { role: lead, args: {} }, { role: lead, number: 0, args: { tier: 1 } },
				{ unwritten: true, role: lead, args: { tier: 1 } }, { deny: 1, role: lead, args: { tier: 1 } }, { owner: top, role: lead, args: { tier: 1 } }]);
			assert.deepEqual(out.map(({ refused, seen, staged }) => [refused, seen.length, staged]), [
				["Only this list's lead can classify its work. Tell it in your report.", 1, 0], ["tier must be 1, 2, 3, 4, or null", 0, 0], ["tier must be 1, 2, 3, 4, or null", 0, 0],
				["Unknown work item: #0", 0, 0], [readOnly, 0, 0], ["not public: not this list's lead", 1, 0], [unknownB, 0, 0]]);
			assert.deepEqual(ran(from), [], "no command");
			step("an agent the owner's check does not make its lead, a tier out of shape, a bad number, no contract, a refused role or another owner is refused before any read");

			from = calls().length;
			const lost = await newTask(), unsure = { task: lost, seed: "classify-lost", role: lead, args: { tier: 1 } };
			out = await classifies([{ ...unsure, after: { on: "edit" } }, unsure, unsure]);
			assert.deepEqual([out[0]!.seen, out[0]!.staged, out[0]!.receipt], [checks(4), 0, null]);
			assert.match(String(out[0]!.refused), /the answer was lost/);
			assert.deepEqual(out.slice(1), [
				{ id: 7, tier: 1, seen: [...checks(3), applied(2, 1)], staged: 1, receipt: receipt(1) },
				{ id: 7, tier: 1, seen: ["check"], staged: 0, receipt: receipt(1) }], "staged once as the change it made, though the issue reads as asked");
			assert.deepEqual([views(from), sent(from)], [[issueView(), issueView(), issueView(), look], [labelled(["tier 1"], ["tier 2"])]]);
			assert.equal((await bEntry())?.intents[intentId("classify-lost", "labels:tier")]?.state, "done");
			step("a classify whose answer was lost is the claimed change when the call runs again: looked for, never sent again, staged once from its record");

			from = calls().length;
			const changed = await newTask(), other = { task: changed, seed: "classify-changed", role: lead };
			out = await classifies([{ ...other, failApplied: true, args: { tier: 4 } }, { ...other, args: { tier: 3 } }, { ...other, args: { tier: 4 } }]);
			assert.deepEqual(out.map(({ refused, seen, staged, receipt }) => [refused, seen, staged, receipt]), [
				["not public: staging failed", [...checks(5), applied(1, 4)], 0, null], [out[1]!.refused, checks(2), 0, null],
				[undefined, [...checks(3), applied(1, 4)], 1, receipt(4)]]);
			assert.match(String(out[1]!.refused), unconfirmed);
			assert.deepEqual([labelsOf(), sent(from)], [["bug", "tier 4"], [labelled(["tier 4"], ["tier 1"])]], "nothing sent again, for the tier claimed or another");
			const denied = await newTask(), doubt = { task: denied, seed: "classify-denied", role: lead, args: { tier: 3 } };
			out = await classifies([{ ...doubt, deny: 4 }, doubt]);
			assert.deepEqual(out.map(({ refused, seen, staged }) => [refused, seen, staged]), [[PERMISSION_CHANGED, checks(4), 0], [out[1]!.refused, checks(2), 0]]);
			assert.match(String(out[1]!.refused), unconfirmed);
			assert.deepEqual([labelsOf(), sent(from).length], [["bug", "tier 4"], 1]);
			assert.equal((await bEntry())?.intents[intentId("classify-denied", "labels:tier")]?.state, "unknown");
			step("a call run again after a rolled-back staging stages its recorded change; for another tier, or after a refused send, it stops unconfirmed and sends nothing");

			from = calls().length;
			const drifted = await newTask(), moved = { task: drifted, seed: "classify-drifted", role: lead, args: { tier: 3 } };
			try { out = await classifies([{ ...moved, after: { on: "edit", drift: true } }, moved]); }
			finally { await restore(); }
			assert.deepEqual(out, [{ refused: unknownB, seen: checks(4), staged: 0, receipt: null }, { refused: unknownB, seen: [], staged: 0, receipt: null }]);
			out = await classifies([moved]);
			assert.deepEqual(out, [{ id: 7, tier: 3, seen: [...checks(3), applied(4, 3)], staged: 1, receipt: receipt(3) }]);
			assert.deepEqual(sent(from), [labelled(["tier 3"], ["tier 4"])]);
			step("a list bound otherwise after its change wins over the result: nothing staged, until it is bound as it was, then staged from its record");

			// A person has no call to run again: once GitHub took the tier, a staging that fails says so, in words of its own.
			from = calls().length;
			try { out = await classifies([{ by: "person", failApplied: true, args: { tier: 1 } }, { by: "person", after: { on: "edit", drift: true }, args: { tier: 2 } }]); }
			finally { await restore(); }
			assert.deepEqual(out, [
				{ refused: "GitHub took the tier, but pi² could not record it. Check the issue before classifying it again.", seen: [...checks(5), applied(3, 1)], staged: 0, receipt: null },
				{ refused: `${unknownB} GitHub may have taken the tier already: check the issue before classifying it again.`, seen: checks(4), staged: 0, receipt: null }]);
			assert.deepEqual([labelsOf(), sent(from), refreshed(from)], [["bug", "tier 2"], [labelled(["tier 1"], ["tier 3"]), labelled(["tier 2"], ["tier 1"])], []]);
			step("a person's classify GitHub took whose staging fails says so in fixed words, with no staging, refresh or resend");

			assert.ok(calls().slice(first).every(({ args }) => args[0] !== "issue" || args[1] !== "edit" || args.every((arg) => !["--title", "--body", "--label"].includes(arg))), "an issue changed by its labels alone");
			assert.ok(calls().slice(first).filter(({ args }) => args[1] === "edit").every(({ args }) => args.slice(6).join(",").split(",").every((name) => /^tier [1-4]$/.test(name) || name.startsWith("--"))), "only tier labels added or taken off");
			changeStandIn((whole) => { whole.repos[bName] = JSON.parse(bSaved); whole.repos[aName] = JSON.parse(aSaved); });
			await seedLedger((entry) => { for (const id of Object.keys(entry.intents)) if (!ledger.has(id)) delete entry.intents[id]; });
			await commit(async (tx) => {
				const doc = await tx.doc(Github) as unknown as GithubDoc;
				if (aLedger === undefined) delete doc.lists![aList];
				else doc.lists![aList] = aLedger;
			});
			step("a checked classify changes only tier labels, once a confirmed call, and nothing else");
		}

		{
			// A wait or a block on a checked list (P4c5), in the writer's process: nothing in the engine passes the writing contract yet.
			type Ran = { id?: number; state?: string; holder?: string | null; notes?: [string, string][]; refused?: string; seen: string[]; staged: number; receipt: { list: string | null; listName: string | null; change: number | null; notes: number | null; state?: string | null } | null };
			const pauses = async (runs: object[]) => JSON.parse(String(await writeResult("issue.labels", { runs: runs.map((run) => ({ op: "wait", ...run })) }, "pause", "note"))) as Ran[];
			const newTask = () => commit((tx) => tx.createTask(task, null, { ownership: { kind: "conversation" }, conversationId }));
			const ran = (since: number) => calls().slice(since).map(({ args, cwd }) => [args, cwd] as const);
			const sent = (since: number) => ran(since).filter(([args]) => args[1] === "comment" || args[1] === "edit" || args[1] === "create");
			const looks = (since: number) => ran(since).filter(([args]) => args[1] === "view" && args.at(-1) !== issueFields).map(([args]) => args.at(-1));
			const bSaved = JSON.stringify(repos()[bName]), aSaved = JSON.stringify(repos()[aName]);
			const ledger = new Set(Object.keys((await bEntry())!.intents)), aLedger = (await journal()).lists?.[aList];
			const aSite = await resolve(aList), aTarget = { list: aList, owner: aSite.target.owner }, projectName = aSite.target.project.name;
			const issueOf = (whole: { repos: Record<string, Repo> }, repository: string) => whole.repos[repository]!.issues.find((one: { number: number }) => one.number === 7);
			const labelsOf = (repository = bName) => issueOf({ repos: repos() }, repository).labels.map(({ name }: { name: string }) => name);
			const commentsOf = () => (issueOf({ repos: repos() }, bName).comments ?? []).map(({ body }: { body: string }) => body);
			const line = `*From an agent that was deleted, an agent of the pi² project “${projectName}”.*\n\n`;
			const takeId = intentId("pause-take", "claim"), took = `${line}Taken by an agent that was deleted, in conversation 92.\n\n<!-- pi2:${takeId} -->`;
			// The take's comment as a real take leaves it: its body, and the address GitHub answered, recorded on the intent.
			const takeUrl = `https://github.com/${bName}/issues/7#issuecomment-7001`;
			const reason = (seed: string, text: string, said = "Waiting") => `${line}**${said}:** ${text}\n\n<!-- pi2:${intentId(seed, "pause")} -->`;
			const commented = (body: string) => [["issue", "comment", "7", "--repo", bName, "--body", body], ownerFolder] as const;
			const labelled = (add: string[], remove: string[]) => [["issue", "edit", "7", "--repo", bName, "--add-label", add.join(","), "--remove-label", remove.join(",")], ownerFolder] as const;
			const everyLabel = ["agent", "bug", "backlog", "in progress", "waiting", "blocked", "tier 1", "tier 2", "tier 3", "tier 4"].map((name) => ({ name, color: "ededed", description: "Theirs" }));
			const reset = (status = "in progress") => changeStandIn((whole) => {
				Object.assign(issueOf(whole, bName), { state: "OPEN", stateReason: null, labels: ["bug", "agent", status, "tier 3"].map((name) => ({ name })),
					comments: [{ body: took, createdAt: "2026-01-01T00:00:00Z", url: takeUrl }] });
			});
			const checks = (count: number) => Array(count).fill("check");
			const applied = (was: string, now: string, notes: number) => `applied:${bList}:7:${was}>${now}:${notes}:worker-b`;
			const receipt = (state: string, notes: number) => ({ list: bList, listName: bName, change: null, notes, state });
			const unknownB = `Unknown list: ${bList}`, lead = "not public: not this list's lead", readOnly = "This team's GitHub work list cannot be changed here yet.";
			const partial = "GitHub took the reason on #7, and its state may not have changed. Check the issue before trying again.";
			const unconfirmed = (what: string) => new RegExp(`^pi² could not tell whether GitHub took this \\(${what} #7\\)\\. Look at the repository before trying again\\.$`);
			const restore = () => setTeam((row) => { row.list = bRepo; });
			const worker = { kind: "agent" as const, agentId: "worker-b", conversationId: 92 };
			await seedLedger((entry) => { entry.intents[takeId] = { id: takeId, action: "issue.comment", args: { number: 7, body: took, role: "take", by: worker, holder: { agentId: "worker-b", conversationId: 92 } }, at: 1, state: "done", result: { url: takeUrl }, origin: bOrigin, settled: 1e9 }; });
			changeStandIn((whole) => {
				for (const name of [aName, bName]) whole.repos[name].labels = everyLabel;
				Object.assign(issueOf(whole, aName), { state: "OPEN", stateReason: null, labels: [{ name: "in progress" }], comments: [] });
			});
			reset();
			const first = calls().length;

			from = calls().length;
			const [one, two, three] = [await newTask(), await newTask(), await newTask()];
			let out = await pauses([{ task: one, seed: "pause-b", args: { text: "On the owner" } }, { task: two, seed: "pause-a", ...aTarget, args: { text: "On A" } },
				{ task: three, seed: "pause-block", op: "block", args: {} }]);
			assert.deepEqual(out, [
				{ id: 7, state: "waiting", holder: "worker-b", notes: [["agent", "On the owner"]], seen: [...checks(7), applied("in_progress", "waiting", 1)], staged: 1, receipt: receipt("waiting", 1) },
				{ refused: out[1]!.refused, seen: checks(2), staged: 0, receipt: null },
				{ id: 7, state: "blocked", holder: "worker-b", notes: [["agent", "On the owner"]], seen: [...checks(5), applied("waiting", "blocked", 1)], staged: 1, receipt: receipt("blocked", 1) }]);
			assert.match(String(out[1]!.refused), /^#7 is in progress, but it was taken outside the work tool/, "A's #7 is read from A, with no holder there");
			assert.deepEqual([labelsOf(), labelsOf(aName), commentsOf()], [["bug", "agent", "tier 3", "blocked"], ["in progress"], [took, reason("pause-b", "On the owner")]]);
			assert.deepEqual(sent(from), [commented(reason("pause-b", "On the owner")), labelled(["waiting"], ["in progress"]), labelled(["blocked"], ["waiting"])]);
			assert.ok(ran(from).every(([args, cwd]) => !args.includes(aName) || (args[1] === "view" && cwd === aSite.cwd)), "A is only read");
			step("the holder waits on its own list's #7 with a reason, then blocks with none, by status labels alone; #7 of the other list is read there and refused");

			from = calls().length;
			reset();
			out = await pauses([{ by: "other", args: {} }, { by: "person", args: {} }, { deny: 1, args: {} }, { unwritten: true, args: {} }, { args: { text: 5 } }, { owner: top, args: {} }, { op: "block", role: { lead: true }, by: "other", args: {} }]);
			assert.deepEqual(out.map(({ refused, seen, staged }) => [refused, seen.length, staged]), [
				["Only the holder can wait #7. Tell the orchestrator in your report.", 2, 0], ["The person cannot use wait. Ask the agent holding the work, or use release or close.", 0, 0],
				[lead, 1, 0], [readOnly, 0, 0], ["text must be text", 0, 0], [unknownB, 0, 0], ["Only the holder can block #7. Tell the orchestrator in your report.", 2, 0]]);
			assert.deepEqual(ran(from).map(([args]) => args.at(-1)), [issueFields, issueFields], "only the two holder checks read the issue");
			step("another agent, the list's lead too, the person, a refused role, no contract, a reason out of shape and another owner are refused, writing nothing");

			from = calls().length;
			const between = await newTask(), cut = { task: between, seed: "pause-between", op: "block", args: { text: "Cut" } };
			out = await pauses([{ ...cut, deny: 5 }, cut, cut]);
			assert.deepEqual(out, [
				{ refused: partial, seen: checks(5), staged: 0, receipt: null },
				{ id: 7, state: "blocked", holder: "worker-b", notes: [["agent", "Cut"]], seen: [...checks(5), applied("in_progress", "blocked", 1)], staged: 1, receipt: receipt("blocked", 1) },
				{ id: 7, state: "blocked", holder: "worker-b", notes: [["agent", "Cut"]], seen: checks(1), staged: 0, receipt: receipt("blocked", 1) }]);
			assert.deepEqual([sent(from), looks(from)], [[commented(reason("pause-between", "Cut", "Blocked")), labelled(["blocked"], ["in progress"])], []], "the reason GitHub answered is not looked for again");
			step("a block refused between its reason and its state says GitHub took the reason; run again, it finds the reason, changes the state under its role again, and stages once");

			from = calls().length;
			reset();
			const lost = await newTask(), unsure = { task: lost, seed: "pause-lost", args: { text: "Lost" } };
			out = await pauses([{ ...unsure, after: { on: "edit" } }, { ...unsure, args: { text: "Other" } }, { ...unsure, args: {} }, { ...unsure, op: "block" }, unsure, unsure]);
			assert.deepEqual([out[0]!.seen, out[0]!.staged, out[0]!.receipt], [checks(6), 0, null]);
			assert.equal(out[0]!.refused, partial, "gh's words stay out of a partial answer");
			assert.deepEqual(out.slice(1, 4).map(({ seen, staged }) => [seen, staged]), [[checks(2), 0], [checks(1), 0], [checks(1), 0]], "a step asked otherwise stops before any write");
			for (const [at, what] of [[1, "commenting on"], [2, "commenting on"], [3, "labelling"]] as const) assert.match(String(out[at]!.refused), unconfirmed(what));
			assert.deepEqual(out.slice(4), [
				{ id: 7, state: "waiting", holder: "worker-b", notes: [["agent", "Lost"]], seen: [...checks(3), applied("in_progress", "waiting", 1)], staged: 1, receipt: receipt("waiting", 1) },
				{ id: 7, state: "waiting", holder: "worker-b", notes: [["agent", "Lost"]], seen: checks(1), staged: 0, receipt: receipt("waiting", 1) }], "checked against the state its own change took off, not the waiting it reads as now");
			assert.deepEqual([sent(from), looks(from), commentsOf()], [[commented(reason("pause-lost", "Lost")), labelled(["waiting"], ["in progress"])],
				["title,body,state,stateReason,labels"], [took, reason("pause-lost", "Lost")]]);
			step("a wait whose state's answer was lost says GitHub took its reason; run again with other words, none or another action it stops unconfirmed, as asked it observes both and stages once");

			from = calls().length;
			reset();
			const bare = await newTask(), quiet = { task: bare, seed: "pause-bare", args: {} };
			out = await pauses([{ ...quiet, after: { on: "edit" } }, { ...quiet, args: { text: "Late reason" } }, quiet]);
			assert.match(String(out[0]!.refused), /the answer was lost$/);
			assert.match(String(out[1]!.refused), unconfirmed("labelling"));
			assert.deepEqual(out.map(({ seen, staged }) => [seen, staged]), [[checks(4), 0], [checks(1), 0], [[...checks(3), applied("in_progress", "waiting", 0)], 1]]);
			assert.deepEqual([sent(from), commentsOf()], [[labelled(["waiting"], ["in progress"])], [took]], "no reason posted after the state");
			step("a reason first given once the state's change is claimed stops unconfirmed before any read or post; without it the call stages its change once");

			from = calls().length;
			reset();
			const unstaged = await newTask(), staging = { task: unstaged, seed: "pause-staging", args: { text: "Staged later" } };
			out = await pauses([{ ...staging, failApplied: true }, staging]);
			assert.deepEqual(out, [
				{ refused: "GitHub took the reason and the change of state on #7, but pi² could not record it. Check the issue before trying again.", seen: [...checks(7), applied("in_progress", "waiting", 1)], staged: 0, receipt: null },
				{ id: 7, state: "waiting", holder: "worker-b", notes: [["agent", "Staged later"]], seen: [...checks(3), applied("in_progress", "waiting", 1)], staged: 1, receipt: receipt("waiting", 1) }]);
			assert.deepEqual([sent(from), looks(from)], [[commented(reason("pause-staging", "Staged later")), labelled(["waiting"], ["in progress"])], []], "nothing sent again");
			step("a staging that fails after GitHub took both steps answers in fixed words alone, none of the owner's; run again, the call stages from its record and sends nothing");

			from = calls().length;
			reset();
			const drifted = await newTask(), moved = { task: drifted, seed: "pause-drift", args: { text: "Moved" } };
			try { out = await pauses([{ ...moved, after: { on: "edit", drift: true } }, moved]); }
			finally { await restore(); }
			assert.deepEqual(out.map(({ refused, seen, staged }) => [refused, seen, staged]), [
				[`${unknownB} GitHub took the reason and the change of state on #7, but pi² could not record it. Check the issue before trying again.`, checks(7), 0], [unknownB, [], 0]]);
			out = await pauses([moved]);
			assert.deepEqual(out, [{ id: 7, state: "waiting", holder: "worker-b", notes: [["agent", "Moved"]], seen: [...checks(3), applied("in_progress", "waiting", 1)], staged: 1, receipt: receipt("waiting", 1) }]);
			assert.deepEqual([sent(from), looks(from)], [[commented(reason("pause-drift", "Moved")), labelled(["waiting"], ["in progress"])], []], "both answered, so staged from the record with no look");
			const denied = await newTask(), doubt = { task: denied, seed: "pause-denied", op: "block", args: {} };
			out = await pauses([{ ...doubt, deny: 4 }, doubt]);
			assert.deepEqual(out.map(({ refused, seen, staged }) => [refused, seen, staged]), [[PERMISSION_CHANGED, checks(4), 0], [out[1]!.refused, checks(2), 0]]);
			assert.match(String(out[1]!.refused), unconfirmed("labelling"));
			assert.deepEqual([labelsOf(), sent(from).length], [["bug", "agent", "tier 3", "waiting"], 2]);
			step("a list bound otherwise after the state's change and before the receipt is told what GitHub took; bound as it was, the call stages from its record; a refused send stays in doubt");

			from = calls().length;
			reset();
			const otherMirror = { take: takeId, as: "other" }, staleMirror = { take: takeId, as: "stale" };
			const [mirrored, behind, holding] = [await newTask(), await newTask(), await newTask()];
			out = await pauses([{ task: mirrored, seed: "pause-mirror-other", by: "other", mirror: otherMirror, args: {} },
				{ task: behind, seed: "pause-mirror-stale", mirror: staleMirror, args: { text: "Committed" } }, { task: holding, seed: "pause-mirror-holder", op: "block", mirror: otherMirror, args: {} }]);
			assert.deepEqual(out, [
				{ refused: "Only the holder can wait #7. Tell the orchestrator in your report.", seen: checks(2), staged: 0, receipt: null },
				{ id: 7, state: "waiting", holder: "worker-b", notes: [["agent", "Committed"]], seen: [...checks(7), applied("in_progress", "waiting", 1)], staged: 1, receipt: receipt("waiting", 1) },
				{ id: 7, state: "blocked", holder: "worker-b", notes: [["agent", "Committed"]], seen: [...checks(5), applied("waiting", "blocked", 1)], staged: 1, receipt: receipt("blocked", 1) }]);
			assert.deepEqual([sent(from), commentsOf()], [[commented(reason("pause-mirror-stale", "Committed")), labelled(["waiting"], ["in progress"]), labelled(["blocked"], ["waiting"])], [took, reason("pause-mirror-stale", "Committed")]]);
			step("who holds is the deciding commit's ledger's word: a mirror naming another holder confers nothing on it and takes nothing from the holder, and a mirror without the take refuses no one");

			assert.ok(calls().slice(first).filter(({ args }) => args[1] === "edit").every(({ args }) => args.slice(5).every((arg) => ["--add-label", "--remove-label", "waiting", "blocked", "in progress"].includes(arg))), "only status labels added or taken off");
			changeStandIn((whole) => { whole.repos[bName] = JSON.parse(bSaved); whole.repos[aName] = JSON.parse(aSaved); });
			await seedLedger((entry) => { for (const id of Object.keys(entry.intents)) if (!ledger.has(id)) delete entry.intents[id]; });
			await commit(async (tx) => {
				const doc = await tx.doc(Github) as unknown as GithubDoc;
				if (aLedger === undefined) delete doc.lists![aList];
				else doc.lists![aList] = aLedger;
			});
			step("a checked wait or block posts its reason and changes its status labels each once a confirmed call, and nothing else");
		}

		{
			// A resume on a checked list (P4c6), in the writer's process: nothing in the engine passes the writing contract yet.
			type Ran = { id?: number; state?: string; holder?: string | null; notes?: [string, string][]; refused?: string; seen: string[]; staged: number; receipt: { list: string | null; listName: string | null; change: number | null; notes: number | null; state?: string | null } | null };
			const resumes = async (runs: object[]) => JSON.parse(String(await writeResult("issue.labels", { runs: runs.map((run) => ({ op: "resume", args: {}, ...run })) }, "resume", "note"))) as Ran[];
			const newTask = () => commit((tx) => tx.createTask(task, null, { ownership: { kind: "conversation" }, conversationId }));
			const ran = (since: number) => calls().slice(since).map(({ args, cwd }) => [args, cwd] as const);
			const sent = (since: number) => ran(since).filter(([args]) => args[1] === "comment" || args[1] === "edit" || args[1] === "create");
			const looks = (since: number) => ran(since).filter(([args]) => args[1] === "view" && args.at(-1) !== issueFields).map(([args]) => args.at(-1));
			const bSaved = JSON.stringify(repos()[bName]), aSaved = JSON.stringify(repos()[aName]);
			const ledger = new Set(Object.keys((await bEntry())!.intents)), aLedger = (await journal()).lists?.[aList];
			const aSite = await resolve(aList), aTarget = { list: aList, owner: aSite.target.owner }, projectName = aSite.target.project.name;
			const issueOf = (whole: { repos: Record<string, Repo> }, repository: string) => whole.repos[repository]!.issues.find((one: { number: number }) => one.number === 7);
			const labelsOf = (repository = bName) => issueOf({ repos: repos() }, repository).labels.map(({ name }: { name: string }) => name);
			const commentsOf = () => (issueOf({ repos: repos() }, bName).comments ?? []).map(({ body }: { body: string }) => body);
			const line = `*From an agent that was deleted, an agent of the pi² project “${projectName}”.*\n\n`;
			const takeId = intentId("resume-take", "claim"), took = `${line}Taken by an agent that was deleted, in conversation 92.\n\n<!-- pi2:${takeId} -->`;
			// The take's comment as a real take leaves it: its body, and the address GitHub answered, recorded on the intent.
			const takeUrl = `https://github.com/${bName}/issues/7#issuecomment-7002`;
			const resumed = (seed: string, conversation = 92) => `${line}Resumed by an agent that was deleted, in conversation ${conversation}.\n\n<!-- pi2:${intentId(seed, "resume")} -->`;
			const commented = (body: string) => [["issue", "comment", "7", "--repo", bName, "--body", body], ownerFolder] as const;
			const labelled = (add: string[], remove: string[]) => [["issue", "edit", "7", "--repo", bName, "--add-label", add.join(","), "--remove-label", remove.join(",")], ownerFolder] as const;
			const everyLabel = ["agent", "bug", "backlog", "in progress", "waiting", "blocked", "tier 1", "tier 2", "tier 3", "tier 4"].map((name) => ({ name, color: "ededed", description: "Theirs" }));
			const reset = (status = "waiting") => changeStandIn((whole) => {
				Object.assign(issueOf(whole, bName), { state: "OPEN", stateReason: null, labels: ["bug", "agent", status, "tier 3"].map((name) => ({ name })),
					comments: [{ body: took, createdAt: "2026-01-01T00:00:00Z", url: takeUrl }] });
			});
			const checks = (count: number) => Array(count).fill("check");
			const applied = (was: string, now = "in_progress") => `applied:${bList}:7:${was}>${now}:0:worker-b`;
			const receipt = (state = "in_progress") => ({ list: bList, listName: bName, change: null, notes: 0, state });
			const resumedB = (seen: string[], staged = 1) => ({ id: 7, state: "in_progress", holder: "worker-b", notes: [], seen, staged, receipt: receipt() });
			const unknownB = `Unknown list: ${bList}`, lead = "not public: not this list's lead", readOnly = "This team's GitHub work list cannot be changed here yet.";
			const partial = "GitHub took the resume comment on #7, and its state may not have changed. Check the issue before trying again.";
			const unrecorded = "GitHub took the resume comment and the change of state on #7, but pi² could not record it. Check the issue before trying again.";
			const unconfirmed = (what: string) => new RegExp(`^pi² could not tell whether GitHub took this \\(${what} #7\\)\\. Look at the repository before trying again\\.$`);
			const restore = () => setTeam((row) => { row.list = bRepo; });
			const worker = { kind: "agent" as const, agentId: "worker-b", conversationId: 92 };
			await seedLedger((entry) => { entry.intents[takeId] = { id: takeId, action: "issue.comment", args: { number: 7, body: took, role: "take", by: worker, holder: { agentId: "worker-b", conversationId: 92 } }, at: 1, state: "done", result: { url: takeUrl }, origin: bOrigin, settled: 1e9 }; });
			changeStandIn((whole) => {
				for (const name of [aName, bName]) whole.repos[name].labels = everyLabel;
				Object.assign(issueOf(whole, aName), { state: "OPEN", stateReason: null, labels: [{ name: "in progress" }], comments: [] });
			});
			reset();
			const first = calls().length;

			from = calls().length;
			const [one, two, three, four, five, six] = [await newTask(), await newTask(), await newTask(), await newTask(), await newTask(), await newTask()];
			let out = await resumes([{ task: one, seed: "resume-b" }, { task: two, seed: "resume-a", ...aTarget }, { task: one, seed: "resume-b", ...aTarget },
				{ task: three, seed: "resume-block", op: "block" }, { task: four, seed: "resume-lead", by: "other", role: { lead: true } },
				{ task: five, seed: "resume-wait", op: "wait" }, { by: "person" }, { task: six, seed: "resume-again" }]);
			assert.deepEqual(out, [
				resumedB([...checks(7), applied("waiting")]),
				{ refused: out[1]!.refused, seen: checks(2), staged: 0, receipt: null },
				{ refused: PERMISSION_CHANGED, seen: checks(1), staged: 0, receipt: receipt() },
				{ id: 7, state: "blocked", holder: "worker-b", notes: [], seen: [...checks(5), applied("in_progress", "blocked")], staged: 1, receipt: receipt("blocked") },
				resumedB([...checks(7), applied("blocked")]),
				{ id: 7, state: "waiting", holder: "worker-b", notes: [], seen: [...checks(5), applied("in_progress", "waiting")], staged: 1, receipt: receipt("waiting") },
				{ ...resumedB([...checks(7), applied("waiting")]), receipt: null },
				{ refused: "#7 is in_progress. Check the work list and choose an action for that state.", seen: checks(2), staged: 0, receipt: null }]);
			assert.match(String(out[1]!.refused), /^#7 is in progress, but it was taken outside the work tool/, "A's #7 is read from A, with no holder there");
			const [personSaid] = commentsOf().slice(3);
			assert.match(String(personSaid), /^Resumed by the person\.\n\n<!-- pi2:[0-9a-f]{16} -->$/);
			assert.deepEqual([labelsOf(), labelsOf(aName), commentsOf()], [["bug", "agent", "tier 3", "in progress"], ["in progress"], [took, resumed("resume-b"), resumed("resume-lead", 93), personSaid]]);
			assert.deepEqual(sent(from), [commented(resumed("resume-b")), labelled(["in progress"], ["waiting"]), labelled(["blocked"], ["in progress"]), commented(resumed("resume-lead", 93)),
				labelled(["in progress"], ["blocked"]), labelled(["waiting"], ["in progress"]), commented(personSaid!), labelled(["in progress"], ["waiting"])]);
			assert.ok(ran(from).every(([args, cwd]) => !args.includes(aName) || (args[1] === "view" && cwd === aSite.cwd)), "A is only read");
			step("the holder, the list's lead and the person resume B's #7 with one line each, by status labels alone, and the holder stays; #7 of A is refused, and B's receipt is no answer on A");

			from = calls().length;
			reset();
			out = await resumes([{ by: "other" }, { deny: 1 }, { unwritten: true }, { args: { text: 5 } }, { owner: top }, { role: { lead: "yes" } }, { number: 0 }]);
			assert.deepEqual(out.map(({ refused, seen, staged }) => [refused, seen.length, staged]), [
				["Only the holder can resume #7. Tell the orchestrator in your report.", 2, 0], [lead, 1, 0], [readOnly, 0, 0], ["text must be text", 0, 0], [unknownB, 0, 0], [unknownB, 1, 0], [out[6]!.refused, 0, 0]]);
			assert.match(String(out[6]!.refused), /#0/);
			assert.deepEqual(ran(from).map(([args]) => args.at(-1)), [issueFields], "only the holder check reads the issue");
			step("another agent not the lead, a refused or malformed role, no contract, words out of shape, another owner and no item are refused, writing nothing");

			from = calls().length;
			const between = await newTask(), cut = { task: between, seed: "resume-between" };
			out = await resumes([{ ...cut, deny: 5 }, cut, cut]);
			assert.deepEqual(out, [{ refused: partial, seen: checks(5), staged: 0, receipt: null }, resumedB([...checks(5), applied("waiting")]), { ...resumedB(checks(1)), staged: 0 }]);
			assert.deepEqual([sent(from), looks(from), commentsOf()], [[commented(resumed("resume-between")), labelled(["in progress"], ["waiting"])], [], [took, resumed("resume-between")]]);
			step("a resume refused between its line and its state says GitHub took the line; run again, it reads the issue without its own line, changes the state under its role again, and stages once");

			from = calls().length;
			reset();
			const lost = await newTask(), unsure = { task: lost, seed: "resume-lost", by: "other", role: { lead: true } };
			out = await resumes([{ ...unsure, after: { on: "edit" } }, { ...unsure, ...aTarget }, { ...unsure, role: { lead: false } }, { ...unsure, op: "wait", args: { text: "Late" } }, unsure, unsure]);
			assert.deepEqual(out.map(({ refused, seen, staged }) => [refused, seen, staged]), [
				[partial, checks(6), 0], [`Unknown list: ${aList}`, checks(1), 0],
				["GitHub may have taken the resume comment and the change of state on #7 already. Check the issue before trying again.", checks(2), 0], [out[3]!.refused, checks(1), 0],
				[undefined, [...checks(3), applied("waiting")], 1], [undefined, checks(1), 0]]);
			assert.match(String(out[3]!.refused), unconfirmed("commenting on"));
			assert.deepEqual(out.slice(4).map(({ state, holder, receipt }) => [state, holder, receipt]), [["in_progress", "worker-b", receipt()], ["in_progress", "worker-b", receipt()]], "checked against the state its own change took off, and the holder stays");
			assert.deepEqual([sent(from), looks(from), commentsOf()], [[commented(resumed("resume-lost", 93)), labelled(["in progress"], ["waiting"])],
				["title,body,state,stateReason,labels"], [took, resumed("resume-lost", 93)]]);
			step("a lead's resume whose state's answer was lost says GitHub took its line; on another list, with its role gone or as a wait it stops before any write, and as asked it observes both and stages once");

			from = calls().length;
			reset();
			const unstaged = await newTask(), staging = { task: unstaged, seed: "resume-staging" };
			out = await resumes([{ ...staging, failApplied: true }, staging]);
			assert.deepEqual(out, [{ refused: unrecorded, seen: [...checks(7), applied("waiting")], staged: 0, receipt: null }, resumedB([...checks(3), applied("waiting")])]);
			assert.deepEqual([sent(from), looks(from)], [[commented(resumed("resume-staging")), labelled(["in progress"], ["waiting"])], []], "nothing sent again");
			step("a staging that fails after GitHub took both steps answers in fixed words alone; run again, the call stages from its record and sends nothing");

			from = calls().length;
			reset();
			const drifted = await newTask(), moved = { task: drifted, seed: "resume-drift" };
			try { out = await resumes([{ ...moved, after: { on: "edit", drift: true } }, moved]); }
			finally { await restore(); }
			assert.deepEqual(out.map(({ refused, seen, staged }) => [refused, seen, staged]), [[`${unknownB} ${unrecorded}`, checks(7), 0], [unknownB, [], 0]]);
			out = await resumes([moved]);
			assert.deepEqual(out, [resumedB([...checks(3), applied("waiting")])]);
			assert.deepEqual([sent(from), looks(from)], [[commented(resumed("resume-drift")), labelled(["in progress"], ["waiting"])], []], "both answered, so staged from the record with no look");
			step("a list bound otherwise after the state's change and before the receipt is told what GitHub took; bound as it was, the call stages from its record");

			from = calls().length;
			reset("in progress");
			const waited = await newTask(), was = { task: waited, seed: "resume-was-wait" };
			out = await resumes([{ ...was, op: "wait", args: { text: "Held" }, after: { on: "edit" } }, was]);
			assert.deepEqual(out.map(({ refused, seen, staged }) => [refused, seen.length, staged]), [["GitHub took the reason on #7, and its state may not have changed. Check the issue before trying again.", 6, 0], [out[1]!.refused, 1, 0]]);
			assert.match(String(out[1]!.refused), unconfirmed("commenting on"));
			assert.deepEqual([sent(from).length, labelsOf()], [2, ["bug", "agent", "tier 3", "waiting"]], "the wait's steps are not the resume's");
			step("a call that claimed a wait's steps, run again as a resume, stops unconfirmed before any read or write");

			from = calls().length;
			reset();
			const otherMirror = { take: takeId, as: "other" }, staleMirror = { take: takeId, as: "stale" };
			const [mirrored, behind, holding] = [await newTask(), await newTask(), await newTask()];
			out = await resumes([{ task: mirrored, seed: "resume-mirror-other", by: "other", mirror: otherMirror }, { task: behind, seed: "resume-mirror-stale", mirror: staleMirror }]);
			assert.deepEqual(out, [{ refused: "Only the holder can resume #7. Tell the orchestrator in your report.", seen: checks(2), staged: 0, receipt: null }, resumedB([...checks(7), applied("waiting")])]);
			reset("blocked");
			out = await resumes([{ task: holding, seed: "resume-mirror-holder", mirror: otherMirror }]);
			assert.deepEqual(out, [resumedB([...checks(7), applied("blocked")])]);
			assert.deepEqual(sent(from), [commented(resumed("resume-mirror-stale")), labelled(["in progress"], ["waiting"]), commented(resumed("resume-mirror-holder")), labelled(["in progress"], ["blocked"])]);
			step("a resume's holder is the deciding commit's ledger's word: a mirror naming another holder confers nothing on it, and neither it nor one without the take refuses the holder");

			assert.ok(calls().slice(first).filter(({ args }) => args[1] === "edit").every(({ args }) => args.slice(5).every((arg) => ["--add-label", "--remove-label", "waiting", "blocked", "in progress"].includes(arg))), "only status labels added or taken off");
			changeStandIn((whole) => { whole.repos[bName] = JSON.parse(bSaved); whole.repos[aName] = JSON.parse(aSaved); });
			await seedLedger((entry) => { for (const id of Object.keys(entry.intents)) if (!ledger.has(id)) delete entry.intents[id]; });
			await commit(async (tx) => {
				const doc = await tx.doc(Github) as unknown as GithubDoc;
				if (aLedger === undefined) delete doc.lists![aList];
				else doc.lists![aList] = aLedger;
			});
			step("a checked resume posts its line and changes its status labels each once a confirmed call, and nothing else");
		}

		{
			// A reopen on a checked list (P4d2), in the writer's process: nothing in the engine passes the writing contract yet.
			type Ran = { id?: number; state?: string; holder?: string | null; notes?: [string, string][]; refused?: string; seen: string[]; staged: number; receipt: { list: string | null; listName: string | null; change: number | null; notes: number | null; state?: string | null } | null };
			// By default the list's lead, an agent that holds nothing: the owner's check gives it the lead's role.
			const reopens = async (runs: object[]) => JSON.parse(String(await writeResult("issue.labels", { runs: runs.map((run) => ({ op: "reopen", args: {}, by: "other", role: { lead: true }, ...run })) }, "reopen", "note"))) as Ran[];
			const newTask = () => commit((tx) => tx.createTask(task, null, { ownership: { kind: "conversation" }, conversationId }));
			const ran = (since: number) => calls().slice(since).map(({ args, cwd }) => [args, cwd] as const);
			const sent = (since: number) => ran(since).filter(([args]) => ["comment", "edit", "create", "close", "reopen"].includes(args[1]!));
			const looks = (since: number) => ran(since).filter(([args]) => args[1] === "view" && args.at(-1) !== issueFields).map(([args]) => args.at(-1));
			const bSaved = JSON.stringify(repos()[bName]), aSaved = JSON.stringify(repos()[aName]);
			const ledger = new Set(Object.keys((await bEntry())!.intents)), aLedger = (await journal()).lists?.[aList];
			const aSite = await resolve(aList), aTarget = { list: aList, owner: aSite.target.owner };
			const issueOf = (whole: { repos: Record<string, Repo> }, repository: string) => whole.repos[repository]!.issues.find((one: { number: number }) => one.number === 7);
			const labelsOf = (repository = bName) => issueOf({ repos: repos() }, repository).labels.map(({ name }: { name: string }) => name);
			const stateOf = (repository = bName) => [issueOf({ repos: repos() }, repository).state, issueOf({ repos: repos() }, repository).stateReason];
			const everyLabel = ["agent", "bug", "backlog", "in progress", "waiting", "blocked", "tier 1", "tier 2", "tier 3", "tier 4"].map((name) => ({ name, color: "ededed", description: "Theirs" }));
			// #7 closed: as completed (done) or not planned (dropped), with the labels given, or open with `backlog`.
			const reset = (reason: string | null = "COMPLETED", labels = ["bug", "agent", "tier 3"], repository = bName) => changeStandIn((whole) => {
				Object.assign(issueOf(whole, repository), { state: reason === null ? "OPEN" : "CLOSED", stateReason: reason, closedAt: reason === null ? null : "2026-01-02T00:00:00Z",
					labels: labels.map((name) => ({ name })), comments: [] });
			});
			const reopened = (repository = bName, cwd = ownerFolder) => [["issue", "reopen", "7", "--repo", repository], cwd] as const;
			const labelled = (add: string[], remove: string[] = [], repository = bName, cwd = ownerFolder) =>
				[["issue", "edit", "7", "--repo", repository, ...(add.length === 0 ? [] : ["--add-label", add.join(",")]), ...(remove.length === 0 ? [] : ["--remove-label", remove.join(",")])], cwd] as const;
			const restore = () => setTeam((row) => { row.list = bRepo; });
			changeStandIn((whole) => { for (const name of [aName, bName]) whole.repos[name].labels = everyLabel; });
			const checks = (count: number) => Array(count).fill("check");
			const applied = (was: string, list = bList) => `applied:${list}:7:${was}>open:0:undefined`;
			const receipt = (list = bList, listName = bName) => ({ list, listName, change: null, notes: 0, state: "open" });
			const reopenedB = (seen: string[], staged = 1) => ({ id: 7, state: "open", holder: null, notes: [], seen, staged, receipt: receipt() });
			const unconfirmed = (what: string) => `pi² could not tell whether GitHub took this (${what} #7). Look at the repository before trying again.`;
			const leadOnly = "Only this list's lead can reopen its work. Tell it in your report.", isOpen = "#7 is open. Take or assign it first.";
			const first = calls().length;

			let from = calls().length;
			reset();
			const [one, two] = [await newTask(), await newTask()];
			let out = await reopens([{ task: one, seed: "reopen-lead" }, { task: one, seed: "reopen-lead" }]);
			assert.deepEqual(out, [reopenedB([...checks(7), applied("done")]), { ...reopenedB(checks(2)), staged: 0 }]);
			assert.deepEqual([sent(from), labelsOf(), stateOf()], [[labelled(["backlog"]), reopened()], ["bug", "agent", "tier 3", "backlog"], ["OPEN", "REOPENED"]]);
			const afterReceipt = started(), replay = { task: one, seed: "reopen-lead" };
			out = await reopens([{ ...replay, role: { lead: false } }, { ...replay, deny: 1 }]);
			assert.deepEqual(out.map(({ refused, staged }) => [refused, staged]), [["GitHub may have taken the labels on #7 and reopened it already. Check the issue before trying again.", 0],
				["not public: not this list's lead", 0]]);
			await setTeam((row) => { row.folder = childFolder; });
			try {
				const moved = await resolve(bList);
				assert.deepEqual([moved.target.list, moved.target.owner, moved.cwd], [bList, liveB.target.owner, childFolder]);
				assert.deepEqual((await reopens([replay])).map(({ refused, staged }) => [refused, staged]), [[`Unknown list: ${bList}`, 0]]);
			} finally { await setTeam((row) => { row.folder = ownerFolder; }); }
			assert.deepEqual(await reopens([replay]), [{ ...reopenedB(checks(2)), staged: 0 }]);
			assert.equal(started(), afterReceipt, "no GitHub commands replaying a reopen's receipt, refused or accepted");
			from = calls().length;
			reset("NOT_PLANNED", ["bug", "in progress"]);
			out = await reopens([{ by: "person" }]);
			assert.deepEqual(out, [{ ...reopenedB([...checks(7), applied("dropped")]), receipt: null }]);
			assert.deepEqual([sent(from), labelsOf(), stateOf()], [[labelled(["backlog"], ["in progress"]), reopened()], ["bug", "backlog"], ["OPEN", "REOPENED"]]);
			step("the list's lead reopens a done #7 and the person a dropped one: the status labels alone to backlog, then the state, each once, no comment, staged once with the call's receipt");

			// P4d15 probe: the call run again whole while its first invocation, every step confirmed, waits before its staging commit.
			type Overlap = { paused: boolean; stagedPaused: number; second: { state?: string; refused?: string } | null; stagedBetween: number; between: number | null;
				first: { state?: string; refused?: string }; staged: number; after: number | null; receiptKept: boolean; firstIsWinner: boolean };
			from = calls().length;
			reset();
			const [overlapped] = await reopens([{ task: await newTask(), seed: "reopen-overlap", change: 41, overlap: { change: 42 } }]) as unknown as Overlap[];
			assert.deepEqual([overlapped!.paused, overlapped!.stagedPaused, overlapped!.second, overlapped!.stagedBetween, overlapped!.between],
				[true, 0, { state: "open" }, 1, 42], "the replay ran whole and staged while the first was held at its staging");
			assert.deepEqual(sent(from), [labelled(["backlog"]), reopened()], "no command sent twice");
			assert.deepEqual([overlapped!.staged, overlapped!.after, overlapped!.receiptKept], [1, 42, true],
				`one staged change, and the receipt the replay kept stays as it was: ${JSON.stringify(overlapped)}`);
			assert.deepEqual([overlapped!.first, overlapped!.firstIsWinner], [{ state: "open" }, true],
				`the first answers the winner's own item, the replay's receipt, not one of its own: ${JSON.stringify(overlapped)}`);
			step("a reopen run again while its first invocation waits before its staging stages once, and the first does not stage again or replace its receipt");

			from = calls().length;
			reset("COMPLETED", [], aName);
			out = await reopens([{ task: two, seed: "reopen-a", ...aTarget }, { by: "worker", role: { lead: false } }, { by: "worker", role: { lead: true } }]);
			assert.deepEqual(out, [{ ...reopenedB([...checks(7), applied("done", aList)]), receipt: receipt(aList, aName) },
				{ refused: leadOnly, seen: checks(1), staged: 0, receipt: null }, { refused: isOpen, seen: checks(2), staged: 0, receipt: null }]);
			assert.deepEqual([sent(from), labelsOf(aName), stateOf(aName)], [[labelled(["backlog"], [], aName, aSite.cwd), reopened(aName, aSite.cwd)], ["backlog"], ["OPEN", "REOPENED"]]);
			assert.ok(ran(from).every(([args, cwd]) => args.includes(aName) ? cwd === aSite.cwd : args[1] === "view" && cwd === ownerFolder), "A's #7 from A's repository and folder; B's only read");
			step("a reopen acts on the exact list it names, from that list's repository and folder; an agent not the lead is refused before any read, and an open issue is not reopened");

			from = calls().length;
			reset();
			out = await reopens([{ deny: 1 }, { unwritten: true }, { owner: top }, { role: { lead: "yes" } }, { number: 0 }, { by: "other", role: { lead: false } }]);
			assert.deepEqual(out.map(({ refused, seen, staged }) => [refused, seen.length, staged]), [["not public: not this list's lead", 1, 0],
				["This team's GitHub work list cannot be changed here yet.", 0, 0], [`Unknown list: ${bList}`, 0, 0], [`Unknown list: ${bList}`, 1, 0], ["Unknown work item: #0", 0, 0], [leadOnly, 1, 0]]);
			assert.deepEqual([ran(from), stateOf()], [[], ["CLOSED", "COMPLETED"]]);
			step("a refused or malformed role, no contract, another owner, no item and a role narrowed to an agent are refused before any read or write");

			from = calls().length;
			reset();
			const lost = await newTask(), unsure = { task: lost, seed: "reopen-lost" };
			const interrupted = await reopens([{ ...unsure, after: { on: "reopen" } }]);
			const lostReopen = (await bEntry())!.intents[intentId(unsure.seed, "reopen")];
			assert.equal(lostReopen?.state, "pending", "a lost answer after dispatch leaves the reopen in doubt");
			assert.equal(lostReopen?.dispatchEligible, true, "the final guard already committed eligibility");
			const afterInterrupted = started();
			const otherLead = await reopens([{ ...unsure, by: "worker" }]);
			assert.deepEqual(otherLead.map(({ refused, staged, receipt }) => [refused, staged, receipt]), [[PERMISSION_CHANGED, 0, null]],
				"another authorized lead cannot stage a reopen whose answer was lost");
			assert.equal(started(), afterInterrupted, "a different lead does not look for the interrupted reopen");
			out = [...interrupted, ...await reopens([{ ...unsure, role: { lead: false } }, { ...unsure, number: 8 }, { ...unsure, ...aTarget }, unsure, unsure])];
			assert.deepEqual(out.map(({ refused, seen, staged }) => [refused, seen, staged]), [
				["GitHub took the labels on #7, and may have reopened it already. Check the issue before trying again.", checks(6), 0],
				["GitHub may have taken the labels on #7 and reopened it already. Check the issue before trying again.", checks(1), 0],
				[PERMISSION_CHANGED, checks(1), 0], [`Unknown list: ${aList}`, checks(1), 0],
				[undefined, [...checks(3), applied("done")], 1], [undefined, checks(2), 0]]);
			assert.deepEqual(out.slice(4), [reopenedB([...checks(3), applied("done")]), { ...reopenedB(checks(2)), staged: 0 }], "checked from the state its record kept, though #7 reads open now");
			assert.deepEqual([sent(from), looks(from), stateOf()], [[labelled(["backlog"]), reopened()], ["title,body,state,stateReason,labels"], ["OPEN", "REOPENED"]]);
			step("a reopen whose answer was lost says GitHub took its labels; with its role narrowed, on another item or list it stops before any read; as asked it proves the same call's reopen by its record, though the issue is open, and stages once");

			from = calls().length;
			reset("COMPLETED", ["bug", "backlog"]);
			const notSent = { task: await newTask(), seed: "reopen-refused-at-dispatch" };
			const denied = (seen: string[]) => ({ refused: PERMISSION_CHANGED, seen, staged: 0, receipt: null });
			assert.deepEqual(await reopens([{ ...notSent, deny: 4 }]), [denied(checks(4))]);
			assert.deepEqual([sent(from), stateOf()], [[], ["CLOSED", "COMPLETED"]]);
			const refusedIntent = async () => (await bEntry())!.intents[intentId(notSent.seed, "reopen")];
			const refused = await refusedIntent();
			assert.deepEqual([refused?.state, refused?.dispatchRefused], ["failed", true]);
			changeStandIn((whole) => Object.assign(issueOf(whole, bName), { state: "OPEN", stateReason: "REOPENED", closedAt: null }));
			// The same call has its authority again, but another actor's compatible reopen is not its own write.
			const afterRefusal = started();
			assert.deepEqual(await reopens([notSent]), [denied(checks(1))], "a reopen refused before dispatch cannot be staged on replay");
			assert.equal(started(), afterRefusal, "no GitHub command, not even a look");
			assert.deepEqual([await refusedIntent(), stateOf(), labelsOf()], [refused, ["OPEN", "REOPENED"], ["bug", "backlog"]]);
			step("a reopen refused at its last guard stays refused, even with authority restored and a matching outside reopen");

			const blocked: unknown[] = [];
			for (const [name, interruptRefusal] of [["labels:reopen", false], ["label:backlog", false], ["reopen", true], ["labels:reopen", true], ["label:backlog", true]] as const) {
				const makesLabel = name === "label:backlog", reopensIssue = name === "reopen";
				reset("COMPLETED", reopensIssue ? ["bug", "backlog"] : ["bug"]);
				if (makesLabel) changeStandIn((whole) => { whole.repos[bName].labels = everyLabel.filter(({ name }) => name !== "backlog"); });
				const request = { task: await newTask(), seed: `reopen-${name}-${interruptRefusal}` };
				const id = intentId(request.seed, name);
				from = calls().length;
				const [attempt] = await reopens([{ ...request, deny: 4, interruptRefusal }]);
				assert.deepEqual([attempt!.seen, attempt!.staged, attempt!.receipt, sent(from)], [checks(4), 0, null, []]);
				const prior = (await bEntry())!.intents[id]!;
				assert.deepEqual([prior.state, prior.dispatchRefused, prior.dispatchEligible], interruptRefusal ? ["pending", undefined, false] : ["unknown", true, false]);
				// The older local refusals are terminal too, even without the new field.
				if (!interruptRefusal) await seedLedger((entry) => { delete entry.intents[id]!.dispatchEligible; });

				// A different actor effects the exact change (including issue labels, so a label make could be skipped).
				changeStandIn((whole) => {
					whole.repos[bName].labels = everyLabel;
					const issue = issueOf(whole, bName);
					issue.labels = [{ name: "bug" }, { name: "backlog" }];
					if (reopensIssue) Object.assign(issue, { state: "OPEN", stateReason: "REOPENED", closedAt: null });
				});
				if (interruptRefusal) {
					// Isolate this intent from other fixtures' pending work so even an attempted observation is visible.
					const saved = (await bEntry())!.intents;
					await seedLedger((entry) => { entry.intents = { [id]: prior }; });
					const beforeLook = started();
					try {
						for (const mode of ["active", "observation"] as const) await reconcileGithubList(liveB, mode);
						await setTeam((row) => { row.list = "own"; });
						await reconcileDetachedGithubList(top, bList, async () => true);
						assert.deepEqual([started(), (await bEntry())!.intents[id]], [beforeLook, prior], `${name}: no credit from live or detached reconciliation`);
					} finally {
						await restore();
						await seedLedger((entry) => { entry.intents = saved; });
					}
				}
				from = calls().length;
				const [again] = await reopens([request]);
				assert.equal(again!.seen.some((entry) => entry.startsWith("applied:")), false, "no attempt to stage");
				blocked.push({ name, interruptRefusal, refused: !!again!.refused, staged: again!.staged, receipt: again!.receipt,
					writes: sent(from), observations: looks(from), intent: (await bEntry())!.intents[id]?.state });
			}
			assert.deepEqual(blocked, [["labels:reopen", false], ["label:backlog", false], ["reopen", true], ["labels:reopen", true], ["label:backlog", true]]
				.map(([name, interruptRefusal]) => ({ name, interruptRefusal, refused: true, staged: 0, receipt: null, writes: [], observations: [], intent: interruptRefusal ? "pending" : "unknown" })));
			step("local refusals of either reopen prerequisite and guard rollbacks cannot earn credit, send, stage or receipt after an outside match");

			from = calls().length;
			reset();
			const tampered = await newTask(), bare = { task: tampered, seed: "reopen-tamper" };
			out = await reopens([{ ...bare, after: { on: "reopen" } }]);
			await seedLedger((entry) => { delete entry.intents[intentId("reopen-tamper", "reopen")]!.args.was; });
			out = [...out, ...await reopens([bare])];
			assert.deepEqual(out.map(({ refused, seen, staged }) => [refused, seen.length, staged]), [["GitHub took the labels on #7, and may have reopened it already. Check the issue before trying again.", 6, 0], [unconfirmed("reopening"), 1, 0]]);
			assert.deepEqual([sent(from), looks(from)], [[labelled(["backlog"]), reopened()], []]);
			step("a reopen's record without what the issue was closed as proves nothing: run again, it stops unconfirmed before any read, and an open issue's labels never stand in for it");

			from = calls().length;
			reset();
			const cut = await newTask(), labels = { task: cut, seed: "reopen-labels-lost" };
			const interruptedLabels = await reopens([{ ...labels, after: { on: "edit" } }]);
			const afterLabels = started();
			const changedLabels = await reopens([{ ...labels, by: "worker" }, { ...labels, args: { text: "Other words." } }]);
			assert.deepEqual(changedLabels.map(({ refused, staged, receipt }) => [refused, staged, receipt]), Array(2).fill([PERMISSION_CHANGED, 0, null]),
				"the original invocation is bound even before the reopen step was admitted");
			assert.equal(started(), afterLabels, "changed invocations do not send or observe any more steps");
			out = [...interruptedLabels, ...await reopens([labels])];
			assert.deepEqual(out, [{ refused: "GitHub may have taken the labels on #7 already. Check the issue before trying again.", seen: checks(4), staged: 0, receipt: null }, reopenedB([...checks(5), applied("done")])]);
			assert.deepEqual([sent(from), looks(from), stateOf()], [[labelled(["backlog"]), reopened()], ["title,body,state,stateReason,labels"], ["OPEN", "REOPENED"]]);
			from = calls().length;
			reset();
			const opened = await newTask(), theirs = { task: opened, seed: "reopen-theirs" };
			out = await reopens([{ ...theirs, after: { on: "edit" } }]);
			// Reopened on GitHub by someone else since: its labels prove nothing of what it was closed as.
			reset(null, ["bug", "backlog"]);
			out = [...out, ...await reopens([theirs])];
			assert.deepEqual(out.map(({ refused, seen, staged }) => [refused, seen.length, staged]), [["GitHub may have taken the labels on #7 already. Check the issue before trying again.", 4, 0],
				["GitHub may have taken the labels on #7 already. Check the issue before trying again.", 2, 0]]);
			assert.deepEqual([sent(from), looks(from), stateOf()], [[labelled(["backlog"])], [], ["OPEN", null]]);
			step("labels whose answer was lost: run again on the still closed issue, the labels are found and the reopen made once; on one reopened by someone else since, it stops saying GitHub may hold the labels, and stages nothing");

			from = calls().length;
			reset();
			const meanwhile = await newTask();
			out = await reopens([{ task: meanwhile, seed: "reopen-meanwhile", after: { on: "edit", reopened: true } }]);
			reset("COMPLETED", ["bug", "backlog"]);
			out = [...out, ...await reopens([{ by: "person", after: { on: "view", reopened: true } }])];
			assert.deepEqual(out.map(({ refused, seen, staged }) => [refused, seen.length, staged]), [["GitHub took the labels on #7, but pi² did not reopen it. Check the issue before trying again.", 4, 0],
				["#7 was reopened on GitHub meanwhile, and not by pi². Show it to see where it stands.", 2, 0]]);
			assert.deepEqual([sent(from), stateOf()], [[labelled(["backlog"])], ["OPEN", "REOPENED"]]);
			step("an issue reopened by someone else between this call's labels and its state is not reopened again nor answered as reopened, and what GitHub took is told");

			from = calls().length;
			reset("NOT_PLANNED");
			const unstaged = await newTask(), staging = { task: unstaged, seed: "reopen-staging" };
			out = await reopens([{ ...staging, failApplied: true }, staging]);
			assert.deepEqual(out, [{ refused: "GitHub reopened #7, but pi² could not record it. Check the issue before trying again.", seen: [...checks(7), applied("dropped")], staged: 0, receipt: null },
				reopenedB([...checks(3), applied("dropped")])]);
			assert.deepEqual([sent(from), looks(from), (await bEntry())!.intents[intentId("reopen-staging", "reopen")]?.args.was],
				[[labelled(["backlog"]), reopened()], [], { state: "dropped", closedAt: Date.parse("2026-01-02T00:00:00Z"), reason: "NOT_PLANNED" }], "nothing sent again, and dropped is the record's word, not the open issue's");
			step("a staging that fails after GitHub took both steps says so in fixed words; run again, the call stages the state its record kept, once, and sends nothing");

			const taken = { state: "OPEN", stateReason: "REOPENED", closedAt: null, labels: [{ name: "bug" }, { name: "in progress" }] };
			const later = { state: "CLOSED", stateReason: "COMPLETED", closedAt: "2026-01-03T00:00:00Z", labels: [{ name: "bug" }, { name: "backlog" }] };
			const changed = [];
			const stopped = (one: Ran, since: number) => ({ refused: typeof one.refused === "string", writes: sent(since).map(([args]) => args[1]),
				staged: one.staged, triedStaging: one.seen.some((entry) => entry.startsWith("applied:")), receipt: one.receipt, state: stateOf(), labels: labelsOf() });
			for (const [seed, on, set] of [["taken-before-labels", "view", taken], ["taken-after-label-lookup", "list", taken],
				["reclosed-before-state", "edit", later], ["different-reason-before-state", "edit", { ...later, stateReason: "DUPLICATE", closedAt: "2026-01-02T00:00:00Z" }]] as const) {
				reset(set.stateReason === "DUPLICATE" ? "NOT_PLANNED" : "COMPLETED");
				from = calls().length;
				const [attempt] = await reopens([{ task: await newTask(), seed, after: { on, set } }]);
				changed.push(stopped(attempt!, from));
			}
			for (const [seed, initial, set] of [["reclosed-after-labels", { after: { on: "edit" } }, later],
				["reclosed-after-staging-failed", { failApplied: true }, later], ["taken-after-staging-failed", { failApplied: true }, taken]] as const) {
				reset();
				const request = { task: await newTask(), seed };
				const [attempt] = await reopens([{ ...request, ...initial }]);
				assert.equal(attempt!.receipt, null);
				changeStandIn((whole) => Object.assign(issueOf(whole, bName), set));
				from = calls().length;
				const [retried] = await reopens([request]);
				changed.push(stopped(retried!, from));
			}
			// Even a positive look for a pending reopen is not the final read. No labels step was needed here.
			reset("COMPLETED", ["bug", "backlog"]);
			const pending = { task: await newTask(), seed: "reclosed-during-reopen-look" };
			const [lostState] = await reopens([{ ...pending, after: { on: "reopen" } }]);
			assert.equal(lostState!.receipt, null);
			from = calls().length;
			const [seenAgain] = await reopens([{ ...pending, after: { on: "view", skip: 1, set: later } }]);
			changed.push(stopped(seenAgain!, from));
			assert.deepEqual(looks(from), ["title,body,state,stateReason,labels"]);

			const noSuccess = { refused: true, staged: 0, triedStaging: false, receipt: null };
			assert.deepEqual(changed, [
				{ ...noSuccess, writes: [], state: ["OPEN", "REOPENED"], labels: ["bug", "in progress"] },
				{ ...noSuccess, writes: [], state: ["OPEN", "REOPENED"], labels: ["bug", "in progress"] },
				{ ...noSuccess, writes: ["edit"], state: ["CLOSED", "COMPLETED"], labels: ["bug", "backlog"] },
				{ ...noSuccess, writes: ["edit"], state: ["CLOSED", "DUPLICATE"], labels: ["bug", "backlog"] },
				{ ...noSuccess, writes: [], state: ["CLOSED", "COMPLETED"], labels: ["bug", "backlog"] },
				{ ...noSuccess, writes: [], state: ["CLOSED", "COMPLETED"], labels: ["bug", "backlog"] },
				{ ...noSuccess, writes: [], state: ["OPEN", "REOPENED"], labels: ["bug", "in progress"] },
				{ ...noSuccess, writes: [], state: ["CLOSED", "COMPLETED"], labels: ["bug", "backlog"] },
			]);
			step("a different reopen and take is not relabelled; a later closure is not reopened; a reclosed or taken issue is never staged by a replay");

			for (const different of [false, true]) {
				reset();
				changeStandIn((whole) => { whole.repos[bName].labels = everyLabel.filter(({ name }) => name !== "backlog"); });
				const request = { task: await newTask(), seed: `reopen-label-make-${different}` };
				from = calls().length;
				const [interruptedMake] = await reopens([{ ...request, after: { on: "create" } }]);
				assert.equal(interruptedMake!.receipt, null);
				assert.deepEqual(sent(from).map(([args]) => args.slice(0, 2)), [["label", "create"]]);
				if (different) changeStandIn((whole) => Object.assign(issueOf(whole, bName), { closedAt: later.closedAt }));
				from = calls().length;
				const [retried] = await reopens([request]);
				if (different) assert.deepEqual(stopped(retried!, from), { ...noSuccess, writes: [], state: ["CLOSED", "COMPLETED"], labels: ["bug", "agent", "tier 3"] });
				else assert.deepEqual([retried!.staged, retried!.receipt, sent(from)], [1, receipt(), [labelled(["backlog"]), reopened()]]);
			}
			step("a repository-label claim pins the closure too: interrupted creation can resume on that closure only");

			from = calls().length;
			reset();
			const drifted = await newTask(), moved = { task: drifted, seed: "reopen-drift" };
			try { out = await reopens([{ ...moved, after: { on: "reopen", drift: true } }, moved]); }
			finally { await restore(); }
			out = [...out, ...await reopens([moved])];
			assert.deepEqual(out, [{ refused: `Unknown list: ${bList} GitHub reopened #7, but pi² could not record it. Check the issue before trying again.`, seen: checks(7), staged: 0, receipt: null },
				{ refused: `Unknown list: ${bList}`, seen: [], staged: 0, receipt: null }, reopenedB([...checks(3), applied("done")])]);
			assert.deepEqual([sent(from), looks(from)], [[labelled(["backlog"]), reopened()], []]);
			step("a list bound otherwise after the reopen is told GitHub reopened it; bound as it was, the call stages from its record and sends nothing");

			from = calls().length;
			reset();
			const [foreign, then] = [await newTask(), await newTask()], noted = { task: foreign, seed: "reopen-foreign" };
			out = await reopens([{ ...noted, op: "note", args: { text: "Before" }, failApplied: true }, noted]);
			reset();
			out = [...out, ...await reopens([{ task: then, seed: "reopen-then-resume", after: { on: "edit" } }, { task: then, seed: "reopen-then-resume", op: "resume" }])];
			assert.deepEqual(out.map(({ refused, seen, staged }) => [refused, seen.length, staged]), [["not public: staging failed", 6, 0], [unconfirmed("commenting on"), 1, 0],
				["GitHub may have taken the labels on #7 already. Check the issue before trying again.", 4, 0], [PERMISSION_CHANGED, 1, 0]]);
			assert.deepEqual([sent(from).map(([args]) => args[1]), looks(from), stateOf()], [["comment", "edit"], [], ["CLOSED", "COMPLETED"]]);
			step("a call that claimed a note's comment, run again as a reopen, or a reopen's labels, run again as a resume, is refused before any read or write");

			assert.equal(calls().slice(first).filter(({ args }) => args[1] === "comment").length, 1, "no comment but the note's: a reopen posts none");
			assert.ok(calls().slice(first).filter(({ args }) => args[1] === "edit").every(({ args }) => args.slice(5).every((arg) => ["--add-label", "--remove-label", "backlog", "in progress"].includes(arg))), "only status labels added or taken off");
			changeStandIn((whole) => { whole.repos[bName] = JSON.parse(bSaved); whole.repos[aName] = JSON.parse(aSaved); });
			await seedLedger((entry) => { for (const id of Object.keys(entry.intents)) if (!ledger.has(id)) delete entry.intents[id]; });
			await commit(async (tx) => {
				const doc = await tx.doc(Github) as unknown as GithubDoc;
				if (aLedger === undefined) delete doc.lists![aList];
				else doc.lists![aList] = aLedger;
			});
			step("a checked reopen changes its status labels, then its state, each once a confirmed call, and nothing else");
		}

		{
			// P4e1: snapshots of the same issue before and after its own claim is visible. No sending or race decision.
			const seed = "checked-claim-evidence", id = intentId(seed, "claim"), call = hash(JSON.stringify([top, bList, seed]));
			const by = { kind: "agent" as const, agentId: "worker-b", conversationId: 92 };
			const holder = { agentId: by.agentId, conversationId: by.conversationId };
			const url = `https://github.com/${bName}/issues/7`, commentUrl = (n: number) => `${url}#issuecomment-${n}`;
			const body = `Taken by Worker, in conversation 92.\n\n<!-- pi2:${id} -->`;
			const mine = { body, url: commentUrl(13771), createdAt: "2026-01-01T00:01:00Z" };
			const clone = { ...mine, url: commentUrl(13772) };
			const otherId = intentId("other-checked-claim", "claim"), other = { ...mine, url: commentUrl(13773), body: body.replace(id, otherId) };
			const record: Intent = { id, action: "issue.comment", args: { call, number: 7, by, action: "take", role: "take", holder, body },
				at: 1, state: "done", result: { url: mine.url }, origin: bOrigin, dispatchEligible: true };
			const noAddress = { ...record, result: undefined }, changed = (args: object): Intent => ({ ...record, args: { ...record.args, ...args } });
			const sameHolderOther = { [otherId]: { ...record, id: otherId, args: { ...record.args, call: "another call", body: other.body }, result: { url: other.url } } };
			const issue = (...comments: typeof mine[]) => ({ number: 7, title: "B", state: "OPEN", url, comments });
			const expected = { by, number: 7, action: "take" };
			const lacking = (why: "record" | "comment") => ({ kind: "unproven", why });
			const own = (index: number, address = mine.url) => ({ kind: "own", index, url: address });
			const assigned = { ...mine, body: `Taken by Worker, assigned by the person.\n\n<!-- pi2:${id} -->` };
			const assignBy = { kind: "person" as const };
			const assignment = changed({ by: assignBy, action: "assign", body: assigned.body, holder: { ...holder, conversationId: null } });
			const bothMarkers = `<!-- pi2:${otherId} -->\n${body}`;
			const competingProof = { [otherId]: { ...sameHolderOther[otherId], result: { url: mine.url } } };
			const cases = [
				["returned address not in the issue", { issue: issue(), record }, lacking("comment")],
				["same-holder take of another call", { issue: issue(other), record, others: sameHolderOther }, lacking("comment")],
				["a copy at another address", { issue: issue(clone), record }, lacking("comment")],
				["the recorded address without its marker", { issue: issue({ ...mine, body: body.split("\n")[0]! }), record }, lacking("comment")],
				["an edit keeping the marker", { issue: issue({ ...mine, body: body.replace("Worker", "Another") }), record }, lacking("comment")],
				["the exact comment is back, after the other claim and the copy", { issue: issue(other, clone, mine), record, others: sameHolderOther }, own(2)],
				["shared address proof survives a rename", { issue: issue(mine), record: { ...record, result: { url: mine.url.replace(bName, "example/old") } } }, own(0)],
				["two normalized exact copies without a recorded address", { issue: issue(mine, { ...clone, body: body.replaceAll("\n", "\r\n") }), record: noAddress }, lacking("comment")],
				["an edit without a recorded address", { issue: issue({ ...mine, body: body.replace("Worker", "Another") }), record: noAddress }, lacking("comment")],
				["a unique exact normalized comment without an address on the record", { issue: issue({ ...mine, body: `\r\n${body.replaceAll("\n", "\r\n")}\r\n` }), record: { ...noAddress, state: "pending" } }, own(0)],
				["two ledger intents prove the same addressed comment", { issue: issue({ ...mine, body: bothMarkers }), record: changed({ body: bothMarkers }), others: competingProof }, lacking("comment")],
				["another intent's address proof cannot hide an exact copy from the fallback", { issue: issue({ ...mine, body: bothMarkers }, { ...clone, body: bothMarkers }),
					record: { ...changed({ body: bothMarkers }), result: undefined }, others: competingProof }, lacking("comment")],
				["missing record", { issue: issue(mine) }, lacking("record")],
				["right repo and origin but wrong exact binding", { issue: issue(mine), record: changed({ site: "other binding" }) }, lacking("record")],
				["wrong origin", { issue: issue(mine), record: { ...record, origin: { ...bOrigin, owner: "other" } } }, lacking("record")],
				["wrong call", { issue: issue(mine), record: changed({ call: "another call" }) }, lacking("record")],
				["wrong issue on the record", { issue: issue(mine), record: changed({ number: 8 }) }, lacking("record")],
				["wrong issue in the read", { issue: { ...issue(mine), number: 8 }, record }, lacking("record")],
				["wrong repository in the read", { issue: { ...issue(mine), url: url.replace(bName, aName) }, record }, lacking("record")],
				["wrong conversation, even with the same agent and holder", { issue: issue(mine), record: changed({ by: { ...by, conversationId: 93 } }) }, lacking("record")],
				["wrong role", { issue: issue(mine), record: changed({ role: "note" }) }, lacking("record")],
				["the same role from an assignment is not a take", { issue: issue(mine), record: changed({ action: "assign" }) }, lacking("record")],
				["the person's own assignment", { issue: issue(assigned), record: assignment, expected: { by: assignBy, action: "assign" } }, own(0)],
				["only admitted, final guard not committed", { issue: issue(mine), record: { ...noAddress, state: "pending", dispatchEligible: false } }, lacking("record")],
				["no positive dispatch fence", { issue: issue(mine), record: { ...record, dispatchEligible: undefined } }, lacking("record")],
				["refused", { issue: issue(mine), record: { ...record, state: "failed" } }, lacking("record")],
				["dispatch refused", { issue: issue(mine), record: { ...record, state: "unknown", dispatchRefused: true } }, lacking("record")],
				["observation only", { issue: issue(mine), record: { ...record, observationOnly: true } }, lacking("record")],
				// Follow-up of #1377: the read's own address, the recorded address and the marker, each at its first check.
				["a pull request's address in the read", { issue: { ...issue(mine), url: url.replace("/issues/", "/pull/") }, record }, lacking("record")],
				["another issue's address in the read", { issue: { ...issue(mine), url: url.replace("/issues/7", "/issues/8") }, record }, lacking("record")],
				["an empty recorded address", { issue: issue(mine), record: { ...record, result: { url: "" } } }, lacking("record")],
				["a recorded address that is not text", { issue: issue(mine), record: { ...record, result: { url: 13771 } } }, lacking("record")],
				["the exact text read back with no address", { issue: issue({ ...mine, url: "" }), record }, lacking("comment")],
				["a recorded text with no marker", { issue: issue(mine), record: changed({ body: body.split("\n")[0]! }) }, lacking("record")],
				["a recorded text ending in another claim's marker", { issue: issue(other), record: changed({ body: other.body }) }, lacking("record")],
				["a recorded marker with more text after it", { issue: issue({ ...mine, body: `${body}\nMore.` }), record: changed({ body: `${body}\nMore.` }) }, lacking("record")],
				["a take is never the person's", { issue: issue(mine), record: changed({ by: assignBy }), expected: { by: assignBy } }, lacking("record")],
				["an actor with no whole conversation", { issue: issue(mine), record: changed({ by: { ...by, conversationId: 1.5 } }), expected: { by: { ...by, conversationId: 1.5 } } }, lacking("record")],
				// More than a page: evidence only locates the comment. Completeness and the 100-row limit are the race's.
				["a long read locates own by its position alone", { issue: issue(...Array.from({ length: 100 }, (_, i) => ({ ...mine, body: "A note.", url: commentUrl(20000 + i) })), mine), record }, own(100)],
			] as const;
			const before = await bEntry(), start = started();
			const answers = JSON.parse(String(await writeResult("issue.comment", { expected, cases: cases.map(([, input]) => input) }, seed, "claim-evidence")));
			assert.equal(answers.length, cases.length);
			for (const [i, [name, , answer]] of cases.entries()) assert.deepEqual(answers[i], answer, name);
			assert.equal(started(), start, "the claim evidence helper runs no gh commands");
			assert.deepEqual(await bEntry(), before, "the committed ledger is unchanged outside fixture seeding");
			step("a checked take or assignment proves only its own exact comment, never a returned address alone, a copy, another claim or an admission");
		}

		{
			// P4e2: only these fixtures attest completeness and order. The helper does not fetch or infer them.
			const seed = "checked-claim-race", id = intentId(seed, "claim"), call = hash(JSON.stringify([top, bList, seed]));
			const url = `https://github.com/${bName}/issues/7`, number = 7;
			const holder = { agentId: "worker-b", conversationId: 92 }, by = { kind: "agent", ...holder };
			const person = { kind: "person" }, prepared = { ...holder, conversationId: null }, startedHolder = { ...holder, conversationId: 95 };
			const rivalHolder = { agentId: "worker-c", conversationId: 93 }, cloneHolder = { agentId: "worker-x", conversationId: 94 };
			const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
			const comment = (key: string, n: number, minute: number, words = "Taken by a worker.") =>
				({ url: `${url}#issuecomment-${n}`, body: `${words}\n\n<!-- pi2:${key} -->`, createdAt: at(minute) });
			const mine = comment(id, 13800, 11), copyMine = { ...mine, url: `${url}#issuecomment-13801`, createdAt: at(12) };
			const xId = intentId("checked-race-X", "claim"), cId = intentId("checked-race-C", "claim");
			const x = comment(xId, 13802, 0), copyX = { ...x, url: `${url}#issuecomment-13803`, createdAt: at(1) };
			const c = comment(cId, 13804, 5), later = comment(cId, 13805, 22);
			const releaseId = intentId("checked-race-release", "release"), doneId = intentId("checked-race-done", "done");
			const release = comment(releaseId, 13806, 12, "Released: stopped."), done = comment(doneId, 13807, 13, "**Done.**");
			const issue = (...comments: (typeof mine)[]) => ({ number, state: "OPEN", url, comments });
			const read = (...comments: (typeof mine)[]) => ({ kind: "complete-ordered", issue: issue(...comments) });
			// Stand-ins for the decoder (P4e4): pinned node IDs, and a reply in the fixed query's shape. Nothing sends that query.
			const pins = { repositoryNodeId: "R_a-pinned-node", issueNodeId: "I_another-pinned-node" };
			const pinned = (...comments: (typeof mine)[]) => ({ ...read(...comments), pins });
			const wire = (...comments: (typeof mine)[]) => ({ data: { repository: {
				__typename: "Repository", nameWithOwner: bName, id: pins.repositoryNodeId,
				issue: { __typename: "Issue", id: pins.issueNodeId, number, url, state: "OPEN", comments: {
					totalCount: comments.length, pageInfo: { hasNextPage: false, hasPreviousPage: false },
					nodes: comments.map((row, i) => ({ ...row, id: `IC_${i}` })),
				} },
			} } });
			const record = (id: string, row: typeof mine, holder: { agentId: string; conversationId: number | null }, args: object = {}): Intent =>
				({ id, action: "issue.comment", args: { call, number, by, action: "take", role: "take", holder, seen: [], body: row.body, ...args },
					at: Date.parse(row.createdAt), state: "done", result: { url: row.url }, dispatchEligible: true, origin: bOrigin });
			const ownRecord = record(id, mine, holder), unaddressed = { ...ownRecord, result: undefined };
			const xRecord = { ...record(xId, x, cloneHolder), result: undefined, state: "pending" as const };
			const cRecord = record(cId, c, rivalHolder, { seen: [x.url, copyX.url] });
			const laterRecord = record(cId, later, rivalHolder, { seen: [mine.url] });
			const assigned = comment(id, 13800, 11, "Taken by a worker, assigned by the person.");
			const assignment = (holder: typeof prepared | typeof startedHolder) => record(id, assigned, holder, { by: person, action: "assign" });
			const assigning = { by: person, action: "assign" };
			// Each answer names its claim and its winner exactly: an ordinary rival is the winner, a defensive one is named
			// beside a winner that is still our own claim, since it is never attributed a hold.
			const claimAs = (holder: { agentId: string; conversationId: number | null }) => ({ url: mine.url, holder });
			const ownAs = (holder: { agentId: string; conversationId: number | null }) => ({ kind: "own", claim: claimAs(holder), winner: claimAs(holder) });
			const unproven = { kind: "unproven" }, own = ownAs(holder);
			const rival = (row: typeof mine, winner: { agentId: string; conversationId: number | null }, claim = claimAs(holder)) =>
				({ kind: "rival", claim, winner: { url: row.url, holder: winner } });
			const defensive = (row: typeof mine, rival: { agentId: string; conversationId: number | null }, claim = claimAs(holder)) =>
				({ kind: "defensive-rival", claim, winner: claim, rival: { url: row.url, holder: rival } });
			const seen = [x.url, copyX.url];
			// Our own comment, `ms` after `row`.
			const shifted = (row: typeof mine, ms: number) => ({ ...mine, createdAt: new Date(Date.parse(row.createdAt) + ms).toISOString() });
			const tenMinutes = 10 * 60_000, onIssue8 = (n: number) => `${url.replace("/issues/7", "/issues/8")}#issuecomment-${n}`;
			const readAt = (address: string, ...comments: readonly object[]) => ({ kind: "complete-ordered", issue: { number, state: "OPEN", url: address, comments } });
			const notes = (count: number) => Array.from({ length: count }, (_, i) =>
				({ url: `${url}#issuecomment-${20000 + i}`, body: "A note.", createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, i)).toISOString() }));
			const assignedTo = (holder: { agentId: string; conversationId: number | null }) =>
				({ read: read(assigned), record: record(id, assigned, holder, assigning), expected: { ...assigning, holder } });
			const cases = [
				["exact claim still holds", { read: read(mine), record: ownRecord }, own],
				["unique exact unaddressed claim", { read: read(mine), record: { ...unaddressed, state: "pending" } }, own],
				["no synthetic own in the ordinary race", { read: read(c), record: unaddressed, others: { [cId]: cRecord } }, unproven],
				["no synthetic own in the defensive race", { read: read(x, copyX), record: unaddressed, others: { [xId]: xRecord } }, unproven],
				["two unaddressed exact copies cannot supply own", { read: read(c, mine, copyMine), record: unaddressed, others: { [cId]: cRecord } }, unproven],
				["addressed own does not become ambiguous from a copy", { read: read(mine, copyMine), record: ownRecord }, own],
				["an earlier ordinary rival wins", { read: read(c, mine), record: ownRecord, others: { [cId]: cRecord } }, rival(c, rivalHolder)],
				["three-way X/C/A: weighing X could clear C, but ordinary C wins first", { read: read(x, copyX, c, assigned),
					record: record(id, assigned, prepared, { ...assigning, seen }), expected: { ...assigning, holder: prepared, seen }, others: { [xId]: xRecord, [cId]: cRecord } }, rival(c, rivalHolder, claimAs(prepared))],
				["an earlier duplicated unaddressed rival may add a defensive loss", { read: read(x, copyX, mine), record: ownRecord, others: { [xId]: xRecord } }, defensive(x, cloneHolder)],
				["an ambiguous unknown claim cannot clear an ordinary rival", { read: read(x, copyX, c, mine), record: ownRecord,
					others: { [xId]: { ...xRecord, state: "unknown" }, [cId]: cRecord } }, rival(c, rivalHolder)],
				["an ambiguous unknown claim cannot supply a defensive rival or make us win", { read: read(x, copyX, mine), record: ownRecord,
					others: { [xId]: { ...xRecord, state: "unknown" } } }, unproven],
				["old defensive rival already seen, with URLs frozen at admission", { read: read(x, copyX, mine), record: record(id, mine, holder, { seen }), expected: { seen }, others: { [xId]: xRecord } }, own],
				["a rewritten seen list cannot clear that rival", { read: read(x, copyX, mine), record: record(id, mine, holder, { seen }), others: { [xId]: xRecord } }, unproven],
				["no reconstruction of missing seen", { read: read(mine), record: record(id, mine, holder, { seen: undefined }) }, unproven],
				["a later take that gives way leaves the exact own standing", { read: read(mine, later), record: ownRecord, others: { [cId]: record(cId, later, rivalHolder) } }, own],
				["a later take that wins is not the race rival", { read: read(mine, later), record: ownRecord, others: { [cId]: laterRecord } }, unproven],
				["a later replacement by the same holder is not own", { read: read(mine, later), record: ownRecord, others: { [cId]: record(cId, later, holder) } }, unproven],
				["a release ends own even with a previous rival", { read: read(c, mine, release), record: ownRecord,
					others: { [cId]: cRecord, [releaseId]: record(releaseId, release, holder, { role: "release" }) } }, unproven],
				["a later release of the rival cannot revive own", { read: read(c, mine, release), record: ownRecord,
					others: { [cId]: cRecord, [releaseId]: record(releaseId, release, rivalHolder, { role: "release" }) } }, unproven],
				["a later replacement by the rival holder cannot substitute for the original rival", { read: read(c, mine, comment(xId, 13809, 22)), record: ownRecord,
					others: { [cId]: cRecord, [xId]: record(xId, comment(xId, 13809, 22), rivalHolder, { seen: [mine.url] }) } }, unproven],
				["a later release of the defensive rival cannot revive own", { read: read(x, copyX, mine, release), record: ownRecord,
					others: { [xId]: xRecord, [releaseId]: record(releaseId, release, cloneHolder, { role: "release" }) } }, unproven],
				["copies of a release do not release", { read: read(mine, release, { ...release, url: `${url}#issuecomment-13808`, createdAt: at(13) }), record: ownRecord,
					others: { [releaseId]: { ...record(releaseId, release, holder, { role: "release" }), result: undefined } } }, own],
				["an open issue's later close comment ends own", { read: read(mine, done), record: ownRecord,
					others: { [doneId]: record(doneId, done, holder, { role: "done" }) } }, unproven],
				["copies of a close do not close", { read: read(mine, done, { ...done, url: `${url}#issuecomment-13810`, createdAt: at(14) }), record: ownRecord,
					others: { [doneId]: { ...record(doneId, done, holder, { role: "done" }), result: undefined } } }, own],
				["a closed issue cannot support even earlier rival evidence", { read: { ...read(), issue: { ...issue(c, mine), state: "CLOSED" } }, record: ownRecord,
					others: { [cId]: cRecord } }, unproven],
				["a prepared assignment pins null, not the lead's conversation", { read: read(assigned), record: assignment(prepared), expected: { ...assigning, holder: prepared } }, ownAs(prepared)],
				["a prepared expectation cannot credit a started holder", { read: read(assigned), record: assignment(startedHolder), expected: { ...assigning, holder: prepared } }, unproven],
				["a started expectation cannot credit a prepared holder", { read: read(assigned), record: assignment(prepared), expected: { ...assigning, holder: startedHolder } }, unproven],
				["a started holder matches only that exact conversation", { read: read(assigned), record: assignment(startedHolder), expected: { ...assigning, holder: startedHolder } }, ownAs(startedHolder)],
				["assignment's target agent is pinned independently", { read: read(assigned), record: assignment(prepared), expected: { ...assigning, holder: { ...prepared, agentId: "other" } } }, unproven],
				["a take's holder must be its actor", { read: read(mine), record: record(id, mine, rivalHolder), expected: { holder: rivalHolder } }, unproven],
				["invalid holder", { read: read(mine), record: record(id, mine, { ...holder, conversationId: -1 }) }, unproven],
				["a refused dispatch cannot count", { read: read(mine), record: { ...ownRecord, dispatchRefused: true } }, unproven],
				["an unknown own record does not count, even addressed", { read: read(mine), record: { ...ownRecord, state: "unknown" } }, unproven],
				["an unknown competing claim cannot be credited or ignored", { read: read(c, mine), record: ownRecord, others: { [cId]: { ...cRecord, state: "unknown" } } }, unproven],
				["a raw issue view does not attest completeness", { read: issue(mine), record: ownRecord }, unproven],
				["explicit incomplete evidence", { read: { kind: "incomplete", issue: issue(mine) }, record: ownRecord }, unproven],
				["even an attestation needs comment rows", { read: { kind: "complete-ordered", issue: { ...issue(), comments: null } }, record: ownRecord }, unproven],
				["a duplicate address is not two comments", { read: read(mine, { ...later, url: mine.url }), record: ownRecord }, unproven],
				["out of order is never silently sorted", { read: read(mine, c), record: ownRecord, others: { [cId]: cRecord } }, unproven],
				["ties cannot arbitrate even in an attested page", { read: read({ ...c, createdAt: mine.createdAt }, mine), record: ownRecord,
					others: { [cId]: cRecord } }, unproven],
				["a tie anywhere, even between unrelated comments after ours, is unproved", { read: read(mine, release, { ...done, createdAt: release.createdAt }), record: ownRecord }, unproven],
				["unusable time cannot prove the ten-minute rule", { read: read({ ...mine, createdAt: "unknown" }), record: ownRecord }, unproven],
				["a rolled-over date cannot prove order", { read: read({ ...mine, createdAt: "2026-02-29T00:01:00Z" }), record: ownRecord }, unproven],
				// Follow-up of #1377. Winners exactly: a rival's prepared assignment is named with its null conversation, and a
				// defensive loss names its rival beside a winner that is still the claim (an ordinary one ahead of it: three-way above).
				["an ordinary rival's prepared assignment wins with its null conversation", { read: read(c, mine), record: ownRecord,
					others: { [cId]: record(cId, c, { ...rivalHolder, conversationId: null }, { by: person, action: "assign" }) } }, rival(c, { ...rivalHolder, conversationId: null })],
				["a defensive loss of an assignment keeps the prepared claim as its winner", { read: read(x, copyX, assigned), record: record(id, assigned, prepared, assigning),
					expected: { ...assigning, holder: prepared }, others: { [xId]: xRecord } }, defensive(x, cloneHolder, claimAs(prepared))],
				// A page of 100 rows is the most a read can attest.
				["exactly 100 rows can prove own", { read: read(...notes(99), mine), record: ownRecord }, own],
				["101 rows prove nothing", { read: read(...notes(100), mine), record: ownRecord }, unproven],
				// The issue's and every comment's address, even a comment that is not a claim.
				["another issue's address in the read", { read: readAt(url.replace("/issues/7", "/issues/8"), mine), record: ownRecord }, unproven],
				["a pull request's address in the read", { read: readAt(url.replace("/issues/", "/pull/"), mine), record: ownRecord }, unproven],
				["another repository's address in the read", { read: readAt(url.replace(bName, aName), mine), record: ownRecord }, unproven],
				["an issue address with a trailing slash", { read: readAt(`${url}/`, mine), record: ownRecord }, unproven],
				["another issue's number at this issue's address", { read: { kind: "complete-ordered", issue: { ...issue(mine), number: 8 } }, record: ownRecord }, unproven],
				["a later note at another issue's comment address", { read: read(mine, { ...release, body: "A note.", url: onIssue8(13811) }), record: ownRecord }, unproven],
				["a comment id of zero", { read: read(mine, { ...release, body: "A note.", url: `${url}#issuecomment-0` }), record: ownRecord }, unproven],
				["a comment id with a leading zero", { read: read({ ...mine, url: `${url}#issuecomment-013800` }), record: { ...ownRecord, result: { url: `${url}#issuecomment-013800` } } }, unproven],
				["a comment address with a query", { read: read(mine, { ...release, body: "A note.", url: `${url}?page=2#issuecomment-13811` }), record: ownRecord }, unproven],
				["a later row with no text", { read: readAt(url, mine, { url: `${url}#issuecomment-13811`, createdAt: at(12) }), record: ownRecord }, unproven],
				// A marker: our comment's edited to another claim's (the record's own text is checked with the evidence above).
				["our comment's marker edited to another claim's", { read: read({ ...mine, body: mine.body.replace(id, cId) }), record: ownRecord }, unproven],
				// Seen lists, pinned and recorded, and a rival's: each whole and exact, or nothing is proved.
				["a pinned seen that is not a list", { read: read(mine), record: ownRecord, expected: { seen: x.url } }, unproven],
				["a seen list repeating an address", { read: read(mine), record: record(id, mine, holder, { seen: [x.url, x.url] }), expected: { seen: [x.url, x.url] } }, unproven],
				["a seen list naming another issue's comment", { read: read(mine), record: record(id, mine, holder, { seen: [onIssue8(13802)] }), expected: { seen: [onIssue8(13802)] } }, unproven],
				["a seen list naming the issue, not a comment", { read: read(mine), record: record(id, mine, holder, { seen: [url] }), expected: { seen: [url] } }, unproven],
				["a seen list in another order", { read: read(x, copyX, mine), record: record(id, mine, holder, { seen }), expected: { seen: [copyX.url, x.url] }, others: { [xId]: xRecord } }, unproven],
				["a rival take with an invalid seen list is neither weighed nor ignored", { read: read(c, mine), record: ownRecord,
					others: { [cId]: record(cId, c, rivalHolder, { seen: [x.url, x.url] }) } }, unproven],
				// Holders: an assignment's is checked by its shape alone, as is a rival's or a release's.
				["an assigned holder with no agent", assignedTo({ agentId: "", conversationId: null }), unproven],
				["an assigned holder in conversation 0", assignedTo({ ...holder, conversationId: 0 }), unproven],
				["an assigned holder in a fractional conversation", assignedTo({ ...holder, conversationId: 1.5 }), unproven],
				["an assigned holder past the safe integers", assignedTo({ ...holder, conversationId: Number.MAX_SAFE_INTEGER + 1 }), unproven],
				["no pinned holder at all", { ...assignedTo(prepared), expected: { ...assigning, holder: null } }, unproven],
				["a rival with an invalid holder is neither weighed nor ignored", { read: read(c, mine), record: ownRecord,
					others: { [cId]: record(cId, c, { ...rivalHolder, conversationId: 0 }, { seen: [] }) } }, unproven],
				["a later release with an invalid holder", { read: read(mine, release), record: ownRecord,
					others: { [releaseId]: record(releaseId, release, { agentId: "", conversationId: 92 }, { role: "release" }) } }, unproven],
				// Time: the ten-minute rule at its exact edge, a rival seen and one not, and times only as GitHub writes them.
				["a seen rival exactly ten minutes before does not hold", { read: read(c, shifted(c, tenMinutes)), record: record(id, shifted(c, tenMinutes), holder, { seen: [c.url] }),
					expected: { seen: [c.url] }, others: { [cId]: cRecord } }, own],
				["a seen rival a millisecond under ten minutes before holds", { read: read(c, shifted(c, tenMinutes - 1)), record: record(id, shifted(c, tenMinutes - 1), holder, { seen: [c.url] }),
					expected: { seen: [c.url] }, others: { [cId]: cRecord } }, rival(c, rivalHolder)],
				["an unseen rival holds however long before", { read: read(c, shifted(c, tenMinutes)), record: record(id, shifted(c, tenMinutes), holder), others: { [cId]: cRecord } }, rival(c, rivalHolder)],
				["a seen defensive copy exactly ten minutes before does not hold", { read: read(x, copyX, shifted(x, tenMinutes)), record: record(id, shifted(x, tenMinutes), holder, { seen }),
					expected: { seen }, others: { [xId]: xRecord } }, own],
				["a seen defensive copy a millisecond under ten minutes before is a defensive loss", { read: read(x, copyX, shifted(x, tenMinutes - 1)),
					record: record(id, shifted(x, tenMinutes - 1), holder, { seen }), expected: { seen }, others: { [xId]: xRecord } }, defensive(x, cloneHolder)],
				["a millisecond apart is in order", { read: read(mine, { ...shifted(mine, 1), body: "A note.", url: `${url}#issuecomment-13811` }), record: ownRecord }, own],
				["four fractional digits are not GitHub's time", { read: read({ ...mine, createdAt: "2026-01-01T00:11:00.0001Z" }), record: ownRecord }, unproven],
				["an offset in place of Z is not GitHub's time", { read: read({ ...mine, createdAt: "2026-01-01T00:11:00+00:00" }), record: ownRecord }, unproven],
				// P4e4: the same race on a decoded reply, which attests completeness and order and arbitrates nothing itself.
				["decoded exact claim still holds", { wire: wire(mine), pins, record: ownRecord }, own],
				["decoded earlier rival still wins", { wire: wire(c, mine), pins, record: ownRecord, others: { [cId]: cRecord } }, rival(c, rivalHolder)],
				["decoded ties cannot arbitrate even with a known earlier rival", { wire: wire({ ...c, createdAt: mine.createdAt }, mine), pins,
					record: ownRecord, others: { [cId]: cRecord } }, unproven],
				["two exact copies are still ambiguous after successful decoding", { wire: wire(mine, { ...copyMine, createdAt: at(12) }), pins,
					record: unaddressed }, unproven],
			] as const;
			const before = await bEntry(), start = started(), expected = { number, by, action: "take", holder, seen: [] };
			const answers = JSON.parse(String(await writeResult("issue.comment", { expected, cases: cases.map(([, input]) => input) }, seed, "claim-race")));
			assert.equal(answers.length, cases.length);
			for (const [i, [name, , answer]] of cases.entries()) assert.deepEqual(answers[i], answer, name);
			assert.equal(started(), start, "arbitration runs no gh commands");
			assert.deepEqual(await bEntry(), before, "the committed ledger is unchanged outside fixture seeding");
			step("a checked claim arbitrates only complete ordered evidence for its exact claim, with ordinary rivals ahead of defensive copies and no new rival from a later change");

			// P4e4: give the pure decoder the untrusted object directly so we can inspect and mutate both graphs.
			const privateUrl = `${import.meta.resolve("../src/github.ts")}?claim-race-read`;
			const expose = registerHooks({ load(url, options, next) {
				if (url !== privateUrl) return next(url, options);
				return { format: "module-typescript", shortCircuit: true, source: `${readFileSync(new URL(url.replace(/\?.*$/, "")), "utf8")}\nexport { checkedWrites };` };
			} });
			const { claimRaceRead: decode } = (await import(privateUrl).finally(() => expose.deregister())).checkedWrites;
			const [owner, name] = bName.split("/"), target = { repository: { owner: owner!, name: name! }, number, ...pins };
			assert.deepEqual(decode(wire(), target), pinned(), "an explicitly complete empty connection");
			for (const badPins of [
				{}, { repositoryNodeId: pins.repositoryNodeId }, { issueNodeId: pins.issueNodeId },
				{ ...pins, repositoryNodeId: "" }, { ...pins, issueNodeId: " " }, { ...pins, issueNodeId: 7 },
				{ ...pins, issueNodeId: pins.repositoryNodeId }, { ...pins, repositoryNodeId: "a-different-repository" },
				{ ...pins, issueNodeId: "a-different-issue" },
			]) assert.equal(decode(wire(mine), { repository: target.repository, number, ...badPins }), undefined, JSON.stringify(badPins));
			for (const badNumber of [0, -1, 7.5, "7", 8, Number.MAX_SAFE_INTEGER + 1]) {
				assert.equal(decode(wire(mine), { ...target, number: badNumber }), undefined, String(badNumber));
			}

			const raw = { ...c, body: " \r\n**raw** & <quoted>\r\n ", createdAt: "2024-02-29T23:59:59.9Z" };
			const seconds = { ...mine, createdAt: mine.createdAt.replace(".000Z", "Z") };
			const original = { ...wire(raw, seconds), errors: [] };
			const repo = original.data.repository, originalIssue = repo.issue, connection = originalIssue.comments;
			Object.assign(repo, { description: "not in evidence" });
			Object.assign(originalIssue, { title: "not in evidence" });
			Object.assign(connection.nodes[0]!, { author: { login: "not in evidence" } });
			const decoded = decode(original, target);
			assert.deepEqual(decoded, pinned(raw, seconds), "pins and the reducer's fields, in server order and without normalizing body or time");
			for (const part of [decoded, decoded.pins, decoded.issue, decoded.issue.comments, ...decoded.issue.comments]) assert.ok(Object.isFrozen(part));
			assert.notStrictEqual(decoded.issue.comments[0], connection.nodes[0]);
			Object.assign(connection.nodes[0]!, { body: "edited", createdAt: at(60), url: mine.url });
			connection.nodes.reverse().pop();
			connection.pageInfo.hasNextPage = true;
			originalIssue.state = "CLOSED";
			repo.id = "redirected";
			assert.deepEqual(decoded, pinned(raw, seconds), "edits to the wire graph cannot change decoded evidence");
			assert.equal(decode(original, target), undefined, "a new read of those edited values is not proved");

			for (const malformed of [undefined, null, [], "not an envelope", {}, { data: null }, { data: { repository: null } }]) {
				assert.equal(decode(malformed, target), undefined, JSON.stringify(malformed));
			}
			for (const errors of [null, {}, "", [{ message: "partial data" }]]) {
				assert.equal(decode({ ...wire(mine), errors }, target), undefined, `errors: ${JSON.stringify(errors)}`);
			}
			for (const fields of [
				{ __typename: undefined }, { __typename: "Organization" }, { id: undefined }, { id: 7 }, { id: "other" },
				{ nameWithOwner: undefined }, { nameWithOwner: bName.toUpperCase() }, { nameWithOwner: aName }, { issue: null },
			]) {
				const candidate = wire(mine);
				Object.assign(candidate.data.repository, fields);
				assert.equal(decode(candidate, target), undefined, `repository: ${JSON.stringify(fields)}`);
			}
			const noncanonicalIssues = [url.replace(bName, aName), url.replace(bName, bName.toUpperCase()), url.replace("/issues/", "/pull/"),
				url.replace("/7", "/07"), `${url}/`, `${url}?x=1`, `${url}#anything`, ` ${url}`, url.replace("https:", "http:"),
				url.replace("github.com", "github.com.example"), url.replace("github.com", "user@github.com"),
				url.replace("github.com", "github.com:443"), url.replace("/issues/", "/path/../issues/")];
			for (const fields of [
				{ __typename: undefined }, { __typename: "PullRequest" }, { number: "7" }, { number: 8 }, { number: undefined },
				{ id: undefined }, { id: "other" }, { url: undefined }, { state: "open" }, { state: "CLOSED" }, { state: undefined },
				{ comments: null }, ...noncanonicalIssues.map((url) => ({ url })),
			]) {
				const candidate = wire(mine);
				Object.assign(candidate.data.repository.issue, fields);
				assert.equal(decode(candidate, target), undefined, `issue: ${JSON.stringify(fields)}`);
			}
			for (const fields of [
				{ nodes: undefined }, { nodes: { 0: mine, length: 1 } }, { nodes: [null] }, { nodes: Array(1) },
				{ totalCount: undefined }, { totalCount: "1" }, { totalCount: 0 }, { totalCount: 1.5 }, { totalCount: 2 },
				{ pageInfo: null }, { pageInfo: { hasNextPage: false } }, { pageInfo: { hasPreviousPage: false } },
				{ pageInfo: { hasNextPage: false, hasPreviousPage: true } }, { pageInfo: { hasNextPage: 0, hasPreviousPage: false } },
			]) {
				const candidate = wire(mine);
				Object.assign(candidate.data.repository.issue.comments, fields);
				assert.equal(decode(candidate, target), undefined, `connection: ${JSON.stringify(fields)}`);
			}
			const invalidTimes = [undefined, null, 1, "2026-01-01", "2026-01-01 00:01:00Z", "2026-01-01T00:01:00",
				"2026-01-01T00:01:00z", "2026-01-01T00:01:00+00:00", "2026-01-01T00:01:00.0001Z", "2026-01-01T00:01:00Z\n",
				"2026-02-29T00:01:00Z", "2026-01-01T24:00:00Z", "2026-01-01T00:00:60Z"];
			for (const fields of [
				{ id: undefined }, { id: "" }, { id: " " }, { id: 123 }, { id: pins.issueNodeId }, { id: "IC_0" },
				{ url: undefined }, { url: mine.url.replace(/-\d+$/, "-0") }, { url: `${mine.url}\n` }, { url: c.url },
				...noncanonicalIssues.map((url) => ({ url: `${url}#issuecomment-13800` })), { url: mine.url.replace("/7#", "/8#") },
				{ body: undefined }, { body: null }, { body: [mine.body] }, ...invalidTimes.map((createdAt) => ({ createdAt })),
			]) {
				const candidate = wire(c, mine);
				Object.assign(candidate.data.repository.issue.comments.nodes[1]!, fields);
				assert.equal(decode(candidate, target), undefined, `comment: ${JSON.stringify(fields)}`);
			}
			assert.equal(decode(wire(mine, c), target), undefined, "a reversed page is not sorted");
			assert.equal(decode(wire({ ...c, createdAt: mine.createdAt.replace(".000Z", "Z") }, mine), target), undefined,
				"the same instant, in different valid UTC spellings, is still a tie");
			const many = Array.from({ length: 101 }, (_, i) => ({ url: `${url}#issuecomment-${1000 - i}`, body: "",
				createdAt: `2026-01-01T00:00:00.${String(i).padStart(3, "0")}Z` }));
			const full = wire(...many.slice(0, 100)), fullPage = full.data.repository.issue.comments;
			assert.deepEqual(decode(full, target), pinned(...many.slice(0, 100)), "a full page with both ends proved, even when URL ids descend");
			fullPage.pageInfo.hasNextPage = true;
			assert.equal(decode(full, target), undefined, "a full page visibly cut off");
			fullPage.pageInfo.hasNextPage = false;
			fullPage.totalCount = 101;
			assert.equal(decode(full, target), undefined, "a full page with more rows than it returned, despite pageInfo");
			assert.equal(decode(wire(...many), target), undefined, "more than the fixed query's maximum, even with matching count");
			assert.equal(started(), start, "decoding runs no gh commands");
			step("a fixed query response proves only an exact pinned open issue's complete, strictly ordered visible comment page");
		}

		{
			// A checked finish's or close's deciding read (P4d4), in the writer's process: nothing in the engine calls it yet. Its
			// own steps, where a run has any, are posted first by the real step runner of the task's call, so the ids the read
			// looks for (`closingOwnOf`) are checked against those the runner recorded, not stand-ins as P4d3's tests use.
			type Decided = { kind?: string; state?: string; holder?: string | null; heldAtClose?: string | null; claims?: { comment: boolean; labels: boolean; close: boolean }; frozen?: boolean; checks: number;
				ids?: { origin: unknown; call: string | null; steps: Record<string, string | null> } | null; refused?: string; labels?: string; closed?: string };
			const worker = { kind: "agent" as const, agentId: "worker-b", conversationId: 92 }, other = { kind: "agent" as const, agentId: "worker-c", conversationId: 93 };
			const finish = { action: "finish", as: "done", text: "Shipped." }, dropping = { action: "close", as: "dropped", text: "Not needed." }, lead = { by: other, role: { lead: true } };
			const decide = async (runs: object[]) => JSON.parse(String(await writeResult("issue.comment", { runs: runs.map((run) => ({ by: worker, asked: finish, ...run })) }, "closing-read", "closing-read"))) as Decided[];
			const newTask = () => commit((tx) => tx.createTask(task, null, { ownership: { kind: "conversation" }, conversationId }));
			const ran = (since: number) => calls().slice(since).map(({ args }) => args);
			const sent = (since: number) => ran(since).filter((args) => ["comment", "edit", "create", "close", "reopen"].includes(args[1]!)).map((args) => args[1]);
			const views = (since: number) => ran(since).filter((args) => args[1] === "view").length;
			const bSaved = JSON.stringify(repos()[bName]), aSaved = JSON.stringify(repos()[aName]);
			const ledger = new Set(Object.keys((await bEntry())!.intents)), aLedger = (await journal()).lists?.[aList];
			const projectName = (await resolve(bList)).target.project.name;
			const issueOf = (whole: { repos: Record<string, Repo> }) => whole.repos[bName]!.issues.find((one: { number: number }) => one.number === 7);
			const line = `*From an agent that was deleted, an agent of the pi² project “${projectName}”.*\n\n`;
			const takeOf = (seed: string, by: typeof worker, n: number) => {
				const id = intentId(seed, "claim"), body = `${line}Taken by an agent that was deleted, in conversation ${by.conversationId}.\n\n<!-- pi2:${id} -->`, url = `https://github.com/${bName}/issues/7#issuecomment-${n}`;
				return { id, by, body, url };
			};
			const seedTake = ({ id, by, body, url }: ReturnType<typeof takeOf>) => seedLedger((entry) => {
				entry.intents[id] = { id, action: "issue.comment", args: { number: 7, body, role: "take", by, holder: { agentId: by.agentId, conversationId: by.conversationId } }, at: 1, state: "done", result: { url }, origin: bOrigin, settled: 1e9 };
			});
			const took = takeOf("closing-take", worker, 7201);
			await seedTake(took);
			// #7 held by worker-b: open and in progress (`null`), or closed with the reason given, `absent` for none given at all.
			const reset = (reason: unknown = null) => changeStandIn((whole) => {
				const one = issueOf(whole), open = reason === null;
				Object.assign(one, { state: open ? "OPEN" : "CLOSED", stateReason: open || reason === "absent" ? null : reason, closedAt: open ? null : "2026-01-02T00:00:00Z",
					labels: (open ? ["bug", "agent", "in progress"] : ["bug", "agent"]).map((name) => ({ name })), comments: [{ body: took.body, createdAt: "2026-01-01T00:00:00Z", url: took.url }] });
				if (reason === "absent") delete one.stateReason;
			});
			const everyLabel = ["agent", "bug", "backlog", "in progress", "waiting", "blocked", "tier 1", "tier 2", "tier 3", "tier 4"].map((name) => ({ name, color: "ededed", description: "Theirs" }));
			changeStandIn((whole) => { whole.repos[bName].labels = everyLabel; });
			const none = { comment: false, labels: false, close: false };
			const decided = (kind: string, state: string, holder: string | null, heldAtClose: string | null = null, claims = none) => ({ kind, state, holder, heldAtClose, claims, frozen: true, checks: 2 });
			const shown = ({ ids: _ids, ...rest }: Decided) => rest;
			const holderOnly = "Only the holder can finish #7. Tell the orchestrator in your report.", leadOnly = "Only this list's lead can close its work. Tell it in your report.";
			const unconfirmed = (what: string) => `pi² could not tell whether GitHub took this (${what} #7). Look at the repository before trying again.`;
			const unread = "#7 was closed on GitHub for a reason pi² cannot read. Show it to see where it stands.";
			const first = calls().length;

			reset();
			let from = calls().length;
			const [holder, own, rival, foreign] = [await newTask(), await newTask(), await newTask(), await newTask()];
			let out = await decide([{ task: holder, seed: "closing-holder" }, lead, { ...lead, asked: dropping }, { by: "person", asked: dropping }, { asked: dropping }, { by: "person" },
				{ deny: 1 }, { role: { lead: "yes" } }, { asked: { action: "finish", as: "dropped" } }, { number: 0 }]);
			assert.deepEqual(out.map(shown), [decided("fresh", "in_progress", "worker-b"), { refused: holderOnly, checks: 2 }, decided("fresh", "in_progress", "worker-b"), decided("fresh", "in_progress", "worker-b"),
				{ refused: leadOnly, checks: 1 }, { refused: "The person cannot use finish. Ask the agent holding the work, or use release or close.", checks: 0 },
				{ refused: "not public: not this list's lead", checks: 1 }, { refused: `Unknown list: ${bList}`, checks: 1 },
				{ refused: "A closing finishes as done, or closes as done or dropped.", checks: 0 }, { refused: "Unknown work item: #0", checks: 0 }]);
			assert.deepEqual([sent(from), views(from)], [[], 4], "read once each where the role allows it, and nothing written");
			step("a checked closing's read: the holder finishes an open #7, the lead and the person close it; the lead finishes nothing it does not hold, an agent not the lead closes and reads nothing, and the person finishes nothing");

			reset("COMPLETED");
			from = calls().length;
			out = await decide([{}, lead, { ...lead, asked: dropping }]);
			assert.deepEqual(out.map(shown), [decided("fresh", "done", null, "worker-b"), { refused: holderOnly, checks: 2 }, { refused: "#7 is done. Reopen it first.", checks: 2 }]);
			for (const reason of ["completed", null, "absent", "UNKNOWN", "DUPLICATE", "duplicate", 1]) {
				reset(reason ?? "absent");
				if (reason === null) changeStandIn((whole) => { issueOf(whole).stateReason = null; });
				out = await decide([{}, { ...lead, asked: dropping }]);
				assert.deepEqual(out.map(shown), reason === "completed" ? [decided("fresh", "done", null, "worker-b"), { refused: "#7 is done. Reopen it first.", checks: 2 }] : [{ refused: unread, checks: 1 }, { refused: unread, checks: 1 }],
					`closed with the reason ${String(reason)}`);
			}
			reset("NOT_PLANNED");
			out = await decide([{}]);
			assert.deepEqual(out.map(shown), [{ refused: "#7 is dropped. Reopen it first.", checks: 2 }]);
			assert.deepEqual(sent(from), [], "nothing written");
			step("a merge-closed #7 is its holder's alone to finish, and only on a positive COMPLETED: a reason missing, unknown, malformed or DUPLICATE grants no hold at close, and NOT_PLANNED none either");

			reset();
			from = calls().length;
			const mine = { task: own, seed: "closing-own" };
			out = await decide([{ ...mine, post: ["comment"] }, mine, { ...mine, post: ["labels", "close"] }, mine, { ...mine, by: other }, { ...mine, ...lead, asked: dropping }, { ...mine, asked: { ...finish, text: "Other words." } }]);
			const all = { comment: true, labels: true, close: true };
			assert.deepEqual(out.map(shown), [decided("own", "in_progress", "worker-b", null, { ...none, comment: true }), decided("own", "in_progress", "worker-b", null, { ...none, comment: true }),
				decided("own", "in_progress", "worker-b", null, all), decided("own", "in_progress", "worker-b", null, all),
				{ refused: unconfirmed("finishing"), checks: 1 }, { refused: unconfirmed("closing"), checks: 1 }, { refused: unconfirmed("finishing"), checks: 1 }]);
			assert.deepEqual([sent(from), issueOf({ repos: repos() }).state, issueOf({ repos: repos() }).stateReason], [["comment", "edit", "close"], "CLOSED", "COMPLETED"], "only the runner's own steps wrote, each once");
			// The ids the read looks for are those the step runner recorded its steps under, on this list's ledger, for this call.
			const ownCall = hash(JSON.stringify([top, bList, "closing-own"])), recorded = (await bEntry())!.intents;
			const stepNames = ["done", "labels:closed", "close"] as const;
			assert.deepEqual(out[0]!.ids, { origin: bOrigin, call: ownCall, steps: Object.fromEntries(stepNames.map((name) => [name, intentId("closing-own", name)])) });
			assert.deepEqual(stepNames.map((name) => [recorded[intentId("closing-own", name)]?.action, recorded[intentId("closing-own", name)]?.state, recorded[intentId("closing-own", name)]?.args.call, recorded[intentId("closing-own", name)]?.origin]),
				[["issue.comment", "done", ownCall, bOrigin], ["issue.labels", "done", ownCall, bOrigin], ["issue.close", "done", ownCall, bOrigin]]);
			step("a holder's finish run again reads its own Done, labels and close, recorded by the real step runner under the ids closingOwnOf gives, as the open, held #7 they changed; another actor, action or words proves nothing");

			from = calls().length;
			changeStandIn((whole) => { issueOf(whole).stateReason = "DUPLICATE"; });
			out = await decide([mine, { ...mine, list: aList }, { task: own, seed: "closing-own-again" }]);
			assert.deepEqual(out.map(shown), [{ refused: unconfirmed("finishing"), checks: 1 }, { refused: `Unknown list: ${aList}`, checks: 1 }, { refused: `Unknown list: ${bList}`, checks: 1 }]);
			assert.deepEqual([sent(from), views(from)], [[], 1], "the claims pinned elsewhere are refused before any read");
			step("its own close found with a reason that proves nothing stops unconfirmed; the call read on another list, or another call of its task, is refused before any read");

			reset();
			from = calls().length;
			const theirs = { task: rival, seed: "closing-rival" }, rivalTake = takeOf("closing-rival-take", other, 7202);
			out = await decide([{ ...theirs, post: ["comment"] }]);
			await seedTake(rivalTake);
			changeStandIn((whole) => { issueOf(whole).comments.push({ body: rivalTake.body, createdAt: "2026-01-03T00:00:00Z", url: rivalTake.url }); });
			out = [...out, ...await decide([theirs, {}, { by: other }])];
			assert.deepEqual(out.map(shown), [decided("own", "in_progress", "worker-b", null, { ...none, comment: true }), { refused: unconfirmed("finishing"), checks: 1 },
				{ refused: holderOnly, checks: 2 }, decided("fresh", "in_progress", "worker-c")]);
			assert.deepEqual(sent(from), ["comment"]);
			step("a rival's take after its own Done restores nothing: the finish run again stops unconfirmed, and read fresh, as every read reads it, the rival holds #7 and the old holder finishes nothing");

			reset();
			from = calls().length;
			out = await decide([{ task: foreign, seed: "closing-foreign", post: ["note"] }]);
			assert.deepEqual(out.map(shown), [{ refused: unconfirmed("commenting on"), checks: 1 }]);
			assert.deepEqual([sent(from), views(from)], [["comment"], 0], "the note alone, and no read");
			step("a call that claimed another action's step, run again as a finish, stops unconfirmed before any read");

			assert.equal(calls().slice(first).filter(({ args }) => ["comment", "edit", "close", "reopen", "create"].includes(args[1]!)).length, 5, "the read wrote nothing: only the runner's own steps did");

			// The closing's first step (P4d5): its comment alone, after the deciding read, by the real step runner. Each `decide`
			// is a writer process of its own, so a call decided again is one run again after a restart.
			const commented = { ...none, comment: true }, mayHave = "GitHub may have taken the closing comment on #7 already. Check the issue before trying again.";
			const commentsNow = () => issueOf({ repos: repos() }).comments as { body: string; url: string }[];
			const intentNow = async (seed: string, name = "done") => (await bEntry())!.intents[intentId(seed, name)];
			const callOf = (seed: string) => hash(JSON.stringify([top, bList, seed]));
			const [firstCall, closeCall, lostCall, goneCall, rivalFirst, admitCall, sendCall, laterCall, labelsCall, movedCall] = [await newTask(), await newTask(), await newTask(), await newTask(), await newTask(), await newTask(), await newTask(), await newTask(), await newTask(), await newTask()];

			reset();
			from = calls().length;
			const firstRun = { task: firstCall, seed: "closing-first", op: "comment" };
			out = await decide([firstRun, firstRun, { op: "comment", by: other, asked: { action: "close", as: "done" } }]);
			assert.deepEqual(out.map(shown), [{ ...decided("fresh", "in_progress", "worker-b", null, commented), checks: 4 }, decided("own", "in_progress", "worker-b", null, commented), { refused: leadOnly, checks: 1 }]);
			assert.deepEqual([sent(from), views(from)], [["comment"], 2], "sent once, observed from its record when the call ran again, and a close by an agent not the lead reads nothing");
			const firstBody = `${line}**Done.** Shipped.\n\n<!-- pi2:${intentId("closing-first", "done")} -->`, firstIntent = (await intentNow("closing-first"))!;
			assert.equal(commentsNow().at(-1)!.body, firstBody, "the flat path's words, the line naming the agent and the step's own marker");
			assert.deepEqual([firstIntent.action, firstIntent.state, firstIntent.origin, firstIntent.args, (firstIntent.result as { url?: string }).url],
				["issue.comment", "done", bOrigin, { number: 7, role: "done", action: "finish", by: worker, body: firstBody, summary: "commenting on #7", call: callOf("closing-first") }, commentsNow().at(-1)!.url]);
			assert.deepEqual(Object.values((await journal()).lists?.[bList]?.intents ?? {}).filter((one) => one.args.call === callOf("closing-first")).map((one) => one.id), [intentId("closing-first", "done")], "the comment alone: no labels, no close");
			from = calls().length;
			out = await decide([{ task: firstCall, seed: "closing-first" }, firstRun, { ...firstRun, asked: { ...finish, text: "Other words." } }, { ...firstRun, by: other }, { ...firstRun, ...lead, asked: dropping }]);
			assert.deepEqual(out.map(shown), [decided("own", "in_progress", "worker-b", null, commented), decided("own", "in_progress", "worker-b", null, commented),
				{ refused: unconfirmed("finishing"), checks: 1 }, { refused: unconfirmed("finishing"), checks: 1 }, { refused: unconfirmed("closing"), checks: 1 }]);
			assert.deepEqual(out[0]!.ids!.steps.done, intentId("closing-first", "done"));
			assert.deepEqual([sent(from), views(from)], [[], 5], "run again after a restart: the read takes its own real step back, and nothing is sent again, in its own words or others");
			step("a checked closing's first step posts the holder's Done once, recorded exactly as the deciding read takes it back as its own, and run again, by the same call or after a restart, only observes it");

			reset();
			from = calls().length;
			const closeRun = { task: closeCall, seed: "closing-lead", op: "comment", ...lead, asked: { action: "close", as: "done" } };
			out = await decide([closeRun]);
			const leadBody = commentsNow().at(-1)!.body;
			// Run again after a restart, the deciding read takes the lead's own close back.
			out = [...out, ...await decide([{ ...closeRun, op: undefined }])];
			reset();
			out = [...out, ...await decide([{ by: "person", asked: dropping, op: "comment" }])];
			assert.deepEqual(out.map(shown), [{ ...decided("fresh", "in_progress", "worker-b", null, commented), checks: 4 }, decided("own", "in_progress", "worker-b", null, commented),
				{ ...decided("fresh", "in_progress", "worker-b", null, commented), checks: 4 }]);
			const personBody = commentsNow().at(-1)!.body;
			assert.equal(leadBody, `${line}**Done.**\n\n<!-- pi2:${intentId("closing-lead", "done")} -->`);
			assert.match(personBody!, /^\*\*Dropped\.\*\* Not needed\.\n\n<!-- pi2:[0-9a-f]{16} -->$/, "the person's, with no line naming an agent");
			assert.deepEqual((await intentNow("closing-lead"))!.args, { number: 7, role: "done", action: "close", by: other, body: leadBody, summary: "commenting on #7", call: callOf("closing-lead") });
			const personIntent = Object.values((await journal()).lists![bList]!.intents).find((one) => one.args.body === personBody)!;
			assert.deepEqual([personIntent.args.role, personIntent.args.action, personIntent.args.by], ["dropped", "close", { kind: "person" }]);
			assert.deepEqual(sent(from), ["comment", "comment"]);
			step("the lead's close as done and the person's as dropped post their own words, with the role, action and actor the deciding read takes back");

			reset();
			from = calls().length;
			const lostRun = { task: lostCall, seed: "closing-lost", op: "comment" };
			out = await decide([{ ...lostRun, after: { on: "comment" } }]);
			assert.deepEqual(out.map(shown), [{ refused: mayHave, checks: 4 }], "in fixed words, with nothing of what failed");
			const lostComment = await intentNow("closing-lost");
			assert.deepEqual([commentsNow().length, lostComment?.state, lostComment?.dispatchEligible, lostComment?.dispatchRefused], [2, "pending", true, undefined], "GitHub took it, its answer lost");
			out = await decide([lostRun]);
			assert.deepEqual(out.map(shown), [decided("own", "in_progress", "worker-b", null, commented)]);
			assert.deepEqual([sent(from), commentsNow().length, (await intentNow("closing-lost"))?.state], [["comment"], 2, "done"], "found by its own words after the restart, never sent again");

			reset();
			from = calls().length;
			const goneRun = { task: goneCall, seed: "closing-gone", op: "comment" };
			out = await decide([{ ...goneRun, after: { on: "comment" } }]);
			changeStandIn((whole) => { issueOf(whole).comments.pop(); });
			out = [...out, ...await decide([goneRun, goneRun])];
			assert.deepEqual(out.map(shown), [{ refused: mayHave, checks: 4 }, { refused: unconfirmed("finishing"), checks: 1 }, { refused: unconfirmed("finishing"), checks: 1 }]);
			assert.deepEqual([sent(from), (await intentNow("closing-gone"))?.state], [["comment"], "pending"], "a comment in doubt is never sent again, nor recovered blind");
			step("a closing comment whose answer was lost is found when its call runs again, and never sent again; one not found stops unconfirmed");

			reset();
			from = calls().length;
			const rivalRun = { task: rivalFirst, seed: "closing-rival-first", op: "comment" }, theirTake = takeOf("closing-rival-first-take", other, 7203);
			out = await decide([{ ...rivalRun, after: { on: "comment" } }]);
			await seedTake(theirTake);
			changeStandIn((whole) => { issueOf(whole).comments.push({ body: theirTake.body, createdAt: "2026-01-03T00:00:00Z", url: theirTake.url }); });
			out = [...out, ...await decide([rivalRun, { op: "comment" }])];
			assert.deepEqual(out.map(shown), [{ refused: mayHave, checks: 4 }, { refused: unconfirmed("finishing"), checks: 1 }, { refused: holderOnly, checks: 2 }]);
			assert.deepEqual(sent(from), ["comment"]);
			reset();
			changeStandIn((whole) => { issueOf(whole).comments = [{ body: theirTake.body, createdAt: "2026-01-03T00:00:00Z", url: theirTake.url }]; });
			out = await decide([{ op: "comment" }]);
			assert.deepEqual(out.map(shown), [{ refused: holderOnly, checks: 2 }]);
			assert.deepEqual(sent(from), ["comment"], "a rival holding it before sends nothing");
			step("a rival's take after a closing comment in doubt restores nothing and sends nothing again; a rival holding it first refuses the old holder's finish before anything is sent");

			reset();
			from = calls().length;
			const admitRun = { task: admitCall, seed: "closing-admit", op: "comment" }, sendRun = { task: sendCall, seed: "closing-send", op: "comment" };
			out = await decide([{ ...admitRun, deny: 3 }, { ...admitRun, rebind: 3 }, { ...sendRun, deny: 4 }, sendRun]);
			assert.deepEqual(out.map(shown), [{ refused: "not public: not this list's lead", checks: 3 }, { refused: `Unknown list: ${bList}`, checks: 3 }, { refused: mayHave, checks: 4 }, { refused: unconfirmed("finishing"), checks: 1 }]);
			assert.deepEqual([sent(from), await intentNow("closing-admit"), (await intentNow("closing-send"))?.state], [[], undefined, "unknown"], "refused at its admission, nothing claimed; refused before its send, never sent");
			out = await decide([admitRun, { ...sendRun, rebind: 1 }]);
			assert.deepEqual(out.map(shown), [{ ...decided("fresh", "in_progress", "worker-b", null, commented), checks: 4 }, { refused: `Unknown list: ${bList}`, checks: 1 }]);
			assert.deepEqual(sent(from), ["comment"], "the call refused at its admission claimed nothing, so it may post once later");
			step("the owner's role and the list's binding are checked live at the comment's first admission and again before its send: refused there, nothing is sent, and a refusal at the send is never sent after");

			reset();
			from = calls().length;
			const laterRun = { task: laterCall, seed: "closing-later", op: "comment" };
			out = await decide([{ ...laterRun, then: "raw", deny: 5 }]);
			reset();
			out = [...out, ...await decide([{ task: labelsCall, seed: "closing-labels", op: "comment", then: "labels" }])];
			assert.deepEqual(out.map(shown), [{ ...decided("fresh", "in_progress", "worker-b", null, commented), checks: 5, then: "refused: not public: not this list's lead" },
				{ ...decided("fresh", "in_progress", "worker-b", null, commented), checks: 6, then: "changed" }]);
			assert.deepEqual([sent(from), await intentNow("closing-later", "labels:closed")], [["comment", "comment", "edit"], undefined], "a later step asking no proof of its own is still refused by the role as it is now, with nothing sent");
			out = await decide([{ task: labelsCall, seed: "closing-labels" }]);
			assert.deepEqual(out.map(shown), [decided("own", "in_progress", "worker-b", null, { ...commented, labels: true })]);
			reset();
			const movedRun = { task: movedCall, seed: "closing-moved", op: "comment" };
			try { out = await decide([{ ...movedRun, after: { on: "comment", drift: true }, then: "labels" }]); }
			finally { await setTeam((row) => { row.list = bRepo; }); }
			assert.deepEqual(out.map(shown), [{ ...decided("fresh", "in_progress", "worker-b", null, commented), checks: 4, then: `refused: Unknown list: ${bList}` }]);
			assert.deepEqual(sent(from), ["comment", "comment", "edit", "comment"], "GitHub took the comment; the list bound otherwise since, the next step sends nothing");
			step("the step a closing's comment answers goes on with the same call, and every later step proves the role and the binding again as they are then");

			// The closing's status labels (P4d6): after its comment alone, through the step it answers, by the real step runner.
			const partly = (labels: "none" | "may") => labels === "none" ? "GitHub took the closing comment on #7, but pi² did not change its labels. Check the issue before trying again."
				: "GitHub took the closing comment on #7, and may have taken its labels already. Check the issue before trying again.";
			const labelsNow = () => (issueOf({ repos: repos() }).labels as { name: string }[]).map((one) => one.name);
			const unlabelled = { ...commented, labels: true };
			const off = (as: string, remove: string[], seed: string) => ({ number: 7, want: { state: as, tier: "unchanged", extra: [] }, add: [], remove, summary: "labelling #7", call: callOf(seed) });
			const labelsRun = async (seed: string, more: object = {}) => ({ task: await newTask(), seed, op: "labels", ...more });
			const stamp = "2026-01-03T00:00:00Z";

			reset();
			changeStandIn((whole) => { issueOf(whole).labels.push({ name: "tier 2" }); });
			from = calls().length;
			const unlabel = await labelsRun("closing-unlabel");
			out = await decide([unlabel, unlabel]);
			assert.deepEqual(out.map(shown), [{ ...decided("fresh", "in_progress", "worker-b", null, unlabelled), checks: 6, labels: "changed" }, { ...decided("own", "in_progress", "worker-b", null, unlabelled), labels: "changed" }]);
			assert.deepEqual([sent(from), labelsNow()], [["comment", "edit"], ["bug", "agent", "tier 2"]], "the status label alone taken off, once; run again, both observed and nothing sent");
			assert.deepEqual(ran(from).filter((args) => args[1] === "edit" || args[0] === "label"), [["issue", "edit", "7", "--repo", bName, "--remove-label", "in progress"]], "no label read or made");
			assert.deepEqual((await intentNow("closing-unlabel", "labels:closed"))!.args, off("done", ["in progress"], "closing-unlabel"));
			reset("COMPLETED");
			from = calls().length;
			const merged = await labelsRun("closing-merged");
			out = await decide([merged, merged]);
			assert.deepEqual(out.map(shown), [{ ...decided("fresh", "done", null, "worker-b", commented), checks: 4, labels: "unchanged" }, { ...decided("own", "done", null, "worker-b", commented), labels: "unchanged" }]);
			assert.deepEqual([sent(from), await intentNow("closing-merged", "labels:closed")], [["comment"], undefined], "a merge-closed #7 has no status label to take off: nothing admitted, run again or not");
			step("a checked closing takes its status labels off after its comment, once, and nothing else; with none to take off it admits nothing; run again, it only observes");

			reset();
			from = calls().length;
			const drop = await labelsRun("closing-drop", { ...lead, asked: dropping });
			out = await decide([drop, { ...drop, asked: { action: "close", as: "done" } }]);
			reset();
			out = [...out, ...await decide([{ by: "person", asked: dropping, op: "labels" }])];
			assert.deepEqual(out.map(shown), [{ ...decided("fresh", "in_progress", "worker-b", null, unlabelled), checks: 6, labels: "changed" }, { refused: unconfirmed("closing"), checks: 1 },
				{ ...decided("fresh", "in_progress", "worker-b", null, unlabelled), checks: 6, labels: "changed" }]);
			assert.deepEqual((await intentNow("closing-drop", "labels:closed"))!.args, off("dropped", ["in progress"], "closing-drop"));
			const personSaid = commentsNow().at(-1)!.body;
			const intentsNow = Object.values((await journal()).lists![bList]!.intents);
			const personKey = intentsNow.find((one) => one.args.body === personSaid)!.args.call as string;
			assert.match(personSaid, /^\*\*Dropped\.\*\* Not needed\.\n\n<!-- pi2:[0-9a-f]{16} -->$/, "the person's own words, with no line naming an agent");
			assert.deepEqual(intentsNow.filter((one) => one.args.call === personKey).map((one) => [one.action, one.state, one.args.by ?? null, one.args.want ?? null, one.args.remove ?? null]),
				[["issue.comment", "done", { kind: "person" }, null, null], ["issue.labels", "done", null, { state: "dropped", tier: "unchanged", extra: [] }, ["in progress"]]]);
			assert.deepEqual([sent(from), labelsNow()], [["comment", "edit", "comment", "edit"], ["bug", "agent"]]);
			step("the lead's close and the person's, as dropped, take the labels off as dropped; a call that took them off as dropped, asked as done, stops unconfirmed; the person's own comment proves its labels' step, with no task made up for it");

			// Someone changes #7 on GitHub just after the comment: nothing admitted for the labels, and the words say what GitHub holds.
			const rivalOnLabels = takeOf("closing-labels-rival-take", other, 7204);
			await seedTake(rivalOnLabels);
			// Each: what changed, the words, and whether the call run again, deciding afresh from what GitHub shows then, goes on.
			const changedRuns: [object, string, boolean][] = [
				[{ change: { push: { body: rivalOnLabels.body, createdAt: stamp, url: rivalOnLabels.url } } }, `${unconfirmed("finishing")} ${partly("none")}`, false],
				[{ change: { drop: -1 } }, `${unconfirmed("finishing")} ${partly("none")}`, false],
				[{ change: { drop: 0 } }, partly("none"), false],
				[{ change: { set: { labels: [{ name: "bug" }, { name: "agent" }, { name: "waiting" }] } } }, partly("none"), true],
				[{ change: { set: { state: "CLOSED", stateReason: "NOT_PLANNED", closedAt: stamp } } }, partly("none"), false],
				[{ change: { set: { state: "CLOSED", stateReason: "DUPLICATE", closedAt: stamp } } }, `${unconfirmed("finishing")} ${partly("none")}`, false],
				[{ drift: true }, `Unknown list: ${bList} ${partly("none")}`, true],
			];
			for (const [index, [after, refused, again]] of changedRuns.entries()) {
				reset();
				from = calls().length;
				const run = await labelsRun(`closing-changed-${index}`);
				try { out = await decide([{ ...run, after: { on: "comment", ...after } }]); }
				finally { await setTeam((row) => { row.list = bRepo; }); }
				assert.deepEqual(out, [{ refused, checks: 4 }], `changed after the comment: ${JSON.stringify(after)}`);
				assert.deepEqual([sent(from), labelsNow().some((name) => name === "in progress" || name === "waiting"), await intentNow(`closing-changed-${index}`, "labels:closed")], [["comment"], true, undefined],
					`nothing admitted for the labels: ${JSON.stringify(after)}`);
				out = await decide([run]);
				assert.deepEqual([out[0]!.labels ?? "stopped", sent(from)], again ? ["changed", ["comment", "edit"]] : ["stopped", ["comment"]], `run again: ${JSON.stringify([after, out])}`);
			}
			reset();
			from = calls().length;
			out = await decide([{ by: "person", asked: dropping, op: "labels", after: { on: "comment", change: { drop: -1 } } }]);
			assert.deepEqual([out, sent(from), labelsNow().includes("in progress")], [[{ refused: `${unconfirmed("closing")} ${partly("none")}`, checks: 4 }], ["comment"], true], "the person's own comment gone: nothing admitted");
			reset();
			from = calls().length;
			out = await decide([await labelsRun("closing-closed-since", { after: { on: "comment", change: { set: { state: "CLOSED", stateReason: "COMPLETED", closedAt: stamp } } } })]);
			assert.deepEqual(out.map(shown), [{ ...decided("fresh", "in_progress", "worker-b", null, unlabelled), checks: 6, labels: "changed" }]);
			assert.deepEqual([sent(from), labelsNow()], [["comment", "edit"], ["bug", "agent"]], "closed as asked since, by a merge say: its status label still goes");
			step("before a new labels step, its own comment exactly and nothing after it, the same state and holder, or closed since only as asked: a rival's take, the comment gone, the holder or state changed, another reason or one unread, or the list bound otherwise, admit nothing");

			reset();
			from = calls().length;
			const lost = await labelsRun("closing-labels-lost"), gone = await labelsRun("closing-labels-gone");
			out = await decide([{ ...lost, after: { on: "edit" } }]);
			const lostLabels = await intentNow("closing-labels-lost", "labels:closed");
			assert.deepEqual([out.map(shown), labelsNow(), lostLabels?.state, lostLabels?.dispatchEligible, lostLabels?.dispatchRefused],
				[[{ refused: partly("may"), checks: 6 }], ["bug", "agent"], "pending", true, undefined], "GitHub took the labels, their answer lost");
			out = await decide([lost]);
			assert.deepEqual(out.map(shown), [{ ...decided("own", "in_progress", "worker-b", null, unlabelled), labels: "changed" }]);
			assert.deepEqual([sent(from), (await intentNow("closing-labels-lost", "labels:closed"))?.state], [["comment", "edit"], "done"], "found when its call ran again, never sent again");
			reset();
			from = calls().length;
			out = await decide([{ ...gone, after: { on: "edit" } }]);
			changeStandIn((whole) => { issueOf(whole).labels.push({ name: "in progress" }); });
			out = [...out, ...await decide([gone, gone])];
			const inDoubt = `pi² could not tell whether GitHub took this (labelling #7). Look at the repository before trying again. ${partly("may")}`;
			assert.deepEqual(out.map(shown), [{ refused: partly("may"), checks: 6 }, { refused: inDoubt, checks: 2 }, { refused: inDoubt, checks: 2 }]);
			assert.deepEqual([sent(from), labelsNow().filter((name) => name === "in progress").length], [["comment", "edit"], 1], "labels in doubt are never taken off again, nor taken as done");
			reset();
			from = calls().length;
			out = await decide([await labelsRun("closing-closed-first", { post: ["comment", "close"] })]);
			assert.deepEqual(out.map(shown), [{ ...decided("own", "in_progress", "worker-b", null, { ...commented, close: true }), labels: "unchanged" }]);
			assert.deepEqual(sent(from), ["comment", "close"], "a close claimed with no labels claimed: no labels step after the state");
			step("labels whose answer was lost are found when the call runs again, and never sent again; not found, they stop unconfirmed in fixed words; nothing is ever taken off after a claimed close");

			// The closing's state (P4d7): after its comment and labels alone, through the step they answer, by the real step runner.
			const shut = (close: "none" | "may", labels = true) => close === "may" ? "GitHub took the closing comment on #7, and may have closed it already. Check the issue before trying again."
				: `GitHub took the closing comment${labels ? " and the labels" : ""} on #7, but pi² did not close it. Check the issue before trying again.`;
			const stateNow = () => [issueOf({ repos: repos() }).state, issueOf({ repos: repos() }).stateReason ?? null];
			const stateRun = async (seed: string, more: object = {}) => ({ task: await newTask(), seed, op: "state", ...more });
			const closeArgs = (reason: string, state: string, seed: string) => ({ number: 7, reason, was: { state }, summary: "closing #7", call: callOf(seed) });

			reset();
			changeStandIn((whole) => { issueOf(whole).labels.push({ name: "tier 2" }); });
			from = calls().length;
			const closer = await stateRun("closing-state");
			out = await decide([closer, closer, { ...closer, op: "labels" }, { ...closer, op: undefined }]);
			assert.deepEqual(out.map(shown), [{ ...decided("fresh", "in_progress", "worker-b", null, all), checks: 9, labels: "changed", closed: "changed" }, { ...decided("own", "in_progress", "worker-b", null, all), labels: "changed", closed: "changed" },
				{ ...decided("own", "in_progress", "worker-b", null, all), labels: "changed" }, decided("own", "in_progress", "worker-b", null, all)]);
			assert.deepEqual([sent(from), stateNow(), labelsNow()], [["comment", "edit", "close"], ["CLOSED", "COMPLETED"], ["bug", "agent", "tier 2"]], "each step once, in the flat path's order; run again after a restart, every one observed and nothing sent");
			assert.deepEqual(ran(from).filter((args) => args[1] === "close"), [["issue", "close", "7", "--repo", bName, "--reason", "completed"]]);
			assert.deepEqual((await intentNow("closing-state", "close"))!.args, closeArgs("completed", "in_progress", "closing-state"), "the number and reason asked, and `was` alone beside them");
			reset();
			from = calls().length;
			const dropClose = await stateRun("closing-state-drop", { ...lead, asked: dropping });
			out = await decide([dropClose, { ...dropClose, asked: { action: "close", as: "done" } }]);
			reset();
			out = [...out, ...await decide([{ by: "person", asked: dropping, op: "state" }])];
			assert.deepEqual(out.map(shown), [{ ...decided("fresh", "in_progress", "worker-b", null, all), checks: 9, labels: "changed", closed: "changed" }, { refused: unconfirmed("closing"), checks: 1 },
				{ ...decided("fresh", "in_progress", "worker-b", null, all), checks: 9, labels: "changed", closed: "changed" }]);
			assert.deepEqual((await intentNow("closing-state-drop", "close"))!.args, closeArgs("not planned", "in_progress", "closing-state-drop"));
			const personClosed = commentsNow().at(-1)!.body, personCall = Object.values((await journal()).lists![bList]!.intents).find((one) => one.args.body === personClosed)!.args.call as string;
			assert.deepEqual(Object.values((await journal()).lists![bList]!.intents).filter((one) => one.args.call === personCall).map((one) => [one.action, one.state, one.args.reason ?? null, one.args.was ?? null]),
				[["issue.comment", "done", null, null], ["issue.labels", "done", null, null], ["issue.close", "done", "not planned", { state: "in_progress" }]]);
			assert.deepEqual([sent(from), stateNow(), labelsNow()], [["comment", "edit", "close", "comment", "edit", "close"], ["CLOSED", "NOT_PLANNED"], ["bug", "agent"]]);
			step("a checked closing closes its issue after its comment and labels, once, with the reason asked: the holder's finish as completed, the lead's and the person's close as dropped as not planned; run again, it only observes, and asked otherwise it stops unconfirmed");

			// As a merge's "Fixes #7" leaves it (#604): the holder posts its summary and closes nothing, unless it was reopened since.
			reset("COMPLETED");
			from = calls().length;
			const mergedState = await stateRun("closing-state-merged");
			out = await decide([mergedState, mergedState]);
			assert.deepEqual(out.map(shown), [{ ...decided("fresh", "done", null, "worker-b", commented), checks: 5, labels: "unchanged", closed: "unchanged" }, { ...decided("own", "done", null, "worker-b", commented), checks: 3, labels: "unchanged", closed: "unchanged" }]);
			assert.deepEqual([sent(from), stateNow(), await intentNow("closing-state-merged", "close")], [["comment"], ["CLOSED", "COMPLETED"], undefined], "a merge-closed #7 is never closed again");
			for (const [index, set] of [{ state: "OPEN", stateReason: "REOPENED", closedAt: null }, { stateReason: "NOT_PLANNED" }, { stateReason: "DUPLICATE" }].entries()) {
				reset("COMPLETED");
				from = calls().length;
				// After the labels' read, which found nothing to take off, and before the state's.
				out = await decide([await stateRun(`closing-state-reopened-${index}`, { after: { on: "view", skip: 1, change: { set } } })]);
				assert.deepEqual(out, [{ refused: set.stateReason === "DUPLICATE" ? `${unconfirmed("finishing")} ${shut("none", false)}` : shut("none", false), checks: 4 }], JSON.stringify(set));
				assert.deepEqual([sent(from), await intentNow(`closing-state-reopened-${index}`, "close")], [["comment"], undefined], `nothing admitted: ${JSON.stringify(set)}`);
			}
			assert.deepEqual(stateNow(), ["CLOSED", "DUPLICATE"]);
			step("a merge-closed #7 is finished with its summary and never closed again; reopened, or closed for another reason, after its labels' read, it is not closed blindly: nothing admitted, in fixed words");

			// Someone changes #7 on GitHub after its labels' change, before the state's read: each vetted on that very read.
			const rivalOnState = takeOf("closing-state-rival-take", other, 7205);
			await seedTake(rivalOnState);
			const changedStates: [object, string, (string | null)[]][] = [
				[{ change: { push: { body: rivalOnState.body, createdAt: stamp, url: rivalOnState.url } } }, `${unconfirmed("finishing")} ${shut("none")}`, ["OPEN", null]],
				[{ change: { drop: -1 } }, `${unconfirmed("finishing")} ${shut("none")}`, ["OPEN", null]],
				[{ change: { set: { labels: [{ name: "bug" }, { name: "agent" }, { name: "in progress" }] } } }, shut("none"), ["OPEN", null]],
				[{ change: { set: { labels: [{ name: "bug" }, { name: "agent" }, { name: "waiting" }] } } }, shut("none"), ["OPEN", null]],
				[{ change: { set: { labels: [{ name: "bug" }, { name: "Agent" }, { name: "Agent" }] } } }, shut("none"), ["OPEN", null]],
				[{ change: { set: { state: "CLOSED", stateReason: "NOT_PLANNED", closedAt: stamp } } }, shut("none"), ["CLOSED", "NOT_PLANNED"]],
				[{ change: { set: { state: "CLOSED", stateReason: "DUPLICATE", closedAt: stamp } } }, `${unconfirmed("finishing")} ${shut("none")}`, ["CLOSED", "DUPLICATE"]],
				[{ change: { set: { state: "CLOSED", stateReason: null, closedAt: stamp } } }, `${unconfirmed("finishing")} ${shut("none")}`, ["CLOSED", null]],
				[{ drift: true }, `Unknown list: ${bList} ${shut("none")}`, ["OPEN", null]],
			];
			for (const [index, [after, refused, now]] of changedStates.entries()) {
				reset();
				from = calls().length;
				try { out = await decide([await stateRun(`closing-state-changed-${index}`, { after: { on: "edit", ...after } })]); }
				finally { await setTeam((row) => { row.list = bRepo; }); }
				assert.deepEqual(out, [{ refused, checks: 6 }], `changed before the state: ${JSON.stringify(after)}`);
				assert.deepEqual([sent(from), stateNow(), await intentNow(`closing-state-changed-${index}`, "close")], [["comment", "edit"], now, undefined], `nothing admitted for the state: ${JSON.stringify(after)}`);
			}
			reset();
			from = calls().length;
			out = await decide([{ by: "person", asked: dropping, op: "state", after: { on: "edit", change: { drop: -1 } } }]);
			assert.deepEqual([out, sent(from), stateNow()], [[{ refused: `${unconfirmed("closing")} ${shut("none")}`, checks: 6 }], ["comment", "edit"], ["OPEN", null]], "the person's own comment gone: nothing admitted");
			reset();
			from = calls().length;
			const closedSince = await stateRun("closing-state-since", { after: { on: "edit", change: { set: { state: "CLOSED", stateReason: "COMPLETED", closedAt: stamp } } } });
			out = await decide([closedSince, { ...closedSince, after: undefined }]);
			assert.deepEqual(out.map(shown), [{ ...decided("fresh", "in_progress", "worker-b", null, unlabelled), checks: 7, labels: "changed", closed: "unchanged" },
				{ ...decided("own", "done", null, "worker-b", unlabelled), checks: 3, labels: "changed", closed: "unchanged" }]);
			assert.deepEqual([sent(from), stateNow(), await intentNow("closing-state-since", "close")], [["comment", "edit"], ["CLOSED", "COMPLETED"], undefined], "closed exactly as asked since: never closed twice, and run again it decides from #7 closed as GitHub shows it");
			step("before the state's step, the very read it decides from: its own comment exactly, its labels as recorded, nothing claiming after, no status label back, the same open state and holder, or closed already exactly as asked, which sends nothing; anything else admits nothing");

			reset();
			from = calls().length;
			const lostClose = await stateRun("closing-state-lost"), goneClose = await stateRun("closing-state-gone");
			out = await decide([{ ...lostClose, after: { on: "close" } }]);
			const lostState = await intentNow("closing-state-lost", "close");
			assert.deepEqual([out.map(shown), stateNow(), lostState?.state, lostState?.dispatchEligible, lostState?.dispatchRefused],
				[[{ refused: shut("may"), checks: 9 }], ["CLOSED", "COMPLETED"], "pending", true, undefined], "GitHub closed it, its answer lost");
			out = await decide([lostClose]);
			assert.deepEqual(out.map(shown), [{ ...decided("own", "in_progress", "worker-b", null, all), labels: "changed", closed: "changed" }]);
			assert.deepEqual([sent(from), (await intentNow("closing-state-lost", "close"))?.state], [["comment", "edit", "close"], "done"], "found when its call ran again, never sent again");
			reset();
			from = calls().length;
			out = await decide([{ ...goneClose, after: { on: "close" } }]);
			changeStandIn((whole) => { Object.assign(issueOf(whole), { state: "OPEN", stateReason: "REOPENED", closedAt: null }); });
			out = [...out, ...await decide([goneClose, goneClose])];
			assert.deepEqual(out.map(shown), [{ refused: shut("may"), checks: 9 }, { refused: unconfirmed("finishing"), checks: 1 }, { refused: unconfirmed("finishing"), checks: 1 }]);
			assert.deepEqual([sent(from), stateNow()], [["comment", "edit", "close"], ["OPEN", "REOPENED"]], "a close in doubt, reopened since, is never sent again");
			step("a close whose answer was lost is found when the call runs again, and never sent again; reopened since, it stops unconfirmed");

			reset();
			from = calls().length;
			const [vetDeny, admitDeny, sendDeny] = [await stateRun("closing-state-vet"), await stateRun("closing-state-admit"), await stateRun("closing-state-send")];
			out = await decide([{ ...vetDeny, deny: 7 }]);
			reset();
			out = [...out, ...await decide([{ ...sendDeny, deny: 9 }])];
			assert.deepEqual(out.map(shown), [{ refused: shut("none"), checks: 7 }, { refused: shut("may"), checks: 9 }]);
			assert.deepEqual([sent(from), stateNow(), await intentNow("closing-state-vet", "close"), (await intentNow("closing-state-send", "close"))?.state],
				[["comment", "edit", "comment", "edit"], ["OPEN", null], undefined, "unknown"], "refused at the vet, nothing claimed; refused before its send, never sent");
			from = calls().length;
			out = await decide([sendDeny, { ...sendDeny, rebind: 1 }]);
			assert.deepEqual(out.map(shown), [{ refused: unconfirmed("finishing"), checks: 1 }, { refused: `Unknown list: ${bList}`, checks: 1 }]);
			assert.deepEqual([sent(from), stateNow()], [[], ["OPEN", null]], "a close in doubt is never sent, run again or after a rebinding");
			reset();
			from = calls().length;
			out = await decide([{ ...admitDeny, deny: 8 }, admitDeny]);
			assert.deepEqual(out.map(shown), [{ refused: shut("none"), checks: 8 }, { ...decided("own", "in_progress", "worker-b", null, all), checks: 5, labels: "changed", closed: "changed" }]);
			assert.deepEqual([sent(from), stateNow(), (await intentNow("closing-state-admit", "close"))?.state], [["comment", "edit", "close"], ["CLOSED", "COMPLETED"], "done"], "refused at its admission, the call claimed nothing, so it may close once later");
			step("the owner's role and the list's binding are checked again on the state's own read, at its admission and before its send: refused there, nothing is closed, and a refusal at the send is never sent after");

			reset();
			from = calls().length;
			const moved = await stateRun("closing-state-mutated", { mutate: true });
			out = await decide([moved]);
			assert.deepEqual(out.map(shown), [{ ...decided("fresh", "in_progress", "worker-b", null, all), checks: 9, labels: "changed", closed: "changed" }]);
			assert.deepEqual([sent(from), stateNow(), commentsNow().at(-1)!.body, (await intentNow("closing-state-mutated", "close"))!.args],
				[["comment", "edit", "close"], ["CLOSED", "COMPLETED"], `${line}**Done.** Shipped.\n\n<!-- pi2:${intentId("closing-state-mutated", "done")} -->`, closeArgs("completed", "in_progress", "closing-state-mutated")]);
			step("what was asked and who asks are copied once: changed in the caller's own objects meanwhile, the comment, labels and close are still the holder's finish as asked");

			// The whole closing through the private backend (P4d10), staged once with the call's receipt.
			type Done = { state?: string; holder?: string | null; heldAtClose?: string | null; result?: string | null; notes?: string[]; closedAt?: number | null; refused?: string; checks: number; staged: number;
				stagedAs: unknown[] | null; receipt: { list: string | null; listName: string | null; change: number | null; state: string | null; result: string | null } | null };
			const finishes = async (runs: object[]) => await decide(runs.map((run) => ({ op: "done", ...run }))) as unknown as Done[];
			const doneRun = async (seed: string, more: object = {}) => ({ task: await newTask(), seed, ...more });
			const timeless = ({ closedAt: _closedAt, ...rest }: Done) => rest;
			const unrecorded = "GitHub took the closing comment on #7 and closed it, but pi² could not record it. Check the issue before trying again.";
			const item = (state: string, result: string | null, more: object) => ({ state, holder: null, heldAtClose: null, result, notes: [], ...more });
			const stagedAs = (before: unknown[], state = "done", result: string | null = "Shipped.") => [bList, before, [state, null, null, result]];
			const kept = (state = "done", result: string | null = "Shipped.", change: number | null = null) => ({ list: bList, listName: bName, change, state, result });
			const held = ["in_progress", "worker-b", null, null], mergedHeld = ["done", null, "worker-b", null];

			reset();
			from = calls().length;
			const startedAt = Date.now(), whole = await doneRun("closing-done", { asked: { action: "finish", text: "Shipped." }, change: 41 });
			let done = await finishes([whole]);
			const replayedAt = calls().length;
			done = [...done, ...await finishes([whole])];
			assert.deepEqual(done.map(timeless), [item("done", "Shipped.", { checks: 12, staged: 1, stagedAs: stagedAs(held), receipt: kept("done", "Shipped.", 41) }),
				item("done", "Shipped.", { checks: 2, staged: 0, stagedAs: null, receipt: kept("done", "Shipped.", 41) })]);
			assert.ok(done[0]!.closedAt! >= startedAt && done[1]!.closedAt === done[0]!.closedAt, "closed by this call, now; run again, the receipt's own");
			assert.deepEqual([sent(from), ran(replayedAt).filter((args) => args[0] === "issue")], [["comment", "edit", "close"], []], "each step once; run again after its receipt, nothing read or sent");
			assert.deepEqual(commentsNow().filter((one) => one.body.includes("**Done.**")).length, 1);
			step("a checked finish without a close outcome is staged once with its receipt; the summary is its result, and replay does not read or send anything");

			reset();
			from = calls().length;
			done = await finishes([{ unwritten: true }, { unwritten: true, asked: dropping }, { asked: { action: "close", text: "No outcome" } },
				{ asked: { action: "finish", text: 12 } }, { number: null }, { ...lead }]);
			assert.deepEqual(done.map(({ refused, checks, staged, receipt }) => [refused, checks, staged, receipt]), [
				["This team's GitHub work list cannot be changed here yet.", 0, 0, null], ["This team's GitHub work list cannot be changed here yet.", 0, 0, null],
				["A closing finishes as done, or closes as done or dropped.", 0, 0, null], ["A closing finishes as done, or closes as done or dropped.", 0, 0, null],
				["Unknown work item: #0", 0, 0, null], [holderOnly, 3, 0, null]]);
			assert.deepEqual([sent(from), views(from), ran(from).length], [[], 1, 1], "only the holder check needed an issue read");

			from = calls().length;
			const closeReplay = await doneRun("closing-receipt-access", { ...lead, asked: dropping });
			done = await finishes([closeReplay]);
			assert.deepEqual(done.map(timeless), [item("dropped", null, { checks: 12, staged: 1, stagedAs: stagedAs(held, "dropped", null), receipt: kept("dropped", null) })]);
			assert.deepEqual(sent(from), ["comment", "edit", "close"]);
			const receiptOnly = started();
			const changed = await finishes([
				{ ...closeReplay, asked: { ...dropping, as: "done" } },
				{ ...closeReplay, asked: { action: "reopen" } },
				{ ...closeReplay, asked: { action: "note", text: "Not needed." } },
				{ ...closeReplay, by: { ...other, conversationId: other.conversationId + 1 } },
				{ ...whole, by: { ...worker, agentId: other.agentId } },
				{ ...whole, asked: { ...finish, text: "Other words." } },
			]);
			assert.deepEqual(changed.map(({ refused, staged }) => [refused, staged]), Array(6).fill([PERMISSION_CHANGED, 0]),
				"a receipt cannot answer a different action, outcome, actor or words on the same call and item");
			assert.equal(started(), receiptOnly, "changed invocations never reach GitHub");
			done = await finishes([{ ...closeReplay, narrow: 1 }, { ...closeReplay, deny: 1 }, { ...closeReplay, rebind: 1 }, { ...closeReplay, narrow: 2 },
				{ ...closeReplay, number: 8 }, { ...whole, deny: 1 }]);
			assert.deepEqual(done.map(({ refused, checks, staged }) => [refused, checks, staged]), [[leadOnly, 1, 0], ["not public: not this list's lead", 1, 0],
				[`Unknown list: ${bList}`, 1, 0], [leadOnly, 2, 0], [PERMISSION_CHANGED, 2, 0], ["not public: not this list's lead", 1, 0]]);
			await setTeam((row) => { row.folder = childFolder; });
			try {
				const moved = await resolve(bList);
				assert.deepEqual([moved.target.list, moved.target.owner, moved.cwd], [bList, liveB.target.owner, childFolder]);
				assert.deepEqual((await finishes([closeReplay, whole])).map(({ refused, checks, staged }) => [refused, checks, staged]), Array(2).fill([`Unknown list: ${bList}`, 2, 0]));
			} finally { await setTeam((row) => { row.folder = ownerFolder; }); }
			const receiptStep = (await intentNow(closeReplay.seed, "close"))!;
			try {
				await seedLedger((entry) => { entry.intents[receiptStep.id]!.dispatchEligible = false; });
				assert.deepEqual((await finishes([closeReplay])).map(({ refused, staged }) => [refused, staged]), [[PERMISSION_CHANGED, 0]], "a receipt cannot override an ineligible step");
				await seedLedger((entry) => { delete entry.intents[receiptStep.id]; });
				assert.deepEqual((await finishes([closeReplay])).map(({ state, staged }) => [state, staged]), [["dropped", 0]], "a receipt survives a normally pruned step");
			} finally { await seedLedger((entry) => { entry.intents[receiptStep.id] = receiptStep; }); }
			done = await finishes([closeReplay, whole, { ...closeReplay, forgetBinding: true }, { ...whole, forgetInvocation: true }]);
			assert.deepEqual(done.map(timeless), [item("dropped", null, { checks: 2, staged: 0, stagedAs: null, receipt: kept("dropped", null) }),
				item("done", "Shipped.", { checks: 2, staged: 0, stagedAs: null, receipt: kept("done", "Shipped.", 41) }),
				{ refused: `Unknown list: ${bList}`, checks: 2, staged: 0, stagedAs: null, receipt: kept("dropped", null) },
				{ refused: PERMISSION_CHANGED, checks: 2, staged: 0, stagedAs: null, receipt: kept("done", "Shipped.", 41) }]);
			assert.equal(started(), receiptOnly, "a narrowed role, denied authority, changed or missing binding, and valid replay all stay off GitHub");
			step("the private backend refuses inaccessible, changed or unproved receipts without sending or staging; restoring the same binding replays the original receipt");

			reset();
			from = calls().length;
			const failing = await doneRun("closing-done-fail"), lostDone = await doneRun("closing-done-lost");
			done = await finishes([{ ...failing, failApplied: true }, failing, failing]);
			reset();
			done = [...done, ...await finishes([{ ...lostDone, after: { on: "close" } }, lostDone])];
			assert.deepEqual(done.map(timeless), [{ refused: unrecorded, checks: 12, staged: 0, stagedAs: stagedAs(held), receipt: null },
				item("done", "Shipped.", { checks: 5, staged: 1, stagedAs: stagedAs(held), receipt: kept() }), item("done", "Shipped.", { checks: 2, staged: 0, stagedAs: null, receipt: kept() }),
				{ refused: shut("may"), checks: 10, staged: 0, stagedAs: null, receipt: null }, item("done", "Shipped.", { checks: 5, staged: 1, stagedAs: stagedAs(held), receipt: kept() })]);
			assert.deepEqual(sent(from), ["comment", "edit", "close", "comment", "edit", "close"], "run again after its staging failed, or its close's answer was lost, every step is observed and nothing sent again");
			step("a staging refused says in fixed words what GitHub took, none of what failed; the call run again, after a restart, observes every step, sends nothing and stages once; a lost close's own words are told once");

			reset();
			from = calls().length;
			const [drifted, narrowed] = [await doneRun("closing-done-drift"), await doneRun("closing-done-narrow", { ...lead, asked: dropping })];
			done = await finishes([{ ...drifted, deny: 11 }, { ...drifted, rebind: 5 }, { ...drifted, deny: 4 }, drifted]);
			reset();
			done = [...done, ...await finishes([{ ...narrowed, narrow: 11 }, { ...narrowed, narrow: 1 }, narrowed])];
			assert.deepEqual(done.map(timeless), [{ refused: unrecorded, checks: 11, staged: 0, stagedAs: null, receipt: null }, { refused: `Unknown list: ${bList} ${unrecorded}`, checks: 5, staged: 0, stagedAs: null, receipt: null },
				{ refused: unrecorded, checks: 4, staged: 0, stagedAs: null, receipt: null }, item("done", "Shipped.", { checks: 5, staged: 1, stagedAs: stagedAs(held), receipt: kept() }),
				{ refused: unrecorded, checks: 11, staged: 0, stagedAs: null, receipt: null }, { refused: leadOnly, checks: 1, staged: 0, stagedAs: null, receipt: null },
				item("dropped", null, { checks: 5, staged: 1, stagedAs: stagedAs(held, "dropped", null), receipt: kept("dropped", null) })]);
			assert.deepEqual(sent(from), ["comment", "edit", "close", "comment", "edit", "close"], "each closing's steps once");
			step("the owner's role, the transition under it and the list's binding are proved again in the staging's own commit: refused or narrowed there, or bound otherwise, nothing is staged and the words say what GitHub took; restored, the call run again stages once and sends nothing");

			reset();
			from = calls().length;
			done = await finishes([{ by: "person", asked: dropping, failApplied: true }, { by: "person", asked: dropping }, { by: "person" }]);
			reset();
			done = [...done, ...await finishes([{ by: "person", asked: { action: "close", as: "done", text: "Shipped." } }])];
			assert.deepEqual(done.map(timeless), [{ refused: unrecorded, checks: 12, staged: 0, stagedAs: stagedAs(held, "dropped", null), receipt: null },
				{ refused: "#7 is dropped. Reopen it first.", checks: 3, staged: 0, stagedAs: null, receipt: null },
				{ refused: "The person cannot use finish. Ask the agent holding the work, or use release or close.", checks: 1, staged: 0, stagedAs: null, receipt: null },
				item("done", "Shipped.", { checks: 12, staged: 1, stagedAs: stagedAs(held), receipt: null })]);
			assert.deepEqual(sent(from), ["comment", "edit", "close", "comment", "edit", "close"], "the person's new attempt after its staging failed decides afresh from the closed issue, and writes nothing");
			step("the person's close is staged with no receipt; its staging refused, a new attempt is refused by the closed issue itself, with nothing sent; the person finishes nothing");

			// As a merge's "Fixes #7" leaves it (#604): the holder's summary is posted and staged as its result, and nothing is closed.
			reset("COMPLETED");
			from = calls().length;
			const mergedDone = await doneRun("closing-done-merged"), closedThen = Date.parse("2026-01-02T00:00:00Z");
			done = await finishes([{ ...mergedDone, failApplied: true }, mergedDone, mergedDone]);
			assert.deepEqual(done, [{ refused: "GitHub took the closing comment on #7, but pi² could not record it. Check the issue before trying again.", checks: 8, staged: 0, stagedAs: stagedAs(mergedHeld), receipt: null },
				item("done", "Shipped.", { closedAt: closedThen, checks: 6, staged: 1, stagedAs: stagedAs(mergedHeld), receipt: kept() }), item("done", "Shipped.", { closedAt: closedThen, checks: 2, staged: 0, stagedAs: null, receipt: kept() })]);
			assert.deepEqual([sent(from), stateNow(), await intentNow(mergedDone.seed, "close"), commentsNow().map((one) => one.body)],
				[["comment"], ["CLOSED", "COMPLETED"], undefined, [took.body, `${line}**Done.** Shipped.\n\n<!-- pi2:${intentId("closing-done-merged", "done")} -->`]],
				"the summary posted once; no close ever admitted or sent; its words once, as the result, never as a note too");
			step("a merge-closed #7's holder finishes it with its summary, staged once as its result, with GitHub's own time of the close; its staging refused, the call run again sends nothing and stages once");

			// Closed by someone else after its labels, before its state: the exact reason is no proof that pi² closed it.
			reset();
			from = calls().length;
			const closedBy = (as: string) => ({ after: { on: "edit", change: { set: { state: "CLOSED", stateReason: as, closedAt: stamp } } } });
			const [since, droppedSince] = [await doneRun("closing-done-since"), await doneRun("closing-done-dropped-since", { ...lead, asked: dropping })];
			done = await finishes([{ ...since, ...closedBy("COMPLETED") }, since]);
			reset();
			done = [...done, ...await finishes([{ ...droppedSince, ...closedBy("NOT_PLANNED") }, droppedSince])];
			assert.deepEqual(done, [{ refused: shut("none"), checks: 8, staged: 0, stagedAs: null, receipt: null },
				item("done", "Shipped.", { closedAt: Date.parse(stamp), checks: 6, staged: 1, stagedAs: stagedAs(mergedHeld), receipt: kept() }),
				{ refused: shut("none"), checks: 8, staged: 0, stagedAs: null, receipt: null }, { refused: "#7 is dropped. Reopen it first.", checks: 3, staged: 0, stagedAs: null, receipt: null }]);
			assert.deepEqual([sent(from), await intentNow("closing-done-since", "close"), await intentNow("closing-done-dropped-since", "close")], [["comment", "edit", "comment", "edit"], undefined, undefined]);
			step("closed exactly as asked by someone else after its labels: never answered or staged as closed by pi²; run again, a finish is the merge-closed holder's, with GitHub's time, and a close finds it closed");

			reset();
			from = calls().length;
			done = await finishes([await doneRun("closing-done-mutated", { mutate: true })]);
			assert.deepEqual(done.map(timeless), [item("done", "Shipped.", { checks: 12, staged: 1, stagedAs: stagedAs(held), receipt: kept() })]);
			assert.deepEqual([sent(from), (await intentNow("closing-done-mutated", "close"))!.args], [["comment", "edit", "close"], closeArgs("completed", "in_progress", "closing-done-mutated")]);
			step("what was asked and who asks are copied once: changed in the caller's own objects meanwhile, the holder's finish is still what is staged and answered");

			// P4d15 probe: the call run again whole while its first invocation, every step confirmed, waits before its staging commit.
			type Overlap = { paused: boolean; stagedPaused: number; second: { state?: string; refused?: string } | null; stagedBetween: number; between: number | null;
				first: { state?: string; refused?: string }; staged: number; after: number | null; receiptKept: boolean; firstIsWinner: boolean };
			reset();
			from = calls().length;
			const [overlapped] = await decide([{ op: "done", ...await doneRun("closing-done-overlap", { change: 41, overlap: { change: 42 } }) }]) as unknown as Overlap[];
			assert.deepEqual([overlapped!.paused, overlapped!.stagedPaused, overlapped!.second, overlapped!.stagedBetween, overlapped!.between],
				[true, 0, { state: "done", result: "Shipped." }, 1, 42], "the replay ran whole and staged while the first was held at its staging");
			assert.deepEqual(sent(from), ["comment", "edit", "close"], "no command sent twice");
			assert.deepEqual([overlapped!.staged, overlapped!.after, overlapped!.receiptKept], [1, 42, true],
				`one staged change, and the receipt the replay kept stays as it was: ${JSON.stringify(overlapped)}`);
			assert.deepEqual([overlapped!.first, overlapped!.firstIsWinner], [{ state: "done", result: "Shipped." }, true],
				`the first answers the winner's own item, the replay's receipt, not one of its own: ${JSON.stringify(overlapped)}`);
			step("a call run again while its first invocation waits before its staging stages once, and the first does not stage again or replace its receipt");

			const noClosingRecovery = async (prior: Intent) => {
				const saved = (await bEntry())!.intents, before = started();
				await seedLedger((entry) => { entry.intents = { [prior.id]: prior }; });
				try {
					for (const mode of ["active", "observation"] as const) await reconcileGithubList(liveB, mode);
					await setTeam((row) => { row.list = "own"; });
					await reconcileDetachedGithubList(top, bList, async () => true);
					assert.deepEqual([started(), (await bEntry())!.intents[prior.id]], [before, prior], `${prior.action}: no credit from active, observation or retained recovery`);
				} finally {
					await setTeam((row) => { row.list = bRepo; });
					await seedLedger((entry) => { entry.intents = saved; });
				}
			};

			// Unlike a merge-closed finish, these calls decided on an open issue and claimed a step that never got past its send guard.
			const interruptedClosings = [
				{ seed: "finish-state-guard", request: {}, outsideClose: "COMPLETED", reason: "completed" },
				{ seed: "close-state-guard", request: { ...lead, asked: dropping }, outsideClose: "NOT_PLANNED", reason: "not planned" },
				{ seed: "finish-labels-guard", request: {}, outsideClose: null, reason: "completed" },
			] as const;
			const retriedClosings = [];
			for (const { seed, request, outsideClose, reason } of interruptedClosings) {
				reset();
				const run = await doneRun(seed, request), atState = outsideClose !== null;
				const deny = atState ? 10 : 7; // The final state and labels dispatch guards, after their respective admissions.
				const steps = () => Promise.all(["done", "labels:closed", "close"].map((name) => intentNow(seed, name)));
				from = calls().length;
				assert.deepEqual(await finishes([{ ...run, deny, interruptRefusal: true }]), [{ refused: atState ? shut("may") : partly("may"), checks: deny,
					staged: 0, stagedAs: null, receipt: null }], seed);
				assert.deepEqual([sent(from), stateNow(), labelsNow()], [atState ? ["comment", "edit"] : ["comment"], ["OPEN", null],
					atState ? ["bug", "agent"] : ["bug", "agent", "in progress"]], `${seed}: no close sent, and the denied step made no change`);
				const admitted = await steps(), denied = admitted[atState ? 2 : 1]!;
				assert.deepEqual(admitted.map((intent) => intent?.state ?? null), ["done", atState ? "done" : "pending", atState ? "pending" : null], seed);
				assert.deepEqual(admitted.map((intent) => intent?.dispatchEligible), [true, atState, atState ? false : undefined], seed);
				assert.deepEqual([denied.dispatchRefused, denied.result, denied.settled], [undefined, undefined, undefined], `${seed}: refusal persistence rolled back`);
				assert.deepEqual([denied.action, denied.args], atState ? ["issue.close", closeArgs(reason, "in_progress", seed)]
					: ["issue.labels", { number: 7, want: { state: "done", tier: "unchanged", extra: [] }, add: [], remove: ["in progress"], summary: "labelling #7", call: callOf(seed) }], seed);

				// Another actor does exactly what the refused step would have done, without any pi² command.
				changeStandIn((whole) => {
					const issue = issueOf(whole);
					if (atState) Object.assign(issue, { state: "CLOSED", stateReason: outsideClose, closedAt: stamp });
					else issue.labels = issue.labels.filter(({ name }: { name: string }) => name !== "in progress");
				});
				await noClosingRecovery(denied);
				from = calls().length;
				const [retried] = await finishes([run]);
				assert.deepEqual(await decide([{ ...run, op: "replay", step: atState ? "close" : "labels:closed" }]), [{ refused: PERMISSION_CHANGED, checks: 0 }]);
				assert.deepEqual(ran(from), [], `${seed}: no look or send on replay`);
				retriedClosings.push({ seed, refused: retried!.refused !== undefined, staged: retried!.staged, stagedAs: retried!.stagedAs,
					receipts: Number(retried!.receipt !== null), receipt: retried!.receipt, writes: sent(from), state: stateNow(),
					ledger: (await steps()).map((intent) => intent?.state ?? null) });
			}
			assert.deepEqual(retriedClosings, interruptedClosings.map(({ seed, outsideClose }) => ({ seed, refused: true, staged: 0, stagedAs: null,
				receipts: 0, receipt: null, writes: [], state: outsideClose === null ? ["OPEN", null] : ["CLOSED", outsideClose],
				ledger: outsideClose === null ? ["done", "pending", null] : ["done", "done", "pending"] })),
				"a step denied by its final guard cannot be confirmed by an outside match or let the call close, stage, or receipt");
			step("an interrupted closing guard refusal cannot advance on matching outside state or labels");

			for (const interruptRefusal of [true, false]) {
				reset();
				const run = await doneRun(`finish-comment-guard-${interruptRefusal}`);
				from = calls().length;
				assert.deepEqual(await finishes([{ ...run, deny: 5, interruptRefusal }]), [{ refused: mayHave, checks: 5, staged: 0, stagedAs: null, receipt: null }]);
				const prior = (await intentNow(run.seed))!;
				assert.deepEqual([sent(from), prior.state, prior.dispatchEligible, prior.dispatchRefused],
					[[], interruptRefusal ? "pending" : "unknown", false, interruptRefusal ? undefined : true]);
				const url = `https://github.com/${bName}/issues/7#issuecomment-7299`;
				changeStandIn((whole) => { issueOf(whole).comments.push({ body: prior.args.body, url, createdAt: stamp }); });
				// Even a purported done result cannot override false. An old refusal is also terminal with the field absent.
				const variant: Intent = interruptRefusal ? { ...prior, state: "done", result: { url } } : { ...prior, state: "pending" };
				if (!interruptRefusal) {
					delete variant.dispatchEligible;
					delete variant.result;
				}
				await noClosingRecovery(prior);
				await noClosingRecovery(variant);
				for (const record of [prior, variant]) {
					await seedLedger((entry) => { entry.intents[record.id] = record; });
					from = calls().length;
					assert.deepEqual(await finishes([run]), [{ refused: unconfirmed("finishing"), checks: 2, staged: 0, stagedAs: null, receipt: null }]);
					assert.deepEqual(await decide([{ ...run, op: "replay" }]), [{ refused: PERMISSION_CHANGED, checks: 0 }]);
					assert.deepEqual([ran(from), await intentNow(run.seed), await intentNow(run.seed, "labels:closed"), await intentNow(run.seed, "close")],
						[[], record, undefined, undefined], "a matching outside comment cannot earn credit or unlock the remaining steps");
				}
			}
			step("a closing comment denied at its last guard stays ineligible with a matching outside comment, even with a done result or an older local refusal");
			changeStandIn((whole) => { whole.repos[bName] = JSON.parse(bSaved); whole.repos[aName] = JSON.parse(aSaved); });
			await seedLedger((entry) => { for (const id of Object.keys(entry.intents)) if (!ledger.has(id)) delete entry.intents[id]; });
			await commit(async (tx) => {
				const doc = await tx.doc(Github) as unknown as GithubDoc;
				if (aLedger === undefined) delete doc.lists![aList];
				else doc.lists![aList] = aLedger;
			});
			step("a checked closing's deciding read reads its issue once and writes nothing");
		}

		{
			// A checked note, wait, block or resume run again (P4c9): only its own comment, as the shared parse proves it with
			// the deciding commit's ledger and with the very text it posted, is left out of the issue it is checked against; never
			// a comment whose first marker is its own, as a real take quoting it, a copy, or a copy that makes a write ambiguous.
			type Ran = { id?: number; state?: string; holder?: string | null; notes?: [string, string][]; refused?: string; staging?: [string, string][] | null; seen: string[]; staged: number; receipt: { list: string | null; listName: string | null; change: number | null; notes: number | null; state?: string | null } | null };
			const receipt = (state: string, notes: number) => ({ list: bList, listName: bName, change: null, notes, state });
			const runs = async (list: object[]) => JSON.parse(String(await writeResult("issue.labels", { runs: list }, "own-marker", "note"))) as Ran[];
			const newTask = () => commit((tx) => tx.createTask(task, null, { ownership: { kind: "conversation" }, conversationId }));
			const ran = (since: number) => calls().slice(since).map(({ args, cwd }) => [args, cwd] as const);
			const sent = (since: number) => ran(since).filter(([args]) => args[1] === "comment" || args[1] === "edit" || args[1] === "create");
			const bSaved = JSON.stringify(repos()[bName]), ledger = new Set(Object.keys((await bEntry())!.intents));
			const projectName = (await resolve(bList)).target.project.name;
			const issueOf = (whole: { repos: Record<string, Repo> }) => whole.repos[bName]!.issues.find((one: { number: number }) => one.number === 7);
			const labelsOf = () => issueOf({ repos: repos() }).labels.map(({ name }: { name: string }) => name);
			const commentsOf = () => (issueOf({ repos: repos() }).comments ?? []).map(({ body }: { body: string }) => body);
			const line = `*From an agent that was deleted, an agent of the pi² project “${projectName}”.*\n\n`;
			const worker = { kind: "agent" as const, agentId: "worker-b", conversationId: 92 }, other = { kind: "agent" as const, agentId: "worker-c", conversationId: 93 };
			const takeId = intentId("own-take", "claim"), took = `${line}Taken by an agent that was deleted, in conversation 92.\n\n<!-- pi2:${takeId} -->`;
			const address = (n: number) => `https://github.com/${bName}/issues/7#issuecomment-${n}`;
			// A real take by another agent, a day after the first, whose words quote `quoted` ahead of its own marker.
			const theirTake = (seed: string, quoted: string) => {
				const id = intentId(seed, "claim");
				return { id, text: `> <!-- pi2:${quoted} -->\n\nTaken by an agent that was deleted, in conversation 93.`, body: `${line}> <!-- pi2:${quoted} -->\n\nTaken by an agent that was deleted, in conversation 93.\n\n<!-- pi2:${id} -->` };
			};
			const seedTake = (id: string, body: string, by: typeof worker, url?: string) => seedLedger((entry) => {
				entry.intents[id] = { id, action: "issue.comment", args: { number: 7, body, role: "take", by, holder: { agentId: by.agentId, conversationId: by.conversationId } }, at: 1, state: "done", ...(url === undefined ? {} : { result: { url } }), origin: bOrigin, settled: 1e9 };
			});
			const addComment = (body: string, url: string, at = "2026-01-02T00:00:00Z") => changeStandIn((whole) => { issueOf(whole).comments.push({ body, createdAt: at, url }); });
			const everyLabel = ["agent", "bug", "backlog", "in progress", "waiting", "blocked", "tier 1", "tier 2", "tier 3", "tier 4"].map((name) => ({ name, color: "ededed", description: "Theirs" }));
			const reset = (status: string) => changeStandIn((whole) => {
				Object.assign(issueOf(whole), { state: "OPEN", stateReason: null, labels: ["bug", "agent", status, "tier 3"].map((name) => ({ name })),
					comments: [{ body: took, createdAt: "2026-01-01T00:00:00Z", url: address(7003) }] });
			});
			const labelled = (add: string[], remove: string[]) => [["issue", "edit", "7", "--repo", bName, "--add-label", add.join(","), "--remove-label", remove.join(",")], ownerFolder] as const;
			const checks = (count: number) => Array(count).fill("check");
			await seedTake(takeId, took, worker, address(7003));
			changeStandIn((whole) => { whole.repos[bName].labels = everyLabel; });
			const first = calls().length;

			reset("in progress");
			const paused = await newTask(), wait = { task: paused, seed: "own-wait", op: "wait", args: { text: "Quoted" } };
			const ownWait = intentId("own-wait", "pause"), waitBody = `${line}**Waiting:** Quoted\n\n<!-- pi2:${ownWait} -->`;
			let out = await runs([{ ...wait, deny: 5 }]);
			assert.equal(out[0]!.refused, "GitHub took the reason on #7, and its state may not have changed. Check the issue before trying again.");
			assert.deepEqual(commentsOf(), [took, waitBody]);
			const quoting = theirTake("own-their-take", ownWait);
			await seedTake(quoting.id, quoting.body, other, address(7103));
			addComment(quoting.body, address(7103));
			from = calls().length;
			out = await runs([wait]);
			assert.deepEqual(out, [{ refused: "GitHub may have taken the reason on #7 already. Check the issue before trying again.", seen: checks(2), staged: 0, receipt: null }],
				"worker-c's take quoting the wait's marker first still holds, so worker-b no longer may wait");
			assert.deepEqual([sent(from), labelsOf()], [[], ["bug", "agent", "in progress", "tier 3"]]);
			step("a wait run again is checked against a real take that quotes its own marker ahead of its own: that holder stands, and nothing is changed");

			// The same take with no address, copied exactly: neither copy is pi²'s, so neither holds, and both stay the person's.
			await seedLedger((entry) => { delete entry.intents[quoting.id]!.result; });
			changeStandIn((whole) => {
				const comments = issueOf(whole).comments;
				comments.splice(-1, 1, { body: quoting.body, createdAt: "2026-01-02T00:00:00Z", url: address(7104) }, { body: quoting.body, createdAt: "2026-01-02T00:01:00Z", url: address(7105) });
			});
			from = calls().length;
			out = await runs([wait]);
			assert.deepEqual([out[0]!.state, out[0]!.holder, out[0]!.notes, out[0]!.staged, out[0]!.receipt], ["waiting", "worker-b", [["person", quoting.text], ["person", quoting.text], ["agent", "Quoted"]], 1, receipt("waiting", 3)],
				"the copies are kept as the person's, grant worker-c nothing, and the wait's own reason is counted once");
			assert.equal(out[0]!.seen.at(-1), `applied:${bList}:7:in_progress>waiting:3:worker-b`);
			assert.deepEqual(sent(from), [labelled(["waiting"], ["in progress"])], "the reason is not posted again");
			step("a wait run again keeps the copies that make a take ambiguous as the person's, grants them no holder, and leaves out only its own reason");

			reset("waiting");
			const resuming = await newTask(), resume = { task: resuming, seed: "own-resume", op: "resume", args: {} };
			const ownResume = intentId("own-resume", "resume"), resumeBody = `${line}Resumed by an agent that was deleted, in conversation 92.\n\n<!-- pi2:${ownResume} -->`;
			out = await runs([{ ...resume, deny: 5 }]);
			assert.equal(out[0]!.refused, "GitHub took the resume comment on #7, and its state may not have changed. Check the issue before trying again.");
			const quotingResume = theirTake("own-their-resume-take", ownResume);
			await seedTake(quotingResume.id, quotingResume.body, other, address(7106));
			addComment(quotingResume.body, address(7106));
			from = calls().length;
			out = await runs([resume]);
			assert.deepEqual(out, [{ refused: "GitHub may have taken the resume comment on #7 already. Check the issue before trying again.", seen: checks(2), staged: 0, receipt: null }]);
			assert.deepEqual([sent(from), labelsOf()], [[], ["bug", "agent", "waiting", "tier 3"]]);
			// worker-c's take gone, and the resume's own line edited since: read as any read reads it, which names no note.
			changeStandIn((whole) => {
				const comments = issueOf(whole).comments;
				comments.splice(-1, 1);
				comments.find((one: { body: string }) => one.body === resumeBody).body = resumeBody.replace("conversation 92.", "conversation 92, edited.");
			});
			from = calls().length;
			out = await runs([resume]);
			assert.deepEqual([out[0]!.state, out[0]!.holder, out[0]!.notes, out[0]!.staged, out[0]!.receipt], ["in_progress", "worker-b", [], 1, receipt("in_progress", 0)]);
			assert.deepEqual(sent(from), [labelled(["in progress"], ["waiting"])], "the line is not posted again");
			step("a resume run again is checked against a real take quoting its own marker; once that is gone, its line edited since is no note, and it stages once");

			reset("in progress");
			const noteBody = (seed: string, text = "A checked note") => `${line}${text}\n\n<!-- pi2:${intentId(seed, "note")} -->`;
			const [copied, edited, lost, mirrored] = [await newTask(), await newTask(), await newTask(), await newTask()];
			const copiedRun = { task: copied, seed: "own-note-copied" }, editedRun = { task: edited, seed: "own-note-edited" }, lostRun = { task: lost, seed: "own-note-lost" };
			out = await runs([{ ...copiedRun, failApplied: true }, { ...editedRun, failApplied: true }, { ...lostRun, after: { on: "comment" } }]);
			assert.deepEqual(out.map(({ refused }) => refused).slice(0, 2), ["not public: staging failed", "not public: staging failed"]);
			assert.match(String(out[2]!.refused), /the answer was lost/);
			changeStandIn((whole) => {
				const comments = issueOf(whole).comments;
				comments.find((one: { body: string }) => one.body === noteBody("own-note-edited")).body = noteBody("own-note-edited", "Edited words");
				// The person's exact copies: one of a note whose address is recorded, one of the note whose answer was lost, and one
				// of the edited note's words as it posted them, which its recorded address proves nothing of.
				comments.push({ body: noteBody("own-note-copied"), createdAt: "2026-01-03T00:00:00Z", url: address(7201) }, { body: noteBody("own-note-lost"), createdAt: "2026-01-03T00:00:00Z", url: address(7202) },
					{ body: noteBody("own-note-edited"), createdAt: "2026-01-03T00:00:00Z", url: address(7203) });
			});
			const person = (text: string) => ["person", text], agent = (text: string) => ["agent", text];
			from = calls().length;
			out = await runs([copiedRun, editedRun, lostRun, { task: mirrored, seed: "own-note-mirror", mirror: { take: takeId, as: "stale" } }]);
			// What every read gives the others: the edited note is its call's, at its address; the copy of the lost one, and the
			// lost one itself, cannot be told apart, so both are the person's, as are the copies of the notes with an address.
			const others = [agent("A checked note"), agent("Edited words"), person("A checked note"), person("A checked note"), person("A checked note"), person("A checked note")];
			// The edited note's own call stages its one note as GitHub has it, where it is, and no note in the words it posted
			// beside it: the person's copy of those words stays theirs, and is not taken for its note.
			assert.deepEqual(out.slice(0, 2).map(({ notes, staged, receipt: kept }) => [notes, staged, kept?.notes]), [
				[[...others.slice(1), agent("A checked note")], 1, 6],
				[others, 1, 6]], "a copy is the person's note, and an own note edited since is staged once, as GitHub has it");
			assert.deepEqual(out.slice(0, 2).map(({ seen }) => seen.at(-1)), [`applied:${bList}:7:6`, `applied:${bList}:7:6`]);
			const editedIntent = (await bEntry())!.intents[intentId("own-note-edited", "note")]!;
			assert.deepEqual([editedIntent.state, editedIntent.args.body], ["done", noteBody("own-note-edited")], "the step's record keeps the words it posted");
			assert.match(String(out[2]!.refused), /^pi² could not tell whether GitHub took this \(commenting on #7\)/, "two exact copies of the lost note prove neither, and it is not posted again");
			assert.deepEqual([out[2]!.staged, out[2]!.receipt], [0, null]);
			assert.deepEqual([out[3]!.notes, out[3]!.staged], [[...others, agent("A checked note")], 1], "the take is the deciding commit's ledger's, whatever the mirror holds");
			assert.deepEqual(sent(from).map(([args]) => args.at(-1)), [noteBody("own-note-mirror")], "only the new note is posted");
			step("a note run again leaves out only its own note as posted: a copy of it is the person's, the note edited since is its one note as GitHub has it, and two copies of one whose answer was lost stay unconfirmed");

			// A classify's item (T1 of #1639's review): who holds #7, who filed it and who wrote each note are the deciding
			// commit's own ledger's word, as a note's are, in what it answers, stages and keeps as its receipt alike. A mirror
			// that has not read the take, names another holder, has not read a note, or names another filer changes none of it.
			const filing = "1111222233334444", forge = { kind: "agent" as const, agentId: "forge-b", conversationId: 94 };
			await seedLedger((entry) => {
				entry.intents[filing] = { id: filing, action: "issue.create", args: { by: forge, title: "Seven", body: "" }, at: 1, state: "done", result: { number: 7, url: `https://github.com/${bName}/issues/7` },
					origin: bOrigin, created: { repository: bRepo, kind: "issue", number: 7, author: "agent" } };
			});
			const bodyBefore = issueOf({ repos: repos() }).body;
			changeStandIn((whole) => { issueOf(whole).body = `Filed words\n\n<!-- pi2:${filing} -->`; });
			type Whose = { holder: string | null; filedBy: string; notes: [string, string][] };
			const classified = async (list: object[]) => (await runs(list.map((one) => ({ op: "classify", role: { lead: true }, whole: true, ...one })))) as (Ran & { tier?: number | null; whose?: Whose; wholeStaged?: Whose[] | null; wholeReceipt?: Whose | null })[];
			const [staleTake, otherTake, staleNote, otherFiler] = [await newTask(), await newTask(), await newTask(), await newTask()];
			from = calls().length;
			const tiered = await classified([{ task: staleTake, seed: "own-classify-stale-take", mirror: { take: takeId, as: "stale" }, args: { tier: 2 } },
				{ task: otherTake, seed: "own-classify-other-take", mirror: { take: takeId, as: "other" }, args: { tier: 1 } },
				{ task: staleNote, seed: "own-classify-stale-note", mirror: { take: intentId("own-note-mirror", "note"), as: "stale" }, args: { tier: 3 } },
				{ task: otherFiler, seed: "own-classify-other-filer", mirror: { take: filing, as: "other" }, args: { tier: null } }]);
			const committed: Whose = { holder: "worker-b", filedBy: "forge-b", notes: [...others, agent("A checked note")] as [string, string][] };
			assert.deepEqual(tiered.map(({ refused, tier, whose, wholeStaged, wholeReceipt, staged }) => refused ?? [tier, whose, wholeStaged, wholeReceipt, staged]), [2, 1, 3, null].map((tier) => [tier, committed, [committed, committed], committed, 1]),
				"what it answers, stages before and after, and keeps as its receipt are the committed ledger's, whatever the mirror holds");
			assert.deepEqual(tiered.map(({ receipt: kept }) => kept?.notes), Array(4).fill(committed.notes.length));
			const retiered = (add: string[], remove: string[]) => [["issue", "edit", "7", "--repo", bName, ...(add.length === 0 ? [] : ["--add-label", add.join(",")]), "--remove-label", remove.join(",")], ownerFolder];
			assert.deepEqual(sent(from), [retiered(["tier 2"], ["tier 3"]), retiered(["tier 1"], ["tier 2"]), retiered(["tier 3"], ["tier 1"]), retiered([], ["tier 3"])], "each tier changed once, by its labels alone");
			changeStandIn((whole) => { issueOf(whole).body = bodyBefore; });
			await seedLedger((entry) => { delete entry.intents[filing]; });
			step("a checked classify answers, stages and keeps the holder, filer and notes' authors of its deciding commit's ledger, never a stale or replaced mirror's");

			// A wait's or a block's reason edited on GitHub since it was posted, still at the address its intent recorded (P4c13):
			// run again, the call stages that one reason as GitHub has it, where it is, never beside it in the words it posted.
			const reasonBody = (seed: string, said: string, text: string) => `${line}**${said}:** ${text}\n\n<!-- pi2:${intentId(seed, "pause")} -->`;
			const editReason = (seed: string, said: string, was: string, now: string, copyAt?: number) => changeStandIn((whole) => {
				const comments = issueOf(whole).comments;
				comments.find((one: { body: string }) => one.body === reasonBody(seed, said, was)).body = reasonBody(seed, said, now);
				// The person's exact copy of the words as posted, which the recorded address proves nothing of.
				if (copyAt !== undefined) comments.push({ body: reasonBody(seed, said, was), createdAt: "2026-01-04T00:00:00Z", url: address(copyAt) });
			});
			const [unstagedWait, cutBlock] = [await newTask(), await newTask()];
			const waitRun = { task: unstagedWait, seed: "own-reason-staging", op: "wait", args: { text: "On review" } }, blockRun = { task: cutBlock, seed: "own-reason-cut", op: "block", args: { text: "Cut" } };
			reset("in progress");
			out = await runs([{ ...waitRun, failApplied: true }]);
			assert.equal(out[0]!.refused, "GitHub took the reason and the change of state on #7, but pi² could not record it. Check the issue before trying again.");
			editReason("own-reason-staging", "Waiting", "On review", "On the owner's review", 7301);
			from = calls().length;
			out = await runs([waitRun, waitRun]);
			assert.deepEqual(out, [
				{ id: 7, state: "waiting", holder: "worker-b", notes: [agent("On the owner's review"), person("**Waiting:** On review")], seen: [...checks(3), `applied:${bList}:7:in_progress>waiting:2:worker-b`], staged: 1, receipt: receipt("waiting", 2) },
				{ id: 7, state: "waiting", holder: "worker-b", notes: [agent("On the owner's review"), person("**Waiting:** On review")], seen: checks(1), staged: 0, receipt: receipt("waiting", 2) }],
				"its reason once, as GitHub has it, and the person's copy of the words posted stays theirs");
			assert.deepEqual(sent(from), [], "nothing sent again");
			reset("in progress");
			out = await runs([{ ...blockRun, deny: 5 }]);
			assert.equal(out[0]!.refused, "GitHub took the reason on #7, and its state may not have changed. Check the issue before trying again.");
			editReason("own-reason-cut", "Blocked", "Cut", "Cut, edited");
			from = calls().length;
			out = await runs([blockRun]);
			assert.deepEqual(out, [{ id: 7, state: "blocked", holder: "worker-b", notes: [agent("Cut, edited")], seen: [...checks(5), `applied:${bList}:7:in_progress>blocked:1:worker-b`], staged: 1, receipt: receipt("blocked", 1) }]);
			assert.deepEqual([sent(from), labelsOf()], [[labelled(["blocked"], ["in progress"])], ["bug", "agent", "tier 3", "blocked"]], "the reason is not posted again; the state is changed once");
			const pauseIntents = (await bEntry())!.intents;
			assert.deepEqual([pauseIntents[intentId("own-reason-staging", "pause")]!.args.body, pauseIntents[intentId("own-reason-cut", "pause")]!.args.body],
				[reasonBody("own-reason-staging", "Waiting", "On review"), reasonBody("own-reason-cut", "Blocked", "Cut")], "each step's record keeps the words it posted");
			step("a wait or block run again whose reason was edited since at its recorded address stages that one reason as GitHub has it, beside the person's copy of the old words, and sends nothing twice");

			// A note or a reason edited on GitHub since it was posted, at the address its intent recorded, to take pi²'s marker out
			// (P4c14): every read reads that comment as the person's, and so does the call run again, which stages the issue as
			// GitHub has it, never the words it posted beside it as a second note. The address proves only that the comment is
			// there, not who wrote it: no credit, no holder, no row left out. Without that proof (an address that names no
			// comment, none recorded, or two comments at it), nothing is inferred, and the call stages its words as posted. None
			// at its address (N3b of #1639's review, below) is the issue as read, with no words posted stood in for it.
			const unmarked = (body: string) => body.replace(/\n\n<!-- pi2:[0-9a-f]{16} -->$/, "");
			const recordedAt = async (id: string) => String(((await bEntry())!.intents[id]!.result as { url: string }).url);
			const commentAt = (whole: { repos: Record<string, Repo> }, url: string) => issueOf(whole).comments.find((one: { url: string }) => one.url === url);
			const probe = async (run: object, change: (whole: { repos: Record<string, Repo> }) => void, refused = "not public: staging failed") => {
				const saved = JSON.stringify(issueOf({ repos: repos() }));
				changeStandIn(change);
				const [one] = await runs([{ ...run, probe: true }]);
				changeStandIn((whole) => { Object.assign(issueOf(whole), JSON.parse(saved)); });
				assert.equal(one!.refused, refused);
				return one!.staging;
			};
			const [unmarkedNote, unmarkedWait, unmarkedBlock] = [await newTask(), await newTask(), await newTask()];
			const noteId = intentId("own-note-unmarked", "note"), notePosted = noteBody("own-note-unmarked"), noteRun = { task: unmarkedNote, seed: "own-note-unmarked" };
			reset("in progress");
			out = await runs([{ ...noteRun, failApplied: true }]);
			assert.equal(out[0]!.refused, "not public: staging failed");
			const noteAt = await recordedAt(noteId);
			changeStandIn((whole) => {
				commentAt(whole, noteAt).body = unmarked(notePosted);
				// The person's exact copy of the words as posted, at another address, which proves nothing.
				issueOf(whole).comments.push({ body: notePosted, createdAt: "2026-01-05T00:00:00Z", url: address(7401) });
			});
			const theirs = [person("A checked note"), person("A checked note")];
			from = calls().length;
			const issueAddress = `https://github.com/${bName}/issues/7`;
			const recordAt = (url: string | undefined) => seedLedger((entry) => {
				if (url === undefined) delete entry.intents[noteId]!.result;
				else entry.intents[noteId]!.result = { url };
			});
			await recordAt(issueAddress);
			assert.deepEqual(await probe(noteRun, (whole) => { commentAt(whole, noteAt).url = issueAddress; }), [...theirs, agent("A checked note")], "an address that names no comment proves nothing");
			await recordAt(undefined);
			// With no address, the lone exact copy is read as the note posted, as every read reads it (#1624), and left out as such.
			assert.deepEqual(await probe(noteRun, () => {}), [person("A checked note"), agent("A checked note")], "nor does a write with no address recorded");
			await recordAt(noteAt);
			assert.deepEqual(await probe(noteRun, (whole) => { issueOf(whole).comments.push({ body: "Another", createdAt: "2026-01-05T00:00:00Z", url: noteAt }); }),
				[...theirs, person("Another"), agent("A checked note")], "nor two comments at the one address, both kept");
			assert.deepEqual(await probe(noteRun, (whole) => { issueOf(whole).comments.splice(1, 1); }), [person("A checked note")], "a comment gone is not stood in for, and its copy elsewhere stays the person's");
			out = await runs([noteRun, noteRun]);
			assert.deepEqual(out.map(({ notes, staged, receipt: kept, seen }) => [notes, staged, kept?.notes, seen.at(-1)]), [
				[theirs, 1, 2, `applied:${bList}:7:2`],
				[theirs, 0, 2, "check"]], "the note at its address is the person's, the copy stays theirs, and no note in the words posted is staged beside them");
			assert.deepEqual(sent(from), [], "nothing posted again");
			assert.equal((await bEntry())!.intents[noteId]!.args.body, notePosted, "the step's record keeps the words it posted");

			// A wait's reason edited to another agent's take, whose marker it carries away from the take's recorded address: the
			// person's note, which names no holder; and a block's reason with its marker taken out, whose state is changed once.
			const tookBoth = "GitHub took the reason and the change of state on #7, but pi² could not record it. Check the issue before trying again.";
			const waitPosted = reasonBody("own-reason-unmarked", "Waiting", "Held"), waitRun2 = { task: unmarkedWait, seed: "own-reason-unmarked", op: "wait", args: { text: "Held" } };
			const falseId = intentId("own-unmarked-take", "claim"), falseBody = `${line}Taken by an agent that was deleted, in conversation 93.\n\n<!-- pi2:${falseId} -->`;
			await seedTake(falseId, falseBody, other, address(7402));
			reset("in progress");
			out = await runs([{ ...waitRun2, failApplied: true }]);
			assert.equal(out[0]!.refused, tookBoth);
			const waitAt = await recordedAt(intentId("own-reason-unmarked", "pause"));
			changeStandIn((whole) => {
				commentAt(whole, waitAt).body = falseBody;
				issueOf(whole).comments.push({ body: waitPosted, createdAt: "2026-01-05T00:00:00Z", url: address(7403) });
			});
			assert.deepEqual(await probe(waitRun2, (whole) => { issueOf(whole).comments.splice(1, 1); }, tookBoth), [person("**Waiting:** Held")], "a reason gone is not stood in for");
			from = calls().length;
			out = await runs([waitRun2, waitRun2]);
			const waitNotes = [person("Taken by an agent that was deleted, in conversation 93."), person("**Waiting:** Held")];
			assert.deepEqual(out, [
				{ id: 7, state: "waiting", holder: "worker-b", notes: waitNotes, seen: [...checks(3), `applied:${bList}:7:in_progress>waiting:2:worker-b`], staged: 1, receipt: receipt("waiting", 2) },
				{ id: 7, state: "waiting", holder: "worker-b", notes: waitNotes, seen: checks(1), staged: 0, receipt: receipt("waiting", 2) }],
				"the reason at its address is the person's note, worker-c is given no hold, and no reason in the words posted is staged beside it");
			assert.deepEqual(sent(from), [], "nothing sent again");
			const blockPosted = reasonBody("own-reason-unmarked-block", "Blocked", "Stuck"), blockRun2 = { task: unmarkedBlock, seed: "own-reason-unmarked-block", op: "block", args: { text: "Stuck" } };
			reset("in progress");
			out = await runs([{ ...blockRun2, deny: 5 }]);
			assert.equal(out[0]!.refused, "GitHub took the reason on #7, and its state may not have changed. Check the issue before trying again.");
			const blockAt = await recordedAt(intentId("own-reason-unmarked-block", "pause"));
			changeStandIn((whole) => { commentAt(whole, blockAt).body = unmarked(blockPosted); });
			from = calls().length;
			out = await runs([blockRun2]);
			assert.deepEqual(out, [{ id: 7, state: "blocked", holder: "worker-b", notes: [person("**Blocked:** Stuck")], seen: [...checks(5), `applied:${bList}:7:in_progress>blocked:1:worker-b`], staged: 1, receipt: receipt("blocked", 1) }]);
			assert.deepEqual([sent(from), labelsOf()], [[labelled(["blocked"], ["in progress"])], ["bug", "agent", "tier 3", "blocked"]], "the reason is not posted again; the state is changed once");
			step("a note, wait or block run again whose comment lost its marker at its recorded address stages the person's comment as theirs, once, with no note in its old words, no credit and no holder");

			// A note or a reason GitHub took whose record has no address (an older record, or an answer lost), that GitHub holds with
			// other line ends or space around it (N3a of #1639's review): the shared parse proves it this call's by its one text as
			// P1 compares texts (`normalText`), so it is left out as the comment as posted is, and staged and kept once, in the
			// words posted, with the transition checked against the issue before it. Copies of it, alike, still prove nothing.
			const crlf = (body: string) => `${body.replace(/\n/g, "\r\n")}\r\n`, spaced = (body: string) => `${body}\n  \n`;
			const reshape = (body: string, to: (body: string) => string) => changeStandIn((whole) => { issueOf(whole).comments.find((one: { body: string }) => one.body === body).body = to(body); });
			const addressless = (id: string) => seedLedger((entry) => { delete entry.intents[id]!.result; });
			const [shapedNote, lostNote, shapedWait, shapedBlock] = [await newTask(), await newTask(), await newTask(), await newTask()];
			const shapedId = intentId("own-note-shaped", "note"), shapedPosted = noteBody("own-note-shaped"), shapedRun = { task: shapedNote, seed: "own-note-shaped" };
			reset("in progress");
			out = await runs([{ ...shapedRun, failApplied: true }]);
			assert.equal(out[0]!.refused, "not public: staging failed");
			await addressless(shapedId);
			reshape(shapedPosted, crlf);
			// Two copies, the one as GitHub has it and the other as posted, cannot be told apart: neither is left out, as before.
			assert.deepEqual(await probe(shapedRun, (whole) => { issueOf(whole).comments.push({ body: shapedPosted, createdAt: "2026-01-06T00:00:00Z", url: address(7501) }); }),
				[person("A checked note"), person("A checked note"), agent("A checked note")], "copies alike stay the person's");
			from = calls().length;
			out = await runs([shapedRun, shapedRun]);
			assert.deepEqual(out.map(({ notes, staged, receipt: kept, seen }) => [notes, staged, kept?.notes, seen.at(-1)]), [
				[[agent("A checked note")], 1, 1, `applied:${bList}:7:1`],
				[[agent("A checked note")], 0, 1, "check"]], "its one note, other line ends and all, counted once in what is staged and kept");
			assert.deepEqual([sent(from), (await bEntry())!.intents[shapedId]!.args.body], [[], shapedPosted], "nothing posted again, and the record keeps the words posted");

			// Its answer lost: the decision reads the write still pending, with no address, and the call run again looks for it
			// by the same proof, never posting it again.
			const lostId = intentId("own-note-shaped-lost", "note"), lostPosted = noteBody("own-note-shaped-lost"), lostShapedRun = { task: lostNote, seed: "own-note-shaped-lost" };
			reset("in progress");
			out = await runs([{ ...lostShapedRun, after: { on: "comment" } }]);
			assert.match(String(out[0]!.refused), /the answer was lost/);
			assert.equal((await bEntry())!.intents[lostId]!.state, "pending");
			reshape(lostPosted, spaced);
			from = calls().length;
			out = await runs([lostShapedRun]);
			assert.deepEqual(out.map(({ notes, staged, receipt: kept }) => [notes, staged, kept?.notes]), [[[agent("A checked note")], 1, 1]], "found once, staged once");
			assert.deepEqual([sent(from), (await bEntry())!.intents[lostId]!.state], [[], "done"], "looked for, never posted again");

			// A wait whose reason and state GitHub both took, and a block whose state was refused after its reason: each reason
			// once, the state changed once, and the hold the transition is checked against the take's, as before the reason.
			const shapedWaitPosted = reasonBody("own-reason-shaped", "Waiting", "Held"), shapedWaitRun = { task: shapedWait, seed: "own-reason-shaped", op: "wait", args: { text: "Held" } };
			reset("in progress");
			out = await runs([{ ...shapedWaitRun, failApplied: true }]);
			assert.equal(out[0]!.refused, tookBoth);
			await addressless(intentId("own-reason-shaped", "pause"));
			reshape(shapedWaitPosted, crlf);
			from = calls().length;
			out = await runs([shapedWaitRun, shapedWaitRun]);
			assert.deepEqual(out, [
				{ id: 7, state: "waiting", holder: "worker-b", notes: [agent("Held")], seen: [...checks(3), `applied:${bList}:7:in_progress>waiting:1:worker-b`], staged: 1, receipt: receipt("waiting", 1) },
				{ id: 7, state: "waiting", holder: "worker-b", notes: [agent("Held")], seen: checks(1), staged: 0, receipt: receipt("waiting", 1) }], "its reason once");
			assert.deepEqual(sent(from), [], "nothing sent again");
			const shapedBlockPosted = reasonBody("own-reason-shaped-block", "Blocked", "Stuck"), shapedBlockRun = { task: shapedBlock, seed: "own-reason-shaped-block", op: "block", args: { text: "Stuck" } };
			reset("in progress");
			out = await runs([{ ...shapedBlockRun, deny: 5 }]);
			assert.equal(out[0]!.refused, "GitHub took the reason on #7, and its state may not have changed. Check the issue before trying again.");
			await addressless(intentId("own-reason-shaped-block", "pause"));
			reshape(shapedBlockPosted, spaced);
			from = calls().length;
			out = await runs([shapedBlockRun]);
			assert.deepEqual(out, [{ id: 7, state: "blocked", holder: "worker-b", notes: [agent("Stuck")], seen: [...checks(5), `applied:${bList}:7:in_progress>blocked:1:worker-b`], staged: 1, receipt: receipt("blocked", 1) }]);
			assert.deepEqual([sent(from), labelsOf()], [[labelled(["blocked"], ["in progress"])], ["bug", "agent", "tier 3", "blocked"]], "the reason is not posted again; the state is changed once");
			step("a note, wait or block run again whose comment GitHub took with no address recorded, held with other line ends or space around it, counts it once, sending nothing twice");

			// A note or a reason GitHub confirmed at an address on this issue that its intent recorded, whose staging failed, and
			// which the issue as read no longer holds at that address (N3b of #1639's review): deleted, or left out of the read,
			// which is no proof of either. The call run again stages and keeps the issue as the shared parse reads it, never the
			// words it posted stood in for the comment; its record keeps the words and the address, as the evidence of what it
			// posted, and nothing is posted again. The holder and the transition's check are the parse's, as before: a take the
			// read lacks too is no hold. An address of another issue's comment proves nothing here, and keeps the words posted.
			const goneComment = (url: string) => changeStandIn((whole) => { issueOf(whole).comments = issueOf(whole).comments.filter((one: { url: string }) => one.url !== url); });
			const [goneNote, goneWait, goneBlock] = [await newTask(), await newTask(), await newTask()];
			const goneNoteId = intentId("own-note-gone", "note"), goneNoteRun = { task: goneNote, seed: "own-note-gone" };
			reset("in progress");
			out = await runs([{ ...goneNoteRun, failApplied: true }]);
			assert.equal(out[0]!.refused, "not public: staging failed");
			const goneNoteAt = await recordedAt(goneNoteId);
			goneComment(goneNoteAt);
			const recordGone = (url: string) => seedLedger((entry) => { entry.intents[goneNoteId]!.result = { url }; });
			await recordGone(`https://github.com/${bName}/issues/8#issuecomment-7601`);
			assert.deepEqual(await probe(goneNoteRun, () => {}), [agent("A checked note")], "an address on another issue proves nothing, and the words posted stay");
			await recordGone(goneNoteAt);
			from = calls().length;
			out = await runs([goneNoteRun, goneNoteRun]);
			assert.deepEqual(out.map(({ notes, staged, receipt: kept, seen }) => [notes, staged, kept?.notes, seen.at(-1)]), [
				[[], 1, 0, `applied:${bList}:7:0`],
				[[], 0, 0, "check"]], "the issue as read, with no note in the words posted stood in for the one gone, staged and kept once");
			const goneNoteIntent = (await bEntry())!.intents[goneNoteId]!;
			assert.deepEqual([sent(from), goneNoteIntent.state, goneNoteIntent.args.body, goneNoteIntent.result], [[], "done", noteBody("own-note-gone"), { url: goneNoteAt }],
				"nothing posted again, and the record keeps the words and the address it posted at");

			const goneWaitRun = { task: goneWait, seed: "own-reason-gone", op: "wait", args: { text: "Gone" } };
			reset("in progress");
			out = await runs([{ ...goneWaitRun, failApplied: true }]);
			assert.equal(out[0]!.refused, tookBoth);
			const goneWaitAt = await recordedAt(intentId("own-reason-gone", "pause"));
			goneComment(goneWaitAt);
			// The take gone from the read too: no hold is made up from what is missing, so the wait is refused, writing nothing.
			from = calls().length;
			const unheld = await probe(goneWaitRun, (whole) => { issueOf(whole).comments = []; }, "GitHub may have taken the reason and the change of state on #7 already. Check the issue before trying again.");
			assert.deepEqual([unheld, sent(from)], [null, []], "refused before staging, nothing sent");
			out = await runs([goneWaitRun, goneWaitRun]);
			assert.deepEqual(out, [
				{ id: 7, state: "waiting", holder: "worker-b", notes: [], seen: [...checks(3), `applied:${bList}:7:in_progress>waiting:0:worker-b`], staged: 1, receipt: receipt("waiting", 0) },
				{ id: 7, state: "waiting", holder: "worker-b", notes: [], seen: checks(1), staged: 0, receipt: receipt("waiting", 0) }], "the take's holder, and no reason stood in for the one gone");
			assert.deepEqual([sent(from), (await bEntry())!.intents[intentId("own-reason-gone", "pause")]!.result], [[], { url: goneWaitAt }], "nothing sent again, the address kept");

			const goneBlockRun = { task: goneBlock, seed: "own-reason-gone-block", op: "block", args: { text: "Gone too" } };
			reset("in progress");
			out = await runs([{ ...goneBlockRun, deny: 5 }]);
			assert.equal(out[0]!.refused, "GitHub took the reason on #7, and its state may not have changed. Check the issue before trying again.");
			goneComment(await recordedAt(intentId("own-reason-gone-block", "pause")));
			from = calls().length;
			out = await runs([goneBlockRun]);
			assert.deepEqual(out, [{ id: 7, state: "blocked", holder: "worker-b", notes: [], seen: [...checks(5), `applied:${bList}:7:in_progress>blocked:0:worker-b`], staged: 1, receipt: receipt("blocked", 0) }]);
			assert.deepEqual([sent(from), labelsOf()], [[labelled(["blocked"], ["in progress"])], ["bug", "agent", "tier 3", "blocked"]], "the reason is not posted again; the state is changed once");
			step("a note, wait or block run again whose comment GitHub confirmed at a recorded address on the issue, absent from it now, stages the issue as read, with nothing stood in for it, granted or sent again");

			changeStandIn((whole) => { whole.repos[bName] = JSON.parse(bSaved); });
			await seedLedger((entry) => { for (const id of Object.keys(entry.intents)) if (!ledger.has(id)) delete entry.intents[id]; });
			assert.deepEqual(calls().slice(first).filter(({ args }) => args[1] === "comment").length, 18, "each comment posted once");
		}

		{
			const bBefore = repos()[bName]!, ledgerBefore = new Set(Object.keys((await bEntry())!.intents));
			const authorOf = async (kind: "issue" | "pull", number: number, ref: object = {}) =>
				recordedGithubAuthor(await journal(), { projectId: top, list: bList, owner, repository: bRepo, kind, number, ...ref });
			const evidence = async (seed: string, action: string) => (await bEntry())?.intents[intentId(seed, action)]?.created;
			assert.equal(await evidence("reservation", "issue.create"), undefined, "no actor, no evidence");
			assert.equal(await authorOf("issue", 10), "unknown");
			const made = [
				["issue.create", "direct-agent", { title: "Direct by agent", body: "Direct by agent", by: bAuthor }, 11],
				["issue.create", "direct-person", { title: "Direct by person", body: "Direct by person", by: { kind: "person" } }, 12],
				["pr.create", "direct-pull", { title: "Direct pull", body: "Direct pull", head: "direct-b", base: "main", openedBy: 202, by: bAuthor }, 13],
				["issue.create", "no-agent-id", { title: "No agent id", body: "No agent id", by: { kind: "agent", conversationId: 202 } }, 14],
				["issue.create", "watcher", { title: "Watcher", body: "Watcher", by: { kind: "watcher", agentId: "w", conversationId: 5 } }, 15],
				["pr.create", "pull-no-actor", { title: "No actor", body: "No actor", head: "direct-c", base: "main", openedBy: 202 }, 16],
			] as const;
			for (const [action, seed, args] of made) assert.equal(await writeResult(action, args, seed, "original"), "done");
			for (const [action, seed, , number] of made) {
				const kind = action === "pr.create" ? "pull" : "issue";
				assert.deepEqual((await bEntry())?.intents[intentId(seed, action)]?.result, { number, url: `https://github.com/${bName}/${kind === "pull" ? "pull" : "issues"}/${number}` });
			}
			assert.deepEqual(await evidence("direct-agent", "issue.create"), { repository: bRepo, kind: "issue", number: 11, author: "agent" });
			assert.deepEqual(await evidence("direct-person", "issue.create"), { repository: bRepo, kind: "issue", number: 12, author: "person" });
			assert.deepEqual(await evidence("direct-pull", "pr.create"), { repository: bRepo, kind: "pull", number: 13, author: "agent" });
			for (const [seed, action] of [["no-agent-id", "issue.create"], ["watcher", "issue.create"], ["pull-no-actor", "pr.create"]]) assert.equal(await evidence(seed!, action!), undefined, seed);
			assert.deepEqual([await authorOf("issue", 11), await authorOf("issue", 12), await authorOf("pull", 13), await authorOf("issue", 14), await authorOf("issue", 15), await authorOf("pull", 16)],
				["agent", "person", "agent", "unknown", "unknown", "unknown"]);
			assert.deepEqual([await authorOf("pull", 11), await authorOf("issue", 13), await authorOf("issue", 17), await authorOf("issue", 0), await authorOf("issue", 11.5)], ["unknown", "unknown", "unknown", "unknown", "unknown"], "wrong kind or number");
			assert.deepEqual([await authorOf("issue", 11, { owner: inherits }), await authorOf("issue", 11, { projectId: foreign }), await authorOf("issue", 11, { list: aList }),
				await authorOf("issue", 11, { repository: attached.repository }), await authorOf("issue", 11, { repository: { owner: "EXAMPLE", name: "List-B" } })],
				["unknown", "unknown", "unknown", "unknown", "agent"], "exact list, owner and repository; GitHub's names ignore case");
			// A marker copied into another item, and the listing's default or marker-read filer, never become evidence.
			const copied = repos()[bName]!.issues.find((issue) => issue.number === 11)!;
			changeStandIn((whole) => { whole.repos[bName].issues.push({ ...copied, number: 90, title: "Copied", url: `https://github.com/${bName}/issues/90` }); });
			await readGithubList(await resolve(bList), true);
			assert.deepEqual(buckets()[bName].issues.find((issue: any) => issue.id === 90).filedBy, person, "the copy is not pi²'s filing (#1624)");
			assert.deepEqual(buckets()[bName].issues.find((issue: any) => issue.id === 11).filedBy, bAuthor, "the issue the create answered is");
			assert.equal(await authorOf("issue", 90), "unknown");
			assert.equal(await authorOf("issue", 14), "unknown");
			assert.ok(!disk().includes("\"created\":"), "the evidence stays out of the listing");
			// Recorded only on the direct path: an evidence-shaped record of another origin or number, or a legacy one, is not read.
			await seedLedger((entry) => {
				const one = entry.intents[intentId("direct-agent", "issue.create")]!;
				entry.intents.otherOwner = { ...one, id: "otherOwner", origin: { ...bOrigin, owner: inherits }, result: { number: 50 }, created: { ...one.created!, number: 50 } };
				entry.intents.wrongNumber = { ...one, id: "wrongNumber", result: { number: 52 }, created: { ...one.created!, number: 51 } };
				const { created: _created, ...legacy } = one;
				entry.intents.legacy = { ...legacy, id: "legacy", result: { number: 53 } };
				entry.intents.pendingOne = { ...one, id: "pendingOne", state: "pending", result: { number: 54 }, created: { ...one.created!, number: 54 } };
				entry.intents.asPull = { ...one, id: "asPull", result: { number: 55 }, created: { ...one.created!, kind: "pull", number: 55 } };
				entry.intents.twice = { ...one, id: "twice", created: { ...one.created!, author: "person" } };
			});
			assert.deepEqual([await authorOf("issue", 50), await authorOf("issue", 51), await authorOf("issue", 52), await authorOf("issue", 53), await authorOf("issue", 54), await authorOf("pull", 55), await authorOf("issue", 11)],
				["unknown", "unknown", "unknown", "unknown", "unknown", "unknown", "unknown"]);
			const flatDoc: GithubDoc = { projects: { [top]: { repository: bRepo, openedBy: {}, intents: { flat: { id: "flat", action: "issue.create", args: { by: bAuthor }, at: 1, state: "done", result: { number: 11 } } } } } };
			assert.equal(recordedGithubAuthor(flatDoc, { projectId: top, list: bList, owner, repository: bRepo, kind: "issue", number: 11 }), "unknown", "old flat records give nothing");
			await seedLedger((entry) => { for (const id of Object.keys(entry.intents)) if (!ledgerBefore.has(id)) delete entry.intents[id]; });
			changeStandIn((whole) => { whole.repos[bName] = bBefore; });
			await readGithubList(await resolve(bList), true);
			assert.equal(await authorOf("issue", 11), "unknown", "pruned with its intent");
		}
		step("a direct checked create keeps its own reply and explicit actor as private evidence; nothing else does");

		{
			// #1389's GitHub adapter seam: a digest of the checked binding in the caller's commit, and a snapshot from the one
			// coalesced read, with stand-in direct evidence planted in B's ledger and none read from anything shown.
			const savedB = JSON.stringify(repos()[bName]), ledgerBefore = new Set(Object.keys((await bEntry())!.intents));
			const count = () => started().trim().split("\n").length;
			const site = await resolve(bList), siteA = await resolve(aList);
			const digestOf = (one: GithubListSite) => commit(async (tx) => {
				const before = count();
				try { return await githubWorkSiteDigestIn(tx, one); } finally { assert.equal(count(), before, "no gh in the caller's commit"); }
			});
			const warm = async (one: GithubListSite, labels: boolean, state: GithubWorkSnapshot["state"]) => {
				const before = count();
				const answer = await readGithubWorkSnapshot(one, { labels });
				assert.equal(count(), before, "no gh within the minute, to fill a gap or otherwise");
				assert.equal(answer.state, state);
				assert.ok(Object.isFrozen(answer));
				if (answer.state !== "complete") assert.deepEqual(Object.keys(answer), ["state"]);
				return answer.state === "complete" ? answer.rows : undefined;
			};
			const byItem = (x: { kind: string; number: number }, y: { kind: string; number: number }) => x.number - y.number || x.kind.localeCompare(y.kind);
			const openIn = (name: string, labels: boolean, openers: Record<string, "person" | "agent"> = {}) => {
				const { issues, pulls } = repos()[name] as any;
				return [...issues.map((one: any) => ["issue", one]), ...pulls.map((one: any) => ["pull", one])].filter(([, one]) => one.state === "OPEN").map(([kind, one]) => ({
					kind, number: one.number,
					...(Object.hasOwn(openers, `${kind} ${one.number}`) ? { opener: { recorded: openers[`${kind} ${one.number}`] } } : {}),
					...(labels ? { labels: (one.labels ?? []).map(({ id }: { id: string }) => ({ id })).sort((x: { id: string }, y: { id: string }) => x.id < y.id ? -1 : 1) } : {}),
				})).sort(byItem);
			};
			const shownNothing = (rows: readonly unknown[]) => {
				const text = JSON.stringify(rows);
				for (const row of rows as any[]) {
					assert.ok(Object.isFrozen(row) && Object.keys(row).every((key) => ["kind", "number", "opener", "labels"].includes(key)), JSON.stringify(row));
					if (row.opener !== undefined) assert.ok(Object.isFrozen(row.opener) && JSON.stringify(Object.keys(row.opener)) === '["recorded"]');
					for (const label of row.labels ?? []) assert.ok(Object.isFrozen(row.labels) && Object.isFrozen(label) && JSON.stringify(Object.keys(label)) === '["id"]', "a label has its id alone, no actor");
				}
				assert.doesNotMatch(text, /title|name|login|author|actor|error|url|body|pi2:|example|triage|\//, "no presentation field, name, marker or path");
				for (const path of [folder, ownerFolder, home]) assert.ok(!text.includes(path));
			};
			const snapshotOf = async (one: GithubListSite, labels: boolean) => {
				const rows = (await warm(one, labels, "complete"))!;
				shownNothing(rows);
				return [...rows].sort(byItem);
			};
			try {
				// Stand-in direct evidence: B's #7 by an agent, B's pull #8 by the person; around them, records that must not count.
				const done = (id: string, kind: "issue" | "pull", number: number, author: "person" | "agent", more: Partial<Intent> = {}): Intent => ({
					id, action: kind === "pull" ? "pr.create" : "issue.create", args: {}, at: 1, state: "done", origin: bOrigin, result: { number },
					created: { repository: bRepo, kind, number, author }, ...more,
				} as Intent);
				await seedLedger((entry) => {
					Object.assign(entry.intents, {
						standInAgent: done("standInAgent", "issue", 7, "agent"),
						standInPerson: done("standInPerson", "pull", 8, "person"),
						// The same number on another list, another owner and another repository: none is B's.
						otherList: done("otherList", "issue", 7, "person", { origin: { projectId: top, list: aList, owner: top } }),
						otherOwner: done("otherOwner", "issue", 7, "person", { origin: { ...bOrigin, owner: inherits } }),
						otherRepository: done("otherRepository", "pull", 8, "agent", { created: { repository: attached.repository!, kind: "pull", number: 8, author: "agent" } }),
						// Malformed: "7" in both the evidence and the reply is not the number 7, and must not make #7 ambiguous.
						stringNumber: done("stringNumber", "issue", "7" as never, "person", { result: { number: "7" } }),
					});
				});
				// Labels pi²'s own writes put on the stand-in's items have names alone; give each an id, as GitHub's answers do.
				changeStandIn((w) => {
					for (const one of [...w.repos[bName].issues, ...w.repos[bName].pulls]) one.labels = (one.labels ?? []).map((label: any, at: number) => ({ id: `LA_kwDOfixtureSet${one.number}x${at}`, ...label }));
				});
				const labelledB = JSON.stringify(repos()[bName]);
				await readGithubList(site, true);
				const openers = { "issue 7": "agent", "pull 8": "person" } as const;
				const plain = await snapshotOf(site, false);
				assert.deepEqual(plain, openIn(bName, false, openers));
				assert.ok(plain.every((row) => !Object.hasOwn(row, "labels")), "labels not asked for are left out entirely");
				const labelled = await snapshotOf(site, true);
				assert.deepEqual(labelled, openIn(bName, true, openers));
				assert.ok(labelled.some((row) => row.labels!.length > 0) && labelled.every((row) => Array.isArray(row.labels)));
				assert.deepEqual(await snapshotOf(site, false), plain, "a warm request answers again from the same read");
				// Who opened what is judged from the journal as committed when the snapshot is taken, not as it was at the read.
				const planted = (await bEntry())!.intents;
				await seedLedger((entry) => {
					delete entry.intents.standInAgent;
					entry.intents.secondOpener = done("secondOpener", "pull", 8, "agent");
				});
				assert.deepEqual(await snapshotOf(site, false), openIn(bName, false), "a pruned record gives nothing; two different records give nothing");
				await seedLedger((entry) => {
					delete entry.intents.secondOpener;
					entry.intents.standInAgent = planted.standInAgent!;
				});
				assert.deepEqual(await snapshotOf(site, false), plain);
				await assertOpenUnexposed(site);
				step("a work snapshot gives kinds, numbers, direct evidence alone and label ids only when asked, from the warm read");

				const digest = await digestOf(site);
				assert.match(digest, /^[0-9a-f]{64}$/);
				assert.equal(await digestOf(await resolve(bList)), digest, "the same binding, resolved again");
				assert.notEqual(await digestOf(siteA), digest);
				await assert.rejects(digestOf({ ...site }), GithubListRefusal, "a copied site is not a checked one");
				assert.equal(await warm({ ...site }, false, "failed"), undefined);
				// The site's project is the caller's copy: changing it changes nothing that is read or judged.
				const mutable = await resolve(bList);
				Object.assign(mutable.target.project, { id: foreign, repository: attached.repository });
				assert.deepEqual(await snapshotOf(mutable, false), plain);
				assert.equal(await digestOf(mutable), digest);
				await setTeam((row) => { row.list = "own"; });
				try {
					await assert.rejects(digestOf(site), GithubListRefusal);
					await warm(site, false, "failed");
				} finally { await setTeam((row) => { row.list = bRepo; }); }
				assert.equal(await digestOf(site), digest, "the restored binding is the same binding");
				// Nothing was read while B was detached, so nothing pruned its clock (only a publishing read's save does) and no
				// refused read dropped its observation (B2's in-flight detach, which answers partial): the identical binding's
				// clock and its newest complete observation are still current, and reuse them, reading nothing again.
				assert.deepEqual(await snapshotOf(site, false), plain);
				step("the site digest is checked in the caller's commit; a copied, changed or detached site fails, and an identical one restored with no read in flight reuses its current observation");

				// The same numbers on A: B's evidence for #7 is not A's, nor is the record whose origin names A but sits in B's ledger.
				await readGithubList(siteA, true);
				const onA = await snapshotOf(siteA, false);
				assert.deepEqual(onA, openIn(aName, false));
				assert.ok(onA.some((row) => row.kind === "issue" && row.number === 7) && onA.every((row) => row.opener === undefined));
				step("another list's same number has no evidence of this one's");

				changeStandIn((w) => { w.repos[bName].issues.find((one: any) => one.number === 7).labels = Array.from({ length: 100 }, (_, at) => ({ id: `LA_kwDOfixtureCut${at}`, name: `cut ${at}`, description: "", color: "ededed" })); });
				await readGithubList(site, true);
				await warm(site, true, "partial");
				assert.deepEqual(await snapshotOf(site, false), plain, "labels not whole do not matter when not asked for");
				changeStandIn((w) => { w.repos[bName] = JSON.parse(labelledB); w.repos[bName].pulls[0].number = 7; });
				await readGithubList(site, true);
				await warm(site, false, "partial");
				await warm(site, true, "partial");
				changeStandIn((w) => { w.repos[bName] = JSON.parse(labelledB); w.fail = { match: `pr list --repo ${bName} --state open`, kind: "rate_limited" }; });
				await assert.rejects(readGithubList(site, true), { kind: "rate_limited" });
				clearGh();
				await warm(site, false, "failed");
				await readGithubList(site, true);
				assert.deepEqual(await snapshotOf(site, false), plain);
				step("labels cut short are partial only when asked for; numbers not whole are partial either way; a failed read fails");
			} finally {
				clearGh();
				changeStandIn((w) => { w.repos[bName] = JSON.parse(savedB); });
				await seedLedger((entry) => { for (const id of Object.keys(entry.intents)) if (!ledgerBefore.has(id)) delete entry.intents[id]; });
				await readGithubList(await resolve(bList), true);
			}
		}

		await setTeam((row) => { row.list = "above"; }, inherits);
		await setProject((row) => { row.repository = attached.repository; });
		const aOrigin = { projectId: top, list: aList, owner: top };
		const topMerge = hash(`${hash(`${top}\nchecked-top-merge`)}\npr.merge`);
		const topEntry = async () => (await journal()).projects[top]!.checked![aList]!;
		await interrupted("before", merge.map((arg) => arg === bName ? aName : arg), "pr.merge", { number: 8 }, "checked-top-merge", "original", aList);
		await commit(async (tx) => {
			const shared = (await tx.doc(Github) as unknown as GithubDoc).projects[top]!;
			delete shared.intents[lostId];
			shared.checked![aList]!.openedBy[8] = { conversationId: 909, at: 1, origin: aOrigin };
			shared.checked![aList]!.intents.checkedUnreceipted = { id: "checkedUnreceipted", action: "issue.create", args: {}, at: 0, state: "done", origin: aOrigin };
			for (let i = 0; i < 2000; i++) shared.intents[`flat${i}`] = { id: `flat${i}`, action: "issue.edit", args: {}, at: i + 10, state: "done" };
		});
		const checkedBeforeFlat = JSON.stringify(await topEntry());
		const currentPullA = repos()[aName]!.pulls[0];
		changeStandIn((whole) => { whole.repos[aName].pulls[0] = { ...currentPullA, state: "CLOSED", closedAt: staleDate, updatedAt: staleDate }; });
		from = calls().length;
		await readListing(attached, true);
		assert.ok(calls().slice(from).every(({ args }) => args[1] === "list"), "flat listing never looks for a checked merge");
		assert.deepEqual(buckets()[aName].pulls[0].openedBy, { conversationId: 101 });
		assert.equal((await topEntry()).intents[topMerge]?.state, "pending");
		const beforeFlatRecovery = started();
		assert.equal(await writeResult("pr.merge", { number: 8 }, "checked-top-merge", "flat-recovery", aList), "done");
		assert.match(String(await writeResult("pr.merge", { number: 8 }, "checked-top-merge", "flat", aList)), /permission changed/);
		assert.equal(started(), beforeFlatRecovery);
		const flatTitle = "Flat trim, not checked trim";
		from = calls().length;
		assert.equal(await writeResult("issue.edit", { number: 7, title: flatTitle, body: flatTitle }, "flat-trim", "flat", aList), "done");
		assertCommands(from, [editArgs(flatTitle).map((arg) => arg === bName ? aName : arg)], folder);
		const mixed = (await journal()).projects[top]!;
		assert.equal(Object.values(mixed.intents).filter((intent) => intent.state === "done").length, 2000);
		assert.equal(JSON.stringify(await topEntry()), checkedBeforeFlat, "flat trim counted and evicted only flat records");
		from = calls().length;
		await reconcileGithubList(a, "active");
		assertCommands(from, [mergeLook.map((arg) => arg === bName ? aName : arg)], folder);
		assert.deepEqual([(await topEntry()).intents[topMerge]?.state, (await topEntry()).intents[topMerge]?.origin], ["pending", aOrigin]);
		const beforeFlatSettle = started();
		await assert.rejects(async () => listingFeature.handlers!["github.settle"]!({ projectId: top, intent: topMerge, happened: true }, undefined as never), /not waiting/);
		assert.equal(started(), beforeFlatSettle);
		assert.equal((await topEntry()).intents[topMerge]?.state, "pending");
		const beforeWarm = started();
		await readGithubList(a);
		assert.equal(started(), beforeWarm);
		await readGithubList(liveB, true); // Save the warm projection without another read of A.
		assert.deepEqual([buckets()[aName].pulls[0].openedBy, buckets()[aName].pulls[0].origin], [{ conversationId: 909 }, aOrigin]);
		assert.deepEqual(aReply().pulls[0].openedBy, { conversationId: 101 }, "flat event did not use checked attribution");
		await show(8, true); // A flat show replaced the in-memory row; the unchanged closed PR is not fetched below.
		await readGithubList(a, true);
		assert.deepEqual([buckets()[aName].pulls[0].openedBy, buckets()[aName].pulls[0].origin], [{ conversationId: 909 }, aOrigin]);
		const savedTop = JSON.stringify(await topEntry());
		await setTeam((row) => { row.list = "own"; });
		await setProject((row) => { row.repository = bRepo; });
		assert.equal(await writeResult("issue.edit", { number: 7, title: "Flat reattach reset", body: "Flat reattach reset" }, "flat-reset", "flat", bList), "done");
		const resetTop = (await journal()).projects[top]!;
		assert.deepEqual([resetTop.repository, resetTop.openedBy, Object.keys(resetTop.intents).length], [bRepo, {}, 1]);
		assert.equal(JSON.stringify(await topEntry()), savedTop, "flat reset preserved the old checked locator and records byte for byte");
		await setProject((row) => { row.repository = attached.repository; });
		await setTeam((row) => { row.list = bRepo; });
		changeStandIn((whole) => { whole.repos[aName].pulls[0] = currentPullA; });
		step("mixed top journal separates flat recovery, attribution, settlement, trim and reset");

		await listingFeature.start!();
		holdIssue("detach-reattach", bName);
		const beforeDetach = disk(), oldBatch = readGithubList(liveB, true);
		void oldBatch.catch(() => {});
		try {
			await held("detach-reattach");
			await setTeam((row) => { row.list = "own"; });
			await setTeam((row) => { row.list = bRepo; });
		} finally { letGo("detach-reattach"); await oldBatch; clearGh(); }
		assert.equal(disk(), beforeDetach, "detach retired the older batch even after identical reattachment");
		step("detach advances the publication floor even when reattached identically");

		await readListing(attached, true);
		const pruned = JSON.parse(disk());
		delete pruned[top][aName];
		changeStandIn((whole) => { whole.block = [
			{ match: `issue list --repo ${aName} --state all`, when: "before", name: "live-flat-case" },
			{ match: "issue list --repo Example/List-A", when: "before", name: "alias-refresh" },
		]; });
		const oldFlat = readListing(attached, true);
		void oldFlat.catch(() => {});
		let renamed: Project | undefined;
		try {
			await held("live-flat-case");
			renamed = await setProject((row) => { row.repository = alias; });
			letGo("live-flat-case");
			await oldFlat;
			assert.equal(disk(), JSON.stringify(pruned), "the running observer cannot suppress main's prune-and-save on a case rename");
		} finally {
			letGo("live-flat-case");
			letGo("alias-refresh");
			clearGh();
			await oldFlat;
			if (renamed !== undefined) await readListing(renamed);
		}
		step("an observed case-only rename still prunes and saves the old flat spelling");

		{
			// B's ledger above was made by admitted writes on B's live binding: the one proof it was this project's team's.
			const cName = "example/list-c", view = (number: number) => ["issue", "view", String(number), "--repo", bName, "--json", issueFields];
			changeStandIn((whole) => {
				const b7 = whole.repos[bName].issues.find((issue: { number: number }) => issue.number === 7);
				Object.assign(b7, { title: "Retained B", state: "OPEN", labels: [] });
				whole.repos[cName] = { ...empty(), issues: [{ ...b7, title: "C", url: `https://github.com/${cName}/issues/7` }] };
			});
			assert.equal((await journal()).lists?.[bList]?.owner, owner);
			// The trusted owner of the reference: a hand-off committed to this caller's team names it exactly. Not the ledger.
			const handoff = (numbers: number[]) => commit(async (tx) => {
				const doc = await tx.doc(Handoffs);
				doc.handoffs["h-retained"] = { id: "h-retained", projectId: top, from: top, to: owner, title: "Old B work", refs: numbers.map((number) => ({ list: bList, number })),
					state: "open", thread: [], createdAt: 1, updatedAt: 1, closedAt: null };
			});
			const handedTo = (caller: string): RetainedRefCheck => async (tx, ref) => Object.values((await tx.doc(Handoffs)).handoffs)
				.some((one) => one.projectId === ref.projectId && one.to === caller && one.refs.some((given) => given.list === ref.list && given.number === ref.number));
			const byOwner = handedTo(owner);
			await handoff([7, 999]);
			await refusedWithoutGh(bList, () => prepareRetainedGithubItem(top, bList, 7, byOwner)); // Live: its live site alone reads it.
			await setTeam((row) => { row.list = { owner: "example", name: "list-c" }; });
			const from = calls().length, bytes = disk(), documents = JSON.stringify(await journal()), reply = JSON.stringify(aReply()), seeded = JSON.stringify(repos());
			const observation = await prepareRetainedGithubItem(top, bList, 7, byOwner);
			assert.deepEqual(observation, { projectId: top, list: bList, number: 7, item: { title: "Retained B", state: "open" } });
			assert.equal(await prepareRetainedGithubItem(top, bList, 999, byOwner), undefined, "absent only on GitHub's own answer");
			changeStandIn((whole) => { whole.fail = { kind: "unreachable", match: view(7).join(" ") }; });
			try { await assert.rejects(prepareRetainedGithubItem(top, bList, 7, byOwner), { kind: "unreachable" }); }
			finally { clearGh(); }
			const cwd = realpathSync(home);
			assert.deepEqual(calls().slice(from).map(({ args, cwd }) => [args, cwd]), [[view(7), cwd], [view(999), cwd], [view(7), cwd]]);
			await refusedWithoutGh(bList, () => resolve(bList));
			step("after detach a handed-off B reference reads B by its own repository in the data folder, never C or A, and is no live site");

			await refusedWithoutGh(bList, () => prepareRetainedGithubItem(top, bList, 8, byOwner));
			await refusedWithoutGh(bList, () => prepareRetainedGithubItem(top, bList, 7, handedTo(inherits)));
			for (const check of [async () => 1, async () => "true", undefined]) await refusedWithoutGh(bList, () => prepareRetainedGithubItem(top, bList, 7, check as never));
			step("another valid number of the retained list, another caller, or no literal proof starts no command");

			const inCommit = <T>(run: (tx: Tx) => Promise<T>) => commit(async (tx) => {
				const before = started();
				try { return await run(tx); }
				finally { assert.equal(started(), before, "no gh in the commit"); }
			});
			const ref = { list: bList, number: 7 };
			assert.deepEqual(await inCommit((tx) => retainedGithubItemIn(tx, top, ref, observation!)), { title: "Retained B", state: "open" });
			const others: [string, typeof ref][] = [[foreign, ref], [top, { list: bList, number: 8 }], [top, { list: `gh:${cName}`, number: 7 }], [top, { list: aliasList, number: 7 }]];
			for (const [projectId, other] of others) {
				assert.equal(await inCommit((tx): Promise<unknown> => retainedGithubItemIn(tx, projectId, other, observation!)), undefined, `${projectId} ${other.list} #${other.number}`);
			}
			assert.equal(await inCommit((tx) => retainedGithubItemIn(tx, top, ref, { ...observation! })), undefined, "a copy is not an observation");
			assert.equal(Reflect.set(observation!, "list", aliasList), false);
			assert.equal(await inCommit(async (tx) => observedGithubItemIn(tx, await resolveGithubListIn(tx, top, aliasList), observation!)), undefined, "nor a live site's");
			await handoff([999]);
			assert.equal(await inCommit((tx) => retainedGithubItemIn(tx, top, ref, observation!)), undefined, "its own hand-off no longer names #7");
			await handoff([7, 999]);
			step("a retained observation resolves in a commit for its exact reference only, with no gh");

			for (const [projectId, list, number] of [[foreign, bList, 7], [top, "gh:Example/List-B", 7], [top, "gh:example/unseen", 7], [top, "__proto__", 7], [top, bList, 0], [top, bList, 1.5], [top, 7, 7], [{}, bList, 7]] as const) {
				const before = started();
				await assert.rejects(prepareRetainedGithubItem(projectId as string, list as string, number, byOwner), GithubListRefusal, `${String(projectId)} ${String(list)} #${number}`);
				assert.equal(started(), before, "no command started");
			}
			// A project change would start that project's first listing read here, so another team holds B instead.
			await setTeam((row) => { row.list = bRepo; }, inherits);
			await refusedWithoutGh(bList, () => prepareRetainedGithubItem(top, bList, 7, byOwner));
			assert.equal(await inCommit((tx) => retainedGithubItemIn(tx, top, ref, observation!)), undefined, "B is another team's live list now");
			await setTeam((row) => { row.list = "above"; }, inherits);
			step("an unseen, wrong-project, misspelt or malformed reference, or B live again, starts no command");

			await setTeam((row) => { row.list = bRepo; });
			assert.equal(await inCommit((tx) => retainedGithubItemIn(tx, top, ref, observation!)), undefined, "reattached, B is live again");
			await setTeam((row) => { row.list = { owner: "example", name: "list-c" }; });
			for (const [name, lose] of [["retained-loss", () => setTeam((row) => { row.list = bRepo; })], ["handoff-loss", () => handoff([999])]] as const) {
				changeStandIn((whole) => { whole.block = { match: view(7).join(" "), when: "before", name }; });
				const lost = assert.rejects(prepareRetainedGithubItem(top, bList, 7, byOwner), GithubListRefusal);
				try { await held(name); await lose(); }
				finally { letGo(name); await lost; clearGh(); }
				assert.equal(await inCommit((tx): Promise<unknown> => retainedGithubItemIn(tx, top, ref, observation!)), undefined, `after ${name}`);
				await setTeam((row) => { row.list = { owner: "example", name: "list-c" }; });
				await handoff([7, 999]);
			}
			await setTeam((row) => { row.list = bRepo; });
			assert.equal(disk(), bytes, "no listing published");
			assert.equal(JSON.stringify(await journal()), documents, "no intent, opener or ledger written");
			assert.equal(JSON.stringify(aReply()), reply);
			assert.equal(JSON.stringify(repos()), seeded, "no write on GitHub");
			step("a reattachment or the hand-off lost in flight refuses the read and its earlier observation; nothing is published or written");

			// 3c: retiring B's ledger, by the time of its last settlement alone.
			const day = 86_400_000, detach = () => setTeam((row) => { row.list = { owner: "example", name: "list-c" }; });
			const issue7 = repos()[bName]!.issues.find((issue) => issue.number === 7)!;
			const look7 = ["issue", "view", "7", "--repo", bName, "--json", "title,body,state,stateReason,labels"];
			const matching = (id: string): Intent => ({ id, action: "issue.edit", args: { number: 7, title: issue7.title, body: issue7.body ?? "" }, at: 1, state: "pending", origin: bOrigin });
			const unchanged = async (now: number, why: string) => {
				const before = JSON.stringify(await journal()), gh = started();
				assert.deepEqual(await retireSettledGithubLists(now), [], why);
				assert.deepEqual([JSON.stringify(await journal()), started()], [before, gh], why);
			};
			const settleAt = async (id: string, at: number) => {
				await seedLedger((entry) => { entry.intents[id] = matching(id); });
				const realNow = Date.now, from = calls().length;
				try { Date.now = () => at; await reconcileGithubList(liveB, "active"); }
				finally { Date.now = realNow; }
				assertCommands(from, [look7], ownerFolder);
				assert.equal((await bEntry())?.intents[id]?.state, "done");
				return (await bEntry())?.settledAt;
			};
			const projectsBefore = JSON.stringify((await journal()).projects), listingBefore = disk();
			await seedLedger((entry) => { entry.intents = {}; delete entry.settledAt; });
			await detach();
			await unchanged(Date.now() + 3650 * day, "never settled");
			step("a detached ledger with no settlement time of its own is never retired: none is made up");

			await setTeam((row) => { row.list = bRepo; });
			// Both well before the detach just made: a clock from the detach would keep B's ledger below.
			const t1 = Date.now() - 100 * day, t2 = t1 + 10 * day;
			assert.equal(await settleAt("retire-first", t1), t1);
			assert.equal(await settleAt("retire-last", t2), t2);
			assert.equal(await settleAt("retire-back", t1), t2, "a clock set back never makes it older");
			await unchanged(t2 + 3650 * day, "bound");
			step("each settlement stamps B's ledger with the most recent one; a bound ledger is never retired");

			await seedLedger((entry) => {
				entry.intents.refused = { ...matching("refused"), state: "failed", result: { error: "GitHub refused it" }, settled: entry.settledThrough = entry.settledThrough! + 1 };
				entry.intents.receipted = { id: "receipted", action: "issue.create", args: {}, at: 1, state: "done", receipted: true, origin: bOrigin, settled: entry.settledThrough = entry.settledThrough! + 1 };
			});
			await detach();
			const stamp = (await bEntry())!.settledThrough!;
			for (const [why, record] of [
				["pending", matching("doubt")],
				["unknown", { ...matching("doubt"), state: "unknown" }],
				["a failure without GitHub's refusal", { ...matching("doubt"), state: "failed", settled: stamp }],
				["a create not receipted", { id: "doubt", action: "issue.create", args: {}, at: 1, state: "done", origin: bOrigin, settled: stamp }],
				["another origin", { ...matching("doubt"), state: "done", settled: stamp, origin: { ...bOrigin, owner: inherits } }],
				["no settlement stamp", { ...matching("doubt"), state: "done" }],
			] as [string, Intent][]) {
				await seedLedger((entry) => { entry.intents.doubt = record; });
				await unchanged(t2 + 3650 * day, why);
				await seedLedger((entry) => { delete entry.intents.doubt; });
			}
			await setTeam((row) => { row.list = bRepo; });
			await unchanged(t2 + 3650 * day, "reattached");
			await detach();
			step("pending, unknown, an unexplained failure, an unreceipted create, another origin or a reattachment keeps it");

			const early = await prepareRetainedGithubItem(top, bList, 7, byOwner);
			await unchanged(t2 + 30 * day - 1, "a millisecond short of 30 days from the last settlement");
			assert.deepEqual(await retireSettledGithubLists(t2 + 30 * day), [bList]);
			const after = await journal();
			assert.equal(Object.hasOwn(after.lists ?? {}, bList), false);
			assert.deepEqual(after.retained, { [top]: { [bList]: { owner, repository: bRepo } } });
			assert.deepEqual([JSON.stringify(after.projects), disk()], [projectsBefore, listingBefore], "the project's own records and the listing are untouched");
			await unchanged(t2 + 3650 * day, "nothing left");
			step("exactly 30 days after the last settlement, not the first or the detach, B's ledger goes and its exact locator stays");

			await harness.close(context);
			await reopenWriterHarness();
			await listingFeature.start!();
			assert.deepEqual(await inCommit((tx) => retainedGithubItemIn(tx, top, ref, early!)), { title: "Retained B", state: "open" }, "an observation made before still resolves");
			let before = calls().length;
			assert.deepEqual(await prepareRetainedGithubItem(top, bList, 7, byOwner), { projectId: top, list: bList, number: 7, item: { title: "Retained B", state: "open" } });
			assert.deepEqual(calls().slice(before).map(({ args, cwd }) => [args, cwd]), [[view(7), realpathSync(home)]]);
			await refusedWithoutGh(bList, () => prepareRetainedGithubItem(top, bList, 8, byOwner));
			await refusedWithoutGh(bList, () => prepareRetainedGithubItem(top, bList, 7, handedTo(inherits)));
			await refusedWithoutGh(bList, () => prepareRetainedGithubItem(foreign, bList, 7, byOwner));
			await refusedWithoutGh(bList, () => resolve(bList));
			await refusedWithoutGh(bList, () => reconcileGithubList(liveB, "observation"));
			step("after retirement and a restart, only the exact handed-off reference reads B, by its own repository; B is no live site");

			await setTeam((row) => { row.list = bRepo; });
			const quiet = JSON.stringify(await journal()), gh = started();
			await reconcileGithubList(await resolve(bList), "active");
			assert.deepEqual([JSON.stringify(await journal()), started()], [quiet, gh], "recovery brings no retired record back");
			await refusedWithoutGh(bList, () => prepareRetainedGithubItem(top, bList, 7, byOwner));
			assert.equal(await inCommit((tx) => retainedGithubItemIn(tx, top, ref, early!)), undefined, "B is live again");
			await detach();
			const later = (projectId: string, by: string) => commit(async (tx) => {
				const doc = await tx.doc(Github) as unknown as GithubDoc;
				doc.lists = { ...doc.lists, [bList]: { repository: bRepo, intents: {}, openedBy: {}, settledAt: t1, projectId, owner: by } };
			});
			await later(foreign, foreign);
			before = calls().length;
			assert.deepEqual((await prepareRetainedGithubItem(top, bList, 7, byOwner))?.item, { title: "Retained B", state: "open" });
			assert.deepEqual(calls().slice(before).map(({ args }) => args), [view(7)]);
			assert.deepEqual(await retireSettledGithubLists(t2 + 3650 * day), [bList]);
			assert.deepEqual((await journal()).retained, { [top]: { [bList]: { owner, repository: bRepo } }, [foreign]: { [bList]: { owner: foreign, repository: bRepo } } });
			await later(top, inherits);
			await unchanged(t2 + 3650 * day, "this project's later ledger of B for another team");
			step("recovery after retirement brings nothing back, and a later binding's ledger never replaces the first locator");

			{
				// 3d: observing a detached ledger's admitted writes still in doubt, by B alone, as the trusted check approves.
				const [opened, missed, refusedId, otherId, late] = [1, 2, 3, 4, 5].map((n) => `3d0000000000000${n}`);
				const doubt = (id: string, action: Intent["action"], args: Record<string, unknown>, more: Partial<Intent> = {}): Intent => ({ id, action, args, at: 1, state: "pending", origin: bOrigin, ...more });
				const ledgerB = (intents: Record<string, Intent>) => commit(async (tx) => {
					const doc = await tx.doc(Github) as unknown as GithubDoc;
					doc.lists = { ...doc.lists, [bList]: { repository: bRepo, projectId: top, owner, openedBy: {}, settledAt: t1, intents } };
				});
				await ledgerB({
					[opened]: doubt(opened, "pr.create", { head: "feature-d", base: "main", title: "D", body: `D\n\n<!-- pi2:${opened} -->`, openedBy: 303 }),
					[missed]: doubt(missed, "issue.create", { title: "Missed" }, { state: "unknown" }),
					[refusedId]: doubt(refusedId, "issue.create", {}, { state: "unknown", result: { error: "refused here" } }),
					[otherId]: doubt(otherId, "issue.create", {}, { origin: { ...bOrigin, owner: inherits } }),
				});
				// The same number and markers in C, the team's list now: only B is ever asked.
				const pullD = (repo: string) => ({ number: 12, title: "D", body: `D\n\n<!-- pi2:${opened} -->`, state: "OPEN", url: `https://github.com/${repo}/pull/12`, headRefName: "feature-d", baseRefName: "main", updatedAt: new Date().toISOString() });
				changeStandIn((whole) => {
					whole.repos[bName].pulls.push(pullD(bName));
					whole.repos[cName].pulls.push(pullD(cName));
					whole.repos[cName].issues.push({ ...whole.repos[cName].issues[0], number: 9, body: `<!-- pi2:${missed} -->`, url: `https://github.com/${cName}/issues/9` });
				});
				let approval: unknown = true;
				const approvedB = JSON.stringify({ projectId: top, list: bList, owner, repository: bName });
				const approved: DetachedLedgerCheck = async (_tx, ledger) => (JSON.stringify(ledger) === approvedB ? approval : false) as boolean;
				const seeded = JSON.stringify(await journal()), stand = JSON.stringify(repos());
				const refusedHere = async (list: string, run: () => Promise<unknown>) => {
					await refusedWithoutGh(list, run);
					assert.equal(JSON.stringify(await journal()), seeded);
				};
				for (approval of [false, 1, "true"]) await refusedHere(bList, () => reconcileDetachedGithubList(top, bList, approved));
				approval = true;
				await refusedHere(bList, () => reconcileDetachedGithubList(foreign, bList, approved));
				await refusedHere("gh:Example/List-B", () => reconcileDetachedGithubList(top, "gh:Example/List-B", approved));
				await refusedHere(bList, () => reconcileDetachedGithubList(top, bList, undefined as never));
				await setTeam((row) => { row.list = bRepo; });
				await refusedHere(bList, () => reconcileDetachedGithubList(top, bList, approved));
				await detach();
				await preview(false);
				await refusedHere(bList, () => reconcileDetachedGithubList(top, bList, approved));
				await preview(true);
				step("without literal approval, for another project or spelling, live again or with the preview off, nothing is looked for");

				await harness.close(context);
				await reopenWriterHarness();
				await listingFeature.start!();
				const prLook = ["pr", "list", "--repo", bName, "--state", "all", "--head", "feature-d", "--limit", "30", "--json", "number,title,body,url"];
				const cwd = realpathSync(home), bytes = disk(), reply = JSON.stringify(aReply()), projectsWere = JSON.stringify((await journal()).projects);
				const was = JSON.parse(seeded).lists[bList];
				let from = calls().length;
				await reconcileDetachedGithubList(top, bList, approved);
				assertCommands(from, [prLook, issueLook], cwd);
				let now = (await bEntry())!;
				assert.deepEqual([now.intents[opened]?.state, now.intents[opened]?.result], ["done", { number: 12, url: `https://github.com/${bName}/pull/12` }]);
				assert.deepEqual([now.openedBy[12]?.conversationId, now.openedBy[12]?.origin], [303, bOrigin]);
				assert.ok(now.settledAt! > t1, "its 30 days count from this settlement");
				for (const id of [missed, refusedId, otherId]) assert.deepEqual(now.intents[id], was.intents[id]);
				assert.equal(JSON.stringify(repos()), stand, "no write on GitHub");
				assert.deepEqual([disk(), JSON.stringify(aReply()), JSON.stringify((await journal()).projects)], [bytes, reply, projectsWere], "no listing, event or other ledger");
				await refusedWithoutGh(bList, () => resolve(bList));
				from = calls().length;
				await reconcileDetachedGithubList(top, bList, approved);
				assertCommands(from, [issueLook], cwd);
				assert.deepEqual((await bEntry())!.intents, now.intents);
				step("after a restart, B's own evidence settles a detached write and keeps its opener; a miss, another origin or a local refusal stays");

				const lateIssue = { ...repos()[bName]!.issues[0], number: 13, title: "Late", body: `Late\n\n<!-- pi2:${late} -->`, url: `https://github.com/${bName}/issues/13` };
				changeStandIn((whole) => { whole.repos[bName].issues.push(lateIssue); });
				const lateOnly = () => ledgerB({ [late]: doubt(late, "issue.create", { title: "Late", body: lateIssue.body }) });
				for (const [name, change, undo] of [
					["approval-lost", async () => { approval = false; }, async () => { approval = true; }],
					["reattached", () => setTeam((row) => { row.list = bRepo; }), detach],
					["record-changed", () => commit(async (tx) => { ((await tx.doc(Github)) as unknown as GithubDoc).lists![bList]!.intents[late]!.args.title = "Changed"; }), async () => {}],
					["retired", () => commit(async (tx) => { delete ((await tx.doc(Github)) as unknown as GithubDoc).lists![bList]; }), async () => {}],
				] as const) {
					await lateOnly();
					changeStandIn((whole) => { whole.block = { match: issueLook.join(" "), when: "before", name: `3d-${name}` }; });
					const run = reconcileDetachedGithubList(top, bList, approved);
					void run.catch(() => {});
					try {
						await held(`3d-${name}`);
						const quiet = started();
						await reconcileDetachedGithubList(top, bList, approved);
						assert.equal(started(), quiet, "a write being looked for is left to that look");
						await change();
					} finally { letGo(`3d-${name}`); await run; clearGh(); }
					await undo();
					now = (await bEntry())!;
					if (name === "retired") assert.equal(now, undefined, "a retired ledger is never brought back");
					else assert.deepEqual([now.intents[late]?.state, now.settledAt, now.openedBy], ["pending", t1, {}], name);
				}
				await lateOnly();
				await reconcileDetachedGithubList(top, bList, approved);
				assert.equal((await bEntry())?.intents[late]?.state, "done", "left alone, the same look settles it");
				assert.equal(repos()[bName]!.issues.filter((issue) => issue.number === 13).length, 1, "never made again");
				step("approval lost, B live again, the record changed or the ledger retired during the look: nothing settles or comes back");
			}
		}
	} finally {
		await harness.close(context);
		if (previousGh === undefined) delete process.env.PI2_GH;
		else process.env.PI2_GH = previousGh;
	}
	passed = true;
} catch (error) {
	failure = { error };
} finally {
	await settle(failure, async () => {
		client.close();
		await stop(engine);
		// A `gh` the engine started a moment before it stopped outlives it, as the real one would, and writes its line to
		// the stand-in's log as it ends: into the folder the exit removes, which failed once in CI with "directory not empty"
		// (#707). So the test ends once every run has said it ended, by its own file: a process id may be another process's
		// by then, and a wait on one once never ended (#1694, #1701). A run still held ends where it is; in a test that
		// passed none should be, and one that was fails it.
		writeFileSync(join(runs, "closing"), "");
		const unfinished = () => [...runsIn(runs)].filter(([, how]) => how === undefined).map(([name]) => name);
		await until("every gh the engines started to have ended", () => unfinished().length === 0).catch((error: Error) => {
			throw new Error(`${error.message} (still running: ${unfinished().join(", ")})`);
		});
		if (passed) assert.deepEqual([...runsIn(runs)].filter(([, how]) => how === "closing").map(([name]) => name), [], "runs of gh still held when the test ended");
	});
}
