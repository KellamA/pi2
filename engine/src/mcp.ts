// MCP servers: external tool providers the person connects, offered to the agents they choose.

import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import { defineExtension, defineTool, type Extension, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import {
	createMcpToolName,
	limitMcpContent,
	McpClient,
	type McpTransport,
	normalizeMcpInputSchema,
	StdioTransport,
	StreamableHttpTransport,
	toLlmContent,
} from "@earendil-works/pi-mcp";
import { commandEnvironment } from "./environment.ts";
import { fromShell } from "./shellpath.ts";
import type { AgentVariable } from "./state.ts";
import { MAX_VARIABLES, VariableValues, variableName, variableValue, withValue } from "./variables.ts";

/**
 * The Keychain item a server's variables are kept in, under the service sign-ins are kept under (variables.ts). "/" is
 * not allowed in a provider id, so it is never mistaken for one, nor for an agent's `variables/<agent id>`.
 */
export const serverVariablesAccount = (serverId: string): string => `mcp-variables/${serverId}`;

export type McpServerConfig = {
	id: string;
	name: string;
	transport: "stdio" | "http";
	/** stdio: the program and its arguments. */
	command?: string;
	args?: string[];
	/**
	 * stdio: environment variables of its own (issue #273): names, and whether each has a value. The values are in the
	 * Keychain (`serverVariablesAccount`), never here. Changed only through `setVariable` and `removeVariable`.
	 */
	variables?: AgentVariable[];
	/** http: the server's URL. A bearer token, when set, is kept in the Keychain, not here. */
	url?: string;
	enabled: boolean;
	/**
	 * The token kept under this id may not be the one given for this address (#1747): a restored backup's server whose id
	 * and address the data folder did not have alike, one saved at another URL than it had, or at a URL when it had none,
	 * or one whose token could not be saved. No token is sent to it, and it is connected without one, until it is saved
	 * with its token again; nothing else takes the mark off.
	 */
	tokenUnconfirmed?: true;
	/**
	 * The variables' values kept under this id may not be the ones set for this program (#1747): a restored backup's server
	 * whose id, program, arguments and variables the data folder did not have alike, or one saved as another program or
	 * other arguments, or as anything but a program, while it listed a value. Not started while it lists a value, until one
	 * is set again with `setVariable`, which takes the mark off and leaves that one alone listed as having a value: the
	 * others are listed as having none, and are never given, though what is kept for them stays kept.
	 */
	variablesUnconfirmed?: true;
	/**
	 * Put with `tokenUnconfirmed` on a server the person made one reached at a URL without giving it a token (#1747), most
	 * likely keyless. It says only where the mark came from, never whether a token is kept: a marked server without it, and
	 * with no token listed under its id (one a restore marked, its index restored too), is offered its token in case it needs
	 * one; this one is not. It sends nothing, goes with the mark, and only `true` counts: any other value offers the token.
	 * A save keeps it on a server at a URL whose rows had it. A restore keeps it only where the data folder has the same row
	 * as the backup, both with it (`guardRestoredMcp`), and takes it off every other: a backup's alone is not trusted, since
	 * the data folder may have kept a token under that id since the backup, which the restored index does not list.
	 */
	addedWithoutToken?: true;
	/**
	 * A random id, new each time a token is saved for the server and kept in the credential beside that token (#1747). Only
	 * a token saved with the same id and address is sent (`tokenIsFor`): a Keychain write that an engine since killed had
	 * begun can land after a restart, over a newer token, and its id then says it is not this row's. A row from before
	 * there was one has none.
	 */
	tokenBinding?: string;
	/**
	 * The same for the variables' values: a random id, new each time a value is set, which the Keychain item is stamped with
	 * in the same write (`VariableValues.writeStamped`). Only values stamped with it are given to the program
	 * (`variablesAreFor`). A row from before there was one has none, as does one with no variables.
	 */
	variablesBinding?: string;
};

/** The marks of #1747. One present with any value but `true` (false among them), on disk or in a backup, counts as set. */
const MARKS = ["tokenUnconfirmed", "variablesUnconfirmed"] as const;
const isObject = (entry: unknown): entry is Record<string, unknown> => typeof entry === "object" && entry !== null && !Array.isArray(entry);
const hasMark = (entry: unknown, mark: (typeof MARKS)[number]): boolean => isObject(entry) && Object.hasOwn(entry, mark);

/** What says which secret is a row's own (#1747). Never shown to the app: `list` leaves both out. */
type Binding = "tokenBinding" | "variablesBinding";
const isBinding = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);

/** What a server's token was saved for, kept in the credential beside the token, so that both land in the one write. */
type TokenBoundTo = { v: 1; url: string; binding: string };

/** A server's token as it is stored: with what it is for. */
function tokenCredential(key: string, url: string, binding: string): Credential {
	const credential: Credential & { boundTo: TokenBoundTo } = { type: "api_key", key, boundTo: { v: 1, url, binding } };
	return credential;
}

/**
 * Whether the token stored under a server's id was saved for the server as it is now (#1747). One that says what it is for
 * must say exactly this row's id and address. One that does not, as an earlier pi² saved it, is taken only for a row such a
 * pi² saved too, with no id, and only if it holds nothing but a token. Where an earlier pi² rewrote the row and so dropped
 * its id, a token that says what it is for still has to match the address.
 */
function tokenIsFor(row: McpServerConfig, stored: Credential): boolean {
	if (stored.type !== "api_key") return false;
	const bound = Object.hasOwn(row, "tokenBinding");
	if (!Object.hasOwn(stored, "boundTo")) return !bound && Object.keys(stored).every((field) => field === "type" || field === "key");
	const { boundTo } = stored as { boundTo?: Partial<Record<keyof TokenBoundTo, unknown>> | null };
	const binding = bound ? row.tokenBinding : boundTo?.binding;
	return isBinding(binding) && isDeepStrictEqual(boundTo, { v: 1, url: row.url, binding });
}

/**
 * Whether values kept with the stamp `generation` (undefined for none) are the ones set for the server as it is now (#1747).
 * Values with no stamp, as an earlier pi² kept them, are taken only for a row such a pi² saved too, and stamped ones only
 * for the row that names their stamp: they do not say which program they were set for, so nothing else can vouch for them.
 * Values whose stamp is there but `damaged` are no row's: no earlier pi² kept them so.
 */
const variablesAreFor = (row: McpServerConfig, { generation, damaged }: { generation: string | undefined; damaged?: true }): boolean =>
	damaged !== true && (Object.hasOwn(row, "variablesBinding") ? isBinding(row.variablesBinding) && row.variablesBinding === generation : generation === undefined);

const TOKEN_UNCONFIRMED = "Its access token was not sent, since pi² cannot tell it was given for this address: save the server with its token again.";
const CHANGED = "The server changed while pi² was starting it. Connect it again.";
const VARIABLES_UNCONFIRMED = "It was not started, since pi² cannot tell its variables' values were set for this program and arguments: in Variables…, set again only the ones it needs and remove the ones it does not.";

