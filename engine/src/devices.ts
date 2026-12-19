// Paired devices in the engine (docs/iphone.md sections 3 and 4, #673): the record of each device, pairing as the
// engine sees it, the checks of every attach, resume and sealed item, the devices' log, and the `devices` event.
//
// The engine is the judge of who is speaking. A paired phone is a second way to be the person, with keys made at
// pairing that the Mac can revoke. pi² Remote (remote.ts) holds the channels and the Mac's keys; everything it passes
// on is checked here again, against the engine's own record: a fault in the helper cannot make the engine take what
// the device's table (answers.ts) refuses, nor an attach without the device's own signatures.
//
// The shapes are RemoteKit's (docs/remotekit.md, #674): bytes in text are base64url without padding, written one way;
// P-256 keys are SPKI DER; signatures are ECDSA P-256 over SHA-256 of the exact `signed` text, 64 raw bytes (r then s);
// `signed` is compact JSON read strictly, every field present in order and none unknown. Every comparison of a secret,
// a binding, a challenge or the digits takes a time that depends on the length alone. Nothing key-shaped, and no value
// of a secret the engine knows (secrets.ts), goes into the devices' log (`maskKeys`), and the pairing's secret `s`
// goes only into the answer to `devices.pairStart`, on the app's own connection, and to pi² Remote, never into an event or a log (3.1).

import { createHash, createHmac, createPublicKey, type KeyObject, randomBytes, timingSafeEqual, verify } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import { defineDoc, type Harness, SessionFailed } from "@earendil-works/pi-durable";
import { type DevicePath, DEVICE_REST_TOO_LONG, deviceConversationParams, deviceMay, type DeviceSession, devicePlacement, forgetOfferedTo, ONLY_ON_THE_MAC, REACH_HIDDEN_FROM_THE_PHONE } from "./answers.ts";
import { AppAttestError, type AppAttestEnvironment, type AppAttestResult, verifyAttestation } from "./appattest.ts";
import type { Client } from "./clients.ts";
import { NOT_OFFERED, TOO_MANY_PREVIEWS } from "./folders.ts";
import { READ_FOLDER_NOT_OFFERED, readFoldersAsStored } from "./reach.ts";
import { DEVICE_LINE_FAILED, TOO_MANY_LOGGED } from "./remote.ts";
import { RequestError } from "./requesterror.ts";
import { SECRET_HIDDEN, secretSpans } from "./secrets.ts";
import { MODEL_NOT_OFFERED } from "./settingsrequests.ts";
import { UNKNOWN_DEVICE_SUBMISSION } from "./sidechat.ts";
import { failedStoreTally } from "./storagecommit.ts";
import { deviceSees, PREVIEW_UNREADABLE, teamForLogLine, teamShown } from "./teams.ts";
import { releaseEngine, testCopySuffix, testSwitch } from "./testswitches.ts";

// ---- The records (3.2, 4.3, 4.4)

export type Device = {
	id: string; // "dev_" and 16 random bytes, base64url; also the device's slot at the relay
	name: string; // as the phone gave it; the person can rename it on the Mac
	model: string;
	system: string;
	deviceKey: string; // public halves, SPKI DER in base64url; "" once revoked
	presenceKey: string | null;
	pendingPresenceKey: string | null; // a new one, until the person accepts it on the Mac
	channelKey: string; // 32 raw Curve25519 bytes in base64url; "" once revoked
	recordKey: string; // SPKI DER in base64url; "" once revoked
	attestKeyId: string; // the App Attest key the Mac checked at pairing, as DCAppAttestService names it (base64); "" for a simulator a test copy paired
	build: string;
	suspendedAt: number | null;
	pairedAt: number;
	lastSeenAt: number | null;
	lastPath: DevicePath | null;
	revokedAt: number | null; // kept 90 days for the log, then removed
	/** Once revoked: the SHA-256 of its device key (base64url), so that the same key cannot pair again while the record is kept. */
	deviceKeyHash?: string;
	/**
	 * Once revoked: pi² Remote has not yet said the relay removed its slot, push token and mailbox (3.6 step 3, #1088).
	 * Told to pi² Remote in `start` until it says so (`remote.relayRemoved`), and kept while the record is.
	 */
	relayOwed?: true;
};

export type RemoteSwitches = { on: boolean; relay: boolean; home: boolean; direct: boolean; preview: boolean };
export type MacKeys = { identity: string; channel: string; record: string; relay: string; secureEnclave: boolean };

export type DevicesState = {
	pairing: string | null; // the pairing's id at the relay
	relay: string; // the relay's address
	macName: string;
	remote: RemoteSwitches;
	macKeys: MacKeys | null; // public halves, as pi² Remote reported them
	devices: Device[];
	/**
	 * The pairing a phone was last paired on, set in the commit that pairs it (#1188): that pairing is then no longer
	 * pending at the relay, which added the phone, and its fifteen minutes there do not apply (`pairedOnPairing`). Absent
	 * from a record no engine with the mark has paired a phone in.
	 */
	pairedOn?: string;
	/**
	 * The device whose pairing set the mark (#1254). A device after it in the record was paired since by an engine that
	 * does not mark (one downgraded to, then left), and is judged as a record with no mark is (`pairedOnPairing`).
	 */
	pairedOnDevice?: string;
};

/** The document `pi2.devices`. Everything off until the person turns the preview and remote access on (decision 19). */
export const Devices = defineDoc<DevicesState>({
	kind: "pi2.devices",
	version: 1,
	scope: "session",
	initial: () => ({ pairing: null, relay: "", macName: "", remote: { on: false, relay: true, home: true, direct: false, preview: false }, macKeys: null, devices: [] }),
	checkpointWhen: () => true,
});

/** The ids of items taken on either path, by device and nonce: kept 48 hours, through a restart (4.3). */
export const DeviceNonces = defineDoc<{ taken: Record<string, number> }>({
	kind: "pi2.deviceNonces",
	version: 1,
	scope: "session",
	initial: () => ({ taken: {} }),
	checkpointWhen: () => true,
});

const labelKinds = ["projectName", "conversationTitle", "requestedTitle", "model", "thinking", "foldersAdded", "foldersRemoved", "projectFolder", "filePath", "device", "replacedDevice"] as const;
type LabelKind = (typeof labelKinds)[number];
type LogLabel = { kind: LabelKind; value: string };

export type DeviceLogEntry = {
	at: number;
	device: string;
	path: DevicePath;
	method: string; // or "pair", "attach", "resume", "suspend"
	summary: string; // legacy wording, or the same as action in format 1
	logFormat?: 1;
	action?: string;
	labels?: LogLabel[];
	logTargets?: string[]; // full verified ids for repeat matching; Mac only
	presence: boolean; // the session or item was opened under a valid presence signature
	outcome: "done" | "refused" | "failed" | "asked" | "unknown";
	why?: string;
	intentId?: string; // disk only, generated by the engine, never a request id
	intentNoticeHanded?: boolean; // disk only; recovery owes a Mac notice until hand-over
	/** Refusals of the same request for the same reason within a minute of each other, made one entry: how many, and the last's time. */
	count?: number;
	lastAt?: number;
	/** A request that widened reach (4.2's rows that say so), done or tried: kept apart from the device's ordinary entries (#1088). */
	widens?: true;
};

/** The document `pi2.deviceLog`: 90 days, at most 10,000 entries, the oldest going first (4.4). */
export const DeviceLog = defineDoc<{ entries: DeviceLogEntry[] }>({
	kind: "pi2.deviceLog",
	version: 1,
	scope: "session",
	initial: () => ({ entries: [] }),
	checkpointWhen: () => true,
});

const DAY = 86_400_000;
const KEPT = 90 * DAY;
const MAX_LOG = 10_000;
const MAX_DEVICES = 5;
const NONCES_KEPT = 2 * DAY;
const WINDOW_MS = 5 * 60_000;
const CHALLENGE_MS = 2 * 60_000;
const AT_WITHIN = 2 * 60_000;
/** How far ahead of the Mac's clock a sealed item's `at` may be (section 11: five minutes of difference). */
const ITEM_AHEAD = 5 * 60_000;
const SUSPEND_AFTER = 5;
const SUSPEND_WITHIN = 10 * 60_000;

/** The lowest build of pi² for iPhone the engine attaches (5.3's minimum, S7). Raised when a phone's build must go. */
export const MINIMUM_PHONE_BUILD = "1";
/** pi² for iPhone's bundle id, which its App Attest key is made for. */
export const IPHONE_BUNDLE_ID = "dev.pi2.ios";
/** The file a release build writes beside the engine's `src` (app/build.sh, #1105): the team of the identity it signed the
 * app with, ten capital letters or digits and a line's end. */
export const TEAM_FILE = "TEAM";

/** The most of a TEAM file `bundledTeam` reads, far more than a team and a line's end: a larger file is no team. */
export const TEAM_FILE_MOST = 256;

/**
 * The team `engineFolder`'s TEAM file names, or null when there is none or it holds anything else: anything but a plain
 * file (a link, a folder, a named pipe, a device), more than `TEAM_FILE_MOST` bytes, more than one line, or other
 * characters. Read once, and never waiting (#1127): it is looked at before it is opened, so that a named pipe in its
 * place, whose opening would wait for a writer, is not opened at all; then opened without following a link and without
 * waiting, should something else have taken its place since, and read only if it is still that same plain file.
 */
export function bundledTeam(engineFolder: string): string | null {
	const path = join(engineFolder, TEAM_FILE);
	let seen: Stats;
	let file: number;
	try {
		seen = lstatSync(path);
		if (!seen.isFile() || seen.size > TEAM_FILE_MOST) return null;
		file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch {
		return null;
	}
	try {
		const info = fstatSync(file);
		if (!info.isFile() || info.dev !== seen.dev || info.ino !== seen.ino || info.size > TEAM_FILE_MOST) return null;
		const bytes = Buffer.alloc(TEAM_FILE_MOST + 1);
		const length = readSync(file, bytes, 0, bytes.length, 0);
		const match = /^([A-Z0-9]{10})\n?$/.exec(bytes.toString("latin1", 0, length));
		return match?.[1] ?? null;
	} catch {
		return null;
	} finally {
		closeSync(file);
	}
}

/**
 * pi²'s team id, the App ID prefix App Attest checks: in a release engine, the team the app it came in was signed by,
 * which the release build wrote inside the signed bundle (`bundledTeam`); null in a development engine, and in a release
 * engine whose file is missing or malformed. With null a release engine takes no pairing claim at all, and a development
 * engine only with the team its tests name (`PI2_APP_ATTEST_TEAM`). Not from the environment, which any program could
 * set, and read once, at start: nothing a running engine is sent changes it.
 */
export const IPHONE_TEAM_ID: string | null = releaseEngine ? bundledTeam(join(dirname(fileURLToPath(import.meta.url)), "..")) : null;

// ---- Wiring

type Names = {
	conversation: (id: number) => string | undefined;
	project: (id: string) => string | undefined;
	sideChat?: (id: number) => string | undefined; // its project's id, never the side chat's title
	needProject?: (id: string) => string | undefined;
	/** The folders an agent may read beside its own, as stored now (#1464): what a phone's save adds or removes. */
	readFolders?: (id: string) => readonly string[] | undefined;
};
type DeviceParts = {
	harness: Harness;
	context: Context;
	log: (...parts: unknown[]) => void;
	/** A release engine: production App Attest keys alone, of apps App Store or TestFlight distributed. */
	release: boolean;
	names: Names;
};

/** What remote.ts gives this file: pi² Remote's side of each step. Set once, by `wireRemote`. */
export type RemoteHooks = {
	/** Something that decides whether pi² Remote should run changed. */
	changed: () => void;
	/** Sends pi² Remote a `remote` event. */
	toHelper: (event: Record<string, unknown>) => void;
	/** Waits for a pi² Remote that has said hello, starting one; throws if it cannot. */
	ready: () => Promise<{ addresses: string[] }>;
	/** Closes the device's sessions, telling each first, as `device` events, if it was revoked. */
	closeSessions: (device: string, why: string) => void;
	/** The open sessions, for the Devices page and the menu bar (4.4). */
	sessions: () => { device: string; session: string; path: DevicePath; since: number }[];
	/** pi² Remote's own state, for the Devices page: with what it said of the relay path (`remote.state`'s `relay`). */
	helper: () => { running: boolean; stoppedInLastHour: number; relay?: Record<string, unknown> | null };
	/** Each device session's record changed: its `device` event is sent again. */
	recordChanged: (device: string) => void;
	/** The Mac's addresses as the running pi² Remote said them, or null when none has said hello. */
	addresses: () => string[] | null;
	/**
	 * What pi² Remote says of the relay path once it is about the relay's address now set (#1013), or null if it does not
	 * say it within `within` ms. `settled`: a word that is not `connecting` (the relay's answer to this Mac), or, if none
	 * comes within `within` ms, the last word about this address (#1199).
	 */
	relayWord: (within: number, settled?: boolean) => Promise<Record<string, unknown> | null>;
	/** pi² Remote's last word about the address and the pairing now set, kept while it is stopped; or null. */
	lastRelayWord: () => Record<string, unknown> | null;
};

let harness: Harness;
let context: Context;
let log: DeviceParts["log"];
let release: boolean;
let names: Names;
let state: DevicesState = Devices.definition.initial();
/**
 * Why the stored record of devices, their nonces or their log could not be read, or null. Then no device can pair,
 * attach or send anything, pi² Remote is not started, and the Devices page is told why (`devices` event); the rest of
 * the engine starts and works as before. Nothing is written over what could not be read.
 */
let unreadable: string | null = null;
/** Devices being saved by `pairConfirm`: pi² Remote is wanted meanwhile, to tell the phone. */
let saving = 0;
/**
 * Whether the relay last refused a Live Activity push because this Mac's clock seems wrong, and no activity push since
 * has gone unanswered (pushes.ts, #915): the Devices page says so in words. In memory alone, gone with the engine.
 */
let pushClockWrong = false;
export const remoteHooks: RemoteHooks = {
	changed: () => {},
	toHelper: () => {},
	ready: async () => {
		throw new Error("pi² Remote is not part of this engine.");
	},
	closeSessions: () => {},
	sessions: () => [],
	helper: () => ({ running: false, stoppedInLastHour: 0 }),
	recordChanged: () => {},
	addresses: () => null,
	// The tests that play no pi² Remote: a pairing registered here. An engine's own is remote.ts's (`wireRemote`), and
	// without one `ready` refuses before any pairing opens.
	relayWord: async () => ({ registered: "here", address: state.relay }),
	lastRelayWord: () => null,
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown) => typeof value === "string";
const textOrNull = (value: unknown) => value === null || typeof value === "string";
const timeOrNull = (value: unknown) => value === null || typeof value === "number";

/** What is wrong with a stored `pi2.devices`, or null for nothing. */
function devicesProblem(value: unknown): string | null {
	if (!isObject(value)) return "it is not a record";
	if (!textOrNull(value.pairing) || !isText(value.relay) || !isText(value.macName)) return "its pairing, relay or name is not one";
	const switches = value.remote;
	if (!isObject(switches) || !["on", "relay", "home", "direct", "preview"].every((key) => typeof switches[key] === "boolean")) return "its switches are not ones";
	const keys = value.macKeys;
	if (keys !== null && (!isObject(keys) || !["identity", "channel", "record", "relay"].every((key) => isText(keys[key])) || typeof keys.secureEnclave !== "boolean")) {
		return "the Mac's keys in it are not ones";
	}
	if (!Array.isArray(value.devices)) return "its devices are not a list";
	if (value.pairedOn !== undefined && !isText(value.pairedOn)) return "the pairing it was last paired on is not one";
	if (value.pairedOnDevice !== undefined && !isText(value.pairedOnDevice)) return "the device it was last paired with is not one";
	for (const device of value.devices) {
		const fine =
			isObject(device) &&
			["id", "name", "model", "system", "deviceKey", "channelKey", "recordKey", "attestKeyId", "build"].every((key) => isText(device[key])) &&
			textOrNull(device.presenceKey) &&
			textOrNull(device.pendingPresenceKey) &&
			timeOrNull(device.suspendedAt) &&
			timeOrNull(device.lastSeenAt) &&
			timeOrNull(device.revokedAt) &&
			typeof device.pairedAt === "number" &&
			[null, "relay", "home", "direct", "mailbox"].includes(device.lastPath as string | null) &&
			(device.deviceKeyHash === undefined || isText(device.deviceKeyHash)) &&
			(device.relayOwed === undefined || device.relayOwed === true);
		if (!fine) return "a device in it is not one";
	}
	return null;
}

/** What is wrong with the stored nonces or log, or null. */
function nonceProblem(value: unknown): string | null {
	return isObject(value) && isObject(value.taken) && Object.values(value.taken).every((at) => typeof at === "number") ? null : "the nonces taken are not a record of them";
}
function logProblem(value: unknown): string | null {
	if (!isObject(value) || !Array.isArray(value.entries)) return "the devices' log is not a list";
	const fine = (entry: unknown) => isObject(entry) && typeof entry.at === "number" && isText(entry.device) && isText(entry.method) && isText(entry.summary) && isText(entry.outcome);
	return value.entries.every(fine) ? null : "an entry of the devices' log is not one";
}

/**
 * Reads the record, and removes what has been revoked for 90 days. A record, nonces or log that cannot be read refuses
 * every device, and does not stop the engine (`unreadable`).
 */
export async function wireDevices(parts: DeviceParts): Promise<void> {
	({ harness, context, log, release, names } = parts);
	const now = Date.now();
	const gone = (device: Device) => device.revokedAt !== null && now - device.revokedAt >= KEPT;
	unreadable = null;
	state = Devices.definition.initial();
	failedIntents.clear();
	stoppedIntents.clear();
	waitingNotices.length = 0;
	recoveredNotices.clear();
	recoveryWrites.clear();
	triesAgain();
	let problem: string | null;
	try {
		const stored = await harness.snapshot(Devices, context);
		const nonces = await harness.snapshot(DeviceNonces, context);
		const entries = await harness.snapshot(DeviceLog, context);
		problem =
			(stored === undefined ? null : devicesProblem(stored)) ?? (nonces === undefined ? null : nonceProblem(nonces)) ?? (entries === undefined ? null : logProblem(entries));
		if (problem === null) {
			if (stored !== undefined) state = stored;
			await recoverIntents(entries?.entries ?? []);
		}
	} catch (error) {
		problem = error instanceof Error ? error.message : String(error);
	}
	if (problem !== null) {
		unreadable = `pi²'s record of paired devices could not be read (${problem}), so no device can pair or connect. The rest of pi² works as before.`;
		log("devices:", unreadable);
		return;
	}
	// Nothing is written at start unless something is due to go: with no device, the documents are never made.
	if (state.devices.some(gone)) {
		await harness.commit(async (tx) => {
			const doc = await tx.doc(Devices);
			doc.devices = doc.devices.filter((device) => !gone(device));
		}, context);
		state = (await harness.snapshot(Devices, context)) ?? state;
	}
}

/** The record as it is now. */
export function devicesState(): Readonly<DevicesState> {
	return state;
}

/** A paired device, not revoked. */
export function pairedDevice(id: unknown): Device | undefined {
	return typeof id === "string" ? state.devices.find((device) => device.id === id && device.revokedAt === null) : undefined;
}

export function activeDevices(): Device[] {
	return state.devices.filter((device) => device.revokedAt === null);
}

/**
 * Whether pi² Remote should run (5.5): the preview and remote access on, and a device paired, a pairing open, or a
 * revocation the relay has not been told of (`owedAtRelay`, #1088), within a try (`owedTry`, #1116).
 */
export function helperWanted(): boolean {
	return helperWant().mode !== null;
}

/**
 * How pi² Remote should run (5.5, #1116), and when that may next change by the clock alone (`recheckAt`, on `owedClock`):
 * - "listen": a device paired, a pairing open or a paired device being saved. It listens on the home path when the
 *   switches say so (5.4), as it always has.
 * - "quiet": with none of those, only for what it has to say to the relay: a revocation owed there (`owedAtRelay`),
 *   within a try of the bounded schedule (`owedTry`), or `devices.startAgain` or the page (`askRelayWord`) asking for its word. It then opens no
 *   listener, home or direct, and advertises nothing: no phone is paired that could use one, and a pairing that opens
 *   starts it again listening.
 * - null: not at all.
 */
export function helperWant(now = owedClock.now()): { mode: "listen" | "quiet" | null; recheckAt: number | null } {
	if (unreadable !== null || !state.remote.preview || !state.remote.on) return { mode: null, recheckAt: null };
	if (activeDevices().length > 0 || window !== null || saving > 0) return { mode: "listen", recheckAt: null };
	if (askingAgain > 0) return { mode: "quiet", recheckAt: null };
	if (owedAtRelay().length === 0) return { mode: null, recheckAt: null };
	const tried = owedTry(now);
	return { mode: tried.open ? "quiet" : null, recheckAt: tried.until };
}

/** How long one try of the owed revocations alone keeps pi² Remote running, at most (#1116). */
export const OWED_TRY_MS = 5 * 60_000;
/** The wait after the first try, before the next; each wait after is twice the one before, up to OWED_LONGEST_WAIT_MS. */
export const OWED_FIRST_WAIT_MS = 15 * 60_000;
export const OWED_LONGEST_WAIT_MS = DAY;
/** The tries' schedule, on `owedClock`: the current or last try's end, when the next may begin, the wait after the next. */
let tries = { until: 0, next: 0, wait: OWED_FIRST_WAIT_MS };
/**
 * The clock the schedule of tries runs on (#1116's read): monotonic, in ms (`performance.now()`), so that the Mac's clock
 * set back or forward neither stretches a try nor shortens or stretches a wait. The schedule lives in memory and begins
 * again at every start of the engine (`wireDevices`), so nothing of it is stored across a restart, where a monotonic
 * clock would mean nothing; the records' 90 days stay on the wall clock, as stored. It does not count time the Mac
 * sleeps, as Node's timers do not: a laptop that sleeps a lot tries less often, never more. `now` is replaced by the
 * tests alone.
 */
export const owedClock = { now: (): number => performance.now() };

/**
 * The bounded schedule on which revocations owed to the relay alone keep pi² Remote running, with no phone paired
 * (#1116): tries of at most OWED_TRY_MS, the first at once, the next 15 minutes after it ends, then 30 minutes, an hour,
 * and so on, twice as long each time, up to one a day. Whether one is open at `now`, and when that next changes (its
 * end, or the next one's start). A revocation made, or the engine started, begins the schedule again (`forget`,
 * `wireDevices`). What ends a try before its time is the relay's answer for every owed revocation (`relayRemoved`), or
 * remote access or the relay path turned off; what ends the schedule is nothing owed any more, the pairing found to be
 * at another relay or at none, starting again at the relay now set, or the revoked records' 90 days. Nothing owed is
 * forgotten between tries: each try's `start` names them again, and a pi² Remote run for a phone names them too.
 */
export function owedTry(now = owedClock.now()): { open: boolean; until: number } {
	if (now < tries.until) return { open: true, until: tries.until };
	// The try just ended: the next is a wait away, and the wait after it twice as long.
	if (tries.until !== 0 && tries.next <= tries.until) {
		tries.next = tries.until + tries.wait;
		tries.wait = Math.min(tries.wait * 2, OWED_LONGEST_WAIT_MS);
	}
	if (now < tries.next) return { open: false, until: tries.next };
	tries.until = now + OWED_TRY_MS;
	return { open: true, until: tries.until };
}

/** The schedule of tries begun again: the next try at once. */
function triesAgain(): void {
	tries = { until: 0, next: 0, wait: OWED_FIRST_WAIT_MS };
}

/** The most revoked devices `start` names for pi² Remote to remove at the relay: the newest first. */
export const MAX_OWED = 32;

/**
 * The revoked devices whose slot, push token and mailbox the relay is not yet known to have removed (3.6 step 3,
 * #1088), newest first, at most MAX_OWED: a revocation made while pi² Remote was not running (Reach from an iPhone off,
 * a restart's wait, the last phone revoked), or one whose `removeDevice` the relay never answered. `start` names them,
 * and the `owed` event once one cleared makes room for another (`relayRemoved`, #1116); pi² Remote asks the relay to
 * remove each at its next `ready` and says so (`remote.relayRemoved`); until then they keep pi² Remote wanted, with no
 * phone paired too, quiet and on the bounded schedule of tries (`helperWant`, `owedTry`). None while the relay path is
 * off, or while pi² Remote's last word says this pairing is registered at another relay or at none: no relay that holds
 * its slots can be reached then, and a new pairing (`devices.startAgain`) forgets them.
 */
export function owedAtRelay(): string[] {
	if (state.pairing === null || !state.remote.relay || state.relay === "") return [];
	const registered = remoteHooks.lastRelayWord()?.registered;
	if (registered === "another-relay" || registered === "none") return [];
	return state.devices
		.filter((device) => device.revokedAt !== null && device.relayOwed === true)
		.sort((a, b) => b.revokedAt! - a.revokedAt!)
		.slice(0, MAX_OWED)
		.map((device) => device.id);
}

/**
 * `remote.relayRemoved { device }`, pi² Remote's alone: the relay answered its `removeDevice` for a revoked device, so
 * its slot, push token and mailbox are gone (3.6 step 3, #1088), and it is no longer owed. pi² Remote is the one that
 * speaks to the relay, so its word is taken; it can clear only a revocation's debt, never revoke or bring back a device.
 */
export async function relayRemoved(params: Params): Promise<Record<string, never>> {
	if (Object.keys(params).some((key) => key !== "device") || typeof params.device !== "string") throw new Error("remote.relayRemoved takes a device.");
	const id = params.device;
	const record = state.devices.find((one) => one.id === id);
	if (record === undefined || record.revokedAt === null) throw new Error("That device is not one revoked on this Mac.");
	if (record.relayOwed !== true) return {};
	const named = new Set(owedAtRelay());
	await change((doc) => {
		for (const one of doc.devices) if (one.id === id) delete one.relayOwed;
	});
	// One cleared makes room among the MAX_OWED named: the next is named to the pi² Remote running now, which asks the
	// relay at once, rather than only at its next start (#1116). The whole list, which it takes in place of its own.
	const owed = owedAtRelay();
	if (owed.some((one) => !named.has(one))) remoteHooks.toHelper({ kind: "owed", devices: owed });
	return {};
}

/** Whether devices may pair and attach at all: the preview (decision 19) and remote access on. */
export function remoteOn(): boolean {
	return unreadable === null && state.remote.preview && state.remote.on;
}

/**
 * Why a device's request may not run now, or null (#1088): remote access on, the device paired, not revoked and not
 * suspended. remote.ts asks it with nothing awaited between it and the request's handler, on every path a device's
 * request takes (`deviceRequest`), so that a revocation, a suspension or remote access turned off while the request
 * waited (a mailbox item's nonce being read and stored) stops it before it runs.
 */
export function deviceHolds(id: string): string | null {
	if (!remoteOn()) return "Reach from an iPhone is off on this Mac.";
	const record = pairedDevice(id);
	if (record === undefined) return "No such device is paired with this Mac.";
	if (record.suspendedAt !== null) return "This device is suspended. Resume it on the Mac's Devices page.";
	return null;
}

async function change(edit: (doc: DevicesState) => void): Promise<void> {
	if (unreadable !== null) throw new Error(unreadable);
	await harness.commit(async (tx) => edit(await tx.doc(Devices)), context);
	state = (await harness.snapshot(Devices, context)) ?? state;
	announce();
	remoteHooks.changed();
}

/** What pi² Remote reported of itself (`remote.hello`, `remote.state`). */
export async function helperReported(given: { macKeys?: MacKeys; pairing?: string | null }): Promise<void> {
	const keys = given.macKeys;
	// A pairing the person started again from is never taken back: a hello or a state in flight may still name it (#917).
	const pairing = given.pairing != null && forgottenPairings.has(given.pairing) ? null : (given.pairing ?? null);
	if (pairing !== null && state.pairing !== null && pairing !== state.pairing) {
		throw new Error("pi² Remote names another pairing than this Mac's.");
	}
	const sameKeys = keys === undefined || JSON.stringify(keys) === JSON.stringify(state.macKeys);
	if (sameKeys && (pairing === null || pairing === state.pairing)) return;
	await change((doc) => {
		if (keys !== undefined) doc.macKeys = keys;
		if (pairing !== null) doc.pairing = pairing;
	});
}

// ---- Bytes, keys, signatures (docs/remotekit.md, "Everywhere")

/** Base64url without padding, in its one form; `length` in bytes when given. Null for anything else. */
export function fromBase64url(text: unknown, length?: number): Buffer | null {
	if (typeof text !== "string" || text.length > 64 * 1024 || !/^[A-Za-z0-9_-]*$/.test(text)) return null;
	const bytes = Buffer.from(text, "base64url");
	if (bytes.toString("base64url") !== text) return null;
	if (length !== undefined && bytes.length !== length) return null;
	return bytes;
}

/** Standard base64 with padding, in its one form, as DCAppAttestService writes a key id. */
function fromBase64(text: unknown, length: number): Buffer | null {
	if (typeof text !== "string" || text.length > 128 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
	const bytes = Buffer.from(text, "base64");
	return bytes.length === length && bytes.toString("base64") === text ? bytes : null;
}

/** Equal, in a time that depends on the lengths alone. */
export function same(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

const sameText = (a: string, b: string) => same(Buffer.from(a), Buffer.from(b));

/**
 * The SPKI header of an uncompressed P-256 point, up to and with its 0x04: id-ecPublicKey, prime256v1, a 66-byte bit
 * string. With the point's 64 bytes, 91 bytes in all: CryptoKit's `derRepresentation`, the one form RemoteKit's
 * `PublicKeys.signingKey` takes (#786). A compressed point names the same key in other bytes, so it is refused: each
 * key has one text, which the engine compares.
 */
const P256_SPKI_HEADER = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200" + "04", "hex");

/** A P-256 public key written as SPKI DER in base64url, in the one encoding a key has: uncompressed, as RemoteKit writes it. */
export function p256Key(text: unknown): KeyObject | null {
	if (typeof text !== "string" || text.length > 200) return null;
	const der = fromBase64url(text);
	if (der === null || der.length !== 91 || !der.subarray(0, P256_SPKI_HEADER.length).equals(P256_SPKI_HEADER)) return null;
	try {
		const key = createPublicKey({ key: der, format: "der", type: "spki" });
		if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") return null;
		return same(key.export({ format: "der", type: "spki" }), der) ? key : null;
	} catch {
		return null;
	}
}

/** Whether `key` made `signature` (64 raw bytes, base64url) over the exact bytes of `text`. */
export function signedBy(text: string, signature: unknown, key: KeyObject): boolean {
	const bytes = fromBase64url(signature, 64);
	if (bytes === null) return false;
	try {
		return verify("sha256", Buffer.from(text, "utf8"), { key, dsaEncoding: "ieee-p1363" }, bytes);
	} catch {
		return false;
	}
}

/**
 * Reads `text` as a signed statement: compact JSON as RemoteKit and JSON.stringify write it, with exactly `fields`, in
 * that order. Written any other way (white space, a key twice, a number written otherwise, anything after it), it is
 * refused: the text read is the text signed.
 */
export function readSigned(text: unknown, fields: readonly string[]): Record<string, unknown> | null {
	if (typeof text !== "string" || text.length > 16 * 1024) return null;
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value) || JSON.stringify(value) !== text) return null;
	const keys = Object.keys(value);
	return keys.length === fields.length && keys.every((key, index) => key === fields[index]) ? (value as Record<string, unknown>) : null;
}

/** Whether `value` is a plain object with exactly the keys `required`, and perhaps some of `optional`. */
function exactly(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const keys = Object.keys(value);
	return required.every((key) => keys.includes(key)) && keys.every((key) => required.includes(key) || optional.includes(key));
}

/** A short text a person gave: a name, a model, a system. */
const plainText = (value: unknown, max: number): value is string =>
	typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= max && !/[\u0000-\u001f\u007f]/.test(value);

/**
 * A build number, as CFBundleVersion has it: numbers and dots. scripts/test-iphone-release reads this line, and holds
 * the build numbers the upload makes to it (#1183).
 */
const buildText = (value: unknown): value is string => typeof value === "string" && /^[0-9]{1,9}(\.[0-9]{1,9}){0,3}$/.test(value);

/** Whether build `a` is at least `b`, part by part. */
export function buildAtLeast(a: string, b: string): boolean {
	const x = a.split(".").map(Number);
	const y = b.split(".").map(Number);
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		const [p, q] = [x[i] ?? 0, y[i] ?? 0];
		if (p !== q) return p > q;
	}
	return true;
}

