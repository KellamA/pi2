// pi² Remote, as the engine starts it and hears it (docs/iphone.md 5.5, 4.1; #673): the engine's own child, trusted
// only on the socket pair the engine made for it (decision 24), and the device sessions it carries.
//
// The engine starts pi² Remote with its control connection as file descriptor 3: one end of a Unix socket pair, which
// libuv makes for a `pipe` in `spawn`'s stdio, as `pi2-peer` is given a connection. It starts one at a time, while the
// preview and remote access are on and a device is paired or a pairing is open, again if it dies (waiting twice as
// long after each failure, up to a minute, and a second again only after a run that lasted, `restartWait`), and stops
// it when they go off or the engine stops. With no phone paired and no pairing open, it runs only quiet, for what it
// owes the relay, on a bounded schedule (`helperWant` in devices.ts, #1116): told in `start` (`listen: false`) to open
// no listener; started again listening, the quiet one stopped first, once a pairing opens. It gives it nothing
// through arguments or the environment: the relay, the switches and the paired devices' keys come over the connection.
// The engine takes `remote.*` requests, and device sessions, only on that connection; on its listening socket a
// `remote.*` request is refused whoever sends it (main.ts), whatever PeerKit says of the process.
//
// The control connection carries one JSON object a line, each way:
//
// - pi² Remote's own requests, `{"id","method","params"}` with a `remote.*` method (FOR_THE_HELPER in answers.ts),
//   answered `{"id","result"}` or `{"id","error"}`;
// - a device's lines in a session: `{"session","message"}`, the message being one of the engine's own requests, as
//   the app sends them, and from the engine its answers and events, as the app is sent them (5.6);
// - the `remote` event, `{"event":"remote","kind",…}`, to pi² Remote alone: `start` (the relay, the switches, the
//   pairing, the paired devices' keys, the revocations owed to the relay (`unremoved`), whether to listen on the home
//   path (`listen`, #1116) and the lowest build to attach, sent first), `settings`, `register`, `owed` (the owed
//   revocations named again once one cleared, #1116),
//   `openJoin` (the pairing's secret and the relay's token hash) and `closeJoin`, `paired` and `pairRefused` (the
//   answer to a claim), `revoke`, `presenceKey` (a device's new Face ID key, accepted on the Mac, #786), and
//   `sessionClosed`; and `push` (#689, P20), what pushes.ts chose to push to a device, which pi² Remote seals (but a
//   Live Activity's numbers) and asks the relay to send.
//
// pi² Remote's requests: `remote.hello` (the Mac's public keys, the pairing, the Mac's addresses), `remote.state` (the
// same when they change), `remote.pairClaim`, `remote.pairWrong` and `remote.pairRefused` (pairing, 3.3), `remote.pairUnkept`
// (a pairing pi² Remote could not keep, taken back, #887), `remote.attachBegin` and `remote.attach` (3.4: an attach or
// a resume, signed by the device key and the presence key; a refusal may carry a reason for the phone, #818), and
// `remote.sessionEnd` (the phone's session ended, 4.5), `remote.presenceKey` (a phone's offer of a new Face ID key, signed
// as an attach is, 3.2, #786), `remote.pushRefused` (the relay refused a push, pushes.ts), `remote.mailboxIn` (#678,
// P10: a request a phone left in the relay's mailbox, checked again with `checkRequestItem` in devices.ts and handled on
// the path `mailbox`), and `remote.left` (#929: a phone's leave the relay passed on, its notice checked again with
// `deviceLeft` in devices.ts, which revokes the device). `remote.state` also carries what pi² Remote can do with the relay (`relay`, 6.5), which the
// Devices page is told (`helper.relay`). The event's `mailboxOut` asks pi² Remote to leave a sealed item for a phone (a
// receipt, 5.3). Its `forgetPairing` (#917), after a `revoke` for every device, has it forget the pairing the person
// started again from (`devices.startAgain`), whose `relay.reason` said it belongs to another relay or to none.
//
// A device session is a `Client` of its own (clients.ts) with `device` set, so it has its own subscriptions and
// greeting, and is sent the broadcasts every app is. What it is sent passes `forDevice`: never the events of 5.7,
// endpoints' addresses by name only, and every key-shaped string masked. Every request in it is checked against the
// device's table (`deviceMay`) before its handler runs, and logged (devices.ts).

import { type ChildProcess, spawn } from "node:child_process";
import { SessionFailed, type Tx } from "@earendil-works/pi-durable";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";
import { allowsHiddenApproval, DEVICE_BANNER_PARAMS, type DevicePath, deviceLogged, deviceMay, devicePlacement, forTheHelper, hiddenFromThePhone, offeredToDevice, ONLY_ON_THE_MAC, OPEN_WITH_FACE_ID, typedRefusal } from "./answers.ts";
import { inboxEvent } from "./appevents.ts";
import { isPicture } from "./attachments.ts";
import { deviceSideChatAllowed, deviceSideChatRefusal, isLegacySideChatId, isOpenSideChatId, reserveSideChat } from "./sidechat.ts";
import { availableModels, deviceDefaultRefusal, MODEL_NOT_OFFERED } from "./settingsrequests.ts";
import { GhError, GhOutputError, MergeBlocked, trackGithubWrites, UnknownWrite } from "./github.ts";
import { AssignmentWorktreeError } from "./work.ts";
import { type Client, clients, send, type Wire } from "./clients.ts";
import {
	askWidening,
	checkRequestItem,
	completeWidening,
	INTENT_NOT_SAVED,
	ITEM_TAKEN_BEFORE,
	ItemNotYet,
	ItemTakenBefore,
	failedSessionOfTake,
	takeDeviceNonce,
	maskKeys,
	remoteOn,
	attachChallenge,
	attachHolds,
	attachTaken,
	checkAttach,
	type Device,
	deviceHolds,
	deviceLeft,
	devicesState,
	Devices,
	fromBase64url,
	GITHUB_CHANGE_ROWS,
	GITHUB_LIST_ROWS,
	GITHUB_TROUBLE,
	LOGGED_READINGS,
	STORAGE_COMMIT_FAILED,
	STORAGE_READ_FAILED,
	helperReported,
	helperWant,
	relayHeard,
	owedClock,
	OWED_LONGEST_WAIT_MS,
	logDevice,
	logNotWritten,
	macNameNow,
	MINIMUM_PHONE_BUILD,
	maskValue,
	hidesSomething,
	shownName,
	notify,
	offerPresenceKey,
	p256Key,
	pairClaim,
	pairedDevice,
	pairRefusedByHelper,
	pairUnkept,
	pairWrong,
	UNKEPT_WITHIN,
	helperGone,
	activeDevices,
	owedAtRelay,
	relayRemoved,
	remoteHooks,
	requestLogged,
	sessionsChanged,
	summarize, describeDeviceAction,
	unknownListWords,
	DEVICE_FAULT,
	DEVICE_FAULT_AFTER,
} from "./devices.ts";
import { allProjects, type SwitchName, wireProjectDeviceStanding } from "./projects.ts";
import { workChangeLinesForDevice } from "./changes.ts";
import { type AnsweredRow, type NeedItem, needItems, wireNeedDeviceStanding } from "./needs.ts";
import { deviceLimitNotice, type LimitNotice } from "./limits.ts";
import { pushes } from "./pushes.ts";
import { type Params, repeated } from "./requests.ts";
import { refusal } from "./requesterror.ts";
import { failedStoreTally, faultWords, isStorageCommitFailure, isStorageFailure, MAX_FAULT_DETAIL } from "./storagecommit.ts";
import { testSwitch } from "./testswitches.ts";
import { publishedHandoffs, teamResultDetailsForDevice } from "./teamtool.ts";
import { projectPagedTeamWakePart } from "./teamwakefordevice.ts";
import { deviceListRefused, teamsFieldsForDevice, teamsForDevice } from "./teams.ts";
import { type DeviceTarget, deviceSees, teamForLogLine, type TeamsEvent } from "./teams.ts";
import { freshDeviceTeams, wireWakeupDelivery, type WakeViews } from "./wakeups.ts";
import { isDeviceWakeRow } from "./wakeuprows.ts";
import { outsideTextForDevice } from "./watchers.ts";

type Handler = (params: Params, client: Client) => Promise<unknown>;
type RemoteParts = {
	log: (...parts: unknown[]) => void;
	/** The app bundle this engine belongs to (answers.ts), which carries pi² Remote; null when it knows none. */
	bundle: string | null;
	handlers: Readonly<Record<string, Handler>>;
	/** What an app is sent on connecting (main.ts); a device session is sent the same, less what 5.7 keeps back. */
	greet: (client: Client) => void;
	/** What main.ts does when a connection goes: its subscriptions stopped, features told. */
	drop: (client: Client) => void;
	approvalSwitch: (id: string) => SwitchName | null;
	/** Whether a device's copy of the approval waiting under an id hides part of it (answers.ts, `approvalHidden`). */
	approvalHidden: (id: string) => boolean;
};

let log: RemoteParts["log"];
let bundle: string | null;
let handlers: RemoteParts["handlers"];
let greet: RemoteParts["greet"];
let drop: RemoteParts["drop"];
let approvalSwitch: RemoteParts["approvalSwitch"];
let approvalHidden: RemoteParts["approvalHidden"];

type Helper = {
	child: ChildProcess;
	wire: Socket;
	hello: { addresses: string[] } | null;
	stopping: boolean;
	relay: Record<string, unknown> | null;
	/** When it said hello: a run counts as one that lasted from then on (`restartWait`). */
	helloAt?: number;
	/** Stopped for a line over MAX_HELPER_LINE. */
	overCap?: boolean;
	/** The device of the last `paired` this helper was sent, and when: the one it may take back (`remote.pairUnkept`). */
	paired?: { device: string; at: number };
	/** Whether its `start` let it listen ("listen"), or kept it quiet (#1116): a helper is never told otherwise later. */
	listens: boolean;
};
let helper: Helper | null = null;
let stopping = false;
let restartDelay = 1_000;
let restartTimer: ReturnType<typeof setTimeout> | undefined;
/** When the bounded schedule of owed revocations' tries next changes whether pi² Remote is wanted (#1116). */
let owedTimer: ReturnType<typeof setTimeout> | undefined;
/** When pi² Remote stopped by itself, this last hour: the Devices page says so after three (4.4). */
let stops: number[] = [];
const waiters = new Set<{ resolve: (hello: { addresses: string[] }) => void }>();
let saidMissing = false;

type Session = { id: string; device: string; path: Exclude<DevicePath, "mailbox">; since: number; client: Client; closed: boolean; limit?: ReturnType<typeof setTimeout>; teamsLine?: string; resumes?: number };
const sessions = new Map<string, Session>();
let wakeView: WakeViews | undefined;

/**
 * The client of each mailbox item being handled (`mailboxIn`), with the pi² Remote that handed it over: only from its
 * making to its handler's end, so that no other client, nor this one after, stands as a mailbox item's.
 */
const mailboxClients = new WeakMap<Client, Helper>();

export async function liveDeviceStandingIn(tx: Tx, client: Client): Promise<string | undefined> {
	return standingIn(tx, client, false);
}

/**
 * The standing of the client that sent an answer under Needs you (`needs.answer`, which a device may send from its
 * mailbox too), for `claim`'s proof (needs.ts, `NeedDeviceProof`): a live session's client as `liveDeviceStandingIn`
 * has it; a mailbox item's own client while its item is handled, with the pi² Remote that handed it over still the one
 * running; either way the device then as committed in `tx`. Any other client does not stand.
 */
export async function deviceAnswerStandingIn(tx: Tx, client: Client): Promise<string | undefined> {
	return standingIn(tx, client, true);
}

async function standingIn(tx: Tx, client: Client, mailbox: boolean): Promise<string | undefined> {
	const proof = client.device;
	const transport = mailbox ? mailboxClients.get(client) : undefined;
	const live = () => proof !== undefined && !client.socket.destroyed && !stopping && helper?.stopping === false &&
		(transport !== undefined ? proof.session === "mailbox" && helper === transport : sessions.get(proof.session)?.client === client);
	if (!live()) return OPEN_WITH_FACE_ID;
	const holdings = await tx.doc(Devices);
	if (!live()) return OPEN_WITH_FACE_ID;
	if (!holdings.remote.on || !holdings.remote.preview) return "Reach from an iPhone is off on this Mac.";
	const device = holdings.devices.find(({ id }) => id === proof!.id);
	if (!device || device.revokedAt !== null) return "No such device is paired with this Mac.";
	if (device.suspendedAt !== null) return "This device is suspended. Resume it on the Mac's Devices page.";
}

/**
 * The engine's own bound on a session, whatever pi² Remote does: a session ends when the helper's connection closes,
 * and at the latest a day after its last attach or resume with a presence signature. A channel lasts at most a day
 * and is then made again (5.2), and every new channel is a resume with a new presence signature (5.8, decision 28),
 * so a day is the longest a session can rightly go without one. `PI2_DEVICE_SESSION_MS`, a development engine's test
 * switch, shortens it for the tests.
 */
const SESSION_LIMIT_MS = (() => {
	const given = Number(testSwitch("PI2_DEVICE_SESSION_MS"));
	return Number.isSafeInteger(given) && given > 0 ? given : 86_400_000;
})();
export const SESSION_OVER = "The session reached its limit. Open pi² with Face ID again.";

/** Starts the session's bound again from now: at an attach or a resume, each signed under Face ID. */
function bound(session: Session): void {
	clearTimeout(session.limit);
	session.limit = setTimeout(() => closeSession(session.id, SESSION_OVER), SESSION_LIMIT_MS);
	session.limit.unref();
}

export function wireRemote(parts: RemoteParts): void {
	({ log, bundle, handlers, greet, drop, approvalSwitch } = parts);
	wireNeedDeviceStanding(deviceAnswerStandingIn);
	// Never by the mailbox, so a live session's client alone.
	wireProjectDeviceStanding(liveDeviceStandingIn);
	wireWakeupDelivery({ deviceStandingIn: liveDeviceStandingIn, invalidate: () => { wakeView = undefined; }, publish(view) {
		wakeView = view;
		if (view !== undefined) for (const session of sessions.values()) send(session.client, view.socket);
	} });
	// The card a device's allowing answer is judged by (#1116): an approval, as the engine's own record has it, or a
	// request for more reach, as a device is sent it under Needs you. Either hidden in part, no device may allow it.
	approvalHidden = (id) => parts.approvalHidden(id) || reachHidden(id);
	Object.assign(remoteHooks, {
		changed: reconsider,
		toHelper,
		ready,
		closeSessions,
		sessions: () => [...sessions.values()].map(({ device, id, path, since }) => ({ device, session: id, path, since })),
		helper: () => {
			const now = Date.now();
			stops = stops.filter((at) => now - at < 3_600_000);
			return { running: helper !== null && helper.hello !== null, stoppedInLastHour: stops.length, relay: helper?.relay ?? null };
		},
		recordChanged: (device: string) => {
			const record = pairedDevice(device);
			if (record !== undefined) for (const session of sessions.values()) if (session.device === device) send(session.client, deviceEvent(record));
		},
		addresses: () => (helper?.hello == null ? null : helper.hello.addresses),
		relayWord,
		lastRelayWord: () => {
			const now = devicesState();
			return lastWord !== null && lastWord.relay.address === now.relay && lastWord.pairing === now.pairing ? lastWord.relay : null;
		},
	} satisfies typeof remoteHooks);
	reconsider();
}

/**
 * Whether a device's copy of the request for more reach waiting under `id` hides part of it (#1116): masked, too deep,
 * or holding a character that makes it read otherwise than it is (`hidesSomething`), judged from the item as Needs you
 * sends it, its fields an agent's proposal fills (`change.summary`, `change.fields`, `why`) among them.
 */
export function reachHidden(id: string, items: () => readonly NeedItem[] = needItems): boolean {
	const item = items().find((one) => one.id === id);
	return item !== undefined && item.kind === "reach" && hidesSomething(item);
}

