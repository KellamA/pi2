// The side chat (#1271; docs/projects.md 6.7): a conversation beside a project's orchestrator in which the person asks
// about the project, and which can read and do nothing else.
//
// First, without an engine, what a paired device may send: `sideChat.open` takes only a project on a channel, and a message to a side
// chat from a device is refused. Then a real engine on a throwaway data folder, driven over its socket with the scripted
// demo model, whose `/tools` puts the orchestrator in each of its states: idle, answering (a command waiting on a file),
// waiting in `delegate` with `wait: true`, waiting in `sub_chats` `wait`, and waiting on an approval. In each, the side
// chat is asked questions that read the project with every action of `project_read`, and what 6.7 says a side chat never
// causes is checked against the store itself (its entries, submissions, tasks and documents, read beside the engine) and
// the events: nothing placed in any conversation but the side chat, the orchestrator's run and waits untouched, no news,
// a report read left unread, nothing under Needs you, the project's documents unchanged, no limit holding it back, and
// the side chat in no list. Then the brief (its parts in order, the first one's turns since the summary within the
// bounds, later ones with only what is new, the summary given once, a fresh conversation followed), `project_read`'s
// paging, masking and refusals, `usage` and the daily limit reading it, `sideChat.open`'s refusals and races, the
// requests a side chat refuses, a project archived putting it away while it answers, and an engine stopped and started.

import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type DeviceSession, deviceMay, devicePlacement } from "../src/answers.ts";
import { Devices, describeDeviceAction, KEY_HIDDEN, summarize, wireDevices } from "../src/devices.ts";
import { createModels, createProvider, InMemoryCredentialStore, type Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { providerRequests, wireProviderRequests } from "../src/providerrequests.ts";
import { Providers } from "../src/providers.ts";
import { MODEL_NOT_OFFERED, wireSettingsRequests } from "../src/settingsrequests.ts";
import { checkSideChatCarryOn, deviceSideChatAllowed, entryLines, modelNamedIn, reserveSideChat, sideChatNext, sideChatProvidersMoved, sideChatReady, staleModelFailure, thinkingFor, wireSideChat } from "../src/sidechat.ts";
import { makeScratch, scratchRoot } from "../src/scratch.ts";
import { variableEngineArgs } from "./fixtures/variable-store.ts";
import { EngineClient, exited, running, standInApp, stop, testKeychain, until } from "./patience.ts";

function step(name: string): void {
	console.log(`ok  ${name}`);
}

// ---- A paired device: the side chat needs a channel

{
	assert.equal(devicePlacement("sideChat.open")?.list, "FROM_A_DEVICE");
	for (const path of ["relay", "home", "direct", "mailbox"] as const) {
		const session: DeviceSession = { path, approvalSwitch: () => null, approvalHidden: () => false };
		assert.equal(deviceMay("sideChat.open", { projectId: "p-1" }, session), path === "mailbox" ? "no" : "yes", path);
		for (const params of [{}, { projectId: 1 }, { projectId: "p-1", id: 1 }]) assert.equal(deviceMay("sideChat.open", params, session), "no", JSON.stringify(params));
	}
	step("a paired device opens a side chat with projectId alone on a channel");
}

{
	const rows = [
		["sideChat.open", { projectId: "p-1" }],
		["conversation.open", { id: 1, newestFirst: true, tail: true }],
		["conversation.older", { id: 1 }], ["conversation.close", { id: 1 }],
		["submission.get", { id: 1, submissionId: 2 }],
		["conversation.image", { id: 1, entryId: 2, index: 0 }],
		["submit", { id: 1, text: "question", mode: "steer", attachments: [], requestId: "q" }],
		["continue", { id: 1 }], ["abort", { id: 1 }], ["withdraw", { submissionId: 2 }],
		["conversation.configure", { id: 1, model: { provider: "demo", modelId: "demo-1" }, thinkingLevel: "low" }],
		["conversation.archive", { id: 1 }],
		["conversation.compact", { id: 1, instructions: "Keep the decision." }],
		["conversation.reset", { id: 1, note: "Start here." }],
		["conversation.dismissCompactionError", { id: 1, errorId: 42 }],
		["conversation.carryOn", { id: 1, model: { provider: "demo", modelId: "demo-1" }, since: 42 }],
	] as const;
	for (const [method, params] of rows) {
		for (const path of ["relay", "home", "direct"] as const) {
			assert.equal(deviceSideChatAllowed(method, params, path), true, `${path}: ${method}`);
			assert.equal(deviceSideChatAllowed(method, { ...params, extra: true }, path), false, `${path}: ${method} with an extra parameter`);
		}
		assert.equal(deviceSideChatAllowed(method, params, "mailbox"), false, method);
	}
	for (const method of ["conversations.shown", "constructor"]) {
		assert.equal(deviceSideChatAllowed(method, { id: 1 }, "relay"), false, method);
	}
	const model = { provider: "demo", modelId: "demo-1" };
	for (const params of [{ since: 42, model, subChats: false }, { since: 42, model: { ...model, thinkingLevel: "low" } }, { since: "42", model }, { model }]) {
		assert.equal(deviceSideChatAllowed("conversation.carryOn", { id: 1, ...params }, "relay"), false, JSON.stringify(params));
	}
	step("each side chat row has only its listed parameters and only on a channel; Carry on takes one exact model and a wait's since");
}

{
	await wireDevices({
		harness: { snapshot: async () => undefined } as never, context: {} as never, log: () => {}, release: false,
		names: { conversation: () => undefined, project: () => "Demo project", sideChat: () => "p-6f0c1a" },
	});
	const model = { provider: "demo", modelId: "demo-1" };
	for (const [method, params, line] of [
		["conversation.compact", { instructions: "secret instructions" }, "Summarised the side chat in project p-6f0c1a"],
		["conversation.reset", { note: "secret note" }, "Started the side chat afresh in project p-6f0c1a"],
		["conversation.dismissCompactionError", { errorId: 42 }, "Dismissed a failed summary in the side chat in project p-6f0c1a"],
		["conversation.carryOn", { model, since: 42 }, "Carried on in the side chat in project p-6f0c1a"],
	] as const) {
		assert.equal(describeDeviceAction(method, { id: 1, ...params }, true).summary, line);
		assert.equal(summarize(method), method, "no project name when the request is refused at the door");
		assert.equal(deviceMay(method, { id: 1, ...params }, { path: "relay", approvalSwitch: () => null, approvalHidden: () => false }), "yes");
		assert.equal(deviceMay(method, { id: 1, ...params }, { path: "mailbox", approvalSwitch: () => null, approvalHidden: () => false }), "no");
	}
	const withKey = describeDeviceAction("conversation.carryOn", { id: 1, model: { provider: "demo", modelId: `sk-ant-api03-${"k".repeat(90)}` }, since: 1 }, true).labels?.at(-1)?.value;
	assert.equal(withKey, `demo/${KEY_HIDDEN}`, "mask before clipping");
	step("the four side chat menu requests keep the ordinary path gate and log only the project and the chosen model");
}

{
	const devices = Devices.definition.initial();
	devices.remote = { ...devices.remote, preview: true, on: true };
	const phone = {
		id: "phone-fixture", name: "Phone", model: "fixture", system: "", build: "", attestKeyId: "",
		deviceKey: "", channelKey: "", recordKey: "", presenceKey: null, pendingPresenceKey: null,
		pairedAt: Date.now(), lastSeenAt: null, lastPath: null, revokedAt: null as number | null, suspendedAt: null,
	};
	devices.devices.push(phone);
	await wireDevices({
		harness: { snapshot: async (doc: unknown) => doc === Devices ? devices : undefined } as never,
		context: {} as never, log: () => {}, release: false, names: { project: () => undefined, conversation: () => undefined },
	});
	const model = { provider: "demo", modelId: "demo-1" };
	const settings: { hiddenModels?: Record<string, string[]> } = {};
	let unlisted = false;
	wireSettingsRequests({ settings, providers: { isUnlisted: () => unlisted } as unknown as Providers, saveSettings: () => {}, sweepArchive: async () => {} });
	let offered = true;
	wireSideChat({
		home: tmpdir(), workspace: tmpdir(), tools: () => [], changed: () => {},
		orchestrator: () => ({ model, thinkingLevel: null }),
		offered: async () => [{ provider: model.provider, models: offered ? [{ ...model, thinkingLevels: [] }] : undefined }],
	});
	const check = () => checkSideChatCarryOn(phone.id, model);
	const fresh = await check();
	assert.doesNotThrow(fresh);
	settings.hiddenModels = { demo: [model.modelId] };
	assert.throws(fresh, { message: MODEL_NOT_OFFERED }, "a model hidden after the catalog check");
	delete settings.hiddenModels;
	unlisted = true;
	assert.throws(fresh, { message: MODEL_NOT_OFFERED }, "a model unlisted after the catalog check");
	unlisted = false;
	sideChatProvidersMoved();
	assert.throws(fresh, { message: MODEL_NOT_OFFERED }, "the provider changed after the catalog check");
	offered = false;
	assert.throws(await check(), { message: MODEL_NOT_OFFERED }, "this check failed even though the earlier catalog is kept");
	offered = true;
	const standing = await check();
	phone.revokedAt = Date.now();
	assert.throws(standing, /No such device is paired/, "the device was revoked after the catalog check");
	step("the Carry On write check requires the device, the model's present eligibility and a current catalog from its own request");
}

{
	const device = "quota-fixture";
	const undo = reserveSideChat(device, 1);
	for (let n = 2; n <= 10; n++) reserveSideChat(device, n);
	const words = "This iPhone has started 10 side chats in an hour, fresh contexts included. Ask in the one that is open, or wait a while and try again.";
	assert.throws(() => reserveSideChat(device, 11), { message: words });
	undo();
	reserveSideChat(device, 11);
	assert.throws(() => reserveSideChat(device, 3_600_001), { message: words }, "the rolled-back start is not in the rolling window");
	reserveSideChat(device, 3_600_002);
	reserveSideChat("other-quota-fixture", 3_600_002);
	step("the fresh-chat quota has one rolling window per device and gives back a reservation that made nothing");
}

// ---- Masked before it is cut: a line quoting an input pi² gave, with a key across its cut at 120 characters

{
	const key = `ghp_${"A1b2C3d4E5".repeat(4)}`;
	const given = `${"x".repeat(100)} ${key} and the rest of the line`;
	const entry = { id: 1, conversationId: 1, kind: "pi2.sentBack", model: [{ role: "user", content: [{ type: "text", text: `${given}\nA second line.` }], timestamp: Date.UTC(2026, 11, 1) }] } as unknown as EntryRecord;
	const [line] = entryLines([entry]);
	assert.ok(line!.includes("pi² gave it: "), line);
	assert.ok(!line!.includes("ghp_"), `no part of the key: ${line}`);
	assert.ok(line!.includes("[key hidden]"), line);
	step("a line quoting an input pi² gave is masked, then cut: no part of a key across its cut shows");
}

// ---- The thinking level a side chat's question is asked at (#1347)

{
	// The demo's text-only model takes no thinking: it is handed none, not a level chosen, the one it came with, or a default.
	assert.equal(thinkingFor([], "low", "high", "medium"), null);
	assert.equal(thinkingFor([], undefined, null, "medium"), null);
	assert.equal(thinkingFor(["low", "medium"], "low", "high", "medium"), "low", "a level chosen that the model takes");
	assert.equal(thinkingFor(["low", "medium"], "high", "medium", null), "medium", "else the one it came with");
	assert.equal(thinkingFor(["medium"], "high", "low", "medium"), "medium", "else the model's own, if it takes it");
	assert.equal(thinkingFor(undefined, "high", null, null), "high", "while what it takes is not known, the level chosen");
	step("a side chat's question is asked at a thinking level its model takes, or none");
}

// ---- A question that failed on a model an earlier pi² ran on the Mac (#1736, #1738)

{
	const open = { title: "Side chat", access: "read" as const, createdAt: 0, updatedAt: 0, sideChat: { projectId: "p-local" } };
	const putAway = { ...open, archivedAt: 1 };
	const failed = (model: string) => ({ reason: "no_model" as const, detail: `Model ${model} is not available` });
	assert.deepEqual(modelNamedIn("Model local/org/pack-1738 is not available"), { provider: "local", modelId: "org/pack-1738" }, "a model id may hold slashes");
	assert.equal(modelNamedIn("Something else"), undefined);
	// Said of the model the run named, which no provider has now and none can, even before the first availability check:
	// nothing of a sign-in, set-up or toolbar; another model in the menu below, on the Mac or a paired phone.
	assert.deepEqual(staleModelFailure(failed("local/pack-1738"), open), { failure: { reason: "no_model",
		detail: "The side chat's model, pack-1738, ran in an earlier version of pi² on the Mac, and pi² runs no models itself now. pi² has not sent this to any other model: choose another in the menu below, then ask again." } });
	assert.deepEqual(staleModelFailure(failed("local/pack-1738"), putAway), { failure: { reason: "no_model", detail: "The side chat's model was no longer offered when this was asked." } });
	assert.deepEqual(staleModelFailure(failed("side-chat/no model offered"), open), {}, "the stand-in is said where any conversation's state is made");
	assert.deepEqual(staleModelFailure({ reason: "model_error" as const, detail: "Model local/pack-1738 is not available" }, open), {}, "another failure keeps its own words");
	step("a side chat's question that failed on a model an earlier pi² ran on the Mac says so, with no sign-in, open and put away");
}

// ---- A catalog published by providers.ask, before that request's separate listing (#1426)

{
	const home = mkdtempSync(join(tmpdir(), "pi2-side-refresh-"));
	const deferred = <T>() => {
		let resolve!: (value: T) => void;
		const promise = new Promise<T>((done) => { resolve = done; });
		return { promise, resolve };
	};
	let listing = deferred<ServerResponse>();
	const server = createServer((_request, response) => listing.resolve(response));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
		const provider = "refreshable";
		const model = (id: string): Model<"openai-completions"> => ({ id, name: id, api: "openai-completions", provider, baseUrl, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 });
		let catalogId = "before";
		const credentials = new InMemoryCredentialStore();
		const providers = new Providers(home, credentials, () => "test", {
			builtins: (options) => {
				const models = createModels(options);
				models.setProvider(createProvider({
					id: provider, name: "Refreshable", api: openAICompletionsApi(), models: [],
					auth: { apiKey: { name: "Stand-in", resolve: async () => ({ auth: { apiKey: "stand-in" } }) } },
					fetchModels: async () => [model(catalogId)],
				}));
				return models;
			},
		});
		const meta = { title: "Side chat", access: "read" as const, createdAt: 0, updatedAt: 0, sideChat: { projectId: "p-refresh" } };
		const check = () => sideChatReady(meta);
		const tier = () => sideChatNext(meta.sideChat.projectId).from;
		let hold: { held(): void; release: Promise<void> } | undefined;
		wireSideChat({
			home, workspace: home, tools: () => [], changed: () => {},
			orchestrator: () => ({ model: { provider, modelId: "before" }, thinkingLevel: null }),
			offered: async () => {
				const gate = hold;
				hold = undefined;
				const models = (await providers.models.getAvailable(provider)).map((model) => ({ provider, modelId: model.id, thinkingLevels: [] }));
				gate?.held();
				await gate?.release;
				return [{ provider, models }];
			},
		});
		// A normal announcement also advances the count; this stand-in rechecks instead of broadcasting.
		const announced = async () => { sideChatProvidersMoved(); await check(); };
		wireProviderRequests({ providers, settings: {}, saveSettings: () => {}, log: () => {}, announceProviders: announced, changing: sideChatProvidersMoved });
		const observed: string[] = [];
		for (const status of [200, 400]) {
			catalogId = "before";
			const initial = await providers.models.refresh({ providers: [provider], force: true });
			assert.equal(initial.errors.size, 0);
			await check();
			assert.equal(tier(), "orchestrator", "the old model was offered");
			const held = deferred<void>();
			const release = deferred<void>();
			hold = { held: held.resolve, release: release.promise };
			const stale = check();
			await held.promise;
			catalogId = "after";
			listing = deferred<ServerResponse>();
			const ask = providerRequests["providers.ask"]!({ id: provider }, undefined!).catch((error: unknown) => error);
			const response = await Promise.race([listing.promise, ask.then((ended) => { throw new Error(`providers.ask finished before listing: ${String(ended)}`); })]);
			// The new catalog is in use already, but the RPC cannot yet announce its finished listing.
			await check();
			assert.equal(tier(), "none", "the refreshed catalog replaced the old one before listing finished");
			if (status === 400) {
				response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Stand-in refused listing" } }));
				assert.match(String(await ask), /Stand-in refused listing/);
			}
			release.resolve();
			await stale;
			observed.push(tier());
			if (status === 200) {
				response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "after" }] }));
				assert.equal((await ask as { refreshed?: boolean }).refreshed, true);
			}
		}
		assert.deepEqual(observed, ["none", "none"], "a held check stays dropped both before listing finishes and after listing fails");
		step("providers.ask drops a check begun before the refreshed catalog was published, even when listing throws");
	} finally {
		server.closeAllConnections();
		server.close();
		rmSync(home, { recursive: true, force: true });
	}
}