/** The SHA-256 of a public key's text, in base64url: what a revoked device's record keeps of its device key. */
const keyHash = (key: string) => createHash("sha256").update(key, "utf8").digest("base64url");

/** HMAC-SHA256 keyed with `secret` over a label, a zero byte and what it is bound to (RemoteKit's PairingSecrets). */
function pairingMac(secret: Buffer, label: string, bound: Buffer): Buffer {
	return createHmac("sha256", secret).update(Buffer.concat([Buffer.from(label, "utf8"), Buffer.from([0]), bound])).digest();
}

/** The six digits the phone shows (3.3 step 7). */
export function pairingDigits(secret: Buffer, binding: Buffer): string {
	return String(pairingMac(secret, "pi2-digits", binding).readUInt32BE(0) % 1_000_000).padStart(6, "0");
}

/** What the relay is given for a join window: SHA-256 of the join token (3.3 step 2). */
export function joinTokenHash(secret: Buffer, pairing: string): string {
	return createHash("sha256").update(pairingMac(secret, "pi2-join", Buffer.from(pairing, "utf8"))).digest("base64url");
}

// ---- What is never written down: keys (5.7)

// The shapes of secrets that are often pasted or printed: providers' and services' API keys and tokens, and private
// keys in PEM. Masked in every string a device is sent (remote.ts walks each line's decoded value, so a key after a
// line break, a tab or a colour code is a key like any other) and in the devices' log. A key of another shape is not
// caught: the events carry no secret of the person's settings (5.7, engine/test/devices.ts).
//
// Each shape is found by its prefix and a fixed least number of its characters, and its run of characters is then
// followed by hand to its end: no pattern has an open quantifier, so no input, however long, makes the matcher
// backtrack through it (a greedy `{20,}` over megabytes overflowed V8's stack), and the whole run is hidden, never only
// its first part.

type Run = (code: number) => boolean;
const upper: Run = (c) => c >= 65 && c <= 90;
const digit: Run = (c) => c >= 48 && c <= 57;
const ALNUM: Run = (c) => upper(c) || digit(c) || (c >= 97 && c <= 122);
const TOKEN: Run = (c) => ALNUM(c) || c === 95 || c === 45;
/** At the start of a word, or after a colour code: for prefixes some word could end with. */
const WORD_START = String.raw`(?:(?<![A-Za-z0-9_-])|(?<=\u001b\[[0-9;]{0,16}m))`;
/**
 * Where a key's prefix at a text's very end counts (#997): at the text's start, after a character that is no letter,
 * digit or underscore, or after a colour code.
 */
const END_WORD_START = /(?:(?<![A-Za-z0-9_])|(?<=\u001b\[[0-9;]{0,16}m))/y;
/** `keep`: the prefix is shown, and only the run after it hidden (a webhook's address, whose secret is its path). */
const KEY_SHAPES: { start: RegExp; run: Run; least: number; keep?: true }[] = [
	// Prefixes no word has: wherever they stand, after a letter, a colour code or anything else.
	{ start: /sk-ant-/g, run: TOKEN, least: 16 },
	{ start: /gsk_/g, run: ALNUM, least: 20 },
	{ start: /xai-/g, run: ALNUM, least: 20 },
	{ start: /whsec_/g, run: (c) => ALNUM(c) || c === 43 || c === 47 || c === 61, least: 20 },
	{ start: /(?:sk|rk)_test_/g, run: ALNUM, least: 20 },
	{ start: /ya29\./g, run: TOKEN, least: 20 },
	{ start: /https:\/\/hooks\.slack\.com\/services\//g, run: (c) => TOKEN(c) || c === 47, least: 10, keep: true },
	{ start: /sk-(?:proj|svcacct|or-v1)-/g, run: TOKEN, least: 16 },
	{ start: /gh[pousr]_/g, run: ALNUM, least: 30 },
	{ start: /github_pat_/g, run: (c) => ALNUM(c) || c === 95, least: 30 },
	{ start: /glpat-/g, run: TOKEN, least: 20 },
	{ start: /xox[abposr]-/g, run: (c) => ALNUM(c) || c === 45, least: 10 },
	// An AWS access key id: AKIA (long-lived) or ASIA (temporary) and 16 upper-case letters and digits, starting a word.
	{ start: new RegExp(`${WORD_START}(?:AKIA|ASIA)`, "g"), run: (c) => upper(c) || digit(c), least: 16 },
	{ start: /AIza/g, run: TOKEN, least: 35 },
	{ start: /hf_/g, run: ALNUM, least: 30 },
	{ start: /(?:sk|rk|pk)_live_/g, run: ALNUM, least: 20 },
	{ start: /npm_/g, run: ALNUM, least: 36 },
	// `sk-` alone ends words ("desk-"), so it must start one, or follow a colour code.
	{ start: new RegExp(`${WORD_START}sk-`, "g"), run: TOKEN, least: 20 },
];
// Not caught: JSON web tokens (`eyJ…`), of which most a transcript shows are harmless (an id token's claims, a test's
// fixture), and whose prefix is only base64 of `{"`.
const PEM_BEGIN = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/g;
const PEM_END = /-----END [A-Z ]{0,40}PRIVATE KEY-----/y;
export const KEY_HIDDEN = "[key hidden]";

/**
 * `text` with every key-shaped string in it replaced by KEY_HIDDEN, and every value of a secret the engine knows
 * (secrets.ts: agents' and MCP servers' variables, providers' keys and tokens) by SECRET_HIDDEN. Where the two overlap,
 * the run they cover together is replaced once, by the mark of the one that starts first.
 */
export function maskKeys(text: string): string {
	return maskKeysFrom(text, 0);
}

/**
 * `text` from character `from` on, masked as `maskKeys` masks the whole of it: what is hidden is found in the whole text
 * and only then cut, so that a key or a value that begins before `from` is hidden in the part after it too (a
 * background command's output read from an offset a phone chooses, #894). A run hidden across `from` starts the part
 * with its mark.
 */
export function maskKeysFrom(text: string, from: number): string {
	return maskedBy(text, maskSpans(text), from);
}

/** A run of `text` a mask hides: where it starts, where it ends, and the mark it shows instead. */
type MaskSpan = [number, number, string];

/** Every run of `text` `maskKeys` hides, in no particular order: key shapes, private keys, known secrets. */
function maskSpans(text: string): MaskSpan[] {
	const spans: MaskSpan[] = [];
	for (const { start, run, least, keep } of KEY_SHAPES) {
		start.lastIndex = 0;
		for (let found = start.exec(text); found !== null; found = start.exec(text)) {
			const after = found.index + found[0].length;
			let end = after;
			while (end < text.length && run(text.charCodeAt(end))) end++;
			// A text that ends partway into a key, its prefix and fewer characters than make one (#997): hidden to its end too,
			// so that an answer or an output still coming shows no part of a key before the rest arrives (#965's read: 29 of a
			// `ghp_` key's 36). Only at the text's very end, and only for a prefix that starts a word (`risk_test_` is a word's
			// end, not a key); a text that ends in a prefix alone ("sk-") shows the mark for it.
			END_WORD_START.lastIndex = found.index;
			const cutShort = end === text.length && (keep !== true || end > after) && END_WORD_START.test(text);
			if (end - after >= least || cutShort) spans.push([keep === true ? after : found.index, end, KEY_HIDDEN]);
			start.lastIndex = Math.max(end, found.index + 1);
		}
	}
	// A private key: its header, then only a body that is a key's, lines of base64 of 16 characters or more with white
	// space between, and the end line with it when it follows directly. The first character that cannot be a key's ends
	// it, so a header standing in a command hides nothing of the command around it.
	const base64: Run = (c) => ALNUM(c) || c === 43 || c === 47 || c === 61;
	const space: Run = (c) => c === 32 || c === 9 || c === 10 || c === 13;
	PEM_BEGIN.lastIndex = 0;
	for (let found = PEM_BEGIN.exec(text); found !== null; found = PEM_BEGIN.exec(text)) {
		let end = found.index + found[0].length;
		for (;;) {
			let from = end;
			while (from < text.length && space(text.charCodeAt(from))) from++;
			PEM_END.lastIndex = from;
			if (PEM_END.test(text)) {
				end = PEM_END.lastIndex;
				break;
			}
			let to = from;
			while (to < text.length && base64(text.charCodeAt(to))) to++;
			if (to - from < 16) break;
			end = to;
		}
		spans.push([found.index, end, KEY_HIDDEN]);
		PEM_BEGIN.lastIndex = end;
	}
	for (const [from, to] of secretSpans(text)) spans.push([from, to, SECRET_HIDDEN]);
	return spans;
}

/** `text` from `from` on with `spans` hidden, as `maskKeysFrom` hides them. */
function maskedBy(text: string, spans: MaskSpan[], from: number): string {
	if (spans.length === 0) return from === 0 ? text : text.slice(from);
	// By where each starts; a key's shape before a known value at the same place (`sort` keeps the order of equals).
	spans.sort((a, b) => a[0] - b[0]);
	// Runs that overlap made one, marked as the first; runs that only touch keep a mark each.
	const runs: [number, number, string][] = [];
	for (const [start, end, mark] of spans) {
		const last = runs[runs.length - 1];
		if (last !== undefined && start < last[1]) last[1] = Math.max(last[1], end);
		else runs.push([start, end, mark]);
	}
	let out = "";
	let at = from;
	for (const [start, end, mark] of runs) {
		if (end <= from) continue;
		out += (start < from ? "" : text.slice(at, start)) + mark;
		at = end;
	}
	return out + text.slice(at);
}

/** What stands in a device's copy for a value nested deeper than it is walked. */
export const TOO_DEEP = "[too deep to show]";
const MAX_DEPTH = 256;
/**
 * The depth an approval is walked from, wherever it sits: a line a device is sent puts one 2 levels down (the `inbox`
 * and `needs` events) or 3 (`needs.list`'s answer), and the engine's own record of one, which the gate judges
 * (`hidesSomething`), has it at 0. Counting each from here, never from where it sits, cuts the phone's copy exactly
 * where the gate judges it cut. 8 leaves room for a form that nests one deeper; an approval sent deeper than 8 would be
 * cut sooner than the gate judges, so the devices test holds the forms a phone answers from (the `inbox` event,
 * `needs.list`'s answer) to the gate's cut at every depth either side of it, and a development engine says so when it
 * meets one deeper in any line (`deepApproval`), so that a new form cannot quietly reopen that gap (#881).
 */
export const APPROVAL_DEPTH = 8;
/** When a development engine last said it met an approval deeper than APPROVAL_DEPTH: at most once a minute. */
let deepSaid = 0;

/**
 * An approval met `depth` levels down in a line for a device, deeper than APPROVAL_DEPTH, and not inside another
 * approval: a form the gate's judgement does not match. A release engine says nothing (the phone's copy is still
 * masked, and marked if cut); a development engine says it in engine.log, and under test
 * (`PI2_APPROVAL_DEPTH_THROWS`) throws, which drops the line (`forDevice`), so that the test meets it.
 */
function deepApproval(depth: number): void {
	if (releaseEngine) return;
	const said = `an approval was met ${depth} levels down in a line for a device, deeper than APPROVAL_DEPTH (${APPROVAL_DEPTH}): the phone's copy is cut sooner than the gate judges (devices.ts)`;
	if (testSwitch("PI2_APPROVAL_DEPTH_THROWS") === "1") throw new Error(said);
	const now = Date.now();
	if (now - deepSaid < 60_000) return;
	deepSaid = now;
	log?.(`devices: ${said}`);
}
/**
 * Set beside an approval a device is sent when masking hid part of it, or part was too deep, or part reads otherwise
 * than it runs (`readsOtherwise`): the phone does not show the whole call, and the engine takes no allowing answer to it
 * from a device (`approvalHidden`, answers.ts). The same beside a request for more reach (#1116), whose fields an
 * agent's proposal fills.
 */
export const PART_HIDDEN = "partHidden";

/** Whether `record` is a card a device's allowing answer is judged by (#1116): an approval, or a request for more reach. */
const judgedCard = (record: Record<string, unknown>): boolean => (record.kind === "approval" || record.kind === "reach") && typeof record.id === "string";

/**
 * `value`, a decoded JSON value, with every string in it masked, the keys of its objects included, and what is nested
 * deeper than 256 levels replaced by TOO_DEEP, an approval's insides counted from APPROVAL_DEPTH. Masking the strings
 * rather than the JSON text is what makes it hold: in the text a key after a line break follows `\n`, and one after a
 * colour code follows `\u001b[32m`. `masking.hidden` is set when anything was hidden; an approval (an object of kind
 * "approval" with an id), or a request for more reach (of kind "reach", #1116), also gets PART_HIDDEN. `inApproval`:
 * walking such a card's insides, where another is judged with it, by the gate as here.
 */
export function maskValue(value: unknown, masking: { hidden: boolean; allowance?: Allowance } = { hidden: false }, depth = 0, inApproval = false): unknown {
	if (typeof value === "string") {
		const masked = maskKeys(value);
		if (masked !== value || (inApproval && readsOtherwise(value, masking.allowance))) masking.hidden = true;
		return masked;
	}
	if (typeof value !== "object" || value === null) return value;
	if (depth >= MAX_DEPTH) {
		masking.hidden = true;
		return TOO_DEEP;
	}
	if (Array.isArray(value)) return value.map((item) => maskValue(item, masking, depth + 1, inApproval));
	const record = value as Record<string, unknown>;
	const approval = judgedCard(record);
	if (approval && !inApproval && depth > APPROVAL_DEPTH) deepApproval(depth);
	// One allowance for the whole card, every string and key of it (#1116's read): a card inside another shares the outer's.
	const own = approval ? { hidden: false, allowance: masking.allowance ?? newAllowance() } : masking;
	// Only ever deeper, so a line is never walked past MAX_DEPTH.
	const at = approval ? Math.max(depth, APPROVAL_DEPTH) : depth;
	// No prototype: a key `__proto__` stays a key.
	const out: Record<string, unknown> = Object.create(null);
	for (const [key, item] of Object.entries(record)) {
		const name = maskKeys(key);
		if (name !== key || ((inApproval || approval) && readsOtherwise(key, own.allowance))) own.hidden = true;
		out[name] = maskValue(item, own, at + 1, inApproval || approval);
	}
	if (approval && own.hidden) {
		out[PART_HIDDEN] = true;
		masking.hidden = true;
	}
	return out;
}

/**
 * What makes a card's text read other than it runs (#1088): `unhidden`'s set (NOT_SHOWN_IN_TEXT, what a push takes
 * out), less a line break, a tab and a carriage return, which an ordinary command holds and shows as it is. So a
 * direction control (U+202E …), a zero-width space, a word joiner, a soft hyphen, a tag character, a Hangul filler, a
 * line or paragraph separator, any other control character, half a character; and a variation selector or a joiner,
 * but where it applies to what is beside it (`appliesHere`, #1116).
 */
const MAY_HIDE = /(?![\n\t\r])[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
const MAY_HIDE_ANY = new RegExp(MAY_HIDE.source, "u");

// Where a variation selector or a joiner applies (#1116), each one at a time: none follows another but the emoji's
// VS16 then ZWJ (❤️‍🔥), so no run of them can carry a payload beside one visible character.
/**
 * VS15 and VS16, text or emoji presentation: after an emoji character (Unicode's emoji-variation-sequences.txt); after
 * a digit, # or * only as a keycap, before U+20E3.
 */
const EMOJI_SELECTOR_BASE = /^\p{Emoji}$/u;
/**
 * VS1 to VS14: after a character StandardizedVariants.txt gives a sequence for, approximated by its scripts and kinds:
 * CJK unified ideographs and strokes, Myanmar, Phags-pa, Egyptian hieroglyphs, Manichaean, and mathematical symbols
 * outside ASCII. Its few others (a digit zero, quotation marks, CJK punctuation, a script capital) are marked, as is
 * any ASCII character: a command's `|` or `0` carries no selector.
 */
const STANDARDIZED_BASE = /^(?:[\p{Unified_Ideograph}\p{sc=Myanmar}\p{sc=Phags_Pa}\p{sc=Egyptian_Hieroglyphs}\p{sc=Manichaean}\u31C0-\u31EF]|(?!\p{ASCII})\p{Sm})$/u;
/** VS17 to VS256: ideographic variation sequences (the Ideographic Variation Database), after a CJK unified ideograph. */
const IDEOGRAPHIC_BASE = /^\p{Unified_Ideograph}$/u;
/** What an emoji ZWJ sequence joins (UTS #51): an emoji, its skin tone, or VS16 after an emoji. */
const EMOJI_ELEMENT = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}]$/u;
const PICTOGRAPHIC = /^\p{Extended_Pictographic}$/u;
/** The most joiners in one emoji ZWJ sequence: Unicode's recommended sequences have three at most (a family of four). */
const EMOJI_JOINS = 3;
/**
 * A virama (Canonical_Combining_Class 9, UnicodeData.txt of Unicode 18.0): after it a ZWJ or ZWNJ chooses a conjunct's
 * form in the Brahmic scripts (Devanagari, Bengali, Sinhala's yansaya, Malayalam's chillu and the like), as IDNA's
 * CONTEXTJ rules allow them (RFC 5892, Appendix A.1 and A.2).
 */
const VIRAMA =
	/^[\u094D\u09CD\u0A4D\u0ACD\u0B4D\u0BCD\u0C4D\u0CCD\u0D3B\u0D3C\u0D4D\u0DCA\u0E3A\u0EBA\u0F84\u1039\u103A\u1714\u1715\u1734\u17D2\u1A60\u1B44\u1BAA\u1BAB\u1BF2\u1BF3\u2D7F\uA806\uA82C\uA8C4\uA953\uA9C0\uAAF6\uABED\u{10A3F}\u{11046}\u{11070}\u{1107F}\u{110B9}\u{11133}\u{11134}\u{111C0}\u{11235}\u{112EA}\u{1134D}\u{113CE}-\u{113D0}\u{11442}\u{114C2}\u{115BF}\u{1163F}\u{116B6}\u{1172B}\u{11839}\u{1193D}\u{1193E}\u{119E0}\u{11A34}\u{11A47}\u{11A99}\u{11C3F}\u{11D44}\u{11D45}\u{11D97}\u{11F41}\u{11F42}\u{1612F}]$/u;
/**
 * A letter of a script whose letters join (DerivedJoiningType.txt of Unicode 18.0 gives joining types to these alone): a
 * ZWNJ between two of them is free or counted (FREE_NON_JOINING, `joiningType`); beside anything else it is marked.
 */
const JOINING_LETTER = /^(?=\p{L})[\p{sc=Arabic}\p{sc=Syriac}\p{sc=Nko}\p{sc=Mongolian}\p{sc=Mandaic}\p{sc=Manichaean}\p{sc=Psalter_Pahlavi}\p{sc=Hanifi_Rohingya}\p{sc=Sogdian}\p{sc=Old_Uyghur}\p{sc=Chorasmian}\p{sc=Adlam}\p{sc=Phags_Pa}]$/u;
/**
 * Unicode's Joining_Type (#1141): one line a type, or several for a long one, its letter first (C join-causing, D
 * dual-joining, L joining only what follows, R joining only what precedes, T transparent), then its code points and
 * ranges in hexadecimal; every other code point is U, non-joining. From DerivedJoiningType.txt of Unicode 18.0 (sha256
 * e2408ff2c92b175b0f7bf62c989bbb54c7b077528fe31f8d69b96fa09e7d61ed), the version the virama and the scripts above are
 * taken from, written by `node engine/scripts/joining-types.ts DerivedJoiningType.txt`, which says how to fetch it.
 * Nothing is fetched at build or test time.
 */
const JOINING_TYPES = `
C 0640 07FA 0883-0885 180A 200D
D 0620 0626 0628 062A-062E 0633-063F 0641-0647 0649-064A 066E-066F 0678-0687 069A-06BF 06C1-06C2 06CC 06CE 06D0-06D1
D 06FA-06FC 06FF 0712-0714 071A-071D 071F-0727 0729 072B 072D-072E 074E-0758 075C-076A 076D-0770 0772 0775-0777
D 077A-077F 07CA-07EA 0841-0845 0848 084A-0853 0855 0860 0862-0865 0868 0886 0889-088D 088F 08A0-08A9 08AF-08B0
D 08B3-08B8 08BA-08C8 1807 1820-1878 1887-18A8 18AA A840-A871 10AC0-10AC4 10AD3-10AD6 10AD8-10ADC 10ADE-10AE0
D 10AEB-10AEE 10B80 10B82 10B86-10B88 10B8A-10B8B 10B8D 10B90 10BAD-10BAE 10D01-10D21 10D23 10EC3-10EC4 10EC6-10EC7
D 10F30-10F32 10F34-10F44 10F51-10F53 10F70-10F73 10F76-10F81 10FB0 10FB2-10FB3 10FB8 10FBB-10FBC 10FBE-10FBF 10FC1
D 10FC4 10FCA 1E900-1E943
L A872 10ACD 10AD7 10D00 10ED9-10EEE 10FCB
R 0622-0625 0627 0629 062F-0632 0648 0671-0673 0675-0677 0688-0699 06C0 06C3-06CB 06CD 06CF 06D2-06D3 06D5 06EE-06EF
R 0710 0715-0719 071E 0728 072A 072C 072F 074D 0759-075B 076B-076C 0771 0773-0774 0778-0779 0840 0846-0847 0849 0854
R 0856-0858 0867 0869-086A 0870-0882 088E 08AA-08AC 08AE 08B1-08B2 08B9 10AC5 10AC7 10AC9-10ACA 10ACE-10AD2 10ADD
R 10AE1 10AE4 10AEF 10B81 10B83-10B85 10B89 10B8C 10B8E-10B8F 10B91 10BA9-10BAC 10D22 10EC2 10F33 10F54 10F74-10F75
R 10FB4-10FB6 10FB9-10FBA 10FBD 10FC2-10FC3 10FC9
T 00AD 0300-036F 0483-0489 0591-05BD 05BF 05C1-05C2 05C4-05C5 05C7-05C9 0610-061A 061C 064B-065F 0670 06D6-06DC
T 06DF-06E4 06E7-06E8 06EA-06ED 070F 0711 0730-074A 07A6-07B0 07EB-07F3 07FD 0816-0819 081B-0823 0825-0827 0829-082D
T 0859-085B 0897-089F 08CA-08E1 08E3-0902 093A 093C 0941-0948 094D 0951-0957 0962-0963 0981 09BC 09C1-09C4 09CD
T 09E2-09E3 09FE 0A01-0A02 0A3C 0A41-0A42 0A47-0A48 0A4B-0A4D 0A51 0A70-0A71 0A75 0A81-0A82 0ABC 0AC1-0AC5 0AC7-0AC8
T 0ACD 0AE2-0AE3 0AFA-0AFF 0B01 0B3C 0B3F 0B41-0B44 0B4D 0B53-0B56 0B62-0B63 0B82 0BC0 0BCD 0C00 0C04 0C3C 0C3E-0C40
T 0C46-0C48 0C4A-0C4D 0C55-0C56 0C62-0C63 0C81 0CBC 0CBF 0CC6 0CCC-0CCD 0CE2-0CE3 0D00-0D01 0D3B-0D3C 0D41-0D44 0D4D
T 0D62-0D63 0D81 0DCA 0DD2-0DD4 0DD6 0E31 0E34-0E3A 0E47-0E4E 0EB1 0EB4-0EBC 0EC8-0ECE 0F18-0F19 0F35 0F37 0F39
T 0F71-0F7E 0F80-0F84 0F86-0F87 0F8D-0F97 0F99-0FBC 0FC6 102D-1030 1032-1037 1039-103A 103D-103E 1058-1059 105E-1060
T 1071-1074 1082 1085-1086 108D 109D 135D-135F 1712-1714 1732-1733 1752-1753 1772-1773 17B4-17B5 17B7-17BD 17C6
T 17C9-17D3 17DD 180B-180D 180F 1885-1886 18A9 1920-1922 1927-1928 1932 1939-193B 1A17-1A18 1A1B 1A56 1A58-1A5E 1A60
T 1A62 1A65-1A6C 1A73-1A7C 1A7F 1AB0-1AF0 1B00-1B03 1B34 1B36-1B3A 1B3C 1B42 1B6B-1B73 1B80-1B81 1BA2-1BA5 1BA8-1BA9
T 1BAB-1BAD 1BE6 1BE8-1BE9 1BED 1BEF-1BF1 1C2C-1C33 1C36-1C37 1CD0-1CD2 1CD4-1CE0 1CE2-1CE8 1CED 1CF4 1CF8-1CF9
T 1DC0-1DFF 200B 200E-200F 202A-202E 2060-2064 206A-206F 20D0-20F0 2CEF-2CF1 2D7F 2DE0-2DFF 302A-302D 3099-309A
T A66F-A672 A674-A67D A69E-A69F A6F0-A6F1 A802 A806 A80B A825-A826 A82C A8C4-A8C5 A8E0-A8F1 A8FF A926-A92D A947-A951
T A980-A982 A9B3 A9B6-A9B9 A9BC-A9BD A9E5 AA29-AA2E AA31-AA32 AA35-AA36 AA43 AA4C AA7C AAB0 AAB2-AAB4 AAB7-AAB8
T AABE-AABF AAC1 AAEC-AAED AAF6 ABE5 ABE8 ABED FB1E FE00-FE0F FE20-FE2F FEFF FFF9-FFFB 101FD 102E0 10376-1037A
T 10A01-10A03 10A05-10A06 10A0C-10A0F 10A38-10A3A 10A3F 10AE5-10AE6 10D24-10D27 10D69-10D6D 10EAB-10EAC 10ECB-10ECF
T 10EF0-10EFF 10F46-10F50 10F82-10F85 11001 11038-11046 11070 11073-11074 1107F-11081 110B3-110B6 110B9-110BA 110C2
T 11100-11102 11127-1112B 1112D-11134 11173 11180-11181 111B6-111BE 111C9-111CC 111CF 1122F-11231 11234 11236-11237
T 1123E 11241 112DF 112E3-112EA 11300-11301 1133B-1133C 11340 11366-1136C 11370-11374 113BB-113C0 113CE 113D0 113D2
T 113E1-113E2 11438-1143F 11442-11444 11446 1145E 114B3-114B8 114BA 114BF-114C0 114C2-114C3 115B2-115B5 115BC-115BD
T 115BF-115C0 115DC-115DD 11633-1163A 1163D 1163F-11640 116AB 116AD 116B0-116B5 116B7 1171D 1171F 11722-11725
T 11727-1172B 1182F-11837 11839-1183A 1193B-1193C 1193E 11943 119D4-119D7 119DA-119DB 119E0 11A01-11A0A 11A33-11A38
T 11A3B-11A3E 11A47 11A51-11A56 11A59-11A5B 11A8A-11A96 11A98-11A99 11B60 11B62-11B64 11B66 11C30-11C36 11C38-11C3D
T 11C3F 11C92-11CA7 11CAA-11CB0 11CB2-11CB3 11CB5-11CB6 11D31-11D36 11D3A 11D3C-11D3D 11D3F-11D45 11D47 11D90-11D91
T 11D95 11D97 11DF0 11EF3-11EF4 11F00-11F01 11F36-11F3A 11F40 11F42 11F5A 13430-13440 13447-13455 1611E-16129
T 1612D-1612F 16AF0-16AF4 16B30-16B36 16F4F 16F8F-16F92 16FE4 1BC9D-1BC9E 1BCA0-1BCA3 1CF00-1CF2D 1CF30-1CF46
T 1D127-1D128 1D167-1D169 1D173-1D182 1D185-1D18B 1D1AA-1D1AD 1D242-1D244 1D25B-1D25C 1DA00-1DA36 1DA3B-1DA6C 1DA75
T 1DA84 1DA9B-1DA9F 1DAA1-1DAAF 1E000-1E006 1E008-1E018 1E01B-1E021 1E023-1E024 1E026-1E02A 1E08F 1E130-1E136 1E2AE
T 1E2EC-1E2EF 1E4EC-1E4EF 1E5EE-1E5EF 1E6E3 1E6E6 1E6EE-1E6EF 1E6F5 1E8D0-1E8D6 1E944-1E94B E0001 E0020-E007F
T E0100-E01EF
`;
/** JOINING_TYPES read once: [first, last, type] by first code point, for a binary search. */
const JOINING_RANGES: readonly (readonly [number, number, string])[] = JOINING_TYPES.trim()
	.split("\n")
	.flatMap((line) => {
		const [type, ...spans] = line.split(" ");
		return spans.map((span) => {
			const [first, last = first] = span.split("-");
			return [parseInt(first!, 16), parseInt(last!, 16), type!] as const;
		});
	})
	.sort((a, b) => a[0] - b[0]);

/** The Joining_Type of `point`, one code point, by JOINING_TYPES: "U" for one it does not list, and for "". */
export function joiningType(point: string): string {
	if (point === "") return "U";
	const code = point.codePointAt(0)!;
	let low = 0;
	let high = JOINING_RANGES.length - 1;
	while (low <= high) {
		const middle = (low + high) >> 1;
		const [first, last, type] = JOINING_RANGES[middle]!;
		if (code < first) high = middle - 1;
		else if (code > last) low = middle + 1;
		else return type;
	}
	return "U";
}

/**
 * The character beside position `at` of `text` that a ZWNJ there joins or keeps apart: looking back (`step` -1, what ends
 * at `at`) or on (+1, what starts there), past transparent characters (Joining_Type T: marks, and format characters,
 * which are marked on their own) as the standard skips them, four at most, as a letter carries; "" at the text's edge,
 * or the fifth transparent character. A ZWNJ beside the edge is marked, and beside a fifth transparent character marked
 * too, but for one: Adlam's nasalization mark (U+1E94B) is a letter (Lm) of a joining script, so beside it a ZWNJ is
 * counted (never free: it is no Arabic letter, FREE_NON_JOINING). `ownMarks`: whether every character skipped was a
 * transparent one of the Arabic block itself (U+0600 to U+06FF), which the phone's Arabic fonts draw on their letter, as
 * a free ZWNJ needs (#1141's second read): a Latin accent, a mark of Arabic Extended-A or a selector between may be drawn
 * in another font or as a box, which breaks the join with no ZWNJ.
 */
function besideNonJoiner(text: string, at: number, step: -1 | 1): { point: string; ownMarks: boolean } {
	const next = () => (step < 0 ? pointBefore(text, at) : pointAt(text, at));
	let point = next();
	let ownMarks = true;
	for (let skipped = 0; skipped < 4 && point !== "" && joiningType(point) === "T"; skipped++) {
		const code = point.codePointAt(0)!;
		if (code < 0x600 || code > 0x6ff) ownMarks = false;
		at += step * point.length;
		point = next();
	}
	return { point, ownMarks };
}
/**
 * What the approximations have let through so far, counted across one card (#1116's read): every string and key of one
 * approval or one request for more reach shares it (`maskValue`), so splitting a payload across many of them gains
 * nothing; a text checked alone has one of its own.
 */
export type Allowance = { selectors: number; nonJoiners: number };
const newAllowance = (): Allowance => ({ selectors: 0, nonJoiners: 0 });
/**
 * The most selectors one card may hold, over all its texts, where they are taken by approximation (#1116's read): VS1 to VS14 after a base of
 * STANDARDIZED_BASE's kinds, and VS17 to VS256 after a CJK ideograph. Each carries at most 8 bits unseen (VS17 to VS256
 * are 240 choices, with VS1 to VS14 and none, 255 after an ideograph), so four carry at most 4 bytes; a name written with
 * two or three ideographic variants passes, and so do a few names with one each in separate fields; a payload a byte
 * per ideograph is marked at its fifth, in one string or across many.
 */
export const APPROXIMATED_SELECTORS = 4;
/**
 * Where a ZWNJ is free (#1141): between two letters of the Arabic script that the phone's fonts all draw (Courier New,
 * SF Arabic and Geeza Pro, iOS 27.2's own files: U+0621 to U+063A, U+0641 to U+06FF and U+0750 to U+076D), where
 * Persian, Arabic, Urdu, Pashto, Sindhi, Uyghur and Kurdish write, that would join without it (the one before
 * Joining_Type D or L, the one after D or R, RFC 5892's CONTEXTJ), with only the Arabic block's own marks between
 * (`besideNonJoiner`'s `ownMarks`): there it shows as the break it makes. Nowhere else (#1141's reads): letters of two
 * scripts never join, nor glyphs of two fonts, so a ZWNJ between them draws nothing; and a script, block or letter the
 * phone may have no font for is drawn in another font, or as boxes alike, joined or not. Seen in an iOS 27.2 simulator
 * (#1180): beside every letter it frees, in both of the approval card's fonts, a ZWNJ changes the glyphs drawn. When iOS
 * changes its fonts, check again before trusting these ranges, and take out any letter beside which it draws nothing
 * (docs/iphone.md 5.7).
 */
const FREE_NON_JOINING = /^(?=\p{L})(?=\p{sc=Arabic})[\u0621-\u063A\u0641-\u06FF\u0750-\u076D]$/u;
/**
 * The most ZWNJs one card may hold, over all its texts, between letters of a joining script that are not free
 * (FREE_NON_JOINING; #1116's read, #1141): where no join would have formed (the letter before is of any Joining_Type but
 * D or L, or the letter after of any but D or R), between letters of two scripts, or in another script or block. Each
 * may draw nothing and carry a bit unseen (there or not), so 32 carry at most 4 bytes, and with the selectors' 4 a card
 * carries at most 8 bytes through the two. Ordinary Persian writes its non-joiners at a prefix, a plural or a suffix
 * after an Arabic letter that joins (می‌خواهم, کتاب‌ها, خانه‌ام), where they are free, so its pages pass; it counts
 * one only where a writer adds one after ا د ذ ر ز ژ و, which shows nothing. Each non-joiner `readsOtherwise` judges,
 * free or counted, costs about 70 ns, 200 on a busy Mac (#1163's read, #1180): the free ones as many as a text holds,
 * these at most this many and one a card, so a higher limit costs no time worth weighing; what it costs is 4 bytes
 * unseen for every 32 more (docs/iphone.md 4.5).
 */
export const INVISIBLE_NON_JOINERS = 32;
/** England's, Scotland's and Wales's flags: the black flag, the tag letters of their names, and the cancel tag. */
const SUBDIVISION_FLAGS = /\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}/gu;

