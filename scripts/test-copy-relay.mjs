// scripts/test-copy start --remote, relay-down and relay-up (#681, docs/iphone.md 10): a throwaway copy's own relay, on
// this Mac, on 127.0.0.1 alone, so that a phone in the simulator can be tried over the relay path, the mailbox, and a
// relay that goes away and comes back, with nothing of pi²'s relays touched.
//
// It is the relay of `scripts/relay-protocol-test`: this checkout's relay/ under Wrangler's local runtime (workerd),
// through relay/scripts/isolated.mjs (a throwaway home folder in the copy's own folder, Wrangler's usage events off, no
// Cloudflare credential), with an empty --env-file (no .env file read) and relay/test/protocol/wrangler.jsonc: the
// relay's own code, with a stand-in for App Attest's verifier, Apple's push service stood in for (PUSH_STAND_IN, its pushes at /pushes), and the door with which
// test-copy lists a phone that joined no window (LIST_UNATTESTED, /test-copy/list), since a simulator makes no App
// Attest attestation. It needs no Cloudflare account and deploys nothing.
//
//   node scripts/test-copy-relay.mjs start <the copy's relay folder> <port> <log file> <marker>
//     starts the relay on its own (a new session and process group, so it outlives the command that started it, with
//     none of that command's environment), its state in <folder>/state, kept from one start to the next; waits until it
//     answers on 127.0.0.1:<port>, and prints its process id. Every process of it carries TEST_COPY_RELAY=<marker> in
//     its environment, by which test-copy finds them all, and stops them, and no other
//   node scripts/test-copy-relay.mjs list <port> <pairing> <device> <device key>
//     lists a phone the simulator paired at that relay (POST /test-copy/list), and says so; why not, failing
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const HOST = '127.0.0.1';
const ROOT = resolve(dirname(import.meta.filename), '..');
const RELAY = join(ROOT, 'relay');
/** As long as test-copy waits for a copy's engine: Wrangler builds the Worker as it starts, slowly on a busy Mac. */
const START_LIMIT_MS = 180_000;

const fail = (message, status = 1) => {
	console.error(`test-copy-relay: ${message}`);
	process.exit(status);
};
const port = text => {
	const n = Number(text);
	if (!/^[1-9][0-9]{0,4}$/.test(text ?? '') || n > 65535) fail(`'${text}' is not a port`, 2);
	return n;
};

/** Whether nothing listens on 127.0.0.1:<port> now. */
const free = number =>
	new Promise(done => {
		const server = createServer();
		server.once('error', () => done(false));
		server.listen(number, HOST, () => server.close(() => done(true)));
	});

/** A port nothing listens on, for Wrangler's inspector, which test-copy has no use for but cannot turn off. */
const anyFree = () =>
	new Promise((done, failed) => {
		const server = createServer();
		server.once('error', failed);
		server.listen(0, HOST, () => {
			const { port: chosen } = server.address();
			server.close(() => done(chosen));
		});
	});

