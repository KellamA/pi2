// What the relay counts by address (docs/iphone.md 6.6): every connection to /v1, and registrations. The address is
// held only as a keyed hash, with a key that changes daily, for the day: each object is named by that hash, and keeps
// only the counts of the address's connections in the last hour (in a few writes a minute at most, never one for each)
// and the times of the day's registrations, each removed once it has aged out.
//
// An address is counted by the group it belongs to: an IPv4 address whole, an IPv6 address by its /64, since a home or
// a phone network is given a whole /64 and can use any address in it, and an IPv4-mapped IPv6 address as the IPv4
// address it is. Each of the two tunnelling ranges, 6to4 and Teredo, is one group, whatever address in it: any network
// may announce them, so whoever Cloudflare routes them to can complete connections as any address in them, and their
// addresses say nothing of who connects. An IPv6 address is counted again, more loosely, by its block, the /48 it is in:
// a home or a site given a /56 or a /48 has 256 or 65,536 /64s, each with a count of its own, and the block's count
// keeps that from multiplying its limits by as much (README.md, "What it decides").

import { DurableObject } from "cloudflare:workers";
import { hex, utf8 } from "./bytes.ts";
import { hmac } from "./crypto.ts";
import type { Env } from "./settings.ts";

export const REGISTRATIONS_AN_HOUR = 5;
export const REGISTRATIONS_A_DAY = 20;
/**
 * Connections to /v1 from one address (README.md, "What it decides"): a fence against one address opening thousands,
 * not a budget. A household's Mac and phones all coming back after its network dropped make a few dozen in a minute,
 * each end's backoff then bringing it back about once a minute at most.
 */
export const CONNECTIONS_A_MINUTE = 120;
export const CONNECTIONS_AN_HOUR = 1_200;
/**
 * The same for an IPv6 address's block, its /48, all its /64s together: four times a /64's registrations and ten times
 * its connections. A /64 alone can never reach them, so a household meets its own /64's limits first, and no one
 * customer of a network that hands out /64s from a shared /48 (a phone network, an ISP giving each home a /60) can use
 * them up for the rest. Registrations come from Macs, not phones, and cost a pending pairing's storage, so their factor
 * is the smaller; connections cost little, and many phones of a carrier may share a /48, so theirs is loose.
 */
export const BLOCK_REGISTRATIONS_AN_HOUR = 4 * REGISTRATIONS_AN_HOUR;
export const BLOCK_REGISTRATIONS_A_DAY = 4 * REGISTRATIONS_A_DAY;
export const BLOCK_CONNECTIONS_A_MINUTE = 10 * CONNECTIONS_A_MINUTE;
export const BLOCK_CONNECTIONS_AN_HOUR = 10 * CONNECTIONS_AN_HOUR;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

type Limits = { registrationsAnHour: number; registrationsADay: number; connectionsAMinute: number; connectionsAnHour: number };
const GROUP: Limits = {
	registrationsAnHour: REGISTRATIONS_AN_HOUR,
	registrationsADay: REGISTRATIONS_A_DAY,
	connectionsAMinute: CONNECTIONS_A_MINUTE,
	connectionsAnHour: CONNECTIONS_AN_HOUR,
};
const BLOCK: Limits = {
	registrationsAnHour: BLOCK_REGISTRATIONS_AN_HOUR,
	registrationsADay: BLOCK_REGISTRATIONS_A_DAY,
	connectionsAMinute: BLOCK_CONNECTIONS_A_MINUTE,
	connectionsAnHour: BLOCK_CONNECTIONS_AN_HOUR,
};

/**
 * Whether a connection is taken; if not, until when it is refused, for which limit, and by which count: the address's
 * own group's, or its block's.
 */
export type Admission = { pass: true } | Refusal;
type Refusal = { pass: false; until: number; limit: "connections" | "registrations"; by: "group" | "block" };

/** A block's answer to its /64: taken, with the time it counted it at, which `giveBackBlock` names; or refused. */
export type BlockAdmission = { pass: true; at: number } | Refusal;

/** What an address is counted by: its group (`addressGroup`), and for an IPv6 address its block, else null. */
export type Counted = { group: string; block: string | null };

/**
 * The names of the objects of an address's group and block today: HMAC-SHA256 of each (`addressCounted`), keyed with a
 * key made from the deployment's `ADDRESS_KEY` and the date, so the names change every day and cannot be worked back to
 * an address without that key. A group and a block never hash the same text: a block is written with `::/48`, a /64
 * with `::/64`, an IPv4 address with neither.
 */