/** The code point that ends at `at` in `text` (exclusive), or "" at its start. */
function pointBefore(text: string, at: number): string {
	if (at <= 0) return "";
	const low = text.charCodeAt(at - 1);
	if (at >= 2 && low >= 0xdc00 && low <= 0xdfff) {
		const high = text.charCodeAt(at - 2);
		if (high >= 0xd800 && high <= 0xdbff) return text.slice(at - 2, at);
	}
	return text[at - 1]!;
}

/** The code point that starts at `at` in `text`, or "" at its end. */
const pointAt = (text: string, at: number): string => (at >= text.length ? "" : String.fromCodePoint(text.codePointAt(at)!));

/**
 * Whether `text` holds a character that makes it read on a card other than it runs (#1088, #1116): one of MAY_HIDE,
 * but for a variation selector or a joiner where it applies, each alone:
 * - VS15 or VS16 right after an emoji character (❤️, ☺︎, a keycap's 1️⃣);
 * - VS1 to VS14 right after a base STANDARDIZED_BASE allows; VS17 to VS256 right after a CJK unified ideograph; at most
 *   APPROXIMATED_SELECTORS of the two in one card (`allowance`, or in this text alone);
 * - a ZWJ between two emoji (👨‍👩‍👧, 🏳️‍🌈, 👩🏻‍💻), at most EMOJI_JOINS in one sequence, or right after a virama;
 * - a ZWNJ right after a virama, or between two letters of a script whose letters join, transparent characters between
 *   them skipped (`besideNonJoiner`): free between two Arabic letters that would join without it (FREE_NON_JOINING),
 *   which it visibly keeps apart; elsewhere
 *   at most INVISIBLE_NON_JOINERS in one card (#1141);
 * - the tag characters of England's, Scotland's and Wales's flags, and no other: each draws as a flag of its own, so they
 *   carry only the visible choice of one of three.
 * Anything else of them, one after another or after a character it does not apply to, could carry a payload no card
 * shows: marked. When in doubt it is marked: a false mark costs the person a glance at the Mac, a missed one hides a
 * payload.
 */
export function readsOtherwise(given: string, allowance: Allowance = newAllowance()): boolean {
	if (!MAY_HIDE_ANY.test(given)) return false;
	const text = given.replace(SUBDIVISION_FLAGS, "\u{1F3F4}");
	// The emoji ZWJ sequence the last joiner was in: where that joiner was, and how many the sequence has so far.
	let joined = { at: -2, count: 0 };
	for (const found of text.matchAll(MAY_HIDE)) {
		const at = found.index;
		const point = found[0];
		const code = point.codePointAt(0)!;
		const before = pointBefore(text, at);
		if (code === 0xfe0e || code === 0xfe0f) {
			// A digit, # or * is an emoji character only as a keycap's base: a command's digits carry no selector.
			if (EMOJI_SELECTOR_BASE.test(before) && (before.charCodeAt(0) > 0x7f || pointAt(text, at + 1) === "\u20E3")) continue;
		} else if (code >= 0xfe00 && code <= 0xfe0d) {
			if (STANDARDIZED_BASE.test(before) && ++allowance.selectors <= APPROXIMATED_SELECTORS) continue;
		} else if (code >= 0xe0100 && code <= 0xe01ef) {
			if (IDEOGRAPHIC_BASE.test(before) && ++allowance.selectors <= APPROXIMATED_SELECTORS) continue;
		} else if (code === 0x200d) {
			if (VIRAMA.test(before)) continue;
			const element = before === "\uFE0F" ? pointBefore(text, at - 1) : before;
			if ((before === "\uFE0F" ? PICTOGRAPHIC : EMOJI_ELEMENT).test(element) && PICTOGRAPHIC.test(pointAt(text, at + 1))) {
				// The same sequence as the last joiner when only that joiner's next element stands between them.
				const between = text.slice(joined.at + 1, at);
				const same = joined.at >= 0 && /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F]+$/u.test(between) && between.length <= 6;
				joined = { at, count: same ? joined.count + 1 : 1 };
				if (joined.count <= EMOJI_JOINS) continue;
			}
		} else if (code === 0x200c) {
			if (VIRAMA.test(before)) continue;
			const { point: left, ownMarks: leftOwn } = besideNonJoiner(text, at, -1);
			const { point: right, ownMarks: rightOwn } = besideNonJoiner(text, at + 1, 1);
			if (JOINING_LETTER.test(left) && JOINING_LETTER.test(right)) {
				// Between two Arabic letters that would join without it, it shows as the break it makes (#1141). Anything else
				// is counted: two scripts, another script or block, a letter that joins on neither side; when in doubt, it
				// may be invisible.
				const forward = joiningType(left);
				const backward = joiningType(right);
				const free = leftOwn && rightOwn && FREE_NON_JOINING.test(left) && FREE_NON_JOINING.test(right);
				if (free && (forward === "D" || forward === "L") && (backward === "D" || backward === "R")) continue;
				if (++allowance.nonJoiners <= INVISIBLE_NON_JOINERS) continue;
			}
		}
		return true;
	}
	return false;
}

/** Whether a device's copy of `value` would hide anything of it: then a device may not allow it (answers.ts). */
export function hidesSomething(value: unknown): boolean {
	const masking = { hidden: false };
	try {
		maskValue(value, masking);
	} catch {
		return true;
	}
	return masking.hidden;
}

// ---- The devices' log (4.4)

type Params = Record<string, unknown>;

/**
 * `PI2_DEVICE_FAULT`, a test switch: the method whose log line, and whose handling from a device's line or a mailbox
 * item, throw before the request's own `try` (remote.ts), so that engine/test/devices.ts can show that neither ends the
 * engine.
 */
export const DEVICE_FAULT = testSwitch("PI2_DEVICE_FAULT");

/**
 * `PI2_DEVICE_FAULT_AFTER`, a test switch: the method whose answer goes out and whose step after it throws (remote.ts),
 * so that engine/test/devices.ts can show that a device gets one answer per request id and the log says the request was
 * answered (#905). A request of that method asked with the id "after-answer" meets it.
 */
export const DEVICE_FAULT_AFTER = testSwitch("PI2_DEVICE_FAULT_AFTER");

