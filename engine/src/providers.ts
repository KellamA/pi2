// Model access: every built-in pi-ai provider, the user's own endpoints, and a scripted demo model.

import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
	type AnyModel,
	type Api,
	type AuthInteraction,
	type Credential,
	createProvider,
	type CredentialStore,
	type FetchFunction,
	getSupportedThinkingLevels,
	type Model,
	type MutableModels,
	type Provider,
	type ProviderStreams,
	type SimpleStreamOptions,
	type ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { openrouterImagesApi } from "@earendil-works/pi-ai/api/openrouter-images.lazy";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { isAttachmentBlock } from "./attachments.ts";
import { endpointLister, FileModelsStore, type ListedModel, type ListedModels, listerFor, listingFailure, listingLabel, type ListingScrub, REFRESH_FAILED } from "./modellists.ts";
import { separateStreamingCalls } from "./modelcalls.ts";
import { placingPromptChanges } from "./promptchanges.ts";
import { testSwitch } from "./testswitches.ts";
import { THINKING_LEVELS } from "./thinkingretry.ts";

export const DEMO_PROVIDER = "demo";
export const DEMO_MODEL = "demo-1";

/**
 * The thinking level a conversation gets when nothing chose one, for its model: none of its own, so the library's
 * default (Off), for every model. Only the models pi² ran on this Mac had one (Medium), and that hosting is gone (#1738);
 * an agent's own thinking level, or the person's choice, still wins.
 */
export function defaultThinking(_model: { provider: string } | null | undefined): null {
	return null;
}

export type EndpointApi = "openai-completions" | "openai-responses" | "anthropic-messages";
type RefreshMark = { found?: "refresh"; new?: true; unlisted?: true };
/** `vision`: the model takes pictures. Off unless the person or the server says so. */
export type EndpointModel = { id: string; name?: string; contextWindow?: number; reasoning?: boolean; vision?: boolean; maxTokens?: number; thinkingLevels?: string[] } & RefreshMark;
/**
 * `keyUnconfirmed`: a key pi² could not save or clear (#1745), or a mark that is not as pi² writes it; no request goes,
 * with a key or without. `keyRestored`: restored from a backup whose address and API pi² could not match to the key kept
 * under its id (#1747); no request goes with a key, one goes without when none is kept. Saving with its key clears both,
 * and so does removing the key (`Providers.logout`), after which none is kept.
 *
 * `keyBinding`: a random id, new each time the endpoint is made, moved, saved with a key or has its key removed, and in the
 * file before that key is written. Only a key saved with the same id, address and API is used (`keyIsFor`), so a write an
 * earlier engine began, landing after a restart, is never taken for this endpoint's. A row from before it has none.
 */
export type EndpointConfig = { id: string; name: string; baseUrl: string; api: EndpointApi; models: EndpointModel[]; keyUnconfirmed?: true; keyRestored?: true; keyBinding?: string };
/**
 * An endpoint as settings show it on the Mac, without the stored marks. `keyNeedsEntry`: no request goes with a key until
 * its key is entered again (saved with the endpoint): a key write that failed, or, as a request or refresh last read it,
 * a key kept under its id that was not saved for it as it is, or that a restore holds back (#1747). `keyMayNeedEntry`:
 * restored, and whether a key is kept is not known yet, since nothing has read it since pi² started or its key changed;
 * with none kept it works as it is. Neither is given while its key is being saved, nor reads a key to be given. A paired
 * phone is sent neither (remote.ts).
 */
type EndpointShown = Omit<EndpointConfig, "keyUnconfirmed" | "keyRestored" | "keyBinding"> & { keyNeedsEntry?: true; keyMayNeedEntry?: true };

/** The row, for the file, without the marks that hold its key back. What its key must be saved with (`keyBinding`) stays. */
function endpointKeyConfirmed({ keyUnconfirmed: _keyUnconfirmed, keyRestored: _keyRestored, ...endpoint }: EndpointConfig): EndpointConfig {
	return endpoint;
}

/** The endpoint as anything outside this file is given it: with nothing pi² keeps about its key. */
function endpointWithoutKeyMark(config: EndpointConfig): EndpointShown {
	const { keyBinding: _keyBinding, ...endpoint } = endpointKeyConfirmed(config);
	return endpoint;
}

/** Whether a stored row holds a key mark pi² did not write as it is: present with any value but `true` (#1747). */
function damagedKeyMark(row: object): boolean {
	return (["keyUnconfirmed", "keyRestored"] as const).some((mark) => Object.hasOwn(row, mark) && (row as Record<string, unknown>)[mark] !== true);
}

export type ProviderInfo = {
	id: string;
	name: string;
	kind: "builtin" | "custom" | "demo";
	keyAuth: boolean;
	oauth: { name: string; subscription: boolean } | null;
	/** How the provider is configured right now, or null when it is not. */
	status: { type: string; source: string | null } | null;
	modelCount: number;
	endpoint: EndpointShown | null;
	/**
	 * For a built-in provider that is signed in or has a key: whether it can be asked which models that credential can
	 * use, and where (`url` is null for one whose list the library refreshes itself), or why not.
	 */
	ask: { can: true; url: string | null } | { can: false; why: string } | null;
	refreshedAt?: number;
	refreshFailed?: string;
};

type RefreshModel = { id: string; name: string };
type ProviderRefresh = {
	id: string;
	name: string;
	asked: string | null;
	outcome: "new" | "same" | "cannot" | "failed";
	added: RefreshModel[];
	unplaced: RefreshModel[];
	why?: string;
	leftOut?: number;
};
export type RefreshResult = { at: number; providers: ProviderRefresh[] };
const MAX_REFRESH_ADDITIONS = 500;
const ENDPOINT_CHANGED = "The endpoint changed while pi² was asking for its models.";
const ENDPOINT_KEY_UNCONFIRMED = "pi² could not save this endpoint's key. Save the endpoint with its key again.";
const ENDPOINT_KEY_RESTORED = "This endpoint was restored from a backup, so pi² holds back the key kept for it. Enter its key again on the Mac, in Settings › Providers.";
const ENDPOINT_KEY_UNMATCHED = "The key pi² keeps for this endpoint was not saved with the endpoint as it is now, so nothing was sent. Enter its key again on the Mac, in Settings › Providers. If the server needs no key, remove this endpoint and add it again without one.";
const ENDPOINT_KEY_CHANGING = "This endpoint's key is being changed. Try again once it is saved.";
const ENDPOINT_KEY_ALONE = "An endpoint's key is saved together with its address and API style. Enter it on the Mac with Edit… on the endpoint's row, in Settings › Providers.";
const ENDPOINT_MOVE_NEEDS_KEY = "Enter this endpoint's key again: its address or API style would change, and pi² sends a key only to the address and API style it was saved with. Nothing was saved. If the server needs no key, remove this endpoint and add it again without one.";
const ENDPOINT_MOVE_UNCHECKED = "pi² could not check whether it keeps a key for this endpoint, so its address and API style were left as they were. Enter its key and save, or try again.";
const ENDPOINT_API_CHANGED = "This endpoint's API style changed before the request was sent, so nothing was sent. Try again.";
const ENDPOINT_GONE = "This endpoint is no longer in Settings › Providers. Choose another model.";
const ENDPOINT_REDIRECTED = "The server sent pi² to another address, which pi² does not follow, so nothing was sent there. Enter the address the server itself answers at on the Mac, in Settings › Providers.";
const ENDPOINT_SAVE_WAIT_MS = 20_000;
/** Every id pi² has given an endpoint, since the first version: `custom-` and the slug of its name, with `-2` and on. */
const ENDPOINT_ID = /^custom-[a-z0-9]+(?:-[a-z0-9]+)*$/;

function saveModelsFile(path: string, value: unknown): void {
	const temporary = `${path}.new`;
	writeFileSync(temporary, JSON.stringify(value, null, "\t"), { mode: 0o600 });
	renameSync(temporary, path);
}

function sameCredential(before: Credential | undefined, after: Credential | undefined): boolean {
	if (before?.type === "oauth" && after?.type === "oauth") {
		return before.access === after.access || (Boolean(before.refresh) && before.refresh === after.refresh)
			|| (typeof before.accountId === "string" && before.accountId !== "" && before.accountId === after.accountId);
	}
	return isDeepStrictEqual(before, after);
}

type RefreshCredential = { accepted: (Credential | undefined)[]; changed: boolean };

/** What a provider said when asked which models its credential can use. */
export type Listing = {
	provider: string;
	providerName: string;
	/** The address asked; null when only the library's own refresh was. */
	asked: string | null;
	/** The library's own list of the provider's models was refreshed. */
	refreshed: boolean;
	catalogCount: number;
	/** Those pi² does not know first, then newest first. */
	models: { id: string; name: string; known: boolean; addedByHand: boolean }[];
};

export type ModelInfo = {
	provider: string;
	providerName: string;
	id: string;
	name: string;
	thinkingLevels: string[];
	contextWindow: number;
	/** Whether the model can be sent pictures. */
	vision: boolean;
	/** Left out of the model pickers because the provider no longer lists it, or by the person's choice in settings. */
	hidden?: boolean;
	/** Added by hand to a built-in provider whose library does not list it (see `AddedModel`). */
	addedByHand?: boolean;
} & RefreshMark;

/**
 * A model added by its id to a built-in provider, by the person or by a refresh, beyond the library's catalog: kept in
 * `added-models.json`, by provider. What pi² cannot know about it is taken from a model of the provider's catalog
 * (`basedOn`) and may be changed. It has no known price.
 */
export type AddedModel = {
	id: string;
	name: string;
	basedOn: string;
	contextWindow: number;
	maxTokens: number;
	vision: boolean;
	/** As `getSupportedThinkingLevels` gives them; empty for a model that does not think. */
	thinkingLevels: string[];
	/** The provider's own wire values, not those copied from the template. */
	reportedThinking?: ThinkingLevelMap;
	addedAt: number;
	/** The model as it was built when added: what it is built from if the library no longer has `basedOn`. */
	model: Model<Api>;
} & RefreshMark;

/** What pi² would add for an id, before the person changes any of it, or what an added model has now. */
export type ModelDraft = {
	provider: string;
	providerName: string;
	id: string;
	name: string;
	basedOn: string;
	basedOnName: string;
	/** How `basedOn` was chosen: the newest of the id's family, the closest other one, or the person's or an earlier choice. */
	match: "family" | "nearest" | "chosen";
	/** What the provider itself said, when it was asked ("context size", "pictures"), in place of the template's. */
	told?: string[];
	api: string;
	/** The APIs the provider's catalog models speak, for a provider with more than one. */
	apis: string[];
	contextWindow: number;
	maxTokens: number;
	vision: boolean;
	thinkingLevels: string[];
	/** The catalog models it can be based on, newest first. */
	templates: { id: string; name: string; api: string }[];
	/** The id is already added by hand: saving it changes that model. */
	editing: boolean;
};

/**
 * A model id's family and version: the id without its version numbers and dates ("claude-opus", "gpt-mini"), and those
 * numbers. Date stamps ("-20251101", "-2024-05-13", "-04-2026") say which build, not which version.
 */
function familyOf(id: string): { family: string[]; version: number[] } {
	const family: string[] = [];
	const version: number[] = [];
	for (const token of id.replace(/-(\d{4}-\d{2}-\d{2}|\d{2}-\d{4}|\d{6,})(?=-|$)/g, "").split("-")) {
		if (/^\d+(\.\d+)*$/.test(token)) version.push(...token.split(".").map(Number));
		else if (token !== "latest" && token !== "preview") family.push(token);
	}
	return { family, version };
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const order = (a[i] ?? 0) - (b[i] ?? 0);
		if (order !== 0) return order;
	}
	return 0;
}

/** For sorting model ids: the higher version first, then by id. */
const newestFirst = (a: string, b: string) => compareVersions(familyOf(b).version, familyOf(a).version) || a.localeCompare(b);

/**
 * Of a provider's model ids, the newest of each family, for the "newest only" shortcut in settings.
 * A family is the id without its version numbers and dates ("claude-opus", "gpt-mini"), so "claude-opus-5-5" replaces
 * "claude-opus-4-8" but not "claude-sonnet-5". It is a guess from naming, which is why the person can adjust the result.
 */
export function newestOnly(ids: readonly string[]): Set<string> {
	const best = new Map<string, { id: string; version: number[] }>();
	for (const id of ids) {
		const { family, version } = familyOf(id);
		const key = family.join("-");
		const held = best.get(key);
		let newer = held === undefined;
		if (held !== undefined) {
			const order = compareVersions(version, held.version);
			// The same version twice is one model under two ids (a dated one and its alias): keep the shorter.
			newer = order > 0 || (order === 0 && id.length < held.id.length);
		}
		if (newer) best.set(key, { id, version });
	}
	return new Set([...best.values()].map((entry) => entry.id));
}

/**
 * The model of `models` a new id is most like: the newest of its own family ("gpt-6.1-sol" for "gpt-6.2-sol"), else
 * the newest of those sharing the most of its family's first words ("gpt-…" for "gpt-7-nova"), else the newest of all.
 * Newest by version, then by a shorter id (an alias rather than a dated build).
 */
export function nearestModel<T extends { id: string }>(id: string, models: readonly T[]): { model: T; sameFamily: boolean } | undefined {
	const wanted = familyOf(id).family;
	let best: { model: T; shared: number; version: number[] } | undefined;
	for (const model of models) {
		const { family, version } = familyOf(model.id);
		const same = family.join("-") === wanted.join("-");
		let shared = 0;
		while (shared < Math.min(family.length, wanted.length) && family[shared] === wanted[shared]) shared++;
		// The whole family alike outranks any number of first words alike.
		const score = same ? Number.MAX_SAFE_INTEGER : shared;
		const order = best === undefined ? 1 : score - best.shared || compareVersions(version, best.version) || best.model.id.length - model.id.length;
		if (order > 0) best = { model, shared: score, version };
	}
	return best === undefined ? undefined : { model: best.model, sameFamily: best.shared === Number.MAX_SAFE_INTEGER };
}

/**
 * A name for a new id from its template's: "GPT-6.1 Sol" for "gpt-6.1-sol" gives "GPT-6.2 Sol" for "gpt-6.2-sol". The
 * id itself when the template's name does not show its version the same way.
 */
export function nameLike(id: string, template: { id: string; name: string }): string {
	const from = familyOf(template.id);
	const to = familyOf(id);
	if (from.family.join("-") !== to.family.join("-") || from.version.length === 0 || to.version.length === 0) return id;
	const version = from.version.join(".");
	if (!template.name.includes(version)) return id;
	return template.name.replace(version, to.version.join("."));
}

/** The thinking-level map that gives `levels` (in pi-ai's sense) on top of a template's map. */
function thinkingMap(template: Model<Api> | undefined, levels: readonly string[]): ThinkingLevelMap {
	const map: Record<string, string | null | undefined> = { ...(template?.reasoning ? template.thinkingLevelMap : {}) };
	for (const level of THINKING_LEVELS) {
		if (!levels.includes(level)) map[level] = null;
		// The two highest exist only when mapped; the others, mapped to nothing, take the provider's default.
		else if (level === "xhigh" || level === "max") map[level] = typeof map[level] === "string" ? map[level] : level;
		else if (map[level] === null) delete map[level];
	}
	return map as ThinkingLevelMap;
}

/** A model id as typed, or why it cannot be one. Ids may hold "/", ":" and "@" ("anthropic/claude-x", "qwen3:32b"). */
function checkModelId(raw: unknown): string {
	const id = typeof raw === "string" ? raw.trim() : "";
	if (id === "") throw new Error("Type the model's id, as the provider names it, such as gpt-6.2-sol");
	if (/\s/.test(id)) throw new Error("A model id has no spaces. Type the id the provider uses, such as gpt-6.2-sol, rather than its name");
	if (id.length > 200) throw new Error("That model id is too long");
	return id;
}

/** A model added by hand, built from its template with the person's choices. Its price is not known, so it is none. */
function buildAdded(template: Model<Api>, entry: Omit<AddedModel, "addedAt" | "model" | "basedOn">, provider: string): Model<Api> {
	const reasoning = entry.reportedThinking !== undefined || entry.thinkingLevels.some((level) => level !== "off");
	const { thinkingLevelMap: _map, ...rest } = template;
	return {
		...rest,
		id: entry.id,
		name: entry.name,
		provider,
		reasoning,
		...(reasoning ? { thinkingLevelMap: entry.reportedThinking ?? thinkingMap(template, entry.thinkingLevels) } : {}),
		input: entry.vision ? ["text", "image"] : ["text"],
		contextWindow: entry.contextWindow,
		maxTokens: entry.maxTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	} as Model<Api>;
}

