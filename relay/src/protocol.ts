// The relay's protocol (docs/iphone.md 5.3; README.md, "The protocol"): what each text message is, read strictly. A
// text message is one JSON object with one member, named for the message, whose value is an object; and it must be
// written exactly as JavaScript's `JSON.stringify` writes what it holds: compact, no key twice, no escape that need not
// be one. So there is one way to write each message, and nothing about it is left to guess.
//
// Nothing a client sends is ever written back to it or anywhere else: a message that is not one of these is refused
// with a fixed word (`Why`), never with what was in it.

import { type ActivityEvent, type ActivityState, isCount, isTime, MAX_SEALED, type PushKind, SEALED_SIZES } from "./apns.ts";
import { fromBase64, fromBase64url } from "./bytes.ts";
import { publicKeyBytes } from "./crypto.ts";
import { MAILBOX } from "./mailbox.ts";

/** The headers the Worker gives a pairing's object, made afresh: the object sees nothing else of the client's request. */
export const ROUTE_HEADER = "Pi2-Route";
export const PAIRING_HEADER = "Pi2-Pairing";
/**
 * The name of the connection's address as the Worker counted it today (addresses.ts, `addressNames`): an IPv6 address's
 * block's, else its group's. A keyed hash, never the address; set by the Worker alone, for the waiting sockets' cap for
 * each address (pairing.ts, `MAX_WAITING_FROM_ONE`).
 */
export const ADDRESS_HEADER = "Pi2-Address";

/**
 * What an end signs to prove itself (`proof`) or to leave (`leave`): the UTF-8 bytes of `pi2-relay-v1`, then, each after
 * a zero byte, what is signed (`mac`, `device`, `register` or `leave`), the pairing's id, the device's id, and the
 * challenge the relay gave this connection, as base64url. A field that does not apply (the pairing at `register`, the
 * device for a Mac) is empty. Signed with the relay key (a Mac) or the device key (a phone), as ECDSA P-256 over
 * SHA-256, 64 bytes, r then s, in base64url, as every signature of RemoteKit's.
 */
export function proofText(what: "mac" | "device" | "register" | "leave", pairing: string, device: string, challenge: string): string {
	return ["pi2-relay-v1", what, pairing, device, challenge].join("\0");
}

/** The longest text message taken: a `join` with its attestation (at most 32 KB of bytes, as base64url) is the longest. */
export const MAX_TEXT = 48 * 1024;
/** The longest binary message taken: a Noise message (at most 65,535 bytes) and a device's id (6.6: "70 KB"). */
export const MAX_BINARY = 70 * 1024;
/** A sealed item: at most 16 KB, and at least HPKE's encapsulated key (65 bytes, an uncompressed point) and a tag. */
export const MAX_ITEM = 16 * 1024;
const MIN_ITEM = 65 + 16;
/**
 * The most ids a `took` names: the most a take hands over, the Mac's 200 items (a phone's is 100 and its state). Some
 * 5 KB as written, far below a text message's 48 KB.
 */
export const MAX_TOOK = MAILBOX.macItems;
/** App Attest makes some 6 KB; the verifier takes no more than this. */
const MAX_ATTESTATION = 32 * 1024;

