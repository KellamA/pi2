// The relay as the protocol test runs it (docs/iphone.md 10, #678): the relay's own Worker and objects, unchanged but
// for one thing, App Attest's verifier, which a test on a computer cannot pass with a real attestation (it is made only
// by a phone, and Apple's sample is checked only at its own date). In its place, a stand-in that takes exactly the
// client data hash the relay worked out followed by the key id, and nothing else: so the test still shows that the
// Swift client sends the join's client data hash the relay expects (`PairingSecrets.joinClientDataHash`), byte for byte.
//
// Run only by scripts/relay-protocol-test, through scripts/isolated.mjs, on 127.0.0.1, with wrangler.jsonc beside this
// file. Nothing deploys it: the relay's own wrangler.jsonc names src/index.ts, and check-bundle reads that. It also
// answers /redirect with a redirect to /v1, for the check that the client follows none.
//
// With `PUSH_STAND_IN` set to `on` (`scripts/relay-protocol-test --remote` sets it, #935), its pairings push through the
// stand-in for Apple's service (../apns.ts) in place of the push key, which this relay has none of: nothing is sent
// anywhere. Then `GET /pushes` gives what the stand-in took, in order (its environment, token, headers and payload,
// exactly as posted), and `POST /pushes/hold` holds Apple's answer to the next push until `POST /pushes/release`, or
// until the relay gives it up (10 seconds), so that pi2-remote-helper-check can revoke a device while its push waits.
// Without it, as `pi2-relay-check --relay` runs, a push is answered `unavailable`, as by a relay with no push key, and
// those paths are the relay's own.
//
// With `LIST_UNATTESTED` set to `on` (`scripts/test-copy start --remote` sets it for the copy's own relay, and nothing
// else does, #681), `POST /test-copy/list` lists a phone the simulator paired with a throwaway copy, which joined no
// window: the simulator has no App Attest, so it never sends a join (iphone/Sources/Keys/AppAttest.swift), and pi²
// Remote does not send `addDevice` for a device with no App Attest key id (RelayEnd.paired). The relay's own code has
// no such door: a deployed relay lists only a phone that joined with an attestation it checked, and refuses any other
// `not-joined` (relay/test/join.test.ts); `test/unattested.test.ts` holds the deployed Worker, and this one with the
// switch off, to answering the route 404.

import { apnsFor } from "../../src/apns.ts";
import type { AppAttestExpected, AppAttestResult } from "../../src/attest.ts";
import { concat, same } from "../../src/bytes.ts";
import { isPublicKey } from "../../src/crypto.ts";
import worker, { Address, AttestKey, Pairing as RelayPairing } from "../../src/index.ts";
import { isDeviceId, isPairingId } from "../../src/protocol.ts";
import type { Env } from "../../src/settings.ts";
import { ApnsStandIn } from "../apns.ts";

/** The test's own switches, given on the command line, never among the relay's settings. */
type TestEnv = Env & { PUSH_STAND_IN?: string; LIST_UNATTESTED?: string };

const apple = new ApnsStandIn();
/** Whether a push's answer is held (`/pushes/hold`), and released. A flag read in the held answer's own request. */
let held = { released: true };

function standingIn(env: Env): boolean {
	return (env as TestEnv).PUSH_STAND_IN === "on";
}

/** Whether this relay lists a phone that joined no window (`/test-copy/list`): only with `LIST_UNATTESTED` exactly `on`. */
export function listingUnattested(env: Env): boolean {
	return (env as TestEnv).LIST_UNATTESTED === "on";
}

/**
 * The most bytes the door reads of a request's body (#1307). A real one, `{ pairing, device, deviceKey }`, is about 200:
 * a pairing id and a device id of 22 characters each, and a P-256 key's SPKI in base64url (122). Anything longer is
 * refused unread past this, so a request cannot have the relay hold a body of any size. Not exported: workerd takes
 * every export of a Worker's main module but a function for a handler, and refuses to start (test/unattested.test.ts
 * holds the door to this number at its edge).
 */
const MOST_LIST_BODY = 4096;

/** Most phones a pairing lists, as the relay's own `MAX_DEVICES`. */
const MOST_LISTED = 5;

/** What of the relay's pairing object the door reads and writes: its own fields and steps, private in its class. */
type Inner = {
	meta: { pendingUntil: number | null } | null;
	devices: Record<string, { key: string; listed: boolean; attestKeyIds: string[]; macKeyId: string | null; token: null | object }>;
	save(): Promise<void>;
	schedule(): Promise<void>;
	mac(): WebSocket | null;
};

async function standIn(attestation: Uint8Array, expected: AppAttestExpected): Promise<AppAttestResult> {
	if (!same(attestation, concat(expected.clientDataHash, expected.keyId))) throw new Error("not the stand-in's attestation");
	// As an attestation from before iOS 27, with neither of Apple's extensions; the test's settings take `none`.
	return { publicKey: new Uint8Array(65), environment: expected.environments[0], receipt: new Uint8Array(0), validationCategory: null, bundleVersion: null };
}

export class Pairing extends RelayPairing {
	override verify = standIn;
	override apns = (topic: string) => (standingIn(this.env) ? apple.client(topic) : apnsFor(this.env, topic));