/**
 * A thinking-level map as saved in `added-models.json`: pi-ai's levels only, each a short wire word or null. A value is
 * sent as the request's effort, so anything else (an object, a long text) is left out, and the level takes the
 * provider's default (#1751).
 */
function savedThinkingMap(value: unknown): ThinkingLevelMap | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const map: Record<string, string | null> = {};
	for (const level of THINKING_LEVELS) {
		const wire = (value as Record<string, unknown>)[level];
		if (wire === null || (typeof wire === "string" && /^[\w.-]{1,32}$/.test(wire))) map[level] = wire;
	}
	return map as ThinkingLevelMap;
}

type NumberShape = { readonly [key: string]: true | NumberShape };
const INPUT_LIMITS: NumberShape = { maxRequestBytes: true, images: { maxPerMessage: true, maxPerRequest: true, resize: { maxWidth: true, maxHeight: true, maxBytes: true, jpegQuality: true } } };
const PROMPT_CACHE: NumberShape = { short: true, long: true };

/** Of a saved object, only the fields `shape` names that are numbers, as nested there; undefined if none is. */
function savedNumbers(value: unknown, shape: NumberShape): Record<string, unknown> | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const kept: Record<string, unknown> = {};
	for (const [key, inner] of Object.entries(shape)) {
		const field = (value as Record<string, unknown>)[key];
		const one = inner === true ? (typeof field === "number" && Number.isFinite(field) && field >= 0 ? field : undefined) : savedNumbers(field, inner);
		if (one !== undefined) kept[key] = one;
	}
	return Object.keys(kept).length === 0 ? undefined : kept;
}

/**
 * An entry of `added-models.json` as addModel or a refresh would have saved it, whatever the file holds now: an old or
 * restored copy, or one edited by hand. Only the person's choices of name, limits, pictures and thinking levels are read,
 * each checked as addModel checks it (else the template's), with the provider's reported thinking words; nothing else of
 * the entry reaches the model or its requests (#1751). Undefined for one whose id is not a model id.
 */
function savedChoices(entry: AddedModel, template: Model<Api>): Omit<AddedModel, "addedAt" | "model" | "basedOn"> | undefined {
	let id: string;
	try {
		id = checkModelId(entry.id);
	} catch {
		return undefined;
	}
	if (id !== entry.id) return undefined;
	const whole = (value: unknown, otherwise: number) => typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : otherwise;
	const contextWindow = whole(entry.contextWindow, template.contextWindow);
	const chosen: unknown[] = Array.isArray(entry.thinkingLevels) ? entry.thinkingLevels : [];
	const levels = THINKING_LEVELS.filter((level) => chosen.includes(level));
	const reported = entry.reportedThinking === undefined ? undefined : savedThinkingMap(entry.reportedThinking);
	return {
		id,
		name: typeof entry.name === "string" && entry.name.trim() !== "" ? entry.name : id,
		contextWindow,
		maxTokens: Math.min(whole(entry.maxTokens, template.maxTokens), contextWindow),
		vision: entry.vision === true,
		thinkingLevels: levels.some((level) => level !== "off") ? levels : [],
		...(reported === undefined ? {} : { reportedThinking: reported }),
	};
}

/**
 * An entry of `added-models.json` pi² can tell by its id: an object with a text id. A restored or hand-edited copy may hold
 * anything else in a provider's list (null, a number, an object with no id); that is kept in the file as it is, and never
 * read (#1751).
 */
function isAddedEntry(value: unknown): value is AddedModel {
	return typeof value === "object" && value !== null && !Array.isArray(value) && typeof (value as { id?: unknown }).id === "string";
}

/** What `added-models.json` holds under a provider: its own key only, never what every object inherits ("constructor"). */
function savedUnder(added: Record<string, unknown>, providerId: string): unknown {
	return Object.hasOwn(added, providerId) ? added[providerId] : undefined;
}

/**
 * A provider's added models as saved: of each id, the first entry, as every lookup and the model built for it take it. A
 * later entry with the same id is kept in the file but never read, so it never stands in for the first (#1751).
 */
function addedEntries(added: Record<string, unknown>, providerId: string): AddedModel[] {
	const saved = savedUnder(added, providerId);
	if (!Array.isArray(saved)) return [];
	const ids = new Set<string>();
	const entries: AddedModel[] = [];
	for (const entry of saved) {
		if (!isAddedEntry(entry) || ids.has(entry.id)) continue;
		ids.add(entry.id);
		entries.push(entry);
	}
	return entries;
}

/**
 * What the person is told when pi² cannot read what it saved of a provider's added models, so leaves it as it is (#1751):
 * on adding or removing one, on a refresh, and in the provider's Models…. Nothing of the file itself is said.
 */
const addedUnreadable = (name: string) =>
	`pi² cannot read the list it saved of the models added to ${name}, so it has changed nothing and left that list as it was. ${name}'s own models still work. Keep that list: to add or remove models of it here again, correct it, or put back a copy pi² could read from a backup, as Models and providers in pi²'s documentation says.`;

/** A refusal to change a list of added models pi² cannot read: said as it is, not as a provider's answer. */
class AddedUnreadable extends Error {}

/** A copy of the saved added models with no prototype, so that a provider id is only ever one of its own keys. */
function addedRecord(from: object): Record<string, unknown> {
	return Object.assign(Object.create(null) as Record<string, unknown>, from);
}

/** A compat switch for what the model accepts (`supportsStore`, `requiresThinkingAsText`), not where or how it is routed. */
const MODEL_FEATURE = /^(?:supports|requires)[A-Z]/;

/**
 * The template for an added model whose own template the catalog no longer has (#1751). Where its requests go, with which
 * headers, and how they are routed (`baseUrl`, `headers`, compat's routing and header settings, and any field pi² does not
 * know) come from `current`, a model the provider's catalog has now that speaks the same API: `added-models.json` may be an
 * old or restored copy, and its address must not decide where the provider's credential is sent. So do its sampling
 * settings: pi-ai merges `samplingParams` into the request's body, where a saved one could name another model or service
 * tier. Only what describes the model itself is kept, checked as pi-ai reads it: whether it thinks, its thinking words,
 * its input limits and cache lifetimes, and compat's yes-or-no feature switches.
 */
function storedOnCurrent(stored: Model<Api>, current: Model<Api>): Model<Api> {
	const template: Record<string, unknown> = { ...current, reasoning: stored.reasoning === true };
	const own = {
		thinkingLevelMap: savedThinkingMap(stored.thinkingLevelMap),
		inputLimits: savedNumbers(stored.inputLimits, INPUT_LIMITS),
		promptCache: savedNumbers(stored.promptCache, PROMPT_CACHE),
	};
	for (const [key, value] of Object.entries(own)) {
		if (value === undefined) delete template[key];
		else template[key] = value;
	}
	const entries = (compat: unknown) => typeof compat === "object" && compat !== null ? Object.entries(compat) : [];
	const compat = Object.fromEntries([
		...entries(current.compat).filter(([key]) => !MODEL_FEATURE.test(key)),
		...entries(stored.compat).filter(([key, value]) => MODEL_FEATURE.test(key) && typeof value === "boolean"),
	]);
	if (Object.keys(compat).length === 0) delete template.compat;
	else template.compat = compat;
	return template as unknown as Model<Api>;
}

/**
 * A built-in provider with the models added to it by hand after its own. One the catalog has come to know (a library
 * update, or a provider's refreshed list) is left out: the catalog's own entry takes its place. Added models are offered
 * whatever the credential: a provider's own filter only knows its catalog.
 */
function withAddedModels(provider: Provider, added: () => readonly Model<Api>[]): Provider {
	const extra = (): readonly Model<Api>[] => {
		const list = added();
		if (list.length === 0) return list;
		const known = new Set(provider.getModels().map((model) => model.id));
		return list.filter((model) => !known.has(model.id));
	};
	const apart = <M extends AnyModel>(models: readonly M[]) => {
		const mine = new Set<AnyModel>(extra());
		return { theirs: models.filter((model) => !mine.has(model)), mine: models.filter((model) => mine.has(model)) };
	};
	const { getAllModels, filterModels, filterAllModels } = provider;
	return {
		...provider,
		getModels: () => [...provider.getModels(), ...extra()],
		...(getAllModels === undefined ? {} : { getAllModels: () => [...getAllModels(), ...extra()] }),
		...(filterModels === undefined
			? {}
			: {
					filterModels: (models, credential) => {
						const { theirs, mine } = apart(models);
						return [...filterModels(theirs, credential), ...mine];
					},
				}),
		...(filterAllModels === undefined
			? {}
			: {
					filterAllModels: (models, credential) => {
						const { theirs, mine } = apart(models);
						return [...filterAllModels(theirs, credential), ...mine];
					},
				}),
	};
}

const ENDPOINT_APIS: readonly EndpointApi[] = ["openai-completions", "openai-responses", "anthropic-messages"];

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((block) => (block?.type === "text" && typeof block.text === "string" ? block.text : "")).join("");
}

type DemoMessage = { role?: string; content?: unknown; isError?: boolean };
type DemoBlock = { type?: string; text?: unknown };

/** The newest thing for the demo model to answer. A tool or prompt change can add a system message after it, so skip those. */
function demoLast(messages: readonly unknown[]): DemoMessage | undefined {
	return (messages as readonly DemoMessage[]).findLast((message) => message.role === "user" || message.role === "toolResult");
}

/**
 * "/work <steps> <tokens a second> <command>": the demo model works as an agent does, for the load script
 * (scripts/load.mts): it writes a paragraph at that pace and runs the command, again and again, until it has run it
 * `steps` times. Read from the person's latest message, so the answers between the commands keep to it; `done` is how
 * many times the command has run since that message.
 */
function demoWork(messages: readonly unknown[]): { steps: number; pace: number; command: string; done: number } | undefined {
	const all = messages as readonly DemoMessage[];
	const asked = all.findLastIndex((message) => message.role === "user");
	const match = /^\/work (\d+) (\d+) (.+)$/s.exec(demoPrompt(all[asked]));
	if (match === null) return undefined;
	const done = all.slice(asked + 1).filter((message) => message.role === "toolResult").length;
	return { steps: Number(match[1]), pace: Math.max(1, Number(match[2])), command: match[3]!, done };
}

/** About a hundred tokens of what an agent writes between its commands. */
const workParagraph = (step: number, steps: number) =>
	`Step ${step} of ${steps}. The last command finished, so I read what it printed and compared it with what I expected. ` +
	"Nothing there changes the plan: the next thing to check is the same command again, to see whether its output is stable " +
	"from one run to the next, and whether anything else in the folder changed in the meantime. Running it now.";

const isAttached = (block: DemoBlock) => block?.type === "text" && typeof block.text === "string" && isAttachmentBlock(block.text);

/** What the person typed, apart from what they attached: attached texts are blocks of their own, after it. */
function demoPrompt(last: DemoMessage | undefined): string {
	const blocks: readonly DemoBlock[] = Array.isArray(last?.content) ? last.content : [];
	return (typeof last?.content === "string" ? last.content : textOf(blocks.filter((block) => !isAttached(block)))).trim();
}

/** Tests hold the demo summary at an explicitly opened gate, not for a fixed time. */
async function demoSummary(gate: string, prompt: string, options?: SimpleStreamOptions) {
	const readGate = (path: string) => readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
		return undefined;
	});
	let outcome = await readGate(gate);
	if (outcome === undefined) {
		gate += ".retry";
		outcome = await readGate(gate);
	}
	if (outcome !== undefined) {
		await writeFile(`${gate}.started`, JSON.stringify({ prompt, maxTokens: options?.maxTokens, reasoning: options?.reasoning }));
		while ((await readGate(gate)) !== undefined) await pause(50, undefined, { signal: options?.signal });
	}
	if (outcome === "fail") return fauxAssistantMessage("", { stopReason: "error", errorMessage: "The demo summarizer refused the request." });
	if (outcome === "length") return fauxAssistantMessage("An unfinished summary", { stopReason: "length" });
	return fauxAssistantMessage("The demo model's summary: the conversation went on as it shows.");
}

