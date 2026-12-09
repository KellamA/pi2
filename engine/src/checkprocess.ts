import { spawn, type ChildProcessByStdio } from "node:child_process";
import { addAbortListener } from "node:events";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Readable } from "node:stream";
import type { CommandBinding } from "./checks.ts";

type Binding = CommandBinding["handle"];
type Refusal = "changed" | "unavailable";
type Failure = "failed" | "timeout" | "overflow" | "interrupted";
export type CommandProcessResult = { ok: true; stdout: Buffer } | { ok: false; why: Failure | Refusal | "running" };
type SelectedValue = Readonly<{ revision: string; value: string | undefined }>;
type LiveIdentity = Readonly<{ lead: string; folder: string; revisions: ReadonlyMap<string, string> }>;
export type PreparedCommandLaunch = Readonly<{ [preparedBrand]: true }>;
declare const preparedBrand: unique symbol;
const prepared = new WeakMap<PreparedCommandLaunch, { binding: Binding; env: NodeJS.ProcessEnv; prove: () => LiveIdentity | undefined }>();
const refused = <T extends string>(why: T) => ({ ok: false, why } as const);

// These keys would change the launcher or dynamic loader before the approved text is evaluated.
const startup = /^(?:PATH$|ENV$|BASH_|BASHOPTS$|SHELLOPTS$|PS4$|IFS$|CDPATH$|GLOBIGNORE$|POSIXLY_CORRECT$|LD_|DYLD_)/;

