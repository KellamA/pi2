// The engine's daily model refresh. No timer starts until main hands it the running Providers.

import type { Providers, RefreshResult } from "./providers.ts";

const DAY = 24 * 60 * 60 * 1000;

type DailyRefreshOptions = {
	signal?: AbortSignal;
	clock?: () => number;
	/** Schedules one callback and returns a function that takes it off the clock. */
	setTimer?: (callback: () => void, delay: number) => () => void;
	log: (line: string) => void;
	onRefreshed?: (result: RefreshResult) => void | Promise<void>;
};

/** Refresh at start, then a day after the last round began. A late timer starts a new day, not a backlog. */
export function startDailyRefresh(providers: Pick<Providers, "refreshStored">, options: DailyRefreshOptions): () => void {
	const clock = options.clock ?? Date.now;
	const setTimer = options.setTimer ?? ((callback, delay) => {
		const timer = setTimeout(callback, delay);
		timer.unref();
		return () => clearTimeout(timer);
	});
	const stop = new AbortController();
	const signal = options.signal === undefined ? stop.signal : AbortSignal.any([stop.signal, options.signal]);
	let cancel: (() => void) | undefined;
	let due = clock();
	const wake = () => {
		if (signal.aborted) return;
		const now = clock();
		if (now < due) {
			cancel = setTimer(wake, due - now);
			return;
		}
		due = now + DAY;
		void run();
	};
	async function log(line: string): Promise<void> {
		try { await options.log(line); } catch { /* A report must not stop the next round. */ }
	}
	async function run() {
		try {
			const result = await providers.refreshStored(signal);
			if (signal.aborted) return;
			for (const provider of result.providers) {
				if (signal.aborted) return;
				if (provider.outcome === "failed") await log(`refreshing ${provider.id}'s list of models failed: ${provider.why}`);
			}
			if (!signal.aborted) await options.onRefreshed?.(result);
		} catch {
			if (!signal.aborted) await log("pi² could not finish refreshing the providers' lists of models.");
		} finally {
			if (!signal.aborted) cancel = setTimer(wake, Math.max(0, due - clock()));
		}
	}
	wake();
	return () => {
		stop.abort();
		cancel?.();
	};
}