/** The relay's answer to a plain GET of /v1: 426 (a WebSocket is needed) once it is up. */
async function answers(number) {
	try {
		const response = await fetch(`http://${HOST}:${number}/v1`, { signal: AbortSignal.timeout(2000) });
		return response.status === 426;
	} catch {
		return false;
	}
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === 'start' && rest.length === 4) {
	const [folder, given, log, marker] = rest;
	const listen = port(given);
	if (!folder.startsWith('/')) fail('the relay folder is an absolute path', 2);
	if (!/^[a-z0-9-]+\.[0-9a-f]{32}$/.test(marker)) fail(`'${marker}' is not a marker`, 2);
	if (!(await free(listen))) fail(`something else listens on ${HOST}:${listen}, the copy's relay's port`);
	try {
		readFileSync(join(RELAY, 'node_modules/.bin/wrangler'));
	} catch {
		fail("the relay's packages are not installed in this checkout: run npm --prefix relay ci");
	}
	const inspector = await anyFree();
	mkdirSync(join(folder, 'state'), { recursive: true });
	mkdirSync(join(folder, 'tmp'), { recursive: true });
	// An empty file for --env-file, as relay/scripts/deploy.mjs gives its deploy (#1307): with it, Wrangler reads no .env
	// file of relay/ into its own environment (where CLOUDFLARE_INCLUDE_PROCESS_ENV=true hands the Worker all of that
	// environment, and WRANGLER_OUTPUT_FILE_PATH has it write where the file says), and none of test/protocol/'s .env
	// files, nor its .dev.vars, into the Worker's settings. Made anew at each start, never one already there.
	const noEnvFile = join(folder, 'empty.env');
	rmSync(noEnvFile, { force: true });
	writeFileSync(noEnvFile, '', { flag: 'wx', mode: 0o600 });
	const out = openSync(log, 'a');
	// The settings are a test deployment's, none of them pi²'s, as scripts/relay-protocol-test gives them, with the Mac's
	// minimum build 1 (a development build's is its commit count), pushes to the stand-in, and the copy's door.
	const vars = [
		'APP_ATTEST_TEAM_ID:ABCDE12345',
		'APP_ATTEST_BUNDLE_ID:dev.pi2.test',
		'APP_ATTEST_ENVIRONMENTS:development',
		'APP_ATTEST_CATEGORIES:none',
		'MIN_BUILD_MAC:1',
		'MIN_BUILD_DEVICE:1',
		'ADDRESS_KEY:a-test-copy-key-for-addresses-not-a-secret',
		'PUSH_STAND_IN:on',
		'LIST_UNATTESTED:on',
	].flatMap(value => ['--var', value]);
	const args = [join(RELAY, 'scripts/isolated.mjs'), 'wrangler', 'dev', '--config', 'test/protocol/wrangler.jsonc', '--local',
		'--ip', HOST, '--port', String(listen), '--inspector-port', String(inspector), '--persist-to', join(folder, 'state'),
		'--show-interactive-dev-session=false', '--log-level', 'warn', '--env-file', noEnvFile, ...vars];
	// Nothing of the caller's environment: TMPDIR is the copy's, so that isolated.mjs's throwaway home goes there.
	const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, TMPDIR: `${join(folder, 'tmp')}/`, LANG: 'en_US.UTF-8', TEST_COPY_RELAY: marker };
	const child = spawn(process.execPath, args, { cwd: RELAY, detached: true, stdio: ['ignore', out, out], env });
	closeSync(out);
	let exited = null;
	child.on('exit', code => { exited = code ?? 1; });
	child.unref();
	const deadline = Date.now() + START_LIMIT_MS;
	while (Date.now() < deadline) {
		if (await answers(listen)) {
			console.log(child.pid);
			process.exit(0);
		}
		if (exited !== null) break;
		await sleep(250);
	}
	try { process.kill(-child.pid, 'SIGTERM'); } catch {}
	const said = readFileSync(log, 'utf8').trim().split('\n').slice(-5).join('\n');
	fail(exited !== null ? `the relay stopped as it started (${exited}); its log ends:\n${said}` : `the relay did not answer on ${HOST}:${listen} within ${START_LIMIT_MS / 1000} seconds; its log ends:\n${said}`);
} else if (mode === 'list' && rest.length === 4) {
	const [given, pairing, device, deviceKey] = rest;
	const listen = port(given);
	let response;
	try {
		response = await fetch(`http://${HOST}:${listen}/test-copy/list`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ pairing, device, deviceKey }),
			signal: AbortSignal.timeout(30_000),
		});
	} catch (error) {
		fail(`the copy's relay on ${HOST}:${listen} did not answer: ${error.cause?.message ?? error.message}`);
	}
	const said = await response.json().catch(() => ({}));
	if (response.status !== 200) fail(`the copy's relay did not list ${device}: ${said.why ?? `HTTP ${response.status}`}`);
	console.log(`listed ${said.listed}`);
} else {
	fail('use: node scripts/test-copy-relay.mjs start <folder> <port> <log> <marker> | list <port> <pairing> <device> <device key>', 2);
}
