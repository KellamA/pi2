// Waiting for a provider's limit. A model request that a provider refuses for its rate limit (HTTP 429, "rate limit",
// a subscription's usage limit) or because it is overloaded (529, "overloaded") does not end the run: the run waits,
// for as long as the provider says when it says, otherwise with a backoff and jitter, and asks again by itself. See
// "When a limit is reached" in docs/limits.md.
//
// - The wait is pi-durable's own: its retry of a failed request is a stored sleep in the run's checkpoint, which a
//   restart resumes and Stop ends. A patch (engine/scripts/patch-dependencies.ts) lets this file decide how long that
//   sleep is for a refusal of this kind, and keeps the attempts spent on such waits from using up its three retries for
//   other errors.
// - What the provider said is read from the refusal itself. pi-ai turns a failed response into an error message and
//   drops its status and headers, so every model request is given a `fetch` that notes the status, headers and body of
//   a refusal (only in memory, never logged), and the note is matched to the message the request ends with.
// - A wait is noted per conversation in a session document (`pi2.limitWaits`): when it began, until when it waits now,
//   how many refusals. That is what the conversation page and Activity show, and what engine.log's lines about a wait
//   starting and ending come from, and it survives a restart with the sleep.

import type { AssistantMessage, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { AgentDoc, type ConversationId, defineDoc, GenerationTask, hook, LiveDoc } from "@earendil-works/pi-durable";
import { isPutAway } from "./archive.ts";
import type { Engine, Feature } from "./features.ts";
import { closedStream, failureOf, isNetworkError, noteTransportFailure, SDK_TRANSPORT_ERROR, transportFailureOf, type TransportFailure } from "./networkwait.ts";
import { CARRY_ON, plainProviderError } from "./providererror.ts";
import { defaultThinking } from "./providers.ts";
import { Library, type ModelRef } from "./state.ts";
import { type TestSwitch, testSwitch } from "./testswitches.ts";

/** A display-only transcript entry for a model switch the person asked for. */
export const CARRY_ON_ENTRY = "pi2.carryOn";

/** A device's choice applies only to a single wait and has a synchronous check at the write. */
export type CarryOnScope = { subChats: true } | { since: number; check?: () => void };

// ---- Reading a refusal

/** What a refused response said, noted by the fetch each model request is given. */
export type Refusal = { status: number; headers: Record<string, string>; body?: string };

/** A refusal worth waiting for: which kind, and the time the provider named for asking again, if it named one. */
export type Limit = { kind: "rate_limit" | "overloaded"; until?: number };

/** Terminal refusals that are a plan's window when they name a reset no more than this far off; later, or with none, they are an allowance used up. */
const WINDOW_AT_MOST = 12 * 3_600_000;
const WINDOWED = /GoUsageLimitError|FreeUsageLimitError/;

/**
 * Refusals that waiting does not cure: money or a plan's allowance used up for good (a monthly cap, no credit left, a
 * plan that does not include the model), a workspace cap only its admin can raise, a single request larger than the
 * limit itself. These end the run at once, as pi-ai already treats most of them.
 */
const TERMINAL =
	/insufficient_quota|billing|quota exceeded|out of budget|available balance|credit balance|Monthly usage limit reached|GoUsageLimitError|FreeUsageLimitError|usage_not_included|workplace_individual_usage_limit|request too large/i;
const RATE_LIMITED = /rate.?limit|too many requests|usage.?limit|(?<![a-z0-9])429(?![a-z0-9])/i;
const OVERLOADED = /overloaded|(?<![a-z0-9])529(?![a-z0-9])/i;

/** Whether an error is a refusal to wait for, and what the provider said about when to ask again. */
export function limitOf(text: string, refusal: Refusal | undefined, now: number): Limit | undefined {
	if (TERMINAL.test(text) || (refusal?.body !== undefined && TERMINAL.test(refusal.body))) {
		// A plan's short window used up is waited out like any limit that names a time; the same error for a month's allowance is not.
		const windowed = WINDOWED.test(text) || (refusal?.body !== undefined && WINDOWED.test(refusal.body));
		const until = windowed ? namedTime(text, refusal, now) : undefined;
		if (until === undefined || until - now > WINDOW_AT_MOST) return undefined;
		return { kind: "rate_limit", until };
	}
	const status = refusal?.status;
	const kind = status === 429 ? "rate_limit" : status === 529 ? "overloaded" : OVERLOADED.test(text) ? "overloaded" : RATE_LIMITED.test(text) ? "rate_limit" : undefined;
	if (kind === undefined) return undefined;
	const until = namedTime(text, refusal, now);
	return until === undefined ? { kind } : { kind, until };
}

/**
 * A wait written in words, as some providers put it in the error's text: "resets in 2h 17m", "try again in 45 minutes",
 * "retry in 30s", "resets in 1 day 3 hours". The time it comes to, or undefined when the text names none.
 */
export function wordedTime(text: string, now: number): number | undefined {
	const said = /(?:resets?|try again|retry)\s+in\s+~?((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,]*(?:and\s+)?)+)/i.exec(text)?.[1];
	if (said === undefined) return undefined;
	let ms = 0;
	for (const [, amount, unit] of said.matchAll(/(\d+)\s*([a-z]+)/gi)) {
		const first = unit!.toLowerCase()[0];
		ms += Number(amount) * (first === "d" ? 24 * HOUR : first === "h" ? HOUR : first === "m" ? 60_000 : 1000);
	}
	return now + ms;
}

/**
 * The time a refusal names for asking again, or undefined. Of several, the latest: a provider whose five-hour window is
 * used up and that also says "retry after 30 seconds" would only refuse again in 30 seconds.
 */