/** Stops pi² Remote with the engine. */
export function stopRemote(): void {
	stopping = true;
	clearTimeout(restartTimer);
	clearTimeout(stopTimer);
	clearTimeout(owedTimer);
	if (helper !== null) {
		helper.stopping = true;
		helper.child.kill("SIGTERM");
	}
}

// ---- Starting and stopping pi² Remote

/** What runs as pi² Remote: the bundle's helper, or in a development engine's tests, a stand-in run with this Node. */
function helperProgram(): { command: string; args: string[] } | null {
	const standIn = testSwitch("PI2_REMOTE_STAND_IN");
	if (standIn !== undefined && standIn !== "") return { command: process.execPath, args: [standIn] };
	if (bundle === null) return null;
	const program = join(bundle, "Contents", "Helpers", "pi² Remote.app", "Contents", "MacOS", "pi² Remote");
	return existsSync(program) ? { command: program, args: [] } : null;
}

let stopTimer: ReturnType<typeof setTimeout> | undefined;
/**
 * The longest line pi² Remote takes from a phone (#675, #904): ten pictures of 5 MiB in base64, as a message on the Mac
 * may carry, with the message's text. `Remote.phoneLineLimit` in pi² Remote, which pi2-remote-helper-check and the
 * devices test hold equal to this.
 */
export const MAX_PHONE_LINE = 72 * 1024 * 1024;
/**
 * The longest line taken from pi² Remote, in characters: a phone's line, at most MAX_PHONE_LINE bytes, so as many
 * characters or fewer, in its session's wrapping (`{"session":…,"message":…}`), with room to spare. pi² Remote's own
 * requests are far smaller.
 */
export const MAX_HELPER_LINE = MAX_PHONE_LINE + 64 * 1024;
/**
 * The longest line the engine writes pi² Remote, in UTF-8 bytes without its newline (#919): what pi² Remote takes from
 * the engine (`EngineLink.maxLineLength`, RemoteKit's `Lines.defaultMaxLength`), past which it stops as if the engine
 * had failed, and every phone's session with it. A session's line goes on to the phone without its wrapping, and a
 * phone takes as much (`Lines.defaultMaxLength` once attached), so a line that fits here fits there. A phone's own
 * line may be longer (MAX_PHONE_LINE), and a message's typed text comes back to it in the transcript: so every line is
 * held to this as it is written (`write`, `sessionLine`). pi2-remote-helper-check and the devices test hold it equal to
 * pi² Remote's.
 */
export const MAX_LINE_TO_HELPER = 64 * 1024 * 1024;

/**
 * Starts or stops pi² Remote as `helperWant` says. It is stopped a moment after it is no longer wanted, not at once:
 * what the engine has still to tell it (the answer to the claim that closed a window, `closeJoin`, a revoked phone's
 * signed line) goes first, and a pairing started again at once finds it running. Its connection is ended first, which
 * it exits on; then a signal. One running in the other mode (#1116) is stopped the same way and started again in this
 * one once it is gone (`gone`): at once from quiet to listening, which a pairing waits on (`ready`); a moment later
 * from listening to quiet, the last phone revoked or the pairing closed.
 */
function reconsider(): void {
	if (stopping) return;
	const { mode, recheckAt } = helperWant();
	// The schedule of owed revocations' tries changes by the clock alone: looked at again then.
	clearTimeout(owedTimer);
	owedTimer = undefined;
	if (recheckAt !== null) {
		owedTimer = setTimeout(reconsider, owedTimerDelay(recheckAt));
		owedTimer.unref();
	}
	if (mode === null) {
		clearTimeout(restartTimer);
		restartTimer = undefined;
	}
	if (helper !== null && (mode === null || helper.listens !== (mode === "listen"))) {
		if (mode === "listen") {
			clearTimeout(stopTimer);
			stopTimer = undefined;
			stopHelper(helper);
		} else if (stopTimer === undefined) {
			stopTimer = setTimeout(() => {
				stopTimer = undefined;
				const now = helperWant().mode;
				if (helper === null || (now !== null && helper.listens === (now === "listen"))) return;
				stopHelper(helper);
			}, 2_000);
			stopTimer.unref();
		}
		return;
	}
	clearTimeout(stopTimer);
	stopTimer = undefined;
	if (mode !== null && helper === null && restartTimer === undefined) startHelper(mode === "listen");
}

/** The fewest ms the schedule of owed revocations' tries is looked at again after (#1116's read): never a busy loop. */
export const OWED_TIMER_FLOOR_MS = 1_000;

/**
 * The delay the schedule's timer is set with, to look again at `recheckAt` (on `owedClock`, monotonic): at least
 * OWED_TIMER_FLOOR_MS, and at most a day (OWED_LONGEST_WAIT_MS, the schedule's longest wait), well under the 2^31 − 1 ms
 * past which Node fires a timer after 1 ms. A timer that fires early only looks again.
 */
export function owedTimerDelay(recheckAt: number, now = owedClock.now()): number {
	const delay = Math.ceil(recheckAt - now) + 50;
	return Math.min(OWED_LONGEST_WAIT_MS, Math.max(OWED_TIMER_FLOOR_MS, Number.isFinite(delay) ? delay : OWED_TIMER_FLOOR_MS));
}

/** Ends pi² Remote's connection, which it exits on, and signals it five seconds later; `gone` follows. */
function stopHelper(current: Helper): void {
	if (current.stopping) return;
	current.stopping = true;
	current.wire.end();
	setTimeout(() => current.child.kill("SIGTERM"), 5_000).unref();
}

function startHelper(listens: boolean): void {
	const program = helperProgram();
	if (program === null) {
		if (!saidMissing) log("remote: this build of pi² has no pi² Remote to start");
		saidMissing = true;
		return;
	}
	// One end of a socket pair as descriptor 3, and nothing else: no arguments, no environment (5.5).
	const child = spawn(program.command, program.args, { stdio: ["ignore", "ignore", "ignore", "pipe"], env: {} });
	const wire = child.stdio[3] as Socket;
	const current: Helper = { child, wire, hello: null, stopping: false, relay: null, listens };
	helper = current;
	log("remote: started pi² Remote, process", child.pid);
	const unfinished: string[] = [];
	wire.setEncoding("utf8");
	let held = 0;
	wire.on("data", (chunk: string) => {
		let start = 0;
		for (let newline = chunk.indexOf("\n"); ; newline = chunk.indexOf("\n", start)) {
			if (newline === -1) {
				if (start < chunk.length) unfinished.push(chunk.slice(start));
				held += chunk.length - start;
				// A line longer than any a phone may send stops pi² Remote, as a crash does: it faces the network.
				if (held > MAX_HELPER_LINE && !current.stopping) {
					log(`remote: pi² Remote sent a line longer than ${MAX_HELPER_LINE} characters, and was stopped`);
					current.overCap = true;
					unfinished.length = 0;
					wire.destroy();
					current.child.kill("SIGKILL");
				}
				break;
			}
			unfinished.push(chunk.slice(start, newline));
			const line = unfinished.join("");
			unfinished.length = 0;
			held = 0;
			start = newline + 1;
			if (line.trim() !== "") heard(current, line);
		}
	});
	wire.on("error", () => {});
	child.once("error", (error) => {
		log("remote: pi² Remote could not be started:", error.message);
		gone(current);
	});
	child.once("exit", (code, signal) => {
		if (!current.stopping) log(`remote: pi² Remote stopped by itself (${signal ?? `code ${code}`})`);
		gone(current);
	});
	const state = devicesState();
	toHelper({
		kind: "start",
		relay: state.relay,
		switches: state.remote,
		pairing: state.pairing,
		devices: activeDevices().map(({ id, deviceKey, channelKey, recordKey, presenceKey }) => ({ id, deviceKey, channelKey, recordKey, presenceKey })),
		// Revoked devices the relay may still list (3.6 step 3, #1088): pi² Remote removes each there at its next `ready`.
		unremoved: owedAtRelay(),
		// With no phone paired and no pairing open, no listener at all (#1116).
		listen: listens,
		minimumBuild: MINIMUM_PHONE_BUILD,
	});
}

function gone(current: Helper): void {
	if (helper !== current) return;
	helper = null;
	current.wire.destroy();
	for (const session of [...sessions.values()]) closeSession(session.id, "pi² Remote stopped");
	helperGone();
	sessionsChanged();
	if (stopping || current.stopping) {
		reconsider();
		return;
	}
	stops.push(Date.now());
	const { wait, next } = restartWait(restartDelay, current);
	restartDelay = next;
	log(`remote: pi² Remote will be started again in ${wait / 1000} s`);
	restartTimer = setTimeout(() => {
		restartTimer = undefined;
		reconsider();
	}, wait);
	restartTimer.unref();
}

/** A run of pi² Remote that lasted: this long from its hello, and not stopped for a line over the cap. */
export const RUN_THAT_LASTED = 60_000;

/**
 * How long to wait before starting pi² Remote again after it stopped by itself (`wait`), given the wait due (`delay`),
 * and the wait due after that (`next`): twice as long after each stop, up to a minute, and back to a second only after
 * a run that lasted (#881). A stop for a line over MAX_HELPER_LINE never counts as one, whatever its length, and nor does
 * a hello: a pi² Remote that kept passing on such a line would otherwise be started again every few seconds, ending
 * every phone's session each time.
 */
export function restartWait(delay: number, run: { helloAt?: number; overCap?: boolean }, now = Date.now()): { wait: number; next: number } {
	const lasted = run.overCap !== true && run.helloAt !== undefined && now - run.helloAt >= RUN_THAT_LASTED;
	const wait = lasted ? 1_000 : delay;
	return { wait, next: Math.min(wait * 2, 60_000) };
}

/**
 * Waits for a pi² Remote that said hello, starting one: never one being stopped, such as a quiet one a pairing replaces
 * with one that listens (#1116), whose addresses the pairing's code must name.
 */
function ready(): Promise<{ addresses: string[] }> {
	reconsider();
	if (helper?.hello != null && !helper.stopping) return Promise.resolve(helper.hello);
	if (helperProgram() === null) return Promise.reject(new Error("This build of pi² has no pi² Remote."));
	return new Promise((resolve, reject) => {
		const waiter = {
			resolve: (hello: { addresses: string[] }) => {
				clearTimeout(timer);
				resolve(hello);
			},
		};
		const timer = setTimeout(() => {
			waiters.delete(waiter);
			reject(new Error("pi² Remote did not start. Try again in a moment."));
		}, 60_000);
		waiters.add(waiter);
	});
}

/** Whether `line` (without its newline) is longer than pi² Remote takes; counted in bytes only when it could be. */
const overHelperLimit = (line: string): boolean => line.length * 3 > MAX_LINE_TO_HELPER && Buffer.byteLength(line) > MAX_LINE_TO_HELPER;

/** When a line too long for pi² Remote was last said in engine.log: at most once a minute, by kind and size alone. */
let tooLongSaid = 0;
function sayTooLong(what: string, line: string): void {
	const now = Date.now();
	if (now - tooLongSaid < 60_000) return;
	tooLongSaid = now;
	log?.(`remote: ${what} of ${Buffer.byteLength(line)} bytes was not written to pi² Remote, which takes lines of at most ${MAX_LINE_TO_HELPER} (said at most once a minute)`);
}

/**
 * Every line to pi² Remote is written here: a session's (`sessionLine`, which turns an answer too long into a refusal
 * first), the `remote` event (`toHelper`) and the answers to its own requests (`helperRequest`). One longer than it
 * takes is not written, so that no line of the engine's stops it. Whether it was written is returned.
 */
function write(current: Helper | null, message: string): boolean {
	if (current === null || current.wire.destroyed) return false;
	const line = message.endsWith("\n") ? message.slice(0, -1) : message;
	if (overHelperLimit(line)) {
		sayTooLong("a line", line);
		return false;
	}
	current.wire.write(message);
	return true;
}

/**
 * A line `forDevice` made for session `id`, in the session's wrapping, as written to pi² Remote; or null for none. A line
 * longer than pi² Remote takes (MAX_LINE_TO_HELPER, the wrapping counted) is never written: an answer becomes
 * ANSWER_NOT_SENT, as one that could not be made fit for a device does, so that no request goes unanswered; an event
 * is dropped. Either is said in engine.log, by kind and size, never what it held.
 */
export function sessionLine(id: string, out: string): string | null {
	const line = `{"session":${JSON.stringify(id)},"message":${out}}`;
	if (!overHelperLimit(line)) return `${line}\n`;
	const event = /^\{"event":"([A-Za-z0-9_.]{1,64})"/.exec(out)?.[1];
	// As forDevice reads an answer's id: every answer starts with it.
	const answer = event === undefined ? /^\{"id":(-?\d{1,16}|"[A-Za-z0-9_.:-]{0,64}"|null)[,}]/.exec(out)?.[1] : undefined;
	sayTooLong(event !== undefined ? `a device's ${event} event` : answer !== undefined ? "an answer to a device" : "a device's line", line);
	return answer === undefined ? null : `{"session":${JSON.stringify(id)},"message":{"id":${answer},"error":${JSON.stringify(ANSWER_NOT_SENT)}}}\n`;
}

/** A line for session `id`, as `forDevice` made it, to pi² Remote; whether it was written as made, not refused in its place. */
function toSession(id: string, out: string): boolean {
	const line = sessionLine(id, out);
	// sessionLine refuses only a line over pi² Remote's limit, and in one far shorter than it: the line as made is longer.
	return line !== null && write(helper, line) && line.length > out.length;
}

/** A `remote` event, to pi² Remote alone. A `paired` is the one pairing that helper may take back (`remote.pairUnkept`). */
function toHelper(event: Record<string, unknown>): void {
	if (event.kind === "paired" && helper !== null) helper.paired = { device: (event.device as { id: string }).id, at: Date.now() };
	write(helper, `${JSON.stringify({ event: "remote", ...event })}\n`);
}

// ---- The control connection

function heard(current: Helper, line: string): void {
	if (helper !== current) return;
	let message: { id?: unknown; method?: unknown; params?: unknown; session?: unknown; message?: unknown };
	try {
		message = JSON.parse(line);
	} catch {
		log("remote: pi² Remote sent a line that is not JSON");
		return;
	}
	if (typeof message !== "object" || message === null || Array.isArray(message)) return;
	if (typeof message.session === "string") void deviceLine(message.session, message.message).catch(deviceLineFailed(message.session, message.message));
	else void helperRequest(current, message);
}

/**
 * What a request of pi² Remote's owes the session it named once its answer is written, by the request's own parameters:
 * a resume's `needs` and `inbox` lines (`readingsAgain`, #1408). Run right after the answer, in the same turn, so that
 * no line can come between: pi² Remote moves the session to its new channel as it reads the answer (`Remote.attached`).
 */
const afterAnswer = new WeakMap<object, () => void>();

async function helperRequest(current: Helper, request: { id?: unknown; method?: unknown; params?: unknown }): Promise<void> {
	const respond = (body: Record<string, unknown>) => write(current, `${JSON.stringify({ id: request.id ?? null, ...body })}\n`);
	const method = request.method;
	if (typeof method !== "string" || !forTheHelper(method) || !Object.hasOwn(helperRequests, method)) {
		respond({ error: "pi² Remote's own requests are remote.*; a device's go in its session." });
		return;
	}
	const params = request.params ?? {};
	if (typeof params !== "object" || params === null || Array.isArray(params)) {
		respond({ error: "Request parameters must be an object" });
		return;
	}
	try {
		// Called unbound, as takeRequest calls one (#1131): its `this` is not the table of pi² Remote's requests.
		const handler = helperRequests[method]!;
		respond({ result: await handler(current, params as Params) });
	} catch (error) {
		// Refused, or not answered as it was made: nothing is owed after it.
		afterAnswer.delete(params);
		respond(refusal(error));
		return;
	}
	const after = afterAnswer.get(params);
	afterAnswer.delete(params);
	after?.();
}

const addressList = (value: unknown): value is string[] =>
	Array.isArray(value) && value.length <= 16 && value.every((one) => typeof one === "string" && /^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-fA-F:.]{2,45}\]):\d{1,5}$/.test(one));

