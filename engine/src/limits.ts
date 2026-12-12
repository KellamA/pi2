// How much of each signed-in subscription's allowance is used: the windows a provider counts in (five hours, a week,
// a month), how full each is, and when it resets. Shown at the top of Usage. See docs/limits.md.
//
// Two ways in, per provider:
// - From the answers pi² already gets. Anthropic, OpenAI Codex and GitHub Copilot put the figures in the headers (or,
//   for Codex over a WebSocket, in an event) of every answer to a subscription request. The subscription providers
//   are wrapped so that pi-ai's `onResponse` and `onProviderStreamEvent` callbacks reach this file; nothing else about
//   a request changes, and a failure here never reaches it.
// - By asking. Anthropic, OpenAI Codex and Kimi answer a usage address for the signed-in account. It is asked when the
//   app asks, when a subscription is signed in, at start when the last reading is old, and after a run whose answers
//   did not carry the figures; never more than about once a minute per provider, and less often when one says so.
//
// None of these is a documented, stable interface. Everything is parsed defensively: an answer that cannot be read
// becomes "Could not read the limits", never a crash and never a made-up number. Tokens come from pi-ai's own auth
// resolution, which renews and stores them, and never reach a log, an error message or the app.
//
// The app is sent `{ event: "limits", providers: ProviderLimits[] }` when it connects and whenever something changes;
// `limits.refresh` (optionally `{ id }`) asks again and answers with the same event. The last good reading of each
// provider is kept in `limits.json` in the data folder (percentages and times only), so it survives a restart.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelAuth, Provider, ProviderResponse } from "@earendil-works/pi-ai";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import type { Engine, Feature } from "./features.ts";
import { duration, type EpisodeChange, type Remembered } from "./limitwait.ts";
import { plainMoment } from "./selfschedule.ts";
import { agentOf } from "./state.ts";
import { type TestSwitch, testSwitch } from "./testswitches.ts";

// ---- What the app is sent

export type LimitWindow = {
	/** Stable within a provider ("five_hour", "codex.secondary"), the same whichever way it was read. */
	id: string;
	/** "5-hour window", "This week", "This week (Opus)". */
	label: string;
	/** How much of the window is used, 0–100. */
	usedPercent: number;
	/** When the window resets, in milliseconds since 1970, or null when the provider did not say. */
	resetsAt: number | null;
};

/** What one answer says. `note` is for what a window cannot show, such as an allowance without a limit. */
export type Reading = { plan: string | null; windows: LimitWindow[]; note?: string };

export type ProviderLimits = {
	id: string;
	name: string;
	plan: string | null;
	note: string | null;
	/**
	 * How pi² learns this provider's limits: "usage", it can ask at any time (and also reads the answers to requests);
	 * "responses", only the answers to requests carry them; "none", the provider does not report them.
	 */
	reports: "usage" | "responses" | "none";
	windows: LimitWindow[];
	/** When the windows were read, or null before the first reading. */
	fetchedAt: number | null;
	/** Where they came from: the provider's usage address, or the answers to requests. */
	source: "usage" | "responses" | null;
	/** Why the last attempt failed, plainly, and when. The windows shown are then the last good reading. */
	error: string | null;
	errorAt: number | null;
	refreshing: boolean;
};

export const UNREADABLE = "Could not read the limits";

/**
 * A subscription's window in the Inbox, as one story told in up to three stages (`stage`):
 *
 * - `nearly`: it passed `NOTICE_PERCENT` while runs on it were going. Once per window per reset, until the person
 *   dismisses it or the window resets.
 * - `reached`: the provider refused runs for its limit and they wait (limitwait.ts's episode); `waiting` and `until`
 *   say how many and until when, kept up to date. A notice for that window at `nearly` turns into this one.
 * - `carried_on`: the provider answered one of them again, so the limit has reset and the runs carry on. It leaves
 *   the Inbox `CARRIED_ON_KEPT_MS` after that, or when dismissed.
 *
 * Information, not a request: nothing needs doing. A provider that reports no windows (a key, an endpoint) has a
 * notice with an empty `window` and `label` for the last two stages.
 */
export type LimitNotice = {
	id: string;
	/** The subscription's provider id, and its name as Usage shows it. */
	provider: string;
	name: string;
	plan: string | null;
	window: string;
	label: string;
	/** How much of the window was used when last noticed; null for a provider that reports no windows. */
	usedPercent: number | null;
	resetsAt: number | null;
	/** When it was first noticed. */
	at: number;
	/** Absent in a notice kept before stages: `nearly`. */
	stage?: "nearly" | "reached" | "carried_on";
	/** When it passed 90%, its limit was reached, and work carried on, as far as each happened. */
	nearlyAt?: number;
	reachedAt?: number;
	carriedOnAt?: number;
	/** While reached: how many runs wait, until when, and whether the provider named that time. */
	waiting?: number;
	until?: number;
	told?: boolean;
	/**
	 * The conversations it is about, sub-chats included: those with work going on the subscription when it passed 90%,
	 * those waiting once reached, those that waited once carried on. `more` counts those left out.
	 */
	runs: NoticeRun[];
	more?: number;
};

export type NoticeRun = { conversationId: number; rootConversationId: number; title: string; agentName: string | null; subChat: boolean };

/** A window this full or more is named in `delegate`'s result. */
export const NEARLY_USED_UP = 80;
/** A window this full or more, with runs on its subscription going, leaves a notice in the Inbox. */
export const NOTICE_PERCENT = 90;
/** At most this many runs are named in a notice; the rest are counted. */
const NOTICE_RUNS = 12;

/** Cap only the view, not the source: clients can see different runs. Old stored notices may already have been capped. */
function capNotice(notice: LimitNotice): LimitNotice {
	const more = (notice.more ?? 0) + Math.max(0, notice.runs.length - NOTICE_RUNS);
	return { ...notice, runs: notice.runs.slice(0, NOTICE_RUNS), ...(more === 0 ? {} : { more }) };
}

let tracker: LimitsTracker | undefined;

/**
 * The phone's view of the same notice. The on-wire Mac notice holds a notice ID and a capped list; look up its full
 * source before filtering. Older persisted notices cannot recover the rows they had already cut; count known rows only.
 */
export function deviceLimitNotice(given: LimitNotice, hidden: (id: number) => boolean): LimitNotice | undefined {
	const runs = (tracker?.notice(given.id)?.runs ?? given.runs).filter((run) => run != null && !hidden(run.conversationId) && !hidden(run.rootConversationId));
	if (runs.length === 0) return undefined;
	const { more: _more, ...visible } = given;
	return capNotice({ ...visible, runs, ...(given.stage === "reached" ? { waiting: runs.length } : {}) });
}
/** How long a notice that work carried on stays in the Inbox when nobody dismisses it. */
const CARRIED_ON_KEPT_MS = 12 * 3_600_000;

/**
 * When a notice leaves the Inbox by itself; null for never. One that a limit is reached goes when work carries on or
 * nothing waits (`episode`), and an hour after the time its runs wait until, should neither ever be told.
 */
function noticeEnds(notice: LimitNotice): number | null {
	if (notice.stage === "carried_on") return (notice.carriedOnAt ?? notice.at) + CARRIED_ON_KEPT_MS;
	if (notice.stage === "reached") return notice.until === undefined ? null : notice.until + 3_600_000;
	return notice.resetsAt;
}
/** How far a window's reset may be from the time a provider named for asking again, and still be the window that refused. */
const SAME_RESET_MS = 10 * 60_000;

/**
 * The window a refusal was for: the one whose reset is the time the provider named, or else the one most used, at 90%
 * or more. Undefined when nothing says which.
 */
export function refusedWindow(windows: readonly LimitWindow[], until: number, told: boolean, now: number): LimitWindow | undefined {
	const running = windows.filter((window) => window.resetsAt === null || window.resetsAt > now - SAME_RESET_MS);
	if (told) {
		const near = running
			.filter((window) => window.resetsAt !== null && Math.abs(window.resetsAt - until) <= SAME_RESET_MS)
			.sort((a, b) => Math.abs(a.resetsAt! - until) - Math.abs(b.resetsAt! - until));
		if (near[0] !== undefined) return near[0];
	}
	const full = running.filter((window) => window.usedPercent >= NOTICE_PERCENT).sort((a, b) => b.usedPercent - a.usedPercent);
	return full[0];
}