/** The fixed words a refusal carries, in `{"refused":{"why":…}}` and as a closing socket's reason. */
export type Why =
	| "malformed" // not a message of the protocol, or not one this end may send now
	| "unavailable" // the relay is missing a setting, or something it needs failed
	| "unknown-pairing"
	| "not-listed" // a device whose slot is not listed
	| "signature" // the challenge was not signed with the key on record
	| "update-required" // a build below the minimum for its role
	| "another-mac" // a Mac socket is already connected
	| "limits" // the pairing went past twice a limit, and is closed for an hour
	| "too-many" // too many registrations from one address, or connections waiting to prove themselves
	| "timeout" // nothing proved within ten seconds
	| "window-closed" // no join window open, or it was closed by three refused joins
	| "token" // a join token that is not the window's
	| "attestation" // an App Attest attestation the verifier refused
	| "category" // Apple's validation category, or its absence, is not one this deployment takes
	| "bundle-version" // Apple's bundle version is below the minimum build
	| "attest-key-taken" // the attested key is already tied to another pairing or device
	| "full" // five devices are listed, or three phones joined this window
	| "exists" // a device or an item with that id is already there
	| "unknown-device"
	| "device-key" // addDevice names another device key than the slot joined with
	| "not-joined" // addDevice names no phone that joined this pairing at the relay
	| "mailbox-full"
	| "busy" // past a limit: the socket is closed, and `busy { until }` says when it may come back
	| "removed" // the device's slot was removed by the Mac
	| "left" // the device left
	| "deleted" // the Mac deleted the pairing
	| "replaced" // a newer connection of the same end took its place
	| "window-ended" // a joined phone's window closed before the Mac added it
	| "no-token" // a push for a device that has given no push token
	| "token-dead" // Apple said the device's push token is no longer good: the relay forgot it
	| "push-limit" // past 6.6's pushes an hour for the device or the pairing, until the hour is over
	| "push-later" // Apple asked the relay to slow down, or could not be reached: nothing is sent there for a while
	| "clock"; // a Live Activity push whose `at` is more than a day behind the relay's clock or five minutes ahead (apns.ts)

/**
 * A build, as the end's `CFBundleVersion` or the Mac's build number: up to three numbers with dots between, each of at
 * most nine digits and with no leading zero. scripts/test-iphone-release reads `readBuild`'s rule, and holds the phone's
 * build numbers the upload makes to it (#1183).
 */
export type Build = number[];

export function readBuild(text: unknown): Build | null {
	if (typeof text !== "string" || !/^(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){0,2}$/.test(text)) return null;
	return text.split(".").map(Number);
}

/** Below zero if `a` is an earlier build than `b`; missing parts count as zero, so 12 and 12.0 are the same build. */
export function compareBuilds(a: Build, b: Build): number {
	for (let index = 0; index < Math.max(a.length, b.length); index++) {
		const difference = (a[index] ?? 0) - (b[index] ?? 0);
		if (difference !== 0) return difference;
	}
	return 0;
}

export type Hello = { type: "hello"; role: "mac" | "device"; pairing: string; device: string | null; build: Build };
export type Register = { type: "register"; build: Build; relayKey: string };
export type Proof = { type: "proof"; signature: string };
export type Join = {
	type: "join";
	pairing: string;
	deviceKey: string;
	attestation: Uint8Array<ArrayBuffer>;
	keyId: string;
	keyIdBytes: Uint8Array<ArrayBuffer>;
	token: Uint8Array<ArrayBuffer>;
};
export type OpenJoin = { type: "openJoin"; tokenHash: Uint8Array<ArrayBuffer>; expires: number };
export type AddDevice = { type: "addDevice"; device: string; deviceKey: string; attestKeyId: string };
export type RemoveDevice = { type: "removeDevice"; device: string };
export type State = { type: "state"; device: string; id: string; item: Uint8Array<ArrayBuffer> };
export type Put = { type: "put"; to: string; id: string; item: Uint8Array<ArrayBuffer>; presence: boolean };
/** What a reader has kept of what its takes handed over: the ids of its items, and of its state for a phone. */
export type Took = { type: "took"; ids: string[] };
export type Token = { type: "token"; apns: string; environment: "development" | "production" };
/**
 * A phone leaving (3.6): `signature` over `proofText("leave", …)` with this connection's challenge, which the relay
 * checks; `at` and `notice`, the device key's signature over the leave text for the Mac (docs/remotekit.md, "The leave
 * notice"), which names the Mac's identity key, so the relay cannot check it and passes it on in `left` as it came.
 */
export type Leave = { type: "leave"; signature: string; at: number; notice: string };
/**
 * A device that left, as the Mac is told it, now and in each `ready` until it removes the device (#1085): what the phone
 * gave for the Mac to check.
 */
export type Left = { device: string; at: number; notice: string };
/** The Mac's request for a push to one of its devices (apns.ts): `sealed` is the sealed bytes' base64url, as sent. */
export type Push = { type: "push"; device: string; kind: PushKind; sealed: string; collapse: string | null };
/**
 * The Mac's request for a Live Activity push (apns.ts, "Live Activities"): to the activity `activity` of a device,
 * whose token the phone gave; its numbers only, which cannot be sealed.
 */
