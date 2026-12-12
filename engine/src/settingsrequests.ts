// The requests that change what the person set in settings.json (#483, moved from main.ts): the daily budget,
// finishing onboarding, compaction (with its event), the default model for agents, archiving after a while, and chat
// mode. main.ts keeps the file and hands over what they use of the engine (`wireSettingsRequests`).

import { validateAutoArchive } from "./archive.ts";
import { libraryEvent } from "./appevents.ts";
import { type ChatSettings, changeChatSettings, chatSettings } from "./chat.ts";
import { broadcast, type Client } from "./clients.ts";
import { validateCompactionTokens } from "./compaction.ts";
import { agentDefaultEvent, announceDefault, announceProviders, chatEvent } from "./defaultmodel.ts";
import { deviceHolds } from "./devices.ts";
import { LOCAL_PROVIDER, type ModelInfo, type Providers } from "./providers.ts";
import type { Params } from "./requests.ts";
import type { ModelRef } from "./state.ts";
import { refreshUsage } from "./usage.ts";

// What this file uses of the running engine, handed over by main.ts once it has them (`wireSettingsRequests`).
let settings: {
	agentDefault?: { model: ModelRef; thinkingLevel: string | null };
	dailyBudget?: number | null;
	onboarded?: boolean;
	autoArchiveDays?: number | null;
	defaultCompactionTokens?: number | null;
	chat?: ChatSettings;
	lastChatModel?: ModelRef;
	hiddenModels?: Record<string, string[]>;
};
let saveSettings: () => void;
let providers: Providers;
/** Archive what has gone unused for as long as the person chose (main.ts). */
let sweepArchive: () => Promise<void>;

export function wireSettingsRequests(parts: { settings: typeof settings; saveSettings: typeof saveSettings; providers: Providers; sweepArchive: typeof sweepArchive }): void {
	({ settings, saveSettings, providers, sweepArchive } = parts);
}

export const compactionSettingsEvent = () => ({ event: "compactionSettings", defaultCompactionTokens: settings.defaultCompactionTokens ?? null });

/** What a device is told when it would make a model the default for new agents that the Mac does not offer now (#1363). */
export const MODEL_NOT_OFFERED = "That model is not one your Mac offers now. Choose one it offers, or choose it on the Mac.";

/** The models the providers offer now: what a device's choice of the default model is checked against (#1363). */
export const availableModels = () => providers.listModels();

/**
 * Why a device may not make `model` the default for new agents now, or null (#1363): the device still paired, in good
 * standing and with remote access on (`deviceHolds`), and the model one the Mac offers, in `available` (the providers'
 * list as just read) and not switched off, and, for a model set up on this Mac, one its engine can run now: the `local`
 * provider lists every pack set up, with an engine or without (`localRunnable`). Synchronous, so that the handler asks it with no await between it and its
 * write; remote.ts asks it too, before the handler, to refuse early. The Mac's own app is not held to it.
 */
export function deviceDefaultRefusal(device: string, model: ModelRef, available: readonly Pick<ModelInfo, "provider" | "id">[]): string | null {
	const held = deviceHolds(device);
	if (held !== null) return held;
	const listed = available.some((one) => one.provider === model.provider && one.id === model.modelId);
	const runnable = model.provider !== LOCAL_PROVIDER || providers.localRunnable();
	return listed && runnable && !providers.isUnlisted(model.provider, model.modelId) && settings.hiddenModels?.[model.provider]?.includes(model.modelId) !== true
		? null : MODEL_NOT_OFFERED;
}

export const settingsRequests: Record<string, (params: Params, client?: Client) => Promise<unknown>> = {
	"usage.setBudget": async (params) => {
		const daily = params.daily;
		if (daily !== null && !(typeof daily === "number" && Number.isFinite(daily) && daily > 0)) throw new Error("The budget must be an amount above zero, or off");
		settings.dailyBudget = daily as number | null;
		saveSettings();
		await refreshUsage();
		return {};
	},
	"settings.finishOnboarding": async () => {
		settings.onboarded = true;
		saveSettings();
		await announceProviders();
		return {};
	},
	"settings.getCompaction": async () => ({ defaultCompactionTokens: settings.defaultCompactionTokens ?? null }),
	"settings.setCompaction": async (params) => {
		settings.defaultCompactionTokens = validateCompactionTokens(params.defaultCompactionTokens);
		saveSettings();
		const event = compactionSettingsEvent();
		broadcast(event);
		return { defaultCompactionTokens: event.defaultCompactionTokens };
	},
	/**
	 * The default model for agents (#617): `{ model: { provider, modelId } | null, thinkingLevel?: string | null }`. Null
	 * goes back to the model last picked in a conversation. Every agent with no model of its own starts its next
	 * conversation on it; conversations already started keep theirs. Answers as the `agentDefault` event says.
	 */
	"settings.setAgentDefault": async (params, client) => {
		if (!("model" in params)) throw new Error("model must be { provider, modelId }, or null for the model used last");
		const device = client?.device?.id;
		if (params.model === null) delete settings.agentDefault;
		else {
			const { provider, modelId } = (params.model ?? {}) as Partial<ModelRef>;
			if (typeof provider !== "string" || typeof modelId !== "string") throw new Error("model must be { provider, modelId }, or null for the model used last");
			if (providers.models.getModel(provider, modelId) === undefined) throw new Error(`Unknown model: ${provider}/${modelId}`);
			const level = params.thinkingLevel ?? null;
			// One read of what is offered: for the thinking level, and from a device for its last check below (#1363).
			const available = level !== null || device !== undefined ? await providers.listModels() : [];
			if (level !== null) {
				const levels = available.find((model) => model.provider === provider && model.id === modelId)?.thinkingLevels ?? [];
				if (typeof level !== "string" || !levels.includes(level)) throw new Error(`${provider}/${modelId} has no thinking level ${String(level)}`);
			}
			// From a device, checked again after the await above, with none between this check and the write: a device
			// revoked or suspended, or the model switched off, while the list was read is refused (#1363's security read).
			if (device !== undefined) {
				const why = deviceDefaultRefusal(device, { provider, modelId }, available);
				if (why !== null) throw new Error(why);
			} else if (providers.isUnlisted(provider, modelId)) throw new Error(`Model is not available: ${provider}/${modelId}`);
			settings.agentDefault = { model: { provider, modelId }, thinkingLevel: level as string | null };
		}
		saveSettings();
		await announceDefault();
		const { event: _, ...answer } = await agentDefaultEvent();
		return answer;
	},
	"settings.setAutoArchive": async (params) => {
		settings.autoArchiveDays = validateAutoArchive(params.days);
		saveSettings();
		broadcast(libraryEvent());
		// Chosen now, so applied now: the person sees what the setting does without waiting for the next check.
		await sweepArchive();
		return {};
	},
	/** Chat mode's settings (chat.ts): any of `instructions`, `defaultModel`, `web`, `memory`. Answers with all four. */
	"chat.set": async (params) => {
		const after = changeChatSettings(chatSettings(settings.chat), params, (model) =>
			providers.models.getModel(model.provider, model.modelId) !== undefined && !providers.isUnlisted(model.provider, model.modelId));
		settings.chat = after;
		// A default chosen now counts from the next chat, over the model used last.
		if (params.defaultModel !== undefined) delete settings.lastChatModel;
		saveSettings();
		broadcast(chatEvent());
		// The web setting is where a new chat's web switch starts; chats already made keep their own (#287). The memory
		// switch changes what every chat is offered, from its next message (syncTools).
		return after;
	},
};
