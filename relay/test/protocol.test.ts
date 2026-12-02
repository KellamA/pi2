// The protocol's first steps (docs/iphone.md 5.3, 3.4, 6.6): the Worker's door, hello and register with their
// challenges and builds, a second Mac refused, the ten seconds to prove oneself, and what is read strictly.

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { base64url, random } from "../src/bytes.ts";
import { verifySignature } from "../src/crypto.ts";
import type { Pairing } from "../src/pairing.ts";
import { ADDRESS_HEADER, PAIRING_HEADER, proofText, readMessage, ROUTE_HEADER } from "../src/protocol.ts";
import {
	addPhone,
	Client,
	connect,
	MAC_BUILD,
	macHello,
	newAddress,
	newAttestKeyId,
	newKey,
	openWindow,
	PHONE_BUILD,
	pairingObject,
	phoneHello,
	register,
	sendJoin,
	standInVerifier,
	worker,
} from "./helpers.ts";

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(Date.parse("2026-11-20T12:00:00Z"));
});
afterEach(() => {
	vi.useRealTimers();
});

describe("the Worker", () => {
	it("takes only a WebSocket at /v1, with nothing in its address", async () => {
		expect((await worker.fetch("https://relay.test/")).status).toBe(404);
		expect((await worker.fetch("https://relay.test/v1?pairing=x", { headers: { Upgrade: "websocket" } })).status).toBe(404);
		// The runtime itself refuses a POST that asks for a WebSocket; either way, nothing is opened.
		expect((await worker.fetch("https://relay.test/v1", { method: "POST", headers: { Upgrade: "websocket" } })).status).not.toBe(101);
		expect((await worker.fetch("https://relay.test/v1")).status).toBe(426);
		// With an address, so that only the pairing's id is wrong.
		const response = await worker.fetch("https://relay.test/v1", {
			headers: { Upgrade: "websocket", "Pi2-Pairing": "not an id", "CF-Connecting-IP": newAddress() },
		});
		expect(response.status).toBe(400);
		expect(await response.text()).toBe("");
	});

	it("refuses any request a web page could make: one carrying an Origin", async () => {
		const address = newAddress();
		for (let index = 0; index < 6; index++) {
			const response = await worker.fetch("https://relay.test/v1", {
				headers: { Upgrade: "websocket", "CF-Connecting-IP": address, Origin: "https://example.com" },
			});
			expect(response.status).toBe(403);
		}
		// Nothing was counted against the address: its five registrations an hour are all still there.
		for (let index = 0; index < 5; index++) await register(address);
		const mac = await register();
		const named = await worker.fetch("https://relay.test/v1", { headers: { Upgrade: "websocket", "Pi2-Pairing": mac.pairing, Origin: "null" } });
		expect(named.status).toBe(403);
	});

	it("refuses a registration with no address to count it against", async () => {
		expect((await worker.fetch("https://relay.test/v1", { headers: { Upgrade: "websocket" } })).status).toBe(400);
	});

	it("limits registrations to five an hour and twenty a day from one address", async () => {
		const address = newAddress();
		for (let index = 0; index < 5; index++) await register(address);
		const sixth = await worker.fetch("https://relay.test/v1", { headers: { Upgrade: "websocket", "CF-Connecting-IP": address } });
		expect(sixth.status).toBe(429);
		// Another address is not held back by this one.
		await register(newAddress());
		for (let hour = 1; hour < 4; hour++) {
			vi.setSystemTime(Date.parse("2026-11-20T12:00:00Z") + hour * 60 * 60 * 1000 + 1);
			for (let index = 0; index < 5; index++) await register(address);
		}
		vi.setSystemTime(Date.parse("2026-11-20T16:00:00Z") + 1);
		expect((await worker.fetch("https://relay.test/v1", { headers: { Upgrade: "websocket", "CF-Connecting-IP": address } })).status).toBe(429);
		// The next day, the address's object has another name, and its count starts again.
		vi.setSystemTime(Date.parse("2026-11-21T00:00:01Z"));
		await register(address);
	});
});