export type ActivityPush = { type: "push"; device: string; kind: "activity"; activity: string; event: ActivityEvent; state: ActivityState };
/** A phone's Live Activity push token, for the activity it started under that id; and its taking one back. */
export type ActivityToken = { type: "activityToken"; activity: string; apns: string; environment: "development" | "production" };
export type DropActivity = { type: "dropActivity"; activity: string };
export type Bare = { type: "closeJoin" | "deletePairing" | "take" | "dropToken" };

export type Message =
	| Hello
	| Register
	| Proof
	| Join
	| OpenJoin
	| AddDevice
	| RemoveDevice
	| State
	| Put
	| Took
	| Token
	| Leave
	| Push
	| ActivityPush
	| ActivityToken
	| DropActivity
	| Bare;

type Body = Record<string, unknown>;

/** The message a text holds, or null if it is not exactly one of the protocol's. */
export function readMessage(text: string): Message | null {
	if (text.length > MAX_TEXT || new TextEncoder().encode(text).length > MAX_TEXT) return null;
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	// One way of writing each message: the text JavaScript writes for what it holds. This refuses white space, a key
	// given twice, escapes that need not be, numbers written another way, and a lone surrogate outside `ext` (whose
	// contents are ignored, so are not checked).
	if (JSON.stringify(value) !== text || !isObject(value)) return null;
	const names = Object.keys(value);
	if (names.length !== 1) return null;
	const name = names[0];
	const body = value[name];
	if (!isObject(body)) return null;
	switch (name) {
		case "hello":
			return hello(body);
		case "register":
			return register(body);
		case "proof":
			return exactly(body, ["signature"]) && isSignature(body.signature) ? { type: "proof", signature: body.signature } : null;
		case "join":
			return join(body);
		case "openJoin":
			return openJoin(body);
		case "closeJoin":
		case "deletePairing":
		case "take":
		case "dropToken":
			return exactly(body, []) ? { type: name } : null;
		case "push":
			return body.kind === "activity" ? activityPush(body) : push(body);
		case "activityToken":
			return exactly(body, ["activity", "apns", "environment"]) &&
				isItemId(body.activity) &&
				isApnsToken(body.apns) &&
				(body.environment === "development" || body.environment === "production")
				? { type: "activityToken", activity: body.activity, apns: body.apns, environment: body.environment }
				: null;
		case "dropActivity":
			return exactly(body, ["activity"]) && isItemId(body.activity) ? { type: "dropActivity", activity: body.activity } : null;
		case "addDevice":
			return exactly(body, ["device", "deviceKey", "attestKeyId"]) &&
				isDeviceId(body.device) &&
				isKeyText(body.deviceKey) &&
				isKeyId(body.attestKeyId)
				? { type: "addDevice", device: body.device, deviceKey: body.deviceKey, attestKeyId: body.attestKeyId }
				: null;
		case "removeDevice":
			return exactly(body, ["device"]) && isDeviceId(body.device) ? { type: "removeDevice", device: body.device } : null;
		case "state": {
			if (!exactly(body, ["device", "id", "item"]) || !isDeviceId(body.device) || !isItemId(body.id)) return null;
			const item = readItem(body.item);
			return item === null ? null : { type: "state", device: body.device, id: body.id, item };
		}
		case "put":
			return put(body);
		case "took":
			return took(body);
		case "token":
			return exactly(body, ["apns", "environment"]) &&
				typeof body.apns === "string" &&
				/^(?:[0-9a-f]{2}){32,100}$/.test(body.apns) &&
				(body.environment === "development" || body.environment === "production")
				? { type: "token", apns: body.apns, environment: body.environment }
				: null;
		case "leave":
			// `at` up to the year 2286 (apns.ts's `isTime`), the most RemoteKit's client reads as a time, so that what the relay
			// passes on in `left` is never one the Mac's reader refuses.
			return exactly(body, ["signature", "at", "notice"]) && isSignature(body.signature) && isTime(body.at) && isSignature(body.notice)
				? { type: "leave", signature: body.signature, at: body.at, notice: body.notice }
				: null;
		default:
			return null;
	}
}

