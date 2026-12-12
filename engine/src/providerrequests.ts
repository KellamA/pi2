// The requests about providers and their models (#483, moved from main.ts): signing in and out, keys, endpoints of
// one's own, models added by hand, and which models the pickers hide. main.ts hands over what they use of the engine
// (`wireProviderRequests`); the providers themselves are providers.ts's.

import type { AuthEvent, AuthPrompt } from "@earendil-works/pi-ai";
import { type Client, send } from "./clients.ts";
import { newestOnly, type Providers } from "./providers.ts";
import { type Params, text } from "./requests.ts";
import { scheduleUsageRefresh } from "./usage.ts";

// What this file uses of the running engine, handed over by main.ts once it has them (`wireProviderRequests`).
let providers: Providers;
let settings: { hiddenModels?: Record<string, string[]> };
let saveSettings: () => void;
let announceProviders: () => Promise<void>;
let log: (...parts: unknown[]) => void;
let lifetime: AbortSignal | undefined;
/** A provider's change begins (a sign-in or out, a key, an endpoint or a model added or taken away): said before any of it is done. */
let changing: () => void = () => {};

export function wireProviderRequests(parts: { providers: Providers; settings: typeof settings; saveSettings: typeof saveSettings; announceProviders: typeof announceProviders; log: typeof log; changing: typeof changing; signal?: AbortSignal }): void {
	({ providers, settings, saveSettings, announceProviders, log, changing, signal: lifetime } = parts);
}

const pendingPrompts = new Map<string, (answer: string) => void>();
const logins = new Map<string, AbortController>();
let nextLocalId = 1;

function providerId(params: Params): string {
	const id = text(params, "id");
	if (providers.models.getProvider(id) === undefined) throw new Error(`Unknown provider: ${id}`);
	return id;
}

export const providerRequests: Record<string, (params: Params, client: Client) => Promise<unknown>> = {
	"providers.setHiddenModels": async (params) => {
		const id = text(params, "id");
		const available = (await providers.listModels()).filter((model) => model.provider === id).map((model) => model.id);
		if (available.length === 0) throw new Error("That provider has no models to choose from yet");
		const known = params.known;
		if (known !== undefined && (!Array.isArray(known) || known.some((model) => typeof model !== "string"))) throw new Error("known must be a list of model ids");
		const scope = known === undefined ? undefined : new Set<string>(known);
		const choices = scope === undefined ? available : [...scope];
		const newest = params.newest === true ? newestOnly(available.filter((model) => (scope === undefined || scope.has(model)) && !providers.isUnlisted(id, model))) : undefined;
		const requested = newest === undefined ? params.hidden : choices.filter((model) => !newest.has(model));
		if (!Array.isArray(requested) || requested.some((model) => typeof model !== "string")) throw new Error("hidden must be a list of model ids");
		const before = settings.hiddenModels;
		const hidden = scope === undefined ? requested as string[] : [...new Set([
			...(before?.[id] ?? []).filter((model) => !scope.has(model)),
			...requested.filter((model) => scope.has(model)),
		])];
		settings.hiddenModels = { ...before, [id]: hidden };
		if (hidden.length === 0) delete settings.hiddenModels[id];
		try { saveSettings(); } catch (error) {
			settings.hiddenModels = before;
			throw error;
		}
		// Answer first: asking every provider about its sign-in takes a moment, and the sheet is waiting.
		void announceProviders().catch((error) => log("announcing providers failed:", error));
		return { hidden };
	},
	"providers.draftModel": async (params) =>
		providers.draftModel(text(params, "provider"), text(params, "id"), {
			...(typeof params.basedOn === "string" ? { basedOn: params.basedOn } : {}),
			...(typeof params.api === "string" ? { api: params.api } : {}),
		}),
	"providers.addModel": async (params) => {
		changing();
		const model = await providers.addModel(params as never);
		await announceProviders();
		scheduleUsageRefresh();
		return model;
	},
	"providers.refresh": async (params) => {
		const id = params.id === undefined ? undefined : providerId(params);
		const signal = lifetime;
		signal?.throwIfAborted();
		changing();
		const result = await providers.refresh({ id }, signal);
		// Even a same or failed round updates the provider's refresh status, unless the engine is stopping.
		if (!signal?.aborted) await announceProviders();
		signal?.throwIfAborted();
		return result;
	},
	"providers.seen": async (params) => {
		const id = providerId(params);
		changing();
		providers.seen(id);
		await announceProviders();
		return {};
	},
	"providers.ask": async (params) => {
		let announced: Promise<void> | undefined;
		try {
			return await providers.askProvider(text(params, "id"), undefined, () => {
				// Invalidate older availability checks as soon as the catalog is published, even if listing throws.
				announced = announceProviders().catch((error) => log("announcing providers failed:", error));
			});
		} finally {
			await announced;
		}
	},
	"providers.removeModel": async (params) => {
		changing();
		providers.removeModel(text(params, "provider"), text(params, "id"));
		await announceProviders();
		scheduleUsageRefresh();
		return {};
	},

	"providers.setKey": async (params) => {
		changing();
		await providers.setKey(text(params, "id"), text(params, "key"));
		await announceProviders();
		return {};
	},
	"providers.logout": async (params) => {
		changing();
		await providers.logout(text(params, "id"));
		await announceProviders();
		return {};
	},
	"providers.login": async (params, client) => {
		changing();
		const loginId = `login-${nextLocalId++}`;
		const abort = new AbortController();
		logins.set(loginId, abort);
		send(client, { event: "auth", loginId, kind: "started", providerId: params.id });
		try {
			await providers.login(text(params, "id"), {
				signal: abort.signal,
				notify: (event: AuthEvent) => send(client, { event: "auth", loginId, kind: "notify", notice: event }),
				prompt: (prompt: AuthPrompt) =>
					new Promise<string>((resolve, reject) => {
						const promptId = `prompt-${nextLocalId++}`;
						const { signal, ...shown } = prompt;
						const done = () => pendingPrompts.delete(promptId);
						pendingPrompts.set(promptId, (answer) => (done(), resolve(answer)));
						const cancel = () => (done(), send(client, { event: "auth", loginId, kind: "promptClosed", promptId }), reject(new Error("Cancelled")));
						signal?.addEventListener("abort", cancel, { once: true });
						abort.signal.addEventListener("abort", cancel, { once: true });
						send(client, { event: "auth", loginId, kind: "prompt", promptId, prompt: shown });
					}),
			});
			await announceProviders();
			return {};
		} finally {
			logins.delete(loginId);
			send(client, { event: "auth", loginId, kind: "finished" });
		}
	},
	"auth.answer": async (params) => {
		pendingPrompts.get(text(params, "promptId"))?.(text(params, "value"));
		return {};
	},
	"auth.cancel": async (params) => {
		logins.get(text(params, "loginId"))?.abort();
		return {};
	},

	"endpoints.probe": async (params) => ({ models: await providers.probeEndpoint(text(params, "baseUrl"), params.key as string | undefined) }),
	"endpoints.save": async (params) => {
		changing();
		const saved = await providers.saveEndpoint(params as never);
		await announceProviders();
		return { id: saved.id };
	},
	"endpoints.remove": async (params) => {
		changing();
		await providers.removeEndpoint(text(params, "id"));
		await announceProviders();
		return {};
	},
};