describe("register and hello", () => {
	it("registers a pairing for a Mac that signs the challenge with its relay key, then knows it at hello", async () => {
		const mac = await register();
		expect(mac.pairing).toMatch(/^[A-Za-z0-9_-]{22}$/);
		mac.client.close();
		const { ready } = await macHello(mac);
		expect(ready).toEqual({ devices: [], left: [], pending: true, mail: 0 });
	});

	it("gives each registration a pairing of its own", async () => {
		const a = await register();
		const b = await register();
		expect(a.pairing).not.toBe(b.pairing);
	});

	it("refuses a register whose challenge is signed with another key", async () => {
		const key = await newKey();
		const other = await newKey();
		const client = await connect();
		client.send({ register: { v: 1, build: "120", relayKey: key.publicKey } });
		const { challenge } = await client.json();
		expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
		client.send({ proof: { signature: await other.sign(proofText("register", "", "", challenge)) } });
		await client.refused("signature");
	});

	it("refuses a Mac's hello signed with another key, or over another challenge", async () => {
		const mac = await register();
		mac.client.close();
		const client = await connect(mac.pairing);
		client.send({ hello: { v: 1, role: "mac", pairing: mac.pairing, build: "120" } });
		await client.json();
		client.send({ proof: { signature: await mac.key.sign(proofText("mac", mac.pairing, "", base64url(random(32)))) } });
		await client.refused("signature");
	});

	it("gives a fresh challenge each time, and none to a phone whose slot is not listed", async () => {
		const mac = await register();
		const challenges = new Set<string>();
		const client = await connect(mac.pairing);
		client.send({ hello: { v: 1, role: "device", pairing: mac.pairing, device: `dev_${base64url(random(16))}`, build: "3" } });
		await client.refused("not-listed");
		mac.client.close();
		for (let index = 0; index < 3; index++) {
			const client = await connect(mac.pairing);
			client.send({ hello: { v: 1, role: "mac", pairing: mac.pairing, build: "120" } });
			challenges.add((await client.json()).challenge);
			client.close();
		}
		expect(challenges.size).toBe(3);
	});

	it("refuses a hello for a pairing that does not exist, or that names another pairing than it reached", async () => {
		const stranger = base64url(random(16));
		const client = await connect(stranger);
		client.send({ hello: { v: 1, role: "mac", pairing: stranger, build: "120" } });
		await client.refused("unknown-pairing");

		const mac = await register();
		const other = await register();
		const crossed = await connect(mac.pairing);
		crossed.send({ hello: { v: 1, role: "mac", pairing: other.pairing, build: "120" } });
		await crossed.refused("unknown-pairing");
	});

	it("refuses builds below the minimum for each role: update required", async () => {
		const key = await newKey();
		const client = await connect();
		client.send({ register: { v: 1, build: "99.9", relayKey: key.publicKey } });
		await client.refused("update-required");

		const mac = await register();
		const phone = await addPhone(mac);
		const old = await connect(mac.pairing);
		old.send({ hello: { v: 1, role: "mac", pairing: mac.pairing, build: "99" } });
		await old.refused("update-required");
		const oldPhone = await connect(mac.pairing);
		oldPhone.send({ hello: { v: 1, role: "device", pairing: mac.pairing, device: phone.device, build: "0.9" } });
		await oldPhone.refused("update-required");
	});

	it("takes ext and ignores what it holds", async () => {
		const mac = await register();
		mac.client.close();
		const client = await connect(mac.pairing);
		client.send({ hello: { v: 1, role: "mac", pairing: mac.pairing, build: "120", ext: { receipt: "anything" } } });
		expect(Object.keys(await client.json())).toEqual(["challenge"]);
	});
});