function hello(body: Body): Hello | null {
	const keys = ["v", "role", "pairing", "build"];
	if (body.role === "device" && "device" in body) keys.push("device");
	if ("ext" in body) keys.push("ext");
	if (!exactly(body, keys) || body.v !== 1 || !isPairingId(body.pairing)) return null;
	// `ext` is empty today and ignored where it holds what the relay does not know (5.3, decision 23).
	if ("ext" in body && !isObject(body.ext)) return null;
	const build = readBuild(body.build);
	if (build === null || (body.role !== "mac" && body.role !== "device")) return null;
	let device: string | null = null;
	if ("device" in body) {
		if (!isDeviceId(body.device)) return null;
		device = body.device;
	}
	return { type: "hello", role: body.role, pairing: body.pairing, device, build };
}

function register(body: Body): Register | null {
	const keys = ["v", "build", "relayKey"];
	if ("ext" in body) keys.push("ext");
	if (!exactly(body, keys) || body.v !== 1 || !isKeyText(body.relayKey)) return null;
	if ("ext" in body && !isObject(body.ext)) return null;
	const build = readBuild(body.build);
	return build === null ? null : { type: "register", build, relayKey: body.relayKey };
}

function join(body: Body): Join | null {
	if (!exactly(body, ["pairing", "deviceKey", "attestation", "keyId", "token"])) return null;
	if (!isPairingId(body.pairing) || !isKeyText(body.deviceKey) || !isKeyId(body.keyId)) return null;
	if (typeof body.attestation !== "string" || typeof body.token !== "string") return null;
	if (body.attestation.length > Math.ceil((MAX_ATTESTATION * 4) / 3)) return null;
	const attestation = fromBase64url(body.attestation);
	const token = fromBase64url(body.token, 32);
	const keyIdBytes = fromBase64(body.keyId, 32);
	if (attestation === null || attestation.length === 0 || token === null || keyIdBytes === null) return null;
	return {
		type: "join",
		pairing: body.pairing,
		deviceKey: body.deviceKey,
		attestation: new Uint8Array(attestation),
		keyId: body.keyId,
		keyIdBytes: new Uint8Array(keyIdBytes),
		token: new Uint8Array(token),
	};
}

function openJoin(body: Body): OpenJoin | null {
	if (!exactly(body, ["tokenHash", "expires"]) || typeof body.tokenHash !== "string") return null;
	const tokenHash = fromBase64url(body.tokenHash, 32);
	if (tokenHash === null || !Number.isSafeInteger(body.expires) || (body.expires as number) <= 0) return null;
	return { type: "openJoin", tokenHash: new Uint8Array(tokenHash), expires: body.expires as number };
}

function put(body: Body): Put | null {
	const keys = ["to", "id", "item"];
	if ("presence" in body) keys.push("presence");
	if (!exactly(body, keys) || !isItemId(body.id)) return null;
	if (body.to !== "mac" && !isDeviceId(body.to)) return null;
	if ("presence" in body && body.presence !== true) return null;
	const item = readItem(body.item);
	if (item === null) return null;
	return { type: "put", to: body.to as string, id: body.id, item, presence: body.presence === true };
}

/**
 * `took { ids }` (#806): ids rather than "everything through this one", so that what is deleted is exactly what the
 * reader names, whatever came into the mailbox since, whatever order the relay keeps, and a phone's state with its own
 * id beside its items. From one id to `MAX_TOOK`, each an item's id, none twice.
 */
function took(body: Body): Took | null {
	if (!exactly(body, ["ids"]) || !Array.isArray(body.ids)) return null;
	const ids: unknown[] = body.ids;
	if (ids.length === 0 || ids.length > MAX_TOOK || !ids.every(isItemId) || new Set(ids).size !== ids.length) return null;
	return { type: "took", ids: ids as string[] };
}

/**
 * A push (apns.ts): `sealed` is a sealed item as `put` takes one (HPKE's encapsulated key first), padded to one of
 * `SEALED_SIZES` (696, 1,464 or 3,000 bytes), so that the payload it goes into fits Apple's 4 KB and its size says no
 * more than its class; kept as the text it came in, which is the one way of writing those bytes. `collapse`, an alert's only, is 32 bytes (7: an HMAC of the item's id with a key of the
 * pairing), which the relay passes to Apple as `apns-collapse-id` and cannot read either.
 */
