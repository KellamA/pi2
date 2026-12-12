// Asking a built-in provider which models a key or sign-in can use (#259), and keeping the lists of providers whose
// catalog the library refreshes itself (pi-ai's `models.refresh()`). Requests go only to the provider's own address,
// the one its models are sent to, with the person's own credential, and never follow a redirect elsewhere.

import { readFileSync, writeFileSync } from "node:fs";
import type { Api, Model, ModelsStore, ModelsStoreEntry } from "@earendil-works/pi-ai";
import { clipProviderText, normalizeProviderText, plainProviderError, redactProviderError } from "./providererror.ts";

/** A model as a provider lists it: its id, and what the provider says about it, when it does. */
export type ListedModel = { id: string; name?: string; contextWindow?: number; maxTokens?: number; vision?: boolean; thinkingLevels?: string[] };

/** The credential a listing is asked with, as pi-ai resolves it for the provider's own requests. */
export type ListingAuth = { apiKey?: string; headers?: Record<string, string>; baseUrl?: string; forRefresh?: true; scrub?: ListingScrub };
export type ListedModels = { models: ListedModel[]; complete: boolean };

/** How a provider can be asked: where, and how its answer is read. */
export type Lister = {
	/** The address asked, for the person to see. */
	url: string;
	list: (auth: ListingAuth, signal: AbortSignal) => Promise<ListedModels>;
};

/** The newest real Codex release pi² knows, used if the service will not list models for the ceiling. */
export const CODEX_CLIENT_VERSION = "0.177.3";

// Ask past any Codex release gate: pi² does not use the CLI tools or modes the gate protects.
const CODEX_CLIENT_VERSION_CEILING = "999.0.0";

const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const ASK_TIMEOUT_MS = 20_000;
const askSignal = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(ASK_TIMEOUT_MS)]);

/** The provider answered, but did not give a model list. */
class ModelListAnswerError extends Error {}

export const REFRESH_FAILED = "pi² could not refresh its list of models.";
export type ListingScrub = { secrets: string[] };
const fold = (text: string) => text.replace(/\s+/gu, " ").trim();