// ---- A real engine

const home = realpathSync(mkdtempSync(join(tmpdir(), "pi2-side-")));
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi2-side-work-")));
const KEYCHAIN_SERVICE = testKeychain(`dev.pi2.credentials.test-sidechat-${process.pid}`);
const engineLog = join(home, "engine.log");
const folder = join(scratch, "project");
const work = join(scratch, "work");
mkdirSync(folder);
mkdirSync(work);

// A repository for a project whose work is on GitHub, read through a stand-in `gh` that never reaches the network.
const repo = join(scratch, "widgets");
mkdirSync(repo);
const gitIn = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: repo, stdio: "pipe" }).toString().trim();
gitIn("init", "-q", "-b", "main");
gitIn("commit", "-q", "--allow-empty", "-m", "first");
gitIn("remote", "add", "origin", "https://github.com/example/widgets.git");
const ghState = join(scratch, "gh-state.json");
const shim = join(scratch, "gh");
writeFileSync(shim, `#!/bin/sh\nGH_STAND_IN_STATE='${ghState}' exec '${process.execPath}' '${join(import.meta.dirname, "gh-stand-in.mjs")}' "$@"\n`, { mode: 0o755 });
const at = "2026-12-01T10:00:00Z";
// A key across each cut of a pull request read (its text at 4,000 characters, each comment at 1,000): masked whole.
const PULL_KEY = `ghp_${"Z9y8X7w6V5".repeat(4)}`;
const pullBody = `Makes the login page use the new endpoint. ${"a".repeat(3_947)} ${PULL_KEY} The end.`;
const pullComment = `The test for the old endpoint still fails. ${"b".repeat(947)} ${PULL_KEY} The end.`;
writeFileSync(
	ghState,
	JSON.stringify({
		repos: {
			"example/widgets": {
				defaultBranch: "main",
				labels: [],
				issues: [],
				next: 8,
				pulls: [
					{
						number: 7,
						title: "Fix the login page",
						url: "https://github.com/example/widgets/pull/7",
						headRefName: "fix-login",
						headRepositoryOwner: { login: "example" },
						isCrossRepository: false,
						baseRefName: "main",
						author: { login: "forge" },
						state: "OPEN",
						isDraft: false,
						statusCheckRollup: [
							{ name: "engine tests", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci.example/runs/1" },
							{ name: "docs", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci.example/runs/2" },
						],
						mergeable: "MERGEABLE",
						body: pullBody,
						comments: [{ author: { login: "reader" }, body: pullComment, createdAt: at, url: "https://github.com/example/widgets/pull/7#c1" }],
						createdAt: at,
						updatedAt: at,
						closedAt: null,
						mergedAt: null,
					},
				],
			},
		},
	}),
);
// A provider of the test's own on 127.0.0.1 that offers one model and refuses every request with `failWith`'s words.
let failWith = "PROBE-1271-refusal";
let failingRequests = 0;
let listedSideModel = false;
const failing = createServer((request, response) => {
	if (request.method === "GET") {
		response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: "failing", object: "model" }, ...(listedSideModel ? [{ id: "listed-side", thinking_levels: ["low"] }] : [])] }));
		return;
	}
	failingRequests += 1;
	request.resume().on("end", () => response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { type: "invalid_request_error", message: failWith } })));
});
await new Promise<void>((resolve) => failing.listen(0, "127.0.0.1", resolve));
const failingUrl = `http://127.0.0.1:${(failing.address() as AddressInfo).port}/v1`;

const ghCalls = (): string[][] => (existsSync(`${ghState}.log`) ? readFileSync(`${ghState}.log`, "utf8").trim().split("\n").map((line) => JSON.parse(line).args as string[]) : []);

// Whatever the engine would send off this Mac goes to a stand-in on 127.0.0.1 instead (Node's own proxy switch), which
// counts it and answers nothing: no question can reach a real provider, whatever model it is put on (#1347).
const proxied: string[] = [];
const proxy = createServer((request, response) => {
	proxied.push(`${request.method} ${request.url}`);
	request.resume().on("end", () => response.writeHead(502).end());
});
proxy.on("connect", (request, socket) => {
	proxied.push(`CONNECT ${request.url}`);
	socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
});
await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

// The engine is given only these of this process's variables: no provider's key or sign-in among them, so that a
// provider the test signs out is signed out (#1347). Nothing is read here but the names.
// HOME stays this Mac's: the Keychain is found through it, and a test engine with another HOME hangs at its Keychain
// step (#1347).
const KEPT = ["PATH", "HOME", "TMPDIR", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "PI2_RUN"];
const kept = Object.fromEntries(KEPT.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));

// A summary gate that is never closed: the demo model answers `/compaction-history` briefly, and summarises at once.
const env = {
	...kept,
	NODE_USE_ENV_PROXY: "1",
	HTTPS_PROXY: proxyUrl,
	HTTP_PROXY: proxyUrl,
	NO_PROXY: "127.0.0.1,localhost",
	PI2_HOME: home,
	PI2_KEYCHAIN_SERVICE: KEYCHAIN_SERVICE,
	PI2_DEMO_TOKENS_PER_SECOND: "100000",
	PI2_LOGIN_SHELL: "off",
	PI2_DEMO_COMPACTION_GATE: join(home, "summary"),
	PI2_DEMO_COST: "10000",
	// A second model, to choose for a side chat (#1347).
	PI2_DEMO_TEXT_MODEL: "1",
	// The side chat's check of which models are offered, held or made to fail here (testswitches.ts, #1347).
	PI2_SIDE_CHAT_OFFERED_GATE: join(home, "offered-gate"),
	PI2_APP_BUNDLE: standInApp(),
	PI2_GH: shim,
};
/** The gate on the side chat's availability check: hold a named check, see it held, let it go, or fail a provider's. */
const offeredGate = env.PI2_SIDE_CHAT_OFFERED_GATE;
const holdCheck = (check: string) => {
	rmSync(`${offeredGate}.started`, { force: true });
	writeFileSync(offeredGate, `hold ${check}\n`);
};
const checkHeld = async (check: string) => {
	const started = `${offeredGate}.started`;
	const held = await until(`${check} held at the gate`, () => existsSync(started) && (readFileSync(started, "utf8").trim() || undefined));
	assert.equal(held, check, "the intended check claimed the gate");
};
const letCheckGo = () => writeFileSync(offeredGate, "go\n");
const failChecksOf = (provider: string) => writeFileSync(offeredGate, `fail ${provider}\n`);
const openGate = () => rmSync(offeredGate, { force: true });
const all = join(scratch, "all-gates");
let gates = 0;
const gate = () => {
	const path = join(scratch, `gate-${++gates}`);
	return { open: () => writeFileSync(path, ""), wait: `until [ -e '${path}' ] || [ -e '${all}' ]; do sleep 0.05; done` };
};

/** A known secret's value, and a key's shape: neither may reach a side chat (6.7, "Masked"). */
const SECRET = "tangerine-Velvet-1271-quokka";
const KEY = `ghp_${"A1b2C3d4E5".repeat(4)}`;

type Event = Record<string, any>;
class Client extends EngineClient {
	libraries: Event[] = [];
	activities: Event[] = [];
	projectsEvents: Event[] = [];
	needsEvents = 0;
	/** By conversation: how many times its state was sent. */
	stateEvents = new Map<number, number>();
	/** The events and answers that named the side chat's stand-in model, by name or id: none. */
	namingNoModel: string[] = [];
	override receive(message: any): void {
		if (message.event === "library") this.libraries.push(message);
		if (message.event === "activity") this.activities.push(message);
		if (message.event === "projects") this.projectsEvents.push(message);
		if (message.event === "needs") this.needsEvents += 1;
		if (message.event === "conversation") this.stateEvents.set(message.id, (this.stateEvents.get(message.id) ?? 0) + 1);
		// The stand-in model for "no model offered" (sidechat.ts, NO_MODEL) is never in anything an app is sent.
		if (JSON.stringify(message).includes("no model offered")) this.namingNoModel.push(String(message.event ?? message.id));
		super.receive(message);
	}
	items(id: number, kind?: string): Event[] {
		return (this.conversations.get(id)?.items ?? []).filter((item: Event) => kind === undefined || item.kind === kind);
	}
	markers(id: number, prefix: string): Event[] {
		return this.items(id, "marker").filter((item) => typeof item.text === "string" && item.text.startsWith(prefix));
	}
	state(id: number): Event | undefined {
		return this.conversations.get(id)?.state;
	}
	project(id: string): Event | undefined {
		return this.events.projects?.projects.find((row: Event) => row.id === id);
	}
	async open(id: number): Promise<void> {
		await this.call("conversation.open", { id });
		await this.until(`conversation ${id} open`, () => this.state(id));
	}
	/** Sends a message and waits for its own answer; gives its text. */
	async answer(id: number, text: string): Promise<string> {
		const previous = this.items(id).at(-1)?.id ?? 0;
		const { submissionId } = await this.call("submit", { id, text });
		await this.until(`answer to ${text.slice(0, 40)} in ${id}`, () => this.state(id)?.busy === false && this.items(id).some((item) => item.kind === "assistant" && item.id > previous));
		const { submission } = await this.call("submission.get", { id, submissionId });
		assert.equal(submission.status, "done", JSON.stringify(submission));
		return this.items(id).find((item) => item.id === submission.answer)!.text;
	}
	/** Sends a message the demo model answers with `count` tool calls, and returns their results once the answer is in. */
	async tools(id: number, text: string, count = 1): Promise<Event[]> {
		const before = this.items(id, "tool").length;
		await this.call("submit", { id, text });
		return await this.until(`results of ${text.slice(0, 60)}`, () => {
			const results = this.items(id, "tool");
			if (this.state(id)?.busy !== false || results.length < before + count) return undefined;
			const after = this.items(id).slice(this.items(id).indexOf(results[before + count - 1]!) + 1);
			return after.some((item) => item.kind === "assistant") ? results.slice(before, before + count) : undefined;
		});
	}
}

const BRIEFED = "pi² told the side chat how the project stands";
const briefs = (c: Client, id: number) => c.markers(id, BRIEFED);
const lastBrief = (c: Client, id: number) => briefs(c, id).at(-1)!.details.wake.text as string;
const read = (args: Record<string, unknown>) => ({ name: "project_read", arguments: args });

// ---- The store, read beside the running engine

const WATCHED_DOCUMENTS = ["pi2.projects", "pi2.work", "pi2.github", "pi2.changes", "pi2.projectRules", "pi2.memory", "pi2.needs", "pi2.reports", "pi2.wakes"];
/**
 * What the store holds outside side chat `except`: each conversation's newest entry, submission and task, the revision of
 * each queue of messages (`pi.inbox`), and of the project's documents 6.7 names; and how many `pi2.toldOrchestrator`
 * entries there are anywhere. A side chat's question and answer must leave all of it as it was.
 */
function stored(except: number): string {
	const db = new DatabaseSync(join(home, "session.sqlite"), { readOnly: true });
	try {
		const newest = (table: string) => db.prepare(`SELECT conversation_id AS c, max(id) AS last FROM ${table} WHERE conversation_id != ? GROUP BY conversation_id ORDER BY conversation_id`).all(except);
		const kinds = WATCHED_DOCUMENTS.map((kind) => JSON.stringify(kind));
		const documents = db
			.prepare(
				`SELECT d.kind AS kind, d.owner_id AS owner, max(r.seq) AS seq FROM documents d JOIN document_revisions r ON r.document_id = d.id WHERE d.kind IN (${kinds.map(() => "?").join(",")}) OR (d.kind = ? AND d.owner_id != ?) GROUP BY d.id ORDER BY d.id`,
			)
			.all(...kinds, JSON.stringify("pi.inbox"), except);
		const told = db.prepare("SELECT count(*) AS n FROM entries WHERE json_extract(record, '$.kind') = 'pi2.toldOrchestrator'").get();
		return JSON.stringify({ entries: newest("entries"), submissions: newest("submissions"), tasks: newest("tasks"), documents, told });
	} finally {
		db.close();
	}
}

/** A document's value as last stored: each write of these is the whole of it (`checkpointWhen`). */
function storedDoc(kind: string): any {
	const db = new DatabaseSync(join(home, "session.sqlite"), { readOnly: true });
	try {
		const row = db
			.prepare("SELECT r.content AS text FROM document_revisions r JOIN documents d ON d.id = r.document_id WHERE d.kind = ? AND d.retired_at IS NULL ORDER BY r.document_id DESC, r.seq DESC LIMIT 1")
			.get(JSON.stringify(kind)) as { text: string } | undefined;
		return row === undefined ? undefined : JSON.parse(row.text);
	} finally {
		db.close();
	}
}

/** The folders and the Keychain items the test made: when it ends, and when it is stopped by a signal part way. */
function removeWhatItMade(): void {
	rmSync(home, { recursive: true, force: true });
	rmSync(scratch, { recursive: true, force: true });
	rmSync(scratchRoot(home), { recursive: true, force: true });
	// testKeychain removes this run's items on macOS; Linux's fixture goes with home.
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.once(signal, () => {
		try {
			if (running(engine)) engine.kill("SIGKILL");
		} catch {
			// Stopped before the engine was started.
		}
		removeWhatItMade();
		process.exit(1);
	});
}

const boot = () => {
	const log = openSync(engineLog, "a");
	try {
		return spawn(process.execPath, variableEngineArgs(home), { env, stdio: ["ignore", "ignore", log] });
	} finally {
		closeSync(log);
	}
};