/** A scripted stand-in model so the app works before any provider is connected. `/bash` and `/read` make it call tools. */
function demoProvider(): Provider {
	// Tests add a second demo model that cannot see images, to check what such a model is given. Like the demo model's
	// other test switches, honoured only in a development engine (testswitches.ts).
	const textOnly = testSwitch("PI2_DEMO_TEXT_MODEL") === "1" ? [{ id: "demo-text", name: "Demo model (text only)", input: ["text" as const] }] : [];
	const gate = testSwitch("PI2_DEMO_COMPACTION_GATE");
	const models = [{ id: DEMO_MODEL, name: "Demo model (scripted)", ...(gate === undefined ? {} : { reasoning: true, maxTokens: 32_000 }) }, ...textOnly];
	// It types at a readable pace. Tests set PI2_DEMO_TOKENS_PER_SECOND to speed it up, since most of their time would
	// otherwise go to waiting on it; a message that starts with "/slow " is still answered at the readable pace, for the
	// tests that need an answer to be on its way (to stop it, queue behind it or kill the engine in the middle of it).
	const READABLE = 20;
	const speed = Number(testSwitch("PI2_DEMO_TOKENS_PER_SECOND"));
	const slow = createFauxCore({ provider: DEMO_PROVIDER, models, tokensPerSecond: READABLE });
	const fast = createFauxCore({ provider: DEMO_PROVIDER, models, tokensPerSecond: Number.isFinite(speed) && speed > 0 ? speed : READABLE });
	const step = (request: { messages: readonly unknown[] }, options?: SimpleStreamOptions) => {
		const last = demoLast(request.messages);
		// A long conversation can be compacted; don't echo the whole source back.
		const summaryPrompt = demoPrompt(last);
		if (summaryPrompt.startsWith("<conversation>\n")) return gate === undefined
			? fauxAssistantMessage("The demo model's summary: the conversation went on as it shows.")
			: demoSummary(gate, summaryPrompt, options);
		const work = demoWork(request.messages);
		if (work !== undefined && (last?.role === "user" || last?.role === "toolResult")) {
			if (work.done >= work.steps) return fauxAssistantMessage(`Done: I ran it ${work.done} time${work.done === 1 ? "" : "s"}.`);
			return fauxAssistantMessage([fauxText(workParagraph(work.done + 1, work.steps)), fauxToolCall("bash", { command: work.command })], { stopReason: "toolUse" });
		}
		if (last?.role === "toolResult") {
			// Says how many pictures it was sent, so it is visible that old screenshots are left out.
			const pictures = (request.messages as readonly { content?: unknown }[]).reduce(
				(count, message) => count + (Array.isArray(message.content) ? message.content.filter((block) => block?.type === "image").length : 0),
				0,
			);
			const seen = pictures === 0 ? "" : ` I can see ${pictures} picture${pictures === 1 ? "" : "s"}.`;
			return fauxAssistantMessage(last.isError ? "The tool reported an error; its output is above." : `Done. The tool returned: ${textOf(last.content).slice(0, 200)}${seen}`);
		}
		const blocks: readonly DemoBlock[] = Array.isArray(last?.content) ? last.content : [];
		const typed = demoPrompt(last);
		// A message waking the agent (wakes.ts) is acted on by its first line that starts with "/", so a test can choose
		// what a woken agent does, by what a command prints or a sub-chat answers. So is a piece of work handed out with
		// `work` `assign` ("Work #3: title", then its text and the task), so a test can choose what the worker does.
		const woken = typed.startsWith("[pi² woke you") || /^Work #\d+: /.test(typed) ? typed.split("\n").find((line) => line.startsWith("/"))?.trim() : undefined;
		const prompt = woken ?? (typed.startsWith("/slow ") ? typed.slice(6).trim() : typed);
		if (gate !== undefined && prompt.startsWith("/compaction-history ")) return fauxAssistantMessage("History recorded.");
		if (gate !== undefined && prompt === "/compaction-overflow") return fauxAssistantMessage("", { stopReason: "error", errorMessage: "The input exceeds the context window." });
		if (prompt.startsWith("/bash ")) {
			return fauxAssistantMessage([fauxText("Running that command."), fauxToolCall("bash", { command: prompt.slice(6) })], { stopReason: "toolUse" });
		}
		if (prompt.startsWith("/timeout ")) {
			// "/timeout <seconds> <command>": bash with a time limit of its own
			const [seconds, ...command] = prompt.slice(9).split(" ");
			return fauxAssistantMessage([fauxText("Running that command."), fauxToolCall("bash", { command: command.join(" "), timeout: Number(seconds) })], { stopReason: "toolUse" });
		}
		if (prompt.startsWith("/background ")) {
			// "/background <command>": bash, started and left running
			return fauxAssistantMessage([fauxText("Starting that in the background."), fauxToolCall("bash", { command: prompt.slice(12), background: true })], { stopReason: "toolUse" });
		}
		if (prompt.startsWith("/ask ")) {
			return fauxAssistantMessage([fauxText("I need to check something with you."), fauxToolCall("ask_user", { question: prompt.slice(5) })], { stopReason: "toolUse" });
		}
		if (prompt.startsWith("/continue ")) {
			// "/continue <sub-chat number>: <task>"
			const [chat, ...task] = prompt.slice(10).split(":");
			return fauxAssistantMessage([fauxText("Carrying on in that sub-chat."), fauxToolCall("delegate", { agent: "", chat: Number(chat), task: task.join(":").trim() })], { stopReason: "toolUse" });
		}
		if (prompt.startsWith("/computer ")) {
			// "/computer {json arguments}"
			return fauxAssistantMessage([fauxText("Using the computer."), fauxToolCall("computer", JSON.parse(prompt.slice(10)))], { stopReason: "toolUse" });
		}
		if (prompt.startsWith("/browser ")) {
			// "/browser {json arguments}"
			return fauxAssistantMessage([fauxText("Using the browser."), fauxToolCall("browser", JSON.parse(prompt.slice(9)))], { stopReason: "toolUse" });
		}
		if (prompt.startsWith("/ref ")) {
			return fauxAssistantMessage([fauxText("Opening that reference file."), fauxToolCall("read_reference", { path: prompt.slice(5).trim() })], { stopReason: "toolUse" });
		}
		if (prompt.startsWith("/delegate ")) {
			const [agent, ...task] = prompt.slice(10).split(":");
			return fauxAssistantMessage([fauxText(`Handing that to ${agent!.trim()}.`), fauxToolCall("delegate", { agent: agent!.trim(), task: task.join(":").trim() })], { stopReason: "toolUse" });
		}
		if (prompt.startsWith("/code ")) {
			return fauxAssistantMessage([fauxText("Running a script."), fauxToolCall("codemode", { code: prompt.slice(6) })], { stopReason: "toolUse" });
		}
		if (prompt.startsWith("/tools ")) {
			// "/tools [{"name": …, "arguments": {…}}, …]": several tool calls in one answer, as a real model makes them.
			const calls = JSON.parse(prompt.slice(7)) as { name: string; arguments?: Parameters<typeof fauxToolCall>[1] }[];
			return fauxAssistantMessage([fauxText("Calling those tools."), ...calls.map((call) => fauxToolCall(call.name, call.arguments ?? {}))], { stopReason: "toolUse" });
		}
		if (prompt.startsWith("/tool ")) {
			// "/tool <tool name> <json arguments>": call any tool the conversation has, by name.
			const [name, ...rest] = prompt.slice(6).split(" ");
			return fauxAssistantMessage([fauxText("Calling that tool."), fauxToolCall(name!, JSON.parse(rest.join(" ") || "{}"))], { stopReason: "toolUse" });
		}
		if (prompt === "/system" || prompt.startsWith("/system ")) {
			// Answers with the system prompt and the tools the model was offered, so tests can see what reaches it.
			// Later system messages replace sections by name (null removes one) and add or remove tools.
			const sections = new Map<string, string>();
			const offered = new Map<string, { name: string }>();
			let content = "";
			// One line per system message, for "/system history": what each one changed.
			const history: string[] = [];
			for (const message of request.messages as readonly { role?: string; content?: unknown; sections?: Record<string, string | null>; toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] }[]) {
				if (message.role !== "system") continue;
				content += textOf(message.content);
				history.push(
					[
						...Object.entries(message.sections ?? {}).map(([key, value]) => (value === null ? `-${key}` : `${key}=${value.length}`)),
						...(message.toolsRemoved ?? []).map((tool) => `-tool:${tool.name}`),
						...(message.toolsAdded ?? []).map((tool) => `+tool:${tool.name}`),
					].join(" "),
				);
				for (const [key, value] of Object.entries(message.sections ?? {})) value === null ? sections.delete(key) : sections.set(key, value);
				// Removals first: a changed declaration comes as one message that removes a name and adds it again, so the
				// order they are replayed in decides whether the tool is there at all (#1479).
				for (const removed of message.toolsRemoved ?? []) offered.delete(removed.name);
				for (const added of message.toolsAdded ?? []) offered.set(added.name, added);
			}
			const asked = prompt.slice(8).trim();
			if (asked === "history") {
				// "/system history": each system message in order, with the sections it set (and their length), removed (-) and
				// the tools it took away and added, so a test can see what was sent again (#186).
				return fauxAssistantMessage(`HISTORY\n${history.join("\n")}`);
			}
			// A section with nothing to say is empty, holding its place, and is not sent (sections.ts).
			for (const [key, value] of sections) if (value === "") sections.delete(key);
			if (asked === "full") {
				// "/system full": the whole prompt, section by section, and every tool's declaration, as the model has them, so a
				// test can check they did not change by a byte.
				return fauxAssistantMessage(`FULL\n${JSON.stringify({ content, sections: [...sections], tools: [...offered.values()] })}`);
			}
			if (asked === "sizes") {
				// "/system sizes": the characters of each part of the prompt and of the tool definitions, to measure them.
				const parts = [["(base)", content.length], ...[...sections].map(([key, value]) => [key, value.length]), [`(tools: ${offered.size})`, JSON.stringify([...offered.values()]).length]];
				return fauxAssistantMessage(`SIZES\n${parts.map(([key, size]) => `${key} ${size}`).join("\n")}`);
			}
			if (asked.startsWith("tools ")) {
				// Show the declarations themselves, not just the names, so tests can check what the model can see.
				const names = asked.slice(6).split(/\s+/);
				return fauxAssistantMessage(JSON.stringify(names.flatMap((name) => offered.get(name) ?? [])));
			}
			if (asked !== "") {
				// "/system <section> ...": those sections as they are, and every tool offered, by name.
				const named = asked.split(/\s+/).map((key) => `<<${key}>>\n${sections.get(key) ?? "(none)"}`);
				return fauxAssistantMessage(`SYSTEM PROMPT\n${named.join("\n")}\nTOOLS: ${[...offered.keys()].join(", ")}`);
			}
			// Only the sections about what the agent knows and where it works, and the tools for memory: the demo model speaks slowly.
			const prompts = [...sections].filter(([key]) => key === "project_instructions" || key === "memory" || key === "worktree" || key === "background_commands").map(([key, value]) => `<${key}>\n${value}\n</${key}>`).join("\n");
			return fauxAssistantMessage(`SYSTEM PROMPT\n${prompts}\nTOOLS: ${[...offered.keys()].filter((name) => name === "remember" || name === "forget").join(", ")}`);
		}
		if (prompt.startsWith("/mcp ")) {
			// "/mcp <tool name> <json arguments>"
			const [name, ...rest] = prompt.slice(5).split(" ");
			return fauxAssistantMessage([fauxText("Calling that tool."), fauxToolCall(name!, JSON.parse(rest.join(" ") || "{}"))], { stopReason: "toolUse" });
		}
		if (prompt.startsWith("/read ")) {
			return fauxAssistantMessage([fauxText("Reading that file."), fauxToolCall("read", { path: prompt.slice(6).trim() })], { stopReason: "toolUse" });
		}
		if (prompt === "/context" || (gate !== undefined && prompt === "/compaction-context")) {
			// What the person said in the conversation as the model was sent it, one message a line, and how many answers
			// came between: so a test can see which version of a chat a request saw (versions.ts).
			const said = (request.messages as readonly DemoMessage[]).flatMap((message) =>
				message.role === "user" ? [demoPrompt(message)] : message.role === "assistant" ? ["(answer)"] : [],
			);
			const shown = prompt === "/compaction-context" ? said.filter((line) => !line.startsWith("/compaction-history ")) : said;
			return fauxAssistantMessage(`CONTEXT\n${shown.join("\n")}`);
		}
		// Says what came with the message, so it is visible that attachments reach the model.
		const pictures = blocks.filter((block) => block?.type === "image").length;
		const files = blocks.filter(isAttached).length;
		const came = [pictures === 0 ? "" : `${pictures} picture${pictures === 1 ? "" : "s"}`, files === 0 ? "" : `${files} attached file${files === 1 ? "" : "s"}`].filter((part) => part !== "");
		return fauxAssistantMessage(
			`You said: "${prompt}". ${came.length === 0 ? "" : `With it came ${came.join(" and ")}. `}I am the demo model, a scripted stand-in with no intelligence behind it. ` +
				"Connect a real provider in Settings, then pick its model from the toolbar. " +
				"Until then you can try `/bash <command>`, `/read <path>`, `/ask <question>` or `/delegate <agent>: <task>` " +
				"to see tool calls. One, two, three, four, five. Done.",
		);
	};
	slow.setResponses(Array.from({ length: 100_000 }, () => step));
	fast.setResponses(Array.from({ length: 100_000 }, () => step));
	// "/work" names its own pace, and gets a core of its own for it.
	const paced = new Map<number, typeof fast>();
	const atPace = (tokensPerSecond: number) => {
		let core = paced.get(tokensPerSecond);
		if (core === undefined) {
			core = createFauxCore({ provider: DEMO_PROVIDER, models, tokensPerSecond });
			core.setResponses(Array.from({ length: 100_000 }, () => step));
			paced.set(tokensPerSecond, core);
		}
		return core;
	};
	const pace = (context: { messages: readonly unknown[] }, options?: object) => {
		if ((options as { deferred?: unknown } | undefined)?.deferred !== undefined) return fast;
		const work = demoWork(context.messages);
		if (work !== undefined) return atPace(work.pace);
		return demoPrompt(demoLast(context.messages)).startsWith("/slow ") ? slow : fast;
	};
	// Tests give the demo a picture model on a stand-in server (PI2_DEMO_PICTURES, its address on 127.0.0.1), which
	// speaks OpenRouter's picture API. Both priced and unpriced models let Usage and the picker be tried without a provider.
	const standIn = demoPictureServer();
	const pictureModels =
		standIn === undefined
			? []
			: [
					{
						type: "image" as const,
						id: "demo-pictures",
						name: "Demo pictures (stand-in)",
						api: "openrouter-images" as const,
						provider: DEMO_PROVIDER,
						baseUrl: standIn,
						input: ["text" as const, "image" as const],
						output: ["image" as const],
						cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
					},
					{
						type: "image" as const,
						id: "demo-pictures-unpriced",
						name: "Demo pictures (unpriced)",
						api: "openrouter-images" as const,
						provider: DEMO_PROVIDER,
						baseUrl: standIn,
						input: ["text" as const],
						output: ["image" as const],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					},
				];
	return createProvider({
		id: DEMO_PROVIDER,
		// The picture API sends a key; the stand-in takes any.
		auth: { apiKey: { name: "Demo", resolve: async () => ({ auth: standIn === undefined ? {} : { apiKey: "demo" } }) } },
		models: [...fast.models, ...pictureModels],
		...(standIn === undefined ? {} : { images: { "openrouter-images": openrouterImagesApi() } }),
		api: {
			stream: (model, context, options) => pace(context, options).stream(model, context, options),
			streamSimple: (model, context, options) => pace(context, options).streamSimple(model, context, options),
			// Deferred answers are always made by the fast one, so it holds their handles.
			fetchDeferred: fast.fetchDeferred,
			cancelDeferred: fast.cancelDeferred,
		},
	});
}

/** The stand-in picture server tests name in PI2_DEMO_PICTURES, if it is on 127.0.0.1; nothing else is ever used. */
function demoPictureServer(): string | undefined {
	const given = testSwitch("PI2_DEMO_PICTURES");
	if (given === undefined || given === "") return undefined;
	try {
		return new URL(given).hostname === "127.0.0.1" ? given : undefined;
	} catch {
		return undefined;
	}
}

/** Sent as the key to an endpoint that was saved without one. */
const KEYLESS = "no-key";

/** The context size of an endpoint's model that neither the person nor its server gave. */
const ENDPOINT_CONTEXT = 128_000;

/**
 * A token count an endpoint's model can be given, by the person or its server: a whole number from 1, as a model added
 * by hand takes (`addModel`), up to the largest whole number JavaScript holds exactly, so that it stays the same number
 * through JSON and every sum made of it.
 */
function endpointTokens(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

const ENDPOINT_TOKENS_RANGE = `from 1 to ${Number.MAX_SAFE_INTEGER.toLocaleString("en-US")}`;

type EndpointChoice = Pick<EndpointModel, "id" | "name" | "contextWindow" | "reasoning" | "vision">;

/**
 * The settings of an endpoint's model as `endpoints.save` was given them, or why they cannot be saved. A setting left
 * out (or null) is left out, so the model takes the default: 128,000 tokens of context, no pictures and no thinking.
 * An explicit `false` is kept as it was given. Pictures in particular are off unless turned on, since the Mac app sends
 * `vision` only when the box is ticked. A blank id is skipped, as before; anything else malformed is refused.
 */
function endpointChoices(raw: unknown): EndpointChoice[] {
	if (!Array.isArray(raw)) throw new Error("Add at least one model");
	const chosen: EndpointChoice[] = [];
	for (const entry of raw) {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new Error("Each of the endpoint's models needs its id, as the server names it");
		const given = entry as Record<string, unknown>;
		if (typeof given.id !== "string") throw new Error("Each of the endpoint's models needs its id, as the server names it");
		const id = given.id.trim();
		if (id === "") continue;
		if (chosen.some((model) => model.id === id)) throw new Error(`The model ${id} is listed twice`);
		const model: EndpointChoice = { id };
		if (given.name != null) {
			if (typeof given.name !== "string") throw new Error(`The name of ${id} must be text`);
			if (given.name.trim() !== "") model.name = given.name.trim();
		}
		if (given.contextWindow != null) {
			const contextWindow = endpointTokens(given.contextWindow);
			if (contextWindow === undefined) throw new Error(`The context size of ${id} must be a whole number of tokens, ${ENDPOINT_TOKENS_RANGE}`);
			model.contextWindow = contextWindow;
		}
		for (const [setting, what] of [["reasoning", "Thinking"], ["vision", "Seeing pictures"]] as const) {
			const value = given[setting];
			if (value == null) continue;
			if (typeof value !== "boolean") throw new Error(`${what} for ${id} must be on or off (true or false)`);
			model[setting] = value;
		}
		chosen.push(model);
	}
	if (chosen.length === 0) throw new Error("Add at least one model");
	return chosen;
}

/**
 * A stored endpoint as it can be used, or undefined for one that cannot be offered at all. The file may have been edited
 * by hand or written by an older version: a setting that cannot be used is dropped, so the model takes the default, and
 * a model without an id, or a second entry for one id, is left out. The Mac app and the phone then read only these.
 */
function storedEndpoint(value: unknown): EndpointConfig | undefined {
	const config = value as Partial<Record<keyof EndpointConfig, unknown>> | null;
	if (typeof config !== "object" || config === null || typeof config.id !== "string" || config.id === "" || typeof config.name !== "string"
		|| typeof config.baseUrl !== "string" || !ENDPOINT_APIS.includes(config.api as EndpointApi) || !Array.isArray(config.models)) return undefined;
	const models: EndpointModel[] = [];
	for (const entry of config.models as unknown[]) {
		const m = entry as Partial<Record<keyof EndpointModel, unknown>> | null;
		if (typeof m !== "object" || m === null || typeof m.id !== "string" || m.id === "" || models.some((model) => model.id === m.id)) continue;
		const contextWindow = endpointTokens(m.contextWindow), maxTokens = endpointTokens(m.maxTokens);
		models.push({
			id: m.id,
			...(typeof m.name === "string" && m.name !== "" ? { name: m.name } : {}),
			...(contextWindow !== undefined ? { contextWindow } : {}),
			...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
			...(typeof m.vision === "boolean" ? { vision: m.vision } : {}),
			...(maxTokens !== undefined ? { maxTokens } : {}),
			...(Array.isArray(m.thinkingLevels) ? { thinkingLevels: m.thinkingLevels.filter((level): level is string => (THINKING_LEVELS as readonly unknown[]).includes(level)) } : {}),
			...(m.found === "refresh" ? { found: "refresh" as const } : {}),
			...(m.new === true ? { new: true as const } : {}),
			...(m.unlisted === true ? { unlisted: true as const } : {}),
		});
	}
	return {
		id: config.id, name: config.name, baseUrl: config.baseUrl, api: config.api as EndpointApi, models,
		// A damaged mark counts as the strictest: whether it was a failed save's cannot be told.
		...(config.keyUnconfirmed === true || damagedKeyMark(config) ? { keyUnconfirmed: true as const } : {}),
		...(config.keyRestored === true ? { keyRestored: true as const } : {}),
		// A damaged one is kept as one no key matches, never read as a row from before there was one.
		...(Object.hasOwn(config, "keyBinding") ? { keyBinding: isKeyBinding(config.keyBinding) ? config.keyBinding : "" } : {}),
	};
}

/** How many times each id is stored among `rows`, for the rows that are objects with an id of text. */
function storedIds(rows: readonly unknown[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const row of rows) {
		const id = typeof row === "object" && row !== null ? (row as { id?: unknown }).id : undefined;
		if (typeof id === "string") counts.set(id, (counts.get(id) ?? 0) + 1);
	}
	return counts;
}

/** Where an endpoint's key goes, and how: its API decides the paths and headers it is sent with. */
const destination = (endpoint: Pick<EndpointConfig, "api" | "baseUrl">) => `${endpoint.api} ${endpoint.baseUrl}`;

/** An endpoint's address as it is saved: only the space around it and the slashes at its end make no difference. */
const savedAddress = (baseUrl: string) => baseUrl.trim().replace(/\/+$/, "");

/**
 * What an endpoint's key was saved for, kept in the credential beside the key, so that both land in the one write (#1747).
 * It never leaves the engine: requests are given the key alone, and no log, list or index says any of it.
 */
type KeyBoundTo = { v: 1; api: EndpointApi; baseUrl: string; binding: string };
type KeyedEndpoint = Pick<EndpointConfig, "api" | "baseUrl" | "keyBinding">;

const isKeyBinding = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);