/** Mask known spellings before and after other substitutions. */
function maskKnown(value: string, secrets: readonly string[]): string {
	const variants = new Set(secrets.flatMap((secret) => {
		if (secret === "") return [];
		let encoded = secret;
		try { encoded = encodeURIComponent(secret); } catch {}
		const forms = [secret, normalizeProviderText(secret), fold(normalizeProviderText(secret)), encoded, JSON.stringify(secret).slice(1, -1)];
		return forms.filter(Boolean);
	}));
	let masked = value;
	// A header name can be part of its value. Always mask the longest spelling first, even in text with Unicode escapes.
	for (const spelling of [...variants].sort((a, b) => b.length - a.length)) {
		const unicode = masked.includes("\\u");
		if (!unicode && !/%[0-9a-f]{2}/i.test(spelling)) {
			masked = masked.replaceAll(spelling, "[hidden]");
			continue;
		}
		const escaped = (part: string) => part.split("").map((char) => {
			const literal = char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			if (!unicode) return literal;
			const hex = char.charCodeAt(0).toString(16).padStart(4, "0").replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`);
			return `(?:${literal}|\\\\u${hex})`;
		}).join("");
		const pattern = spelling.split(/(%[0-9a-f]{2})/i).map((part, i) => i % 2 === 0 ? escaped(part) :
			escaped(part[0]!) + [...part.slice(1)].map((digit) => `(?:${escaped(digit.toLowerCase())}|${escaped(digit.toUpperCase())})`).join("")).join("");
		try {
			masked = masked.replace(new RegExp(pattern, "g"), "[hidden]");
		} catch {
			// An unusually large escaped value must not escape in the regex engine's own error.
			return "[hidden]";
		}
	}
	return masked;
}

function scrubListingText(value: string, scrub: ListingScrub, error = false): string {
	const masked = maskKnown(normalizeProviderText(value), scrub.secrets);
	const general = masked.replace(/https?:\/\/[^\s"'<>`\\]+/gi, "[address]").replace(/\?[^\s"'<>`\\]+|\b\w[\w.-]*=[^\s"'<>`\\]+/g, "[query]");
	return maskKnown(fold(error ? redactProviderError(general) : general), scrub.secrets);
}

export const listingFailure = (value: string, scrub: ListingScrub): string =>
	value === REFRESH_FAILED ? value : clipProviderText(scrubListingText(value, scrub, true), 300, "…") || REFRESH_FAILED;
export const listingLabel = (value: string, scrub: ListingScrub): string => clipProviderText(scrubListingText(value, scrub), 300);

const headerSecrets = (headers: Record<string, string>): string[] => Object.entries(headers).flatMap(([name, value]) =>
	// Codex's fixed client name is public; "pi" is also part of legitimate names and pi²'s own errors.
	name === "originator" && value === "pi" ? [name] : [name, value.trim(), value.trim().replace(/^Bearer\s+/i, "")]);

function decodeErrorBody(body: string): string {
	const head: string[] = [];
	// Providers can wrap a JSON error in another message, with a status line before either object.
	for (;;) {
		body = body.trim();
		let start = 0;
		let parsed: unknown;
		try { parsed = JSON.parse(body); } catch {
			start = body.indexOf("{");
			if (start <= 0) break;
			try { parsed = JSON.parse(body.slice(start)); } catch { break; }
		}
		if (start > 0) head.push(body.slice(0, start).trimEnd());
		if (typeof parsed === "string") {
			body = parsed;
			continue;
		}
		const record = parsed as { error?: unknown; type?: unknown; code?: unknown; message?: unknown } | null;
		const error = record?.error !== null && typeof record?.error === "object" ? record.error as typeof record : record;
		const type = typeof error?.type === "string" && error.type !== "error" ? error.type : typeof error?.code === "string" ? error.code : "";
		if (type !== "") head.push(`${type}:`);
		// If the JSON has no provider sentence, don't quote its arbitrary fields.
		body = typeof error?.message === "string" ? error.message : "";
		if (body === "") break;
	}
	return [...head, body].filter(Boolean).join(" ");
}

function contextFor(auth: ListingAuth, headers: Record<string, string>, base: string): ListingScrub | undefined {
	if (!auth.forRefresh) return;
	const scrub = auth.scrub ?? { secrets: [] };
	scrub.secrets.push(...headerSecrets(headers));
	rememberAddress(scrub, base);
	return scrub;
}

function rememberAddress(scrub: ListingScrub, address: string): void {
	const url = new URL(address);
	const remember = (spelling: string, minimum = 8) => {
		let decoded = spelling;
		try { decoded = decodeURIComponent(spelling); } catch {}
		if (minimum === 20 ? Math.max(spelling.length, decoded.length) >= 20 : decoded.length >= 8) scrub.secrets.push(decoded, spelling);
	};
	remember(url.username);
	remember(url.password);
	for (const segment of url.pathname.split("/")) remember(segment, 20);
	for (const field of url.search.slice(1).split("&")) {
		const equals = field.indexOf("=");
		if (equals === -1) continue;
		const spelling = field.slice(equals + 1);
		const decoded = new URLSearchParams(field).values().next().value ?? "";
		if (decoded.length >= 8) scrub.secrets.push(decoded, spelling);
	}
}

const keyShaped = /^(?:(?:sk|pk|rk)-[\w-]{8,}|(?:xai|gsk|ghp|gho|ghu|github_pat|AIza)[\w-]{10,})$/i;

function listing(models: ListedModel[], scrub?: ListingScrub, complete = true, finalId = (id: string) => id): ListedModels {
	if (scrub === undefined) return { models: models.map((model) => ({ ...model, id: finalId(model.id) })), complete };
	const safe = (id: string) => id !== "" && id.length <= 300 && !keyShaped.test(id) && scrubListingText(id, scrub) === id;
	const accepted = models.flatMap((model) => {
		const id = finalId(model.id);
		if (scrub.secrets.includes(model.id) || scrub.secrets.includes(id)) {
			// A paging value can itself be a legitimate ID; its omission is not evidence of absence.
			complete = false;
			return [];
		}
		if (!safe(model.id) || !safe(id)) return [];
		const name = model.name === undefined ? undefined : listingLabel(model.name, scrub);
		return [{ ...model, id, name: name || undefined }];
	});
	return { models: accepted, complete };
}

type AddressParts = { base: string; constants?: Readonly<Record<string, string>>; cursor?: Readonly<Record<string, string>> };

function hasShortAddressValue(url: URL, { base, constants, cursor }: AddressParts): boolean {
	const short = (text: string) => text.length >= 1 && text.length <= 7;
	const userPart = (part: string) => {
		try { return short(decodeURIComponent(part)); } catch { return short(part); }
	};
	if (userPart(url.username) || userPart(url.password)) return true;
	const original = new URL(base).searchParams;
	for (const [name, value] of url.searchParams) {
		if (!short(value)) continue;
		// A pair already on the base is not ours, even when it equals a constant we add.
		if (original.getAll(name).includes(value) || (constants?.[name] !== value && cursor?.[name] !== value)) return true;
	}
	return false;
}

/** A GET to `url` that is answered as JSON, or an error saying plainly what the provider answered. */
async function getJson(url: string, headers: Record<string, string>, signal: AbortSignal, who: string, scrub: ListingScrub | undefined, address: AddressParts): Promise<unknown> {
	const noProviderWords = scrub !== undefined && hasShortAddressValue(new URL(url), address);
	if (scrub !== undefined) rememberAddress(scrub, url);
	let response: Response;
	try {
		response = await fetch(url, { headers: { accept: "application/json", ...headers }, redirect: "manual", signal });
	} catch (error) {
		if (scrub !== undefined) throw new Error(`Could not reach ${who}.`);
		throw new Error(`Could not reach ${who} at ${new URL(url).host}: ${error instanceof Error ? error.message : String(error)}`);
	}
	// The credential goes to the provider's own address only, never where an answer points.
	if (response.status >= 300 && response.status < 400) {
		if (scrub !== undefined) throw new ModelListAnswerError(`${who} sent pi² to another address, which pi² does not follow.`);
		const location = response.headers.get("location") ?? "";
		let where = "another address";
		try {
			where = new URL(location, url).host;
		} catch {}
		throw new ModelListAnswerError(`${who} sent pi² on to ${where}, which pi² does not follow: only ${new URL(url).host} is asked.`);
	}
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		const said = scrub === undefined ? plainProviderError(body, 240) : decodeErrorBody(body);
		if (noProviderWords && said !== "") throw new ModelListAnswerError(REFRESH_FAILED);
		const refused = response.status === 401 || response.status === 403 || response.status === 404;
		const hint = refused ? ". It may not let this key or sign-in list its models: add a model by its id instead." : "";
		throw new ModelListAnswerError(`${who} answered ${response.status}${said === "" ? "" : `: ${scrub === undefined ? said.replace(/[.\s]+$/, "") : said}`}${hint}`);
	}
	try {
		return await response.json();
	} catch {
		throw new ModelListAnswerError(`${who} did not answer with a list of models`);
	}
}

const positive = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined);
const text = (value: unknown, forRefresh?: true) => (typeof value === "string" && value.trim() !== "" ? forRefresh ? value : value.trim() : undefined);
const levels = (efforts: readonly unknown[], off: boolean) => {
	const known = efforts.filter((effort): effort is string => typeof effort === "string" && THINKING.includes(effort));
	return known.length === 0 ? undefined : THINKING.filter((level) => (level === "off" && off) || known.includes(level));
};

/** Append to the path without folding a base query or fragment into the path or a paging value. */
function listingUrl(base: string, path: string, query: Record<string, string> = {}): string {
	const url = new URL(base);
	url.pathname = `${url.pathname.replace(/\/+$/, "")}${path}`;
	for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
	url.hash = "";
	return url.href;
}

/** ChatGPT's Codex service, with a ChatGPT sign-in: the models it lists for the account. */
function codexLister(baseUrl: string, who: string, fixed = false): Lister {
	const query = {
		[CODEX_CLIENT_VERSION_CEILING]: { client_version: CODEX_CLIENT_VERSION_CEILING },
		[CODEX_CLIENT_VERSION]: { client_version: CODEX_CLIENT_VERSION },
	};
	type Version = keyof typeof query;
	const url = (version: Version) => fixed ? `${baseUrl}/codex/models?client_version=${query[version].client_version}` : listingUrl(baseUrl, "/codex/models", query[version]);
	return {
		url: url(CODEX_CLIENT_VERSION_CEILING),
		list: async (auth, signal) => {
			const token = auth.apiKey ?? "";
			const headers: Record<string, string> = { authorization: `Bearer ${token}`, originator: "pi" };
			// The account the token is for, as every Codex request names it.
			try {
				const account = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"))?.["https://api.openai.com/auth"]?.chatgpt_account_id;
				if (typeof account === "string") headers["chatgpt-account-id"] = account;
			} catch {
				// A token that is not a JWT is sent as it is; the service says what it thinks of it.
			}
			// Both requests share the same deadline; a refusal does not buy a second 20 seconds.
			const deadline = askSignal(signal);
			const scrub = contextFor(auth, headers, baseUrl);
			const ask = async (version: Version): Promise<Record<string, unknown>[]> => {
				const body = (await getJson(url(version), headers, deadline, who, scrub, { base: baseUrl, constants: query[version] })) as { models?: unknown };
				if (!Array.isArray(body?.models)) throw new ModelListAnswerError(`${who} did not answer with a list of models`);
				return body.models;
			};
			let complete = true;
			const models = await ask(CODEX_CLIENT_VERSION_CEILING).catch((error: unknown) => {
				if (deadline.aborted || !(error instanceof ModelListAnswerError)) throw error;
				complete = false;
				return ask(CODEX_CLIENT_VERSION);
			});
			return listing(models
				.filter((model) => typeof model.slug === "string" && (model.visibility === undefined || model.visibility === "list"))
				.map((model) => ({
					id: model.slug as string,
					name: text(model.display_name, auth.forRefresh),
					contextWindow: positive(model.context_window),
					...(auth.forRefresh ? { maxTokens: positive(model.max_output_tokens) } : {}),
					...(Array.isArray(model.input_modalities) ? { vision: model.input_modalities.includes("image") } : {}),
					thinkingLevels: auth.forRefresh && Array.isArray(model.supported_reasoning_levels) && model.supported_reasoning_levels.length === 0 ? []
						: Array.isArray(model.supported_reasoning_levels) ? levels(model.supported_reasoning_levels.map((level) => (level as { effort?: unknown })?.effort), true) : undefined,
				})), scrub, complete);
		},
	};
}

/** Anthropic's `GET /v1/models`, with an API key or a Claude sign-in, a page of up to 1000 at a time. */
function anthropicLister(baseUrl: string, who: string, signedIn: boolean, fixed = false): Lister {
	const base = fixed ? `${baseUrl}/v1/models` : listingUrl(baseUrl, "/v1/models");
	return {
		url: base,
		list: async (auth, signal) => {
			const headers: Record<string, string> = { "anthropic-version": "2023-06-01", ...auth.headers };
			if (signedIn) {
				headers.authorization = `Bearer ${auth.apiKey ?? ""}`;
				headers["anthropic-beta"] = "oauth-2025-04-20";
			} else if (auth.apiKey !== undefined) headers["x-api-key"] = auth.apiKey;
			const scrub = contextFor(auth, headers, baseUrl);
			const found: ListedModel[] = [];
			for (let after: string | undefined, page = 0; page < 20; page++) {
				const constants = { limit: "1000" };
				const cursor = after === undefined ? undefined : { after_id: after };
				const url = fixed ? `${base}?limit=${constants.limit}${after === undefined ? "" : `&after_id=${encodeURIComponent(after)}`}`
					: listingUrl(base, "", { ...constants, ...cursor });
				const body = (await getJson(url, headers, askSignal(signal), who, scrub, { base: baseUrl, constants, cursor })) as { data?: unknown; has_more?: unknown; last_id?: unknown };
				if (!Array.isArray(body?.data)) throw new Error(`${who} did not answer with a list of models`);
				for (const model of body.data as Record<string, unknown>[]) {
					if (typeof model.id !== "string" || (model.type !== undefined && model.type !== "model") || model.lifecycle === "retired") continue;
					const capabilities = (model.capabilities ?? {}) as { image_input?: { supported?: unknown }; effort?: Record<string, unknown>; thinking?: { supported?: unknown } };
					const efforts = capabilities.effort === undefined ? [] : Object.keys(capabilities.effort).filter((key) => (capabilities.effort![key] as { supported?: unknown })?.supported === true);
					found.push({
						id: model.id,
						name: text(model.display_name, auth.forRefresh),
						contextWindow: positive(model.max_input_tokens),
						maxTokens: positive(model.max_tokens),
						...(typeof capabilities.image_input?.supported === "boolean" ? { vision: capabilities.image_input.supported } : {}),
						thinkingLevels: capabilities.thinking?.supported === true ? levels(efforts, true)
							: auth.forRefresh && capabilities.thinking?.supported === false ? [] : undefined,
					});
				}
				if (body.has_more !== true) break;
				if (auth.forRefresh && (page === 19 || typeof body.last_id !== "string" || body.last_id === after)) throw new Error(`${who} did not give a complete list of models.`);
				if (typeof body.last_id !== "string") break;
				after = body.last_id;
			}
			return listing(found, scrub);
		},
	};
}

/** Google's Gemini API, `GET /models` with an API key, a page at a time. */
function googleLister(baseUrl: string, who: string): Lister {
	const base = listingUrl(baseUrl, "/models");
	return {
		url: base,
		list: async (auth, signal) => {
			const found: ListedModel[] = [];
			const headers = { "x-goog-api-key": auth.apiKey ?? "", ...auth.headers };
			const scrub = contextFor(auth, headers, baseUrl);
			for (let token: string | undefined, page = 0; page < 20; page++) {
				const constants = { pageSize: "1000" };
				const cursor = token === undefined ? undefined : { pageToken: token };
				const url = listingUrl(base, "", { ...constants, ...cursor });
				const body = (await getJson(url, headers, askSignal(signal), who, scrub, { base: baseUrl, constants, cursor })) as {
					models?: unknown;
					nextPageToken?: unknown;
				};
				if (!Array.isArray(body?.models)) throw new Error(`${who} did not answer with a list of models`);
				for (const model of body.models as Record<string, unknown>[]) {
					const methods = Array.isArray(model.supportedGenerationMethods) ? model.supportedGenerationMethods : [];
					if (typeof model.name !== "string" || !methods.includes("generateContent")) continue;
					found.push({ id: model.name, name: text(model.displayName, auth.forRefresh), contextWindow: positive(model.inputTokenLimit), maxTokens: positive(model.outputTokenLimit) });
				}
				if (typeof body.nextPageToken !== "string" || body.nextPageToken === "") break;
				if (auth.forRefresh && (page === 19 || body.nextPageToken === token)) throw new Error(`${who} did not give a complete list of models.`);
				token = body.nextPageToken;
			}
			return listing(found, scrub, true, (id) => id.replace(/^models\//, ""));
		},
	};
}

/** Ids of models an OpenAI-style list has beside chat models: speech, pictures, video, embeddings, moderation. */
const NOT_CHAT = /(embed|tts|whisper|transcribe|dall-e|gpt-image|sora|moderation|realtime|audio|speech|rerank|^babbage|^davinci)/i;

/** An OpenAI-style `GET /models` (OpenAI, and the many services that copy its API), with a key or a token. */
function openAILister(baseUrl: string, path: string, who: string): Lister {
	const url = listingUrl(baseUrl, path);
	return {
		url,
		list: async (auth, signal) => {
			const headers = { authorization: `Bearer ${auth.apiKey ?? ""}`, ...auth.headers };
			const scrub = contextFor(auth, headers, baseUrl);
			const body = (await getJson(url, headers, askSignal(signal), who, scrub, { base: baseUrl })) as { data?: unknown } & OpenAIListPage;
			if (!Array.isArray(body?.data)) throw new Error(`${who} did not answer with a list of models`);
			return listing((body.data as Record<string, unknown>[])
				.filter((model) => typeof model.id === "string" && !NOT_CHAT.test(model.id))
				.map((model) => ({ id: model.id as string, name: text(model.name, auth.forRefresh), contextWindow: positive(model.context_window) ?? positive(model.context_length), ...(auth.forRefresh ? extraSettings(model) : {}) })), scrub, completePage(body));
		},
	};
}

type OpenAIListPage = { has_more?: unknown; nextPageToken?: unknown };
const completePage = ({ has_more, nextPageToken }: OpenAIListPage) => has_more !== true && (typeof nextPageToken !== "string" || nextPageToken === "");

function extraSettings(model: Record<string, unknown>): Omit<ListedModel, "id" | "name" | "contextWindow"> {
	const thinking = Array.isArray(model.thinking_levels) ? model.thinking_levels : undefined;
	return {
		maxTokens: positive(model.max_tokens) ?? positive(model.max_output_tokens),
		vision: typeof model.vision === "boolean" ? model.vision : Array.isArray(model.input_modalities) ? model.input_modalities.includes("image") : undefined,
		thinkingLevels: thinking?.length === 0 ? [] : thinking === undefined ? undefined : levels(thinking, false),
	};
}

/** The same GET and credential headers as Probe Endpoint, without following a redirect or requiring a nonempty list. */
export function endpointLister(baseUrl: string, who: string): Lister {
	const url = listingUrl(baseUrl, "/models");
	return {
		url,
		list: async (auth, signal) => {
			const { apiKey } = auth;
			const headers: Record<string, string> = apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}`, "x-api-key": apiKey };
			const scrub = contextFor({ ...auth, forRefresh: true }, headers, baseUrl)!;
			const body = await getJson(url, headers, AbortSignal.any([signal, AbortSignal.timeout(6_000)]), who, scrub, { base: baseUrl }) as { data?: unknown; models?: unknown } & OpenAIListPage;
			const list = body?.data ?? body?.models;
			if (!Array.isArray(list)) throw new Error(`${who} did not answer with a list of models`);
			return listing(list.map((model: Record<string, unknown> | null) => {
				const id = model?.id === undefined ? model?.name : model.id;
				if (model == null || typeof id !== "string") throw new Error(`${who} did not answer with a list of models`);
				return { id, name: text(model.name, true), contextWindow: positive(model.context_window) ?? positive(model.context_length), ...extraSettings(model) };
			}), scrub, completePage(body));
		},
	};
}

/** Providers whose list cannot be had with a plain request: their own sign-in protocol, or an account of a cloud's. */
const UNASKABLE: Record<string, string> = {
	"github-copilot": "GitHub Copilot lists its models only to its own apps",
	"amazon-bedrock": "Amazon Bedrock lists models per region and account through AWS's own tools",
	"google-vertex": "Vertex AI lists models per Google Cloud project through Google Cloud's own tools",
	azure: "Azure OpenAI serves the deployments you made in your Azure account",
	typesafe: "Typesafe has no chat models to add",
};

/**
 * How to ask `providerId` which models a credential of `credential`'s kind can use, or why it cannot be asked. Only
 * the address its models are sent to is asked, never another.
 */
export function listerFor(providerId: string, providerName: string, models: readonly Model<Api>[], credential: "oauth" | "api_key", providerBaseUrl: string | undefined): Lister | { cannot: string } {
	const who = providerName;
	const reason = UNASKABLE[providerId];
	if (reason !== undefined) return { cannot: `${reason}, so pi² cannot ask it which models you can use.` };
	const base = (api: string) => models.find((model) => model.api === api && /^https?:\/\/[^{}]+$/.test(model.baseUrl))?.baseUrl;
	if (providerId === "openai-codex") {
		const address = providerBaseUrl ?? base("openai-codex-responses");
		return credential === "oauth" ? codexLister(address ?? "https://chatgpt.com/backend-api", who, address === undefined) : { cannot: `${who} is used with a ChatGPT sign-in.` };
	}
	if (providerId === "anthropic") {
		const address = providerBaseUrl ?? base("anthropic-messages");
		return anthropicLister(address ?? "https://api.anthropic.com", who, credential === "oauth", address === undefined);
	}
	// Signed in to OpenAI with ChatGPT, the token is for api.openai.com, as a key is.
	if (credential === "oauth" && providerId !== "openai") return { cannot: `pi² does not know how to ask ${who} which models a sign-in can use.` };
	const google = base("google-generative-ai");
	if (google !== undefined && models.every((model) => model.api === "google-generative-ai")) return googleLister(google, who);
	const mistral = base("mistral-conversations");
	if (mistral !== undefined) return openAILister(mistral, "/v1/models", who);
	const openai = base("openai-responses") ?? base("openai-completions");
	if (openai !== undefined) return openAILister(openai, "/models", who);
	return { cannot: `pi² does not know how to ask ${who} which models it serves.` };
}

/**
 * Where pi-ai keeps the catalogs of providers whose list it refreshes itself (`models.refresh()`), so that one fetched
 * once is there at the next start, before it is fetched again. A cache: losing it costs one request.
 */
export class FileModelsStore implements ModelsStore {
	readonly #path: string;
	#entries: Record<string, ModelsStoreEntry>;

	constructor(path: string) {
		this.#path = path;
		try {
			this.#entries = JSON.parse(readFileSync(path, "utf8"));
		} catch {
			this.#entries = {};
		}
	}

	async read(providerId: string): Promise<ModelsStoreEntry | undefined> {
		return this.#entries[providerId];
	}

	async write(providerId: string, entry: ModelsStoreEntry): Promise<void> {
		this.#entries[providerId] = entry;
		writeFileSync(this.#path, JSON.stringify(this.#entries));
	}

	async delete(providerId: string): Promise<void> {
		delete this.#entries[providerId];
		writeFileSync(this.#path, JSON.stringify(this.#entries));
	}
}