/** pi² Remote's requests, taken on its connection alone. */
export const helperRequests: Record<string, (current: Helper, params: Params) => Promise<unknown>> = {
	"remote.hello": async (current, params) => {
		const keys = params.macKeys as Record<string, unknown> | undefined;
		if (typeof keys !== "object" || keys === null || p256Key(keys.identity) === null || p256Key(keys.record) === null || p256Key(keys.relay) === null || fromBase64url(keys.channel, 32) === null || typeof keys.secureEnclave !== "boolean") {
			throw new Error("The Mac's keys are not ones pi² Remote makes.");
		}
		const pairing = params.pairing ?? null;
		if (pairing !== null && fromBase64url(pairing, 16) === null) throw new Error("The pairing is not a pairing's id.");
		const addresses = params.addresses ?? [];
		if (!addressList(addresses)) throw new Error("The addresses are not the Mac's addresses.");
		const macKeys = { identity: keys.identity as string, channel: keys.channel as string, record: keys.record as string, relay: keys.relay as string, secureEnclave: keys.secureEnclave };
		await helperReported({ macKeys, pairing: pairing as string | null });
		current.hello = { addresses };
		// Not the restart's wait: that goes back to a second only after a run that lasted (`restartWait`).
		current.helloAt ??= Date.now();
		// One being stopped answers no waiter: the one started after it does (`ready`).
		if (!current.stopping) for (const waiter of [...waiters]) {
			waiters.delete(waiter);
			waiter.resolve(current.hello);
		}
		sessionsChanged();
		return {};
	},
	"remote.state": async (current, params) => {
		if (current.hello === null) throw new Error("pi² Remote has not said hello.");
		if (params.pairing !== undefined) {
			if (fromBase64url(params.pairing, 16) === null) throw new Error("The pairing is not a pairing's id.");
			await helperReported({ pairing: params.pairing as string });
		}
		if (params.relay !== undefined) {
			const relay = relayState(params.relay);
			if (relay === null) throw new Error("The relay's state is not one pi² Remote reports.");
			current.relay = relay;
			lastWord = { relay, pairing: devicesState().pairing };
			// The relay's word that it does not know this pairing (#1199): kept, and a window open for it closed.
			relayHeard(relay);
			sessionsChanged();
			// A word that this pairing is at another relay or at none ends what is owed to the relay (`owedAtRelay`, #1088).
			reconsider();
		}
		if (params.addresses !== undefined) {
			if (!addressList(params.addresses)) throw new Error("The addresses are not the Mac's addresses.");
			current.hello = { addresses: params.addresses };
			for (const session of sessions.values()) {
				const device = pairedDevice(session.device);
				if (device !== undefined) send(session.client, deviceEvent(device));
			}
		}
		return {};
	},
	"remote.pairClaim": async (_current, params) => pairClaim(params),
	"remote.pairWrong": async () => {
		pairWrong();
		return {};
	},
	"remote.pairRefused": async (_current, params) => {
		pairRefusedByHelper(params.why);
		return {};
	},
	// Only the device of the last `paired` this very helper was sent, within a minute, once (#887); devices.ts checks
	// the record again (`pairUnkept`).
	"remote.pairUnkept": async (current, params) => {
		const paired = current.paired;
		if (Object.keys(params).some((key) => key !== "device") || typeof params.device !== "string" || paired === undefined || paired.device !== params.device || Date.now() - paired.at >= UNKEPT_WITHIN) {
			throw new Error("pi² Remote may take back only the device it was last sent paired for, within a minute.");
		}
		current.paired = undefined;
		await pairUnkept(params.device);
		return {};
	},
	"remote.attachBegin": async (_current, params) => {
		if (Object.keys(params).some((key) => key !== "session")) throw new Error("remote.attachBegin takes a session to resume, or nothing.");
		return attachChallenge();
	},
	"remote.attach": async (current, params) => {
		const attached = await checkAttach(params);
		// Again, with nothing awaited before the session opens: a key accepted, or a revocation, while the attach was saved (#786).
		attachHolds(attached);
		const resuming = attached.session === null ? undefined : sessions.get(attached.session);
		const resumed = resuming !== undefined && resuming.device === attached.device.id;
		let session: Session;
		if (resumed) {
			session = resuming;
			session.path = attached.path;
			bound(session);
			const still = teamsAgain(session, current);
			afterAnswer.set(params, () => readingsAgain(session, still));
		} else {
			session = openSession(attached.device, attached.path);
			// The greeting goes once pi² Remote has the session's id, which this answer gives it: after the answer.
			setImmediate(() => {
				if (helper !== current || session.closed) return;
				greet(session.client);
				send(session.client, deviceEvent(attached.device));
			});
		}
		void attachTaken(attached.device.id, attached.path, resumed).catch((error) => log("devices: the log could not be written:", error));
		sessionsChanged();
		return { session: session.id, resume: resumed };
	},
	"remote.sessionEnd": async (_current, params) => {
		if (typeof params.session !== "string") throw new Error("session must be a session's id");
		closeSession(params.session, "The session ended on the phone.");
		return {};
	},
	"remote.presenceKey": async (_current, params) => offerPresenceKey(params),
	"remote.mailboxIn": async (current, params) => mailboxIn(current, params),
	/** `{ id, why }`: the relay refused the push `id` (docs/iphone.md 7); pushes.ts holds back what the refusal says. */
	"remote.pushRefused": async (_current, params) => {
		if (typeof params.id !== "string" || typeof params.why !== "string" || Object.keys(params).length !== 2) throw new Error("remote.pushRefused takes a push's id and why");
		if (pushes?.refused(params.id, params.why) !== true) log("remote: pi² Remote answered for a push the engine does not know, or no longer remembers");
		return {};
	},
	/**
	 * `{ device, at, notice }`: a phone's leave the relay passed on, which pi² Remote verified (3.6, #929). devices.ts
	 * checks the notice again against the device key in its own record: what pi² Remote says alone revokes nothing.
	 */
	"remote.left": async (_current, params) => deviceLeft(params),
	/**
	 * `{ device }`: the relay answered pi² Remote's `removeDevice` for a revoked device (3.6 step 3, #1088), so the
	 * revocation is no longer owed to it (`owedAtRelay`), and pi² Remote is not kept running for it.
	 */
	"remote.relayRemoved": async (_current, params) => relayRemoved(params),
};

/** What pi² Remote may say of the relay path (6.5): none wanted, why it cannot run, or how it runs. */
const RELAY_STATES = ["off", "unavailable", "connecting", "ready", "down", "stopped"];
/**
 * Why it cannot run, as a fixed word beside the sentence (#917), which the Devices page acts on and the sentence never:
 * the relay's address, its key, no pairing yet, a pairing registered at no relay or at another, its client, registering.
 */
const RELAY_REASONS = ["address", "key", "no-pairing", "unregistered", "another-relay", "client", "register-failed"];

/** `remote.state`'s `relay` as the Devices page is told it, or null for one pi² Remote does not send. */
function relayState(value: unknown): Record<string, unknown> | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const given = value as Record<string, unknown>;
	if (Object.keys(given).some((key) => !["available", "state", "why", "reason", "refused", "retryAt", "anotherMacAt", "registered", "address"].includes(key))) return null;
	if (given.registered !== undefined && !["here", "another-relay", "none"].includes(given.registered as string)) return null;
	if (given.address !== undefined && (typeof given.address !== "string" || given.address.length > 2048)) return null;
	if (typeof given.available !== "boolean") return null;
	if (given.state !== undefined && !RELAY_STATES.includes(given.state as string)) return null;
	if (given.reason !== undefined && (given.state !== "unavailable" || !RELAY_REASONS.includes(given.reason as string))) return null;
	// The relay's own word it stopped on, as RemoteKit reads one (`RelayWhy`), beside the words (#1199).
	if (given.refused !== undefined && (given.state !== "stopped" || typeof given.refused !== "string" || !/^[a-z][a-z-]{0,31}$/.test(given.refused))) return null;
	if (given.why !== undefined && typeof given.why !== "string") return null;
	for (const time of [given.retryAt, given.anotherMacAt]) if (time !== undefined && !Number.isSafeInteger(time)) return null;
	return {
		available: given.available,
		state: given.state ?? (given.available ? "ready" : "unavailable"),
		...(given.why === undefined ? {} : { why: maskKeys((given.why as string).slice(0, 500)) }),
		...(given.reason === undefined ? {} : { reason: given.reason }),
		...(given.refused === undefined ? {} : { refused: given.refused }),
		...(given.retryAt === undefined ? {} : { retryAt: given.retryAt }),
		...(given.anotherMacAt === undefined ? {} : { anotherMacAt: given.anotherMacAt }),
		...(given.registered === undefined ? {} : { registered: given.registered }),
		...(given.address === undefined ? {} : { address: given.address }),
	};
}

/**
 * pi² Remote's last word of the relay path, with the pairing the engine had when it came (#917, #1013): kept when pi²
 * Remote stops, as it does with no device paired, so that the Devices page goes on offering to start again. It holds
 * only while the address and the pairing are those now set: `registered` changes only with the pairing (register,
 * forgetPairing) or the address, and both pass through the engine.
 */
let lastWord: { relay: Record<string, unknown>; pairing: string | null } | null = null;

/**
 * What pi² Remote last said of the relay path, once it is about the relay's address now set (`address`, #1013), from a
 * pi² Remote that said hello; null if none says it within `within` ms. It says it after every hello, and again whenever
 * the address or where the pairing is registered changes, so a word about another address is one still on its way.
 * `settled` (#1199): a word other than `connecting`, the relay's answer to this Mac, or the last word about this address
 * once `within` ms have passed.
 */
function relayWord(within: number, settled = false): Promise<Record<string, unknown> | null> {
	const deadline = Date.now() + within;
	return new Promise((resolve) => {
		let latest: Record<string, unknown> | null = null;
		const look = () => {
			// Never the word of one being stopped, such as a quiet one a pairing replaces (#1116).
			const relay = helper?.hello != null && !helper.stopping ? helper.relay : null;
			if (relay !== null && relay.address === devicesState().relay) {
				if (!settled || relay.state !== "connecting") return resolve(relay);
				latest = relay;
			}
			if (Date.now() >= deadline) return resolve(latest);
			setTimeout(look, 50).unref();
		};
		look();
	});
}

// ---- The mailbox (5.3, 4.3; #678, #806)

/**
 * A request a phone left in the relay's mailbox, which pi² Remote took, opened and verified with the device's keys on
 * its own list: checked again here (`checkRequestItem`: the device key's signature first, then the presence key's, the
 * pairing, its row's mailbox column, its age and its nonce, stored once) and handled as from the device, on the path
 * `mailbox`, in a connection of its own that lasts the one request, by `deviceRequest`, as a live session's request is
 * (logged, on disk first and the person notified when it widens). Answered `{ taken: true }` once it was handled or
 * refused for good, and only then does pi² Remote tell the relay `took` (#806); an error is what could pass later
 * (remote access off, the device suspended, the nonce not stored), and the relay hands the item over again until it
 * expires. The phone is left a receipt either way (5.3), including for a verified repeat.
 */
async function mailboxIn(current: Helper, params: Params): Promise<{ taken: true; outcome: "done" | "failed" | "refused" }> {
	if (current.hello === null) throw new Error("pi² Remote has not said hello.");
	if (Object.keys(params).some((key) => !["device", "id", "item"].includes(key)) || typeof params.device !== "string" || fromBase64url(params.id, 16) === null) {
		throw new Error("remote.mailboxIn takes a device, an item's id and the item.");
	}
	const device = params.device;
	const id = params.id as string;
	if (!remoteOn()) throw new Error("Reach from an iPhone is off on this Mac.");
	const record = pairedDevice(device);
	if (record !== undefined && record.suspendedAt !== null) throw new Error("This device is suspended. Resume it on the Mac's Devices page.");
	// Past its minute's share of logged requests, the item is left for a later take, before its nonce is stored: an Outbox
	// that empties at once loses nothing (#1088).
	if (record !== undefined && !loggedRoom(device)) throw new Error(TOO_MANY_LOGGED);
	const item = params.item as { request?: { method?: unknown } } | undefined;
	const named = typeof item?.request?.method === "string" ? item.request.method.slice(0, 128) : null;
	let checked: Awaited<ReturnType<typeof checkRequestItem>>;
	try {
		checked = await checkRequestItem(device, params.item, { approvalSwitch, approvalHidden }, undefined, id);
	} catch (error) {
		if (error instanceof ItemNotYet) throw error;
		if (error instanceof ItemTakenBefore) {
			if (deviceHolds(device) === null) receipt(device, id, null, "alreadyTaken");
		} else if (record !== undefined) {
			receipt(device, id, named, "refused", error instanceof Error ? error.message : String(error));
		}
		return { taken: true, outcome: "refused" };
	}
	const { method, params: given } = checked;
	const client: Client = { socket: { destroyed: false, write: () => true, destroy: () => {} }, subscriptions: new Map(), shown: new Set(), device: { id: device, session: "mailbox" } };
	let outcome: "done" | "failed" | "refused";
	let why: string | undefined;
	mailboxClients.set(client, current);
	try {
		// Both paths check the device again after any wait in admission, including the intent commit (4.4, #1088).
		outcome = await deviceRequest(device, "mailbox", client, method, given, (body) => {
			why = typeof body.error === "string" ? body.error : undefined;
		}, current);
	} catch (error) {
		// A fault of the engine's, as a live session's line has it (deviceLineFailed): said in engine.log throttled, kept in the
		// devices' log as a failed request in fixed words, and the item refused in fixed words. Its nonce is stored, so it is
		// taken: handed over again it would only be refused as taken before.
		const said = sayFault(device, "mailbox", method, false, error);
		if (said !== null) log(said.text, said.detail);
		requestFaulted(device, "mailbox", method, given);
		outcome = "failed";
		why = DEVICE_LINE_FAILED;
	} finally {
		mailboxClients.delete(client);
		drop(client);
	}
	// A device revoked meanwhile is on pi² Remote's list no longer: nothing is left for it.
	if (pairedDevice(device) !== undefined) receipt(device, id, method, outcome, why);
	return { taken: true, outcome };
}

/** A receipt for the phone (5.3): what became of the item it left, which pi² Remote seals for it and puts in its mailbox. */
function receipt(device: string, nonce: string, method: string | null, outcome: "done" | "failed" | "refused" | "alreadyTaken", why?: string): void {
	const body = { nonce, method, outcome, ...(why === undefined ? {} : { why: maskKeys(why.slice(0, 500)) }) };
	toHelper({ kind: "mailboxOut", device, item: { kind: "receipt", body } });
}

// ---- Device sessions (4.1)

function openSession(device: Device, path: Session["path"]): Session {
	const id = `s_${randomBytes(18).toString("base64url")}`;
	const session = { id, device: device.id, path, since: Date.now(), closed: false } as Session;
	session.client = { socket: deviceWire(session), subscriptions: new Map(), shown: new Set(), device: { id: device.id, session: id } };
	sessions.set(id, session);
	clients.add(session.client);
	bound(session);
	return session;
}

/**
 * A resumed session's `teams` line, sent again once pi² Remote has the attach's answer (#1730). A resume has no greeting,
 * and the phone's client takes teams only from a line of the connection it is on (iphone-app.md 35.1): without this, a
 * session that came back after the phone showed its kept copy heard nothing of teams until they changed, since a session
 * is not sent a line equal to the last one it was sent. Nothing kept is sent again: the record of that last line goes,
 * and the line is made now, through `forDevice` as every teams line, with today's masks and the device's views, from
 * the device views published (`wakeView`), as each change sends them, or else from `teams.list`'s read for this session.
 * Sent only while the session is still this resume's: not ended or resumed again, its device still paired, not suspended
 * and remote access on, on the same pi² Remote; and after a read, only if no teams line reached it meanwhile, which
 * would be newer than the read. With the device views published, the session is sent their `wakes` event too, as
 * `wakesForDevice` makes it of them: the phone forgets its lead wake counts at every connection as it forgets teams
 * (`EngineSession.connect`), and a `wakes` line is sent only when it changes. Without the views a device has no lead
 * wake counts to be sent (`wakesForDevice`), so nothing of wakes is owed. Answers that check, whether the session is
 * still this resume's, for what the resume owes it after the answer (`readingsAgain`).
 */
