// The test copy's door (#681, docs/iphone.md 10): `POST /test-copy/list`, with which the relay `scripts/test-copy start
// --remote` runs lists a phone the simulator paired, which joined no window since the simulator has no App Attest. It is
// in the protocol test's Worker (test/protocol/worker.ts) alone, behind `LIST_UNATTESTED=on`, which only test-copy
// gives on its command line. Here: the deployed relay's Worker and objects have no such route or method, no deployment's
// configuration names the switch, and the test Worker without it, or with it but asked by a web page or with a body
// past its size, lists nothing. What the door does with the switch on is run against the relay's own pairing object
// (#1307): the door reads and writes that object's private fields, so a field renamed in src/pairing.ts fails here,
// not only in the copy's real run (docs/development.md, "Trying the phone against a copy"). The push stand-in's
// routes, which the copy's relay keeps up too, refuse a web page as the door does.

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { base64url, random } from "../src/bytes.ts";
import { Pairing as RelayPairing } from "../src/pairing.ts";
import launcher from "../../scripts/test-copy-relay.mjs?raw";
import relayWrangler from "../wrangler.jsonc?raw";
import * as protocolWorker from "./protocol/worker.ts";
import testWorker, { listingUnattested, Pairing as TestPairing } from "./protocol/worker.ts";
import protocolWrangler from "./protocol/wrangler.jsonc?raw";
import { addPhone, connect, macHello, newDeviceId, newKey, pairingObject, phoneHello, register, worker } from "./helpers.ts";

const route = "https://relay.test/test-copy/list";
const asked = (headers: Record<string, string> = { "Content-Type": "application/json" }) =>
	new Request(route, { method: "POST", headers, body: JSON.stringify({ pairing: "AAAAAAAAAAAAAAAAAAAAAA", device: "dev_AAAAAAAAAAAAAAAAAAAAAA", deviceKey: "x" }) });

describe("the test copy's door to listing a phone that joined no window", () => {
	it("is not in the deployed relay: its Worker answers the route 404, and its pairing object has no such method", async () => {
		expect((await worker.fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status).toBe(404);
		expect("listUnattested" in RelayPairing.prototype).toBe(false);
	});

	it("is named by no deployment's configuration", () => {
		expect(relayWrangler).not.toContain("LIST_UNATTESTED");
	});

	it("is switched on by test-copy's launcher alone, for this Worker, and asked at its route", () => {
		// scripts/test-copy-relay.mjs starts the copy's relay with this Worker's configuration and the switch, and lists a
		// phone at the route; this Worker is that configuration's main module.
		expect(launcher).toContain("'--config', 'test/protocol/wrangler.jsonc'");
		expect(launcher).toContain("'LIST_UNATTESTED:on',");
		expect(launcher).toContain("/test-copy/list");
		expect(launcher).toContain("'--ip', HOST");
		expect(launcher).toContain("const HOST = '127.0.0.1';");
		// And Wrangler is given an empty file for --env-file, so that no .env file of relay/ is read (#1307).
		expect(launcher).toContain("'--env-file', noEnvFile");
		expect(protocolWrangler).toContain('"main": "worker.ts"');
		expect(protocolWrangler).not.toContain("LIST_UNATTESTED");
	});

	it("is in a Worker whose module exports only what workerd takes from a main module: handlers and classes", () => {
		// Anything else (a number, a string) and workerd refuses to start it, so the copy's relay would not run.
		for (const [name, value] of Object.entries(protocolWorker)) {
			expect(typeof value === "function" || (name === "default" && typeof (value as { fetch?: unknown }).fetch === "function"), name).toBe(true);
		}
	});

	it("stays shut in the test Worker unless the switch is exactly on", async () => {
		for (const value of [undefined, "", "off", "On", "on ", "1", "true"]) {
			const given = { ...env, LIST_UNATTESTED: value } as typeof env;
			expect(listingUnattested(given)).toBe(false);
			expect((await testWorker.fetch(asked(), given)).status, `LIST_UNATTESTED=${value}`).toBe(404);
		}
		expect(listingUnattested({ ...env, LIST_UNATTESTED: "on" } as typeof env)).toBe(true);
	});

	it("with the switch on, refuses a web page and anything but JSON before it reaches a pairing", async () => {
		const on = { ...env, LIST_UNATTESTED: "on" } as typeof env;
		expect((await testWorker.fetch(asked({ "Content-Type": "application/json", Origin: "https://example.com" }), on)).status).toBe(403);
		expect((await testWorker.fetch(asked({ "Content-Type": "text/plain" }), on)).status).toBe(403);
		expect((await testWorker.fetch(asked({}), on)).status).toBe(403);
		const notJSON = new Request(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: "not json" });
		expect((await testWorker.fetch(notJSON, on)).status).toBe(400);
		const noPairing = new Request(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pairing: "../x", device: "d", deviceKey: "k" }) });
		expect((await testWorker.fetch(noPairing, on)).status).toBe(400);
		// Only POST: a GET goes on to the relay's own Worker, which answers it 404.
		expect((await testWorker.fetch(new Request(route), on)).status).toBe(404);
	});
});

