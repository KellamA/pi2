// What the app is sent of a conversation (#483, moved from main.ts): its state (`stateOf`: whether it works, its
// tools' slots, its context, its model, what features add), the `conversation` events that keep an open one up to
// date (`subscribe`, newest first and in parts as opening.ts says), and the requests that read one: opening and closing
// it, older entries, a picture, an export, and search. Its entries as items are transcript.ts's. main.ts hands over
// what they use of the engine (`wireConversationEvents`).

import type { Context } from "@earendil-works/chord/context";
import type { Conversation, ConversationView, EntryRecord } from "@earendil-works/pi-durable";
import { isArchived, isDeleted } from "./archive.ts";
import { describeAttachments, readUserEntryData } from "./attachments.ts";
import { linesOf } from "./changes.ts";
import { isChat } from "./chat.ts";
import { type Client, send, type Subscription } from "./clients.ts";
import { compactionErrorText } from "./compaction.ts";
import { RETIRED_LOCAL_PROVIDER } from "./defaultmodel.ts";
import { KEY_HIDDEN, maskKeys } from "./devices.ts";
import type { Host } from "./extensions.ts";
import { agents, chatOf, library, versions } from "./indexes.ts";
import { storedNeeds } from "./needs.ts";
import { FIRST_BYTES, FIRST_COUNT, ItemJSON, OLDER_BYTES, olderPart, partStart } from "./opening.ts";
import { preparePlan } from "./plan.ts";
import type { Providers } from "./providers.ts";
import { type Params, repeated, text } from "./requests.ts";
import { runningCommands } from "./running.ts";
import { SECRET_HIDDEN } from "./secrets.ts";
import { isLegacySideChat, modelNamedIn, modelShown, noModelWords, UNKNOWN_DEVICE_CONVERSATION, wireAddedUnchecked } from "./sidechat.ts";
import { agentOf, type Meta, type ModelRef } from "./state.ts";
import { type AssistantLike, answeredNeeds, assistantParts, imagesOf, type Item, teamWakeContext, teamWakeItems, textOf, toItem, wakeLabel, withOutsideText, withTeamWake } from "./transcript.ts";
import { type UsageDocShape, type UsageJson, usageTotals } from "./usage.ts";
import { points, versionsAllowed } from "./versions.ts";
import { WAKE_ENTRY } from "./wakes.ts";
import { type OutsideCallLookup, outsideCallsReader } from "./watchers.ts";
import { mayAnswer } from "./mayanswer.ts";
import { type EntryWakeContext, withEntryContext, withoutEntryParts } from "./remote.ts";
import { setupMarkdown } from "./worktrees.ts";

// What this file uses of the running engine, handed over by main.ts once it has them (`wireConversationEvents`).
let providers: Providers;
let host: Host;
let context: Context;
let log: (...parts: unknown[]) => void;
/** A conversation the app names by its id: a chat's version shown (main.ts, `conversation`). */
let conversation: (id: unknown) => Promise<Conversation>;
/** The model and thinking level a project's conversation takes from its agent at its next message (main.ts). */
let followedModel: (id: number, meta: Meta | undefined) => { model: ModelRef; thinkingLevel: string | null } | undefined;
/** Whether a chat may read the web (main.ts). */
let chatWeb: (id: number) => boolean;

export function wireConversationEvents(parts: { providers: Providers; host: Host; context: Context; log: typeof log; conversation: typeof conversation; followedModel: typeof followedModel; chatWeb: typeof chatWeb }): void {
	({ providers, host, context, log, conversation, followedModel, chatWeb } = parts);
	wireAddedUnchecked(addedUnchecked);
}

type LiveDocShape = {
	run?: { turns?: number };
	generation?: { message?: AssistantLike; retry?: { at: number; error: string } };
	tools?: { callId: string; name: string; status: string; output?: string; details?: unknown }[];
	runFailure?: { reason: string; detail?: string };
	compactions?: unknown[];
	compactionFailure?: { taskId: number; error: string };
	lastRequestInputTokens?: number;
};

/** How full the model's context is, from the newest answer's own token counts. */
function contextOf(view: ConversationView, model: ModelRef | undefined) {
	const window = model === undefined ? undefined : providers.models.getModel(model.provider, model.modelId)?.contextWindow;
	for (let i = view.entries.length - 1; i >= 0; i--) {
		const entry = view.entries[i]!;
		if (entry.kind === "pi.reset") break;
		const usage = (entry.model?.[0] as { role?: string; usage?: UsageJson } | undefined)?.usage;
		if (usage === undefined) continue;
		const input = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
		return { used: input + (usage.output ?? 0), window: window ?? null, input };
	}
	return { used: 0, window: window ?? null, input: null };
}

/** What a choice held while pi² cannot read its provider's added models says (#1751, `Providers.addedUnchecked`); a side chat's too. */
const addedUnchecked = (model: ModelRef): string | undefined => providers.addedUnchecked(model.provider, model.modelId);

