// Provider credentials and agent variable values: only tests off macOS may use the file stand-ins.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Credential } from "@earendil-works/pi-ai";
import { credentialStore, KeychainCredentialStore, KeychainObjects } from "../src/credentials.ts";
import { testCredentials } from "../src/testcredentials.ts";
import { variablesAccount } from "../src/variables.ts";
import { variableEngineArgs, variableObjects, VARIABLE_STORE_FILE } from "./fixtures/variable-store.ts";
import { aProject, EngineClient, standInApp, stop, testKeychain } from "./patience.ts";

const fixture = new URL("./fixtures/variable-store.ts", import.meta.url);

/**
 * The account of an agent's own item (src/variables.ts, #1756), named by a private identity that this test reads from its
 * own throwaway data folder alone, where the engine records it. Undefined while the agent has none. Never printed.
 */
function ownAccount(folder: string, agentId: string): string | undefined {
	const db = new DatabaseSync(join(folder, "session.sqlite"), { readOnly: true });
	try {
		// Each write of the document is the whole of it (`checkpointWhen`), so its newest base is what it holds now.
		const row = db
			.prepare("SELECT r.content AS text FROM document_revisions r JOIN documents d ON d.id = r.document_id WHERE d.kind = ? AND d.retired_at IS NULL AND r.kind = 'base' ORDER BY r.document_id DESC, r.seq DESC LIMIT 1")
			.get(JSON.stringify("pi2.variableOwners")) as { text: string } | undefined;
		const agents: Record<string, unknown> = row === undefined ? {} : (JSON.parse(row.text).agents ?? {});
		const owner = Object.hasOwn(agents, agentId) ? agents[agentId] : undefined;
		return typeof owner === "string" ? `variables/owner/${owner}` : undefined;
	} finally {
		db.close();
	}
}
const home = realpathSync(mkdtempSync(join(tmpdir(), "pi2-credential-platform-")));
try {
	const store = credentialStore(home);
	if (process.platform === "darwin") {
		assert.ok(store instanceof KeychainCredentialStore);
		assert.throws(() => testCredentials(home), /not available on macOS/);
		assert.deepEqual(readdirSync(home), [], "no credential file can be made on a Mac");
	} else {
		assert.ok(!(store instanceof KeychainCredentialStore));
		assert.equal(await store.read("test"), undefined);
		assert.equal(await store.read("constructor"), undefined);
		assert.deepEqual(await store.list(), []);
		const key: Credential = { type: "api_key", key: "fake-test-key-✓" };
		assert.deepEqual(await store.modify("test", async () => key), key);
		assert.deepEqual(await credentialStore(home).read("test"), key, "survives a restart");
		assert.deepEqual(await store.list(), [{ providerId: "test", type: "api_key" }]);
		assert.equal(statSync(join(home, "test-credentials.json")).mode & 0o777, 0o600);
		assert.deepEqual(await store.modify("test", async (current) => (assert.deepEqual(current, key), undefined)), key);
		const values = await Promise.all([1, 2, 3].map(() => store.modify("test", async (current) => ({ type: "api_key", key: `${(current as typeof key).key}!` }))));
		assert.deepEqual(values.map((value) => (value as typeof key).key), [key.key + "!", key.key + "!!", key.key + "!!!"]);
		await assert.rejects(store.modify("test", async () => { throw new Error("refused"); }), /refused/);
		await Promise.all(["test", "other", "__proto__"].map((id) => store.modify(id, async () => key)));
		for (const id of ["test", "other", "__proto__", "absent"]) await store.delete(id);
		assert.deepEqual(await store.list(), []);
		assert.equal(await store.read("__proto__"), undefined);
		writeFileSync(join(home, "test-credentials.json"), "broken");
		await assert.rejects(store.read("test"), SyntaxError, "a broken file is not silently overwritten");
	}
	const release = join(home, "release");
	const copied = join(release, "test", "fixtures", "variable-store.ts");
	mkdirSync(join(release, "src"), { recursive: true });
	mkdirSync(join(release, "test", "fixtures"), { recursive: true });
	copyFileSync(fixture, copied);
	writeFileSync(join(release, "BUILD"), "test-release\n");
	const releaseFixture = await import(pathToFileURL(copied).href) as typeof import("./fixtures/variable-store.ts");
	assert.throws(() => releaseFixture.variableObjects(home), /release BUILD/);
	const link = join(dirname(home), `pi2-credential-link-${basename(home).slice(-6)}`);
	symlinkSync(home, link);
	try {
		assert.throws(() => variableObjects(link), /private non-symlink test folder/);
	} finally {
		rmSync(link);
	}
	chmodSync(home, 0o755);
	try {
		assert.throws(() => variableObjects(home), /private non-symlink test folder/);
	} finally {
		chmodSync(home, 0o700);
	}
	if (process.platform !== "linux") assert.throws(() => variableObjects(home), /only on Linux/);
	console.log("ok  the variable fixture refuses a release BUILD, a symlink or non-private folder, and every platform but Linux");
} finally {
	rmSync(home, { recursive: true, force: true });
}