/** The door's cap on a body, `MOST_LIST_BODY` in the test Worker, which cannot export it (its main module's exports are handlers). */
const MOST_LIST_BODY = 4096;

describe("the door's body", () => {
	const on = { ...env, LIST_UNATTESTED: "on" } as typeof env;
	/** A body of exactly `size` bytes: a request whose pairing is malformed, padded with spaces, which JSON allows. */
	const sized = (size: number) => {
		const text = JSON.stringify({ pairing: "../x", device: "d", deviceKey: "k" });
		return text + " ".repeat(size - text.length);
	};
	/** The same bytes as a stream, which gives the request no Content-Length. */
	const streamed = (text: string) =>
		new ReadableStream<Uint8Array>({
			start(controller) {
				const bytes = new TextEncoder().encode(text);
				for (let at = 0; at < bytes.length; at += 1000) controller.enqueue(bytes.slice(at, at + 1000));
				controller.close();
			},
		});
	const post = (body: BodyInit, headers: Record<string, string> = {}) =>
		testWorker.fetch(new Request(route, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body }), on);

	it("is a few kilobytes at most, many times what a real request needs", async () => {
		const real = JSON.stringify({ pairing: base64url(random(16)), device: newDeviceId(), deviceKey: (await newKey()).publicKey });
		expect(real.length).toBeLessThan(300);
		expect(MOST_LIST_BODY / real.length).toBeGreaterThan(10);
	});

	it("is read up to its cap, and refused one byte past it, with a Content-Length or without one", async () => {
		expect((await post(sized(MOST_LIST_BODY))).status).toBe(400);
		expect((await post(sized(MOST_LIST_BODY + 1))).status).toBe(413);
		expect((await post(streamed(sized(MOST_LIST_BODY)))).status).toBe(400);
		expect((await post(streamed(sized(MOST_LIST_BODY + 1)))).status).toBe(413);
		expect((await post(streamed(sized(10 * 1024 * 1024)))).status).toBe(413);
	});

	it("is refused by a Content-Length past its cap, or one that is not a length, before it is read", async () => {
		for (const length of [String(MOST_LIST_BODY + 1), "99999999999", "-1", "1e3", ""]) {
			const request = new Request(route, { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": length }, body: streamed("{}") });
			expect((await testWorker.fetch(request, on)).status, `Content-Length: ${length}`).toBe(413);
		}
	});

	it("is refused as malformed when it is not UTF-8", async () => {
		expect((await post(new Uint8Array([0x7b, 0xff, 0x7d]))).status).toBe(400);
	});
});

describe("the push stand-in's routes, which the copy's relay keeps up as long as it runs", () => {
	const on = { ...env, PUSH_STAND_IN: "on" } as typeof env;

	it("refuse a web page (an Origin), as the door does", async () => {
		const page = { Origin: "https://example.com" };
		expect((await testWorker.fetch(new Request("https://relay.test/pushes", { headers: page }), on)).status).toBe(403);
		expect((await testWorker.fetch(new Request("https://relay.test/pushes/hold", { method: "POST", headers: page }), on)).status).toBe(403);
		expect((await testWorker.fetch(new Request("https://relay.test/pushes/release", { method: "POST", headers: page }), on)).status).toBe(403);
		expect((await testWorker.fetch(new Request("https://relay.test/pushes", { headers: { Origin: "null" } }), on)).status).toBe(403);
	});

	it("answer what is not a web page, and are not there with the switch off", async () => {
		const pushes = await testWorker.fetch(new Request("https://relay.test/pushes"), on);
		expect(pushes.status).toBe(200);
		expect(await pushes.json()).toEqual([]);
		expect((await testWorker.fetch(new Request("https://relay.test/pushes"), env)).status).toBe(404);
	});
});

/**
 * The door's `listUnattested`, run on the relay's own pairing object (src/pairing.ts) as the test Worker's subclass runs
 * it, with the switch on (or off): what it answers. The object is the relay's, its fields and steps as they are there;
 * only the method is the door's, and the object's settings have the switch for the call.
 */
async function listAtRelay(pairing: string, device: string, deviceKey: string, switchOn = true): Promise<string> {
	return runInDurableObject(pairingObject(pairing), async (instance: RelayPairing) => {
		const object = instance as unknown as { env: typeof env };
		const before = object.env;
		object.env = { ...before, LIST_UNATTESTED: switchOn ? "on" : "off" } as typeof env;
		try {
			const listUnattested = TestPairing.prototype.listUnattested as (this: RelayPairing, device: string, deviceKey: string) => Promise<string>;
			return await listUnattested.call(instance, device, deviceKey);
		} finally {
			object.env = before;
		}
	});
}

/** The devices the relay's pairing object holds, as it keeps them: its private field, read for the comparison. */
async function devicesAtRelay(pairing: string): Promise<Record<string, Record<string, unknown>>> {
	return runInDurableObject(pairingObject(pairing), async (instance: RelayPairing) => (instance as unknown as { devices: Record<string, Record<string, unknown>> }).devices);
}

describe("the door, on the relay's own pairing object", () => {
	it("lists a phone the relay then takes as one that joined: the Mac told, the phone let in, the pairing no longer pending", async () => {
		const mac = await register();
		const key = await newKey();
		const device = newDeviceId();
		expect(await listAtRelay(mac.pairing, device, key.publicKey)).toBe("ok");
		// The Mac's socket is closed, so that its next ready names the phone.
		expect(await mac.client.next()).toEqual({ closed: 1012, reason: "listed" });
		const again = await macHello(mac);
		expect(again.ready).toMatchObject({ devices: [{ device, online: false }], pending: false });

		const phone = { device, key, attestKeyId: "", relayKeyId: "" };
		const connected = await phoneHello(mac.pairing, phone);
		expect(connected.ready).toEqual({ mac: true, mail: 0 });
		expect(await again.client.json()).toEqual({ online: { device } });

		// And the Mac removes it as it removes any phone: from then on it is refused.
		again.client.send({ removeDevice: { device } });
		await connected.client.refused("removed");
		expect(await again.client.json()).toEqual({ ok: { what: "removeDevice" } });
		const after = await connect(mac.pairing);
		after.send({ hello: { v: 1, role: "device", pairing: mac.pairing, device, build: "3" } });
		await after.refused("not-listed");
	});

	it("keeps a device as the relay's own addDevice keeps one, field for field", async () => {
		const mac = await register();
		const joined = await addPhone(mac);
		const device = newDeviceId();
		expect(await listAtRelay(mac.pairing, device, (await newKey()).publicKey)).toBe("ok");
		const devices = await devicesAtRelay(mac.pairing);
		expect(Object.keys(devices[device]).sort()).toEqual(Object.keys(devices[joined.device]).sort());
		expect(devices[device]).toMatchObject({ listed: true, attestKeyIds: [], macKeyId: null, token: null });
	});

	it("answers as the relay would: no pairing, a malformed device, one listed already, a key in use, a full pairing, the switch off", async () => {
		expect(await listAtRelay(base64url(random(16)), newDeviceId(), (await newKey()).publicKey)).toBe("unknown-pairing");
		const mac = await register();
		const key = await newKey();
		const device = newDeviceId();
		expect(await listAtRelay(mac.pairing, device, key.publicKey, false)).toBe("unavailable");
		expect(await listAtRelay(mac.pairing, "not-a-device", key.publicKey)).toBe("malformed");
		expect(await listAtRelay(mac.pairing, device, "not-a-key")).toBe("malformed");
		expect(await listAtRelay(mac.pairing, device, key.publicKey)).toBe("ok");
		expect(await listAtRelay(mac.pairing, device, key.publicKey)).toBe("ok");
		expect(await listAtRelay(mac.pairing, device, (await newKey()).publicKey)).toBe("exists");
		expect(await listAtRelay(mac.pairing, newDeviceId(), key.publicKey)).toBe("device-key");
		for (let listed = 1; listed < 5; listed += 1) expect(await listAtRelay(mac.pairing, newDeviceId(), (await newKey()).publicKey)).toBe("ok");
		expect(await listAtRelay(mac.pairing, newDeviceId(), (await newKey()).publicKey)).toBe("full");
		expect(Object.keys(await devicesAtRelay(mac.pairing))).toHaveLength(5);
	});
});