/**
 * What a run's failure says, for the model it was asked of. pi durable names a model it cannot find by its key, and a
 * provider's refusal of a model added by hand does not say that pi² only guessed it was there; both are said plainly.
 * A `no_model` failure is said of the model pi durable named (`modelNamedIn`), the one the run asked for and that stopped
 * it, rather than of the conversation's model now, which a choice since may have changed; of the conversation's model
 * when it names none.
 */
function failureDetail(failure: { reason: string; detail?: string }, conversationModel: ModelRef | undefined): string | null {
	const model = failure.reason === "no_model" ? (modelNamedIn(failure.detail) ?? conversationModel) : conversationModel;
	const provider = model === undefined ? undefined : providers.models.getProvider(model.provider);
	if (failure.reason === "no_model" && model !== undefined) {
		// A model that an earlier pi² ran on the Mac is held, never swapped for another (#1736, `localChoice`). No provider
		// has it now, and none can (#1738): the words name no sign-in, set-up or toolbar, and read as true on a paired phone
		// too, whose conversation has a model menu and Continue as the Mac's has.
		if (model.provider === RETIRED_LOCAL_PROVIDER) {
			return `${model.modelId} ran in an earlier version of pi² on the Mac, and pi² runs no models itself now. pi² has not sent this to any other model. Choose another model in the conversation's model menu, then press Continue.`;
		}
		// So is one added by hand that is still saved but cannot be set up now (#1751, `heldChoice`), and one that may have
		// been added while pi² cannot read its provider's added models, which is not said to be one (`addedUnchecked`).
		const what = addedUnchecked(model) ?? (providers.heldAdded(model.provider, model.modelId)
			? `${model.modelId} was added by hand to ${provider?.name ?? model.provider}, and pi² cannot set it up from what is saved of it now. pi² has not sent this to any other model.`
			: provider === undefined
				? `${model.modelId}'s provider, ${model.provider}, is no longer connected.`
				: `${provider.name} has no model ${model.modelId} now. A model added by hand and then removed, or one a provider no longer lists, cannot be used.`);
		return `${what} Choose another model from the toolbar, then press Continue.`;
	}
	if (failure.reason === "model_error" && model !== undefined && providers.isAddedByHand(model.provider, model.modelId)) {
		const said = failure.detail ?? "";
		return `${said}${said === "" || /[.!?]$/.test(said) ? "" : "."} ${model.modelId} was added by hand in Settings › Providers: if ${provider?.name ?? model.provider} does not offer it to this sign-in or key, or names it otherwise, choose another model or change the id there.`.trim();
	}
	return failure.detail ?? null;
}

function stateOf(view: ConversationView, meta: Meta | undefined) {
	const live = (view.docs["pi.live"] ?? {}) as LiveDocShape;
	const agent = (view.docs["pi.agent"] ?? {}) as { model?: ModelRef; thinkingLevel?: string; cwd?: string };
	// The model its next message runs on: its agent's, for a project's conversation that is not working (`followedModel`);
	// while it works, the one its run has.
	const next = live.run === undefined ? followedModel(view.conversation.id as unknown as number, meta) : undefined;
	const inbox = (view.docs["pi.inbox"] ?? {}) as { items?: { id: number; mode: string; content?: unknown; entry?: { kind?: unknown; data?: unknown } }[] };
	const partial = live.generation?.message;
	const { input, ...contextSize } = contextOf(view, agent.model);
	const id = view.conversation.id as unknown as number;
	/** A command running in the foreground: when it started and last printed, for the clock on its row (running.ts). */
	const clock = (callId: string) => {
		const running = runningCommands.clock(id, callId);
		return running === undefined ? {} : { startedAt: running.startedAt, lastOutputAt: running.lastOutputAt };
	};
	return {
		busy: live.run !== undefined,
		turns: live.run?.turns ?? 0,
		partial: partial === undefined ? null : assistantParts(partial),
		retry: live.generation?.retry ?? null,
		tools: (live.tools ?? []).map((slot) => ({ callId: slot.callId, name: slot.name, status: slot.status, output: slot.output ?? "", details: slot.details ?? null, ...clock(slot.callId) })),
		// A side chat's stand-in for "no model offered" is said in words, never named (sidechat.ts, #1347).
		failure: live.runFailure === undefined ? null : { reason: live.runFailure.reason, detail: noModelWords(live.runFailure.detail, meta) ?? failureDetail(live.runFailure, modelShown(agent.model) ?? undefined) },
		usage: usageTotals(view.docs["pi.usage"] as UsageDocShape | undefined),
		context: contextSize,
		lastRequestInputTokens: live.lastRequestInputTokens ?? input,
		compacting: (live.compactions ?? []).length > 0,
		compactionError: live.compactionFailure === undefined ? null : (noModelWords(live.compactionFailure.error, meta) ?? compactionErrorText(live.compactionFailure.error)),
		compactionErrorId: live.compactionFailure?.taskId ?? null,
		// An archived conversation, or a sub-chat of one, is not in the list the app is sent; its title and standing
		// come with it here, so it can still be shown, read-only.
		title: meta?.title ?? "",
		// A chat of the built-in assistant (chat.ts): the page shows chat mode's own controls only then.
		chat: isChat(meta),
		// A chat's web switch (#287): whether its next message may read the web. Null for any other conversation.
		web: isChat(meta) ? chatWeb(id) : null,
		// A side chat (docs/projects.md 6.7): the project it is beside, which also says one put away is a side chat.
		sideChat: meta?.sideChat === undefined ? null : { projectId: meta.sideChat.projectId },
		archived: isArchived(meta) || (meta?.parent !== undefined && isArchived(library.conversations[String(meta.parent)])),
		queued: (inbox.items ?? [])
			.filter((item) => item.mode !== "write")
			.map((item) => {
				const own = readUserEntryData(item.entry);
				return { id: item.id, mode: item.mode, text: own?.text ?? textOf(item.content), attachments: own?.attachments ?? [] };
			}),
		agent: {
			model: modelShown(next?.model ?? agent.model),
			thinkingLevel: next === undefined ? (agent.thinkingLevel ?? null) : next.thinkingLevel,
			cwd: agent.cwd ?? null,
			access: meta?.access ?? "none",
			agentId: meta?.agentId ?? null,
			parent: meta?.parent ?? null,
		},
		// Where the versions of what is shown part, and which is shown; null where they are not offered (versions.ts).
		versions: versionsAllowed(meta) ? points(versions.chats[String(chatOf(id))], chatOf(id), new Set(view.entries.map((entry) => entry.id as unknown as number))) : null,
		// What features add (see features.ts).
		...Object.assign({}, ...host.features.map((feature) => feature.state?.(view, meta) ?? {})),
	};
}