const keyBoundTo = (endpoint: KeyedEndpoint, binding: string): KeyBoundTo => ({ v: 1, api: endpoint.api, baseUrl: savedAddress(endpoint.baseUrl), binding });

/** An endpoint's key as it is stored: with what it is for. */
function endpointCredential(endpoint: KeyedEndpoint, key: string): Credential {
	if (!isKeyBinding(endpoint.keyBinding)) throw new Error("An endpoint's key needs the endpoint it is for");
	const credential: Credential & { boundTo: KeyBoundTo } = { type: "api_key", key, boundTo: keyBoundTo(endpoint, endpoint.keyBinding) };
	return credential;
}

/**
 * Whether what is stored under an endpoint's id may be used for it as it is now; nothing stored may. The id alone never
 * says so: a write begun by an engine since killed can land after a restart, once the id is another endpoint's (#1747).
 *
 * A key that says what it is for must say exactly this endpoint, whole and well formed. One that does not say, as an
 * earlier pi² saved it, is used only for a row such a pi² saved too (no `keyBinding`), at the address and API it has had
 * since, and only if it holds nothing but a key. Where an earlier pi² rewrote the file and so dropped the row's id, a key
 * that says what it is for still has to match the address and API.
 */
function keyIsFor(endpoint: KeyedEndpoint, stored: Credential | undefined): boolean {
	if (stored === undefined) return true;
	if (stored.type !== "api_key") return false;
	if (!Object.hasOwn(stored, "boundTo")) return endpoint.keyBinding === undefined && Object.keys(stored).every((field) => field === "type" || field === "key");
	if (typeof stored.key !== "string" || stored.key === "") return false;
	const { boundTo } = stored as { boundTo?: Partial<Record<keyof KeyBoundTo, unknown>> | null };
	const binding = endpoint.keyBinding ?? boundTo?.binding;
	return isKeyBinding(binding) && isDeepStrictEqual(boundTo, keyBoundTo(endpoint, binding));
}

/**
 * What the data folder's `endpoints.json` says before a restore: each endpoint whose key pi² vouches for there, by its id
 * (stored once, readable, under an id pi² gives endpoints, and with no mark, so loaded and sent its key as it is), and the
 * ids any row of which holds a failed save's mark or a damaged one. Text that cannot be read as a list vouches for none
 * and carries no mark.
 */
function endpointsBefore(text: string | undefined): { vouched: Map<string, EndpointConfig>; unconfirmed: Set<string> } {
	const vouched = new Map<string, EndpointConfig>(), unconfirmed = new Set<string>();
	let rows: unknown;
	try {
		rows = text === undefined ? [] : JSON.parse(text);
	} catch {
		return { vouched, unconfirmed };
	}
	if (!Array.isArray(rows)) return { vouched, unconfirmed };
	const ids = storedIds(rows);
	for (const row of rows) {
		if (typeof row !== "object" || row === null) continue;
		const id = (row as { id?: unknown }).id;
		if (typeof id === "string" && ((row as { keyUnconfirmed?: unknown }).keyUnconfirmed === true || damagedKeyMark(row))) unconfirmed.add(id);
		const endpoint = storedEndpoint(row);
		if (endpoint === undefined || endpoint.keyUnconfirmed === true || endpoint.keyRestored === true || !ENDPOINT_ID.test(endpoint.id) || ids.get(endpoint.id) !== 1) continue;
		vouched.set(endpoint.id, endpoint);
	}
	return { vouched, unconfirmed };
}

/**
 * `endpoints.json` as a restore puts it in place (#1747, backup.ts), from the backup's text and the data folder's before
 * it (`current`, undefined when it had none or none that could be read). A backup holds the endpoints' addresses but not
 * their keys, which stay in the Keychain under each endpoint's id as they are now, and `credentials.json`, an index that
 * is restored too, cannot say which keys are there. So a restored endpoint keeps its key only where the data folder had
 * it under the same id, stored once, at the same address with the same API (whose paths and headers the key is sent
 * with), with its key vouched for. Every other row the backup holds is marked `keyRestored`: one whose address or API
 * changed since, one removed or replaced since, one the data folder never had, had twice or could not read, every row of
 * an id the backup stores more than once, and a malformed one, in case it is ever read. It sends no request with a key
 * under its id until it is saved with its key, and goes on without one where none is kept (`Providers.#endpointKeyRefusal`).
 * A failed save's mark, `keyUnconfirmed` (#1745), on either side, or a damaged mark, makes the row `keyUnconfirmed`,
 * which sends nothing at all. No mark is taken off, through any number of restores, and none is put on a row the data
 * folder vouches for: a restore is no reset of every key. Such a row takes the data folder's `keyBinding`, or its lack of
 * one, in place of the backup's, since the key kept is the one saved with that. A backup whose rows need no mark and hold
 * the same is answered as it was. Text that is not a list is answered as it was too, but a restore never puts it in
 * place: it refuses such a file before anything moves (backup.ts), unless it holds only blanks, which load no endpoint.
 * Reads no key, writes none and removes none: the Keychain keeps what it holds under each id.
 */
export function restoredEndpoints(incoming: string, current: string | undefined): string {
	let rows: unknown;
	try {
		rows = JSON.parse(incoming);
	} catch {
		return incoming;
	}
	if (!Array.isArray(rows)) return incoming;
	const { vouched, unconfirmed } = endpointsBefore(current);
	const ids = storedIds(rows);
	let changed = false;
	const guarded = rows.map((row: unknown) => {
		if (typeof row !== "object" || row === null || Array.isArray(row)) return row;
		const stored = row as Record<string, unknown>;
		if (stored.keyUnconfirmed === true) return row;
		if (damagedKeyMark(stored) || (typeof stored.id === "string" && unconfirmed.has(stored.id))) {
			changed = true;
			return { ...stored, keyUnconfirmed: true };
		}
		if (stored.keyRestored === true) return row;
		const endpoint = storedEndpoint(row);
		const before = endpoint !== undefined && ids.get(endpoint.id) === 1 ? vouched.get(endpoint.id) : undefined;
		if (endpoint !== undefined && before !== undefined && destination(before) === destination(endpoint)) {
			if (before.keyBinding === endpoint.keyBinding) return row;
			changed = true;
			const { keyBinding: _keyBinding, ...rest } = stored;
			return before.keyBinding === undefined ? rest : { ...rest, keyBinding: before.keyBinding };
		}
		changed = true;
		return { ...stored, keyRestored: true };
	});
	return changed ? JSON.stringify(guarded, null, "\t") : incoming;
}

/**
 * The key and address a request to an endpoint, made in the API style `api`, goes with, read together, or a refusal thrown
 * (`Providers.#endpointAuth`).
 */
type EndpointAuth = (id: string, api: EndpointApi, signal: AbortSignal) => Promise<{ apiKey: string; baseUrl: string }>;

/**
 * `own` (else the global fetch, as it is when the request is made), following no redirect (#1747): fetch would send the
 * conversation on, and a key in `x-api-key` with it, to whatever address the server names. Every redirect is refused, one
 * to the same server too.
 *
 * A refusal is answered to the SDK as a response of pi²'s own, not thrown: an SDK takes an error from its fetch for a
 * dropped connection, which is tried again. The response has none of the server's headers or words, so neither where the
 * redirect points nor a header asking for a retry gets any further. All else of the request, its signal too, and every
 * other response are passed on as they are.
 */
function refusingRedirects(own: FetchFunction = globalThis.fetch): FetchFunction {
	return async (input, init) => {
		const response = await own(input, { ...init, redirect: "manual" });
		if (response.type !== "opaqueredirect" && (response.status < 300 || response.status >= 400)) return response;
		// Nobody reads its body, which would hold the connection.
		void response.body?.cancel().catch(() => {});
		// Neither an opaque redirect's status, 0, nor 304 can be given to a response with a body.
		return new Response(ENDPOINT_REDIRECTED, { status: response.status === 0 || response.status === 304 ? 302 : response.status });
	};
}

/** An endpoint's API, whose every request goes through `refusingRedirects`. A built-in provider's is left as it is. */
function endpointApi(api: EndpointApi): ProviderStreams {
	const streams = { "openai-completions": openAICompletionsApi, "openai-responses": openAIResponsesApi, "anthropic-messages": anthropicMessagesApi }[api]();
	return {
		stream: (model, context, options) => streams.stream(model, context, { ...options, fetch: refusingRedirects(options?.fetch) }),
		streamSimple: (model, context, options) => streams.streamSimple(model, context, { ...options, fetch: refusingRedirects(options?.fetch) }),
	};
}

function endpointProvider(config: EndpointConfig, owned: EndpointAuth): Provider {
	const api = endpointApi(config.api);
	const models = config.models.map((m) => {
		const contextWindow = endpointTokens(m.contextWindow) ?? ENDPOINT_CONTEXT;
		const reasoning = m.reasoning === true;
		// Levels that leave nothing but Off say nothing a model marked as thinking can use, so the API's own default stands.
		const levels = reasoning && Array.isArray(m.thinkingLevels) && m.thinkingLevels.some((level) => level !== "off") ? m.thinkingLevels : undefined;
		return {
			id: m.id,
			name: typeof m.name === "string" && m.name !== "" ? m.name : m.id,
			api: config.api,
			provider: config.id,
			baseUrl: config.baseUrl,
			reasoning,
			...(levels !== undefined ? { thinkingLevelMap: thinkingMap(undefined, levels) } : {}),
			// Pictures are only sent to a model the person or the server marked as seeing them.
			input: m.vision === true ? ["text", "image"] : ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow,
			// At least one token of answer, even in the smallest context a person can give.
			maxTokens: Math.min(contextWindow, endpointTokens(m.maxTokens) ?? Math.max(1, Math.min(16_384, Math.floor(contextWindow / 4)))),
			// Local and self-hosted servers rarely know the newer OpenAI request fields, such as the long prompt cache's. Nor
			// do many chat templates take a system message after the first, so a changed section of the prompt is sent them
			// as a user message in place, by pi² (promptchanges.ts, #629).
			...(config.api === "openai-completions" ? { compat: { supportsDeveloperRole: false, supportsReasoningEffort: reasoning, supportsLongCacheRetention: false } } : {}),
		} as Model<EndpointApi>;
	});
	return createProvider({
		id: config.id,
		name: config.name,
		baseUrl: config.baseUrl,
		// A stored key is used when there is one. A server without one (Ollama, LM Studio, llama.cpp) is still
		// "configured": pi-ai refuses to send a request with no key at all, so it is given a stand-in, which such
		// servers ignore. Which key, and the address it goes to, are the endpoint's as it is when the request is sent, and
		// a key pi² cannot vouch for refuses the request rather than going anywhere (#1745). Being configured is not
		// judged by that, so the models stay offered and a conversation on one says why it stopped.
		auth: {
			apiKey: {
				name: config.name,
				check: async () => ({ type: "api_key" }),
				resolve: async ({ signal }) => ({ auth: await owned(config.id, config.api, signal) }),
			},
		},
		models,
		api,
	});
}

export class Providers {
	readonly models: MutableModels;
	readonly #credentials: CredentialStore;
	readonly #endpointsPath: string;
	#endpoints: EndpointConfig[];
	readonly #savingEndpoints = new Map<string, Promise<EndpointConfig>>();
	readonly #unconfirmedEndpointKeys = new Set<string>();
	/** Endpoints restored with a key pi² cannot vouch for (#1747): none goes, but one with no key kept works. */
	readonly #restoredEndpointKeys = new Set<string>();
	/**
	 * For a restored endpoint, whether a key was kept under its id when a request or refresh last read it, and for any other,
	 * that one was kept that is not for it (`keyIsFor`), with the count of credential changes it was read at: what settings
	 * show, without a read of their own, until its key changes.
	 */
	readonly #heldKeyKept = new Map<string, { kept: boolean; changes: number | undefined }>();
	/**
	 * What `endpoints.json` held that was not loaded (unreadable, under a reserved or provider's id, or an id stored more
	 * than once), kept as it was at each save, and those ids: no new endpoint is given one, nor its key (#1745).
	 */
	readonly #withheldEndpoints: unknown[] = [];
	readonly #withheldEndpointIds = new Set<string>();
	/** Key writes and removals under way, by an endpoint's id: until they end, no request goes with its key and no new endpoint is given its id. */
	readonly #endpointKeyWrites = new Map<string, number>();
	/** Counts each start and end of a credential change, by id, so a read of a key can tell one passed it. */
	readonly #credentialChanges = new Map<string, number>();
	readonly #endpointSaveWaitMs: number;
	readonly #refreshCredentials = new Map<string, RefreshCredential>();
	readonly #deviceId: () => string;
	/** Each built-in provider as the library made it, without the models added by hand: its catalog. */
	readonly #catalogs = new Map<string, Provider>();
	readonly #addedPath: string;
	/** `added-models.json` as read: each provider's value as the file holds it, read through `addedEntries`. */
	#added: Record<string, unknown> = addedRecord({});
	/**
	 * Whether the file could be read as an object of providers, or is not there: else (not JSON, empty, a top level that is
	 * not an object, or a file that cannot be read) pi² can write no change into it without losing what it holds (#1751).
	 */
	#addedWhole = true;
	/** The file's text as last read or written; null while there is none, undefined if it could not be read. */
	#addedSeen: string | null | undefined = null;
	/**
	 * The added models as built, by provider, with the catalog's models they were built from: the same objects each time,
	 * until they or the catalog change (a refreshed catalog has new objects, and may move or drop a template).
	 */
	#built = new Map<string, { from: readonly Model<Api>[]; models: Model<Api>[] }>();
	/** Catalog corrections last only until the library replaces that model, or the engine restarts. */
	#learned = new WeakMap<Model<Api>, ThinkingLevelMap>();
	/** What each provider said of its models when last asked, by id: for adding one of them. */
	readonly #listed = new Map<string, Map<string, ListedModel>>();
	readonly #log: (...parts: unknown[]) => void;
	readonly #hideNewModels: (providerId: string, ids: readonly string[]) => void;
	readonly #refreshed = new Map<string, Pick<ProviderInfo, "refreshedAt" | "refreshFailed">>();
	#refreshing: Promise<RefreshResult> | undefined;

