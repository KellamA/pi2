// Hold only the first conversation lookup, so a Close can finish before Open gets its conversation (#1495).
import assert from "node:assert/strict";
import type { Conversation } from "@earendil-works/pi-durable";
import { wireConversationEvents } from "../src/conversationevents.ts";

export function holdFirstConversationLookup(id: number) {
	let fetchingFirst!: () => void;
	const fetching = new Promise<void>((resolve) => { fetchingFirst = resolve; });
	let release!: () => void;
	const ready = new Promise<void>((resolve) => { release = resolve; });
	let lookups = 0;
	let watches = 0;
	wireConversationEvents({
		conversation: async (given) => {
			assert.equal(given, id);
			if (++lookups === 1) {
				fetchingFirst();
				await ready;
			}
			return {
				id,
				watch: async () => {
					watches++;
					return { value: { conversation: { id }, docs: {}, entries: [] }, start: () => {}, stop: async () => {} };
				},
			} as unknown as Conversation;
		},
		host: { features: [] } as never, context: {} as never, providers: {} as never,
		log: (...parts) => assert.fail(parts.join(" ")), followedModel: () => undefined, chatWeb: () => false,
	});
	return { fetching, release, watches: () => watches };
}