const actions: Record<string, string> = {
	pair: "Paired", attach: "Attached", resume: "Resumed", suspend: "Suspended", leave: "Unpaired itself on the phone",
	presenceKey: "Offered a new Face ID key",
	"devices.acceptPresenceKey": "Its new Face ID key was accepted on the Mac",
	"devices.refusePresenceKey": "Its new Face ID key was refused on the Mac",
	"devices.forgetSelf": "Unpaired itself", "sideChat.open": "Opened the side chat",
	submit: "Sent a message", continue: "Continued", abort: "Stopped", withdraw: "Took back a message",
	"conversation.create": "Started a conversation", "conversation.export": "Exported",
	"conversation.rename": "Renamed a conversation", "conversation.delete": "Deleted",
	"conversation.configure": "Changed settings for a conversation", "conversation.archive": "Archived a conversation",
	"inbox.decide": "Answered an approval", "inbox.answer": "Answered a question", "needs.answer": "Answered under Needs you",
	"agents.allowEverything": "Changed Allow everything", "agents.save": "Changed an agent's settings",
	"settings.setAgentDefault": "Set the default model for new agents",
	"github.merge": "Merged a pull request", "github.settle": "Marked a write", "work.act": "Acted on work",
	"pushes.set": "Changed notifications", "pushes.follow": "Changed a Live Activity",
	"projects.folders": "Asked for the folders offered for a new project", "projects.create": "Made a project",
	"projects.archive": "Archived a project", "files.preview": "Showed a file",
	"teams.setPreview": "Changed the teams preview", "teams.startFresh": "Started a fresh conversation with a team",
	"wakeups.save": "Saved a wake-up", "wakeups.turnOff": "Turned a wake-up off", "wakeups.delete": "Deleted a wake-up", "wakeups.runNow": "Ran a wake-up now",
};
const sideActions: Record<string, string> = {
	"sideChat.open": "Opened the side chat", submit: "Asked the side chat", continue: "Continued the side chat",
	abort: "Stopped the side chat", "conversation.archive": "Put away the side chat",
	"conversation.compact": "Summarised the side chat", "conversation.reset": "Started the side chat afresh",
	"conversation.dismissCompactionError": "Dismissed a failed summary in the side chat",
	"conversation.carryOn": "Carried on in the side chat", "conversation.configure": "Changed the side chats' settings",
};
const workVerbs: Record<string, string> = {
	file: "Filed", take: "Took", assign: "Assigned", release: "Released", wait: "Marked waiting on", block: "Blocked",
	resume: "Resumed", finish: "Finished", close: "Closed", reopen: "Reopened", note: "Noted", edit: "Edited", classify: "Classified",
};
const wholeNumber = (id: unknown): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0;
const projectId = (id: unknown): id is string => typeof id === "string" && /^p-[0-9a-f]{6}(?:[0-9a-f]{2}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?$/.test(id);
const lastPart = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;
const fields = (value: unknown): Params => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Params : {};

export function summarize(given: string, oversized = false): string {
	const method = loggedMethod(given);
	return oversized ? `${method}: refused for the text it carries` : actions[method] ?? method;
}

type LogWords = Pick<DeviceLogEntry, "summary" | "labels" | "logTargets">;
const logValue = (value: string, tail = false): string => {
	if (value.length <= 120) return value;
	return tail ? `…${value.slice(-119).replace(/^\p{Cs}/u, "")}` : `${value.slice(0, 119).replace(/\p{Cs}$/u, "")}…`;
};
function logLabel(kind: LabelKind, value: unknown, show: (text: string) => string = (text) => text): LogLabel | undefined {
	if (typeof value !== "string") return undefined;
	const shown = logValue(logLine(show(logLine(value))), kind === "filePath");
	return shown === "" ? undefined : { kind, value: shown };
}

/** Snapshot an admitted request before it changes its target. Only a successful handler publishes these details. */
export function describeDeviceAction(given: string, params: Params, side = false, withdrawnFrom?: number,
	wakeTarget?: (id: string) => { projectId: string; team: string } | undefined): LogWords {
	const method = loggedMethod(given);
	const generic = summarize(method);
	try {
		const labels: LogLabel[] = [];
		const logTargets: string[] = [];
		const add = (entry: LogLabel | undefined) => { if (entry !== undefined) labels.push(entry); };
		const work = method.startsWith("work.") || method.startsWith("github.");
		const list = work && typeof params.list === "string" ? params.list : undefined;
		const id = params.id;
		const project = side && method !== "sideChat.open" ? (wholeNumber(id) ? names?.sideChat?.(id) : undefined)
			: method === "projects.archive" || method === "projects.set" || method === "projects.startFresh" ? id
				: method === "pushes.set" ? fields(params.project).id : method === "needs.answer" ? (typeof id === "string" ? names?.needProject?.(id) : undefined)
					: work || ["projects.rules.add", "projects.addAgent", "sideChat.open", "pushes.follow"].includes(method) ? params.projectId : undefined;
		const name = projectId(project) ? names?.project(project) : undefined;
		const p = name === undefined ? "" : ` in project ${shortId(project as string)}`;
		if (name !== undefined) {
			logTargets.push(project as string);
			if (list === undefined) add(logLabel("projectName", name));
		}
		const conversation = side ? undefined : method === "withdraw" ? withdrawnFrom : id;
		const title = (method === "withdraw" || deviceConversationParams(method)?.includes("id")) && wholeNumber(conversation) ? names?.conversation(conversation) : undefined;
		const c = title === undefined ? "" : ` conversation #${conversation}`;
		if (title !== undefined) {
			logTargets.push(String(conversation));
			if (method !== "conversation.rename") add(logLabel("conversationTitle", title));
		}
		const model = fields(params.model);
		const addModel = () => {
			if (typeof model.provider === "string" && typeof model.modelId === "string") add(logLabel("model", `${logLine(model.provider)}/${logLine(model.modelId)}`));
		};
		let summary = generic;
		if (side && Object.hasOwn(sideActions, method) && p !== "") {
			summary = sideActions[method] + p;
			if (method === "conversation.carryOn" || method === "conversation.configure") addModel();
			if (method === "conversation.configure") add(logLabel("thinking", params.thinkingLevel === null ? "off" : params.thinkingLevel));
		} else switch (method) {
			case "submit": case "withdraw": summary += c && ` in${c}`; break;
			case "continue": case "abort": case "conversation.export": case "conversation.delete": summary += c; break;
			case "conversation.configure": if (c) summary = `Changed settings for${c}`; break;
			case "conversation.archive": if (c) summary = `Archived${c}`; break;
			case "conversation.rename": if (c) { summary = `Renamed${c}`; add(logLabel("requestedTitle", params.title)); } break;
			case "files.preview": if (c) { summary += ` in${c}`; add(logLabel("filePath", params.path, previewedPath)); } break;
			case "conversation.create": if (params.confirmLimit !== undefined) summary += " past a limit"; break;
			case "inbox.decide": if (["once", "always", "rule", "deny"].includes(params.decision as string)) summary += `: ${params.decision}`; break;
			case "agents.allowEverything": summary = `Turned Allow everything ${params.on === true ? "on" : "off"}`; break;
			case "agents.save": {
				const agent = fields(params.agent);
				const stored = typeof agent.id === "string" ? names?.readFolders?.(agent.id) : undefined;
				// These records don't attest which characters were generated rather than taken from a name.
				if (stored !== undefined) for (const entry of foldersChanged(stored, agent.readFolders)) add(entry);
				break;
			}
			case "settings.setAgentDefault": if (params.model === null) summary += " to the model used last"; else addModel(); break;
			case "projects.archive": if (p) summary = `Archived project ${shortId(project as string)}`; break;
			case "needs.answer": summary += p; break;
			case "github.merge": if (p && wholeNumber(params.number)) summary = `Merged pull request #${params.number}${p}`; break;
			case "github.settle": if (p) summary += ` ${params.happened === true ? "done" : "not done"}${p}`; break;
			case "work.act": if (p && wholeNumber(id) && typeof params.action === "string" && Object.hasOwn(workVerbs, params.action)) summary = `${workVerbs[params.action]} work #${id}${p}`; break;
			case "pushes.set": {
				const switches = (["needs", "limits", "answers"] as const).filter((key) => typeof params[key] === "boolean").map((key) => `${key} ${params[key] === true ? "on" : "off"}`);
				if (p) switches.push(`${fields(params.project).quiet === true ? "quieted" : "unquieted"} project ${shortId(project as string)}`);
				if (switches.length) summary = `Notifications: ${switches.join(", ")}`;
				break;
			}
			case "pushes.follow": if (p) summary = `${params.on === true ? "Followed" : "Stopped following"} project ${shortId(project as string)} in a Live Activity`; break;
			case "projects.create": add(logLabel("projectFolder", params.folder, lastPart)); if (params.template != null) summary += " with a copy of a template"; break;
			case "teams.setPreview": summary = `Turned the teams preview ${params.on === true ? "on" : params.on === false ? "off" : "?"}`; break;
			case "teams.startFresh": {
				const team = typeof params.teamId === "string" ? teamForLogLine(params.teamId) : undefined;
				if (team !== undefined && teamShown(team.id, team.projectId, "device")) summary = `Started a fresh conversation with team ${shortId(team.id)} (project ${shortId(team.projectId)})`;
				break;
			}
			case "wakeups.save": case "wakeups.turnOff": case "wakeups.delete": case "wakeups.runNow": {
				const input = method === "wakeups.save" ? fields(params.wakeup) : params;
				const making = method === "wakeups.save" && !Object.hasOwn(input, "id");
				const info = making && typeof input.projectId === "string" && typeof input.team === "string" ? { projectId: input.projectId, team: input.team }
					: typeof input.id === "string" && deviceSees({ wakeup: input.id }) ? wakeTarget?.(input.id) : undefined;
				if (!info || !teamShown(info.team, info.projectId, "device") || !deviceSees({ team: info.team })) break;
				const team = shortId(logLine(info.team)), project = shortId(logLine(info.projectId));
				const wake = `wake-up ${clip(logLine(String(input.id)), 60)} of team ${team}`;
				const verb = method === "wakeups.save" ? making ? `Made a wake-up of team ${team}` : `Saved ${wake}`
					: method === "wakeups.turnOff" ? `Turned ${wake} off` : method === "wakeups.delete" ? `Deleted ${wake}`
						: `Ran ${wake} now${params.confirmLimit === undefined ? "" : ", past the project's limit"}`;
				summary = `${verb} (project ${project})`;
				break;
			}
			default: summary += c ? ` in${c}` : p;
		}
		if (list !== undefined && deviceSees({ list })) {
			const verified = /^gh:[\w.-]+\/[\w.-]+$/.test(list) ? list.slice(3) : /^pi2:[pt]-[0-9a-f-]{6,36}$/.test(list) ? shortId(list.slice(4)) : "";
			if (verified) { summary += ` (list ${verified})`; logTargets.push(list); }
		}
		return { summary, ...(labels.length ? { labels: labels.slice(0, 4) } : {}), ...(logTargets.length ? { logTargets } : {}) };
	} catch {
		return { summary: generic };
	}
}

function foldersChanged(stored: readonly string[], wanted: unknown): LogLabel[] {
	if (!Array.isArray(wanted)) return [];
	const given = readFoldersAsStored(stored, wanted.filter((path): path is string => typeof path === "string"), maskKeys);
	const changed = (paths: readonly string[], other: readonly string[], kind: LabelKind): LogLabel[] => {
		const names = paths.filter((path) => !other.includes(path)).map((path) => lastPart(logLine(path))).filter(Boolean);
		const label = logLabel(kind, names.join(", "));
		return label === undefined ? [] : [label];
	};
	return [...changed(given, stored, "foldersAdded"), ...changed(stored, given, "foldersRemoved")];
}

// ---- How the lines teams add name what they name (iphone.md 4.6, projects.md 15.9 "Names too"; #1462)
//
// By id, never by a name or a title an agent may have supplied (a lead's name, so a team's, a wake-up's title), and only
// through `deviceSees` (teams.ts): what the device may see by its id cut short, as "team t-3f2a9c"; what it may not see,
// or what does not exist, alike, by the id it sent, cut as any text a device sent is. The line is made before the
// handler runs, as every line is, so it reads the same for a hidden one as for an unknown one.

/**
 * What a device sent where an id goes, as the log repeats it: cleaned and masked as a line is (`logLine`) before it is
 * cut to 60 characters, and quoted as what it sent, never laid out as the line's own words (its own quotation marks made
 * plain ones).
 */
const sentId = (value: unknown) => `“${clip(logLine(said(value)).replace(/[“”]/g, '"'), 60)}”`;
/** A team's or a project's id cut to its kind's two characters and six more: "t-3f2a9c", "p-6f0c1a". */
const shortId = (id: string) => id.slice(0, 8);

/** A team in a line: "team t-3f2a9c" (the top team by its project's id), or the id as sent for one the device may not see. */
export function teamNamed(id: unknown): string {
	return `team ${typeof id === "string" && deviceSees({ team: id }) ? shortId(id) : sentId(id)}`;
}

/** A project in a line teams add: "project p-6f0c1a", by its id, never its name, which the orchestrator may set (15.9). */
export function projectNamed(id: unknown): string {
	return `project ${typeof id === "string" && deviceSees({ team: id }) ? shortId(id) : sentId(id)}`;
}

/** A list in a line: "list t-3f2a9c" for one kept by pi², "list acme/shop-api" for a repository's; the id as sent if unseen. */
export function listNamed(list: unknown): string {
	if (typeof list !== "string" || !deviceSees({ list })) return `list ${sentId(list)}`;
	return `list ${list.startsWith("gh:") ? clip(logLine(list.slice(3)), 60) : shortId(list.slice(4))}`;
}

/**
 * The refusal of a list a device may not name (teams.ts, `deviceListRefused`): "Unknown list: <list>", the list as sent
 * cleaned and masked as a line is before it is cut to 60 characters, so that no part of a masked value survives the cut,
 * in the answer or in the log's `why`.
 */
export function unknownListWords(list: unknown): string {
	return `Unknown list: ${clip(logLine(said(list)), 60)}`;
}

export function unknownWakeWords(id: unknown): string {
	return `Unknown wake-up: ${clip(logLine(said(id)), 60)}`;
}

/** The refusal of a team a device may not see, or that is not there: "Unknown team: <id>", the id as sent, cleaned and cut as a list's is (piece 3). */
export function unknownTeamWords(id: unknown): string {
	return `Unknown team: ${clip(logLine(said(id)), 60)}`;
}

/** A wake-up in a line: "wake-up u12", or the id as sent for one the device may not see. */
export function wakeupNamed(id: unknown): string {
	return `wake-up ${typeof id === "string" && deviceSees({ wakeup: id }) ? clip(id, 12) : sentId(id)}`;
}

/**
 * What a text shows as nothing, or as something other than what is there, in the devices' log and in a push (pushes.ts):
 * one set for both (#997), so that neither lets through what the other takes out. Every control character; every
 * format character (`Cf`: a right-to-left override or another bidirectional control, which could make a path a phone
 * sent read as another, U+202E then "txt.md" showing "dm.txt"; zero-width characters, U+00AD, U+061C, U+2060 to U+2064,
 * the tag characters); the line and paragraph separators; every default-ignorable code point (variation selectors,
 * U+034F, the Hangul fillers); and half a character.
 */
const NOT_SHOWN_IN_TEXT = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
const CONTROL = /^\p{Cc}$/u;
/**
 * What draws as a blank, as RemoteKit's `ShownText.isBlank` has it (#1254, item 97): a space separator of any kind, and
 * the characters Unicode's data names as blanks that are not (UnicodeData.txt of Unicode 18.0): U+2800 BRAILLE PATTERN
 * BLANK, U+303F IDEOGRAPHIC HALF FILL SPACE, U+13441 and U+13442 EGYPTIAN HIEROGLYPH FULL and HALF BLANK, and U+1D159
 * MUSICAL SYMBOL NULL NOTEHEAD; with them, a run of them. The Hangul fillers, U+180E, U+17B4 and U+17B5 are
 * default-ignorable, so NOT_SHOWN_IN_TEXT takes them out first.
 */
const BLANKS = /[\p{Zs}\u2800\u303F\u{13441}\u{13442}\u{1D159}]+/gu;
/**
 * What one line takes out besides NOT_SHOWN_IN_TEXT, as RemoteKit's `ShownText.words` does (#1254, item 97, after
 * #1297's read): every code point with no character assigned (Cn, the noncharacters among them), every private-use one
 * (Co), and U+FFFC OBJECT REPLACEMENT CHARACTER. Which of them draws as a blank gap depends on the fonts a system has
 * (U+0E00, U+FB0F, U+181A to U+181F and others drew as wide blanks in macOS's fallback fonts), so none is kept. Node's
 * Unicode tables may be newer than the phone's: a character assigned since is kept here and taken out there, so the
 * phone never shows more of these than this does; the shared vectors use only code points unassigned in Unicode 18.0.
 */
const NOT_ON_ONE_LINE = /[\p{Cn}\p{Co}\uFFFC]/gu;

/**
 * `text` with nothing in it that would show other than as it reads (#902, #997), before the masks, so that nothing
 * invisible can split a key out of their sight: NOT_SHOWN_IN_TEXT taken out, but what breaks a line. On one line
 * (`"spaces"`, the log's), every control character, a line break among them, and a line or paragraph separator is a
 * space, and NOT_ON_ONE_LINE is taken out too (#1254, item 97). With its lines (`"kept"`, a push's), a line break stays,
 * a line or paragraph separator is one, a tab is a space, and every other control character is taken out; so that two
 * lines never read as one word.
 */
export function unhidden(text: string, lines: "spaces" | "kept" = "spaces"): string {
	return text.replace(lines === "kept" ? NOT_SHOWN_IN_TEXT : ON_ONE_LINE, (found) => unhiddenAs(found, lines));
}

/** What `unhidden` takes out on one line: NOT_SHOWN_IN_TEXT and NOT_ON_ONE_LINE, in one pass. */
const ON_ONE_LINE = new RegExp(`${NOT_SHOWN_IN_TEXT.source}|${NOT_ON_ONE_LINE.source}`, "gu");

/** What `unhidden` puts in the place of one character it found: nothing, a space or a line break. */
function unhiddenAs(found: string, lines: "spaces" | "kept"): string {
	if (found === "\n" || found === "\u2028" || found === "\u2029") return lines === "kept" ? "\n" : " ";
	if (found === "\t") return " ";
	return lines === "spaces" && CONTROL.test(found) ? " " : "";
}

/**
 * `unhidden(text, lines)` masked (`maskKeys`) by what the masks find in it, in `text` as it came, and, on one line, in
 * `text` cleaned as a line with its lines kept is (NOT_SHOWN_IN_TEXT alone, `midway`), all together (#1297's reads). In
 * the cleaned text alone they miss a secret the engine knows whose head and foot held a character cleaning took out (a
 * zero-width, private-use or unassigned one, U+FFFC), since it is found by its text as it was kept; and a key's shape a
 * planted character made start a word that it no longer starts. In the text as it came alone they miss a key such a
 * character splits, and masking it first and cleaning after would leave the key's tail behind the mark. In both they
 * miss a known secret holding a private-use, unassigned or U+FFFC character that was written with zero-width
 * characters beside it (#1254, item 131): `midway` finds it, as the log did before #1297. So each run any of the three
 * finds is hidden in the cleaned text, a run found in `text` or `midway` over the characters that came from it, and the
 * log's line masks at least what it masked before.
 */
export function maskedUnhidden(text: string, lines: "spaces" | "kept" = "spaces"): string {
	const cleaned = unhidden(text, lines);
	const asCame = maskSpans(text);
	// With its lines kept, the cleaned text is `midway` already.
	const midway = lines === "spaces" ? text.replace(NOT_SHOWN_IN_TEXT, (found) => unhiddenAs(found, lines)) : cleaned;
	const inMidway = midway === cleaned ? [] : maskSpans(midway);
	// Nothing found but in the cleaned text, as for most lines: no positions to carry over.
	if (asCame.length === 0 && inMidway.length === 0) return maskKeys(cleaned);
	const toCleaned = firstUnitFrom(origins(text, lines === "kept" ? NOT_SHOWN_IN_TEXT : ON_ONE_LINE, lines));
	const spans = asCame.map(([start, end, mark]): MaskSpan => [toCleaned(start), toCleaned(end), mark]);
	if (inMidway.length > 0) {
		// A span of `midway` is the span of `text` from its first unit's origin to the origin of the unit after its last.
		const fromMidway = origins(text, NOT_SHOWN_IN_TEXT, lines);
		const inText = (unit: number) => (unit < fromMidway.length ? fromMidway[unit]! : text.length);
		for (const [start, end, mark] of inMidway) spans.push([toCleaned(inText(start)), toCleaned(inText(end)), mark]);
	}
	return maskedBy(cleaned, [...spans.filter(([start, end]) => start < end), ...maskSpans(cleaned)], 0);
}

/**
 * For each UTF-16 unit of `text` with what `pattern` finds put as `unhiddenAs` puts it, where in `text` it came from:
 * rising, so that a span of `text` is a span of it.
 */
function origins(text: string, pattern: RegExp, lines: "spaces" | "kept"): number[] {
	const origin: number[] = [];
	let at = 0;
	for (const found of text.matchAll(pattern)) {
		for (let unit = at; unit < found.index; unit++) origin.push(unit);
		for (let unit = 0; unit < unhiddenAs(found[0], lines).length; unit++) origin.push(found.index);
		at = found.index + found[0].length;
	}
	for (let unit = at; unit < text.length; unit++) origin.push(unit);
	return origin;
}

/** Of a text whose units came from `origin` (`origins`), the first unit that came from `point` or after it. */
const firstUnitFrom = (origin: number[]) => (point: number) => {
	let low = 0;
	let high = origin.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (origin[middle]! < point) low = middle + 1;
		else high = middle;
	}
	return low;
};

/**
 * `text` with every run of blanks of any kind (BLANKS) one ordinary space, and none at either end, so that a phone's
 * words cannot push the rest of a line of the Mac's out of sight, or onto a line that reads as another entry (#1254,
 * item 97: the phone's `ShownText.words` does the same, app/Sources/pi2-remote-check/vectors/shown-words.json holding
 * both to it). Only after the masks (`logLine`): a secret the engine knows is found by its text as it was kept, blanks
 * and all, so changing them first would show it (#1297's read). A push keeps its blanks: it may show lines of its own,
 * and a command's spaces are what it runs.
 */
export function blanksCollapsed(text: string): string {
	return text.replace(BLANKS, " ").trim();
}

/**
 * The most combining marks (Mn, Mc and Me) a line of the devices' log keeps on one character, as RemoteKit's
 * `ShownText.words` keeps on the phone (#1254, item 133): four, as a letter carries, the most `besideNonJoiner` skips to
 * find the letter a ZWNJ stands beside. Real writing stays (Vietnamese, Thai, Hebrew's points, Tibetan's stacks, a
 * Devanagari letter with its nukta, vowel sign and anusvara); a stack of dozens on one letter, which draws over the lines
 * around it, keeps its first four. Marks that stand on nothing, at the line's start, are counted alike.
 */
export const MARKS_ON_ONE = 4;
const MARKS_PAST = new RegExp(`(\\p{M}{${MARKS_ON_ONE}})\\p{M}+`, "gu");

/** `text` with no more than MARKS_ON_ONE combining marks in a row: those after them taken out. */
export function marksBounded(text: string): string {
	return text.replace(MARKS_PAST, "$1");
}

/**
 * A line of the devices' log, a summary or a `why`: cleaned and masked (`maskedUnhidden`: what the masks find in the text
 * as it came or once cleaned), then its blanks collapsed and its marks bounded, never before the masks (#1297's reads):
 * a secret the engine knows is found by its text as it was kept, marks and all.
 */
export function logLine(text: string): string {
	return marksBounded(blanksCollapsed(maskedUnhidden(text)));
}

/** A value a device gave, as words: an object or an array as "?", since `String` of one can throw (`{"toString": 1}`). */
const said = (value: unknown) => (typeof value === "object" && value !== null ? "?" : String(value));
/**
 * The file `files.preview` names, for the log (#698): as the link named it, which is its path relative to the
 * conversation's folder for a relative link (`./` and `..` worked out), or its whole path with the home folder as `~`;
 * at most 120 characters, the end kept.
 */
function previewedPath(path: unknown): string {
	if (typeof path !== "string" || path.trim() === "") return "?";
	let text = path.trim().replace(/^file:\/\/(?:localhost)?/i, "");
	const home = homedir();
	if (home.length > 1 && text.startsWith(`${home}/`)) text = `~${text.slice(home.length)}`;
	const names: string[] = [];
	for (const name of text.split("/")) {
		if (name === "" || name === ".") continue;
		if (name === ".." && names.length > 0 && names.at(-1) !== "..") names.pop();
		else names.push(name);
	}
	return `${text.startsWith("/") ? "/" : ""}${names.join("/")}`;
}

/** At most `max` characters of `text`, with an ellipsis where it was cut. */
const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** What the log may name, beside the requests the device lists place. */
const LOG_OWN = new Set(["pair", "attach", "resume", "suspend", "presenceKey", "leave", "unknown"]);
/**
 * The entries one device's flood cannot push out: they stay their 90 days. A new Face ID key's offer and the person's
 * answer to it among them: one key waits at a time, so there are never many.
 */
const LOG_KEPT = new Set(["pair", "suspend", "presenceKey", "devices.acceptPresenceKey", "devices.refusePresenceKey"]);
const MAX_METHOD = 64;
const MAX_SUMMARY = 200;
const MAX_WHY = 200;
/**
 * Each device's share of the log, so that one device cannot push out another's entries (5 devices, 10,000 in all). Of
 * it, what was done and what was refused or failed each keep their newest half whatever the other does (#997).
 */
const MAX_PER_DEVICE = MAX_LOG / MAX_DEVICES;
/**
 * Requests the log keeps apart from a device's ordinary ones once done (#1088), beside any that widened reach (`widens`):
 * the answers for the person, and the copies of data out, whose only record is often this log (4.4).
 */
const OF_RECORD: ReadonlySet<string> = new Set(["inbox.decide", "inbox.answer", "needs.answer", "conversation.export", "files.preview"]);
/**
 * Whether a device's entry is kept apart from its ordinary ones (#1088): a done request that widened reach, answered for
 * the person, or copied data out. Its device's ordinary entries never push one out: only newer ones of its kind, once
 * what was done fills its side of the device's share (1,000, more while refusals leave room), its 90 days and the log's
 * cap of 10,000.
 */
const doneSide = (entry: DeviceLogEntry): boolean => entry.outcome === "done" || (entry.outcome === "unknown" && entry.widens === true);
export const ofRecord = (entry: DeviceLogEntry): boolean => doneSide(entry) && (entry.widens === true || OF_RECORD.has(entry.method));
/**
 * The kind an entry kept apart is counted under (#1116): what widened reach, whatever its method, or the method itself
 * (an export, a file shown, each kind of answer): six kinds.
 */
const recordKind = (entry: DeviceLogEntry): string => (entry.widens === true ? "widens" : entry.method);
/**
 * The newest entries of each kind kept apart that a device's other entries never push out, whatever they are (#1116):
 * its done side's floor (1,000) shared by the six kinds, 166 each, so that no flood of file previews pushes out an
 * export, nor exports an answer. Only newer ones of its own kind, the age and the log's cap push one of those out.
 */
export const KIND_KEPT = Math.floor(MAX_PER_DEVICE / 2 / (OF_RECORD.size + 1));
/** Refusals or failures alike (`mergedBy`), from the same device and path, within this of the first, are one entry. */
const COALESCE_MS = 60_000;

/**
 * What makes a refusal or a failure one with another, for the log's merging (#997): the device, the path, the method,
 * the outcome and the stored action, format, verified targets, labels and reason. Only approved reasons distinguish
 * entries; two rows with no stored reason can merge. Done rows and rows with lossy labels are never merged.
 */
function logIdentity(entry: DeviceLogEntry): string {
	return JSON.stringify([entry.device, entry.path, entry.method, entry.outcome, entry.summary, entry.logFormat, entry.logTargets, entry.labels]);
}
function mergedBy(entry: DeviceLogEntry): string | undefined {
	if (entry.intentId !== undefined || entry.outcome === "done" || entry.labels?.some(({ value }) => value.includes("…") || value.includes(KEY_HIDDEN) || value.includes(SECRET_HIDDEN))) return undefined;
	return JSON.stringify([logIdentity(entry), entry.why]);
}
function sameRepeat(entry: DeviceLogEntry, other: DeviceLogEntry): boolean {
	return entry.at === other.at && entry.why === other.why && logIdentity(entry) === logIdentity(other);
}

/** How long new entries wait in memory before they are written together. */
const FLUSH_MS = 2_000;
/** Entries made and not yet written: the next write takes them all, at most FLUSH_MS after the first. */
const pendingLog: DeviceLogEntry[] = [];
/**
 * The refusal and failure entries made this last minute, by `mergedBy`, with how many like them came since and are not
 * yet written. While its entry waits in `pendingLog`, a repeat adds to the entry itself.
 */
const refusalsMade = new Map<string, { entry: DeviceLogEntry; more: number; lastAt: number }>();
/**
 * Records whose key has moved on to a new entry while they still held `more`: their counts are owed a write, and the
 * next write takes them (#1063). At most one for a key stands at a time: a record is moved here only when its minute
 * is over, so two of one key are at least `COALESCE_MS` apart, and a write comes at most `FLUSH_MS` after the new
 * entry that moved the first — and empties this as it writes.
 */
const refusalsOwed: { entry: DeviceLogEntry; more: number; lastAt: number }[] = [];
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let flushing: Promise<void> = Promise.resolve();

/**
 * Writes what waits in memory, in one commit, after any write already under way. `alongside`, a change to the record
 * of devices made in the same commit, so that neither is stored without the other (a suspension and its entry).
 */
export function flushDeviceLog(alongside?: (doc: DevicesState) => void): Promise<void> {
	return queueLogWrite(alongside);
}

function queueLogWrite(alongside?: (doc: DevicesState) => void, edit?: (entries: DeviceLogEntry[]) => DeviceLogEntry): Promise<void> {
	if (edit === undefined) {
		clearTimeout(flushTimer);
		flushTimer = undefined;
	}
	const write = () => writePending(alongside, edit);
	flushing = flushing.then(write, write);
	return flushing;
}

// An unanswered request must survive until recovery, and recovery until its notice is handed to the Mac.
const owedIntent = (entry: DeviceLogEntry): boolean => entry.intentId !== undefined &&
	(entry.outcome === "asked" || entry.intentNoticeHanded === false);

async function writePending(alongside?: (doc: DevicesState) => void, edit?: (entries: DeviceLogEntry[]) => DeviceLogEntry): Promise<void> {
	// An intent refused for lack of room must not drain an unrelated batch from memory.
	const entries = edit === undefined ? pendingLog.splice(0) : [];
	const counts = edit === undefined
		? [...refusalsMade.values(), ...refusalsOwed.splice(0)].filter((one) => one.more > 0 && !entries.includes(one.entry)).map((one) => ({ ...one })) : [];
	if (edit === undefined) for (const one of refusalsMade.values()) if (!entries.includes(one.entry)) one.more = 0;
	if (entries.length === 0 && counts.length === 0 && alongside === undefined && edit === undefined) return;
	const now = Date.now();
	await harness.commit(async (tx) => {
		if (alongside !== undefined) alongside(await tx.doc(Devices));
		const doc = await tx.doc(DeviceLog);
		for (const { entry, more, lastAt } of counts) {
			const stored = doc.entries.findLast((one) => sameRepeat(one, entry));
			if (stored === undefined) continue;
			stored.count = (stored.count ?? 1) + more;
			stored.lastAt = lastAt;
		}
		const intent = edit?.(doc.entries);
		let kept = [...doc.entries, ...entries].filter((one) => owedIntent(one) || now - (one.lastAt ?? one.at) < KEPT);
		const changed = new Set(entries.map((one) => one.device));
		if (intent !== undefined) changed.add(intent.device);
		for (const device of changed) {
			// Only what the engine itself did is kept past the share: a device's own refused requests, under any name, are in it.
			const mine = kept.filter((one) => one.device === device && !(LOG_KEPT.has(one.method) && one.outcome === "done"));
			if (mine.length <= MAX_PER_DEVICE) continue;
			// Of what is over, the side (done, or refused and failed) past its half gives up its oldest first, so that no
			// flood of refusals or failures, of any request in any words, pushes out what the device did, nor the reverse (#997).
			let over = mine.length - MAX_PER_DEVICE;
			const dropped = new Set<DeviceLogEntry>();
			for (const done of [false, true]) {
				let side = mine.filter((one) => doneSide(one) === done);
				// What was done gives up its ordinary entries first, the oldest first, and what the log keeps apart (`ofRecord`)
				// only once none is left: no number of ordinary requests pushes one of those out (#1088). Of those, each kind's
				// newest KIND_KEPT go last: past them, the oldest of any kind first, so that no number of another kind pushes
				// them out (#1116). The kinds' floors together are below the done side's half, which it keeps whatever happens.
				if (done) {
					const newest = new Set<DeviceLogEntry>();
					const counted = new Map<string, number>();
					for (const one of [...side].reverse()) {
						if (!ofRecord(one)) continue;
						const kind = recordKind(one);
						const seen = counted.get(kind) ?? 0;
						if (seen >= KIND_KEPT) continue;
						counted.set(kind, seen + 1);
						newest.add(one);
					}
					side = [...side.filter((one) => !ofRecord(one)), ...side.filter((one) => ofRecord(one) && !newest.has(one)), ...side.filter((one) => newest.has(one))];
				}
				const given = Math.min(over, Math.max(0, side.length - MAX_PER_DEVICE / 2));
				const discard = side.filter((one) => !owedIntent(one)).slice(0, given);
				for (const one of discard) dropped.add(one);
				over -= discard.length;
			}
			// Owed intents can occupy either half, but must not make a device exceed its total share.
			for (const one of mine) if (over > 0 && !dropped.has(one) && !owedIntent(one)) { dropped.add(one); over--; }
			if (over > 0) throw new Error("The devices log has no room for another intent.");
			kept = kept.filter((one) => !dropped.has(one));
		}
		// Past every device's share (a device removed after 90 days leaves its entries to theirs), the oldest go first.
		if (kept.length > MAX_LOG) {
			const discard = new Set(kept.filter((one) => !owedIntent(one)).slice(0, kept.length - MAX_LOG));
			kept = kept.filter((one) => !discard.has(one));
			if (kept.length > MAX_LOG) throw new Error("The devices log has no room for another intent.");
		}
		doc.entries = kept;
	}, context);
}

/** A method as the log names it: a request the lists place, or one of the log's own; anything else is "unknown". */
function loggedMethod(method: string): string {
	return method.length <= MAX_METHOD && (LOG_OWN.has(method) || devicePlacement(method) !== null) ? method : "unknown";
}

/**
 * A method a device named in a request, as the log names it: the log's own names (a pairing, an attach, an offer of a
 * Face ID key) are the engine's to write, for what it did, so a device's request under one of them is "unknown" (#786).
 */
export function requestLogged(method: string): string {
	return LOG_OWN.has(method) ? "unknown" : method;
}

/**
 * Adds an entry to the devices' log: its method one the engine knows, its summary and why cleaned (`unhidden`), masked
 * and cut short, here whoever made them, so that no line skips it (#997). Each device keeps its own newest 2,000
 * entries, so that no device pushes out another's, and its pairing and suspension stay their 90 days; of them, its
 * newest 1,000 done and its newest 1,000 refused or failed, whatever the other side does.
 *
 * Off the request's path: a commit rewrites the whole log (some 6 MB full) and holds the engine's one thread while it
 * does, so entries wait in memory and are written together at most two seconds after the first. `urgent` writes them
 * at once, and resolves once they are stored: for what must outlive a crash (a pairing, a suspension and the refusal
 * that made it, a request that widens). A clean stop writes what waits (`flushDeviceLog`). A refusal or a failure like
 * one of the device's from the last minute, about the same thing (`mergedBy`), adds to that entry's `count` and `lastAt`
 * instead of making one; the entry keeps the first one's words.
 */
type LogInput = Omit<DeviceLogEntry, "at" | "intentId" | "intentNoticeHanded"> & {
	at?: number;
	/** remote.ts's word that this failure is a logged reading's that met the Mac's failed store (#1254); never stored. */
	readFailed?: boolean;
};
function makeLogEntry(entry: LogInput): DeviceLogEntry {
	const at = entry.at ?? Date.now();
	const method = loggedMethod(entry.method);
	const { labels: given, why: reason, readFailed, ...rest } = entry;
	const readWords = readFailed === true && entry.outcome === "failed" && LOGGED_READINGS.has(method) && reason === STORAGE_READ_FAILED;
	const why = reason === undefined ? undefined
		: entry.outcome === "done" ? clip(logLine(reason), MAX_WHY) : readWords ? STORAGE_READ_FAILED : auditReason(reason);
	const labels: LogLabel[] = [];
	for (const label of given ?? []) {
		if (!labelKinds.includes(label?.kind)) continue;
		const cleaned = logLabel(label.kind, label.value);
		if (cleaned !== undefined) labels.push(cleaned);
		if (labels.length === 4) break;
	}
	const action = clip(logLine(entry.summary), MAX_SUMMARY);
	return { ...rest, at, method, logFormat: 1, action, summary: action, ...(labels.length === 0 ? {} : { labels }), ...(why === undefined ? {} : { why }) };
}

export async function logDevice(entry: LogInput, urgent = false): Promise<void> {
	if (unreadable !== null) return;
	const made = makeLogEntry(entry);
	const { at } = made;
	const key = mergedBy(made);
	const known = key === undefined ? undefined : refusalsMade.get(key);
	if (known !== undefined && at - known.entry.at < COALESCE_MS) {
		if (pendingLog.includes(known.entry)) {
			known.entry.count = (known.entry.count ?? 1) + 1;
			known.entry.lastAt = at;
		} else {
			known.more += 1;
			known.lastAt = at;
		}
	} else {
		if (key !== undefined) {
			for (const [old, one] of refusalsMade) if (at - one.entry.at >= COALESCE_MS && one.more === 0) refusalsMade.delete(old);
			const previous = refusalsMade.get(key);
			if (previous !== undefined && previous.more > 0) {
				// The record this replaces holds counts not written yet (#1063): onto its entry if that still waits, or it
				// is owed a write, never dropped.
				if (pendingLog.includes(previous.entry)) {
					previous.entry.count = (previous.entry.count ?? 1) + previous.more;
					previous.entry.lastAt = previous.lastAt;
				} else refusalsOwed.push(previous);
			}
			refusalsMade.set(key, { entry: made, more: 0, lastAt: at });
		}
		pendingLog.push(made);
	}
	if (urgent) return flushDeviceLog();
	if (flushTimer === undefined) {
		flushTimer = setTimeout(() => void flushDeviceLog().catch((error) => logNotWritten(error)), FLUSH_MS);
		flushTimer.unref();
	}
}

