// Whether a connection may act for the person, and the one way a request reaches its handler (#1091, moved from
// main.ts unchanged). The lists of what is the person's are answers.ts's (`personOnly`, the request classes and the
// device lists); this file is where they are applied, so that main.ts, which most engine changes touch and which is no
// owner's path, only calls it and cannot decide the question itself:
//
// - `mayAnswer`: who a connection is. A paired device's session never; a connection that gave this test copy's key;
//   else the app's own, as its `pi2-peer` says of the socket (`AppCheck`), for the bundle this file works out itself.
// - `serveHandlers`: the engine's table of requests, checked against every list before the engine listens, frozen, and
//   kept here; `takeRequest` hands a request from the socket to it, after the refusals, and `requestAs`, with the same
//   refusals, one the test copy's fixture makes. main.ts never reads the table it built (test/mayanswer.ts, #1117).
// - `testCopyAnswerer`: the test copy's key, one an engine, and the request that takes it. Which connections gave it
//   is kept here alone, so no other file can mark one.
// - `openDeviceSessions`: pi² Remote's door (remote.ts), given the bundle and the approvals' lookups from here.
//
// See "Who may answer for the person" in docs/architecture.md. An owner's path (CODEOWNERS), with its test,
// engine/test/mayanswer.ts.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { appBundle, AppCheck, checkDeviceLists, checkRequestClasses, forTheHelper, ONLY_FROM_THE_HELPER, personOnly } from "./answers.ts";
import { type Client, send } from "./clients.ts";
import { hidesSomething } from "./devices.ts";
import { helperRequests, wireRemote } from "./remote.ts";
import type { Params } from "./requests.ts";
import { refusal } from "./requesterror.ts";
import type { Inbox } from "./state.ts";
import { engineBuild, testCopySuffix } from "./testswitches.ts";

export type Handler = (params: Params, client: Client) => Promise<unknown>;
type Log = (...parts: unknown[]) => void;

/** The engine's main.ts, beside this file: what `appBundle` and the checkout are worked out from, as main.ts did. */
const engineMain = fileURLToPath(new URL("./main.ts", import.meta.url));
/** The app bundle whose `pi2-peer` judges a connection, and which carries pi² Remote (answers.ts, `appBundle`). */
const bundle = appBundle(engineMain, engineBuild, process.env);

let log: Log = () => {};
/** Whether a connection is the app's, which alone may answer or make changes for the person (answers.ts, #504, #513). */
const appCheck = new AppCheck(bundle, (...parts) => log(...parts));
/** The connections that gave this test copy's key (`testCopyAnswerer`), and so may act for the person. */
const testCopies = new WeakSet<Client>();
/** The table of requests, once `serveHandlers` checked it; until then no request is handled. */
let served: Readonly<Record<string, Handler>> | undefined;
/** Whether `testCopyAnswerer` made this engine's key: one key an engine, so a second call cannot add another (#1117). */
let answerKeyMade = false;

/** Whether `client` may act for the person — answer what waits, or change what the person set — and why. */
export async function mayAnswer(client: Client): Promise<{ allowed: boolean; why: string }> {
	// A device session is never the app's (docs/iphone.md 4.1): what it may do is its table's (answers.ts, remote.ts).
	if (client.device !== undefined) return { allowed: false, why: "this is a paired device's session, which is never the app" };
	if (testCopies.has(client)) return { allowed: true, why: "this connection gave the test copy's key" };
	// Every other client is a connection to the socket, made in main.ts.
	const verdict = await appCheck.verdict(client.socket as Socket);
	return { allowed: verdict.app, why: verdict.why };
}

/** The request that asks `mayAnswer`, for main.ts's table. */
export const mayAnswerRequests: Record<string, Handler> = {
	/** Whether this connection may act for the person (#504): the app asks once it has connected. */
	"connection.mayAnswer": async (_params, client) => {
		const { allowed, why } = await mayAnswer(client);
		return { mayAnswer: allowed, why };
	},
};

/**
 * Takes the engine's completed table of requests, once the features and any test-copy methods have registered, and
 * fails before the socket opens unless every request is in one class of who may send it, and in one of the device
 * lists, pi² Remote's in theirs alone (answers.ts). The table is frozen and kept: `takeRequest` and the device sessions
 * use this one, and only once it was checked.
 */
export function serveHandlers(parts: { log: Log; handlers: Record<string, Handler> }): void {
	if (served !== undefined) throw new Error("The engine's requests are served already");
	const { handlers } = parts;
	// A table with no prototype (#1131), as main.ts makes it: a prototype could be handed the table by every assignment
	// that fills it, and a `__proto__` key filled in makes an entry no list places rather than a prototype. Freezing it
	// below, with nothing run between, fixes its prototype for good.
	if (Object.getPrototypeOf(handlers) !== null) throw new Error("The engine's table of requests has a prototype; it must be made with `__proto__: null`");
	checkDeviceLists(Object.keys(handlers), Object.keys(helperRequests));
	checkRequestClasses(Object.keys(handlers));
	Object.freeze(handlers);
	log = parts.log;
	served = handlers;
}

/** What a request is answered with when the engine's table was never checked. No engine that listens has this. */
export const NOT_SERVED = "The engine's requests were not checked, so none is taken.";