export function namedTime(text: string, refusal: Refusal | undefined, now: number): number | undefined {
	const headers = refusal?.headers ?? {};
	const times: number[] = [];
	const ms = number(headers["retry-after-ms"]);
	if (ms !== undefined && ms >= 0) times.push(now + ms);
	const after = headers["retry-after"]?.trim();
	if (after !== undefined && after !== "") {
		const seconds = number(after);
		if (seconds !== undefined) {
			if (seconds >= 0) times.push(now + seconds * 1000);
		} else {
			const date = Date.parse(after);
			if (Number.isFinite(date)) times.push(date);
		}
	}
	// Claude subscriptions: the window that refused, and when it resets (Unix seconds), as on every answer (limits.ts).
	if (headers["anthropic-ratelimit-unified-status"]?.trim() === "rejected") {
		const reset = number(headers["anthropic-ratelimit-unified-reset"]);
		if (reset !== undefined && reset > 0) times.push(reset * 1000);
	}
	// ChatGPT subscriptions (Codex): the error body says when the usage limit resets.
	const error = errorOf(refusal?.body);
	const resetsAt = number(error?.resets_at);
	if (resetsAt !== undefined && resetsAt > 0) times.push(resetsAt * 1000);
	const resetsIn = number(error?.resets_in_seconds);
	if (resetsIn !== undefined && resetsIn >= 0) times.push(now + resetsIn * 1000);
	// The wait in words, when nothing else was read: pi-ai's "Try again in ~42 min.", OpenCode's "resets in 2h 17m".
	if (times.length === 0) {
		const worded = wordedTime(text, now) ?? (refusal?.body === undefined ? undefined : wordedTime(refusal.body, now));
		if (worded !== undefined) times.push(worded);
	}
	return times.length === 0 ? undefined : Math.max(now, ...times);
}