/**
 * Before a backup is restored (#1747): the backup's mcp.json as it is to be written in place of the data folder's. A
 * server's access token is kept in the Keychain under its id alone, and a restore leaves the Keychain as it is, so a
 * token given for one address would go after it to whatever address the backup has under that id. Every server of the
 * backup is marked `tokenUnconfirmed`, and sent no token until it is saved with its token again, unless its id is stored
 * once in each file with the same destination (the same URL, or both run as programs, which are sent none) and neither
 * is marked: a mark stays through any number of restores and starts. A mark present with any value but `true` counts as
 * one, and is written `true`. Servers are matched by id, never by their places in the files. The Keychain is not read,
 * so a server with no token is marked too, which changes nothing for it: it is still connected, with none.
 *
 * `listed` says whether the backup's index of tokens (credentials.json, which the restore puts in place of the data
 * folder's) lists one under an id; backup.ts always gives it. A server at a URL that would be kept unmarked is marked too
 * when it lists none: the data folder may have a token kept for that address since the backup, which the restored index
 * does not show and so is never sent, and marked it is offered Enter Token… rather than shown as needing none. The index
 * only ever adds a mark here, and never vouches for a token: one listed keeps an unmarked server as it was.
 *
 * A server's variables' values are kept under its id alone too, so an older program, or other arguments, restored under
 * it would be started with the values set for the program the data folder has. A server of the backup that lists a value
 * is marked `variablesUnconfirmed`, and not started until they are set again, unless its id is stored once in each file,
 * both run as programs, with the same command, the same arguments in the same order and the same variables (names, and
 * whether each has a value), and neither is marked. One that lists no value is left as it is: it is given none.
 *
 * A server kept unmarked takes the data folder's `tokenBinding` or `variablesBinding`, or its lack of one, in place of the
 * backup's: what the Keychain keeps is what was saved last, with the data folder's. A damaged one there vouches for nothing.
 *
 * `current` and `restored` are the two files' texts, undefined where there is none. Answers the text to write, undefined
 * for none, or the backup's own text when nothing is marked or it holds no list; a restore puts the latter in place only
 * when it holds blanks alone, refusing any other text that is not a list before anything moves (backup.ts). No mark is
 * taken off, and nothing kept in the Keychain is removed.
 *
 * `addedWithoutToken`, which keeps a server from being offered its token, is kept only on a server whose id is stored
 * once in each file, both reached at the same URL, marked `tokenUnconfirmed` and carrying it as `true`: the same row,
 * added without a token, with none saved since. It is taken off every other, whatever value it has, so a server added
 * without a token, backed up, then saved with one, is offered it again once the older backup is restored: the Keychain
 * may still hold that token, which the restored index does not list and which is never sent.
 */
export function guardRestoredMcp(current: string | undefined, restored: string | undefined, listed?: (id: string) => boolean): string | undefined {
	if (restored === undefined) return undefined;
	const parse = (text: string | undefined): unknown[] | undefined => {
		if (text === undefined) return undefined;
		try {
			const parsed: unknown = JSON.parse(text);
			return Array.isArray(parsed) ? parsed : undefined;
		} catch {
			return undefined;
		}
	};
	const entries = parse(restored);
	if (entries === undefined) return restored;
	const object = isObject;
	const idOf = (entry: unknown) => (object(entry) && typeof entry.id === "string" ? entry.id : undefined);
	const marked = (entry: unknown) => hasMark(entry, "tokenUnconfirmed");
	const destination = (entry: unknown) =>
		!object(entry) ? undefined : entry.transport === "stdio" ? "stdio" : entry.transport === "http" && typeof entry.url === "string" ? `http ${entry.url}` : undefined;
	const variablesMarked = (entry: unknown) => hasMark(entry, "variablesUnconfirmed");
	// As the engine reads them, which gives every variable whose `set` is truthy; a list it cannot read is taken to give one.
	const listsValue = (entry: Record<string, unknown>) =>
		entry.variables !== undefined && (!Array.isArray(entry.variables) || entry.variables.some((variable) => !object(variable) || Boolean(variable.set)));
	/** The program, its arguments and its variables, in one text to compare; undefined for any that is not plainly one. */
	const program = (entry: unknown): string | undefined => {
		if (!object(entry) || entry.transport !== "stdio" || typeof entry.command !== "string") return undefined;
		const args = entry.args ?? [];
		const variables = entry.variables ?? [];
		if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string") || !Array.isArray(variables)) return undefined;
		const pairs: [string, boolean][] = [];
		for (const variable of variables) {
			if (!object(variable) || typeof variable.name !== "string" || typeof variable.set !== "boolean") return undefined;
			if (pairs.some(([name]) => name === variable.name)) return undefined;
			pairs.push([variable.name, variable.set]);
		}
		pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return JSON.stringify([entry.command, args, pairs]);
	};
	/** A row the person added at a URL without a token, and has saved none for since. */
	const keyless = (entry: unknown) =>
		object(entry) && entry.addedWithoutToken === true && entry.tokenUnconfirmed === true && entry.transport === "http" && typeof entry.url === "string";
	/** Whether the row's id for its secret is one pi² wrote, or there is none, as in a row from before there was one. */
	const boundPlainly = (entry: unknown, binding: Binding) => object(entry) && (!Object.hasOwn(entry, binding) || isBinding(entry[binding]));
	// A data folder's file that cannot be read vouches for nothing: every server of the backup is then marked.
	const now = parse(current) ?? [];
	const stored = (list: unknown[], id: string) => list.filter((entry) => idOf(entry) === id);
	let changed = false;
	const guarded = entries.map((entry) => {
		if (!object(entry)) return entry;
		const id = idOf(entry);
		const before = id === undefined ? [] : stored(now, id);
		const once = id !== undefined && stored(entries, id).length === 1 && before.length === 1;
		const tokenVouched = once && !marked(before[0]) && boundPlainly(before[0], "tokenBinding")
			&& destination(entry) !== undefined && destination(entry) === destination(before[0]);
		const variablesVouched = once && !variablesMarked(before[0]) && boundPlainly(before[0], "variablesBinding")
			&& program(entry) !== undefined && program(entry) === program(before[0]);
		const tokenKept = marked(entry) || tokenVouched;
		const variablesKept = variablesMarked(entry) || !listsValue(entry) || variablesVouched;
		const unlisted = listed !== undefined && tokenKept && !marked(entry) && destination(entry)?.startsWith("http ") === true && !listed(id!);
		const token = !tokenKept || marked(entry) || unlisted;
		const variables = !variablesKept || variablesMarked(entry);
		// Trusted only where the data folder says the same of the same server: never the backup's word alone.
		const dropKeyless = Object.hasOwn(entry, "addedWithoutToken")
			&& !(once && keyless(entry) && keyless(before[0]) && entry.url === (before[0] as Record<string, unknown>).url);
		const own = before[0] as Record<string, unknown>;
		const rebound: Binding[] = [];
		if (tokenVouched && !token && entry.tokenBinding !== own.tokenBinding) rebound.push("tokenBinding");
		if (variablesVouched && !variables && entry.variablesBinding !== own.variablesBinding) rebound.push("variablesBinding");
		if (!dropKeyless && rebound.length === 0 && (!token || entry.tokenUnconfirmed === true) && (!variables || entry.variablesUnconfirmed === true)) return entry;
		changed = true;
		const { addedWithoutToken: _keyless, ...rest } = entry;
		const written: Record<string, unknown> = { ...(dropKeyless ? rest : entry), ...(token ? { tokenUnconfirmed: true } : {}), ...(variables ? { variablesUnconfirmed: true } : {}) };
		for (const binding of rebound) {
			if (own[binding] === undefined) delete written[binding];
			else written[binding] = own[binding];
		}
		return written;
	});
	return changed ? JSON.stringify(guarded, null, "\t") : restored;
}