// A fresh engine home: the provider fixture above deliberately left its credential file unreadable.
const variableHome = realpathSync(mkdtempSync(join(tmpdir(), "pi2-credential-platform-")));
try {
	const path = join(variableHome, VARIABLE_STORE_FILE);
	const service = testKeychain(`dev.pi2.credentials.test-variables-platform-${process.pid}`);
	const env = { ...process.env, PI2_HOME: variableHome, PI2_KEYCHAIN_SERVICE: service, PI2_APP_BUNDLE: standInApp(), PI2_LOGIN_SHELL: "off" };
	const bare = [fileURLToPath(new URL("../src/main.ts", import.meta.url))];
	async function withEngine(args: string[], action: (client: EngineClient) => Promise<void>, preload = false): Promise<void> {
		const child = spawn(process.execPath, args, { env: { ...env, NODE_OPTIONS: preload ? `--import=${fixture.href}` : undefined }, stdio: ["ignore", "ignore", "inherit"] });
		let client: EngineClient | undefined;
		try {
			client = await EngineClient.connect(child, variableHome);
			await action(client);
		} finally {
			client?.close();
			await stop(child);
		}
	}

	let agentId: string;
	const variable = "VARIABLE_FIXTURE_TOKEN";
	const value = "fake-fixture-value";
	const planted = "not JSON: an engine that reads this fixture would fail";
	writeFileSync(path, planted, { mode: 0o600 });
	await withEngine(bare, async (client) => {
		const project = await aProject(client, null, []);
		agentId = (await client.call("projects.addAgent", { projectId: project.id, agent: { name: "Variable test", access: "full" } })).id;
		const set = client.call("variables.set", { agentId, name: variable, value });
		if (process.platform === "linux") await assert.rejects(set, /security/);
		else await set;
	}, true);
	assert.equal(readFileSync(path, "utf8"), planted, "bare main with a preload and a planted file cannot use the fixture");
	if (process.platform === "linux") {
		rmSync(path);
		await withEngine(variableEngineArgs(variableHome), async (client) => {
			await client.call("variables.set", { agentId, name: variable, value });
		});
		assert.equal(statSync(path).mode & 0o777, 0o600);
	}
	const objects = process.platform === "linux" ? variableObjects(variableHome) : new KeychainObjects(service);
	const account = ownAccount(variableHome, agentId!);
	assert.ok(account !== undefined, "the agent's values have an item of its own");
	assert.deepEqual(await objects.read(account), { [variable]: value });
	// The fixture is this test's own file, so it can be asked about the item engines before #1756 used; the Keychain is not.
	if (process.platform === "linux") assert.equal(await objects.read(variablesAccount(agentId!)), undefined, "none under its id alone");
	await withEngine(variableEngineArgs(variableHome), async (client) => {
		const { id } = await client.call("conversation.create", { agentId, model: { provider: "demo", modelId: "demo-1" } });
		await client.call("conversation.open", { id });
		await client.call("submit", { id, text: `/bash printf '%s' "$${variable}"` });
		const result = await client.until("the command's result after restart", () => client.conversations.get(id)?.items.find((item: any) => item.kind === "tool"), 30_000);
		assert.equal(result.isError, false, result.text);
		assert.equal(result.text.trim(), value);
		await client.call("variables.remove", { agentId, name: variable });
	});
	assert.equal(await objects.read(account), undefined, "the last value removed, its item is gone");
	if (process.platform === "linux") assert.equal(await objects.read(variablesAccount(agentId!)), undefined, "and none was made under its id alone");
	if (process.platform === "darwin") assert.equal(readFileSync(path, "utf8"), planted);
	console.log("ok  agent variable values use their selected store to set, read after an engine restart, and delete");
	console.log("PASS credentialsplatform");
} finally {
	rmSync(variableHome, { recursive: true, force: true });
}