function push(body: Body): Push | null {
	const keys = ["device", "kind", "sealed"];
	if ("collapse" in body) keys.push("collapse");
	if (!exactly(body, keys) || !isDeviceId(body.device) || (body.kind !== "alert" && body.kind !== "background")) return null;
	let collapse: string | null = null;
	if ("collapse" in body) {
		if (body.kind !== "alert" || typeof body.collapse !== "string" || fromBase64url(body.collapse, 32) === null) return null;
		collapse = body.collapse;
	}
	if (typeof body.sealed !== "string" || body.sealed.length > Math.ceil((MAX_SEALED * 4) / 3)) return null;
	const sealed = fromBase64url(body.sealed);
	if (sealed === null || !SEALED_SIZES.includes(sealed.length) || sealed[0] !== 0x04) return null;
	return { type: "push", device: body.device, kind: body.kind, sealed: body.sealed, collapse };
}

/**
 * A Live Activity push (apns.ts, "Live Activities"): the activity's id (16 bytes, as the phone gave it with its token),
 * `update` or `end`, and the four numbers, each held to its shape, exactly these members and nothing more.
 */
function activityPush(body: Body): ActivityPush | null {
	if (!exactly(body, ["device", "kind", "activity", "event", "state"]) || !isDeviceId(body.device) || !isItemId(body.activity)) return null;
	if (body.event !== "update" && body.event !== "end") return null;
	const state = body.state;
	if (!isObject(state) || !exactly(state, ["working", "needs", "finished", "at"])) return null;
	if (!isCount(state.working) || !isCount(state.needs) || !isCount(state.finished) || !isTime(state.at)) return null;
	return {
		type: "push",
		device: body.device,
		kind: "activity",
		activity: body.activity,
		event: body.event,
		state: { working: state.working, needs: state.needs, finished: state.finished, at: state.at },
	};
}

/** A push token, as hexadecimal text: a device's (32 bytes) or a Live Activity's (longer); Apple's own size may change. */
function isApnsToken(value: unknown): value is string {
	return typeof value === "string" && /^(?:[0-9a-f]{2}){32,100}$/.test(value);
}

function readItem(text: unknown): Uint8Array<ArrayBuffer> | null {
	if (typeof text !== "string" || text.length > Math.ceil((MAX_ITEM * 4) / 3)) return null;
	const item = fromBase64url(text);
	// HPKE's encapsulated key comes first, an uncompressed P-256 point (docs/remotekit.md, "Sealed items").
	if (item === null || item.length < MIN_ITEM || item.length > MAX_ITEM || item[0] !== 0x04) return null;
	return new Uint8Array(item);
}

function isObject(value: unknown): value is Body {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `body` has exactly these members. */
function exactly(body: Body, keys: string[]): boolean {
	const names = Object.keys(body);
	return names.length === keys.length && names.every((name) => keys.includes(name));
}

/** A pairing's id: 16 bytes, base64url. */
export function isPairingId(value: unknown): value is string {
	return typeof value === "string" && fromBase64url(value, 16) !== null;
}

/** A device's id: "dev_" and 16 bytes, base64url; also its slot (docs/iphone.md 3.2). */
export function isDeviceId(value: unknown): value is string {
	return typeof value === "string" && value.startsWith("dev_") && fromBase64url(value.slice(4), 16) !== null;
}

/** A device's id as the 16 bytes in front of a binary message (5.3). */
export function deviceIdBytes(device: string): Uint8Array {
	return fromBase64url(device.slice(4), 16)!;
}

function isItemId(value: unknown): value is string {
	return typeof value === "string" && fromBase64url(value, 16) !== null;
}

function isKeyText(value: unknown): value is string {
	return typeof value === "string" && publicKeyBytes(value) !== null;
}

/** An App Attest key's id as `DCAppAttestService` gives it: 32 bytes in standard base64. */
function isKeyId(value: unknown): value is string {
	return typeof value === "string" && fromBase64(value, 32) !== null;
}

function isSignature(value: unknown): value is string {
	return typeof value === "string" && fromBase64url(value, 64) !== null;
}