function teamsAgain(session: Session, current: Helper): () => boolean {
	const resume = session.resumes = (session.resumes ?? 0) + 1;
	const still = () => !session.closed && sessions.get(session.id) === session && session.resumes === resume &&
		!stopping && helper === current && !current.stopping && deviceHolds(session.device) === null;
	// After the answer, as a new session's greeting: the answer is written once the handler's promise settles.
	setImmediate(() => {
		if (!still()) return;
		session.teamsLine = undefined;
		if (wakeView !== undefined) {
			send(session.client, wakeView.socket);
			send(session.client, wakeView.wakes);
			return;
		}
		const read = handlers["teams.list"];
		if (read === undefined) return;
		read({}, session.client).then((content) => {
			const fields = recordOf(content);
			if (fields !== undefined && still() && session.teamsLine === undefined) send(session.client, { ...fields, event: "teams" });
		}, (error: unknown) => log("remote: a resumed session's teams could not be read:", error instanceof Error ? error.message : error));
	});
	return still;
}

/**
 * A resumed session's `needs` and `inbox` lines (#1408), as the next lines after the attach's answer: the engine's half
 * of #1408. Its client half, made and merged apart from this, is to take the cards under Needs you and the Inbox's items
 * as this connection's only from a line of the connection it is on (`EngineSession.needsThisConnection`,
 * `inboxThisConnection`; iphone-app.md 38.1), and a resume has no greeting: without these, a session resumed after its
 * phone acknowledged the last of them would have no needs line on its new channel until the cards changed, and an Inbox
 * line only when one went to every session, as it does again unchanged whenever the Library or the agents change
 * (`announceInbox`, main.ts), if at all. Fresh, as #1408 intends:
 * each is made now, as a new session's greeting makes it (`needItems`, `inboxEvent`), and passes the session's own wire
 * as every line for a device does (`forDevice`: a card on a list the device may no longer see left out, today's masks):
 * never a copy of a line sent before. Written to this session alone (`send`, not `broadcast`), so nothing that watches what every app is
 * sent, pushes among them, hears of it. Only while the session is still this resume's, as `teamsAgain` checks it; after
 * the answer and in its turn, so no line of either can come between the answer and these, and any later one is newer.
 */
function readingsAgain(session: Session, still: () => boolean): void {
	if (!still()) return;
	try {
		send(session.client, { event: "needs", items: needItems() });
		send(session.client, inboxEvent());
	} catch (error) {
		log("remote: a resumed session's needs and Inbox could not be sent:", error instanceof Error ? error.message : error);
	}
}

/** Ends a session at once: its connection goes as an app's does when it quits, and pi² Remote is told. */
function closeSession(id: string, why: string): void {
	const session = sessions.get(id);
	if (session === undefined) return;
	sessions.delete(id);
	session.closed = true;
	clearTimeout(session.limit);
	drop(session.client);
	toHelper({ kind: "sessionClosed", session: id, why });
	sessionsChanged();
}

/** Closes every session of `device`; a revoked one is told first, with `revoked: true` (5.6). */
function closeSessions(device: string, why: string): void {
	const record = devicesState().devices.find((one) => one.id === device);
	for (const session of [...sessions.values()]) {
		if (session.device !== device) continue;
		if (record !== undefined && record.revokedAt !== null) send(session.client, deviceEvent(record));
		closeSession(session.id, why);
	}
}

/** The `device` event: what a session is sent of its own record, after the greeting and whenever it changes (5.6). */
function deviceEvent(device: Device) {
	const state = devicesState();
	return {
		event: "device",
		id: device.id,
		// Stored shown already (devices.ts); stripped again, so a record from before reads back as a phone shows it.
		name: shownName(device.name, "iPhone"),
		pairing: state.pairing,
		mac: { name: macNameNow() },
		addresses: helper?.hello?.addresses ?? [],
		relay: state.remote.relay,
		revoked: device.revokedAt !== null,
	};
}

/**
 * A session's connection: each line the engine writes goes to pi² Remote, tagged with the session, as `forDevice` lets it.
 * `write` says whether every line went to pi² Remote as made, in this session still open (`deviceLine`'s answer).
 */
function deviceWire(session: Session): Wire {
	return {
		get destroyed() {
			return session.closed || helper === null || helper.wire.destroyed;
		},
		write(text: string): boolean {
			if (session.closed) return false;
			let handedOff = true;
			for (const line of text.split("\n")) {
				if (line === "") continue;
				const made = { fit: true };
				const out = forDevice(line, wakeView, made);
				if (out === null) {
					handedOff = false;
					continue;
				}
				if (out.startsWith('{"event":"teams",')) {
					if (session.teamsLine === out) continue;
					const line = sessionLine(session.id, out);
					const current = helper;
					if (line === null || current === null || current.wire.destroyed) {
						handedOff = false;
						continue;
					}
					current.wire.write(line); // A false return is backpressure, not a refusal.
					session.teamsLine = out;
				} else handedOff = toSession(session.id, out) && made.fit && handedOff;
			}
			return handedOff;
		},
		destroy() {
			closeSession(session.id, "closed");
		},
	};
}

/**
 * The events a device is sent (5.7), by name: an allow-list, so that an event added later reaches no phone until it is
 * named here. Never `computer`, `browser`, `auth`, `local`, `local.progress`, `local.running`, `mcp`, `devices` or
 * `remote` (the app's host roles, sign-ins, the Mac's upkeep, pairing and keys), nor `pictures`, `look` and
 * `priority`, settings a phone cannot change.
 */
export const TO_A_DEVICE: ReadonlySet<string> = new Set([
	"library",
	"agents",
	"inbox",
	"activity",
	"projects",
	"needs",
	"reports",
	"background",
	"schedules",
	"recovery",
	"usage",
	"providers",
	"conversation",
	"conversation.older",
	// A presentation's record changed (#1213): to a session that has the conversation open, masked as every event.
	"conversation.presented",
	"chat",
	"compactionSettings",
	"agentDefault",
	"work",
	"wakes",
	"limits",
	"projectRules",
	"memory",
	"github",
	"coauthor",
	"branches",
	"awake",
	"device",
	// Teams (projects.md 15.4, 15.13; #1462): only through `teamsForDevice` (teams.ts), below, never as the Mac's app is
	// sent it. One entry for every part later pieces add (T9): a part reaches a device only through its own projection.
	"teams",
]);

// ---- What teams add to a transcript's entries (projects.md 15.14, iphone.md 4.6, "Transcript entries"; #1485)

/**
 * The four slots of a transcript entry that teams reserve, each its piece's, where each sits on an item of the
 * `conversation` and `conversation.older` events (transcript.ts's `Item`): `details` on the result of the tool `team` (9),
 * `outsideText` (11), `team` on each of `data.items` (12, a wake's) and `data.loop` (22, a wake note's). They are the
 * person's apps' alone: the Mac's app has them as they are; a local connection the engine does not take for the app's
 * never has them (`withoutEntryParts`, the client-only envelope conversationevents.ts puts on its feed); and a paired
 * device has each only through its owner's projection in the list below, applied by `forDevice` before the masks, and
 * nothing of a slot no piece has registered.
 */
export const ENTRY_SLOTS = ["details", "outsideText", "data.items[].team", "data.loop"] as const;
export type EntrySlot = (typeof ENTRY_SLOTS)[number];
/**
 * What a device is sent of one slot's value: built from it field by field, never a spread of it, with every reference it
 * carries looked up through `sees` (teams.ts's `deviceSees`, projects.md 15.13); undefined leaves the slot out. It is
 * given its own slot's value alone.
 */
export type EntryPartForDevice = (value: unknown, sees: (target: DeviceTarget) => boolean, wake?: TeamSlotContext) => unknown;
export type EntryPart = { slot: EntrySlot; forDevice: EntryPartForDevice };

/**
 * What the engine proved of the wake an already paged entry is (#1382), for a device's feed alone: made in
 * conversationevents.ts's page path once the page's boundaries are fixed (transcript.ts's `teamWakeContext`), from the
 * committed entry and the conversation actually shown, never from what a client sent or the feed's id. `conversation` is
 * the conversation the wake was committed in, which is the one shown (a parent's entry shown under a fork, or a chat's
 * earlier version, has none); `messages`, the team items the committed wake holds whose `team.message` is their `ref`;
 * `items`, the team items of those that wake gave as the page path read them from the committed entry (transcript.ts's
 * `teamWakeItems`), each its `ref` and `team` alone: the only candidates of `data.items[].team` on a device's page (#1382
 * P7c2), carried here rather than on the entry, so that nothing of them reaches a device but through the projection.
 */
export type EntryWakeContext = { conversation: number; messages: readonly string[]; items?: readonly EntryWakeItem[] };
export type EntryWakeItem = { readonly ref: string; readonly team: unknown };
/**
 * What the projection of `data.items[].team` is given beside its value, and only where its element of `data.items` is a
 * `team` item whose `ref` is the value's `message` and is among the proven wake's: the conversation that wake was
 * committed in, and that message. Absent, the projection cannot tell the wake is genuine, and leaves the slot out.
 */
export type TeamSlotContext = { readonly conversation: number; readonly message: string };

// The context rides on the item from the page path to `forDevice` under this key, and is taken off by
// `entryPartsForDevice` before anything else reads the line: never sent, never on the Mac's or a local feed. Only a value
// holding this engine's own token, which never leaves it, counts, so nothing an entry holds can stand in for one.
const ENTRY_CONTEXT = "pi2.entryContext";
const CONTEXT_TOKEN = randomBytes(16).toString("hex");
const MESSAGE_ID = /^m[1-9][0-9]{0,15}$/u;

/** Item `item` carrying `context` for a device's page: a copy, so that what another connection is sent never changes. */
export function withEntryContext<T extends object>(item: T, context: EntryWakeContext | undefined): T {
	if (context === undefined) return item;
	// Each candidate's ref and team alone: its label and ending are the Mac's, never a device's.
	const items = (context.items ?? []).map(({ ref, team }) => ({ ref, team }));
	return { ...item, [ENTRY_CONTEXT]: { token: CONTEXT_TOKEN, conversation: context.conversation, messages: [...context.messages], items } };
}

/** Takes the context off `item`, whatever it holds, and gives it back only where this engine made it. */
function takeEntryContext(item: Record<string, unknown>): EntryWakeContext | undefined {
	if (!Object.hasOwn(item, ENTRY_CONTEXT)) return undefined;
	const held = recordOf(item[ENTRY_CONTEXT]);
	delete item[ENTRY_CONTEXT];
	const { token, conversation, messages, items } = held ?? {};
	if (token !== CONTEXT_TOKEN || typeof conversation !== "number" || !Number.isSafeInteger(conversation) || conversation <= 0 ||
		!Array.isArray(messages) || !messages.every((one) => typeof one === "string" && MESSAGE_ID.test(one))) return undefined;
	const proven = messages as string[];
	if (!Array.isArray(items) || !items.every((one) => typeof recordOf(one)?.ref === "string" && proven.includes(recordOf(one)!.ref as string))) return undefined;
	return { conversation, messages: proven, items: items.map((one) => ({ ref: one.ref as string, team: one.team })) };
}

/** The context of one element `on` of `data.items` whose `team` is `value`, or undefined where it is not proven. */
function teamSlotContext(context: EntryWakeContext | undefined, on: Record<string, unknown>, value: unknown): TeamSlotContext | undefined {
	const ref = on.ref;
	if (context === undefined || on.kind !== "team" || typeof ref !== "string" || !context.messages.includes(ref)) return undefined;
	const message = recordOf(value)?.message;
	return message === ref ? Object.freeze({ conversation: context.conversation, message: ref }) : undefined;
}

/** One registration of the list below: slot `slot`, as `forDevice` projects it for a device. */
export function wireEntryPart(slot: EntrySlot, forDevice: EntryPartForDevice): EntryPart {
	return { slot, forDevice };
}

/**
 * The registrations of `list`, checked: each of a reserved slot, and none twice, since one piece owns each. Anything else
 * throws, so that the engine stops at its start, as this file loads, rather than one projection silently replacing another.
 */
export function checkEntryParts(list: readonly EntryPart[]): ReadonlyMap<EntrySlot, EntryPartForDevice> {
	const parts = new Map<EntrySlot, EntryPartForDevice>();
	for (const { slot, forDevice } of list) {
		if (!(ENTRY_SLOTS as readonly string[]).includes(slot)) throw new Error(`A transcript entry has no slot ${String(slot)} for teams to fill.`);
		if (parts.has(slot)) throw new Error(`The transcript's slot ${slot} is registered already: one piece owns it.`);
		if (typeof forDevice !== "function") throw new Error(`The transcript's slot ${slot} is registered with no projection.`);
		parts.set(slot, forDevice);
	}
	return parts;
}

/**
 * A wake's team item as a device is sent it (#1382 P7c2, projects.md 15.8, "What the apps read"): the committed part
 * against the hand-offs memory has adopted (teamtool.ts's `publishedHandoffs`), only for the wake the page path proved
 * (`wake`), and only between teams the device sees; else nothing.
 */
const teamWakePartForDevice: EntryPartForDevice = (value, sees, wake) => projectPagedTeamWakePart(value, publishedHandoffs(), sees, wake);

/**
 * The protected registration list (projects.md 15.14): one line for each slot, added by the piece that owns it, with its
 * case in engine/test/devices.ts and a second agent's read. A slot not registered here is sent to no device.
 */
const ENTRY_PARTS = checkEntryParts([
	wireEntryPart("details", teamResultDetailsForDevice), // Piece 9 (#1379).
	wireEntryPart("outsideText", outsideTextForDevice), // Piece 11 (#1381).
	wireEntryPart("data.items[].team", teamWakePartForDevice), // Piece 12 (#1382).
	// Piece 22 (#1392): wireEntryPart("data.loop", …).
]);

/**
 * Visit each reserved slot item `item` holds, in place: `visit` gives the slot's new value, or undefined to leave it out.
 * A `team` result left without its `details` has them as null, as a result with none has (transcript.ts). With `write`
 * false, nothing is changed.
 */
function eachEntrySlot(item: Record<string, unknown>, visit: (slot: EntrySlot, value: unknown, on: Record<string, unknown>) => unknown, write = true): void {
	const put = (on: Record<string, unknown>, key: string, slot: EntrySlot, empty?: null) => {
		if (!Object.hasOwn(on, key)) return;
		const value = visit(slot, on[key], on);
		if (!write) return;
		if (value !== undefined) on[key] = value;
		else if (empty === null) on[key] = null;
		else delete on[key];
	};
	if (item.kind === "tool" && item.name === "team") put(item, "details", "details", null);
	put(item, "outsideText", "outsideText");
	const data = recordOf(item.data);
	if (data === undefined) return;
	if (Array.isArray(data.items)) {
		for (const one of data.items) {
			const element = recordOf(one);
			if (element !== undefined) put(element, "team", "data.items[].team");
		}
	}
	put(data, "loop", "data.loop");
}

/** Whether `item` holds any reserved slot. */
function holdsEntrySlot(item: Record<string, unknown>): boolean {
	let holds = false;
	eachEntrySlot(
		item,
		// A `team` result whose details are null already holds nothing to leave out (#1485).
		(slot, value) => {
			if (!(slot === "details" && value === null)) holds = true;
			return undefined;
		},
		false,
	);
	return holds;
}

/**
 * The items of a `conversation` or `conversation.older` event as a device is sent them, in place on a copy of the line,
 * before the masks: each slot of each entry already there through its registration in `parts`, with `deviceSees`, and left
 * out where none is registered, its projection says nothing, or it throws. `data.items[].team` is never projected from
 * what an entry holds, which is left out: a device's wake has it only from the candidates the page path proved and
 * carried in its context (`EntryWakeContext`), each given with its `TeamSlotContext`, and `data.items` is made of those
 * its projection gives, in the wake's order, as `{ kind: "team", ref, team }`; with none, the entry has no `data`. The
 * context is taken off every entry here, made by this engine or not. Nothing else of an entry changes.
 */