	/**
	 * Lists `device` with `deviceKey`, as `addDevice` lists a phone that joined, for a throwaway copy's simulator (#681):
	 * with no App Attest key of the relay's or the Mac's. `ok`, or why not, in the relay's words. The Mac's socket is
	 * closed after, so that its client, which takes notices only of the devices its `ready` named, connects again and is
	 * told of this one.
	 */
	async listUnattested(device: string, deviceKey: string): Promise<string> {
		if (!listingUnattested(this.env)) return "unavailable";
		const self = this as unknown as Inner;
		if (self.meta === null) return "unknown-pairing";
		if (!isDeviceId(device) || !(await isPublicKey(deviceKey))) return "malformed";
		const slot = self.devices[device];
		if (slot !== undefined) return slot.listed && slot.key === deviceKey ? "ok" : "exists";
		const listed = Object.values(self.devices).filter((one) => one.listed);
		if (listed.some((one) => one.key === deviceKey)) return "device-key";
		if (listed.length >= MOST_LISTED) return "full";
		self.devices[device] = { key: deviceKey, listed: true, attestKeyIds: [], macKeyId: null, token: null };
		self.meta.pendingUntil = null;
		await self.save();
		await self.schedule();
		self.mac()?.close(1012, "listed");
		return "ok";
	}
}

/**
 * The body of `request` as text, or null when it is longer than `most` bytes: refused by its `Content-Length` before
 * anything is read, and, with none or a smaller one, read no further than one chunk past `most`.
 */
async function bodyAtMost(request: Request, most: number): Promise<string | null> {
	const length = request.headers.get("Content-Length");
	if (length !== null && !(/^[0-9]+$/.test(length) && Number(length) <= most)) return null;
	if (request.body === null) return "";
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > most) {
			await reader.cancel().catch(() => {});
			return null;
		}
		chunks.push(value);
	}
	return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(concat(...chunks));
}

/**
 * The door's route, with `LIST_UNATTESTED` on; null for any other request. Not from a web page (an `Origin`), only a
 * JSON body, which a page cannot send to another origin without asking first, and no longer than `MOST_LIST_BODY`.
 */
async function listRoute(request: Request, env: Env): Promise<Response | null> {
	if (!listingUnattested(env) || new URL(request.url).pathname !== "/test-copy/list" || request.method !== "POST") return null;
	if (request.headers.has("Origin") || request.headers.get("Content-Type") !== "application/json") return new Response(null, { status: 403 });
	let body: unknown;
	try {
		const text = await bodyAtMost(request, MOST_LIST_BODY);
		if (text === null) return new Response(null, { status: 413 });
		body = JSON.parse(text);
	} catch {
		return Response.json({ why: "malformed" }, { status: 400 });
	}
	const { pairing, device, deviceKey } = (body ?? {}) as Record<string, unknown>;
	if (!isPairingId(pairing) || typeof device !== "string" || typeof deviceKey !== "string") {
		return Response.json({ why: "malformed" }, { status: 400 });
	}
	const stub = env.PAIRINGS.get(env.PAIRINGS.idFromName(pairing)) as unknown as { listUnattested(device: string, deviceKey: string): Promise<string> };
	const why = await stub.listUnattested(device, deviceKey);
	return why === "ok" ? Response.json({ listed: device }) : Response.json({ why }, { status: 409 });
}

/** The stand-in's routes, with `PUSH_STAND_IN` on; null for any other request. Not from a web page (an `Origin`), as the door. */
function pushes(request: Request, env: Env): Response | null {
	if (!standingIn(env) || request.headers.has("Upgrade")) return null;
	const path = new URL(request.url).pathname;
	// A page open in a browser on this Mac could otherwise read the pushes the copy's relay took (GET), or hold Apple's
	// answers (POST, which a page sends to another origin without asking first): the copy's relay keeps these routes up
	// as long as it runs (#1307).
	if ((path === "/pushes" || path === "/pushes/hold" || path === "/pushes/release") && request.headers.has("Origin")) {
		return new Response(null, { status: 403 });
	}
	if (path === "/pushes" && request.method === "GET") {
		return Response.json(apple.pushes.map(({ environment, token, headers, payload }) => ({ environment, token, headers, payload })));
	}
	if (path === "/pushes/hold" && request.method === "POST") {
		const hold = { released: false };
		held = hold;
		// Polled in the push's own request: a promise is not resolved from another request's context.
		apple.answers.push(async (_push, signal) => {
			while (!hold.released && signal?.aborted !== true) await new Promise((wake) => setTimeout(wake, 20));
			return { status: 200 };
		});
		return new Response(null, { status: 204 });
	}
	if (path === "/pushes/release" && request.method === "POST") {
		held.released = true;
		return new Response(null, { status: 204 });
	}
	return null;
}

export { Address, AttestKey };

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const standIn = pushes(request, env);
		if (standIn !== null) return standIn;
		const listed = await listRoute(request, env);
		if (listed !== null) return listed;
		// A redirect to the relay itself, which the client must not follow (#678's security read): followed, the
		// connection would succeed; refused, it ends with the 302.
		if (new URL(request.url).pathname === "/redirect") return new Response(null, { status: 302, headers: { Location: "/v1" } });
		// The client's fixed headers in place of URLSession's own, which would name the system and its locale (#678): a
		// connection without them is answered 400, so every check that connects shows them. A connection with an Origin
		// (a web page's, which the protocol test makes on purpose) goes on to the relay's own 403.
		const upgrade = request.headers.get("Upgrade")?.toLowerCase() === "websocket";
		if (upgrade && !request.headers.has("Origin") && (request.headers.get("User-Agent") !== "pi2-relay-client" || request.headers.get("Accept-Language") !== "*")) {
			return new Response(null, { status: 400 });
		}
		// Cloudflare sets the connecting address, which registrations are counted by; the local runtime may not.
		if (request.headers.has("CF-Connecting-IP")) return worker.fetch(request, env);
		const headers = new Headers(request.headers);
		headers.set("CF-Connecting-IP", "127.0.0.1");
		return worker.fetch(new Request(request, { headers }), env);
	},
} satisfies ExportedHandler<Env>;
