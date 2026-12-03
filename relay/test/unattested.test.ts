// The test copy's door (#681, docs/iphone.md 10): `POST /test-copy/list`, with which the relay `scripts/test-copy start
// --remote` runs lists a phone the simulator paired, which joined no window since the simulator has no App Attest. It is
// in the protocol test's Worker (test/protocol/worker.ts) alone, behind `LIST_UNATTESTED=on`, which only test-copy
// gives on its command line. Here: the deployed relay's Worker and objects have no such route or method, no deployment's
// configuration names the switch, and the test Worker without it, or with it but asked by a web page, lists nothing.
// What the door does with the switch on needs the test Worker's own objects, which these tests do not run: the copy's
// real run shows it (docs/development.md, "Trying the phone against a copy").

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Pairing as RelayPairing } from "../src/pairing.ts";
import launcher from "../../scripts/test-copy-relay.mjs?raw";
import relayWrangler from "../wrangler.jsonc?raw";
import testWorker, { listingUnattested } from "./protocol/worker.ts";
import protocolWrangler from "./protocol/wrangler.jsonc?raw";
import { worker } from "./helpers.ts";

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
		expect(protocolWrangler).toContain('"main": "worker.ts"');
		expect(protocolWrangler).not.toContain("LIST_UNATTESTED");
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