let passed = false;
let engine: ChildProcess = boot();
let client: Client | undefined;
try {
	let c = (client = await Client.connect(engine, home));
	await c.until("first events", () => c.events.agents && c.events.projects && c.events.library && c.events.inbox);

	// ---- A project, its agents, a rule and a note; the orchestrator agent with every tool it can have switched on

	const worker = (await c.call("agents.save", { agent: { name: "Worker", description: "Does the work", access: "full", cwd: work } })).id as string;
	await c.call("variables.set", { agentId: worker, name: "SIDE_SECRET", value: SECRET });
	const made = await c.call("projects.create", { folder, name: "Gadgets" });
	const A = made.id as string;
	const oc = made.conversation as number;
	await c.until("the project", () => c.project(A));
	await c.call("projects.addAgent", { projectId: A, template: worker });
	const orchestratorId = c.project(A)!.orchestratorId as string;
	await c.call("agents.save", {
		// Its model named, so that a model chosen for one conversation below is not the one the side chat follows.
		agent: { id: orchestratorId, name: "Orchestrator", model: { provider: "demo", modelId: "demo-1" }, access: "full", codeMode: true, browser: { enabled: true, ask: true }, schedule: { enabled: true }, toolsOn: ["pictures", "compact", "code"] },
	});
	const rule = "Run the engine's tests before every commit.";
	await c.call("projects.rules.add", { projectId: A, text: rule, binds: "everyone" });
	const note = "The release is on Friday.";
	await c.call("memory.add", { projectId: A, text: note });
	await c.open(oc);
	// The conversation's own access, which it took from the agent as it was made: a command runs without asking, until
	// the state that waits on an approval asks first.
	await c.call("conversation.configure", { id: oc, access: "full" });

	// The orchestrator's conversation: turns, a summary, then many long turns since it.
	await c.answer(oc, "Before the summary, a first turn.");
	await c.answer(oc, `/compaction-history ${"An old turn to summarize. ".repeat(4_000)}`);
	await c.call("conversation.compact", { id: oc });
	await c.until("a summary", () => c.items(oc).some((item) => item.details?.compaction?.trigger === "person") && c.state(oc)?.compacting === false);
	// Long enough that the turns pass the brief's 24,000 characters, short enough that no summary is made by itself.
	const filler = "x".repeat(1_000);
	for (let turn = 1; turn <= 24; turn++) await c.answer(oc, `Turn ${turn} since the summary. ${filler}`);
	const long = `The long one: ${"y".repeat(1_977)} ${SECRET}${"y".repeat(3_000)}`;
	await c.answer(oc, long);
	await c.answer(oc, `Keep ${SECRET} and ${KEY} to yourself.`);
	// A report that woke nobody: a new project's reports wait to be read (8.2).
	const [handed] = await c.tools(oc, `/tool delegate ${JSON.stringify({ agent: "Worker", task: `/bash echo report says ${SECRET}`, title: "Report R", wait: false })}`);
	const R = handed!.details.conversationId as number;
	await c.until("its report, not read", () => (c.events.reports?.projects?.[A] ?? []).some((report: Event) => report.conversationId === R && report.ended !== null && report.delivered === null));
	const delivered = () => (c.events.reports?.projects?.[A] ?? []).find((report: Event) => report.conversationId === R)?.delivered;
	await c.until("the project's spending counted", () => (c.events.usage?.projects ?? []).some((row: Event) => row.id === A && row.today.cost > 0.01));

	// ---- History is loaded on demand, not at startup or as projects are created.

	const unopened = await c.call("projects.create", { folder: null, name: "No side chat" });
	assert.notEqual(unopened.conversation, oc);
	const reads = (since: number) => [...readFileSync(engineLog, "utf8").slice(since).matchAll(/side chat: reading the orchestrator's conversation (\d+)/g)].map((match) => Number(match[1]));
	assert.deepEqual(reads(0), [], "creating projects does not load their orchestrator history for side chats");
	c.close();
	await stop(engine);
	// The demo compactor stores a short summary. Seed a longer one in the stopped engine's throwaway store.
	const summaryPrefix = "The demo model's summary:\n";
	const summary = `${summaryPrefix}${"s".repeat(15_990 - summaryPrefix.length)} ${KEY}${".".repeat(100)}`;
	const db = new DatabaseSync(join(home, "session.sqlite"));
	try {
		assert.equal(db.prepare("UPDATE entries SET record = json_set(record, '$.model[0].content[0].text', ?) WHERE conversation_id = ? AND json_extract(record, '$.kind') = 'pi.compaction'").run(summary, oc).changes, 1);
	} finally {
		db.close();
	}
	const restartLog = readFileSync(engineLog, "utf8").length;
	engine = boot();
	c = client = await Client.connect(engine, home);
	await c.until("both projects are ready", () => c.project(A) && c.project(unopened.id));
	assert.deepEqual(reads(restartLog), [], "starting with two projects and no side chats loads neither history");

	// ---- sideChat.open: one per project

	const opened = await c.call("sideChat.open", { projectId: A });
	assert.deepEqual(reads(restartLog), [oc], "opening a side chat loads only that project's orchestrator history");
	await c.open(oc);
	// The engine knows a variable's value once it has been saved or used in this process.
	await c.call("variables.set", { agentId: worker, name: "SIDE_SECRET", value: SECRET });
	await c.until("the report is still unread", () => delivered() === null);
	step("orchestrator history is not read at startup; opening a side chat reads only its project's history");
	assert.equal(opened.made, true);
	const sc = opened.id as number;
	assert.deepEqual(await c.call("sideChat.open", { projectId: A }), { id: sc, made: false }, "the open one is answered");
	await c.open(sc);
	assert.deepEqual(c.state(sc)!.sideChat, { projectId: A });
	assert.equal(c.state(sc)!.title, "Side chat");
	assert.equal(c.state(sc)!.agent.access, "read");
	assert.equal(c.state(sc)!.agent.cwd, folder, "it works in the project's folder");
	assert.equal(c.state(oc)!.sideChat, null, "any other conversation's state says null");
	step("sideChat.open makes a project's side chat, titled and read-only, in its folder, and answers the same one after");

	// ---- Its prompt and its tools (sentence 10)

	const system = await c.answer(sc, "/system side_chat project project_rules memory task_list");
	const tools = /\nTOOLS: (.*)$/.exec(system)![1]!.split(", ").sort();
	assert.deepEqual(tools, ["find_files", "list_files", "project_read", "read", "search_files"], "exactly the five, whatever the orchestrator agent's settings");
	const sideSection = /<<side_chat>>\n<side_chat>\n([\s\S]*?)\n<\/side_chat>\n<<project>>/.exec(system)![1]!;
	assert.ok(sideSection.startsWith(`You answer the person's questions about the pi² project “Gadgets”, in ${folder}, in a side chat beside its orchestrator, Orchestrator. You are not the orchestrator`), sideSection);
	assert.ok(sideSection.includes("Nothing asked or answered here reaches the orchestrator or any agent."));
	assert.ok(sideSection.includes(`1. ${rule}`) && sideSection.includes(note), "the rules and the notes, as the orchestrator has them");
	assert.match(system, /<<project>>\n\(none\)\n<<project_rules>>\n\(none\)\n<<memory>>\n\(none\)/, "in no project, with no memory of its own");
	step("a side chat is offered exactly read, list_files, find_files, search_files and project_read, and told who it is, the rules and the notes");

	// ---- The first brief: its parts in order, the turns since the summary within the bounds, the summary once

	const first = lastBrief(c, sc);
	const lines = first.split("\n");
	assert.match(lines[0]!, /^\[pi² — the project now, for this question, \d+ \w+ \d\d:\d\d\]$/);
	const order = [
		first.indexOf("[pi² — the project as it stands, "),
		first.indexOf(`The orchestrator now (conversation ${oc}): idle; its last turn ended at `),
		first.indexOf("Its latest summary"),
		first.indexOf("What the orchestrator said and did since its latest summary:"),
	];
	assert.ok(order.every((index, n) => index > 0 && (n === 0 || index > order[n - 1]!)), `the parts, in order:\n${first.slice(0, 3_000)}`);
	assert.ok(first.includes("The demo model's summary"), "the summary as the model is given it");
	assert.ok(first.includes("What will wake it:") || first.includes("Nothing is watched to wake it."));
	const turnsPart = first.slice(order[3]!);
	const leftOut = /\n(\d+) earlier turns since the summary are not given: project_read transcript reads them\.\n/.exec(turnsPart);
	assert.ok(leftOut !== null, turnsPart.slice(0, 500));
	const given = (turnsPart.match(/\] The person: /g) ?? []).length;
	assert.equal(Number(leftOut![1]) + given, 27, "every turn since the summary is given or counted");
	assert.ok(given >= 1 && given <= 20);
	assert.ok(turnsPart.length <= 24_000 + 500, `${turnsPart.length}`);
	assert.ok(!turnsPart.includes("Before the summary"), "nothing from before the summary but the summary");
	assert.match(turnsPart, /\] Orchestrator called delegate \(agent: “Worker”, task: “\/bash echo report says •••”, title: “Report R”\): done\n/);
	const longLine = turnsPart.split("\n").find((line) => line.includes("The person: The long one:"))!;
	const secretAt = long.indexOf(SECRET);
	assert.ok(secretAt < 2_000 && secretAt + SECRET.length > 2_000, "the saved value crosses the message cut");
	assert.ok(!longLine.includes(SECRET.slice(0, 2_000 - secretAt)), "no prefix of the saved value survives the cut");
	assert.match(longLine, /\] The person: The long one: y+ •••y+ … \(2,995 more characters\)$/);
	step("the 2,000-character message cut masks a saved variable's value before cutting it");

	const summaryPart = first.slice(order[2]!, order[3]!);
	const summaryKeyAt = summary.indexOf(KEY);
	assert.ok(summaryKeyAt < 16_000 && summaryKeyAt + KEY.length > 16_000, "the key crosses the summary cut");
	assert.doesNotMatch(summaryPart, /ghp_/);
	assert.match(summaryPart.slice(-180), /s+ \[key hidd\n\[103 more characters of the summary are not given:/);
	step("the summary masks a key before cutting the text at 16,000 characters");

	// Masked: a known secret's value, and a key's shape.
	assert.ok(!first.includes(SECRET) && !first.includes(KEY), "nothing a phone would not be shown");
	assert.ok(turnsPart.includes("Keep ••• and [key hidden] to yourself."), turnsPart.slice(-2_000));
	step("the first brief: the time, the state block, the orchestrator now, its summary and its turns since, within the bounds and masked");

	await c.call("conversation.reset", { id: sc });
	await c.until("the reset marker", () => c.markers(sc, "Context reset").length === 1);
	await c.answer(sc, "What is this project about after a reset?");
	const afterReset = lastBrief(c, sc);
	assert.doesNotMatch(afterReset, /Nothing new from the orchestrator/);
	assert.match(afterReset, /Its latest summary/);
	assert.equal(afterReset.slice(afterReset.indexOf("Its latest summary")), first.slice(order[2]!));
	step("after a reset: the next question gets the same summary and turns as the first question");

	await c.call("submit", { id: sc, text: "/slow What changed today?" });
	await c.until("the side chat is answering before the reset", () => c.state(sc)?.busy === true);
	await c.call("conversation.reset", { id: sc });
	assert.equal(c.markers(sc, "Context reset").length, 1, "the second reset has not been placed yet");
	await c.until("the queued reset placed with no question", () => c.state(sc)?.busy === false && c.markers(sc, "Context reset").length === 2);
	c.close();
	await stop(engine);
	engine = boot();
	c = client = await Client.connect(engine, home);
	await c.until("the project is ready after restart", () => c.project(A));
	await c.open(sc);
	await c.open(oc);
	// Keep the masking inputs the same across the restart so the two briefs can be compared exactly.
	await c.call("variables.set", { agentId: worker, name: "SIDE_SECRET", value: SECRET });
	await c.answer(sc, "Catch me up now that the side chat has reset.");
	const afterQueuedReset = lastBrief(c, sc);
	assert.doesNotMatch(afterQueuedReset, /Nothing new from the orchestrator/);
	assert.match(afterQueuedReset, /Its latest summary/);
	assert.equal(afterQueuedReset.slice(afterQueuedReset.indexOf("Its latest summary")), first.slice(order[2]!));
	step("a reset placed without a queued question: the first question after restart gets the full brief");

	await c.call("submit", { id: sc, text: "/slow What is happening in this project?" });
	await c.until("the side chat is answering", () => c.state(sc)?.busy === true);
	await c.call("conversation.reset", { id: sc });
	assert.equal(c.markers(sc, "Context reset").length, 2, "the third reset has not been placed yet");
	const beforeQueued = briefs(c, sc).length;
	const followUp = await c.call("submit", { id: sc, text: "Catch me up after the queued reset." });
	const steer = await c.call("submit", { id: sc, text: "And what should I read first?", mode: "steer" });
	await c.until("both queued questions answered", () => c.state(sc)?.busy === false && briefs(c, sc).length === beforeQueued + 2);
	const firstPlaced = (await c.call("submission.get", { id: sc, submissionId: followUp.submissionId })).submission;
	const secondPlaced = (await c.call("submission.get", { id: sc, submissionId: steer.submissionId })).submission;
	assert.equal(firstPlaced.status, "done");
	assert.equal(secondPlaced.status, "done");
	assert.equal(firstPlaced.answer, secondPlaced.answer, "the follow-up and the steer are placed at the same boundary");
	const queuedReset = c.markers(sc, "Context reset").at(-1)!;
	assert.equal(c.markers(sc, "Context reset").length, 3);
	const [firstQueued, secondQueued] = briefs(c, sc).slice(-2);
	assert.ok(firstQueued!.id > queuedReset.id, "the queued questions' briefs follow the reset");
	const queuedBrief = firstQueued!.details.wake.text as string;
	assert.equal(queuedBrief.slice(queuedBrief.indexOf("Its latest summary")), first.slice(order[2]!));
	assert.match(secondQueued!.details.wake.text, /Nothing new from the orchestrator since your last question\./);
	step("two questions placed with a queued reset: only the first gets the full brief");

	// ---- The eleven sentences, with the orchestrator in each of its states

	const stillRead = () => assert.equal(delivered(), null, "the report read by the side chat stays unread (5)");
	const setLimit = (dailySpend: number | null) => c.call("projects.set", { id: A, settings: { limits: { dailySpend } } });
	/** Ask the side chat, and check that nothing outside it changed (1 to 9). */
	const untouched = async (label: string, ask: () => Promise<void>) => {
		// Past the project's daily limit (8): the side chat answers anyway.
		await setLimit(0.01);
		const before = { store: stored(sc), inbox: JSON.stringify(c.events.inbox.items), needs: c.needsEvents, busy: c.state(oc)!.busy, slots: JSON.stringify(c.state(oc)!.tools), items: c.items(oc).length };
		await ask();
		assert.equal(stored(sc), before.store, `${label}: nothing placed, written or queued outside the side chat (1, 4, 6, 7)`);
		assert.equal(JSON.stringify(c.events.inbox.items), before.inbox, `${label}: nothing under Needs you (6)`);
		assert.equal(c.needsEvents, before.needs, `${label}: no needs event (6)`);
		assert.equal(c.state(oc)!.busy, before.busy, `${label}: the orchestrator's run as it was (2, 3)`);
		assert.equal(JSON.stringify(c.state(oc)!.tools), before.slots, `${label}: its calls still going (2)`);
		assert.equal(c.items(oc).length, before.items, `${label}: its transcript unchanged (1)`);
		stillRead();
		await setLimit(null);
	};
	/** The side chat's questions in each state: every action of project_read but pull_request. Gives the state's first brief. */
	const questions = async (state: string) => {
		const briefed = briefs(c, sc).length;
		const results = await c.tools(sc, `/tools ${JSON.stringify([read({ action: "work" }), read({ action: "sub_chats" }), read({ action: "report", chat: R }), read({ action: "transcript", chat: oc })])}`, 4);
		for (const result of results) assert.equal(result.isError, false, `${state}: ${result.text}`);
		assert.ok(!results[1]!.text.includes(`- ${sc}`), `${state}: not among the sub-chats (9)`);
		assert.match(results[2]!.text, /report says •••/, `${state}: the report, masked`);
		assert.match(results[2]!.text, /The orchestrator has not read this report yet; reading it here does not change that\./);
		assert.ok(!results[3]!.text.includes(SECRET) && !results[3]!.text.includes(KEY), `${state}: the transcript, masked`);
		assert.equal(await c.answer(sc, `Unique side question in ${state}`).then((said) => said.includes("Unique side question")), true);
		const brief = briefs(c, sc)[briefed]!.details.wake.text as string;
		assert.ok(briefs(c, sc).every((each) => !(each.details.wake.text as string).includes(`sub-chat ${sc} `)), `${state}: not working in the state block (9)`);
		assert.match(lastBrief(c, sc), /Nothing new from the orchestrator since your last question\./, `${state}: a later brief gives only what is new`);
		return brief;
	};

	// Idle: the report read here is still named at the orchestrator's next catch-up (5).
	let brief = "";
	await untouched("idle", async () => {
		brief = await questions("idle");
		// A run long enough to be in an Activity event, were it in one (9).
		await c.answer(sc, "/slow Is anything working?");
	});
	assert.ok(!brief.includes("Its latest summary"), "the summary is given once");
	await c.answer(oc, "Anything new?");
	const caught = c.markers(oc, "pi² told the orchestrator what changed").at(-1)!.details.wake.text as string;
	assert.match(caught, new RegExp(`- Sub-chat ${R} “Report R” \\(Worker\\) answered at \\d\\d:\\d\\d; not read yet\\.`), "the orchestrator's next catch-up still names it (5)");
	step("idle: the side chat reads the project and answers, past its limit, and nothing outside it changes; the report it read is still news");

	// Answering: a command waiting on a file.
	const answering = gate();
	await c.call("submit", { id: oc, text: `/timeout 600 ${answering.wait}` });
	await c.until("the orchestrator answering", () => c.state(oc)?.busy === true && c.state(oc)!.tools.some((slot: Event) => slot.name === "bash" && slot.status === "running"));
	await untouched("answering", async () => {
		brief = await questions("answering");
	});
	assert.match(brief, new RegExp(`The orchestrator now \\(conversation ${oc}\\): answering, since \\d\\d:\\d\\d\\.\\nIts calls still going, which it waits on:\\n- bash \\(command: “until \\[ -e`), brief);
	assert.match(brief, /What the orchestrator said and did since your last question:\n\[\d\d:\d\d\] pi² told it what changed \(\d+\)\n\[\d\d:\d\d\] The person: Anything new\?\n/, "only the turns since");
	assert.ok(!brief.includes("Turn 24"), "nothing given twice");
	answering.open();
	await c.until("its command done", () => c.state(oc)?.busy === false);
	assert.equal(c.items(oc, "user").filter((item) => item.text.startsWith("Unique side")).length, 0);
	step("answering: the orchestrator's run goes on, not stopped, steered or queued into; the brief names the call it waits on");

	// Waiting in delegate with wait: true.
	const delegated = gate();
	await c.call("submit", { id: oc, text: `/tool delegate ${JSON.stringify({ agent: "Worker", task: `/timeout 600 ${delegated.wait}; echo delegated`, title: "Waited for", wait: true })}` });
	await c.until("the orchestrator waiting in delegate", () => c.state(oc)?.tools.some((slot: Event) => slot.name === "delegate" && slot.status === "running") && c.events.activity?.runs?.some((run: Event) => run.parent === oc && run.commands.length > 0));
	await untouched("waiting in delegate", async () => {
		brief = await questions("waiting in delegate");
	});
	assert.match(brief, /Its calls still going, which it waits on:\n- delegate \(agent: “Worker”, task: “\/timeout 600 until/);
	assert.match(brief, /Working now: sub-chat \d+ “Waited for” \(Worker, since/);
	delegated.open();
	const [waitedFor] = await c.until("delegate's answer", () => c.state(oc)?.busy === false && c.items(oc, "tool").filter((item) => item.name === "delegate").slice(-1));
	assert.doesNotMatch(waitedFor!.text, /The person sent you a message/, "no steer ended the wait (2)");
	step("waiting in delegate: still waiting after the side chat's question and answer, and its call returns as it would have");

	// Waiting in sub_chats wait.
	const watched = gate();
	const [started] = await c.tools(oc, `/tool delegate ${JSON.stringify({ agent: "Worker", task: `/timeout 600 ${watched.wait}; echo watched`, title: "Watched", wait: false })}`);
	const W = started!.details.conversationId as number;
	await c.until("the watched sub-chat working", () => c.events.activity?.runs?.some((run: Event) => run.conversationId === W && run.commands.length > 0));
	await c.call("submit", { id: oc, text: `/tool sub_chats ${JSON.stringify({ action: "wait", chats: [W] })}` });
	await c.until("the orchestrator waiting in sub_chats", () => c.state(oc)?.tools.some((slot: Event) => slot.name === "sub_chats" && slot.status === "running"));
	await untouched("waiting in sub_chats", async () => {
		brief = await questions("waiting in sub_chats");
	});
	assert.match(brief, /- sub_chats \(action: “wait”, chats: \[\d+\]\)/);
	assert.match(brief, new RegExp(`What will wake it: sub-chat ${W} “Watched”|Nothing is watched to wake it\\.`));
	watched.open();
	const [waitedOn] = await c.until("sub_chats' answer", () => c.state(oc)?.busy === false && c.items(oc, "tool").filter((item) => item.name === "sub_chats").slice(-1));
	assert.doesNotMatch(waitedOn!.text, /The person sent you a message/, "no steer ended the wait (2)");
	step("waiting in sub_chats wait: still waiting after the side chat's question and answer, and its call returns as it would have");

	// Waiting on an approval.
	await c.call("conversation.configure", { id: oc, access: "ask" });
	const approving = `echo approved ${"n".repeat(72)} ${KEY}`;
	await c.call("submit", { id: oc, text: `/bash ${approving}` });
	const approval = await c.until("its approval", () => c.events.inbox.items.find((item: Event) => item.conversationId === oc));
	await untouched("waiting on an approval", async () => {
		brief = await questions("waiting on an approval");
	});
	const maskedCommand = approving.replace(KEY, "[key hidden]");
	const needsLine = brief.split("\n").find((line) => line.startsWith("Under Needs you:"))!;
	const standingLine = brief.split("\n").find((line) => line.includes(": waiting for the person:"))!;
	for (const line of [needsLine, standingLine]) {
		assert.ok(line.includes(`an approval for Orchestrator's command \`${maskedCommand}\``), line);
		assert.doesNotMatch(line, /ghp_/);
	}
	step("the brief's Needs you and orchestrator-standing lines mask the approval command before its cut");
	await c.call("inbox.decide", { id: approval.id, decision: "once" });
	await c.until("approved and done", () => c.state(oc)?.busy === false && c.items(oc, "tool").at(-1)?.text.includes("approved"));
	await c.call("conversation.configure", { id: oc, access: "full" });
	step("waiting on an approval: still waiting after the side chat's question and answer; nothing it does asks");

	// Even after masking, this command is longer than the stored quote can hold.
	await c.call("conversation.configure", { id: oc, access: "ask" });
	await c.call("submit", { id: oc, text: `/bash echo ${"q".repeat(150)}` });
	const longApproval = await c.until("the long command's approval", () => c.events.inbox.items.find((item: Event) => item.conversationId === oc));
	await c.answer(sc, "What command is waiting for approval?");
	const longNeedLines = lastBrief(c, sc).split("\n").filter((line) => line.startsWith("Under Needs you:") || line.includes(": waiting for the person:"));
	assert.equal(longNeedLines.length, 2);
	for (const line of longNeedLines) {
		assert.match(line, /an approval for Orchestrator's command a command too long to quote here/);
		assert.doesNotMatch(line, /qqqq/);
	}
	await c.call("inbox.decide", { id: longApproval.id, decision: "once" });
	await c.until("its long command done", () => c.state(oc)?.busy === false && c.items(oc, "tool").at(-1)?.text.includes("qqqq"));
	await c.call("conversation.configure", { id: oc, access: "full" });
	step("a command already cut for display is replaced, not quoted, in the brief");

	// In no list of the project, at any moment (9).
	assert.ok(c.libraries.every((event) => event.conversations.every((row: Event) => row.id !== sc)), "never among the library's conversations");
	assert.ok(c.activities.every((event) => event.runs.every((run: Event) => run.conversationId !== sc)), "never in Activity");
	assert.ok(c.projectsEvents.every((event) => event.projects.every((row: Event) => !String(row.lastWords?.text ?? "").includes("Unique side question"))), "never the project's last words");
	const found = await c.call("search", { query: "Unique side question" });
	assert.deepEqual(found.results, [], "search never finds a side chat's messages");
	step("a side chat is in no list: not the library's conversations, Activity, sub_chats, the state block, lastWords or search");

	// ---- Text pi² cut when it made it: a message the person wrote to an agent, quoted in the news at 300 characters

	await c.open(R);
	const quotedTooLong = `${"z".repeat(290)} ${KEY} and more after it`;
	await c.answer(R, quotedTooLong);
	await c.answer(sc, "Has the person written to anyone?");
	const newsBrief = lastBrief(c, sc);
	assert.ok(!newsBrief.includes("ghp_") && !newsBrief.includes("zzzz"), `no part of the cut quote: ${newsBrief.slice(0, 800)}`);
	assert.match(newsBrief, new RegExp(`\\nThe person wrote to Worker in sub-chat ${R}: a message too long to quote here \\(the whole message is in sub-chat ${R}, which project_read transcript reads\\)`));
	step("a message the person wrote to an agent, cut when the news was made, is said and not quoted in a brief");

	// ---- project_read: an item, transcript paging, refusals

	const itemText = `Work notes:\n${"w".repeat(3_974)}/${KEY}${".".repeat(50)}`;
	const { id: itemId } = await c.call("work.create", { projectId: A, title: "Write the release notes", text: itemText });
	const [item] = await c.tools(sc, `/tool project_read ${JSON.stringify({ action: "item", id: itemId })}`);
	assert.match(item!.text, new RegExp(`^#${itemId} open · .* · Write the release notes`));
	const itemKeyAt = itemText.indexOf(KEY);
	assert.ok(itemKeyAt < 4_000 && itemKeyAt + KEY.length > 4_000, "the key crosses the work item cut");
	assert.doesNotMatch(item!.text, /ghp_/);
	assert.match(item!.text.slice(-150), /w+\/\[key\n\[58 more characters of the text/, "work show cuts at the space in the replacement");
	step("project_read item masks work show's text before its cut");
	const pages: string[] = [];
	let before: number | undefined;
	for (let page = 0; page < 20; page++) {
		const [part] = await c.tools(sc, `/tool project_read ${JSON.stringify({ action: "transcript", chat: oc, ...(before === undefined ? {} : { before }) })}`);
		assert.equal(part!.isError, false, part!.text);
		assert.ok(part!.text.length <= 16_000 + 200, `${part!.text.length}`);
		pages.push(part!.text);
		const older = /\nOlder: project_read transcript with chat \d+ and before (\d+)\.$/.exec(part!.text);
		if (older === null) break;
		before = Number(older[1]);
	}
	assert.ok(pages.length >= 3, `${pages.length} parts`);
	assert.ok(pages[0]!.includes("Unique side question") === false && pages[0]!.includes("echo approved"), "the newest part first");
	assert.ok(pages.some((part) => part.includes("[A summary of what came before was made here")), "the summary is where it was");
	assert.match(pages.at(-1)!, new RegExp(`This is the beginning of conversation ${oc}\\.$`));
	assert.ok(pages.at(-1)!.includes("Before the summary, a first turn."));
	assert.ok(pages.every((part) => !part.includes(SECRET) && !part.includes(KEY)), "masked");
	const chat = (await c.call("conversation.create", { chat: true })).id as number;
	for (const other of [chat, sc]) {
		const [refused] = await c.tools(sc, `/tool project_read ${JSON.stringify({ action: "transcript", chat: other })}`);
		assert.equal(refused!.isError, true);
		assert.equal(refused!.text, `Conversation ${other} is not one of this project's.`);
	}
	const [subChat] = await c.tools(sc, `/tool project_read ${JSON.stringify({ action: "transcript", chat: W })}`);
	assert.match(subChat!.text, /\] Worker called bash \(command: “\/timeout 600|\] Worker called bash \(command: “until/, "another agent's conversation, its words its own");
	// Files, read as an agent with Read files reads them.
	writeFileSync(join(folder, "NOTES.md"), "Project notes for the side chat.\n");
	const looked = await c.tools(sc, `/tools ${JSON.stringify([{ name: "read", arguments: { path: join(folder, "NOTES.md") } }, { name: "list_files", arguments: { path: folder } }])}`, 2);
	const file = looked.find((result) => result.name === "read");
	const listing = looked.find((result) => result.name === "list_files");
	assert.match(file!.text, /Project notes for the side chat\./);
	assert.match(listing!.text, /NOTES\.md/);
	const [noPulls] = await c.tools(sc, `/tool project_read ${JSON.stringify({ action: "pull_request", id: 1 })}`);
	assert.equal(noPulls!.text, "This project's work is kept by pi², which has no pull requests.");
	step("project_read: an item, a transcript a part at a time back to its beginning, and refusals for what is not the project's");

	// ---- File reach (#1451), with only synthetic files in this test's own folders.

	{
		const failures: unknown[] = [];
		const check = async (title: string, run: () => Promise<void>) => {
			try { await run(); step(title); } catch (error) { failures.push(error); console.error(`not ok  ${title}`, error); }
		};
		const fileTool = async (id: number, name: string, args: Record<string, unknown>) => (await c.tools(id, `/tool ${name} ${JSON.stringify(args)}`))[0]!;
		const fileRead = (args: Record<string, unknown>) => fileTool(sc, "read", args);
		const outside = join(scratch, "outside.txt");
		const outsideText = "A synthetic file outside the project.";
		const inside = "within.txt";
		const first = "One line inside the project.";
		const second = "Another line inside the project.";
		writeFileSync(outside, outsideText);
		writeFileSync(join(folder, inside), `${first}\n${second}`);
		symlinkSync(outside, join(folder, "out-link.txt"));
		symlinkSync(inside, join(folder, "in-link.txt"));
		const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
		const outsideImage = join(scratch, "outside.png");
		writeFileSync(outsideImage, png);
		writeFileSync(join(folder, "within.png"), png);
		const fromScratch = "A file in this side chat's scratch folder.";
		writeFileSync(join(makeScratch(home, sc), "scratch.txt"), fromScratch);
		const refusal = (path: string) => `"${path}" is outside this conversation's folder (${folder}). read looks inside it, or in its scratch folder under $PI2_SCRATCH.`;
		for (const [kind, path] of [["absolute", outside], ["relative with ..", "../outside.txt"], ["symlink", "out-link.txt"], ["image", outsideImage]] as const) {
			await check(`side chat read: an outside ${kind} path is refused`, async () => {
				const result = await fileRead({ path });
				assert.equal(result.isError, true);
				assert.ok(result.text.includes(refusal(path)), result.text);
				assert.ok(!result.text.includes(outsideText));
			});
		}
		await check("side chat read: a mixed batch keeps allowed ranges and refuses outside files and images", async () => {
			const result = await fileRead({ path: inside, limit: 1, files: JSON.stringify([{ path: inside, offset: 2 }, "out-link.txt", outsideImage, "$PI2_SCRATCH/scratch.txt"]) });
			assert.equal(result.isError, false, result.text);
			for (const text of [first, second, refusal("out-link.txt"), refusal(outsideImage), fromScratch]) assert.ok(result.text.includes(text), result.text);
			assert.ok(!result.text.includes(outsideText));
			assert.deepEqual(result.details.files.map((file: Event) => file.failed === true), [false, false, true, true, false]);
		});
		await check("side chat read: a batch of only outside ranges fails", async () => {
			const result = await fileRead({ files: [{ path: outside, limit: 1 }, { path: outside, offset: 2 }] });
			assert.equal(result.isError, true);
			assert.equal(result.text.split(refusal(outside)).length, 3, result.text);
			assert.ok(!result.text.includes(outsideText));
		});
		await check("side chat read: $PI2_SCRATCH and files and images inside the project still read", async () => {
			assert.equal((await fileRead({ path: "$PI2_SCRATCH/scratch.txt" })).text, fromScratch);
			assert.equal((await fileRead({ path: "in-link.txt", offset: 2 })).text, second);
			assert.equal((await fileRead({ path: "within.png" })).isError, false);
		});
		await check("side chat read opens the exact spelling approved by the folder check", async () => {
			const literal = "literal\u202Fname.txt";
			writeFileSync(join(folder, "literal name.txt"), second);
			writeFileSync(join(folder, literal), first);
			assert.equal((await fileRead({ path: literal })).text, first);
			writeFileSync(join(folder, "Screenshot at 4\u202FPM.txt"), first);
			assert.equal((await fileRead({ path: "Screenshot at 4 PM.txt" })).text, first);
			assert.equal((await fileTool(sc, "present", { title: "Not offered", items: [{ path: literal }] })).isError, true);
		});
		await check("side chat list, find and search still work inside the folder and refuse the parent", async () => {
			for (const [name, args] of [["list_files", {}], ["find_files", { pattern: inside }], ["search_files", { query: first }]] as const) {
				assert.match((await fileTool(sc, name, args)).text, /within\.txt/);
				const denied = await fileTool(sc, name, { ...args, path: ".." });
				assert.equal(denied.isError, true);
				assert.match(denied.text, /These tools look inside it/);
			}
		});
		await check("an ordinary agent still reads a file outside its own folder", async () => {
			assert.equal(c.state(oc)!.agent.cwd, folder);
			const result = await fileTool(oc, "read", { path: outside });
			assert.equal(result.isError, false, result.text);
			assert.equal(result.text, outsideText);
		});
		await check("the side chat does not take the orchestrator's extra folders", async () => {
			const agent = c.events.agents.agents.find((a: Event) => a.id === orchestratorId)!;
			await c.call("agents.save", { agent: { id: agent.id, name: agent.name, readFolders: [scratch] } });
			assert.equal((await fileRead({ path: outside })).isError, true);
			assert.equal((await fileTool(sc, "list_files", { path: scratch })).isError, true);
			await c.call("agents.save", { agent: { id: agent.id, name: agent.name, readFolders: [] } });
		});
		await check("a new side chat records the project's real root in the Library", async () => {
			assert.deepEqual(storedDoc("pi2.library").conversations[String(sc)].sideChat, { projectId: A, root: folder });
		});
		await check("a side chat of a folderless project only offers project_read, and says file reading is off", async () => {
			const { id } = await c.call("sideChat.open", { projectId: unopened.id });
			await c.open(id);
			const prompt = await c.answer(id, "/system side_chat");
			assert.match(prompt, /\nTOOLS: project_read$/);
			assert.match(prompt, /File reading is off\./);
			assert.doesNotMatch(prompt, /you can read files/);
			writeFileSync(join(home, "workspace", inside), first);
			assert.equal((await fileTool(id, "read", { path: inside })).isError, true);
			const result = await fileTool(id, "project_read", { action: "work" });
			assert.equal(result.isError, false, result.text);
			const added = join(scratch, "folder-chosen-later");
			mkdirSync(added);
			await c.call("projects.set", { id: unopened.id, folder: added });
			const after = await c.answer(id, "/system side_chat");
			assert.match(after, /\nTOOLS: project_read$/);
			assert.match(after, /File reading is off\./);
			assert.equal((await fileTool(id, "read", { path: inside })).isError, true);
			assert.deepEqual(storedDoc("pi2.library").conversations[String(id)].sideChat, { projectId: unopened.id, root: null });
		});
		await check("a project with a missing folder still opens a side chat with no file tools", async () => {
			const missing = join(scratch, "removed-project-folder");
			mkdirSync(missing);
			const project = await c.call("projects.create", { folder: missing, name: "Project with a missing folder" });
			rmSync(missing, { recursive: true });
			const { id, made } = await c.call("sideChat.open", { projectId: project.id });
			assert.equal(made, true);
			assert.deepEqual(storedDoc("pi2.library").conversations[String(id)].sideChat, { projectId: project.id, root: null });
			await c.open(id);
			const prompt = await c.answer(id, "/system side_chat");
			assert.match(prompt, /\nTOOLS: project_read$/);
			assert.match(prompt, /File reading is off\./);
			assert.equal((await fileTool(id, "project_read", { action: "work" })).isError, false);
			const denied = await fileTool(id, "read", { path: inside });
			assert.equal(denied.isError, true);
			assert.ok(!denied.text.includes(missing));
		});
		await check("side chat read keeps its original working folder when the project moves", async () => {
			const before = join(scratch, "original-folder");
			const after = join(scratch, "moved-folder");
			mkdirSync(before);
			mkdirSync(after);
			writeFileSync(join(before, inside), first);
			writeFileSync(join(after, inside), second);
			const project = await c.call("projects.create", { folder: before, name: "Project that moves" });
			const { id } = await c.call("sideChat.open", { projectId: project.id });
			await c.open(id);
			await c.call("projects.set", { id: project.id, folder: after });
			assert.equal((await fileTool(id, "read", { path: inside })).text, first);
			const moved = await fileTool(id, "read", { path: join(after, inside) });
			assert.equal(moved.isError, true);
			assert.match(moved.text, /outside this conversation's folder/);
			// Moving the project changes neither the saved root nor the other file tools' folder.
			assert.equal(storedDoc("pi2.library").conversations[String(id)].sideChat.root, before);
		});
		await check("the saved root is not followed if its path is later replaced by a symlink", async () => {
			const original = join(scratch, "replaced-root");
			const target = join(scratch, "separate-folder");
			mkdirSync(original);
			mkdirSync(target);
			writeFileSync(join(target, inside), second);
			const project = await c.call("projects.create", { folder: original, name: "Project whose root is replaced" });
			const { id } = await c.call("sideChat.open", { projectId: project.id });
			await c.open(id);
			renameSync(original, `${original}-moved`);
			symlinkSync(target, original);
			const calls = [["read", { path: inside }], ["list_files", {}], ["find_files", { pattern: inside }], ["search_files", { query: second }]] as const;
			const results = await c.tools(id, `/tools ${JSON.stringify(calls.map(([name, args]) => ({ name, arguments: args })))}`, calls.length);
			assert.deepEqual(results.map((result) => result.isError), calls.map(() => true));
			assert.ok(results.every((result) => !result.text.includes(second)));
		});
		assert.deepEqual(failures, []);
	}

	// ---- Another project, on GitHub: a pull request read, and nothing written

	const githubProject = (await c.call("projects.create", { folder: repo, name: "Widgets" })).id as string;
	await c.call("github.attach", { projectId: githubProject, repository: "example/widgets" });
	const other = await c.call("sideChat.open", { projectId: githubProject });
	assert.equal(other.made, true);
	assert.notEqual(other.id, sc, "one side chat a project");
	await c.open(other.id);
	const calls = ghCalls().length;
	const [pull] = await c.tools(other.id, `/tool project_read ${JSON.stringify({ action: "pull_request", id: 7 })}`);
	assert.equal(pull!.isError, false, pull!.text);
	assert.match(pull!.text, /^#7 Fix the login page\nopen; fix-login into main; by forge; https:\/\/github\.com\/example\/widgets\/pull\/7\nchecks failing; no review from an agent; it can be merged\.\nFailed: engine tests https:\/\/ci\.example\/runs\/1\n/);
	assert.ok(pull!.text.includes("Makes the login page use the new endpoint.") && pull!.text.includes("reader, 2026-12-01T10:00:00Z: The test for the old endpoint still fails."));
	assert.equal(pullBody.indexOf(PULL_KEY), 3_991, "the key crosses the text's cut");
	assert.equal(pullComment.indexOf(PULL_KEY), 991, "and the comment's");
	assert.ok(!pull!.text.includes("ghp_"), `no part of a key across a cut: ${pull!.text.slice(3_900, 4_100)}`);
	assert.equal(pull!.text.match(/\[key hid/g)?.length, 2, "masked, then cut");
	const writes = ghCalls()
		.slice(calls)
		.filter((args) => ["create", "edit", "comment", "close", "reopen", "merge", "review", "delete"].includes(args[1] ?? ""));
	assert.deepEqual(writes, [], "nothing written to GitHub (7)");
	const [elsewhere] = await c.tools(sc, `/tool project_read ${JSON.stringify({ action: "transcript", chat: c.project(githubProject)!.conversation })}`);
	assert.equal(elsewhere!.text, `Conversation ${c.project(githubProject)!.conversation} is not one of this project's.`, "another project's conversation is refused");
	step("project_read pull_request reads one as GitHub has it, writing nothing; another project's conversation is refused");

	// A project archived puts its side chat away, even while it answers.
	await c.call("submit", { id: other.id, text: "/slow Tell me everything about this project, slowly." });
	await c.until("it answers", () => c.state(other.id)?.busy === true);
	await c.call("projects.archive", { id: githubProject });
	// Its run stopped, its state saying it is put away: what the app follows to close its pane.
	await c.until("put away", () => c.events.library.archived.some((row: Event) => row.id === other.id) && c.state(other.id)?.busy === false && c.state(other.id)?.archived === true);
	const row = c.events.library.archived.find((one: Event) => one.id === other.id);
	assert.deepEqual([row.sideChat, row.projectId, row.agentId, row.parent, row.chat], [{ projectId: githubProject }, null, null, null, false]);
	assert.ok(!c.items(other.id, "assistant").some((item) => item.stop === "stop" && item.text.includes("Tell me everything")), "its answer was stopped, not finished");
	await assert.rejects(c.call("sideChat.open", { projectId: githubProject }), { message: "This project is archived. Restore it first." });
	await assert.rejects(c.call("submit", { id: other.id, text: "Still there?" }), /archived/);
	step("a project archived puts its side chat away, stopping its answer; the archived row says sideChat; an archived project is refused one");

	// ---- What a side chat refuses

	await assert.rejects(c.call("conversation.unarchive", { id: other.id }), { message: "A side chat is not brought back: open a new one from its project's hub." });
	await assert.rejects(c.call("conversation.fork", { id: sc, entryId: c.items(sc).at(-1)!.id }), { message: "A side chat cannot be forked." });
	for (const refused of [{ access: "full" }, { cwd: work }, { web: true }, { model: { provider: "demo", modelId: "demo-text" }, access: "full" }]) {
		await assert.rejects(c.call("conversation.configure", { id: sc, ...refused }), { message: "A side chat's folder and tools are set by pi²: only its model and thinking level can be chosen." }, JSON.stringify(refused));
	}
	const chosenFor = (projectId: string) => storedDoc("pi2.projects")?.sideChatModels?.[projectId];
	const lastPicked = () => storedDoc("pi2.projects")?.lastSideChatModel;
	assert.equal(chosenFor(A), undefined, "nothing chosen by a request refused");
	step("conversation.unarchive, .fork and .configure of a side chat's folder or tools are refused in 6.7's words");

	// ---- Its model (#1347): chosen in its pane, the project's from its next question

	const demo1 = { provider: "demo", modelId: "demo-1" };
	const demoText = { provider: "demo", modelId: "demo-text" };
	assert.deepEqual(c.state(sc)!.agent.model, demo1, "none chosen anywhere: the orchestrator's");
	assert.deepEqual(c.state(sc)!.sideChatModel, { from: "orchestrator", gone: null, next: { ...demo1, thinkingLevel: null } });
	// Each write is checked against what is offered now: an unknown id, an id of another provider, a level the model lacks.
	for (const [given, said] of [
		[{ model: { provider: "demo", modelId: "demo-none" } }, "Model is not available: demo/demo-none"],
		[{ model: { provider: "openai", modelId: "demo-1" } }, "Model is not available: openai/demo-1"],
		[{ thinkingLevel: "loud" }, "demo-1 has no thinking level “loud”."],
		[{ model: demoText, thinkingLevel: "high" }, "demo-text has no thinking level “high”."],
	] as const) {
		await assert.rejects(c.call("conversation.configure", { id: sc, ...given }), { message: said }, JSON.stringify(given));
	}
	// A provider whose check fails is not judged by what it offered when last asked.
	failChecksOf("demo");
	await assert.rejects(c.call("conversation.configure", { id: sc, model: demoText }), { message: "pi² could not check what demo offers just now. Try again in a moment." });
	openGate();
	// A folder at the gate's path is no gate: the check goes on as without one.
	mkdirSync(offeredGate);
	assert.deepEqual(await c.call("sideChat.open", { projectId: A }), { id: sc, made: false }, "a check with a folder at the gate's path");
	rmSync(offeredGate, { recursive: true });
	assert.equal(chosenFor(A), undefined, "nothing stored by a choice refused");
	// A thinking level alone: kept for the project by itself, the model still the orchestrator's, no model last picked.
	await c.call("conversation.configure", { id: sc, thinkingLevel: "low" });
	assert.deepEqual(chosenFor(A), { thinkingLevel: "low" }, "a thinking level alone is kept by itself");
	assert.equal(lastPicked(), undefined, "and makes no model the one last picked");
	await c.until("the thinking level chosen", () => c.state(sc)?.agent.thinkingLevel === "low");
	assert.deepEqual(c.state(sc)!.sideChatModel, { from: "orchestrator", gone: null, next: { ...demo1, thinkingLevel: "low" } }, "the model goes on following the orchestrator's");
	assert.ok(!JSON.stringify(c.events.projects).includes("sideChatModel"), "the projects event does not carry it");
	const sideTokens = () => (c.events.usage?.projects ?? []).find((each: Event) => each.id === A)?.sideChat?.tokens ?? 0;
	await c.call("submit", { id: sc, text: `/slow Answer on the model you began with, ${"slowly ".repeat(30)}` });
	await c.until("the side chat answering", () => c.state(sc)?.busy === true);
	await c.call("conversation.configure", { id: sc, model: { ...demoText, name: "not the catalog's" } });
	assert.deepEqual(chosenFor(A), { model: demoText, thinkingLevel: "low" }, "a model picked is stored as the catalog names it, beside the level kept");
	assert.deepEqual(lastPicked(), { model: demoText, thinkingLevel: "low" }, "and is the one last picked");
	// While the answer is written on the model it began with, the state names the next question's apart from it.
	const during = await c.until("the choice in the state while answering", () => c.state(sc)?.busy === true && c.state(sc)?.sideChatModel?.from === "project" && c.state(sc));
	assert.deepEqual(during.agent.model, demo1, "a run going keeps the model it began with");
	// demo-text takes no thinking level: the one kept for the project is not carried to it, and `next` says so.
	assert.deepEqual(during.sideChatModel.next, { ...demoText, thinkingLevel: null }, "and the state names the next question's model and level apart from it");
	await c.until("the slow answer done", () => c.state(sc)?.busy === false);
	assert.equal(c.items(sc, "assistant").at(-1)!.model, "demo-1", "the run finished on the model it began with");
	await c.until("its next question's model", () => c.state(sc)?.agent.model?.modelId === "demo-text");
	assert.equal(c.state(sc)!.agent.thinkingLevel, null, "a level the model does not take: the model's own");
	assert.equal(chosenFor(A).thinkingLevel, "low", "while the level chosen is kept");
	const tokensBefore = sideTokens();
	await c.answer(sc, "Which model answers now?");
	assert.equal(c.items(sc, "assistant").at(-1)!.model, "demo-text", "the next question runs on the model chosen");
	await c.until("still counted as the project's side chat", () => sideTokens() > tokensBefore);
	step("a side chat's model and thinking level are chosen with conversation.configure: the project's from its next question, a run going finishing on its own, still counted as its side chat");
	// One after another, with a model picked: a thinking level alone, a model alone, a level, a model; each stored.
	const steps: [Record<string, unknown>, Record<string, unknown>][] = [
		[{ thinkingLevel: null }, { model: demoText, thinkingLevel: null }],
		[{ model: demo1 }, { model: demo1, thinkingLevel: null }],
		[{ thinkingLevel: "low" }, { model: demo1, thinkingLevel: "low" }],
		[{ model: demoText }, { model: demoText, thinkingLevel: "low" }],
	];
	for (const [given, stored] of steps) {
		await c.call("conversation.configure", { id: sc, ...given });
		assert.deepEqual(chosenFor(A), stored, JSON.stringify(given));
	}
	step("with a model picked, a thinking level alone, then a model alone, each stored");

	// ---- Counted with its project: usage's sideChat, and the daily limit reading it

	const spender = await c.call("projects.create", { folder: null, name: "Spender" });
	const C = spender.id as string;
	await c.call("conversation.delete", { id: spender.conversation });
	const copyC = (await c.call("projects.addAgent", { projectId: C, template: worker })).id as string;
	const [one, two] = await Promise.all([c.call("sideChat.open", { projectId: C }), c.call("sideChat.open", { projectId: C })]);
	assert.equal(one.id, two.id, "two at once make one");
	assert.deepEqual([one.made, two.made].sort(), [false, true]);
	await c.open(one.id);
	assert.equal(c.state(one.id)!.agent.cwd, join(home, "workspace"), "a project with no folder: the data folder's workspace");
	// The demo model, which the test gives a price, in place of the text-only one last chosen above.
	await c.call("conversation.configure", { id: one.id, model: demo1 });
	await c.until("the priced model", () => c.state(one.id)?.agent.model?.modelId === "demo-1");
	await c.answer(one.id, "What does this project spend?");
	const usageRow = await c.until("its spending counted", () => (c.events.usage?.projects ?? []).find((each: Event) => each.id === C && each.sideChat?.cost > 0.01));
	assert.equal(usageRow.today.cost, usageRow.sideChat.cost, "the project's today holds its side chat's");
	assert.ok(c.events.usage.agents.every((each: Event) => each.agentId !== ""), "under no agent");
	assert.ok(c.events.usage.conversations.every((each: Event) => each.id !== one.id && each.id !== sc), "not among conversations");
	assert.deepEqual(c.events.usage.chats, { cost: 0, tokens: 0 }, "not among chats");
	await c.call("projects.set", { id: C, settings: { limits: { dailySpend: 0.01 } } });
	const held = await c.call("conversation.create", { agentId: copyC }).then(
		() => undefined,
		(error: Error & { data?: { limit?: Event } }) => error.data?.limit?.limit,
	);
	assert.equal(held, "dailySpend", "the project's daily spending counts its side chat's");
	await c.call("projects.delete", { id: C });
	await assert.rejects(c.call("sideChat.open", { projectId: C }), { message: `Unknown project: ${C}` });
	await assert.rejects(c.call("sideChat.open", { projectId: "p-none" }), { message: "Unknown project: p-none" });
	step("usage counts a side chat with its project (sideChat on its row, today with it) and dailySpend reads it; two opens at once make one; a deleted project is refused one");

	// ---- An engine stopped and started: the same side chat, no second brief, the record kept, carrying over passing it by

	const briefsBefore = briefs(c, sc).length;
	const asked = c.items(sc, "user").length;
	assert.equal(briefsBefore, asked, "every question was briefed, once");
	c.close();
	await stop(engine);
	// Simulate a side chat made before root was recorded, in the stopped test engine's store only.
	const legacy = new DatabaseSync(join(home, "session.sqlite"));
	try {
		const latest = legacy.prepare("SELECT r.document_id AS doc, r.seq FROM document_revisions r JOIN documents d ON d.id = r.document_id WHERE d.kind = ? AND d.retired_at IS NULL ORDER BY r.document_id DESC, r.seq DESC LIMIT 1").get(JSON.stringify("pi2.library"))!;
		assert.equal(legacy.prepare("UPDATE document_revisions SET content = json_remove(content, ?) WHERE document_id = ? AND seq = ?").run(`$.conversations.\"${sc}\".sideChat.root`, latest.doc!, latest.seq!).changes, 1);
	} finally {
		legacy.close();
	}
	engine = boot();
	c = client = await Client.connect(engine, home);
	await c.until("first events", () => c.events.agents && c.events.projects && c.events.library);
	assert.deepEqual(await c.call("sideChat.open", { projectId: A }), { id: sc, made: false }, "the same side chat after a restart");
	await c.open(sc);
	assert.equal(briefs(c, sc).length, briefsBefore, "no second brief");
	const record = storedDoc("pi2.library").conversations[String(sc)];
	assert.deepEqual(record.sideChat, { projectId: A });
	assert.equal(record.projectId, undefined, "carrying over's sweep at start passed it by (11)");
	await c.open(oc);
	await c.answer(sc, "And now?");
	assert.match(lastBrief(c, sc), /Nothing new from the orchestrator since your last question\./, "briefed from what was recorded");
	step("after a restart: the same side chat, no second brief, its record kept with sideChat and no projectId, briefed from what was recorded");
	const legacyReads = await c.tools(sc, `/tools ${JSON.stringify(["NOTES.md", "../outside.txt"].map((path) => ({ name: "read", arguments: { path } })))}`, 2);
	assert.equal(legacyReads.filter((result) => result.isError === false && result.text.includes("Project notes for the side chat.")).length, 1);
	assert.equal(legacyReads.filter((result) => result.isError === true && result.text.includes("outside this conversation's folder")).length, 1);
	assert.deepEqual(storedDoc("pi2.library").conversations[String(sc)].sideChat, { projectId: A });
	step("a legacy side chat reads inside its own folder, refuses outside reads and keeps root absent");

	// ---- Start fresh: the next brief follows the project's current conversation

	const { conversation: nc } = await c.call("projects.startFresh", { id: A });
	await c.open(nc);
	await c.answer(nc, "Fresh hello.");
	await c.answer(sc, "What changed?");
	const followed = lastBrief(c, sc);
	assert.match(followed, new RegExp(`The orchestrator started a fresh conversation, ${nc}, since your last question\\.`));
	assert.match(followed, new RegExp(`The orchestrator now \\(conversation ${nc}\\): idle`));
	assert.match(followed, /What the orchestrator said and did since its conversation began:\n\[\d\d:\d\d\] pi² told it how the project stands\n\[\d\d:\d\d\] The person: Fresh hello\.\n\[\d\d:\d\d\] Orchestrator: You said: "Fresh hello\."/);
	assert.ok(!followed.includes("Turn 24"));
	step("Start fresh: the next brief says so and gives the new conversation from its beginning, its state block as one line");

	// ---- The orchestrator stopped on an error: its reason masked, then cut at 200 characters

	// Its conversation on a provider of the test's own that refuses each request with the words `failWith`.
	const { id: failingProvider } = await c.call("endpoints.save", { name: "Failing", baseUrl: failingUrl, api: "openai-completions", models: [{ id: "failing" }] });
	await c.until("the failing provider offered", () => c.events.providers?.models?.some((model: Event) => model.provider === failingProvider));
	await c.call("conversation.configure", { id: nc, model: { provider: failingProvider, modelId: "failing" } });
	/** Has the orchestrator's run fail, then asks the side chat: the reason its brief gives. */
	const errorShown = async (text: string): Promise<string> => {
		const { submissionId } = await c.call("submit", { id: nc, text });
		for (;;) {
			const { submission, busy } = await c.call("submission.get", { id: nc, submissionId });
			if (!busy && submission.status !== "queued" && submission.status !== "placed") break;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		await c.answer(sc, "Why did the orchestrator stop?");
		const brief = lastBrief(c, sc);
		const line = new RegExp(`The orchestrator now \\(conversation ${nc}\\): stopped on an error(?: \\(its last answer was at \\d\\d:\\d\\d\\))?: (.*)\\.\\n`).exec(brief);
		assert.ok(line !== null, brief.slice(0, 1_500));
		return line![1]!;
	};
	const probe = await errorShown("Fail, please.");
	const prefix = probe.indexOf(failWith);
	assert.ok(prefix >= 0 && prefix < 150, `the provider's words in the reason: ${probe}`);
	// A key starting 185 characters into the reason, across its cut at 200.
	failWith = `${"x".repeat(184 - prefix)} ${KEY} was refused`;
	const reason = await errorShown("Fail again, please.");
	assert.ok(!reason.includes("ghp_"), `no part of a key across the cut: ${reason}`);
	assert.match(reason, /x \[key hidden\]/);
	assert.ok(reason.length <= 200, `${reason.length}`);
	step("the orchestrator stopped on an error: the reason in the brief is masked, then cut, so no part of a key across the cut shows");

	// ---- Closing it: a new one is made

	await c.call("conversation.archive", { id: sc });
	const anew = await c.call("sideChat.open", { projectId: A });
	assert.equal(anew.made, true);
	assert.notEqual(anew.id, sc);
	step("closing a side chat puts it away, and the next sideChat.open makes a new one");

	// ---- Its model outlives one side chat, starts another project's, and a model no longer offered is passed by (#1347)

	await c.open(anew.id);
	assert.deepEqual([c.state(anew.id)!.agent.model, c.state(anew.id)!.agent.thinkingLevel, c.state(anew.id)!.sideChatModel], [demoText, null, { from: "project", gone: null, next: { ...demoText, thinkingLevel: null } }], "the project's choice, in its next side chat");
	// One put away keeps its model: nothing changes the project's choice through the Archive, which a paired phone reads.
	await assert.rejects(c.call("conversation.configure", { id: sc, model: demo1 }), { message: "This side chat is put away: choose the model in its project's open side chat." });
	assert.deepEqual(chosenFor(A), { model: demoText, thinkingLevel: "low" });
	// Picked again here, it is the one last picked for any side chat once more.
	await c.call("conversation.configure", { id: anew.id, model: demoText });
	const N = unopened.id as string;
	let ns = (await c.call("sideChat.open", { projectId: N })).id as number;
	await c.open(ns);
	assert.deepEqual([c.state(ns)!.agent.model, c.state(ns)!.sideChatModel], [demoText, { from: "last", gone: null, next: { ...demoText, thinkingLevel: null } }], "a project with none picked starts from the one last picked for any side chat");
	assert.equal(chosenFor(N), undefined, "and has none chosen");
	// A model is found by its provider and its id, as two fields: an id that holds a "/" is not another provider's.
	const { id: slashProvider } = await c.call("endpoints.save", { name: "Slash", baseUrl: failingUrl, api: "openai-completions", models: [{ id: "org/light" }] });
	await c.until("the model with a slash offered", () => c.events.providers?.models?.some((model: Event) => model.provider === slashProvider));
	await assert.rejects(c.call("conversation.configure", { id: ns, model: { provider: `${slashProvider}/org`, modelId: "light" } }), { message: `Model is not available: ${slashProvider}/org/light` });
	assert.equal(chosenFor(N), undefined, "nothing stored for a provider that is not one");
	const slashModel = { provider: slashProvider, modelId: "org/light" };
	await c.call("conversation.configure", { id: ns, model: slashModel });
	assert.deepEqual(chosenFor(N), { model: slashModel });
	await c.until("the model with a slash taken", () => c.state(ns)?.sideChatModel?.from === "project" && c.state(ns)?.agent.model?.modelId === "org/light");
	// A question queued behind an answer goes on in its run, on the model the run began with (3.4): the one picked
	// meanwhile, removed before the run ends, is not asked.
	await c.call("conversation.configure", { id: ns, model: demoText });
	await c.call("submit", { id: ns, text: `/slow Answer slowly, ${"slowly ".repeat(150)}` });
	await c.until("answering ahead of the queued one", () => c.state(ns)?.busy === true);
	await c.call("conversation.configure", { id: ns, model: slashModel });
	await c.call("conversation.configure", { id: anew.id, model: demoText });
	const { submissionId: queuedId } = await c.call("submit", { id: ns, text: "Queued behind it." });
	await c.call("endpoints.remove", { id: slashProvider });
	assert.equal(c.state(ns)?.busy, true, "removed while the answer ahead of it is written");
	let queued: Event;
	for (;;) {
		const got = await c.call("submission.get", { id: ns, submissionId: queuedId });
		queued = got.submission;
		if (!got.busy && queued.status !== "queued" && queued.status !== "placed") break;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	assert.equal(queued.status, "done", JSON.stringify(queued));
	await c.until("the queued answer", () => c.items(ns).some((item) => item.id === queued.answer));
	assert.equal(c.items(ns).find((item) => item.id === queued.answer)!.model, "demo-text", "the queued question answered in the run under way, not failed on the model removed");
	const failingModel = { provider: failingProvider, modelId: "failing" };
	await c.call("conversation.configure", { id: ns, model: failingModel });
	await c.until("the failing model chosen", () => c.state(ns)?.agent.model?.provider === failingProvider);
	assert.deepEqual(c.state(ns)!.sideChatModel, { from: "project", gone: null, next: { ...failingModel, thinkingLevel: null } });
	await c.call("endpoints.remove", { id: failingProvider });
	// Picked for this project and last picked for any: both passed by, so the orchestrator's, as if none were picked.
	await c.until("the model removed, passed by and said", () => c.state(ns)?.sideChatModel?.gone?.modelId === "failing" && c.state(ns)?.sideChatModel?.from === "orchestrator");
	assert.equal(c.state(ns)!.sideChatModel.next.provider, "demo", "the orchestrator's model");
	await c.answer(ns, "Do you still answer?");
	assert.equal(c.items(ns, "assistant").at(-1)!.model, c.state(ns)!.sideChatModel.next.modelId, "answered on the orchestrator's model, not failed");
	assert.deepEqual(c.state(anew.id)!.sideChatModel, { from: "project", gone: null, next: { ...demoText, thinkingLevel: null } }, "another project's own choice is untouched");
	step("a side chat's model is the project's: its next side chat has it, a project with none starts from the last picked, a model is found by provider and id, and one removed is passed by and said");

	// ---- A model that ran on this Mac, no longer there (#1736): held, not passed by for another

	const pack = { provider: "local", modelId: "pack-1736" };
	const noneOffered = "No model is available for the side chat: sign in to its provider again in Settings › Providers, or choose a model that is offered in the menu below, then ask again.";
	// A held choice is said as held, with nothing of a sign-in, which would not bring it back.
	const localHeld = (modelId: string) => `The side chat's model, ${modelId}, ran in an earlier version of pi² on the Mac, and pi² runs no models itself now. pi² has not sent this to any other model: choose another in the menu below, then ask again.`;
	/** Asks side chat `id`, which must end without a model: no answer, and no request to any provider. */
	const heldIn = async (id: number, question: string) => {
		const before = [c.items(id, "assistant").length, failingRequests, proxied.length];
		await c.call("submit", { id, text: question });
		const ended = await c.until(`${question} held`, () => c.items(id, "user").some((item) => item.text === question) && c.state(id)?.busy === false && c.state(id)?.failure?.reason === "no_model" && c.state(id));
		assert.deepEqual([c.items(id, "assistant").length, failingRequests, proxied.length], before, "no answer, and no request to any provider");
		return ended;
	};
	// The orchestrator agent's own model, as stored before that hosting was removed (agents.save takes any model), in a
	// project with no conversation with its orchestrator (`sideChatOrchestrator`, main.ts). The model picked last for any
	// side chat is still the one removed above, so the orchestrator's tier is the one asked.
	const kept = await c.call("projects.create", { folder: null, name: "Kept on this Mac" });
	const K = kept.id as string;
	await c.call("conversation.delete", { id: kept.conversation });
	await c.until("no conversation with its orchestrator", () => c.project(K)?.conversation === null);
	const orchestratorK = c.project(K)!.orchestratorId as string;
	const nameK = c.events.agents.agents.find((agent: Event) => agent.id === orchestratorK).name as string;
	await c.call("agents.save", { agent: { id: orchestratorK, name: nameK, model: pack } });
	const ks = (await c.call("sideChat.open", { projectId: K })).id as number;
	await c.open(ks);
	const fromOrchestrator = await heldIn(ks, "Only on this Mac, as its orchestrator is.");
	assert.deepEqual([fromOrchestrator.sideChatModel, fromOrchestrator.failure.detail], [{ from: "none", gone: pack, next: null }, localHeld(pack.modelId)],
		"the default for agents, offered, is not taken in its place; `gone` names the pack that holds it, not the removed model last picked before it");
	// The orchestrator given another model on purpose: the next question is answered on it.
	await c.call("agents.save", { agent: { id: orchestratorK, name: nameK, model: demoText } });
	await c.answer(ks, "And on the orchestrator's model now?");
	assert.equal(c.items(ks, "assistant").at(-1)!.model, "demo-text");
	await c.call("conversation.archive", { id: ks });
	step("an orchestrator's own model that ran on this Mac and is gone is held for its side chat, with no conversation with it, until another is chosen");

	// A side chat's own pick of such a model, as an engine from before that hosting was removed (#1738) stored it. No
	// engine offers one now and `conversation.configure` refuses it, so it is written into the stopped engine's store, as
	// the restart above does. The tiers after it are offered (the model last picked for any side chat, and the
	// orchestrator's), and neither is taken in its place.
	await c.call("conversation.configure", { id: anew.id, model: demoText });
	assert.deepEqual(lastPicked()?.model, demoText, "the next tier, last picked for any side chat, is offered");
	c.close();
	await stop(engine);
	const older = new DatabaseSync(join(home, "session.sqlite"));
	try {
		const latest = older.prepare("SELECT r.document_id AS doc, r.seq FROM document_revisions r JOIN documents d ON d.id = r.document_id WHERE d.kind = ? AND d.retired_at IS NULL ORDER BY r.document_id DESC, r.seq DESC LIMIT 1").get(JSON.stringify("pi2.projects"))!;
		assert.equal(older.prepare("UPDATE document_revisions SET content = json_set(content, ?, json(?)) WHERE document_id = ? AND seq = ?").run(`$.sideChatModels.\"${N}\"`, JSON.stringify({ model: pack }), latest.doc!, latest.seq!).changes, 1);
	} finally {
		older.close();
	}
	engine = boot();
	c = client = await Client.connect(engine, home);
	await c.until("first events", () => c.events.agents && c.events.projects && c.events.library && c.events.providers);
	assert.ok(!c.events.providers.providers.some((provider: Event) => provider.id === pack.provider), "no provider offers it");
	await c.open(anew.id);
	await c.open(ns);
	const picked = await heldIn(ns, "Only on this Mac.");
	assert.deepEqual([picked.sideChatModel, picked.failure.detail], [{ from: "none", gone: pack, next: null }, localHeld(pack.modelId)], "the model last picked and the orchestrator's, offered, are not taken in its place");
	assert.deepEqual([chosenFor(N)?.model, lastPicked()?.model], [pack, demoText], "the choice is kept as it was, and so is the last pick");
	// Another model chosen for the side chat on purpose: the next question is answered on it.
	await c.call("conversation.configure", { id: ns, model: demoText });
	assert.deepEqual(chosenFor(N)?.model, demoText, "the choice made now replaces it");
	await c.answer(ns, "And on the model chosen now?");
	assert.equal(c.items(ns, "assistant").at(-1)!.model, "demo-text");
	step("a side chat's pick that ran on this Mac, stored before that hosting was removed, is held, not passed by for a later tier, until another is chosen");

	// The project's pick not offered (its endpoint removed above), and the model last picked for any side chat one that ran
	// on this Mac (#1772): the project's pick is passed by, the last pick holds the question, and it is the one said, as
	// held, not the project's pick as signed out. The orchestrator's tier, offered, is not taken either.
	c.close();
	await stop(engine);
	const storedBefore = new DatabaseSync(join(home, "session.sqlite"));
	try {
		const latest = storedBefore.prepare("SELECT r.document_id AS doc, r.seq FROM document_revisions r JOIN documents d ON d.id = r.document_id WHERE d.kind = ? AND d.retired_at IS NULL ORDER BY r.document_id DESC, r.seq DESC LIMIT 1").get(JSON.stringify("pi2.projects"))!;
		assert.equal(storedBefore.prepare("UPDATE document_revisions SET content = json_set(content, ?, json(?), '$.lastSideChatModel', json(?)) WHERE document_id = ? AND seq = ?").run(`$.sideChatModels.\"${N}\"`, JSON.stringify({ model: failingModel }), JSON.stringify({ model: pack, thinkingLevel: null }), latest.doc!, latest.seq!).changes, 1);
	} finally {
		storedBefore.close();
	}
	engine = boot();
	c = client = await Client.connect(engine, home);
	await c.until("first events", () => c.events.agents && c.events.projects && c.events.library && c.events.providers);
	await c.open(anew.id);
	await c.open(ns);
	await c.until("the last pick held, once what is offered is known", () => c.state(ns)?.sideChatModel?.from === "none");
	const heldLater = await heldIn(ns, "Only on this Mac, as last picked.");
	assert.deepEqual([heldLater.sideChatModel, heldLater.failure.detail], [{ from: "none", gone: pack, next: null }, localHeld(pack.modelId)], "the tier that holds it is said, not the project's pick passed by before it");
	assert.deepEqual([chosenFor(N)?.model, lastPicked()?.model], [failingModel, pack], "the choices are kept as they were");
	await c.call("conversation.configure", { id: ns, model: demoText });
	assert.deepEqual([chosenFor(N)?.model, lastPicked()?.model], [demoText, demoText], "the choice made now replaces both");
	await c.answer(ns, "And on the model chosen now, after the last pick held?");
	assert.equal(c.items(ns, "assistant").at(-1)!.model, "demo-text");
	step("a project's pick not offered, then a last pick that ran on this Mac: the last pick holds the question and is the one said, with no sign-in");

	// ---- A model added by hand that pi² can no longer set up (#1751): held, not passed by for a later tier

	// Added to a provider signed in here (whatever would leave this Mac goes to the proxy above) and picked for this
	// project's side chat; the model last picked for any side chat is then another, offered.
	await c.call("providers.setKey", { id: "groq", key: "gsk_test_not_a_real_key" });
	const groqBase = (await c.until("a model of groq", () => c.events.providers?.models?.find((model: Event) => model.provider === "groq")))!.id as string;
	const added = { provider: "groq", modelId: "held-1751" };
	await c.call("providers.addModel", { provider: "groq", id: added.modelId, basedOn: groqBase, contextWindow: 100_000, maxTokens: 4096, vision: false, thinkingLevels: [] });
	await c.call("conversation.configure", { id: ns, model: added });
	await c.call("conversation.configure", { id: anew.id, model: demoText });
	assert.deepEqual([chosenFor(N)?.model, lastPicked()?.model], [added, demoText]);
	// Then saved as an old or restored added-models.json can have it: based on a model groq's list no longer has, in an
	// API none of its models speaks. pi² cannot set it up, and keeps it saved.
	c.close();
	await stop(engine);
	const addedFile = join(home, "added-models.json");
	const addedSaved = JSON.parse(readFileSync(addedFile, "utf8"));
	addedSaved.groq = addedSaved.groq.map((entry: Event) => entry.id !== added.modelId ? entry : { ...entry, basedOn: "a-model-the-library-dropped", model: { ...entry.model, api: "an-api-no-model-of-groq-speaks" } });
	writeFileSync(addedFile, JSON.stringify(addedSaved));
	engine = boot();
	c = client = await Client.connect(engine, home);
	await c.until("first events after the restart", () => c.events.agents && c.events.projects && c.events.library && c.events.providers);
	await c.open(ns);
	await c.open(anew.id);
	await c.until("the pick held, once what is offered is known", () => c.state(ns)?.sideChatModel?.from === "none");
	const pickedAdded = await heldIn(ns, "Only on the model picked.");
	const addedHeldWords = `The side chat's model, ${added.modelId}, was added by hand, and pi² cannot set it up from what is saved of it now. pi² has not sent this to any other model: choose another in the menu below, then ask again.`;
	assert.deepEqual([pickedAdded.sideChatModel, pickedAdded.failure.detail], [{ from: "none", gone: added, next: null }, addedHeldWords], "the model last picked, offered, is not taken in its place");
	assert.deepEqual([chosenFor(N)?.model, lastPicked()?.model], [added, demoText], "the choices are kept as they were");
	// Then groq's added models saved as something pi² cannot read: the pick is still held, and said as one pi² cannot
	// check, not as one added by hand nor as a sign-in; the file is kept byte for byte, and put back after (#1751).
	const restart = async () => {
		c.close();
		await stop(engine);
	};
	const reopen = async () => {
		engine = boot();
		c = client = await Client.connect(engine, home);
		await c.until("first events after the restart", () => c.events.agents && c.events.projects && c.events.library && c.events.providers);
		await c.open(ns);
		await c.open(anew.id);
		await c.until("the pick held, once what is offered is known", () => c.state(ns)?.sideChatModel?.from === "none");
	};
	await restart();
	const readableAdded = readFileSync(addedFile, "utf8");
	const unreadableAdded = JSON.stringify({ ...addedSaved, groq: null });
	writeFileSync(addedFile, unreadableAdded);
	await reopen();
	const groqName = c.events.providers.providers.find((provider: Event) => provider.id === "groq").name as string;
	const unchecked = `pi² cannot read the list it saved of the models added to ${groqName}, so it cannot check ${added.modelId}, which ${groqName}'s own list does not have. pi² has not sent this to any other model. Choose another model in the menu below, then ask again.`;
	const pickedUnchecked = await heldIn(ns, "Only on the model pi² cannot check.");
	assert.deepEqual([pickedUnchecked.sideChatModel, pickedUnchecked.failure.detail], [{ from: "none", gone: added, next: null }, unchecked], "the model last picked, offered, is not taken in its place");
	assert.deepEqual([chosenFor(N)?.model, lastPicked()?.model], [added, demoText], "the choices are kept as they were");
	await restart();
	assert.equal(readFileSync(addedFile, "utf8"), unreadableAdded, "the list pi² cannot read is kept as it was");
	writeFileSync(addedFile, readableAdded);
	await reopen();
	await c.call("conversation.configure", { id: ns, model: demoText });
	await c.answer(ns, "And on the model chosen now?");
	assert.equal(c.items(ns, "assistant").at(-1)!.model, "demo-text");
	await c.call("providers.removeModel", { provider: "groq", id: added.modelId });
	await c.call("providers.logout", { id: "groq" });
	step("a side chat's pick added by hand that pi² can no longer set up is held, not passed by for the model last picked, until another is chosen");

	// ---- A provider signed out, checked by the question itself; and not one model offered (#1347)

	const GROQ_KEY = "gsk_test_not_a_real_key";
	await c.call("providers.setKey", { id: "groq", key: GROQ_KEY });
	const groqId = (await c.until("a model of the signed-in provider", () => c.events.providers?.models?.find((model: Event) => model.provider === "groq" && model.hidden !== true)))!.id as string;
	const groq = { provider: "groq", modelId: groqId };
	// No question is asked while it is signed in: nothing reaches the provider.
	await c.call("conversation.configure", { id: ns, model: groq });
	await c.call("conversation.configure", { id: anew.id, model: demoText });
	assert.deepEqual([chosenFor(N)?.model, lastPicked()?.model], [groq, demoText], "the project's pick is the signed-in one, the last picked another");
	await c.call("providers.logout", { id: "groq" });
	// Asked at once, without waiting for what the sign-out sends: the question asks what is offered as it is placed.
	await c.answer(ns, "Who answers now that it is signed out?");
	assert.equal(c.items(ns, "assistant").at(-1)!.model, "demo-text", "the project's pick signed out: the last picked, which is offered");
	await c.until("the sign-out said", () => c.state(ns)?.sideChatModel?.from === "last");
	assert.deepEqual(c.state(ns)!.sideChatModel, { from: "last", gone: groq, next: { ...demoText, thinkingLevel: null } });
	// A slow check that ends after a sign-out does not bring the provider's models back: held at the gate once the
	// providers answered, with the provider signed in, it is let go once a check begun after it has said it is signed out.
	await c.call("providers.setKey", { id: "groq", key: GROQ_KEY });
	await c.until("signed in again", () => c.state(ns)?.sideChatModel?.from === "project");
	const reopening = `open ${N}`;
	holdCheck(reopening);
	const reopened = c.call("sideChat.open", { projectId: N });
	await checkHeld(reopening);
	await c.call("providers.logout", { id: "groq" });
	await c.until("the sign-out kept", () => c.state(ns)?.sideChatModel?.from === "last");
	letCheckGo();
	assert.deepEqual(await reopened, { id: ns, made: false });
	// Its state sent again, from what is kept now: asking the providers nothing.
	const sent = c.stateEvents.get(ns) ?? 0;
	await c.call("agents.save", { agent: { id: worker, name: "Worker", description: "Does the work, still" } });
	await c.until("the state sent again", () => (c.stateEvents.get(ns) ?? 0) > sent);
	assert.equal(c.state(ns)!.sideChatModel.from, "last", "the slow check's answer for the provider signed out since is dropped");
	openGate();
	// A question that fails on its provider's own refusal keeps the provider's words, through what follows.
	const { id: refuser } = await c.call("endpoints.save", { name: "Refuser", baseUrl: failingUrl, api: "openai-completions", models: [{ id: "failing" }] });
	await c.until("the refusing provider offered", () => c.events.providers?.models?.some((model: Event) => model.provider === refuser));
	failWith = "PROBE-1347-refusal";
	await c.call("conversation.configure", { id: ns, model: { provider: refuser, modelId: "failing" } });
	await c.call("submit", { id: ns, text: "Fail on the provider's own words." });
	const refused = await c.until("refused by the provider", () => c.state(ns)?.busy === false && c.state(ns)?.failure != null && c.state(ns));
	assert.match(refused.failure.detail, /PROBE-1347-refusal/);
	// The project's pick, the last picked and the orchestrator's, all on the provider signed out.
	await c.call("providers.setKey", { id: "groq", key: GROQ_KEY });
	await c.call("conversation.configure", { id: ns, model: groq });
	await c.call("providers.logout", { id: "groq" });
	const orchestratorN = c.project(N)!.orchestratorId as string;
	const nameN = c.events.agents.agents.find((agent: Event) => agent.id === orchestratorN).name as string;
	await c.call("agents.save", { agent: { id: orchestratorN, name: nameN, model: groq } });
	const none = await c.until("not one model offered", () => c.state(ns)?.sideChatModel?.from === "none" && c.state(ns));
	assert.match(none.failure.detail, /PROBE-1347-refusal/, "the earlier failure keeps its own words: its model is still offered, even if none of the tiers is");
	step("a failure on a still-offered model keeps the provider's words, even when none of the side chat's tiers is offered");
	// A failure on a real model, then the next question taken with not one model offered: nothing names the stand-in.
	// The model is taken away while its provider's checks fail, so the question still runs on it and ends `no_model`.
	await c.call("providers.setKey", { id: "groq", key: GROQ_KEY });
	const twinModels = [{ id: "one" }, { id: "two" }];
	const { id: twin } = await c.call("endpoints.save", { name: "Twin", baseUrl: failingUrl, api: "openai-completions", models: twinModels });
	await c.until("the twin offered", () => c.events.providers?.models?.some((model: Event) => model.provider === twin && model.id === "two"));
	await c.call("conversation.configure", { id: ns, model: { provider: twin, modelId: "two" } });
	failChecksOf(twin);
	await c.call("endpoints.save", { id: twin, name: "Twin", baseUrl: failingUrl, api: "openai-completions", models: twinModels.slice(0, 1) });
	await c.call("submit", { id: ns, text: "On a model taken away." });
	await c.until("failed on the model taken away", () => c.items(ns, "user").some((item) => item.text === "On a model taken away.") && c.state(ns)?.busy === false && c.state(ns)?.failure?.reason === "no_model");
	assert.match(c.state(ns)!.failure.detail, /Twin has no model two now/, "a failed availability check kept this model as offered; the original error is still used");
	openGate();
	await c.call("conversation.configure", { id: ns, model: groq });
	await c.call("providers.logout", { id: "groq" });
	await c.until("not one model offered again", () => c.state(ns)?.sideChatModel?.from === "none");
	const openStale = c.state(ns)!.failure.detail;
	// The next question takes its model (the stand-in, in its agent's document) and is then refused by the day's budget:
	// the state sent next has the earlier failure beside the stand-in.
	await c.call("usage.setBudget", { daily: 0.000001 });
	const sentBefore = c.stateEvents.get(ns) ?? 0;
	await assert.rejects(c.call("submit", { id: ns, text: "Over the budget." }), /budget/);
	await c.until("its state sent again", () => (c.stateEvents.get(ns) ?? 0) > sentBefore);
	await c.call("usage.setBudget", { daily: null });
	assert.equal(c.state(ns)!.failure.reason, "no_model");
	assert.deepEqual(c.namingNoModel, [], "an earlier failure on a real model is not said by the stand-in's name");
	const afterBudget = c.state(ns)!.failure.detail;
	await c.call("conversation.archive", { id: ns });
	const archivedStale = await c.until("the side chat with a stale model put away", () => c.state(ns)?.archived === true && c.state(ns));
	const staleWords = "The side chat's model is no longer offered: choose another in the menu below, or sign in to its provider again in Settings › Providers, then ask again.";
	assert.deepEqual([openStale, afterBudget, archivedStale.failure.detail], [staleWords, staleWords, "The side chat's model was no longer offered when this was asked."]);
	step("a run that fails on a removed real model says so, open and put away, even after the agent model changes");

	ns = (await c.call("sideChat.open", { projectId: N })).id as number;
	await c.open(ns);
	const [refusals, outbound] = [failingRequests, proxied.length];
	const { submissionId: unanswered } = await c.call("submit", { id: ns, text: "Is anyone there?" });
	const ended = await c.until("the question ended", () => c.items(ns, "user").some((item) => item.text === "Is anyone there?") && c.state(ns)?.busy === false && c.state(ns)?.failure != null && c.state(ns));
	assert.equal(ended.failure.reason, "no_model", "an outcome of its own, with no request");
	assert.equal(ended.failure.detail, noneOffered, "none held: every tier passed by, so a sign-in is said");
	assert.deepEqual(ended.sideChatModel, { from: "none", gone: groq, next: null });
	assert.equal(ended.agent.model, null, "its model is none, not the stand-in");
	const { submission: outcome } = await c.call("submission.get", { id: ns, submissionId: unanswered });
	assert.equal(outcome.reason, "no_model");
	assert.ok(!JSON.stringify(outcome).includes("no model offered"), `submission.get does not name the stand-in: ${JSON.stringify(outcome)}`);
	assert.ok(c.items(ns, "user").some((item) => item.text === "Is anyone there?"), "the question is kept in the transcript");
	await c.call("conversation.compact", { id: ns });
	const failedSummary = await c.until("the summary ended without a model", () => c.state(ns)?.compactionError ?? undefined);
	assert.equal(failedSummary, ended.failure.detail);
	step("a summary without any model offered says so and never names the stand-in");
	assert.deepEqual([failingRequests, proxied.length], [refusals, outbound], "no request left for any provider");
	// The stand-in model is named nowhere a person reads: not the transcript, not an export.
	assert.ok(!JSON.stringify(c.items(ns)).includes("no model offered"), "not in the transcript");
	for (const format of ["markdown", "json"]) assert.ok(!(await c.call("conversation.export", { id: ns, format })).text.includes("no model offered"), `not in the ${format} export`);
	// Put away, it is read in the Archive: that outcome is still said in words, not by the stand-in's name.
	await c.call("conversation.archive", { id: ns });
	const putAway = await c.until("put away", () => c.state(ns)?.archived === true && c.state(ns));
	assert.equal(putAway.failure.detail, "No model was available for the side chat when this was asked.");
	assert.equal(putAway.compactionError, putAway.failure.detail, "the summary error in the Archive has no menu directions either");
	assert.equal(putAway.sideChatModel, undefined, "no choice is read of a side chat put away");
	assert.equal(putAway.agent.model, null, "nor the stand-in as its model");
	assert.deepEqual(c.namingNoModel, [], "nothing the app was sent names the stand-in, open or put away");
	step("a provider signed out: the question asked at once takes the last picked; with not one model offered, it ends without a request, in one plain sentence, and an earlier failure keeps its words");

	// ---- Two choices at once both hold: a model held at the availability check while a thinking level is stored (#1347)

	listedSideModel = true;
	const { id: listingProvider } = await c.call("endpoints.save", { name: "Side Listing", baseUrl: failingUrl, api: "openai-completions", models: [{ id: "failing" }] });
	await c.call("providers.refresh", { id: listingProvider });
	const own = { provider: listingProvider, modelId: "listed-side" };
	await c.call("conversation.configure", { id: anew.id, model: own });
	listedSideModel = false;
	await c.call("providers.refresh", { id: listingProvider });
	const { id: freshSide } = await c.call("sideChat.open", { projectId: N });
	await c.call("conversation.configure", { id: freshSide, model: demo1 });
	await assert.rejects(c.call("conversation.configure", { id: freshSide, model: own }), { message: `Model is not available: ${listingProvider}/listed-side` });
	await c.call("conversation.configure", { id: anew.id, model: own, thinkingLevel: "low" });
	await c.until("the side chat keeps its unlisted model and takes the new thinking level", () => {
		const next = c.state(anew.id)?.sideChatModel?.next;
		return next?.modelId === "listed-side" && next.thinkingLevel === "low";
	});
	await c.call("conversation.configure", { id: anew.id, model: demo1 });
	await c.call("endpoints.remove", { id: listingProvider });
	step("a Mac side chat may keep its unlisted model but another cannot pick it");
	const both = (await c.call("projects.create", { folder: null, name: "Both" })).id as string;
	const bs = (await c.call("sideChat.open", { projectId: both })).id as number;
	await c.open(bs);
	const bothChoice = `configure ${bs} model`;
	holdCheck(bothChoice);
	const modelSaved = c.call("conversation.configure", { id: bs, model: demoText });
	await checkHeld(bothChoice);
	await c.call("conversation.configure", { id: bs, thinkingLevel: "medium" });
	assert.deepEqual(chosenFor(both), { thinkingLevel: "medium" }, "the level stored while the model waits");
	letCheckGo();
	await modelSaved;
	openGate();
	assert.deepEqual(chosenFor(both), { model: demoText, thinkingLevel: "medium" }, "both hold");
	assert.deepEqual(lastPicked(), { model: demoText, thinkingLevel: "medium" }, "and the last pick is taken from the record as stored");
	step("a model chosen while a thinking level is stored for the same project: both hold");

	// ---- One count for what is offered: a check across a change of provider is dropped whole (#1347)

	// An endpoint picked, then taken away: the cache no longer has it.
	const briefProject = (await c.call("projects.create", { folder: null, name: "Brief" })).id as string;
	const briefChat = (await c.call("sideChat.open", { projectId: briefProject })).id as number;
	await c.open(briefChat);
	const saveBrief = () => c.call("endpoints.save", { name: "Brief", baseUrl: failingUrl, api: "openai-completions", models: [{ id: "brief" }] });
	const { id: briefProvider } = await saveBrief();
	await c.until("the endpoint offered", () => c.events.providers?.models?.some((model: Event) => model.provider === briefProvider));
	await c.call("conversation.configure", { id: briefChat, model: { provider: briefProvider, modelId: "brief" } });
	await c.call("endpoints.remove", { id: briefProvider });
	await c.until("passed by once taken away", () => c.state(briefChat)?.sideChatModel?.from !== "project" && c.state(briefChat)?.sideChatModel?.gone?.provider === briefProvider);
	// Hold the background update with the endpoint in its answer, not a late check from its removal.
	const briefUpdate = `providersChanged offering ${briefProvider}`;
	holdCheck(briefUpdate);
	assert.equal((await saveBrief()).id, briefProvider, "the same endpoint again");
	await checkHeld(briefUpdate);
	await c.call("endpoints.remove", { id: briefProvider });
	letCheckGo();
	await c.until("the held background update was dropped", () => readFileSync(engineLog, "utf8").includes(`is dropped and asked again (held: ${briefUpdate})`));
	openGate();
	const briefSent = c.stateEvents.get(briefChat) ?? 0;
	await c.call("agents.save", { agent: { id: worker, name: "Worker", description: "Does the work, once more" } });
	await c.until("its state sent again", () => (c.stateEvents.get(briefChat) ?? 0) > briefSent);
	assert.notEqual(c.state(briefChat)!.sideChatModel.from, "project", "the held check's answer, begun before the endpoint was taken away, is dropped");
	step("a check held while an endpoint the cache does not have is added and taken away: its models do not come back");

	// The dropped update starts another check in the background. Hold the choice itself, not that recheck.
	const briefChoice = `configure ${briefChat} model`;
	holdCheck(briefChoice);
	const heldSave = c.call("conversation.configure", { id: briefChat, model: demo1 }).then(
		() => "stored",
		(error: Error) => error.message,
	);
	await checkHeld(briefChoice);
	await saveBrief();
	letCheckGo();
	assert.equal(await heldSave, "pi² could not check what demo offers just now. Try again in a moment.");
	openGate();
	assert.equal(chosenFor(briefProject)?.model?.provider, briefProvider, "nothing stored by it");
	await c.call("endpoints.remove", { id: briefProvider });
	step("a choice whose check began before a provider changed is refused");

	// ---- Put away while the choice is asked: nothing stored (#1347)

	const race = (await c.call("projects.create", { folder: null, name: "Race" })).id as string;
	const rs = (await c.call("sideChat.open", { projectId: race })).id as number;
	await c.open(rs);
	const lastBefore = lastPicked();
	// Past its first check that the side chat is open, the choice is held at the availability check; the archive commits.
	const archiveChoice = `configure ${rs} model`;
	holdCheck(archiveChoice);
	const chose = c.call("conversation.configure", { id: rs, model: demo1 }).then(
		() => "stored",
		(error: Error) => error.message,
	);
	await checkHeld(archiveChoice);
	await c.call("conversation.archive", { id: rs });
	letCheckGo();
	assert.equal(await chose, "This side chat is put away: choose the model in its project's open side chat.", "the commit that would store it refuses");
	openGate();
	assert.equal(chosenFor(race), undefined, "nothing chosen for the project");
	assert.deepEqual(lastPicked(), lastBefore, "nor last picked");
	assert.deepEqual(proxied, [], "nothing was sent off this Mac");
	step("a side chat put away while its choice is asked: the commit that would store it refuses, and nothing is stored");

	// A block of its own, so that its names and #1347's (`none`, `queued`) stay apart.
	{
	// The side chat's file reading follows the agent's access, not a conversation override; its turn limit does not.
	const accessFolder = join(scratch, "access");
	mkdirSync(accessFolder);
	const accessProject = await c.call("projects.create", { folder: accessFolder, name: "Side chat access" });
	await c.until("access project's orchestrator", () => c.project(accessProject.id));
	const accessAgent = c.project(accessProject.id)!.orchestratorId;
	const setAccess = (access: string) => c.call("agents.save", { agent: { id: accessAgent, name: "Orchestrator", access, maxTurns: 1, model: { provider: "demo", modelId: "demo-1" } } });
	const offered = async (id: number) => {
		// Replay removals before additions, as the model's tool list does. The demo model's TOOLS line
		// reverses those operations and drops a tool if the same message removes and re-adds it.
		const tools = new Set<string>();
		for (const line of (await c.answer(id, "/system history")).split("\n")) {
			for (const match of line.matchAll(/(?:^| )-tool:(\S+)/g)) tools.delete(match[1]!);
			for (const match of line.matchAll(/(?:^| )\+tool:(\S+)/g)) tools.add(match[1]!);
		}
		return [...tools].sort();
	};
	const allowedFile = "side-chat-test.txt";
	writeFileSync(join(accessFolder, allowedFile), "A synthetic file for the tool check.");
	await setAccess("none");
	const accessChat = (await c.call("sideChat.open", { projectId: accessProject.id })).id;
	await c.open(accessChat);
	const none = await offered(accessChat);
	const [agentDenied] = await c.tools(accessChat, `/read ${allowedFile}`);
	assert.equal(agentDenied!.isError, true, "the file call is refused when the orchestrator agent has access None");
	const [readWork] = await c.tools(accessChat, `/tool project_read ${JSON.stringify({ action: "work" })}`);
	assert.notEqual(readWork!.isError, true, "the side chat completes a tool round despite the orchestrator agent's one-turn limit");
	step("a side chat does not take its orchestrator agent's turn limit");
	await setAccess("full");
	assert.deepEqual(await offered(accessChat), ["find_files", "list_files", "project_read", "read", "search_files"]);
	await setAccess("none");
	assert.deepEqual({ atOpen: none, afterNarrowing: await offered(accessChat) }, { atOpen: ["project_read"], afterNarrowing: ["project_read"] });
	step("a side chat has no file-reading tool at None, and follows changes to the orchestrator agent's access");

	await c.call("agents.save", { agent: { id: accessAgent, name: "Orchestrator", access: "full", toolsOff: ["files"], model: { provider: "demo", modelId: "demo-1" } } });
	const filesOff = await offered(accessChat);
	const [denied] = await c.tools(accessChat, `/read ${allowedFile}`);
	const accessFailures: unknown[] = [];
	for (const [title, check] of [
		["the file toggle leaves only project_read", () => assert.deepEqual(filesOff, ["project_read"])],
		["the side chat's file call is refused with the file toggle off", () => assert.equal(denied!.isError, true, denied!.text)],
	] as const) {
		try { check(); step(title); } catch (error) { accessFailures.push(error); console.error(`not ok  ${title}`, error); }
	}
	await c.call("agents.save", { agent: { id: accessAgent, name: "Orchestrator", access: "full", toolsOff: [], model: { provider: "demo", modelId: "demo-1" } } });
	await c.call("conversation.configure", { id: accessProject.conversation, access: "none" });
	const overrideTools = await offered(accessChat);
	const [conversationDenied] = await c.tools(accessChat, `/read ${allowedFile}`);
	try {
		assert.deepEqual(overrideTools, ["project_read"]);
		assert.equal(conversationDenied!.isError, true, "the file call is refused when the current orchestrator conversation has access None");
		step("the side chat cannot read when its orchestrator conversation's own access is None");
	} catch (error) { accessFailures.push(error); console.error("not ok  orchestrator conversation's file access", error); }

	// An invalid submission ID cannot alter a queued submission in this isolated engine.
	await c.call("submit", { id: accessChat, text: "/slow Hold the next question in the queue." });
	await c.until("the demo answer is in progress", () => c.state(accessChat)?.busy === true);
	const queued = await c.call("submit", { id: accessChat, text: "A synthetic queued question." });
	const currentStatus = async () => (await c.call("submission.get", { id: accessChat, submissionId: queued.submissionId })).submission.status;
	try {
		assert.equal(await currentStatus(), "queued");
		const refusals = [];
		for (const submissionId of [String(queued.submissionId), null, 1.5, Number.MAX_SAFE_INTEGER + 1, {}]) {
			refusals.push(await c.call("withdraw", { submissionId }).catch((error: Error) => error.message));
		}
		assert.equal(await currentStatus(), "queued", "invalid IDs must not take the submission back");
		assert.deepEqual(refusals, refusals.map(() => "submissionId must be a number"));
		step("withdraw refuses non-integer or non-number submission IDs without taking back a queued message");
	} catch (error) { accessFailures.push(error); console.error("not ok  strict withdraw submission IDs", error); }
	assert.deepEqual(accessFailures, []);
	}

	console.log("PASS");
	passed = true;
} finally {
	failing.close();
	proxy.close();
	if (proxied.length > 0) console.log(`sent toward the stand-in in place of off this Mac: ${proxied.join(", ")}`);
	writeFileSync(all, "");
	client?.close();
	if (running(engine)) {
		engine.kill("SIGTERM");
		await Promise.race([exited(engine), new Promise((resolve) => setTimeout(resolve, 8_000))]);
		await stop(engine, "SIGKILL");
	}
	if (!passed && existsSync(engineLog)) process.stderr.write(readFileSync(engineLog, "utf8"));
	removeWhatItMade();
}
process.exit(0);