/**
 * Sends the app a conversation as it changes. A chat with several versions is sent as the version it shows, under the
 * chat's id, and starts over with that version's entries when another is shown.
 *
 * With `newestFirst` (#380, opening.ts), each list sent from the start goes in parts: the newest entries first, with
 * how many are still to come, then the older ones in `conversation.older` events, newest first, one a turn so the
 * engine's thread is never held for long. Entries committed meanwhile go as usual, and a new start drops what of the
 * old list was still to come. Each list sent from the start says whether the conversation has entries before it
 * (`more`), and those come a part at a time when the app asks (`older`, #440).
 *
 * With `tail` (#618), only that newest part is sent: what is older comes when the app asks, as entries older than the
 * window do. The Dashboard's window onto each orchestrator shows only the end of the conversation, and five of them
 * should not each take in the engine's whole window.
 */
async function subscribe(client: Client, id: number, newestFirst = false, tail = false): Promise<void> {
	if (client.subscriptions.has(id)) {
		// A reservation can still be waiting for its lookup; it does not prove that the conversation exists.
		await conversation(id);
		return;
	}
	// What teams add to an entry is the person's apps' alone (remote.ts, `ENTRY_SLOTS`; #1485): a local connection is sent
	// it only once the engine takes it for the app's (`slotsFor`), and a device's session through its own projection
	// (remote.ts's `forDevice`). Where the app check is asked for an entry this connection is sent, and answers that it is
	// the app's, everything it was sent of the conversation is sent again, whole, once (`sendAgain`).
	let sentAgain = false;
	const askAgain = (asked: Promise<boolean>) => {
		if (sentAgain) return;
		sentAgain = true;
		asked
			.then((app) => (app && client.subscriptions.get(id) === subscription && !client.socket.destroyed ? sendAgain() : undefined))
			.catch((error) => log("could not send conversation", id, "again whole:", error instanceof Error ? error.message : error));
	};
	const itemOf = (entry: EntryRecord) => {
		const item = toItem(entry);
		if (item === undefined || client.device !== undefined) return item;
		return slotsFor(client, item, askAgain);
	};
	/** The oldest entry a read of older entries sent of this list (`readOlder`), which `sendAgain` sends again down to. */
	let oldestRead: number | undefined;
	/**
	 * The list sent again from the start, then what reads of older entries had sent of it, down to the oldest of them, once
	 * the list's own parts have gone: so the app, which starts over on a reset, keeps every page it had (#1485).
	 */
	const sendAgain = async () => {
		const down = oldestRead, conv = source;
		if (outside === undefined) lastSent = undefined;
		const sent = push(true);
		if (sent !== undefined) await sent;
		const list = lists;
		while (down !== undefined && conv === source && list === lists && client.subscriptions.get(id) === subscription && !client.socket.destroyed) {
			if (older.length > 0 || sending !== undefined || reading !== undefined) {
				await new Promise((resolve) => setImmediate(resolve));
				continue;
			}
			if (below === undefined || Number(below) < down) break;
			await readOlder();
		}
	};
	let watch: Awaited<ReturnType<Conversation["watch"]>> | undefined;
	let view: ConversationView | undefined;
	/** The conversation `view` is of: the chat's version shown, whose own history the older entries are read from. */
	let source: Conversation | undefined;
	let lastSent: unknown;
	/** The newest entry older than any the app was sent, to read older entries from; undefined when there is none. */
	let below: EntryRecord["id"] | undefined;
	/** Counts the lists sent from the start, so a part read for one is not sent after the next. */
	let lists = 0;
	let reading: Promise<unknown> | undefined;
	const outside = outsideCallsReader();
	type Entries = ReadonlyMap<number, EntryRecord>;
	const entriesById = (entries: readonly EntryRecord[]): Entries => new Map(entries.map((entry) => [Number(entry.id), entry]));
	// Only the items already chosen for this page are looked up and decorated. The original items and their JSON
	// continue to determine its boundaries, including the boundaries a device can observe before slot projection.
	// Every page's entries are kept whether or not outside text is read: a device's for the wake context below, a local
	// connection's for the team items a wake gave, which the Mac's own app alone is sent.
	const device = client.device !== undefined;
	/**
	 * A local connection's page as it is sent (#1382): each wake with the team items it gave (transcript.ts's
	 * `withTeamWake`) where the connection is known to be the app's; else the page as it is, the old wake line. While the
	 * app check is still asked, that is sent, and the conversation again whole once it says the app's (`askAgain`).
	 */
	const forApp = (page: Item[], raw: EntryRecord[], shown: number): Item[] => {
		const teamed = page.map((item, index) => withTeamWake(raw[index]!, item, shown));
		if (teamed.every((item, index) => item === page[index])) return page;
		const verdict = slotVerdict(client);
		if (verdict.known === true) return teamed;
		if (verdict.known === undefined) askAgain(verdict.asked);
		return page;
	};
	const markPage = (items: Item[], entries: Entries | undefined, shown: number): Item[] | Promise<Item[]> => {
		if (entries === undefined) return items;
		const raw = items.map(({ id }) => entries.get(id)!);
		// A device's page alone: the wake each item is, proven from its committed entry and the conversation shown
		// (`shown`, the view's own, not the feed's id), for the projection of `data.items[].team` (remote.ts), which takes
		// it off again before anything is sent. The team items that wake gave (#1382 P7c2, `teamWakeItems`) ride inside the
		// context as the candidates of that projection, never on the entry the page holds. A copy of an item that has one;
		// every other item as it is.
		const proven = (entry: EntryRecord): EntryWakeContext | undefined => {
			const context = teamWakeContext(entry, shown);
			return context === undefined ? undefined : { ...context, items: teamWakeItems(entry, shown) ?? [] };
		};
		const placed = (page: Item[]) => page.map((item, index) => withEntryContext(item, proven(raw[index]!)));
		if (outside === undefined) return device ? placed(items) : forApp(items, raw, shown);
		const mark = (calls?: OutsideCallLookup) => {
			const marked = items.map((item, index) => withOutsideText(raw[index]!, item, device, calls));
			if (device) return placed(marked);
			if (marked.every((item, index) => item === items[index])) return forApp(marked, raw, shown);
			const verdict = slotVerdict(client);
			if (verdict.known !== undefined) return forApp(verdict.known ? marked : items, raw, shown);
			// Answered by now, so the team items are decided by the same verdict, never asked again.
			return verdict.asked.then((app) => forApp(app ? marked : items, raw, shown));
		};
		const read = outside(raw);
		return read === undefined ? mark() : read.then(mark);
	};
	/** The entries of the list sent last that the app has still to be sent, oldest first, and their JSON. */
	let older: Item[] = [];
	let olderEntries: Entries | undefined;
	/** The conversation shown whose list `older` is of, for its pages' wake context. */
	let olderShown = 0;
	let olderJSON = new ItemJSON<Item>();
	let sending: NodeJS.Immediate | undefined;
	const sendOlder = () => {
		if (sending !== undefined || older.length === 0) return;
		sending = setImmediate(() => {
			if (outside === undefined) sending = undefined;
			const list = lists, json = olderJSON;
			const gone = () => client.subscriptions.get(id) !== subscription || client.socket.destroyed;
			if (gone()) { sending = undefined; older = []; olderEntries = undefined; return; }
			const start = partStart(older, json.size, OLDER_BYTES);
			const deliver = (part: Item[]) => {
				sending = undefined;
				if (list === lists && !gone()) {
					older = older.slice(0, start);
					client.socket.write(`${json.line({ event: "conversation.older", id, earlier: older.length }, part)}\n`);
					if (older.length === 0) { olderJSON = new ItemJSON<Item>(); olderEntries = undefined; }
				}
				sendOlder();
			};
			const part = markPage(older.slice(start), olderEntries, olderShown);
			if (part instanceof Promise) void part.then(deliver).catch((error) => {
				sending = undefined;
				log("could not send older conversation entries", id, error instanceof Error ? error.message : "");
			});
			else deliver(part);
		});
	};
	const pushView = (shown: ConversationView, active: typeof watch, forceReset: boolean) => {
		if (watch !== active || client.subscriptions.get(id) !== subscription) return;
		// Entries never change once committed, so the app is only sent the ones it does not have yet.
		const index = forceReset || lastSent === undefined ? -1 : shown.entries.findIndex((entry) => entry.id === lastSent);
		const reset = index === -1;
		const fresh = reset ? shown.entries : shown.entries.slice(index + 1);
		if (shown.entries.length > 0 || forceReset) lastSent = shown.entries.at(-1)?.id;
		const items = fresh.map(itemOf).filter((item) => item !== undefined);
		const state = stateOf(shown, library.conversations[String(id)]);
		const entries = entriesById(fresh);
		const split = reset && newestFirst;
		const json = split ? new ItemJSON<Item>() : undefined;
		const resetList = () => { below = shown.before; lists++; };
		if (outside === undefined) {
			if (reset) resetList();
			if (json !== undefined) olderJSON = json;
		}
		const start = json === undefined ? 0 : partStart(items, json.size, FIRST_BYTES, FIRST_COUNT);
		const rest = split && !tail ? items.slice(0, start) : [];
		const oldest = split && tail && start > 0 ? items[start - 1]!.id as unknown as EntryRecord["id"] : shown.before;
		const deliver = (page: Item[]) => {
			if (watch !== active || client.subscriptions.get(id) !== subscription) return;
			if (reset && outside !== undefined) resetList();
			if (json === undefined) {
				send(client, { event: "conversation", id, reset, items: page, state });
				return;
			}
			below = oldest;
			olderJSON = json;
			older = rest;
			olderEntries = rest.length > 0 ? entries : undefined;
			olderShown = Number(shown.conversation.id);
			if (!client.socket.destroyed) client.socket.write(`${json.line({ event: "conversation", id, reset, state, earlier: rest.length, more: below !== undefined }, page)}\n`);
			sendOlder();
		};
		const page = markPage(split ? items.slice(start) : items, entries, Number(shown.conversation.id));
		if (page instanceof Promise) return page.then(deliver);
		deliver(page);
	};
	// Only a page that actually waits needs ordering. Capture the view now, not after a preceding page settles.
	let pushing: Promise<void> | undefined;
	const push = (forceReset = false): void | Promise<void> => {
		const shown = view, active = watch;
		if (shown === undefined) return;
		const run = () => pushView(shown, active, forceReset);
		const sent = pushing === undefined ? run() : pushing.then(run, run);
		if (sent === undefined) return;
		const done = sent.finally(() => { if (pushing === done) pushing = undefined; });
		return pushing = done;
	};
	/**
	 * Sends the app the part of entries just before the oldest it was sent, as `conversation.older`, and says whether any
	 * are older still. Nothing while the list's own parts are still going, or while a part is being read already.
	 */
	const readOlder = async (): Promise<{ more: boolean }> => {
		if (older.length > 0 || sending !== undefined) return { more: true };
		if (reading !== undefined) {
			await reading.catch(() => {});
			return { more: below !== undefined };
		}
		const from = below;
		const conv = source;
		if (from === undefined || conv === undefined) return { more: false };
		const list = lists;
		const json = new ItemJSON<Item>();
		const entries = new Map<number, EntryRecord>();
		const read = olderPart(
			(cursor) => conv.entries({ maxEntryId: from, order: "descending" }, 100, cursor as never, context),
			(entry) => {
				const item = itemOf(entry);
				if (item !== undefined) entries.set(item.id, entry);
				return item;
			},
			json.size,
			OLDER_BYTES,
		);
		reading = read;
		try {
			const part = await read;
			const current = () => list === lists && client.subscriptions.get(id) === subscription;
			// Started over meanwhile, or closed: the new list says what is older than it.
			if (!current()) return { more: below !== undefined };
			const marked = markPage(part.items, entries, Number(conv.id));
			let items: Item[];
			if (marked instanceof Promise) {
				reading = marked;
				items = await marked;
				if (!current()) return { more: below !== undefined };
			} else items = marked;
			below = part.next;
			const more = below !== undefined;
			for (const item of items) oldestRead = Math.min(oldestRead ?? item.id, item.id);
			if (!client.socket.destroyed) client.socket.write(`${json.line({ event: "conversation.older", id, earlier: 0, more }, items)}\n`);
			return { more };
		} finally {
			reading = undefined;
		}
	};
	let following: Promise<void>;
	const attach = async () => {
		const conv = await conversation(id);
		if (client.subscriptions.get(id) !== subscription || client.socket.destroyed) return;
		if (client.device !== undefined && isLegacySideChat(library.conversations[String(chatOf(conv.id))])) throw new Error(UNKNOWN_DEVICE_CONVERSATION);
		if (watch !== undefined && view?.conversation.id === conv.id) return;
		const next = await conv.watch(context, { min: 300, max: 600 });
		// A feature's own documents are not part of the view; the task list is loaded here so the first state carries it.
		try {
			await preparePlan(conv.id as unknown as number);
		} catch (error) {
			await next.stop();
			throw error;
		}
		if (client.subscriptions.get(id) !== subscription || client.socket.destroyed) {
			await next.stop();
			return;
		}
		const previous = watch;
		watch = next;
		view = next.value;
		source = conv;
		lastSent = undefined;
		oldestRead = undefined;
		if (outside !== undefined) {
			// Invalidate the old version's pages before the new version can wait on its marks.
			pushing = undefined;
			lists++;
			below = undefined;
			older = [];
			olderEntries = undefined;
		}
		const sent = push();
		if (sent !== undefined) await sent;
		if (client.subscriptions.get(id) === subscription) next.start(async (call) => {
			if (call.kind !== "value" || watch !== next) return;
			view = call.value;
			const sent = push();
			if (sent !== undefined) await sent;
		});
		await previous?.stop();
	};
	// One at a time, so two quick changes of version never leave two watches.
	const follow = () => (following = following.then(attach).catch((error) => log("could not follow conversation", id, error instanceof Error ? error.message : "")));
	const subscription: Subscription = { push: () => {
		const sent = push();
		if (sent !== undefined) void sent.catch((error) => log("could not send conversation", id, error instanceof Error ? error.message : ""));
	}, stop: async () => watch?.stop(), follow, older: readOlder };
	// Reserve before the first lookup so Close can cancel even an Open that has not found its conversation yet.
	client.subscriptions.set(id, subscription);
	try {
		following = attach();
		await following;
	} catch (error) {
		if (client.subscriptions.get(id) === subscription) client.subscriptions.delete(id);
		throw error;
	}
}