/**
 * Which ids a backup's index of tokens (its credentials.json text, undefined for none) lists a token under, for
 * `guardRestoredMcp`. An index that is not plainly an object lists none, which only marks more.
 */
export function tokensListed(index: string | undefined): (id: string) => boolean {
	let parsed: unknown;
	try {
		parsed = index === undefined ? undefined : JSON.parse(index);
	} catch {
		parsed = undefined;
	}
	const keys = isObject(parsed) ? parsed : {};
	return (id) => Object.hasOwn(keys, `mcp-${id}`);
}

export type McpToolInfo = { name: string; toolName: string; description: string; readOnly: boolean };
/**
 * What the app is shown of a server. Neither binding is shown, and the marks are not shown as they are:
 * `tokenNeedsEntry` says a server reached at a URL is sent no token although one is listed under its id (a new one with
 * none listed, most likely keyless, is not said to need one), `tokenMayNeedEntry` that one marked otherwise than as the person added it, as a restore does, is sent no
 * token and none is listed, so whether one is kept cannot be told and it may need one entered (given only while the index
 * of tokens, which a restore brings back too, lists none under its id, and for a server that is off as well), and
 * `variablesUnconfirmed` that a program is not started until a value is set again, its variables then listed as having
 * none.
 */
export type McpServerStatus = Omit<McpServerConfig, (typeof MARKS)[number] | Binding | "addedWithoutToken"> & {
	status: "connected" | "connecting" | "off" | "error";
	error: string | null;
	hasToken: boolean;
	tokenNeedsEntry?: true;
	tokenMayNeedEntry?: true;
	variablesUnconfirmed?: true;
	tools: McpToolInfo[];
};

/**
 * How long a copy of a server that another has replaced may keep running for a call still going on it. A call usually
 * ends far sooner (a request times out after a minute without word from the server), but one the server keeps reporting
 * progress on has no end of its own.
 */
export const LINGER_MS = 10 * 60_000;

/** A server process (or HTTP session) the engine is talking to, and how many tool calls it is answering right now. */
type Connection = {
	/** The id of the server it is a copy of. */
	server: string;
	client: McpClient;
	calls: number;
	retired: boolean;
	/** Why it was closed, for a call it cut off: set once it is closed, by the engine or on its own. */
	ended?: string;
	/** Closes it, retired with a call still running, once that has gone on for `lingerMs`. */
	linger?: NodeJS.Timeout;
};
type Live = {
	connection?: Connection;
	status: McpServerStatus["status"];
	error: string | null;
	tools: McpToolInfo[];
	registrations: ToolRegistration[];
	/**
	 * A server run as a program: what of its environment came from the login shell (its PATH and SSH_AUTH_SOCK,
	 * shellpath.ts `fromShell`), which it and whatever it starts keep.
	 */
	path?: string;
};
type Opened = { connection: Connection; tools: McpToolInfo[]; registrations: ToolRegistration[] };

/** Compare by identity, not by name: two registrations across a reconnect never share a receipt. */
export type McpToolReceipt = Readonly<{ serverId: string; name: string; readOnly: boolean }>;
type DispatchCheck = (receipt: McpToolReceipt, api: ToolExecutionApi, context: Context) => Promise<string | undefined>;
const receipts = new WeakMap<ToolRegistration, McpToolReceipt>();
const byHome = new Map<string, McpServers>();
const withReceipt = (registration: ToolRegistration, receipt: McpToolReceipt): ToolRegistration => {
	receipts.set(registration, receipt);
	return registration;
};

export class McpServers {
	static forHome(home: string): McpServers | undefined { return byHome.get(home); }

	#beforeDispatch?: DispatchCheck;

	/** Piece 11's optional gate. The answer, if any, is the refusal to use on connection drift. */
	wireBeforeDispatch(check: DispatchCheck): void {
		if (this.#beforeDispatch !== undefined) throw new Error("An MCP dispatch check is wired already.");
		this.#beforeDispatch = check;
	}

	toolReceipts(): readonly McpToolReceipt[] {
		return [...this.#live.values()].flatMap(({ registrations }) => registrations.map((registration) => receipts.get(registration)!));
	}
	readonly #path: string;
	readonly #credentials: CredentialStore;
	readonly #values: VariableValues;
	#configs: McpServerConfig[];
	readonly #live = new Map<string, Live>();
	readonly #tokens = new Set<string>();
	/**
	 * The values this engine last read or wrote whole under each server's account, with the stamp they came with, so that
	 * starting a server again reads the Keychain no more than it did. Used only for a row they are for (`variablesAreFor`).
	 */
	readonly #held = new Map<string, { values: Record<string, string>; generation: string | undefined }>();
	/** Every connection still open, current or retired, so that stopping closes them all. */
	readonly #connections = new Set<Connection>();
	/** Servers being started again with a new PATH, so that each is started again once at a time. */
	readonly #restarting = new Set<string>();
	/**
	 * The end of the changes to servers queued so far (#1747). Saving, removing and changing variables run one at a time,
	 * each from what the one before left, so that none takes off a mark another put on before writing a secret, or reads
	 * the list another is changing. Each starts its connection before it ends but does not wait for it, which may never
	 * come.
	 */
	#changes: Promise<unknown> = Promise.resolve();
	#stopped = false;
	/** Called whenever a server's status or tools change. */
	onChange: () => void = () => {};
	/** Where to say what was done without being asked: a server started again with a new PATH, a call cut off. */
	log: (...parts: unknown[]) => void = () => {};
	/** How long a replaced copy of a server may keep running for a call still going on it (tests make it short). */
	lingerMs = LINGER_MS;

	constructor(home: string, credentials: CredentialStore, values = new VariableValues()) {
		byHome.set(home, this);
		this.#path = join(home, "mcp.json");
		this.#credentials = credentials;
		this.#values = values;
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(this.#path, "utf8"));
		} catch {
			parsed = [];
		}
		// A mark present with any other value than `true` is taken as one (#1747): what wrote it cannot be told.
		this.#configs = (Array.isArray(parsed) ? parsed : []).map((entry: McpServerConfig) => {
			const odd = MARKS.filter((mark) => hasMark(entry, mark) && (entry as Record<string, unknown>)[mark] !== true);
			return odd.length === 0 ? entry : { ...entry, ...Object.fromEntries(odd.map((mark) => [mark, true])) };
		});
	}