	/**
	 * `deviceId` returns this installation's stable UUID; some sign-ins (ChatGPT) identify the app by it. `builtins`
	 * makes the collection of built-in providers, which tests replace with stand-ins. `hideNewModels` unions new ids
	 * into the person's hidden-models setting and saves it; it is called only the first time those models are added.
	 */
	constructor(
		home: string,
		credentials: CredentialStore,
		deviceId: () => string,
		options: { builtins?: typeof builtinModels; log?: (...parts: unknown[]) => void; hideNewModels?: (providerId: string, ids: readonly string[]) => void; endpointSaveWaitMs?: number } = {},
	) {
		this.#credentials = credentials;
		this.#endpointSaveWaitMs = Math.min(ENDPOINT_SAVE_WAIT_MS, options.endpointSaveWaitMs ?? ENDPOINT_SAVE_WAIT_MS);
		this.#deviceId = deviceId;
		this.#log = options.log ?? (() => {});
		this.#hideNewModels = options.hideNewModels ?? (() => { throw new Error("pi² could not save which new models to hide."); });
		// A model that would have a changed section of the system prompt folded into the first is sent it in place (#629).
		this.models = separateStreamingCalls(placingPromptChanges(
			(options.builtins ?? builtinModels)({
				credentials,
				modelsStore: new FileModelsStore(join(home, "model-catalogs.json")),
				identity: { attribution: { name: "pi2", url: "https://github.com/earendil-works/pi" } },
			}),
		));
		this.#addedPath = join(home, "added-models.json");
		this.#takeAdded(this.#readAdded());
		for (const provider of this.models.getProviders()) {
			// Every built-in provider is a plain object of functions; one that is not is left as it is, without added models.
			if (typeof provider.getModels !== "function" || Object.getPrototypeOf(provider) !== Object.prototype) continue;
			this.#catalogs.set(provider.id, provider);
			const wrapped = withAddedModels(provider, () => this.#builtModels(provider.id));
			const oauth = wrapped.auth.oauth;
			if (oauth === undefined) this.models.setProvider(wrapped);
			else {
				// A renewal may rotate both tokens. Track pi-ai's renewals, not new sign-ins, while a list is in flight.
				const refresh: typeof oauth.refresh = async (before, signal) => {
					const renewed = await oauth.refresh(before, signal);
					const check = this.#refreshCredentials.get(provider.id);
					if (check?.accepted.some((credential) => sameCredential(credential, before))) check.accepted.push(renewed);
					return renewed;
				};
				this.models.setProvider({ ...wrapped, auth: { ...wrapped.auth, oauth: { ...oauth, refresh } } });
			}
		}
		this.giveWay();
		this.models.setProvider(demoProvider());
		this.#endpointsPath = join(home, "endpoints.json");
		let stored: unknown;
		try {
			stored = JSON.parse(readFileSync(this.#endpointsPath, "utf8"));
		} catch {
			stored = [];
		}
		// An endpoint is offered, asked and sent its key under its id alone, and the key is stored under that id, in the same
		// store as every provider's key and MCP server's token (`mcp-…`). So one that could not be offered, which would stop
		// the engine from starting, is left out, and so is every entry of an id that is not the endpoint's own to have (#1745):
		// one pi² does not give endpoints (`ENDPOINT_ID`), such as a provider's, a former provider's or an MCP server's, whose
		// key is not an endpoint's; one stored more than once, even where only one of them can be read, since which address
		// its key was given for cannot be told; and, should a provider ever take one, a provider's. None of them is offered,
		// asked or sent a key, a key under its id is neither used nor removed, and the log does not repeat the id. `local` is
		// the id of the models pi² ran on this Mac (#173; RETIRED_LOCAL_PROVIDER in defaultmodel.ts), kept after that hosting
		// goes (#1736), so that an endpoint never answers a choice of one of them; it is named in the log, being pi²'s own.
		// What was left out stays in the file as it was, and its id is given to no new endpoint.
		// An endpoint marked `keyUnconfirmed` (a key write that failed, #1745) or `keyRestored` (a restore that could not
		// vouch for its key, #1747) is loaded, and sends no request with a key under its id until it is saved with its key.
		const entries: unknown[] = Array.isArray(stored) ? stored : [];
		const stores = storedIds(entries);
		this.#endpoints = [];
		let unreadable = 0;
		const withheld = (entry: unknown, id?: string) => {
			this.#withheldEndpoints.push(entry);
			if (id !== undefined) this.#withheldEndpointIds.add(id);
		};
		for (const entry of entries) {
			const endpoint = storedEndpoint(entry);
			const id = typeof entry === "object" && entry !== null ? (entry as { id?: unknown }).id : undefined;
			if (endpoint === undefined) {
				unreadable++;
				withheld(entry, typeof id === "string" ? id : undefined);
				continue;
			}
			const why = endpoint.id === "local" ? "under the id local, which is kept for the models pi² ran on this Mac,"
				: !ENDPOINT_ID.test(endpoint.id) ? "under an id pi² does not give endpoints"
				: stores.get(endpoint.id)! > 1 ? "under an id stored for more than one endpoint"
				: this.models.getProvider(endpoint.id) !== undefined ? "under the id of a provider pi² has" : undefined;
			if (why !== undefined) {
				withheld(entry, endpoint.id);
				this.#log(`a saved endpoint ${why} was left out`);
				continue;
			}
			this.#endpoints.push(endpoint);
			if (endpoint.keyUnconfirmed === true) this.#unconfirmedEndpointKeys.add(endpoint.id);
			if (endpoint.keyRestored === true) this.#restoredEndpointKeys.add(endpoint.id);
			this.models.setProvider(endpointProvider(endpoint, this.#endpointAuth));
		}
		if (unreadable > 0) this.#log(`${unreadable} saved endpoint(s) could not be read and were left out`);
	}

	// ---- Models added by hand to built-in providers

	#builtModels(providerId: string): Model<Api>[] {
		const models = this.#catalogs.get(providerId)?.getModels() ?? [];
		const cached = this.#built.get(providerId);
		if (cached !== undefined && cached.from.length === models.length && cached.from.every((model, index) => model === models[index])) return cached.models;
		const built: Model<Api>[] = [];
		for (const entry of addedEntries(this.#added, providerId)) {
			// From the catalog's model as it is now, so a library update's fixes reach it. If it is gone, from the stored one,
			// on the address of a model of the catalog that speaks its API; with none, it is not offered, and stays stored.
			let template = models.find((model) => model.id === entry.basedOn);
			if (template === undefined) {
				const stored = entry.model as Partial<Model<Api>> | undefined;
				const api = typeof stored === "object" && stored !== null && typeof stored.api === "string" ? stored.api : undefined;
				const current = api === undefined ? undefined : nearestModel(String(entry.basedOn), models.filter((model) => model.api === api))?.model;
				if (current === undefined) continue;
				template = storedOnCurrent(stored as Model<Api>, current);
			}
			const choices = savedChoices(entry, template);
			if (choices !== undefined) built.push(buildAdded(template, choices, providerId));
		}
		this.#built.set(providerId, { from: models, models: built });
		return built;
	}

	#addedEntry(providerId: string, id: string): AddedModel | undefined {
		const entry = addedEntries(this.#added, providerId).find((model) => model.id === id);
		return entry !== undefined && this.#catalogs.get(providerId)?.getModels().some((model) => model.id === id) !== true ? entry : undefined;
	}

	/**
	 * Whether `id` is a model added to `providerId` that is still stored, that its catalog does not list, and that cannot be
	 * set up safely now (#1751): no model of the catalog speaks its API, or what is saved of it is not a model addModel would
	 * have saved, so `#builtModels` leaves it out. A choice of it is held, never passed by for another model (`heldChoice` in
	 * defaultmodel.ts). Not one removed (no longer stored), nor one the catalog lists or offers now. While pi² cannot read
	 * what it saved of a built-in provider's added models, any id its catalog does not list may be one of them, and is held.
	 */
	heldAdded(providerId: string, id: string): boolean {
		if (this.#catalogs.get(providerId)?.getModels().some((model) => model.id === id) === true) return false;
		if (this.#unreadable(providerId)) return true;
		return this.#addedEntry(providerId, id) !== undefined && !this.#builtModels(providerId).some((model) => model.id === id);
	}

	/**
	 * For an `id` held only because pi² cannot read what it saved of `providerId`'s added models (#1751), so that its catalog
	 * does not list it and nothing says whether it was ever added: what a conversation that stopped on it is told. Never
	 * that it was added by hand, which pi² cannot know, nor anything of the file. Undefined for any other model.
	 */
	addedUnchecked(providerId: string, id: string): string | undefined {
		const catalog = this.#catalogs.get(providerId);
		if (catalog === undefined || !this.#unreadable(providerId) || catalog.getModels().some((model) => model.id === id)) return undefined;
		return `pi² cannot read the list it saved of the models added to ${catalog.name}, so it cannot check ${id}, which ${catalog.name}'s own list does not have. pi² has not sent this to any other model.`;
	}

	/** Whether an added model is still in use as added, so its price is not known. */
	isAddedModel(providerId: string, id: string): boolean {
		return this.#addedEntry(providerId, id) !== undefined || this.#endpointModel(providerId, id)?.found === "refresh";
	}

	/** Whether `id` is a model added by hand to `providerId` that its catalog does not list, so is in use as added. */
	isAddedByHand(providerId: string, id: string): boolean {
		const entry = this.#addedEntry(providerId, id);
		return entry !== undefined && entry.found !== "refresh";
	}

	/**
	 * Forgets the models added by hand that their provider's catalog now lists, whose own entry has taken their place.
	 * At start (a library update) and after a provider's list is refreshed. Returns what it forgot.
	 */
	giveWay(): { provider: string; id: string }[] {
		return this.#giveWay();
	}

	#giveWay(only?: string): { provider: string; id: string }[] {
		this.#reloadAdded();
		const forgotten: { provider: string; id: string }[] = [];
		// Only lists pi² can read have entries to forget; one it cannot is left as it is.
		for (const providerId of Object.keys(this.#added)) {
			if (only !== undefined && providerId !== only) continue;
			const known = new Set(this.#catalogs.get(providerId)?.getModels().map((model) => model.id) ?? []);
			for (const entry of addedEntries(this.#added, providerId)) if (known.has(entry.id)) forgotten.push({ provider: providerId, id: entry.id });
		}
		if (forgotten.length > 0) {
			const before = this.#added;
			this.#added = addedRecord(before);
			for (const { provider, id } of forgotten) {
				// Every entry with that id goes, a later copy too; what pi² cannot tell by an id stays where it is.
				const kept = (this.#added[provider] as unknown[]).filter((entry) => !isAddedEntry(entry) || entry.id !== id);
				if (kept.length === 0) delete this.#added[provider];
				else this.#added[provider] = kept;
			}
			try {
				this.#persistAdded();
			} catch (error) {
				this.#added = before;
				throw error;
			}
			for (const { provider, id } of forgotten) {
				this.#built.delete(provider);
				const fromRefresh = addedEntries(before, provider).find((entry) => entry.id === id)?.found === "refresh";
				if (only === undefined) this.#log(`${provider}/${id} was ${fromRefresh ? "added by a refresh" : "added by hand"} and is now in the provider's own list, which takes its place`);
			}
		}
		return forgotten;
	}

	#catalog(providerId: string): Provider {
		const catalog = this.#catalogs.get(providerId);
		if (catalog === undefined) {
			const endpoint = this.#endpoints.some((e) => e.id === providerId);
			throw new Error(endpoint ? "Models are added to an endpoint of your own in its settings: Edit…" : `Unknown provider: ${providerId}`);
		}
		return catalog;
	}

	/**
	 * What pi² would add for `id` on a built-in provider: settings taken from a model of its catalog, the newest of the same
	 * family unless `basedOn` names another, or the newest that speaks `api`. For an id already added, what it has now.
	 */
	draftModel(providerId: string, rawId: string, choice: { basedOn?: string; api?: string } = {}): ModelDraft {
		const catalog = this.#catalog(providerId);
		const id = checkModelId(rawId);
		const models = catalog.getModels();
		const listed = models.find((model) => model.id === id);
		if (listed !== undefined) throw new Error(`${catalog.name} already has ${id} (${listed.name}). If it is not in the model menus, tick it in Models….`);
		if (models.length === 0) throw new Error(`pi² knows no models of ${catalog.name} to take this one's settings from`);
		// A model cannot be added or changed while its provider's list cannot be read: said before the form, not after it.
		this.#reloadAdded();
		if (this.#unreadable(providerId)) throw new AddedUnreadable(addedUnreadable(catalog.name));
		const apis = [...new Set(models.map((model) => model.api))];
		const templates = [...models].sort((a, b) => newestFirst(a.id, b.id)).map((model) => ({ id: model.id, name: model.name, api: model.api }));
		const existing = addedEntries(this.#added, providerId).find((entry) => entry.id === id);
		const built = existing === undefined ? undefined : this.#builtModels(providerId).find((model) => model.id === id);
		// What it has now, as its model was built from what is saved (#1751): not a saved value addModel would refuse.
		const saved = existing === undefined || built === undefined ? undefined : savedChoices(existing, built);
		let template: Model<Api> | undefined;
		let match: ModelDraft["match"] = "chosen";
		if (choice.basedOn !== undefined) {
			template = models.find((model) => model.id === choice.basedOn);
			if (template === undefined) throw new Error(`${catalog.name} has no model ${choice.basedOn} to take settings from`);
		} else if (existing !== undefined && built !== undefined && saved !== undefined && choice.api === undefined) {
			// One that cannot be offered now (no model of the catalog speaks its API) is drafted afresh below.
			const basedOn = String(existing.basedOn);
			const base = models.find((model) => model.id === basedOn);
			return {
				provider: providerId,
				providerName: catalog.name,
				id,
				name: saved.name,
				basedOn,
				basedOnName: base?.name ?? basedOn,
				match,
				api: built.api,
				apis,
				contextWindow: saved.contextWindow,
				maxTokens: saved.maxTokens,
				vision: saved.vision,
				thinkingLevels: saved.thinkingLevels,
				templates,
				editing: true,
			};
		} else {
			const speaking = choice.api === undefined ? models : models.filter((model) => model.api === choice.api);
			if (speaking.length === 0) throw new Error(`None of ${catalog.name}'s models speak ${choice.api}`);
			const nearest = nearestModel(id, speaking)!;
			template = nearest.model;
			match = nearest.sameFamily ? "family" : "nearest";
		}
		// What the provider said of the id when it was last asked comes before what is taken from the template.
		return {
			provider: providerId,
			providerName: catalog.name,
			id,
			...this.#modelSettings(id, template, this.#listed.get(providerId)?.get(id), typeof existing?.name === "string" && existing.name.trim() !== "" ? existing.name : undefined),
			basedOnName: template.name,
			match,
			apis,
			templates,
			editing: existing !== undefined,
		};
	}

	#modelSettings(id: string, template: Model<Api>, said?: ListedModel, existingName?: string) {
		const told: string[] = [];
		const take = <T>(what: string, value: T | undefined, otherwise: T): T => {
			if (value === undefined) return otherwise;
			told.push(what);
			return value;
		};
		const contextWindow = take("context size", said?.contextWindow, template.contextWindow);
		return {
			name: existingName ?? take("name", said?.name, nameLike(id, template)),
			basedOn: template.id,
			told,
			api: template.api,
			contextWindow,
			maxTokens: Math.min(contextWindow, take("longest answer", said?.maxTokens, template.maxTokens)),
			vision: take("pictures", said?.vision, template.input.includes("image")),
			thinkingLevels: take("thinking levels", said?.thinkingLevels, template.reasoning ? getSupportedThinkingLevels(template) : []),
		};
	}

	/** How `providerId` can be asked which models its present credential can use, for settings to say. */
	#askable(provider: Provider, credential: "oauth" | "api_key"): ProviderInfo["ask"] {
		const lister = listerFor(provider.id, provider.name, this.#catalogs.get(provider.id)?.getModels() ?? [], credential, undefined);
		if (!("cannot" in lister)) return { can: true, url: new URL(lister.url).origin };
		// One whose catalog the library refreshes itself is asked through it.
		if (provider.refreshModels !== undefined) return { can: true, url: null };
		return { can: false, why: lister.cannot };
	}

	/**
	 * Asks a built-in provider which models its key or sign-in can use, with that credential, and keeps what it says of
	 * each for adding one. `catalogPublished` is called when the library's refreshed catalog is in use, before listing.
	 */
	async askProvider(providerId: string, signal: AbortSignal = new AbortController().signal, catalogPublished?: () => void): Promise<Listing> {
		const catalog = this.#catalog(providerId);
		const check = await this.models.checkAuth(providerId).catch(() => undefined);
		if (check === undefined) throw new Error(`Sign in to ${catalog.name} or add its key first.`);
		const wrapped = this.models.getProvider(providerId)!;
		let refreshed = false;
		if (wrapped.refreshModels !== undefined) {
			const result = await this.models.refresh({ providers: [providerId], force: true, signal });
			const failed = result.errors.get(providerId);
			if (failed !== undefined) throw new Error(`${catalog.name} could not be asked for its list: ${failed.message}`);
			refreshed = true;
			try {
				this.giveWay();
			} finally {
				// The catalog is already in use, even if forgetting a model added by hand could not be saved.
				catalogPublished?.();
			}
		}
		const lister = listerFor(providerId, catalog.name, catalog.getModels(), check.type, undefined);
		let listed: ListedModel[] = [];
		let asked: string | null = null;
		if ("cannot" in lister) {
			if (!refreshed) throw new Error(lister.cannot);
		} else {
			const auth = await this.models.getAuth(providerId, { signal });
			if (auth === undefined) throw new Error(`Sign in to ${catalog.name} or add its key first.`);
			// A credential that names its own address (GitHub Copilot's does) is asked there; otherwise the models' own.
			const where = auth.auth.baseUrl === undefined ? lister : listerFor(providerId, catalog.name, catalog.getModels(), check.type, auth.auth.baseUrl);
			if ("cannot" in where) throw new Error(where.cannot);
			asked = where.url;
			const headers = Object.fromEntries(Object.entries(auth.auth.headers ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
			({ models: listed } = await where.list({ apiKey: auth.auth.apiKey, headers }, signal));
			this.#listed.set(providerId, new Map(listed.map((model) => [model.id, model])));
			this.#log(`asked ${catalog.name} for its models at ${new URL(where.url).origin}: ${listed.length} listed`);
		}
		const known = new Set(catalog.getModels().map((model) => model.id));
		return {
			provider: providerId,
			providerName: catalog.name,
			asked: asked === null ? null : new URL(asked).origin,
			refreshed,
			catalogCount: known.size,
			models: listed
				.map((model) => ({ id: model.id, name: model.name ?? model.id, known: known.has(model.id), addedByHand: this.isAddedByHand(providerId, model.id) }))
				.sort((a, b) => Number(a.known) - Number(b.known) || newestFirst(a.id, b.id)),
		};
	}

	/**
	 * Refreshes the catalogs of providers whose list the library refreshes itself (pi-ai's `models.refresh()`), at start
	 * for those with a credential stored in pi²: one whose key is only in the environment is left until it is asked for.
	 * Returns why any could not be refreshed.
	 */
	async refreshCatalogs(): Promise<Map<string, Error>> {
		const ids: string[] = [];
		for (const provider of this.models.getProviders()) {
			if (provider.refreshModels === undefined || !this.#catalogs.has(provider.id)) continue;
			if ((await this.#credentials.read(provider.id).catch(() => undefined)) !== undefined) ids.push(provider.id);
		}
		// Even with no credential, a catalog fetched before is restored from the store without asking anyone.
		await this.models.refresh({ allowNetwork: false });
		const result = ids.length === 0 ? { errors: new Map<string, Error>() } : await this.models.refresh({ providers: ids });
		this.giveWay();
		return new Map(result.errors);
	}

	/** The same promise for everyone who asks during a round; the first caller chooses its scope and signal. */
	refresh({ id }: { id?: string } = {}, signal?: AbortSignal): Promise<RefreshResult> {
		return this.#joinRefresh(id, false, signal);
	}

	/** The daily round restores cached catalogs, but asks only providers with a credential stored in pi². */
	refreshStored(signal?: AbortSignal): Promise<RefreshResult> {
		return this.#joinRefresh(undefined, true, signal);
	}

	#joinRefresh(id: string | undefined, storedOnly: boolean, signal = new AbortController().signal): Promise<RefreshResult> {
		return this.#refreshing ??= this.#runRefresh(id, storedOnly, signal).finally(() => { this.#refreshing = undefined; });
	}

	async #runRefresh(id: string | undefined, storedOnly: boolean, signal: AbortSignal): Promise<RefreshResult> {
		const at = Date.now();
		if (signal.aborted) return { at, providers: [] };
		if (storedOnly) await this.models.refresh({ allowNetwork: false, signal });
		if (signal.aborted) return { at, providers: [] };
		const ids = new Set([...this.models.getProviders().map((provider) => provider.id), ...this.#savingEndpoints.keys()]);
		const selected = [...ids].filter((one) => one !== DEMO_PROVIDER && (id === undefined || one === id));
		const results = await Promise.all(selected.map(async (providerId) => {
			const result = await this.#refreshOne(providerId, storedOnly, signal);
			if (result !== undefined && !signal.aborted) {
				this.#refreshed.set(providerId, { refreshedAt: at, ...(result.outcome === "failed" ? { refreshFailed: result.why } : {}) });
			}
			return result;
		}));
		return { at, providers: results.filter((result) => result !== undefined) };
	}

	async #refreshOne(id: string, storedOnly: boolean, signal: AbortSignal): Promise<ProviderRefresh | undefined> {
		const endpointNow = () => this.#endpoints.find((e) => e.id === id);
		const endpointFailed = (why = ENDPOINT_CHANGED): ProviderRefresh => ({ id, name: endpointNow()?.name ?? id, asked: null, outcome: "failed", added: [], unplaced: [], why });
		// A key being written is a change under way, as a save is; one pi² could not vouch for says so.
		const keyRefused = (credential: Credential | undefined): ProviderRefresh | undefined => {
			const refusal = this.#endpointKeyRefusal(id, credential);
			return refusal === undefined ? undefined : endpointFailed(refusal === ENDPOINT_KEY_CHANGING ? ENDPOINT_CHANGED : refusal);
		};
		let deadline: number | undefined;
		let endpoint: EndpointConfig | undefined, stored: Credential | undefined;
		while (!signal.aborted) {
			const saving = this.#savingEndpoints.get(id);
			if (saving !== undefined) {
				deadline ??= performance.now() + this.#endpointSaveWaitMs;
				const remaining = deadline - performance.now();
				if (remaining <= 0) return endpointFailed();
				const cancelWait = new AbortController();
				try {
					const completed = await Promise.race([
						saving.then(() => true, () => true),
						pause(remaining, false, { signal: AbortSignal.any([signal, cancelWait.signal]), ref: false }).catch(() => false),
					]);
					if (!completed || signal.aborted || performance.now() >= deadline) return endpointFailed();
				} finally { cancelWait.abort(); }
				continue;
			}
			endpoint = endpointNow();
			const changes = this.#credentialChanges.get(id);
			try { stored = await this.#credentials.read(id, { signal }); } catch { return; }
			// A key read while it was being changed, or as the endpoint changed, is read again.
			if (this.#savingEndpoints.has(id) || endpointNow() !== endpoint || this.#credentialChanges.get(id) !== changes) continue;
			this.#noteHeldKey(id, stored, changes);
			const refused = keyRefused(stored);
			if (refused !== undefined) return refused;
			break;
		}
		const provider = this.models.getProvider(id);
		if (signal.aborted || provider === undefined || (storedOnly && stored === undefined)) return;
		const { name } = provider;
		const catalog = this.#catalogs.get(id);
		const scrub: ListingScrub = { secrets: [] };
		const { secrets } = scrub;
		const result: ProviderRefresh = { id, name, asked: null, outcome: "same", added: [], unplaced: [] };
		const credential: RefreshCredential = { accepted: [stored], changed: false };
		this.#refreshCredentials.set(id, credential);
		const stillConnected = async () => {
			const latest = await this.#credentials.read(id, { signal });
			return !signal.aborted && !credential.changed && credential.accepted.some((prior) => sameCredential(prior, latest));
		};
		try {
			if (stored?.type === "api_key" && stored.key !== undefined) secrets.push(stored.key);
			if (stored?.type === "oauth") secrets.push(stored.access);
			const check = endpoint === undefined ? await this.models.checkAuth(id, { signal }) : { type: "api_key" as const };
			if (signal.aborted || check === undefined) return;
			// A built-in provider whose saved added models pi² cannot read says so before anything else (#1751): before it is
			// asked or the library refreshes its catalog, so that neither "cannot be asked" (GitHub Copilot) nor "up to date"
			// (a catalog the library refreshes itself, as Radius's) stands in for it, and nothing is changed for it. The file is
			// read again first, so a list damaged since is caught and one put right since is refreshed as usual.
			if (endpoint === undefined && catalog !== undefined) {
				this.#reloadAdded();
				if (this.#unreadable(id)) throw new AddedUnreadable(addedUnreadable(catalog.name));
			}
			const catalogModels = catalog?.getModels() ?? provider.getModels();
			const lister = endpoint === undefined ? listerFor(id, name, catalogModels, check.type, undefined) : endpointLister(endpoint.baseUrl, name);
			if ("cannot" in lister && provider.refreshModels === undefined) return { ...result, outcome: "cannot", why: lister.cannot };
			const direct = !("cannot" in lister);
			const resolved = direct && endpoint === undefined ? await this.models.getAuth(id, { signal }) : undefined;
			if (signal.aborted) return;
			if (direct && endpoint === undefined && resolved === undefined) throw new Error(`Sign in to ${name} or add its key first.`);
			const auth = resolved?.auth;
			const apiKey = endpoint === undefined ? auth?.apiKey : stored?.type === "api_key" ? stored.key : undefined;
			// A stored but unusable credential must not let a daily round fall back to a key in the environment.
			if (direct && storedOnly && stored?.type === "api_key" && apiKey !== stored.key) return;
			const headers = Object.fromEntries(Object.entries(auth?.headers ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
			if (apiKey !== undefined) secrets.push(apiKey);
			for (const [header, value] of Object.entries(headers)) secrets.push(header, value, value.replace(/^Bearer /i, ""));
			const where = endpoint === undefined && auth?.baseUrl !== undefined && !("cannot" in lister) ? listerFor(id, name, catalogModels, check.type, auth.baseUrl) : lister;
			let listed: ListedModels | undefined;
			if (!("cannot" in where)) {
				if ((endpoint === undefined && !(await stillConnected())) || signal.aborted) return;
				const refused = endpoint === undefined ? undefined : keyRefused(stored);
				if (refused !== undefined) return refused;
				result.asked = new URL(where.url).origin;
				listed = await where.list({ apiKey, headers, forRefresh: true, scrub }, signal);
			}
			if (!(await stillConnected()) || signal.aborted) return;
			// If a provider has both ways to list, don't publish a changed catalog when the direct request failed.
			if (provider.refreshModels !== undefined) {
				const refreshed = await this.models.refresh({ providers: [id], force: !storedOnly, signal }).catch(() => undefined);
				// pi-ai may already have shortened or copied an opaque secret into its error.
				if (refreshed === undefined || refreshed.errors.has(id)) throw new Error(REFRESH_FAILED);
				if (!(await stillConnected()) || signal.aborted) return;
			}
			if (endpoint !== undefined && (this.#savingEndpoints.has(id) || !this.#endpoints.includes(endpoint))) throw new Error(ENDPOINT_CHANGED);
			if (provider.refreshModels !== undefined) this.#giveWay(id);
			if (listed !== undefined) {
				const byId = new Map(listed.models.map((model) => [model.id, model]));
				if (endpoint !== undefined) this.#refreshEndpoint(endpoint, byId, result, listed.complete, signal);
				else if (catalog !== undefined) this.#refreshAdded(catalog, byId, result, listed.complete, provider.auth.oauth?.isSubscription === true && check.type === "oauth", signal, scrub);
				else for (const model of byId.values()) if (!catalogModels.some((known) => known.id === model.id)) result.unplaced.push({ id: model.id, name: model.name ?? model.id });
			}
			if (result.added.length > 0 || result.unplaced.length > 0) result.outcome = "new";
			return result;
		} catch (error) {
			if (signal.aborted) return;
			if (!(await stillConnected().catch(() => false)) || signal.aborted) return;
			const why = error instanceof AddedUnreadable ? error.message : listingFailure(error instanceof Error ? error.message : "", scrub);
			return { id, name, asked: result.asked, outcome: "failed", added: [], unplaced: [], why };
		} finally {
			this.#refreshCredentials.delete(id);
		}
	}

	#refreshAdded(catalog: Provider, listed: Map<string, ListedModel>, result: ProviderRefresh, complete: boolean, subscription: boolean, signal: AbortSignal, scrub: ListingScrub): void {
		const { id } = catalog;
		const models = catalog.getModels();
		// What the file holds for the provider, null and later copies of an id among it, is written back as it was (#1751).
		// If pi² cannot read it, the refresh fails saying so, and nothing is hidden, added or marked.
		this.#reloadAdded();
		const before = this.#savedList(id);
		if (before === undefined) throw new AddedUnreadable(addedUnreadable(catalog.name));
		const read = new Set<unknown>(addedEntries(this.#added, id));
		const known = new Set([...models, ...addedEntries(this.#added, id)].map((model) => model.id));
		const entries: AddedModel[] = [];
		for (const said of listed.values()) {
			if (known.has(said.id)) continue;
			let valid = false;
			try { valid = checkModelId(said.id) === said.id; } catch {}
			const nearest = valid ? nearestModel(said.id, models) : undefined;
			if (nearest === undefined || (!subscription && !nearest.sameFamily)) {
				result.unplaced.push({ id: said.id, name: said.name ?? said.id });
				continue;
			}
			if (entries.length >= MAX_REFRESH_ADDITIONS) {
				result.leftOut = (result.leftOut ?? 0) + 1;
				continue;
			}
			const { told: _told, api: _api, ...settings } = this.#modelSettings(said.id, nearest.model, said);
			const choices = { id: said.id, ...settings, name: said.name ?? (listingLabel(settings.name, scrub) || said.id) };
			entries.push({ ...choices, addedAt: Date.now(), model: buildAdded(nearest.model, choices, id), found: "refresh", new: true });
		}
		const updated = complete
			? before.map((entry) => isAddedEntry(entry) && read.has(entry) ? this.#withListingMark(entry, listed.has(entry.id)) : entry)
			: before;
		if (signal.aborted) return;
		if (entries.length > 0 && !subscription) this.#hideRefreshAdditions(id, entries);
		if (signal.aborted) return;
		if (entries.length > 0 || updated.some((entry, index) => entry !== before[index])) this.#saveAdded(id, [...updated, ...entries], entries.length > 0);
		this.#listed.set(id, listed);
		result.added = entries.map(({ id, name }) => ({ id, name }));
	}

	#withListingMark<T extends RefreshMark>(model: T, listed: boolean): T {
		if (model.found !== "refresh" || (model.unlisted === true ? !listed : listed)) return model;
		const updated = { ...model };
		if (listed) delete updated.unlisted;
		else updated.unlisted = true;
		return updated;
	}

	#refreshEndpoint(endpoint: EndpointConfig, listed: Map<string, ListedModel>, result: ProviderRefresh, complete: boolean, signal: AbortSignal): void {
		const known = new Set(endpoint.models.map((model) => model.id));
		const models = endpoint.models.map((model) => complete ? this.#withListingMark(model, listed.has(model.id)) : model);
		// A model already there keeps every setting it has, the person's Off for pictures or thinking among them: what the
		// server says of it now is only whether it is still listed.
		for (const model of listed.values()) {
			// An id that saving would change (by trimming it) could never be edited as listed.
			if (known.has(model.id) || model.id.trim() !== model.id || model.id === "") continue;
			if (result.added.length >= MAX_REFRESH_ADDITIONS) {
				result.leftOut = (result.leftOut ?? 0) + 1;
				continue;
			}
			const { id, name } = model;
			// Only the hints a model can use are kept; the rest take the defaults, as when the server says nothing.
			const contextWindow = endpointTokens(model.contextWindow);
			const maxTokens = endpointTokens(model.maxTokens);
			const vision = typeof model.vision === "boolean" ? model.vision : undefined;
			const thinkingLevels = Array.isArray(model.thinkingLevels) ? model.thinkingLevels.filter((level) => (THINKING_LEVELS as readonly string[]).includes(level)) : undefined;
			models.push({ id, name, contextWindow, maxTokens, vision, thinkingLevels, reasoning: thinkingLevels?.some((level) => level !== "off"), found: "refresh", new: true });
			result.added.push({ id, name: name ?? id });
		}
		if (signal.aborted) return;
		if (result.added.length > 0) this.#hideRefreshAdditions(endpoint.id, result.added);
		if (signal.aborted) return;
		if (models.some((model, index) => model !== endpoint.models[index])) this.#updateEndpointModels(endpoint, models);
	}

	#hideRefreshAdditions(id: string, models: readonly { id: string }[]): void {
		// Hide first, so new models are never offered before the preference is saved. If the model write fails,
		// the unused ids stay hidden; the next successful refresh adds them with that same default.
		this.#hideNewModels(id, models.map((model) => model.id));
	}

	/** Clear this provider's New badges, keeping the model and its menu setting. */
	seen(providerId: string): void {
		const clear = <T extends RefreshMark>(entry: T): T => {
			if (entry.new !== true) return entry;
			const seen = { ...entry };
			delete seen.new;
			return seen;
		};
		// Only the entries read are changed; anything else the file holds for the provider is written back as it was, and a
		// list pi² cannot read is left alone (#1751).
		this.#reloadAdded();
		const entries = this.#savedList(providerId);
		const read = new Set<unknown>(addedEntries(this.#added, providerId));
		const marked = (entry: unknown): entry is AddedModel => isAddedEntry(entry) && read.has(entry);
		if (entries?.some((entry) => marked(entry) && entry.new === true)) this.#saveAdded(providerId, entries.map((entry) => marked(entry) ? clear(entry) : entry), false);
		const endpoint = this.#endpoints.find((e) => e.id === providerId);
		if (endpoint?.models.some((model) => model.new === true)) this.#updateEndpointModels(endpoint, endpoint.models.map(clear));
	}

	/**
	 * Adds a model by its id to a built-in provider that is signed in or has a key, or changes one added before. It is
	 * then offered wherever the provider's models are, on the same sign-in.
	 */
	async addModel(input: {
		provider: string;
		id: string;
		name?: string;
		basedOn: string;
		contextWindow: number;
		maxTokens: number;
		vision: boolean;
		thinkingLevels: string[];
	}): Promise<ModelInfo> {
		const catalog = this.#catalog(input.provider);
		const id = checkModelId(input.id);
		if (catalog.getModels().some((model) => model.id === id)) throw new Error(`${catalog.name} already has ${id}`);
		if ((await this.models.checkAuth(input.provider).catch(() => undefined)) === undefined) {
			throw new Error(`Sign in to ${catalog.name} or add its key first: the model is used with that sign-in or key.`);
		}
		const template = catalog.getModels().find((model) => model.id === input.basedOn);
		if (template === undefined) throw new Error(`${catalog.name} has no model ${String(input.basedOn)} to take settings from`);
		const whole = (value: unknown, what: string) => {
			if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new Error(`${what} must be a whole number of tokens`);
			return value;
		};
		const contextWindow = whole(input.contextWindow, "The context size");
		const maxTokens = whole(input.maxTokens, "The longest answer");
		if (maxTokens > contextWindow) throw new Error("The longest answer cannot be more than the context size");
		if (!Array.isArray(input.thinkingLevels) || input.thinkingLevels.some((level) => !(THINKING_LEVELS as readonly string[]).includes(level))) {
			throw new Error(`Thinking levels are some of: ${THINKING_LEVELS.join(", ")}`);
		}
		const thinks = input.thinkingLevels.some((level) => level !== "off");
		const choices = {
			id,
			name: input.name?.trim() || id,
			contextWindow,
			maxTokens,
			vision: input.vision === true,
			// In pi-ai's order, and "off" alone is no thinking at all.
			thinkingLevels: thinks ? THINKING_LEVELS.filter((level) => input.thinkingLevels.includes(level)) : [],
		};
		// What the file holds for the provider is written back with this model in it; what pi² cannot read is not written
		// over (#1751).
		this.#reloadAdded();
		const saved = this.#savedList(input.provider);
		if (saved === undefined) throw new AddedUnreadable(addedUnreadable(catalog.name));
		const model = buildAdded(template, choices, input.provider);
		const earlier = addedEntries(this.#added, input.provider).find((entry) => entry.id === id);
		const entry: AddedModel = { ...choices, basedOn: template.id, addedAt: typeof earlier?.addedAt === "number" ? earlier.addedAt : Date.now(), model };
		// Every earlier entry with its id gives way to this one, a later copy too.
		this.#saveAdded(input.provider, [...saved.filter((e) => !isAddedEntry(e) || e.id !== id), entry], true);
		this.#log(`${earlier === undefined ? "added" : "changed"} ${input.provider}/${id} by hand, based on ${template.id}`);
		return this.#info(this.#builtModels(input.provider).find((m) => m.id === id)!);
	}

	learnThinking(model: Model<Api>, levels: string[], map: ThinkingLevelMap): boolean {
		if (this.models.getModel(model.provider, model.id) !== model) return false;
		this.#reloadAdded();
		const found = this.#addedEntry(model.provider, model.id);
		if (found === undefined) {
			this.#learned.set(model, map);
			return true;
		}
		// The entry read for it, and nothing else the file holds, takes what the provider reported.
		const saved = this.#savedList(model.provider);
		try {
			if (saved === undefined) throw new Error("not a list");
			this.#saveAdded(model.provider, saved.map((entry) => entry !== found ? entry : {
				...found, thinkingLevels: levels, reportedThinking: map, model: { ...model, thinkingLevelMap: map },
			}), true);
		} catch {
			this.#learned.set(model, map);
			this.#log(`could not save reported thinking levels for ${model.provider}/${model.id}; using them until the engine restarts`);
		}
		return true;
	}

	reportedThinking(model: Model<Api>): ThinkingLevelMap | undefined {
		const saved = this.#addedEntry(model.provider, model.id)?.reportedThinking;
		return this.#learned.get(model) ?? (saved === undefined ? undefined : savedThinkingMap(saved));
	}

	removeModel(providerId: string, id: string): void {
		const endpoint = this.#endpoints.find((e) => e.id === providerId);
		if (endpoint?.models.some((model) => model.id === id && model.found === "refresh")) {
			this.#updateEndpointModels(endpoint, endpoint.models.filter((model) => model.id !== id));
			return;
		}
		this.#reloadAdded();
		const name = this.models.getProvider(providerId)?.name ?? providerId;
		const saved = this.#savedList(providerId);
		if (saved === undefined) throw new AddedUnreadable(addedUnreadable(name));
		const entry = addedEntries(this.#added, providerId).find((model) => model.id === id);
		if (entry === undefined) throw new Error(`${id} was not added by hand to ${name}`);
		// A later copy of its id goes too, so that it never stands in for the one removed (#1751); nothing else does.
		this.#saveAdded(providerId, saved.filter((model) => !isAddedEntry(model) || model.id !== id), true);
		if (entry.found !== "refresh") this.#log(`removed ${providerId}/${id}, which was added by hand`);
	}

	/**
	 * What the file holds for a provider, to write a change into: none while it holds nothing for it, and undefined when
	 * what it holds is not a list (null among them), or the file could not be read as a whole, so that a change would
	 * write over what pi² cannot read (#1751).
	 */
	#savedList(providerId: string): unknown[] | undefined {
		if (!this.#addedWhole) return undefined;
		const saved = savedUnder(this.#added, providerId);
		if (saved === undefined) return [];
		return Array.isArray(saved) ? saved : undefined;
	}

	/** Whether pi² cannot read what it saved of a built-in provider's added models, so cannot tell which they are (#1751). */
	#unreadable(providerId: string): boolean {
		return this.#catalogs.has(providerId) && this.#savedList(providerId) === undefined;
	}

	/** The file's text: null when there is none, undefined when it is there but cannot be read. */
	#readAdded(): string | null | undefined {
		try {
			return readFileSync(this.#addedPath, "utf8");
		} catch (error) {
			return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
		}
	}

	/**
	 * Reads the file's text into the added models. A file that is not there is none. One that cannot be read, is not JSON
	 * (an empty file among them), or whose top level is not an object, is read as none and kept as it is: nothing is
	 * written over it (#1751).
	 */
	#takeAdded(text: string | null | undefined): void {
		let saved: unknown = text === null ? {} : undefined;
		if (typeof text === "string") {
			try {
				saved = JSON.parse(text);
			} catch {}
		}
		this.#addedSeen = text;
		this.#addedWhole = typeof saved === "object" && saved !== null && !Array.isArray(saved);
		this.#added = addedRecord(this.#addedWhole ? saved as object : {});
		this.#built.clear();
		if (!this.#addedWhole) this.#log("the saved list of models added by hand could not be read; it is kept as it is, and nothing is written over it");
	}

	/**
	 * Before a change is written, the file as it is now: if it changed since pi² read or wrote it (put back from a backup,
	 * repaired or damaged by hand), it is read again, so that the change is made to what it holds now, or refused.
	 */
	#reloadAdded(): void {
		const text = this.#readAdded();
		if (text !== this.#addedSeen) this.#takeAdded(text);
	}

	#saveAdded(providerId: string, entries: unknown[], rebuild: boolean): void {
		// Every caller has checked; this is the last guard against writing over what pi² cannot read (#1751).
		if (this.#savedList(providerId) === undefined) throw new AddedUnreadable(addedUnreadable(this.models.getProvider(providerId)?.name ?? providerId));
		const before = this.#added;
		this.#added = addedRecord(before);
		if (entries.length === 0) delete this.#added[providerId];
		else this.#added[providerId] = entries;
		try {
			this.#persistAdded();
		} catch (error) {
			this.#added = before;
			throw error;
		}
		if (rebuild) this.#built.delete(providerId);
	}

	#persistAdded(): void {
		if (!this.#addedWhole) throw new Error("pi² does not write over a list of added models it cannot read");
		saveModelsFile(this.#addedPath, this.#added);
		this.#addedSeen = JSON.stringify(this.#added, null, "\t");
	}

	/** Whether absence from the provider's list keeps this model out of new picks, regardless of the person's setting. */
	isUnlisted(providerId: string, id: string): boolean {
		return this.#refreshMark(providerId, id)?.unlisted === true;
	}

	#endpointModel(providerId: string, id: string): EndpointModel | undefined {
		return this.#endpoints.find((endpoint) => endpoint.id === providerId)?.models.find((model) => model.id === id);
	}

	#refreshMark(providerId: string, id: string): RefreshMark | undefined {
		return this.#addedEntry(providerId, id) ?? this.#endpointModel(providerId, id);
	}

	#info(model: Model<Api>, names?: Map<string, string>): ModelInfo {
		const mark = this.#refreshMark(model.provider, model.id);
		return {
			provider: model.provider,
			providerName: names?.get(model.provider) ?? this.models.getProvider(model.provider)?.name ?? model.provider,
			id: model.id,
			name: model.name,
			thinkingLevels: model.reasoning ? getSupportedThinkingLevels({ ...model, thinkingLevelMap: this.reportedThinking(model) ?? model.thinkingLevelMap }) : [],
			contextWindow: model.contextWindow,
			vision: model.input.includes("image"),
			...(mark?.found === "refresh" ? { found: "refresh", ...(mark.new === true ? { new: true } : {}), ...(mark.unlisted === true ? { unlisted: true, hidden: true } : {}) }
				: this.isAddedByHand(model.provider, model.id) ? { addedByHand: true } : {}),
		};
	}

	async listProviders(): Promise<ProviderInfo[]> {
		const providers = this.models.getProviders();
		return Promise.all(
			providers.map(async (provider): Promise<ProviderInfo> => {
				const endpoint = this.#endpoints.find((e) => e.id === provider.id) ?? null;
				const kind = provider.id === DEMO_PROVIDER ? "demo" : endpoint ? "custom" : "builtin";
				// A broken credential (say, a refresh that failed) reads as not configured; signing in again fixes it.
				const check = await this.models.checkAuth(provider.id).catch(() => undefined);
				return {
					id: provider.id,
					name: provider.name,
					kind,
					keyAuth: kind === "builtin" && provider.auth.apiKey !== undefined,
					oauth: provider.auth.oauth ? { name: provider.auth.oauth.name, subscription: provider.auth.oauth.isSubscription === true } : null,
					status: check ? { type: check.type, source: check.source ?? null } : null,
					modelCount: provider.getModels().length,
					endpoint: endpoint === null ? null : this.#endpointShown(endpoint),
					ask: kind === "builtin" && check !== undefined ? this.#askable(provider, check.type) : null,
					...this.#refreshed.get(provider.id),
					// Said in its Models… as a refresh's failure is, from the start, not only after a refresh (#1751).
					...(this.#unreadable(provider.id) ? { refreshFailed: addedUnreadable(provider.name) } : {}),
				};
			}),
		);
	}

	/** Providers whose work is currently paid for by a subscription sign-in, so their tokens have no per-use price. */
	async subscriptionProviders(): Promise<Set<string>> {
		const ids = new Set<string>();
		for (const provider of this.models.getProviders()) {
			if (provider.auth.oauth?.isSubscription !== true) continue;
			const check = await this.models.checkAuth(provider.id).catch(() => undefined);
			if (check?.type === "oauth") ids.add(provider.id);
		}
		return ids;
	}

	/** Chat models of every provider that is configured. */
	async listModels(): Promise<ModelInfo[]> {
		const names = new Map(this.models.getProviders().map((p) => [p.id, p.name]));
		const available = await this.models.getAvailable();
		return available.map((model) => this.#info(model, names));
	}

	/**
	 * Keeps a built-in provider's key. An endpoint's is refused: written by itself, it could land after the endpoint moved
	 * or its id was given to another, so only `saveEndpoint` writes one, with the address and API style it is for (#1747).
	 */
	async setKey(providerId: string, key: string): Promise<void> {
		if (this.models.getProvider(providerId) === undefined) throw new Error(`Unknown provider: ${providerId}`);
		if (this.#endpoints.some((e) => e.id === providerId)) throw new Error(ENDPOINT_KEY_ALONE);
		if (key.trim() === "") throw new Error("The key is empty");
		await this.#writeKey(providerId, { type: "api_key", key: key.trim() });
	}

	async #writeKey(providerId: string, credential: Credential): Promise<void> {
		await this.#changingKey(providerId, () => this.#credentials.modify(providerId, async () => credential));
	}

	/**
	 * Removes a provider's key or sign-in. An endpoint whose key is removed has none left to hold back, so its marks go too
	 * and it works without a key wherever it is (#1747), unless another change of its key passed the removal. It takes a new
	 * `keyBinding` in the same write, so the removed key, written late, is not used again.
	 */
	async logout(providerId: string): Promise<void> {
		const changes = this.#credentialChanges.get(providerId) ?? 0;
		await this.#changingKey(providerId, () => this.models.logout(providerId));
		// This removal's own start and end are the only changes since, and no write from before it is still under way.
		if (this.#credentialChanges.get(providerId) !== changes + 2 || this.#endpointKeyWrites.has(providerId)) return;
		const endpoint = this.#endpoints.find((e) => e.id === providerId);
		if (endpoint === undefined) return;
		try {
			this.#saveEndpoints(this.#endpoints.map((e) => e === endpoint ? { ...endpointKeyConfirmed(e), keyBinding: randomUUID() } : e));
		} catch {
			// Any marks stay, on disk and here, and the row keeps its `keyBinding`: no key is used that was not before.
			try { this.#log("pi² removed an endpoint's key but could not clear its marks on disk."); } catch {}
			return;
		}
		this.#unconfirmedEndpointKeys.delete(providerId);
		this.#restoredEndpointKeys.delete(providerId);
		this.#heldKeyKept.delete(providerId);
	}

	#credentialChanged(providerId: string): void {
		const check = this.#refreshCredentials.get(providerId);
		if (check !== undefined) check.changed = true;
		this.#credentialChanges.set(providerId, (this.#credentialChanges.get(providerId) ?? 0) + 1);
	}

	/**
	 * Writes or clears a provider's key. An endpoint's key is used by no request while it is written; one whose write
	 * failed may be the old key, the new one or none, so it is used for nothing until the endpoint is saved with its key
	 * again, after a restart too (#1745). A write that succeeds leaves a mark from before as it was: only saving the
	 * endpoint with its key, the address and the key together, or removing the key (`logout`, `#clearKey`), clears it.
	 */
	async #changingKey<T>(providerId: string, write: () => Promise<T>, endpoint = this.#endpoints.some((e) => e.id === providerId) || this.#savingEndpoints.has(providerId)): Promise<T> {
		this.#credentialChanged(providerId);
		if (endpoint) this.#endpointKeyWrites.set(providerId, (this.#endpointKeyWrites.get(providerId) ?? 0) + 1);
		try {
			return await write();
		} catch (error) {
			if (endpoint) this.#keyNotConfirmed(providerId);
			throw error;
		} finally {
			if (endpoint) {
				const left = this.#endpointKeyWrites.get(providerId)! - 1;
				if (left > 0) this.#endpointKeyWrites.set(providerId, left);
				else this.#endpointKeyWrites.delete(providerId);
			}
			this.#credentialChanged(providerId);
		}
	}

	/**
	 * Removes the key under an endpoint's id, as the endpoint is removed or before a new one without a key is given the id,
	 * and then the id's marks, since no key is left to hold back. Where another change of the key overlapped the removal, a
	 * key may be left: the id is marked instead, and this answers false.
	 */
	#clearKey(id: string): Promise<boolean> {
		return this.#changingKey(id, async () => {
			const changes = this.#credentialChanges.get(id);
			await this.#credentials.delete(id);
			// Alone from start to end: none began or ended meanwhile, and none from before is still under way.
			if (this.#credentialChanges.get(id) !== changes || this.#endpointKeyWrites.get(id) !== 1) {
				this.#keyNotConfirmed(id);
				return false;
			}
			this.#unconfirmedEndpointKeys.delete(id);
			this.#restoredEndpointKeys.delete(id);
			this.#heldKeyKept.delete(id);
			return true;
		}, true);
	}

	#keyNotConfirmed(id: string): void {
		this.#unconfirmedEndpointKeys.add(id);
		const endpoint = this.#endpoints.find((e) => e.id === id);
		if (endpoint === undefined || endpoint.keyUnconfirmed === true) return;
		try {
			this.#saveEndpoints(this.#endpoints.map((e) => e === endpoint ? { ...e, keyUnconfirmed: true } : e));
		} catch {
			try { this.#log("pi² could not mark on disk an endpoint key it could not save; it is not used until pi² restarts."); } catch {}
		}
	}

	/**
	 * Why no request may go with an endpoint's key now, given what was read under its id (`stored`), or undefined when one
	 * may. A key whose save failed refuses every request (#1745). An endpoint restored to an address or API its key was not
	 * vouched for refuses only where a key is kept: with none, the request goes without one, as a keyless endpoint's does,
	 * and nothing secret can go anywhere (#1747). One not saved for the endpoint as it is (`keyIsFor`) refuses too, rather
	 * than going without a key: what the person saved for it, if anything, has been written over.
	 */
	#endpointKeyRefusal(id: string, stored: Credential | undefined): string | undefined {
		if (this.#unconfirmedEndpointKeys.has(id)) return ENDPOINT_KEY_UNCONFIRMED;
		if (this.#restoredEndpointKeys.has(id) && stored !== undefined) return ENDPOINT_KEY_RESTORED;
		if (this.#endpointKeyWrites.has(id)) return ENDPOINT_KEY_CHANGING;
		const endpoint = this.#endpoints.find((e) => e.id === id);
		return endpoint !== undefined && !keyIsFor(endpoint, stored) ? ENDPOINT_KEY_UNMATCHED : undefined;
	}

	/**
	 * The key a model request to an endpoint goes with, and the address: the endpoint's as it is now, read with no key
	 * write passing the read, so a key never goes to an address it was not given for. pi-ai's own read is not used, as
	 * one may have passed it. A key pi² cannot vouch for, or one being written, refuses the request, and so does an API
	 * style changed since the request was made: it would go to the paths, and with the headers, of the old one (#1747).
	 */
	readonly #endpointAuth: EndpointAuth = async (id, api, signal) => {
		const current = () => {
			const endpoint = this.#endpoints.find((e) => e.id === id);
			if (endpoint === undefined) throw new Error(ENDPOINT_GONE);
			return endpoint;
		};
		for (;;) {
			current();
			const changes = this.#credentialChanges.get(id);
			const credential = await this.#credentials.read(id, { signal });
			if (this.#credentialChanges.get(id) !== changes) continue;
			this.#noteHeldKey(id, credential, changes);
			const refusal = this.#endpointKeyRefusal(id, credential);
			if (refusal !== undefined) throw new Error(refusal);
			const endpoint = current();
			if (endpoint.api !== api) throw new Error(ENDPOINT_API_CHANGED);
			return { apiKey: credential?.type === "api_key" && credential.key ? credential.key : KEYLESS, baseUrl: endpoint.baseUrl };
		}
	};

	/** Keeps what a read that no key change passed found under an endpoint's id, for settings to show, if it is held back. */
	#noteHeldKey(id: string, stored: Credential | undefined, changes: number | undefined): void {
		const endpoint = this.#endpoints.find((e) => e.id === id);
		if (this.#restoredEndpointKeys.has(id) || (endpoint !== undefined && !keyIsFor(endpoint, stored))) this.#heldKeyKept.set(id, { kept: stored !== undefined, changes });
		else this.#heldKeyKept.delete(id);
	}

	/**
	 * The endpoint as settings show it (`EndpointShown`): whether its key must, or may need to, be entered again, from its
	 * marks and what requests last read. Reads no key: one not read since it last changed is not known.
	 */
	#endpointShown(endpoint: EndpointConfig): EndpointShown {
		const shown = endpointWithoutKeyMark(endpoint);
		const id = endpoint.id;
		// While its key is being saved, which key is kept is not known, and the save says how it ended.
		if (this.#savingEndpoints.has(id) || this.#endpointKeyWrites.has(id)) return shown;
		if (this.#unconfirmedEndpointKeys.has(id)) return { ...shown, keyNeedsEntry: true };
		const read = this.#heldKeyKept.get(id);
		if (read === undefined || read.changes !== this.#credentialChanges.get(id)) return this.#restoredEndpointKeys.has(id) ? { ...shown, keyMayNeedEntry: true } : shown;
		return read.kept ? { ...shown, keyNeedsEntry: true } : shown;
	}

	/** Subscription or OAuth sign-in. pi-ai drives the flow and stores the credential. */
	async login(providerId: string, interaction: AuthInteraction): Promise<void> {
		const provider = this.models.getProvider(providerId);
		if (provider?.auth.oauth === undefined) throw new Error(`${providerId} has no sign-in flow`);
		this.#credentialChanged(providerId);
		await this.models.login(providerId, "oauth", interaction, { getDeviceId: this.#deviceId, agentName: "pi2" });
		this.#credentialChanged(providerId);
	}

	// ---- The user's own endpoints

	/**
	 * Saves a new endpoint, or changes one. Everything given is checked before anything is written or any key touched, so
	 * a refused save leaves the endpoint, its models and its key as they were.
	 *
	 * With no key given (absent, null or blank), an endpoint keeps the key it has only at the same address and API style
	 * (#1747). Moved to another of either, it is saved only if no key is kept for it: a kept one, or one pi² could not save
	 * or cannot read, refuses the save rather than going to the new address or being removed. Moving back is a move too, so
	 * it brings no earlier key back into use.
	 */
	async saveEndpoint(input: { id?: string; name: string; baseUrl: string; api: string; models: EndpointModel[]; key?: string }): Promise<EndpointConfig> {
		if (typeof input !== "object" || input === null) throw new Error("Give the endpoint a name");
		if (typeof input.name !== "string" || input.name.trim() === "") throw new Error("Give the endpoint a name");
		const name = input.name.trim();
		if (typeof input.baseUrl !== "string") throw new Error("The base URL must start with http:// or https://");
		const baseUrl = savedAddress(input.baseUrl);
		if (!/^https?:\/\/\S+$/.test(baseUrl)) throw new Error("The base URL must start with http:// or https://");
		if (!ENDPOINT_APIS.includes(input.api as EndpointApi)) throw new Error(`Unknown API style: ${String(input.api)}`);
		if (input.id != null && typeof input.id !== "string") throw new Error(`Unknown endpoint: ${String(input.id)}`);
		if (input.key != null && typeof input.key !== "string") throw new Error("The endpoint's key must be text");
		const askedModels = endpointChoices(input.models);
		let id = input.id ?? undefined;
		if (id === undefined) {
			const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "endpoint";
			id = `custom-${slug}`;
			// Nor an id whose key is still being written or removed: what lands late is never the new endpoint's (#1747).
			const taken = (one: string) => this.models.getProvider(one) !== undefined || this.#savingEndpoints.has(one) || this.#withheldEndpointIds.has(one) || this.#endpointKeyWrites.has(one);
			for (let n = 2; taken(id); n++) id = `custom-${slug}-${n}`;
		} else if (!this.#endpoints.some((e) => e.id === id)) {
			throw new Error(`Unknown endpoint: ${id}`);
		}
		const endpointId = id;
		const prior = this.#savingEndpoints.get(endpointId);
		const saving = Promise.resolve().then(async () => {
			await prior?.catch(() => {});
			const key = typeof input.key === "string" && input.key.trim() !== "" ? input.key : undefined;
			// Against the endpoint as the save before this one left it, not as the editor that sent this one saw it.
			const from = this.#endpoints.find((e) => e.id === endpointId);
			const moves = from !== undefined && destination({ api: from.api, baseUrl: savedAddress(from.baseUrl) }) !== destination({ api: input.api as EndpointApi, baseUrl });
			while (moves && key === undefined) {
				if (this.#unconfirmedEndpointKeys.has(endpointId)) throw new Error(ENDPOINT_MOVE_NEEDS_KEY);
				if (this.#endpointKeyWrites.has(endpointId)) throw new Error(ENDPOINT_KEY_CHANGING);
				const changes = this.#credentialChanges.get(endpointId);
				let kept: Credential | undefined;
				try { kept = await this.#credentials.read(endpointId); } catch { throw new Error(ENDPOINT_MOVE_UNCHECKED); }
				// A key read as it was being changed is read again; from the read that holds to the row's save, nothing waits.
				if (this.#credentialChanges.get(endpointId) !== changes) continue;
				if (kept !== undefined) throw new Error(ENDPOINT_MOVE_NEEDS_KEY);
				break;
			}
			const previous = this.#endpoints.find((e) => e.id === endpointId);
			const models = askedModels.map((chosen) => {
				const known = previous?.models.find((m) => m.id === chosen.id);
				// What a refresh learnt of a model and the person cannot change here (its longest answer, its levels) stays.
				const kept = known?.found === "refresh"
					? { found: known.found, new: known.new, unlisted: known.unlisted, maxTokens: known.maxTokens, thinkingLevels: known.thinkingLevels }
					: {};
				return { ...chosen, ...kept };
			});
			let cleanupFailed = false;
			if (input.id == null && key === undefined) {
				// A removed endpoint may have left a credential under this id. Never use it to refresh or ask the new address.
				cleanupFailed = !(await this.#clearKey(endpointId).catch(() => false));
				if (cleanupFailed) {
					try { this.#log("pi² could not clear a previous key for the new endpoint; refresh will skip it."); } catch {}
				}
			}
			// Made, moved or given a key, it takes a new id for its key, in the file before the key is written, so that no key from
			// before, however late it lands, is taken for this one's. Any other edit keeps the id it has, or that it has none.
			const keyBinding = previous === undefined || moves || key !== undefined ? randomUUID() : previous.keyBinding;
			const config: EndpointConfig = {
				id: endpointId, name, baseUrl, api: input.api as EndpointApi, models, ...(keyBinding === undefined ? {} : { keyBinding }),
				...(key !== undefined || cleanupFailed || previous?.keyUnconfirmed === true || this.#unconfirmedEndpointKeys.has(endpointId) ? { keyUnconfirmed: true } : {}),
				// A restore's mark stays until a key is saved with the endpoint, as the failed save's does.
				...(previous?.keyRestored === true || this.#restoredEndpointKeys.has(endpointId) ? { keyRestored: true } : {}),
			};
			this.#saveEndpoints([...this.#endpoints.filter((e) => e.id !== endpointId), config]);
			if (key !== undefined || cleanupFailed) this.#unconfirmedEndpointKeys.add(endpointId);
			this.models.setProvider(endpointProvider(config, this.#endpointAuth));
			if (key === undefined) return endpointWithoutKeyMark(config);
			// A rejected key write leaves the saved row and its mark in place, and propagates main's error.
			await this.#writeKey(endpointId, endpointCredential(config, key.trim()));
			// While another write of its key is under way, which key will be stored is not known yet: the mark stays.
			if (this.#endpointKeyWrites.has(endpointId)) return endpointWithoutKeyMark(config);
			this.#unconfirmedEndpointKeys.delete(endpointId);
			this.#restoredEndpointKeys.delete(endpointId);
			try {
				this.#saveEndpoints(this.#endpoints.map((e) => e.id === endpointId ? endpointKeyConfirmed(e) : e));
			} catch {
				// Keep the marked row in the store's in-memory copy as well, so later writes don't clear it on disk.
				try { this.#log("pi² saved the endpoint's key but could not clear its refresh mark on disk."); } catch {}
			}
			return endpointWithoutKeyMark(config);
		}).finally(() => {
			if (this.#savingEndpoints.get(endpointId) === saving) this.#savingEndpoints.delete(endpointId);
		});
		this.#savingEndpoints.set(endpointId, saving);
		return saving;
	}

	/**
	 * Removes an endpoint, then the key under its id. A save under way ends first, its key's write too, and the id is given
	 * to no new endpoint until the key's removal has ended. A key that could not be removed stays under the id, used for
	 * nothing: a new endpoint given the id clears it, or replaces it with its own, before any request.
	 */
	async removeEndpoint(id: string): Promise<void> {
		while (this.#savingEndpoints.has(id)) await this.#savingEndpoints.get(id)?.catch(() => {});
		if (!this.#endpoints.some((e) => e.id === id)) throw new Error(`Unknown endpoint: ${id}`);
		this.#saveEndpoints(this.#endpoints.filter((e) => e.id !== id));
		this.models.deleteProvider(id);
		this.#refreshed.delete(id);
		await this.#clearKey(id);
	}

	/**
	 * Ask a server which models it serves, the way OpenAI-compatible servers answer `GET /models`. As a refresh does, it
	 * follows no redirect, since fetch would send the typed key on in `x-api-key`. Its errors are pi²'s own words and the
	 * status alone: fetch's can quote the address or the key, and the server's can hold anything.
	 */
	async probeEndpoint(baseUrl: string, key?: string): Promise<string[]> {
		const url = `${baseUrl.trim().replace(/\/+$/, "")}/models`;
		const headers: Record<string, string> = {};
		if (key !== undefined && key.trim() !== "") {
			headers.authorization = `Bearer ${key.trim()}`;
			headers["x-api-key"] = key.trim();
		}
		let response: Response;
		try {
			response = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(6_000) });
		} catch {
			throw new Error("Could not reach the server at this base URL. Check the address and the key, and that the server is running.");
		}
		if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
			throw new Error("The server sent pi² to another address, which pi² does not follow. Enter the address the server itself answers at.");
		}
		if (!response.ok) throw new Error(`The server answered ${response.status} when asked for its models.`);
		const body = (await response.json().catch(() => undefined)) as { data?: { id?: unknown }[]; models?: { id?: unknown; name?: unknown }[] } | undefined;
		const list = body?.data ?? body?.models ?? [];
		const ids = list.map((m) => (m as { id?: unknown; name?: unknown }).id ?? (m as { name?: unknown }).name).filter((id): id is string => typeof id === "string");
		if (ids.length === 0) throw new Error("The server listed no models.");
		return ids;
	}

	#updateEndpointModels(endpoint: EndpointConfig, models: EndpointModel[]): void {
		const updated = { ...endpoint, models };
		const provider = endpointProvider(updated, this.#endpointAuth);
		this.#saveEndpoints(this.#endpoints.map((entry) => entry === endpoint ? updated : entry));
		this.models.setProvider(provider);
	}

	#saveEndpoints(endpoints: EndpointConfig[]): void {
		saveModelsFile(this.#endpointsPath, [...endpoints, ...this.#withheldEndpoints]);
		this.#endpoints = endpoints;
	}
}