export function entryPartsForDevice(fields: Record<string, unknown>, parts: ReadonlyMap<EntrySlot, EntryPartForDevice> = ENTRY_PARTS, sees: (target: DeviceTarget) => boolean = deviceSees): void {
	if (!Array.isArray(fields.items)) return;
	for (const one of fields.items) {
		const item = recordOf(one);
		if (item === undefined) continue;
		const context = takeEntryContext(item);
		eachEntrySlot(item, (slot, value) => {
			const forDevice = parts.get(slot);
			if (forDevice === undefined || slot === "data.items[].team") return undefined;
			try {
				return forDevice(value, sees);
			} catch {
				// Unresolved is unseen: the slot is left out.
				return undefined;
			}
		});
		const teamItems = provenTeamItems(context, parts.get("data.items[].team"), sees);
		// A device's page never holds `data` of its own on a wake; were one there, it is left as it is, its slots out.
		if (teamItems !== undefined && !Object.hasOwn(item, "data")) item.data = { items: teamItems };
	}
}

/**
 * The team items a device is sent of a wake whose page path proved `context`: each candidate with its `TeamSlotContext`,
 * through `forDevice`, the registered projection of `data.items[].team`; one it leaves out, or that throws, is not sent,
 * and with none, undefined, so that nothing tells how many there were.
 */
function provenTeamItems(context: EntryWakeContext | undefined, forDevice: EntryPartForDevice | undefined,
	sees: (target: DeviceTarget) => boolean): { kind: "team"; ref: string; team: unknown }[] | undefined {
	if (context?.items === undefined || forDevice === undefined) return undefined;
	const found: { kind: "team"; ref: string; team: unknown }[] = [];
	for (const { ref, team } of context.items) {
		const wake = teamSlotContext(context, { kind: "team", ref }, team);
		if (wake === undefined) continue;
		let part: unknown;
		try {
			part = forDevice(team, sees, wake);
		} catch {
			continue;
		}
		if (part !== undefined) found.push({ kind: "team", ref, team: part });
	}
	return found.length === 0 ? undefined : found;
}

/**
 * Item `item` as a local connection the engine does not take for the app's is sent it (the client-only envelope,
 * projects.md 15.14): without any reserved slot. The item itself where it holds none; else a copy of the item and of
 * each object on the way to a slot, the rest shared, so that what another connection is sent never changes and a long
 * entry is not copied whole for each connection.
 */
export function withoutEntryParts<T extends object>(item: T): T {
	const fields = recordOf(item);
	if (fields === undefined || !holdsEntrySlot(fields)) return item;
	const copy: Record<string, unknown> = { ...fields };
	const data = recordOf(fields.data);
	if (data !== undefined) {
		const items = Array.isArray(data.items) ? data.items.map((one: unknown) => (recordOf(one) !== undefined && Object.hasOwn(recordOf(one)!, "team") ? { ...recordOf(one)! } : one)) : data.items;
		copy.data = { ...data, ...(Array.isArray(data.items) ? { items } : {}) };
	}
	eachEntrySlot(copy, () => undefined);
	return copy as T;
}

/**
 * The answers a device is sent through a projection of their own, by the request that makes them, before the masks:
 * `teams.list`'s through the `teams` event's (projects.md 15.13), and `needs.list`'s items' teams field as the `needs`
 * event's (`teamsFieldsForDevice`).
 */
const ANSWERS_FOR_A_DEVICE: Readonly<Record<string, (result: unknown) => unknown>> = {
	// Nothing is awaited from this projection to the answer's write: a reading, neither logged nor widening, so the
	// freshness of its answered history (`storedTeamsForDevice`) is decided in the step that writes it.
	"teams.list": (result) => storedTeamsForDevice(result, true),
	"needs.list": (result) => {
		// A copy: what the handler answered may be the engine's own records, which the Mac's app is sent whole.
		const copy = plainCopy(result);
		const fields = recordOf(copy);
		if (fields !== undefined) teamsFieldsForDevice(fields);
		return copy;
	},
};

/** `value` as plain data of its own, so that a projection never changes what the engine keeps. */
const plainCopy = (value: unknown): unknown => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/**
 * A device's teams read as it is sent: `teamsForDevice`, then the stored parts read for the device. Wake-ups, as ever;
 * with `answeredToo` (the `teams` event and `teams.list`'s answer), what leads answered for the person too, each part
 * by itself, a project with no wake-ups included.
 */
function storedTeamsForDevice(given: unknown, answeredToo = false) {
	const shown = teamsForDevice(given);
	const source = recordOf(recordOf(given)?.projects);
	// Answered history only from that very `projects` object of a fresh device read (wakeups.ts): never a copy, a
	// wrapper, the Mac's or a script's read, a shared event's content, or a read made stale by a commit or mask change.
	// Check before copying or serializing the rows, with nothing awaited through the line's write. The transport's
	// generic mask cannot repair a cut made under older rules.
	const fresh = answeredToo && freshDeviceTeams(source);
	const now = Date.now();
	for (const [projectId, row] of Object.entries(shown.projects)) {
		const projected = row as TeamsEvent["projects"][string];
		const from = source !== undefined && Object.hasOwn(source, projectId) ? recordOf(source[projectId]) : undefined;
		const wakeups = from?.wakeups;
		if (Array.isArray(wakeups)) {
			const visible = wakeups.filter((wake) => isDeviceWakeRow(wake, (list) => deviceSees({ list })) && wake.projectId === projectId &&
				projected.teams.some(({ id, conversation }) => id === wake.team && !hideSideChatId(conversation)) && deviceSees({ wakeup: wake.id }));
			if (visible.length) projected.wakeups = visible;
		}
		if (!fresh) continue;
		const answered = answeredForDevice(projectId, projected, from?.answered, now);
		if (answered.length) projected.answered = answered;
	}
	return shown;
}

/** What a device is sent of answered history (projects.md 15.4, 15.10): a week back, the newest 100 at most. */
const ANSWERED_WEEK_MS = 7 * 86_400_000, ANSWERED_MOST = 100;
const NEED_ID = /^n[1-9][0-9]{0,14}$/;
const boundedText = (value: unknown, most: number): value is string =>
	typeof value === "string" && value.length <= most && (value as string & { isWellFormed(): boolean }).isWellFormed();
/**
 * An opaque id taken whole: nonempty, well-formed text, never cut. A lead is an agent's id, and a project agent's is its
 * name's slug and a UUID (agentrequests.ts), which can pass 200 characters (#1383 P5f3d7).
 */
const wholeId = (value: unknown): value is string => value !== "" && boundedText(value, Number.MAX_SAFE_INTEGER);

/**
 * The rows of a fresh device read's `answered` for project `projectId`, made again field by field from the fields
 * `AnsweredRow` names alone, each checked again: a need's id, its kind, the bounded words the device's read made, a lead's id,
 * a time in the last 7 days and not ahead of now, and the answering team: none for the top team (its project the
 * device sees), or a team of this very projected row that the device sees now, in this project. A row that fails a check
 * or would be changed by the transport's mask is left out, never cut or mended; only intact rows count.
 */
function answeredForDevice(projectId: string, projected: TeamsEvent["projects"][string], given: unknown, now: number): AnsweredRow[] {
	if (!Array.isArray(given)) return [];
	const rows: AnsweredRow[] = [];
	const needs = new Set<string>();
	for (const one of given) {
		try {
			const row = recordOf(one);
			if (row === undefined) continue;
			const { need, kind, question, askedBy, lead, team, confirmedName, answer, at } = row;
			if (typeof need !== "string" || !NEED_ID.test(need) || (kind !== "question" && kind !== "decision")) continue;
			if (!boundedText(question, 2_000) || !boundedText(askedBy, 100) || !boundedText(answer, 2_000) || !wholeId(lead)) continue;
			if (typeof at !== "number" || !Number.isSafeInteger(at) || at < now - ANSWERED_WEEK_MS || at > now) continue;
			let answering: { team?: string; confirmedName?: string } = {};
			if (team === undefined) {
				if (confirmedName !== undefined || !deviceSees({ team: projectId })) continue;
			} else {
				if (typeof team !== "string" || team === projectId || (confirmedName !== undefined && !boundedText(confirmedName, 200))) continue;
				if (!projected.teams.some(({ id, conversation }) => id === team && !hideSideChatId(conversation)) || !deviceSees({ team, projectId })) continue;
				answering = { team, ...(confirmedName === undefined ? {} : { confirmedName }) };
			}
			const rebuilt: AnsweredRow = { need, kind, question, askedBy, lead, ...answering, answer, at };
			// Use the transport's own mask on the entire flat row, including keys and opaque ids, but never send a changed row.
			const masking = { hidden: false };
			maskValue(rebuilt, masking);
			if (masking.hidden || needs.has(need)) continue;
			needs.add(need);
			rows.push(rebuilt);
			if (rows.length === ANSWERED_MOST) break;
		} catch {
			// Unresolved is unseen: the row is left out.
		}
	}
	return rows;
}

function wakeTargetForLog(id: string) {
	const view = wakeView;
	if (view === undefined) return;
	for (const row of Object.values(storedTeamsForDevice(view.device).projects)) {
		const wakes = recordOf(row)?.wakeups;
		const wake = Array.isArray(wakes) ? wakes.find((one) => recordOf(one)?.id === id) : undefined;
		if (isDeviceWakeRow(wake, (list) => deviceSees({ list }))) return wake;
	}
}

function wakesForDevice(fields: Record<string, unknown>, view?: WakeViews) {
	delete fields.leadCounts; // Common counts are never a source of device counts.
	const shown = view === undefined ? undefined : storedTeamsForDevice(view.device);
	const visible = new Set<string>();
	for (const [id, { projectId, team }] of Object.entries(view?.deviceLeads ?? {})) {
		const key = Number(id);
		if (!/^[1-9][0-9]*$/.test(id) || !Number.isSafeInteger(key) || hideSideChatId(key) || !deviceSees({ team })) continue;
		const row = shown?.projects[projectId] as TeamsEvent["projects"][string] | undefined;
		if (row !== undefined && (team === projectId ? allProjects()[projectId]?.conversation === key :
			teamForLogLine(team)?.conversation === key && row.teams.some((one) => one.id === team && one.conversation === key))) visible.add(id);
	}
	const see = (id: unknown) => typeof id === "number" && visible.has(String(id));
	if (Array.isArray(fields.items)) fields.items = fields.items.filter((item: unknown) => {
		const row = recordOf(item);
		if (row?.kind !== "team" && row?.kind !== "wakeup") return true;
		return see(row.conversationId) && (row.kind !== "wakeup" || typeof row.key === "string" &&
			(row.key.startsWith("schedule-wake:") || typeof row.ref === "string" && wakeTargetForLogIn(shown, row.ref)));
	});
	if (Array.isArray(fields.held)) {
		const legacy = fields.held.filter((item: unknown) => {
			const row = recordOf(item);
			return row?.why !== "paused" && row?.why !== "limit";
		});
		const extra = (view?.wakes.held ?? []).filter(({ why, conversationId }) => (why === "limit" || why === "paused") && see(conversationId));
		fields.held = [...legacy, ...extra];
	}
	if (view?.deviceCounts !== undefined && visible.size) fields.leadCounts = Object.fromEntries(Object.entries(view.deviceCounts)
		.filter(([id, { thisHour, today }]) => visible.has(id) && Number.isSafeInteger(thisHour) && thisHour >= 0 && thisHour <= 30 && Number.isSafeInteger(today) && today >= 0));
}

/**
 * `deviceSees` for a transcript entry's slots, but a wake-up only as the device's own wake-up rows show it, in `view`: the
 * rule of its Teams view and its wake-up requests, a work wake-up's list included (15.13). With no view, no wake-up is.
 */
function entrySees(view: WakeViews | undefined): (target: DeviceTarget) => boolean {
	let shown: ReturnType<typeof storedTeamsForDevice> | undefined;
	return (target) => {
		if (typeof target !== "object" || target === null || !("wakeup" in target)) return deviceSees(target);
		if (view === undefined || typeof target.wakeup !== "string") return false;
		shown ??= storedTeamsForDevice(view.device);
		return wakeTargetForLogIn(shown, target.wakeup);
	};
}

function wakeTargetForLogIn(shown: ReturnType<typeof storedTeamsForDevice> | undefined, id: string) {
	return Object.values(shown?.projects ?? {}).some((row) => {
		const wakes = recordOf(row)?.wakeups;
		return Array.isArray(wakes) && wakes.some((wake) => recordOf(wake)?.id === id);
	});
}

/** What a phone sees of plan notices, on the event and in the answer to limits.refresh. */
function hideSideChatLimits(fields: Record<string, unknown>): void {
	if (!Array.isArray(fields.notices)) return;
	fields.notices = fields.notices.flatMap((notice: unknown) => {
		const one = recordOf(notice);
		if (typeof one?.id !== "string" || !Array.isArray(one.runs)) return [];
		const visible = deviceLimitNotice(one as LimitNotice, hideSideChatId);
		return visible === undefined ? [] : [visible];
	});
}

function hideLegacySideChatArchive(fields: Record<string, unknown>): void {
	if (Array.isArray(fields.archived)) fields.archived = fields.archived.filter((row: unknown) => !isLegacySideChatId(recordOf(row)?.id));
}

const hideSideChatId = (id: unknown) => isOpenSideChatId(id) || isLegacySideChatId(id);

function hideSideChatBranches(fields: Record<string, unknown>): void {
	const conversations = recordOf(fields.conversations);
	if (conversations === undefined) return;
	for (const id of Object.keys(conversations)) if (hideSideChatId(Number(id))) delete conversations[id];
}

function hideSideChatRecovery(fields: Record<string, unknown>): void {
	const recovery = recordOf(fields.recovery);
	if (Array.isArray(recovery?.conversations)) recovery.conversations = recovery.conversations.filter((row: unknown) => !hideSideChatId(recordOf(row)?.id));
}

/** When a line could not be made fit for a device, said in engine.log at most once a minute. */
let droppedSaid = 0;

/**
 * A line as a device may be sent it, or null for none (5.7). The line is read whole: an event on the list, or an answer
 * (`id` with `result` or `error`), and nothing else; endpoints by name only; then every string in it, the keys of its
 * objects too, masked of key shapes and of the values of the secrets the engine knows (secrets.ts) before it is
 * written again, and what is nested too deep replaced by a marker (devices.ts, `maskValue`), so that one deep call
 * does not keep a whole list from the phone. Anything that still goes wrong drops the line, but an answer, which is
 * answered with an error, so that no request goes unanswered: a line is
 * never sent unmasked, and never throws into what wrote it. The limits, branches and recovery views leave open side chats out.
 * The answers whose picture bytes go unmasked are put together by `deviceRequest` (PICTURE_ANSWERS). `made.fit` is set
 * false when the line returned is that refusal, not the line made fit.
 */