// ---- Reading values

type Json = Record<string, unknown>;

function object(value: unknown): Json | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
}

/** A short, non-empty string. */
function text(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed === "" || trimmed.length > 80 ? undefined : trimmed;
}

/** A finite number, from a number or a numeric string (some providers send numbers as strings). */
function number(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed === "" || trimmed.length > 32) return undefined;
	const parsed = Number(trimmed);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** A percentage reported as 0–100. A little over 100 (an overrun) shows as 100; anything stranger is not guessed at. */
function percent(value: unknown): number | undefined {
	const n = number(value);
	if (n === undefined || n < 0 || n > 200) return undefined;
	return Math.round(Math.min(100, n) * 10) / 10;
}

/** A fraction reported as 0–1, as a percentage. A value well above 1 is not a fraction, so it is not guessed at. */
function fraction(value: unknown): number | undefined {
	const n = number(value);
	return n === undefined || n < 0 || n > 2 ? undefined : percent(n * 100);
}

/** A moment in milliseconds since 1970, from seconds, milliseconds or an ISO 8601 string; undefined if it is none of those. */
function instant(value: unknown): number | undefined {
	let ms: number | undefined;
	const n = number(value);
	if (n !== undefined) ms = n > 1e11 ? n : n * 1000;
	else if (typeof value === "string" && value.length <= 64) {
		const parsed = Date.parse(value);
		ms = Number.isNaN(parsed) ? undefined : parsed;
	}
	// Before 2020, or more than about a year away, it is not a reset time.
	if (ms === undefined || ms < Date.UTC(2020, 0, 1) || ms > Date.now() + 400 * 86_400_000) return undefined;
	return Math.round(ms);
}

/** "codex-bengalfox" and "codex_bengalfox" are one limit. */
function limitId(name: string): string {
	return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
}