describe("a second Mac", () => {
	it("is refused while the Mac's socket is connected, and the connected one is told", async () => {
		const mac = await register();
		const second = await connect(mac.pairing);
		second.send({ hello: { v: 1, role: "mac", pairing: mac.pairing, build: "120" } });
		const { challenge } = await second.json();
		second.send({ proof: { signature: await mac.key.sign(proofText("mac", mac.pairing, "", challenge)) } });
		await second.refused("another-mac");
		expect(await mac.client.json()).toEqual({ anotherMac: {} });
		// The connected Mac is untouched.
		expect(await mac.client.settle()).toEqual([]);
	});

	it("that cannot prove itself is refused without troubling the connected Mac", async () => {
		const mac = await register();
		const impostor = await newKey();
		const second = await connect(mac.pairing);
		second.send({ hello: { v: 1, role: "mac", pairing: mac.pairing, build: "120" } });
		const { challenge } = await second.json();
		second.send({ proof: { signature: await impostor.sign(proofText("mac", mac.pairing, "", challenge)) } });
		await second.refused("signature");
		expect(await mac.client.settle()).toEqual([]);
	});

	it("is refused if it proves itself while another Mac does", async () => {
		const mac = await register();
		mac.client.close();
		const [a, b] = [await connect(mac.pairing), await connect(mac.pairing)];
		a.send({ hello: { v: 1, role: "mac", pairing: mac.pairing, build: "120" } });
		b.send({ hello: { v: 1, role: "mac", pairing: mac.pairing, build: "120" } });
		const [ca, cb] = [(await a.json()).challenge, (await b.json()).challenge];
		a.send({ proof: { signature: await mac.key.sign(proofText("mac", mac.pairing, "", ca)) } });
		expect(Object.keys(await a.json())).toEqual(["ready"]);
		b.send({ proof: { signature: await mac.key.sign(proofText("mac", mac.pairing, "", cb)) } });
		await b.refused("another-mac");
		expect(await a.json()).toEqual({ anotherMac: {} });
	});

	it("takes the place of a Mac socket not heard from in 90 seconds, which is closed", async () => {
		const mac = await register();
		vi.setSystemTime(Date.now() + 91 * 1000);
		const { client, ready } = await macHello(mac);
		expect(ready.pending).toBe(true);
		await mac.client.refused("replaced");
		expect(await client.settle()).toEqual([]);
	});
});