/**
 * Whether local connection `client` is sent the slots teams add to an entry as they are (#1485): only the app's own
 * (`mayAnswer`). Asked once a connection, and only when an entry holding a slot is about to be sent to it, so that no
 * open or export of anything else waits on the app check; `known` is undefined until it answers, and what cannot be
 * told is no.
 */
const slotVerdicts = new WeakMap<Client, { known?: boolean; asked: Promise<boolean> }>();

function slotVerdict(client: Client): { known?: boolean; asked: Promise<boolean> } {
	const found = slotVerdicts.get(client);
	if (found !== undefined) return found;
	const verdict: { known?: boolean; asked: Promise<boolean> } = { asked: Promise.resolve(false) };
	verdict.asked = mayAnswer(client).then(
		(answer) => (verdict.known = answer.allowed === true),
		() => (verdict.known = false),
	);
	slotVerdicts.set(client, verdict);
	return verdict;
}

/**
 * Item `item` as local connection `client` is sent it now: whole where it holds no slot teams add, or the connection is
 * known to be the app's; else without them (`withoutEntryParts`), failing closed while the app check is still asked, and
 * `asking` is told of that check.
 */
function slotsFor<T extends object>(client: Client, item: T, asking?: (asked: Promise<boolean>) => void): T {
	const without = withoutEntryParts(item);
	if (without === item) return item;
	const verdict = slotVerdict(client);
	if (verdict.known === true) return item;
	if (verdict.known === undefined) asking?.(verdict.asked);
	return without;
}

