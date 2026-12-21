// Work from an attached GitHub repository (#468): docs/projects.md, 3.11 ("The GitHub backend"), 4.2's `github.*`
// requests and `projects.watch`, 4.3's `github` event, and 5.7's pull-request actions.
//
// A project with a `repository` keeps its work as that repository's issues, and has its pull requests besides. pi²
// runs `gh` for every look and every write, with the sign-in `gh` already has: pi² keeps no token. `PI2_GH` names a
// program to run in place of `gh`, for tests (engine/test/gh-stand-in.mjs is one). Every command names the repository
// with `--repo owner/name`, so neither the project's folder nor a conversation's decides where a write lands; the one
// command that takes no `--repo`, `gh repo view`, names it as its argument.
//
// What is kept, and where:
//
// - `pi2.github` (a session document): by project, the repository attached, every write pi² made or is making there
//   (its intents), and which conversation opened each pull request pi² opened (`openedBy`), which GitHub does not know.
// - `github.json` in the data folder: the last listing of each project's repository, by project and repository, so a
//   listing never shows under another repository. A cache: losing it loses nothing but the wait for the next look.
//
// Writes. Each `gh` command that changes something is first recorded as an intent, then run, then marked done, each a
// commit. An intent's id is made from the tool call's id (or a fresh one for the person's request), so a call run
// again after a crash finds its intents. A write that creates something (an issue, a comment, a pull request) carries
// its intent's id in a marker GitHub does not show, `<!-- pi2:<id> -->`, and is found by it; one that sets a state
// (labels, closed or open, a title and text, merged) is found by the state. An intent found pending (after a restart,
// or when its call runs again) is looked for before anything is written again. Found, it is done. A state not found is
// written again, which cannot make anything twice. A creating write not found, or not looked for because GitHub could
// not be asked, is `unknown`: nothing is written again, the call says so, and the person settles it (`github.settle`).
//
// Who holds an issue is read from pi²'s own comments: the newest "Taken by" comment whose holder no later "Released"
// comment names, while the issue is in progress, waiting or blocked. Two takes at once cannot be one commit on GitHub:
// each reads the issue again after its "Taken by", and the later one lets go ("Released") and is refused. A comment is
// pi²'s only when its marker names an intent that commented on that very item, and it is the comment that intent
// posted (#1624): a marker copied or quoted onto this or another issue is no one's but the person's.

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AgentDoc, type ConversationId, defineDoc, type EntryRecord, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import { defineOp, record, wireRepository } from "./changes.ts";
import type { Client } from "./clients.ts";
// The words a phone is sent for a write whose outcome pi² cannot tell (#1445), so that the Mac says the same (#1492).
import { GITHUB_TROUBLE, unknownListWords } from "./devices.ts";
import { commandEnvironment } from "./environment.ts";
import type { Engine, Feature } from "./features.ts";
import { runOffThread } from "./offthread.ts";
import { earlierLeadIn, earlierLeadNow, SENT_BACK_TO_EARLIER, wireWorkState } from "./orchestrator.ts";
import { limitError, limitRefusal } from "./projectlimits.ts";
import { addNews, allProjects, type Project, PROJECT_ARCHIVED, Projects, requireSwitch, checkSwitchIn, PERMISSION_CHANGED, switchSiteIn, type Start, type Who } from "./projects.ts";
import { Library } from "./state.ts";
import { folderNow, type ItemFound, listOwner, listsOf, Teams, type TeamsDoc, teamsUnder } from "./teams.ts";
import {
	type Call,
	checkWorkTransition,
	checkWriterIn,
	type GithubWriting,
	orchestrates,
	type PullAction,
	syncWorkForInput,
	unknownItem,
	type WorkAction,
	type WorkBackend,
	type WorkItem,
	type WorkListTarget,
	type WorkState,
	type WorkTier,
	WORK_TIERS,
	Work,
	workNews,
	workListLabelIn,
	workNewsText,
	workReceipt,
	workReceiptIn,
	workReceiptOf,
	type WorkReceipt,
	workTransition,
	wireGithubWork,
} from "./work.ts";
import { git } from "./worktrees.ts";

// ---- What is stored (3.11)

export type Repository = { owner: string; name: string };
type IntentState = "pending" | "done" | "failed" | "unknown";
type CheckedOrigin = { projectId: string; list: string; owner: string };
/**
 * A checked create's own direct answer, kept privately on its done intent and pruned with it: the repository, kind and
 * number GitHub's reply named, and whether the intent's explicit actor was the person or an agent. Never made by a look,
 * a recovery, a marker, a default or a settlement; `recordedGithubAuthor` alone reads it.
 */
type CreatedEvidence = { repository: Repository; kind: "issue" | "pull"; number: number; author: "person" | "agent" };
// For a new checked closing or reopen (including prerequisites), admission records false; only the final guard
// records true. Absence is the old protocol, including observation-only intents (which were never admitted to send).
export type Intent = { id: string; action: WriteKind; args: Record<string, unknown>; at: number; state: IntentState; result?: unknown; settled?: number; receipted?: true; origin?: CheckedOrigin; observationOnly?: true; dispatchEligible?: boolean; dispatchRefused?: true; created?: CreatedEvidence };
const closingDispatchUnavailable = (intent: Intent) => intent.dispatchRefused === true || (intent.dispatchEligible !== undefined && intent.dispatchEligible !== true);
const lacksDispatch = (intent: Intent) => intent.dispatchEligible === false || (intent.action === "issue.reopen" && intent.dispatchRefused === true)
	|| (closingDispatchUnavailable(intent) && isClosingIntent(intent));
type GithubEntry = {
	repository: Repository;
	intents: Record<string, Intent>;
	/** Pull requests pi² opened, by number: which conversation, for Send back. Durable: GitHub does not know it. */
	openedBy: Record<string, { conversationId: number; at: number; origin?: CheckedOrigin }>;
	settledThrough?: number;
	/** A team list's ledger only: this Mac's time when the last of its intents settled, from which its 30 days count (15.6). */
	settledAt?: number;
};
type ProjectGithubEntry = GithubEntry & { checked?: Record<string, GithubEntry> };
export type GithubDoc = {
	projects: Record<string, ProjectGithubEntry>;
	lists?: Record<string, GithubEntry & { projectId: string; owner: string }>;
	/** A retired team ledger's exact repository, by project and list: for old references alone, never a live list. */
	retained?: Record<string, Record<string, { owner: string; repository: Repository }>>;
};

/** Made by the first write: with no repository ever attached, nothing is written. A plain JSON object's token, as `pi2.needs`'s. */
export const Github = defineDoc<JsonObject>({ kind: "pi2.github", version: 1, scope: "session", initial: () => ({ projects: {} }), checkpointWhen: () => true });
const githubIn = async (tx: Tx): Promise<GithubDoc> => (await tx.doc(Github)) as unknown as GithubDoc;

export type PullRequest = {
	number: number;
	title: string;
	url: string;
	/** The head as GitHub names it: "branch", or "owner:branch" from a fork. */
	head: string;
	base: string;
	author: string;
	state: "open" | "merged" | "closed";
	draft: boolean;
	checks: "passing" | "failing" | "pending" | "none";
	/** The checks of the roll-up that failed, by name, each with its page on GitHub: empty when none fail (#573). */
	failingChecks: { name: string; url: string }[];
	mergeable: "yes" | "no" | "unknown";
	/** What reviewing agents found: the comments pi² posted for `work` `review`. */
	findings: { agentName: string; verdict: "approve" | "changes" | "comment"; at: number; url: string; text: string }[];
	/** The conversation that opened it through `work`, from `openedBy`. */
	openedBy: { conversationId: number } | null;
	/** The work item it fixes, from "Fixes #N" in its text. */
	work: number | null;
	/** Only what its row shows was read: no text, comments or checks (#599). `github.show` reads the rest. */
	partial?: true;
};

/** An issue of the listing: a closed one is `partial` until it is opened, as a pull request is (#599). */
type ListedItem = WorkItem & { partial?: true; origin?: CheckedOrigin };
type ListedPull = PullRequest & { origin?: CheckedOrigin };

type ListingState = "ok" | "loading" | "signed_out" | "unreachable" | "rate_limited";
/**
 * `readAt`: when the read that made it began, so the next one asks for what changed since then. `fullAt`: when the
 * last whole read began; between whole reads, a read asks only for what changed (#599).
 */
type Listing = { readAt: number | null; fullAt?: number; issues: ListedItem[]; pulls: ListedPull[]; projectionOwner?: string };

/** How many intents done or failed are kept per project, newest; pending and unknown ones are always kept. */
const KEPT_INTENTS = 2_000;
/** The listing is read at most this often per project, but after a write of pi²'s (3.11). */
const READ_EVERY_MS = 60_000;
/**
 * Between reads of everything, a read asks only for what changed since the last (#599). Once in this long it reads
 * everything again, so that what the questions for changes cannot see (an issue deleted or moved to another
 * repository) does not stay.
 */
const FULL_EVERY_MS = 30 * 60_000;
/** A change is asked for from this long before the last read began: GitHub's search can take a while to see one. */
const SEARCH_LAG_MS = 10 * 60_000;
/** Closed issues and pull requests are listed for this long after they closed. */
const CLOSED_FOR_MS = 7 * 24 * 60 * 60_000;
/** A `gh` command still running after this is stopped: a hang guard, not a measure of GitHub. */
const GH_TIMEOUT_MS = 2 * 60_000;
/** `github.diff` is cut here. */
const DIFF_BYTES = 2 * 1024 * 1024;

// ---- Running gh

type FailureKind = "rate_limited" | "signed_out" | "unreachable" | "refused" | "unclear";

/** A `gh` command that failed, and how: whether GitHub refused it, could not be reached, or cannot be told. */
export class GhError extends Error {
	readonly kind: FailureKind;
	readonly said: string;
	constructor(kind: FailureKind, said: string, message = failureWords(kind, said)) {
		super(message);
		this.kind = kind;
		this.said = said;
	}
}

function failureWords(kind: FailureKind, said: string): string {
	switch (kind) {
		case "rate_limited":
			return `GitHub's rate limit is reached: ${said}. Try again later.`;
		case "signed_out":
			return `gh is not signed in to GitHub: ${said}. The person can sign in with gh auth login.`;
		case "unreachable":
			return `GitHub cannot be reached: ${said}`;
		case "unclear":
			return `GitHub did not answer clearly: ${said}`;
		default:
			return `GitHub refused it: ${said}`;
	}
}

/** What a failed `gh` said, as one of the kinds above. A refusal is GitHub's answer; `unclear` may have reached it. */
export function classify(code: unknown, killed: boolean, stderr: string, message: string): GhError {
	const lines = `${stderr}\n${message}`.split(/[\r\n]+/).map((line) => line.trim()).filter((line) => line !== "" && !/^Command failed:/.test(line));
	const said = (lines.find((line) => !/^(check your internet|To get started|  )/i.test(line)) ?? lines[0] ?? "gh failed").slice(0, 300);
	const all = lines.join("\n");
	if (code === "ENOENT") return new GhError("signed_out", "gh was not found; install GitHub's command-line tool");
	if (/rate limit/i.test(all)) return new GhError("rate_limited", said);
	if (/gh auth login|not logged in|authentication required|HTTP 401|bad credentials/i.test(all)) return new GhError("signed_out", said);
	if (/error connecting to|could not resolve host|no such host|connection refused|network is unreachable|dial tcp/i.test(all)) return new GhError("unreachable", said);
	if (killed || /timed? ?out|deadline exceeded|connection reset|unexpected EOF|\bEOF\b|HTTP 50[0234]|TLS handshake/i.test(all)) return new GhError("unclear", said);
	return new GhError("refused", said);
}

// Only the command runner can attest that a classified refusal came back from an exited write.
const exitedWriteRefusals = new WeakSet<GhError>();
type WriteAttempt = { started: boolean };
const writeAttempt = new AsyncLocalStorage<WriteAttempt>();

/** The command runner marks the device request that started a write, even if the command never answers. */
export function trackGithubWrites<T>(attempt: WriteAttempt, run: () => T): T {
	return writeAttempt.run(attempt, run);
}

function githubWriteStarted(): void {
	const attempt = writeAttempt.getStore();
	if (attempt !== undefined) attempt.started = true;
}

/** Run `gh` (or `PI2_GH`) to its end, off the engine's thread, in `cwd`, never asking for input. */
async function gh(args: string[], cwd: string, writes = false): Promise<string> {
	const program = process.env.PI2_GH || "gh";
	const { GH_REPO: _, ...env } = commandEnvironment({ GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_SPINNER_DISABLED: "1", NO_COLOR: "1", CLICOLOR: "0" });
	if (writes) githubWriteStarted();
	const { error, stdout, stderr } = await runOffThread(program, args, { cwd, env, timeout: GH_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
	if (error === null) return stdout;
	const failure = classify(error.code, error.killed || error.signal !== null, stderr, error.message);
	if (writes && failure.kind === "refused" && typeof error.code === "number" && Number.isInteger(error.code) && error.code > 0 && !error.killed && error.signal === null) {
		exitedWriteRefusals.add(failure);
	}
	throw failure;
}

const repoName = (repository: Repository) => `${repository.owner}/${repository.name}`;
const sameRepository = (a: Repository | null | undefined, b: Repository | null | undefined) => a != null && b != null && repoName(a).toLowerCase() === repoName(b).toLowerCase();

/** `owner/name` from a git remote's address on github.com, or undefined. */
export function parseRemote(url: string): Repository | undefined {
	const match = /github\.com[:/]+([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i.exec(url.trim());
	return match === null ? undefined : { owner: match[1]!, name: match[2]! };
}

/** `owner/name` as given, or undefined when it is not one. */
export function parseRepository(value: string): Repository | undefined {
	const match = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(value.trim());
	return match === null ? undefined : { owner: match[1]!, name: match[2]!.replace(/\.git$/, "") };
}

// ---- The labels of scripts/issue (docs/issue-tiers.md)

const STATUS_LABELS: Record<string, { color: string; description: string }> = {
	"in progress": { color: "fbca04", description: "Being worked on now" },
	waiting: { color: "c5def5", description: "Waiting on a decision or review" },
	blocked: { color: "b60205", description: "Cannot go on until something else changes" },
	backlog: { color: "ededed", description: "Not started; a candidate for later" },
};
const TIER_LABELS = {
	"tier 1": { color: "b60205", description: "Difficulty tier 1 (hardest)" },
	"tier 2": { color: "d93f0b", description: "Difficulty tier 2" },
	"tier 3": { color: "fbca04", description: "Difficulty tier 3" },
	"tier 4": { color: "0e8a16", description: "Difficulty tier 4 (easiest)" },
};
/** The label scripts/issue puts on the issues agents open, file and take: the tool does the same (#604). */
const AGENT_LABEL: Record<string, { color: string; description: string }> = { agent: { color: "5319e7", description: "Opened by an agent session" } };
const STATUS_OF: Partial<Record<WorkState, string>> = { open: "backlog", in_progress: "in progress", waiting: "waiting", blocked: "blocked" };
const tierLabel = (tier: WorkTier) => `tier ${tier}` as const;

// ---- What GitHub answers

type GhComment = { author?: { login?: string } | null; body?: string; createdAt?: string; url?: string };
type GhIssue = {
	number: number;
	title: string;
	body?: string;
	state: string;
	stateReason?: string | null;
	labels?: { name: string }[];
	url: string;
	createdAt?: string;
	updatedAt?: string;
	closedAt?: string | null;
	comments?: GhComment[];
};
// A check of the roll-up is a check run (`name`, `status`, `conclusion`, `detailsUrl`) or a commit's status
// (`context`, `state`, `targetUrl`); the name and page below are whichever of the two it is.
type GhCheck = { status?: string; conclusion?: string | null; state?: string; name?: string; context?: string; detailsUrl?: string; targetUrl?: string };
type GhPull = {
	number: number;
	title: string;
	url: string;
	headRefName: string;
	headRepositoryOwner?: { login?: string } | null;
	isCrossRepository?: boolean;
	baseRefName: string;
	author?: { login?: string } | null;
	state: string;
	isDraft?: boolean;
	statusCheckRollup?: GhCheck[] | null;
	mergeable?: string;
	body?: string;
	comments?: GhComment[];
};

const ISSUE_FIELDS = "number,title,body,state,stateReason,labels,url,createdAt,updatedAt,closedAt,comments";
const PULL_FIELDS = "number,title,url,headRefName,headRepositoryOwner,isCrossRepository,baseRefName,author,state,isDraft,statusCheckRollup,mergeable,body,comments";
// What the listing reads of a closed issue or pull request (#599): what its row shows, without its text, comments and
// checks, which made the two closed lists most of a read (1.2 MB and 8.7 s each, of this repository's last seven days).
// Opening one reads the rest (`github.show`); it is `partial` until then.
const ISSUE_BRIEF = "number,title,state,stateReason,labels,url,createdAt,updatedAt,closedAt";
const PULL_BRIEF = "number,title,url,headRefName,headRepositoryOwner,isCrossRepository,baseRefName,author,state,isDraft";

const time = (value: string | null | undefined) => (value == null || value === "" ? null : Date.parse(value));
/** gh printed something other than JSON. Its parse error can quote what it printed. */
export class GhOutputError extends SyntaxError {}

function json<T>(text: string): T {
	try {
		return JSON.parse(text) as T;
	} catch (error) {
		if (error instanceof SyntaxError) throw new GhOutputError(error.message, { cause: error });
		throw error;
	}
}

// ---- Comments pi² posts

const MARKER = /<!-- pi2:([0-9a-f]{16}) -->/;
const marker = (id: string) => `<!-- pi2:${id} -->`;
const AGENT_LINE = /^\*From .*?, an agent of the pi² project “[^”]*”\.\*\s*\n?/;

/**
 * A text as it may be posted: the repository is public, so the home folder is turned into `~`, as scripts/issue turns
 * it (#604). Every title and text pi² posts goes through this.
 */
export function publicText(text: string, home = process.env.HOME || homedir()): string {
	return home.length > 1 ? text.split(home.replace(/\/+$/, "")).join("~") : text;
}

/** The line naming the agent that posts a text, with the blank line after it; none for the person. */
function agentLine(project: Project, by: Who): string {
	return by.kind === "agent" ? `*From ${agentName(by.agentId)}, an agent of the pi² project “${project.name}”.*\n\n` : "";
}

/** The text pi² posts: for an agent, a line naming it first (3.11); the marker last, which GitHub does not show. */
function compose(project: Project, by: Who, text: string, id: string): string {
	return publicText(`${agentLine(project, by)}${text}${text === "" ? "" : "\n\n"}${marker(id)}`);
}

/** What a person reads of a text pi² posted: without the agent's line and the marker. */
function plain(body: string): string {
	return body.replace(AGENT_LINE, "").replace(/\s*<!-- pi2:[0-9a-f]{16} -->\s*$/, "").trim();
}

const VERDICTS = { approve: "Approved", changes: "Changes requested", comment: "Comment" } as const;
type Verdict = keyof typeof VERDICTS;

// ---- The feature's state (in memory, read from the documents)

let engine: Engine | undefined;
/** `pi2.github` as last stored. */
let mirror: GithubDoc = { projects: {} };
/** The listings, by project and repository (`github.json`). */
let listings: Record<string, Record<string, Listing>> = {};
// A full refresh decides even absent rows. Singles and incremental fetches need stamps only above that floor.
type ListingClock = { name: string; owner?: string; published: number; batch: number; full: number; rows: Map<string, number> };
const listingClocks = new Map<string, Map<string, ListingClock>>();
let listingStart = 0;

const clockKey = (name: string, owner?: string) => owner === undefined ? name : JSON.stringify([name, owner]);

function listingClock(projectId: string, name: string, owner?: string) {
	let clocks = listingClocks.get(projectId);
	if (clocks === undefined) listingClocks.set(projectId, clocks = new Map());
	const key = clockKey(name, owner);
	let clock = clocks.get(key);
	if (clock === undefined) clocks.set(key, clock = { name, owner, published: 0, batch: 0, full: 0, rows: new Map() });
	return { clock, current: () => clocks.get(key) === clock };
}

function startListingRow(projectId: string, name: string, owner?: string) {
	return { ...listingClock(projectId, name, owner), ordinal: ++listingStart };
}

function forgetListingClocks(attached: (id: string, name: string, owner?: string) => boolean): void {
	for (const [id, clocks] of listingClocks) {
		// Retiring the clock invalidates every stamp issued before this detach without a persistent tombstone.
		for (const [key, clock] of clocks) if (!attached(id, clock.name, clock.owner)) clocks.delete(key);
		if (clocks.size === 0) listingClocks.delete(id);
	}
}

function startProjectRow(project: Project) {
	return startListingRow(project.id, repoName(repositoryOf(project)));
}
/** How each project's last look went, while it went wrong; "loading" while the first is under way. */
type ListingStatus = { state: ListingState; error: string | null };
const states = new Map<string, ListingStatus>();
const reading = new Map<string, Promise<void>>();
const checkedStates = new Map<string, ListingStatus>();
const checkedReading = new Map<string, Promise<void>>();
const labelled = new Set<string>();
const locks = new Map<string, Promise<unknown>>();
const admissions = new Map<string, { released: Promise<void> }>();
let announce = () => {};

const agentName = (id: string) => engine?.agents()[id]?.name ?? "an agent that was deleted";
const copy = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));
const folderOf = (project: Project) => (project.folder !== null && existsSync(project.folder) ? project.folder : engine!.home);
const repositoryOf = (project: Project): Repository => {
	if (project.repository === null) throw new Error("This project's work is kept by pi², which has no pull requests.");
	return project.repository;
};
function listingFor(projectId: string, name: string, owner?: string): Listing | undefined {
	const listing = listings[projectId]?.[name];
	return listing?.projectionOwner === owner ? listing : undefined;
}
const flatListing = (project: Project): Listing | undefined => project.repository === null ? undefined : listingFor(project.id, repoName(project.repository));
function listingOf(project: Project): Listing | undefined {
	const listing = flatListing(project);
	if (listing === undefined || ![...listing.issues, ...listing.pulls].some((row) => row.origin !== undefined)) return listing;
	return { ...listing, ...projectCached(listing, ledgerOf(project)) };
}
type JournalSite = Project | GithubListSite;
const isChecked = (site: JournalSite): site is GithubListSite => "target" in site;
const projectIdOf = (site: JournalSite) => isChecked(site) ? bindingOf(site).projectId : site.id;
const originOf = (site: GithubListSite): CheckedOrigin => ({ projectId: projectIdOf(site), list: site.target.list, owner: site.target.owner });
const sameOrigin = (a?: CheckedOrigin, b?: CheckedOrigin) => a === undefined ? b === undefined : a.projectId === b?.projectId && a.list === b.list && a.owner === b.owner;
const acceptsOrigin = (site: JournalSite, origin?: CheckedOrigin) => sameOrigin(origin, isChecked(site) ? originOf(site) : undefined);
const intentOf = (entry: GithubEntry | undefined, site: JournalSite, id: string) => {
	const intent = entry?.intents[id];
	return intent !== undefined && acceptsOrigin(site, intent.origin) ? intent : undefined;
};

function entryOf(doc: GithubDoc, site: JournalSite): GithubEntry | undefined {
	const projectId = projectIdOf(site);
	if (!isChecked(site)) return doc.projects[projectId];
	if (site.scope === "project") {
		const entry = doc.projects[projectId]?.checked?.[site.target.list];
		return entry !== undefined && `gh:${repoName(entry.repository)}` === site.target.list ? entry : undefined;
	}
	const entry = doc.lists?.[site.target.list];
	return entry?.projectId === projectId && entry.owner === site.target.owner && repoName(entry.repository) === repoName(site.repository) ? entry : undefined;
}

function matchedEntry(doc: GithubDoc, site: JournalSite): GithubEntry | undefined {
	const entry = entryOf(doc, site);
	return sameRepository(entry?.repository, site.repository) ? entry : undefined;
}

/** The ledger of `site` in `doc`: its own repository's records alone, and on a checked site those of its origin alone. */
function ledgerFrom(doc: GithubDoc, site: JournalSite): ListingLedger {
	const entry = entryOf(doc, site);
	const origin = isChecked(site) ? originOf(site) : undefined;
	const selected = <T extends { origin?: CheckedOrigin }>(records: Record<string, T>) => !Object.values(records).some((record) => !sameOrigin(record.origin, origin))
		? records : Object.fromEntries(Object.entries(records).filter(([, record]) => sameOrigin(record.origin, origin)));
	// Unchecked opener lookups keep their old fallback, but never cross the origin boundary.
	return { intents: sameRepository(entry?.repository, site.repository) ? selected(entry!.intents) : {}, openedBy: entry === undefined ? undefined : selected(entry.openedBy), origin };
}
/** The ledger as the engine's mirror last read it: for listings and the flat path, never for a checked holder decision. */
const ledgerOf = (site: JournalSite): ListingLedger => ledgerFrom(mirror, site);
/**
 * The ledger as this very commit holds it (`ledgerFrom`), for a decision made in it: never the mirror, which another
 * read may have replaced since, or which may predate a record this commit sees. Copied, so nothing read from it (a
 * holder, a note's author, a filer) is the commit's live draft once it ends.
 */
const ledgerIn = async (tx: Tx, site: JournalSite): Promise<ListingLedger> => copy(ledgerFrom(await githubIn(tx), site));
const intentsOf = (site: JournalSite) => ledgerOf(site).intents;
const openerOf = (site: JournalSite, number: number) => ledgerOf(site).openedBy?.[String(number)];
function projectedPull(site: JournalSite, pull: GhPull): PullRequest {
	const { intents, openedBy } = ledgerOf(site);
	return pullOf(pull, intents, openedBy);
}

/** One at a time per key: two looks or writes of the same intent never overlap. */
function locked<T>(key: string, run: () => Promise<T>): Promise<T> {
	const before = locks.get(key) ?? Promise.resolve();
	const next = before.then(run, run);
	const kept = next.catch(() => {});
	locks.set(key, kept);
	void kept.then(() => {
		if (locks.get(key) === kept) locks.delete(key);
	});
	return next;
}

async function readMirror(): Promise<GithubDoc> {
	const stored = (await engine!.harness().snapshot(Github, engine!.context())) as unknown as GithubDoc | undefined;
	mirror = stored === undefined ? { projects: {} } : copy(stored);
	return mirror;
}

function commit<T>(edit: (tx: Tx) => Promise<T>, call?: Call): Promise<T> {
	return call === undefined ? engine!.harness().commit(edit, engine!.context()) : call.api.commit(edit, call.context);
}

/** Make the ledger on the first write. Only the legacy project bucket begins again on a repository change. */
async function entryIn(tx: Tx, site: JournalSite): Promise<GithubEntry> {
	const doc = await githubIn(tx);
	const repository = isChecked(site) ? site.repository : repositoryOf(site);
	const projectId = projectIdOf(site);
	const entry = entryOf(doc, site);
	if (sameRepository(entry?.repository, repository)) return entry!;
	const made: ProjectGithubEntry = { repository: copy(repository), intents: {}, openedBy: {} };
	if (!isChecked(site)) {
		const before = doc.projects[projectId];
		if (before?.checked !== undefined) made.checked = copy(before.checked);
		if (before !== undefined) {
			made.intents = copy(Object.fromEntries(Object.entries(before.intents).filter(([, intent]) => intent.origin !== undefined)));
			made.openedBy = copy(Object.fromEntries(Object.entries(before.openedBy).filter(([, opener]) => opener.origin !== undefined)));
		}
		doc.projects[projectId] = made;
		return doc.projects[projectId]!;
	}
	if (site.scope === "project") {
		const top = doc.projects[projectId] ?? (doc.projects[projectId] = copy(made), doc.projects[projectId]!);
		if (`gh:${repoName(top.repository)}` !== site.target.list || top.checked?.[site.target.list] !== undefined) throw new GithubListRefusal(site.target.list);
		top.checked ??= {};
		top.checked[site.target.list] = made;
		return top.checked[site.target.list]!;
	}
	const { list, owner } = site.target;
	if (doc.lists?.[list] !== undefined) throw new GithubListRefusal(list);
	doc.lists ??= {};
	doc.lists[list] = { ...made, projectId, owner };
	return doc.lists[list]!;
}

// ---- Reading issues and pull requests

type Parsed = { at: number; url: string; by: Who; role: string | undefined; text: string; holder?: { agentId: string; conversationId: number | null }; intent?: Intent; copyOf?: Intent };

function parseComment(comment: GhComment, intent: Intent | undefined): Parsed {
	const body = comment.body ?? "";
	const args = intent?.args ?? {};
	return {
		at: time(comment.createdAt) ?? 0,
		url: comment.url ?? "",
		by: (args.by as Who | undefined) ?? { kind: "person" },
		role: args.role as string | undefined,
		text: plain(body),
		...(args.holder === undefined ? {} : { holder: args.holder as Parsed["holder"] }),
		...(intent === undefined ? {} : { intent }),
	};
}

/** A comment's id on GitHub, from its address, which stays the same when the repository is renamed; else the address. */
const commentId = (url: string) => /#issuecomment-(\d+)$/.exec(url)?.[1] ?? url;
/** A comment's text as P1's proof compares it: its line ends and the space around it do not count. */
const normalText = (text: string) => text.replace(/\r\n/g, "\n").trim();

/**
 * For each of `comments`, on `kind` #`number`, the one intent proved to have posted it, if any (#1624): an intent whose
 * marker the comment carries, that commented on that kind of item with that number, and whose write recorded this
 * comment's address or, where it recorded none (a write still on its way, or an older record), whose text is exactly
 * this comment's. Every marker a comment carries is weighed, not its first alone, so a genuine note or finding quoting an
 * earlier marker ahead of its own is still its own, and the quoted marker, as any marker that proves nothing (a quote, a
 * copy, another item's), is only text. A comment two intents would prove is no one's. Each comment's markers, address
 * and text are read once and looked up, so the work grows with the text, not with its markers times its length.
 */
function provedBy(comments: readonly GhComment[], intents: Record<string, Intent>, kind: "issue" | "pull", number: number): (Intent | undefined)[] {
	const action = kind === "pull" ? "pr.comment" : "issue.comment";
	const marks = comments.map((comment) => new Set(Array.from((comment.body ?? "").matchAll(MARKERS), (found) => found[1]!)));
	const byAddress = new Map<string, string[]>(), byText = new Map<string, string[]>();
	const add = (map: Map<string, string[]>, key: string, id: string) => {
		const ids = map.get(key);
		if (ids === undefined) map.set(key, [id]);
		else ids.push(id);
	};
	const weighed = new Set<string>();
	for (const ids of marks) for (const id of ids) {
		if (weighed.has(id)) continue;
		weighed.add(id);
		const intent = Object.hasOwn(intents, id) ? intents[id] : undefined;
		if (intent === undefined || intent.action !== action || intent.args.number !== number || lacksDispatch(intent)) continue;
		const recorded = (intent.result as { url?: unknown } | null | undefined)?.url;
		if (typeof recorded === "string" && recorded !== "") add(byAddress, commentId(recorded), id);
		else if (typeof intent.args.body === "string") add(byText, normalText(intent.args.body), id);
	}
	return comments.map((comment, i) => {
		const url = typeof comment.url === "string" && comment.url !== "" ? comment.url : undefined;
		const atAddress = url === undefined ? undefined : byAddress.get(commentId(url));
		const ofText = byText.size === 0 ? undefined : byText.get(normalText(comment.body ?? ""));
		const proving = [...(atAddress ?? []), ...(ofText ?? [])].filter((id) => marks[i]!.has(id));
		return proving.length === 1 ? intents[proving[0]!] : undefined;
	});
}

/**
 * The comments of `kind` #`number`, oldest first, each with the intent that posted it, if pi² did. One rule for every
 * read of an item, its race check and a finish's admission, and the rule look() recovers a comment's write by. An intent
 * posts one comment: the one provedBy names it for, at the address it recorded, or, with none recorded, the one comment
 * whose text is exactly its own. Two or more such comments cannot be told apart, since a copy is as exact as the
 * original (#1624): none of them is pi²'s, so none names a holder, releases, closes or is attributed. Each is the
 * person's, with `copyOf` naming the intent for a take's race check alone.
 */
function parseComments(comments: readonly GhComment[] | null | undefined, intents: Record<string, Intent>, kind: "issue" | "pull", number: number): Parsed[] {
	const list = comments ?? [];
	const posted = provedBy(list, intents, kind, number);
	const found = new Map<Intent, number>();
	for (const intent of posted) if (intent !== undefined) found.set(intent, (found.get(intent) ?? 0) + 1);
	return list.map((comment, i) => {
		const intent = posted[i];
		if (intent === undefined || found.get(intent) === 1) return parseComment(comment, intent);
		return { ...parseComment(comment, undefined), copyOf: intent };
	});
}

const sameHolder = (a: Parsed["holder"], b: Parsed["holder"]) => a !== undefined && b !== undefined && a.agentId === b.agentId && a.conversationId === b.conversationId;

/**
 * The takes that stand, oldest first: each "Taken by" with no later "Released" for the same holder, and no later
 * closing comment of pi²'s ("Done.", "Dropped."), which ends every hold.
 */
function standing(comments: Parsed[]): Parsed[] {
	let takes: Parsed[] = [];
	for (const comment of comments) {
		if (comment.role === "done" || comment.role === "dropped") takes = [];
		else if (comment.holder === undefined) continue;
		else if (comment.role === "take") takes = [...takes.filter((one) => !sameHolder(one.holder, comment.holder)), comment];
		else if (comment.role === "release") takes = takes.filter((one) => !sameHolder(one.holder, comment.holder));
	}
	return takes;
}

/**
 * A "Taken by" that the read before a take saw, on an issue that was open, is one left from before the issue was
 * closed and opened again outside pi², unless it is this recent: then it is another take still on its way.
 */
const IN_FLIGHT_MS = 10 * 60_000;

/**
 * Whether `take` gives way to `earlier`, a take of another holder that stands: it does when it had not seen it, or when
 * the earlier one was posted less than IN_FLIGHT_MS before it. Then `take` lets go of its claim, and until its
 * "Released" is posted, the earlier one holds all the same (#928).
 */
function givesWay(take: Parsed, earlier: Parsed): boolean {
	const seen = take.intent?.args.seen as string[] | undefined;
	return (seen !== undefined && !seen.includes(earlier.url)) || take.at - earlier.at < IN_FLIGHT_MS;
}

/**
 * Who holds, of the takes that stand (oldest first): the last that did not give way to the one holding before it. One
 * rule for the race check of a take and for every read of the issue, so that what a take is told, and what the listing
 * shows, do not depend on whether the loser of two takes at once has let go yet.
 */
function holding(takes: Parsed[]): Parsed | undefined {
	let held: Parsed | undefined;
	for (const take of takes) if (held === undefined || sameHolder(held.holder, take.holder) || !givesWay(take, held)) held = take;
	return held;
}

const holderOf = (take: Parsed | undefined): WorkItem["takenBy"] => {
	if (take?.holder === undefined) return null;
	// An assignment's sub-chat is known once it starts; until then, the conversation that assigned it.
	const parent = (take.intent?.args.parent as number | undefined) ?? (take.by.kind === "agent" ? take.by.conversationId : 0);
	return { agentId: take.holder.agentId, conversationId: take.holder.conversationId ?? parent };
};

const BOOKKEEPING = new Set(["take", "release", "resume", "done", "dropped"]);

/**
 * Who held an issue closed as completed outside pi², as a merged pull request's "Fixes #N" closes it: the take that
 * stood when it closed, with no summary ("**Done.**", the tool's or the script's) posted after it (#604). The tool
 * cannot tell a merge from a close by hand on GitHub; either way the holder may still post its summary.
 */
function heldAtClose(comments: Parsed[]): WorkItem["takenBy"] {
	const take = holding(standing(comments));
	if (take === undefined) return null;
	const after = comments.slice(comments.indexOf(take) + 1);
	if (after.some((comment) => comment.text.startsWith("**Done.**"))) return null;
	return holderOf(take);
}

const MARKERS = new RegExp(MARKER.source, "g");

/** A recorded actor as the `Who` it names, or nothing for a shape that names none. */
function whoOf(by: unknown): Who | undefined {
	const one = by as Record<string, unknown> | null | undefined;
	if (one?.kind === "person") return { kind: "person" };
	if (one?.kind === "agent" && typeof one.agentId === "string" && one.agentId !== "" && Number.isSafeInteger(one.conversationId)) return { kind: "agent", agentId: one.agentId, conversationId: one.conversationId as number };
	return undefined;
}

/** The marker in the place pi² puts its own, at the end of a text: the one plain() leaves out of what a person reads. */
const TRAILING_MARKER = /<!-- pi2:([0-9a-f]{16}) -->\s*$/;

/**
 * Who filed issue #`number`, whose text is `body`, by pi²'s own record (#1624), and which marker an edit of it keeps:
 * one rule for both, so that an edit never changes who the issue shows as filed by. A filing is a done `issue.create`
 * intent of these records (this project's, or a checked list's ledger) whose marker the text carries and whose own
 * answer named this very number. A marker alone proves nothing, since anyone can copy a text: one copied from another
 * issue, a pull request's or a comment's intent, one still unresolved, and one with no record left (never kept, or
 * trimmed since) are the person's, as an issue filed outside pi² is. Older records, from before a create kept its
 * evidence, count by the number they answered. Every marker is weighed, not the first alone, so a genuine filing whose
 * text quotes another marker ahead of its own is still its own.
 *
 * `marker` is the id an edit puts back at the end of the new text. With one filer, a marker of its filing: the one at
 * the end if that is one, else the last. With none, or records that disagree about who filed this number (which name
 * nobody), the marker at the end only if it is no filing of this number: kept where it was, it is text that proves
 * nothing, as it did before the edit, and a quoted marker from earlier in the text is never moved there. A marker that
 * is not in the text is never added, from this issue's records or another's.
 */
export function filingOf(body: string, number: number, intents: Record<string, Intent>): { by: Who; marker: string | undefined } {
	const filings: { id: string; by: Who }[] = [];
	for (const [, id] of body.matchAll(MARKERS)) {
		const intent = Object.hasOwn(intents, id!) ? intents[id!] : undefined;
		if (intent === undefined || intent.action !== "issue.create" || intent.state !== "done") continue;
		const answered = (intent.result as { number?: unknown } | undefined)?.number;
		if (typeof answered !== "number" || !Number.isSafeInteger(answered) || answered !== number) continue;
		if (intent.created !== undefined && (intent.created.kind !== "issue" || intent.created.number !== answered)) continue;
		const by = whoOf(intent.args.by);
		if (by !== undefined) filings.push({ id: id!, by });
	}
	const trailing = TRAILING_MARKER.exec(body)?.[1];
	const filers = new Set(filings.map(({ by }) => JSON.stringify(by)));
	if (filers.size === 1) return { by: filings[0]!.by, marker: filings.some(({ id }) => id === trailing) ? trailing : filings.at(-1)!.id };
	return { by: { kind: "person" }, marker: trailing !== undefined && !filings.some(({ id }) => id === trailing) ? trailing : undefined };
}

const filerOf = (issue: GhIssue, intents: Record<string, Intent>): Who => filingOf(issue.body ?? "", issue.number, intents).by;

/**
 * The text an edit of issue #`number` posts, whose text on GitHub is `body`; `text` the new text, or undefined when the
 * edit gives none (a title alone), as workTransition tells them apart: blank is a text. With none, the text is the one
 * on GitHub as it is, every marker where it was, so a title alone never changes who filed it, makes one of two filers
 * that disagree the only one, or puts a marker in twice (#1624). With one, the line naming the agent that filed it and
 * the marker of its filing (filingOf) are kept around the new text, a blank line between each as compose puts them, and
 * none for a blank text (#1377). The line is taken without the blank lines after it, which AGENT_LINE also matches: kept,
 * a blank text, or one that begins with blank lines, gained more at each edit, so the same text again was never the same
 * words, and an edit whose answer was lost could not be found by them.
 */
export function editedIssueBody(body: string, number: number, intents: Record<string, Intent>, text: string | undefined): string {
	if (text === undefined) return publicText(body);
	const line = AGENT_LINE.exec(body)?.[0].trimEnd();
	const tail = filingOf(body, number, intents).marker;
	return publicText([line, text, tail === undefined ? undefined : marker(tail)].filter((part) => part !== undefined && part !== "").join("\n\n"));
}

/** An issue as a work item (3.11). */
export function issueItem(issue: GhIssue, intents: Record<string, Intent>): WorkItem {
	return itemOf(issue, intents);
}

/**
 * An issue as a work item, with the rows of the shared parse that `leaveOut` names (by the row and its comment's index)
 * left out after the parse, never before it: so what is left out cannot make another comment proved (`withoutOwnComment`).
 */
function itemOf(issue: GhIssue, intents: Record<string, Intent>, leaveOut?: (row: Parsed, at: number) => boolean): WorkItem {
	const labels = (issue.labels ?? []).map((label) => label.name);
	const closed = issue.state.toUpperCase() === "CLOSED";
	const reason = (issue.stateReason ?? "").toUpperCase();
	const state: WorkState = closed
		? reason === "NOT_PLANNED" || reason === "DUPLICATE" ? "dropped" : "done"
		: labels.includes("in progress") ? "in_progress" : labels.includes("waiting") ? "waiting" : labels.includes("blocked") ? "blocked" : "open";
	const parsed = parseComments(issue.comments, intents, "issue", issue.number);
	const comments = leaveOut === undefined ? parsed : parsed.filter((row, at) => !leaveOut(row, at));
	const held = state === "in_progress" || state === "waiting" || state === "blocked";
	const done = [...comments].reverse().find((comment) => comment.role === "done" || comment.text.startsWith("**Done.**"));
	const createdAt = time(issue.createdAt) ?? 0;
	const closedHolder = state === "done" ? heldAtClose(comments) : null;
	return {
		id: issue.number,
		title: issue.title,
		text: plain(issue.body ?? ""),
		state,
		tier: WORK_TIERS.find((tier) => labels.includes(tierLabel(tier))) ?? null,
		takenBy: held ? holderOf(holding(standing(comments))) : null,
		notes: comments
			.filter((comment) => !BOOKKEEPING.has(comment.role ?? "") && !(comment.role === undefined && comment.text.startsWith("**Done.**")))
			.map((comment) => ({ at: comment.at, by: comment.by, text: comment.role === "wait" || comment.role === "block" ? comment.text.replace(/^\*\*(Waiting|Blocked):\*\*\s*/, "") : comment.text })),
		result: state === "done" && done !== undefined ? done.text.replace(/^\*\*Done\.\*\*\s*/, "") || null : null,
		filedBy: filerOf(issue, intents),
		createdAt,
		updatedAt: time(issue.updatedAt) ?? createdAt,
		closedAt: closed ? (time(issue.closedAt) ?? null) : null,
		url: issue.url,
		...(closedHolder === null ? {} : { heldAtClose: closedHolder }),
	};
}

/** Whether one check of the roll-up has run and failed, as GitHub says it in either of the two shapes. */
function failed(check: GhCheck): boolean {
	const status = (check.status ?? (check.state === "PENDING" || check.state === "EXPECTED" ? "IN_PROGRESS" : "COMPLETED")).toUpperCase();
	const conclusion = (check.conclusion ?? check.state ?? "").toUpperCase();
	return status === "COMPLETED" && ["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "ERROR", "STARTUP_FAILURE"].includes(conclusion);
}

function checksOf(rollup: GhCheck[] | null | undefined): PullRequest["checks"] {
	if (failingChecksOf(rollup).length > 0) return "failing";
	if (rollup == null || rollup.length === 0) return "none";
	let pending = false;
	for (const check of rollup) {
		const status = (check.status ?? (check.state === "PENDING" || check.state === "EXPECTED" ? "IN_PROGRESS" : "COMPLETED")).toUpperCase();
		if (status !== "COMPLETED") {
			pending = true;
			break;
		}
	}
	return pending ? "pending" : "passing";
}

/** The checks of the roll-up that failed, by name, each with its page on GitHub (#573): what the opened pull request lists. */
function failingChecksOf(rollup: GhCheck[] | null | undefined): PullRequest["failingChecks"] {
	if (rollup == null) return [];
	const failing: PullRequest["failingChecks"] = [];
	for (const check of rollup) {
		if (!failed(check)) continue;
		const name = String(check.name ?? check.context ?? "").trim();
		const url = String(check.detailsUrl ?? check.targetUrl ?? "").trim();
		// A check GitHub leaves unnamed is still a failure the person can see, with the pull request for its page.
		failing.push({ name: name === "" ? "a check" : name, url });
	}
	return failing;
}

/** A pull request as 3.11 has it. */
export function pullOf(pull: GhPull, intents: Record<string, Intent>, openedBy: GithubDoc["projects"][string]["openedBy"] | undefined): PullRequest {
	const owner = pull.headRepositoryOwner?.login;
	const fixes = /\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?)\s+#(\d+)\b/i.exec(pull.body ?? "");
	const opened = openedBy?.[String(pull.number)];
	return {
		number: pull.number,
		title: pull.title,
		url: pull.url,
		head: pull.isCrossRepository === true && owner !== undefined ? `${owner}:${pull.headRefName}` : pull.headRefName,
		base: pull.baseRefName,
		author: pull.author?.login ?? "",
		state: pull.state.toUpperCase() === "MERGED" ? "merged" : pull.state.toUpperCase() === "CLOSED" ? "closed" : "open",
		draft: pull.isDraft === true,
		checks: checksOf(pull.statusCheckRollup),
		failingChecks: failingChecksOf(pull.statusCheckRollup),
		mergeable: pull.mergeable === "MERGEABLE" ? "yes" : pull.mergeable === "CONFLICTING" ? "no" : "unknown",
		findings: parseComments(pull.comments, intents, "pull", pull.number)
			.filter((comment) => comment.role === "review" && comment.intent !== undefined)
			// The finding's own words are the comment pi² posted without the verdict line it began with (#573).
			.map((comment) => ({
				agentName: String(comment.intent!.args.agentName ?? "an agent"),
				verdict: comment.intent!.args.verdict as Verdict,
				at: comment.at,
				url: comment.url,
				text: comment.text.replace(/^\*\*(Approved|Changes requested|Comment)\.\*\*\s*/, ""),
			})),
		openedBy: opened === undefined ? null : { conversationId: opened.conversationId },
		work: fixes === null ? null : Number(fixes[1]),
	};
}

async function viewIssue(project: Project, number: number): Promise<GhIssue> {
	try {
		return json<GhIssue>(await gh(["issue", "view", String(number), "--repo", repoName(repositoryOf(project)), "--json", ISSUE_FIELDS], folderOf(project)));
	} catch (error) {
		if (error instanceof GhError && error.kind === "refused" && /could not resolve to an? (issue|pullrequest)|not found/i.test(error.said)) throw unknownItem(number);
		throw error;
	}
}

async function viewPull(project: Project, number: number): Promise<GhPull> {
	try {
		return json<GhPull>(await gh(["pr", "view", String(number), "--repo", repoName(repositoryOf(project)), "--json", PULL_FIELDS], folderOf(project)));
	} catch (error) {
		if (error instanceof GhError && error.kind === "refused" && /could not resolve|not found|no pull requests? found/i.test(error.said)) throw new Error(`There is no pull request #${number} in ${repoName(repositoryOf(project))}.`);
		throw error;
	}
}

/** Put a fresh reading of one issue or pull request into the listing, so what the apps are sent shows it at once. */
function keepInListing(project: Project, stamp: ReturnType<typeof startProjectRow>, item?: WorkItem, pull?: PullRequest): void {
	const listing = flatListing(project);
	if (listing === undefined || !stamp.current()) return;
	const key = item !== undefined ? `i${item.id}` : `p${pull!.number}`;
	const { clock, ordinal } = stamp;
	if (ordinal <= Math.max(clock.full, clock.rows.get(key) ?? 0)) return;
	clock.rows.set(key, ordinal);
	if (item !== undefined) listing.issues = [...listing.issues.filter((one) => one.id !== item.id), item].sort(byNumber.issues);
	if (pull !== undefined) listing.pulls = [...listing.pulls.filter((one) => one.number !== pull.number), pull].sort(byNumber.pulls);
	clock.published++;
	announce();
}

/** How many characters of a pull request's text, and of each of its last five comments, a side chat is given (6.7). */
const PULL_TEXT_SHOWN = 4_000;
const PULL_COMMENT_SHOWN = 1_000;
const PULL_COMMENTS_SHOWN = 5;

/**
 * One pull request of `project`'s repository, read as `github.show { pull: true }` reads it, in plain lines: for a side
 * chat's `project_read` (sidechat.ts, docs/projects.md 6.7). It writes nothing but the listing's cache (github.json).
 * Its text and each comment are given `mask` before they are cut, so that a key across a cut is masked whole.
 */
export async function pullLines(project: Project, number: number, mask: (text: string) => string): Promise<string> {
	const stamp = startProjectRow(project);
	const read = await noting(project, viewPull(project, number));
	await readMirror();
	const pull = projectedPull(project, read);
	keepInListing(project, stamp, undefined, pull);
	const clip = (text: string, most: number) => (text.length <= most ? text : `${text.slice(0, most).trimEnd()} … (${text.length - most} more characters)`);
	const state = pull.state === "open" ? (pull.draft ? "open, a draft" : "open") : pull.state;
	const checks = pull.checks === "none" ? "no checks" : `checks ${pull.checks}`;
	const newest = [...pull.findings].sort((one, other) => one.at - other.at).at(-1);
	const review = newest === undefined ? "no review from an agent" : `${VERDICTS[newest.verdict].toLowerCase()} by ${newest.agentName}`;
	const mergeable = pull.mergeable === "yes" ? "it can be merged" : pull.mergeable === "no" ? "it cannot be merged as it is (a conflict)" : "whether it can be merged is not known yet";
	const lines = [
		`#${pull.number} ${pull.title.replace(/\s+/g, " ").trim()}`,
		`${state}; ${pull.head} into ${pull.base}; by ${pull.author || "someone"}; ${pull.url}`,
		`${checks}; ${review}; ${mergeable}.`,
		...pull.failingChecks.map((check) => `Failed: ${check.name}${check.url === "" ? "" : ` ${check.url}`}`),
	];
	const body = (read.body ?? "").trim();
	lines.push("", body === "" ? "(no text)" : clip(mask(body), PULL_TEXT_SHOWN));
	const comments = (read.comments ?? []).slice(-PULL_COMMENTS_SHOWN);
	if (comments.length > 0) {
		const all = read.comments?.length ?? 0;
		lines.push("", all > comments.length ? `The last ${comments.length} of its ${all} comments:` : `Its comments (${comments.length}):`);
		for (const comment of comments) lines.push(`- ${comment.author?.login ?? "someone"}, ${comment.createdAt ?? ""}: ${clip(mask((comment.body ?? "").trim()), PULL_COMMENT_SHOWN)}`);
	}
	return lines.join("\n");
}

// ---- The listing (github.json)

export type GithubListSite = Readonly<{ target: WorkListTarget; repository: Repository; cwd: string; scope: "project" | "team" }>;

export class GithubListRefusal extends Error {
	constructor(list: unknown) {
		super(unknownListWords(list));
	}
}

// A structurally matching object is not a checked site. Keep the checked fields and device proof private.
type ListBinding = { projectId: string; list: string; key: string; client?: Client };
const checkedSites = new WeakMap<GithubListSite, ListBinding>();
type GithubClaim = { owner: string; repository: Repository };

/** Exact offered ids, with every active owner from this project, before the list view's duplicate collapse. */
async function githubClaimsIn(tx: Tx, project: Project): Promise<GithubClaim[]> {
	const offered = new Set(await listsOf(project.id, tx));
	const claims: GithubClaim[] = [];
	const tree = await tx.doc(Teams);
	if (project.repository !== null) claims.push({ owner: project.id, repository: project.repository });
	if (tree.preview?.on !== true) return claims;
	const rows = tree.projects[project.id]?.teams;
	if (rows === undefined) return claims;
	const reached = new Set([project.id]);
	for (const owner of await teamsUnder(project.id, tx)) {
		const row = rows[owner];
		if (row?.id !== owner || row.projectId !== project.id || !reached.has(row.above) || row.removedAt !== undefined) continue;
		reached.add(owner);
		if (row.list !== null && typeof row.list === "object" && offered.has(`gh:${repoName(row.list)}`)) claims.push({ owner, repository: row.list });
	}
	return claims;
}

/** Resolve the active binding, not a repository or folder supplied by the caller. */
export async function resolveGithubListIn(tx: Tx, projectId: string, list: unknown, client?: Client): Promise<GithubListSite> {
	try {
		const device = client?.device === undefined ? undefined : client;
		const projects = (await tx.doc(Projects)).projects;
		const project = Object.hasOwn(projects, projectId) ? projects[projectId] : undefined;
		if (typeof list !== "string" || project === undefined || project.deletedAt !== undefined) throw new GithubListRefusal(list);
		const claims = await githubClaimsIn(tx, project);
		const match = claims.find(({ repository }) => list === `gh:${repoName(repository)}`);
		if (match === undefined || claims.some((other) => other !== match && sameRepository(match.repository, other.repository))) throw new GithubListRefusal(list);
		const { owner, repository } = match;
		const scope = owner === projectId ? "project" : "team";
		const folder = await folderNow(owner, tx);
		const cwd = folder ?? engine!.home;
		if (device !== undefined) {
			// Exact-project visibility is the local, reachable claim above. The first global claim is not a visibility check.
			const { liveDeviceStandingIn } = await import("./remote.ts");
			if ((await liveDeviceStandingIn(tx, device)) !== undefined) throw new GithubListRefusal(list);
		}
		const target = Object.freeze({ project: copy(project), list, owner });
		const site: GithubListSite = Object.freeze({ target, repository: Object.freeze(copy(repository)), cwd, scope });
		checkedSites.set(site, { projectId, list, key: JSON.stringify([projectId, owner, list, repoName(repository), folder, cwd]), client: device });
		return site;
	} catch (error) {
		throw error instanceof GithubListRefusal ? error : new GithubListRefusal(list);
	}
}

function bindingOf(site: GithubListSite): ListBinding {
	const binding = checkedSites.get(site);
	if (binding === undefined) throw new GithubListRefusal(site?.target?.list);
	return binding;
}

async function checkListBindingIn(tx: Tx, site: GithubListSite): Promise<GithubListSite> {
	const binding = bindingOf(site);
	if (binding.client !== undefined && binding.client.device === undefined) throw new GithubListRefusal(binding.list);
	const current = await resolveGithubListIn(tx, binding.projectId, binding.list, binding.client);
	if (bindingOf(current).key !== binding.key) throw new GithubListRefusal(binding.list);
	return current;
}

function inListBinding<T>(site: GithubListSite, apply: (current: GithubListSite, key: string, tx: Tx) => T): Promise<T> {
	return commit(async (tx) => apply(await checkListBindingIn(tx, site), bindingOf(site).key, tx));
}

export type GithubItemObservation = Readonly<{ projectId: string; list: string; number: number; item: ItemFound }>;

// Only an observation made here has a repository, and neither its identity nor its item can be edited.
const observedRepositories = new WeakMap<GithubItemObservation, string>();

/**
 * One exact issue of `repository`, as GitHub gave it, from one read with nothing published: its address, number, title
 * and state checked. Undefined only when GitHub says there is no such issue, or the number is a pull request's.
 */
async function exactIssue(repository: string, number: number, cwd: string): Promise<GhIssue | undefined> {
	try {
		const issue = json<GhIssue>(await gh(["issue", "view", String(number), "--repo", repository, "--json", ISSUE_FIELDS], checkedFolder(cwd)));
		const url = typeof issue?.url === "string" ? URL.parse(issue.url) : null;
		const link = url?.origin === "https://github.com" ? /^\/([^/]+\/[^/]+)\/(issues|pull)\/(\d+)$/.exec(url.pathname) : null;
		if (issue?.number !== number || link?.[1]?.toLowerCase() !== repository.toLowerCase() || link?.[3] !== String(number)) {
			throw new GhOutputError("GitHub did not give the requested issue or pull request's address and number.");
		}
		// gh can return a pull request from issue view, even with state OPEN.
		if (link[2] === "issues") {
			if (typeof issue.title !== "string" || !["OPEN", "CLOSED"].includes(issue.state?.toUpperCase())) {
				throw new GhOutputError("GitHub did not give the requested issue's title and state.");
			}
			return issue;
		}
	} catch (error) {
		// A generic "not found" may be a failure to reach the repository, not an answer about this issue.
		if (!(error instanceof GhError && error.kind === "refused" &&
			/^GraphQL: Could not resolve to an issue(?: or pull request)? with the number of (\d+)\.(?: \(repository\.issue\))?$/i.exec(error.said)?.[1] === String(number))) throw error;
	}
	return undefined;
}

/**
 * One exact issue of `repository`, as a title and state alone: undefined only when GitHub says there is no such issue,
 * or the number is a pull request's.
 */
async function viewExactIssue(repository: string, number: number, cwd: string): Promise<ItemFound | undefined> {
	const issue = await exactIssue(repository, number, cwd);
	if (issue === undefined) return undefined;
	const { title, state } = issueItem(issue, {});
	return Object.freeze({ title, state });
}

/**
 * One exact issue of a checked list, whole, for its checked actions (P4b) to read: by the list's own repository from
 * its own folder, with the binding checked before the read and again after it, and nothing published. What a read
 * gave while the list was bound otherwise is not given at all. No such issue, or a pull request's number, is an
 * unknown item; any other failure is no answer about the issue and is passed on as it is.
 */
async function checkedIssue(site: GithubListSite, number: number): Promise<GhIssue> {
	if (!Number.isSafeInteger(number) || number < 1) throw unknownItem(number);
	const current = await inListBinding(site, (current) => current);
	const read = await exactIssue(repoName(current.repository), number, current.cwd).then((issue) => ({ issue }), (error: unknown) => ({ error }));
	await inListBinding(site, () => {});
	if ("error" in read) throw read.error;
	if (read.issue === undefined) throw unknownItem(number);
	return read.issue;
}

/** Fetch one exact issue off the mutation line without publishing a listing row. */
export async function prepareGithubItem(site: GithubListSite, number: number): Promise<GithubItemObservation | undefined> {
	const current = await inListBinding(site, (current) => current);
	const repository = repoName(current.repository);
	const item = await viewExactIssue(repository, number, current.cwd);
	await inListBinding(site, () => {});
	if (item === undefined) return undefined;
	const { projectId, list } = bindingOf(current);
	const observation = Object.freeze({ projectId, list, number, item });
	observedRepositories.set(observation, repository);
	return observation;
}

/** A fact, not standing: it resolves only against the exact live site checked in this transaction. */
export async function observedGithubItemIn(tx: Tx, site: GithubListSite, observation: GithubItemObservation): Promise<ItemFound | undefined> {
	const repository = observedRepositories.get(observation);
	if (repository === undefined) return undefined;
	try {
		const { projectId, list } = bindingOf(site);
		if (observation.projectId !== projectId || observation.list !== list || repository !== repoName(site.repository)) return undefined;
		await checkListBindingIn(tx, site);
		return observation.item;
	} catch (error) {
		if (!(error instanceof GithubListRefusal)) throw error;
		return undefined;
	}
}

// A team's earlier repository (15.6, "Every reference names its list"): read for an old reference, never a live site.
// The proof that the list was this project's is its ledger in `lists`, which only an admitted write on the exact live
// binding makes (`entryIn` beside `checkListBindingIn`, in one commit). That is provenance, not leave to read a number:
// the reference's own trusted Mac-side owner gives that, as a check in each commit. It carries no write, listing or
// retargeting. Once the ledger is retired its locator, copied as it was, stands in for it. Before any caller is wired:
// the repository's stable id (piece 16).
type RetainedLocator = { projectId: string; list: string; owner: string; repository: string };
export type RetainedRef = Readonly<{ projectId: string; list: string; number: number }>;
/**
 * The caller's proof, read in the commit it is given: literally true only when an existing committed record of its own
 * (a hand-off, say) names exactly `ref` for this caller. Never the request or the ledger alone; it makes no document.
 */
export type RetainedRefCheck = (tx: Tx, ref: RetainedRef) => Promise<boolean>;
type RetainedBinding = { ref: RetainedRef; held: RetainedRefCheck; key: string };
const retainedObservations = new WeakMap<GithubItemObservation, RetainedBinding>();

async function retainedLocatorIn(tx: Tx, ref: RetainedRef, held: RetainedRefCheck): Promise<RetainedLocator> {
	const { projectId, list } = ref;
	// This project's own ledger of the list, else the locator its retirement kept; another project's ledger is neither.
	const sourceOf = (doc: GithubDoc) => {
		const ledger = Object.hasOwn(doc.lists ?? {}, list) ? doc.lists![list] : undefined;
		if (ledger?.projectId === projectId) return ledger;
		const kept = Object.hasOwn(doc.retained ?? {}, projectId) ? doc.retained![projectId]! : {};
		return Object.hasOwn(kept, list) ? { ...kept[list]!, projectId } : undefined;
	};
	// The mirror first, so that a commit never makes pi2.github for a read.
	if (sourceOf(mirror) === undefined) throw new GithubListRefusal(list);
	const entry = await detachedIn(tx, projectId, list, sourceOf(await githubIn(tx)));
	if ((await held(tx, ref)) !== true) throw new GithubListRefusal(list);
	return { projectId, list, owner: entry.owner, repository: repoName(entry.repository) };
}

/** In the caller's commit: `entry` is this project's own record of `list`, for a team of it, and nobody holds the list now. */
async function detachedIn<T extends { projectId: string; owner: string; repository: Repository }>(tx: Tx, projectId: string, list: string, entry: T | undefined): Promise<T> {
	const projects = (await tx.doc(Projects)).projects;
	const tree = await tx.doc(Teams);
	const teams = tree.projects[projectId]?.teams ?? {};
	const row = entry !== undefined && Object.hasOwn(teams, entry.owner) ? teams[entry.owner] : undefined;
	if (entry?.projectId !== projectId || `gh:${repoName(entry.repository)}` !== list || !Object.hasOwn(projects, projectId) || projects[projectId]!.deletedAt !== undefined
		|| tree.preview?.on !== true || row?.id !== entry.owner || row.projectId !== projectId) throw new GithubListRefusal(list);
	// A list some project or team holds now is read through its live site alone.
	if ((await listOwner(list, tx)) !== undefined) throw new GithubListRefusal(list);
	return entry;
}

/** No shipped caller yet: one exact issue of a list this project's team had, by its own repository, from the Mac, as `held` allows. */
export async function prepareRetainedGithubItem(projectId: string, list: string, number: number, held: RetainedRefCheck): Promise<GithubItemObservation | undefined> {
	if (typeof projectId !== "string" || typeof list !== "string" || !Number.isSafeInteger(number) || number < 1 || typeof held !== "function") throw new GithubListRefusal(list);
	const ref: RetainedRef = Object.freeze({ projectId, list, number });
	const locator = JSON.stringify(await commit((tx) => retainedLocatorIn(tx, ref, held)));
	// The data folder, not the team's folder, which may now be another repository's checkout.
	const item = await viewExactIssue((JSON.parse(locator) as RetainedLocator).repository, number, engine!.home);
	if (JSON.stringify(await commit((tx) => retainedLocatorIn(tx, ref, held))) !== locator) throw new GithubListRefusal(list);
	if (item === undefined) return undefined;
	const observation = Object.freeze({ projectId, list, number, item });
	retainedObservations.set(observation, { ref, held, key: locator });
	return observation;
}

/** The retained observation for exactly `ref` of `projectId`, while its locator and its own check still hold; no `gh`, no lookup by number. */
export async function retainedGithubItemIn(tx: Tx, projectId: string, ref: Readonly<{ list: string; number: number }>, observation: GithubItemObservation): Promise<ItemFound | undefined> {
	const bound = retainedObservations.get(observation);
	if (bound === undefined || bound.ref.projectId !== projectId || bound.ref.list !== ref.list || bound.ref.number !== ref.number) return undefined;
	try {
		return JSON.stringify(await retainedLocatorIn(tx, bound.ref, bound.held)) === bound.key ? observation.item : undefined;
	} catch (error) {
		if (!(error instanceof GithubListRefusal)) throw error;
		return undefined;
	}
}

/** 15.6: a team's earlier repository's records are dropped 30 days after the last of them settled. */
const RETIRE_AFTER_MS = 30 * 86_400_000;

/**
 * Whether a team ledger must stay at `now`, from what it holds and this engine's own work on it. Anything pi² cannot
 * vouch for keeps it: a write pending, unknown, or failed without GitHub's refusal; a create its call has not receipted,
 * which a replay of that call would otherwise make again; a record of another origin; a look or write still running.
 */
function keepsLedger(list: string, entry: NonNullable<GithubDoc["lists"]>[string], now: number): boolean {
	const origin: CheckedOrigin = { projectId: entry.projectId, list, owner: entry.owner };
	if (entry.projectId === "__proto__" || `gh:${repoName(entry.repository)}` !== list) return true;
	// No time is made up from an intent, an opener or the detach. A ledger that never settled has none: piece 16's
	// detach writer is to record a proved detach time for it, and until then it is kept.
	const at = entry.settledAt;
	if (typeof at !== "number" || !Number.isSafeInteger(at) || now - at < RETIRE_AFTER_MS) return true;
	for (const intent of Object.values(entry.intents)) {
		if (!sameOrigin(intent.origin, origin) || typeof intent.settled !== "number") return true;
		if (CREATING.has(intent.action) && intent.receipted !== true) return true;
		if (intent.state === "failed" ? typeof (intent.result as { error?: unknown } | undefined)?.error !== "string" : intent.state !== "done") return true;
	}
	if (Object.values(entry.openedBy).some((opener) => !sameOrigin(opener.origin, origin))) return true;
	return [...locks.keys(), ...admissions.keys()].some((key) => {
		try {
			const parsed: unknown = JSON.parse(key);
			return Array.isArray(parsed) && parsed[0] === entry.projectId && parsed[1] === list;
		} catch { return false; }
	});
}

// 3d: a detached team ledger's admitted writes still in doubt, observed by their own repository (15.6; Q5 of #1377).
// The ledger proves only that the writes were admitted on the list's live binding once. That the repository its name
// reaches now is still the one the team had is piece 16's stable repository id, which nothing records yet: the caller's
// trusted check answers it in every commit, and neither the name, a request nor the ledger stands in for it.
export type DetachedLedger = Readonly<{ projectId: string; list: string; owner: string; repository: string }>;
/** Literally true only when the caller's own committed record approves exactly this ledger's repository now. */
export type DetachedLedgerCheck = (tx: Tx, ledger: DetachedLedger) => Promise<boolean>;

/** Pending or unknown, of the ledger's own origin, and never refused here (a refusal keeps its words as a result). */
const inDoubt = (intent: Intent, origin: CheckedOrigin) => sameOrigin(intent.origin, origin) && (intent.state === "pending" || intent.state === "unknown")
	&& intent.result === undefined && !lacksDispatch(intent);

async function detachedLedgerIn(tx: Tx, projectId: string, list: string, approved: DetachedLedgerCheck, was?: DetachedLedger) {
	const doc = await githubIn(tx);
	const entry = await detachedIn(tx, projectId, list, Object.hasOwn(doc.lists ?? {}, list) ? doc.lists![list] : undefined);
	const ledger: DetachedLedger = Object.freeze({ projectId, list, owner: entry.owner, repository: repoName(entry.repository) });
	if ((was !== undefined && JSON.stringify(was) !== JSON.stringify(ledger)) || (await approved(tx, ledger)) !== true) throw new GithubListRefusal(list);
	return { entry, ledger };
}

/**
 * No caller yet, nor any schedule: look once, by the ledger's own repository from the data folder, for each of its
 * writes still in doubt. Found, it is done, keeping a pull request's opener; a miss or a failed look leaves it as it
 * was. Nothing is written to GitHub or tried again, nothing is listed or announced, and the list gains no standing.
 */
export async function reconcileDetachedGithubList(projectId: string, list: string, approved: DetachedLedgerCheck): Promise<void> {
	if (typeof projectId !== "string" || typeof list !== "string" || typeof approved !== "function") throw new GithubListRefusal(list);
	// The mirror first, so that a commit never makes pi2.github for this.
	const seen = (await readMirror()).lists ?? {};
	if (!Object.hasOwn(seen, list) || seen[list]!.projectId !== projectId) throw new GithubListRefusal(list);
	const { site, ledger, doubts } = await commit(async (tx) => {
		const { entry, ledger } = await detachedLedgerIn(tx, projectId, list, approved);
		const target = Object.freeze({ project: copy((await tx.doc(Projects)).projects[projectId]!), list, owner: ledger.owner });
		const site: GithubListSite = Object.freeze({ target, repository: Object.freeze(copy(entry.repository)), cwd: engine!.home, scope: "team" });
		return { site, ledger, doubts: Object.values(entry.intents).filter((intent) => inDoubt(intent, { projectId, list, owner: ledger.owner })).map(copy) };
	});
	// Its key never matches a live binding's, so no live path takes this site; the data folder, not a team's checkout.
	checkedSites.set(site, { projectId, list, key: JSON.stringify(["detached", ledger]) });
	for (const intent of doubts) {
		const key = intentLock(site, intent.id);
		if (locks.has(key) || admissions.has(key)) continue;
		// Before the look and in the settlement: the same ledger, still detached and approved, the same record in doubt.
		const still = async (tx: Tx) => {
			const { entry } = await detachedLedgerIn(tx, projectId, list, approved, ledger);
			if (JSON.stringify(Object.hasOwn(entry.intents, intent.id) ? entry.intents[intent.id] : undefined) !== JSON.stringify(intent)) throw new GithubListRefusal(list);
		};
		await locked(key, async () => {
			if (admissions.has(key)) return;
			const found = await look(site, intent, still);
			if (found !== undefined) await mark(site, intent.id, "done", found.result, still);
		}).catch((error) => engine?.log("could not observe a detached list's GitHub write:", error instanceof Error ? error.message : error));
	}
}

/** One commit, no `gh`: retire each settled, detached team ledger old enough, keeping its exact locator once. */
async function retireListsIn(tx: Tx, now: number): Promise<string[]> {
	const doc = await githubIn(tx);
	const retired: string[] = [];
	for (const [list, entry] of Object.entries(doc.lists ?? {})) {
		// Bound means held by any project or team now, whether or not the preview is on.
		if (keepsLedger(list, entry, now) || (await listOwner(list, tx)) !== undefined) continue;
		const kept = Object.hasOwn(doc.retained ?? {}, entry.projectId) ? doc.retained![entry.projectId]! : undefined;
		const before = kept !== undefined && Object.hasOwn(kept, list) ? kept[list]! : undefined;
		// The first locator stands as it was: a later ledger of the same list for another owner or spelling stays.
		if (before !== undefined && (before.owner !== entry.owner || repoName(before.repository) !== repoName(entry.repository))) continue;
		if (before === undefined) {
			doc.retained ??= {};
			// Through the document each time: an object kept from before its assignment is not the stored one.
			if (kept === undefined) doc.retained[entry.projectId] = {};
			doc.retained[entry.projectId]![list] = { owner: entry.owner, repository: copy(entry.repository) };
		}
		delete doc.lists![list];
		retired.push(list);
	}
	return retired;
}

/** No caller yet, nor any schedule: the lists whose ledgers it retired at `now`. */
export async function retireSettledGithubLists(now = Date.now()): Promise<string[]> {
	if (!Number.isSafeInteger(now) || now <= 0) throw new TypeError("A time to retire GitHub ledgers at must be a positive whole number.");
	// A snapshot, not a commit: with no team ledger, pi2.github is neither made nor touched.
	if (Object.keys((await readMirror()).lists ?? {}).length === 0) return [];
	const retired = await commit((tx) => retireListsIn(tx, now));
	await readMirror();
	return retired;
}

/**
 * No caller on the shipped paths opts in to a checked list yet. On a project's own list, a read that reads GitHub (cold,
 * or forced) and succeeds then looks, in the background, for that list's writes still in doubt, as a flat listing does.
 * Coalesced callers (#1377): an explicit starter keeps its own recovery. If a work-list wake-up started the read,
 * only the first explicit joiner whose own binding still holds after the successful read starts recovery, with that
 * joiner's proof. A forced caller reads again after the shared read, with its own recovery. A warm or failed read
 * looks for none, nor does any read of a team's list.
 */
export async function readGithubList(site: GithubListSite, force = false): Promise<void> {
	return readCheckedList(site, force, true);
}

/**
 * `recover` false is a work-list wake-up's observation (15.8, #1389): it shares the one coalesced read and its
 * publication as any other, but starts no recovery of writes in doubt, which would spend queries and settle records no
 * one asked about from a timer. An explicit read joined to it, or that it joins, keeps the recovery that read is owed.
 */
async function readCheckedList(site: GithubListSite, force: boolean, recover: boolean): Promise<void> {
	const [current, key] = await inListBinding(site, (current, key) => [current, key] as const);
	return readRepositoryListing(current.target.project, force, { site: current, key, recover, apply: (update) => inListBinding(site, update), repeat: () => readCheckedList(site, true, recover) });
}

/**
 * After a checked effect GitHub confirmed: the list read again at once, as `readSoon` reads a flat project's, through
 * the checked listing alone. It never fails: a failed read leaves the listing and says why, as every listing read does,
 * and a list bound otherwise since reads nothing. The write stands as it was answered either way.
 */
function readCheckedSoon(site: GithubListSite): Promise<void> {
	return readGithubList(site, true).catch(() => {});
}

/**
 * A checked list's issues as the listing holds them now, attributed by its own ledger alone: `current` must be the
 * binding checked in this commit. A project's checked list shares its bucket with the flat listing, and either reader
 * may have published there last, so every row is projected again here (`projectCached`): a row another origin
 * published keeps its title and state, never its holder, filer or notes' authors. Undefined when it was never read.
 */
function checkedRows(current: GithubListSite): WorkItem[] | undefined {
	const owner = current.scope === "team" ? current.target.owner : undefined;
	const listing = listingFor(projectIdOf(current), repoName(current.repository), owner);
	if (listing === undefined) return undefined;
	return projectCached(listing, ledgerOf(current)).issues.map(({ origin: _origin, ...item }) => item);
}

const CHECKED_READ_ONLY = "This team's GitHub work list cannot be changed here yet.";

/** The caller's role on a checked list, as the list owner's own committed check found it: never from a call's arguments. */
export type GithubListRole = Readonly<{ lead: boolean }>;

/**
 * What a checked list's writes are made under (P4b2), inert until P7's owner supplies it: nothing in the engine passes
 * one yet. With it, `apply` makes a note, edit, classify, wait, block, resume, reopen, finish or close. `checkIn` is
 * the owner's authority for the exact action and actor (P7): run in each commit that decides a transition, and again
 * when recording or replaying a closing or reopen, it throws if authority is lost and answers the caller's role.
 * That role alone decides the table's orchestrator rows, never the project's top. `appliedIn` stages the result (news,
 * record of changes, whose number it may answer as `change`) in that same commit as the call's receipt, so both land
 * or neither does. `call` is the task's, as `checkedRun` takes it. The person's own action has none, and none is made
 * up for it: its result is staged all the same, with no receipt to keep.
 */
export type GithubListWriting = Readonly<{
	call?: Call;
	checkIn: (tx: Tx) => Promise<GithubListRole>;
	appliedIn?: (tx: Tx, site: GithubListSite, result: { before: WorkItem | null; item: WorkItem }) => Promise<void | { change?: number }>;
}>;

/** The owner's role, run in this commit: anything but a literal true or false refuses, and nothing stands in for it. */
async function checkedRoleIn(tx: Tx, site: GithubListSite, writing: GithubListWriting | undefined): Promise<boolean> {
	if (typeof writing?.checkIn !== "function") throw new Error(CHECKED_READ_ONLY);
	const role = await writing.checkIn(tx);
	const lead = typeof role === "object" && role !== null ? role.lead : undefined;
	if (lead !== true && lead !== false) throw new GithubListRefusal(site.target.list);
	checkedFolder((await checkListBindingIn(tx, site)).cwd);
	return lead;
}

// The owner's actions of 15.6: the shared transition check leaves them to the caller, so a checked list's own check
// makes them its lead's alone, from the role the owner's check gave in the same commit, never the project's top.
const OWNER_ACTIONS: ReadonlySet<WorkAction> = new Set<WorkAction>(["assign", "close", "reopen", "edit", "classify"]);
function checkedOwnerRow(lead: boolean, by: Who, action: WorkAction): void {
	if (by.kind === "agent" && !lead && OWNER_ACTIONS.has(action)) throw new Error(`Only this list's lead can ${action} its work. Tell it in your report.`);
}

/** The shared transition check on a checked list, under the role the owner's check gave in this commit (P4b3's). */
async function checkedTransitionIn(tx: Tx, site: GithubListSite, writing: GithubListWriting | undefined, item: WorkItem, action: WorkAction, by: Who, names?: (id: string) => string): Promise<void> {
	const lead = await checkedRoleIn(tx, site, writing);
	checkedOwnerRow(lead, by, action);
	checkWorkTransition(site.target.project, item, action, by, names, lead);
}

/** The change number the owner's staging answered, if any: a positive whole number, or nothing at all. */
function stagedChange(staged: unknown): number | undefined {
	if (staged === undefined) return undefined;
	const change = typeof staged === "object" && staged !== null ? (staged as { change?: unknown }).change : null;
	if (change === undefined) return undefined;
	if (typeof change !== "number" || !Number.isSafeInteger(change) || change < 1) throw new TypeError("A checked list's staging answered no change number.");
	return change;
}

type CheckedStateAccess = { action: "finish" | "close" | "reopen"; by: Who; invocation: string };

/** The actor is a canonical Who, not a display name. Keep the exact requested words without retaining a second copy. */
function checkedStateKey(id: number, action: CheckedStateAccess["action"], by: Who, text?: string, outcome?: ClosingAsked["as"]): string {
	return createHash("sha256").update(JSON.stringify(["pi2.github.stateInvocation", 1, id, action, by, outcome ?? null, text ?? null])).digest("hex");
}

class CheckedInvocationRefusal extends Error {
	constructor() { super(PERMISSION_CHANGED); }
}

function checkStateInvocation(claims: GithubCallClaims, invocation: string | undefined, first = false): void {
	if (claims.stateInvocation === invocation) return;
	if (first && claims.stateInvocation === undefined && Object.keys(claims.steps).length === 0) return;
	throw new CheckedInvocationRefusal();
}

async function checkedInvocationIn(tx: Tx, site: GithubListSite, call: Call, access: CheckedStateAccess | undefined, unanswered = false): Promise<void> {
	const claims = await tx.doc(GithubCall, call.api.taskId);
	// With no receipt or pin yet, the step runner distinguishes a first admission from old, unbound steps.
	if (unanswered && claims.stateInvocation === undefined) return;
	if (access !== undefined && (claims.call !== call.api.callId || claims.site !== callSiteOf(site))) throw new GithubListRefusal(site.target.list);
	checkStateInvocation(claims, access?.invocation);
}

/**
 * The owner's staging of a checked result, after the owner's check again, and with a task's call its receipt, in this
 * one commit: the change number the staging answered, and the list's name as answers give it, go in the receipt.
 *
 * A task's call is staged at most once (P4d16 of #1377). The same call run again whole while this invocation waited
 * for this commit may have staged and kept its receipt already: read live in this commit, after the same checks of
 * standing, binding and invocation, a receipt kept is checked as a replay checks it (`checkedKeptIn`) and its item
 * answered as what this call did, with nothing staged or kept again; evidence that does not match refuses. It answers
 * undefined once this commit has staged. The person's action has no receipt, and stages as before.
 */
async function checkedAppliedIn(tx: Tx, site: GithubListSite, writing: GithubListWriting | undefined, result: { before: WorkItem | null; item: WorkItem }, receipt: Parameters<typeof workReceipt>[2], access?: CheckedStateAccess): Promise<WorkItem | undefined> {
	const lead = await checkedRoleIn(tx, site, writing);
	if (access !== undefined) checkedOwnerRow(lead, access.by, access.action);
	const call = writing!.call;
	if (call !== undefined) {
		await checkedInvocationIn(tx, site, call, access);
		const won = await checkedKeptIn(tx, site, call, result.item.id, access);
		if (won !== undefined) return won;
	}
	const change = stagedChange(await writing!.appliedIn?.(tx, site, copy(result)));
	if (call === undefined) return undefined;
	const { listName } = await workListLabelIn(tx, site.target);
	await checkedWorkReceiptIn(tx, site, call, { ...receipt, ...(change === undefined ? {} : { change }), ...(listName === undefined ? {} : { listName }) });
	return undefined;
}

/**
 * A receipt this call kept, as the commit `tx` holds it now, or undefined with none: for a closing, a retained negative
 * dispatch record refuses it first, as a replay's does; then it must be this exact list's and item's (`keptItem`).
 */
async function checkedKeptIn(tx: Tx, site: GithubListSite, call: Call, id: number, access?: CheckedStateAccess): Promise<WorkItem | undefined> {
	const kept = await workReceiptIn(tx, call);
	if (kept === undefined) return undefined;
	await closingReplayFenceIn(tx, site, call, access);
	return keptItem(kept, site, id);
}

/** A receipt survives normal journal pruning, but cannot override a retained negative dispatch record of a closing. */
async function closingReplayFenceIn(tx: Tx, site: GithubListSite, call: Call, access?: CheckedStateAccess): Promise<void> {
	if (access?.action !== "finish" && access?.action !== "close") return;
	if (closingDispatchDenied(entryOf(await githubIn(tx), site)?.intents ?? {}, closingOwnOf(site, call))) throw new GithubDispatchRefusal();
}

/** A kept receipt's answer: a refusal kept is that refusal; another list's, or none or another item, is refused. */
function keptItem(kept: WorkReceipt, site: GithubListSite, id: number): WorkItem {
	if (kept.list !== site.target.list) throw new Error(PERMISSION_CHANGED);
	if (kept.refused !== undefined) throw new Error(kept.refused);
	const item = kept.item;
	if (item == null || item.id !== id) throw new Error(PERMISSION_CHANGED);
	return copy(item);
}

const NOTE_STEP = "note";
// A person's note GitHub took whose result could not be staged: a new attempt would post it again, so say so, in fixed
// words with nothing of what failed. A list's own refusal keeps its words, and gains a warning that names nothing.
const NOTE_UNRECORDED = "GitHub took the note, but pi² could not record it. Check the repository before posting again.";
const NOTE_MAY_HAVE_POSTED = "GitHub may have taken the note already: check the repository before posting again.";

/**
 * A task's call that answered already: its own receipt of this exact list and item, after the owner's check, and
 * nothing else. A receipt of another list, one kept without a list, or of another item is refused. A closing or reopen
 * always claimed a step: the task's pin proves the exact binding and invocation. Recheck authority in the same
 * commit as that proof, after the receipt snapshot. With no receipt, a pin still fences interrupted state actions.
 */
async function checkedReceipt(site: GithubListSite, call: Call, id: number, state?: { writing: GithubListWriting; access: CheckedStateAccess }): Promise<WorkItem | undefined> {
	const kept = await workReceiptOf(call);
	if (kept !== undefined && kept.list !== site.target.list) throw new Error(PERMISSION_CHANGED);
	await commit(async (tx) => {
		if (kept !== undefined && state !== undefined) checkedOwnerRow(await checkedRoleIn(tx, site, state.writing), state.access.by, state.access.action);
		await checkedInvocationIn(tx, site, call, state?.access, kept === undefined);
		if (kept !== undefined) await closingReplayFenceIn(tx, site, call, state?.access);
	});
	return kept === undefined ? undefined : keptItem(kept, site, id);
}

/**
 * The staging of a write GitHub confirmed, with a task's call its receipt. A task's call run again stages it then; a
 * person's new attempt would make the write again, so its failure says GitHub took it, in the action's fixed words.
 * What another invocation of the same call staged already is answered in its place (`checkedAppliedIn`).
 */
async function stageConfirmed(site: GithubListSite, writing: GithubListWriting, result: { before: WorkItem; item: WorkItem }, unrecorded: string, mayHave: string): Promise<WorkItem | undefined> {
	return afterConfirmed(writing, unrecorded, mayHave, () => commit((tx) => checkedAppliedIn(tx, site, writing, result, { item: result.item }), writing.call));
}

/** A step after GitHub confirmed a write: for the person, whose new attempt would write again, a failure says GitHub took it. */
async function afterConfirmed<T>(writing: GithubListWriting, unrecorded: string, mayHave: string, run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (writing.call !== undefined) throw error;
		if (!(error instanceof GithubListRefusal)) throw new Error(unrecorded);
		error.message = `${error.message} ${mayHave}`;
		throw error;
	}
}

/**
 * Issue `issue` as a work item before this call's own comment of `step` (P4c9 of #1377), for a checked note, wait, block
 * or resume run again: the shared parse of the whole issue under `intents`, the deciding commit's own ledger, with the
 * one row that parse proves this call's step posted left out, as `beforeFinish` leaves out its Done. It goes only when
 * its intent is this call's comment of `role` on this issue by `by`, and the comment still holds exactly the text the
 * intent posted: one changed since, even at its own address, is read as every read reads it. With no address recorded
 * (an older record, or an answer lost), the parse proved it by its text as P1 compares texts (`normalText`), so a
 * comment GitHub holds with other line ends or space around it is that text too, and goes (N3a of #1639's review): kept,
 * it would be counted beside the note as posted. A comment is never left out for the marker it carries first. Rows go
 * after the parse, never comments before it, so nothing left out can make
 * another comment proved: a comment quoting this call's marker ahead of its own (a real take among them), a copy, and
 * copies too alike to tell apart keep exactly what every read gives them, which grants an unproved copy no holder. The
 * person's own action, with no call, has posted nothing of its own before its one invocation reads the issue.
 */
function withoutOwnComment(site: JournalSite, issue: GhIssue, intents: Record<string, Intent>, call: Call | undefined, step: string, role: string, by: Who): WorkItem {
	const own = ownCommentIntent(site, issue, intents, call, step, role, by), comments = issue.comments ?? [];
	if (own === undefined) return issueItem(issue, intents);
	const recorded = (own.result as { url?: unknown } | null | undefined)?.url, posted = own.args.body as string;
	const addressed = typeof recorded === "string" && recorded !== "";
	const asPosted = (body: string | undefined) => body === posted || (!addressed && typeof body === "string" && normalText(body) === normalText(posted));
	return itemOf(issue, intents, (row, at) => row.intent === own && asPosted(comments[at]?.body));
}

/** This call's own intent of `step` in `intents`, if it is its comment of `role` on this issue by `by` (withoutOwnComment). */
function ownCommentIntent(site: JournalSite, issue: GhIssue, intents: Record<string, Intent>, call: Call | undefined, step: string, role: string, by: Who): Intent | undefined {
	if (call === undefined) return undefined;
	const keys = keysOf(site, call.api.callId), id = keys.step(step);
	const own = Object.hasOwn(intents, id) ? intents[id] : undefined, writer = whoOf(own?.args.by), caller = whoOf(by);
	if (own === undefined || own.action !== "issue.comment" || (own.state !== "done" && own.state !== "pending") || own.args.call !== keys.call || own.args.number !== issue.number
		|| own.args.role !== role || typeof own.args.body !== "string" || writer === undefined || JSON.stringify(writer) !== JSON.stringify(caller)) return undefined;
	return own;
}

/**
 * A checked note, wait or block run again whose own comment of `step` and `role` was edited on GitHub since it was
 * posted (P4c12 and P4c13 of #1377): the issue before and after it, when the shared parse still proves the comment this
 * call's by the address its intent recorded, and that comment no longer holds the words posted. `before` leaves out that
 * one row after the parse, as withoutOwnComment does; `item` is the parse whole, with the note (a wait's or a block's
 * reason) where it is and in the words GitHub has now, so it is staged once, as it is, never beside a made-up note in
 * its old words, posted again, or dropped. The intent keeps the words posted, which the step is still checked by. Only
 * the address proves it: a comment with no address recorded, or no longer at it, is read as every read reads it; and
 * copies, of the old words or new, stay the person's, granting nothing.
 *
 * Edited so that the parse no longer proves it this call's, its marker taken out among others (P4c14), the comment is
 * whoever's every read makes it, the person's as a rule, and is never left out: `before` and `item` are both the parse
 * whole, which the transition is checked against, so it is staged once as GitHub has it and not beside the words
 * posted as a second note. The one thing inferred is that the comment is there, and only from the one comment of
 * the issue at the issue-comment id its intent recorded: an address that names no issue comment, none recorded, or two
 * comments at that id prove nothing, and the call is read as withoutOwnComment reads it.
 *
 * None at that id, for a write GitHub confirmed (`done`) at an address of this issue's comments (N3b of #1639's review):
 * the comment may be deleted, or only missing from this read, which proves neither. `before` and `item` are again the
 * parse whole, so nothing is stood in for it: not the words posted, which would be staged and kept as a note the issue
 * does not hold. Nothing else is inferred from its absence: the holder and the transition's check are the parse's, as
 * for any read, and the intent keeps its words and address, so the comment, read again, is proved this call's as before.
 * A write not confirmed, or an address of another issue or none, is read as withoutOwnComment reads it.
 */
function ownCommentEdited(site: JournalSite, issue: GhIssue, intents: Record<string, Intent>, call: Call | undefined, step: string, role: string, by: Who): { before: WorkItem; item: WorkItem } | undefined {
	const own = ownCommentIntent(site, issue, intents, call, step, role, by);
	const recorded = (own?.result as { url?: unknown } | null | undefined)?.url;
	if (own === undefined || typeof recorded !== "string" || recorded === "") return undefined;
	const comments = issue.comments ?? [];
	const at = parseComments(comments, intents, "issue", issue.number).findIndex((row) => row.intent === own);
	const comment = comments[at];
	if (comment !== undefined) {
		if (comment.body === own.args.body || typeof comment.url !== "string" || commentId(comment.url) !== commentId(recorded)) return undefined;
		return { before: itemOf(issue, intents, (_row, index) => index === at), item: issueItem(issue, intents) };
	}
	const id = issueCommentId(recorded, issue.number);
	if (id === undefined) return undefined;
	const atId = comments.filter((one) => typeof one.url === "string" && issueCommentId(one.url, issue.number) === id).length;
	if (atId > 1 || (atId === 0 && own.state !== "done")) return undefined;
	const whole = issueItem(issue, intents);
	return { before: whole, item: copy(whole) };
}

/**
 * The id of a comment's address on issue #`number`, as GitHub gives it, or nothing for any other address (another
 * issue's, a pull request's, the issue's own). The repository's name is not compared, so it holds after a rename.
 */
function issueCommentId(url: string, number: number): string | undefined {
	const found = /^https:\/\/[^/]+\/[^/]+\/[^/]+\/issues\/(\d+)#issuecomment-(\d+)$/.exec(url);
	return found !== null && Number(found[1]) === number ? found[2] : undefined;
}

/**
 * A note on a checked list (P4b3), one of the two writes its backend makes yet. The owner's check and the exact binding come
 * first, before any read; a task's call that answered already is given its own receipt of this exact list after that
 * check, and nothing else: a receipt of another list, or one kept without a list, is refused. Otherwise the issue is
 * read whole and exact (`checkedIssue`), never from the listing, and its transition checked in a commit under the role
 * the owner's check gives there. The comment is one step of `checkedRun`, pinned to this binding and checked again by
 * the owner before admission and dispatch; a call run again observes its recorded comment, never sends it twice, and
 * stops on any doubt or on arguments other than those recorded. Only once GitHub confirmed it is the result staged with
 * its receipt (`checkedAppliedIn`), and only then is the list read again; a person's note whose staging then fails says
 * GitHub took it, since nothing runs it again for them. The item is the issue read without this
 * call's own comment (`withoutOwnComment`, under the deciding commit's ledger), with the note as posted, so a call run
 * again neither counts it twice nor posts new words as old; or, when its own note was edited on GitHub since and is
 * still proved at its recorded address, that one note as GitHub has it, and when GitHub confirmed it at an address of
 * this issue that the read no longer holds, the issue as read, with no note stood in for it (`ownCommentEdited`).
 */
async function checkedNote(site: GithubListSite, id: number | null, by: Who, args: Record<string, unknown>, writing: GithubListWriting): Promise<WorkItem> {
	const text = args.text;
	if (typeof text !== "string" || text.trim() === "") throw new Error("text must say what to note");
	if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw unknownItem(Number(id));
	const call = writing.call;
	await commit((tx) => checkedRoleIn(tx, site, writing));
	if (call !== undefined) {
		const kept = await checkedReceipt(site, call, id);
		if (kept !== undefined) return kept;
	}
	const issue = await checkedIssue(site, id);
	const own = call === undefined ? undefined : keysOf(site, call.api.callId).step(NOTE_STEP);
	const { before, edited } = await commit(async (tx) => {
		// Who wrote each comment is this commit's own ledger's word, never the mirror's, which may be older or another's.
		const intents = (await ledgerIn(tx, site)).intents;
		const edited = ownCommentEdited(site, issue, intents, call, NOTE_STEP, "note", by);
		const item = edited?.before ?? withoutOwnComment(site, issue, intents, call, NOTE_STEP, "note", by);
		await checkedTransitionIn(tx, site, writing, item, "note", by, agentName);
		return { before: item, edited: edited?.item };
	});
	const posted = (intent: string) => compose(site.target.project, by, text, intent);
	// Its own note edited since: that one note as GitHub has it, not the words posted beside it as a second.
	const after = edited === undefined ? workTransition(before, id, "note", by, { text: plain(posted(own ?? "0".repeat(16))) }, Date.now()) : { ...edited, updatedAt: Date.now() };
	const step = checkedRun(call, (tx) => checkedTransitionIn(tx, site, writing, before, "note", by, agentName));
	await step(site, NOTE_STEP, "issue.comment", (intent) => ({ number: id, role: "note", by: copy(by), body: posted(intent), summary: `commenting on #${id}` }));
	// A task's call run again finds its comment and stages it then; a person's new attempt would post another.
	const won = await stageConfirmed(site, writing, { before, item: after }, NOTE_UNRECORDED, NOTE_MAY_HAVE_POSTED);
	await readCheckedSoon(site);
	return copy(won ?? after);
}

const EDIT_STEP = "edit";
const EDIT_UNRECORDED = "GitHub took the edit, but pi² could not record it. Check the issue before editing it again.";
const EDIT_MAY_HAVE_POSTED = "GitHub may have taken the edit already: check the issue before editing it again.";

/**
 * An edit on a checked list (P4b4), under the note's rules: the shapes and limits of what is given, the owner's check
 * (an agent only as the list's lead) and the exact binding first, before any read; a call that answered already gets
 * its own receipt alone; the issue read whole and exact; the edit one step of `checkedRun`; staging and receipt in one
 * commit once GitHub confirmed it, and only then the list read again. The words are the flat edit's (`editedIssueBody`),
 * made in the commit that checks the transition, by that commit's own ledger (`ledgerIn`), never the mirror: the title
 * as given, made public; a text given, a blank one too, between the line and the marker of the filing that ledger
 * proves (#1624), never a marker the text only quotes; no text, the text on GitHub as it is, every marker where it was;
 * and nothing written when neither would change.
 *
 * That no-op is real only for a call with no claim of its edit, in its task or its list's ledger. Once claimed, a
 * call run again is always the claimed step, observed and never sent again, even when the issue already reads as
 * asked (its own edit, landed with its answer lost): the words are made again from the issue as it is now and must be
 * the very ones recorded, so a later edit or other words stop unconfirmed, and a write in doubt is looked for, never
 * taken as done. What the issue said before is kept on the intent as `was`, so a call run again stages the change it
 * made rather than none; the item staged and answered is the issue with the words as posted.
 */
async function checkedEdit(site: GithubListSite, id: number | null, by: Who, args: Record<string, unknown>, writing: GithubListWriting): Promise<WorkItem> {
	if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw unknownItem(Number(id));
	// The shapes and limits of what is given, as the flat edit checks them, on a stand-in item before any check or read.
	workTransition({ id, title: "-", text: "", state: "open", tier: null, takenBy: null, notes: [], result: null, filedBy: by, createdAt: 0, updatedAt: 0, closedAt: null }, id, "edit", by, args, 0);
	const call = writing.call;
	checkedOwnerRow(await commit((tx) => checkedRoleIn(tx, site, writing)), by, "edit");
	if (call !== undefined) {
		const kept = await checkedReceipt(site, call, id);
		if (kept !== undefined) return kept;
	}
	const issue = await checkedIssue(site, id);
	const own = call === undefined ? undefined : keysOf(site, call.api.callId).step(EDIT_STEP);
	const body = issue.body ?? "";
	const { now, claimed, was, edited, title } = await commit(async (tx) => {
		// Who filed it, and so which marker the words keep, is this commit's own ledger's word, never the mirror's.
		const intents = (await ledgerIn(tx, site)).intents;
		const now = issueItem(issue, intents);
		await checkedTransitionIn(tx, site, writing, now, "edit", by, agentName);
		// The flat edit's words, from the issue as it is now: no text (a title alone) is not a blank one.
		const asked = workTransition(now, id, "edit", by, args, 0);
		const words = { edited: editedIssueBody(body, id, intents, args.text === undefined ? undefined : asked.text), title: publicText(asked.title) };
		if (call === undefined) return { now, claimed: false, was: undefined, ...words };
		const recorded = intentOf(entryOf(await githubIn(tx), site), site, own!);
		const kept = recorded?.args.was as { title?: unknown; text?: unknown } | undefined;
		return {
			now,
			claimed: recorded !== undefined || Object.hasOwn((await tx.doc(GithubCall, call.api.taskId)).steps, EDIT_STEP),
			was: typeof kept?.title === "string" && typeof kept.text === "string" ? { title: kept.title, text: kept.text } : undefined,
			...words,
		};
	});
	const asPosted = (from: WorkItem) => {
		const item: WorkItem = { ...copy(from), title, text: plain(edited) };
		if (JSON.stringify(item) !== JSON.stringify(from)) item.updatedAt = Date.now();
		return item;
	};
	if (!claimed && title === now.title && edited === body) {
		// A real no-op: nothing sent, so nothing to read again, and a failed staging is no word about GitHub.
		const item = asPosted(now);
		const won = await commit((tx) => checkedAppliedIn(tx, site, writing, { before: now, item }, { item }), call);
		return copy(won ?? item);
	}
	const before = was === undefined ? now : { ...now, ...was };
	const step = checkedRun(call, (tx) => checkedTransitionIn(tx, site, writing, now, "edit", by, agentName));
	// Claimed, `was` is the record's own, or none, which no recorded edit matches.
	await step(site, EDIT_STEP, "issue.edit", () => ({ number: id, role: "edit", by: copy(by), title, body: edited, was: claimed ? was : { title: now.title, text: now.text }, summary: `editing #${id}` }));
	const item = asPosted(before);
	const won = await stageConfirmed(site, writing, { before, item }, EDIT_UNRECORDED, EDIT_MAY_HAVE_POSTED);
	await readCheckedSoon(site);
	return copy(won ?? item);
}

const CLASSIFY_STEP = "tier";
const CLASSIFY_UNRECORDED = "GitHub took the tier, but pi² could not record it. Check the issue before classifying it again.";
const CLASSIFY_MAY_HAVE_POSTED = "GitHub may have taken the tier already: check the issue before classifying it again.";

/**
 * The tier an issue read as before this call's recorded label change, from the record alone: the tier labels it took
 * off, and the one it asked for unless it had to add it. Undefined when the record is not this item's change to `tier`.
 */
function tierBeforeChange(intent: Intent | undefined, id: number, tier: WorkItem["tier"]): WorkItem["tier"] | undefined {
	const args = intent?.args;
	const want = args?.want as { state?: unknown; tier?: unknown } | undefined;
	if (args === undefined || args.number !== id || want?.tier !== tier || want.state !== null || !Array.isArray(args.add) || !Array.isArray(args.remove)) return undefined;
	const had = new Set((args.remove as unknown[]).filter((name) => typeof name === "string" && Object.hasOwn(TIER_LABELS, name)));
	if (tier !== null && !(args.add as unknown[]).includes(tierLabel(tier))) had.add(tierLabel(tier));
	return WORK_TIERS.find((one) => had.has(tierLabel(one))) ?? null;
}

/**
 * A classify on a checked list (P4c4), under the edit's rules: the tier's shape, the owner's check (an agent only as
 * the list's lead) and the exact binding first, before any read; a call that answered already gets its own receipt
 * alone; the issue read whole and exact, its transition checked under the role the owner's check gives. The tier is
 * changed by its labels alone (`checkedLabelsChanged`, the step `labels:tier`), which leaves the status labels and
 * every name pi² does not keep as they are, makes a tier label the repository lacks first, and decides a no-op only
 * for a call with no claim of its change, from its own whole read of the labels: never from the tier read here, which
 * a second tier label can hide. A claimed change is observed by its record, never sent again, even when the issue
 * already reads as asked. What the item read as before is the record's (`tierBeforeChange`), so a call run again
 * stages the change it made rather than none; a real no-op stages no change, writes nothing and reads nothing again.
 * The item staged and answered is the issue as this call read it with the tier asked for: the task's evidence. Who
 * holds it, who filed it and who wrote each note are the deciding commit's own ledger's word (`ledgerIn`), as a note's
 * are, never the mirror's, so the receipt and the staging agree with what is committed. The list read again afterwards
 * is the display's, and never stands in for it.
 */
async function checkedClassify(site: GithubListSite, id: number | null, by: Who, args: Record<string, unknown>, writing: GithubListWriting): Promise<WorkItem> {
	if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw unknownItem(Number(id));
	// The tier's shape, as the flat classify checks it, on a stand-in item before any check or read.
	const tier = workTransition({ id, title: "-", text: "", state: "open", tier: null, takenBy: null, notes: [], result: null, filedBy: by, createdAt: 0, updatedAt: 0, closedAt: null }, id, "classify", by, args, 0).tier;
	const call = writing.call;
	checkedOwnerRow(await commit((tx) => checkedRoleIn(tx, site, writing)), by, "classify");
	if (call !== undefined) {
		const kept = await checkedReceipt(site, call, id);
		if (kept !== undefined) return kept;
	}
	const issue = await checkedIssue(site, id);
	const now = await commit(async (tx) => {
		// Who holds it, filed it and wrote each note is this commit's own ledger's word, never the mirror's, which may be older or another's.
		const item = issueItem(issue, (await ledgerIn(tx, site)).intents);
		await checkedTransitionIn(tx, site, writing, item, "classify", by, agentName);
		return item;
	});
	const step = checkedRun(call, (tx) => checkedTransitionIn(tx, site, writing, now, "classify", by, agentName));
	const outcome = await checkedLabelsChanged(step, site, CLASSIFY_STEP, id, { state: null, tier, extra: [] });
	if (outcome === "unchanged") {
		// A real no-op, told from the labels read whole just now: nothing sent, so nothing to read again, no change
		// staged, and a failed staging is no word about GitHub.
		const item = { ...copy(now), tier };
		const won = await commit((tx) => checkedAppliedIn(tx, site, writing, { before: item, item }, { item }), call);
		return copy(won ?? item);
	}
	// GitHub took the change: what it read as before is the record's, looked up on the call's pinned binding.
	const recorded = await afterConfirmed(writing, CLASSIFY_UNRECORDED, CLASSIFY_MAY_HAVE_POSTED, () => step.claimed(site, `${LABELS_STEP}${CLASSIFY_STEP}`, "issue.labels"));
	const was = tierBeforeChange(recorded.intent, id, tier);
	const before: WorkItem = was === undefined ? copy(now) : { ...copy(now), tier: was };
	const item: WorkItem = { ...copy(before), tier };
	if (item.tier !== before.tier) item.updatedAt = Date.now();
	const won = await stageConfirmed(site, writing, { before, item }, CLASSIFY_UNRECORDED, CLASSIFY_MAY_HAVE_POSTED);
	await readCheckedSoon(site);
	return copy(won ?? item);
}

// ---- Waiting and blocked on a checked list (P4c5 of #1377): inert, private, no caller
//
// The flat path's two steps, in its order: the reason as a comment (`**Waiting:** …`), only when one is given, then the
// status labels alone (`checkedLabelsChanged`, the step `labels:status`), which leave the tier, `agent` and every name
// pi² does not keep as they are. Each is one step of the call's `checkedRun`, so either may be cut off after GitHub
// took it, and the call run again must neither post nor change anything twice, nor be refused by its own effect.
// - What was asked is pinned. The comment's record holds its role, words and number; the labels' its number, the
//   state asked for and the delta. A call run again with another action, other words, a reason left out or a reason
//   newly given once its labels are claimed observes the claimed step against what it asks now, which no record
//   matches, and stops unconfirmed with nothing sent: never a second comment after the state, never one skipped.
// - The state before is the record's. Once its labels are claimed, the issue reads as waiting or blocked already, so
//   the transition is checked against the state the record took off (`stateBeforeChange`), never the state now, and
//   the change is staged as the one it made. The call's own comment is left out of the issue as read, so its reason is
//   counted once; edited on GitHub since, and still proved at its recorded address, the reason staged is that one as
//   GitHub has it (`ownCommentEdited`), as a note's is; confirmed at an address of the issue the read no longer holds,
//   no reason is stood in for it. A record gone, or one of another state, stops unconfirmed
//   before any check or write.
// - Authority on every new invocation. The owner's role first, before any read; the transition under it in its own
//   commit; each new step admitted and sent under it again (the labels with `reprove`); the staging under it once more.
//   An invocation that only observes what it claimed still passes the first two, so a narrowed role writes nothing.
// - Who holds the issue is read from the comments with the ledger of the commit that decides (`ledgerIn`): this list's
//   origin alone, as that commit holds it, never the mirror, which a read before it filled and anything may replace.
// - Partial effects are told. Only the holder (an agent) waits or blocks, as the table says; the person is refused
//   before anything. Whoever reads a refusal after the comment was claimed or the state changed is told what GitHub
//   may hold, in fixed words that name nothing of what failed.

const PAUSE_STEP = "pause";
const PAUSE_LABELS = "status";
const PAUSE_WORDS = { wait: "Waiting", block: "Blocked" } as const;

/**
 * What an issue's state read as before this call's recorded change of its status labels to `state`, from the record
 * alone: the status labels it took off, and the one it asked for unless it had to add it, in the order an item reads
 * them (`issueItem`). Undefined when the record is not this item's change of state, and of nothing else, to `state`.
 */
function stateBeforeChange(intent: Intent | undefined, id: number, state: WorkState): WorkState | undefined {
	const args = intent?.args;
	const want = args?.want as { state?: unknown; tier?: unknown; extra?: unknown } | undefined;
	if (args === undefined || args.number !== id || want?.state !== state || want.tier !== "unchanged" || !Array.isArray(want.extra) || want.extra.length !== 0
		|| !Array.isArray(args.add) || !Array.isArray(args.remove)) return undefined;
	const had = new Set((args.remove as unknown[]).filter((name) => typeof name === "string" && Object.hasOwn(STATUS_LABELS, name)));
	const status = STATUS_OF[state]!;
	if (!(args.add as unknown[]).includes(status)) had.add(status);
	return had.has("in progress") ? "in_progress" : had.has("waiting") ? "waiting" : had.has("blocked") ? "blocked" : "open";
}

/**
 * A wait or a block on a checked list (P4c5), as the model above says: the reason's shape and the caller first, the
 * owner's check and the exact binding before any read, a call that answered already given its own receipt alone; then
 * the call's claims, the issue read whole and exact, the transition checked against the state before this call's own
 * change, the reason posted and the status labels changed, each once; staging and receipt in one commit once GitHub
 * confirmed both, and only then the list read again. The item staged and answered is the issue as this call read it,
 * its own comment left out, with the state asked for and the reason as posted, or, edited since at its recorded
 * address, as GitHub has it.
 */
async function checkedPause(site: GithubListSite, id: number | null, action: "wait" | "block", by: Who, args: Record<string, unknown>, writing: GithubListWriting): Promise<WorkItem> {
	if (by.kind !== "agent") throw new Error(`The person cannot use ${action}. Ask the agent holding the work, or use release or close.`);
	if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw unknownItem(Number(id));
	// The reason's shape, as the flat action checks it, on a stand-in item the caller holds, before any check or read.
	const holder = { agentId: by.agentId, conversationId: by.conversationId };
	workTransition({ id, title: "-", text: "", state: "in_progress", tier: null, takenBy: holder, notes: [], result: null, filedBy: by, createdAt: 0, updatedAt: 0, closedAt: null }, id, action, by, args, 0);
	const said = typeof args.text === "string" && args.text.trim() !== "" ? `**${PAUSE_WORDS[action]}:** ${args.text}` : undefined;
	const state: WorkState = action === "wait" ? "waiting" : "blocked";
	const call = writing.call;
	await commit((tx) => checkedRoleIn(tx, site, writing));
	if (call !== undefined) {
		const kept = await checkedReceipt(site, call, id);
		if (kept !== undefined) return kept;
	}
	let before: WorkItem | undefined;
	const step = checkedRun(call, async (tx) => {
		if (before === undefined) throw new GithubListRefusal(site.target.list);
		await checkedTransitionIn(tx, site, writing, before, action, by, agentName);
	});
	const labelsStep = `${LABELS_STEP}${PAUSE_LABELS}`;
	const foreign = await foreignClaims(call, (name) => name === PAUSE_STEP || name === labelsStep || name.startsWith(LABEL_STEP));
	const noted = await step.claimed(site, PAUSE_STEP, "issue.comment");
	const labelled = await step.claimed(site, labelsStep, "issue.labels");
	// What GitHub may hold by now, for the words of a refusal: the reason touched (claimed before, or admitted now) or
	// confirmed, and the state's change confirmed.
	let touched = noted.claimed, posted = false, changed = false;
	// A claimed step asked for otherwise: observed against what is asked now, which no record matches, so it stops unconfirmed.
	const otherwise = async (name: string, kind: WriteKind) => {
		await step(site, name, kind, () => ({ number: id, asked: "otherwise" }));
		throw new UnknownWrite(unknownWords(kind === "issue.comment" ? `commenting on #${id}` : `labelling #${id}`));
	};
	try {
		for (const [name, kind] of foreign) await otherwise(name, kind);
		if (noted.claimed && said === undefined) await otherwise(PAUSE_STEP, "issue.comment");
		const was = labelled.claimed ? stateBeforeChange(labelled.intent, id, state) : undefined;
		if (labelled.claimed && (was === undefined || (!noted.claimed && said !== undefined))) await otherwise(labelsStep, "issue.labels");
		const issue = await checkedIssue(site, id);
		const own = call === undefined ? undefined : keysOf(site, call.api.callId).step(PAUSE_STEP);
		// Not for the decision, which reads its own commit's ledger. Kept since a claimed reason still pending is looked for
		// next (`replayChecked`), and `look` weighs a comment against the mirror's ledger (`intentsOf`): this is its read.
		await readMirror();
		const decided = await commit(async (tx) => {
			// Who holds it is this commit's own ledger's word, never the mirror's, which may be older or another's.
			const intents = (await ledgerIn(tx, site)).intents;
			const edited = ownCommentEdited(site, issue, intents, call, PAUSE_STEP, action, by);
			const now = edited?.before ?? withoutOwnComment(site, issue, intents, call, PAUSE_STEP, action, by);
			const item = was === undefined ? now : { ...now, state: was };
			await checkedTransitionIn(tx, site, writing, item, action, by, agentName);
			return { item, edited: edited?.item };
		});
		before = decided.item;
		const body = (intent: string) => compose(site.target.project, by, said!, intent);
		if (said !== undefined) {
			await step(site, PAUSE_STEP, "issue.comment", (intent) => ({ number: id, role: action, by: copy(by), body: body(intent), summary: `commenting on #${id}` }), {
				after: async (outcome) => {
					touched = true;
					if ("error" in outcome) throw outcome.error;
					posted = true;
					return outcome.result;
				},
			});
		}
		changed = (await checkedLabelsChanged(step, site, PAUSE_LABELS, id, { state, tier: "unchanged", extra: [] })) === "changed";
		// The reason as an item reads it back (`issueItem`), without the line naming the agent and the marker.
		const reason = said === undefined || decided.edited !== undefined ? {} : { text: plain(body(own ?? "0".repeat(16))).replace(/^\*\*(Waiting|Blocked):\*\*\s*/, "") };
		const at = Date.now();
		const item = workTransition(before, id, action, by, reason, at);
		if (decided.edited !== undefined) {
			// Its own reason edited since: that one reason as GitHub has it, where it is, not the words posted beside it as a
			// second. The state and the holder stay the transition's, from the issue before this call's change.
			item.notes = copy(decided.edited.notes);
			item.updatedAt = at;
		}
		const won = await commit((tx) => checkedAppliedIn(tx, site, writing, { before: before!, item }, { item }), call);
		if (touched || changed || labelled.claimed) await readCheckedSoon(site);
		return copy(won ?? item);
	} catch (error) {
		throw pausedPartly(error, site.target.list, id, { touched, posted, claimed: labelled.claimed, changed });
	}
}

/**
 * The steps a task's call claimed for another action than the one it runs now (`owns` names its own), with their
 * kinds: none for the person's own action, whose claims live with its one invocation. Each is observed against what is
 * asked now, which no record matches, so a call run again as another action stops unconfirmed before it reads or sends.
 */
async function foreignClaims(call: Call | undefined, owns: (name: string) => boolean): Promise<[string, WriteKind][]> {
	if (call === undefined) return [];
	const steps = await commit(async (tx) => copy((await tx.doc(GithubCall, call.api.taskId)).steps));
	return Object.entries(steps).filter(([name]) => !owns(name));
}

/**
 * A refusal after GitHub may hold part of a wait, a block or a resume, told so in fixed words, as a new error: the one
 * given is never changed, and none of its words reach the answer but pi²'s own. A list bound otherwise stays that
 * refusal of this list, and a write pi² could not tell stays unconfirmed, each with the words after its own; anything
 * else (the owner's staging, gh, a check) gives the fixed words alone. One before any of it, or one that says itself
 * that pi² could not tell with nothing confirmed, is passed on as it is. `comment` names the action's comment.
 */
function pausedPartly(error: unknown, list: string, id: number, { touched, posted, claimed, changed }: { touched: boolean; posted: boolean; claimed: boolean; changed: boolean }, comment = "the reason"): unknown {
	if (!changed && !posted && (error instanceof UnknownWrite || (!touched && !claimed))) return error;
	const may = touched && claimed ? `${comment} and the change of state` : touched ? comment : "the change of state";
	const words = changed
		? `GitHub took ${posted ? `${comment} and ` : ""}the change of state on #${id}, but pi² could not record it.`
		: posted ? `GitHub took ${comment} on #${id}, and its state may not have changed.` : `GitHub may have taken ${may} on #${id} already.`;
	const said = `${words} Check the issue before trying again.`;
	if (error instanceof GithubListRefusal) {
		const refusal = new GithubListRefusal(list);
		refusal.message = `${refusal.message} ${said}`;
		return refusal;
	}
	// Its words are pi²'s own (`unknownWords`), made where the write was in doubt.
	if (error instanceof UnknownWrite) return new UnknownWrite(`${error.message} ${said}`, { cause: error });
	// No cause either: what failed stays out of the answer and of anything that reads it.
	return new Error(said);
}

// ---- Resuming on a checked list (P4c6 of #1377): inert, private, no caller
//
// The flat path's two steps, in its order: one line, "Resumed by …", as a comment (no note, and naming no holder),
// then the status labels alone, to in progress (the step `labels:status`). The wait's model holds, with these readings:
// - Who may is the table's: the holder, the list's lead (the role the owner's check gives in the commit that decides,
//   never the project's top) and the person. The holder after is the one before, never the caller.
// - The line is always posted, so status labels claimed with no line claimed stop unconfirmed, as does a record of
//   them that is not this item's change to in progress (a wait's, say). A step the call claimed for another action (a
//   wait's reason, a note, an edit, a tier) stops unconfirmed before any read or send.
// - Run again once its labels are claimed, the issue reads as in progress, and the line it posted is on it: the
//   transition is proven against the state the record took off and the issue without that line, under the authority
//   of this invocation, so neither its own marker nor an old receipt stands in for who may resume now.

const RESUME_STEP = "resume";

/** A resume on a checked list (P4c6), under the wait's rules as the model above reads them. */
async function checkedResume(site: GithubListSite, id: number | null, by: Who, args: Record<string, unknown>, writing: GithubListWriting): Promise<WorkItem> {
	if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw unknownItem(Number(id));
	// What is given, as the flat action checks it, on a stand-in item before any check or read.
	workTransition({ id, title: "-", text: "", state: "waiting", tier: null, takenBy: null, notes: [], result: null, filedBy: by, createdAt: 0, updatedAt: 0, closedAt: null }, id, "resume", by, args, 0);
	const call = writing.call;
	await commit((tx) => checkedRoleIn(tx, site, writing));
	if (call !== undefined) {
		const kept = await checkedReceipt(site, call, id);
		if (kept !== undefined) return kept;
	}
	let before: WorkItem | undefined;
	const step = checkedRun(call, async (tx) => {
		if (before === undefined) throw new GithubListRefusal(site.target.list);
		await checkedTransitionIn(tx, site, writing, before, "resume", by, agentName);
	});
	const labelsStep = `${LABELS_STEP}${PAUSE_LABELS}`;
	const foreign = await foreignClaims(call, (name) => name === RESUME_STEP || name === labelsStep || name.startsWith(LABEL_STEP));
	const noted = await step.claimed(site, RESUME_STEP, "issue.comment");
	const labelled = await step.claimed(site, labelsStep, "issue.labels");
	let touched = noted.claimed, posted = false, changed = false;
	const otherwise = async (name: string, kind: WriteKind) => {
		await step(site, name, kind, () => ({ number: id, asked: "otherwise" }));
		throw new UnknownWrite(unknownWords(kind === "issue.comment" ? `commenting on #${id}` : `labelling #${id}`));
	};
	try {
		for (const [name, kind] of foreign) await otherwise(name, kind);
		const was = labelled.claimed ? stateBeforeChange(labelled.intent, id, "in_progress") : undefined;
		if (labelled.claimed && (was === undefined || !noted.claimed)) await otherwise(labelsStep, "issue.labels");
		const issue = await checkedIssue(site, id);
		// Not for the decision, as a wait's is not: the mirror's ledger is what `look` weighs a claimed line still pending against.
		await readMirror();
		before = await commit(async (tx) => {
			// Who holds it is this commit's own ledger's word, never the mirror's, which may be older or another's.
			const now = withoutOwnComment(site, issue, (await ledgerIn(tx, site)).intents, call, RESUME_STEP, "resume", by);
			const item = was === undefined ? now : { ...now, state: was };
			await checkedTransitionIn(tx, site, writing, item, "resume", by, agentName);
			return item;
		});
		// One line, as the flat path posts it (#604), naming who resumed it: never the holder, which does not change.
		const whoDid = by.kind === "agent" ? `${agentName(by.agentId)}, in conversation ${by.conversationId}` : "the person";
		await step(site, RESUME_STEP, "issue.comment", (intent) => ({ number: id, role: "resume", by: copy(by), body: compose(site.target.project, by, `Resumed by ${whoDid}.`, intent), summary: `commenting on #${id}` }), {
			after: async (outcome) => {
				touched = true;
				if ("error" in outcome) throw outcome.error;
				posted = true;
				return outcome.result;
			},
		});
		changed = (await checkedLabelsChanged(step, site, PAUSE_LABELS, id, { state: "in_progress", tier: "unchanged", extra: [] })) === "changed";
		const item = workTransition(before, id, "resume", by, {}, Date.now());
		const won = await commit((tx) => checkedAppliedIn(tx, site, writing, { before: before!, item }, { item }), call);
		await readCheckedSoon(site);
		return copy(won ?? item);
	} catch (error) {
		throw pausedPartly(error, site.target.list, id, { touched, posted, claimed: labelled.claimed, changed }, "the resume comment");
	}
}

// ---- Reopening on a checked list (P4d2 of #1377): inert, private, no caller
//
// The flat path's two steps, in its order, and no comment: the status labels alone to `backlog` (the step
// `labels:reopen`, which leaves the tier, `agent` and every name pi² does not keep as they are), then the issue's state
// (`checkedIssueState`, the step `reopen`), each once, on the call's pinned binding. The state model:
// - Who and from what. The table's row: the person, or an agent only as the list's lead (the role the owner's check gives
//   in the commit that decides, never the project's top), from done or dropped alone. No holder after.
// - What a closed issue was is GitHub's word, never its labels. An issue reads done or dropped by being closed and its
//   reason; its status labels say nothing of it (a closed issue has none, as #604 leaves it), so a labels record proves
//   no state before, and `stateBeforeChange` is not used here.
// - What each claim of this call proves, on a call run again (a lost answer, a restart, a refused staging):
//   - none: nothing sent. Decided from the issue read now, under the ledger of the commit that decides (`ledgerIn`).
//   - the first claim pins the deciding issue's closure (reason and time), even if it only makes a repository label.
//     Every read deciding a new label or state change must still show that closure. After a label claim alone, an open
//     issue or a later closure stops the call; the earlier labels give no authority over either.
//   - the reopen, with or without the labels: the issue must freshly read reopened with backlog as its only status
//     label. Its earlier state (`closedAs`) comes from the reopen intent's `was`, which must match the call's pin.
//     A cached result or a look at a pending reopen alone cannot stage success. A reopen claimed without labels found
//     them as asked then: it never admits a labels step after the state.
//   - a new claim proves nothing was eligible to send until its own last guard commits that proof. This includes
//     the repository label and the issue edit, even when a fresh read would skip either. A local refusal or a guard
//     that never committed stops the call, even if every matching effect appeared on GitHub meanwhile.
//   - a record gone, one of another number or with no `was`, a labels record not this item's change to open, or a step
//     of another action (a close, a comment, a wait's labels; `foreignClaims`): stops unconfirmed before any read, with
//     nothing sent. A claimed step is only observed, never sent again, even when the issue reads as asked.
// - Authority on every invocation. The owner's role first, before any read; the transition under it in its own commit;
//   each new step admitted and sent under it again (`reprove`); the staging under it once more. An invocation that only
//   observes what it claimed passes the first two as well, so a role narrowed since writes and stages nothing. The
//   record's `was` grants nothing: it says only what state the transition is checked from.
// - Staged once, after both are confirmed: the item is the issue as decided, reopened by the table's transition, staged
//   with the call's receipt in one commit, and only then is the list read again. Found open by someone else at the
//   state's step ("unchanged"), pi² did not reopen it: nothing staged, and never answered as reopened.
// - Partial effects are told in fixed words that name nothing of what failed (`reopenedPartly`): what GitHub took (the
//   labels, the reopen) and what it may hold, from what this invocation confirmed or sent and what the call claimed.

const REOPEN_LABELS = "reopen";
const REOPEN_WANT: LabelWant = Object.freeze({ state: "open", tier: "unchanged", extra: Object.freeze([]) });
const reopenSteps = () => [[`${LABEL_STEP}backlog`, "label.create"], [`${LABELS_STEP}${REOPEN_LABELS}`, "issue.labels"], [REOPEN_STEP, "issue.reopen"]] as const;

/** A claimed prerequisite can't become a no-op just because someone else made its effect. No read of GitHub here. */
async function requireStepDispatchIn(tx: Tx, site: GithubListSite, keys: ReturnType<typeof keysOf>, claims: GithubCallClaims, steps: readonly (readonly [string, WriteKind, ...unknown[]])[]): Promise<void> {
	const entry = entryOf(await githubIn(tx), site);
	for (const [name, kind] of steps) {
		const intent = intentOf(entry, site, keys.step(name));
		if (intent === undefined && !Object.hasOwn(claims.steps, name)) continue;
		if (intent === undefined || intent.observationOnly || intent.action !== kind || intent.args.call !== keys.call) throw new UnknownWrite(unknownWords(String(intent?.args.summary ?? kind)));
		if (intent.dispatchRefused === true || lacksDispatch(intent)) throw new GithubDispatchRefusal();
	}
}

async function requireReopenDispatchIn(tx: Tx, site: GithubListSite, call: Call, steps: readonly (readonly [string, WriteKind])[]): Promise<void> {
	await requireStepDispatchIn(tx, site, keysOf(site, call.api.callId), await tx.doc(GithubCall, call.api.taskId), steps);
}

/** Pin the GitHub reason as well as the date: two reasons can both project to dropped. */
type ClosedWas = { state: "done" | "dropped"; closedAt: number; reason: "COMPLETED" | "NOT_PLANNED" | "DUPLICATE" | null };

function closedWas(reason: unknown, closedAt: unknown): ClosedWas | undefined {
	if (typeof closedAt !== "number" || !Number.isSafeInteger(closedAt) || closedAt < 0) return undefined;
	if (reason === "NOT_PLANNED" || reason === "DUPLICATE") return { state: "dropped", closedAt, reason };
	if (reason === "COMPLETED" || reason === null) return { state: "done", closedAt, reason };
	return undefined;
}

function issueClosure(issue: GhIssue): ClosedWas | undefined {
	if (issue.state.toUpperCase() !== "CLOSED" || typeof issue.closedAt !== "string") return undefined;
	return closedWas(typeof issue.stateReason === "string" ? issue.stateReason.toUpperCase() : issue.stateReason, time(issue.closedAt));
}

function sameClosure(a: ClosedWas | undefined, b: ClosedWas | undefined): boolean {
	return a != null && b != null && a.state === b.state && a.closedAt === b.closedAt && a.reason === b.reason;
}

/** The record's `was`, made again in its one shape, if the intent is this issue's reopen and keeps one. */
function closedBefore(intent: Intent | undefined, id: number): ClosedWas | undefined {
	const args = intent?.args, was = args?.was as Record<string, unknown> | null | undefined;
	if (intent?.action !== "issue.reopen" || args?.number !== id || typeof was !== "object" || was === null || Object.keys(was).length !== 3) return undefined;
	const closure = closedWas(was.reason, was.closedAt);
	return closure?.state === was.state ? closure : undefined;
}

/** A compatible whole label set has backlog, and no status label that would make the reopened issue held. */
function reopenStatus(issue: GhIssue): boolean {
	const names = checkedLabelNames(issue.labels);
	return names !== undefined && names.includes("backlog") && names.every((name) => name === "backlog" || !Object.hasOwn(STATUS_LABELS, name));
}

/** Whether a labels record is this issue's change to open, and of nothing else (`labelWant`'s one shape). */
function reopenLabelled(intent: Intent | undefined, id: number): boolean {
	return intent?.action === "issue.labels" && intent.args.number === id && JSON.stringify(intent.args.want) === JSON.stringify(labelWant(REOPEN_WANT));
}

/** The issue as it read when closed as `was` says, whatever it reads now: the shared parse, by the deciding commit's ledger. */
function closedAs(issue: GhIssue, intents: Record<string, Intent>, was: ClosedWas): WorkItem {
	const item = issueItem({ ...issue, state: "CLOSED", stateReason: was.reason }, intents);
	return { ...item, closedAt: was.closedAt };
}

/** What GitHub may hold of one step: nothing this call sent, maybe (claimed, or sent with no clear answer), or taken. */
type Held = "none" | "may" | "took";
const STEP_WORDS: Partial<Record<WriteKind, string>> = { "issue.comment": "commenting on", "issue.labels": "labelling", "issue.reopen": "reopening", "issue.close": "closing", "issue.edit": "editing" };

/**
 * A reopen on a checked list (P4d2), as the model above says: the given shapes and the owner's check (an agent only as
 * the list's lead) before any read, a call that answered already given its own receipt alone; then its claims, the
 * issue read whole and exact, the transition checked from the state before, the labels and the state each once, and the
 * staging and receipt in one commit once GitHub confirmed both.
 */
async function checkedReopen(site: GithubListSite, id: number | null, by: Who, args: Record<string, unknown>, writing: GithubListWriting): Promise<WorkItem> {
	if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw unknownItem(Number(id));
	// What is given, as the flat action checks it, on a stand-in item before any check or read.
	workTransition({ id, title: "-", text: "", state: "done", tier: null, takenBy: null, notes: [], result: null, filedBy: by, createdAt: 0, updatedAt: 0, closedAt: 0 }, id, "reopen", by, args, 0);
	const call = writing.call, access: CheckedStateAccess = { action: "reopen", by, invocation: checkedStateKey(id, "reopen", by, args.text as string | undefined) };
	const lead = await commit((tx) => checkedRoleIn(tx, site, writing));
	let before: WorkItem | undefined, pinned: ClosedWas | undefined;
	const step = checkedRun(call, async (tx) => {
		if (before === undefined) throw new GithubListRefusal(site.target.list);
		await checkedTransitionIn(tx, site, writing, before, "reopen", by, agentName);
	}, access.invocation, { reopenClosure: () => pinned });
	const steps = reopenSteps(), labelsStep = `${LABELS_STEP}${REOPEN_LABELS}`;
	const foreign = await foreignClaims(call, (name) => steps.some(([own]) => name === own));
	const labelled = await step.claimed(site, labelsStep, "issue.labels");
	const reopened = await step.claimed(site, REOPEN_STEP, "issue.reopen");
	const held: { labels: Held; reopen: Held } = { labels: labelled.claimed ? "may" : "none", reopen: reopened.claimed ? "may" : "none" };
	// A claimed step asked for otherwise: observed against what is asked now, which no record matches, so it stops unconfirmed.
	const otherwise = async (name: string, kind: WriteKind) => {
		await step(site, name, kind, () => ({ number: id, asked: "otherwise" }));
		throw new UnknownWrite(unknownWords(`${STEP_WORDS[kind] ?? "changing"} #${id}`));
	};
	const doubt = () => new UnknownWrite(unknownWords(`reopening #${id}`));
	const vetClosed = async (issue: GhIssue) => {
		if (issue.state.toUpperCase() === "OPEN") throw new Error(`#${id} was reopened on GitHub meanwhile, and not by pi². Show it to see where it stands.`);
		if (!sameClosure(issueClosure(issue), pinned)) throw new Error(`#${id} has a different or unconfirmed closure on GitHub. Show it to see where it stands.`);
	};
	const vetReopened = (issue: GhIssue) => {
		if (issue.state.toUpperCase() !== "OPEN" || issue.stateReason !== "REOPENED" || issue.closedAt !== null || !reopenStatus(issue)) throw doubt();
	};
	// A step refused before dispatch holds nothing; neither does a send GitHub itself refused now.
	let observedReopen = false;
	const told = (which: keyof typeof held): StepHooks["after"] => async (outcome) => {
		if (!("error" in outcome)) {
			held[which] = "took";
			if (which === "reopen") observedReopen = outcome.observed;
			return outcome.result;
		}
		if (outcome.error instanceof GithubDispatchRefusal) held[which] = "none";
		else if (outcome.observed || !(outcome.error instanceof GhError && outcome.error.kind === "refused")) held[which] = "may";
		throw outcome.error;
	};
	try {
		// Only the list's lead or the person, before a receipt or a GitHub read. Keep any warning from its existing claims.
		checkedOwnerRow(lead, by, "reopen");
		if (call !== undefined) {
			const kept = await checkedReceipt(site, call, id, { writing, access });
			if (kept !== undefined) return kept;
		}
		for (const [name, kind] of foreign) await otherwise(name, kind);
		const was = reopened.claimed ? closedBefore(reopened.intent, id) : undefined;
		if (reopened.claimed && was === undefined) await otherwise(REOPEN_STEP, "issue.reopen");
		if (labelled.claimed && !reopenLabelled(labelled.intent, id)) await otherwise(labelsStep, "issue.labels");
		if (call !== undefined) {
			const claims = await commit(async (tx) => copy(await tx.doc(GithubCall, call.api.taskId)));
			pinned = claims.reopenClosure;
			if ((pinned == null && Object.keys(claims.steps).length > 0) || (reopened.claimed && !sameClosure(was, pinned))) throw doubt();
		}
		if (call !== undefined) {
			const keys = keysOf(site, call.api.callId);
			for (const pair of steps) {
				const [name, kind] = pair;
				try {
					// An earlier snapshot may have seen admission while the original sender still held the guard.
					await checkedReplayLocked(site, keys.step(name), (tx) => requireReopenDispatchIn(tx, site, call, [pair]), async () => {});
				} catch (error) {
					if (error instanceof GithubDispatchRefusal && kind !== "label.create") held[kind === "issue.reopen" ? "reopen" : "labels"] = "none";
					throw error;
				}
			}
		}
		const issue = await checkedIssue(site, id);
		if (was !== undefined) vetReopened(issue);
		before = await commit(async (tx) => {
			// Who holds it, filed it and wrote each note is this commit's own ledger's word, never the mirror's.
			const intents = (await ledgerIn(tx, site)).intents;
			const item = was === undefined ? issueItem(issue, intents) : closedAs(issue, intents, was);
			await checkedTransitionIn(tx, site, writing, item, "reopen", by, agentName);
			return item;
		});
		const decided = before;
		if (was === undefined && pinned !== undefined) await vetClosed(issue);
		pinned ??= issueClosure(issue);
		if (pinned === undefined) throw new GhOutputError("GitHub did not give the issue's closure and when it closed.");
		// Labels first, as the flat path; skipped only when the reopen was claimed without them, as the model says.
		if (!reopened.claimed || labelled.claimed) await checkedLabelsChanged(step, site, REOPEN_LABELS, id, REOPEN_WANT, told("labels"), vetClosed);
		const state = await checkedIssueState(step, site, id, "open", { was: pinned, after: told("reopen"), vet: async (issue) => {
			await vetClosed(issue);
			if (!reopenStatus(issue)) throw new Error(`#${id}'s status labels changed on GitHub before the reopen. Show it to see where it stands.`);
		} });
		if (state === "unchanged") throw doubt();
		// The claimed result can come from the journal or a pending look. Neither replaces this invocation's last read.
		if (observedReopen) vetReopened(await checkedIssue(site, id));
		const item = workTransition(decided, id, "reopen", by, {}, Date.now());
		const won = await commit(async (tx) => {
			if (call !== undefined) await requireReopenDispatchIn(tx, site, call, steps);
			return checkedAppliedIn(tx, site, writing, { before: decided, item }, { item }, access);
		}, call);
		await readCheckedSoon(site);
		return copy(won ?? item);
	} catch (error) {
		throw reopenedPartly(error, site.target.list, id, held);
	}
}

/**
 * A refusal after GitHub may hold part of a reopen, told so in fixed words, as `pausedPartly` tells a wait's: a list bound
 * otherwise stays that refusal, a write pi² could not tell stays unconfirmed, each with the words after its own, and
 * anything else gives the fixed words alone. One with nothing held, or one that says itself that pi² could not tell with
 * nothing taken, is passed on as it is.
 */
function reopenedPartly(error: unknown, list: string, id: number, held: Readonly<{ labels: Held; reopen: Held }>): unknown {
	// A different invocation might even name a different issue; don't claim its effects may have landed.
	if (error instanceof CheckedInvocationRefusal) return error;
	const took = held.labels === "took" || held.reopen === "took";
	if (!took && (error instanceof UnknownWrite || (held.labels === "none" && held.reopen === "none"))) return error;
	const words = held.reopen === "took" ? `GitHub reopened #${id}, but pi² could not record it.`
		: held.labels === "took" ? held.reopen === "may" ? `GitHub took the labels on #${id}, and may have reopened it already.` : `GitHub took the labels on #${id}, but pi² did not reopen it.`
		: held.reopen === "may" ? held.labels === "may" ? `GitHub may have taken the labels on #${id} and reopened it already.` : `GitHub may have reopened #${id} already.`
		: `GitHub may have taken the labels on #${id} already.`;
	const said = `${words} Check the issue before trying again.`;
	if (error instanceof GithubListRefusal) {
		const refusal = new GithubListRefusal(list);
		refusal.message = `${refusal.message} ${said}`;
		return refusal;
	}
	if (error instanceof UnknownWrite) return new UnknownWrite(`${error.message} ${said}`, { cause: error });
	return new Error(said);
}

/**
 * The read side of a checked list's backend (P4b1), no caller yet: `list` and `show` on the exact list the target names,
 * as it is bound now, never the project's top repository. The target is resolved again and must name the same owner;
 * every answer is made in a commit that proves that binding again, after the last read. `list` reads through the
 * checked listing (`readGithubList`), which alone publishes, with its own failure state and note (`githubListNote`).
 * `show` reads the exact issue (`checkedIssue`) and publishes nothing, so a late read never lands over a newer or absent
 * row. Only gh's own failure to answer leaves the last listing's rows standing, as 3.11 lets a read: never a list bound
 * otherwise, an unknown item or a pull request's number. A checked action reads its issue with `checkedIssue`, never
 * through `show`, so no stale row decides one. A note (`checkedNote`), an edit (`checkedEdit`), a classify
 * (`checkedClassify`), a wait and a block (`checkedPause`), a resume (`checkedResume`), a reopen (`checkedReopen`),
 * and a finish or close (`checkedClosingDone`) are made under `writing` alone. Other writes are refused with no
 * check or read, as all writes are without `writing`.
 */
function githubListBackend(writing?: GithubListWriting): WorkBackend {
	const siteOf = async (target: WorkListTarget) => {
		const site = await commit((tx) => resolveGithubListIn(tx, target.project?.id, target.list));
		if (site.target.owner !== target.owner) throw new GithubListRefusal(target.list);
		return site;
	};
	const answer = async <T>(site: GithubListSite, read: (current: GithubListSite) => T) => {
		await readMirror();
		return inListBinding(site, read);
	};
	const stale = async <T>(site: GithubListSite, error: unknown, kept: (current: GithubListSite) => T | undefined): Promise<T> => {
		if (!(error instanceof GhError)) throw error;
		const found = await answer(site, kept);
		if (found === undefined) throw error;
		return found;
	};
	return {
		list: async (target, { states: wanted }) => {
			const site = await siteOf(target);
			const rows = (current: GithubListSite) => checkedRows(current)?.filter((item) => wanted === undefined || wanted.includes(item.state));
			try {
				await readGithubList(site);
			} catch (error) {
				return stale(site, error, rows);
			}
			return answer(site, (current) => rows(current) ?? []);
		},
		show: async (target, id, finishing) => {
			if (finishing !== undefined) throw new Error(CHECKED_READ_ONLY);
			const site = await siteOf(target);
			let issue: GhIssue;
			try {
				issue = await checkedIssue(site, id);
			} catch (error) {
				return stale(site, error, (current) => checkedRows(current)?.find((item) => item.id === id));
			}
			return answer(site, (current) => issueItem(issue, ledgerOf(current).intents));
		},
		apply: async (target, action, id, by, args) => {
			if (typeof writing?.checkIn !== "function") throw new Error(CHECKED_READ_ONLY);
			if (action === "wait" || action === "block") return checkedPause(await siteOf(target), id, action, by, args, writing);
			if (action === "resume") return checkedResume(await siteOf(target), id, by, args, writing);
			if (action === "reopen" || action === "finish" || action === "close") {
				// Capture the actor and arguments before the first await, and use them for both the pin and the action.
				const who = whoOf(by), text = args.text;
				if (who === undefined) throw new CheckedInvocationRefusal();
				if (action === "reopen") return checkedReopen(await siteOf(target), id, who, { text }, writing);
				const asked = { action, as: action === "finish" ? "done" : args.as, text };
				return checkedClosingDone(await siteOf(target), id, who, asked, writing);
			}
			if (action !== "note" && action !== "edit" && action !== "classify") throw new Error(CHECKED_READ_ONLY);
			return (action === "note" ? checkedNote : action === "edit" ? checkedEdit : checkedClassify)(await siteOf(target), id, by, args, writing);
		},
	};
}

/** The checked note, for a later list consumer. No flat event or note reads checked status. */
export function githubListNote(site: GithubListSite): Promise<string> {
	return inListBinding(site, ({ target, scope, repository }, key) => {
		const name = repoName(repository);
		return listingWords(name, listingFor(target.project.id, name, scope === "team" ? target.owner : undefined), checkedStates.get(key));
	});
}

let listingFile = "";

function loadListings(): void {
	try {
		const stored = JSON.parse(readFileSync(listingFile, "utf8")) as typeof listings;
		listings = stored !== null && typeof stored === "object" ? stored : {};
	} catch {
		listings = {};
	}
}

function pruneListings(projects: Record<string, Project>, claims = new Map<string, GithubClaim[]>()): void {
	const attached = (id: string, name: string, owner?: string) => {
		const project = projects[id];
		const teams = claims.get(id) ?? [];
		return owner === undefined
			? project?.repository != null && project.deletedAt === undefined && name === repoName(project.repository)
			: teams.some((claim) => claim.owner === owner && name === repoName(claim.repository)
				&& teams.filter((other) => sameRepository(other.repository, claim.repository)).length === 1);
	};
	const kept: typeof listings = {};
	for (const [id, buckets] of Object.entries(listings)) {
		const rows = Object.entries(buckets).filter(([name, row]) => attached(id, name, row.projectionOwner));
		if (rows.length !== 0) kept[id] = Object.fromEntries(rows);
	}
	forgetListingClocks(attached);
	listings = kept;
}

function saveListings(): void | Promise<void> {
	const teamProjects = () => [...new Set([
		...Object.keys(listings).filter((id) => Object.values(listings[id]!).some((row) => row.projectionOwner !== undefined)),
		...[...listingClocks].filter(([, clocks]) => [...clocks.values()].some((clock) => clock.owner !== undefined)).map(([id]) => id),
	])];
	if (teamProjects().length === 0) {
		pruneListings(allProjects()); // The flat cache keeps only the exact current spelling, as before.
		writeListings();
		return;
	}
	return commit(async (tx) => {
		const projects = (await tx.doc(Projects)).projects;
		const claims = new Map<string, GithubClaim[]>();
		for (const id of teamProjects()) {
			const project = projects[id];
			if (project !== undefined && project.deletedAt === undefined) claims.set(id, await githubClaimsIn(tx, project).catch(() => []));
		}
		// Checked publishers share this mutation line. Prune the rows here now, not the ones seen before the read.
		pruneListings(allProjects(), claims);
	}).then(writeListings);
}

function writeListings(): void {
	try {
		const temporary = `${listingFile}.${process.pid}.tmp`;
		writeFileSync(temporary, JSON.stringify(listings));
		renameSync(temporary, listingFile);
	} catch (error) {
		engine?.log("could not keep the GitHub listing:", error instanceof Error ? error.message : error);
	}
}

function listingFailure(error: unknown): ListingStatus {
	const kind = error instanceof GhError ? error.kind : undefined;
	const state = kind === "rate_limited" || kind === "signed_out" ? kind : "unreachable";
	return { state, error: error instanceof Error ? error.message : String(error) };
}

function noteFailure(project: Project, error: unknown): void {
	if (!(error instanceof GhError) || error.kind === "refused") return;
	states.set(project.id, listingFailure(error));
	announce();
}

function checkedFolder(cwd: string): string {
	try {
		if (statSync(cwd).isDirectory()) return cwd;
	} catch { /* A missing or inaccessible path is not a missing gh executable. */ }
	const words = "pi² cannot find this list's folder.";
	throw new GhError("unreachable", words, words);
}

type ListingLedger = { intents: Record<string, Intent>; openedBy?: GithubEntry["openedBy"]; origin?: CheckedOrigin };
type ListingRows = Pick<Listing, "issues" | "pulls">;

function projectCached(rows: ListingRows, ledger: ListingLedger): ListingRows {
	return {
		issues: rows.issues.map((row) => {
			if (sameOrigin(row.origin, ledger.origin)) return row;
			const { origin: _origin, heldAtClose: _held, ...rest } = row;
			return { ...rest, filedBy: { kind: "person" }, takenBy: null, notes: row.notes.map((note) => ({ ...note, by: { kind: "person" } })),
				...(ledger.origin === undefined ? {} : { origin: ledger.origin }) };
		}),
		pulls: rows.pulls.map((row) => {
			if (row.origin === undefined && ledger.origin === undefined) return row;
			const { origin: _origin, ...rest } = row;
			const opened = ledger.openedBy?.[String(row.number)];
			return { ...rest, findings: sameOrigin(row.origin, ledger.origin) ? row.findings : [], openedBy: opened === undefined ? null : { conversationId: opened.conversationId },
				...(ledger.origin === undefined ? {} : { origin: ledger.origin }) };
		}),
	};
}
type ListingSource = { name: string; cwd: () => string; current: () => Listing | undefined; ledger: () => Promise<ListingLedger>; checked: boolean };
const checkedRow = <T>(row: T, origin?: CheckedOrigin) => origin === undefined ? row : { ...row, origin };
const issueKey = (item: ListedItem) => `i${item.id}`;
const pullKey = (pull: ListedPull) => `p${pull.number}`;

// A checked site's failure must not free its in-flight slot while another query in the batch is still running.
async function listAnswers<T extends readonly unknown[]>(queries: T, checked: boolean): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
	if (checked) await Promise.allSettled(queries);
	return Promise.all(queries);
}

const listJson = <T>(args: string[], cwd: string): Promise<T> => gh(args, cwd).then((out) => json<T>(out));
/** A time as GitHub's search takes it, to the second. */
const searchTime = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "+00:00");
const byNumber = { issues: (a: ListedItem, b: ListedItem) => b.id - a.id, pulls: (a: PullRequest, b: PullRequest) => b.number - a.number };
const closedState = (item: WorkItem) => item.state === "done" || item.state === "dropped";
/** The most a question for closed or changed items answers; a read that meets it reads everything instead. */
const LIST_LIMIT = 200;
/** The most the question for open issues answers. */
const OPEN_ISSUES_LIMIT = 1000;

// ---- What a checked read saw open, for a work-list wake-up (15.8, #1389)

// Only a checked read asks for labels where it did not already: on its open pull requests, whole and incremental, and on
// its incremental open issues; its whole open issues already have them. Labels are read here alone, never into a row.
const pullFieldsOf = (source: ListingSource) => source.checked ? `${PULL_FIELDS},labels` : PULL_FIELDS;
const openIssueFieldsOf = (source: ListingSource) => source.checked ? "number,labels" : "number";
/** gh asks for an item's first 100 labels and does not say whether there were more, so 100 may be a page cut short. */
const LABELS_SEEN = 100;
/** GitHub's own id of a label (`LA_…`, or an older `MDU6…`), opaque and never its name. */
const LABEL_ID = /^[A-Za-z0-9_=+/-]{1,200}$/;

/** An item open when a checked read asked: its kind, its number, and its labels' ids when every one was answered. */
export type OpenSeen = Readonly<{ kind: "issue" | "pull"; number: number; labels?: readonly string[] }>;
/** What one checked read saw open. `labels` is false when any item's labels could not all be told: it then has none. */
export type OpenObservation = Readonly<{ items: readonly OpenSeen[]; labels: boolean }>;

/**
 * What a checked read's own open answers say is open, for #1389's wake-ups, taken from the answers as gh gave them and
 * not from any row. Undefined when the numbers cannot be told whole: an answer that is not a list, a number that is not
 * an issue's, one number twice (issues and pull requests share them), or as many as the question's limit, which may be
 * cut short; then nothing in it counts. An item whose labels are missing, malformed or perhaps cut short has no `labels`,
 * never names in place of ids, and the observation says its labels are not whole.
 */
export function openObservation(issues: unknown, pulls: unknown): OpenObservation | undefined {
	if (!Array.isArray(issues) || !Array.isArray(pulls) || issues.length >= OPEN_ISSUES_LIMIT || pulls.length >= LIST_LIMIT) return undefined;
	const numbers = new Set<number>();
	const items: OpenSeen[] = [];
	let whole = true;
	for (const [kind, answers] of [["issue", issues], ["pull", pulls]] as const) {
		for (const answer of answers as unknown[]) {
			const number = (answer as { number?: unknown } | null)?.number;
			if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1 || numbers.has(number)) return undefined;
			numbers.add(number);
			const labels = labelIds((answer as { labels?: unknown }).labels);
			if (labels === undefined) whole = false;
			items.push(Object.freeze(labels === undefined ? { kind, number } : { kind, number, labels }));
		}
	}
	return Object.freeze({ items: Object.freeze(items), labels: whole });
}

/**
 * A checked issue's label names as gh gave them, or undefined when they may not be all of them: not a list, as many as
 * gh asks for (`LABELS_SEEN`, perhaps cut short), or a name that is empty, not text or given twice. A label not in an
 * answer like that may still be on the issue, so no delta is made from it and no absence proved by it (P4c3).
 */
function checkedLabelNames(labels: unknown): readonly string[] | undefined {
	if (!Array.isArray(labels) || labels.length >= LABELS_SEEN) return undefined;
	const names = (labels as unknown[]).map((label) => (label as { name?: unknown } | null)?.name);
	if (names.some((name) => typeof name !== "string" || name === "") || new Set(names).size !== names.length) return undefined;
	return names as string[];
}

function labelIds(labels: unknown): readonly string[] | undefined {
	if (!Array.isArray(labels) || labels.length >= LABELS_SEEN) return undefined;
	const ids = new Set<string>();
	for (const label of labels as unknown[]) {
		const id = (label as { id?: unknown } | null)?.id;
		if (typeof id !== "string" || !LABEL_ID.test(id) || ids.has(id)) return undefined;
		ids.add(id);
	}
	return Object.freeze([...ids].sort());
}

// Kept in memory only, never on disk or in a row: by the clock the read published on (a detach or a change of the
// repository retires the clock, and these with it) and by the read's exact binding.
type OpenCapture = { ordinal: number; open?: OpenObservation };
const openCaptures = new WeakMap<ListingClock, Map<string, OpenCapture>>();

/** Whether the read started at `ordinal` is still the listing's newest word: no later read or single row published since. */
function newestOn(clock: ListingClock, ordinal: number): boolean {
	return clock.batch === ordinal && [...clock.rows.values()].every((stamp) => stamp <= ordinal);
}

/** After a checked read's publication committed: what it saw open, or that it could not tell, while it is the newest. */
function keepOpen(clock: ListingClock, ordinal: number, current: () => boolean, key: string, open: OpenObservation | undefined): void {
	if (!current() || !newestOn(clock, ordinal)) return;
	let kept = openCaptures.get(clock);
	if (kept === undefined) openCaptures.set(clock, kept = new Map());
	kept.set(key, { ordinal, open });
}

/** `ok` only with a whole observation from the newest read of this exact binding; otherwise one of two fixed words. */
export type GithubOpenRead = Readonly<{ state: "ok"; open: OpenObservation }> | Readonly<{ state: "partial" | "failed" }>;
const OPEN_PARTIAL: GithubOpenRead = Object.freeze({ state: "partial" });
const OPEN_FAILED: GithubOpenRead = Object.freeze({ state: "failed" });

/**
 * What is open on a checked list, for a work-list wake-up (15.8, #1389), no caller yet. It reads as `work list` does,
 * at most once a minute and joined to a read under way, but looks for no write in doubt, even after a cold read of a
 * project's own list: an explicit read joined to its read looks for them instead (`readCheckedList`). It never reads
 * again to fill a gap: within the minute it answers from the last checked read of this exact binding only if that read
 * is still the newest on its listing. A
 * flat read or a single row since, a read that could not tell every number, or none at all is `partial`; a failed
 * read is `failed` until a later one succeeds. A binding lost or changed is refused, as `readGithubList` refuses it.
 */
export function readGithubOpen(site: GithubListSite): Promise<GithubOpenRead> {
	return afterOpenRead(site, (_tx, _current, open) => open);
}

/**
 * The one coalesced read, then one commit that checks the exact binding again and judges, from the binding as it is
 * there (never the caller's copy of the project), whether the read's observation is still the newest: `judge` runs
 * in that same commit, so what it reads of the journal is as current as the observation it is given.
 */
async function afterOpenRead<T>(site: GithubListSite, judge: (tx: Tx, current: GithubListSite, open: GithubOpenRead) => T | Promise<T>): Promise<T> {
	let failed = false;
	try {
		// An observation: no recovery of writes in doubt from here, whether this read starts or joins (`readCheckedList`).
		await readCheckedList(site, false, false);
	} catch (error) {
		if (error instanceof GithubListRefusal) throw error;
		failed = true;
	}
	return inListBinding(site, (current, key, tx) => {
		const { target, scope, repository } = current;
		if (failed || checkedStates.has(key)) return judge(tx, current, OPEN_FAILED);
		const clock = listingClocks.get(target.project.id)?.get(clockKey(repoName(repository), scope === "team" ? target.owner : undefined));
		const kept = clock === undefined ? undefined : openCaptures.get(clock)?.get(key);
		return judge(tx, current, kept?.open !== undefined && newestOn(clock!, kept.ordinal) ? Object.freeze({ state: "ok" as const, open: kept.open }) : OPEN_PARTIAL);
	});
}

// ---- A checked list's open items as a work-list wake-up's snapshot (15.8, #1389), for its GitHub adapter
//
// Inert: nothing here registers a kind, judges a lead's reach or decides who may bind a list; the adapter that calls
// these owns all of that, and checks its own standing in its own commits. What is given is the shape of #1389's
// `WorkSnapshot` and nothing more. Gates left to their owners, and not claimed here:
// - Identity is this engine's checked binding (project, owner, list id, the repository's name as GitHub spells it,
//   folders), not GitHub's stable repository id: a repository renamed or moved under the same name is not told apart
//   until piece 16 stores that id and this binding takes it.
// - An opener is only pi²'s own direct create evidence (`recordedGithubAuthor`). GitHub's author association, and so
//   "collaborator" and "outside", is not read here: that is piece 7's, and until it supplies it an item has no opener.
// - A label's actor is never told (no reliable structured provenance is read), so it is left out, which reads as unknown.

type GithubWorkAttribution = Readonly<{ recorded: "person" | "agent" }>;
/** One open item: its kind and number, pi²'s own record of who opened it if any, and its labels' ids when asked for. */
export type GithubWorkRow = Readonly<{ kind: "issue" | "pull"; number: number; opener?: GithubWorkAttribution; labels?: readonly Readonly<{ id: string }>[] }>;
export type GithubWorkSnapshot = Readonly<{ state: "complete"; rows: readonly GithubWorkRow[] }> | Readonly<{ state: "partial" | "failed" }>;
const WORK_PARTIAL: GithubWorkSnapshot = Object.freeze({ state: "partial" });
const WORK_FAILED: GithubWorkSnapshot = Object.freeze({ state: "failed" });
const RECORDED: Readonly<Record<"person" | "agent", GithubWorkAttribution>> = Object.freeze({ person: Object.freeze({ recorded: "person" }), agent: Object.freeze({ recorded: "agent" }) });

/**
 * An opaque digest of the checked site's exact binding, checked again in the caller's own transaction `tx` (no commit
 * of its own): the same while the project, owner, list, repository and folders it was resolved with are, and refused
 * with `GithubListRefusal`, as `resolveGithubListIn` refuses, once any has changed or for an object it did not make.
 */
export async function githubWorkSiteDigestIn(tx: Tx, site: GithubListSite): Promise<string> {
	await checkListBindingIn(tx, site);
	return createHash("sha256").update(JSON.stringify(["pi2.github.workSite", 1, bindingOf(site).key])).digest("hex");
}

/**
 * What is open on a checked list, as a work-list wake-up's snapshot: from `readGithubOpen`'s one coalesced read (at most
 * once a minute, never again to fill a gap, and with no recovery of writes in doubt from a timer), judged in one commit
 * with the binding checked again there and pi²'s own committed record of who opened each item, indexed once. `failed` for a read that failed or a binding lost, changed
 * or never checked; `partial` for an observation not whole or no longer the newest, or, with `labels`, any item whose
 * labels could not all be told. Without `labels` no row has any. Never a title, a name, a login, an error or a path.
 */
export async function readGithubWorkSnapshot(site: GithubListSite, { labels }: Readonly<{ labels: boolean }>): Promise<GithubWorkSnapshot> {
	try {
		return await afterOpenRead(site, async (tx, current, read): Promise<GithubWorkSnapshot> => {
			if (read.state !== "ok") return read.state === "partial" ? WORK_PARTIAL : WORK_FAILED;
			if (labels === true && !read.open.labels) return WORK_PARTIAL;
			// The origin from the binding checked in this commit, never from the caller's site or its project.
			const { projectId, list } = bindingOf(current);
			const evidence: EvidenceSite = { projectId, list, owner: current.target.owner, repository: current.repository };
			// The committed journal, read only where the mirror has a ledger to read, so that a read never makes pi2.github.
			const authorOf = evidenceEntries(mirror, evidence).length === 0 ? () => "unknown" as const : recordedAuthorsOf(await githubIn(tx), evidence);
			const rows = read.open.items.map(({ kind, number, labels: ids }) => {
				const author = authorOf(kind, number);
				return Object.freeze({
					kind, number,
					...(author === "unknown" ? {} : { opener: RECORDED[author] }),
					...(labels === true ? { labels: Object.freeze(ids!.map((id) => Object.freeze({ id }))) } : {}),
				});
			});
			return Object.freeze({ state: "complete" as const, rows: Object.freeze(rows) });
		});
	} catch {
		return WORK_FAILED;
	}
}

/**
 * Everything the listing holds, read again (#599): four questions, asked together, so a read takes as long as the
 * slowest of them rather than all four one after another. The closed ones come brief (`ISSUE_BRIEF`, `PULL_BRIEF`).
 */
async function readWhole(source: ListingSource, began: number): Promise<ListingRows & { open?: OpenObservation }> {
	const { name } = source;
	const cwd = source.cwd();
	const since = new Date(began - CLOSED_FOR_MS).toISOString().slice(0, 10);
	const [openIssues, closedIssues, openPulls, closedPulls] = await listAnswers([
		listJson<GhIssue[]>(["issue", "list", "--repo", name, "--state", "open", "--limit", String(OPEN_ISSUES_LIMIT), "--json", ISSUE_FIELDS], cwd),
		listJson<GhIssue[]>(["issue", "list", "--repo", name, "--state", "closed", "--search", `closed:>=${since}`, "--limit", String(LIST_LIMIT), "--json", ISSUE_BRIEF], cwd),
		listJson<GhPull[]>(["pr", "list", "--repo", name, "--state", "open", "--limit", String(LIST_LIMIT), "--json", pullFieldsOf(source)], cwd),
		listJson<GhPull[]>(["pr", "list", "--repo", name, "--state", "closed", "--search", `closed:>=${since}`, "--limit", String(LIST_LIMIT), "--json", PULL_BRIEF], cwd),
	] as const, source.checked);
	// Private to the read's answer, for a later publication; never a row's.
	const observed = source.checked ? { open: openObservation(openIssues, openPulls) } : {};
	const { intents, openedBy, origin } = await source.ledger();
	return {
		...observed,
		issues: [...openIssues.map((issue) => checkedRow(issueItem(issue, intents), origin)), ...closedIssues.map((issue): ListedItem => checkedRow({ ...issueItem(issue, intents), partial: true }, origin))].sort(byNumber.issues),
		pulls: [...openPulls.map((pull) => checkedRow(pullOf(pull, intents, openedBy), origin)), ...closedPulls.map((pull): ListedPull => checkedRow({ ...pullOf(pull, intents, openedBy), partial: true }, origin))].sort(byNumber.pulls),
	};
}

/**
 * Only what changed since the last read (#599), into the listing as it is when the answers come: which issues are
 * open now (their numbers only), the issues and closed pull requests changed since, whole, and the open pull requests,
 * since their checks and whether they can be merged change without GitHub counting it as a change. Asked together.
 * Undefined when only a whole read can tell: more changed than one answer holds, GitHub would not take the question,
 * or an issue opened or closed that the question for changes has not seen yet.
 */
async function readChanges(source: ListingSource, since: number, began: number, clock: ListingClock): Promise<(ListingRows & { fetched: Set<string>; expired: Set<string>; snapshot: number; open?: OpenObservation }) | undefined> {
	const { name } = source;
	const cwd = source.cwd();
	const changed = `updated:>=${searchTime(since - SEARCH_LAG_MS)}`;
	let answers: [{ number: number }[], GhIssue[], GhPull[], GhPull[]];
	try {
		answers = await listAnswers([
			listJson<{ number: number }[]>(["issue", "list", "--repo", name, "--state", "open", "--limit", String(OPEN_ISSUES_LIMIT), "--json", openIssueFieldsOf(source)], cwd),
			listJson<GhIssue[]>(["issue", "list", "--repo", name, "--state", "all", "--search", changed, "--limit", String(LIST_LIMIT), "--json", ISSUE_FIELDS], cwd),
			listJson<GhPull[]>(["pr", "list", "--repo", name, "--state", "open", "--limit", String(LIST_LIMIT), "--json", pullFieldsOf(source)], cwd),
			// Whole, as the changed issues are: few change between two reads, and one merged a moment ago may be open on the page.
			listJson<GhPull[]>(["pr", "list", "--repo", name, "--state", "closed", "--search", changed, "--limit", String(LIST_LIMIT), "--json", PULL_FIELDS], cwd),
		] as const, source.checked);
	} catch (error) {
		if (error instanceof GhError && error.kind === "refused") return undefined;
		throw error;
	}
	const [openNow, changedIssues, openPulls, closedPulls] = answers;
	if (changedIssues.length >= LIST_LIMIT || closedPulls.length >= LIST_LIMIT) return undefined;
	// From the raw open answers alone, never from the cached rows they are merged into below.
	const observed = source.checked ? { open: openObservation(openNow, openPulls) } : {};
	const ledger = await source.ledger();
	const current = source.current();
	if (current === undefined) return undefined;
	const snapshot = clock.published;
	const { intents, openedBy, origin } = ledger;
	const cutoff = began - CLOSED_FOR_MS;
	const fetched = new Set(changedIssues.map((issue) => `i${issue.number}`));
	const expired = new Set<string>();

	const issues = new Map(current.issues.map((item) => [item.id, item]));
	for (const issue of changedIssues) issues.set(issue.number, checkedRow(issueItem(issue, intents), origin));
	const open = new Set(openNow.map((one) => one.number));
	const seen = new Set(changedIssues.map((one) => one.number));
	for (const number of open) if (!issues.has(number)) return undefined;
	for (const [id, item] of issues) {
		if (!closedState(item) && !open.has(id) && !seen.has(id)) return undefined;
		if (closedState(item) && (item.closedAt ?? 0) < cutoff) { issues.delete(id); expired.add(`i${id}`); }
	}

	const pulls = new Map(current.pulls.map((pull) => [pull.number, pull]));
	const openPull = new Set(openPulls.map((pull) => pull.number));
	const closedPull = new Set(closedPulls.map((pull) => pull.number));
	for (const pull of current.pulls) if (pull.state === "open" && !openPull.has(pull.number) && !closedPull.has(pull.number)) return undefined;
	for (const pull of [...openPulls, ...closedPulls]) {
		fetched.add(`p${pull.number}`);
		pulls.set(pull.number, checkedRow(pullOf(pull, intents, openedBy), origin));
	}
	return { issues: [...issues.values()].sort(byNumber.issues), pulls: [...pulls.values()].sort(byNumber.pulls), fetched, expired, snapshot, ...observed };
}

/**
 * Read the project's repository's open issues and pull requests, and those closed in the last seven days, unless it
 * was read in the last minute (`force`: after a write of pi²'s). A read asks only for what changed since the last one,
 * and everything once in `FULL_EVERY_MS`, its questions together (#599). The listing stays as it was while it runs, and
 * the `github` event says it runs (`reading`). A failure leaves the last listing as it was, with what went wrong. Two
 * reads at once are one.
 */
export function readListing(project: Project, force = false): Promise<void> {
	return readRepositoryListing(project, force);
}

type CheckedRead = { site: GithubListSite; key: string; recover: boolean; apply: <T>(update: (current: GithubListSite) => T) => Promise<T>; repeat: () => Promise<void> };

// Only a timer-started project-list read leaves recovery for a joiner to claim. An explicit starter keeps its own.
const joinedRecoveries = new WeakMap<Promise<void>, { claimed: boolean }>();

function readRepositoryListing(project: Project, force: boolean, checked?: CheckedRead): Promise<void> {
	const repository = checked?.site.repository ?? project.repository;
	if (repository === null) return Promise.resolve();
	const name = repoName(repository);
	const owner = checked?.site.scope === "team" ? checked.site.target.owner : undefined;
	const key = checked?.key ?? project.id;
	const reads = checked === undefined ? reading : checkedReading;
	const status = checked === undefined ? states : checkedStates;
	const failed = (error: unknown) => status.set(key, listingFailure(error));
	if (checked !== undefined) {
		try { checkedFolder(checked.site.cwd); }
		catch (error) { return checked.apply(() => { failed(error); }).then(() => { throw error; }); }
	}
	const already = reads.get(key);
	if (already !== undefined) {
		const repeat = checked?.repeat ?? (() => readListing(project, true));
		if (force) return already.then(repeat, repeat);
		if (checked === undefined) return already;
		const recovery = joinedRecoveries.get(already);
		return already.then(async () => {
			const site = await checked.apply((current) => current);
			// Sharing publication does not share authority. Claim once, only after this caller's check succeeded.
			if (checked.recover && recovery !== undefined && !recovery.claimed) {
				recovery.claimed = true;
				writeAttempt.exit(() => void reconcileAll(site));
			}
		}, async (error: unknown) => {
			await checked.apply(() => {});
			throw error;
		});
	}
	const source: ListingSource = {
		name,
		cwd: () => checked === undefined ? folderOf(project) : checkedFolder(checked.site.cwd),
		current: () => listingFor(project.id, name, owner),
		checked: checked !== undefined,
		ledger: async () => {
			await readMirror();
			return ledgerOf(checked?.site ?? project);
		},
	};
	const listing = source.current();
	const projectRows = (rows: ListingRows) => checked === undefined && ![...rows.issues, ...rows.pulls].some((row) => row.origin !== undefined)
		? rows : projectCached(rows, ledgerOf(checked?.site ?? project));
	if (!force && listing?.readAt != null && Date.now() - listing.readAt < READ_EVERY_MS) {
		if (checked === undefined) return Promise.resolve();
		return readMirror().then(() => checked.apply(() => {
			const warm = source.current();
			if (warm !== undefined) {
				Object.assign(warm, projectRows(warm));
				listingClock(project.id, name, owner).clock.published++;
			}
		}));
	}
	const run = (async () => {
		if (checked === undefined && listing === undefined) states.set(key, { state: "loading", error: null });
		// When the read began is when it was read: what changes while it runs is asked for by the next one.
		const began = Date.now();
		const { clock, ordinal, current } = startListingRow(project.id, name, owner);
		try {
			const partly = listing?.readAt != null && listing.fullAt !== undefined && began - listing.fullAt < FULL_EVERY_MS;
			const changes = partly ? await readChanges(source, listing!.readAt!, began, clock) : undefined;
			if (partly && changes === undefined && checked !== undefined) await checked.apply(() => {});
			const snapshot = changes?.snapshot ?? clock.published;
			const read = changes ?? (await readWhole(source, began));
			const fullAt = changes === undefined ? began : listing!.fullAt!;
			const publish = () => {
				status.delete(key);
				if (!current() || ordinal <= clock.full) return false;
				const full = changes === undefined;
				const rebased = snapshot !== clock.published;
				const newer = (key: string) => (clock.rows.get(key) ?? 0) > ordinal;
				const fetched = (key: string) => changes === undefined || changes.fetched.has(key);
				const applied = new Set<string>();
				const previous = source.current();
				const merge = <T>(rows: T[], old: T[] | undefined, keyOf: (row: T) => string, order: (a: T, b: T) => number) => {
					if (rebased) {
						// A full observation also decides absences. Only newer rows can survive its omissions.
						const current = new Map((old ?? []).filter((row) => !full || newer(keyOf(row))).map((row) => [keyOf(row), row]));
						for (const row of rows) {
							const key = keyOf(row);
							if (fetched(key) && !newer(key)) { current.set(key, row); applied.add(key); }
						}
						return [...current.values()].sort(order);
					}
					// readChanges already has main's Map precedence. Keep any newer per-row decisions.
					const kept = new Map((old ?? []).filter((row) => newer(keyOf(row))).map((row) => [keyOf(row), row]));
					return [...rows.filter((row) => !newer(keyOf(row))), ...kept.values()].sort(order);
				};
				const issuesRead = merge(read.issues, previous?.issues, issueKey, byNumber.issues);
				const pullsRead = merge(read.pulls, previous?.pulls, pullKey, byNumber.pulls);
				if (!full && ordinal < clock.batch && (rebased ? applied.size === 0 : changes.expired.size === 0 && [...changes.fetched].every(newer))) return false;
				const { issues, pulls } = projectRows({ issues: issuesRead, pulls: pullsRead });
				if (full) {
					clock.full = ordinal;
					for (const [key, stamp] of clock.rows) if (stamp <= ordinal) clock.rows.delete(key);
				} else for (const key of rebased ? applied : [...changes.fetched, ...changes.expired]) if (!newer(key)) clock.rows.set(key, ordinal);
				const newest = ordinal > clock.batch;
				clock.batch = Math.max(clock.batch, ordinal);
				const row = { readAt: newest ? began : previous?.readAt ?? began, fullAt: changes === undefined ? fullAt : previous?.fullAt ?? fullAt,
					issues, pulls, ...(owner === undefined ? {} : { projectionOwner: owner }) };
				listings[project.id] = { ...(listings[project.id] ?? {}), [name]: row };
				clock.published++;
				return true;
			};
			const liveRepository = allProjects()[project.id]?.repository;
			if (checked === undefined && !sameRepository(liveRepository, repository)) return;
			// Main accepts a case-only rename at this point, then prunes by the exact spelling on save.
			const pruneOldSpelling = checked === undefined && repoName(liveRepository!) !== name;
			const verified = checked === undefined ? undefined : await checked.apply((site) => ({ site, published: publish() }));
			const published = verified?.published ?? publish();
			// Committed by now; anything published since has made this read no longer the newest, and it then keeps nothing.
			if (published && checked !== undefined) keepOpen(clock, ordinal, current, key, read.open);
			if (published || pruneOldSpelling) {
				const saving = saveListings();
				if (saving !== undefined) await saving;
			}
			// Recovery is separate from the listing request. A timer or team list never starts it here.
			if (verified === undefined) writeAttempt.exit(() => void reconcileAll(project));
			else if (checked?.recover && owner === undefined) writeAttempt.exit(() => void reconcileAll(verified.site));
		} catch (error) {
			if (checked !== undefined) {
				// A failed or stale read leaves no earlier read's observation standing for this binding.
				openCaptures.get(clock)?.delete(key);
				if (!(error instanceof GithubListRefusal)) await checked.apply(() => { failed(error); });
			} else {
				engine?.log("could not read GitHub for project", project.id, error instanceof Error ? error.message : error);
				if (error instanceof GhError && error.kind !== "refused") noteFailure(project, error);
				else { failed(error); announce(); }
			}
			throw error;
		}
	})().finally(() => {
		reads.delete(key);
		announce();
	});
	if (checked !== undefined && !checked.recover && owner === undefined) joinedRecoveries.set(run, { claimed: false });
	reads.set(key, run);
	if (checked === undefined) announce();
	return run;
}

/** What went wrong with GitHub shows in the listing's state, whichever call met it. */
async function noting<T>(project: Project, running: Promise<T>): Promise<T> {
	try {
		return await running;
	} catch (error) {
		noteFailure(project, error);
		throw error;
	}
}

/** Read again soon after a write, without making the caller wait or fail for it. */
function readSoon(project: Project): void {
	void readListing(project, true).catch(() => {});
}

/** When the listing was read and, when it is not newer, why: for an agent's `work` `list` and `show`. */
function listingNote(project: Project): string {
	return listingWords(repoName(repositoryOf(project)), listingOf(project), states.get(project.id));
}

function listingWords(name: string, listing: Listing | undefined, status: ListingStatus | undefined): string {
	const when = listing?.readAt == null ? "never read" : `read ${new Date(listing.readAt).toISOString()}`;
	if (status === undefined || status.state === "ok" || status.state === "loading") return `(GitHub's listing of ${name}, ${when}.)`;
	return `(GitHub's listing of ${name}, ${when}. It is not newer: ${status.error ?? status.state})`;
}

// ---- Writes and their intents

type WriteKind = "issue.create" | "issue.comment" | "issue.labels" | "issue.edit" | "issue.close" | "issue.reopen" | "pr.create" | "pr.comment" | "pr.edit" | "pr.merge" | "label.create";
const CREATING = new Set<WriteKind>(["issue.create", "issue.comment", "pr.create", "pr.comment"]);
type WriteCheck = (tx: Tx, entry: GithubEntry) => Promise<void>;

/** A write pi² could not tell GitHub took. */
export class UnknownWrite extends Error {}
const unknownWords = (summary: string) => `pi² could not tell whether GitHub took this (${summary}). Look at the repository before trying again.`;

/**
 * A change the Mac's own app asked for (#1492): once any write command of it has started, a later failure cannot say
 * whether GitHub took the change, so it says that instead of gh's line alone, as a phone is told (#1445). gh's own line
 * follows in brackets, as the Mac shows it today. A failure before any write, or one GitHub itself refused, keeps that
 * line alone: a refused command is GitHub's own answer that it did nothing (`run` marks such a write failed, not
 * unknown, for the same reason), and `UnknownWrite` already names the write it could not settle.
 */
export async function forTheMac<T>(run: () => Promise<T>): Promise<T> {
	// A device's request is marked already, and `remote.ts` decides what a phone is told from that same mark: its
	// failure must keep its own message for the log and for its `kind`, so this leaves it alone.
	if (writeAttempt.getStore() !== undefined) return run();
	const attempt: WriteAttempt = { started: false };
	try {
		return await trackGithubWrites(attempt, run);
	} catch (error) {
		// Only gh's own failure is reworded: a limit's reading or a refused switch did not come from GitHub.
		if (!attempt.started || !(error instanceof GhError || error instanceof GhOutputError)) throw error;
		if (error instanceof GhError && error.kind === "refused") throw error;
		throw new Error(`${GITHUB_TROUBLE.unknownWrite} (${error.message})`, { cause: error });
	}
}

const numberIn = (url: string) => Number(/\/(\d+)(?:#.*)?\s*$/.exec(url.trim())?.[1] ?? Number.NaN);

function journalCommand(site: JournalSite) {
	return isChecked(site)
		? { repo: ["--repo", repoName(site.repository)], cwd: checkedFolder(site.cwd) }
		: { repo: ["--repo", repoName(repositoryOf(site))], cwd: folderOf(site) };
}

/** Make the write `kind`; what it answers is kept as the intent's result. */
async function perform(site: JournalSite, kind: WriteKind, args: Record<string, unknown>): Promise<unknown> {
	const { repo, cwd } = journalCommand(site);
	const n = String(args.number);
	const list = (key: string) => ((args[key] as string[] | undefined) ?? []).join(",");
	const change = (command: string[]) => gh(command, cwd, true);
	switch (kind) {
		case "issue.create": {
			const labels = ((args.labels as string[] | undefined) ?? []).flatMap((label) => ["--label", label]);
			const url = (await change(["issue", "create", ...repo, "--title", String(args.title), "--body", String(args.body), ...labels])).trim().split("\n").at(-1)!;
			return { number: numberIn(url), url };
		}
		case "issue.comment":
		case "pr.comment": {
			const url = (await change([kind === "pr.comment" ? "pr" : "issue", "comment", n, ...repo, "--body", String(args.body)])).trim().split("\n").at(-1)!;
			return { url };
		}
		case "issue.labels": {
			const add = list("add");
			const remove = list("remove");
			await change(["issue", "edit", n, ...repo, ...(add === "" ? [] : ["--add-label", add]), ...(remove === "" ? [] : ["--remove-label", remove])]);
			return {};
		}
		case "issue.edit":
			await change(["issue", "edit", n, ...repo, "--title", String(args.title), "--body", String(args.body)]);
			return {};
		case "issue.close":
			await change(["issue", "close", n, ...repo, "--reason", String(args.reason)]);
			return {};
		case "issue.reopen":
			await change(["issue", "reopen", n, ...repo]);
			return {};
		case "pr.create": {
			const url = (await change(["pr", "create", ...repo, "--head", String(args.head), "--base", String(args.base), "--title", String(args.title), "--body", String(args.body)])).trim().split("\n").at(-1)!;
			return { number: numberIn(url), url };
		}
		case "pr.edit":
			await change(["pr", "edit", n, ...repo, "--title", String(args.title), "--body", String(args.body)]);
			return {};
		case "pr.merge":
			await change(["pr", "merge", n, ...repo, "--merge"]);
			return {};
		case "label.create": {
			// A checked list's own make of one of pi²'s labels, exactly as its table gives it, and never with --force.
			const label = isChecked(site) ? pi2Label(args.name) : undefined;
			if (label === undefined || args.color !== label.color || args.description !== label.description) throw new TypeError("pi² makes only its own labels.");
			await change(["label", "create", label.name, ...repo, "--color", label.color, "--description", label.description]);
			return {};
		}
	}
}

/** The checked replay's binding check, or the sender's last guard: only the latter can commit dispatch eligibility. */
async function checkedIntentIn(tx: Tx, site: GithubListSite, id: string, sender?: { check: WriteCheck; fenced: boolean }): Promise<void> {
	const entry = entryOf(await githubIn(tx), site);
	const intent = intentOf(entry, site, id);
	if (entry === undefined || intent === undefined) throw new GithubListRefusal(site.target.list);
	if (sender === undefined) {
		if (lacksDispatch(intent)) throw new GithubListRefusal(site.target.list);
	} else {
		if (intent.state !== "pending" || intent.observationOnly || intent.dispatchEligible !== (sender.fenced ? false : undefined)) throw new GithubListRefusal(site.target.list);
		await sender.check(tx, entry);
	}
	checkedFolder((await checkListBindingIn(tx, site)).cwd);
	if (sender?.fenced) {
		if (intent.dispatchEligible !== false || intent.dispatchRefused === true) throw new GithubListRefusal(site.target.list);
		intent.dispatchEligible = true;
	}
}

/** Look on GitHub for what intent `intent` would have made: what it found, or undefined. Throws when GitHub cannot be asked. */
async function look(site: JournalSite, intent: Intent, still?: (tx: Tx) => Promise<void>): Promise<{ result: unknown } | undefined> {
	if (isChecked(site)) {
		if (lacksDispatch(intent)) return undefined;
		// The detached check also compares the whole intent in its current ledger, including eligibility.
		await commit((tx) => still?.(tx) ?? checkedIntentIn(tx, site, intent.id));
	}
	const { repo, cwd } = journalCommand(site);
	const args = intent.args;
	switch (intent.action) {
		case "issue.create":
		case "pr.create": {
			// The same one read each has always made, GitHub's newest first, with each one's title too.
			const pull = intent.action === "pr.create";
			const scope = pull ? ["pr", "list", ...repo, "--state", "all", "--head", String(args.head).replace(/^[^:]*:/, "")] : ["issue", "list", ...repo, "--state", "all"];
			const listed = json<unknown>(await gh([...scope, "--limit", String(CREATE_LOOK_LIMIT), "--json", "number,title,body,url"], cwd));
			const made = madeBy(intent, listed, pull ? "pull" : "issue", isChecked(site) ? site.repository : repositoryOf(site));
			return made === undefined ? undefined : { result: made };
		}
		case "issue.comment":
		case "pr.comment": {
			const kind = intent.action === "pr.comment" ? "pull" : "issue";
			const { comments } = json<{ comments?: GhComment[] }>(await gh([kind === "pull" ? "pr" : "issue", "view", String(args.number), ...repo, "--json", "comments"], cwd));
			// P1's proof, not the first marker (#1624): the comment at the address its write recorded, else the one comment
			// on this item whose text is exactly its own. A quote, a changed text or two such comments prove nothing, so the
			// write stays unresolved rather than being confirmed by another's comment; nothing is written again either way.
			// Weighed against the whole ledger, as every read weighs it, so that the one comment it recovers is the one every
			// read then calls pi²'s, whatever other markers that comment quotes ahead of its own.
			const list = comments ?? [];
			const proved = provedBy(list, { ...intentsOf(site), [intent.id]: intent }, kind, args.number as number);
			const found = list.filter((_, i) => proved[i]?.id === intent.id);
			const url = found.length === 1 ? found[0]!.url : undefined;
			return typeof url === "string" && url !== "" ? { result: { url } } : undefined;
		}
		case "pr.edit": {
			const now = json<{ title: string; body?: string }>(await gh(["pr", "view", String(args.number), ...repo, "--json", "title,body"], cwd));
			if (isChecked(site) && (typeof now.title !== "string" || (now.body !== null && typeof now.body !== "string"))) throw new GhOutputError("GitHub did not give the pull request's title and body.");
			return now.title === args.title && (now.body ?? "") === args.body ? { result: {} } : undefined;
		}
		case "label.create": {
			// Only the exact name confirms: a clash, an answer cut short without it, or none at all never does.
			const label = pi2Label(args.name);
			if (label === undefined) return undefined;
			const [told] = labelStandings(await gh(["label", "list", ...repo, "--limit", String(LABELS_ASKED), "--json", "name"], cwd), [label.name]);
			return told?.standing === "present" ? { result: {} } : undefined;
		}
		case "pr.merge": {
			const { state } = json<{ state: string }>(await gh(["pr", "view", String(args.number), ...repo, "--json", "state"], cwd));
			if (isChecked(site) && !["OPEN", "CLOSED", "MERGED"].includes(state?.toUpperCase())) throw new GhOutputError("GitHub did not give the pull request's state.");
			return state.toUpperCase() === "MERGED" ? { result: {} } : undefined;
		}
		default: {
			const issue = json<GhIssue>(await gh(["issue", "view", String(args.number), ...repo, "--json", "title,body,state,stateReason,labels"], cwd));
			const closed = issue.state.toUpperCase() === "CLOSED";
			if (isChecked(site) && (!closed && issue.state.toUpperCase() !== "OPEN"
				|| intent.action === "issue.labels" && checkedLabelNames(issue.labels) === undefined
				|| intent.action === "issue.edit" && (typeof issue.title !== "string" || (issue.body !== null && typeof issue.body !== "string"))
				|| intent.action === "issue.close" && closed && typeof issue.stateReason !== "string")) throw new GhOutputError("GitHub did not give the issue's current state.");
			const labels = (issue.labels ?? []).map((label) => label.name);
			const holds =
				intent.action === "issue.labels"
					? ((args.add as string[] | undefined) ?? []).every((label) => labels.includes(label)) && !((args.remove as string[] | undefined) ?? []).some((label) => labels.includes(label))
					: intent.action === "issue.edit"
						? issue.title === args.title && (issue.body ?? "") === args.body
						: intent.action === "issue.close"
							? closed && (issue.stateReason ?? "").toUpperCase() === (args.reason === "not planned" ? "NOT_PLANNED" : "COMPLETED")
							: !closed;
			return holds ? { result: {} } : undefined;
		}
	}
}

/**
 * How many items a create's look reads, GitHub's newest first: the one read it has always made, and its cap. A reply of
 * this many or more may have left the original out, so it proves nothing (#1624).
 */
const CREATE_LOOK_LIMIT = 30;

/** An issue's or a pull request's address on github.com, as GitHub gives it: its owner, name, kind and number, or null. */
function itemAddress(url: string): { owner: string; name: string; kind: "issue" | "pull"; number: number } | null {
	const link = URL.parse(url);
	const path = link?.origin === "https://github.com" && link.search === "" && link.hash === "" ? /^\/([^/]+)\/([^/]+)\/(issues|pull)\/([1-9]\d*)$/.exec(link.pathname) : null;
	return path === null ? null : { owner: path[1]!, name: path[2]!, kind: path[3] === "issues" ? "issue" : "pull", number: Number(path[4]) };
}

/**
 * What create `intent` made, among `listed`, the newest issues of the repository or pull requests of its head (#1624): the
 * one item whose title and text are exactly the ones it sent, marker and all, at a valid address of that kind and number,
 * and the first item to carry its marker, since the marker is new to GitHub with the create and anything quoting or
 * copying it comes later. Two exact items cannot be told apart, as two exact comments cannot (P1), and an earlier item
 * carrying the marker with other words may be the original changed since, its exact twin a copy: either way nothing is
 * found, so the create stays unresolved and is not made again. Only a whole reply is weighed: every item of it a
 * well-formed item of `repository` and `kind`, its number its address's and no other's, so that a malformed or foreign
 * row can neither hide a carrier nor stand for one. And only a partial one: the look reads at most `CREATE_LOOK_LIMIT`
 * items, and an item it did not read is not absent, so a full reply, whatever its items' times, leaves the create
 * unresolved too (a busy repository's interrupted create may then need settling by hand). A repository renamed since
 * pi² recorded its name answers with the new one, and is unresolved the same way.
 */
function madeBy(intent: Intent, listed: unknown, kind: "issue" | "pull", repository: Repository): { number: number; url: string } | undefined {
	const { title, body } = intent.args;
	const mark = marker(intent.id);
	if (!Array.isArray(listed) || listed.length >= CREATE_LOOK_LIMIT || typeof title !== "string" || typeof body !== "string" || !body.includes(mark)) return undefined;
	type Item = { number: number; title: string; body: string; url: string };
	const numbers = new Set<number>();
	for (const item of listed as unknown[]) {
		const row = (typeof item === "object" && item !== null ? item : {}) as Partial<Record<keyof Item, unknown>>;
		const { number, url } = row;
		if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1 || numbers.has(number)) return undefined;
		if (typeof row.title !== "string" || typeof row.body !== "string" || typeof url !== "string") return undefined;
		const address = itemAddress(url);
		if (address === null || address.kind !== kind || address.number !== number || !sameRepository({ owner: address.owner, name: address.name }, repository)) return undefined;
		numbers.add(number);
	}
	const items = listed as Item[];
	const carrying = items.filter((item) => item.body.includes(mark));
	const exact = carrying.filter((item) => item.title.trim() === title.trim() && normalText(item.body) === normalText(body));
	if (exact.length !== 1) return undefined;
	const found = exact[0]!;
	if (carrying.some((item) => item.number < found.number)) return undefined;
	return { number: found.number, url: found.url };
}

const CREATED_KIND: Partial<Record<WriteKind, CreatedEvidence["kind"]>> = { "issue.create": "issue", "pr.create": "pull" };

/**
 * The evidence a checked create's own successful command gives, or nothing: its reply must name, on github.com, the
 * site's repository, the intent's kind and the number it answered, and the stored pending intent must name its actor.
 */
function directEvidence(site: JournalSite, intent: Intent, result: unknown): CreatedEvidence | undefined {
	const kind = CREATED_KIND[intent.action];
	if (!isChecked(site) || kind === undefined || intent.state !== "pending" || intent.observationOnly === true || intent.origin === undefined) return undefined;
	const by = intent.args.by as Record<string, unknown> | null | undefined;
	const author = by?.kind === "person" ? "person"
		: by?.kind === "agent" && typeof by.agentId === "string" && by.agentId !== "" && Number.isSafeInteger(by.conversationId) ? "agent" : undefined;
	const { number, url } = (result ?? {}) as { number?: unknown; url?: unknown };
	if (author === undefined || typeof url !== "string" || typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) return undefined;
	const address = itemAddress(url);
	if (address === null || address.kind !== kind || address.number !== number) return undefined;
	if (!sameRepository({ owner: address.owner, name: address.name }, site.repository)) return undefined;
	return { repository: copy(site.repository), kind, number, author };
}

export type RecordedAuthor = "person" | "agent" | "unknown";

/**
 * Who pi²'s own record says opened issue or pull request `number` of a checked list, for later snapshot code: "person"
 * or "agent" only from a direct create's evidence of that exact list, owner, repository, kind and number, else
 * "unknown". Inert: it reads the document it is given and nothing else.
 */
export function recordedGithubAuthor(doc: GithubDoc, ref: Readonly<{ projectId: string; list: string; owner: string; repository: Repository; kind: "issue" | "pull"; number: number }>): RecordedAuthor {
	const { kind, number } = ref;
	if (!Number.isSafeInteger(number) || number < 1 || (kind !== "issue" && kind !== "pull")) return "unknown";
	return recordedAuthorsOf(doc, ref)(kind, number);
}

type EvidenceSite = Readonly<{ projectId: string; list: string; owner: string; repository: Repository }>;

/** The ledgers of exactly this list, owner and repository that may hold its direct evidence. */
function evidenceEntries(doc: GithubDoc, { projectId, list, owner, repository }: EvidenceSite): GithubEntry[] {
	const own = <T>(records: Record<string, T> | undefined, key: string) => records !== undefined && Object.hasOwn(records, key) ? records[key] : undefined;
	const project = own(own(doc.projects, projectId)?.checked, list);
	const team = own(doc.lists, list);
	return [
		project !== undefined && `gh:${repoName(project.repository)}` === list ? project : undefined,
		team !== undefined && team.projectId === projectId && team.owner === owner ? team : undefined,
	].filter((entry): entry is GithubEntry => entry !== undefined && sameRepository(entry.repository, repository));
}

/** `recordedGithubAuthor`'s rule, with the ledgers walked once: an index to ask of any number of items afterwards. */
function recordedAuthorsOf(doc: GithubDoc, site: EvidenceSite): (kind: "issue" | "pull", number: number) => RecordedAuthor {
	const { projectId, list, owner, repository } = site;
	const origin: CheckedOrigin = { projectId, list, owner };
	const authors = new Map<string, Set<RecordedAuthor>>();
	for (const entry of evidenceEntries(doc, site)) {
		for (const intent of Object.values(entry.intents)) {
			const created = intent.created;
			if (created === undefined || intent.state !== "done" || !sameOrigin(intent.origin, origin) || CREATED_KIND[intent.action] !== created.kind) continue;
			// Only a positive safe integer is a number: the key below is text, and "7" must not pass for 7.
			if (!Number.isSafeInteger(created.number) || created.number < 1) continue;
			if ((intent.result as { number?: unknown } | undefined)?.number !== created.number || !sameRepository(created.repository, repository)) continue;
			if (created.author !== "person" && created.author !== "agent") continue;
			const key = `${created.kind} ${created.number}`;
			const seen = authors.get(key) ?? new Set<RecordedAuthor>();
			authors.set(key, seen.add(created.author));
		}
	}
	return (kind, number) => {
		const seen = authors.get(`${kind} ${number}`);
		return seen?.size === 1 ? [...seen][0]! : "unknown";
	};
}

/**
 * Mark intent `id` of the project; done keeps what it made, and a pull request's opener (3.11). A `direct` answer,
 * not a look or a settlement, may be kept as evidence. `dispatch-refused` comes only from the last local guard.
 */
async function mark(site: JournalSite, id: string, state: IntentState, result?: unknown, still?: (tx: Tx) => Promise<void>, outcome?: "direct" | "dispatch-refused"): Promise<void> {
	await commit(async (tx) => {
		if (still !== undefined) await still(tx);
		const entry = isChecked(site) ? entryOf(await githubIn(tx), site) : await entryIn(tx, site);
		const intent = intentOf(entry, site, id);
		if (entry === undefined || intent === undefined) return;
		if (state === "done" && isChecked(site) && lacksDispatch(intent)) throw new GithubDispatchRefusal();
		const created = outcome === "direct" && state === "done" ? directEvidence(site, intent, result) : undefined;
		intent.state = state;
		if (outcome === "dispatch-refused") intent.dispatchRefused = true;
		if (result !== undefined) intent.result = copy(result);
		if (created !== undefined) intent.created = created;
		if (state === "done" && intent.action === "pr.create" && typeof intent.args.openedBy === "number") {
			const number = (result as { number?: number } | undefined)?.number;
			if (typeof number === "number" && Number.isSafeInteger(number)) {
				const key = String(number);
				if (entry.openedBy[key] === undefined || acceptsOrigin(site, entry.openedBy[key].origin)) {
					entry.openedBy[key] = checkedRow({ conversationId: intent.args.openedBy, at: Date.now() }, intent.origin);
				}
			}
		}
		const checked = isChecked(site);
		if (checked && (state === "done" || state === "failed")) {
			intent.settled = entry.settledThrough = (entry.settledThrough ?? 0) + 1;
			// A clock set back never makes the ledger look older than its last settlement.
			if (isChecked(site) && site.scope === "team") entry.settledAt = Math.max(entry.settledAt ?? 0, Date.now());
		}
		const settled = Object.values(entry.intents).filter((one) => acceptsOrigin(site, one.origin) && (one.state === "done" || one.state === "failed")
			&& (!checked || !CREATING.has(one.action) || one.receipted === true))
			.sort((a, b) => checked ? (a.settled ?? 0) - (b.settled ?? 0) : a.at - b.at);
		for (const old of settled.slice(0, Math.max(0, settled.length - KEPT_INTENTS))) {
			if (!checked || old.id !== id) delete entry.intents[old.id];
		}
	});
	await readMirror();
	if ((!isChecked(site) || site.scope === "project") && (state === "unknown" || state === "done")) announce();
}

/** The flat pending-write protocol (3.11), including failure of this engine's own gh. */
async function settlePending(site: Project, intent: Intent, failure?: GhError): Promise<unknown> {
	let found: { result: unknown } | undefined;
	try {
		found = await look(site, intent);
	} catch (error) {
		if (error instanceof GithubListRefusal) throw error;
		noteFailure(site, error);
		if (!CREATING.has(intent.action)) {
			await mark(site, intent.id, "failed");
			throw failure ?? error;
		}
		await mark(site, intent.id, "unknown");
		throw new UnknownWrite(unknownWords(String(intent.args.summary ?? intent.action)), { cause: failure ?? error });
	}
	if (found !== undefined) {
		await mark(site, intent.id, "done", found.result);
		return found.result;
	}
	if (!CREATING.has(intent.action)) {
		if (failure !== undefined) {
			await mark(site, intent.id, "failed");
			throw failure;
		}
		return run(site, intent);
	}
	await mark(site, intent.id, "unknown");
	throw new UnknownWrite(unknownWords(String(intent.args.summary ?? intent.action)), { cause: failure });
}

/** A miss cannot tell whether the first command is still in flight. Only positive evidence changes the record. */
async function replayChecked(site: GithubListSite, intent: Intent): Promise<unknown> {
	const words = unknownWords(String(intent.args.summary ?? intent.action));
	const found = await look(site, intent).catch((cause) => { throw new UnknownWrite(words, { cause }); });
	if (found === undefined) throw new UnknownWrite(words);
	await mark(site, intent.id, "done", found.result);
	return found.result;
}

class GithubDispatchRefusal extends Error {
	constructor() { super(PERMISSION_CHANGED); }
}

async function refuseDispatch(site: GithubListSite, intent: Intent): Promise<never> {
	// The only dispatch of this checked intent was refused locally. For a reopen this is a terminal failure, not doubt.
	await mark(site, intent.id, intent.action === "issue.reopen" ? "failed" : "unknown", { error: PERMISSION_CHANGED }, undefined, "dispatch-refused");
	throw new GithubDispatchRefusal();
}

/** Make the intent's write, and mark it by how it went. */
async function run(site: JournalSite, intent: Intent, check?: WriteCheck): Promise<unknown> {
	if (isChecked(site)) {
		if (check === undefined) throw new GithubListRefusal(site.target.list);
		try { await commit((tx) => checkedIntentIn(tx, site, intent.id, { check, fenced: intent.dispatchEligible === false })); }
		catch { return refuseDispatch(site, intent); }
	}
	// The guard/binding transaction is the last await before dispatch.
	let wrote = false;
	try {
		const result = await perform(site, intent.action, intent.args);
		wrote = true;
		await mark(site, intent.id, "done", result, undefined, isChecked(site) ? "direct" : undefined);
		return result;
	} catch (error) {
		const checked = isChecked(site);
		if (checked && wrote) throw error; // Journal settlement is not the write's answer.
		const failure = error instanceof GhError ? error : new GhError("unclear", error instanceof Error ? error.message : String(error));
		if (checked) {
			if (exitedWriteRefusals.has(failure)) await mark(site, intent.id, "failed", { error: failure.said });
			else if (failure.kind === "refused") throw new GhError("unclear", failure.said);
		} else {
			if (failure.kind === "unclear") return settlePending(site, intent, failure);
			noteFailure(site, failure);
			await mark(site, intent.id, "failed", { error: failure.said });
		}
		throw failure;
	}
}

/**
 * Write to GitHub through intent `id` (3.11): recorded, made, marked. Found done already, it answers what it made; found
 * pending, it is looked for first; found unknown, nothing is written and the call is told so.
 */
async function write(site: JournalSite, id: string, kind: WriteKind, args: Record<string, unknown>, check?: WriteCheck): Promise<unknown> {
	if (isChecked(site)) return checkedWrites.write(site, id, kind, args, check);
	return locked(id, async () => {
		const prior = await commit(async (tx) => {
			const entry = await entryIn(tx, site);
			const intent = entry.intents[id];
			const checked = (entry as ProjectGithubEntry).checked;
			if (intent?.origin !== undefined || (checked !== undefined && Object.values(checked).some((journal) => journal.intents[id]?.origin !== undefined))) throw new Error(PERMISSION_CHANGED);
			if (intent === undefined || intent.state === "failed") {
				await check?.(tx, entry);
				entry.intents[id] = { id, action: kind, args: copy(args), at: Date.now(), state: "pending" };
				return undefined;
			}
			if (intent.state === "pending" && args.finish === true && !CREATING.has(kind)) await check?.(tx, entry);
			return copy(intent);
		});
		await readMirror();
		if (prior?.state === "done") return prior.result;
		if (prior?.state === "unknown") throw new UnknownWrite(unknownWords(String(prior.args.summary ?? prior.action)));
		if (prior?.state === "pending") return settlePending(site, prior);
		return run(site, entryOf(mirror, site)!.intents[id]!);
	});
}

/** Replays and their preflight read the committed intent under the sender's lock, after any live reservation. */
async function checkedReplayLocked<T, R>(site: GithubListSite, id: string, prepare: (tx: Tx, doc: GithubDoc) => Promise<T>, finish: (prepared: T) => Promise<R>): Promise<R> {
	const key = intentLock(site, id);
	for (;;) {
		const answer = await locked(key, async () => {
			const prepared = await commit(async (tx) => {
				const doc = await githubIn(tx);
				return admissions.get(key) ?? { value: await prepare(tx, doc) };
			});
			if ("released" in prepared) return prepared; // Wait outside the lock: the admission must take it to dispatch.
			return { result: await finish(prepared.value) };
		});
		if ("result" in answer) return answer.result;
		await answer.released;
	}
}

async function writeChecked(site: GithubListSite, id: string, kind: WriteKind, args: Record<string, unknown>, check?: WriteCheck): Promise<unknown> {
	return checkedReplayLocked(site, id, async (tx, doc) => {
		const prior = intentOf(entryOf(doc, site), site, id);
		if (prior !== undefined) return copy(prior);
		if (check === undefined) throw new GithubListRefusal(site.target.list);
		const entry = await entryIn(tx, site);
		if (entry.intents[id] !== undefined) throw new GithubListRefusal(site.target.list);
		await check(tx, entry);
		checkedFolder((await checkListBindingIn(tx, site)).cwd);
		const intent: Intent = { id, action: kind, args: copy(args), at: Date.now(), state: "pending", origin: originOf(site), observationOnly: true };
		entry.intents[id] = intent;
		return intent;
	}, async (intent) => {
		if (lacksDispatch(intent)) throw new GithubDispatchRefusal();
		return intent.state === "done" ? intent.result : replayChecked(site, intent);
	});
}

/** In the caller's durable state, claim the original exact call and step, independent of the selected list. */
type AdmissionClaim = (tx: Tx) => Promise<boolean>;

/** Own the admission commit so rollback and deliberate abandonment both release the in-memory fence. */
async function admitGithubWriteIn(site: GithubListSite, id: string, kind: WriteKind, args: Record<string, unknown>, check: WriteCheck, claim: AdmissionClaim, fenceDispatch = false) {
	const key = intentLock(site, id);
	const replay = { admitted: false, dispatch: () => writeChecked(site, id, kind, args, check), abandon() {} };
	if (admissions.has(key)) return replay;
	let wake!: () => void;
	const reservation = { released: new Promise<void>((resolve) => { wake = resolve; }) };
	admissions.set(key, reservation);
	const abandon = () => {
		if (admissions.get(key) !== reservation) return;
		admissions.delete(key);
		wake();
	};
	try {
		const intent = await commit(async (tx) => {
			const entry = await entryIn(tx, site);
			if (entry.intents[id] !== undefined) return undefined;
			await check(tx, entry);
			const first = await claim(tx);
			checkedFolder((await checkListBindingIn(tx, site)).cwd);
			if (!first) return undefined;
			const intent: Intent = { id, action: kind, args: copy(args), at: Date.now(), state: "pending", origin: originOf(site),
				...(kind === "issue.reopen" || fenceDispatch ? { dispatchEligible: false } : {}) };
			entry.intents[id] = intent;
			return intent;
		});
		if (intent === undefined) { abandon(); return replay; }
		return { admitted: true, abandon, dispatch: () => locked(key, async () => {
			if (admissions.get(key) !== reservation) throw new GithubListRefusal(site.target.list);
			abandon(); // The dispatch owns the lock now. Replays can queue behind it, not observe ahead of it.
			return run(site, intent, check);
		}) };
	} catch (error) { abandon(); throw error; }
}

function admitGithubCreateIn(site: GithubListSite, id: string, kind: WriteKind, args: Record<string, unknown>, check: WriteCheck, claim: AdmissionClaim) {
	if (!CREATING.has(kind)) throw new GithubListRefusal(site.target.list);
	return admitGithubWriteIn(site, id, kind, args, check, claim);
}

/** Tools must record receipt and trim eligibility together, while the task's WorkCall is still accessible. */
async function checkedWorkReceiptIn(tx: Tx, site: GithubListSite, call: Call, receipt: Parameters<typeof workReceipt>[2]): Promise<void> {
	const entry = entryOf(await githubIn(tx), site);
	if (entry === undefined) throw new GithubListRefusal(site.target.list);
	const key = keysOf(site, call.api.callId).call;
	await workReceipt(tx, call, { ...receipt, list: site.target.list });
	for (const intent of Object.values(entry.intents)) {
		if (acceptsOrigin(site, intent.origin) && intent.args.call === key && CREATING.has(intent.action) && (intent.state === "done" || intent.state === "failed")) intent.receipted = true;
	}
}

/**
 * The steps one checked `work` call admitted (P4), kept with its task as WorkCall is (work.ts), so the call run again
 * after a restart finds them. `site` is an opaque digest of the exact checked binding its first admitted step was made
 * on: every later step of the call, a different one too, must be on that binding, and on another list, or this list
 * bound otherwise, is refused with nothing done. `steps` names each stable logical step the call admitted, as its
 * caller names it, never by a list or by arguments that can change, with the write it was admitted as. A step is
 * claimed in the commit that makes its first intent, so a commit that fails or is rolled back claims nothing.
 * `stateInvocation` pins a checked backend finish, close or reopen in that same first admission, even when the first
 * step is only making a repository label. Its later steps and result require this pin, not just the site.
 * `reopenClosure` pins the read that decided the reopen in that same admission, before any effect can land.
 */
type GithubCallClaims = { call: string; site: string; steps: Record<string, WriteKind>; stateInvocation?: string; reopenClosure?: ClosedWas };
const GithubCall = defineDoc<GithubCallClaims>({ kind: "pi2.githubCall", version: 1, scope: "task", initial: () => ({ call: "", site: "", steps: {} }), checkpointWhen: () => true });
const callSiteOf = (site: GithubListSite) => createHash("sha256").update(JSON.stringify(["pi2.github.callSite", 1, bindingOf(site).key])).digest("hex");
const STEP_NAME = /^[a-z][a-z0-9_.:-]{0,63}$/;
/**
 * What one step may ask of `checkedRun` besides its write (P4c2). `reprove`: the call's authority again in this step's
 * own admission and its dispatch's last guard, even after the invocation admitted another step. `before`: run only
 * when the step is about to be admitted anew, after its claim was looked for; it may stop the invocation by throwing,
 * or answer in the step's place with nothing admitted. `after`: given how the step's write went, dispatched or
 * observed, its answer is the step's, and what it throws stops the invocation.
 */
type StepHooks = Readonly<{
	reprove?: true;
	before?: () => Promise<{ answer: unknown } | undefined>;
	after?: (outcome: Readonly<{ observed: boolean; result: unknown } | { observed: boolean; error: unknown }>) => Promise<unknown>;
}>;
/**
 * A step, and `claimed` (P4c3): whether this call claimed step `name` already, in this invocation or an earlier one, with
 * the intent it recorded if the list's ledger still has it. Read in one commit on the step's pinned binding, in the
 * invocation's turn, so a step that decides from the issue as it is now can first see the operation it admitted before.
 */
type StepCall = (site: GithubListSite, name: string, kind: WriteKind, args: (id: string) => Record<string, unknown>, hooks?: StepHooks) => Promise<unknown>;
type CheckedStep = StepCall & Readonly<{ claimed: (site: GithubListSite, name: string, kind: WriteKind) => Promise<Readonly<{ claimed: boolean; intent?: Intent }>> }>;

/**
 * One invocation of a checked call: its steps, one at a time. Without a `call` (the person's own action) the
 * invocation is the whole call, with a random seed, and its claims live in memory with it. A step the call claimed
 * already, in this invocation or an earlier one, is only observed through the P2 replay (`writeChecked`), and only by
 * the intent it recorded: never dispatched again, never made again from new arguments, and a missing or mismatched
 * record, a miss or an uncertain look stops the invocation. A step newly admitted here may dispatch once.
 * `authority` is checked again before the first new admission of every invocation, a resumed one too, and in that
 * dispatch's last guard; a later new step of the same invocation needs the live binding its call is pinned to, and the
 * authority again only if it asks to (`reprove`, as a label's make does). An
 * earlier invocation's steps, and an admission that failed or rolled back, never stand in for that check. Any error
 * ends the invocation: what follows is refused with the same error, and nothing is tried again.
 */
function checkedRun(call: Call | undefined, authority: (tx: Tx) => Promise<void>, stateInvocation?: string, dispatch: { closing?: true; reopenClosure?: () => ClosedWas | undefined } = {}): CheckedStep {
	const { closing, reopenClosure } = dispatch;
	const dispatchSteps = closing ? CLOSING_STEPS : reopenClosure === undefined ? [] : reopenSteps();
	const seed = call?.api.callId ?? randomUUID(), invocation = call === undefined ? undefined : stateInvocation;
	const held: GithubCallClaims = { call: seed, site: "", steps: {} };
	let authorized = false, stopped: { error: unknown } | undefined, queue: Promise<unknown> = Promise.resolve();
	const pinnedIn = async (tx: Tx, site: GithubListSite, name: string, kind: WriteKind) => {
		const claims = call === undefined ? held : await tx.doc(GithubCall, call.api.taskId);
		const at = callSiteOf(site), steps = claims.steps;
		if ((claims.call !== "" && claims.call !== seed) || (claims.site !== "" && claims.site !== at) || (Object.hasOwn(steps, name) && steps[name] !== kind)) throw new GithubListRefusal(site.target.list);
		checkedFolder((await checkListBindingIn(tx, site)).cwd);
		return { claims, at, claimed: Object.hasOwn(steps, name) };
	};
	const step: StepCall = async (site, name, kind, make, hooks) => {
		if (typeof name !== "string" || !STEP_NAME.test(name)) throw new GithubListRefusal(site?.target?.list);
		const keys = keysOf(site, seed), id = keys.step(name);
		const args: Record<string, unknown> = { ...make(id), call: keys.call };
		const checkClosure = (claims: GithubCallClaims, first = false) => {
			if (call === undefined || reopenClosure === undefined) return;
			const was = reopenClosure();
			if (was === undefined || (!sameClosure(was, claims.reopenClosure) && !(first && claims.reopenClosure === undefined && Object.keys(claims.steps).length === 0))) {
				throw new UnknownWrite(unknownWords(String(args.summary ?? kind)));
			}
		};
		const live: WriteCheck = async (tx) => {
			const { claims } = await pinnedIn(tx, site, name, kind);
			checkStateInvocation(claims, invocation, !authorized);
			checkClosure(claims, !authorized);
			// A concurrent invocation may have claimed a step after preflight. Check earlier steps again in the
			// admission and the final guard, even if the plan no longer needs their GitHub effects.
			const at = dispatchSteps.findIndex(([step]) => step === name);
			if (at > 0 && (closing || call !== undefined)) await requireStepDispatchIn(tx, site, keys, claims, dispatchSteps.slice(0, at));
		};
		// Observe only the operation the call recorded: arguments made again now are no evidence of what was admitted,
		// so a step whose own intent is gone, or is not this call's write with these very arguments, stops unconfirmed,
		// with no look: what it would answer is the recorded write's, never the new arguments'.
		const observe = async () => {
			await commit(async (tx) => {
				const { claims } = await pinnedIn(tx, site, name, kind);
				const was = intentOf(entryOf(await githubIn(tx), site), site, id);
				if (was === undefined || was.observationOnly === true || was.action !== kind || was.args.call !== keys.call
					|| JSON.stringify(was.args) !== JSON.stringify(args)) throw new UnknownWrite(unknownWords(String(was?.args.summary ?? kind)));
				checkStateInvocation(claims, invocation);
				checkClosure(claims);
			});
			return writeChecked(site, id, kind, args); // With no check, a record gone meanwhile is refused, never made.
		};
		const settle = async (observed: boolean, made: () => Promise<unknown>) => {
			const after = hooks?.after;
			if (after === undefined) return made();
			return after(await made().then((result) => ({ observed, result }), (error: unknown) => ({ observed, error })));
		};
		if ((await commit((tx) => pinnedIn(tx, site, name, kind))).claimed) return settle(true, observe);
		const early = await hooks?.before?.();
		if (early !== undefined) return early.answer;
		const check: WriteCheck = authorized && hooks?.reprove !== true ? live : async (tx, entry) => { await authority(tx); await live(tx, entry); };
		const claim = async (tx: Tx) => {
			const { claims, at, claimed } = await pinnedIn(tx, site, name, kind);
			if (claimed) return false;
			if (call !== undefined) {
				claims.call = seed;
				claims.site = at;
				claims.steps[name] = kind;
				if (invocation !== undefined) claims.stateInvocation = invocation;
				if (reopenClosure !== undefined && claims.reopenClosure === undefined) claims.reopenClosure = reopenClosure();
			}
			return true;
		};
		const ticket = await admitGithubWriteIn(site, id, kind, args, check, claim, dispatchSteps.length !== 0);
		try {
			// A replay is never dispatched from here: one not admitted now is observed as a claimed step is.
			if (!ticket.admitted) return await settle(true, observe);
			authorized = true;
			// In memory only once its commit holds, as the task's claim is.
			if (call === undefined) Object.assign(held, { site: callSiteOf(site), steps: { ...held.steps, [name]: kind } });
			return await settle(false, ticket.dispatch);
		} finally { ticket.abandon(); }
	};
	const queued = <T>(run: () => Promise<T>): Promise<T> => {
		const next = queue.then(() => {
			if (stopped !== undefined) throw stopped.error;
			return run().catch((error: unknown) => { stopped = { error }; throw error; });
		});
		queue = next.catch(() => {});
		return next;
	};
	const claimed = (site: GithubListSite, name: string, kind: WriteKind) => queued(async () => {
		if (typeof name !== "string" || !STEP_NAME.test(name)) throw new GithubListRefusal(site?.target?.list);
		const id = keysOf(site, seed).step(name);
		return commit(async (tx) => {
			const { claimed } = await pinnedIn(tx, site, name, kind);
			const intent = intentOf(entryOf(await githubIn(tx), site), site, id);
			return Object.freeze({ claimed: claimed || intent !== undefined, ...(intent === undefined ? {} : { intent: copy(intent) }) });
		});
	});
	return Object.assign((...args: Parameters<typeof step>) => queued(() => step(...args)), { claimed });
}

// The future checked actions share the same admission, replay, receipt, step, issue read and refresh seams, and the
// checked backend's read side (P4b1), which P4b2 completes with its writes.
const checkedWrites = { write: writeChecked, admitCreateIn: admitGithubCreateIn, admitWriteIn: admitGithubWriteIn, receiptIn: checkedWorkReceiptIn, run: checkedRun, issue: checkedIssue, refresh: readCheckedSoon, lists: githubListBackend, transitionIn: checkedTransitionIn, appliedIn: checkedAppliedIn, labels: checkedLabels, makeLabel: checkedLabelMade, changeLabels: checkedLabelsChanged, issueState: checkedIssueState, closing: closingEvidence, closingOwn: closingOwnOf, closingRead: checkedClosingRead, closingComment: checkedClosingComment, closingLabels: checkedClosingLabels, closingState: checkedClosingState, claimEvidence: checkedClaimEvidence, claimRace: checkedClaimRace, claimRaceRead: decodeClaimRaceRead };

type ReconcileMode = "active" | "observation";

/** Look for pending writes; a checked reconciliation can also recover evidence for an unknown intent. */
async function reconcileAll(site: JournalSite, mode: ReconcileMode = "active"): Promise<void> {
	const unresolved = (intent: Intent) => isChecked(site)
		? !lacksDispatch(intent) && (intent.state === "pending" || (intent.state === "unknown" && intent.dispatchRefused !== true))
		: intent.state === "pending";
	for (const intent of Object.values(intentsOf(site))) {
		const key = intentLock(site, intent.id);
		if (!unresolved(intent) || locks.has(key) || admissions.has(key)) continue;
		await locked(key, async () => {
			if (admissions.has(key)) return;
			const now = intentOf(entryOf(mirror, site), site, intent.id);
			if (now === undefined || !unresolved(now)) return;
			const observes = mode === "observation" || now.state === "unknown";
			// A finish's remaining state writes need the tool call to check its permission again after restart.
			if (!observes && !now.observationOnly && now.args.finish === true && !CREATING.has(now.action)) return;
			if (isChecked(site)) await replayChecked(site, now);
			else await settlePending(site, now);
		}).catch((error) => engine?.log("could not settle a GitHub write:", error instanceof Error ? error.message : error));
	}
}

/** Fixture entry point. Both modes need a live checked site until P3 supplies retained observation. */
export async function reconcileGithubList(site: GithubListSite, mode: ReconcileMode): Promise<void> {
	await inListBinding(site, () => checkedFolder(site.cwd));
	await readMirror();
	await reconcileAll(site, mode);
}

/** The labels of scripts/issue, made in the repository when it lacks them, once per repository while the engine runs. */
async function ensureLabels(project: Project): Promise<void> {
	const name = repoName(repositoryOf(project));
	if (labelled.has(name)) return;
	const cwd = folderOf(project);
	const have = new Set(json<{ name: string }[]>(await gh(["label", "list", "--repo", name, "--limit", "200", "--json", "name"], cwd)).map((label) => label.name));
	for (const [label, { color, description }] of Object.entries({ ...AGENT_LABEL, ...STATUS_LABELS, ...TIER_LABELS })) {
		if (!have.has(label)) await gh(["label", "create", label, "--repo", name, "--color", color, "--description", description, "--force"], cwd, true);
	}
	labelled.add(name);
}

// ---- A checked list's labels (P4c1 of #1377): the model, and the one read built for it
//
// `ensureLabels` above is the flat path's alone. It takes a first page of 200 as every label the repository has,
// remembers a repository by its name for the engine's life, and makes with --force, which restyles a label of the same
// name made meanwhile. None of that carries over to a checked list. The read below is built, the make after it
// (P4c2, below the read), and an issue's labels changed after that (P4c3, below the make), none with a caller yet:
// - Admission. A label is made only as one step of the call's `checkedRun`, under the owner's check in that step's
//   admission and again before its dispatch, and only for a name this read found `absent` on the exact binding in the
//   same invocation. An issue's labels change, as a later step, only once every name it adds was found `present` or
//   made in that invocation; a name `clash`ing or `unknown` stops the action and says so, writing nothing more.
// - No silent overwrite. Made without --force: GitHub refusing because the name exists is its answer, and the label
//   stays as its owner made it, colour and description too. A label `present` is used as it is, never restyled. One
//   that `clash`es (GitHub has the name spelt otherwise, which it takes as the same) is neither made nor used.
// - Absence is inconclusive unless the read was whole. `absent` only from an answer shorter than what was asked for,
//   from the exact binding checked before and after the read; an answer as long as the limit may be cut short, so a
//   name not in it is `unknown`. A failed or malformed read throws: no name is told at all. Only `absent` admits a make.
//   Names are opaque: never trimmed or normalised, compared exactly; lower case only to see a clash, never a match.
// - Same task replay. A make is a state write, found again by this read: a call run again observes its recorded step
//   through `writeChecked`, done when the name is present, and otherwise stops unconfirmed, never sending it again or
//   making it from arguments made anew, as every checked step does. A refusal that the name exists is read again here.
// - Scope drift. Nothing is kept between reads, by repository name or anything else: every action reads again on its
//   own binding, and one changed before or during the read gives no answer (`GithubListRefusal`). The binding is the
//   project, owner, list, the repository's spelling and the folders; GitHub's stable repository id waits for piece 16.
// - Authority, step by step. This read needs only the live binding: it writes, publishes and keeps nothing, so the
//   owner's check is not asked here. The make and the issue's change are each admitted under the owner's `checkIn` in
//   their admission commit and checked again in their dispatch's last guard (`checkedRun`'s `authority`), and staged
//   with the call's receipt (`checkedAppliedIn`) only after GitHub confirmed them.

/** What a checked read says of one wanted label: `absent` only from a whole answer; see the model above. */
type LabelStanding = "present" | "absent" | "clash" | "unknown";
/** How many labels a checked read asks for. An answer this long may have been cut short, and tells no absence. */
const LABELS_ASKED = 1000;

/**
 * Whether each of `names` stands on a checked list's repository now: one `gh label list` by the list's own repository
 * from its own folder, with the binding checked before the read and again after it, and nothing written, published or
 * remembered. No caller yet. A failure, a binding changed meanwhile or an answer that is not a list of distinct names
 * throws, so that no name is ever told absent from a read that did not answer whole.
 */
async function checkedLabels(site: GithubListSite, names: readonly string[]): Promise<readonly Readonly<{ name: string; standing: LabelStanding }>[]> {
	if (!Array.isArray(names) || names.length === 0 || names.some((name) => typeof name !== "string" || name === "") || new Set(names).size !== names.length) {
		throw new TypeError("The labels to look for must be distinct names, at least one.");
	}
	const wanted = [...names];
	const current = await inListBinding(site, (current) => current);
	const read = await (async () => gh(["label", "list", "--repo", repoName(current.repository), "--limit", String(LABELS_ASKED), "--json", "name"], checkedFolder(current.cwd)))()
		.then((out) => ({ out }), (error: unknown) => ({ error }));
	await inListBinding(site, () => {});
	if ("error" in read) throw read.error;
	return labelStandings(read.out, wanted);
}

/** `wanted`'s standings in one `gh label list` answer, as the model above tells them; an answer it cannot read throws. */
function labelStandings(out: string, wanted: readonly string[]): readonly Readonly<{ name: string; standing: LabelStanding }>[] {
	const answer = json<unknown>(out);
	const have = Array.isArray(answer) ? answer.map((label) => (label as { name?: unknown } | null)?.name) : undefined;
	if (have === undefined || have.some((name) => typeof name !== "string" || name === "") || new Set(have).size !== have.length) {
		throw new GhOutputError("GitHub did not give the repository's labels.");
	}
	const whole = have.length < LABELS_ASKED;
	const exact = new Set(have as string[]);
	const folded = new Set((have as string[]).map((name) => name.toLowerCase()));
	return Object.freeze(wanted.map((name) => {
		const standing: LabelStanding = exact.has(name) ? "present" : folded.has(name.toLowerCase()) ? "clash" : whole ? "absent" : "unknown";
		return Object.freeze({ name, standing });
	}));
}

// ---- Making one of pi²'s labels on a checked list (P4c2 of #1377): inert, private, no caller
//
// One step of a call's `checkedRun`, for one of the labels scripts/issue makes, by its exact name, colour and
// description from the tables above: never a name, colour or command given by a caller. Never with --force, and never
// an edit: a label GitHub has is left as its owner made it.
// - First admission. Only once a read of this very invocation (`checkedLabels`, on the step's own site) found the name
//   `absent`; `present` uses it as it is and admits nothing; `clash` or `unknown` stops the invocation, writing nothing.
// - Authority. The step reproves the call's `authority` in its own admission commit and in its dispatch's last guard,
//   even when the invocation admitted another step under it before (`reprove`).
// - A claim is observed, never read past. A call that claimed the step before (in this invocation's race, or an
//   earlier one, restarted or not) observes its recorded intent first, even if the label is there now, and is then read
//   again: a label it confirmed that is gone since stops the invocation, never made again and never taken as there.
// - A refusal (GitHub's own answer, as when another made the name meanwhile) is read again: there exactly, it is used as
//   whoever made it left it; otherwise the refusal stands. A dispatch whose answer is lost stops unconfirmed.
// - Reconciling (`look`) confirms a pending make only from the exact name in a whole or partial answer: a clash, an
//   answer cut short without it, or no answer never confirms, and nothing is sent again.

const PI2_LABELS: Readonly<Record<string, Readonly<{ color: string; description: string }>>> = Object.freeze({ ...AGENT_LABEL, ...STATUS_LABELS, ...TIER_LABELS });
const LABEL_STEP = "label:";

/** The make of one of pi²'s labels, exactly as the tables give it, or undefined: nothing else is ever sent. */
function pi2Label(name: unknown): Readonly<{ name: string; color: string; description: string }> | undefined {
	if (typeof name !== "string" || !Object.hasOwn(PI2_LABELS, name)) return undefined;
	const { color, description } = PI2_LABELS[name]!;
	return { name, color, description };
}

const labelWords = (name: string, site: GithubListSite, why: "clash" | "unknown" | "gone") => {
	const where = repoName(site.repository);
	if (why === "clash") return `${where} has a label spelt otherwise than “${name}”, which GitHub takes as the same: pi² neither makes nor uses it. Rename it first.`;
	if (why === "unknown") return `pi² could not tell whether ${where} has the label “${name}”: it has more labels than pi² reads. Make it by hand first.`;
	return `The label “${name}” pi² made on ${where} is not there now. Look at the repository before trying again.`;
};

/**
 * One of pi²'s labels on a checked list, made by `step` (the call's `checkedRun`) when this invocation's read finds it
 * absent: "made" only when this invocation's own make was answered by GitHub, "present" when the label is there
 * otherwise (found before any make, after a refusal, or by observing the call's claimed make), as it is.
 */
async function checkedLabelMade(step: CheckedStep, site: GithubListSite, name: string): Promise<"made" | "present"> {
	const label = pi2Label(name);
	if (label === undefined) throw new TypeError("pi² makes only its own labels.");
	const standing = async () => (await checkedLabels(site, [label.name]))[0]!.standing;
	return await step(site, `${LABEL_STEP}${label.name.replaceAll(" ", "-")}`, "label.create", () => ({ ...label, summary: `making the label “${label.name}”` }), {
		reprove: true,
		before: async () => {
			const now = await standing();
			if (now === "present") return { answer: "present" };
			if (now !== "absent") throw new Error(labelWords(label.name, site, now));
			return undefined;
		},
		after: async (outcome) => {
			if ("result" in outcome && !outcome.observed) return "made";
			if ("error" in outcome && (outcome.observed || !(outcome.error instanceof GhError && outcome.error.kind === "refused"))) throw outcome.error;
			const now = await standing();
			if (now === "present") return "present";
			if ("error" in outcome) throw outcome.error;
			throw new Error(labelWords(label.name, site, now === "absent" ? "gone" : now));
		},
	}) as "made" | "present";
}

// ---- Changing an exact issue's labels on a checked list (P4c3 of #1377): inert, private, no caller
//
// One step of a call's `checkedRun`, `issue.labels` on one exact issue, for the labels that make it read as a state and
// tier (`labelChange`, the flat path's rule) and `agent`: never a label a caller names otherwise, so the labels pi² does
// not keep are never touched, and it adds and takes off only by name (`--add-label`, `--remove-label`), never a set.
// - What is asked is pinned. The intent records the issue's number and what was asked (`want`), with the delta read
//   from the issue whole and exact (`checkedIssue`) at the first admission: the step's identity is the call's step name,
//   never a delta that can change.
// - A claim first, then a no-op. A call that claimed the step before (this invocation or an earlier one, restarted or
//   not) observes its recorded intent by its own number, `want` and delta, even when the issue now reads as asked
//   (its own change, landed with its answer lost): a delta made again now would be empty, and is never evidence of
//   what was admitted. A record gone, or one for another number or `want`, stops unconfirmed, with nothing sent. Only
//   a step with no claim reads the issue, and an empty delta then writes nothing and admits nothing.
// - Labels before the change. Each name the delta adds is made or found first as P4c2 makes it (`checkedLabelMade`,
//   in the same invocation), so a clash, a name not told absent or a make in doubt stops before the change.
// - Authority. The change reproves the call's authority in its own admission commit and in its dispatch's last guard,
//   as a make does (`reprove`). Nothing is tried again: a refusal, a lost answer or a binding changed ends the
//   invocation, and `look` confirms a pending change only when every name added is there and none taken off is.
// - Whole label sets only. gh gives an issue's first 100 labels and does not say whether there were more, so an answer
//   of 100, or one with an empty or repeated name, tells nothing (`checkedLabelNames`): no delta or no-op is made from
//   it, and `look` takes no absence in it as a removal done, in a call run again and in reconciling alike.

const LABELS_STEP = "labels:";
const LABELS_NAME = /^[a-z][a-z0-9-]{0,40}$/;
const WORK_STATES: ReadonlySet<unknown> = new Set<WorkState>(["open", "in_progress", "waiting", "blocked", "done", "dropped"]);

/** What a label change is asked to make an issue read as: a state (null leaves the status labels), a tier ("unchanged" leaves them), and `agent`. */
type LabelWant = Readonly<{ state: WorkState | null; tier: WorkItem["tier"] | "unchanged"; extra: readonly string[] }>;

/** `want` checked and made in one fixed shape, as it is recorded and compared; anything else throws. */
function labelWant(want: unknown): LabelWant {
	const { state = null, tier = "unchanged", extra = [] } = (typeof want === "object" && want !== null ? want : {}) as Record<string, unknown>;
	const tierOk = tier === null || tier === "unchanged" || (typeof tier === "number" && Object.hasOwn(TIER_LABELS, tierLabel(tier as WorkTier)));
	const extraOk = Array.isArray(extra) && extra.every((name) => typeof name === "string" && Object.hasOwn(AGENT_LABEL, name)) && new Set(extra).size === extra.length;
	if (typeof want !== "object" || want === null || (state !== null && !WORK_STATES.has(state)) || !tierOk || !extraOk) throw new TypeError("pi² changes only its own labels.");
	return { state: state as WorkState | null, tier: tier as LabelWant["tier"], extra: [...(extra as string[])] };
}

/**
 * Change issue `number`'s labels on a checked list, as `want` asks, by `step` (the call's `checkedRun`), as the step
 * `labels:<name>`: "changed" once GitHub confirmed this call's change, now or as the call recorded it before;
 * "unchanged" when no claim was found and the issue already reads as asked, with nothing admitted or written.
 * `after`, the caller's (P4d2), is the change's own step's hook, observed or sent, which tells it what GitHub may hold.
 * `vet`, the caller's (P4d6), is given the issue this invocation read for a change not claimed, before any no-op or
 * delta is made from it. If finding or making added labels required a round trip, vet the issue and its planned delta
 * again before admitting the issue edit.
 */
async function checkedLabelsChanged(step: CheckedStep, site: GithubListSite, name: string, number: number, want: unknown, after?: StepHooks["after"], vet?: (issue: GhIssue) => Promise<void>): Promise<"changed" | "unchanged"> {
	const asked = labelWant(want);
	if (typeof name !== "string" || !LABELS_NAME.test(name)) throw new TypeError("A label change needs a step name of its own.");
	if (!Number.isSafeInteger(number) || number < 1) throw unknownItem(Number(number));
	const stepName = `${LABELS_STEP}${name}`;
	const pinned = (add: unknown, remove: unknown) => ({ number, want: copy(asked), add, remove, summary: `labelling #${number}` });
	const prior = await step.claimed(site, stepName, "issue.labels");
	if (prior.claimed) {
		// The recorded change, as it was admitted, or none that any record matches: observed, never sent again.
		const was = prior.intent?.args;
		const same = was !== undefined && was.number === number && JSON.stringify(was.want) === JSON.stringify(asked);
		const args = same ? pinned(was.add, was.remove) : pinned(null, null);
		await step(site, stepName, "issue.labels", () => args, after === undefined ? undefined : { after });
		return "changed";
	}
	const readDelta = async () => {
		const issue = await checkedIssue(site, number);
		await vet?.(issue);
		// A status label past gh's first page could make a false no-op or delta.
		const have = checkedLabelNames(issue.labels);
		if (have === undefined) throw new GhOutputError("GitHub did not give the issue's labels whole: pi² changes them only when it can read them all.");
		return labelChange([...have], asked.state, asked.tier === "unchanged" ? undefined : asked.tier, [...asked.extra]);
	};
	const delta = await readDelta(), { add, remove } = delta;
	if (add.length === 0 && remove.length === 0) return "unchanged";
	for (const label of add) await checkedLabelMade(step, site, label);
	const before = vet === undefined || add.length === 0 ? undefined : async () => {
		if (JSON.stringify(await readDelta()) !== JSON.stringify(delta)) throw new Error(`#${number}'s labels changed on GitHub before the edit. Show it to see where it stands.`);
		return undefined;
	};
	await step(site, stepName, "issue.labels", () => pinned(add, remove), { reprove: true, before, ...(after === undefined ? {} : { after }) });
	return "changed";
}

// ---- Closing or reopening an exact issue on a checked list (P4d1 of #1377): inert, private, no caller
//
// The flat path's last step of a finish, a close and a reopen, as one step of a call's `checkedRun`: `issue.close` with
// its reason (completed, or not planned) as the step `close`, or `issue.reopen` as the step `reopen`, on one exact issue
// of the call's pinned binding. The comment and the labels before it, the transition, its staging and its receipt are
// the caller's (P4d2); this decides only whether the issue's open or closed state is written, and writes it once.
// - The state is read afresh, as the flat path reads it after its labels: the issue whole and exact (`checkedIssue`),
//   by the list's own repository from its own folder, with the binding checked before and after, and only once no claim
//   of the step was found (the step's `before`). A state GitHub did not give as open or closed is no answer: the step
//   stops, and nothing is admitted. Already closed, as anything (a merge's "Fixes #N" among them), is not closed again,
//   and already open is not reopened: nothing admitted, checked or written.
// - A claim first, then a no-op. A call that claimed either step before (this invocation or an earlier one, restarted
//   or not) observes its recorded intent, even when the issue now reads as asked (its own write, landed with its answer
//   lost), and only when the record is this very write: its action, number and reason. Asked otherwise (the other
//   action, another number or reason), or with its record gone, it stops unconfirmed, with nothing read or sent.
// - Nothing is tried again. A lost answer, a refusal, a look that misses (reopened since, or closed for another reason)
//   or a binding changed ends the invocation, and `look` confirms a close only by its reason, a reopen only by open.
// - Authority. The step reproves the call's authority in its own admission and its dispatch's last guard (`reprove`),
//   as a label change does: no new right, and an earlier step's admission never stands in for it.

const CLOSE_STEP = "close";
const REOPEN_STEP = "reopen";
const UNCHANGED_STATE = Symbol("unchanged");

/**
 * Close issue `number` of a checked list as `want` ("completed" or "not planned"), or reopen it ("open"), by `step` (the call's `checkedRun`), as the
 * model above says: "changed" once GitHub confirmed this call's write, now or as the call recorded it before;
 * "unchanged" when no claim was found and the issue already reads as open or closed as asked, with nothing admitted.
 * `more` is the caller's (P4d2): `was`, what the issue was before, kept on the step's record under that one key beside
 * the write, so it can never stand for the number, the reason or the summary, and compared with it as every argument
 * is, so a call run again passes exactly what it recorded; `after`, the step's hook; `vet` (P4d7), given the very read
 * the state is decided from, before any no-op or admission, so what it throws stops the step with nothing admitted.
 * Anything else in `more` is refused before any read.
 */
async function checkedIssueState(step: CheckedStep, site: GithubListSite, number: number, want: unknown, more: Readonly<{ was?: Record<string, unknown>; after?: StepHooks["after"]; vet?: (issue: GhIssue) => Promise<void> }> = {}): Promise<"changed" | "unchanged"> {
	if (want !== "completed" && want !== "not planned" && want !== "open") throw new TypeError("pi² closes an issue only as completed or not planned, or reopens it.");
	if (!Number.isSafeInteger(number) || number < 1) throw unknownItem(Number(number));
	const { was, after, vet, ...rest } = (typeof more === "object" && more !== null ? more : {}) as Record<string, unknown>;
	if (Object.keys(rest).length !== 0 || (was !== undefined && (typeof was !== "object" || was === null || Array.isArray(was)))
		|| (after !== undefined && typeof after !== "function") || (vet !== undefined && typeof vet !== "function")) throw new TypeError("pi² keeps only what the issue was beside its state's change.");
	const close = want !== "open";
	const [name, kind]: [string, WriteKind] = close ? [CLOSE_STEP, "issue.close"] : [REOPEN_STEP, "issue.reopen"];
	const kept = was === undefined ? {} : { was: copy(was) };
	const asked = close ? { number, reason: want, ...kept, summary: `closing #${number}` } : { number, ...kept, summary: `reopening #${number}` };
	// The other action claimed by this call: observed against what is asked now, which no record matches, so it stops unconfirmed.
	const [otherName, otherKind]: [string, WriteKind] = close ? [REOPEN_STEP, "issue.reopen"] : [CLOSE_STEP, "issue.close"];
	if ((await step.claimed(site, otherName, otherKind)).claimed) {
		await step(site, otherName, otherKind, () => ({ number, asked: "otherwise" }));
		throw new UnknownWrite(unknownWords(close ? `reopening #${number}` : `closing #${number}`));
	}
	const answer = await step(site, name, kind, () => asked, {
		reprove: true,
		...(after === undefined ? {} : { after: after as StepHooks["after"] }),
		before: async () => {
			// `checkedIssue` gives only an issue whose state GitHub gave as open or closed; vetted before it decides anything.
			const issue = await checkedIssue(site, number);
			await (vet as ((issue: GhIssue) => Promise<void>) | undefined)?.(issue);
			const closed = issue.state.toUpperCase() === "CLOSED";
			return closed === close ? { answer: UNCHANGED_STATE } : undefined;
		},
	});
	return answer === UNCHANGED_STATE ? "unchanged" : "changed";
}

// ---- A finish or a close on a checked list, run again (P4d3 of #1377): evidence only, inert, private, no caller
//
// What a checked finish or close will decide from when its call runs again (a lost answer, a restart): this call's
// own closing comment, exactly, and the issue as it read before this call's effects, from the issue read now and the
// ledger of the commit that decides (`ledgerIn`) alone. The steps, in the flat path's order:
// - the comment (`CLOSING_STEP`, as the flat path's `done`): role "done" for a finish and a close as done, "dropped" for a
//   close as dropped; its record pins the number, the action ("finish" or "close"), who posted it and its words;
// - the status labels off (`checkedLabelsChanged`, the step `labels:closed`): its record pins what it took off;
// - the state (`checkedIssueState`, the step `close`), with its reason, pinning `was`: the open state decided before any
//   of them. Already closed, by a merge's "Fixes #N" among others, it is not closed, and its step is never claimed.
// What each proves, as `closingEvidence` reads it:
// - Nothing claimed: the issue as every read reads it ("fresh").
// - A record is this call's only when it is its step's intent, on this list (its origin) and this call, of this issue,
//   done or pending, not observation-only and eligible to have been sent, asking exactly what is asked now: the action,
//   the role, the words, the caller. An ineligible record, a claim without its record, one asking otherwise, or a
//   later step claimed with no comment claimed before it is "unproven" (record).
// - The comment is left out only when the shared parse proves it this record's, with exactly the text recorded, and no
//   claim of any holder, release, resume, pause or close follows it (a pi² comment, a copy of one, or a summary's words).
//   Edited, its marker changed, copied, missing or ambiguous, or followed by such a claim, it is "unproven" (comment, or
//   after): nothing is restored, since what it ended may have ended anyway since.
// - The state is GitHub's word except where this call's own step made it: closed by its own close, with exactly the
//   reason recorded as GitHub gives it (COMPLETED or NOT_PLANNED, as `look` proves it), the issue reads as the open state
//   the record pinned, its status label put back (closed for another reason, with none, or open again, "unproven",
//   state); a closed issue with no reason, or one other than those two, proves no state, claimed or not; its
//   labels taken off on an issue still open with none, the ones the record took off are put back. Closed by anyone else,
//   a merge before the call or a person after its comment, it reads as GitHub closed it: COMPLETED alone keeps the
//   merge-closed exception (`heldAtClose`), NOT_PLANNED reads dropped and refuses a finish.
// - Who holds it, or held it when it closed, is always the parse's, from the comments GitHub holds and the takes the
//   committed ledger proves: never a holder a record pins, nor the record's `was`, which says only the state. Who may act
//   from that state is the transition's, under the role the owner's check gives in the deciding commit
//   (`checkedTransitionIn`): the holder finishes, the list's lead closes.

const CLOSING_STEP = "done";
const CLOSING_LABELS = "closed";
const OPEN_STATES: ReadonlySet<unknown> = new Set<WorkState>(["open", "in_progress", "waiting", "blocked"]);
/** What is asked: a holder's finish, or a close as done or dropped, with its words; `as` is done for a finish. */
type ClosingAsked = Readonly<{ action: "finish" | "close"; as: "done" | "dropped"; text: string | undefined }>;
/** This call's own on this list: the list's origin, the call's key and its steps' intent ids (`closingOwnOf`). */
type ClosingOwn = Readonly<{ origin: CheckedOrigin; call: string; step: (name: string) => string }>;
/** Which of its steps the call claimed (`CheckedStep.claimed`). */
type ClosingClaims = Readonly<{ comment: boolean; labels: boolean; close: boolean }>;
type ClosingEvidence = Readonly<{ kind: "fresh" | "own"; before: WorkItem }> | Readonly<{ kind: "unproven"; why: "record" | "comment" | "after" | "state" }>;

function closingOwnOf(site: GithubListSite, call: Call): ClosingOwn {
	return { origin: originOf(site), ...keysOf(site, call.api.callId) };
}
const CLAIMING_ROLES = new Set(["take", "release", "resume", "wait", "block", "done", "dropped"]);

/** The status labels' open state before a closing's recorded labels change to `as`, or undefined for any other record. */
function closingLabelsOff(intent: Intent, as: "done" | "dropped"): WorkState | undefined {
	const { want, add, remove } = intent.args;
	if (intent.action !== "issue.labels" || JSON.stringify(want) !== JSON.stringify(labelWant({ state: as, tier: "unchanged", extra: [] }))
		|| !Array.isArray(add) || add.length !== 0 || !Array.isArray(remove) || !remove.every((name) => typeof name === "string")) return undefined;
	const had = remove.filter((name) => Object.hasOwn(STATUS_LABELS, name as string));
	if (had.length === 0) return undefined;
	return had.includes("in progress") ? "in_progress" : had.includes("waiting") ? "waiting" : had.includes("blocked") ? "blocked" : "open";
}

/**
 * The evidence of a checked finish or close run again, as the model above says: this call's own closing comment left
 * out exactly, and the state before its effects, or "unproven" with nothing restored. `own` undefined (the person's own
 * action, whose claims live with its one invocation) reads the issue as it is. Pure: nothing is read, written or checked.
 */
function closingEvidence(issue: GhIssue, intents: Record<string, Intent>, own: ClosingOwn | undefined, by: Who, asked: ClosingAsked, claims: ClosingClaims): ClosingEvidence {
	const unproven = (why: "record" | "comment" | "after" | "state"): ClosingEvidence => ({ kind: "unproven", why });
	const idOf = (name: string) => own?.step(name) ?? "";
	const claimed = (name: string, flag: boolean) => flag || (own !== undefined && Object.hasOwn(intents, idOf(name)));
	const comment = claimed(CLOSING_STEP, claims.comment), labels = claimed(`${LABELS_STEP}${CLOSING_LABELS}`, claims.labels), close = claimed(CLOSE_STEP, claims.close);
	if (own === undefined || (!comment && !labels && !close)) return { kind: "fresh", before: issueItem(issue, intents) };
	if (!comment) return unproven("record");
	const record = (name: string, kind: WriteKind) => {
		const intent = Object.hasOwn(intents, idOf(name)) ? intents[idOf(name)] : undefined;
		return intent !== undefined && intent.id === idOf(name) && intent.action === kind && intent.observationOnly !== true && sameOrigin(intent.origin, own.origin)
			&& !closingDispatchUnavailable(intent) && (intent.state === "done" || intent.state === "pending") && intent.args.call === own.call && intent.args.number === issue.number ? intent : undefined;
	};
	const said = `**${asked.as === "done" ? "Done" : "Dropped"}.**${asked.text?.trim() ? ` ${asked.text}` : ""}`;
	const done = record(CLOSING_STEP, "issue.comment"), body = done?.args.body, writer = whoOf(done?.args.by);
	if (done === undefined || done.args.role !== (asked.as === "done" ? "done" : "dropped") || done.args.action !== asked.action || writer === undefined
		|| JSON.stringify(writer) !== JSON.stringify(whoOf(by)) || typeof body !== "string" || TRAILING_MARKER.exec(body)?.[1] !== done.id || plain(body) !== publicText(said).trim()) return unproven("record");
	const off = labels ? record(`${LABELS_STEP}${CLOSING_LABELS}`, "issue.labels") : undefined;
	const labelled = off === undefined ? undefined : closingLabelsOff(off, asked.as);
	if (labels && labelled === undefined) return unproven("record");
	const shut = close ? record(CLOSE_STEP, "issue.close") : undefined, was = shut?.args.was as Record<string, unknown> | null | undefined;
	if (close && (shut?.args.reason !== (asked.as === "done" ? "completed" : "not planned") || typeof was !== "object" || was === null || Object.keys(was).length !== 1
		|| !OPEN_STATES.has(was.state) || (labelled !== undefined && labelled !== was.state))) return unproven("record");
	// The comment, exactly as recorded, by the shared parse, and nothing that claims or closes after it.
	const comments = issue.comments ?? [], parsed = parseComments(comments, intents, "issue", issue.number);
	const at = parsed.findIndex((row) => row.intent === done);
	if (at < 0 || comments[at]!.body !== body) return unproven("comment");
	if (parsed.slice(at + 1).some((row) => CLAIMING_ROLES.has(row.role ?? (row.copyOf?.args.role as string | undefined) ?? "") || /^\*\*(Done|Dropped)\.\*\*/.test(row.text))) return unproven("after");
	const closed = issue.state.toUpperCase() === "CLOSED", status = (name: string) => Object.hasOwn(STATUS_LABELS, name);
	// A closed issue's reason, as `look` proves a close by it: GitHub's own COMPLETED or NOT_PLANNED, in any case, and
	// nothing else. None, another (DUPLICATE among them) or one not a string proves no state, so nothing is inferred from
	// it: not a claimed close landing, and not the merge-closed exception (#604), which only a positive COMPLETED keeps.
	const reason = closed && typeof issue.stateReason === "string" ? issue.stateReason.toUpperCase() : undefined;
	const closedAs = reason === "COMPLETED" ? "done" : reason === "NOT_PLANNED" ? "dropped" : undefined;
	if (closed && closedAs === undefined) return unproven("state");
	let then: GhIssue = issue;
	if (close) {
		if (!closed || closedAs !== asked.as) return unproven("state");
		const kept = (issue.labels ?? []).filter((label) => !status(label.name));
		then = { ...issue, state: "OPEN", stateReason: null, closedAt: null, labels: [...kept, { name: STATUS_OF[was!.state as WorkState]! }] };
	} else if (labelled !== undefined && !closed && !(issue.labels ?? []).some((label) => status(label.name))) {
		then = { ...issue, labels: [...(issue.labels ?? []), ...(off!.args.remove as string[]).filter(status).map((name) => ({ name }))] };
	}
	return { kind: "own", before: itemOf(then, intents, (_row, index) => index === at) };
}

// ---- Deciding a finish or a close on a checked list (P4d4 of #1377): the read alone, inert, private, no caller
//
// What a checked finish or close decides from before any step of its own is admitted: P4d3's evidence, bound in one
// commit to the call, the caller, the action asked, the issue and the list's committed ledger, under the owner's check.
// Nothing is admitted, written, staged or published, and nothing is restored from what does not prove itself.
// - Shapes, then the owner's role, before any read: a finish is an agent's, as the table's holder; a close, as done or
//   dropped, the list's lead's or the person's (`checkedOwnerRow`), so an agent not the lead closes and reads nothing.
// - The call's claims are its task's own (`GithubCall`), pinned as `checkedRun` pins them: claimed by another call of
//   the task or on another binding, the list refuses; a step of another action (a note, a wait's labels, a reopen, a
//   label made, which a closing never makes) stops unconfirmed. Both before the issue is read and again as it decides.
// - The issue is read whole and exact (`checkedIssue`); one commit then decides: the claims again, the evidence
//   (`closingEvidence`) under that commit's ledger (`ledgerIn`) and this call's own ids (`closingOwnOf`), and the
//   transition under the role the owner's check gives there (`checkedTransitionIn`).
// - Fails closed. Unproven evidence stops unconfirmed. A closed issue whose reason GitHub gave as neither COMPLETED nor
//   NOT_PLANNED decides nothing either, claimed or not: P4d3 reads such an issue fresh as every read does, which takes
//   no reason, or one it does not know, as done and so as held at close; here the merge-closed exception
//   (`heldAtClose`) is granted only on a positive COMPLETED, never on a reason missing, unknown, malformed or DUPLICATE.

const CLOSING_STEPS = [[CLOSING_STEP, "issue.comment", "comment"], [`${LABELS_STEP}${CLOSING_LABELS}`, "issue.labels", "labels"], [CLOSE_STEP, "issue.close", "close"]] as const;
const CLOSING_KINDS: Readonly<Record<string, WriteKind>> = Object.freeze(Object.fromEntries(CLOSING_STEPS));

/** Recognize pre-fence local refusals without changing the flat path or other checked steps. */
function isClosingIntent(intent: Intent): boolean {
	const { call, action, was } = intent.args;
	if (intent.origin === undefined || typeof call !== "string") return false;
	if (intent.action === "issue.comment" && action !== "finish" && action !== "close") return false;
	if (intent.action === "issue.close" && was === undefined) return false;
	return CLOSING_STEPS.some(([name, kind]) => intent.action === kind && intent.id === stepKeyOf(call, name));
}

function closingDispatchDenied(intents: Record<string, Intent>, own: ClosingOwn): boolean {
	return CLOSING_STEPS.some(([name]) => {
		const id = own.step(name), intent = Object.hasOwn(intents, id) ? intents[id] : undefined;
		return intent !== undefined && sameOrigin(intent.origin, own.origin) && closingDispatchUnavailable(intent);
	});
}

/** What a checked closing decided from: its evidence's kind, the item before its effects, and the steps it had claimed. */
type ClosingDecision = Readonly<{ kind: "fresh" | "own"; before: WorkItem; claims: ClosingClaims }>;

/** This call's claims of a closing's steps, read in this commit as `checkedRun` pins them; anything else refuses or stops. */
async function closingClaimsIn(tx: Tx, site: GithubListSite, call: Call | undefined, id: number): Promise<ClosingClaims> {
	checkedFolder((await checkListBindingIn(tx, site)).cwd);
	if (call === undefined) return { comment: false, labels: false, close: false };
	const claims = await tx.doc(GithubCall, call.api.taskId), steps = claims.steps;
	if ((claims.call !== "" && claims.call !== call.api.callId) || (claims.site !== "" && claims.site !== callSiteOf(site))) throw new GithubListRefusal(site.target.list);
	for (const [name, kind] of Object.entries(steps)) {
		if (!Object.hasOwn(CLOSING_KINDS, name)) throw new UnknownWrite(unknownWords(`${STEP_WORDS[kind] ?? "changing"} #${id}`));
		if (CLOSING_KINDS[name] !== kind) throw new GithubListRefusal(site.target.list);
	}
	return { comment: Object.hasOwn(steps, CLOSING_STEP), labels: Object.hasOwn(steps, `${LABELS_STEP}${CLOSING_LABELS}`), close: Object.hasOwn(steps, CLOSE_STEP) };
}

/** Whether a closed issue's reason is one that proves its state: GitHub's own COMPLETED or NOT_PLANNED, in any case. */
function closedUnproven(issue: GhIssue): boolean {
	if (issue.state.toUpperCase() !== "CLOSED") return false;
	const reason = typeof issue.stateReason === "string" ? issue.stateReason.toUpperCase() : undefined;
	return reason !== "COMPLETED" && reason !== "NOT_PLANNED";
}

/** What a closing asks, read once from what was given and frozen, or refused for a shape no closing has. */
function closingAskedOf(asked: unknown): ClosingAsked {
	const given = (typeof asked === "object" && asked !== null ? asked : {}) as Record<string, unknown>;
	const { action, as, text } = given;
	if ((action !== "finish" && action !== "close") || (as !== "done" && as !== "dropped") || (action === "finish" && as !== "done") || (text !== undefined && typeof text !== "string")) {
		throw new TypeError("A closing finishes as done, or closes as done or dropped.");
	}
	return Object.freeze({ action, as, text });
}

function checkedClosingActor(action: ClosingAsked["action"], by: Who): void {
	// The table's own row: a finish is its holder's, and the person holds nothing.
	if (action === "finish" && by.kind !== "agent") throw new Error("The person cannot use finish. Ask the agent holding the work, or use release or close.");
}

/**
 * The deciding read of a checked finish or close (P4d4), as the model above says: what `asked` is checked from, with
 * this call's own steps undone exactly, or a refusal. Read only: it reads the issue once and writes nothing.
 */
async function checkedClosingRead(site: GithubListSite, id: number | null, by: Who, asked: ClosingAsked, writing: GithubListWriting): Promise<ClosingDecision> {
	if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw unknownItem(Number(id));
	const wanted = closingAskedOf(asked), { action } = wanted;
	checkedClosingActor(action, by);
	const call = writing.call;
	const lead = await commit((tx) => checkedRoleIn(tx, site, writing));
	checkedOwnerRow(lead, by, action);
	const own = call === undefined ? undefined : closingOwnOf(site, call);
	const doubt = new UnknownWrite(unknownWords(`${action === "finish" ? "finishing" : "closing"} #${id}`));
	await commit(async (tx) => {
		await closingClaimsIn(tx, site, call, id);
		if (own !== undefined && closingDispatchDenied(entryOf(await githubIn(tx), site)?.intents ?? {}, own)) throw doubt;
	});
	const issue = await checkedIssue(site, id);
	return commit(async (tx) => {
		const claims = await closingClaimsIn(tx, site, call, id);
		// Whose each comment is, and which records are this call's, is this commit's own ledger's word, never the mirror's.
		const intents = (await ledgerIn(tx, site)).intents;
		// Before the evidence, whose fresh read would take such an issue as done: claimed by this call (as `closingEvidence`
		// counts a claim), what GitHub took of it is in doubt; claimed by none, the issue decides nothing.
		if (closedUnproven(issue)) {
			const claimed = claims.comment || claims.labels || claims.close || (own !== undefined && Object.keys(CLOSING_KINDS).some((name) => Object.hasOwn(intents, own.step(name))));
			throw claimed ? doubt : new Error(`#${id} was closed on GitHub for a reason pi² cannot read. Show it to see where it stands.`);
		}
		const found = closingEvidence(issue, intents, own, by, wanted, claims);
		if (found.kind === "unproven") throw doubt;
		await checkedTransitionIn(tx, site, writing, found.before, action, by, agentName);
		return Object.freeze({ kind: found.kind, before: copy(found.before), claims: Object.freeze({ ...claims }) });
	});
}

// ---- A finish or a close on a checked list, its first step (P4d5 of #1377): the closing comment alone, inert, private, no caller
//
// The flat path's first step of a finish or a close, and nothing after it: no labels, no close, no staging, no receipt,
// and no backend action, which still refuses both. The steps after it are a later piece's, through the step this answers.
// - Decided by P4d4 first (`checkedClosingRead`): the shapes, the owner's role, the call's claims, the issue read once
//   and the transition, all before anything is admitted. What it refuses or cannot prove is refused here as it said it.
// - One step of `checkedRun`, `CLOSING_STEP` as an `issue.comment`, pinned to this call and the list's binding: its
//   record is exactly what P4d3 reads back as this call's (the number, the role "done" or "dropped", the action "finish"
//   or "close", who posts it, and the flat path's words, "**Done.**" or "**Dropped.**" with the text), from a copy of
//   what was asked made before any check, so nothing changed meanwhile reaches it.
// - Authority. The owner's role is checked live again in the step's first admission and in its dispatch's last guard,
//   from the item P4d4 decided, never from P4d4's own proof. A step claimed already is only observed through its own
//   record, never sent again; a record or comment in doubt stops at P4d4 unconfirmed, with nothing sent.
// - What it answers is a seam for what follows: the decision, the claims with the comment's, and this invocation's step,
//   through which every later step reproves the role live in its own admission and dispatch, so no earlier proof of
//   this invocation stands in for one.
// - Once the comment was claimed or sent, a failure says what GitHub may hold in fixed words alone (`pausedPartly`).

/** What a checked closing's comment answers: P4d4's decision, its claims with the comment's, and the step to go on with. */
type ClosingCommented = Readonly<{ kind: "fresh" | "own"; before: WorkItem; claims: ClosingClaims; step: CheckedStep }>;

/** The closing comment of a checked finish or close (P4d5), as the model above says, and nothing after it. */
async function checkedClosingComment(site: GithubListSite, id: number | null, by: Who, asked: ClosingAsked, writing: GithubListWriting, invocation?: string): Promise<ClosingCommented> {
	// What was asked and who asks, copied once before any check: the decision and the words are made from this alone.
	const given = (typeof asked === "object" && asked !== null ? asked : {}) as Record<string, unknown>;
	const wanted = Object.freeze({ action: given.action, as: given.as, text: given.text }) as ClosingAsked, who = copy(by);
	const call = writing.call;
	let before: WorkItem | undefined;
	const step = checkedRun(call, async (tx) => {
		if (before === undefined) throw new GithubListRefusal(site.target.list);
		await checkedTransitionIn(tx, site, writing, before, wanted.action, who, agentName);
	}, invocation, { closing: true });
	let touched = false, posted = false;
	try {
		const decision = await checkedClosingRead(site, id, who, wanted, writing);
		touched = decision.claims.comment;
		before = copy(decision.before);
		const number = decision.before.id, said = `**${wanted.as === "done" ? "Done" : "Dropped"}.**${wanted.text?.trim() ? ` ${wanted.text}` : ""}`;
		await step(site, CLOSING_STEP, "issue.comment", (intent) => ({ number, role: wanted.as, action: wanted.action, by: copy(who), body: compose(site.target.project, who, said, intent), summary: `commenting on #${number}` }), {
			after: async (outcome) => {
				touched = true;
				if ("error" in outcome) throw outcome.error;
				posted = true;
				return outcome.result;
			},
		});
		// Every later step reproves the role live, whatever it asks: none leans on this invocation's earlier proof.
		const reproving: StepCall = (at, name, kind, args, hooks) => step(at, name, kind, args, { ...hooks, reprove: true });
		return Object.freeze({ kind: decision.kind, before: copy(decision.before), claims: Object.freeze({ ...decision.claims, comment: true }), step: Object.assign(reproving, { claimed: step.claimed }) });
	} catch (error) {
		throw pausedPartly(error, site.target.list, Number(id), { touched, posted, claimed: false, changed: false }, "the closing comment");
	}
}

// ---- A finish or a close on a checked list, its status labels (P4d6 of #1377): inert, private, no caller
//
// The flat path's second step of a finish or a close, after its comment and nothing after it: no close, no staging, no
// receipt, and no backend action, which still refuses both.
// - After the comment alone. P4d5 (`checkedClosingComment`) decides and posts or observes the comment first, from one
//   copy of what was asked and who asks, made before any check; anything it refuses is refused as it said it. Only once
//   GitHub confirmed the comment are the labels looked at, through the step P4d5 answers, so every admission and
//   dispatch proves the owner's role and the list's binding again, live, and the issue's number is the one P4d5 bound.
// - The status labels alone (`checkedLabelsChanged`, the step `labels:closed`), asked as P4d3 reads them back: the
//   state done or dropped, as asked, the tier unchanged, nothing extra. A closed state has no status label, so nothing
//   is added and no label is ever made; the tier, `agent` and every name pi² does not keep stay as they are.
// - A new change is vetted on the very read it is decided from, before any no-op or delta (`vet`), in one commit under
//   that commit's ledger (`ledgerIn`): this call's own comment, exactly as recorded, and nothing claiming after it
//   (`closingEvidence`, with the comment claimed); the item before it as P4d5 decided it, the same state and holder; or,
//   closed since, closed as asked, never for another reason or one GitHub gave as neither. A call proves its comment by
//   its own ids (`closingOwnOf`); the person's action, which has no task, by the ids its one invocation recorded the
//   comment under, read back through its own step, never a call or a task made up for it. Anything else stops with
//   nothing admitted.
// - Claimed already, the change is only observed through its record, never sent again (P4c3); a closing whose close was
//   claimed with no labels claimed found them as asked then, so no labels step runs after its state.
// - Once the comment is confirmed, a failure says what GitHub may hold of the labels, in fixed words alone (`closedPartly`).

/** What a checked closing's labels answer: P4d5's, the labels' outcome, and the step to go on with. */
type ClosingUnlabelled = Readonly<{ kind: "fresh" | "own"; before: WorkItem; claims: ClosingClaims; labels: "changed" | "unchanged"; step: CheckedStep }>;

/** This invocation's own closing steps' ids: a call's by its own ids, the person's by the key its one invocation recorded its comment under. */
async function closingOwnFor(step: CheckedStep, site: GithubListSite, call: Call | undefined, doubt: () => Error): Promise<ClosingOwn> {
	if (call !== undefined) return closingOwnOf(site, call);
	const key = (await step.claimed(site, CLOSING_STEP, "issue.comment")).intent?.args.call;
	if (typeof key !== "string") throw doubt();
	return { origin: originOf(site), call: key, step: (name: string) => stepKeyOf(key, name) };
}

/** The status labels of a checked finish or close taken off (P4d6), after its comment, as the model above says, and nothing after them. */
async function checkedClosingLabels(site: GithubListSite, id: number | null, by: Who, asked: ClosingAsked, writing: GithubListWriting, invocation?: string): Promise<ClosingUnlabelled> {
	const given = (typeof asked === "object" && asked !== null ? asked : {}) as Record<string, unknown>;
	const wanted = Object.freeze({ action: given.action, as: given.as, text: given.text }) as ClosingAsked, who = copy(by);
	const call = writing.call;
	const commented = await checkedClosingComment(site, id, who, wanted, writing, invocation);
	const decided = copy(commented.before), number = decided.id;
	let labels: Held = commented.claims.labels ? "may" : "none";
	const answer = (outcome: "changed" | "unchanged") => Object.freeze({ kind: commented.kind, before: copy(decided), claims: Object.freeze({ ...commented.claims, labels: commented.claims.labels || outcome === "changed" }), labels: outcome, step: commented.step });
	try {
		if (commented.claims.close && !commented.claims.labels) return answer("unchanged");
		const doubt = () => new UnknownWrite(unknownWords(`${wanted.action === "finish" ? "finishing" : "closing"} #${number}`));
		const own = await closingOwnFor(commented.step, site, call, doubt);
		const vet = (issue: GhIssue) => commit(async (tx) => {
			const claims = await closingClaimsIn(tx, site, call, number);
			if (claims.labels || claims.close) throw doubt();
			// Whose each comment is, and which records are this call's, is this commit's own ledger's word, never the mirror's.
			const found = closingEvidence(issue, (await ledgerIn(tx, site)).intents, own, who, wanted, { ...claims, comment: true });
			if (found.kind !== "own") throw doubt();
			const now = found.before, closed = issue.state.toUpperCase() === "CLOSED";
			const same = now.state === decided.state && JSON.stringify([now.takenBy, now.heldAtClose ?? null]) === JSON.stringify([decided.takenBy, decided.heldAtClose ?? null]);
			if (!same && !(closed && now.state === wanted.as)) throw new Error(`#${number} changed on GitHub after its closing comment.`);
		});
		const told: StepHooks["after"] = async (outcome) => {
			if (!("error" in outcome)) {
				labels = "took";
				return outcome.result;
			}
			if (outcome.observed || !(outcome.error instanceof GhError && outcome.error.kind === "refused")) labels = "may";
			throw outcome.error;
		};
		return answer(await checkedLabelsChanged(commented.step, site, CLOSING_LABELS, number, { state: wanted.as, tier: "unchanged", extra: [] }, told, vet));
	} catch (error) {
		throw closedPartly(error, site.target.list, number, labels);
	}
}

/**
 * A refusal once GitHub took a closing's comment, told so in fixed words, as `reopenedPartly` tells a reopen's: a list
 * bound otherwise stays that refusal, a write pi² could not tell stays unconfirmed, each with the words after its own,
 * and anything else gives the fixed words alone, none of what failed. `close` "already": every step went through, and
 * the issue was closed before this call's close, which it never sent (a merge's, #604).
 */
function closedPartly(error: unknown, list: string, id: number, labels: Held, close?: Held | "already"): unknown {
	const words = close === "took" ? `GitHub took the closing comment on #${id} and closed it, but pi² could not record it.`
		: close === "already" ? `GitHub took the closing comment${labels === "took" ? " and the labels" : ""} on #${id}, but pi² could not record it.`
		: close === "may" ? `GitHub took the closing comment on #${id}, and may have closed it already.`
		: close === "none" ? `GitHub took the closing comment${labels === "took" ? " and the labels" : ""} on #${id}, but pi² did not close it.`
		: labels === "none" ? `GitHub took the closing comment on #${id}, but pi² did not change its labels.`
		: labels === "may" ? `GitHub took the closing comment on #${id}, and may have taken its labels already.` : `GitHub took the closing comment and the labels on #${id}, but pi² could not record it.`;
	const said = `${words} Check the issue before trying again.`;
	if (error instanceof GithubListRefusal) {
		const refusal = new GithubListRefusal(list);
		refusal.message = `${refusal.message} ${said}`;
		return refusal;
	}
	if (error instanceof UnknownWrite) return new UnknownWrite(`${error.message} ${said}`, { cause: error });
	return new Error(said);
}

// ---- A finish or a close on a checked list, its state (P4d7 of #1377): inert, private, no caller
//
// The flat path's last step of a finish or a close, after its comment and its labels, and nothing after it: no staging,
// no receipt, and no backend action, which still refuses both.
// - After the labels alone. P4d6 (`checkedClosingLabels`) decides, posts or observes the comment and the labels first,
//   from one copy of what was asked and who asks, made here before any check and passed on unchanged; anything it
//   refuses is refused as it said it. The issue's number is the one the decision bound, and the step every admission and
//   dispatch goes through is the one P4d5 answers, which proves the owner's role and the list's binding again, live.
// - The state alone (`checkedIssueState`, the step `close`), with the reason asked (completed for done, not planned for
//   dropped) and `was` alone beside it: the open state decided, as P4d3 reads it back. Nothing the caller keeps can stand
//   for the number or the reason.
// - The very read the state is decided from is vetted before any no-op or send (`vet`), in one commit under that
//   commit's ledger (`ledgerIn`) and the owner's check again (`checkedTransitionIn`): this call's own comment exactly,
//   with its labels as recorded and nothing claiming after them (`closingEvidence`); no status label on the issue, so
//   none came back after the labels' step; and either the same open state and holder as decided, which alone sends the
//   close once, or the issue closed already exactly as asked (COMPLETED for done, NOT_PLANNED for dropped), which sends
//   nothing: never a close twice, never for another reason or one GitHub gave as neither, and never a close of an issue
//   decided closed (a merge's, #604) and reopened since. Anything else stops with nothing admitted.
// - Claimed already, the close is only observed through its record, never sent again (P4d1), whatever the issue reads.
// - A failure says what GitHub may hold in fixed words alone (`closedPartly`): the comment and labels it took, and the close.

/** What a checked closing's state answers: P4d6's, the state's outcome, and the step a later piece goes on with. */
type ClosingClosed = Readonly<{ kind: "fresh" | "own"; before: WorkItem; claims: ClosingClaims; labels: "changed" | "unchanged"; state: "changed" | "unchanged"; step: CheckedStep }>;

/** The state of a checked finish or close (P4d7), after its comment and labels, as the model above says, and nothing after it. */
async function checkedClosingState(site: GithubListSite, id: number | null, by: Who, asked: ClosingAsked, writing: GithubListWriting, invocation?: string): Promise<ClosingClosed> {
	// What was asked and who asks, copied once before any check, and the same copies all the way through.
	const given = (typeof asked === "object" && asked !== null ? asked : {}) as Record<string, unknown>;
	const wanted = Object.freeze({ action: given.action, as: given.as, text: given.text }) as ClosingAsked, who = Object.freeze(copy(by));
	const call = writing.call;
	const unlabelled = await checkedClosingLabels(site, id, who, wanted, writing, invocation);
	const decided = Object.freeze(copy(unlabelled.before)), number = decided.id, labels: Held = unlabelled.labels === "changed" ? "took" : "none";
	let close: Held = unlabelled.claims.close ? "may" : "none";
	const answer = (outcome: "changed" | "unchanged") => Object.freeze({ kind: unlabelled.kind, before: copy(decided), claims: Object.freeze({ ...unlabelled.claims, close: unlabelled.claims.close || outcome === "changed" }),
		labels: unlabelled.labels, state: outcome, step: unlabelled.step });
	try {
		const doubt = () => new UnknownWrite(unknownWords(`${wanted.action === "finish" ? "finishing" : "closing"} #${number}`));
		if (number !== id) throw doubt();
		const own = await closingOwnFor(unlabelled.step, site, call, doubt);
		const vet = (issue: GhIssue) => commit(async (tx) => {
			const claims = await closingClaimsIn(tx, site, call, number);
			// The labels as this invocation left them: a call's by its task's claims, the person's by what its one invocation did.
			if (claims.close || (call !== undefined && (!claims.comment || claims.labels !== unlabelled.claims.labels))) throw doubt();
			const found = closingEvidence(issue, (await ledgerIn(tx, site)).intents, own, who, wanted, { comment: true, labels: unlabelled.claims.labels, close: false });
			if (found.kind !== "own") throw doubt();
			const now = found.before, closed = issue.state.toUpperCase() === "CLOSED", names = checkedLabelNames(issue.labels);
			if (names === undefined) throw new GhOutputError("GitHub did not give the issue's labels whole: pi² closes it only when it can read them all.");
			const same = OPEN_STATES.has(decided.state) && now.state === decided.state
				&& JSON.stringify([now.takenBy, now.heldAtClose ?? null]) === JSON.stringify([decided.takenBy, decided.heldAtClose ?? null]);
			if (names.some((name) => Object.hasOwn(STATUS_LABELS, name)) || (closed ? now.state !== wanted.as : !same)) throw new Error(`#${number} changed on GitHub after its closing comment.`);
			// The owner's role again, from the item decided, before a no-op is answered as well as before a send.
			await checkedTransitionIn(tx, site, writing, decided, wanted.action, who, agentName);
		});
		const told: StepHooks["after"] = async (outcome) => {
			if (!("error" in outcome)) {
				close = "took";
				return outcome.result;
			}
			if (outcome.observed || !(outcome.error instanceof GhError && outcome.error.kind === "refused")) close = "may";
			throw outcome.error;
		};
		// `was` alone: the open state decided, as P4d3 reads it back; a closed one is never sent, as the vet makes sure.
		const state = await checkedIssueState(unlabelled.step, site, number, wanted.as === "done" ? "completed" : "not planned", { was: { state: decided.state }, after: told, vet });
		return answer(state);
	} catch (error) {
		throw closedPartly(error, site.target.list, number, labels, close);
	}
}

// ---- A finish or a close on a checked list, done (P4d8–P4d10 of #1377): private backend only, no live caller
//
// The checked backend's finish and close call this under its writing contract, and nowhere else dispatches them.
// - What was asked and who asks are read once and frozen before any check (`closingAskedOf`), and passed on unchanged;
//   the item decided is frozen as P4d7 answers it, and the item staged is made from it alone.
// - A task's call that answered already is given its own receipt of this exact list and item (`checkedReceipt`), after
//   the action's current access, exact stored binding and original invocation are checked, with no command to GitHub.
//   Otherwise P4d7 decides and posts or observes every step; its refusals say what GitHub may hold, never twice.
// - Success only from what the steps prove. Decided open, closed by this call's own close ("changed"). Decided closed,
//   a finish of an issue closed as completed before it, the merge-closed exception (#604): no close is sent
//   ("unchanged"), the time it closed stays GitHub's, and the holder's summary is its result. Decided open and found
//   closed at the state's step, even exactly as asked, it was closed by someone else, and the exact reason proves
//   nothing of who: nothing is staged, and it is never answered as closed by pi².
// - Staged once, with the call's receipt, in one commit (`checkedAppliedIn`) that first proves again the call's claims
//   pinned to this binding (`closingClaimsIn`) and the transition from the item decided, under the owner's role as it
//   is now (`checkedTransitionIn`): a role narrowed or a list bound otherwise since stages nothing. The item is the
//   table's transition of the item decided; its result is the summary as GitHub reads it back (`issueItem`), once,
//   never with the "**Done.**" before it, and never as a note. A staging refused rolls back whole: the call run again
//   observes every step, sends nothing, and stages then; the person's new attempt decides afresh from the closed issue.
// - After the effects, a failure says what GitHub holds in fixed words alone (`closedPartly`), none of what failed.

/** A checked finish or close (P4d8): its steps by P4d7, then staged and answered once, as the model above says. */
async function checkedClosingDone(site: GithubListSite, id: number | null, by: Who, asked: unknown, writing: GithubListWriting): Promise<WorkItem> {
	if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw unknownItem(Number(id));
	// What was asked and who asks, copied once before any check, and the same copies all the way through.
	const wanted = closingAskedOf(asked), who: Who = Object.freeze(copy(by));
	const call = writing.call, access: CheckedStateAccess = { action: wanted.action, by: who, invocation: checkedStateKey(id, wanted.action, who, wanted.text, wanted.as) };
	const lead = await commit((tx) => checkedRoleIn(tx, site, writing));
	checkedClosingActor(wanted.action, who);
	checkedOwnerRow(lead, who, wanted.action);
	if (call !== undefined) {
		const kept = await checkedReceipt(site, call, id, { writing, access });
		if (kept !== undefined) return kept;
	}
	const closed = await checkedClosingState(site, id, who, wanted, writing, access.invocation);
	const decided: WorkItem = Object.freeze(copy(closed.before)), number = decided.id, open = OPEN_STATES.has(decided.state);
	const labels: Held = closed.labels === "changed" ? "took" : "none", close = closed.state === "changed" ? "took" : open ? "none" : "already";
	try {
		if (number !== id || (closed.state === "changed" && !open)) throw new UnknownWrite(unknownWords(`${wanted.action === "finish" ? "finishing" : "closing"} #${number}`));
		if (closed.state === "unchanged" && open) throw new Error(`#${number} was closed on GitHub meanwhile, and not by pi². Show it to see where it stands.`);
		// The summary as GitHub reads it back from the comment posted (`issueItem`): once, without "**Done.**" before it.
		const summary = wanted.as === "done" && wanted.text?.trim() ? publicText(wanted.text).trim() : undefined;
		const item = workTransition(decided, number, wanted.action, who, { as: wanted.as, ...(summary === undefined ? {} : { text: summary }) }, Date.now());
		// Closed before this call, by a merge or by hand: when is GitHub's, as nothing of this call closed it.
		if (!open) item.closedAt = decided.closedAt;
		const doubt = () => new UnknownWrite(unknownWords(`${wanted.action === "finish" ? "finishing" : "closing"} #${number}`));
		const own = await closingOwnFor(closed.step, site, call, doubt);
		const won = await commit(async (tx) => {
			const claims = await closingClaimsIn(tx, site, call, number);
			await checkedTransitionIn(tx, site, writing, decided, wanted.action, who, agentName);
			const entry = entryOf(await githubIn(tx), site);
			if (CLOSING_STEPS.some(([name, kind, flag]) => {
				const intent = intentOf(entry, site, own.step(name));
				if (intent === undefined) return closed.claims[flag] || claims[flag];
				return closingDispatchUnavailable(intent) || intent.observationOnly || intent.action !== kind || intent.args.call !== own.call || intent.args.number !== number;
			})) throw doubt();
			return checkedAppliedIn(tx, site, writing, { before: decided, item }, { item }, access);
		}, call);
		await readCheckedSoon(site);
		return copy(won ?? item);
	} catch (error) {
		throw closedPartly(error, site.target.list, number, labels, close);
	}
}

// ---- A checked take or assignment's own claim (P4e1 of #1377): evidence alone, no sender or caller

const CLAIM_STEP = "claim";
type ClaimIdentity = Readonly<{ site: GithubListSite; call: string; number: number; by: Who; action: "take" | "assign" }>;
type ClaimIssue = Readonly<Pick<GhIssue, "number" | "url"> & { comments?: readonly Readonly<GhComment>[] }>;
type ClaimEvidence = Readonly<{ kind: "unproven"; why: "record" | "comment" }> | Readonly<{ kind: "own"; index: number; url: string }>;

/**
 * Locate this invocation's own take comment on a fresh `checkedIssue`, from the deciding commit's `ledgerIn`. The
 * claim record must pin the exact call binding (`callSiteOf`), not just its ledger's origin. Admission alone proves
 * nothing: the last guard must have committed dispatch eligibility, and the issue must show the comment itself.
 * `index` is its position in the supplied read, not proof that the read is complete or in order, or that it holds.
 */
function checkedClaimEvidence(issue: ClaimIssue, ledger: ListingLedger, expected: ClaimIdentity): ClaimEvidence {
	const { site, call, number, by, action } = expected;
	const id = stepKeyOf(call, CLAIM_STEP), origin = originOf(site);
	const intent = Object.hasOwn(ledger.intents, id) ? ledger.intents[id] : undefined;
	const address = itemAddress(issue.url), actor = whoOf(by), writer = whoOf(intent?.args.by);
	if (issue.number !== number || address?.kind !== "issue" || address.number !== number || !sameRepository(address, site.repository)
		|| !sameOrigin(ledger.origin, origin) || intent?.id !== id || !sameOrigin(intent.origin, origin)
		|| intent.action !== "issue.comment" || intent.args.role !== "take" || intent.args.action !== action
		|| intent.args.site !== callSiteOf(site) || intent.args.call !== call || intent.args.number !== number
		|| actor === undefined || (action === "take" && actor.kind !== "agent") || JSON.stringify(writer) !== JSON.stringify(actor)
		|| intent.dispatchEligible !== true || intent.dispatchRefused === true || intent.observationOnly === true
		|| (intent.state !== "done" && intent.state !== "pending" && intent.state !== "unknown")) {
		return { kind: "unproven", why: "record" };
	}
	const body = intent.args.body, recorded = (intent.result as { url?: unknown } | null | undefined)?.url;
	if (typeof body !== "string" || TRAILING_MARKER.exec(body)?.[1] !== id || (recorded !== undefined && (typeof recorded !== "string" || recorded === ""))) {
		return { kind: "unproven", why: "record" };
	}
	const comments = issue.comments;
	if (!Array.isArray(comments) || comments.some((row) => typeof row?.body !== "string")) return { kind: "unproven", why: "comment" };
	const text = normalText(body);
	// Even at a proved address, an edited claim is not evidence of the exact comment we sent. Without an address,
	// count all exact texts: another intent proving one of the copies must not hide that copy from the count.
	const candidates = comments.filter(recorded === undefined ? (row) => normalText(row.body!) === text
		: (row) => typeof row.url === "string" && commentId(row.url) === commentId(recorded));
	if (candidates.length !== 1 || normalText(candidates[0]!.body!) !== text) return { kind: "unproven", why: "comment" };
	const index = parseComments(comments, ledger.intents, "issue", number).findIndex((row) => row.intent === intent);
	const url = comments[index]?.url;
	return typeof url === "string" && url !== "" ? { kind: "own", index, url } : { kind: "unproven", why: "comment" };
}

// ---- A checked claim's race (P4e2 and P4e4 of #1377): pure, a decoder and no reader or sender

// Neither `checkedIssue` nor a `gh issue view` array that happens to pass the race's shape checks attests completeness
// or order. The bounded GraphQL decoder below attests only the strictly ordered case, not order within a timestamp.
type ClaimRaceRead = Readonly<{ kind: "complete-ordered"; issue: ClaimIssue & Readonly<{ state: string; comments: readonly Readonly<GhComment>[] }> }>;
type ClaimRacePins = Readonly<{ repositoryNodeId: string; issueNodeId: string }>;
type ClaimRaceLocation = Readonly<{ repository: Readonly<Repository>; number: number }>;
type ClaimRaceReadTarget = ClaimRaceLocation & Partial<ClaimRacePins>;
// The decoder carries the IDs it verified. A plain copy of the shape is not proof of completeness or of those IDs.
declare const claimProof: unique symbol;
type ClaimProof = Readonly<{ [claimProof]: true }>;
const provedClaims = new WeakSet<object>();
function provedClaimValue<T extends object>(value: T): Readonly<T> & ClaimProof {
	provedClaims.add(value);
	return Object.freeze(value) as Readonly<T> & ClaimProof;
}
type PinnedClaimRaceRead = ClaimRaceRead & Readonly<{ pins: ClaimRacePins }> & ClaimProof;
type ClaimHolder = Readonly<NonNullable<Parsed["holder"]>>;
// Both fields are pinned outside the ledger: the assigned agent and its exact holder (null before start), and the
// URLs this invocation originally saw. Neither can be reconstructed from the new read or inferred from a parent chat.
type ClaimRaceIdentity = ClaimIdentity & Readonly<{ holder: ClaimHolder; seen: readonly string[] }>;
type RaceClaim = Readonly<{ url: string; holder: ClaimHolder }>;
type ClaimRace = Readonly<
	| { kind: "unproven" }
	| { kind: "own" | "rival"; claim: RaceClaim; winner: RaceClaim }
	| { kind: "defensive-rival"; claim: RaceClaim; winner: RaceClaim; rival: RaceClaim }
>;
const UNPROVEN_CLAIM_RACE = Object.freeze({ kind: "unproven" } as const);

function claimHolder(value: unknown): value is ClaimHolder {
	const holder = value as Partial<ClaimHolder> | null | undefined;
	return typeof holder?.agentId === "string" && holder.agentId !== "" && (holder.conversationId === null
		|| (typeof holder.conversationId === "number" && Number.isSafeInteger(holder.conversationId) && holder.conversationId > 0));
}

function claimCommentAddress(url: unknown) {
	if (typeof url !== "string") return undefined;
	const match = /#issuecomment-([1-9]\d*)$/.exec(url);
	const item = match === null ? null : itemAddress(url.slice(0, match.index));
	return match !== null && item?.kind === "issue" ? { ...item, id: match[1]! } : undefined;
}

function claimWireRecord(value: unknown): Record<string, unknown> | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : undefined;
}

function claimNodeId(value: unknown): value is string {
	// IDs are opaque: require a nonempty token, not a prefix, encoding or numeric conversion.
	return typeof value === "string" && /^[^\s\x00-\x1f\x7f]+$/.test(value);
}

function validClaimRaceLocation({ repository, number }: ClaimRaceLocation): boolean {
	return Number.isInteger(number) && number > 0 && number <= 0x7fff_ffff // GraphQL Int, not any safe JS integer.
		&& /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repoName(repository)) && repository.name !== "." && repository.name !== "..";
}

function validClaimRaceTarget(target: ClaimRaceReadTarget): target is ClaimRaceReadTarget & ClaimRacePins {
	const { repositoryNodeId, issueNodeId } = target;
	return validClaimRaceLocation(target) && claimNodeId(repositoryNodeId) && claimNodeId(issueNodeId) && repositoryNodeId !== issueNodeId;
}

const claimRaceIssueUrl = (repository: Repository, number: number) => `https://github.com/${repoName(repository)}/issues/${number}`;

function claimCreationTime(value: unknown): number {
	if (typeof value !== "string") return NaN;
	const fields = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/.exec(value);
	if (fields === null) return NaN;
	const at = Date.parse(value);
	// Date.parse can roll an impossible calendar date into the next month. Reject rather than normalize it.
	return Number.isFinite(at) && new Date(at).toISOString() === `${fields[1]}.${(fields[2] ?? "").padEnd(3, "0")}Z` ? at : NaN;
}

/**
 * P4e4: decode one parsed GraphQL response, with no aliases. `repository` selects `__typename id nameWithOwner`
 * and `issue(number:)` selects `__typename id number url state` and `comments(first:100) { totalCount
 * pageInfo { hasNextPage hasPreviousPage } nodes { id url body createdAt } }`. Both target IDs must already be pinned.
 * A full page can count if the connection explicitly ends there. Missing pages, equal times, or times outside
 * UTC seconds/millisecond precision prove nothing: never fill in rows, sort or break ties with IDs or URLs.
 * This only describes the visible connection in this response, not hidden/deleted comments, later continuity of
 * identity or visibility, or whether any write is safe. Nothing sends that query yet.
 */
function decodeClaimRaceRead(wire: unknown, target: ClaimRaceReadTarget): PinnedClaimRaceRead | undefined {
	if (!validClaimRaceTarget(target)) return undefined;
	const { repository, number, repositoryNodeId, issueNodeId } = target;
	const nameWithOwner = repoName(repository);

	const reply = claimWireRecord(wire);
	if (reply === undefined || (Object.hasOwn(reply, "errors") && (!Array.isArray(reply.errors) || reply.errors.length !== 0))) return undefined;
	const repo = claimWireRecord(claimWireRecord(reply.data)?.repository);
	if (repo?.__typename !== "Repository" || repo.nameWithOwner !== nameWithOwner || repo.id !== repositoryNodeId) return undefined;
	const issue = claimWireRecord(repo.issue), issueUrl = claimRaceIssueUrl(repository, number);
	if (issue?.__typename !== "Issue" || issue.number !== number || issue.url !== issueUrl || issue.state !== "OPEN"
		|| issue.id !== issueNodeId) return undefined;

	const connection = claimWireRecord(issue.comments), page = claimWireRecord(connection?.pageInfo), nodes = connection?.nodes;
	if (page?.hasNextPage !== false || page.hasPreviousPage !== false || !Array.isArray(nodes)
		|| nodes.length > 100 || connection?.totalCount !== nodes.length) return undefined;

	const urls = new Set<string>(), ids = new Set([repositoryNodeId, issueNodeId]);
	const comments: Readonly<GhComment>[] = [];
	let last = -Infinity;
	for (const node of nodes as unknown[]) {
		const { id, url, body, createdAt } = claimWireRecord(node) ?? {};
		const address = claimCommentAddress(url);
		if (!claimNodeId(id) || ids.has(id) || typeof url !== "string" || address === undefined
			|| url !== `${issueUrl}#issuecomment-${address.id}` || urls.has(url) || typeof body !== "string" || typeof createdAt !== "string") return undefined;
		const at = claimCreationTime(createdAt);
		if (!Number.isFinite(at) || at <= last) return undefined;
		ids.add(id);
		urls.add(url);
		last = at;
		comments.push(Object.freeze({ url, body, createdAt }));
	}
	return provedClaimValue({ kind: "complete-ordered" as const, pins: Object.freeze({ repositoryNodeId, issueNodeId }),
		issue: Object.freeze({ number, url: issueUrl, state: "OPEN", comments: Object.freeze(comments) }) });
}

function claimSeen(value: unknown, number: number): value is readonly string[] {
	return Array.isArray(value) && new Set(value).size === value.length
		&& [...value].every((url) => claimCommentAddress(url)?.number === number);
}

/** Evidence about this read only. In particular a defensive rival is not attributed a hold, and no result admits a write. */
function checkedClaimRace(read: ClaimRaceRead | undefined, ledger: ListingLedger, expected: ClaimRaceIdentity): ClaimRace {
	const unproven = UNPROVEN_CLAIM_RACE;
	if (read?.kind !== "complete-ordered" || read.issue?.state !== "OPEN" || !Array.isArray(read.issue.comments) || read.issue.comments.length > 100) return unproven;
	const { issue } = read, { number, site, seen, holder, by } = expected;
	if (issue.url !== claimRaceIssueUrl(site.repository, number)) return unproven;
	const ids = new Set<string>();
	let last = -Infinity;
	for (const row of issue.comments) {
		const address = claimCommentAddress(row?.url), at = claimCreationTime(row?.createdAt);
		if (typeof row?.body !== "string" || address === undefined || row.url !== `${issue.url}#issuecomment-${address.id}`
			|| ids.has(address.id) || !Number.isFinite(at) || at <= last) return unproven;
		ids.add(address.id);
		last = at;
	}
	const proof = checkedClaimEvidence(issue, ledger, expected);
	if (proof.kind !== "own") return unproven;
	const parsed = parseComments(issue.comments, ledger.intents, "issue", number), mine = parsed[proof.index]!;
	const recordedSeen = mine.intent?.args.seen;
	if (!claimHolder(holder) || !claimHolder(mine.holder) || !sameHolder(holder, mine.holder)
		|| (expected.action === "take" && (by.kind !== "agent" || !sameHolder(by, holder)))
		|| !claimSeen(seen, number) || !claimSeen(recordedSeen, number)
		|| seen.length !== recordedSeen.length || seen.some((url, i) => url !== recordedSeen[i])) return unproven;

	// A relevant but invalid or unknown record is not safe to count, nor to omit to let our claim win. Check only
	// ordinary evidence here: a doubtful copy must not clear an ordinary rival any more than a known copy can.
	const invalid = (intent: Intent | undefined): boolean => {
		if (intent === undefined) return false;
		const { role, holder, seen } = intent.args;
		if (role !== "take" && role !== "release" && role !== "done" && role !== "dropped") return false;
		return (intent.state !== "done" && intent.state !== "pending") || intent.dispatchEligible === false
			|| intent.dispatchRefused === true || intent.observationOnly === true
			|| ((role === "take" || role === "release") && !claimHolder(holder))
			|| (role === "take" && seen !== undefined && !claimSeen(seen, number));
	};
	if (parsed.some((row) => invalid(row.intent))) return unproven;

	const standingNow = standing(parsed);
	// Exact claim identity, not the same holder under a newer comment. A release or close can end this claim even
	// when the issue is open again or another claim by that holder stands.
	if (!standingNow.includes(mine)) return unproven;
	const prefix = parsed.slice(0, proof.index + 1), ordinary = holding(standing(prefix)), current = holding(standingNow);
	const claimOf = (url: string, holder: ClaimHolder): RaceClaim => ({ url, holder: { agentId: holder.agentId, conversationId: holder.conversationId } });
	const claim = claimOf(proof.url, holder);
	const rivalAt = (row: Parsed | undefined, now: Parsed | undefined): RaceClaim | undefined => {
		// A later change can invalidate race evidence, never supply a new rival or turn a loss into a win.
		if (row === undefined || row !== now || !claimHolder(row.holder) || sameHolder(row.holder, holder)) return undefined;
		return claimOf(row.url, row.holder);
	};
	if (ordinary !== mine) {
		const winner = rivalAt(ordinary, current);
		return winner === undefined ? unproven : { kind: "rival", claim, winner };
	}
	if (current !== mine) return unproven;

	// #1624: separately weigh only the first of the ambiguous exact copies of each rival take. This pass can add a
	// rival, but cannot clear the ordinary result or give anyone a hold. Our own comment is never supplied this way.
	const firsts = new Set<Intent>(), defensive = prefix.slice();
	for (const [i, row] of prefix.entries()) {
		const intent = row.copyOf;
		if (intent?.args.role !== "take" || firsts.has(intent)) continue;
		if (invalid(intent)) return unproven;
		firsts.add(intent);
		defensive[i] = parseComment(issue.comments[i]!, intent);
	}
	if (firsts.size > 0) {
		const held = holding(standing(defensive));
		if (held !== mine) {
			const rival = rivalAt(held, holding(standing([...defensive, ...parsed.slice(prefix.length)])));
			return rival === undefined ? unproven : { kind: "defensive-rival", claim, winner: claim, rival };
		}
	}
	return { kind: "own", claim, winner: claim };
}

// ---- Work on GitHub: one row of the table (3.11) as writes

/** The key of a call's intents, and each step's intent id. Made from the call's id, so a call run again finds them. */
const teamKey = (site: JournalSite, key: string) => isChecked(site) && site.scope === "team" ? JSON.stringify([projectIdOf(site), site.target.list, key]) : undefined;
const intentLock = (site: JournalSite, id: string) => isChecked(site) ? JSON.stringify([projectIdOf(site), site.target.list, id]) : id;
function keysOf(site: JournalSite, seed: string) {
	const call = createHash("sha256").update(teamKey(site, seed) ?? `${projectIdOf(site)}\n${seed}`).digest("hex").slice(0, 16);
	return { call, step: (step: string) => stepKeyOf(call, step) };
}
/** A step's intent id, from its call's key alone. */
const stepKeyOf = (call: string, step: string) => createHash("sha256").update(`${call}\n${step}`).digest("hex").slice(0, 16);

/** The issue for this finish's admission only: its own Done must not erase the hold it is being checked against. */
function beforeFinish(site: JournalSite, issue: GhIssue, by: Who, call: Call, intents = intentsOf(site)): WorkItem {
	const keys = keysOf(site, call.api.callId);
	const done = intents[keys.step("done")];
	const writer = done?.args.by as Who | undefined;
	const own = (intent: Intent | undefined) => intent !== undefined && (intent.state === "done" || intent.state === "pending") && intent.args.call === keys.call && intent.args.number === issue.number;
	if (!own(done) || done?.action !== "issue.comment" || done.args.role !== "done" || by.kind !== "agent" || writer?.kind !== "agent" || writer.agentId !== by.agentId || writer.conversationId !== by.conversationId) return issueItem(issue, intents);
	const comments = issue.comments ?? [];
	// Its own Done is found as every read finds pi²'s comments (#1624), and only with the text it posted: one changed
	// since, even at the same address, is not left out to admit the finish.
	const parsed = parseComments(comments, intents, "issue", issue.number);
	const index = parsed.findIndex((comment, i) => comment.intent?.id === done.id && comments[i]!.body === done.args.body);
	if (index < 0 || parsed.slice(index + 1).some(({ role, text }) => role === "take" || role === "release" || role === "done" || role === "dropped" || text.startsWith("**Done.**"))) return issueItem(issue, intents);
	const withoutDone = { ...issue, comments: comments.filter((_, i) => i !== index) };
	const labels = issue.labels ?? [];
	const removed = intents[keys.step("labels:done:undefined")];
	if (own(removed) && removed?.action === "issue.labels" && !labels.some((label) => Object.hasOwn(STATUS_LABELS, label.name))) {
		withoutDone.labels = [...labels, ...(removed.args.remove as string[]).map((name) => ({ name }))];
	}
	return issueItem(withoutDone, intents);
}

const WORK_DONE: Record<WorkAction, string> = {
	file: "Filed",
	take: "Took",
	assign: "Assigned",
	release: "Released",
	wait: "Marked as waiting",
	block: "Marked as blocked",
	resume: "Resumed",
	finish: "Finished",
	close: "Closed",
	reopen: "Reopened",
	note: "Added a note to",
	edit: "Edited",
	classify: "Classified",
};
const short = (title: string) => {
	const line = title.replace(/\s+/g, " ").trim();
	return line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line;
};

/** Record an agent's write on GitHub as a change with no Undo (3.12), in the commit `tx`: its id. */
async function recordGithub(tx: Tx, project: Project, by: Who, call: Call | undefined, intent: string, action: WorkAction | PullAction, summary: string): Promise<number | undefined> {
	if (by.kind !== "agent") return undefined;
	const change = await record(tx, project.id, { by: { kind: "agent", agentId: by.agentId, conversationId: by.conversationId, callId: call?.api.callId ?? "" }, op: { kind: "work.github", intent, action, summary }, inverse: null, summary });
	return change.id;
}

/**
 * The labels to add and take off for an issue to read as `state` and `tier`, from those it has, and `extra` added. A
 * closed state has no status label, so finishing or closing takes it off (#604).
 */
function labelChange(have: string[], state: WorkState | null, tier: WorkItem["tier"] | undefined, extra: string[] = []): { add: string[]; remove: string[] } {
	const want = new Set<string>(extra);
	const drop = new Set<string>();
	if (state !== null) {
		const status = STATUS_OF[state];
		for (const label of Object.keys(STATUS_LABELS)) (label === status ? want : drop).add(label);
	}
	if (tier !== undefined) {
		const label = tier === null ? null : tierLabel(tier);
		for (const one of Object.keys(TIER_LABELS)) (one === label ? want : drop).add(one);
	}
	return { add: [...want].filter((label) => !have.includes(label)), remove: [...drop].filter((label) => have.includes(label)) };
}

function backend(writing: GithubWriting) {
	return {
		list: async (current: Project, { states: wanted }: { states?: WorkState[] }) => {
			try {
				await readListing(current);
			} catch (error) {
				if (listingOf(current) === undefined) throw error;
			}
			return (listingOf(current)?.issues ?? []).filter((item) => wanted === undefined || wanted.includes(item.state));
		},
		show: async (current: Project, id: number, finishing?: { by: Who; call: Call }) => {
			try {
				await readMirror();
				const stamp = startProjectRow(current);
				const issue = await viewIssue(current, id);
				const intents = intentsOf(current);
				const item = issueItem(issue, intents);
				keepInListing(current, stamp, item);
				return finishing === undefined ? item : beforeFinish(current, issue, finishing.by, finishing.call, intents);
			} catch (error) {
				noteFailure(current, error);
				const cached = listingOf(current)?.issues.find((one) => one.id === id);
				if (cached === undefined || !(error instanceof GhError)) throw error;
				return cached;
			}
		},
		apply: (current: Project, action: WorkAction, id: number | null, by: Who, args: Record<string, unknown>) => {
			const work = () => noting(current, applyOnGithub(current, action, id, by, args, writing));
			// The person's own request answers in the Mac's words (#1492); an agent's tool has its own.
			return by.kind === "person" ? forTheMac(work) : work();
		},
	};
}

async function applyOnGithub(given: Project, action: WorkAction, id: number | null, by: Who, args: Record<string, unknown>, writing: GithubWriting): Promise<WorkItem> {
	const { call, assign } = writing;
	if (call !== undefined) {
		const receipt = await workReceiptOf(call);
		if (receipt?.refused !== undefined) throw new Error(receipt.refused);
		if (receipt?.item != null) return receipt.item;
	}
	const checkWriter = async (tx: Tx) => {
		const live = await checkWriterIn(tx, given.id, by, action, writing, true);
		if (by.kind === "agent" && !sameRepository(repositoryOf(live.project), repositoryOf(given))) throw new Error(PERMISSION_CHANGED);
		return live;
	};
	const { project, agents } = copy(await commit(async (tx) => copy(await checkWriter(tx))));
	const names = (agentId: string) => agents[agentId]?.name ?? agentId;
	const keys = keysOf(project, call?.api.callId ?? randomUUID());
	const step = keys.step;
	const base = { call: keys.call, by, ...(action === "finish" && call !== undefined ? { finish: true } : {}) };
	await readMirror();
	const resuming = Object.values(intentsOf(project)).some((intent) => intent.args.call === keys.call);
	let recheckFinish = resuming && action === "finish";
	const checkIntent = async (tx: Tx, entry: GithubDoc["projects"][string]) => {
		// The durable first intent admits the rest of this run, not the next call or a finish replayed after restart.
		if (recheckFinish || !Object.values(entry.intents).some((intent) => intent.args.call === keys.call)) {
			await checkWriter(tx);
			recheckFinish = false;
			return;
		}
		const live = (await tx.doc(Projects)).projects[project.id];
		if (live?.repository == null || live.deletedAt !== undefined || !sameRepository(live.repository, repositoryOf(project))) throw new Error(PERMISSION_CHANGED);
		if (live.archivedAt !== undefined) throw new Error(PROJECT_ARCHIVED);
	};
	// A new claim on a repository another project lists too (15.6, #1694): refused after the writer's own checks and
	// before this backend reads or makes anything on GitHub (the work tool's take has read the issue once already, its
	// own `show`), so that it names no one and makes no label, comment or start; and again
	// in the commit that records the claim, the last before it is posted. This call's claim recorded already goes on.
	// An assignment was refused by the same check before its item was read (work.ts); this is its second look.
	if (action === "take" || action === "assign") await commit((tx) => refuseNewClaimIn(tx, project, step("claim")), call);
	// A claim and its start stay on the repository this call began on, the person's as an agent's: checkWriter compares it
	// for an agent alone, and the one-list check reads the project as it is now. A project moved to another repository
	// meanwhile, its old one attached by another project, would otherwise be claimed on, or started for, from that other
	// project's list (#1694).
	const onItsRepositoryIn = async (tx: Tx) => {
		const live = (await tx.doc(Projects)).projects[project.id];
		if (!sameRepository(live?.repository, repositoryOf(project)) || !sameRepository(repositoryOf(project), repositoryOf(given))) throw new Error(PERMISSION_CHANGED);
	};
	const checkClaim: typeof checkIntent = async (tx, entry) => {
		await checkIntent(tx, entry);
		await onItsRepositoryIn(tx);
		await refuseSharedListIn(tx, project.id);
	};
	await ensureLabels(project);
	let number = id;
	let issue = number === null ? undefined : await viewIssue(project, number);
	const beforeIntent = intentsOf(project);
	let before = issue === undefined ? null : action === "finish" && call !== undefined ? beforeFinish(project, issue, by, call, beforeIntent) : issueItem(issue, beforeIntent);
	if (before !== null && (!resuming || action === "finish")) checkWorkTransition(project, before, action, by, names);
	// The shapes and limits of what is given, checked as the list kept by pi² checks them.
	const after = workTransition(before, number ?? 1, action, by, args, Date.now(), action === "assign" ? { agentId: "", conversationId: 0 } : undefined);
	const text = typeof args.text === "string" ? args.text : undefined;
	const comment = async (key: string, role: string, said: string, extra: Record<string, unknown> = {}) =>
		write(project, step(key), "issue.comment", { ...base, number, role, body: compose(project, by, said, step(key)), summary: `commenting on #${number}`, ...extra }, role === "release" && (key === "lost" || key === "letgo") ? undefined : key === "claim" ? checkClaim : checkIntent);
	const labels = async (state: WorkState | null, tier?: WorkItem["tier"], extra: string[] = []) => {
		const now = await viewIssue(project, number!);
		const change = labelChange((now.labels ?? []).map((label) => label.name), state, tier, extra);
		if (change.add.length === 0 && change.remove.length === 0) return;
		await write(project, step(`labels:${state}:${tier}`), "issue.labels", { ...base, number, ...change, summary: `labelling #${number}` }, checkIntent);
	};
	/** "Worker, in conversation 146", or "the person": who did it, as the tool's one-line comments say. */
	const whoDid = by.kind === "agent" ? `${names(by.agentId)}, in conversation ${by.conversationId}` : "the person";
	let admittedNote: string | undefined;
	const holderName = (holder: WorkItem["takenBy"]) => (holder === null ? "nobody" : names(holder.agentId));

	switch (action) {
		case "file": {
			// An agent's issue carries the `agent` label, as scripts/issue's do (#604).
			const labelsOf = ["backlog", ...(by.kind === "agent" ? ["agent"] : []), ...(after.tier === null ? [] : [tierLabel(after.tier)])];
			const made = (await write(project, step("create"), "issue.create", { ...base, title: publicText(after.title), body: compose(project, by, after.text, step("create")), labels: labelsOf, summary: `filing “${short(after.title)}”` }, checkIntent)) as { number: number };
			number = made.number;
			break;
		}
		case "take":
		case "assign": {
			const claimKey = step("claim");
			let claim = intentsOf(project)[claimKey];
			if (action === "assign" && claim === undefined) {
				// The admission check of #464, before the item is claimed: a start held back claims nothing.
				if (assign === undefined) throw new Error("The assigned agent's sub-chat was not started.");
				const admitted = await commit(async (tx) => copy(await assign.admit(tx, project, before!)), call);
				if (!admitted.ok) {
					if (by.kind === "person") throw limitError(admitted.limit);
					const refused = limitRefusal(admitted.limit, project.conversation !== null);
					if (call !== undefined) await commit((tx) => workReceipt(tx, call, { item: null, refused }), call);
					throw new Error(refused);
				}
				admittedNote = admitted.note;
			}
			const holder = action === "take" && by.kind === "agent" ? { agentId: by.agentId, conversationId: by.conversationId } : { agentId: assign?.agentId ?? "", conversationId: null };
			if (action === "assign" && holder.agentId === "") throw new Error("The assigned agent's sub-chat was not started.");
			const seen = (claim?.args.seen as string[] | undefined) ?? (issue?.comments ?? []).map((one) => one.url ?? "");
			const said = action === "take" ? `Taken by ${names(holder.agentId)}, in ${by.kind === "agent" ? `conversation ${by.conversationId}` : "pi²"}.` : `Taken by ${names(holder.agentId)}, assigned by ${by.kind === "person" ? "the person" : "the orchestrator"}.`;
			await comment("claim", "take", said, { holder, seen, parent: project.conversation, ...(admittedNote === undefined ? {} : { admitted: admittedNote }) });
			await readMirror();
			claim = intentsOf(project)[claimKey]!;
			// Two takes at once: the earlier "Taken by" of another holder stands, and this one lets go.
			const fresh = await viewIssue(project, number!);
			const parsed = parseComments(fresh.comments, intentsOf(project), "issue", number!);
			const now = Date.now();
			const rivalIn = (comments: Parsed[]) => {
				const mine = comments.findIndex((one) => one.intent?.id === claimKey);
				// Read back before GitHub lists its own comment, the claim counts as made now.
				const upTo = mine === -1 ? [...comments, { at: now, url: "", by, role: "take", text: "", holder: claim.args.holder as Parsed["holder"], intent: claim }] : comments.slice(0, mine + 1);
				const held = holding(standing(upTo));
				return held !== undefined && !sameHolder(held.holder, claim.args.holder as Parsed["holder"]) ? held : undefined;
			};
			// A take whose comment has exact copies names no holder at any read, yet may be another take still on its way
			// (#1624). A second check alone weighs the first of them, the original, as that take, so that this one gives way to
			// it rather than both holding. It only adds a rival to the ordinary check's, never clears one: weighed, it can make
			// a later take give way to it and so stop standing in this one's way. A release or a close that cannot be told
			// from its copies is not weighed, which can only keep a take standing.
			let rival = rivalIn(parsed);
			if (rival === undefined) {
				const firsts = new Set<Intent>();
				const comments = parsed.map((one, i) => {
					if (one.copyOf?.args.role !== "take" || firsts.has(one.copyOf)) return one;
					firsts.add(one.copyOf);
					return parseComment(fresh.comments![i]!, one.copyOf);
				});
				if (firsts.size > 0) rival = rivalIn(comments);
			}
			if (rival !== undefined) {
				await comment("lost", "release", `Released: ${names(holder.agentId)} did not take it after all.`, { holder: claim.args.holder });
				readSoon(project);
				const taken = holderOf(rival)!;
				throw new Error(`#${number} is taken by ${names(taken.agentId)}, in sub-chat ${taken.conversationId}`);
			}
			if (action === "assign" && (claim.args.holder as Parsed["holder"])!.conversationId === null) {
				try {
					await commit(async (tx) => {
						const entry = await entryIn(tx, project);
						const stored = entry.intents[claimKey]!;
						const now = stored.args.holder as NonNullable<Parsed["holder"]>;
						if (now.conversationId !== null) return;
						await checkWriter(tx);
						await onItsRepositoryIn(tx);
						const started = await assign!.start(tx, project, before!, { note: (stored.args.admitted as string | undefined) ?? admittedNote });
						stored.args.holder = started;
					}, call);
				} catch (error) {
					// The start was refused: the claim is let go, and the item is as it was.
					await comment("letgo", "release", `Released: ${names(holder.agentId)} could not be started.`, { holder: claim.args.holder }).catch((failure) => engine?.log("could not let go of a claim on GitHub:", failure instanceof Error ? failure.message : failure));
					readSoon(project);
					throw error;
				}
				await readMirror();
				admittedNote = (intentsOf(project)[claimKey]?.args.admitted as string | undefined) ?? admittedNote;
			}
			// An agent works on it now: the `agent` label, as scripts/issue's take puts on (#604).
			await labels("in_progress", undefined, ["agent"]);
			break;
		}
		case "release": {
			// One taken outside the tool has no holder it knows (#604).
			const said = before!.takenBy === null ? "Released: it was taken outside the work tool, and is open again." : `Released: ${holderName(before!.takenBy)} no longer works on it.`;
			await comment("release", "release", said, { holder: before!.takenBy ?? undefined });
			await labels("open");
			break;
		}
		case "wait":
		case "block":
			if (text?.trim()) await comment("note", action, `**${action === "wait" ? "Waiting" : "Blocked"}:** ${text}`);
			await labels(after.state);
			break;
		case "resume":
			// One line, as take posts one (#604).
			await comment("resume", "resume", `Resumed by ${whoDid}.`);
			await labels("in_progress");
			break;
		case "finish":
		case "close": {
			// Always a comment: it ends every hold, so a "Taken by" before it never counts again.
			const done = after.state === "done";
			await comment("done", done ? "done" : "dropped", `**${done ? "Done" : "Dropped"}.**${text?.trim() ? ` ${text}` : ""}`);
			// A closed issue has no status label (#604). One a merge closed already is not closed again.
			await labels(after.state);
			const now = await viewIssue(project, number!);
			if (now.state.toUpperCase() !== "CLOSED") await write(project, step("close"), "issue.close", { ...base, number, reason: done ? "completed" : "not planned", summary: `closing #${number}` }, checkIntent);
			break;
		}
		case "reopen": {
			await labels("open");
			const now = await viewIssue(project, number!);
			if (now.state.toUpperCase() === "CLOSED") await write(project, step("reopen"), "issue.reopen", { ...base, number, summary: `reopening #${number}` }, checkIntent);
			break;
		}
		case "note":
			await comment("note", "note", text ?? "");
			break;
		case "edit": {
			// The text keeps the line and the marker pi² filed it with, so who filed it is still known: the marker of the
			// filing its listing shows, never the first in the text, which may be a quote; a title alone keeps it whole (#1624).
			const body = issue?.body ?? "";
			const edited = editedIssueBody(body, number!, beforeIntent, text === undefined ? undefined : after.text);
			const title = publicText(after.title);
			if (title !== before!.title || edited !== body) await write(project, step("edit"), "issue.edit", { ...base, number, title, body: edited, summary: `editing #${number}` }, checkIntent);
			break;
		}
		case "classify":
			await labels(null, after.tier);
			break;
	}

	await readMirror();
	const stamp = startProjectRow(project);
	issue = await viewIssue(project, number!);
	const item = issueItem(issue, intentsOf(project));
	before = before ?? null;
	keepInListing(project, stamp, item);
	// A take is told it took the issue only when the issue, read back, says it holds it (#928): anything else is a refusal.
	if (action === "take" && by.kind === "agent" && (item.takenBy?.agentId !== by.agentId || item.takenBy.conversationId !== by.conversationId)) {
		const refused =
			item.takenBy === null
				? `#${item.id} is held by nobody now: it changed on GitHub while you took it. Show it to see where it stands.`
				: `#${item.id} is taken by ${names(item.takenBy.agentId)}, in sub-chat ${item.takenBy.conversationId}`;
		if (call !== undefined) await commit((tx) => workReceipt(tx, call, { item: null, refused }), call);
		readSoon(project);
		throw new Error(refused);
	}
	const main = action === "file" ? step("create") : action === "take" || action === "assign" ? step("claim") : step(action);
	await commit(async (tx) => {
		const change = await recordGithub(tx, project, by, call, main, action, `${WORK_DONE[action]} #${item.id} “${short(item.title)}” on GitHub`);
		await workNews(tx, project, by, workNewsText(item, action), String(item.id));
		if (call !== undefined) await workReceipt(tx, call, { item, ...(change === undefined ? {} : { change }), ...(admittedNote === undefined ? {} : { note: admittedNote }) });
	}, call);
	readSoon(project);
	return item;
}

// ---- Pull requests (5.7)

/** The branch to open a pull request from: the folder's branch, as GitHub names its upstream ("owner:branch" from a fork). */
export async function headOf(folder: string, repository: Repository): Promise<{ head: string; branch: string }> {
	const tryGit = (args: string[]) => git(args, folder).then((out) => out.trim(), () => undefined);
	const branch = await tryGit(["rev-parse", "--abbrev-ref", "HEAD"]);
	if (branch === undefined || branch === "") throw new Error("This conversation's folder is not in a git repository.");
	if (branch === "HEAD") throw new Error("Check out a branch first: this folder's checkout is on no branch.");
	const remote = await tryGit(["config", `branch.${branch}.remote`]);
	const merge = await tryGit(["config", `branch.${branch}.merge`]);
	if (!remote || !merge || remote === ".") throw new Error("Push the branch first: it has no upstream.");
	const upstream = merge.replace(/^refs\/heads\//, "");
	const url = (await tryGit(["remote", "get-url", remote])) ?? remote;
	const where = parseRemote(url);
	if (where === undefined) throw new Error(`The branch's upstream, ${remote}, is not on GitHub.`);
	return { head: sameRepository(where, repository) ? upstream : `${where.owner}:${upstream}`, branch: upstream };
}

async function defaultBranch(project: Project): Promise<string> {
	const view = json<{ defaultBranchRef?: { name?: string } | null }>(await gh(["repo", "view", repoName(repositoryOf(project)), "--json", "defaultBranchRef"], folderOf(project)));
	const name = view.defaultBranchRef?.name;
	if (!name) throw new Error(`${repoName(repositoryOf(project))} has no default branch. Give base.`);
	return name;
}

/** A reason not to merge that we know from a structured pull request field, not from gh's diagnostic. */
export class MergeBlocked extends Error {
	readonly kind: "closed" | "conflicting";
	constructor(kind: "closed" | "conflicting", message: string) {
		super(message);
		this.kind = kind;
	}
}

/** Merge pull request `number` (`gh pr merge --merge`), refusing one that cannot be merged, with GitHub's reason. */
async function mergePull(project: Project, number: number, key: string, by: Who, check?: (tx: Tx) => Promise<void>): Promise<PullRequest> {
	const pull = await viewPull(project, number);
	if (pull.state.toUpperCase() === "CLOSED") throw new MergeBlocked("closed", `Pull request #${number} is closed, so it cannot be merged.`);
	if (pull.state.toUpperCase() !== "MERGED") {
		if (pull.mergeable === "CONFLICTING") throw new MergeBlocked("conflicting", `Pull request #${number} cannot be merged: it conflicts with ${pull.baseRefName}.`);
		try {
			await write(project, key, "pr.merge", { by, number, role: "merge", summary: `merging pull request #${number}` }, check);
		} catch (error) {
			if (error instanceof GhError && error.kind === "refused") throw new Error(`GitHub would not merge pull request #${number}: ${error.said}`, { cause: error });
			throw error;
		}
	}
	await readMirror();
	const stamp = startProjectRow(project);
	const merged = projectedPull(project, await viewPull(project, number));
	keepInListing(project, stamp, undefined, merged);
	readSoon(project);
	return merged;
}

export const SENT_BACK_ENTRY = "pi2.sentBack";
const sentBackText = (data: { by: Who; number: number; reason: string }) => `${data.by.kind === "person" ? "The person" : "Orchestrator"} sent back pull request #${data.number}: ${data.reason}`;

/** The transcript's line for a pull request sent back (3.11): not a message the person typed. */
export function githubItem(entry: EntryRecord): { id: number; kind: "marker"; text: string; details: { wake: { text: string } } } | undefined {
	if (entry.kind !== SENT_BACK_ENTRY) return undefined;
	const data = entry.data as { by: Who; number: number; reason: string };
	const text = sentBackText(data);
	return { id: entry.id as unknown as number, kind: "marker", text, details: { wake: { text } } };
}

/**
 * Send back pull request `number`: the reason on it, then to the conversation that opened it, as an input of its own
 * kind (`pi2.sentBack`). Answers what was done, in words.
 */
async function sendBack(project: Project, number: number, reason: string, by: Who, key: string, check?: (tx: Tx) => Promise<void>): Promise<string> {
	if (reason.trim() === "") throw new Error("Say why it goes back, in text.");
	// An earlier conversation with a lead takes no input (15.11): refused before anything is written on GitHub, until pieces
	// 7 and 10 route it to the team's current conversation.
	const opener = openerOf(project, number);
	if (opener !== undefined && (await earlierLeadNow(opener.conversationId)) !== undefined) throw new Error(SENT_BACK_TO_EARLIER(number));
	const pull = await viewPull(project, number);
	await write(project, key, "pr.comment", { by, number, role: "send_back", body: compose(project, by, `**Sent back.** ${reason}`, key), summary: `sending back pull request #${number}` }, check);
	await readMirror();
	const opened = openerOf(project, number);
	const data = { by, number, reason };
	let told = `Sent back pull request #${number} “${pull.title}”, with the reason on it.`;
	if (opened === undefined) told += " Nobody opened it through pi², so no conversation was told.";
	else {
		const harness = engine!.harness();
		const conversation = await harness.conversation(opened.conversationId as unknown as ConversationId, engine!.context());
		const meta = engine!.library().conversations[String(opened.conversationId)];
		if (conversation === undefined || meta === undefined || meta.deleted === true || meta.archivedAt !== undefined) told += ` Conversation ${opened.conversationId}, which opened it, is put away, so it was not told.`;
		else {
			const requestId = `${SENT_BACK_ENTRY}:${key}`;
			const earlier = await harness.commit(async (tx) => {
				if ((await tx.submissionByRequest(conversation.id, requestId)) !== undefined) return false;
				// Become an earlier conversation with a lead since the check above: not given it (15.11).
				if ((await earlierLeadIn(tx, opened.conversationId)) !== undefined) return true;
				const conversations = (await tx.doc(Library)).conversations;
				await syncWorkForInput(tx, conversation.id, conversations[String(opened.conversationId)]);
				await conversation.submit(tx, { type: "input", content: sentBackText(data), entry: { kind: SENT_BACK_ENTRY, data: copy(data) as never }, whenBusy: "followUp", requestId });
				const now = conversations[String(opened.conversationId)];
				if (now !== undefined) now.updatedAt = Date.now();
				return false;
			}, engine!.context());
			told += earlier
				? ` Conversation ${opened.conversationId}, which opened it, is now an earlier conversation with a lead, so it was not told.`
				: ` Conversation ${opened.conversationId}, which opened it, was given it.`;
		}
	}
	readSoon(project);
	return told;
}

/** Every distinct issue `text` names with one of the words GitHub reads as closing it on merge, with the words first matched for it: "close #905", "Fixes #12". */
function closingPhrases(text: string): { issue: number; words: string }[] {
	const found: { issue: number; words: string }[] = [];
	for (const match of plain(text).matchAll(/\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?)\s+#(\d+)\b/gi)) {
		const issue = Number(match[1]);
		if (!found.some((one) => one.issue === issue)) found.push({ issue, words: match[0] });
	}
	return found;
}

/** Whether `text` names issue `number` with one of those words. */
const closes = (number: number, text: string) => closingPhrases(text).some((one) => one.issue === number);

/** What `pull_request` and `update_pull_request` say when a text closes an issue nobody asked it to close. */
const closingWarning = ({ issue, words }: { issue: number; words: string }) =>
	`GitHub will close #${issue} when this merges, because the text says "${words}". If that is not meant, reword it and use update_pull_request.`;

/** A whole positive number, as a record keeps one: "7" is not 7. */
const wholeNumber = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/**
 * What pi²'s own records of this project say about pull request `number`, whose text is `body` (#1624): who opened it,
 * and which of the markers in its text is the one it was opened with, never a marker it merely quotes.
 *
 * The opening is a done `pr.create` intent of this project's ledger whose own answer named this very number: one still
 * pending, unknown or failed, or one that opened another pull request, proves nothing, whatever its marker says or
 * wherever it sits in the text. An address the answer gave must be a pull request of that number in this ledger's
 * repository, and direct evidence it kept must name the same; an older record that kept no address counts by its number
 * alone. One whose address is malformed, or names another kind, number or evidence, proves nothing. One naming that
 * number in another repository may be the same pull request answered under a name GitHub has since given it, or kept
 * from before (a rename): it counts only beside a stored opener, written from the same answer, never alone. Its marker
 * counts only while the text still carries it. The stored opener (`openedBy`) proves who opened it
 * by itself, as for an older opening whose intent has since been let go: its marker is then the one marker in the text
 * that no record of the ledger claims for anything else; with two or more such, which is its own cannot be told, so the
 * text is left alone though the title may change. Two openings, or an opener the opening does not name, are records that
 * disagree: they name nobody. A marker copied from outside this Mac's records, the original taken off, can still pass
 * for an old opening's own here: it is only kept text then, since the stored opener alone said who may.
 */
function openingOf(entry: GithubEntry | undefined, site: JournalSite, body: string, number: number):
	{ kind: "none" } | { kind: "disagree" } | { kind: "gone" } | { kind: "opened"; openedBy: number; opening?: Intent; mark?: string } {
	if (entry === undefined) return { kind: "none" };
	const kept = Object.hasOwn(entry.openedBy, String(number)) ? entry.openedBy[String(number)] : undefined;
	const stored = kept !== undefined && acceptsOrigin(site, kept.origin) && wholeNumber(kept.conversationId) ? kept.conversationId : undefined;
	const openings = Object.values(entry.intents).filter((intent) => {
		if (!acceptsOrigin(site, intent.origin) || intent.action !== "pr.create" || intent.state !== "done" || !wholeNumber(intent.args.openedBy)) return false;
		const answered = (intent.result ?? {}) as { number?: unknown; url?: unknown };
		if (answered.number !== number) return false;
		const created = intent.created;
		if (created !== undefined && (created.kind !== "pull" || created.number !== number || !sameRepository(created.repository, entry.repository))) return false;
		// An older record kept no address: its number is its answer. One it kept, whatever it is, is weighed.
		if (answered.url === undefined) return true;
		const address = typeof answered.url === "string" ? itemAddress(answered.url) : null;
		if (address === null || address.kind !== "pull" || address.number !== number) return false;
		return sameRepository({ owner: address.owner, name: address.name }, entry.repository) || stored !== undefined;
	});
	const openers = new Set([...openings.map((intent) => intent.args.openedBy as number), ...(stored === undefined ? [] : [stored])]);
	if (openings.length > 1 || openers.size > 1) return { kind: "disagree" };
	const openedBy = [...openers][0];
	if (openedBy === undefined) return { kind: "none" };
	const carried = [...new Set(Array.from(body.matchAll(MARKERS), (found) => found[1]!))];
	const opening = openings[0];
	if (opening !== undefined) return carried.includes(opening.id) ? { kind: "opened", openedBy, opening, mark: marker(opening.id) } : { kind: "gone" };
	const unclaimed = carried.filter((id) => !Object.hasOwn(entry.intents, id));
	if (unclaimed.length === 0) return { kind: "gone" };
	return { kind: "opened", openedBy, ...(unclaimed.length === 1 ? { mark: marker(unclaimed[0]!) } : {}) };
}

/**
 * Replace the text (and the title, if given) of open pull request `number`, which this project's tool opened (#823),
 * putting back what opening added: the line naming its agent, each issue it closed, and its marker, as they were. Only
 * the conversation that opened it, or the orchestrator, may. Answers what was done, and the title it has after.
 */
async function updatePull(project: Project, number: number, by: Who, args: Record<string, unknown>, key: string, call: string, check?: (tx: Tx) => Promise<void>): Promise<{ text: string; title: string }> {
	const given = typeof args.text === "string" && args.text.trim() !== "" ? args.text.trimEnd() : undefined;
	const retitled = typeof args.title === "string" ? args.title.trim() : "";
	if (given === undefined && retitled === "") throw new Error("Give the pull request's new text, in text or text_file, or a new title.");
	const pr = await viewPull(project, number);
	const body = pr.body ?? "";
	if (!MARKER.test(body)) throw new Error(`Pull request #${number} was not opened with the work tool: its text has no pi² marker, so there is nothing of the tool's to keep. Edit it on GitHub, or with gh pr edit.`);
	await readMirror();
	// Which marker is its own, and who opened it, from this project's records of this very pull request (#1624): never
	// the first marker in the text, which may be one it quotes, nor an opening of another number.
	const found = openingOf(matchedEntry(mirror, project), project, body, number);
	if (found.kind === "none") throw new Error(`Pull request #${number} was not opened by this project's work tool: pi² has no record of it, so update_pull_request leaves it alone. Edit it on GitHub, or with gh pr edit.`);
	if (found.kind === "disagree") throw new Error(`pi²'s records disagree about who opened pull request #${number}, so update_pull_request leaves it alone. Edit it on GitHub, or with gh pr edit.`);
	if (found.kind === "gone") throw new Error(`Pull request #${number}'s text no longer has the marker pi² opened it with, only markers of something else, so update_pull_request leaves it alone. Edit it on GitHub, or with gh pr edit.`);
	const { openedBy, opening, mark } = found;
	const state = pr.state.toUpperCase();
	if (state === "MERGED" || state === "CLOSED") throw new Error(`Pull request #${number} is ${state.toLowerCase()}, so its text stays as it is.`);
	if (!orchestrates(project, by) && !(by.kind === "agent" && by.conversationId === openedBy)) {
		throw new Error(`Only conversation ${openedBy}, which opened pull request #${number}, or the orchestrator can update it. Tell the orchestrator in your report.`);
	}
	if (given !== undefined && mark === undefined) {
		throw new Error(`pi² cannot tell which marker in pull request #${number}'s text is the one it was opened with, so nothing was changed. Ask for a new title alone to change only its title; edit its text on GitHub, or with gh pr edit.`);
	}

	const title = retitled === "" ? pr.title : publicText(retitled);
	let edited = body;
	const kept: string[] = [];
	let closing: { issue: number; words: string }[] = [];
	if (given !== undefined) {
		// What opening added, read from the text as it is: never a line or an issue it did not have.
		const line = AGENT_LINE.exec(body)?.[0] ?? (opening?.args.by === undefined ? "" : agentLine(project, opening.args.by as Who));
		const head = line.trim() === "" ? "" : `${line.trim()}\n\n`;
		if (head !== "") kept.push("the line naming its agent");
		const fixed = closingPhrases(body).map(({ issue }) => issue);
		let said = given;
		closing = closingPhrases(given).filter(({ issue }) => !fixed.includes(issue));
		for (const issue of fixed) {
			// A line "Part of #N" takes the Fixes line off, but only when the new text does not close the issue itself: then GitHub closes it anyway.
			if (new RegExp(`^\\s*part of #${issue}\\b`, "im").test(given) && !closes(issue, given)) {
				kept.push(`no longer fixing #${issue}`);
				continue;
			}
			if (!closes(issue, said)) said = `${said}\n\nFixes #${issue}`;
			kept.push(`Fixes #${issue}`);
		}
		kept.push("pi²'s marker");
		edited = publicText(`${head}${said}\n\n${mark!}`);
	}
	if (title === pr.title && edited === body) return { text: `Pull request #${number} “${title}” already says that: nothing changed.`, title };
	await write(project, key, "pr.edit", { call, by, number, role: "update_pull_request", title, body: edited, summary: `updating pull request #${number}` }, check);
	await readMirror();
	const stamp = startProjectRow(project);
	keepInListing(project, stamp, undefined, projectedPull(project, await viewPull(project, number)));
	const what = [title !== pr.title ? "title" : null, edited !== body ? "text" : null].filter((one) => one !== null).join(" and ");
	const keeping = kept.length === 0 ? "" : `, keeping ${kept.length === 1 ? kept[0] : `${kept.slice(0, -1).join(", ")} and ${kept.at(-1)}`}`;
	let told = `Updated the ${what} of pull request #${number} “${title}”${keeping}: ${pr.url}`;
	for (const one of closing) told += `\n${closingWarning(one)}`;
	return { text: told, title };
}

/** Every pull-request action of `work` (5.7); the tool has checked who may. */
export async function pull(project: Project, action: PullAction, by: Who, args: Record<string, unknown>, call: Call, check?: (tx: Tx) => Promise<void>): Promise<{ text: string; change?: number }> {
	const receipt = await workReceiptOf(call);
	if (receipt?.text !== undefined) return { text: receipt.text, ...(receipt.change === undefined ? {} : { change: receipt.change }) };
	const keys = keysOf(project, call.api.callId);
	const key = keys.step(action);
	const id = args.id;
	const number = () => {
		if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw new Error("id must be the pull request's number");
		return id;
	};
	const reasonOf = () => (typeof args.text === "string" ? args.text : "");
	let text: string;
	let summary: string;
	if (action === "pull_request") {
		if (by.kind !== "agent") throw new Error("Only an agent opens a pull request.");
		const folder = (await call.api.snapshot(AgentDoc, call.api.conversationId, call.context))?.cwd ?? project.folder;
		if (folder === null || folder === undefined) throw new Error("This conversation has no folder, so it has no branch to open a pull request from.");
		const fixes = typeof id === "number" ? id : null;
		const item = fixes === null ? undefined : await backend({}).show(project, fixes);
		const title = (typeof args.title === "string" ? args.title.trim() : "") || (item === undefined ? "" : item.title);
		if (title === "") throw new Error("Give the pull request a title.");
		const { head } = await headOf(folder, repositoryOf(project));
		const baseBranch = typeof args.base === "string" && args.base.trim() !== "" ? args.base.trim() : await defaultBranch(project);
		let said = typeof args.text === "string" ? args.text : "";
		// Of the text the agent gave, so not of the Fixes line added below for `id`.
		const closing = closingPhrases(said).filter(({ issue }) => issue !== fixes);
		if (fixes !== null && !closes(fixes, said)) said = said.trim() === "" ? `Fixes #${fixes}` : `${said}\n\nFixes #${fixes}`;
		const made = (await write(project, key, "pr.create", { call: keys.call, by, role: "pull_request", head, base: baseBranch, title: publicText(title), body: compose(project, by, said, key), openedBy: by.conversationId, summary: `opening the pull request “${short(title)}”` }, check)) as { number: number; url: string };
		text = `Opened pull request #${made.number} from ${head} into ${baseBranch}: ${made.url}`;
		for (const one of closing) text += `\n${closingWarning(one)}`;
		summary = `Opened pull request #${made.number} “${short(title)}” on GitHub`;
	} else if (action === "review") {
		const verdict = (typeof args.verdict === "string" ? args.verdict : "comment") as Verdict;
		if (!Object.hasOwn(VERDICTS, verdict)) throw new Error("verdict must be approve, changes or comment");
		const finding = reasonOf();
		if (finding.trim() === "") throw new Error("Say what you found, in text.");
		const n = number();
		const pr = await viewPull(project, n);
		const name = by.kind === "agent" ? agentName(by.agentId) : "the person";
		const made = (await write(project, key, "pr.comment", { call: keys.call, by, number: n, role: "review", verdict, agentName: name, body: compose(project, by, `**${VERDICTS[verdict]}.** ${finding}`, key), summary: `posting a finding on pull request #${n}` }, check)) as { url: string };
		text = `Posted your finding (${VERDICTS[verdict].toLowerCase()}) on pull request #${n} “${pr.title}”: ${made.url}`;
		summary = `Reviewed pull request #${n} “${short(pr.title)}” on GitHub: ${VERDICTS[verdict].toLowerCase()}`;
	} else if (action === "update_pull_request") {
		const n = number();
		const updated = await updatePull(project, n, by, args, key, keys.call, check);
		text = updated.text;
		summary = `Updated pull request #${n} “${short(updated.title)}” on GitHub`;
	} else if (action === "merge") {
		const n = number();
		const pr = await viewPull(project, n);
		let mergeCheck: ((tx: Tx) => Promise<void>) | undefined;
		if (by.kind === "agent") {
			const site = await call.api.commit((tx) => switchSiteIn(tx, project.id, by.conversationId, by.agentId, true), call.context);
			const task = String(call.api.taskId);
			const answer = pr.state.toUpperCase() === "OPEN" ? await requireSwitch({ conversationId: by.conversationId, id: task, callId: call.api.callId, tool: "work", arguments: { action, id: n }, api: call.api, context: call.context }, "merge", `Merge pull request #${n} “${pr.title}”?`) : undefined;
			if (answer?.ok === false) throw new Error(answer.reason);
			mergeCheck = async (tx) => {
				if (answer === undefined || site !== await switchSiteIn(tx, project.id, by.conversationId, by.agentId, true)) throw new Error(PERMISSION_CHANGED);
				const live = (await tx.doc(Projects)).projects[project.id];
				if (live?.repository == null || !sameRepository(live.repository, repositoryOf(project))) throw new Error(PERMISSION_CHANGED);
				await checkSwitchIn(tx, { conversationId: by.conversationId, task, call: call.api.callId }, "merge", answer);
			};
		}
		const both = mergeCheck === undefined ? check : check === undefined ? mergeCheck : async (tx: Tx) => {
			await mergeCheck(tx);
			await check(tx);
		};
		await mergePull(project, n, key, by, both);
		text = `Merged pull request #${n} “${pr.title}”.`;
		summary = `Merged pull request #${n} “${short(pr.title)}” on GitHub`;
	} else {
		const n = number();
		text = await sendBack(project, n, reasonOf(), by, key, check);
		summary = `Sent back pull request #${n} on GitHub`;
	}
	const done = await commit(async (tx) => {
		const change = await recordGithub(tx, project, by, call, key, action, summary);
		await workNews(tx, project, by, summary.replace(/ on GitHub/, ""), `pull:${key}`);
		await workReceipt(tx, call, { item: null, text, ...(change === undefined ? {} : { change }) });
		return change;
	}, call);
	readSoon(project);
	return { text, ...(done === undefined ? {} : { change: done }) };
}

/** Start Anyway on a limit card for an assignment on GitHub: claim the item, then start, after the card's commit. */
async function assignHeld(project: Project, start: Start, launch: (tx: Tx, item: WorkItem) => Promise<NonNullable<WorkItem["takenBy"]>>): Promise<WorkItem> {
	try {
		return await applyOnGithub(project, "assign", start.work!, { kind: "person" }, { agentId: start.agentId }, {
			assign: {
				agentId: start.agentId,
				admit: async () => ({ ok: true }),
				start: (tx, _project, item) => launch(tx, item),
			},
		});
	} catch (error) {
		const why = error instanceof Error ? error.message : String(error);
		await commit((tx) => addNews(tx, project.id, { kind: "limit", text: `Work #${start.work} could not start with ${start.agentName} after all: ${why}`, ref: String(start.work) })).catch(() => {});
		throw error;
	}
}

// ---- Attaching (4.2; for an agent, a reach request: 7.1)

/** Whether `gh` can see `owner/name`: its name as GitHub spells it. Refuses, saying why, when it cannot. */
export async function checkRepository(repository: Repository, cwd: string): Promise<Repository> {
	try {
		const view = json<{ nameWithOwner?: string }>(await gh(["repo", "view", repoName(repository), "--json", "nameWithOwner,defaultBranchRef"], cwd));
		return parseRepository(view.nameWithOwner ?? "") ?? repository;
	} catch (error) {
		const said = error instanceof GhError ? error.said : error instanceof Error ? error.message : String(error);
		throw new Error(`gh cannot reach ${repoName(repository)}: ${said}`, { cause: error });
	}
}

/** 15.6's one list per repository: another project, archived or not, already lists it. Names no project. */
export const REPOSITORY_HAS_LIST = "That repository already has a work list. Use the list above or choose another repository.";

/** Whether a project other than `projectId`, archived or not but not deleted, lists `repository`, compared without case (15.6). */
function listedElsewhere(projects: Record<string, Project>, projectId: string, repository: Repository | null | undefined): boolean {
	return Object.entries(projects).some(([id, other]) => id !== projectId && other.deletedAt === undefined && sameRepository(other.repository, repository));
}

/**
 * A new claim (`take`, `assign`) on a repository another project lists too, as an older version could leave two lists of
 * one repository (setRepositoryIn refuses a new one): refused in the commit `tx`, in 15.6's words alone, for both of them,
 * until one is detached or deleted (#1694). What either holds already is left to its holder: release, finish and the
 * rest, and a claim recorded before, run again, are no new claim.
 */
async function refuseSharedListIn(tx: Tx, projectId: string): Promise<void> {
	const projects = (await tx.doc(Projects)).projects;
	if (listedElsewhere(projects, projectId, projects[projectId]?.repository)) throw new Error(REPOSITORY_HAS_LIST);
}

/**
 * The one check of a new claim on `project`'s repository (#1694), in the commit `tx`: refuseSharedListIn, unless the
 * claim `claim` (its intent id) was recorded already and GitHub did not refuse it. That one, run again after a restart,
 * is no new claim and goes on. `applyOnGithub` makes it before a take's or an assignment's first read and in the claim's
 * commit; work.ts before an assignment reads its item or makes anything for it, and in a Start Anyway's commit.
 */
async function refuseNewClaimIn(tx: Tx, project: Project, claim: string | undefined): Promise<void> {
	if (claim !== undefined) {
		const recorded = (await ledgerIn(tx, project)).intents[claim];
		if (recorded !== undefined && recorded.state !== "failed") return;
	}
	await refuseSharedListIn(tx, project.id);
}

/**
 * Attach `repository` to project `projectId`, or detach with null, in the commit `tx`: what `github.attach` and
 * `github.detach` do, and the project's `repository` field when an agent's request for it is allowed (changes.ts).
 * `gh` is asked before, outside the commit.
 */
export async function setRepositoryIn(tx: Tx, projectId: string, repository: Repository | null): Promise<void> {
	const projects = (await tx.doc(Projects)).projects;
	const project = projects[projectId];
	if (project === undefined || project.deletedAt !== undefined) throw new Error(`Unknown project: ${projectId}`);
	if (project.archivedAt !== undefined) throw new Error(PROJECT_ARCHIVED);
	if (repository !== null) {
		if (project.folder === null) throw new Error("This project has no folder. Give it the repository's folder first.");
		const open = Object.values((await tx.doc(Work)).projects[projectId]?.items ?? {}).filter((item) => item.state !== "done" && item.state !== "dropped");
		if (open.length > 0) throw new Error(`Close or move this project's open work first: ${open.slice(0, 10).map((item) => `#${item.id} “${short(item.title)}”`).join(", ")}${open.length > 10 ? `, and ${open.length - 10} more` : ""}.`);
		// After the last read of this commit, so that of two attaches at once the second sees the first (15.6). A project
		// attaching what it has already is no new list; a deleted project's binding is let go (3.6). Duplicates an older
		// version left are neither repaired nor detached here: refuseSharedListIn refuses their new claims.
		if (!sameRepository(project.repository, repository) && listedElsewhere(projects, projectId, repository)) throw new Error(REPOSITORY_HAS_LIST);
	}
	project.repository = repository === null ? null : { owner: repository.owner, name: repository.name };
	project.updatedAt = Date.now();
}

/** The project's writes whose outcome pi² could not tell, oldest first (3.11): what the `github` event carries and `github.unknown` answers (#573). */
function unknownWrites(project: Project): { intent: string; summary: string; at: number }[] {
	return Object.values(intentsOf(project))
		.filter((intent) => intent.state === "unknown")
		.sort((a, b) => a.at - b.at)
		.map((intent) => ({ intent: intent.id, summary: String(intent.args.summary ?? intent.action), at: intent.at }));
}

// ---- The feature

type Watch = { projectId: string; tabs: string[] };

export const github: Feature = (host, running) => {
	engine = running;
	listingFile = join(running.home, "github.json");
	/** What each app shows now (`projects.watch`), by connection. */
	const watching = new Map<object, Watch>();
	let timer: NodeJS.Timeout | undefined;
	let sent = "";

	const event = () => {
		const projects: Record<string, unknown> = {};
		for (const project of Object.values(allProjects())) {
			if (project.repository === null || project.deletedAt !== undefined) continue;
			const listing = listingOf(project);
			const status = states.get(project.id) ?? { state: listing === undefined ? "loading" : "ok", error: null };
			projects[project.id] = {
				state: status.state,
				error: status.error,
				// A read under way behind the listing, which stays as it was until the read lands (#599).
				reading: reading.has(project.id),
				readAt: listing?.readAt ?? null,
				repository: copy(project.repository),
				issues: listing?.issues ?? [],
				pulls: listing?.pulls ?? [],
				unknown: unknownWrites(project),
			};
		}
		return { event: "github", projects };
	};
	announce = () => {
		const next = event();
		const line = JSON.stringify(next);
		if (line === sent) return;
		sent = line;
		running.broadcast(next);
	};

	const watched = () => {
		const ids = new Set<string>();
		for (const watch of watching.values()) if (watch.tabs.length > 0) ids.add(watch.projectId);
		return ids;
	};
	const look = () => {
		for (const id of watched()) {
			const project = allProjects()[id];
			if (project?.repository != null && project.deletedAt === undefined) void readListing(project).catch(() => {});
		}
	};
	const keepLooking = () => {
		if (watched().size > 0 && timer === undefined) {
			timer = setInterval(look, READ_EVERY_MS);
			timer.unref();
		} else if (watched().size === 0 && timer !== undefined) {
			clearInterval(timer);
			timer = undefined;
		}
	};

	const projectFor = (value: unknown, write = false): Project => {
		if (typeof value !== "string") throw new Error("projectId must be a project's id");
		const project = allProjects()[value];
		if (project === undefined || project.deletedAt !== undefined) throw new Error(`Unknown project: ${value}`);
		if (write && project.archivedAt !== undefined) throw new Error(PROJECT_ARCHIVED);
		return project;
	};
	const attached = (value: unknown, write = false): Project => {
		const project = projectFor(value, write);
		if (project.repository === null) throw new Error("This project has no repository attached.");
		return project;
	};
	const numberOf = (value: unknown) => {
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error("number must be a pull request's number");
		return value;
	};

	defineOp("work.github", {
		check: async () => "This was done on GitHub; it cannot be undone here.",
		apply: async () => {
			throw new Error("This was done on GitHub; it cannot be undone here.");
		},
		inverse: () => null,
		// Work never widens reach (7.1).
		widens: () => false,
	});
	wireRepository(async (tx, projectId, value) => {
		const repository = value === null ? null : parseRepository(`${(value as Repository).owner}/${(value as Repository).name}`);
		if (value !== null && repository === undefined) throw new Error("repository must be owner/name");
		await setRepositoryIn(tx, projectId, repository ?? null);
	});
	wireGithubWork({
		backend: (_project, writing) => backend(writing),
		readAt: (project) => listingOf(project)?.readAt ?? null,
		pulls: (project) => listingOf(project)?.pulls ?? [],
		listingNote,
		pull: (project, action, by, args, call, check) => noting(project, pull(project, action, by, args, call, check)),
		assignHeld,
		refuseNewClaimIn: (tx, project, callId) => refuseNewClaimIn(tx, project, callId === undefined ? undefined : keysOf(project, callId).step("claim")),
	});
	wireWorkState(async (tx, project, local) => {
		if (project.repository === null) return local(tx, project);
		const open: WorkState[] = ["open", "in_progress", "waiting", "blocked"];
		const items = (listingOf(project)?.issues ?? []).filter((item) => open.includes(item.state));
		if (items.length === 0) return { counts: {}, held: [] };
		const counts = Object.fromEntries(open.map((state) => [state, items.filter((item) => item.state === state).length]));
		const held = items
			.filter((item) => item.state !== "open")
			.sort((a, b) => open.indexOf(a.state) - open.indexOf(b.state) || a.id - b.id)
			.map((item) => ({ id: item.id, title: item.title, state: item.state, agent: item.takenBy === null ? null : agentName(item.takenBy.agentId) }));
		return { counts, held };
	});

	return {
		start: async () => {
			loadListings();
			await readMirror();
			running.harness().observeCommits({
				advance: ({ changes }) => {
					for (const one of changes) {
						if (one.type !== "document" || one.kind !== "change") continue;
						// Use the adopted revision, not an async snapshot that can miss a detach followed by a reattach.
						if (one.record.kind === "pi2.projects") {
							const projects = (one.value as unknown as { projects: Record<string, Project> }).projects;
							forgetListingClocks((id, name, owner) => {
								const project = projects[id];
								return project !== undefined && project.deletedAt === undefined &&
									(owner !== undefined || (project.repository !== null && repoName(project.repository) === name));
							});
						} else if (one.record.kind === "pi2.teams") {
							const tree = one.value as unknown as TeamsDoc;
							forgetListingClocks((id, name, owner) => {
								if (owner === undefined) return true;
								if (tree.preview?.on !== true) return false;
								const rows = tree.projects[id]?.teams;
								const list = rows?.[owner]?.list;
								if (list === null || typeof list !== "object" || repoName(list) !== name) return false;
								const seen = new Set<string>();
								let ancestor: string = owner;
								while (ancestor !== id) {
									const row = rows?.[ancestor];
									if (row === undefined || row.removedAt !== undefined || seen.has(ancestor)) return false;
									seen.add(ancestor);
									ancestor = row.above;
								}
								return true;
							});
						}
					}
					const kinds = new Set(changes.filter((one) => one.type === "document" || one.type === "document.copy").map((one) => one.record.kind));
					if (kinds.has("pi2.github")) void readMirror().then(announce, (error) => running.log("could not read pi2.github again:", error));
					// A repository attached by an agent's allowed request (changes.ts) is read at once.
					if (kinds.has("pi2.projects")) {
						setTimeout(() => {
							for (const project of Object.values(allProjects())) {
								if (project.repository !== null && project.deletedAt === undefined && listingOf(project) === undefined && !reading.has(project.id)) readSoon(project);
							}
							announce();
						}, 0).unref();
					}
				},
				end: () => {},
			});
			// Writes an engine stopped in the middle of are looked for once it is ready and GitHub answers (a listing read
			// settles them), so that GitHub out of reach at that moment does not make them unknown. A call run again looks itself.
			void host.ready.then(() => {
				for (const project of Object.values(allProjects())) {
					if (project.repository === null || project.deletedAt !== undefined) continue;
					if (Object.values(intentsOf(project)).some((intent) => intent.state === "pending")) readSoon(project);
				}
			});
		},
		greeting: () => [event()],
		disconnected: (connection) => {
			watching.delete(connection);
			keepLooking();
		},
		stopping: async () => {
			if (timer !== undefined) clearInterval(timer);
			timer = undefined;
		},
		handlers: {
			/** `{ projectId, tabs }`: this app shows these tabs of this project now; the engine reads GitHub for them. */
			"projects.watch": async (params, connection) => {
				const key = connection ?? watching;
				if (params.projectId === null || (Array.isArray(params.tabs) && params.tabs.length === 0)) {
					watching.delete(key);
					keepLooking();
					return {};
				}
				const project = projectFor(params.projectId);
				if (!Array.isArray(params.tabs) || params.tabs.some((tab) => tab !== "now" && tab !== "work")) throw new Error("tabs must be a list of now and work");
				watching.set(key, { projectId: project.id, tabs: [...new Set(params.tabs as string[])] });
				keepLooking();
				if (project.repository !== null) void readListing(project).catch(() => {});
				return {};
			},
			"github.attach": async (params) => {
				const project = projectFor(params.projectId, true);
				if (project.folder === null) throw new Error("This project has no folder. Give it the repository's folder first.");
				let wanted: Repository | undefined;
				if (params.repository === undefined || params.repository === null) {
					const origin = await git(["remote", "get-url", "origin"], project.folder).then((out) => out.trim(), () => "");
					wanted = parseRemote(origin);
					if (wanted === undefined) throw new Error("This folder's origin remote is not on GitHub. Name the repository as owner/name.");
				} else {
					wanted = typeof params.repository === "string" ? parseRepository(params.repository) : undefined;
					if (wanted === undefined) throw new Error("repository must be owner/name");
				}
				const repository = await checkRepository(wanted, folderOf(project));
				await running.harness().commit((tx) => setRepositoryIn(tx, project.id, repository), running.context());
				const now = { ...project, repository };
				void readListing(now, true).catch(() => {});
				return { repository };
			},
			"github.detach": async (params) => {
				const project = projectFor(params.projectId, true);
				await running.harness().commit((tx) => setRepositoryIn(tx, project.id, null), running.context());
				return {};
			},
			"github.refresh": async (params) => {
				await readListing(attached(params.projectId));
				return {};
			},
			"github.merge": (params) =>
				forTheMac(async () => {
					const project = attached(params.projectId, true);
					const n = numberOf(params.number);
					await mergePull(project, n, keysOf(project, randomUUID()).step("merge"), { kind: "person" });
					await commit((tx) => workNews(tx, project, { kind: "person" }, `The person merged pull request #${n}.`, `pull:${n}`));
					return {};
				}),
			"github.sendBack": (params) =>
				forTheMac(async () => {
					const project = attached(params.projectId, true);
					if (typeof params.reason !== "string") throw new Error("reason must be text");
					const n = numberOf(params.number);
					await sendBack(project, n, params.reason, { kind: "person" }, keysOf(project, randomUUID()).step("send_back"));
					// The orchestrator is told in its catch-up when the person sent it (3.11).
					await commit((tx) => workNews(tx, project, { kind: "person" }, `The person sent back pull request #${n}: ${params.reason}`, `pull:${n}`));
					return {};
				}),
			/**
			 * `{ projectId, number, pull? }`: one issue, or with `pull: true` one pull request, read now, whole, into the
			 * listing: what the app asks for as the person opens one, whose text, comments and checks a closed one's row
			 * does not carry (#599). Answers it as `item` or `pull`; the `github` event carries it too.
			 */
			"github.show": async (params) => {
				const project = attached(params.projectId);
				const n = numberOf(params.number);
				const stamp = startProjectRow(project);
				if (params.pull === true) {
					const read = await noting(project, viewPull(project, n));
					await readMirror();
					const pull = projectedPull(project, read);
					keepInListing(project, stamp, undefined, pull);
					return { pull };
				}
				const read = await noting(project, viewIssue(project, n));
				await readMirror();
				const item = issueItem(read, intentsOf(project));
				keepInListing(project, stamp, item);
				return { item };
			},
			"github.diff": async (params) => {
				const project = attached(params.projectId);
				const n = numberOf(params.number);
				const diff = await gh(["pr", "diff", String(n), "--repo", repoName(repositoryOf(project))], folderOf(project));
				const bytes = Buffer.from(diff, "utf8");
				if (bytes.length <= DIFF_BYTES) return { diff };
				return { diff: `${bytes.subarray(0, DIFF_BYTES).toString("utf8")}\n[pi² cut the diff here: it is longer than 2 MB. gh pr diff ${n} --repo ${repoName(repositoryOf(project))} shows all of it.]` };
			},
			/** `{ projectId }`: the writes whose outcome pi² could not tell, with the id each is settled by (#573). */
			"github.unknown": async (params) => {
				await readMirror();
				return { unknown: unknownWrites(attached(params.projectId)) };
			},
			"github.settle": async (params) => {
				const project = attached(params.projectId);
				if (typeof params.intent !== "string") throw new Error("intent must be the id of a write whose outcome is unknown");
				if (typeof params.happened !== "boolean") throw new Error("happened must be true or false");
				const id = params.intent;
				await commit(async (tx) => {
					const intent = intentOf(await entryIn(tx, project), project, id);
					if (intent?.state !== "unknown") throw new Error("That write is not waiting to be settled.");
					intent.state = params.happened ? "done" : "failed";
				});
				await readMirror();
				announce();
				readSoon(project);
				return {};
			},
		},
	};
};