/**
 * A request from a connection to the engine's socket, parsed, with its method a string: refused here, or handed to
 * its handler, and answered on the connection either way.
 */
export function takeRequest(client: Client, request: { id?: unknown; method: string; params?: Params }): void {
	const door = atTheDoor(request.method, request.params);
	if ("error" in door) {
		send(client, { id: request.id, error: door.error });
		return;
	}
	const { method, handler, params } = door;
	const handle = () =>
		handler(params, client).then(
			(result) => send(client, { id: request.id, result }),
			// A refusal may carry data beside its message (requesterror.ts): a changed plan's new report, a limit's reading.
			(error: unknown) => send(client, { id: request.id, ...refusal(error) }),
		);
	// A request that is the person's alone — an answer to what waits, or a change to what they set — is taken only
	// from the app (#504, #513).
	const reason = personOnly(method, params);
	if (reason === undefined) handle();
	else {
		const refuse = () => send(client, { id: request.id, error: reason });
		void mayAnswer(client).then(({ allowed }) => (allowed ? handle() : refuse()), refuse);
	}
}

/** The refusals a request meets before anything is asked of its connection, in this order; else its handler. */
function atTheDoor(method: string, given: Params | undefined): { error: string } | { method: string; handler: Handler; params: Params } {
	if (served === undefined) return { error: NOT_SERVED };
	// pi² Remote's requests are taken on the connection the engine made for it alone, never here (docs/iphone.md 5.5).
	if (forTheHelper(method)) return { error: ONLY_FROM_THE_HELPER };
	if (!Object.hasOwn(served, method)) return { error: `Unknown method: ${method}` };
	const handler = served[method]!;
	const params = given ?? {};
	if (typeof params !== "object" || Array.isArray(params)) return { error: "Request parameters must be an object" };
	return { method, handler, params };
}

/**
 * A request the engine makes itself for a connection to its socket, as `takeRequest` takes one from it, with the same
 * refusals: what it answers, or a rejection with the refusal's words. For the test copy's fixture, which fills a demo
 * project through the engine's own requests (#1117): main.ts never reads the table of requests itself, which
 * test/mayanswer.ts checks, so this is how it calls one. A paired device's session is refused whatever it asks: its
 * requests are checked against the device's table (remote.ts), which this is not.
 */
export async function requestAs(client: Client, method: string, params: Params): Promise<unknown> {
	if (client.device !== undefined) throw new Error("A paired device's session makes no request through the engine's socket");
	const door = atTheDoor(method, params);
	if ("error" in door) throw new Error(door.error);
	const reason = personOnly(method, door.params);
	if (reason !== undefined && !(await mayAnswer(client)).allowed) throw new Error(reason);
	return door.handler(door.params, client);
}

/**
 * The request with which scripts/test-copy answers for the person in this copy (`answer`, `call`; #504), since it is
 * not the app, or undefined in any engine that is not such a copy's (`testCopySuffix`; never a release engine's). Its
 * key is a new one at each start, in the copy's own folder in the checkout, which test-copy made and removes at stop:
 * never in the data folder, where the copy's agents work. Only the person's own files hold it. One key an engine: a call
 * after one that made it throws, so that a second key cannot be made beside the first (#1117).
 */
export function testCopyAnswerer(logNow: Log): Handler | undefined {
	if (answerKeyMade) throw new Error("This engine's test copy key is made already");
	const suffix = testCopySuffix();
	if (suffix === undefined) return undefined;
	const checkout = dirname(dirname(dirname(engineMain)));
	const copyFolder = join(checkout, "app", "build", "test-copies", suffix);
	const answerKey = randomBytes(32).toString("hex");
	try {
		if (!lstatSync(copyFolder).isDirectory()) throw new Error(`${copyFolder} is not a folder`);
		const pending = join(copyFolder, `.answer-key-${process.pid}`);
		rmSync(pending, { force: true });
		writeFileSync(pending, `${answerKey}\n`, { mode: 0o600, flag: "wx" });
		renameSync(pending, join(copyFolder, "answer-key"));
		answerKeyMade = true;
	} catch (error) {
		logNow("test-copy cannot answer for the person in this copy:", error instanceof Error ? error.message : error);
		return undefined;
	}
	return async (params, client) => {
		const given = Buffer.from(typeof params.key === "string" ? params.key : "");
		const expected = Buffer.from(answerKey);
		if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new Error("That is not this test copy's key");
		testCopies.add(client);
		return {};
	};
}

/**
 * pi² Remote, the engine's own child, and the device sessions it carries (remote.ts), on the table `serveHandlers`
 * checked: the phone's door, which main.ts opens once the engine is ready. Which pi² Remote runs is this bundle's, and
 * what a device is told of an approval it answers is judged from the engine's own record of it (`inbox`).
 */
export function openDeviceSessions(parts: { inbox: Inbox; greet: (client: Client) => void; drop: (client: Client) => void }): void {
	if (served === undefined) throw new Error("The engine's requests were not checked, so no device session is opened");
	const { inbox } = parts;
	wireRemote({
		log,
		bundle,
		handlers: served,
		greet: parts.greet,
		drop: parts.drop,
		approvalSwitch: (id) => inbox.get(id)?.projectSwitch ?? null,
		approvalHidden: (id) => {
			const item = inbox.get(id);
			return item !== undefined && item.kind === "approval" && hidesSomething(item);
		},
	});
}