/**
 * The items of an export as `client` is given them, in place (#1485): the slots teams add only to the app's own
 * connection, as the feeds have them (`slotsFor`), its check waited for here only where an item holds one; never to a
 * device's session, whose answer no projection reads, nor to a request with no connection.
 */
async function exportedItems(client: Client | undefined, items: Item[]): Promise<void> {
	if (!items.some((item) => withoutEntryParts(item) !== item)) return;
	const whole = client !== undefined && client.device === undefined && (await slotVerdict(client).asked);
	if (whole) return;
	for (let at = 0; at < items.length; at++) items[at] = withoutEntryParts(items[at]!);
}

/** The most characters of entries one search from a paired device looks at, masked or not: masked all, some 0.3 s. */
export const SEARCH_MASKED_CHARS = 64 * 1024 * 1024;

export const conversationRequests: Record<string, (params: Params, client: Client) => Promise<unknown>> = {
	/**
	 * `{ id, newestFirst?, tail? }`: send the app the conversation, and keep sending it as it changes. With `newestFirst`,
	 * a long one comes in parts, the newest first (`subscribe`); an app that does not ask gets it in one event. With
	 * `tail`, only the newest part comes, and the rest when asked (#618).
	 */
	"conversation.open": async (params, client) => {
		const { id, newestFirst, tail } = params;
		if (typeof id !== "number") throw new Error(`Unknown conversation: ${repeated(id)}`);
		if (newestFirst !== undefined && typeof newestFirst !== "boolean") throw new Error("newestFirst must be true or false");
		if (tail !== undefined && typeof tail !== "boolean") throw new Error("tail must be true or false");
		await subscribe(client, id, newestFirst === true || tail === true, tail === true);
		return {};
	},
	/**
	 * `{ id }`: send the app, as a `conversation.older` event, the part of the conversation just before the oldest entry
	 * it was sent since it opened it, and answer `{ more }`, whether there are older entries still (#440). The app asks
	 * when the person scrolls up to the top of what it has.
	 */
	"conversation.older": async (params, client) => {
		const subscription = client.subscriptions.get(params.id as number);
		if (subscription === undefined) throw new Error("That conversation is not open");
		return subscription.older();
	},
	"conversation.close": async (params, client) => {
		const subscription = client.subscriptions.get(params.id as number);
		client.subscriptions.delete(params.id as number);
		await subscription?.stop();
		return {};
	},
	/**
	 * `{ query }`: the entries whose text holds it, newest first, at most 40, each with a snippet around it. From a paired
	 * device, matched and cut on the text as the device is sent it, masked (`maskKeys`, devices.ts, #894): matched on the
	 * text as it is, whether a query finds an entry would tell a phone what its copy hides, a character a query. An entry
	 * whose text, as it is, does not hold the query cannot hold it masked, but for a query with a mark's characters in it,
	 * so only the others are masked; and one search looks at most at SEARCH_MASKED_CHARS of entries' text, counted
	 * whether masked or not, then ends with what it found: where it ends depends on how long the entries are, never on what they hold.
	 */
	search: async (params, client) => {
		const query = text(params, "query").trim().toLowerCase();
		if (query.length < 2) return { results: [] };
		const device = (client as Client | undefined)?.device !== undefined;
		// A query that can meet a mark: in it, or inside one.
		const meetsMark = [...`${KEY_HIDDEN}${SECRET_HIDDEN}`].some((character) => !/[a-z ]/.test(character) && query.includes(character)) || KEY_HIDDEN.includes(query);
		let masked = 0;
		const results: { conversationId: number; title: string; entryId: number; role: string; snippet: string; archived: boolean; chat: boolean }[] = [];
		// Archived conversations are searched too: finding something again is what they are kept for.
		const ids = Object.entries(library.conversations)
			// No side chat is searched, including legacy rows in the Mac's Archive (docs/projects.md 6.7).
			.filter(([, meta]) => !isDeleted(meta) && meta.parent === undefined && meta.sideChat === undefined)
			.sort(([, x], [, y]) => y.updatedAt - x.updatedAt)
			.map(([id]) => Number(id));
		for (const id of ids) {
			// A chat is searched as it is shown: its version shown.
			const conv = await conversation(id).catch(() => undefined);
			if (conv === undefined) continue;
			let cursor: unknown;
			// Newest first, at most 2,000 entries of each conversation.
			for (let page = 0; page < 10 && results.length < 40; page++) {
				const batch = await conv.entries({ order: "descending" }, 200, cursor as never, context);
				for (const entry of batch.items) {
					const message = entry.model?.[0] as { role?: string; content?: unknown } | undefined;
					if (message?.role !== "user" && message?.role !== "assistant") continue;
					let body = textOf(message.content, false);
					if (device) {
						// Every entry looked at counts, masked or not, so that where the search stops says nothing of the text.
						masked += body.length;
						if (masked > SEARCH_MASKED_CHARS) break;
						if (!meetsMark && !body.toLowerCase().includes(query)) continue;
						body = maskKeys(body);
					}
					const at = body.toLowerCase().indexOf(query);
					if (at === -1) continue;
					const start = Math.max(0, at - 40);
					const snippet = (start > 0 ? "…" : "") + body.slice(start, at + query.length + 80).replace(/\s+/g, " ") + (at + query.length + 80 < body.length ? "…" : "");
					results.push({ conversationId: id, title: library.conversations[String(id)]?.title ?? "", entryId: entry.id as unknown as number, role: message.role, snippet, archived: isArchived(library.conversations[String(id)]), chat: isChat(library.conversations[String(id)]) });
					if (results.length >= 40) break;
				}
				cursor = (batch as { next?: unknown }).next;
				if (cursor === undefined || masked > SEARCH_MASKED_CHARS) break;
			}
			if (results.length >= 40 || masked > SEARCH_MASKED_CHARS) break;
		}
		return { results };
	},
	/** One picture of an entry: a screenshot in a tool result, or a picture the person attached to a message. */
	"conversation.image": async (params) => {
		const conv = await conversation(params.id);
		const entryId = params.entryId;
		if (typeof entryId !== "number") throw new Error("entryId must be a number");
		const page = await conv.entries({ minEntryId: entryId as never, maxEntryId: entryId as never }, 1, undefined, context);
		const message = page.items[0]?.model?.[0] as { content?: unknown } | undefined;
		const image = imagesOf(message?.content)[typeof params.index === "number" ? params.index : 0];
		if (image === undefined) throw new Error("That entry has no such picture");
		return image;
	},
	"conversation.export": async (params, client) => {
		const conv = await conversation(params.id);
		const meta = library.conversations[String(chatOf(conv.id))];
		if (client.device !== undefined && isLegacySideChat(meta)) throw new Error(UNKNOWN_DEVICE_CONVERSATION);
		const items: Item[] = [];
		/** How each Needs you item this conversation put was ended (the wake kind `answer`), where a wake tells it. */
		const answered = new Map<string, { label: string; ended: string }>();
		let cursor: unknown;
		for (;;) {
			const batch = await conv.entries({ order: "ascending" }, 500, cursor as never, context);
			for (const entry of batch.items) {
				if (entry.kind === WAKE_ENTRY) {
					for (const answer of answeredNeeds(entry.data)) {
						const label = wakeLabel(entry.data, answer.need);
						if (label !== undefined) answered.set(answer.need, { label, ended: answer.ended });
					}
				}
				const item = toItem(entry);
				if (item !== undefined) items.push(item);
			}
			cursor = (batch as { next?: unknown }).next;
			if (cursor === undefined || batch.items.length === 0) break;
		}
		await exportedItems(client, items);
		if (params.format === "json") return { text: JSON.stringify({ title: meta?.title ?? "", agent: agentOf(meta, agents)?.name ?? null, chat: isChat(meta), exportedAt: new Date().toISOString(), items }, null, 2) };
		const agentName = agentOf(meta, agents)?.name ?? "Assistant";
		const fence = "```";
		const clip = (value: string) => (value.length > 4000 ? `${value.slice(0, 4000)}\n… (${value.length - 4000} more characters)` : value);
		const results = new Map(items.flatMap((item) => (item.kind === "tool" ? [[item.callId, item] as const] : [])));
		// The changes made in this conversation (3.12), for each call's line; a change the person allowed has no
		// call of its own, so its line rides on the request that asked for it. The needs still waiting (3.9).
		const changes = new Map(linesOf(conv.id).map((line) => [line.id, line]));
		const waiting = new Map(storedNeeds().map((need) => [need.id, need]));
		/** A call's change, as one quiet line: its summary, and that it was undone (3.12). */
		const changeLine = (id: unknown): string | null => {
			if (typeof id !== "number") return null;
			const change = changes.get(id);
			return change === undefined ? null : `${change.summary}${change.undone ? " (undone)" : ""}`;
		};
		/** The line of the change allowing the request `id` made, where it made one. */
		const allowedLine = (id: string): string | null => {
			const made = [...changes.values()].find((change) => change.need === id);
			return made === undefined ? null : `${made.summary}${made.undone ? " (undone)" : ""}`;
		};
		/** A call's reach request or proposed rule, as one line with its outcome (3.9, 7.2). */
		const needLine = (id: unknown): string | null => {
			if (typeof id !== "string") return null;
			const told = answered.get(id);
			if (told !== undefined) return `${told.label} ${told.ended}`;
			const need = waiting.get(id);
			if (need === undefined) return "a request that no longer waits for you";
			const label = need.kind === "rule" ? `the proposed rule “${need.text}”` : need.kind === "reach" ? `the request “${need.change.summary}”` : need.kind === "limit" ? "a start the project's limit stopped" : `the question “${need.question}”`;
			return `${label} waits for you`;
		};
		const lines: string[] = [`# ${meta?.title || "Conversation"}`, ""];
		for (const item of items) {
			if (item.kind === "user") {
				lines.push("## You", "", item.text, "");
				const attached = describeAttachments(item.attachments, item.images);
				if (attached !== undefined) lines.push(`*${attached}*`, "");
			} else if (item.kind === "marker") lines.push(`*${item.text}*`, "");
			else if (item.kind === "setup") {
				// Its start is left out once its end is there, as the conversation shows it.
				const run = item.details.run;
				const ended = item.details.status === "running" && items.some((other) => other.kind === "setup" && other.details.run === run && other.details.status !== "running");
				if (!ended) lines.push(setupMarkdown(item.details), "");
			}
			else if (item.kind === "assistant") {
				lines.push(`## ${agentName}${item.stop === "aborted" || item.stop === "error" ? " (interrupted)" : ""}`, "");
				if (item.text !== "") lines.push(item.text, "");
				for (const call of item.toolCalls) {
					const result = results.get(call.callId);
					lines.push(`**Tool: ${call.name}**`, "");
					if ((result?.details as { allowedByEverything?: unknown } | null)?.allowedByEverything === true) lines.push("*Allowed by Allow everything.*", "");
					lines.push(`${fence}json`, JSON.stringify(call.arguments, null, 2), fence, "");
					if (result !== undefined) lines.push(result.isError ? "Result (error):" : "Result:", "", fence, clip(result.text), fence, "");
					// The quiet line for what the call changed, and the one line for what it asked (3.12, 7.2).
					const details = (result?.details ?? null) as { change?: unknown; need?: unknown } | null;
					const changed = changeLine(details?.change);
					if (changed !== null) lines.push(`*${changed}*`, "");
					const asked = needLine(details?.need);
					if (asked !== null) lines.push(`*${asked}*`, "");
					// What allowing the request made, when it made something: its line, with its Undo's mark.
					if (typeof details?.need === "string") {
						const allowed = allowedLine(details.need);
						if (allowed !== null) lines.push(`*${allowed}*`, "");
					}
				}
			}
		}
		return { text: lines.join("\n") };
	},
};