function number(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (typeof value !== "string" || value.trim() === "") return undefined;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function errorOf(body: string | undefined): Record<string, unknown> | undefined {
	if (body === undefined) return undefined;
	try {
		const parsed = JSON.parse(body) as { error?: unknown };
		return parsed?.error !== null && typeof parsed?.error === "object" ? (parsed.error as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

// ---- Noting refusals as requests are made

/** The refusal each failed request ended with, by the message pi-ai made of it. Only ever in memory. */
const refusals = new WeakMap<object, Refusal>();
/** The most of a refusal's body that is kept: enough for any error object, never a whole page. */
const BODY_LIMIT = 16 * 1024;

type Fetch = typeof globalThis.fetch;
type Stream = { result(): Promise<AssistantMessage> };
type StreamOptions = Pick<SimpleStreamOptions, "fetch" | "onResponse" | "signal">;
type StreamCall = (model: unknown, context: unknown, options?: StreamOptions) => Stream;

/**
 * Match each terminal error to what happened at the transport: an HTTP refusal, a network failure, or neither.
 * Limits without an observable HTTP response are still judged by the error's text alone.
 */
export function noticingRefusals<T extends object>(models: T): T {
	return new Proxy(models, {
		get(target, key) {
			const value = Reflect.get(target, key, target);
			if ((key === "stream" || key === "streamSimple") && typeof value === "function") {
				const original = value as StreamCall;
				return (model: unknown, context: unknown, options?: StreamOptions) => {
					let refusal: Refusal | undefined;
					/** How the fetch itself failed: the request never got an answer. */
					let thrown: TransportFailure | undefined;
					let sdkAnswered = false;
					const own = options?.fetch ?? globalThis.fetch;
					const fetch: Fetch = async (input, init) => {
						let response: Response;
						try {
							response = await own(input, init);
						} catch (error) {
							// The OpenAI and Anthropic SDKs abort their own fetch on a headers deadline; Stop aborts
							// the generation's signal too, and the adapter returns an aborted message, not an error.
							thrown = error instanceof Error && error.name === "AbortError" && init?.signal?.aborted === true && options?.signal?.aborted === false ? "network" : failureOf(error, true);
							throw error;
						}
						thrown = undefined;
						refusal = response.ok ? undefined : await noted(response);
						return response;
					};
					const stream = original.call(target, model, context, {
						...options, fetch,
						onResponse: (response, requestModel) => {
							sdkAnswered = true;
							return options?.onResponse?.(response, requestModel);
						},
					});
					const result = stream.result.bind(stream);
					stream.result = () =>
						result().then((message) => {
							if (message?.stopReason !== "error") return message;
							const sdkError = (message as AssistantMessage & { [SDK_TRANSPORT_ERROR]?: unknown })[SDK_TRANSPORT_ERROR];
							const google = message.api === "google-generative-ai" || message.api === "google-vertex";
							const failure = transportFailure(message, thrown, sdkError, google, sdkAnswered, refusal);
							if (failure !== undefined) noteTransportFailure(message, failure);
							if (refusal !== undefined) refusals.set(message, refusal);
							return message;
						});
					return stream;
				};
			}
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

async function noted(response: Response): Promise<Refusal> {
	const headers: Record<string, string> = {};
	response.headers.forEach((value, name) => {
		headers[name.toLowerCase()] = value;
	});
	// The body only of the refusals read here, and read from a copy, so the provider's own handling still reads it whole.
	let body: string | undefined;
	if (response.status === 429 || response.status === 529) {
		try {
			body = (await response.clone().text()).slice(0, BODY_LIMIT);
		} catch {}
	}
	return body === undefined ? { status: response.status, headers } : { status: response.status, headers, body };
}

/** The refusal noted for a message, for tests. */
export function refusalOf(message: object): Refusal | undefined {
	return refusals.get(message);
}

/**
 * How a request that ended with `message` failed at the transport, if it did. Never because of the provider's answer:
 * a request it answered is the request's own fault, whatever its words. A stream the provider closed is recognised by
 * its words, with or without part of an answer (the whole request is asked again, so that part is dropped); a network
 * that is away counts only when nothing was written, as #527 has it.
 */
function transportFailure(message: AssistantMessage, thrown: TransportFailure | undefined, sdkError: unknown, google: boolean, answered: boolean, refusal: Refusal | undefined): TransportFailure | undefined {
	if (refusal !== undefined) return undefined;
	const closed = closedStream(message.errorMessage ?? "");
	if (closed !== undefined) return closed;
	if (message.content.length > 0) return undefined;
	if (thrown !== undefined) return thrown;
	return !answered && isNetworkError(sdkError, google) ? "network" : undefined;
}

// ---- How long to wait

/** A wait for a limit, as the session document keeps it and the app is sent it. */
export type Wait = {
	kind: Limit["kind"];
	/** When the first refusal of this wait came. */
	since: number;
	/** When the run asks again. */
	until: number;
	/** Whether the provider named that time (otherwise it is a backoff). */
	told: boolean;
	/** Refusals so far in this wait. */
	refusals: number;
	/** The attempt of the run's request that was refused last; pi-durable numbers them from 1 in each generation. */
	attempt: number;
	provider: string;
	providerName: string;
	/** The model that refused, even if the toolbar has since changed the conversation's model. */
	modelId?: string;
	/**
	 * Held before its request, for a window another conversation learned (#556), rather than by a refusal of this run. Shown
	 * as any wait is, but not kept: the window it waits for is the engine's own, and a restart asks again.
	 */
	held?: true;
};

export type WaitSettings = {
	/** The first wait when the provider names no time. Each refusal after it doubles it, up to `BACKOFF_STEPS` times. */
	backoffMs: number;
	/** The longest a run waits by itself when no time is named, from the first refusal. */
	maxWaitMs: number;
	/** The furthest time a provider may name that a run still waits for. */
	maxNamedMs: number;
	/**
	 * A reset at most this far off is that provider's own business, between the conversations of one run: only a longer
	 * one is remembered for the provider, so that the others on it wait rather than ask (#556).
	 */
	rememberAtLeastMs: number;
	/**
	 * A provider's limit counts as reached, for the person to be told (an Inbox notice, a notification), once a run waits
	 * for it this long from its first refusal: a limit of a minute or less is not news, a used-up window is.
	 */
	reachedAfterMs: number;
};

/**
 * A provider's limit reached: the runs on it that wait for its rate limit, from the first refusal until one of them is
 * answered again (the limit has reset, and work carries on) or none waits any more (they were stopped).
 */
export type Episode = {
	provider: string;
	providerName: string;
	/** When the first of its runs was refused. */
	since: number;
	/** The latest time one of its runs waits until, and whether the provider named it (otherwise it is a backoff). */
	until: number;
	told: boolean;
	/** The conversations waiting now, and every one that waited in it. */
	waiting: number[];
	runs: number[];
};

/** What became of an episode: it was reached (or what is known of it changed), work carried on, or nothing waits any more. */
export type EpisodeChange = { phase: "reached" | "carried_on" | "ended"; episode: Episode; at: number };

/**
 * A provider's limit that a refusal said is used up until a time it named (#556). One conversation on the provider learned
 * it; the others on the same provider wait for the same time instead of asking and being refused, and an agent that hands
 * out work is told. Kept while that time lasts, and forgotten as soon as the provider answers a request.
 */
export type Remembered = {
	provider: string;
	providerName: string;
	/** The conversation whose refusal named the reset. */
	from: number;
	/** The reset the provider named, in milliseconds since 1970. */
	until: number;
};

const HOUR = 3_600_000;
/** The backoff grows to 40 times the first wait (10 minutes, by default) and stays there. */
const BACKOFF_CAP = 40;
export const DEFAULTS: WaitSettings = { backoffMs: 15_000, maxWaitMs: 6 * HOUR, maxNamedMs: 8 * 24 * HOUR, rememberAtLeastMs: 60_000, reachedAfterMs: 5 * 60_000 };

/** What the engine's settings answer pi-durable (see the patch): how long to wait, and the attempts spent waiting. */
export type Decision = { waitMs?: number | false; spent: number };

type Callbacks = {
	now(): number;
	random(): number;
	providerName(id: string): string;
	/** A wait began, changed or ended: save it, and tell the apps. */
	changed(id: number, wait: Wait | undefined): void;
	log(line: string): void;
	/** A provider's limit was reached, work carried on, or nothing waits for it any more (see `Episode`). */
	episode?(change: EpisodeChange): void;
};

/** An episode as it is kept: what is told of it is worked out from the waits whenever one changes. */
type Kept = { providerName: string; since: number; runs: Set<number>; reached: boolean; told?: { until: number; waiting: number } };

/** The waits of every conversation, and the decisions about them. Pure apart from its callbacks, so a test can drive it. */
export class Waits {
	readonly #waits = new Map<number, Wait>();
	readonly #settings: WaitSettings;
	readonly #callbacks: Callbacks;
	/** By provider: the runs waiting for its rate limit since the last time it answered one of them. */
	readonly #episodes = new Map<string, Kept>();
	/**
	 * Runs still asleep for an episode that is over (another run on the provider was answered): they ask again in a moment
	 * and are no news, unless refused again.
	 */
	readonly #released = new Set<number>();
	/** By provider: the window a refusal named, while it is still used up (#556). */
	readonly #remembered = new Map<string, Remembered>();
	/** By provider: the conversation whose request was let through at the window's time, which the others wait to see answered. */
	readonly #let = new Map<string, number>();
	/** Conversations whose next request is sent at once because the person sent a message after Stop. */
	readonly #asked = new Set<number>();
	/** Carry On releases just the hold it checked, never another gate of the same conversation. */
	readonly #carriedOn = new WeakSet<Wait>();
	/** Conversations the person stopped: a message they send one next asks for a request now, whatever a window says (#556). */
	readonly #stopped = new Set<number>();
	/** By provider: the conversations to wake when what is known of its window changes. */
	readonly #woken = new Map<string, Set<() => void>>();

	constructor(settings: WaitSettings, callbacks: Callbacks, saved: Record<string, Wait> = {}) {
		this.#settings = settings;
		this.#callbacks = callbacks;
		for (const [id, wait] of Object.entries(saved)) this.#waits.set(Number(id), wait);
		// The episodes the waits were in, as the last engine left them: already told, so not told again.
		for (const wait of this.#waits.values()) {
			if (wait.kind !== "rate_limit") continue;
			const kept = this.#episodes.get(wait.provider) ?? { providerName: wait.providerName, since: wait.since, runs: new Set<number>(), reached: false };
			kept.since = Math.min(kept.since, wait.since);
			this.#episodes.set(wait.provider, kept);
		}
		for (const [provider, kept] of this.#episodes) {
			const waiting = this.#waitingOn(provider);
			for (const [id] of waiting) kept.runs.add(id);
			kept.reached = waiting.some(([, wait]) => this.#long(wait));
			const latest = waiting.reduce((a, b) => (b[1].until > a[1].until ? b : a));
			if (kept.reached) kept.told = { until: latest[1].until, waiting: waiting.length };
		}
	}

	/** The episode of a provider's limit going on now, if one has been reached. */
	episode(provider: string): Episode | undefined {
		const kept = this.#episodes.get(provider);
		return kept?.reached === true ? this.#describe(provider, kept) : undefined;
	}

	/** Every episode going on now that has been reached. */
	reached(): Episode[] {
		return [...this.#episodes].filter(([, kept]) => kept.reached).map(([provider, kept]) => this.#describe(provider, kept));
	}

	get(id: number): Wait | undefined {
		return this.#waits.get(id);
	}

	all(): ReadonlyMap<number, Wait> {
		return this.#waits;
	}

	/** The window a provider's refusal named, while it is still used up: for what a delegating agent is told (#232). */
	remembered(provider: string): Remembered | undefined {
		const window = this.#remembered.get(provider);
		return window === undefined || window.until <= this.#callbacks.now() ? undefined : window;
	}

	/** Every provider whose limit a refusal said is used up now. */
	rememberedAll(): Remembered[] {
		return [...this.#remembered.keys()].flatMap((provider) => {
			const window = this.remembered(provider);
			return window === undefined ? [] : [window];
		});
	}

	/**
	 * Before a request of `id` goes to `provider`: while a window a refusal named is still used up, wait for its time
	 * without asking, shown as a wait for a limit. When the time comes one request goes, and the others wait for its
	 * answer, which ends the window for all (#556). `abort`, which Stop ends, gives up the wait, as does the person's own
	 * request (`ask`).
	 */
	async gate(id: number, provider: string, abort?: AbortSignal): Promise<void> {
		if (this.#asked.delete(id)) {
			const known = this.#remembered.get(provider);
			if (known !== undefined) this.#callbacks.log(`conversation ${id} asks ${known.providerName} now, as the person asked it to, rather than waiting until ${iso(known.until)}`);
			return;
		}
		let held: Wait | undefined;
		let why = "the run ended (stopped)";
		const stopped = new Promise<void>((resolve) => abort?.addEventListener("abort", () => resolve(), { once: true }));
		/** Note the hold and show it: once, and again when the time it waits for moves. */
		const note = (window: Remembered, now: number): void => {
			if (held !== undefined && held.until === window.until) return;
			const first = held === undefined;
			held = { kind: "rate_limit", since: held?.since ?? now, until: window.until, told: true, refusals: 0, attempt: 0, provider, providerName: window.providerName, held: true };
			// Logged before it is shown, so that engine.log has the line by the time anything is told of it.
			this.#callbacks.log(
				first
					? `conversation ${id} waits for ${window.providerName}'s rate limit until ${iso(window.until)}, the time conversation ${window.from} was told, without asking`
					: `conversation ${id} waits for ${window.providerName}'s rate limit until ${iso(window.until)}, later than before`,
			);
			this.#waits.set(id, held);
			this.#callbacks.changed(id, held);
		};
		try {
			for (;;) {
				if (abort?.aborted === true) return;
				// Read as it is kept, not as `remembered` answers: a time that has come still says who goes first.
				const window = this.#remembered.get(provider);
				if (window === undefined) {
					why = "nothing is known of its limit any more";
					return;
				}
				// Carry on, chosen while this run was already held.
				if (held !== undefined && this.#waits.get(id) === held && this.#carriedOn.delete(held)) {
					why = "the person chose to carry on now";
					return;
				}
				const now = this.#callbacks.now();
				if (now >= window.until) {
					// The time it named has come: one request goes, and the others follow when it is answered.
					if (!this.#let.has(provider)) {
						why = "the time it named has come, and its request goes now";
						this.#let.set(provider, id);
						if (held !== undefined) this.#callbacks.log(`conversation ${id} asks ${window.providerName} again at the time it named; the other conversations on ${window.providerName} follow when it answers one of them`);
						return;
					}
					// Behind the one let through: shown as a wait too, until that one is answered.
					note(window, now);
					await Promise.race([stopped, this.#next(provider)]);
					continue;
				}
				note(window, now);
				await Promise.race([stopped, this.#next(provider), sleep(window.until - now)]);
			}
		} finally {
			if (held !== undefined && this.#waits.get(id) === held) {
				this.#callbacks.log(`conversation ${id} stopped waiting for ${held.providerName}'s rate limit: ${why}`);
				this.#waits.delete(id);
				this.#callbacks.changed(id, undefined);
			}
		}
	}

	/** The person stopped this conversation's run: their next message to it asks for a request now (#556). */
	stopped(id: number): void {
		this.#stopped.add(id);
	}

	/**
	 * The person sent this conversation a message: after a stop, its next request is sent even if a window is remembered.
	 * A message sent to a run that waits goes with the request after the wait (#324), so that asks for nothing.
	 */
	ask(id: number): void {
		if (this.#stopped.delete(id)) this.#asked.add(id);
	}

	/** The person chose to carry on now, while a window holds this run: send its request rather than wait for the time. */
	release(id: number, wait: Wait): void {
		if (wait.held !== true || this.#waits.get(id) !== wait) return;
		this.#carriedOn.add(wait);
		this.#wake(wait.provider);
	}

	/** What a refusal named is kept for its provider, so that the conversations on it wait rather than ask (#556). */
	#learn(provider: string, providerName: string, from: number, until: number, now: number): void {
		if (until - now <= this.#settings.rememberAtLeastMs) return;
		const kept = this.#remembered.get(provider);
		if (kept !== undefined && kept.until >= until) return;
		this.#remembered.set(provider, { provider, providerName, from, until });
		this.#callbacks.log(
			kept === undefined
				? `conversation ${from} was told ${providerName}'s limit is used up until ${iso(until)}: the other conversations on ${providerName} wait for that time rather than ask`
				: `conversation ${from} was told ${providerName}'s limit is used up until ${iso(until)}, later than the ${iso(kept.until)} known: the other conversations on ${providerName} wait for that time`,
		);
		this.#wake(provider);
	}

	/** Nothing holds the conversations on `provider` back any more: the window is over, or the one request let through ended. */
	#forget(provider: string, why: string): void {
		const window = this.#remembered.get(provider);
		const let_ = this.#let.delete(provider);
		if (window === undefined && !let_) return;
		this.#remembered.delete(provider);
		if (window !== undefined) this.#callbacks.log(`${window.providerName}'s limit: ${why}; a conversation on ${window.providerName} that asks now is not held back`);
		this.#wake(provider);
	}

	/** A promise that settles when what is known of `provider`'s window changes, or its request let through ends. */
	#next(provider: string): Promise<void> {
		const promise = new Promise<void>((resolve) => this.#woken.set(provider, (this.#woken.get(provider) ?? new Set<() => void>()).add(resolve)));
		return promise;
	}

	#wake(provider: string): void {
		const waiting = this.#woken.get(provider);
		this.#woken.delete(provider);
		for (const wake of waiting ?? []) wake();
	}

	/**
	 * pi-durable asks this about a failed request (`message`), or with no message about a request the engine stopped
	 * during, before it decides on a retry itself.
	 */
	decide(message: AssistantMessage | undefined, attempt: number, id: number): Decision {
		const known = this.#waits.get(id);
		try {
			return this.#decide(message, attempt, id, known);
		} finally {
			// Looked at once the decision is made, so a wait that only changes is not told as one ending and another starting.
			const now = this.#waits.get(id);
			if (known !== undefined && known.provider !== now?.provider) this.#review(known.provider);
			if (now !== undefined) this.#review(now.provider);
		}
	}

	#decide(message: AssistantMessage | undefined, attempt: number, id: number, known: Wait | undefined): Decision {
		// A wait noted for an attempt at or after this one belongs to an earlier request of the run, which then answered.
		const current = known !== undefined && known.attempt < attempt ? known : undefined;
		if (known !== undefined && current === undefined) this.#end(id, undefined, false, false);
		const spent = current?.refusals ?? 0;
		if (message === undefined) return { spent };
		const now = this.#callbacks.now();
		const transport = transportFailureOf(message);
		const limit = transport !== undefined ? undefined : limitOf(message.errorMessage ?? "", refusals.get(message), now);
		if (limit === undefined) {
			if (current !== undefined) this.#end(id, transport === undefined ? `${current.providerName} answered with another error` : transport === "network" ? "the network went away" : "the provider closed the connection", false, false);
			return { spent };
		}
		// Refused again: news again, whatever episode it slept for.
		this.#released.delete(id);
		const since = current?.since ?? now;
		const count = spent + 1;
		const providerName = this.#callbacks.providerName(message.provider);
		const what = limit.kind === "overloaded" ? `${providerName} being overloaded` : `${providerName}'s rate limit`;
		let waitMs: number;
		if (limit.until !== undefined) {
			const wait = Math.max(0, limit.until - now);
			if (wait > this.#settings.maxNamedMs) {
				const end = new Date(limit.until).toISOString();
				return this.#giveUp(message, id, current, `${providerName} named ${end} for asking again, later than pi² waits by itself (${duration(this.#settings.maxNamedMs)})`, spent);
			}
			// Another conversation on the provider need not ask and be refused too (#556).
			if (limit.kind === "rate_limit") this.#learn(message.provider, providerName, id, limit.until, now);
			// Spread a little, so that runs refused together do not all ask again in the same second.
			const spread = Math.min(30_000, Math.max(Math.min(1000, this.#settings.backoffMs), wait * 0.1));
			waitMs = wait + this.#callbacks.random() * spread;
		} else {
			const waited = now - since;
			if (waited >= this.#settings.maxWaitMs) {
				return this.#giveUp(message, id, current, `pi² waited ${duration(waited)} for ${what}, the longest it waits by itself when the provider names no time`, spent);
			}
			const step = this.#settings.backoffMs * Math.min(BACKOFF_CAP, 2 ** (count - 1));
			// Half the step and a random part of the other half: runs refused together spread out, and each still waits.
			waitMs = Math.min(step / 2 + (this.#callbacks.random() * step) / 2, this.#settings.maxWaitMs - waited);
		}
		const wait: Wait = { kind: limit.kind, since, until: now + waitMs, told: limit.until !== undefined, refusals: count, attempt, provider: message.provider, providerName, modelId: message.model };
		this.#waits.set(id, wait);
		this.#callbacks.changed(id, wait);
		if (current === undefined) {
			const when = new Date(wait.until).toISOString().replace(/\.\d+Z$/, "Z");
			const how = wait.told ? `until ${when}, the time it named` : `no time named, asking again at ${when} and backing off for up to ${duration(this.#settings.maxWaitMs)}`;
			this.#callbacks.log(`conversation ${id} is waiting for ${what}: ${how}`);
		}
		return { waitMs, spent: count };
	}

	/**
	 * A run found sleeping for a limit with no wait noted, as when the engine was killed between pi-durable storing the
	 * sleep and this file storing the wait: noted again from the sleep, with what can no longer be known (when it began,
	 * whether the provider named the time) taken as from now and not.
	 */
	adopt(id: number, sleep: { at: number; error: string }, provider: string): void {
		if (this.#waits.has(id)) return;
		const now = this.#callbacks.now();
		const limit = limitOf(sleep.error, undefined, now);
		if (limit === undefined) return;
		const wait: Wait = { kind: limit.kind, since: now, until: sleep.at, told: false, refusals: 1, attempt: 0, provider, providerName: provider === "" ? "The provider" : this.#callbacks.providerName(provider) };
		this.#waits.set(id, wait);
		this.#callbacks.changed(id, wait);
		this.#callbacks.log(`conversation ${id} is waiting for a limit, as before the engine stopped: until ${new Date(sleep.at).toISOString().replace(/\.\d+Z$/, "Z")}`);
		this.#review(provider);
	}

	/** A response that is not an error came for the conversation: a wait it had is over, and a window it was told of is too. */
	answered(id: number, provider?: string): void {
		// A request the provider answered says its window is over, whoever asked (#556).
		if (provider !== undefined) this.#forget(provider, "it answered a request, so its limit has reset");
		const wait = this.#waits.get(id);
		if (wait === undefined) return;
		const now = this.#callbacks.now();
		const waited = duration(now - wait.since);
		// The provider answers again: its limit has reset, and the episode is over. The runs still asleep for it ask again
		// within moments of each other, and are not a new one.
		const kept = wait.kind === "rate_limit" && !this.#released.has(id) ? this.#episodes.get(wait.provider) : undefined;
		if (kept !== undefined) {
			const episode = this.#describe(wait.provider, kept);
			this.#episodes.delete(wait.provider);
			for (const [other] of this.#waitingOn(wait.provider)) if (other !== id) this.#released.add(other);
			if (kept.reached) this.#callbacks.episode?.({ phase: "carried_on", episode, at: now });
		}
		this.#end(id, `carries on: ${wait.providerName} answered after ${waited} of waiting (${wait.refusals} refusal${wait.refusals === 1 ? "" : "s"})`, true);
	}

	/** Leaving a provider's wait is not evidence that its limit reset. */
	switched(id: number, wait: Wait): void {
		if (this.#waits.get(id) === wait) this.#end(id, "the person chose another model");
	}

	/** The conversations working now: a wait of one that is not has ended with its run (stopped, most likely). */
	working(ids: ReadonlySet<number>): void {
		for (const [id, wait] of [...this.#waits]) {
			if (!ids.has(id)) this.#end(id, `stopped waiting for ${wait.kind === "overloaded" ? `${wait.providerName} being overloaded` : `${wait.providerName}'s rate limit`}: the run ended (stopped) after ${duration(this.#callbacks.now() - wait.since)}`, true);
		}
		// A conversation let through that is not working any more answered nothing: nothing waits behind it.
		for (const [provider, id] of [...this.#let]) if (!ids.has(id)) this.#forget(provider, "the request let through ended without an answer");
	}

	#giveUp(message: AssistantMessage, id: number, current: Wait | undefined, why: string, spent: number): Decision {
		// The run ends on this message: its error says why it was not waited for, and how to carry on.
		message.errorMessage = `${message.errorMessage ?? "The request was refused"}\n\n${why}. ${CARRY_ON}`;
		this.#callbacks.log(`conversation ${id} ${current === undefined ? "did not wait" : "gave up waiting"}: ${why}; the run ends`);
		if (current !== undefined) this.#end(id, undefined);
		return { waitMs: false, spent };
	}

	#end(id: number, line: string | undefined, plain = false, review = true): void {
		const wait = this.#waits.get(id);
		if (wait === undefined || !this.#waits.delete(id)) return;
		this.#released.delete(id);
		this.#callbacks.changed(id, undefined);
		if (line !== undefined) this.#callbacks.log(plain ? `conversation ${id} ${line}` : `conversation ${id} stopped waiting: ${line}`);
		// A request that was let through ended without an answer: the conversations held behind it need not wait for one.
		if (this.#let.get(wait.provider) === id) this.#forget(wait.provider, "the request let through ended without an answer");
		if (review) this.#review(wait.provider);
	}

	/** The waits for a provider's rate limit that belong to its episode: not those of runs released from one that is over. */
	#waitingOn(provider: string): [number, Wait][] {
		return [...this.#waits].filter(([id, wait]) => wait.kind === "rate_limit" && wait.provider === provider && !this.#released.has(id));
	}

	/** Whether a wait is long enough for its limit to count as reached. */
	#long(wait: Wait): boolean {
		return wait.until - wait.since >= this.#settings.reachedAfterMs;
	}

	#describe(provider: string, kept: Kept): Episode {
		const waiting = this.#waitingOn(provider);
		const latest = waiting.reduce<Wait | undefined>((a, [, b]) => (a === undefined || b.until > a.until ? b : a), undefined);
		return {
			provider,
			providerName: kept.providerName,
			since: kept.since,
			until: latest?.until ?? kept.told?.until ?? kept.since,
			told: latest?.told ?? false,
			waiting: waiting.map(([id]) => id).sort((a, b) => a - b),
			runs: [...kept.runs].sort((a, b) => a - b),
		};
	}

	/**
	 * A wait on `provider` began, changed or ended: the episode of its limit begins, is reached, changes or ends. Told when
	 * it is reached, and again only when the time it waits until moves by a minute or more or another run joins or
	 * leaves it, so that what the person is shown stays true without a word for each refusal.
	 */
	#review(provider: string): void {
		const now = this.#callbacks.now();
		const waiting = this.#waitingOn(provider);
		let kept = this.#episodes.get(provider);
		if (waiting.length === 0) {
			if (kept === undefined) return;
			this.#episodes.delete(provider);
			if (kept.reached) this.#callbacks.episode?.({ phase: "ended", episode: this.#describe(provider, kept), at: now });
			return;
		}
		if (kept === undefined) {
			kept = { providerName: waiting[0]![1].providerName, since: Math.min(...waiting.map(([, wait]) => wait.since)), runs: new Set(), reached: false };
			this.#episodes.set(provider, kept);
		}
		for (const [id] of waiting) kept.runs.add(id);
		if (!kept.reached && !waiting.some(([, wait]) => this.#long(wait))) return;
		const episode = this.#describe(provider, kept);
		if (kept.reached && kept.told !== undefined && Math.abs(kept.told.until - episode.until) < 60_000 && kept.told.waiting === episode.waiting.length) return;
		kept.reached = true;
		kept.told = { until: episode.until, waiting: episode.waiting.length };
		this.#callbacks.episode?.({ phase: "reached", episode, at: now });
	}
}

/** A time as engine.log writes it: "2026-11-17T20:15:03Z". */
function iso(at: number): string {
	return new Date(at).toISOString().replace(/\.\d+Z$/, "Z");
}

/** A pause of this long, which does not keep the engine's process alive by itself. */
function sleep(ms: number): Promise<void> {
	return new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)).unref?.());
}

/** "42 s", "14 min", "2 h 5 min", "3 days". */
export function duration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds} s`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
	return `${Math.round(hours / 24)} days`;
}

// ---- The feature

const LimitWaits = defineDoc<{ waits: Record<string, Wait> }>({
	kind: "pi2.limitWaits",
	version: 1,
	scope: "session",
	initial: () => ({ waits: {} }),
	checkpointWhen: () => true,
});

/** A setting from the environment, for tests: a number of milliseconds, or the default, always in a release engine. */
function setting(name: TestSwitch, fallback: number): number {
	const given = testSwitch(name);
	const value = Number(given);
	return given !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** What the app is sent about a wait: in the conversation's state while the run sleeps, and in its Activity row. */
function shown(wait: Wait) {
	return {
		kind: wait.kind, since: wait.since, until: wait.until, told: wait.told, refusals: wait.refusals, provider: wait.providerName,
		model: wait.modelId === undefined ? null : { provider: wait.provider, modelId: wait.modelId },
	};
}

export const limitWait: Feature = (host, engine: Engine) => {
	const settings: WaitSettings = {
		backoffMs: setting("PI2_LIMIT_BACKOFF_MS", DEFAULTS.backoffMs),
		maxWaitMs: setting("PI2_LIMIT_WAIT_MAX_MS", DEFAULTS.maxWaitMs),
		maxNamedMs: DEFAULTS.maxNamedMs,
		rememberAtLeastMs: setting("PI2_LIMIT_REMEMBER_MS", DEFAULTS.rememberAtLeastMs),
		reachedAfterMs: setting("PI2_LIMIT_REACHED_MS", DEFAULTS.reachedAfterMs),
	};
	// Commit before pi-durable stores the sleep. Write only this wait, so a change to another run cannot restore
	// a wait that Carry On removed in the same transaction as advancing its sleep.
	const save = (id: number, wait: Wait | undefined): Promise<unknown> => engine.harness().commit(async (tx) => {
		const doc = await tx.doc(LimitWaits);
		if (wait === undefined) delete doc.waits[String(id)];
		else doc.waits[String(id)] = wait;
	}, engine.context()).catch((error) => engine.log("limit waits: could not be saved:", error instanceof Error ? error.message : String(error)));
	const callbacks: Callbacks = {
		now: Date.now,
		random: Math.random,
		providerName: (id) => engine.providers().models.getProvider(id)?.name ?? id,
		changed: (id, wait) => {
			// A hold waits for a window the engine learned from another conversation's refusal, and is not kept: a restart
			// asks again, and has no window to hold by (#556).
			if (wait?.held === true) {
				engine.stateChanged(id);
				engine.activityChanged();
				return;
			}
			// Shown once stored, so that what Activity shows has been kept (a test waits for it before it kills the engine).
			void save(id, wait).then(() => {
				engine.stateChanged(id);
				engine.activityChanged();
			});
		},
		log: (line) => engine.log(line),
		// The limits feature keeps the Inbox notice (limits.ts).
		episode: (change) => {
			for (const feature of host.features) {
				try {
					feature.limitEpisode?.(change);
				} catch (error) {
					engine.log("limit waits: a feature failed on a limit reached:", error instanceof Error ? error.message : String(error));
				}
			}
		},
	};
	/** Whether the runs the last engine left have been looked at for a sleep with no wait noted. */
	let looked = false;
	/** The conversations that had work running when last told. */
	let previous: ReadonlySet<number> = new Set();
	/** The provider of the model a conversation is on now: the one its last request went to. */
	const providerOf = async (id: number): Promise<string> => {
		const agent = (await engine.harness().snapshot(AgentDoc, id as unknown as ConversationId, engine.context())) as { model?: { provider?: string } } | undefined;
		return agent?.model?.provider ?? "";
	};
	/** A run that has just ended: if it ended on an error from the model's provider, engine.log says so, and what it was. */
	const logProviderError = async (id: number): Promise<void> => {
		try {
			const failure = (await engine.harness().snapshot(LiveDoc, id as unknown as ConversationId, engine.context()))?.runFailure;
			if (failure?.reason !== "model_error") return;
			const provider = await providerOf(id);
			const name = provider === "" ? "the provider" : callbacks.providerName(provider);
			engine.log(`conversation ${id}'s run ended on an error from ${name}: ${plainProviderError(String(failure.detail ?? ""))}`);
		} catch {}
	};
	let waits: Waits | undefined;
	const waitsOf = () => (waits ??= new Waits(settings, callbacks));
	const modelName = (ref: ModelRef) => {
		const name = engine.providers().models.getModel(ref.provider, ref.modelId)?.name ?? ref.modelId;
		return `${name} (${callbacks.providerName(ref.provider)})`;
	};
	return {
		carryOn: async (conversation, model, scope) => {
			const root = conversation as unknown as number;
			const to = modelName(model);
			const switched = await engine.harness().commit(async (tx) => {
				const waits = waitsOf();
				// Pin the individual wait across *all* the reads, including Library and LimitWaits.
				const selected = "since" in scope ? waits.get(root) : undefined;
				const { conversations } = await tx.doc(Library);
				const rootMeta = conversations[String(root)];
				if (isPutAway(rootMeta) || (rootMeta?.parent !== undefined && isPutAway(conversations[String(rootMeta.parent)]))) return { slept: [], held: [] };
				const saved = await tx.doc(LimitWaits);
				const candidates = [];
				const held = [];
				for (const [id, wait] of waits.all()) {
					const meta = conversations[String(id)];
					if ("subChats" in scope ? meta?.parent !== root || meta.version === true : id !== root || wait !== selected || wait.since !== scope.since) continue;
					if (isPutAway(meta)) continue;
					if (wait.held === true) {
						const chat = id as unknown as ConversationId;
						const agent = await tx.doc(AgentDoc, chat);
						if (agent.model?.provider !== model.provider || agent.model.modelId !== model.modelId) held.push({ id, chat, wait, agent });
						continue;
					}
					if (saved.waits[String(id)]?.since !== wait.since) continue;
					const chat = id as unknown as ConversationId;
					const live = await tx.doc(LiveDoc, chat);
					if (live.run === undefined || live.generation?.retry === undefined || (wait.attempt !== 0 && live.generation.attempt !== wait.attempt)) continue;
					const task = await tx.task(live.run.taskId);
					if (task === undefined) continue;
					const agent = await tx.doc(AgentDoc, chat);
					const from = wait.modelId === undefined ? agent.model : { provider: wait.provider, modelId: wait.modelId };
					if (from === undefined || (from.provider === model.provider && from.modelId === model.modelId)) continue;
					candidates.push({ id, chat, wait, live, task, agent, from: modelName(from) });
				}
				const thinking = defaultThinking(model);
				// All reads are finished. A stopped run, a scheduled retry or a different wait may have beaten the click.
				// Check both paths with nothing awaited before their task and agent writes.
				if ("since" in scope) {
					scope.check?.();
					if (selected?.since !== scope.since || waits.get(root) !== selected) return { slept: [], held: [] };
				}
				const changed = [];
				for (const { id, chat, wait, live, task, agent, from } of candidates) {
					if (("subChats" in scope && waits.get(id) !== wait) || !tx.carryOnGeneration(task, Date.now())) continue;
					agent.model = model;
					if (agent.thinkingLevel === undefined && thinking !== null) agent.thinkingLevel = thinking;
					delete live.generation;
					delete saved.waits[String(id)];
					changed.push({ id, chat, wait, from });
				}
				// A hold has no sleep to advance: its request goes after commit, and the model is for the next request.
				const moved = [];
				for (const { id, chat, wait, agent } of held) {
					if ("subChats" in scope && waits.get(id) !== wait) continue;
					agent.model = model;
					if (agent.thinkingLevel === undefined && thinking !== null) agent.thinkingLevel = thinking;
					moved.push({ id, chat, wait });
				}
				for (const { chat, from } of changed) await tx.appendEntry(chat, { kind: CARRY_ON_ENTRY, data: { text: `You changed the model from ${from} to ${to} and carried on.` } });
				for (const { chat, wait } of moved) await tx.appendEntry(chat, { kind: CARRY_ON_ENTRY, data: { text: `You ended the wait for ${wait.providerName}'s limit and sent its request now; the conversation's model is ${to} from the next request.` } });
				const every = [...changed, ...moved];
				if ("subChats" in scope && every.length > 0) {
					const from = changed.map((change) => `#${change.id}: ${change.from}`).join(", ");
					await tx.appendEntry(conversation, { kind: CARRY_ON_ENTRY, data: { text: `You changed the model for ${every.length === 1 ? "1 sub-chat" : `${every.length} sub-chats`} to ${to} and carried on${from === "" ? "" : ` (${from})`}.` } });
				}
				return { slept: changed, held: moved };
			}, engine.context());
			for (const { id, wait } of switched.slept) waitsOf().switched(id, wait);
			for (const { id, wait } of switched.held) waitsOf().release(id, wait);
			return [...switched.slept, ...switched.held].map(({ id }) => id);
		},
		start: async () => {
			const doc = await engine.harness().snapshot(LimitWaits, engine.context());
			const saved: Record<string, Wait> = JSON.parse(JSON.stringify(doc?.waits ?? {}));
			// Anything decided before this (nothing, as the features start in order) is newer than what was saved.
			for (const [id, wait] of waits?.all() ?? []) saved[String(id)] = wait;
			waits = new Waits(settings, callbacks, saved);
			// Told again, in case the last engine stopped before its notice was kept; the notice is the same one if it was.
			for (const episode of waits.reached()) callbacks.episode?.({ phase: "reached", episode, at: Date.now() });
		},
		retry: (message, attempt, id) => waitsOf().decide(message, attempt, id),
		limitWaitOf: (id) => waitsOf().get(id),
		hooks: [
			hook(GenerationTask, {
				afterResponse: (message, api) => {
					// An answer, not an error or a request stopped part way.
					const stop = (message as { stopReason?: string }).stopReason;
					if (stop === "stop" || stop === "length" || stop === "toolUse") waitsOf().answered(api.conversationId as unknown as number, message.provider);
				},
			}),
			// A request to a provider whose window another conversation learned waits for that time without being sent #556).
			hook(GenerationTask, {
				beforeProviderRequest: async (request, api, context) => {
					await waitsOf().gate(api.conversationId as unknown as number, request.model.provider, context.abortSignal);
					return undefined;
				},
			}),
		],
		// A message the person sends a conversation they stopped asks for a request now, whatever a window says (#556).
		stopped: (id) => waitsOf().stopped(id),
		messageSent: (id) => waitsOf().ask(id),
		rememberedLimits: () => waitsOf().rememberedAll(),
		runsChanged: (working) => {
			waitsOf().working(working);
			for (const id of previous) if (!working.has(id)) void logProviderError(id);
			previous = new Set(working);
			if (looked) return;
			looked = true;
			for (const id of working) {
				if (waitsOf().get(id) !== undefined) continue;
				const conversation = id as unknown as ConversationId;
				void (async () => {
					const sleep = (await engine.harness().snapshot(LiveDoc, conversation, engine.context()))?.generation?.retry;
					if (sleep === undefined || (sleep as { network?: boolean }).network === true) return;
					waitsOf().adopt(id, sleep, await providerOf(id));
				})().catch(() => {});
			}
		},
		state: (view) => {
			const wait = waitsOf().get(view.conversation.id as unknown as number);
			// Only while the run waits: once it asks again, the request in flight shows as any other. The time is the
			// sleep's own, which pi-durable took a moment after this file decided on it; a hold has no sleep, and waits for
			// the time another conversation was told (#556).
			const sleep = (view.docs["pi.live"] as { generation?: { retry?: { at?: unknown } } } | undefined)?.generation?.retry;
			if (wait === undefined || (sleep === undefined && wait.held !== true)) return { limitWait: null };
			const until = sleep !== undefined && typeof sleep.at === "number" ? sleep.at : wait.until;
			return { limitWait: { ...shown(wait), until } };
		},
		activity: (id) => {
			const wait = waitsOf().get(id);
			return { limit: wait === undefined ? null : shown(wait) };
		},
	};
};