export async function addressNames(addressKey: string, counted: Counted, now: number): Promise<{ group: string; block: string | null }> {
	const day = new Date(now).toISOString().slice(0, 10);
	const dayKey = await hmac(utf8(addressKey), utf8(`pi2-address\0${day}`));
	const name = async (text: string) => hex(await hmac(dayKey, utf8(text)));
	return { group: await name(counted.group), block: counted.block === null ? null : await name(counted.block) };
}

/** The name of the object of one group or block today, as `addressNames` makes it. */
export async function addressName(addressKey: string, group: string, now: number): Promise<string> {
	return (await addressNames(addressKey, { group, block: null }, now)).group;
}

/** The group an address is counted in (`addressCounted`), or null. */
export function addressGroup(text: string | null): string | null {
	return addressCounted(text)?.group ?? null;
}

/**
 * What an address is counted by, from `CF-Connecting-IP` as Cloudflare gives it. Its group: an IPv4 address as itself
 * (`192.0.2.1`), an IPv6 address as its /64 (`2001:db8:1:2::/64`), an IPv4-mapped IPv6 address (`::ffff:192.0.2.1`) as
 * the IPv4 address it is, and every 6to4 address as one group (`2002::/16`) and every Teredo address as another
 * (`2001::/32`). Its block: for an IPv6 address counted by its /64, its /48 (`2001:db8:1::/48`); else none, since an
 * IPv4 address is one place already, and a tunnelling range is one count already.
 * Read strictly, by hand: anything else, a missing header among it, is null, and the relay takes nothing from it.
 */
export function addressCounted(text: string | null): Counted | null {
	if (text === null || text.length > 100) return null;
	const v4 = readIPv4(text);
	if (v4 !== null) return { group: v4.join("."), block: null };
	const v6 = readIPv6(text);
	if (v6 === null) return null;
	// ::ffff:0:0/96, an IPv4 address written as IPv6.
	if (v6.slice(0, 5).every((group) => group === 0) && v6[5] === 0xffff) return { group: quad(v6[6], v6[7]), block: null };
	// 2002::/16, 6to4 (RFC 3056), and 2001::/32, Teredo (RFC 4380): one shared count each. Both carry an IPv4 address
	// (6to4 its next 32 bits, Teredo its last 32 inverted), but any network may announce either range as a relay, and
	// whichever one Cloudflare's traffic to it reaches can complete connections from any address in it: counted as the
	// IPv4 address it carries, such a network could use up any chosen IPv4 address's limits; counted by /64, it could
	// make as many /64s as it liked. One count for each range bounds what it can take to that count. No real client
	// needs more: a host with either address has IPv4 too, which both tunnel over, and RFC 6724's default policy
	// prefers IPv4 over both, so it reaches the relay over IPv4.
	if (v6[0] === 0x2002) return { group: SIX_TO_FOUR, block: null };
	if (v6[0] === 0x2001 && v6[1] === 0) return { group: TEREDO, block: null };
	const prefix = (length: number) =>
		v6
			.slice(0, length)
			.map((group) => group.toString(16))
			.join(":");
	return { group: `${prefix(4)}::/64`, block: `${prefix(3)}::/48` };
}

/**
 * The groups of the two tunnelling ranges, written as no /64, /48 or IPv4 address is: each counted against one address's
 * limits, all its addresses together.
 */
export const SIX_TO_FOUR = "2002::/16";
export const TEREDO = "2001::/32";

/** An IPv4 address from two 16-bit groups. */
function quad(high: number, low: number): string {
	return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
}

/** A dotted quad of four decimal numbers up to 255, with no leading zero (which some readers take for octal). */
function readIPv4(text: string): number[] | null {
	const parts = text.split(".");
	if (parts.length !== 4) return null;
	const out: number[] = [];
	for (const part of parts) {
		if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
		const value = Number(part);
		if (value > 255) return null;
		out.push(value);
	}
	return out;
}

/**
 * The eight 16-bit groups of an IPv6 address in any spelling RFC 4291 allows: groups of one to four hex digits in either
 * case, one `::` for a run of zero groups, the last 32 bits as a dotted quad. A zone id (`%en0`), which names an
 * interface on the sender's own host and nothing the relay could count by, is taken off.
 */
