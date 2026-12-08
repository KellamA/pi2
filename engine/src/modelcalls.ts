// Provider IDs are wire identifiers, not receipts for work pi² has done.
import { randomUUID } from "node:crypto";
import type { AnyModel, AssistantMessage, Message, StreamOptions, ToolCall } from "@earendil-works/pi-ai";

type StoredCall = ToolCall & { pi2ProviderId?: string };

/** Runs before pi durable commits the assistant entry and makes its tool tasks. A resumed task reads that same entry. */
export function identifyModelCalls(message: AssistantMessage): void {
	if (message.stopReason !== "toolUse") return;
	for (const call of message.content) {
		if (call.type !== "toolCall") continue;
		const stored: StoredCall = call;
		stored.pi2ProviderId = call.id ?? "";
		call.id = `call_${randomUUID().replaceAll("-", "")}`;
	}
}

/** Replay good wire IDs, but keep the new IDs for missing or repeated ones. Do not change the stored messages. */
export function replayModelCalls(messages: readonly Message[]): readonly Message[] {
	const used = new Set<string>();
	const aliases = new Map<string, string>();
	for (const message of messages) {
		if (message.role === "toolResult") used.add(message.toolCallId);
		if (message.role !== "assistant") continue;
		for (const part of message.content) if (part.type === "toolCall") used.add(part.id);
	}
	return messages.map((message) => {
		if (message.role === "toolResult") {
			const id = aliases.get(message.toolCallId);
			return id === undefined ? message : { ...message, toolCallId: id };
		}
		if (message.role !== "assistant") return message;
		const content = message.content.map((part) => {
			if (part.type !== "toolCall") return part;
			const { pi2ProviderId: id, ...call } = part as StoredCall;
			if (id === undefined) return part;
			if (id.trim() === "" || used.has(id)) return call;
			used.add(id);
			aliases.set(call.id, id);
			return { ...call, id };
		});
		return { ...message, content };
	});
}

/**
 * pi-ai falls back from an unseen stream index to the ID, which would join two distinct calls before the response
 * hook can identify them. A Chat Completions delta with its own index needs no ID to find the rest of its arguments.
 */
function separateIndexedCalls(options: StreamOptions | undefined): StreamOptions {
	const indexes = new Map<string, number>();
	return {
		...options,
		onProviderStreamEvent: async (value, model) => {
			await options?.onProviderStreamEvent?.(value, model);
			const chunk = value as { choices?: { delta?: { tool_calls?: { index?: number; id?: string }[] } }[] } | null;
			const calls = chunk?.choices?.[0]?.delta?.tool_calls;
			if (!Array.isArray(calls)) return;
			for (const call of calls) {
				if (typeof call?.index !== "number" || typeof call.id !== "string" || call.id === "") continue;
				const earlier = indexes.get(call.id);
				if (earlier === undefined) indexes.set(call.id, call.index);
				else if (earlier !== call.index) delete call.id;
			}
		},
	};
}

/** At the stream boundary, before the Chat Completions parser can lose indexed calls. */
export function separateStreamingCalls<T extends object>(models: T): T {
	return new Proxy(models, {
		get(target, key) {
			const value = Reflect.get(target, key, target);
			if (typeof value !== "function") return value;
			const original = value.bind(target);
			if (key !== "streamSimple") return original;
			return (model: AnyModel, context: unknown, options?: StreamOptions) => original(model, context,
				model.api === "openai-completions" ? separateIndexedCalls(options) : options);
		},
	});
}