export function forDevice(line: string, view?: WakeViews, made?: { fit: boolean }): string | null {
	try {
		const message: unknown = JSON.parse(line);
		if (typeof message !== "object" || message === null || Array.isArray(message)) return null;
		const fields = message as Record<string, unknown>;
		if (Object.hasOwn(fields, "event")) {
			if (typeof fields.event !== "string" || !TO_A_DEVICE.has(fields.event)) return null;
			// The teams event, field by field (projects.md 15.13): nothing of it is sent as it came.
			if (fields.event === "teams") return JSON.stringify(maskValue({ event: "teams", ...(fields.preview === true && view !== undefined
				? storedTeamsForDevice(view.device, true) : teamsForDevice(fields)) }));
			if (fields.event === "wakes") wakesForDevice(fields, view);
			// The teams fields of other events (library's, a conversation's state's, needs', work's and github's).
			teamsFieldsForDevice(fields);
			// What teams add to a transcript's entries, each slot only through its piece's registration (#1485).
			if (fields.event === "conversation" || fields.event === "conversation.older") entryPartsForDevice(fields, ENTRY_PARTS, entrySees(view));
			const state = fields.event === "conversation" ? recordOf(fields.state) : undefined;
			if (state !== undefined) workChangeLinesForDevice(state);
			if (fields.event === "providers") providersForDevice(fields);
			else if (fields.event === "library") hideLegacySideChatArchive(fields);
			else if (fields.event === "limits") hideSideChatLimits(fields);
			else if (fields.event === "branches") hideSideChatBranches(fields);
			else if (fields.event === "recovery") hideSideChatRecovery(fields);
			else if (fields.event === "github") githubTroubleInWords(fields);
		} else {
			if (!Object.hasOwn(fields, "id") || !(Object.hasOwn(fields, "result") || Object.hasOwn(fields, "error"))) return null;
			// limits.refresh returns the same view as the event, with an event name of its own.
			const result = recordOf(fields.result);
			if (result?.event === "limits") hideSideChatLimits(result);
		}
		return JSON.stringify(maskValue(fields));
	} catch (error) {
		if (made !== undefined) made.fit = false;
		const now = Date.now();
		if (now - droppedSaid > 60_000) {
			droppedSaid = now;
			log?.("remote: a line was not sent to a device, since it could not be made fit for one:", error instanceof Error ? error.message : error);
		}
		// Every answer starts with its id (`send` writes `{ id, … }`); a device's ids are its own numbers and strings.
		const id = /^\{"id":(-?\d{1,16}|"[A-Za-z0-9_.:-]{0,64}"|null)[,}]/.exec(line)?.[1];
		return id === undefined ? null : `{"id":${id},"error":${JSON.stringify(ANSWER_NOT_SENT)}}`;
	}
}

/** What a device is answered when the answer itself could not be made fit to send it. */
export const ANSWER_NOT_SENT = "The answer could not be sent to the phone. Look on the Mac.";

/** What a device is answered when its line failed in the engine, outside the request's own handling. */
export const DEVICE_LINE_FAILED = "The Mac could not take this request. Look on the Mac.";

/** How long a device's fault lines, and engine.log's ceiling, are counted over: a minute. */
const FAULT_SAID_MS = 60_000;

/**
 * The most devices `faultsSaid` keeps an entry for. An entry is never dropped while its minute lasts: dropped, its
 * next fault would be counted from nothing and said as its first again, with its stack, which is the bound the table
 * keeps. When the table is full, only an entry whose minute is over is forgotten; with none of those, a new device's
 * faults are counted in one shared entry (`otherFaults`), so a Mac's few devices bound the table, not a phone's choice.
 */
const MAX_FAULTS_SAID = 64;

/**
 * The most fault lines engine.log takes in a minute, all devices together, the line saying how many were not said among
 * them. Past it a fault is only counted. engine.log is never rotated, so this is what bounds an hour of faults.
 */
const MAX_FAULT_LINES = 30;

/** The most names of placed methods (`devicePlacement`) a counted fault's line says, each a fixed name from a list. */
const MAX_FAULT_METHODS = 3;

// A fault's own words, and their bound, are storagecommit.ts's, which says a failed store's cause with them (#1254).
export { MAX_FAULT_DETAIL };

/**
 * What is said of faults while a minute lasts, by the device's id alone: when its last line was said (`at`), how many
 * of its faults came since (`more`), and up to `MAX_FAULT_METHODS` names of the methods they were for, each a name
 * only a list places (answers.ts), never a device's text. A device choosing paths, methods and after-or-failed reaches
 * one entry, not the 1,448 keys those four would give it: its first fault in a minute is said with its stack, every
 * further fault of it in that minute, whatever its path and method, is only counted, and one line when the minute is
 * over and more came says how many. So at most two lines for a device in a minute.
 */
type FaultSaid = { at: number; more: number; methods: string[]; shared: boolean };

const faultsSaid = new Map<string, FaultSaid>();

/** What faults of a device past the table's bound are counted in: said at most once a minute, and never with a stack. */
const otherFaults: FaultSaid = { at: 0, more: 0, methods: [], shared: true };

/** The ceiling's minute: when it began, the lines said in it, and the faults it kept from being said. */
let linesAt = 0;
let linesSaid = 0;
let linesNotSaid = 0;

/** The one line owed for the faults the last minute's ceiling kept from being said, said at the first fault after it. */
let linesNotSaidLine: string | null = null;

/**
 * The window a device's faults are counted in, made if it has none, or the shared one when the table is full of devices
 * inside their minutes. `fresh` says the entry was just made, so the fault is its first.
 */
function faultWindow(device: string, now: number): { entry: FaultSaid; fresh: boolean } {
	const known = faultsSaid.get(device);
	if (known !== undefined) return { entry: known, fresh: false };
	if (faultsSaid.size >= MAX_FAULTS_SAID) {
		for (const [id, one] of faultsSaid) {
			// Only one whose minute is over: one inside it keeps its count, and its next fault said as its first again.
			if (now - one.at >= FAULT_SAID_MS) {
				faultsSaid.delete(id);
				break;
			}
		}
	}
	if (faultsSaid.size < MAX_FAULTS_SAID) {
		const entry: FaultSaid = { at: now, more: 0, methods: [], shared: false };
		faultsSaid.set(device, entry);
		return { entry, fresh: true };
	}
	return { entry: otherFaults, fresh: false };
}

/**
 * What engine.log should say of a fault of a device's request, or null while nothing more is to be said: the first
 * fault of a device in a minute with its stack, and one line when the minute is over and more came, saying how many and
 * naming at most three placed methods. At most `MAX_FAULT_LINES` lines a minute, all devices together, and at most
 * `MAX_FAULT_DETAIL` characters of the fault's own words with the line (`faultWords`), never the request's: a fault can
 * repeat what the phone sent. `_path` is no longer read: the count is the device's alone, and a test walks the four paths to
 * show they change nothing.
 */
export function sayFault(device: string, _path: DevicePath, method: string, after: boolean, error: unknown, now = Date.now()): { text: string; detail: unknown } | null {
	const what = after ? "remote: a device's request was answered, and a fault came after the answer" : "remote: a device's request failed in the engine";
	const detail = faultWords(error);
	const named = devicePlacement(method) === null ? null : method;
	const { entry, fresh } = faultWindow(device, now);
	let line: { text: string; detail: unknown } | null;
	if (fresh) line = { text: `${what}:`, detail };
	else if (now - entry.at >= FAULT_SAID_MS) {
		const counted = entry.more;
		const names = entry.methods.splice(0);
		entry.at = now;
		entry.more = 0;
		// The shared entry is never given a stack: it is no one device's first fault, and a stack says which code failed.
		// Which entry it is, both its lines say, so that neither can be read as a device's first fault either.
		const which = entry.shared ? " (a device past the table's bound)" : "";
		if (counted === 0) line = { text: `${what}${which}${entry.shared ? "" : " again"}:`, detail: entry.shared ? undefined : detail };
		else line = { text: `${what} again${which}, and ${counted} more since the last one said${names.length > 0 ? ` (${names.join(", ")})` : ""}:`, detail: undefined };
	} else {
		entry.more += 1;
		if (named !== null && entry.methods.length < MAX_FAULT_METHODS && !entry.methods.includes(named)) entry.methods.push(named);
		line = null;
	}
	// The ceiling's minute, and the one line it owes the faults it kept from being said.
	if (now - linesAt >= FAULT_SAID_MS) {
		const kept = linesNotSaid;
		linesAt = now;
		linesSaid = 0;
		linesNotSaid = 0;
		if (kept > 0) linesNotSaidLine = `remote: ${kept} faults of devices' requests were not said in engine.log in the last minute:`;
	}
	if (line !== null) {
		if (linesSaid < MAX_FAULT_LINES) {
			linesSaid += 1;
			return line;
		}
		linesNotSaid += 1;
	}
	if (linesNotSaidLine !== null && linesSaid < MAX_FAULT_LINES) {
		const owed = linesNotSaidLine;
		linesNotSaidLine = null;
		linesSaid += 1;
		return { text: owed, detail: undefined };
	}
	return null;
}

/**
 * A fault of the engine's after the answer for a request went out: one answer per id, so nothing more is sent for it,
 * and the fault is said in engine.log as what it is rather than as the request failing (#905).
 */
function faultAfterAnswer(device: string, path: DevicePath, method: string, error: unknown): void {
	const said = sayFault(device, path, method, true, error);
	if (said !== null) log(said.text, said.detail);
}

/**
 * A fault of the engine's before the answer for a request: said in engine.log as `sayFault` says it, and kept in the
 * devices' log where the person looks, as a failed request of that device in fixed words (DEVICE_LINE_FAILED), never
 * the fault's text or the request's values: the summary is the request's own, cleaned and masked as a refused one's.
 */
function requestFaulted(device: string, path: DevicePath, method: string, params: unknown): void {
	const given = (typeof params === "object" && params !== null && !Array.isArray(params) ? params : {}) as Params;
	const named = requestLogged(method);
	const summary = summarize(named, typedRefusal(method, given) !== null);
	void logDevice({ device, path, method: named, summary, presence: true, outcome: "failed", why: DEVICE_LINE_FAILED }).catch((error) =>
		log("devices: the log could not be written:", error instanceof Error ? error.message : error),
	);
}

/**
 * For a device's line that failed outside its request's own `try` (a fault of the engine's, never left to end it:
 * main.ts stops on an unhandled rejection): the fault said in engine.log at most twice a minute for the device, with
 * its stack only for its first (`sayFault`), the request kept in the devices' log as failed in fixed words
 * (`requestFaulted`), and the line refused as a request that failed is, with words of its own rather than the fault's.
 * The session stays open: the fault is the engine's, in this one request, and the device is still the one that
 * attached, so closing its session would only ask the person for Face ID again, for the same request to fail again.
 */
function deviceLineFailed(id: string, message: unknown): (error: unknown) => void {
	return (error) => {
		const session = sessions.get(id);
		const request = (typeof message === "object" && message !== null && !Array.isArray(message) ? message : {}) as { id?: unknown; method?: unknown; params?: unknown };
		const method = typeof request.method === "string" ? request.method : "";
		const said = sayFault(session?.device ?? "unknown", session?.path ?? "relay", method, false, error);
		if (said !== null) log(said.text, said.detail);
		if (session !== undefined) requestFaulted(session.device, session.path, method, request.params);
		try {
			const given = typeof message === "object" && message !== null && !Array.isArray(message) ? (message as { id?: unknown }).id : undefined;
			const body = { id: deviceId(given) ? (given ?? null) : null, error: DEVICE_LINE_FAILED };
			if (session !== undefined) send(session.client, body);
			else {
				const out = forDevice(JSON.stringify(body));
				if (out !== null) toSession(id, out);
			}
		} catch (again) {
			log("remote: and its refusal could not be sent:", again instanceof Error ? again.message : again);
		}
	};
}

/** The folders' paths in an answer of `projects.folders`, each masked as it went to the device (`forDevice`). */
function foldersSent(result: unknown): string[] {
	const folders = (result as { folders?: unknown } | null)?.folders;
	if (!Array.isArray(folders)) return [];
	return folders.flatMap((folder) => (typeof (folder as { path?: unknown })?.path === "string" ? [maskKeys((folder as { path: string }).path)] : []));
}

/** Endpoints by name only and no refresh details: the phone needs the resulting menus, not provider settings (5.7). */
function providersForDevice(message: Record<string, unknown>): void {
	type ProviderRow = { endpoint?: { id?: unknown; name?: unknown } | null; ask?: { can?: boolean; url?: unknown } | null; refreshedAt?: unknown; refreshFailed?: unknown };
	const providers = Array.isArray(message.providers) ? message.providers as ProviderRow[] : [];
	for (const provider of providers) {
		if (typeof provider !== "object" || provider === null) continue;
		if (provider.endpoint != null) provider.endpoint = { id: provider.endpoint.id, name: provider.endpoint.name };
		if (provider.ask?.can === true) provider.ask = { can: true, url: null };
		delete provider.refreshedAt;
		delete provider.refreshFailed;
	}
	const models = Array.isArray(message.models) ? message.models as Record<string, unknown>[] : [];
	for (const model of models) {
		if (typeof model !== "object" || model === null) continue;
		delete model.found;
		delete model.new;
		delete model.unlisted;
	}
}

/**
 * A device's request id: a whole number, a text of at most MAX_DEVICE_ID characters, or none. The phone numbers its
 * requests (`ChannelTransport`); a test's are short words.
 */
const MAX_DEVICE_ID = 64;
const deviceId = (id: unknown) => id === undefined || id === null || Number.isSafeInteger(id) || (typeof id === "string" && id.length <= MAX_DEVICE_ID);

/** What a device is answered for a request whose id is none of those. */
export const NOT_AN_ID = "A request from a phone must have a whole number or a text of at most 64 characters as its id.";

/** A device's line in a session: refused outside one, checked against its table, handled as from the app, logged. */
export async function deviceLine(id: string, message: unknown): Promise<void> {
	const session = sessions.get(id);
	const request = (typeof message === "object" && message !== null && !Array.isArray(message) ? message : {}) as { id?: unknown; method?: unknown; params?: unknown };
	// An id is answered back with every reply, masked and written each time: one of tens of megabytes, a list or an
	// object is refused before anything else is done with the line, answered with none, and logged nowhere (#997).
	const idTaken = deviceId(request.id);
	const answeredId = idTaken ? (request.id ?? null) : null;
	// Whether the answer went to pi² Remote as made, in this session still open: what `projects.folders` offers by (#1254).
	const reply = (body: Record<string, unknown>, picture?: string): boolean => {
		const message = { id: answeredId, ...body };
		// As `send` writes it, with the session's connection's word on what became of it.
		if (session !== undefined && picture === undefined) return !session.client.socket.destroyed && session.client.socket.write(`${JSON.stringify(message)}\n`) === true;
		if (session?.closed === true) return false;
		const made = { fit: true };
		const out = forDevice(JSON.stringify(message), undefined, made);
		const written = out !== null && toSession(id, picture === undefined ? out : withPicture(out, picture));
		return written && made.fit && session !== undefined;
	};
	if (!idTaken) {
		reply({ error: NOT_AN_ID });
		return;
	}
	const device = session === undefined ? undefined : pairedDevice(session.device);
	if (session === undefined || device === undefined || device.suspendedAt !== null) {
		reply({ error: OPEN_WITH_FACE_ID });
		// The answer has gone out: a fault in closing the session sends nothing more for the id, and is said as what it is
		// rather than as the request failing (#905).
		if (session !== undefined) {
			try {
				closeSession(id, "The device is no longer paired, or is suspended.");
			} catch (error) {
				faultAfterAnswer(session.device, session.path, typeof request.method === "string" ? request.method : "", error);
			}
		}
		return;
	}
	const method = request.method;
	if (typeof method !== "string") {
		reply({ error: "A request must have a method name" });
		return;
	}
	const params = request.params ?? {};
	if (typeof params !== "object" || params === null || Array.isArray(params)) {
		reply({ error: "Request parameters must be an object" });
		return;
	}
	await deviceRequest(device.id, session.path, session.client, method, params as Params, reply, helper);
}

/**
 * The most requests the devices' log records that one device may have run in a minute, every path together (#1088).
 * `PI2_DEVICE_LOGGED_PER_MINUTE`, a development engine's test switch, raises it for the tests that walk a device's table.
 */
export const LOGGED_PER_MINUTE = (() => {
	const given = Number(testSwitch("PI2_DEVICE_LOGGED_PER_MINUTE"));
	return Number.isSafeInteger(given) && given > 0 ? given : 60;
})();
/** What a device is answered past LOGGED_PER_MINUTE; a mailbox item is left for a later take instead. */
export const TOO_MANY_LOGGED = `This phone sent more than ${LOGGED_PER_MINUTE} requests in a minute. Wait a minute, then try again.`;
/** When each device's logged requests ran, this last minute: at most LOGGED_PER_MINUTE times a device. */
const loggedRan = new Map<string, number[]>();