describe("proving within ten seconds", () => {
	it("closes a socket that has not proved itself, and only that one", async () => {
		const mac = await register();
		const idle = await connect(mac.pairing);
		const challenged = await connect(mac.pairing);
		challenged.send({ hello: { v: 1, role: "mac", pairing: mac.pairing, build: "120" } });
		await challenged.json();
		vi.setSystemTime(Date.now() + 10 * 1000);
		await runDurableObjectAlarm(pairingObject(mac.pairing));
		await idle.refused("timeout");
		await challenged.refused("timeout");
		expect(await mac.client.settle()).toEqual([]);
	});

	it("never closes a socket proving itself to make room: a phone mid-handshake outlasts 64 bare connections (#1085)", async () => {
		const mac = await register();
		const phone = await addPhone(mac);
		const proving = await connect(mac.pairing);
		proving.send({ hello: { v: 1, role: "device", pairing: mac.pairing, device: phone.device, build: "3" } });
		const { challenge } = await proving.json();
		// Someone who knows the pairing's id opens connections that send nothing, each from another address.
		const bare = [];
		for (let index = 0; index < 63; index++) {
			vi.setSystemTime(Date.now() + 1);
			bare.push(await connect(mac.pairing));
		}
		// 64 wait, none past the five seconds for its first message: the newcomer is refused, not the oldest closed.
		const newcomer = await connect(mac.pairing);
		await newcomer.refused("too-many");
		proving.send({ proof: { signature: await phone.key.sign(proofText("device", mac.pairing, phone.device, challenge)) } });
		expect(await proving.json()).toEqual({ ready: { mac: true, mail: 0 } });
		expect(await mac.client.json()).toEqual({ online: { device: phone.device } });
		// The bare ones still wait: refusing the newcomer closed none of them.
		bare[0].send({ hello: { v: 1, role: "mac", pairing: mac.pairing, build: "120" } });
		expect(Object.keys(await bare[0].json())).toEqual(["challenge"]);
	});

	it("makes room only by closing sockets that said nothing for five seconds, the oldest first (#1085)", async () => {
		const mac = await register();
		const challenged = [];
		for (let index = 0; index < 32; index++) {
			const client = await connect(mac.pairing);
			client.send({ hello: { v: 1, role: "mac", pairing: mac.pairing, build: "120" } });
			await client.json();
			challenged.push(client);
		}
		const bare = [];
		for (let index = 0; index < 32; index++) {
			vi.setSystemTime(Date.now() + 1);
			bare.push(await connect(mac.pairing));
		}
		vi.setSystemTime(Date.now() + 5 * 1000 - 31);
		// The first bare one has said nothing for five seconds; the second not yet.
		const first = await connect(mac.pairing);
		await bare[0].refused("timeout");
		first.send({ hello: { v: 1, role: "mac", pairing: mac.pairing, build: "120" } });
		expect(Object.keys(await first.json())).toEqual(["challenge"]);
		const second = await connect(mac.pairing);
		await second.refused("too-many");
		// The challenged ones, older than any, were never candidates.
		for (const client of [challenged[0], challenged[31]]) {
			client.send({ proof: { signature: await mac.key.sign(proofText("mac", mac.pairing, "", "x".repeat(43))) } });
			await client.refused("signature");
		}
		// Nor the bare ones younger than five seconds: still open, to be refused for what they say.
		bare[1].send({ proof: { signature: "x" } });
		await bare[1].refused("malformed");
		expect(await mac.client.settle()).toEqual([]);
	});

	it("keeps eight waiting from one address at most, whatever a client says its address is (#1140)", async () => {
		const mac = await register();
		// From another address, said nothing, older than any below.
		const elsewhere = await connect(mac.pairing);
		const address = newAddress();
		// A client's own Pi2-Address is not the Worker's: each of these names another, and all count as the one address.
		const from = async (said: string) => {
			const headers = { Upgrade: "websocket", "CF-Connecting-IP": address, "Pi2-Pairing": mac.pairing, "Pi2-Address": said };
			const response = await worker.fetch("https://relay.test/v1", { headers });
			expect(response.status).toBe(101);
			return new Client(response.webSocket!);
		};
		const held = [];
		for (let index = 0; index < 8; index++) {
			vi.setSystemTime(Date.now() + 1);
			held.push(await from(`address ${index}`));
		}
		await (await from("another address")).refused("too-many");
		await (await connect(mac.pairing, address)).refused("too-many");
		// Another address is taken: nine wait in all, far from the pairing's 64.
		const other = await connect(mac.pairing);
		other.send({ hello: { v: 1, role: "mac", pairing: mac.pairing, build: "120" } });
		expect(Object.keys(await other.json())).toEqual(["challenge"]);
		// Five seconds on, the address's oldest that said nothing gives its place to the address's newcomer; the older one
		// from elsewhere is no candidate, since it is not that address's.
		vi.setSystemTime(Date.now() + 5 * 1000);
		const later = await connect(mac.pairing, address);
		await held[0].refused("timeout");
		later.send({ hello: { v: 1, role: "mac", pairing: mac.pairing, build: "120" } });
		expect(Object.keys(await later.json())).toEqual(["challenge"]);
		elsewhere.send({ proof: { signature: "x" } });
		await elsewhere.refused("malformed");
		expect(await mac.client.settle()).toEqual([]);
	});

	it("counts an IPv6 address's waiting sockets by its /48, all its /64s together (#1140)", async () => {
		const mac = await register();
		const block = `2001:db8:${(Date.now() % 65_000).toString(16)}`;
		for (let index = 0; index < 8; index++) await connect(mac.pairing, `${block}:${index.toString(16)}::1`);
		await (await connect(mac.pairing, `${block}:ff::1`)).refused("too-many");
		const other = await connect(mac.pairing, `2001:db9:1:1::1`);
		other.send({ hello: { v: 1, role: "mac", pairing: mac.pairing, build: "120" } });
		expect(Object.keys(await other.json())).toEqual(["challenge"]);
	});

	it("gives a household's every end a place from one address at once: the Mac, five phones and one joining (#1140)", async () => {
		const mac = await register();
		const phones = [];
		for (let index = 0; index < 5; index++) phones.push(await addPhone(mac));
		await standInVerifier(mac.pairing);
		const token = await openWindow(mac);
		mac.client.close();
		const home = newAddress();
		// Each says its hello and is challenged before any proves itself: seven wait at once from the one address.
		const hello = async (said: object) => {
			const client = await connect(mac.pairing, home);
			client.send({ hello: { v: 1, pairing: mac.pairing, ...said } });
			return { client, challenge: (await client.json()).challenge as string };
		};
		const macEnd = await hello({ role: "mac", build: "120" });
		const phoneEnds = [];
		for (const phone of phones) phoneEnds.push(await hello({ role: "device", device: phone.device, build: "3" }));
		const joiningEnd = await hello({ role: "device", build: "3" });
		macEnd.client.send({ proof: { signature: await mac.key.sign(proofText("mac", mac.pairing, "", macEnd.challenge)) } });
		expect(Object.keys(await macEnd.client.json())).toEqual(["ready"]);
		for (const [index, phone] of phones.entries()) {
			const end = phoneEnds[index];
			end.client.send({ proof: { signature: await phone.key.sign(proofText("device", mac.pairing, phone.device, end.challenge)) } });
			expect(await end.client.json()).toEqual({ ready: { mac: true, mail: 0 } });
		}
		const joining = { client: joiningEnd.client, challenge: joiningEnd.challenge, key: await newKey(), keyId: newAttestKeyId() };
		sendJoin(mac.pairing, joining, token);
		expect(Object.keys((await joining.client.json()).joined)).toEqual(["device"]);
	});

	it("takes no Mac's proof for a pairing deleted while its signature was checked (#1085)", async () => {
		const mac = await register();
		mac.client.close();
		const client = await connect(mac.pairing);
		client.send({ hello: { v: 1, role: "mac", pairing: mac.pairing, build: "120" } });
		const { challenge } = await client.json();
		const signature = await mac.key.sign(proofText("mac", mac.pairing, "", challenge));
		// The proof is taken in hand, and the pairing deleted while its signature is checked, which waits on the runtime.
		type Inside = { prove(ws: WebSocket, attachment: unknown, signature: string, now: number): Promise<void>; deletePairing(): Promise<void> };
		const outcome = await runInDurableObject(pairingObject(mac.pairing), async (instance: Pairing, state) => {
			const inside = instance as unknown as Inside;
			const [ws] = state.getWebSockets().filter((socket) => (socket.deserializeAttachment() as { kind?: string } | null)?.kind === "mac?");
			const proving = inside.prove(ws, ws.deserializeAttachment(), signature, Date.now());
			await inside.deletePairing();
			return proving.then(
				() => "done",
				(error: unknown) => `threw: ${error}`,
			);
		});
		expect(outcome).toBe("done");
		await client.refused("deleted");
	});

	// #1253's read asked whether a socket can close, or anything else come in, while `prove` waits on a signature's check,
	// as one could while a join waited on its attestation. Under workerd it cannot: Web Crypto answers without giving the
	// runtime a turn, and an event (a message, a close, the alarm) is delivered only on a turn. Should that change, this fails,
	// and `prove` wants the join's check of its socket after the wait.
	it("lets nothing in while a proof's signature is checked: the check never gives the runtime a turn (#1254)", async () => {
		const mac = await register();
		mac.client.close();

		// In the object: a timer due before the check has not run when the check answers, whatever it answers; a real wait
		// lets it run, so the probe does see a turn.
		const turns = await runInDurableObject(pairingObject(mac.pairing), async () => {
			const key = await newKey();
			const signature = await key.sign("a text");
			let ran = 0;
			setTimeout(() => (ran += 1), 0);
			const seen: [boolean, number][] = [];
			for (const [publicKey, signed, text] of [
				[key.publicKey, signature, "a text"],
				[key.publicKey, signature, "another text"],
				["not a key", signature, "a text"],
				[key.publicKey, "not a signature", "a text"],
			]) {
				seen.push([await verifySignature(publicKey, signed, text), ran]);
			}
			await new Promise((wake) => setTimeout(wake, 0));
			return { seen, after: ran };
		});
		expect(turns).toEqual({
			seen: [
				[true, 0],
				[false, 0],
				[false, 0],
				[false, 0],
			],
			after: 1,
		});

		// End to end: a message sent right behind the proof waits for it, and is answered as the ready Mac's.
		const proving = async () => {
			const client = await connect(mac.pairing);
			client.send({ hello: { v: 1, role: "mac", pairing: mac.pairing, build: "120" } });
			const { challenge } = await client.json();
			client.send({ proof: { signature: await mac.key.sign(proofText("mac", mac.pairing, "", challenge)) } });
			client.send({ take: {} });
			return client;
		};
		const client = await proving();
		expect(Object.keys(await client.json())).toEqual(["ready"]);
		expect(await client.json()).toEqual({ taken: { count: 0 } });
		client.close();

		// What a check that gave the runtime a turn would let in: the same message, delivered during the wait to a socket
		// still proving itself, which closes it under the proof.
		const subtle = crypto.subtle as unknown as { verify: (...args: unknown[]) => Promise<boolean> };
		const real = subtle.verify;
		const gate = { heard: false };
		subtle.verify = async (...args: unknown[]) => {
			for (let tries = 0; tries < 500 && !gate.heard; tries++) await new Promise((wake) => setTimeout(wake, 10));
			return real.apply(crypto.subtle, args);
		};
		try {
			const yielding = await proving();
			expect(await yielding.json()).toEqual({ refused: { why: "malformed" } });
			gate.heard = true;
			yielding.close();
		} finally {
			gate.heard = true;
			subtle.verify = real;
		}
	});

	// Should a later runtime make the check give a turn, a socket could go while its proof is checked, and `prove` checks
	// that it is still open after the wait, as the join does (#1259's security read). Here the check closes the socket being
	// proved as it answers, so that its close is not yet delivered and only the socket's own state says it went.
	it("takes no proof whose socket closed while its signature was checked (#1254)", async () => {
		const closing = { kind: "", sockets: (): WebSocket[] => [] };
		const closeWhileChecking = (pairing: string, kind: string) =>
			runInDurableObject(pairingObject(pairing), (_: Pairing, state) => {
				closing.sockets = () => state.getWebSockets();
				closing.kind = kind;
			});
		const subtle = crypto.subtle as unknown as { verify: (...args: unknown[]) => Promise<boolean> };
		const real = subtle.verify;
		subtle.verify = async (...args: unknown[]) => {
			const answer = await real.apply(crypto.subtle, args);
			for (const ws of closing.sockets()) {
				if ((ws.deserializeAttachment() as { kind?: string } | null)?.kind === closing.kind) ws.close(1000, "gone");
			}
			return answer;
		};
		try {
			// A Mac: the connected one gone quiet past 90 seconds, which a Mac that proves itself replaces, is kept, and the
			// connected phone is not told a Mac came online.
			const mac = await register();
			const phone = await addPhone(mac);
			const online = await phoneHello(mac.pairing, phone);
			expect(await mac.client.json()).toEqual({ online: { device: phone.device } });
			vi.setSystemTime(Date.now() + 91 * 1000);
			await closeWhileChecking(mac.pairing, "mac?");
			const second = await connect(mac.pairing);
			second.send({ hello: { v: 1, role: "mac", pairing: mac.pairing, build: MAC_BUILD } });
			const macChallenge = (await second.json()).challenge;
			second.send({ proof: { signature: await mac.key.sign(proofText("mac", mac.pairing, "", macChallenge)) } });
			expect(await second.next()).toMatchObject({ reason: "gone" });
			expect(await online.client.settle()).toEqual([]);
			expect(await mac.client.settle()).toEqual([]);

			// A phone: its connected socket is not replaced, and the Mac is not told it came online again.
			await closeWhileChecking(mac.pairing, "device?");
			const again = await connect(mac.pairing);
			again.send({ hello: { v: 1, role: "device", pairing: mac.pairing, device: phone.device, build: PHONE_BUILD } });
			const phoneChallenge = (await again.json()).challenge;
			again.send({ proof: { signature: await phone.key.sign(proofText("device", mac.pairing, phone.device, phoneChallenge)) } });
			expect(await again.next()).toMatchObject({ reason: "gone" });
			expect(await mac.client.settle()).toEqual([]);
			expect(await online.client.settle()).toEqual([]);

			// A registration: no pairing is made for a Mac that is no longer there. Its object is reached as the Worker reaches
			// it, so that the test knows the pairing's id.
			const pairing = base64url(random(16));
			await closeWhileChecking(pairing, "register?");
			const response = await pairingObject(pairing).fetch("https://pairing.invalid/v1", {
				headers: { Upgrade: "websocket", [ROUTE_HEADER]: "register", [PAIRING_HEADER]: pairing, [ADDRESS_HEADER]: newAddress() },
			});
			const registering = new Client(response.webSocket!);
			const key = await newKey();
			registering.send({ register: { v: 1, build: MAC_BUILD, relayKey: key.publicKey } });
			const registerChallenge = (await registering.json()).challenge;
			registering.send({ proof: { signature: await key.sign(proofText("register", "", "", registerChallenge)) } });
			expect(await registering.next()).toMatchObject({ reason: "gone" });
			const kept = await runInDurableObject(pairingObject(pairing), async (_: Pairing, state) => (await state.storage.get("meta")) ?? null);
			expect(kept).toBeNull();
		} finally {
			subtle.verify = real;
		}
	});

	it("keeps nothing for a pairing nobody registered", async () => {
		const stranger = base64url(random(16));
		const client = await connect(stranger);
		vi.setSystemTime(Date.now() + 10 * 1000);
		await runDurableObjectAlarm(pairingObject(stranger));
		await client.refused("timeout");
		await runDurableObjectAlarm(pairingObject(stranger));
		const kept = await runInDurableObject(pairingObject(stranger), async (_instance: Pairing, state) => (await state.storage.list()).size);
		expect(kept).toBe(0);
	});
});