/** Snapshot selected values and their actual revisions; the opaque, one-use token contains no enumerable data. */
export function prepareCommandLaunch(binding: Binding, values: ReadonlyMap<string, SelectedValue>, prove: () => LiveIdentity | undefined):
	{ ok: true; launch: PreparedCommandLaunch } | { ok: false; why: Refusal } {
	// An own undefined entry prevents Node from forwarding its own coverage setting; it is not sent to the child.
	const env: NodeJS.ProcessEnv = Object.assign(Object.create(null), { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", NODE_V8_COVERAGE: undefined });
	try {
		for (const { name, revision } of binding.variableRevisions) {
			if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || startup.test(name)) return refused("unavailable");
			const entry = values.get(name);
			if (!entry || typeof entry.revision !== "string" || entry.revision === "") return refused("unavailable");
			if (entry.revision !== revision) return refused("changed");
			const value = entry.value;
			if (value === undefined) continue;
			if (typeof value !== "string" || /\0|[\uD800-\uDFFF]/u.test(value)) return refused("unavailable");
			env[name] = value;
		}
	} catch { return refused("unavailable"); }
	const launch = Object.freeze({}) as PreparedCommandLaunch;
	prepared.set(launch, { binding, env, prove });
	return { ok: true, launch };
}

function checkIdentity(binding: Binding, live: LiveIdentity | undefined): Refusal | undefined {
	if (!live || typeof live.lead !== "string" || live.lead === "" || typeof live.folder !== "string" || !isAbsolute(live.folder)) return "unavailable";
	if (live.lead !== binding.lead) return "changed";
	for (const { name, revision } of binding.variableRevisions) {
		const current = live.revisions.get(name);
		if (typeof current !== "string" || current === "") return "unavailable";
		if (current !== revision) return "changed";
	}
	const path = realpathSync.native(live.folder);
	const { realPath, dev, ino } = binding.directory;
	if (path !== realPath) return "changed";
	const stat = lstatSync(path, { bigint: true });
	if (!stat.isDirectory() || stat.dev !== dev || stat.ino !== ino) return "changed";
}

const MAX_BYTES = 64 * 1024;
const RUN_MS = 60_000;
const GRACE_MS = 150;
const TEARDOWN_MS = 1_000;
let occupied = false, unconfirmedGroup = false;

/** Read under the wake runner's gate before claiming a ticket. The launch checks the slot again, without waiting. */
export const commandCheckRunning = () => occupied || unconfirmedGroup;

/**
 * Call under the live ticket/generation gate, with its cancellation signal, after the last awaited read.
 * The proof reads committed identity synchronously; it must not do work that can yield or claim a different ticket.
 * This is a last identity check, not an atomic filesystem pin. It does not pin script contents or sandbox a command.
 */
export async function runCommandCheck(binding: Binding, launch: PreparedCommandLaunch, signal: AbortSignal): Promise<CommandProcessResult> {
	const snapshot = prepared.get(launch);
	prepared.delete(launch);
	if (signal.aborted) return refused("interrupted");
	if (commandCheckRunning()) return refused("running");
	if (!snapshot || snapshot.binding !== binding) return refused("unavailable");
	occupied = true;
	try {
		// Under Node's permission model spawn can inject NODE_OPTIONS even with an explicit env.
		if (process.permission !== undefined) return refused("unavailable");
		let drift: Refusal | undefined;
		try { drift = checkIdentity(binding, snapshot.prove()); }
		catch { return refused("unavailable"); }
		if (signal.aborted) return refused("interrupted");
		if (drift) return refused(drift);
		let child: ChildProcessByStdio<null, Readable, Readable>;
		try {
			child = spawn("/bin/sh", ["-c", binding.spec.command], {
				cwd: binding.directory.realPath, env: snapshot.env, detached: true, stdio: ["ignore", "pipe", "pipe"],
			});
		} catch { return refused("failed"); }
		return await collect(child, signal);
	} finally { occupied = false; }
}

function collect(child: ChildProcessByStdio<null, Readable, Readable>, signal: AbortSignal): Promise<CommandProcessResult> {
	return new Promise((resolve) => {
		const pid = child.pid;
		const stdout: Buffer[] = [];
		let bytes = 0, stdoutBytes = 0;
		let failure: Failure | undefined;
		let done = false, closed = false, gone = pid === undefined;
		let poll: NodeJS.Timeout | undefined, hardKill: NodeJS.Timeout | undefined, backstop: NodeJS.Timeout | undefined;

		function group(sig: NodeJS.Signals | 0) {
			if (gone || pid === undefined) return;
			try { process.kill(-pid, sig); }
			catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") gone = true; }
		}
		function finish() {
			if (done) return;
			done = true;
			clearTimeout(deadline);
			clearTimeout(hardKill);
			clearTimeout(backstop);
			clearInterval(poll);
			abort[Symbol.dispose]();
			child.stdout.destroy();
			child.stderr.destroy();
			// Never start another command while the old group might still be live. Do not signal it later on a stale PID.
			if (!gone) unconfirmedGroup = true;
			if (!closed) child.unref();
			if (signal.aborted) failure ??= "interrupted";
			if (!closed || !gone) failure ??= "failed";
			resolve(failure ? refused(failure) : { ok: true, stdout: Buffer.concat(stdout, stdoutBytes) });
		}
		function checkGroup() {
			group(0);
			if (closed && gone) finish();
		}
		function stop(why?: Failure) {
			if (done) return;
			failure ??= why;
			if (failure) stdout.length = 0;
			if (backstop === undefined) {
				group("SIGTERM");
				// Close is not proof: descendants can close both pipes and stay in the group.
				hardKill = setTimeout(() => { group("SIGKILL"); checkGroup(); }, GRACE_MS);
				backstop = setTimeout(() => { group(0); finish(); }, TEARDOWN_MS);
				poll = setInterval(checkGroup, 20);
			}
			checkGroup();
		}
		function read(chunk: Buffer, keep: boolean) {
			if (failure || done) return;
			bytes += chunk.length;
			if (bytes > MAX_BYTES) return stop("overflow");
			if (keep) { stdout.push(chunk); stdoutBytes += chunk.length; }
		}
		child.stdout.on("data", (chunk: Buffer) => read(chunk, true));
		child.stderr.on("data", (chunk: Buffer) => read(chunk, false));
		child.stdout.on("error", () => stop("failed"));
		child.stderr.on("error", () => stop("failed"));
		child.once("error", () => stop("failed"));
		child.once("exit", (code) => stop(code === 0 ? undefined : "failed"));
		child.once("close", (code) => { closed = true; stop(code === 0 ? undefined : "failed"); });
		const deadline = setTimeout(() => stop("timeout"), RUN_MS);
		const abort = addAbortListener(signal, () => stop("interrupted"));
		if (signal.aborted) stop("interrupted");
	});
}