/**
 * Whether `device` may run one more request the log records now (#1088): fewer than LOGGED_PER_MINUTE in the last
 * minute. So that one device's flood of harmless requests cannot quickly push its own earlier entries out of the log
 * (4.4): the log keeps a device's newest 1,000 done entries, and at this rate a flood takes at least a quarter of an
 * hour to turn them over, while what the log keeps apart (`ofRecord`) is never pushed out by ordinary ones at all.
 */
function loggedRoom(device: string, now = Date.now()): boolean {
	for (const [id, times] of loggedRan) if (times.length === 0 || now - times.at(-1)! >= 60_000) loggedRan.delete(id);
	const recent = (loggedRan.get(device) ?? []).filter((at) => now - at < 60_000);
	if (recent.length > 0) loggedRan.set(device, recent);
	return recent.length < LOGGED_PER_MINUTE;
}

/** One logged request of `device` about to run, counted (`loggedRoom`). */
function loggedSpent(device: string, now = Date.now()): void {
	loggedRan.set(device, [...(loggedRan.get(device) ?? []), now].slice(-LOGGED_PER_MINUTE));
}

/**
 * The refusals of a device's `github.show` passed on as they are, by an explicit list (#1363's security read): those
 * the handler words for what the phone sent (a number that is not one, a project unknown or with no repository, an
 * issue or pull request GitHub does not have), and remote.ts's own for its budget. Nothing in them is what gh printed.
 */
const GITHUB_SHOW_OWN_WORDS: readonly RegExp[] = [
	/^number must be a pull request's number$/,
	/^projectId must be a project's id$/,
	/^Unknown project: /,
	/^This project has no repository attached\.$/,
	/^Unknown work item: #\d+$/,
	/^There is no pull request #\d+ in [A-Za-z0-9-]+\/[A-Za-z0-9._-]+\.$/,
];

/**
 * A device's `github.show` that failed: its own words where GITHUB_SHOW_OWN_WORDS or the budget's name them; a failure
 * of `gh` in GITHUB_TROUBLE's words by its kind; and anything else (a parse of what gh printed that failed, which can
 * quote it) in GITHUB_TROUBLE's `unclear` words. What it was is said in engine.log.
 */
function githubShowRefusal(error: unknown): { error: string } {
	const message = error instanceof Error ? error.message : String(error);
	const own = message === TOO_MANY_GITHUB_READS || message === GITHUB_READ_UNDER_WAY || GITHUB_SHOW_OWN_WORDS.some((words) => words.test(message));
	if (own && !(error instanceof GhError)) return { error: message };
	log("remote: a device's github.show failed:", message);
	return { error: error instanceof GhError ? GITHUB_TROUBLE[error.kind] : GITHUB_TROUBLE.unclear };
}

/** Once a write may have started, even a refused read-back or later step must not invite a repeat. */
function githubRequestRefusal(method: string, error: unknown, writeStarted: boolean | undefined): { error: string } | undefined {
	const change = GITHUB_CHANGE_ROWS.has(method);
	const list = GITHUB_LIST_ROWS.has(method);
	if (!change && !list && method !== "github.diff") return undefined;
	if (error instanceof UnknownWrite || (change && writeStarted !== false)) {
		const detail = error instanceof UnknownWrite && error.cause instanceof Error ? error.cause : error;
		log("remote: a device's GitHub write could not be confirmed:", method, detail instanceof Error ? detail.message : detail);
		return { error: GITHUB_TROUBLE.unknownWrite };
	}
	if (!(error instanceof Error)) return undefined;
	if (error instanceof MergeBlocked) return { error: GITHUB_TROUBLE[error.kind] };
	if (error instanceof AssignmentWorktreeError) {
		log("remote: a device's worktree could not be made:", error.message);
		return { error: GITHUB_TROUBLE.worktree };
	}
	// Merge and attach keep their existing words for the Mac, with the command failure as their cause.
	const command = error instanceof GhError || error instanceof GhOutputError ? error : error.cause;
	if (!(command instanceof GhError || command instanceof GhOutputError)) return undefined;
	// readListing logs its own failure once, even when several refresh or list requests share the read.
	if (!list) log("remote: a device's GitHub request failed:", method, error.message);
	const kind = command instanceof GhError ? command.kind : "unclear";
	return { error: kind === "refused" && change ? GITHUB_TROUBLE.changeRefused : kind === "refused" && list ? GITHUB_TROUBLE.listRefused : GITHUB_TROUBLE[kind] };
}

/**
 * What engine.log should say of a device's request that met the Mac's failed store, or null while nothing more is to be
 * said (#1254): the first request to meet a store's failure, as `first` and the cause in one short line, then only a
 * count, a minute after it, then twice as long each time, up to an hour (`failedStoreTally` in storagecommit.ts). A
 * tally of its own, apart from the devices' log's writes (`logNotWritten` in devices.ts), so neither is counted as the other.
 */
export const failedStoreLine = failedStoreTally((more, first) =>
	`remote: devices' requests met the Mac's failed store ${more} more times since the last line said of it; the first, at ${first}, says why it failed`);

/**
 * The one refusal used for a device handler's reply, mailbox receipt and log. `logged`: the request is one the devices'
 * log records, or one that widens; of those, all but `LOGGED_READINGS` are changes, and the readings fail as 4.2's
 * Reading row does (#1254).
 */
export function deviceRequestRefusal(method: string, error: unknown, writeStarted: boolean | undefined, logged: boolean): ReturnType<typeof refusal> {
	const change = logged && !LOGGED_READINGS.has(method);
	// A local save may have failed after GitHub took the change; do not invite a repeat in that case.
	const github = githubRequestRefusal(method, error, writeStarted);
	if (github !== undefined) return github;
	if (change && isStorageCommitFailure(error)) return { error: STORAGE_COMMIT_FAILED };
	// A change whose read failed, or that met the Session failed since, was not saved either (#1254); a reading that met
	// the store failing, at a read, at a commit or since, is told so in words of its own, never SQLite's, which can name
	// the Mac's path, or pi-durable's. The store logged its own failure; which request met it first is said here, and how
	// many met it after, at most a line an hour once the first hour is over (`failedStoreLine`).
	if (isStorageFailure(error)) {
		if (error instanceof SessionFailed) {
			const said = failedStoreLine(`remote: a device's request met the Mac's failed store: ${method}`, error);
			if (said !== null) log(said);
		}
		return { error: change ? STORAGE_COMMIT_FAILED : STORAGE_READ_FAILED };
	}
	return method === "github.show" ? githubShowRefusal(error) : refusal(error);
}

/** The `github` event for a device: each project's trouble in GITHUB_TROUBLE's words by its state, never `gh`'s own. */
function githubTroubleInWords(fields: Record<string, unknown>): void {
	const projects = recordOf(fields.projects);
	if (projects === undefined) return;
	for (const project of Object.values(projects)) {
		const listed = recordOf(project);
		if (listed === undefined || listed.error == null) continue;
		const state = listed.state;
		listed.error = state === "rate_limited" || state === "signed_out" || state === "unreachable" ? GITHUB_TROUBLE[state] : GITHUB_TROUBLE.unclear;
	}
}

export { MODEL_NOT_OFFERED };

/**
 * Why a device's model choice is refused, or undefined (#1363): a device may choose only a model the Mac offers now,
 * of a connected provider and not switched off (`deviceDefaultRefusal`, which the handler asks again at the write).
 * null, the default model used last, is not asked about. The Mac's own app is not held to this device check.
 */
async function modelRefusal(device: string, params: Params): Promise<string | undefined> {
	const { provider, modelId } = (params.model ?? {}) as Params;
	return deviceDefaultRefusal(device, { provider: String(provider), modelId: String(modelId) }, await availableModels()) ?? undefined;
}

/**
 * How many issues or pull requests a device may have read whole in a minute (#1363): each runs gh, a request to GitHub
 * on the Mac's sign-in, so a device's are counted as its files shown are (`PREVIEWS_PER_MINUTE` in folders.ts), for a
 * person opening them one by one, never a script reading a repository.
 */
export const GITHUB_READS_PER_MINUTE = 30;
export const TOO_MANY_GITHUB_READS = `This phone asked for more than ${GITHUB_READS_PER_MINUTE} issues or pull requests in a minute. Wait a minute, then try again.`;
/** When each device last had one read whole, the last minute's, by device, in `performance.now()`'s milliseconds. */
const githubReadsBy = new Map<string, number[]>();

/**
 * Counts one `github.show` from `device`, or refuses it in words the phone shows when it asked for
 * GITHUB_READS_PER_MINUTE in the last minute, as `previewCounted` counts files: before any of the work, whether it is
 * then read or refused; one refused here is not counted. On a monotonic clock, so that a change of the Mac's clock
 * neither holds a phone back nor gives it a new count.
 */
export function githubReadCounted(device: string, now = performance.now()): void {
	for (const [id, times] of githubReadsBy) if (times.length === 0 || now - times.at(-1)! >= 60_000) githubReadsBy.delete(id);
	const recent = (githubReadsBy.get(device) ?? []).filter((at) => now - at < 60_000);
	if (recent.length >= GITHUB_READS_PER_MINUTE) {
		githubReadsBy.set(device, recent);
		throw new Error(TOO_MANY_GITHUB_READS);
	}
	recent.push(now);
	githubReadsBy.set(device, recent);
}

/**
 * `gh`'s page size for an item's comments, reviews and checks, as read from its behaviour (it asks GitHub for them a
 * hundred at a time): an estimate, which only ever makes a device's budget stricter than one read a read, or equal.
 */
const GH_PAGE = 100;

/**
 * How many more requests than one a device's `github.show` must have made on the Mac's sign-in, from what it answered
 * (#1363's security read): `gh issue view` and `gh pr view` page through every comment, review and check, and the read
 * cannot be stopped part way without a query of its own. For each list the answer carries (an issue's notes, with the
 * comment its result came from; a pull request's findings and failing checks), ceil(count / GH_PAGE) − 1 for one over
 * a page, summed, and at most a whole window. The answer leaves out pi²'s own bookkeeping comments, and a pull request's
 * other comments, its reviews and its passing checks, so this is a lower bound: never more than the read cost.
 */
export function githubExtraPages(result: unknown): number {
	const answer = recordOf(result);
	const item = recordOf(answer?.item);
	const pull = recordOf(answer?.pull);
	const length = (value: unknown) => (Array.isArray(value) ? value.length : 0);
	const counts = item !== undefined ? [length(item.notes) + (item.result == null ? 0 : 1)] : pull !== undefined ? [length(pull.findings), length(pull.failingChecks)] : [];
	const extra = counts.reduce((sum, count) => sum + (count > GH_PAGE ? Math.ceil(count / GH_PAGE) - 1 : 0), 0);
	return Math.min(extra, GITHUB_READS_PER_MINUTE);
}

/** How long a read is taken to have paged for each request it is charged for beyond its first: two seconds. */
const READ_PAGE_MS = 2_000;

/** Extra pages estimated by time, even on success: the returned lists leave out some of what gh reads. */
export function githubElapsedPages(ms: number): number {
	return Math.min(Math.max(0, Math.floor(ms / READ_PAGE_MS)), GITHUB_READS_PER_MINUTE);
}

/** What a device is told of a `github.show` while another of its own is still being read. */
export const GITHUB_READ_UNDER_WAY = "Your Mac is still reading an issue or pull request for this iPhone. Try again in a moment.";
/** The devices with a `github.show` under way now, across all their sessions. */
const githubReading = new Set<string>();

/**
 * A device's `github.show`, `read`, once it was counted (`githubReadCounted`), and then charged (#1363's security read):
 * one at a time for a device, across its sessions, a second refused at once in GITHUB_READ_UNDER_WAY's words (counted
 * as one read); once it comes back, for the larger of the extra pages its answer shows (`githubExtraPages`) and an
 * estimate by time (`githubElapsedPages`). This is not a bound on GitHub requests: each read runs to its end and the
 * answer omits some of what gh read.
 */
export async function githubShowFor<T>(device: string, read: () => Promise<T>, now = () => performance.now()): Promise<T> {
	if (githubReading.has(device)) throw new Error(GITHUB_READ_UNDER_WAY);
	githubReading.add(device);
	const began = now();
	let pages = 0;
	try {
		const result = await read();
		pages = githubExtraPages(result);
		return result;
	} finally {
		const ended = now();
		githubPagesCharged(device, Math.max(pages, githubElapsedPages(ended - began)), ended);
		githubReading.delete(device);
	}
}

/**
 * Charges `device`'s window of GITHUB_READS_PER_MINUTE for `pages` more reads, after one it was counted for came back
 * (`githubShowFor`): a phone reading long items uses its minute up sooner.
 */
export function githubPagesCharged(device: string, pages: number, now = performance.now()): void {
	if (pages <= 0) return;
	const recent = (githubReadsBy.get(device) ?? []).filter((at) => now - at < 60_000);
	for (let page = 0; page < pages; page++) recent.push(now);
	githubReadsBy.set(device, recent);
}

/**
 * The answers whose picture bytes a device is sent as they are, unmasked and unsearched (#956), by the request that
 * fills them, never by a field's name or by how a string looks: `conversation.image`'s `data`, which the engine takes
 * from the entry's own image block (`imagesOf`, transcript.ts) and sends only once `isPicture` (attachments.ts) finds
 * it base64 of a picture of its `mimeType`, one of PICTURE_TYPES. Masking would break the picture (a run of base64
 * can look like a key) and would hide nothing a person reads: a picture shows a key as pixels, if it shows one, and no
 * mask ever looked at those. And `presented.picture`'s (#946, presented.ts), `{ mimeType, data }` too: to a device,
 * always the copy the Mac made at a phone's size from a presented picture's pixels, or a page's snapshot's, a PNG or a
 * JPEG (#1213, `phoneCopy`), never the file an agent presented; an SVG item is refused to a device before any answer,
 * and its type is not in PICTURE_TYPES either.
 */
export const PICTURE_ANSWERS: ReadonlySet<string> = new Set(["conversation.image", "presented.picture"]);

/**
 * The picture types whose bytes go to a device unmasked, fixed here on the owner's path: a type that attachments.ts
 * takes later (one that is text, such as SVG) reaches the exemption only by a change to this list.
 */
export const PICTURE_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** `result` as `conversation.image` answers it, `{ data, mimeType }` and nothing else, with bytes of a picture of that type; else undefined. */
export function pictureAnswer(result: unknown): { data: string; mimeType: string } | undefined {
	if (typeof result !== "object" || result === null || Array.isArray(result)) return undefined;
	const fields = result as Record<string, unknown>;
	const keys = Object.keys(fields).sort();
	if (keys.length !== 2 || keys[0] !== "data" || keys[1] !== "mimeType") return undefined;
	if (typeof fields.mimeType !== "string" || !PICTURE_TYPES.has(fields.mimeType) || !isPicture(fields.mimeType, fields.data)) return undefined;
	return { data: fields.data as string, mimeType: fields.mimeType as string };
}

/** A masked answer `out` with the picture's bytes put back as its `data`; an answer turned into a refusal stays one. */
function withPicture(out: string, data: string): string {
	const answer = JSON.parse(out) as { result?: unknown };
	if (typeof answer.result !== "object" || answer.result === null) return out;
	return JSON.stringify({ ...answer, result: { ...answer.result, data } });
}

// Only a widening admission creates a wait; later logged requests take a turn after the existing rate gate.
const deviceStarts = new Map<string, Promise<void>>();
function deviceStart(device: string, widens: boolean) {
	const previous = deviceStarts.get(device);
	if (!widens && previous === undefined) return;
	let resolve!: () => void;
	const promise = new Promise<void>((done) => { resolve = done; });
	deviceStarts.set(device, promise);
	return { previous, [Symbol.dispose]() {
		if (deviceStarts.get(device) === promise) deviceStarts.delete(device);
		resolve();
	} };
}