/**
 * What engine.log says of the devices' log's writes that met the Mac's failed store (#1254), or null while nothing more
 * is to be said: a tally of its own (`failedStoreTally`), apart from a device's request that met it (`failedStoreLine`
 * in remote.ts), so that neither is counted as the other.
 */
export const failedLogLine = failedStoreTally((more, first) =>
	`devices: the log could not be written ${more} more times since the last line said of it, the Mac's store having failed; the first, at ${first}, says why`);

/**
 * Says in engine.log that a write of the devices' log, or a mailbox nonce's beside it, failed (#1254). The log is kept in
 * the engine's own store, and once its Session has failed every write meets that until the engine opens it again: each
 * request a phone sends that the log records is written two seconds after it (`flushDeviceLog`), and one that widens at
 * once, so a phone that polls would be a line each, in a file that is never rotated. So of a SessionFailed, the first for
 * its cause is said, with the cause, and those after it only counted (`failedLogLine`); any other failure, the first
 * write's own among them, is said as it always was. `say`: remote.ts's own log, where it calls this, as it does with a
 * live Stop's take of its Outbox id that met the failed Session (`failedSessionOfTake`).
 */
export function logNotWritten(error: unknown, say: (...parts: unknown[]) => void = log): void {
	if (error instanceof SessionFailed) {
		const line = failedLogLine("devices: the log could not be written, as the Mac's store had failed:", error);
		if (line !== null) say(line);
		return;
	}
	say("devices: the log could not be written:", error instanceof Error ? error.message : error);
}

export const INTENT_NOT_SAVED = "Your Mac could not write to the devices log, so it did not run this request.";
const INTENT_WAITING = "Waiting for the Mac to finish.";
const INTENT_STOPPED = "Not known: the Mac stopped.";
const INTENT_OUTCOME_NOT_SAVED = "Not known: the Mac could not save the outcome.";
const failedIntents = new Set<string>();
const stoppedIntents = new Set<string>();

export async function askWidening(entry: Omit<LogInput, "outcome" | "why" | "widens" | "labels" | "logTargets">): Promise<string> {
	if (unreadable !== null) throw new Error(unreadable);
	const intentId = randomBytes(16).toString("hex");
	const made = { ...makeLogEntry({ ...entry, widens: true, outcome: "asked", why: INTENT_WAITING }), intentId };
	await queueLogWrite(undefined, (entries) => { entries.push(made); return made; });
	return intentId;
}

export async function completeWidening(id: string, outcome: "done" | "refused" | "failed", words: LogWords, why?: string): Promise<void> {
	try {
		await queueLogWrite(undefined, (entries) => {
			const i = entries.findIndex((one) => one.intentId === id && one.outcome === "asked");
			const row = entries[i];
			if (row === undefined) throw new Error("The widening intent is missing from the devices log.");
			const { at, device, path, method, presence } = row;
			return entries[i] = { ...makeLogEntry({ at, device, path, method, presence, widens: true, outcome, ...words, why }), intentId: id };
		});
	} catch (error) {
		failedIntents.add(id);
		throw error;
	}
}

/**
 * The log as the Devices page and a device read it: what is stored and what waits in memory, together, newest first by
 * when each began, a page of 200 at a time (the Devices page reads the next `before` the oldest time it was given). An
 * entry that merges repeats (`mergedBy`) keeps its place by its first time and is given with its count and last time as
 * they are at the read, on whichever page that place falls (#1078). It leaves the first page while it still counts only
 * if 200 newer entries of its device come within its minute, which that device's limits keep from happening in all but
 * a flood of refusals in different words (4.4); it is then on the next page, with its count, not lost.
 */
async function logEntries(device: string | null, before: number | undefined, count = 200, shown: (entry: DeviceLogEntry) => boolean = () => true): Promise<DeviceLogEntry[]> {
	const stored = ((await harness.snapshot(DeviceLog, context))?.entries ?? []).map((entry) => ({ ...entry }));
	for (const one of [...refusalsMade.values(), ...refusalsOwed]) {
		if (one.more === 0) continue;
		const entry = stored.findLast((e) => sameRepeat(e, one.entry));
		if (entry === undefined) continue;
		entry.count = (entry.count ?? 1) + one.more;
		entry.lastAt = one.lastAt;
	}
	// Appends need not be in clock order, including across a flush. Preserve append order within a millisecond.
	const entries = [...stored, ...pendingLog.map((entry) => ({ ...entry }))]
		.filter((entry) => (device === null || entry.device === device) && (before === undefined || entry.at < before) && shown(entry))
		.sort((a, b) => a.at - b.at);
	// Finish the boundary millisecond, since the next page is strictly older. The 400-row ceiling can leave
	// older ties unread in an exceptional burst; a device is limited to 60 logged requests run per minute.
	let from = Math.max(0, entries.length - count);
	const earliest = Math.max(0, entries.length - 400);
	while (from > earliest && entries[from - 1]!.at === entries[from]!.at) from--;
	return entries.slice(from).reverse().map(({ intentId, intentNoticeHanded: _, ...entry }) => {
		if (entry.outcome !== "asked" || intentId === undefined) return entry;
		const why = stoppedIntents.has(intentId) ? INTENT_STOPPED : failedIntents.has(intentId) ? INTENT_OUTCOME_NOT_SAVED : undefined;
		return why === undefined ? entry : { ...entry, outcome: "unknown", why: auditReason(why) };
	});
}

/**
 * The entries the Mac logs that are its own acts on a device, not the device's: the person's answer to a new Face ID key.
 * A device reading its own log is not shown them (#1363).
 */
const THE_MACS_OWN: ReadonlySet<string> = new Set(["devices.acceptPresenceKey", "devices.refusePresenceKey"]);

/**
 * Whether a device is shown `entry` of its own log (`devices.selfLog`, `devices.self`; #1363), asked of every entry before
 * the page is cut, so that what is left out moves no page's edge: nothing in what it is shown that it was not told. Left
 * out: the Mac's own acts on it (`THE_MACS_OWN`); an entry the engine writes of its own (`LOG_OWN`: a pairing, an attach
 * or resume, a suspension, an offer of a Face ID key, a leave) that was refused or failed, since such refusals are made
 * one entry by the Mac's own reason (an attach no key signed and one whose key waits on the Mac are told the phone in
 * the same words, 4.4), so their counts and times would tell apart what the phone was told was alike, and a pairing
 * taken back names the device it replaced; and a request refused before it was opened (`checkRequestItem`, `presence:
 * false`), whose reason the device may not have been told and by which it was grouped. Kept: what it did, and a request
 * the engine answered (`deviceRequest` and `requestFaulted` in remote.ts, `presence: true`), grouped by the words it was
 * answered.
 */
export function shownToTheDevice(entry: DeviceLogEntry): boolean {
	if (THE_MACS_OWN.has(entry.method)) return false;
	if (LOG_OWN.has(entry.method) && entry.method !== "unknown") return entry.outcome === "done";
	return entry.presence;
}

/**
 * What a device is told when the storage commit for its request fails (#1496), and when a change of its met the store
 * failing at a read, or failed since (#1254).
 */
export const STORAGE_COMMIT_FAILED = "Your Mac could not save this. Look on the Mac for why.";

/**
 * What a device is told when its reading, a request of 4.2's Reading row or one of `LOGGED_READINGS`, met the Mac's
 * store failing: at a read, at a commit, or failed since (#1254), in the owner's words, beside a change's
 * `STORAGE_COMMIT_FAILED`. They are not one of the log's fixed reasons (`auditReason`): the log keeps them only for a
 * logged reading's failure that remote.ts says met the failed store (`readFailed`), so that a row never says the store
 * failed when only a handler's own error, or another method's, came in the same words.
 */
export const STORAGE_READ_FAILED = "Your Mac could not read this. Look on the Mac for why.";

/**
 * The requests the devices' log records that only read (4.4): an export and a file shown copy data out, and
 * `devices.self` is a device's own record. A failed store under one is a reading's failure, not a save's (#1254).
 */
export const LOGGED_READINGS: ReadonlySet<string> = new Set(["conversation.export", "files.preview", "devices.self"]);

/** The fixed GitHub and Work reasons; their stored failures may expose one of these or the storage reason (#1445). */
export const GITHUB_TROUBLE = {
	rate_limited: "GitHub's rate limit is reached for your Mac's sign-in. Try again later.",
	signed_out: "Your Mac is not signed in to GitHub. Sign in on the Mac, then try again.",
	unreachable: "Your Mac cannot reach GitHub now. Try again later.",
	unclear: "GitHub did not answer your Mac clearly. Try again.",
	refused: "GitHub did not give your Mac this issue or pull request. Look on the Mac for why.",
	listRefused: "GitHub did not give your Mac this list. Look on the Mac for why.",
	changeRefused: "GitHub refused this change. Look on the Mac for why.",
	closed: "This pull request is closed. It cannot be merged.",
	conflicting: "This pull request conflicts with its base branch. Resolve the conflicts before merging.",
	unknownWrite: "pi² could not tell whether GitHub took this change. Look at the repository before trying again.",
	worktree: "No worktree could be made for the sub-chat, so nothing was handed over. Look on the Mac for why.",
} as const;

export const GITHUB_LIST_ROWS: ReadonlySet<string> = new Set(["github.refresh", "work.list"]);
export const GITHUB_CHANGE_ROWS: ReadonlySet<string> = new Set(["github.attach", "github.merge", "github.sendBack", "work.create", "work.act"]);

function hasGithubLogWhy(method: string): boolean {
	return GITHUB_CHANGE_ROWS.has(method) || GITHUB_LIST_ROWS.has(method) || method === "github.diff" || method === "github.show" || method === "github.settle";
}

// These refusals quote what the phone sent; the RPC keeps that text, the audit record does not.
const UNKNOWN_KINDS = ["list", "team", "wake-up", "project", "conversation", "agent", "model", "work item", "method"];
const UNKNOWN_SENT = new RegExp(`^(Unknown (?:${UNKNOWN_KINDS.join("|")})):[\\s\\S]*$`);
const UNKNOWN_WORDS = UNKNOWN_KINDS.map((kind) => `Unknown ${kind}.`);
let auditReasons: ReadonlySet<string> | undefined;
function auditReason(reason: string): string | undefined {
	// Built at first write: several sources of these words themselves use the devices' log.
	auditReasons ??= new Set([
		ONLY_ON_THE_MAC, STORAGE_COMMIT_FAILED, INTENT_WAITING, INTENT_STOPPED, INTENT_OUTCOME_NOT_SAVED,
		...Object.values(GITHUB_TROUBLE), ...UNKNOWN_WORDS,
		"No such device is paired with this Mac.", "Reach from an iPhone is off on this Mac.", "This device is suspended. Resume it on the Mac's Devices page.",
		"The item's presence signature is not the presence key's.", PRESENCE_BY_NEITHER_KEY, PRESENCE_NOT_THE_KEYS, PRESENCE_KEY_WAITS, PRESENCE_KEY_ALREADY_WAITS,
		UNKNOWN_DEVICE_SUBMISSION, TOO_MANY_LOGGED, PREVIEW_UNREADABLE, MODEL_NOT_OFFERED, READ_FOLDER_NOT_OFFERED, DEVICE_LINE_FAILED,
		REACH_HIDDEN_FROM_THE_PHONE, DEVICE_REST_TOO_LONG, TOO_MANY_PREVIEWS, NOT_OFFERED, "That conversation is not open",
		"Start Fresh from a phone needs the conversation and the lead it showed you.",
	]);
	const fixed = reason.replace(UNKNOWN_SENT, "$1.");
	return auditReasons.has(fixed) ? fixed : undefined;
}

function githubLogWhy(method: string, why: string): string {
	return !hasGithubLogWhy(method) || why === STORAGE_COMMIT_FAILED || UNKNOWN_WORDS.includes(why) || Object.values(GITHUB_TROUBLE).some((fixed) => fixed === why)
		? why : "Look on the Mac for why.";
}

/**
 * A device's own entries as the device itself is shown them (#1363): those `shownToTheDevice` keeps, each with a summary
 * the engine can vouch for, never the stored one, which an entry written before #1313 can hold an open side chat's
 * title in: an entry of its own the summary its kind has with nothing named ("Paired", "Attached"), and a request its
 * method's name, which the phone puts in words. A request keeps its `why`, except that a failed GitHub or Work entry
 * may have an old command diagnostic: those keep an exact fixed sentence or point to the Mac. Refusals before the
 * handler ran keep the engine's words. An entry of the engine's own has none.
 */
export function toldTheDevice(entries: DeviceLogEntry[]): DeviceLogEntry[] {
	const shown: DeviceLogEntry[] = [];
	for (const entry of entries) {
		if (!shownToTheDevice(entry)) continue;
		const { at, device, path, method, presence, outcome, count, lastAt, widens, logFormat, action, labels } = entry;
		const why = outcome === "asked" || outcome === "unknown" ? auditReason(entry.why ?? "") : entry.why;
		const own = LOG_OWN.has(method) && method !== "unknown";
		shown.push({ at, device, path, method, presence, outcome, summary: own ? summarize(method) : loggedMethod(method),
			...(count === undefined ? {} : { count }), ...(lastAt === undefined ? {} : { lastAt }), ...(widens === undefined ? {} : { widens }),
			...(own || why === undefined ? {} : { why: outcome === "failed" ? githubLogWhy(method, why) : why }),
			...(logFormat === 1 && typeof action === "string" ? { logFormat, action, ...(outcome !== "done" || labels === undefined ? {} : { labels: labels.map(({ kind, value }) => ({ kind, value })) }) } : {}),
		});
	}
	return shown;
}

// ---- What the person at the Mac is told (4.4)

type Notice = { kind: "claim" | "paired" | "widening" | "suspended" | "presenceKey"; device: string | null; text: string; at: number };

/** The connections the engine took for the app that asked for the `devices` event: the app's alone (3.3). */
const watchers = new Set<Client>();
let window: PairingWindow | null = null;
let closed: { why: string; at: number } | null = null;
const recoveredNotices = new Map<string, DeviceLogEntry>();
const recoveryWrites = new Map<string, Set<Client>>();
const waitingNotices: Notice[] = [];
let wideningAt = 0;

async function recoverIntents(entries: DeviceLogEntry[]): Promise<void> {
	if (entries.some((row) => row.intentId !== undefined && row.outcome === "asked")) {
		try {
			await harness.commit(async (tx) => {
				for (const row of (await tx.doc(DeviceLog)).entries) if (row.intentId !== undefined && row.outcome === "asked") {
					row.outcome = "unknown";
					row.why = auditReason(INTENT_STOPPED);
					row.intentNoticeHanded = false;
				}
			}, context);
		} catch (error) {
			// A usable store can retry at the next start. If Durable closed the store, the read below still fails.
			log("devices: widening intents could not be recovered:", error);
		}
		entries = (await harness.snapshot(DeviceLog, context))?.entries ?? [];
	}
	for (const row of entries) if (row.intentId !== undefined) {
		if (row.outcome === "asked") stoppedIntents.add(row.intentId);
		if (row.intentNoticeHanded === false) recoveredNotices.set(row.intentId, row);
	}
}

const noticeHanded = new Set<string>();
function markNoticeHanded(id: string): void {
	if (noticeHanded.size === 0) queueMicrotask(() => {
		const ids = new Set(noticeHanded);
		noticeHanded.clear();
		void harness.commit(async (tx) => {
			for (const row of (await tx.doc(DeviceLog)).entries) if (row.intentId !== undefined && ids.has(row.intentId)) row.intentNoticeHanded = true;
		}, context).catch((error) => log("devices: the notice hand-over could not be saved:", error));
	});
	noticeHanded.add(id);
}

function handOverWideningNotices(): void {
	for (const [id, row] of recoveredNotices) {
		const attempted = recoveryWrites.get(id) ?? new Set<Client>();
		recoveryWrites.set(id, attempted);
		let line: string | undefined;
		for (const client of watchers) {
			if (client.socket.destroyed || attempted.has(client)) continue;
			attempted.add(client);
			line ??= `${JSON.stringify(devicesEvent(wideningNotice(row.device, summarize(row.method))))}\n`;
			// devices.watch is the Mac's alone; its wire is a Node socket with write completion callbacks.
			const socket = client.socket as { write(line: string, done: (error?: Error | null) => void): unknown };
			const done = (error?: Error | null) => {
				if (recoveryWrites.get(id) !== attempted || !attempted.has(client) || !watchers.has(client)) return;
				if (error != null) return devicesClientGone(client);
				recoveryWrites.delete(id);
				recoveredNotices.delete(id);
				markNoticeHanded(id);
			};
			try { socket.write(line, done); }
			catch { devicesClientGone(client); }
		}
	}
	while (waitingNotices.length !== 0 && announce(waitingNotices[0]!)) waitingNotices.shift();
}

/**
 * The relay refused a Live Activity push for this Mac's clock, or no longer does (#915): the Devices page is told, once
 * for each, and not at every refusal a minute apart.
 */
export function pushClockChanged(wrong: boolean): void {
	if (pushClockWrong === wrong) return;
	pushClockWrong = wrong;
	announce();
}

/** The `devices` event: everything the Devices page shows, and, when there is one, what the Mac should notify of. */
export function devicesEvent(notice?: Notice) {
	const claim = window?.claim ?? null;
	return {
		event: "devices",
		/** Why the stored record could not be read, and so no device can pair or connect; null when it was read. */
		unreadable,
		remote: state.remote,
		relay: state.relay,
		macName: macName(),
		pairing: state.pairing,
		macKeys: state.macKeys,
		helper: remoteHooks.helper(),
		/** Where this Mac's pairing is registered beside the relay now set (#917, #1013): what the page offers by. */
		pairingRegistered: pairingRegisteredNow(),
		/** pi² Remote is being asked where the pairing is registered (`askRelayWord`): no code is offered meanwhile. */
		...(askingWord === null ? {} : { relayWordAwaited: true as const }),
		/**
		 * The relay's word that it does not know this Mac's pairing (#1199), and whether the next code makes a new pairing by
		 * itself (`renews`: nothing to keep) or the person must start again; absent while there is no such word.
		 */
		...(unknownAtRelayNow() === null ? {} : { unknownAtRelay: { word: unknownAtRelayNow()!, renews: nothingToKeep(state) } }),
		/**
		 * The relay cannot be reached and this Mac's pairing, pending there, may have ended (#1188, `pairingMayHaveEnded`): a
		 * code made now pairs at home, and through the relay only if it still knows the pairing. Absent otherwise.
		 */
		...(pairingMayHaveEnded() ? { pairingMayHaveEnded: true as const } : {}),
		/** The relay refused a Live Activity push for this Mac's clock, until one of its own goes unanswered (#915). */
		...(pushClockWrong ? { pushClock: true as const } : {}),
		devices: state.devices,
		sessions: remoteHooks.sessions(),
		pairingWindow:
			window === null
				? null
				: {
						expires: window.expires,
						claim: claim === null ? null : { name: claim.device.name, model: claim.device.model, system: claim.device.system, path: claim.path, at: claim.at, replaces: claim.replaces, wrongDigits: claim.wrongDigits },
					},
		closed,
		...(notice === undefined ? {} : { notice }),
	};
}

function announce(notice?: Notice): boolean {
	if (watchers.size === 0) return false;
	let handed = false;
	const line = `${JSON.stringify(devicesEvent(notice))}\n`;
	for (const client of watchers) {
		if (client.socket.destroyed) watchers.delete(client);
		else if (notice?.kind !== "widening") client.socket.write(line);
		else try {
			client.socket.write(line); // false means queued with backpressure, not refused
			handed = true;
		} catch (error) {
			watchers.delete(client);
			log("devices: the widening notice could not be sent:", error);
		}
	}
	return handed;
}

function wideningNotice(device: string | null, text: string): Notice {
	// The Mac uses kind, device and this millisecond as its notification id.
	wideningAt = Math.max(Date.now(), wideningAt + 1);
	return { kind: "widening", device, text: maskKeys(text), at: wideningAt };
}

/** A connection that went: it is sent nothing more. */
export function devicesClientGone(client: Client): void {
	watchers.delete(client);
	for (const attempted of recoveryWrites.values()) attempted.delete(client);
}

/** Tells the person at the Mac: an event the app turns into a notification. */
export function notify(kind: Notice["kind"], device: string | null, text: string): void {
	if (kind !== "widening") { announce({ kind, device, text: maskKeys(text), at: Date.now() }); return; }
	const notice = wideningNotice(device, text);
	if (announce(notice)) return;
	waitingNotices.push(notice);
	if (waitingNotices.length > MAX_LOG) waitingNotices.shift();
}

/** Sessions opened, moved or closed: the Devices page and the menu bar say who is attached (4.4). */
export function sessionsChanged(): void {
	announce();
}

/** The Mac's name, as the pairing payload and a device are told it. */
/**
 * The characters a phone does not show in a name (RemoteKit's `ShownText`): controls, and the invisible and
 * direction-changing ones, U+061C, U+200B to U+200F, U+2028 and U+2029, U+202A to U+202E, U+2060 to U+2064, U+2066 to
 * U+2069 and U+FEFF (the first, the second pair and the fourth range since #1254). RemoteKit refuses a pairing
 * payload or a `paired` line whose name holds one; the engine strips them instead, so that a Mac named with an emoji
 * sequence (a zero-width joiner) or a right-to-left mark can still pair. And lone surrogates, half a character, which
 * a Swift string cannot hold, and which JSON carries as an escape: a claim's name, model and system are stripped of
 * the same before the Mac shows them (#881).
 */