	async start(): Promise<void> {
		for (const info of await this.#credentials.list()) if (info.providerId.startsWith("mcp-")) this.#tokens.add(info.providerId.slice(4));
		await Promise.all(
			this.#configs.map(async (config) => {
				await this.#serial(() => this.#checkVariables(config.id));
				const current = this.#configs.find((c) => c.id === config.id);
				if (current !== undefined) await this.#connect(current);
			}),
		);
	}

	list(): McpServerStatus[] {
		return this.#configs.map((config) => {
			const live = this.#live.get(config.id);
			const { tokenUnconfirmed, variablesUnconfirmed, addedWithoutToken, tokenBinding: _token, variablesBinding: _variables, ...shown } = config;
			// Shown only where it is the reason: a token listed but withheld, values listed but withheld. The index of tokens says
			// only what to show; whether one is sent is the mark's alone (#tokenFor). A restored one with none listed may still
			// have one kept that the index, restored too, does not list: offered again, said as not known.
			const tokenWithheld = config.transport === "http" && tokenUnconfirmed === true;
			const tokenNeedsEntry = tokenWithheld && this.#tokens.has(config.id);
			const tokenMayNeedEntry = tokenWithheld && !tokenNeedsEntry && addedWithoutToken !== true;
			const withheld = config.transport === "stdio" && variablesUnconfirmed === true && (config.variables ?? []).some((variable) => variable.set);
			return {
				...shown,
				...(withheld ? { variables: config.variables!.map(({ name }) => ({ name, set: false })), variablesUnconfirmed: true as const } : {}),
				...(tokenNeedsEntry ? { tokenNeedsEntry: true as const } : {}),
				...(tokenMayNeedEntry ? { tokenMayNeedEntry: true as const } : {}),
				status: live?.status ?? "off",
				error: live?.error ?? null,
				hasToken: this.#tokens.has(config.id) && tokenUnconfirmed !== true,
				tools: live?.tools ?? [],
			};
		});
	}

	/** The extension holding every connected server's tools. Installing it again replaces the previous one. */
	extension(): Extension {
		return defineExtension({ name: "pi2.mcp", tools: [...this.#live.values()].flatMap((live) => live.registrations) });
	}

	/** Tool names of the given servers, for an agent's tool list. */
	toolNames(serverIds: readonly string[]): string[] {
		return serverIds.flatMap((id) => this.#live.get(id)?.tools.map((tool) => tool.toolName) ?? []);
	}

	/** Whether a tool is an MCP tool whose server did not mark it read-only; those wait for approval like commands do. */
	changesThings(toolName: string): boolean {
		for (const live of this.#live.values()) {
			const tool = live.tools.find((t) => t.toolName === toolName);
			if (tool !== undefined) return !tool.readOnly;
		}
		return false;
	}

	/**
	 * Add or change a server. A new server run as a program can be given `variables` too (issue #298), names with their
	 * values: they are checked, the values put in the Keychain, and the server started once, with them. An existing
	 * server's variables change through their own requests, and saving it keeps them.
	 */
	async save(input: {
		id?: string;
		name: string;
		transport: string;
		command?: string;
		args?: string[];
		url?: string;
		enabled?: boolean;
		token?: string;
		variables?: { name: unknown; value: unknown }[];
	}): Promise<McpServerConfig> {
		const name = input.name.trim();
		if (name === "") throw new Error("Give the server a name");
		if (input.transport !== "stdio" && input.transport !== "http") throw new Error("Choose how to reach the server");
		if (input.transport === "stdio" && (input.command ?? "").trim() === "") throw new Error("Enter the command that starts the server");
		if (input.transport === "http" && !/^https?:\/\/\S+$/.test((input.url ?? "").trim())) throw new Error("The URL must start with http:// or https://");
		const given = this.#givenVariables(input);
		const transport: McpServerConfig["transport"] = input.transport;
		const { config, connecting } = await this.#serial(() => this.#saved({ ...input, transport }, name, given));
		await connecting;
		return config;
	}

	/** `save`, once the changes before it are done: what it stored, and its connection, started. */
	async #saved(
		input: { id?: string; transport: McpServerConfig["transport"]; command?: string; args?: string[]; url?: string; enabled?: boolean; token?: string },
		name: string,
		given: { name: string; value: string }[],
	): Promise<{ config: McpServerConfig; connecting: Promise<void> }> {
		let id = input.id;
		if (id === undefined) {
			const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "server";
			id = slug;
			for (let n = 2; this.#configs.some((c) => c.id === id); n++) id = `${slug}-${n}`;
		} else if (!this.#configs.some((c) => c.id === id)) {
			throw new Error(`Unknown server: ${id}`);
		}
		// Its variables are kept as they are: they change through their own requests.
		let variables = this.#configs.find((c) => c.id === id)?.variables;
		// So are the ids its token and values were saved with, whatever else changes: only saving one again makes a new one.
		let { tokenBinding, variablesBinding }: Pick<McpServerConfig, Binding> = this.#configs.find((c) => c.id === id) ?? {};
		if (given.length > 0) {
			// The values first, so mcp.json never names one the Keychain does not hold. A new id starts with no item: one
			// left by a server of the same name removed by hand is not inherited.
			const account = serverVariablesAccount(id);
			const values = Object.fromEntries(given.map(({ name, value }) => [name, value]));
			variablesBinding = randomUUID();
			try {
				await this.#values.forget(account);
				await this.#values.writeStamped(account, values, variablesBinding, "the values");
				this.#held.set(account, { values, generation: variablesBinding });
			} catch (error) {
				await this.#values.forget(account).catch(() => {});
				throw new Error(`The server was not added: its variables could not be kept in the Keychain (${error instanceof Error ? error.message : String(error)}).`);
			}
			variables = given.map(({ name }) => ({ name, set: true }));
		}
		// Where it is to be reached, as it will be stored.
		const url = input.transport === "http" ? input.url!.trim() : undefined;
		const command = input.transport === "stdio" ? input.command!.trim() : undefined;
		const args = input.transport === "stdio" ? (input.args ?? []).filter((a) => a !== "") : undefined;
		// A token goes only to the address it was saved with (#1747), as a restore guards it (guardRestoredMcp). Unless this
		// save gives one, a mark stays, back at an earlier address too, and one is put on an id stored twice, whose token may
		// be the other's, on a server moved to another URL or that was not reached at one, and on a new server whose id has a
		// token listed already (one a server removed or a backup restored left). A new server reached at a URL, or one that
		// was run as a program, is marked whatever the list says: the Keychain may hold a token under its id that its index
		// (credentials.json, which a restore can bring back) does not list now.
		const twins = this.#configs.filter((c) => c.id === id);
		const moved = twins.length === 1 && input.transport === "http" && (twins[0]!.transport !== "http" || twins[0]!.url !== url);
		let unconfirmed = twins.length === 0
			? input.transport === "http" || this.#tokens.has(id)
			: twins.length > 1 || twins[0]!.tokenUnconfirmed === true || moved;
		// Its variables' values are given only to the program they were set for (#1747): a mark stays through every save,
		// back at that program and through one as a server reached at a URL too, and one is put on an id stored twice, whose
		// list may be the other's, and on one that lists a value and is saved as another command or other arguments, or as
		// anything but a program, or that was not one.
		const sameProgram = twins.length === 1 && twins[0]!.transport === "stdio" && input.transport === "stdio"
			&& twins[0]!.command === command && JSON.stringify(twins[0]!.args ?? []) === JSON.stringify(args);
		const listsValue = (variables ?? []).some((variable) => variable.set);
		const variablesUnconfirmed = given.length === 0
			&& (twins.length > 1 || twins.some((c) => c.variablesUnconfirmed === true) || (twins.length === 1 && listsValue && !sameProgram));
		// A server the person makes one at a URL without a token is not offered one; where a mark came from stays with it, so
		// a restored server saved without its token is still offered it.
		const withoutToken = input.transport === "http" && (twins.every((c) => c.transport !== "http") || twins.some((c) => c.addedWithoutToken === true));
		if (input.token !== undefined && input.token.trim() !== "") {
			// Every row under the id marked first, on disk too, whatever address this save gives: a write that fails or is cut
			// off may leave the old token, the new one or none, and none of them may go to the address stored until then. A
			// mark that cannot be written stops the save before the token is.
			if (twins.some((c) => c.tokenUnconfirmed !== true)) this.#persist(this.#configs.map((c) => (c.id === id ? { ...c, tokenUnconfirmed: true } : c)));
			// Written with an id of its own and the address it is for, so that one an engine since killed was writing, landing
			// later, is told from it. The row names the id only once the token is kept, and is marked until then.
			const binding = randomUUID();
			await this.#credentials.modify(`mcp-${id}`, async () => tokenCredential(input.token!.trim(), url ?? "", binding));
			tokenBinding = binding;
			this.#tokens.add(id);
			unconfirmed = false;
		}
		const config: McpServerConfig = {
			id,
			name,
			transport: input.transport,
			...(input.transport === "stdio" ? { command: command!, args: args! } : { url: url! }),
			...(variables !== undefined && variables.length > 0 ? { variables, ...(variablesBinding !== undefined ? { variablesBinding } : {}) } : {}),
			enabled: input.enabled ?? true,
			...(tokenBinding !== undefined ? { tokenBinding } : {}),
			...(unconfirmed ? { tokenUnconfirmed: true as const } : {}),
			...(unconfirmed && withoutToken ? { addedWithoutToken: true as const } : {}),
			...(variablesUnconfirmed ? { variablesUnconfirmed: true as const } : {}),
		};
		this.#persist([...this.#configs.filter((c) => c.id !== id), config]);
		return { config, connecting: this.#connect(config) };
	}

	/**
	 * The person asked for the server to go, so it goes at once, with every copy of it still running: a call running on
	 * one ends with an error that says why, rather than finishing on a server that is no longer there.
	 */
	async remove(id: string): Promise<void> {
		const { ending } = await this.#serial(async () => {
			const config = this.#configs.find((c) => c.id === id);
			if (config === undefined) throw new Error(`Unknown server: ${id}`);
			// Its values first, so that a server whose values could not be removed is still there to try again with.
			if ((config.variables ?? []).length > 0) {
				try {
					await this.#values.forget(serverVariablesAccount(id));
				} catch (error) {
					throw new Error(`The server was not removed: its variables could not be removed from the Keychain (${error instanceof Error ? error.message : String(error)}).`);
				}
			}
			this.#held.delete(serverVariablesAccount(id));
			this.#persist(this.#configs.filter((c) => c.id !== id));
			this.#live.delete(id);
			this.onChange();
			const ending = this.#end(config, "removed");
			// Listed until it is gone, so a server added under its id meanwhile is not sent it.
			if (this.#tokens.has(id)) {
				await this.#credentials.delete(`mcp-${id}`);
				this.#tokens.delete(id);
			}
			return { ending };
		});
		await ending;
	}

	/**
	 * Set or replace the value of one of the variables of a server run as a program, adding the name if it is new, and
	 * start the server again with it, as saving it does: a call running on the copy it replaces is not cut off.
	 */
	async setVariable(id: string, rawName: unknown, rawValue: unknown): Promise<void> {
		const { connecting } = await this.#serial(async () => {
			const config = this.#stdio(id);
			const name = variableName(rawName);
			const value = variableValue(rawValue);
			const list = config.variables ?? [];
			if (!list.some((variable) => variable.name === name) && list.length >= MAX_VARIABLES) throw new Error(`A server can have ${MAX_VARIABLES} variables at most.`);
			const account = serverVariablesAccount(id);
			const kept = await this.#values.readItem(account);
			// The values kept under a marked id may have been set for another program (#1747), and those stamped with another id
			// than the row's are not the ones set for it: this one alone is given from now, the others listed as having none until
			// each is set again, though what is kept for them stays kept.
			const trusted = config.variablesUnconfirmed !== true && variablesAreFor(config, kept);
			// The value first: mcp.json never says there is one that the Keychain does not hold. The mark, on disk since the
			// restore, comes off as the row takes the new id, so a write of the value that fails leaves it marked; and a write cut
			// off before that leaves the row naming another id than the values, whenever they land, and they are not given.
			const values = { ...kept.values, [name]: value };
			const generation = randomUUID();
			await this.#values.writeStamped(account, values, generation, "the value");
			this.#held.set(account, { values, generation });
			const changed = this.#changeVariables(id, (current) => withValue(trusted ? current : current.map((variable) => ({ name: variable.name, set: false })), name), generation);
			return { connecting: this.#connect(changed) };
		});
		await connecting;
	}

	/** Remove one of a server's variables, its value with it, and start the server again without it. */
	async removeVariable(id: string, name: unknown): Promise<void> {
		const { connecting, failed } = await this.#serial(async () => {
			this.#stdio(id);
			if (typeof name !== "string") throw new Error("Say which variable to remove.");
			// The name first: from then on the server is not started with it, even if the Keychain cannot be changed now.
			let config = this.#changeVariables(id, (current) => current.filter((variable) => variable.name !== name));
			let failed: { error: unknown } | undefined;
			try {
				config = await this.#removeValue(config, name);
			} catch (error) {
				failed = { error };
			}
			return { connecting: this.#connect(config), failed };
		});
		await connecting;
		if (failed !== undefined) throw failed.error;
	}

	/**
	 * Start the server again, as saving it does. The copy running, if any, goes on answering until the new one has
	 * connected and listed its tools, and is then closed once no call is left on it (or after `lingerMs`), so a call
	 * running on it is not cut off and its tools do not drop out meanwhile. If the new one fails, the server shows why,
	 * and the old copy is closed in the same way.
	 */
	async reconnect(id: string): Promise<void> {
		const config = this.#configs.find((c) => c.id === id);
		if (config === undefined) throw new Error(`Unknown server: ${id}`);
		await this.#connect(config);
	}

	/**
	 * The PATH the engine gives what it starts has changed: the login shell was too slow for start-up and its PATH was
	 * taken when it came (shellpath.ts), with its SSH_AUTH_SOCK. Bring every server run as a program that was started
	 * with another PATH or SSH_AUTH_SOCK onto them, so that it ends up as a quicker start would have left it (issue #98):
	 *
	 * - one that failed to start (its program may only be on the new PATH) is connected again; nothing is using it;
	 * - one that is connected is started again alongside the one running, and put in its place only once it has
	 *   connected and listed its tools. Its tools never drop out meanwhile, and a call already running finishes on the
	 *   process that started it, which is closed once no call is left on it. If it fails to start with the new PATH,
	 *   the one running is kept, as it was;
	 * - one still connecting is looked at again once it has connected or failed.
	 *
	 * A server started with the PATH the engine has now is left alone, so a PATH that did not change restarts nothing.
	 */
	followPath(): void {
		for (const config of this.#configs) this.#follow(config);
	}

	async stop(): Promise<void> {
		for (const [home, servers] of byHome) if (servers === this) byHome.delete(home);
		this.#stopped = true;
		await Promise.all([...this.#connections].map((connection) => this.#close(connection, "pi² stopped while this call was running, so the call was stopped.")));
		this.#beforeDispatch = undefined;
	}

	/** Run `change` once every change queued before it is done, failed or not. */
	#serial<T>(change: () => Promise<T>): Promise<T> {
		const next = this.#changes.then(change, change);
		this.#changes = next.catch(() => {});
		return next;
	}

	/** The variables a new server is added with, checked as `setVariable` checks one, before anything is kept. */
	#givenVariables(input: { id?: string; transport: string; variables?: unknown }): { name: string; value: string }[] {
		if (input.variables === undefined) return [];
		if (!Array.isArray(input.variables)) throw new Error("The variables must be a list of names and values.");
		if (input.variables.length === 0) return [];
		if (input.id !== undefined) throw new Error("Change an existing server's variables with Variables…, not by saving it.");
		if (input.transport !== "stdio") throw new Error("Only a server pi² runs as a program has variables.");
		if (input.variables.length > MAX_VARIABLES) throw new Error(`A server can have ${MAX_VARIABLES} variables at most.`);
		const seen = new Set<string>();
		return input.variables.map((variable: { name?: unknown; value?: unknown } | null) => {
			const name = variableName(variable?.name);
			if (seen.has(name)) throw new Error(`${name} is given twice.`);
			seen.add(name);
			return { name, value: variableValue(variable?.value) };
		});
	}

	/** A server run as a program, the only kind that has variables. */
	#stdio(id: string): McpServerConfig {
		const config = this.#configs.find((c) => c.id === id);
		if (config === undefined) throw new Error(`Unknown server: ${id}`);
		if (config.transport !== "stdio") throw new Error("Only a server pi² runs as a program has variables.");
		return config;
	}

	/**
	 * Take one value out of what is kept for `config`, and the item with the last one. The rest keep the stamp they have
	 * (#1747): values that are the row's stay so with no second write to cut off, and values that are not are vouched for no
	 * more than before. The rest of an item with no stamp, or a damaged one, get one, which the row takes only if they were
	 * its own: those of a damaged one never were, and with a stamp no row names they are given to none.
	 */
	async #removeValue(config: McpServerConfig, name: string): Promise<McpServerConfig> {
		const account = serverVariablesAccount(config.id);
		const kept = await this.#values.readItem(account);
		if (!Object.hasOwn(kept.values, name)) return config;
		const { [name]: _removed, ...values } = kept.values;
		if (Object.keys(values).length === 0) {
			await this.#values.forget(account);
			this.#held.delete(account);
			return config;
		}
		const generation = kept.generation ?? randomUUID();
		await this.#values.writeStamped(account, values, generation, "the change");
		this.#held.set(account, { values, generation });
		if (kept.generation !== undefined || config.variablesUnconfirmed === true || !variablesAreFor(config, kept)) return config;
		return this.#changeVariables(config.id, (current) => current, generation);
	}

	/**
	 * Change a server's list of variables in mcp.json, and return its configuration as it is then, to start it again with.
	 * `binding` is the stamp of the values kept for it now, where they are its own: it takes the mark off.
	 */
	#changeVariables(id: string, change: (list: AgentVariable[]) => AgentVariable[], binding?: string): McpServerConfig {
		// As it is now: it may have been saved again or removed while the Keychain was being changed.
		const current = this.#configs.find((c) => c.id === id);
		if (current === undefined) throw new Error(`Unknown server: ${id}`);
		const config: McpServerConfig = { ...current, variables: change(current.variables ?? []) };
		if (binding !== undefined) {
			config.variablesBinding = binding;
			delete config.variablesUnconfirmed;
		}
		if (config.variables!.length === 0) {
			delete config.variables;
			delete config.variablesBinding;
		}
		this.#persist(this.#configs.map((c) => (c.id === id ? config : c)));
		return config;
	}

	/**
	 * A server whose mcp.json says a variable has a value the Keychain does not hold (a backup restored on another Mac or
	 * in another copy of pi², or an item removed by hand) is put right, so the settings do not show a value that is not
	 * there. One whose values are kept but were not set for it as it is now is marked (#1747), and its values are left as they
	 * are. If the Keychain cannot be read, it is left as it is, and starting the server says why.
	 */
	async #checkVariables(id: string): Promise<void> {
		const config = this.#configs.find((c) => c.id === id);
		// One marked is given none of them, so what is kept under its id is not even read.
		if (config === undefined || config.variablesUnconfirmed === true || !(config.variables ?? []).some((variable) => variable.set)) return;
		try {
			const { values: kept, own } = await this.#variablesKept(config);
			if (!own && Object.keys(kept).length > 0) {
				this.#mark(config, "variablesUnconfirmed");
				this.log(`MCP server ${config.name}: the values kept for its variables are not the ones set for it as it is now, and are not used`);
				return;
			}
			if (config.variables!.every((variable) => !variable.set || variable.name in kept)) return;
			const current = this.#configs.find((c) => c.id === config.id);
			if (current === undefined) return;
			const fixed = { ...current, variables: (current.variables ?? []).map((variable) => ({ ...variable, set: variable.set && variable.name in kept })) };
			this.#persist(this.#configs.map((c) => (c.id === config.id ? fixed : c)));
			this.log(`MCP server ${config.name}: some of its variables had no value in the Keychain, and are shown as not set`);
		} catch (error) {
			this.log(`MCP server ${config.name}: its variables could not be read from the Keychain:`, error instanceof Error ? error.message : error);
		}
	}

	/**
	 * Whether `config` is the very row stored for its id, and the only one (#1747). Every change to a server stores a new
	 * row for it, its mark before a token is written among them, and keeps the rows of the others as they are, so a row
	 * still stored after a wait has not changed meanwhile, even to another address or program and back again: what was
	 * read for it in that wait is its own, never what was kept for the server it was in between.
	 */
	#storedAs(config: McpServerConfig): boolean {
		const stored = this.#configs.filter((c) => c.id === config.id);
		return stored.length === 1 && stored[0] === config;
	}

	/**
	 * Mark `config`, on disk too, once what is kept under its id proves not to be its own (#1747): the app then offers it
	 * again, and nothing but saving it again takes the mark off, whatever lands in the Keychain later. A row changed since is
	 * left to what changed it.
	 */
	#mark(config: McpServerConfig, mark: (typeof MARKS)[number]): void {
		if (this.#storedAs(config)) this.#persist(this.#configs.map((c) => (c === config ? { ...c, [mark]: true as const } : c)));
	}

	/** The values kept for a server's variables, and whether they are its own as it is now (`variablesAreFor`). */
	async #variablesKept(config: McpServerConfig): Promise<{ values: Record<string, string>; own: boolean }> {
		const account = serverVariablesAccount(config.id);
		const held = this.#held.get(account);
		if (held !== undefined && variablesAreFor(config, held)) return { values: held.values, own: true };
		const item = await this.#values.readItem(account);
		const { values, generation } = item, own = variablesAreFor(config, item);
		if (own) this.#held.set(account, { values, generation });
		return { values, own };
	}

	/**
	 * The variables a server run as a program is started with. Throws when they cannot be read, rather than start it without
	 * them, and when pi² cannot tell they were set for this program (#1747): one marked `variablesUnconfirmed`, an id
	 * stored more than once, one changed in any way while they were read, back as it was too, or one whose values are not
	 * stamped as its own, which is marked.
	 */
	async #variablesOf(config: McpServerConfig): Promise<Record<string, string>> {
		const wanted = (config.variables ?? []).filter((variable) => variable.set);
		if (wanted.length === 0) return {};
		const vouched = () => config.transport === "stdio" && config.variablesUnconfirmed !== true && this.#storedAs(config);
		if (config.variablesUnconfirmed === true || !vouched()) throw new Error(VARIABLES_UNCONFIRMED);
		let kept: Record<string, string>, own: boolean;
		try {
			({ values: kept, own } = await this.#variablesKept(config));
		} catch (error) {
			throw new Error(`Its variables could not be read from the Keychain, so it was not started: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (!vouched()) throw new Error("The server changed while pi² read its variables. Connect it again.");
		if (!own && Object.keys(kept).length > 0) {
			this.#mark(config, "variablesUnconfirmed");
			throw new Error(VARIABLES_UNCONFIRMED);
		}
		const given: Record<string, string> = {};
		for (const variable of wanted) if (variable.name in kept) given[variable.name] = kept[variable.name]!;
		return given;
	}

	/** Close every copy of a server the person removed or switched off, now, saying so to any call running on one. */
	async #end(config: McpServerConfig, how: "removed" | "switched off"): Promise<void> {
		const ending = [...this.#connections].filter((connection) => connection.server === config.id);
		const calls = ending.reduce((sum, connection) => sum + connection.calls, 0);
		if (calls > 0) this.log(`MCP server ${config.name} ${how}; ${calls === 1 ? "the call" : `the ${calls} calls`} running on it stopped`);
		const reason = `The MCP server ${config.name} was ${how} while this call was running, so the call was stopped. Whatever it did before then may have happened.`;
		await Promise.all(ending.map((connection) => this.#close(connection, reason)));
	}

	/** `reason` is what a call still running on it is told. */
	async #close(connection: Connection, reason?: string): Promise<void> {
		connection.ended ??= reason;
		clearTimeout(connection.linger);
		this.#connections.delete(connection);
		await connection.client.close().catch(() => {});
	}

	/**
	 * A connection another has replaced: closed as soon as no tool call is running on it, and in any case after
	 * `lingerMs`, so that a call that never ends does not keep it running.
	 */
	#retire(connection: Connection | undefined, name: string): void {
		if (connection === undefined || connection.retired) return;
		connection.retired = true;
		if (connection.calls === 0) return void this.#close(connection);
		const [count, unit] = this.lingerMs >= 60_000 ? [Math.round(this.lingerMs / 60_000), "minute"] : [Math.round(this.lingerMs / 1000), "second"];
		const after = `${count} ${unit}${count === 1 ? "" : "s"}`;
		connection.linger = setTimeout(() => {
			this.log(`MCP server ${name}: the copy it replaced closed after ${after} with ${connection.calls === 1 ? "a call" : `${connection.calls} calls`} still running`);
			void this.#close(connection, `The MCP server ${name} was started again while this call was running, and the call was stopped after ${after} so that the copy it ran on could close. Whatever it did before then may have happened.`);
		}, this.lingerMs);
		connection.linger.unref();
	}

	/** What of the login shell's a server would be started with now (PATH, SSH_AUTH_SOCK); undefined for one that is not a program. */
	#pathFor(config: McpServerConfig): string | undefined {
		return config.transport === "stdio" ? fromShell() : undefined;
	}

	#follow(config: McpServerConfig): void {
		// Only as the server is stored now: one changed since is connected as it is now by what changed it.
		if (this.#stopped || !config.enabled || config.transport !== "stdio" || this.#restarting.has(config.id) || !this.#configs.includes(config)) return;
		const live = this.#live.get(config.id);
		if (live === undefined || live.path === this.#pathFor(config)) return;
		if (live.status === "error") void this.#connect(config);
		else if (live.status === "connected") void this.#restart(config, live);
		// "connecting": #connect follows it when it settles.
	}

	/** Start `config` again with the PATH the engine has now, in place of `old`, without cutting off a call. */
	async #restart(config: McpServerConfig, old: Live): Promise<void> {
		this.#restarting.add(config.id);
		try {
			const path = this.#pathFor(config);
			let opened: Opened;
			try {
				opened = await this.#open(config);
			} catch (error) {
				if (this.#stopped) return;
				this.log(`MCP server ${config.name} could not be started again with the new PATH (${error instanceof Error ? error.message : String(error)}); it keeps running as it was started`);
				return;
			}
			// Reconnected, removed or switched off meanwhile, or the engine is stopping: this one is not wanted.
			if (this.#stopped || this.#live.get(config.id) !== old) return void this.#close(opened.connection);
			this.#live.set(config.id, { status: "connected", error: null, path, ...opened });
			this.#retire(old.connection, config.name);
			this.log(`MCP server ${config.name} started again with the new PATH${old.connection !== undefined && old.connection.calls > 0 ? "; the one it replaces stops once its calls are done" : ""}`);
			this.onChange();
		} finally {
			this.#restarting.delete(config.id);
		}
	}

	/** Connect `config`, in place of the copy running if there is one (see `reconnect`), or switch it off. */
	async #connect(config: McpServerConfig): Promise<void> {
		const before = this.#live.get(config.id);
		if (!config.enabled) {
			this.#live.set(config.id, { status: "off", error: null, tools: [], registrations: [] });
			this.onChange();
			await this.#end(config, "switched off");
			return;
		}
		// A connection on a Live is one that is open (`#watch` takes it off when it closes), so it can go on answering.
		const running = before?.connection;
		const live: Live = {
			status: "connecting",
			error: null,
			tools: running !== undefined ? before!.tools : [],
			registrations: running !== undefined ? before!.registrations : [],
			...(running !== undefined ? { connection: running } : {}),
			path: this.#pathFor(config),
		};
		this.#live.set(config.id, live);
		this.onChange();
		try {
			const opened = await this.#open(config);
			// Reconnected or removed meanwhile, or the engine is stopping: this connection is not wanted.
			if (this.#stopped || this.#live.get(config.id) !== live) return void this.#close(opened.connection);
			this.#live.set(config.id, { status: "connected", error: null, path: live.path, ...opened });
		} catch (error) {
			if (this.#live.get(config.id) !== live) return;
			// As stored now too: what was read as it connected may have marked it (#tokenFor).
			const marked = config.tokenUnconfirmed === true || this.#configs.some((c) => c.id === config.id && c.tokenUnconfirmed === true);
			const withheld = config.transport === "http" && marked && this.#tokens.has(config.id) ? ` ${TOKEN_UNCONFIRMED}` : "";
			this.#live.set(config.id, { status: "error", error: `${error instanceof Error ? error.message : String(error)}${withheld}`, tools: [], registrations: [], path: live.path });
		}
		// `live.connection`, not `running`: the copy that was running may have gone on its own meanwhile.
		const replaced = live.connection;
		if (replaced !== undefined && replaced.calls > 0) this.log(`MCP server ${config.name} started again; the copy it replaces stops once its calls are done`);
		this.#retire(replaced, config.name);
		this.onChange();
		// The PATH may have changed while it was starting.
		this.#follow(config);
	}

	/**
	 * Notes a connection that closed, by the engine or on its own. One a server is using goes off it: a server that went
	 * away on its own shows so and its tools drop out; one being started again keeps waiting for its new copy.
	 */
	#watch(config: McpServerConfig, connection: Connection): void {
		connection.client.onClose(() => {
			connection.ended ??= `The MCP server ${config.name} stopped while this call was running.`;
			clearTimeout(connection.linger);
			this.#connections.delete(connection);
			const live = this.#live.get(config.id);
			if (live?.connection !== connection) return;
			delete live.connection;
			live.tools = [];
			live.registrations = [];
			if (live.status === "connected") {
				live.status = "error";
				live.error = "The server disconnected.";
			}
			this.onChange();
		});
	}

	/** Start the server and list its tools. Throws if it cannot be reached; leaves nothing running then. */
	async #open(config: McpServerConfig): Promise<Opened> {
		let transport: McpTransport;
		if (config.transport === "stdio") {
			// The engine's environment as it is now (its PATH may have changed since the last start), less pi²'s own
			// settings, with the server's own variables, which win over the engine's.
			const given = await this.#variablesOf(config);
			// Checked again where they are handed over (#1747): none goes to a server changed since they were read.
			if (Object.keys(given).length > 0 && !this.#storedAs(config)) throw new Error(CHANGED);
			transport = new StdioTransport({ command: config.command!, args: config.args ?? [], stderr: "pipe", env: commandEnvironment(given), inheritEnv: false });
		} else {
			const key = await this.#tokenFor(config);
			if (key !== undefined && !this.#storedAs(config)) throw new Error(CHANGED);
			transport = new StreamableHttpTransport({ url: config.url!, ...(key ? { headers: { authorization: `Bearer ${key}` } } : {}) });
		}
		const client = new McpClient({ name: "pi2", version: "0.1.0", requestTimeoutMs: 60_000 });
		const connection: Connection = { server: config.id, client, calls: 0, retired: false };
		this.#connections.add(connection);
		let tools: Awaited<ReturnType<McpClient["listTools"]>>;
		try {
			await client.connect(transport);
			tools = await client.listTools();
		} catch (error) {
			await this.#close(connection);
			throw error;
		}
		this.#watch(config, connection);
		const taken = new Set<string>();
		const opened: Opened = { connection, tools: [], registrations: [] };
		for (const tool of tools) {
			const toolName = createMcpToolName(config.id, tool.name, (candidate) => taken.has(candidate));
			taken.add(toolName);
			const readOnly = tool.annotations?.readOnlyHint === true;
			opened.tools.push({ name: tool.name, toolName, description: tool.description ?? tool.title ?? tool.name, readOnly });
			const receipt = Object.freeze({ serverId: config.id, name: toolName, readOnly });
			opened.registrations.push(
				withReceipt(defineTool({
					name: toolName,
					description: `[${config.name}] ${tool.description ?? tool.title ?? tool.name}`,
					parameters: normalizeMcpInputSchema(tool.inputSchema) as never,
					// A tool its server does not mark read-only may change things, as the tools in IN_ORDER do, so an
					// answer with a call to one runs its calls in order (src/order.ts, #190): a read of what it wrote,
					// through the same server or another tool, comes after it. Read-only ones still run side by side.
					...(readOnly ? {} : { executionMode: "sequential" as const }),
					execute: async (args, api, context) => {
						const check = this.#beforeDispatch;
						const drift = check === undefined ? undefined : await check(receipt, api, context);
						// With no gate, a call waiting on approval still goes to the new connection, as before.
						const current = this.#live.get(config.id)?.connection;
						if (drift !== undefined && current !== connection) throw new Error(drift);
						if (current === undefined) throw new Error(`${config.name} is not connected`);
						// Counted, so that a server started again is closed only once no call is running on it.
						current.calls++;
						try {
							const result = await current.client.callTool(tool.name, args as Record<string, unknown>, { signal: context.abortSignal });
							const limited = await limitMcpContent(toLlmContent(result));
							// MCP reports tool failures in the result, not as a protocol error.
							return { output: limited.content as never, isError: result.isError === true };
						} catch (error) {
							// Cut off because the server went (removed, switched off, replaced long ago, or gone on its own):
							// say so, rather than "MCP connection closed". A call the conversation stopped stays as it was.
							if (current.ended !== undefined && context.abortSignal?.aborted !== true) throw new Error(current.ended);
							throw error;
						} finally {
							current.calls--;
							if (current.retired && current.calls === 0) void this.#close(current);
						}
					},
				}) as ToolRegistration, receipt),
			);
		}
		return opened;
	}

	/**
	 * The token to send an HTTP server, or undefined for none. Only one pi² can tell was given for this address goes
	 * (#1747): none to a server marked `tokenUnconfirmed`, nor under an id stored more than once, whose address it was
	 * given for cannot be told, and none read as the server changed in any way or was marked (its token being saved), back
	 * at the same address with a token saved again too: the read may give the token saved in between, for another address.
	 * Nor one that was not saved for the server as it is now (`tokenIsFor`), which marks it.
	 */
	async #tokenFor(config: McpServerConfig): Promise<string | undefined> {
		const vouched = () => config.transport === "http" && config.tokenUnconfirmed !== true && this.#tokens.has(config.id) && this.#storedAs(config);
		if (config.tokenUnconfirmed === true || !vouched()) return undefined;
		const token = await this.#credentials.read(`mcp-${config.id}`);
		if (!vouched()) throw new Error("The server changed while pi² read its access token. Connect it again.");
		if (token === undefined) return undefined;
		if (!tokenIsFor(config, token)) {
			this.#mark(config, "tokenUnconfirmed");
			this.log(`MCP server ${config.name}: the access token kept for it was not saved for it as it is now, and was not sent`);
			return undefined;
		}
		return token.type === "api_key" ? token.key : undefined;
	}

	/**
	 * Write `next` to mcp.json, and only once it is written take it as the servers: a write that fails leaves them as they
	 * were, and stops what called it, so no secret is written, and nothing connected, for a change that was not kept (#1747).
	 */
	#persist(next: McpServerConfig[]): void {
		writeFileSync(this.#path, JSON.stringify(next, null, "\t"));
		this.#configs = next;
	}
}