/**
 * A device's request once the device is known, on either path: a live session's line (`deviceLine`) or an item from the
 * mailbox that `checkRequestItem` passed (`mailboxIn`). Checked against the device's table on its path, handled as from
 * the app, logged under the log's own rule for a device's names (#786), with intent on disk before a widening handler
 * runs (4.4), and the person notified of a widening request, done or tried. Both paths call this, so that no
 * duty is kept on one alone (#921's security read). `reply` is given the result or the refusal; the outcome is
 * returned. One answer per id (#905): a fault in a step after the answer sends nothing more, and the devices' log keeps
 * the request as done. What throws here before the answer (a fault of the engine's) is the caller's to catch, with
 * `DEVICE_LINE_FAILED`'s words.
 */
async function deviceRequest(deviceId: string, path: DevicePath, client: Client, method: string, params: Params, reply: (body: Record<string, unknown>, picture?: string) => boolean | void, transport: Helper | null): Promise<"done" | "failed" | "refused"> {
	// One answer per request id (#905): once the reply has gone out, a fault in a step after it sends nothing more.
	let answered = false;
	// Whether the answer went to the device's open session as made (`deviceLine`'s reply); the mailbox's never does.
	const answerOnce = (body: Record<string, unknown>, picture?: string): boolean => {
		const handedOff = reply(body, picture);
		answered = true;
		return handedOff === true;
	};
	// A typed text over 1 MB first (#924), and any other text over its bound (#940), measured in place: nothing below
	// reads or copies it before it is refused.
	const tooLong = typedRefusal(method, params as Params);
	const gate = {
		path, approvalSwitch, approvalHidden, device: deviceId,
		sideChatModel: (given: Params) => isOpenSideChatId(given.id) && !isLegacySideChatId(given.id) && deviceSideChatAllowed("conversation.configure", given, path),
	};
	const answer = tooLong === null ? deviceMay(method, params as Params, gate) : "no";
	// The log's own names (a pairing, an offer of a Face ID key) are the engine's to write: a device's are "unknown" (#786).
	const requestSummary = summarize(requestLogged(method), tooLong !== null);
	const record = (outcome: "done" | "refused" | "failed", why?: string, presence = true, readFailed = false) =>
		void logDevice({ device: deviceId, path, method: requestLogged(method), summary: requestSummary, presence, outcome, ...(why === undefined ? {} : { why }), ...(readFailed ? { readFailed } : {}) }).catch((error) =>
			log("devices: the log could not be written:", error instanceof Error ? error.message : error),
		);
	// The target's lookup (`deviceSideChatRefusal`), which reads a submission's record to find its owner, met the Mac's
	// failed store (#1254): nothing was dispatched, and the request is told, and logged if the log records it, in the
	// words its handler's own failure would get (`deviceRequestRefusal`), never left to fail the line in DEVICE_LINE_FAILED's.
	// Any other fault of the lookup is still the line's, thrown as it was. The device's standing is checked first.
	const lookupRefusal = (error: unknown, logged: boolean) => deviceRequestRefusal(method, error, undefined, logged).error;
	if (tooLong !== null) {
		answerOnce({ error: tooLong });
		record("refused", tooLong);
		return "refused";
	}
	if (DEVICE_FAULT !== undefined && method === DEVICE_FAULT) throw new Error("PI2_DEVICE_FAULT: the device's line");
	// A malformed banner request on a channel still treats an inaccessible target just like an absent one.
	const bannerTarget = path !== "mailbox" && Object.hasOwn(DEVICE_BANNER_PARAMS, method);
	if ((answer === "no" && !bannerTarget) || !Object.hasOwn(handlers, method)) {
		const why = answer !== "no" ? `Unknown method: ${method}` : allowsHiddenApproval(method, params as Params, gate) ? hiddenFromThePhone(method, params as Params) : ONLY_ON_THE_MAC;
		answerOnce({ error: why });
		record("refused", why);
		return "refused";
	}
	const refuseStop = (why: string) => {
		answerOnce({ error: why });
		record("refused", why);
		return "refused" as const;
	};
	const keptStop = path !== "mailbox" && method === "abort" && Object.hasOwn(params, "outboxId");
	if (keptStop && fromBase64url(params.outboxId, 16) === null) return refuseStop("The Stop's Outbox id is not valid.");
	if (keptStop && !Number.isSafeInteger(params.id)) return refuseStop(`Unknown conversation: ${repeated(params.id)}`);
	// A mailbox item may have waited on its nonce. Check the device before resolving the target, and again
	// after the lookup (which may await a submission), with nothing awaited from there to the handler (#1088).
	const refuseGone = () => {
		const why = deviceHolds(deviceId);
		if (why === null) return false;
		answerOnce({ error: why });
		record("refused", why);
		return true;
	};
	if (refuseGone()) return "refused";
	// A side chat the device cannot reach looks absent on both paths and in the device's log.
	let withdrawnFrom: number | undefined;
	let unavailable: string | undefined;
	let lookupFailed: { error: unknown } | undefined;
	try {
		unavailable = await deviceSideChatRefusal(method, params, path, () => deviceHolds(deviceId) === null,
			method === "withdraw" ? (id) => { withdrawnFrom = id; } : undefined);
	} catch (error) {
		if (!isStorageFailure(error)) throw error;
		lookupFailed = { error };
	}
	if (refuseGone()) return "refused";
	if (lookupFailed !== undefined) {
		const logged = deviceLogged(method, params as Params) || answer === "face";
		const why = lookupRefusal(lookupFailed.error, logged);
		answerOnce({ error: why });
		if (logged) record("failed", why, true, why === STORAGE_READ_FAILED);
		return "failed";
	}
	if (unavailable !== undefined || answer === "no") {
		const why = unavailable ?? ONLY_ON_THE_MAC;
		answerOnce({ error: why });
		if (deviceLogged(method, params as Params)) record("refused", why);
		return "refused";
	}
	// A `list` a `work.*` or `github.*` request names, until pieces 6 and 7 route by it: only the project's own (#1462).
	// Not recorded for a request of the Reading row, as iphone.md 4.4 has it: "Every request a device sends that is not in
	// the Reading row of 4.2, taken or refused, is logged in `pi2.deviceLog`."
	const unknownList = deviceListRefused(method, params as Params) ? unknownListWords((params as Params).list) : undefined;
	if (unknownList !== undefined) {
		answerOnce({ error: unknownList });
		if (deviceLogged(method, params as Params)) record("refused", unknownList);
		return "refused";
	}
	// A default model for agents only one the Mac offers now (#1363), looked up with the providers: checked again after,
	// with nothing awaited from there to the handler.
	if (method === "settings.setAgentDefault" && (params as Params).model !== null) {
		const unoffered = await modelRefusal(deviceId, params as Params);
		if (refuseGone()) return "refused";
		if (unoffered !== undefined) {
			answerOnce({ error: unoffered });
			record("refused", unoffered);
			return "refused";
		}
	}
	const logged = deviceLogged(method, params as Params);
	// No more than LOGGED_PER_MINUTE requests the log records, a minute (#1088).
	if (logged) {
		if (!loggedRoom(deviceId)) {
			answerOnce({ error: TOO_MANY_LOGGED });
			record("refused", TOO_MANY_LOGGED);
			return "refused";
		}
		loggedSpent(deviceId);
	}
	const widens = answer === "face";
	using turn = logged || widens ? deviceStart(deviceId, widens) : undefined;
	if (turn?.previous !== undefined) await turn.previous;
	let sideChat = isOpenSideChatId(params.id) && deviceSideChatAllowed(method, params, path);
	let refundReset: (() => void) | undefined;
	if (sideChat && method === "conversation.reset") {
		try {
			refundReset = reserveSideChat(deviceId);
		} catch (error) {
			const denied = refusal(error);
			answerOnce(denied);
			record("refused", denied.error);
			return "refused";
		}
	}
	if (method === "conversation.carryOn" || (sideChat && method === "conversation.configure" && params.model !== undefined)) {
		const unoffered = await modelRefusal(deviceId, params);
		if (refuseGone()) return "refused";
		if (unoffered !== undefined) {
			answerOnce({ error: unoffered });
			record("refused", unoffered);
			return "refused";
		}
	}
	let intent: string | undefined;
	const logFailed = (error: unknown) => logNotWritten(error, log);
	if (widens) {
		try {
			intent = await askWidening({ device: deviceId, path, method, summary: requestSummary, presence: true });
		} catch (error) {
			logFailed(error);
			answerOnce({ error: INTENT_NOT_SAVED });
			return "refused";
		}
	}
	const stillHere = () => deviceHolds(deviceId) ?? (stopping || transport === null || transport.stopping ||
		transport.wire.destroyed || !transport.wire.writable ||
		(path !== "mailbox" && !sessions.has(client.device!.session)) ? OPEN_WITH_FACE_ID : null);
	if (turn !== undefined || keptStop) {
		// A queued request or an intent write yielded: recheck the originating transport and admission.
		let target: string | undefined;
		let lookupFailed: { error: unknown } | undefined;
		if (stillHere() === null) {
			try {
				target = await deviceSideChatRefusal(method, params, path, () => stillHere() === null);
			} catch (error) {
				if (!isStorageFailure(error)) throw error;
				lookupFailed = { error };
			}
		}
		const gone = stillHere();
		const failed = gone === null && lookupFailed !== undefined ? lookupRefusal(lookupFailed.error, logged || widens) : undefined;
		const why = gone ?? failed ?? target ??
			(deviceMay(method, params, gate) !== answer ? (allowsHiddenApproval(method, params, gate) ? hiddenFromThePhone(method, params) : ONLY_ON_THE_MAC) : null) ??
			(deviceListRefused(method, params) ? unknownListWords(params.list) : undefined);
		if (why !== undefined) {
			refundReset?.();
			const outcome = failed === undefined ? "refused" : "failed";
			if (intent === undefined) record(outcome, why, true, failed === STORAGE_READ_FAILED);
			else await completeWidening(intent, outcome, { summary: requestSummary }, why).catch(logFailed);
			answerOnce({ error: why });
			return outcome;
		}
		sideChat = isOpenSideChatId(params.id) && deviceSideChatAllowed(method, params, path);
	}
	if (keptStop) {
		let seen: boolean;
		try {
			seen = await takeDeviceNonce(deviceId, params.outboxId as string);
		} catch (error) {
			// A take that met the failed Session is counted as the log's own writes are, by that SessionFailed alone; any other
			// failure, the take's own first among them, is said as it is (#1254).
			logFailed(failedSessionOfTake(error) ?? error);
			return refuseStop(STORAGE_COMMIT_FAILED);
		}
		const target = stillHere() === null ? await deviceSideChatRefusal(method, params, path, () => stillHere() === null) : undefined;
		const why = stillHere() ?? target;
		if (why !== undefined) return refuseStop(why);
		if (seen) {
			answerOnce({ result: { alreadyTaken: true } });
			record("refused", ITEM_TAKEN_BEFORE, false);
			return "refused";
		}
	}
	// Stopping a follow uses the existing activity's project, not the request's unused projectId.
	const stopsFollow = logged && method === "pushes.follow" && params.on === false;
	const follow = stopsFollow ? pushes?.followForLog(deviceId, params.activity) : undefined;
	const logParams = stopsFollow ? { ...params, projectId: follow?.projectId } : params;
	const words = logged ? describeDeviceAction(requestLogged(method), logParams, sideChat || method === "sideChat.open", withdrawnFrom, wakeTargetForLog) : { summary: requestSummary };
	const writeLog = (outcome: "done" | "failed", why?: string, readFailed = false) => {
		const details = outcome === "done" && (follow?.stillLive() ?? true) ? words : { summary: requestSummary };
		if (!widens) return logDevice({ device: deviceId, path, method, ...details, presence: true, outcome, why, readFailed }).catch(logFailed);
		if (intent === undefined) return; // A fault sending the answer doesn't complete the same intent twice.
		const id = intent;
		intent = undefined;
		// Hand off the notice before committing the outcome; if the engine stops first, recovery still owes it.
		try { notify("widening", deviceId, details.summary); }
		catch (error) { log("devices: the widening notice could not be sent:", error); }
		return completeWidening(id, outcome, details, why).catch(logFailed);
	};
	// deviceHolds just checked that the device is still paired.
	const device = pairedDevice(deviceId)!;
	// Tell me when it answers (7): waited for from before the run the message starts, which may end before it is answered.
	const conversation = (params as Params).id;
	const tellMe = method === "submit" && (params as Params).tellWhenAnswered === true && typeof conversation === "number";
	if (tellMe) pushes?.answerWanted(device.id, conversation);
	const writeAttempt = GITHUB_CHANGE_ROWS.has(method) ? { started: false } : undefined;
	try {
		// An issue or pull request read whole runs gh, a request to GitHub: a device's are counted, as its files shown are (#1363).
		if (method === "github.show") githubReadCounted(deviceId);
		// Called unbound, as takeRequest calls one (#1131): a handler's `this` is never the table of every request.
		const handler = handlers[method]!;
		// A device's read of an issue or pull request: one at a time, and charged for what it cost (#1363's security read).
		const run = () => {
			try { return handler(params as Params, client); }
			finally { turn?.[Symbol.dispose](); }
		};
		const handled = method === "github.show" ? await githubShowFor(deviceId, run) : writeAttempt === undefined ? await run() : await trackGithubWrites(writeAttempt, run);
		if (method === "teams.list" || method === "teams.report") {
			const gone = stillHere();
			if (gone !== null) { answerOnce({ error: gone }); return "refused"; }
		}
		refundReset = undefined; // A reset placed or queued counts, even if the answer fails to reach the phone.
		// What a device is sent of an answer with a projection of its own (`teams.list`'s, projects.md 15.13).
		const result = Object.hasOwn(ANSWERS_FOR_A_DEVICE, method) ? ANSWERS_FOR_A_DEVICE[method]!(handled) : handled;
		if (logged || widens) await writeLog("done");
		// The rest of the answer is masked as any is; only the bytes the picture check took are left as they are.
		const picture = PICTURE_ANSWERS.has(method) ? pictureAnswer(result) : undefined;
		const handedOff = picture === undefined ? answerOnce({ result }) : answerOnce({ result: { mimeType: picture.mimeType } }, picture.data);
		// The folders offered, as this device was sent them, masked (#1464): what its next choice of one is checked against.
		// Only an answer that went to pi² Remote as made, in the session still open (#1254): one never written, refused in its
		// place, or after the session ended or the device was revoked offers nothing, and leaves the offer sent before.
		// Handed to pi² Remote is not delivered to the phone, which the engine cannot know. And only while the device still
		// holds, asked here with nothing awaited since the answer was handed off: a device suspended (or remote access turned
		// off) while the answer was made is offered nothing, even in the moment before its sessions are closed.
		if (method === "projects.folders" && handedOff && deviceHolds(deviceId) === null) offeredToDevice(deviceId, foldersSent(result));
		// A fault in a step after the answer, for a test (#905): `PI2_DEVICE_FAULT_AFTER`'s method, asked with the id
		// "after-answer", throws here so that engine/test/devices.ts meets the one-answer-per-id rule. A development
		// engine only; a release one ignores it.
		if (DEVICE_FAULT_AFTER !== undefined && method === DEVICE_FAULT_AFTER && (params as Params).id === "after-answer") throw new Error("PI2_DEVICE_FAULT_AFTER: after the answer");
		return "done";
	} catch (error) {
		refundReset?.();
		// The answer for this id has gone out, so a fault in a step after it sends nothing more, and the request is not
		// logged as failed: it ran. The fault is said as what it is, after the answer (#905).
		if (answered) {
			faultAfterAnswer(device.id, path, method, error);
			return "done";
		}
		const refused = deviceRequestRefusal(method, error, writeAttempt?.started, logged || widens);
		if (tellMe) pushes?.answerNotWanted(device.id, conversation);
		// A logged reading that met the failed store keeps the reading's words in the log too (#1254); only from here.
		if (logged || widens) await writeLog("failed", refused.error, refused.error === STORAGE_READ_FAILED && isStorageFailure(error));
		answerOnce(refused);
		return "failed";
	}
}