describe("what is refused as malformed", () => {
	it("closes a socket whose first message is not its hello", async () => {
		const mac = await register();
		for (const message of [
			"not json",
			'{"hello":{"v":1,"role":"mac","pairing":"x","build":"120"}} ',
			'{ "hello": {} }',
			JSON.stringify({ hello: { v: 2, role: "mac", pairing: mac.pairing, build: "120" } }),
			JSON.stringify({ hello: { v: 1, role: "mac", pairing: mac.pairing, build: "120", device: "dev_AAAAAAAAAAAAAAAAAAAAAA" } }),
			JSON.stringify({ hello: { v: 1, role: "mac", pairing: mac.pairing, build: "120", extra: 1 } }),
			JSON.stringify({ register: { v: 1, build: "120", relayKey: "x" } }),
			JSON.stringify({ proof: { signature: base64url(random(64)) } }),
		]) {
			const client = await connect(mac.pairing);
			client.sendText(message);
			await client.refused("malformed");
		}
		const binary = await connect(mac.pairing);
		binary.sendBytes(new Uint8Array([1, 2, 3]));
		await binary.refused("malformed");
	});

	it("never says back what it was sent", async () => {
		const mac = await register();
		const client = await connect(mac.pairing);
		client.sendText(JSON.stringify({ hello: { v: 1, role: "mac", pairing: mac.pairing, build: "MARKER-<script>" } }));
		const refusal = await client.next();
		const closed = await client.next();
		expect(JSON.stringify([refusal, closed])).not.toContain("MARKER");
	});

	it("reads each message exactly: one way of writing it, no key twice, nothing after it", () => {
		const pairing = base64url(random(16));
		const hello = { hello: { v: 1, role: "mac", pairing, build: "120" } };
		expect(readMessage(JSON.stringify(hello))).toMatchObject({ type: "hello", role: "mac", pairing, build: [120] });
		expect(readMessage(JSON.stringify(hello) + "\n")).toBeNull();
		expect(readMessage(JSON.stringify(hello).replace('"v":1', '"v":1,"v":1'))).toBeNull();
		expect(readMessage(JSON.stringify(hello).replace('"v":1', '"v":1.0'))).toBeNull();
		expect(readMessage(JSON.stringify(hello).replace('"mac"', '"\\u006dac"'))).toBeNull();
		expect(readMessage(JSON.stringify({ ...hello, take: {} }))).toBeNull();
		expect(readMessage(JSON.stringify({ hello: { ...hello.hello, build: "01" } }))).toBeNull();
		expect(readMessage(JSON.stringify({ hello: { ...hello.hello, build: "1.2.3.4" } }))).toBeNull();
		expect(readMessage(JSON.stringify({ hello: { ...hello.hello, pairing: pairing + "A" } }))).toBeNull();
		expect(readMessage(JSON.stringify({ take: {} }))).toEqual({ type: "take" });
		expect(readMessage(JSON.stringify({ take: [] }))).toBeNull();
		// `took { ids }`: one to 200 items' ids, none twice, nothing else.
		const ids = Array.from({ length: 200 }, () => base64url(random(16)));
		expect(readMessage(JSON.stringify({ took: { ids: ids.slice(0, 1) } }))).toEqual({ type: "took", ids: ids.slice(0, 1) });
		expect(readMessage(JSON.stringify({ took: { ids } }))).toEqual({ type: "took", ids });
		expect(readMessage(JSON.stringify({ took: { ids: [...ids, base64url(random(16))] } }))).toBeNull();
		expect(readMessage(JSON.stringify({ took: { ids: [] } }))).toBeNull();
		expect(readMessage(JSON.stringify({ took: { ids: [ids[0], ids[0]] } }))).toBeNull();
		expect(readMessage(JSON.stringify({ took: { ids: [ids[0] + "A"] } }))).toBeNull();
		expect(readMessage(JSON.stringify({ took: { ids: [base64url(random(15))] } }))).toBeNull();
		expect(readMessage(JSON.stringify({ took: { ids: [`dev_${ids[0]}`] } }))).toBeNull();
		expect(readMessage(JSON.stringify({ took: { ids: [1] } }))).toBeNull();
		expect(readMessage(JSON.stringify({ took: { ids: ids[0] } }))).toBeNull();
		expect(readMessage(JSON.stringify({ took: { ids: [ids[0]], through: ids[0] } }))).toBeNull();
		expect(readMessage(JSON.stringify({ took: { through: ids[0] } }))).toBeNull();
		expect(readMessage(JSON.stringify({ took: {} }))).toBeNull();
		expect(readMessage("x".repeat(48 * 1024 + 1))).toBeNull();
		// Sizes are in bytes: 17,000 characters of three bytes each are past the 48 KB, though fewer characters.
		const wide = JSON.stringify({ hello: { ...hello.hello, ext: { note: "€".repeat(17_000) } } });
		expect(wide.length).toBeLessThan(48 * 1024);
		expect(readMessage(wide)).toBeNull();
		expect(readMessage(JSON.stringify({ hello: { ...hello.hello, ext: { note: "€".repeat(100) } } }))).not.toBeNull();
		// A base64url text with bits left over is not the one way of writing its bytes.
		const signature = base64url(random(64));
		const last = signature.at(-1)!;
		const odd = signature.slice(0, -1) + (last === "A" ? "B" : last === "Q" ? "R" : "B");
		expect(readMessage(JSON.stringify({ proof: { signature } }))).toEqual({ type: "proof", signature });
		expect(readMessage(JSON.stringify({ proof: { signature: odd } }))).toBeNull();
	});
});