const NOT_SHOWN = /[\p{Cc}\p{Cs}\u061C\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/gu;
/** The longest name RemoteKit takes, in UTF-8 bytes (`PairingPayload.maxNameLength`). */
export const MAX_NAME_BYTES = 128;

/** `text` as a phone may show it: those characters taken out, cut to 128 bytes between characters, trimmed; or `fallback`. */
export function shownName(text: string, fallback: string): string {
	let out = "";
	let bytes = 0;
	for (const character of text.replace(NOT_SHOWN, "").trim()) {
		bytes += Buffer.byteLength(character);
		if (bytes > MAX_NAME_BYTES) break;
		out += character;
	}
	out = out.trim();
	return out === "" ? fallback : out;
}

/** The Mac's name, as the pairing payload, `paired` and a device's `device` event give it: one a phone shows. */
export const macNameNow = () => shownName(state.macName || hostname().replace(/\.local$/, ""), "Mac");
const macName = macNameNow;

// ---- Pairing (3.1, 3.3)

type ClaimedDevice = { name: string; model: string; system: string; build: string; deviceKey: string; presenceKey: string; channelKey: string; recordKey: string };
type Claim = { id: string; at: number; path: "relay" | "home"; device: ClaimedDevice; attestKeyId: string; digits: string; wrongDigits: number; replaces: string | null };
type PairingWindow = { secret: Buffer; pairing: string; expires: number; claiming: boolean; claim: Claim | null; wrongTries: number; timer: ReturnType<typeof setTimeout> };

/**
 * The device the engine's last pairing saved, the path its claim came by, and the device it replaced, if any: the one
 * `pairUnkept` may take back.
 */
let lastPaired: { device: string; path: "relay" | "home"; replaced: string | null; mark: Mark | null } | null = null;

/** The record's mark (`pairedOn`, `pairedOnDevice`), as a pairing found it: what `pairUnkept` puts back. */
type Mark = Pick<DevicesState, "pairedOn" | "pairedOnDevice">;

export const SECOND_CLAIM = "Another device tried to use this code. Start again, and don't show the code on a shared or recorded screen.";
const NO_WINDOW = "No pairing is open on this Mac.";

/**
 * Why a claim was refused, in a word the phone is told (`pairRefused` on the pairing channel, docs/remotekit.md, #881):
 * `unsaved`, the Mac could not save the pairing; `cancelled`, the person closed the pairing on the Mac. pi² Remote
 * passes the word on and never the engine's words; any other refusal carries none, and the phone is told nothing.
 */
export type PairRefusalWord = "unsaved" | "cancelled";

/** Closes the join window, for `why`, refusing a claim that waits; the secret is gone with it. */
function closeWindow(why: string | null): void {
	const open = window;
	if (open === null) return;
	window = null;
	clearTimeout(open.timer);
	open.secret.fill(0);
	// No `why`: the person closed it on the Mac (Cancel, a new code, remote access turned off).
	if (open.claim !== null) remoteHooks.toHelper({ kind: "pairRefused", claim: open.claim.id, why: why ?? "The pairing was closed on the Mac.", ...(why === null ? { reason: "cancelled" satisfies PairRefusalWord } : {}) });
	remoteHooks.toHelper({ kind: "closeJoin" });
	closed = why === null ? null : { why, at: Date.now() };
	if (why !== null) log("devices: the pairing window closed:", why);
	announce();
	remoteHooks.changed();
}

/** pi² Remote stopped: a claim's channel went with it, so its phone could never be answered. The window closes. */
export function helperGone(): void {
	if (window !== null && window.pairing !== "") closeWindow("pi² Remote stopped while the code was open. Start again.");
}

/** The checks a claim's attestation is put through; a test engine's stand-in, or App Attest's verifier (#672). */
type Verify = (attestation: Uint8Array, expected: { teamId: string; bundleId: string; keyId: Uint8Array; clientDataHash: Uint8Array; environments: AppAttestEnvironment[] }) => Promise<AppAttestResult>;

/**
 * A development engine's stand-in for App Attest (`PI2_APP_ATTEST_STAND_IN`), for the tests: it takes an
 * "attestation" that is JSON naming what App Attest would have checked, and refuses one that names other client data or
 * another key, as App Attest's would. A release engine never reads the switch (testswitches.ts).
 */
const standInVerify: Verify = async (attestation, expected) => {
	let given: Record<string, unknown>;
	try {
		given = JSON.parse(Buffer.from(attestation).toString("utf8"));
	} catch {
		throw new AppAttestError("malformed", "The attestation is not one the stand-in made.");
	}
	if (given.standIn !== "pi2-app-attest") throw new AppAttestError("malformed", "The attestation is not one the stand-in made.");
	if (given.appId !== `${expected.teamId}.${expected.bundleId}`) throw new AppAttestError("app-id", "The attestation was made for another app.");
	if (!same(Buffer.from(String(given.keyId), "base64"), expected.keyId)) throw new AppAttestError("key-id", "The attestation is for another key than the one named.");
	if (!same(Buffer.from(String(given.clientDataHash), "base64url"), expected.clientDataHash)) throw new AppAttestError("nonce", "The attestation was made for other client data.");
	const environment = given.environment as AppAttestEnvironment;
	if (!expected.environments.includes(environment)) throw new AppAttestError("environment", "The attestation comes from an App Attest environment that is not taken.");
	return {
		publicKey: new Uint8Array(65),
		environment,
		receipt: new Uint8Array(0),
		validationCategory: typeof given.validationCategory === "number" ? given.validationCategory : null,
		bundleVersion: typeof given.bundleVersion === "string" ? given.bundleVersion : null,
	};
};

/**
 * Apple's launch validation category (`apple_validation_category_01`) a claim's attestation must carry, as Apple's
 * "Validating apps that connect to your server" and xnu's `CS_VALIDATION_CATEGORY_*` (osfmk/kern/cs_blobs.h) number
 * them: 2, an app TestFlight distributed, and 4, one the App Store did, in every engine; 3, a build signed for
 * development, only in a development engine. 1 is an operating system executable, never pi² for iPhone (Apple's own
 * sample attestation carries it, #1183). Anything else is refused, and so is none at all: a system before iOS 27,
 * which adds none, is not taken (#1183 says what taking one would need).
 */
const takenCategories = () => (release ? [2, 4] : [2, 3, 4]);
/** App Attest's environments, named: a release engine takes production keys alone; a development engine both. */
const takenEnvironments = (): AppAttestEnvironment[] => (release ? ["production"] : ["production", "development"]);

/** Opens a join window (`devices.pairStart`): its answer, the payload, holds `s` and goes to the app alone (3.1). */
async function pairStart(): Promise<{ payload: string; expires: number }> {
	if (!remoteOn()) throw new Error("Turn on Reach from an iPhone first.");
	if (activeDevices().length >= MAX_DEVICES) throw new Error(`${MAX_DEVICES} devices are paired already. Revoke one first.`);
	if (state.remote.relay && state.relay === "") throw new Error(PAIRING_NEEDS_ADDRESS);
	// The switch as pi² Remote is asked for a pairing: with it off, the id is made there and registered at no relay.
	const relayOn = state.remote.relay;
	closeWindow(null);
	closed = null;
	// A placeholder window, so that pi² Remote is wanted while it starts; the real one replaces it below.
	const secret = randomBytes(32);
	const expires = Date.now() + WINDOW_MS;
	window = { secret, pairing: "", expires, claiming: false, claim: null, wrongTries: 0, timer: setTimeout(() => closeWindow("The code expired."), WINDOW_MS) };
	remoteHooks.changed();
	try {
		const { addresses } = await remoteHooks.ready();
		if (state.pairing !== null) {
			const word = await remoteHooks.relayWord(RELAY_WORD_WAIT_MS);
			const refused = pairingElsewhere(word);
			if (refused !== null) throw new Error(refused);
			// A pairing the relay does not know, or will have forgotten before this code's window ends (#1199): with nothing
			// to keep, a new one is registered below, as a first pairing does; with phones paired, the person starts again.
			if (relayOn && word?.registered === "here") {
				const renew = await renewalDue(state.pairing, word);
				// Another code asked for meanwhile closed this one's placeholder, and may have opened a window on this very
				// pairing: this call forgets nothing (#1220's security read).
				if (window?.secret !== secret) throw new Error("The pairing was closed while it started.");
				if (renew !== null) await renewPairing(state.pairing, renew);
				else if (unknownAtRelayNow() !== null) throw new Error(PAIRING_UNKNOWN_AT_RELAY);
			}
		}
		if (state.pairing === null) {
			remoteHooks.toHelper({ kind: "register", relay: state.relay });
			await waitForPairing();
			registeredThisRun = { pairing: state.pairing!, at: Date.now(), since: performance.now() };
		}
		const keys = state.macKeys;
		if (keys === null || state.pairing === null) throw new Error("pi² Remote has not said which keys and pairing this Mac has.");
		if (window?.secret !== secret) throw new Error("The pairing was closed while it started.");
		// Read as the code is made: the relay switch may have changed while pi² Remote started. Turned on, the code would
		// name the relay for an id made with it off, registered nowhere (#1182's read); either way, a new code is asked for.
		if (state.remote.relay !== relayOn) throw new Error(RELAY_SWITCHED);
		const relay = codeRelay();
		if (relay === null) throw new Error(PAIRING_NEEDS_ADDRESS);
		window.pairing = state.pairing;
		remoteHooks.toHelper({ kind: "openJoin", secret: secret.toString("base64url"), tokenHash: joinTokenHash(secret, state.pairing), expires });
		const parameters: [string, string][] = [
			["v", "2"],
			["p", state.pairing],
			["n", macName()],
			["c", keys.channel],
			["i", keys.identity],
			["r", keys.record],
			["s", secret.toString("base64url")],
			["u", relay],
			["a", addresses.join(",")],
			["e", String(Math.floor(expires / 1000))],
		];
		announce();
		return { payload: `pi2://pair?${parameters.map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("&")}`, expires };
	} catch (error) {
		if (window?.secret === secret) closeWindow(null);
		throw error;
	}
}

/**
 * `u` of a pairing code made with Reach through pi²'s relay off (#1169): an address that names no relay. The phone's
 * reader takes only a relay's address there (`PairingPayload.isRelayAddress`), as every build of pi² for iPhone so far
 * does, and tries a join at it at once (3.3 step 1). A name under `.invalid` is one no resolver should answer (RFC
 * 6761): the lookup goes to the network's resolver, and one that answers it gets only a TLS attempt that fails, since no
 * certificate is good for the name; the pairing's id goes only inside TLS (#1182's read), so nothing of the pairing is
 * sent, it is shown to no relay, and the phone pairs on the home path alone. It also keeps it as the relay's address, where its relay path finds nothing, as the Mac's relay
 * switch says. A pairing so made reaches no relay later: a phone never joined one, so no relay can list it, and pairing
 * it again with the relay on is the way to one (3.1, 6.5).
 */
export const NO_RELAY = "wss://no-relay.invalid/v1";
export const RELAY_SWITCHED = "Reach through pi²'s relay was turned on or off while the code was being made. Make a new code.";
export const PAIRING_NEEDS_ADDRESS = "Type the relay's address under Reach through pi²'s relay first, or turn the relay off to pair on this Mac's network alone.";

/** The relay a pairing code names: the address now set while the relay switch is on, none while it is off; null when on with no address. */
function codeRelay(): string | null {
	if (!state.remote.relay) return NO_RELAY;
	return state.relay === "" ? null : state.relay;
}

/** How long `pairStart` waits for pi² Remote's word about the relay's address now set (#1013). */
const RELAY_WORD_WAIT_MS = 15_000;
export const PAIRING_AT_ANOTHER_RELAY = "This Mac's pairing belongs to another relay. Start again at this relay first, or set the relay's address back.";
export const PAIRING_AT_ANOTHER_RELAY_OFF = "This Mac's pairing belongs to another relay. Set the relay's address back, or turn on Reach through pi²'s relay and start again at this relay.";
export const PAIRING_AT_NO_RELAY = "This Mac's pairing is registered at no relay. Start again at this relay first, or turn Reach through pi²'s relay off.";
export const RELAY_WORD_MISSING = "pi² Remote has not said whether this Mac's pairing belongs to the relay now set. Try again in a moment.";

/**
 * Why no pairing may open now, or null (#1013): a pairing code names the pairing's id with the relay's address now set,
 * and the phone tries that relay at once, so a code for a pairing registered at another relay would show its id to this
 * one, which #678's security read rules out. With the relay switch off a code names no relay (`NO_RELAY`, #1169), and a
 * pairing at another relay is refused all the same, as before, in words that say how to put it right. One made with the
 * relay off (`none`) is registered nowhere: its code opens while the switch is off; with the switch on the page offers
 * to start again instead, and so does the engine. A word not said within the wait refuses too: nothing opens on a guess.
 */
function pairingElsewhere(word: Record<string, unknown> | null): string | null {
	if (word === null) return RELAY_WORD_MISSING;
	if (word.registered === "another-relay") return state.remote.relay ? PAIRING_AT_ANOTHER_RELAY : PAIRING_AT_ANOTHER_RELAY_OFF;
	if (word.registered === "none" && state.remote.relay) return PAIRING_AT_NO_RELAY;
	if (word.registered !== "here" && word.registered !== "none") return RELAY_WORD_MISSING;
	return null;
}

// ---- A pairing the relay does not know (#1199)

/**
 * How long the relay keeps a pending pairing, one no phone was ever added to, after registering it (its `PENDING_FOR`,
 * relay/src/pairing.ts; 6.6). The Mac cannot ask the relay how much is left, nor make it longer.
 */
export const RELAY_PENDING_MS = 15 * 60_000;
/**
 * The age past which a pairing this engine registered, still with nothing to keep, is registered anew before a code
 * opens: its five-minute window, and a minute for the claim's `addDevice` to reach the relay, must end before the
 * relay's fifteen minutes do. Measured on both the wall clock and a monotonic one, the older of the two counting, so that
 * neither the Mac's clock set back nor a sleep (which the monotonic one does not count) makes a dying pairing look young.
 */
export const PENDING_FRESH_MS = RELAY_PENDING_MS - WINDOW_MS - 60_000;
/** How long `pairStart` waits for the relay's answer to this Mac, for a pairing of unknown age with nothing to keep. */
const RELAY_VERDICT_WAIT_MS = 8_000;
/** The relay's words, when it stops this Mac's connection, that it does not know the pairing (#1199). */
const RELAY_FORGOT = ["unknown-pairing", "deleted"];
export const PAIRING_UNKNOWN_AT_RELAY = "pi²'s relay says it does not know this Mac's pairing. Start again at this relay first, or turn Reach through pi²'s relay off to pair on this Mac's network.";
export const UNKNOWN_CLOSED_RENEWS = "pi²'s relay no longer knows this Mac's pairing, so the code could not be used through it. Pair an iPhone again: the next code makes a new pairing.";
export const UNKNOWN_CLOSED = "pi²'s relay says it does not know this Mac's pairing, so the code could not be used through it. Start again at this relay, or turn the relay off to pair on this Mac's network.";
export const RENEW_CHANGED = "This Mac's pairing, the relay's address or its devices changed while the code was being made. Make a new code.";

/** The pairing this engine had pi² Remote register, and when, by the wall clock and by `performance.now()`. */
let registeredThisRun: { pairing: string; at: number; since: number } | null = null;
/**
 * pi² Remote's word that the relay stopped this Mac's connection saying it does not know the pairing (`remote.state`'s
 * relay `stopped`, `refused` `unknown-pairing` or `deleted`), for that pairing and that relay's address, until the
 * relay takes the Mac as that pairing's again (`ready`). In memory alone: pi² Remote is told it again at its next try.
 * Nothing is forgotten on it: it decides what the Devices page offers and whether a code opens (`pairStart`).
 */
let unknownAtRelay: { pairing: string; address: string; word: string } | null = null;

/**
 * Whether this Mac's pairing holds nothing worth keeping: no device paired on it, none being saved, and no revocation
 * owed to the relay (`relayOwed`). Such a pairing can be forgotten and registered anew, as a first pairing is, and no
 * phone, no slot and no debt to the relay goes with it.
 */
function nothingToKeep(doc: Readonly<DevicesState>): boolean {
	return saving === 0 && !doc.devices.some((device) => device.revokedAt === null || device.relayOwed === true);
}

/**
 * Whether a phone was paired on the record's pairing (#1188): the record's mark (`pairedOn`), set in the commit that
 * pairs one. A record with no mark at all was last written by an engine from before it, which may have paired a phone on
 * this pairing unmarked: for such a record the comparison the mark replaced stays as the fallback, a device paired at or
 * after `registeredAt` (the registration's wall-clock time, when this engine registered the pairing), or, with no such
 * time, any device on record, revoked ones included, which may have been paired on it. A device after the marked one
 * (`pairedOnDevice`) was paired since by an engine that does not mark, after a downgrade (#1254), and is judged the same
 * way: so a mark naming an older pairing never hides a phone such an engine paired on this one. The record cannot tell
 * such a phone from one that engine paired on the older pairing and revoked as it started again on this one (#1259's
 * security read): then this pairing is taken for paired on though it is still pending at the relay, and the Devices
 * page's line (`pairingMayHaveEnded`) is not shown where it should be, as for a record with no mark. Nothing else follows
 * from it: `renewalDue` registers a pairing of an earlier run anew on the relay's word alone either way, and that word,
 * at the next code, mends it.
 */
function pairedOnPairing(doc: Readonly<DevicesState>, registeredAt: number | null): boolean {
	if (doc.pairing === null) return false;
	const since = (devices: readonly Device[]) => (registeredAt === null ? devices.length > 0 : devices.some((device) => device.pairedAt >= registeredAt));
	if (doc.pairedOn === undefined) return since(doc.devices);
	if (doc.pairedOn === doc.pairing) return true;
	const marked = doc.devices.findIndex((device) => device.id === doc.pairedOnDevice);
	return marked !== -1 && since(doc.devices.slice(marked + 1));
}

/** The relay's word that it does not know this Mac's pairing, while it holds for the pairing, address and switches now set. */
function unknownAtRelayNow(): string | null {
	const heard = unknownAtRelay;
	if (heard === null || !remoteOn() || !state.remote.relay || heard.pairing !== state.pairing || heard.address !== state.relay) return null;
	return heard.word;
}

/**
 * What pi² Remote said of the relay path (`remote.state`'s `relay`, remote.ts): the relay's word that it does not know
 * this Mac's pairing is kept (`unknownAtRelay`), and a window open for that pairing closes, since its code would send a
 * phone to a relay that refuses it (#1199); a `ready` for the pairing forgets the word.
 */
export function relayHeard(relay: Record<string, unknown>): void {
	const pairing = state.pairing;
	if (pairing === null || relay.address !== state.relay || relay.registered !== "here") return;
	if (relay.state === "ready") {
		if (unknownAtRelay?.pairing !== pairing) return;
		unknownAtRelay = null;
		announce();
		return;
	}
	const word = relay.refused;
	if (relay.state !== "stopped" || typeof word !== "string" || !RELAY_FORGOT.includes(word)) return;
	const before = unknownAtRelay;
	unknownAtRelay = { pairing, address: state.relay, word };
	if (before?.pairing !== pairing || before.address !== state.relay || before.word !== word) {
		log(`devices: pi²'s relay says it does not know this Mac's pairing (${word}); nothing is forgotten on its word`);
	}
	if (window !== null && window.pairing === pairing) closeWindow(nothingToKeep(state) ? UNKNOWN_CLOSED_RENEWS : UNKNOWN_CLOSED);
	else announce();
}

/**
 * Why `pairStart` registers a new pairing in place of this one, registered at the relay now set, or null to keep it
 * (#1199): only with nothing to keep (`nothingToKeep`), and only when the relay has said it does not know it, or the
 * pairing is one this engine registered more than PENDING_FRESH_MS ago, whose fifteen minutes at the relay would end
 * before the code's window does. A pairing of an earlier run, whose age is not known here, waits a moment for the
 * relay's answer to this Mac when pi² Remote is still connecting.
 */
async function renewalDue(pairing: string, word: Record<string, unknown>): Promise<string | null> {
	if (!nothingToKeep(state)) return null;
	const said = () => {
		const unknown = unknownAtRelayNow();
		return unknown === null ? null : `the relay said ${unknown}`;
	};
	if (said() !== null) return said();
	// Not once a phone was paired on it, since revoked (else there would be something to keep): the relay added the phone,
	// so the pairing is no longer pending there and its fifteen minutes do not apply; it is judged as a pairing of unknown
	// age, on the relay's word alone (#1220's security read, suggestion 3; the record's mark since #1188).
	const ours = registeredThisRun;
	const mine = ours?.pairing === pairing && !pairedOnPairing(state, ours.at) ? ours : null;
	if (mine !== null) {
		const age = Math.max(Date.now() - mine.at, performance.now() - mine.since);
		if (age < PENDING_FRESH_MS) return null;
		// Only while the relay can be reached, as its answer to this Mac shows (#1220's security read, suggestion 4): with
		// the relay down or silent, the new registration would fail and leave no code at all, where the old pairing still
		// pairs at home, and the relay that deletes it is not there to.
		const answer = word.state === "connecting" ? await remoteHooks.relayWord(RELAY_VERDICT_WAIT_MS, true) : word;
		if (said() !== null) return said();
		return answer?.state === "ready" ? `registered ${Math.round(age / 60_000)} minutes ago, and no phone was added` : null;
	}
	if (word.state === "connecting") await remoteHooks.relayWord(RELAY_VERDICT_WAIT_MS, true);
	return said();
}

/** Says the Devices page's line again once a pairing this engine registered passes PENDING_FRESH_MS (`pairingMayHaveEnded`). */
let lapseTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Whether a code made now may name a registration the relay has ended (#1188, #1220's second security read, 4), which
 * the Devices page then says: a pairing at the relay now set with nothing to keep and no phone ever paired on it, so
 * still pending there, whose fifteen minutes run from its registration, that this engine registered more than
 * PENDING_FRESH_MS ago or that an earlier run did (its age is not known here), while pi² Remote's latest word about the
 * address is that the relay cannot be reached (any state but `ready`, and `connecting`, which is on its way to one of
 * them). `renewalDue` registers such a pairing anew only while the relay answers this Mac, since a registration then
 * would fail and leave no code, so a code still opens on it: it pairs on this Mac's network, and through the relay only
 * if the relay still knows the pairing. Once the relay is reached, the next code registers anew or the relay's word
 * that it does not know the pairing (`unknownAtRelay`) has a line of its own.
 */
function pairingMayHaveEnded(): boolean {
	const pairing = state.pairing;
	if (pairing === null || !remoteOn() || !state.remote.relay || state.relay === "" || unknownAtRelayNow() !== null || !nothingToKeep(state)) return false;
	const ours = registeredThisRun?.pairing === pairing ? registeredThisRun : null;
	if (pairedOnPairing(state, ours?.at ?? null)) return false;
	const word = remoteHooks.lastRelayWord();
	if (word === null || word.registered !== "here" || word.state === "ready" || word.state === "connecting") return false;
	if (ours === null) return true;
	const age = Math.max(Date.now() - ours.at, performance.now() - ours.since);
	if (age >= PENDING_FRESH_MS) return true;
	if (lapseTimer === null) {
		lapseTimer = setTimeout(() => {
			lapseTimer = null;
			announce();
		}, PENDING_FRESH_MS - age + 1_000);
		lapseTimer.unref();
	}
	return false;
}

/**
 * Forgets a pairing with nothing to keep, so that `pairStart` registers a new one at the relay now set (#1199): the
 * engine's record and pi² Remote's (`forgetPairing`), in that order, as `devices.startAgain` does with no phone. It
 * revokes nothing and owes the relay nothing: `nothingToKeep` is checked again in the commit, with the pairing, the
 * address and the relay switch, so a phone paired meanwhile refuses it instead.
 */
async function renewPairing(pairing: string, why: string): Promise<void> {
	const address = state.relay;
	// Nor while a window is open on the pairing: its code names it (#1220's security read).
	const moved = (doc: Readonly<DevicesState>) =>
		doc.pairing !== pairing || doc.relay !== address || !doc.remote.relay || !nothingToKeep(doc) || (window !== null && window.pairing === pairing);
	if (moved(state)) throw new Error(RENEW_CHANGED);
	await change((doc) => {
		if (moved(doc)) throw new Error(RENEW_CHANGED);
		doc.pairing = null;
	});
	forgottenPairings.add(pairing);
	unknownAtRelay = null;
	registeredThisRun = null;
	remoteHooks.toHelper({ kind: "forgetPairing", pairing });
	log(`devices: a pairing no phone was added to is registered anew at the relay now set (${why})`);
}

/** Waits for pi² Remote to report the pairing the relay gave it, after `register`. */
async function waitForPairing(): Promise<void> {
	const deadline = Date.now() + 60_000;
	while (state.pairing === null) {
		if (Date.now() > deadline) throw new Error("pi²'s relay did not give this Mac a pairing. Try again in a moment.");
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

/** One of the window's three wrong tries: a wrong token at the relay, or a wrong pre-shared key at home (3.1). */
export function pairWrong(): void {
	if (window === null) return;
	window.wrongTries += 1;
	if (window.wrongTries >= 3) closeWindow("Three tries with a wrong code. Start again.");
}

/**
 * Why pi² Remote refused a claimer itself, one that proved the pairing's secret but whose claim never reached the
 * engine (`remote.pairRefused`): its first line was not `pair`, its claim was not signed for its channel, or it went
 * quiet. As any refused claim, it closes the window (3.3 step 5). A claim that does not decrypt is a wrong try instead
 * (`remote.pairWrong`).
 */
const HELPER_REFUSALS: Record<string, string> = {
	"not-pair": "A phone's claim was refused: its first line was not a claim to pair.",
	"not-bound": "A phone's claim was refused: its claim was not signed for its channel.",
	silent: "A phone's claim was refused: it went quiet.",
	// Not the claimer's doing (#887): the Keychain or the data folder refused pi² Remote's write of the home key.
	"not-kept": "pi² Remote could not keep the pairing on this Mac. Start again.",
};

export function pairRefusedByHelper(why: unknown): void {
	if (typeof why !== "string" || !Object.hasOwn(HELPER_REFUSALS, why)) throw new Error(`why is one of ${Object.keys(HELPER_REFUSALS).join(", ")}`);
	if (window === null || window.pairing === "") throw new Error(NO_WINDOW);
	closeWindow(HELPER_REFUSALS[why]!);
}

/** How long after `paired` pi² Remote may take a pairing back (`remote.pairUnkept`). */
export const UNKEPT_WITHIN = 60_000;
export const NOT_KEPT = "The Mac could not save the pairing. Start again.";

/**
 * A pairing the engine made that pi² Remote could not keep on its side (`remote.pairUnkept`, #887): its write of the
 * device and the home key failed after the engine sent `paired`, so it holds no device and the phone was sent `bye`.
 * The device goes as if it had never been paired: its record removed, not revoked, so nothing of it is kept to refuse a
 * new claim with the same keys. A device it replaced stays revoked: pi² Remote has dropped it and made a new home key.
 *
 * remote.ts takes it only from the pi² Remote that was sent that `paired`, for that device alone, within a minute of
 * it, once. Here, whatever remote.ts checked: the device paired, not revoked, never attached, and paired less than a
 * minute ago. So no older device, nor one a phone has used, can be removed this way.
 */
export async function pairUnkept(id: unknown): Promise<void> {
	const device = pairedDevice(id);
	const now = Date.now();
	const last = lastPaired;
	if (device === undefined || last?.device !== device.id || device.lastSeenAt !== null || now < device.pairedAt || now - device.pairedAt >= UNKEPT_WITHIN) {
		throw new Error("That device is not one pi² Remote paired this last minute.");
	}
	lastPaired = null;
	await change((doc) => {
		doc.devices = doc.devices.filter((one) => one.id !== device.id);
		// The mark is put back as the pairing found it (#1254): no phone stays paired on the pairing by this one.
		if (last.mark !== null && doc.pairedOnDevice === device.id) {
			for (const key of ["pairedOn", "pairedOnDevice"] as const) {
				if (last.mark[key] === undefined) delete doc[key];
				else doc[key] = last.mark[key];
			}
		}
	});
	failures.delete(device.id);
	// Removed, not revoked: but the device is gone, so what is kept for it elsewhere goes as a revoked device's does.
	tellRevoked(device.id);
	remoteHooks.closeSessions(device.id, "The pairing was not kept.");
	closed = { why: NOT_KEPT, at: now };
	log("devices: pi² Remote could not keep the pairing it was sent; the device was taken back");
	// Which phone, by its name as shown (the record is gone, so the Devices page cannot name it), and the device it
	// replaced, which stays revoked.
	const replaced = last.replaced === null ? undefined : state.devices.find((one) => one.id === last.replaced);
	const summary = `Took back pairing for device ${device.id}${replaced === undefined ? "" : `; replaced device ${replaced.id} stays revoked`}`;
	const labels = [logLabel("device", device.name), logLabel("replacedDevice", replaced?.name)].filter((label) => label !== undefined);
	await logDevice({ device: device.id, path: last.path, method: "pair", summary, labels, presence: false, outcome: "failed", why: "pi² Remote could not keep the pairing on this Mac." }, true);
	announce();
}

/**
 * A phone's claim to pair (`remote.pairClaim`, 3.3 step 5), checked here whatever pi² Remote checked: the window open
 * and with no other claim, the claim's signature by the device key it names over this channel's binding, App Attest's
 * attestation for that very key and channel, and fewer than five devices. One claim per window: a second, on either
 * path, closes the window and refuses both; one that fails a check closes it too.
 */
export async function pairClaim(params: Params): Promise<{ claim: string }> {
	const open = window;
	if (open === null || open.pairing === "" || open.expires <= Date.now()) throw new Error(NO_WINDOW);
	if (open.claiming || open.claim !== null) {
		closeWindow(SECOND_CLAIM);
		throw new Error(SECOND_CLAIM);
	}
	open.claiming = true;
	try {
		const claim = await checkClaim(open, params);
		if (window !== open) throw new Error(SECOND_CLAIM);
		open.claim = claim;
		open.claiming = false;
		notify("claim", null, `${claim.device.name} wants to pair with this Mac. Type the digits it shows to pair it.`);
		return { claim: claim.id };
	} catch (error) {
		const why = error instanceof Error ? error.message : String(error);
		if (window === open) closeWindow(why === SECOND_CLAIM ? SECOND_CLAIM : `A phone's claim was refused: ${why}`);
		throw error;
	}
}

async function checkClaim(open: PairingWindow, params: Params): Promise<Claim> {
	if (!exactly(params, ["claim", "binding", "challenge", "path"])) throw new Error("The claim is not in the form pi² Remote sends.");
	const binding = fromBase64url(params.binding, 32);
	const challenge = fromBase64url(params.challenge, 32);
	if (binding === null || challenge === null) throw new Error("The claim's binding or challenge is not 32 bytes.");
	if (params.path !== "relay" && params.path !== "home") throw new Error("The claim names no path it came by.");
	const claim = params.claim;
	if (!exactly(claim, ["v", "device", "attestation", "keyId", "signed", "signature"]) || claim.v !== 2) throw new Error("The claim is not a pair line.");
	const device = claim.device;
	if (!exactly(device, ["name", "model", "system", "build", "deviceKey", "presenceKey", "channelKey", "recordKey"])) throw new Error("The claim does not describe a device.");
	// As the phone cuts them (`KeyNeeds.swift`): the name and the system 128 bytes, the model 64 (#1188).
	if (!plainText(device.name, 128) || !plainText(device.model, 64) || !plainText(device.system, 128) || !buildText(device.build)) {
		throw new Error("The claim's name, model, system or build is not one.");
	}
	const deviceKey = p256Key(device.deviceKey);
	if (deviceKey === null || p256Key(device.presenceKey) === null || p256Key(device.recordKey) === null || fromBase64url(device.channelKey, 32) === null) {
		throw new Error("A key in the claim is not one.");
	}
	if (device.deviceKey === device.presenceKey) throw new Error("The claim's presence key is its device key.");
	const signed = readSigned(claim.signed, ["v", "kind", "pairing", "binding"]);
	if (signed === null || signed.v !== 2 || signed.kind !== "pair" || typeof signed.pairing !== "string" || typeof signed.binding !== "string") {
		throw new Error("The claim's signed text is not a claim to pair.");
	}
	if (!sameText(signed.pairing, open.pairing)) throw new Error("The claim is for another pairing.");
	if (!sameText(signed.binding, params.binding as string)) throw new Error("The claim was signed for another channel.");
	if (!signedBy(claim.signed as string, claim.signature, deviceKey)) throw new Error("The claim is not signed by the device key it names.");
	if (activeDevices().length >= MAX_DEVICES) throw new Error(`${MAX_DEVICES} devices are paired already.`);
	if (state.devices.some((one) => one.deviceKey !== "" && sameText(one.deviceKey, device.deviceKey as string))) throw new Error("That device key is paired already.");
	// A revoked device keeps only its key's hash: the same key cannot pair again while the record is kept (90 days).
	const claimedHash = keyHash(device.deviceKey as string);
	if (state.devices.some((one) => one.deviceKeyHash !== undefined && sameText(one.deviceKeyHash, claimedHash))) throw new Error("That device key was revoked on this Mac.");

	// A build without App Attest (the simulator) sends none (attestation and keyId null). Only a throwaway copy's engine
	// takes it, one scripts/test-copy started with --remote, and never a release engine, which reads no test switch
	// (iphone.md 10). Such a device is paired with no App Attest key, and pi² Remote is told none.
	const unattested = claim.attestation === null && claim.keyId === null && !release && testCopySuffix() !== undefined && testSwitch("PI2_PAIR_UNATTESTED") === "1";
	if (!unattested) {
		// App Attest (P37): a genuine pi² for iPhone vouches for this very device key on this very channel.
		const attestation = fromBase64url(claim.attestation);
		const keyId = fromBase64(claim.keyId, 32);
		if (attestation === null || attestation.length === 0 || keyId === null) throw new Error("The claim has no App Attest attestation.");
		if (state.devices.some((one) => sameText(one.attestKeyId, claim.keyId as string))) throw new Error("That App Attest key is tied to another pairing already.");
		const teamId = testSwitch("PI2_APP_ATTEST_TEAM") ?? IPHONE_TEAM_ID;
		if (teamId === null) throw new Error("This build of pi² cannot check App Attest yet: it does not know pi²'s team id.");
		const clientDataHash = createHash("sha256").update(challenge).update(fromBase64url(device.deviceKey)!).update(binding).digest();
		const check: Verify = testSwitch("PI2_APP_ATTEST_STAND_IN") === "1" ? standInVerify : (bytes, expected) => verifyAttestation(bytes, expected);
		let attested: AppAttestResult;
		try {
			// No `now`: an attestation is checked as it arrives, at the Mac's own time (appattest.ts).
			attested = await check(attestation, { teamId, bundleId: IPHONE_BUNDLE_ID, keyId, clientDataHash, environments: takenEnvironments() });
		} catch (error) {
			throw new Error(`App Attest: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (attested.validationCategory === null || !takenCategories().includes(attested.validationCategory)) {
			const category = attested.validationCategory === null ? "none, which a system before iOS 27 gives" : String(attested.validationCategory);
			throw new Error(`App Attest: the app was not launched as a ${release ? "TestFlight or App Store" : "TestFlight, App Store or development"} build of pi² for iPhone (Apple's launch category: ${category}).`);
		}
		if (attested.bundleVersion === null || !sameText(attested.bundleVersion, device.build as string)) throw new Error("App Attest: the app's build is not the one the claim names.");
	}

	// The name, model and system as a phone shows names (`shownName`): the Mac shows them at confirming and at Replace,
	// and a right-to-left override or an invisible character there could make one device read as another (#881).
	const shown = { ...(device as ClaimedDevice), name: shownName(device.name, "iPhone"), model: shownName(device.model, "iPhone"), system: shownName(device.system, "iOS") };
	const replaces = activeDevices().find((one) => one.name === shown.name && one.model === shown.model)?.id ?? null;
	return {
		id: `claim_${randomBytes(12).toString("base64url")}`,
		at: Date.now(),
		path: params.path,
		device: shown,
		attestKeyId: unattested ? "" : (claim.keyId as string),
		digits: pairingDigits(open.secret, binding),
		wrongDigits: 0,
		replaces,
	};
}

/**
 * The digits the person typed on the Mac (`devices.pairConfirm`, 3.3 step 7): the engine pairs only if they are the
 * claim's. Three wrong entries close the window. With `replace`, a claim that matches a paired device's name and model
 * revokes it in the same commit.
 */
async function pairConfirm(params: Params): Promise<{ device: string }> {
	const open = window;
	const claim = open?.claim ?? null;
	if (open === null || claim === null) throw new Error("No phone is waiting to pair.");
	if (typeof params.digits !== "string" || !/^[0-9]{6}$/.test(params.digits)) throw new Error("Type the six digits the phone shows.");
	if (!sameText(params.digits, claim.digits)) {
		claim.wrongDigits += 1;
		if (claim.wrongDigits >= 3) closeWindow("Three wrong entries. Start again.");
		else announce();
		throw new Error("Those are not the digits the phone shows.");
	}
	const replaced = params.replace === true ? claim.replaces : null;
	// The phone is answered through the pi² Remote that carried its claim: with none running, it never could be.
	const addresses = remoteHooks.addresses();
	if (addresses === null) {
		closeWindow("pi² Remote is not running, so the phone could not be told. Start again.");
		throw new Error("pi² Remote is not running, so the phone could not be told. Start again.");
	}
	const now = Date.now();
	const device: Device = {
		id: `dev_${randomBytes(16).toString("base64url")}`,
		name: shownName(claim.device.name, "iPhone"),
		model: claim.device.model,
		system: claim.device.system,
		deviceKey: claim.device.deviceKey,
		presenceKey: claim.device.presenceKey,
		pendingPresenceKey: null,
		channelKey: claim.device.channelKey,
		recordKey: claim.device.recordKey,
		attestKeyId: claim.attestKeyId,
		build: claim.device.build,
		suspendedAt: null,
		pairedAt: now,
		lastSeenAt: null,
		lastPath: null,
		revokedAt: null,
	};
	// The claim is spent, and the window closed, before anything is stored: it pairs once, and no claim can come
	// while the device is saved.
	open.claim = null;
	// pi² Remote stays wanted while the device is saved, however long the disk takes: with no device paired yet, the
	// window's closing would otherwise leave it unwanted, and stopped two seconds later with `paired` still to send.
	saving += 1;
	let mark: Mark | null = null;
	try {
		closeWindow(null);
		await change((doc) => {
			if (replaced !== null) for (const old of doc.devices) if (old.id === replaced) forget(old, now);
			doc.devices.push(device);
			// The pairing is no longer pending at the relay once a phone pairs on it (#1188): marked, not judged by clocks,
			// with the device that marked it (#1254).
			mark = null;
			if (doc.pairing !== null) {
				mark = { pairedOn: doc.pairedOn, pairedOnDevice: doc.pairedOnDevice };
				doc.pairedOn = doc.pairing;
				doc.pairedOnDevice = device.id;
			}
		});
	} catch (error) {
		// Nothing was stored: the phone waiting on its pairing channel is told so, rather than left without an answer.
		remoteHooks.toHelper({ kind: "pairRefused", claim: claim.id, why: NOT_KEPT, reason: "unsaved" satisfies PairRefusalWord });
		throw error;
	} finally {
		saving -= 1;
		remoteHooks.changed();
	}
	if (replaced !== null) {
		// Its settings and anything else kept for it go with it, as a revoked device's do (#905's second read).
		tellRevoked(replaced);
		remoteHooks.toHelper({ kind: "revoke", device: replaced });
		remoteHooks.closeSessions(replaced, "replaced");
	}
	lastPaired = { device: device.id, path: claim.path, replaced, mark };
	remoteHooks.toHelper({
		kind: "paired",
		claim: claim.id,
		device: { id: device.id, deviceKey: device.deviceKey, presenceKey: device.presenceKey, channelKey: device.channelKey, recordKey: device.recordKey, attestKeyId: device.attestKeyId === "" ? null : device.attestKeyId },
		paired: { device: device.id, pairing: state.pairing, name: macName(), addresses },
	});
	await logDevice({ device: device.id, path: claim.path, method: "pair", summary: summarize("pair"), presence: false, outcome: "done" }, true);
	// pi² Remote may have taken it back meanwhile (`pairUnkept`).
	if (pairedDevice(device.id) !== undefined) notify("paired", device.id, `${device.name} was paired with this Mac.`);
	return { device: device.id };
}

/** Revokes a device in the record: from now on no attach, presence signature or sealed item of it is taken (3.6). */
function forget(device: Device, now: number): void {
	if (device.deviceKey !== "") device.deviceKeyHash = keyHash(device.deviceKey);
	device.revokedAt = now;
	device.deviceKey = "";
	device.presenceKey = null;
	device.pendingPresenceKey = null;
	device.channelKey = "";
	device.recordKey = "";
	device.suspendedAt = null;
	// Until pi² Remote says the relay removed it (`relayRemoved`): told in every `start` until then (#1088), and tried
	// at once, the schedule of tries begun again (#1116).
	device.relayOwed = true;
	triesAgain();
}

/** Told of each device revoked, once its record says so: what is kept for it elsewhere goes with it (pushes.ts). */
export const revokedWatchers = new Set<(device: string) => void>();
// The folders it was last offered go with it (answers.ts, #1464).
revokedWatchers.add(forgetOfferedTo);

/**
 * Tells every watcher of a device taken away — revoked, taken back or replaced — each in its own `try`: no watcher's fault
 * keeps the others from hearing it. A device whose record now refuses it is gone to the watchers whether it was revoked
 * or removed (#905's second read).
 */
function tellRevoked(id: string): void {
	for (const watch of revokedWatchers) {
		try {
			watch(id);
		} catch (error) {
			log("devices: a watcher of revocations failed:", error instanceof Error ? error.message : error);
		}
	}
}

async function revoke(id: string): Promise<void> {
	const device = pairedDevice(id);
	if (device === undefined) throw new Error("No such device is paired.");
	await change((doc) => {
		for (const one of doc.devices) if (one.id === id) forget(one, Date.now());
	});
	failures.delete(id);
	// Before the two below: no watcher's fault keeps the revocation from pi² Remote and the device's sessions.
	tellRevoked(id);
	// `revoke` first: pi² Remote sends the phone its signed `revoked` line on the channel, which closing the sessions
	// next would otherwise have ended (3.6).
	remoteHooks.toHelper({ kind: "revoke", device: id });
	remoteHooks.closeSessions(id, "revoked");
}

// ---- Starting again at the relay now set (#917)

/**
 * What pi² Remote says of the relay path (`remote.state`'s `relay.reason`) when this Mac's pairing cannot use the relay
 * now set, and only a new pairing can: it was registered at another relay, whose pairing's id pi² Remote never shows to
 * this one (#678's security read), or at none (pi² Remote made its id, or could not keep its registration).
 */
export const START_AGAIN_REASONS: readonly string[] = ["another-relay", "unregistered"];
/** Pairings forgotten by starting again, this run: pi² Remote's word naming one is not taken back (`helperReported`). */
const forgottenPairings = new Set<string>();
/** `devices.startAgain` calls, and the page's (`askRelayWord`), asking pi² Remote for its word: it is wanted meanwhile, with no device paired too. */
let askingAgain = 0;
export const NOTHING_TO_START_AGAIN = "pi² Remote does not say this Mac's pairing belongs to another relay or to none, nor that the relay does not know it, so there is nothing to start again.";
/** `devices.startAgain` refused: what the person's yes was about is not what the Mac holds now (#917's second read). */
export const START_AGAIN_CHANGED = "This Mac's pairing, the relay's address or the switches changed while starting again; nothing was changed. Try again.";

/** The pairing and address pi² Remote is being asked about for the page (`askRelayWord`), and the last asked, when. */
let askingWord: string | null = null;
let lastAsked: { key: string; at: number } | null = null;
/** How soon the same pairing and address are asked about again for the page, at most. */
const ASK_AGAIN_MS = 60_000;

/**
 * Has pi² Remote say where this Mac's pairing is registered beside the relay's address now set, when the engine holds a
 * pairing and has no word about this address (#1199's second part): after the relay's address changed or a switch was
 * turned on, which the person alone can do (`devices.set`, #1188), or when the Devices page opens (`devices.watch`). With no phone paired pi² Remote is not running,
 * and the page would otherwise offer a code that `pairStart` refuses (another relay, none) and not offer starting again
 * until that refusal. pi² Remote is started quiet for it, as `devices.startAgain` starts it, kept wanted while its word
 * is awaited (and, for a pairing registered here with nothing to keep, the relay's answer to this Mac, so that a pairing
 * the relay forgot is found too), and stopped a moment after. Never awaited by the request that called it; once a minute
 * at most for the same pairing and address, so that a pi² Remote that cannot start is not started again and again.
 */
function askRelayWord(): void {
	if (!remoteOn() || state.pairing === null || remoteHooks.lastRelayWord() !== null) return;
	const key = `${state.pairing}\n${state.relay}`;
	const now = Date.now();
	if (askingWord === key || (lastAsked?.key === key && now - lastAsked.at < ASK_AGAIN_MS)) return;
	askingWord = key;
	lastAsked = { key, at: now };
	askingAgain += 1;
	remoteHooks.changed();
	announce();
	void (async () => {
		try {
			await remoteHooks.ready();
			const word = await remoteHooks.relayWord(RELAY_WORD_WAIT_MS);
			if (word?.registered === "here" && word.state === "connecting" && state.remote.relay && nothingToKeep(state)) await remoteHooks.relayWord(RELAY_VERDICT_WAIT_MS, true);
		} catch (error) {
			log("devices: pi² Remote could not be asked where this Mac's pairing is registered:", error instanceof Error ? error.message : String(error));
		} finally {
			askingAgain -= 1;
			if (askingWord === key) askingWord = null;
			remoteHooks.changed();
			announce();
		}
	})();
}

/**
 * Where this Mac's pairing is registered beside the relay's address now set, by pi² Remote's last word about this
 * address and this pairing (`registered`, #1013), remembered while pi² Remote is stopped, as it is with no device
 * paired: `here`, `another-relay`, `none`, or null when there is no such word. The Devices page offers to start again,
 * and offers no pairing code, by it, as `pairStart` and `startAgain` decide by the live word.
 */
function pairingRegisteredNow(): string | null {
	if (!remoteOn() || state.pairing === null) return null;
	const registered = remoteHooks.lastRelayWord()?.registered;
	return typeof registered === "string" ? registered : null;
}

/**
 * `devices.startAgain`, the person's word on the Mac (FOR_THE_PERSON_SETTINGS, MAC_ONLY): every device revoked as Revoke
 * revokes each, and the pairing forgotten, in one commit; then pi² Remote is told each revocation (the phones attached
 * are sent the signed `revoked` line) and `forgetPairing`. It registers nothing: the next `devices.pairStart` finds no
 * pairing and has pi² Remote register one at the relay now set, as a first pairing does, with the window it opens. Only
 * while pi² Remote says the pairing cannot use this relay, so that it never unpairs the phones of a pairing that can:
 * registered at another relay or at none, or registered here and stopped on the relay's word that it does not know the
 * pairing (#1199, `unknownAtRelay`), which offers starting again and is never acted on without the person's yes.
 * The old relay is not contacted: pi² Remote asks a relay to remove a device only while connected there as this
 * pairing's Mac, which it is not at another relay's address (nor ever, for a pairing made with the relay off).
 * The pairing, the relay's address and the switches are read again immediately before that commit, with nothing awaited
 * between the two, so that a setting changed while pi² Remote's word was awaited refuses instead (#917's second read).
 */
async function startAgain(): Promise<{ revoked: string[] }> {
	if (!remoteOn()) throw new Error("Turn on Reach from an iPhone first.");
	if (!state.remote.relay || state.relay === "") throw new Error("Turn on Reach through pi²'s relay, with its address, first.");
	if (state.pairing === null) throw new Error(NOTHING_TO_START_AGAIN);
	// What the person's yes is about, recorded before anything is awaited: the pairing as it is now, and the relay's
	// address this start acts on. The commit that revokes and forgets checks that both are still these (#917's second
	// read): a settings change while pi² Remote's word is awaited refuses, with nothing revoked or forgotten.
	const pairing = state.pairing;
	const address = state.relay;
	// As pairStart (#1013): pi² Remote started if it is not running (no device paired), and its word about the address
	// now set awaited, within the same bound; no word, no start again.
	askingAgain += 1;
	try {
		remoteHooks.changed();
		await remoteHooks.ready();
		const word = await remoteHooks.relayWord(RELAY_WORD_WAIT_MS);
		if (word === null) throw new Error(RELAY_WORD_MISSING);
		if (word.registered === "another-relay" || word.registered === "none") {
			return await forgetAll(word.registered === "another-relay" ? "another-relay" : "unregistered", pairing, address, word);
		}
		// Registered here, and the relay says it does not know the pairing (#1199): the person's yes was about that word,
		// which must still hold at the commit.
		const unknown = word.registered === "here" ? unknownAtRelayNow() : null;
		if (unknown === null) throw new Error(NOTHING_TO_START_AGAIN);
		return await forgetAll(`the relay does not know the pairing: ${unknown}`, pairing, address, word, () => unknownAtRelayNow() !== null);
	} finally {
		askingAgain -= 1;
		remoteHooks.changed();
	}
}

/**
 * Whether what `devices.startAgain` read when it started has moved since: the pairing, the relay's address, the
 * switches that start needs, or the address pi² Remote's word is about. Checked in the commit's own synchronous stretch,
 * so nothing can change between the check and the write.
 */
function startAgainMoved(doc: DevicesState, pairing: string, address: string, word: Record<string, unknown>): boolean {
	return doc.pairing !== pairing || doc.relay !== address || !(doc.remote.on && doc.remote.preview) || !doc.remote.relay || word.address !== address;
}

async function forgetAll(reason: string, pairing: string, address: string, word: Record<string, unknown>, still: () => boolean = () => true): Promise<{ revoked: string[] }> {
	if (startAgainMoved(state, pairing, address, word) || !still()) throw new Error(START_AGAIN_CHANGED);
	const revoked = activeDevices().map((device) => device.id);
	const now = Date.now();
	closeWindow(null);
	await change((doc) => {
		// The same check again on the record the commit writes, with nothing awaited since it: a switch, the address or
		// the pairing that changed while the word was awaited refuses, revoking and forgetting nothing.
		if (startAgainMoved(doc, pairing, address, word) || !still()) throw new Error(START_AGAIN_CHANGED);
		for (const one of doc.devices) if (revoked.includes(one.id)) forget(one, now);
		// The old relay is not contacted (above): nothing of the forgotten pairing is owed to a relay any more.
		for (const one of doc.devices) delete one.relayOwed;
		doc.pairing = null;
	});
	forgottenPairings.add(pairing);
	unknownAtRelay = null;
	for (const id of revoked) {
		failures.delete(id);
		tellRevoked(id);
		// As `revoke`: the phone's signed `revoked` line first, then its sessions.
		remoteHooks.toHelper({ kind: "revoke", device: id });
		remoteHooks.closeSessions(id, "revoked");
	}
	remoteHooks.toHelper({ kind: "forgetPairing", pairing });
	log(`devices: started again at the relay now set, as the person asked: ${revoked.length} device(s) revoked and the pairing forgotten (${reason})`);
	return { revoked };
}

// ---- A phone's leave, passed on by the relay (3.6; #813, #929)

/** How far ahead of the Mac's clock a leave may be dated: RemoteKit's `RelayLeaveNotice.aheadAtMost`. */
const LEAVE_AHEAD = 10 * 60_000;
/** The latest time the relay and RemoteKit read (`RelayLimits.maxTime`, the year 2286). */
const LATEST_TIME = 9_999_999_999_999;
export const NOT_A_LEAVE = "remote.left takes a device, its time and its notice (64 bytes).";
export const LEAVE_NOT_SIGNED = "The leave is not signed by the device key for this pairing and this Mac.";
/** Devices whose leave is being taken: a repeat meanwhile is answered as one, and the device revoked once. */
const leaving = new Set<string>();

/**
 * A phone's leave (`remote.left { device, at, notice }`): the person unpaired the phone on the phone itself, which
 * signed with its device key the leave text for this Mac, and the relay passed it on. pi² Remote checked the notice
 * against the device key on its own list (`RelayLeft.verified`); it is checked again here, against the device key in
 * this record, with this record's pairing and the identity key pi² Remote reported, as a mailbox item is: so a faulty or
 * replaced pi² Remote can revoke a device this way only with its phone's own notice, which the phone signs only as it
 * unpairs and deletes its keys. The device is revoked as `devices.forgetSelf` revokes it, and the log says the phone
 * unpaired itself.
 *
 * Once per device: a repeat (the relay passing it on again, now or at the next `ready`, or in the other form of the
 * same ECDSA signature, s or n − s, which verifies as well) finds the device revoked, or being revoked, and is
 * answered `{ revoked: false }`, with nothing done or logged. Its age is not bounded (remotekit.md, "The leave
 * notice"): only a time ahead of the Mac's clock by more than ten minutes is refused.
 */
export async function deviceLeft(params: Params): Promise<{ revoked: boolean }> {
	const { device, at, notice } = params;
	if (Object.keys(params).some((key) => key !== "device" && key !== "at" && key !== "notice") || typeof device !== "string") throw new Error(NOT_A_LEAVE);
	if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 1 || at > LATEST_TIME || fromBase64url(notice, 64) === null) throw new Error(NOT_A_LEAVE);
	const record = state.devices.find((one) => one.id === device);
	if (record === undefined) throw new Error("No such device is paired.");
	if (record.revokedAt !== null || leaving.has(record.id)) return { revoked: false };
	if (at > Date.now() + LEAVE_AHEAD) throw new Error("The leave is dated more than ten minutes ahead of the Mac's clock.");
	const key = p256Key(record.deviceKey);
	const identity = state.macKeys?.identity;
	if (key === null || state.pairing === null || identity === undefined) throw new Error(LEAVE_NOT_SIGNED);
	const text = JSON.stringify({ v: 2, kind: "leave", pairing: state.pairing, device: record.id, mac: identity, at });
	if (!signedBy(text, notice, key)) throw new Error(LEAVE_NOT_SIGNED);
	leaving.add(record.id);
	try {
		await revoke(record.id);
	} finally {
		leaving.delete(record.id);
	}
	log("devices: a phone unpaired itself: its leave, signed by its device key and passed on by the relay, was checked, and the device revoked");
	// The device is revoked whatever the log's write does: a failure to write it is said in engine.log, not to pi² Remote.
	await logDevice({ device: record.id, path: "relay", method: "leave", summary: summarize("leave"), presence: false, outcome: "done" }, true).catch((error) => logNotWritten(error));
	return { revoked: true };
}

// ---- Attach and resume (3.4, 4.3, 5.8)

const challenges = new Map<string, number>();

/** A fresh challenge for one attach or resume (`remote.attachBegin`), good once, for two minutes. */
export function attachChallenge(): { challenge: string } {
	const now = Date.now();
	for (const [challenge, expires] of challenges) if (expires <= now) challenges.delete(challenge);
	// pi² Remote asks for a few a minute per device; more waiting at once than this is a fault, and the oldest go.
	while (challenges.size >= 256) challenges.delete(challenges.keys().next().value!);
	const challenge = randomBytes(32).toString("base64url");
	challenges.set(challenge, now + CHALLENGE_MS);
	return { challenge };
}

/** Takes a challenge this engine issued and has not seen used, once. Compared in constant time. */
function takeChallenge(given: string): boolean {
	const now = Date.now();
	let found: string | undefined;
	for (const [challenge, expires] of challenges) if (expires > now && sameText(challenge, given)) found = challenge;
	if (found === undefined) return false;
	challenges.delete(found);
	return true;
}

/**
 * Refused presence signatures and attaches, by device: five in ten minutes suspend it (3.6, 4.5). Only live ones count
 * (#891): an attach, a resume or an offer of a new Face ID key, each bound to a challenge this engine issued and to its
 * channel. A mailbox item whose presence signature fails is logged and not counted, since a relay can hold back a
 * device's genuine items and deliver them after its Face ID key changed; so is an attach refused only because the key
 * that signed it waits to be accepted on the Mac (`checkAttach`).
 */
const failures = new Map<string, number[]>();

/**
 * A refusal of something the device key signed: counted first, so that a log that cannot be written never keeps it from
 * counting, then logged. Only what the device key proved is the device's can count: a stranger who signs with a key of
 * its own, or none, neither suspends the real device nor writes its log.
 */
async function refused(device: Device, path: DevicePath, method: string, why: string): Promise<void> {
	const now = Date.now();
	const recent = [...(failures.get(device.id) ?? []), now].filter((at) => now - at < SUSPEND_WITHIN);
	failures.set(device.id, recent);
	await refusedUncounted(device, path, method, why);
	if (recent.length >= SUSPEND_AFTER && device.suspendedAt === null) await suspend(device, path);
}

/** A refusal of something the device key signed, logged and not counted towards the device's suspension. */
async function refusedUncounted(device: Device, path: DevicePath, method: string, why: string): Promise<void> {
	try {
		await logDevice({ device: device.id, path, method, summary: summarize(method), presence: false, outcome: "refused", why });
	} catch (error) {
		logNotWritten(error);
	}
}

/** What no key of the device's signed: a line in engine.log, at most once a minute for each device, and nothing else. */
const unsignedSaid = new Map<string, number>();
function unsigned(device: string, what: string): void {
	const now = Date.now();
	if (now - (unsignedSaid.get(device) ?? 0) < 60_000) return;
	unsignedSaid.set(device, now);
	log(`devices: refused ${what} for ${device} not signed by its device key (said once a minute)`);
}

/**
 * Suspends a device. Its `suspend` entry, and the refusals that led to it still waiting in memory, are written in the
 * same commit as the suspension, or in a write of the log already queued before it (#881): a crash can leave the entry
 * without the suspension, never a suspended device with no entry saying why.
 */
async function suspend(device: Device, path: DevicePath): Promise<void> {
	if (unreadable !== null) throw new Error(unreadable);
	const why = `${SUSPEND_AFTER} refused presence signatures or attaches in ten minutes`;
	const at = Date.now();
	await logDevice({ at, device: device.id, path, method: "suspend", summary: summarize("suspend"), presence: false, outcome: "done", why });
	await flushDeviceLog((doc) => {
		for (const one of doc.devices) if (one.id === device.id && one.revokedAt === null) one.suspendedAt = at;
	});
	state = (await harness.snapshot(Devices, context)) ?? state;
	announce();
	remoteHooks.changed();
	failures.delete(device.id);
	remoteHooks.closeSessions(device.id, "suspended");
	notify("suspended", device.id, `${device.name} was suspended after ${why}. Resume it on the Devices page if it was you.`);
}

/** `presenceKey`: the key the attach's presence signature was checked against (#786). */
export type Attached = { device: Device; path: Exclude<DevicePath, "mailbox">; session: string | null; presenceKey: string };

/**
 * The reasons a refusal of `remote.attach` may carry beside its words (`data.reason`, #818), which pi² Remote turns
 * into the phone's `refused` line (docs/remotekit.md, "The refused line") without reading the words. Only for an attach
 * the device key signed: a revoked or unknown device, an attach not signed by the device key, and every other refusal
 * carry none, and the phone is told nothing.
 */
export type AttachRefusal = "update" | "suspended" | "presence" | "clock";
const attachRefused = (why: string, reason: AttachRefusal) => new RequestError(why, { reason });

/**
 * Checks an attach or a resume (`remote.attach`, 3.4) as the engine's own: the device paired, not revoked or suspended,
 * of a build at or above the minimum; both signatures, the device key's and the presence key's, over the same text,
 * against the engine's own record; the challenge one this engine issued, used once; the binding this channel's; `at`
 * within two minutes. Each refusal of a known device counts towards its suspension and is logged, but one: an attach
 * whose presence signature is its new Face ID key's, which waits to be accepted on the Mac, and which passed every other
 * check, is logged and not counted (#891), so that a person who opens pi² on the phone before accepting the key does not
 * suspend it. Four refusals carry a reason for the phone beside their words (`AttachRefusal`).
 */
export async function checkAttach(params: Params): Promise<Attached> {
	if (!remoteOn()) throw new Error("Reach from an iPhone is off on this Mac.");
	if (!exactly(params, ["attach", "binding", "path"])) throw new Error("The attach is not in the form pi² Remote sends.");
	const path = params.path;
	if (path !== "relay" && path !== "home" && path !== "direct") throw new Error("The attach names no path it came by.");
	const attach = params.attach;
	if (!exactly(attach, ["signed", "signature", "presence"])) throw new Error("The attach line is not one.");
	const signed = readSigned(attach.signed, ["v", "kind", "pairing", "device", "session", "binding", "challenge", "build", "at"]);
	if (signed === null || signed.v !== 2 || signed.kind !== "attach") throw new Error("The attach's signed text is not an attach.");
	const device = state.devices.find((one) => one.id === signed.device);
	if (device === undefined) throw new Error("No such device is paired with this Mac.");
	if (device.revokedAt !== null) throw new Error("This device was revoked on the Mac.");
	const text = attach.signed as string;
	if (device.suspendedAt !== null) {
		const why = "This device is suspended. Resume it on the Mac's Devices page.";
		throw signedBy(text, attach.signature, p256Key(device.deviceKey)!) ? attachRefused(why, "suspended") : new Error(why);
	}
	const method = signed.session === null ? "attach" : "resume";
	// `logged`: the log's words, where they say more than the phone is told.
	const refuse = async (why: string, reason?: AttachRefusal, logged = why): Promise<never> => {
		await refused(device, path, method, logged);
		throw reason === undefined ? new Error(why) : attachRefused(why, reason);
	};
	// Until the device key proved the attach is the device's, nothing is counted against it (pi² Remote checks the same
	// signature first, 3.4, so only a faulty one sends such an attach).
	if (!signedBy(text, attach.signature, p256Key(device.deviceKey)!)) {
		unsigned(device.id, "an attach");
		throw new Error("The attach is not signed by the device key.");
	}
	const presenceKey = device.presenceKey === null ? null : p256Key(device.presenceKey);
	// A key that waits signs nothing: only the accepted one opens a session, and a phone whose new key waits is told so.
	// The waiting key is tried only to decide whether the refusal counts: signed by it, the attach goes through every
	// other check, each counted as ever, and is refused at the end uncounted (#891). A presence signature neither key
	// made counts, whether a key waits or not, so a waiting key frees from counting only its own holder's attaches.
	let keyWaits = false;
	if (presenceKey === null || !signedBy(text, attach.presence, presenceKey)) {
		const waiting = device.pendingPresenceKey === null ? null : p256Key(device.pendingPresenceKey);
		if (waiting === null || !signedBy(text, attach.presence, waiting)) {
			// The phone is told its key waits, as ever; the log tells this counted refusal from the uncounted one below by its
			// words, so that the two never merge into one entry (#1008's security read, #997).
			return refuse(
				presenceKey === null || device.pendingPresenceKey !== null ? PRESENCE_KEY_WAITS : PRESENCE_NOT_THE_KEYS,
				"presence",
				device.pendingPresenceKey !== null ? PRESENCE_BY_NEITHER_KEY : PRESENCE_NOT_THE_KEYS,
			);
		}
		keyWaits = true;
	}
	if (typeof signed.challenge !== "string" || !takeChallenge(signed.challenge)) return refuse("The attach's challenge is not one this Mac issued, or was used.");
	if (typeof signed.pairing !== "string" || state.pairing === null || !sameText(signed.pairing, state.pairing)) return refuse("The attach is for another pairing.");
	if (typeof signed.binding !== "string" || fromBase64url(params.binding, 32) === null || !sameText(signed.binding, params.binding as string)) {
		return refuse("The attach was signed for another channel.");
	}
	if (typeof signed.at !== "number" || !Number.isSafeInteger(signed.at) || Math.abs(Date.now() - signed.at) > AT_WITHIN) return refuse("The attach's time is more than two minutes from the Mac's.", "clock");
	if (signed.session !== null && (typeof signed.session !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(signed.session))) return refuse("The attach names no session.");
	if (!buildText(signed.build)) return refuse("The attach names no build.");
	if (!buildAtLeast(signed.build, MINIMUM_PHONE_BUILD)) throw attachRefused("This build of pi² for iPhone is too old for this Mac. Update it.", "update");
	if (keyWaits) {
		await refusedUncounted(device, path, method, PRESENCE_KEY_WAITS);
		throw attachRefused(PRESENCE_KEY_WAITS, "presence");
	}
	const build = signed.build;
	await change((doc) => {
		for (const one of doc.devices) {
			if (one.id !== device.id) continue;
			one.lastSeenAt = Date.now();
			one.lastPath = path;
			one.build = build;
		}
	});
	const attached: Attached = { device, path, session: signed.session as string | null, presenceKey: device.presenceKey as string };
	return { ...attached, device: attachHolds(attached) };
}

/**
 * The device of an attach checked, as the record has it now, or a plain refusal (#786): still paired, not suspended,
 * its presence key still the one the attach was signed by. A key accepted or a revocation saved while the attach's own
 * save was under way would otherwise let it open a session under the old key, or find no device. Called again by
 * remote.ts with nothing awaited before the session opens. Not counted: the device did nothing wrong.
 */
export function attachHolds(attached: Pick<Attached, "device" | "presenceKey">): Device {
	const now = pairedDevice(attached.device.id);
	if (now === undefined) throw new Error("This device was revoked on the Mac.");
	if (now.suspendedAt !== null) throw new Error("This device is suspended. Resume it on the Mac's Devices page.");
	if (now.presenceKey === null || !sameText(now.presenceKey, attached.presenceKey)) throw new Error(PRESENCE_KEY_CHANGED);
	return now;
}

/** An attach or resume taken, in the log (4.4). */
export async function attachTaken(device: string, path: DevicePath, resumed: boolean): Promise<void> {
	const method = resumed ? "resume" : "attach";
	await logDevice({ device, path, method, summary: summarize(method), presence: true, outcome: "done" });
}

// ---- A new Face ID key (3.2, 4.3, 4.4; #786)

export const PRESENCE_KEY_WAITS = "This device's new Face ID key waits to be accepted on the Mac.";
const PRESENCE_NOT_THE_KEYS = "The attach's presence signature is not the presence key's.";
/** The log's words for an attach whose presence signature neither the accepted key nor the waiting one made: counted. */
export const PRESENCE_BY_NEITHER_KEY = "The attach's presence signature is neither the presence key's nor the new Face ID key's that waits; counted towards suspension.";
export const PRESENCE_KEY_ALREADY_WAITS = "A new Face ID key already waits to be accepted on the Mac. Accept or refuse it there first.";
const NO_KEY_WAITS = "No new Face ID key waits for this device.";
export const PRESENCE_KEY_CHANGED = "This device's Face ID key changed on the Mac while it attached. Open pi² with Face ID again.";
const KEY_ANSWERED = "The new Face ID key changed while you answered. Look at the Devices page again.";

/**
 * Changes the record and writes the log's entry for it in one commit, so that a crash cannot leave either without the
 * other (#786); what waited in memory for the log is written first, so the log stays in order. `edit` answers whether it
 * changed anything: if not, nothing is written.
 */
async function changeLogged(edit: (doc: DevicesState) => boolean, entry: Omit<DeviceLogEntry, "at" | "summary" | "presence" | "outcome">): Promise<boolean> {
	if (unreadable !== null) throw new Error(unreadable);
	await flushDeviceLog();
	let changed = false;
	await harness.commit(async (tx) => {
		changed = edit(await tx.doc(Devices));
		const action = summarize(entry.method);
		if (changed) (await tx.doc(DeviceLog)).entries.push({ ...entry, at: Date.now(), summary: action, logFormat: 1, action, presence: false, outcome: "done" });
	}, context);
	state = (await harness.snapshot(Devices, context)) ?? state;
	announce();
	remoteHooks.changed();
	return changed;
}

/**
 * A phone's offer of a new presence key, made when Face ID was enrolled again or turned on later (`remote.presenceKey`,
 * 3.2). The old key no longer signs, so the phone can open no session to send a request; the offer comes as an attach
 * does, through pi² Remote on a channel: `{ offer: { signed, signature, presence }, binding, path }`, with `signed` =
 * `{"v":2,"kind":"presenceKey","pairing","device","binding","challenge","presenceKey","build","at"}`, signed by the device
 * key and by the offered key itself, so that the phone proves it holds it; the challenge one `remote.attachBegin`
 * issued, the binding this channel's, the build at or above the minimum, as an attach's, `at` within two minutes. The
 * key is a P-256 key in the one form RemoteKit takes (`p256Key`). A key taken is kept as the device's *waiting* key, used for
 * nothing (no attach, resume or sealed item is checked against it) until the person accepts it on the Mac
 * (`devices.acceptPresenceKey`), and the Mac is told at once (4.4).
 *
 * One key waits at a time: a second offer while one waits is refused, never put in its place, and counted towards the
 * device's suspension as any refused attach is, so that a phone cannot flood the Mac with offers or notices. The same
 * key offered again is answered as waiting, without a second notice; the key in use offered again is answered as
 * accepted, without counting, so that a phone can learn its key was accepted without attaching to find out.
 *
 * Three refusals carry the reason an attach's would (`AttachRefusal`, #891), which pi² Remote tells the phone in place
 * of a bare end: `suspended` (only for an offer the device key signed; not counted, as before), `clock` (counted, as
 * before) and `update` (not counted, as before). A second key while one waits carries none (counted, as before): the key
 * that waits is not this phone's, and `presence` would have the phone tell the person to accept it on the Mac.
 */
export async function offerPresenceKey(params: Params): Promise<{ waiting: true } | { accepted: true }> {
	if (!remoteOn()) throw new Error("Reach from an iPhone is off on this Mac.");
	if (!exactly(params, ["offer", "binding", "path"])) throw new Error("The offer is not in the form pi² Remote sends.");
	const path = params.path;
	if (path !== "relay" && path !== "home" && path !== "direct") throw new Error("The offer names no path it came by.");
	const offer = params.offer;
	if (!exactly(offer, ["signed", "signature", "presence"])) throw new Error("The offer line is not one.");
	const signed = readSigned(offer.signed, ["v", "kind", "pairing", "device", "binding", "challenge", "presenceKey", "build", "at"]);
	if (signed === null || signed.v !== 2 || signed.kind !== "presenceKey") throw new Error("The offer's signed text is not an offer of a Face ID key.");
	const device = state.devices.find((one) => one.id === signed.device);
	if (device === undefined) throw new Error("No such device is paired with this Mac.");
	if (device.revokedAt !== null) throw new Error("This device was revoked on the Mac.");
	const text = offer.signed as string;
	if (device.suspendedAt !== null) {
		const why = "This device is suspended. Resume it on the Mac's Devices page.";
		throw signedBy(text, offer.signature, p256Key(device.deviceKey)!) ? attachRefused(why, "suspended") : new Error(why);
	}
	// As for an attach: nothing is counted against the device until its device key proved the offer is its own.
	if (!signedBy(text, offer.signature, p256Key(device.deviceKey)!)) {
		unsigned(device.id, "an offer of a Face ID key");
		throw new Error("The offer is not signed by the device key.");
	}
	const refuse = async (why: string, reason?: AttachRefusal): Promise<never> => {
		await refused(device, path, "presenceKey", why);
		throw reason === undefined ? new Error(why) : attachRefused(why, reason);
	};
	if (typeof signed.challenge !== "string" || !takeChallenge(signed.challenge)) return refuse("The offer's challenge is not one this Mac issued, or was used.");
	if (typeof signed.pairing !== "string" || state.pairing === null || !sameText(signed.pairing, state.pairing)) return refuse("The offer is for another pairing.");
	if (typeof signed.binding !== "string" || fromBase64url(params.binding, 32) === null || !sameText(signed.binding, params.binding as string)) {
		return refuse("The offer was signed for another channel.");
	}
	if (typeof signed.at !== "number" || !Number.isSafeInteger(signed.at) || Math.abs(Date.now() - signed.at) > AT_WITHIN) return refuse("The offer's time is more than two minutes from the Mac's.", "clock");
	if (!buildText(signed.build)) return refuse("The offer names no build.");
	if (!buildAtLeast(signed.build, MINIMUM_PHONE_BUILD)) throw attachRefused("This build of pi² for iPhone is too old for this Mac. Update it.", "update");
	const build = signed.build;
	const offered = signed.presenceKey;
	const key = p256Key(offered);
	if (key === null || typeof offered !== "string") return refuse("The offered Face ID key is not a P-256 key in the form pi² for iPhone writes one.");
	if (!signedBy(text, offer.presence, key)) return refuse("The offer is not signed by the key it offers.");
	if (sameText(offered, device.deviceKey)) return refuse("The offered Face ID key is the device key.");
	if (device.presenceKey !== null && sameText(offered, device.presenceKey)) return { accepted: true };
	if (device.pendingPresenceKey !== null) {
		if (sameText(offered, device.pendingPresenceKey)) return { waiting: true };
		return refuse(PRESENCE_KEY_ALREADY_WAITS);
	}
	const taken = await changeLogged(
		(doc) => {
			let changed = false;
			for (const one of doc.devices) {
				if (one.id !== device.id || one.revokedAt !== null || one.pendingPresenceKey !== null) continue;
				one.pendingPresenceKey = offered;
				one.lastSeenAt = Date.now();
				one.lastPath = path;
				one.build = build;
				changed = true;
			}
			return changed;
		},
		{ device: device.id, path, method: "presenceKey" },
	);
	if (!taken) return refuse(PRESENCE_KEY_ALREADY_WAITS);
	notify("presenceKey", device.id, `Face ID was set up again on ${device.name}. Accept the new key in Settings › Devices only if you did it yourself.`);
	return { waiting: true };
}

/**
 * The person accepts a device's waiting key on the Mac (`devices.acceptPresenceKey`, the app's alone): it replaces the
 * presence key, and writes the log's entry, in one commit; pi² Remote is told the new key, then the device's sessions,
 * opened under the old one, end, as at a revocation. An attach checked against the old key while this was saved is
 * refused (`attachHolds`).
 */
async function acceptPresenceKey(id: string): Promise<void> {
	const device = pairedDevice(id);
	if (device === undefined) throw new Error("No such device is paired.");
	const key = device.pendingPresenceKey;
	if (key === null) throw new Error(NO_KEY_WAITS);
	const accepted = await changeLogged(
		(doc) => {
			let changed = false;
			for (const one of doc.devices) {
				if (one.id !== id || one.revokedAt !== null || one.pendingPresenceKey !== key) continue;
				one.presenceKey = key;
				one.pendingPresenceKey = null;
				changed = true;
			}
			return changed;
		},
		{ device: id, path: device.lastPath ?? "relay", method: "devices.acceptPresenceKey" },
	);
	if (!accepted) throw new Error(KEY_ANSWERED);
	remoteHooks.toHelper({ kind: "presenceKey", device: id, presenceKey: key });
	remoteHooks.closeSessions(id, "Its new Face ID key was accepted on the Mac.");
}

/**
 * The person refuses a device's waiting key (`devices.refusePresenceKey`, the app's alone): the key read, and no other,
 * is dropped, and logged in the same commit.
 */
async function refusePresenceKey(id: string): Promise<void> {
	const device = pairedDevice(id);
	if (device === undefined) throw new Error("No such device is paired.");
	const key = device.pendingPresenceKey;
	if (key === null) throw new Error(NO_KEY_WAITS);
	const dropped = await changeLogged(
		(doc) => {
			let changed = false;
			for (const one of doc.devices) {
				if (one.id !== id || one.revokedAt !== null || one.pendingPresenceKey !== key) continue;
				one.pendingPresenceKey = null;
				changed = true;
			}
			return changed;
		},
		{ device: id, path: device.lastPath ?? "relay", method: "devices.refusePresenceKey" },
	);
	if (!dropped) throw new Error(KEY_ANSWERED);
}

// ---- Sealed items from the mailbox (4.3, 5.3)

const ITEM_FIELDS = ["v", "kind", "pairing", "device", "method", "params", "nonce", "at"] as const;
export const ITEM_TOO_OLD = "Not sent: more than a day passed before your Mac saw it.";
export const ITEM_TOO_OLD_FACE = "Not sent: more than an hour passed before your Mac saw it.";
/** A sealed item whose nonce was taken before: the relay handed it over again, or it was copied. */
export const ITEM_TAKEN_BEFORE = "The item was taken before.";
export class ItemTakenBefore extends Error {}

/** A sealed item that could not be taken now but could later (its nonce not stored): left at the relay, which hands it over again (#806). */
export class ItemNotYet extends Error {}

const nonceRemembered = (taken: Record<string, number>, key: string, now: number) =>
	Object.hasOwn(taken, key) && now - taken[key]! <= NONCES_KEPT;

/**
 * The SessionFailed a nonce's take met, by the ItemNotYet it was thrown as (#1254), and only when what the take met was
 * one: kept beside the error, not on it, so that the error stays as it was for every caller, the mailbox's and its
 * helper's among them, and nothing of the failure goes with it.
 */
const takeMetFailedSession = new WeakMap<ItemNotYet, SessionFailed>();

/**
 * The SessionFailed under a live Stop's take of its Outbox id that `takeDeviceNonce` threw as ItemNotYet, or undefined
 * for any other error (#1254): remote.ts tells engine.log of it by the devices' log's tally (`logNotWritten`), so that a
 * phone sending Stops to a failed store is not a line each.
 */
export function failedSessionOfTake(error: unknown): SessionFailed | undefined {
	return error instanceof ItemNotYet ? takeMetFailedSession.get(error) : undefined;
}

/** True for a repeat; otherwise durably claim the id before either path can run it. */
export async function takeDeviceNonce(device: string, nonce: string, now?: number): Promise<boolean> {
	try {
		return await harness.commit(async (tx) => {
			const doc = await tx.doc(DeviceNonces);
			const at = now ?? Date.now();
			const key = `${device}:${nonce}`;
			if (nonceRemembered(doc.taken, key, at)) return true;
			doc.taken[key] = at;
			for (const [taken, when] of Object.entries(doc.taken)) if (at - when > NONCES_KEPT) delete doc.taken[taken];
			return false;
		}, context);
	} catch (error) {
		const notYet = new ItemNotYet(`The item's nonce could not be stored: ${error instanceof Error ? error.message : String(error)}`);
		if (error instanceof SessionFailed) takeMetFailedSession.set(notYet, error);
		throw notYet;
	}
}

/**
 * Checks a request a device sealed into the mailbox, once opened by pi² Remote, before it is handled
 * (remote.mailboxIn, #678, calls this): remote access on; the device paired and not suspended; first its form and the
 * device key's signature over the exact `signed` text, before anything is written or counted, since the relay, which
 * the contract does not trust, can hand pi² Remote any item "from" a device; then, logged and not counted, `at` at most
 * a day old and not ahead of the Mac's clock by more than five minutes, and its signed request bound to its device,
 * pairing and opened-at id before the nonce lookup; then its presence signature if fresh, mailbox row and age limit.
 */
export async function checkRequestItem(device: string, item: unknown, approvals: Omit<DeviceSession, "path">, now?: number, openedAt?: string): Promise<{ method: string; params: Params; widens: boolean }> {
	if (!remoteOn()) throw new Error("Reach from an iPhone is off on this Mac.");
	const record = pairedDevice(device);
	if (record === undefined) throw new Error("No such device is paired with this Mac.");
	if (record.suspendedAt !== null) throw new Error("This device is suspended. Resume it on the Mac's Devices page.");
	if (!exactly(item, ["v", "request", "signed", "signature", "presence"]) || item.v !== 2) throw new Error("The item is not a request.");
	const request = item.request;
	if (!exactly(request, ["method", "params"]) || typeof request.method !== "string" || typeof request.params !== "object" || request.params === null || Array.isArray(request.params)) {
		throw new Error("The item's request is not one.");
	}
	const signed = readSigned(item.signed, ITEM_FIELDS);
	if (signed === null || signed.v !== 2 || signed.kind !== "request") throw new Error("The item's signed text is not a request.");
	if (!signedBy(item.signed as string, item.signature, p256Key(record.deviceKey)!)) {
		unsigned(device, "a sealed item");
		throw new Error("The item is not signed by the device key.");
	}
	// From here on the device key proved the item is the device's own.
	const refuse = async (why: string, method = requestLogged(String(request.method))): Promise<never> => {
		try {
			await logDevice({ device, path: "mailbox", method, summary: summarize(method), presence: false, outcome: "refused", why });
		} catch (error) {
			logNotWritten(error);
		}
		throw why === ITEM_TAKEN_BEFORE ? new ItemTakenBefore(why) : new Error(why);
	};
	// A relay can hand over again any item it ever held, long after the device's Face ID key changed: an item past the
	// longest any item waits, or one taken before, is refused before the presence signature is looked at (#921's
	// security read), and a presence signature that fails is refused and logged, never counted towards suspension
	// (#891): only live attaches count, so that items a relay held back and delivered after a Face ID change cannot
	// suspend the device.
	const nonce = signed.nonce;
	if (typeof nonce !== "string" || fromBase64url(nonce, 16) === null) return refuse("The item's nonce is not one.");
	const checkedAt = now ?? Date.now();
	const at = signed.at;
	if (typeof at !== "number" || !Number.isSafeInteger(at) || at > checkedAt + ITEM_AHEAD) return refuse("The item's time is ahead of the Mac's.");
	if (checkedAt - at > DAY) return refuse(ITEM_TOO_OLD);
	if (signed.device !== device || typeof signed.pairing !== "string" || state.pairing === null || !sameText(signed.pairing, state.pairing)) return refuse("The item is for another device or pairing.");
	if (signed.method !== request.method || JSON.stringify(signed.params) !== JSON.stringify(request.params)) return refuse("The item's request is not the one signed.");
	if (openedAt !== undefined && nonce !== openedAt) throw new Error("The item's nonce is not its id.");
	let seen: boolean;
	try {
		seen = nonceRemembered((await harness.snapshot(DeviceNonces, context))?.taken ?? {}, `${device}:${nonce}`, now ?? Date.now());
	} catch (error) {
		throw new ItemNotYet(`The item's nonce could not be read: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!seen) {
		const presenceKey = record.presenceKey === null ? null : p256Key(record.presenceKey);
		if (presenceKey === null || !signedBy(item.signed as string, item.presence, presenceKey)) return refuse("The item's presence signature is not the presence key's.");
	}
	const method = request.method;
	const params = request.params as Params;
	const answer = deviceMay(method, params, { path: "mailbox", ...approvals });
	if (answer === "no") return refuse(ONLY_ON_THE_MAC);
	if (checkedAt - at > (answer === "face" ? 3_600_000 : DAY)) return refuse(answer === "face" ? ITEM_TOO_OLD_FACE : ITEM_TOO_OLD);
	if (seen || await takeDeviceNonce(device, nonce, now)) return refuse(ITEM_TAKEN_BEFORE);
	return { method, params, widens: answer === "face" };
}

// ---- The requests (devices.*), each in FOR_THE_PERSON_SETTINGS but a device's own: devices.self, devices.selfLog and
// devices.forgetSelf (4.1)

const deviceId = (params: Params): string => {
	if (typeof params.device !== "string") throw new Error("device must be a device's id");
	return params.device;
};

/** The requests of this file, which main.ts adds to its table, `client` being the connection that sent each. */
export const deviceRequests: Record<string, (params: Params, client: Client) => Promise<unknown>> = {
	"devices.watch": async (_params, client) => {
		watchers.add(client);
		handOverWideningNotices();
		askRelayWord();
		return devicesEvent();
	},
	"devices.set": async (params) => {
		const switches = ["on", "relay", "home", "direct", "preview"] as const;
		for (const [key, value] of Object.entries(params)) {
			if (key === "relayAddress") continue;
			if (!(switches as readonly string[]).includes(key) || typeof value !== "boolean") throw new Error(`Unknown setting: ${key}`);
		}
		const address = params.relayAddress;
		const relay = typeof address === "string" ? relayAddress(address) : null;
		if (address !== undefined && relay === null) throw new Error("The relay's address is wss://host/path, with no user name or password.");
		const before = { relay: state.relay, remote: { ...state.remote } };
		await change((doc) => {
			for (const key of switches) if (typeof params[key] === "boolean") doc.remote[key] = params[key] as boolean;
			if (relay !== null) doc.relay = relay;
		});
		if (!remoteOn()) {
			closeWindow(null);
			for (const device of state.devices) remoteHooks.closeSessions(device.id, "Reach from an iPhone was turned off.");
		}
		remoteHooks.toHelper({ kind: "settings", relay: state.relay, switches: state.remote });
		// A new address or a switch turned on with a pairing held: where it is registered beside the address now set
		// (#1199). Only for a change only the person can make (`FOR_THE_PERSON_SETTINGS`): a request that changes nothing, or
		// only turns a switch off, which any connection to the engine's socket may send, starts no pi² Remote (#1188, #1220's
		// second security read).
		if (state.relay !== before.relay || switches.some((key) => state.remote[key] && !before.remote[key])) askRelayWord();
		return devicesEvent();
	},
	"devices.pairStart": async () => pairStart(),
	"devices.pairCancel": async () => {
		closeWindow(null);
		return {};
	},
	"devices.pairConfirm": async (params) => pairConfirm(params),
	"devices.rename": async (params) => {
		const id = deviceId(params);
		if (!plainText(params.name, 128)) throw new Error("A device's name is 1 to 128 bytes of text.");
		if (pairedDevice(id) === undefined) throw new Error("No such device is paired.");
		await change((doc) => {
			for (const one of doc.devices) if (one.id === id) one.name = shownName(params.name as string, one.model);
		});
		remoteHooks.recordChanged(id);
		return {};
	},
	"devices.revoke": async (params) => {
		await revoke(deviceId(params));
		return {};
	},
	"devices.acceptPresenceKey": async (params) => {
		await acceptPresenceKey(deviceId(params));
		return {};
	},
	"devices.refusePresenceKey": async (params) => {
		await refusePresenceKey(deviceId(params));
		return {};
	},
	"devices.startAgain": async (params) => {
		if (Object.keys(params).length > 0) throw new Error("devices.startAgain takes nothing.");
		return startAgain();
	},
	"devices.resume": async (params) => {
		const id = deviceId(params);
		if (pairedDevice(id) === undefined) throw new Error("No such device is paired.");
		failures.delete(id);
		await change((doc) => {
			for (const one of doc.devices) if (one.id === id) one.suspendedAt = null;
		});
		return {};
	},
	"devices.log": async (params) => {
		const device = params.device === undefined ? null : deviceId(params);
		const before = params.before;
		if (before !== undefined && typeof before !== "number") throw new Error("before must be a time");
		return { entries: await logEntries(device, before) };
	},
	// A device's own: refused outside a device session.
	"devices.self": async (_params, client) => {
		const device = pairedDevice(client.device?.id);
		if (device === undefined) throw new Error("Only a paired device asks this, of itself.");
		const { id, name, model, system, build, pairedAt, lastSeenAt, lastPath } = device;
		return { device: { id, name, model, system, build, pairedAt, lastSeenAt, lastPath }, log: toldTheDevice(await logEntries(id, undefined, 200, shownToTheDevice)) };
	},
	/**
	 * `{ before? }`: `{ entries }`, a page of the asking device's own entries, newest first, as `devices.log` pages the
	 * Mac's (#1363). The device is the session's, never one the request names; each entry as `toldTheDevice` makes it.
	 */
	"devices.selfLog": async (params, client) => {
		const device = pairedDevice(client.device?.id);
		if (device === undefined) throw new Error("Only a paired device asks this, of itself.");
		const before = params.before;
		if (before !== undefined && (typeof before !== "number" || !Number.isFinite(before))) throw new Error("before must be a time");
		return { entries: toldTheDevice(await logEntries(device.id, before, 200, shownToTheDevice)) };
	},
	"devices.forgetSelf": async (_params, client) => {
		const device = pairedDevice(client.device?.id);
		if (device === undefined) throw new Error("Only a paired device asks this, of itself.");
		await revoke(device.id);
		return {};
	},
};

// With a record that could not be read, every request but devices.watch (which says why) is refused, and nothing is
// written over it.
for (const [name, handler] of Object.entries(deviceRequests)) {
	if (name === "devices.watch") continue;
	deviceRequests[name] = async (params, client) => {
		if (unreadable !== null) throw new Error(unreadable);
		return handler(params, client);
	};
}

/**
 * A relay's address in its one written form (the URL parser's), or null: wss:// anywhere; ws:// only to this Mac, and
 * only in a development engine (iphone.md 10); no user name or password, no query or fragment, no host ending in a
 * dot. pi² Remote keeps a relay key for each exact address, so two spellings of one relay must be one address.
 */
function relayAddress(text: string): string | null {
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return null;
	}
	if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || url.hostname === "" || url.hostname.endsWith(".")) return null;
	if (url.protocol === "wss:" || (!release && url.protocol === "ws:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) return url.href;
	return null;
}