function words(name: string): string {
	const spaced = name.replace(/[_-]+/g, " ").trim();
	return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** A plan as the provider names it ("plus", "LEVEL_BASIC"), for people ("Plus", "Basic"). */
export function planName(value: unknown): string | null {
	const raw = text(value)?.replace(/^LEVEL_/i, "");
	if (raw === undefined || raw === "" || /^(unknown|guest|unspecified)$/i.test(raw)) return null;
	const known: Record<string, string> = { prolite: "Pro Lite", promax: "Pro Max", free_workspace: "Free (workspace)", k12: "K-12" };
	return (
		known[raw.toLowerCase()] ??
		raw
			.toLowerCase()
			.split(/[_\s-]+/)
			.filter((word) => word !== "")
			.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
			.join(" ")
	);
}

function near(minutes: number, target: number): boolean {
	return Math.abs(minutes - target) <= target * 0.05;
}

/** "5-hour window", "This week" and so on, from a window's length. */
export function windowLabel(minutes: number | undefined): string | undefined {
	if (minutes === undefined || !(minutes > 0)) return undefined;
	if (near(minutes, 300)) return "5-hour window";
	if (near(minutes, 10_080)) return "This week";
	if (near(minutes, 1_440)) return "24-hour window";
	if (near(minutes, 43_200) || near(minutes, 44_640)) return "This month";
	if (minutes < 120) return `${Math.round(minutes)}-minute window`;
	if (minutes < 2_880) return `${Math.round(minutes / 60)}-hour window`;
	return `${Math.round(minutes / 1_440)}-day window`;
}

/** The same id for a 5-hour or a weekly window whichever provider field it came from. */
function idForMinutes(minutes: number): string {
	if (near(minutes, 300)) return "five_hour";
	if (near(minutes, 10_080)) return "seven_day";
	return `${Math.round(minutes)}m`;
}

/** Header lookup by lower-case name, whatever case the record uses. */
function headerReader(headers: Record<string, string>): { get(name: string): string | undefined; names: string[] } {
	const lower = new Map<string, string>();
	for (const [name, value] of Object.entries(headers ?? {})) if (typeof value === "string") lower.set(name.toLowerCase(), value);
	return { get: (name) => lower.get(name), names: [...lower.keys()] };
}

// ---- Anthropic (Claude Pro/Max sign-in)

/**
 * The `anthropic-ratelimit-unified-*` headers on answers to subscription requests: utilisation as a fraction 0–1 and
 * the reset as Unix seconds, for the 5-hour (`5h`) and 7-day (`7d`) windows. Undocumented; read by Claude Code itself.
 */
export function anthropicFromHeaders(headers: Record<string, string>): Reading | undefined {
	const { get } = headerReader(headers);
	const windows: LimitWindow[] = [];
	for (const [key, id, label] of [
		["5h", "five_hour", "5-hour window"],
		["7d", "seven_day", "This week"],
	] as const) {
		const usedPercent = fraction(get(`anthropic-ratelimit-unified-${key}-utilization`));
		if (usedPercent === undefined) continue;
		windows.push({ id, label, usedPercent, resetsAt: instant(get(`anthropic-ratelimit-unified-${key}-reset`)) ?? null });
	}
	return windows.length === 0 ? undefined : { plan: null, windows };
}

const ANTHROPIC_SCOPES: Record<string, string> = { opus: "Opus", sonnet: "Sonnet", haiku: "Haiku", cowork: "Cowork", oauth_apps: "other apps" };

/**
 * The answer of `GET /api/oauth/usage`: `five_hour` and `seven_day` objects with `utilization` (0–100) and `resets_at`
 * (ISO 8601), and sometimes narrower ones such as `seven_day_opus`. Undocumented; it backs Claude Code's /usage.
 */
export function anthropicFromUsage(body: unknown): Reading | undefined {
	const data = object(body);
	if (data === undefined) return undefined;
	const windows: LimitWindow[] = [];
	const add = (key: string, label: string, always: boolean) => {
		const entry = object(data[key]);
		const usedPercent = percent(entry?.utilization);
		if (entry === undefined || usedPercent === undefined) return;
		const resetsAt = instant(entry.resets_at) ?? null;
		// A narrower window that is empty and not running is one this plan does not have: leave it out.
		if (!always && usedPercent === 0 && resetsAt === null) return;
		windows.push({ id: key, label, usedPercent, resetsAt });
	};
	add("five_hour", "5-hour window", true);
	add("seven_day", "This week", true);
	for (const key of Object.keys(data).slice(0, 50)) {
		const match = /^(five_hour|seven_day)_([a-z0-9_]{1,40})$/.exec(key);
		if (match === null) continue;
		const scope = ANTHROPIC_SCOPES[match[2]!] ?? words(match[2]!);
		add(key, `${match[1] === "five_hour" ? "5-hour window" : "This week"} (${scope})`, false);
	}
	// Both main windows there but null: an answer, with nothing to show. Anything else without a window is unreadable.
	if (windows.length === 0) return data.five_hour === null && data.seven_day === null ? { plan: null, windows: [] } : undefined;
	return { plan: null, windows };
}

// ---- OpenAI Codex (ChatGPT sign-in)

function codexWindow(raw: unknown, limit: string, position: "primary" | "secondary", name: string | undefined, now: number): LimitWindow | undefined {
	const window = object(raw);
	const usedPercent = percent(window?.used_percent);
	if (window === undefined || usedPercent === undefined) return undefined;
	const seconds = number(window.limit_window_seconds);
	const minutes = number(window.window_minutes) ?? (seconds === undefined ? undefined : seconds / 60);
	const after = number(window.reset_after_seconds);
	const resetsAt = instant(window.reset_at) ?? (after !== undefined && after >= 0 && after < 400 * 86_400 ? now + after * 1000 : null);
	const label = windowLabel(minutes) ?? (position === "primary" ? "Short window" : "Long window");
	return { id: `${limit}.${position}`, label: name === undefined ? label : `${label} (${name})`, usedPercent, resetsAt };
}

/**
 * The answer of `GET {chatgpt}/backend-api/wham/usage`, as the open-source Codex client reads it: `plan_type`,
 * `rate_limit.primary_window` / `secondary_window` (`used_percent`, `limit_window_seconds`, `reset_at` in Unix seconds)
 * and `additional_rate_limits[]` for limits of particular models.
 */
export function codexFromUsage(body: unknown, now = Date.now()): Reading | undefined {
	const data = object(body);
	if (data === undefined) return undefined;
	const windows: LimitWindow[] = [];
	const push = (window: LimitWindow | undefined) => window !== undefined && !windows.some((w) => w.id === window.id) && windows.push(window);
	const main = object(data.rate_limit);
	for (const position of ["primary", "secondary"] as const) push(codexWindow(main?.[`${position}_window`], "codex", position, undefined, now));
	const extras = Array.isArray(data.additional_rate_limits) ? data.additional_rate_limits.slice(0, 20) : [];
	for (const raw of extras) {
		const extra = object(raw);
		const named = text(extra?.metered_feature) ?? text(extra?.limit_name);
		if (extra === undefined || named === undefined || limitId(named) === "codex") continue;
		const limit = object(extra.rate_limit);
		for (const position of ["primary", "secondary"] as const) push(codexWindow(limit?.[`${position}_window`], limitId(named), position, text(extra.limit_name) ?? named, now));
	}
	// No windows is an answer only when it says so: `rate_limit` null, or both of its windows null. A window that is
	// there but cannot be read, or no `rate_limit` at all, is not the answer described above.
	const none = main === undefined ? data.rate_limit === null : main.primary_window == null && main.secondary_window == null;
	if (windows.length === 0 && !none) return undefined;
	return { plan: planName(data.plan_type), windows };
}

/**
 * The `x-codex-*` headers on answers over HTTP, as the Codex client reads them: `x-<limit>-primary-used-percent`,
 * `-window-minutes` and `-reset-at` (Unix seconds), the same for `secondary`, where `<limit>` is `codex` or another
 * metered limit, whose name for people is in `x-<limit>-limit-name`.
 */
export function codexFromHeaders(headers: Record<string, string>): Reading | undefined {
	const { get, names } = headerReader(headers);
	const families = new Set<string>();
	for (const name of names) {
		const match = /^x-([a-z0-9-]{1,60})-primary-used-percent$/.exec(name);
		if (match !== null) families.add(match[1]!);
	}
	const windows: LimitWindow[] = [];
	for (const family of [...families].slice(0, 10)) {
		const id = limitId(family);
		const name = id === "codex" ? undefined : (text(get(`x-${family}-limit-name`)) ?? family);
		for (const position of ["primary", "secondary"] as const) {
			const usedPercent = percent(get(`x-${family}-${position}-used-percent`));
			if (usedPercent === undefined) continue;
			const minutes = number(get(`x-${family}-${position}-window-minutes`));
			const resetsAt = instant(get(`x-${family}-${position}-reset-at`)) ?? null;
			// As the Codex client does: a window of all zeroes is no window.
			if (usedPercent === 0 && !(minutes !== undefined && minutes > 0) && resetsAt === null) continue;
			const label = windowLabel(minutes) ?? (position === "primary" ? "Short window" : "Long window");
			windows.push({ id: `${id}.${position}`, label: name === undefined ? label : `${label} (${name})`, usedPercent, resetsAt });
		}
	}
	return windows.length === 0 ? undefined : { plan: null, windows };
}

/** The `codex.rate_limits` event Codex sends over a WebSocket: `plan_type` and `rate_limits.primary` / `secondary`. */
export function codexFromEvent(event: unknown, now = Date.now()): Reading | undefined {
	const data = object(event);
	if (data?.type !== "codex.rate_limits") return undefined;
	const limits = object(data.rate_limits);
	const named = text(data.metered_limit_name) ?? text(data.limit_name) ?? "codex";
	const id = limitId(named);
	const windows: LimitWindow[] = [];
	for (const position of ["primary", "secondary"] as const) {
		const window = codexWindow(limits?.[position], id, position, id === "codex" ? undefined : named, now);
		if (window !== undefined) windows.push(window);
	}
	const plan = planName(data.plan_type);
	return windows.length === 0 && plan === null ? undefined : { plan, windows };
}

/** The ChatGPT account a Codex token is for, from its own claims, as pi-ai and the Codex client read it. */
export function codexAccount(token: string): string | undefined {
	try {
		const payload = token.split(".")[1];
		if (payload === undefined || payload.length > 20_000) return undefined;
		const claims = object(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
		return text(object(claims?.["https://api.openai.com/auth"])?.chatgpt_account_id);
	} catch {
		return undefined;
	}
}

// ---- GitHub Copilot

/**
 * The `x-quota-snapshot-<quota>` headers on Copilot's answers, as VS Code's Copilot Chat reads them: URL-encoded
 * `ent` (the allowance, -1 for none), `rem` (percent remaining) and `rst` (the reset, ISO 8601). Premium requests are
 * what a subscription meters; chat is metered on the free plan; completions are not used by pi².
 */
export function copilotFromHeaders(headers: Record<string, string>): Reading | undefined {
	const { get, names } = headerReader(headers);
	const quotas = names
		.filter((name) => name.startsWith("x-quota-snapshot-"))
		.map((name) => name.slice("x-quota-snapshot-".length))
		.filter((quota) => quota !== "completions")
		// VS Code prefers premium_models to premium_interactions; both are the same allowance.
		.sort((a, b) => rank(a) - rank(b))
		.slice(0, 10);
	const windows: LimitWindow[] = [];
	const seen = new Set<string>();
	let unlimited = false;
	for (const quota of quotas) {
		const id = quota === "premium_models" || quota === "premium_interactions" ? "premium" : limitId(quota);
		if (id === "" || seen.has(id)) continue;
		let params: URLSearchParams;
		try {
			params = new URLSearchParams(get(`x-quota-snapshot-${quota}`) ?? "");
		} catch {
			continue;
		}
		if (number(params.get("ent")) === -1) {
			seen.add(id);
			unlimited = true;
			continue;
		}
		const remaining = number(params.get("rem"));
		if (remaining === undefined || remaining > 100 || remaining < -100) continue;
		const usedPercent = percent(Math.max(0, 100 - remaining));
		if (usedPercent === undefined) continue;
		seen.add(id);
		const label = id === "premium" ? "Premium requests" : id === "chat" ? "Chat messages" : words(quota);
		windows.push({ id, label, usedPercent, resetsAt: instant(params.get("rst")) ?? null });
	}
	if (windows.length === 0 && !unlimited) return undefined;
	return { plan: null, windows, ...(windows.length === 0 ? { note: "No limit on this plan." } : {}) };
}

function rank(quota: string): number {
	return ["premium_models", "premium_interactions", "chat"].indexOf(quota) + 1 || 10;
}

// ---- Kimi Code (subscription sign-in)

/**
 * The answer of `GET https://api.kimi.com/coding/v1/usages`, as open-source monitors read it: `usage` (the weekly
 * allowance as `limit`/`used`/`remaining`/`resetTime`), `limits[]` (rolling windows: `window.duration` +
 * `window.timeUnit`, and the same counts in `detail`), and in newer answers `usages.limit_5h` / `limit_7d` with a
 * `used_ratio`. The least certain of the shapes here: counts may come as strings.
 */
export function kimiFromUsage(body: unknown): Reading | undefined {
	const data = object(body);
	if (data === undefined) return undefined;
	const windows: LimitWindow[] = [];
	const push = (window: LimitWindow) => !windows.some((w) => w.id === window.id) && windows.push(window);
	const counted = (raw: unknown, id: string, label: string) => {
		const detail = object(raw);
		const limit = number(detail?.limit);
		if (detail === undefined || limit === undefined || limit <= 0) return;
		const remaining = number(detail.remaining);
		const used = number(detail.used) ?? (remaining === undefined ? undefined : limit - remaining);
		const usedPercent = used === undefined ? undefined : percent(Math.max(0, (used / limit) * 100));
		if (usedPercent !== undefined) push({ id, label, usedPercent, resetsAt: instant(detail.resetTime ?? detail.reset_time ?? detail.resetAt) ?? null });
	};
	const units: Record<string, number> = { TIME_UNIT_MINUTE: 1, TIME_UNIT_HOUR: 60, TIME_UNIT_DAY: 1_440, TIME_UNIT_WEEK: 10_080 };
	for (const raw of Array.isArray(data.limits) ? data.limits.slice(0, 10) : []) {
		const item = object(raw);
		const window = object(item?.window);
		const duration = number(window?.duration);
		const unit = typeof window?.timeUnit === "string" ? units[window.timeUnit] : undefined;
		const minutes = duration === undefined || unit === undefined ? undefined : duration * unit;
		const label = windowLabel(minutes);
		if (minutes !== undefined && label !== undefined) counted(item?.detail, idForMinutes(minutes), label);
	}
	const ratios = object(data.usages);
	for (const [key, id, label] of [
		["limit_5h", "five_hour", "5-hour window"],
		["limit_7d", "seven_day", "This week"],
	] as const) {
		const entry = object(ratios?.[key]);
		const usedPercent = fraction(entry?.used_ratio ?? entry?.usedRatio);
		if (usedPercent !== undefined) push({ id, label, usedPercent, resetsAt: instant(entry?.reset_time ?? entry?.resetTime) ?? null });
	}
	counted(data.usage, "seven_day", "This week");
	if (windows.length === 0) return undefined;
	return { plan: planName(object(object(data.user)?.membership)?.level), windows };
}

// ---- Which provider reports how

type UsageAddress = {
	/** Who answers, for messages: "Anthropic did not answer". */
	name: string;
	url(): string;
	headers(auth: ModelAuth): Record<string, string>;
	parse(body: unknown): Reading | undefined;
};

type Source = {
	headers?: (headers: Record<string, string>) => Reading | undefined;
	event?: (event: unknown) => Reading | undefined;
	usage?: UsageAddress;
};

class LimitsError extends Error {
	/** How long to leave the provider alone after this, beyond the usual minute. */
	readonly backoffMs: number;
	constructor(message: string, backoffMs = 0) {
		super(message);
		this.backoffMs = backoffMs;
	}
}

/**
 * TEST ONLY. An address from the environment that stands in for a provider's usage address, accepted only when it is on
 * this Mac: the request carries the sign-in's token, so a setting must never be able to send it anywhere else.
 */
function testAddress(variable: TestSwitch): string | undefined {
	const value = testSwitch(variable);
	if (value === undefined || value === "") return undefined;
	try {
		const host = new URL(value).hostname;
		return host === "127.0.0.1" || host === "localhost" || host === "[::1]" ? value : undefined;
	} catch {
		return undefined;
	}
}

function bearer(auth: ModelAuth): string {
	const header = Object.entries(auth.headers ?? {}).find(([name]) => name.toLowerCase() === "authorization")?.[1];
	const token = auth.apiKey ?? (typeof header === "string" ? header.replace(/^Bearer\s+/i, "") : undefined);
	if (token === undefined || token === "") throw new LimitsError("The sign-in gave no token. Signing in again in Settings › Providers should fix it.");
	return token;
}

/** Keyed by pi-ai provider id. A signed-in subscription not listed here does not report its limits. */
export const SOURCES: Record<string, Source> = {
	anthropic: {
		headers: anthropicFromHeaders,
		usage: {
			name: "Anthropic",
			url: () => testAddress("PI2_LIMITS_ANTHROPIC_URL") ?? "https://api.anthropic.com/api/oauth/usage",
			headers: (auth) => ({ authorization: `Bearer ${bearer(auth)}`, "anthropic-beta": "oauth-2025-04-20" }),
			parse: anthropicFromUsage,
		},
	},
	"openai-codex": {
		headers: codexFromHeaders,
		event: codexFromEvent,
		usage: {
			name: "OpenAI",
			url: () => testAddress("PI2_LIMITS_CODEX_URL") ?? "https://chatgpt.com/backend-api/wham/usage",
			headers: (auth) => {
				const token = bearer(auth);
				const account = codexAccount(token);
				if (account === undefined) throw new LimitsError("The sign-in does not name a ChatGPT account. Signing in again in Settings › Providers may fix it.");
				return { authorization: `Bearer ${token}`, "chatgpt-account-id": account };
			},
			parse: (body) => codexFromUsage(body),
		},
	},
	"github-copilot": { headers: copilotFromHeaders },
	"kimi-coding": {
		usage: {
			name: "Kimi",
			url: () => testAddress("PI2_LIMITS_KIMI_URL") ?? "https://api.kimi.com/coding/v1/usages",
			headers: (auth) => ({ authorization: `Bearer ${bearer(auth)}` }),
			parse: kimiFromUsage,
		},
	},
};

// ---- Watching the answers

type Observers = { onResponse?(headers: Record<string, string>): void; onEvent?(event: unknown): void };
type StreamOptions = {
	onResponse?: (response: ProviderResponse, model: never) => void | Promise<void>;
	onProviderStreamEvent?: (event: unknown, model: never) => void | Promise<void>;
};

/**
 * The provider, unchanged except that its requests also report their response headers and stream events to
 * `observers`, after any callbacks the caller set (which still run). A throwing observer is ignored: pi-ai would
 * otherwise treat a failure in a stream-event callback as a failed request.
 */
export function observed(provider: Provider, observers: Observers): Provider {
	const wrap = (options: StreamOptions | undefined): StreamOptions => {
		const own = options ?? {};
		return {
			...own,
			...(observers.onResponse === undefined
				? {}
				: {
						onResponse: async (response, model) => {
							try {
								observers.onResponse!(response?.headers ?? {});
							} catch {}
							await own.onResponse?.(response, model);
						},
					}),
			...(observers.onEvent === undefined
				? {}
				: {
						onProviderStreamEvent: async (event, model) => {
							try {
								observers.onEvent!(event);
							} catch {}
							await own.onProviderStreamEvent?.(event, model);
						},
					}),
		};
	};
	type Stream = (model: unknown, context: unknown, options?: StreamOptions) => unknown;
	return new Proxy(provider, {
		get(target, key) {
			if (key === "stream" || key === "streamSimple") {
				const original = target[key] as unknown as Stream;
				return (model: unknown, context: unknown, options?: StreamOptions) => original.call(target, model, context, wrap(options));
			}
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

// ---- In words, for an agent that hands out work (delegate's result, sub_chats' list)

/** "the Anthropic subscription (Max)": a subscription, as an agent that may hand work to several is told it. */
export function subscriptionWords(view: Pick<ProviderLimits, "name" | "plan">): string {
	return `the ${view.name} subscription${view.plan === null ? "" : ` (${view.plan})`}`;
}

/** "at 15:30 (in 1 h 12 min)", "on Friday 21 November at 09:00 (in 3 days)", in the Mac's local time. */
export function resetWords(resetsAt: number, now: number): string {
	const at = new Date(resetsAt);
	const today = at.toDateString() === new Date(now).toDateString();
	const when = today ? `at ${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}` : `on ${plainMoment(resetsAt, now)}`;
	return `${when} (in ${duration(resetsAt - now)})`;
}

/** "5-hour window 84% used, resets at 15:30 (in 1 h 12 min)". */
export function windowWords(window: LimitWindow, now: number): string {
	const label = /^[A-Z][a-z]/.test(window.label) ? window.label.charAt(0).toLowerCase() + window.label.slice(1) : window.label;
	const used = window.usedPercent >= 100 ? "used up" : `${window.usedPercent}% used`;
	if (window.resetsAt === null) return `${label} ${used}, reset time not reported`;
	if (window.resetsAt <= now) return `${label} reset ${duration(now - window.resetsAt)} ago (it read ${window.usedPercent}% before that; not read again since)`;
	return `${label} ${used}, resets ${resetWords(window.resetsAt, now)}`;
}

/** What a run refused for a limit does, so that an agent does not take a full window for work lost. */
const REFUSED = "A run the provider refuses for its limit waits for the reset and carries on by itself.";

/**
 * The line `delegate`'s result ends with when a window of the subscription the sub-chat ran on is `NEARLY_USED_UP` or
 * more; undefined otherwise. A window whose reset has passed since it was read is not counted.
 */
export function nearlyUsedUp(view: ProviderLimits | undefined, now: number): string | undefined {
	const full = (view?.windows ?? []).filter((window) => window.usedPercent >= NEARLY_USED_UP && (window.resetsAt === null || window.resetsAt > now));
	if (view === undefined || full.length === 0) return undefined;
	return `Plan limits: ${subscriptionWords(view)}, which this sub-chat runs on, has ${full.map((window) => windowWords(window, now)).join("; ")}. ${REFUSED}`;
}

/** "15:30 (in 1 h 12 min)", "Friday 21 November at 09:00 (in 3 days)": for a sentence with its own "until". */
function untilWords(at: number, now: number): string {
	return resetWords(at, now).replace(/^(at|on) /, "");
}

/**
 * The line `delegate`'s result ends with for a provider whose limit a refusal said is used up until a time it named
 * (#556): the same kind of line a subscription gets, so that an agent starts no more work there. Undefined when nothing
 * of the kind is known, as for a provider that named no time.
 */
export function usedUpUntil(window: Remembered | undefined, now: number): string | undefined {
	if (window === undefined) return undefined;
	return `Plan limits: ${window.providerName}'s limit is used up until ${untilWords(window.until, now)}, as its refusal said. ${REFUSED}`;
}

/**
 * How every signed-in subscription's windows stand, for `sub_chats`' list: `users` names, by provider id, who among the
 * caller and the agents it can hand work to runs on each. `remembered` adds the providers whose limit a refusal said is
 * used up until a time it named, which a subscription pi² reads the windows of says of itself (#556).
 */
export function limitsReport(views: ProviderLimits[], users: ReadonlyMap<string, string[]>, now: number, remembered: readonly Remembered[] = []): string[] {
	if (views.length === 0 && remembered.length === 0) return ["Plan limits: no subscription is signed in, so there are no plan windows to watch."];
	const lines = [`Plan limits, as last read. ${REFUSED}`];
	for (const view of views) {
		const who = users.get(view.id) ?? [];
		const name = `${subscriptionWords(view).replace(/^the /, "")}${who.length === 0 ? ", which none of your agents runs on" : `, which ${listWords(who)} run${who.length === 1 ? "s" : ""} on`}`;
		let standing: string;
		if (view.reports === "none") standing = "it does not report its limits.";
		else if (view.windows.length > 0) standing = `${view.windows.map((window) => windowWords(window, now)).join("; ")}. Read ${view.fetchedAt === null ? "at an unknown time" : `${duration(now - view.fetchedAt)} ago`}${view.source === "responses" ? ", from the answer to a request" : ""}.`;
		else if (view.fetchedAt !== null) standing = `${view.note ?? "no limits reported right now."}`;
		else standing = view.reports === "responses" ? "not known until a request on it has been answered." : "not read yet.";
		const failed = view.error === null ? "" : ` The last check failed: ${view.error.replace(/\.$/, "")}.`;
		lines.push(`- ${name.charAt(0).toUpperCase()}${name.slice(1)}: ${standing}${failed}`);
	}
	for (const window of remembered) {
		// A subscription pi² watches says its own windows, in its line above.
		if (views.some((view) => view.id === window.provider)) continue;
		const who = users.get(window.provider) ?? [];
		const name = `${window.providerName}${who.length === 0 ? ", which none of your agents runs on" : `, which ${listWords(who)} run${who.length === 1 ? "s" : ""} on`}`;
		lines.push(`- ${name}: its limit is used up until ${untilWords(window.until, now)}, as a refusal said. A run that asks it before then waits for that time.`);
	}
	return lines;
}

/** "Forge", "Forge and Scout", "this conversation, Forge and Scout". */
function listWords(names: string[]): string {
	return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

// ---- The tracker

/** The least time between two requests to one provider's usage address. Shorter only in tests, in a development engine. */
const MIN_INTERVAL_MS = ((value) => (Number.isFinite(value) && value >= 0 ? value : 60_000))(Number(testSwitch("PI2_LIMITS_MIN_INTERVAL_MS") ?? 60_000));
/** How long a usage address has to answer. */
const FETCH_TIMEOUT_MS = 6_000;
/** Renewing a token is pi-ai's work and has its own limit; this only stops waiting for it. */
const AUTH_TIMEOUT_MS = 20_000;
/** After the last answer of a run, wait this long before asking, so one run is asked about once. */
const AFTER_RUN_MS = 15_000;
/** A reading from the answers this recent makes asking the usage address unnecessary. */
const FRESH_MS = 2 * 60_000;
/** At start, a reading older than this is checked again. */
const STALE_MS = 10 * 60_000;
/** After "too many requests": at least this long, at most an hour, whatever the provider says. */
const BACKOFF_MS = 5 * 60_000;

type Stored = Reading & { fetchedAt: number; source: "usage" | "responses" };

type State = {
	reading?: Stored;
	error?: { message: string; at: number };
	lastAttempt: number;
	backoffUntil: number;
	inFlight?: Promise<void>;
	afterRun?: ReturnType<typeof setTimeout>;
};

/** A stored reading, or undefined if the file holds something else. */
function storedReading(raw: unknown): Stored | undefined {
	const data = object(raw);
	const fetchedAt = number(data?.fetchedAt);
	if (data === undefined || fetchedAt === undefined || (data.source !== "usage" && data.source !== "responses") || !Array.isArray(data.windows)) return undefined;
	const windows: LimitWindow[] = [];
	for (const item of data.windows.slice(0, 30)) {
		const window = object(item);
		const id = text(window?.id);
		const label = text(window?.label);
		const usedPercent = percent(window?.usedPercent);
		if (id === undefined || label === undefined || usedPercent === undefined) return undefined;
		windows.push({ id, label, usedPercent, resetsAt: number(window?.resetsAt) ?? null });
	}
	const note = text(data.note);
	return { plan: text(data.plan) ?? null, windows, ...(note === undefined ? {} : { note }), fetchedAt, source: data.source };
}

function retryAfterMs(value: string | null): number {
	const seconds = number(value);
	const ms = seconds !== undefined ? seconds * 1000 : value !== null && !Number.isNaN(Date.parse(value)) ? Date.parse(value) - Date.now() : 0;
	return Math.min(60 * 60_000, Math.max(BACKOFF_MS, ms));
}

/** Asks one usage address. Throws a LimitsError with a message fit for the person; never one that holds a token. */
async function askUsage(engine: Engine, id: string, address: UsageAddress, signal: AbortSignal): Promise<Reading> {
	let auth: ModelAuth;
	try {
		const result = await engine.providers().models.getAuth(id, { signal: AbortSignal.any([signal, AbortSignal.timeout(AUTH_TIMEOUT_MS)]) });
		if (result === undefined || result.source !== "OAuth") throw new LimitsError("Not signed in with a subscription.");
		auth = result.auth;
	} catch (error) {
		if (error instanceof LimitsError) throw error;
		throw new LimitsError("The sign-in could not be renewed. Signing in again in Settings › Providers should fix it.");
	}
	signal.throwIfAborted();
	const url = address.url();
	let response: Response;
	let body: string;
	try {
		response = await fetch(url, {
			headers: { accept: "application/json", "user-agent": "pi2", ...address.headers(auth) },
			// The token is for this address only: never follow it somewhere else.
			redirect: "error",
			signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
		});
		signal.throwIfAborted();
		if (!response.ok) {
			// What a refusal says is not needed (and could quote the request): let the connection go.
			void response.body?.cancel().catch(() => {});
			if (response.status === 429) throw new LimitsError(`${address.name} asked pi² to check less often. It will try again later.`, retryAfterMs(response.headers.get("retry-after")));
			if (response.status === 401 || response.status === 403) {
				throw new LimitsError(`${address.name} refused to say (${response.status}). If this keeps happening, signing in again in Settings › Providers may help.`);
			}
			throw new LimitsError(`${address.name} answered ${response.status}.`);
		}
		body = await response.text();
	} catch (error) {
		if (error instanceof LimitsError) throw error;
		// The message of a failed fetch can quote a header, so it is not passed on.
		const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
		throw new LimitsError(timedOut ? `${address.name} did not answer within ${FETCH_TIMEOUT_MS / 1000} seconds.` : `Could not reach ${new URL(url).host}.`);
	}
	signal.throwIfAborted();
	if (body.length > 1_000_000) throw new LimitsError(UNREADABLE);
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		throw new LimitsError(UNREADABLE);
	}
	const reading = address.parse(parsed);
	if (reading === undefined) throw new LimitsError(UNREADABLE);
	return reading;
}

let engineLifetime: AbortSignal | undefined;
export function wireLimitsLifetime(signal: AbortSignal): void { engineLifetime = signal; }

class LimitsTracker {
	readonly #engine: Engine;
	readonly #path: string;
	readonly #lifetime = new AbortController();
	readonly #signal = engineLifetime === undefined ? this.#lifetime.signal : AbortSignal.any([this.#lifetime.signal, engineLifetime]);
	readonly #states = new Map<string, State>();
	/** Signed-in subscriptions, in the providers' order. */
	#signedIn: string[] = [];
	#broadcastTimer: ReturnType<typeof setTimeout> | undefined;
	#saveTimer: ReturnType<typeof setTimeout> | undefined;
	/** Notices in the Inbox, oldest first. */
	#notices: LimitNotice[] = [];
	/**
	 * The windows noticed, by `provider:window`, with the reset they were noticed before: one is not noticed again until
	 * that reset has passed, or a reading shows it below `NEARLY_USED_UP` (a reset nobody said the time of).
	 */
	#noticed = new Map<string, number | null>();
	/**
	 * By provider, the episode (by when it began) whose "limit reached" notice the person dismissed: not shown again while
	 * it lasts. Carrying on is news of its own, and is.
	 */
	#quiet = new Map<string, number>();
	/** The conversations with work going, as the engine last said. */
	#working: ReadonlySet<number> = new Set();
	/**
	 * The provider each of those runs on, once looked up: a window past `NOTICE_PERCENT` with no run on it is looked at
	 * again at every change in what is running, and that should not read every conversation's settings each time.
	 */
	readonly #providerOf = new Map<number, string>();
	#checking = false;
	#checkAgain = false;
	#expiryTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(engine: Engine) {
		this.#engine = engine;
		this.#path = join(engine.home, "limits.json");
		this.#load();
		const models = engine.providers().models;
		for (const provider of models.getProviders()) {
			const source = SOURCES[provider.id];
			if (provider.auth.oauth?.isSubscription !== true || (source?.headers === undefined && source?.event === undefined)) continue;
			const id = provider.id;
			models.setProvider(
				observed(provider, {
					onResponse: source.headers === undefined ? undefined : (headers) => this.#answered(id, source.headers!(headers)),
					onEvent:
						source.event === undefined
							? undefined
							: (event) => {
									const type = object(event)?.type;
									// Stream events come by the hundred; only these two say anything here.
									if (type === "codex.rate_limits" || type === "response.completed") this.#answered(id, source.event!(event));
								},
				}),
			);
		}
		void this.#start().catch((error) => engine.log("limits: first look failed:", error instanceof Error ? error.name : "error"));
	}

	event(): { event: "limits"; providers: ProviderLimits[]; notices: LimitNotice[] } {
		return { event: "limits", providers: this.views(), notices: this.#notices.map(capNotice) };
	}

	notice(id: string): LimitNotice | undefined {
		return this.#notices.find((notice) => notice.id === id);
	}

	/** Every signed-in subscription's windows, as Usage shows them. */
	views(): ProviderLimits[] {
		return this.#signedIn.map((id) => this.#view(id));
	}

	/** `limits.dismiss` `{ id }`: the person has read a notice. Its window is not noticed again before it resets. */
	dismiss(params: Record<string, unknown>): Promise<unknown> {
		const before = this.#notices.length;
		const reached = this.#notices.find((notice) => notice.id === params.id && notice.stage === "reached");
		if (reached?.reachedAt !== undefined) this.#quiet.set(reached.provider, reached.reachedAt);
		this.#notices = this.#notices.filter((notice) => notice.id !== params.id);
		if (this.#notices.length !== before) {
			this.#saveSoon();
			this.#broadcastNow();
		}
		return Promise.resolve({});
	}

	/**
	 * A provider's limit was reached, work carried on, or nothing waits for it any more (limitwait.ts): the notice of its
	 * window goes on to that stage, or one is made for it.
	 */
	episode(change: EpisodeChange): void {
		const { phase, episode, at } = change;
		const id = episode.provider;
		if (phase === "reached" && this.#quiet.get(id) === episode.since) return;
		if (phase !== "reached" && this.#quiet.delete(id)) this.#saveSoon();
		const view = this.#signedIn.includes(id) ? this.#view(id) : undefined;
		const open = this.#notices.filter((notice) => notice.provider === id && notice.stage !== "carried_on");
		// The one this episode already turned to `reached`, else the one of the window that refused.
		const window = refusedWindow(view?.windows ?? [], episode.until, episode.told, at);
		let notice = open.find((each) => each.stage === "reached") ?? (window === undefined ? undefined : open.find((each) => each.window === window.id));
		if (phase === "ended") {
			// Nobody waits any more and nothing was answered: the runs were stopped. A notice that says they wait is no
			// longer true, and goes.
			if (notice?.stage !== "reached") return;
			this.#notices = this.#notices.filter((each) => each !== notice);
			this.#engine.log(`limits: nothing waits for ${episode.providerName}'s limit any more; its notice is taken out of the Inbox`);
			this.#saveSoon();
			this.#broadcastNow();
			return;
		}
		const ids = phase === "reached" ? episode.waiting : episode.runs;
		const runs = this.#noticeRuns(ids);
		if (notice === undefined) {
			notice = {
				id: `${id}:${window?.id ?? "limit"}:${at}`,
				provider: id,
				name: view?.name ?? episode.providerName,
				plan: view?.plan ?? null,
				window: window?.id ?? "",
				label: window?.label ?? "",
				usedPercent: window?.usedPercent ?? null,
				resetsAt: window?.resetsAt ?? null,
				at,
				stage: phase,
				runs: [],
			};
			this.#notices.push(notice);
		}
		if (notice.stage === undefined || notice.stage === "nearly") notice.nearlyAt ??= notice.at;
		if (window !== undefined && notice.window === window.id) {
			notice.usedPercent = window.usedPercent;
			notice.resetsAt = window.resetsAt;
			// The window is not noticed at 90% again before it resets: it was noticed for more than that.
			this.#noticed.set(`${id}:${window.id}`, window.resetsAt);
		}
		notice.reachedAt ??= episode.since;
		notice.runs = runs;
		delete notice.more;
		const stage = phase === "reached" ? "reached" : "carried_on";
		if (notice.stage !== stage || notice.waiting === undefined) {
			const one = ids.length === 1;
			const who = `${one ? "1 run" : `${ids.length} runs`} (conversation${one ? "" : "s"} ${ids.join(", ")})`;
			const when = new Date(episode.until).toISOString().replace(/\.\d+Z$/, "Z");
			this.#engine.log(
				phase === "reached"
					? `limits: ${episode.providerName}'s limit is reached${window === undefined ? "" : ` (${window.label.toLowerCase()})`}: ${who} wait${one ? "s" : ""} ${episode.told ? `until ${when}, the time it named` : `with no time named, asking again at ${when}`}; a notice is in the Inbox`
					: `limits: ${episode.providerName} answered again after ${duration(at - episode.since)}: its limit has reset, and the ${who} that waited carr${one ? "ies" : "y"} on`,
			);
		}
		if (phase === "reached") {
			notice.stage = "reached";
			notice.waiting = episode.waiting.length;
			notice.until = episode.until;
			notice.told = episode.told;
		} else {
			notice.stage = "carried_on";
			notice.carriedOnAt = at;
			notice.waiting = 0;
		}
		this.#saveSoon();
		this.#broadcastNow();
		this.#armExpiry(at);
	}

	/** What a notice says of each of these conversations. */
	#noticeRuns(ids: readonly number[]): NoticeRun[] {
		const conversations = this.#engine.library().conversations;
		const agents = this.#engine.agents();
		return ids.flatMap((id) => {
			const meta = conversations[String(id)];
			if (meta === undefined) return [];
			return [{ conversationId: id, rootConversationId: meta.parent ?? id, title: meta.title, agentName: agentOf(meta, agents)?.name ?? null, subChat: meta.parent !== undefined }];
		});
	}

	/** Which conversations have work going changed. */
	runsChanged(working: ReadonlySet<number>): void {
		this.#working = working;
		for (const id of this.#providerOf.keys()) if (!working.has(id)) this.#providerOf.delete(id);
		if (working.size > 0 && this.#due(Date.now()).length > 0) this.#checkSoon();
	}

	/** `limits.refresh`: ask every signed-in subscription, or the one named, subject to the usual limits on asking. */
	async refresh(params: Record<string, unknown>): Promise<unknown> {
		const id = typeof params.id === "string" ? params.id : undefined;
		await this.#updateSignedIn();
		if (this.#signal.aborted) return this.event();
		if (id !== undefined && !this.#signedIn.includes(id)) throw new Error("That subscription is not signed in.");
		await Promise.all((id === undefined ? this.#signedIn : [id]).map((each) => this.#ask(each)));
		if (!this.#signal.aborted) this.#broadcastNow();
		return this.event();
	}

	/** Someone signed in or out: drop what belonged to a subscription that is gone, ask about one that is new. */
	async providersChanged(): Promise<void> {
		const before = new Set(this.#signedIn);
		await this.#updateSignedIn();
		if (this.#signal.aborted) return;
		for (const id of this.#signedIn) if (!before.has(id)) void this.#ask(id);
		this.#broadcastSoon();
	}

	async #start(): Promise<void> {
		await this.#updateSignedIn();
		if (this.#signal.aborted) return;
		for (const id of this.#signedIn) {
			const reading = this.#states.get(id)?.reading;
			if (reading === undefined || Date.now() - reading.fetchedAt > STALE_MS) void this.#ask(id);
		}
		this.#broadcastSoon();
	}

	#state(id: string): State {
		let state = this.#states.get(id);
		if (state === undefined) {
			state = { lastAttempt: 0, backoffUntil: 0 };
			this.#states.set(id, state);
		}
		return state;
	}

	async #updateSignedIn(): Promise<void> {
		if (this.#signal.aborted) return;
		const providers = this.#engine.providers();
		const ids = await providers.subscriptionProviders().catch(() => undefined);
		// The Keychain could not be read: keep what was known rather than forget every reading.
		if (ids === undefined || this.#signal.aborted) return;
		this.#signedIn = providers.models
			.getProviders()
			.map((provider) => provider.id)
			.filter((id) => ids.has(id));
		let dropped = false;
		for (const [id, state] of this.#states) {
			if (ids.has(id)) continue;
			clearTimeout(state.afterRun);
			this.#states.delete(id);
			dropped = true;
		}
		// A subscription signed out takes its notices of windows nearly used up with it. One that its limit was reached is
		// about runs, and ends with them (`episode`): it may be a key's or an endpoint's, which no sign-in names.
		const notices = this.#notices.filter((notice) => ids.has(notice.provider) || (notice.stage ?? "nearly") !== "nearly");
		if (notices.length !== this.#notices.length) {
			this.#notices = notices;
			dropped = true;
		}
		for (const key of this.#noticed.keys()) {
			if (ids.has(key.slice(0, key.indexOf(":")))) continue;
			this.#noticed.delete(key);
			dropped = true;
		}
		if (dropped) this.#saveSoon();
	}

	// ---- Notices: a window past NOTICE_PERCENT with runs on its subscription going

	/** The windows past `NOTICE_PERCENT` and not yet noticed in this reset. */
	#due(now: number): { id: string; window: LimitWindow }[] {
		const due: { id: string; window: LimitWindow }[] = [];
		for (const id of this.#signedIn) {
			// Its limit is reached already, and the notice says so: 90% of another window is no news.
			if (this.#notices.some((notice) => notice.provider === id && notice.stage === "reached")) continue;
			for (const window of this.#states.get(id)?.reading?.windows ?? []) {
				if (window.usedPercent < NOTICE_PERCENT || (window.resetsAt !== null && window.resetsAt <= now)) continue;
				const noticed = this.#noticed.get(`${id}:${window.id}`);
				if (noticed !== undefined && (noticed === null || noticed > now)) continue;
				due.push({ id, window });
			}
		}
		return due;
	}

	/** Look for windows to notice, one look at a time: one asked for meanwhile follows the one under way. */
	#checkSoon(): void {
		if (this.#checking) {
			this.#checkAgain = true;
			return;
		}
		this.#checking = true;
		void (async () => {
			try {
				do {
					this.#checkAgain = false;
					await this.#check();
				} while (this.#checkAgain);
			} catch (error) {
				this.#engine.log("limits: could not look for a window nearly used up:", error instanceof Error ? error.message : String(error));
			} finally {
				this.#checking = false;
			}
		})();
	}

	async #check(): Promise<void> {
		const now = Date.now();
		let changed = this.#expire(now);
		const due = this.#due(now);
		if (due.length > 0 && this.#working.size > 0) {
			const runs = await this.#runsByProvider([...this.#working]);
			for (const { id, window } of due) {
				const on = runs.get(id) ?? [];
				if (on.length === 0) continue;
				const view = this.#view(id);
				this.#noticed.set(`${id}:${window.id}`, window.resetsAt);
				this.#notices.push({
					id: `${id}:${window.id}:${now}`,
					provider: id,
					name: view.name,
					plan: view.plan,
					window: window.id,
					label: window.label,
					usedPercent: window.usedPercent,
					resetsAt: window.resetsAt,
					at: now,
					stage: "nearly",
					nearlyAt: now,
					runs: on,
				});
				const reset = window.resetsAt === null ? "no reset time reported" : `resets ${new Date(window.resetsAt).toISOString()}`;
				this.#engine.log(`limits: ${view.name}, ${window.label.toLowerCase()} ${window.usedPercent}% used (${reset}), with ${on.length} conversation${on.length === 1 ? "" : "s"} working on it: ${on.map((run) => run.conversationId).join(", ")}; a notice is in the Inbox`);
				changed = true;
			}
		}
		if (!changed) return;
		this.#saveSoon();
		this.#broadcastSoon();
		this.#armExpiry(now);
	}

	/** Forget what has reset: notices of a window whose reset has passed go, and the window can be noticed again. */
	#expire(now: number): boolean {
		let changed = false;
		for (const [key, resetsAt] of this.#noticed) {
			if (resetsAt === null || resetsAt > now) continue;
			this.#noticed.delete(key);
			changed = true;
		}
		const notices = this.#notices.filter((notice) => {
			const ends = noticeEnds(notice);
			return ends === null || ends > now;
		});
		if (notices.length !== this.#notices.length) {
			this.#notices = notices;
			changed = true;
		}
		return changed;
	}

	/** Look again when the first notice's window resets, so that it leaves the Inbox then. */
	#armExpiry(now: number): void {
		clearTimeout(this.#expiryTimer);
		const next = Math.min(...this.#notices.map((notice) => noticeEnds(notice) ?? Number.POSITIVE_INFINITY));
		if (!Number.isFinite(next)) return;
		// At most a day at a time: a timer cannot wait a week, and the clock may have been changed meanwhile.
		this.#expiryTimer = setTimeout(() => this.#checkSoon(), Math.min(Math.max(0, next - now) + 1_000, 86_400_000));
		this.#expiryTimer.unref();
	}

	/** The conversations among `ids` working on a model of each provider, with what a notice says of each. */
	async #runsByProvider(ids: number[]): Promise<Map<string, NoticeRun[]>> {
		const conversations = this.#engine.library().conversations;
		const agents = this.#engine.agents();
		const byProvider = new Map<string, NoticeRun[]>();
		for (const id of ids.sort((a, b) => a - b)) {
			let provider = this.#providerOf.get(id);
			if (provider === undefined) {
				const doc = (await this.#engine
					.harness()
					.snapshot(AgentDoc, id as unknown as ConversationId, this.#engine.context())
					.catch(() => undefined)) as { model?: { provider?: string } } | undefined;
				provider = doc?.model?.provider;
				if (provider !== undefined && this.#working.has(id)) this.#providerOf.set(id, provider);
			}
			const meta = conversations[String(id)];
			if (provider === undefined || meta === undefined) continue;
			const runs = byProvider.get(provider) ?? [];
			runs.push({
				conversationId: id,
				rootConversationId: meta.parent ?? id,
				title: meta.title,
				agentName: agentOf(meta, agents)?.name ?? null,
				subChat: meta.parent !== undefined,
			});
			byProvider.set(provider, runs);
		}
		return byProvider;
	}

	/** What an answer to a request said, if anything. A run on a subscription also leads to asking, once it is over. */
	#answered(id: string, reading: Reading | undefined): void {
		// Only for a subscription sign-in: the same provider used with a key has no plan windows to show.
		if (this.#signal.aborted || !this.#signedIn.includes(id)) return;
		if (reading !== undefined) this.#record(id, reading, "responses");
		if (SOURCES[id]?.usage === undefined) return;
		const state = this.#state(id);
		clearTimeout(state.afterRun);
		state.afterRun = setTimeout(() => {
			state.afterRun = undefined;
			const reading = this.#states.get(id)?.reading;
			// The answers carried the figures: nothing to ask.
			if (reading?.source === "responses" && Date.now() - reading.fetchedAt < FRESH_MS) return;
			void this.#ask(id);
		}, AFTER_RUN_MS);
		state.afterRun.unref();
	}

	/**
	 * A reading from the usage address replaces the last one. One from an answer updates the windows it names and
	 * keeps the others: a Codex answer can carry one limit at a time.
	 */
	#record(id: string, reading: Reading, source: "usage" | "responses"): void {
		const state = this.#state(id);
		const previous = state.reading;
		let windows = reading.windows;
		if (source === "responses" && previous !== undefined) {
			const fresh = new Map(reading.windows.map((window) => [window.id, window]));
			windows = [...previous.windows.map((window) => fresh.get(window.id) ?? window), ...reading.windows.filter((window) => !previous.windows.some((old) => old.id === window.id))];
		}
		const note = reading.note ?? (source === "responses" && windows.length === 0 ? previous?.note : undefined);
		state.reading = { plan: reading.plan ?? previous?.plan ?? null, windows, ...(note === undefined ? {} : { note }), fetchedAt: Date.now(), source };
		state.error = undefined;
		// A window read well below where it was noticed has reset, whether or not anyone said when it would.
		for (const window of windows) if (window.usedPercent < NEARLY_USED_UP) this.#noticed.delete(`${id}:${window.id}`);
		this.#broadcastSoon();
		this.#saveSoon();
		if (this.#working.size > 0 && this.#due(Date.now()).length > 0) this.#checkSoon();
	}

	/** Asks the provider's usage address, unless it was asked within the minute, asked to be left alone, or is being asked. */
	#ask(id: string): Promise<void> {
		const address = SOURCES[id]?.usage;
		if (address === undefined || this.#signal.aborted) return Promise.resolve();
		const state = this.#state(id);
		if (state.inFlight !== undefined) return state.inFlight;
		const now = Date.now();
		if (now - state.lastAttempt < MIN_INTERVAL_MS || now < state.backoffUntil) return Promise.resolve();
		state.lastAttempt = now;
		state.inFlight = (async () => {
			try {
				this.#broadcastSoon();
				const reading = await askUsage(this.#engine, id, address, this.#signal);
				if (!this.#signal.aborted && this.#states.get(id) === state) this.#record(id, reading, "usage");
			} catch (error) {
				if (this.#signal.aborted) return;
				const message = error instanceof LimitsError ? error.message : UNREADABLE;
				if (error instanceof LimitsError) state.backoffUntil = Date.now() + error.backoffMs;
				state.error = { message, at: Date.now() };
				// Only the plain message, or the kind of an unexpected error: never what it quotes.
				this.#engine.log("limits:", id, error instanceof LimitsError ? message : `unexpected ${error instanceof Error ? error.name : typeof error}`);
			} finally {
				state.inFlight = undefined;
				this.#broadcastSoon();
			}
		})();
		return state.inFlight;
	}

	#view(id: string): ProviderLimits {
		const source = SOURCES[id];
		const state = this.#states.get(id);
		const reading = state?.reading;
		return {
			id,
			name: this.#engine.providers().models.getProvider(id)?.name ?? id,
			plan: reading?.plan ?? null,
			note: reading?.note ?? null,
			reports: source?.usage !== undefined ? "usage" : source?.headers !== undefined || source?.event !== undefined ? "responses" : "none",
			windows: reading?.windows ?? [],
			fetchedAt: reading?.fetchedAt ?? null,
			source: reading?.source ?? null,
			error: state?.error?.message ?? null,
			errorAt: state?.error?.at ?? null,
			refreshing: state?.inFlight !== undefined,
		};
	}

	#broadcastSoon(): void {
		if (this.#signal.aborted || this.#broadcastTimer !== undefined) return;
		this.#broadcastTimer = setTimeout(() => this.#broadcastNow(), 150);
		this.#broadcastTimer.unref();
	}

	#broadcastNow(): void {
		clearTimeout(this.#broadcastTimer);
		this.#broadcastTimer = undefined;
		if (this.#signal.aborted) return;
		try {
			this.#engine.broadcast(this.event());
		} catch {
			// While the engine is still starting there is no one to send to yet (and no list of them); an app that
			// connects later is sent the current state anyway.
		}
	}

	#load(): void {
		try {
			const stored = object(JSON.parse(readFileSync(this.#path, "utf8")));
			const readings = object(stored?.readings) ?? {};
			for (const [id, raw] of Object.entries(readings)) {
				const reading = storedReading(raw);
				if (reading !== undefined) this.#state(id).reading = reading;
			}
			for (const [provider, since] of Object.entries(object(stored?.quiet) ?? {})) if (typeof since === "number") this.#quiet.set(provider, since);
			for (const [key, resetsAt] of Object.entries(object(stored?.noticed) ?? {})) {
				if (key.includes(":") && (resetsAt === null || typeof resetsAt === "number")) this.#noticed.set(key, resetsAt);
			}
			// Written by this file; one that is not what it wrote is left out rather than shown half.
			const notices = Array.isArray(stored?.notices) ? (stored.notices as LimitNotice[]) : [];
			const fullRuns = object(stored?.fullRuns) ?? {};
			this.#notices = notices.filter((notice) => typeof notice?.id === "string" && typeof notice.provider === "string" && typeof notice.label === "string" && Array.isArray(notice.runs));
			for (const notice of this.#notices) {
				const runs = Object.hasOwn(fullRuns, notice.id) ? fullRuns[notice.id] : undefined;
				if (!Array.isArray(runs)) continue;
				notice.runs = runs as NoticeRun[];
				delete notice.more;
			}
			this.#expire(Date.now());
			this.#armExpiry(Date.now());
		} catch {
			// No file yet, or one that cannot be read: start empty.
		}
	}

	#saveSoon(): void {
		if (this.#signal.aborted || this.#saveTimer !== undefined) return;
		this.#saveTimer = setTimeout(() => this.#save(), 1_000);
		this.#saveTimer.unref();
	}

	/**
	 * The engine is stopping cleanly: a save still waiting for its timer is made now. Without it, a notice taken out of
	 * the Inbox in the last second (a run that waited, stopped just before pi² quit) came back with the next engine, from
	 * the file as it was saved before (#638).
	 */
	stopping(): void {
		this.#lifetime.abort();
		clearTimeout(this.#broadcastTimer);
		if (this.#saveTimer !== undefined) this.#save();
	}

	#save(): void {
		clearTimeout(this.#saveTimer);
		this.#saveTimer = undefined;
		const readings = Object.fromEntries([...this.#states].filter(([, state]) => state.reading !== undefined).map(([id, state]) => [id, state.reading]));
		try {
			// Keep the old capped field readable by an older engine. Only notices over the cap need extra storage.
			const fullRuns = Object.fromEntries(this.#notices.filter((notice) => notice.runs.length > NOTICE_RUNS).map((notice) => [notice.id, notice.runs]));
			writeFileSync(this.#path, JSON.stringify({ version: 1, readings, noticed: Object.fromEntries(this.#noticed), quiet: Object.fromEntries(this.#quiet), notices: this.#notices.map(capNotice), fullRuns }, null, "\t"));
		} catch (error) {
			this.#engine.log("limits: could not save the last readings:", error instanceof Error ? error.message : String(error));
		}
	}
}

export const limits: Feature = (_host, engine) => {
	const limits = new LimitsTracker(engine);
	tracker = limits;
	return {
		handlers: { "limits.refresh": (params) => limits.refresh(params), "limits.dismiss": (params) => limits.dismiss(params) },
		greeting: () => [limits.event()],
		planLimits: () => limits.views(),
		limitEpisode: (change) => limits.episode(change),
		runsChanged: (working) => limits.runsChanged(working),
		providersChanged: () => void limits.providersChanged().catch((error) => engine.log("limits: after a sign-in change:", error instanceof Error ? error.name : "error")),
		stopping: async () => limits.stopping(),
	};
};