describe("a phone's hello", () => {
	it("is taken for a listed device that signs with its device key", async () => {
		const mac = await register();
		const phone = await addPhone(mac);
		const { ready } = await phoneHello(mac.pairing, phone);
		expect(ready).toEqual({ mac: true, mail: 0 });
		expect(await mac.client.json()).toEqual({ online: { device: phone.device } });
	});

	it("is refused when signed with another key", async () => {
		const mac = await register();
		const phone = await addPhone(mac);
		const other = await newKey();
		const client = await connect(mac.pairing);
		client.send({ hello: { v: 1, role: "device", pairing: mac.pairing, device: phone.device, build: "3" } });
		const { challenge } = await client.json();
		client.send({ proof: { signature: await other.sign(proofText("device", mac.pairing, phone.device, challenge)) } });
		await client.refused("signature");
	});

	it("is refused when signed for another device of the same pairing", async () => {
		const mac = await register();
		const phone = await addPhone(mac);
		const other = await addPhone(mac);
		const client = await connect(mac.pairing);
		client.send({ hello: { v: 1, role: "device", pairing: mac.pairing, device: phone.device, build: "3" } });
		const { challenge } = await client.json();
		client.send({ proof: { signature: await other.key.sign(proofText("device", mac.pairing, phone.device, challenge)) } });
		await client.refused("signature");
	});

	it("replaces the same device's older socket", async () => {
		const mac = await register();
		const phone = await addPhone(mac);
		const first = await phoneHello(mac.pairing, phone);
		const second = await phoneHello(mac.pairing, phone);
		await first.client.refused("replaced");
		expect(second.ready.mac).toBe(true);
	});
});