function readIPv6(text: string): number[] | null {
	const percent = text.indexOf("%");
	const address = percent === -1 ? text : text.slice(0, percent);
	if (percent !== -1 && !/^[A-Za-z0-9._~-]{1,64}$/.test(text.slice(percent + 1))) return null;
	const halves = address.split("::");
	if (halves.length > 2) return null;
	const head = readGroups(halves[0], halves.length === 1);
	const tail = halves.length === 2 ? readGroups(halves[1], true) : [];
	if (head === null || tail === null) return null;
	if (halves.length === 1) return head.length === 8 ? head : null;
	// `::` stands for one zero group at least.
	if (head.length + tail.length > 7) return null;
	return [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}

/** Groups separated by single colons, the last of which may be a dotted quad if `last` (it ends the address). */
function readGroups(text: string, last: boolean): number[] | null {
	if (text === "") return [];
	const parts = text.split(":");
	const out: number[] = [];
	for (const [index, part] of parts.entries()) {
		if (last && index === parts.length - 1 && part.includes(".")) {
			const v4 = readIPv4(part);
			if (v4 === null) return null;
			out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
		} else {
			if (!/^[0-9A-Fa-f]{1,4}$/.test(part)) return null;
			out.push(Number.parseInt(part, 16));
		}
	}
	return out;
}

/**
 * The stored mark of a minute's connections: what the object found stored when it last loaded (`base`), and on top of it
 * the connections since, as themselves while one or two, then the next power of two; at most the minute's limit. Built
 * on the passes since the last load, never on a mark, so a mark stays at most twice what passed however often the
 * object leaves memory: by induction, base ≤ 2 × what passed before it, and the ladder ≤ 2 × what passed since.
 */
/** The next midnight UTC after `now`, when the day's key, and so every address's object, changes. */
function nextMidnight(now: number): number {
	return (Math.floor(now / DAY) + 1) * DAY;
}

function markFor(count: number, base: number, limit: number): number {
	const since = count - base;
	return Math.min(limit, base + (since <= 2 ? since : 2 ** Math.ceil(Math.log2(since))));
}

/**
 * One object for each group (an IPv4 address, an IPv6 /64, a tunnelling range) and each block (an IPv6 /48) that
 * connects today, named by `addressNames`. A group's object counts against `GROUP`'s limits and, for an IPv6 address, asks its block's object,
 * which counts against `BLOCK`'s; a block's object asks no other.
 */
export class Address extends DurableObject<Env> {
	/**
	 * Connections counted in each clock minute of the last hour, by the minute's number. They are kept in storage too,
	 * since an object with nothing to do leaves memory after some seconds, which an address could otherwise bring about
	 * to start afresh. What is stored is a mark at or above the count, written before a connection passes it: what was
	 * stored when the object loaded, and on top of it the count since, itself for the first two, then 4, 8, 16 and each
	 * power of two up to the limit (`markFor`). So the minute's connections since a load cost at most eight writes however
	 * many they are (twelve for a block's); an object leaves memory only after some seconds with nothing to do, so a
	 * minute has a handful of loads at most. An object that left memory comes back counting at most twice what was made,
	 * however often it left, and nothing is ever counted below what passed.
	 */
	private minutes = new Map<number, number>();
	private marks = new Map<number, number>();
	/** Each minute's mark as it was stored when the object loaded: what `markFor` builds on. */
	private bases = new Map<number, number>();
	/** The times of the day's registrations, oldest first: those taken, and those still waiting on the block. */
	private times: number[] = [];
	/**
	 * The times among `times` of the registrations still waiting on the block, which is asked after they are counted here.
	 * Never stored: one the block then refuses would stay in storage, counted once the object loads again.
	 */
	private waiting: number[] = [];
	private loading: Promise<void> | null = null;

	private load(): Promise<void> {
		this.loading ??= (async () => {
			const stored = await this.ctx.storage.get<unknown>(["minutes", "times"]);
			for (const [minute, mark] of Object.entries((stored.get("minutes") as Record<string, number> | undefined) ?? {})) {
				this.minutes.set(Number(minute), mark);
				this.marks.set(Number(minute), mark);
				this.bases.set(Number(minute), mark);
			}
			this.times = (stored.get("times") as number[] | undefined) ?? [];
		})();
		return this.loading;
	}

	/**
	 * Counts a connection to /v1 from this group, and a registration if it is one, if they are within the limits; and
	 * then, for an IPv6 address, in its block's object, named `block`, which must take it too. A connection refused by
	 * either is counted by neither and writes nothing, so that people who share an address or a block get in as soon as
	 * there is room, and the block counts only what its /64s let through.
	 */
	async admit(registering: boolean, block: string | null = null): Promise<Admission> {
		const stub = block === null ? null : this.env.ADDRESSES.get(this.env.ADDRESSES.idFromName(block));
		const answer = await this.count(registering, GROUP, "group", stub);
		return answer.pass ? { pass: true } : answer;
	}

	/** Counts a connection, and a registration if it is one, against a block's limits: asked by its /64s' objects only. */
	async admitBlock(registering: boolean): Promise<BlockAdmission> {
		return this.count(registering, BLOCK, "block", null);
	}

	/**
	 * Takes back a connection, and a registration if it was one, that this block took `at` that time and its /64 then
	 * could not let through, its own write having failed: asked by that /64's object only. A registration's time is
	 * written again without it; a connection's mark stays, being at or above the count already.
	 */
	async giveBackBlock(registering: boolean, at: number): Promise<void> {
		await this.load();
		this.giveBack(Math.floor(at / MINUTE), registering, at);
		if (registering) await this.ctx.storage.put("times", this.storedTimes());
	}

	private async count(registering: boolean, limits: Limits, by: "group" | "block", block: DurableObjectStub<Address> | null): Promise<BlockAdmission> {
		await this.load();
		const now = Date.now();
		// The address's counts start afresh at midnight UTC, when its object's name changes (`addressNames`): no refusal
		// lasts past it, and none says it does (#1085).
		const midnight = nextMidnight(now);
		const refused = this.connectionsRefused(now, limits);
		if (refused !== null) return { pass: false, until: Math.min(refused, midnight), limit: "connections", by };
		this.times = this.times.filter((time) => now - time < DAY);
		if (registering) {
			const hour = this.times.filter((time) => now - time < HOUR);
			if (this.times.length >= limits.registrationsADay) return { pass: false, until: Math.min(this.times[0] + DAY, midnight), limit: "registrations", by };
			if (hour.length >= limits.registrationsAnHour) return { pass: false, until: Math.min(hour[0] + HOUR, midnight), limit: "registrations", by };
		}
		const minute = Math.floor(now / MINUTE);
		// Counted at once, so that the connections that come while the block is asked see this one; given back if the
		// block refuses it, or does not answer.
		this.minutes.set(minute, (this.minutes.get(minute) ?? 0) + 1);
		if (registering) this.times.push(now);
		// When the block took it, by its own clock: what it is told to give back if this object's write fails.
		let takenAt: number | null = null;
		if (block !== null) {
			let answer: BlockAdmission;
			if (registering) this.waiting.push(now);
			try {
				const result = await block.admitBlock(registering);
				answer = result.pass ? { pass: true, at: result.at } : { pass: false, until: result.until, limit: result.limit, by: result.by };
				// What the runtime keeps for an answer over RPC is let go when it is disposed, rather than left to the garbage
				// collector (which the runtime warns of).
				(result as Partial<Disposable>)[Symbol.dispose]?.();
			} catch (error) {
				this.giveBack(minute, registering, now);
				throw error;
			} finally {
				if (registering) removeOne(this.waiting, now);
			}
			if (!answer.pass) {
				this.giveBack(minute, registering, now);
				return answer;
			}
			takenAt = answer.at;
		}
		const writes: Record<string, unknown> = {};
		// The registrations taken, this one among them, and none still waiting on the block, which may yet refuse it.
		if (registering) writes.times = this.storedTimes();
		// The minute's count with any still waiting on the block: a mark at or above what passed.
		const count = this.minutes.get(minute) ?? 0;
		const marked = this.marks.get(minute);
		if (count > (marked ?? 0)) {
			this.marks.set(minute, markFor(count, this.bases.get(minute) ?? 0, limits.connectionsAMinute));
			this.forgetMarks();
			writes.minutes = Object.fromEntries(this.marks);
		}
		if (Object.keys(writes).length === 0) return { pass: true, at: now };
		try {
			// Written before the connection is let through, and the alarm that removes it all once it has aged out set with it
			// (moved only earlier, so a busy address does not set it again each time).
			const due = this.agedOut(now);
			const alarm = await this.ctx.storage.getAlarm();
			const moved = alarm === null || alarm > due;
			if (moved) writes.cleanupAt = due;
			// The alarm first, so that nothing is ever stored with no alarm to remove it.
			if (moved) await this.ctx.storage.setAlarm(due);
			await this.ctx.storage.put(writes);
		} catch (error) {
			// Not let through, so counted by neither: taken back here, and by the block, which took it already. Best effort:
			// a block that does not hear of it counts one connection more than passed, which only makes it stricter. The
			// minute's mark goes back to what is stored, so that the next connection writes its own.
			this.giveBack(minute, registering, now);
			if (marked === undefined) this.marks.delete(minute);
			else this.marks.set(minute, marked);
			if (block !== null && takenAt !== null) {
				try {
					await block.giveBackBlock(registering, takenAt);
				} catch {
					// Left counted.
				}
			}
			throw error;
		}
		return { pass: true, at: now };
	}

	/** Takes back a connection counted while its block was asked, which the block refused, or which was not let through. */
	private giveBack(minute: number, registering: boolean, now: number): void {
		const count = (this.minutes.get(minute) ?? 1) - 1;
		if (count > 0) this.minutes.set(minute, count);
		else this.minutes.delete(minute);
		if (registering) removeOne(this.times, now);
	}

	/** The registrations' times to store: those taken, without those still waiting on the block. */
	private storedTimes(): number[] {
		const waiting = [...this.waiting];
		return this.times.filter((time) => !removeOne(waiting, time));
	}

	/** When the oldest of what is kept has aged out: the newest minute an hour on, or the first registration a day on. */
	private agedOut(now: number): number {
		const due: number[] = [];
		if (this.minutes.size > 0) due.push((Math.max(...this.minutes.keys()) + 61) * MINUTE);
		if (this.times.length > 0) due.push(this.times[0] + DAY);
		return due.length > 0 ? Math.min(...due) : now + HOUR;
	}

	/** Forgets the marks, and what they were loaded as, of the minutes no longer counted. */
	private forgetMarks(): void {
		for (const marked of this.marks.keys()) if (!this.minutes.has(marked)) this.marks.delete(marked);
		for (const based of this.bases.keys()) if (!this.minutes.has(based)) this.bases.delete(based);
	}

	/** Forgets the minutes older than the hour. */
	private prune(now: number): void {
		const minute = Math.floor(now / MINUTE);
		for (const counted of this.minutes.keys()) if (counted <= minute - 60) this.minutes.delete(counted);
	}

	/** Null if a connection may be taken now; else when the next may be. */
	private connectionsRefused(now: number, limits: Limits): number | null {
		this.prune(now);
		const minute = Math.floor(now / MINUTE);
		if ((this.minutes.get(minute) ?? 0) >= limits.connectionsAMinute) return (minute + 1) * MINUTE;
		let hour = 0;
		for (const count of this.minutes.values()) hour += count;
		if (hour < limits.connectionsAnHour) return null;
		// Room comes back as the oldest minutes leave the hour.
		for (const [counted, count] of [...this.minutes].sort(([a], [b]) => a - b)) {
			hour -= count;
			if (hour < limits.connectionsAnHour) return (counted + 60) * MINUTE;
		}
		return (minute + 1) * MINUTE;
	}

	/**
	 * Removes what has aged out: the minutes older than the hour, the registrations older than the day; everything once
	 * nothing is left, and then the object keeps nothing. Otherwise it comes again when the rest will have aged out. An
	 * object of an earlier day, whose name no address hashes to any more, is emptied so too.
	 */
	async alarm(): Promise<void> {
		await this.load();
		const now = Date.now();
		// The platform never runs an alarm before its time; one that runs early all the same (a test's clock, set apart from
		// the runtime's) sets itself again for that time, so that what is stored always has an alarm to remove it.
		const cleanupAt = await this.ctx.storage.get<number>("cleanupAt");
		if (cleanupAt !== undefined && now < cleanupAt) return this.ctx.storage.setAlarm(cleanupAt);
		this.prune(now);
		this.forgetMarks();
		this.times = this.times.filter((time) => now - time < DAY);
		if (this.marks.size === 0 && this.times.length === 0) {
			await this.ctx.storage.deleteAll();
			return;
		}
		const due = this.agedOut(now);
		// The alarm first, as above.
		await this.ctx.storage.setAlarm(due);
		await this.ctx.storage.put({ minutes: Object.fromEntries(this.marks), times: this.storedTimes(), cleanupAt: due });
	}
}

/** Removes the last `value` from `list`, if it holds one; whether it did. */
function removeOne(list: number[], value: number): boolean {
	const index = list.lastIndexOf(value);
	if (index !== -1) list.splice(index, 1);
	return index !== -1;
}
