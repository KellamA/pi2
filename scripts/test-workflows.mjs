// Run with: node --test scripts/test-workflows.mjs
// Reads the workflows in .github/workflows and holds them to what the jobs that hold secrets rely on (#1092). Runs
// nothing and asks GitHub nothing. WORKFLOWS_ROOT names another checkout's top folder, to try the checks on an older one.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = process.env.WORKFLOWS_ROOT || fileURLToPath(new URL('..', import.meta.url));
const folder = join(root, '.github', 'workflows');
const workflows = readdirSync(folder).filter(name => /\.ya?ml$/.test(name)).sort();
const read = name => readFileSync(join(folder, name), 'utf8');

// A step's `uses:`, as the first key of a step or a later one; never a comment that happens to hold the word.
const USES = /^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/;

/** The jobs of a workflow, read by indentation as these files are written: each job's own text, `needs`, `permissions`
 * (an object of scope to access, or null when the job has none of its own) and `environment`. */
function jobs(text) {
	const lines = text.split('\n');
	const found = new Map();
	let current = null;
	for (const line of lines.slice(lines.indexOf('jobs:') + 1)) {
		const start = /^ {2}([\w-]+):\s*$/.exec(line);
		if (start) found.set(current = start[1], []);
		else if (/^\S/.test(line)) current = null;
		else if (current) found.get(current).push(line);
	}
	return new Map([...found].map(([name, body]) => [name, job(body)]));
}

function job(body) {
	const text = body.join('\n');
	const needsLine = /^ {4}needs:\s*(.+)$/m.exec(text)?.[1] ?? '';
	const needs = needsLine.replace(/[[\]]/g, '').split(',').map(s => s.trim()).filter(Boolean);
	const permissions = readPermissions(body);
	const environment = /^ {4}environment:\s*(\S+)/m.exec(text)?.[1] ?? null;
	// The job's own lines only, comments left out, so that a comment naming a secret or a command does not count.
	// Trailing comments stay: ` # ` inside a quoted shell argument is no comment.
	const code = body.filter(line => !/^\s*#/.test(line)).join('\n');
	return { text, code, needs, permissions, environment, secrets: namesSecrets(text) };
}

/** A job's `permissions:`, as an object of scope to access, or null when the job has none of its own. Read in every
 * form GitHub takes: a block (at any depth, with comments and blank lines in it), flow style `{ contents: write }`,
 * `read-all` or `write-all` (as `{ '*': 'read' }` or `{ '*': 'write' }`), quoted keys and values. Anything else it
 * finds there counts as `write`, under a key that says what could not be read, so that a form this reader does not
 * know can never pass as less than it is. */
function readPermissions(body) {
	const key = /^ {4}(["']?)permissions\1\s*:/;
	const at = body.findIndex(line => key.test(line));
	if (at < 0) return null;
	const pair = /^(["']?)([\w-]+)\1\s*:\s*(["']?)([\w-]+)\3$/;
	const permissions = {};
	const add = text => {
		const entry = pair.exec(text.trim());
		if (entry) permissions[entry[2]] = entry[4];
		else permissions[`unreadable: ${text.trim()}`] = 'write';
	};
	const inline = body[at].replace(key, '').replace(/(^|\s)#.*$/, '').trim();
	if (inline) {
		const flow = /^\{(.*)\}$/.exec(inline);
		const all = /^(["']?)(read|write)-all\1$/.exec(inline);
		if (flow) flow[1].split(',').filter(part => part.trim()).forEach(add);
		else if (all) permissions['*'] = all[2];
		else permissions[`unreadable: ${inline}`] = 'write';
		return permissions;
	}
	// A comment or a blank line inside the block does not end it; a line indented no deeper than the key does.
	for (const line of body.slice(at + 1)) {
		if (/^\s*(#.*)?$/.test(line)) continue;
		if (!/^ {5,}\S/.test(line)) break;
		add(line.replace(/\s#.*$/, ''));
	}
	return permissions;
}

/** The lines YAML reads as structure: those of a block scalar (`run: |`, `>`) are left out, being a script's text. */
function structuralLines(text) {
	const out = [];
	let block = null;
	text.split('\n').forEach((line, i) => {
		const indent = /^ */.exec(line)[0].length;
		if (block !== null) {
			if (line.trim() === '' || indent > block) return;
			block = null;
		}
		out.push({ line, number: i + 1 });
		if (/:\s*[|>][-+0-9]*\s*(#.*)?$/.test(line)) block = indent;
	});
	return out;
}

/** A YAML anchor (`&name`) or alias (`*name`) where YAML would read one: at the start of a value or an item, or after
 * `[`, `{` or `,`. An alias copies what its anchor holds, a secret or a permission included, into another job without
 * its text naming it there. */
const ANCHOR = /(?:^\s*|[:\-[{,]\s*)[&*][A-Za-z0-9_-]+/;
const anchors = text =>
	structuralLines(text)
		.filter(({ line }) => !/^\s*#/.test(line))
		.filter(({ line }) => ANCHOR.test(line.replace(/\s#.*$/, '').replace(/(["'])(?:(?!\1).)*\1/g, '""')))
		.map(({ line, number }) => `${number}: ${line.trim()}`);

/** Whether `text` gives a job any secret: `secrets` anywhere inside an expression (secrets.X, secrets['X'],
 * toJSON(secrets), over several lines too), or a reusable workflow's `secrets: inherit`. Read on the text as written,
 * comments included: GitHub expands an expression on any line of a `run:` block, a shell comment's too, and a YAML
 * comment that holds one only makes this answer yes, never no. */
function namesSecrets(text) {
	return /\$\{\{(?:(?!\}\})[\s\S])*?\bsecrets\b/.test(text) || /^\s*secrets:\s*inherit\b/m.test(text);
}

/** Every job `name` waits for, directly or through others. */
function before(all, name, seen = new Set()) {
	for (const need of all.get(name)?.needs ?? []) {
		if (!seen.has(need)) {
			seen.add(need);
			before(all, need, seen);
		}
	}
	return seen;
}

// Every program that installs packages, builds them or runs one from the registry, by name or by path, up to the end of
// its command. An allow-list, not a list of what runs scripts: where the keys are, the one command allowed is `npm ci`
// with --ignore-scripts (build.sh's), so npm exec, npm it, install-test, rebuild, update, a package's own scripts, npx,
// yarn, pnpm, bun, node-gyp and corepack are all refused, and so is anything npm adds later. Not seen: npm reached
// some other way, such as `node …/npm-cli.js` or a variable holding its path.
const PACKAGE_TOOLS = /(?<![\w.-])(?:npm|npx|yarn|pnpm|pnpx|bun|bunx|node-gyp|corepack)(?![\w.-])[^\n;&|)]*/g;
const withScripts = code =>
	(code.match(PACKAGE_TOOLS) ?? []).filter(command => !/^npm\s+ci\b(?=[^\n]*\s--ignore-scripts(?:=true)?(?![=\w-]))/.test(command));

test('a job\'s permissions are read in every form, and a form not understood counts as write', () => {
	const read = lines => readPermissions(['    permissions:' + lines[0], ...lines.slice(1), '    steps: []']);
	assert.deepEqual(read([' write-all']), { '*': 'write' });
	assert.deepEqual(read([' read-all']), { '*': 'read' });
	assert.deepEqual(read([' "write-all" # all']), { '*': 'write' });
	assert.deepEqual(read([' { contents: write }']), { contents: 'write' });
	assert.deepEqual(read([' {contents: read, "actions": \'write\'}']), { contents: 'read', actions: 'write' });
	assert.deepEqual(read([' {}']), {});
	assert.deepEqual(read([' {} # none']), {});
	assert.deepEqual(read(['', '      contents: "write"']), { contents: 'write' });
	assert.deepEqual(read(['', '      "actions": write']), { actions: 'write' });
	assert.deepEqual(read(['', "      'id-token': 'write' # why"]), { 'id-token': 'write' });
	assert.deepEqual(read(['', '        contents: write', '        actions: read']), { contents: 'write', actions: 'read' });
	assert.deepEqual(read([' ${{ fromJSON(x) }}']), { 'unreadable: ${{ fromJSON(x) }}': 'write' });
	assert.deepEqual(read(['', '      contents: *perm']), { 'unreadable: contents: *perm': 'write' });
	assert.deepEqual(read([' { contents: read, nested: { a: b } }']), { contents: 'read', 'unreadable: nested: { a: b }': 'write' });
	assert.equal(readPermissions(['    steps: []']), null);
	assert.deepEqual(readPermissions(['    "permissions":', '      contents: write']), { contents: 'write' });
});

test('no workflow uses a YAML anchor or alias: none is used, and an alias would carry a secret or a permission into another job unseen', () => {
	for (const [anchored, expected] of [
		['        env: &notary', true], ['      - env: *notary', true], ['    permissions: *perms', true], ['      - *step', true],
		['      <<: *defaults', true], ['    needs: [*a]', true], ['    x: {a: *b}', true],
		['        run: a && b', false], ['        run: ls pi2-*.dmg', false], ["      - cron: '0 * * * *'", false],
		['    tags: ["v*"]', false], ['        run: echo "*x &y"', false], ['  # &a *b', false], ['        run: |\n          *) echo &x\n          *y', false],
	]) assert.equal(anchors(anchored).length > 0, expected, anchored);
	for (const name of workflows) assert.deepEqual(anchors(read(name)), [], `${name} uses YAML anchors or aliases, which this test refuses`);
});

test('a job\'s permissions are read whole, comments between them included', () => {
	const found = jobs(['jobs:', '  sign:', '    permissions:', '      # why', '      contents: read', '', '      # and why', '      actions: write', '    steps:', '      - run: true', ''].join('\n'));
	assert.deepEqual(found.get('sign').permissions, { contents: 'read', actions: 'write' });
	assert.deepEqual(jobs('jobs:\n  a:\n    permissions: {}\n    steps: []\n').get('a').permissions, {});
	assert.equal(jobs('jobs:\n  a:\n    steps: []\n').get('a').permissions, null);
});

test('a secret is seen in every form a workflow can name it', () => {
	for (const named of [
		'X: ${{ secrets.SPARKLE_PRIVATE_KEY }}',
		"X: ${{ secrets['SPARKLE_PRIVATE_KEY'] }}",
		'X: ${{secrets [ "SPARKLE_PRIVATE_KEY" ]}}',
		'X: ${{ toJSON(secrets) }}',
		'X: ${{ format(\'{0}\', secrets.A) }}',
		'X: ${{\n  secrets.A\n}}',
		'run: echo hi # ${{ secrets.A }}',
		'    secrets: inherit',
		'secrets: inherit # all of them',
	]) assert.equal(namesSecrets(named), true, named);
	for (const plain of ['run: echo "no secrets here"', 'X: ${{ vars.SPARKLE_PUBLIC_KEY }}', 'X: ${{ github.token }} secrets', '# secrets.X', 'X: ${{ inputs.secretsfolder }}']) {
		assert.equal(namesSecrets(plain), false, plain);
	}
});

test('where the keys are, only npm ci with --ignore-scripts may run a package tool', () => {
	for (const refused of [
		'npm ci', 'npm install', 'npm i', 'npm add left-pad', 'npm exec foo', 'npm x foo', 'npm it', 'npm install-test',
		'npm cit', 'npm install-ci-test', 'npm rebuild', 'npm update', 'npm link', 'npm run build', 'npm test', 'npm start',
		'npx foo', 'yarn', 'yarn install --ignore-scripts', 'pnpm i', 'pnpx foo', 'bun install', 'bunx foo', 'node-gyp rebuild',
		'corepack enable', '/usr/local/bin/npm ci', 'npm ci --ignore-scripts=false', 'npm ci --ignore-scripts-not',
		'npm exec --ignore-scripts foo', 'npm ci; npm ci --ignore-scripts', 'true && npm exec foo', '(cd x && npm rebuild)',
		'npm --prefix engine ci --ignore-scripts',
	]) assert.notDeepEqual(withScripts(refused), [], refused);
	for (const allowed of [
		'npm ci --ignore-scripts', 'npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null 2>&1',
		'(cd "$ENGINE" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null 2>&1)', 'npm ci --ignore-scripts=true',
		'ls node_modules', 'echo npm-shrinkwrap.json', 'cat .npmrc', 'package-manager-cache: false', 'mynpm ci',
	]) assert.deepEqual(withScripts(allowed), [], allowed);
});

test('every workflow is read', () => {
	assert.ok(workflows.includes('release.yml') && workflows.includes('ci.yml') && workflows.includes('relay.yml'), workflows.join(', '));
});

test('every action is pinned to a full commit, with its version beside it', () => {
	const faults = [];
	const commits = new Map();
	for (const name of workflows) {
		read(name).split('\n').forEach((line, i) => {
			const m = USES.exec(line);
			if (!m) return;
			const [, ref, rest] = m;
			const where = `${name}:${i + 1}: ${ref}`;
			// An action of this repository's own is its own commit's.
			if (ref.startsWith('./')) return;
			const pin = /^([\w.-]+\/[\w.-]+(?:\/[^@\s]+)?)@([0-9a-f]{40})$/.exec(ref);
			if (!pin) return faults.push(`${where} is not pinned to a full commit`);
			if (!/^\s+# v\d+(\.\d+)*\b/.test(rest)) faults.push(`${where} has no version beside it (# vN.N.N)`);
			const [, action, commit] = pin;
			const seen = commits.get(action);
			if (seen && seen.commit !== commit) faults.push(`${where} is not the commit ${seen.where} pins`);
			else if (!seen) commits.set(action, { commit, where });
		});
	}
	assert.deepEqual(faults, []);
	assert.ok(commits.size > 0, 'no action found at all: the pattern no longer reads the workflows');
});

test('relay.yml: no deploying job runs unless the check of its environment passed first', () => {
	const relay = jobs(read('relay.yml'));
	const checks = [...relay].filter(([, j]) => /node scripts\/check-environment\.mjs "\$ENVIRONMENT"/.test(j.code)).map(([name]) => name);
	assert.equal(checks.length, 1, 'one job checks the environment');
	const check = relay.get(checks[0]);
	assert.equal(check.environment, null, 'the check names no environment, which would create it');
	assert.equal(check.secrets, false);
	assert.deepEqual(check.permissions, { actions: 'read', contents: 'read' });
	assert.match(check.code, /ENVIRONMENT:\s*relay-\$\{\{\s*inputs\.relay\s*\}\}/);
	const deploying = [...relay].filter(([, j]) => j.environment);
	assert.deepEqual(deploying.map(([, j]) => j.environment).sort(), ['relay-development', 'relay-production']);
	for (const [name, j] of deploying) {
		assert.ok(j.needs.includes(checks[0]), `${name} does not wait for ${checks[0]}`);
		// The job's own condition must not run it whatever the jobs it needs did (always(), failure(), !cancelled()).
		assert.doesNotMatch(/^ {4}if:\s*(.+)$/m.exec(j.code)?.[1] ?? '', /always\(\)|failure\(\)|cancelled\(\)/, name);
	}
	assert.match(read('relay.yml'), /^permissions:\s*\{\}\s*(#.*)?$/m);
});

const release = jobs(read('release.yml'));
const holdsKeys = [...release].filter(([, j]) => j.secrets || j.environment).map(([name]) => name);

test('release.yml: the reader of the jobs finds them', () => {
	assert.deepEqual(holdsKeys.map(name => release.get(name).environment), holdsKeys.map(() => 'release'));
	assert.ok(holdsKeys.length > 0, 'no job holds the release secrets: the reader no longer finds them');
});

test('release.yml: the run gives its token nothing, and each job says what its own may do', () => {
	assert.match(read('release.yml'), /^permissions:\s*\{\}\s*(#.*)?$/m);
	// Nor a secret to every job, through the workflow's own `env:` or anything else above the jobs.
	assert.equal(namesSecrets(read('release.yml').split(/^jobs:\s*$/m)[0]), false, 'the workflow names a secret outside its jobs');
	for (const [name, j] of release) assert.ok(j.permissions, `${name} names no permissions of its own`);
});

test('release.yml: only the job that drafts can write, and it holds no key and runs nothing of the repository', () => {
	const writers = [...release].filter(([, j]) => Object.values(j.permissions ?? {}).includes('write')).map(([name]) => name);
	const drafts = [...release].filter(([, j]) => /gh release create/.test(j.code)).map(([name]) => name);
	assert.deepEqual(writers, drafts, 'the jobs whose token can write are not just the one that drafts');
	assert.equal(drafts.length, 1);
	const draft = release.get(drafts[0]);
	assert.equal(draft.permissions.contents, 'write');
	assert.deepEqual(Object.keys(draft.permissions).sort(), ['actions', 'contents'], 'the drafting job asks for more than it needs');
	assert.equal(draft.environment, null);
	assert.equal(draft.secrets, false);
	// Nothing of the repository is checked out, so nothing a commit holds runs with that token.
	assert.doesNotMatch(draft.code, /actions\/checkout@|\.\/|\bnode\b|\bnpm\b|\bbash\b|\.sh\b/);
	for (const name of holdsKeys) {
		assert.deepEqual(Object.values(release.get(name).permissions ?? {}).filter(access => access !== 'read'), [], name);
	}
	// It drafts what the build made and checked: it waits for that job, and is handed exactly the files it uploads.
	const build = [...release].filter(([, j]) => /check-release-build\.mts/.test(j.code)).map(([name]) => name);
	assert.equal(build.length, 1);
	assert.ok(before(release, drafts[0]).has(build[0]), `${drafts[0]} does not wait for ${build[0]}`);
	const handed = /uses:\s*actions\/upload-artifact@[\s\S]*?path:\s*\|\n((?:\s+app\/build\/release\/\S+\n)+)/.exec(release.get(build[0]).code)?.[1];
	assert.ok(handed, `${build[0]} hands nothing on`);
	assert.deepEqual(handed.trim().split(/\s+/).map(path => path.replace('app/build/release/', '')).sort(), ['appcast.xml', 'notes.md', 'pi2-*.dmg', 'pi2-*.zip']);
});

/** A job's steps, each as its own text. */
const steps = j => j.text.split(/\n(?= {6}- )/).slice(1);

test('release.yml: the draft is made from the very upload the signing job reported, not from whatever has its name', () => {
	const [build] = [...release].filter(([, j]) => steps(j).some(step => /uses:\s*actions\/upload-artifact@/.test(step))).map(([name]) => name);
	assert.ok(build, 'no job uploads the build');
	const upload = steps(release.get(build)).find(step => /uses:\s*actions\/upload-artifact@/.test(step));
	const id = /^\s+-?\s*id:\s*([\w-]+)/m.exec(upload)?.[1];
	assert.ok(id, 'the upload step has no id, so its artifact-id cannot be handed on');
	const outputs = /^ {4}outputs:\n((?: {6}.+\n?)+)/m.exec(release.get(build).text)?.[1] ?? '';
	const output = new RegExp(`^ {6}([\\w-]+):\\s*\\$\\{\\{\\s*steps\\.${id}\\.outputs\\.artifact-id\\s*\\}\\}`, 'm').exec(outputs)?.[1];
	assert.ok(output, `${build} does not hand on its upload's artifact-id as an output`);
	const [draft] = [...release].filter(([, j]) => /gh release create/.test(j.code)).map(([name]) => name);
	const downloads = steps(release.get(draft)).filter(step => /uses:\s*actions\/download-artifact@/.test(step));
	assert.equal(downloads.length, 1);
	assert.match(downloads[0], new RegExp(`^\\s+artifact-ids:\\s*\\$\\{\\{\\s*needs\\.${build}\\.outputs\\.${output}\\s*\\}\\}\\s*$`, 'm'));
	assert.doesNotMatch(downloads[0], /^\s+(name|pattern|merge-multiple|run-id|repository|github-token|digest-mismatch):/m, 'the download is chosen or checked by something besides the ID');
	assert.ok(release.get(draft).needs.includes(build));
});

test('release.yml: no cache reaches a job that holds the keys', () => {
	for (const name of holdsKeys) {
		const found = steps(release.get(name));
		assert.ok(found.length > 0, name);
		for (const step of found) {
			assert.doesNotMatch(step, /uses:\s*actions\/cache(\/\w+)?@/, `${name}: ${step.trim()}`);
			if (!/uses:\s*actions\/setup-(node|python|go|java|dotnet)@/.test(step)) continue;
			assert.doesNotMatch(step, /^\s+cache(-dependency-path)?:/m, `${name}: ${step.trim()}`);
			if (/setup-node@/.test(step)) assert.match(step, /^\s+package-manager-cache:\s*false\s*$/m, `${name}: setup-node may turn its cache on by itself`);
		}
	}
});

test('release.yml: the keys are gone before the packaged app and its engine start, and not before the last step that needs them', () => {
	for (const name of holdsKeys) {
		const found = steps(release.get(name));
		const at = pattern => found.findIndex(step => pattern.test(step));
		const removal = at(/security delete-keychain "\$RUNNER_TEMP\/signing\.keychain-db"/);
		assert.ok(removal >= 0, `${name} never removes the signing keychain`);
		assert.match(found[removal], /rm -f "\$RUNNER_TEMP\/notary\.p8"/);
		assert.match(found[removal], /^\s+if:\s*always\(\)\s*$/m, 'the keys must go whatever failed before');
		// And the step fails if either is still there, rather than swallow a delete that did not happen.
		for (const file of ['signing\\.keychain-db', 'notary\\.p8']) {
			assert.match(found[removal], new RegExp(`\\[\\s+-e\\s+"\\$RUNNER_TEMP/${file}"\\s+\\]`), `the removal does not check that ${file.replace('\\', '')} is gone`);
		}
		assert.match(found[removal], /\bexit 1\b/);
		assert.doesNotMatch(found[removal], /^\s+continue-on-error:/m);
		for (const needs of [/\.\/build\.sh release/, /\.\/release\.sh/, /spctl --assess/, /stapler validate/]) {
			const step = at(needs);
			assert.ok(step >= 0 && step < removal, `${needs} runs after the keys are gone`);
		}
		for (const later of [/check-release-build\.mts[^\n]*--open-app/, /uses:\s*actions\/upload-artifact@/]) {
			const step = at(later);
			assert.ok(step > removal, `${later} runs while the keys are there`);
		}
		// Nothing after the removal is handed a key again.
		for (const step of found.slice(removal + 1)) {
			assert.doesNotMatch(step, /secrets|notary\.p8|keychain-db|SIGN_IDENTITY|SPARKLE_PRIVATE_KEY/, step.trim());
		}
	}
});

test('release.yml: the draft refuses an empty or malformed artifact ID before it downloads anything', () => {
	// download-artifact with an empty artifact-ids downloads every artifact of the run.
	const [draft] = [...release].filter(([, j]) => /gh release create/.test(j.code)).map(([name]) => name);
	const found = steps(release.get(draft));
	const download = found.findIndex(step => /uses:\s*actions\/download-artifact@/.test(step));
	const output = /^\s+artifact-ids:\s*(\$\{\{\s*needs\.[\w-]+\.outputs\.[\w-]+\s*\}\})\s*$/m.exec(found[download] ?? '')?.[1];
	assert.ok(output, 'the download names no artifact ID from a job output');
	const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const guards = found.slice(0, download).filter(step => {
		const variable = new RegExp(`^\\s+([A-Z_][A-Z0-9_]*):\\s*${escape(output)}\\s*$`, 'm').exec(step)?.[1];
		if (!variable) return false;
		const script = /^\s+run:\s*\|\n([\s\S]*)$/m.exec(step)?.[1] ?? '';
		return !/\$\{\{/.test(script)
			&& new RegExp(`\\[\\[\\s*!\\s*"?\\$\\{?${variable}\\}?"?\\s*=~\\s*\\^\\[0-9\\]\\+\\$\\s*\\]\\]`).test(script)
			&& /\bexit 1\b/.test(script)
			&& !/^\s+(if|continue-on-error):/m.test(step);
	});
	assert.equal(guards.length, 1, 'no step before the download reads the ID from env and stops on anything but digits');
});

test('release.yml: no checkout leaves the token in .git/config', () => {
	for (const [name, j] of release) {
		for (const step of j.text.split(/\n(?= {6}- )/)) {
			if (/uses:\s*actions\/checkout@/.test(step)) assert.match(step, /^\s+persist-credentials:\s*false\b/m, `${name}: ${step.trim()}`);
		}
	}
});

test('release.yml: no install script runs in a job that holds the keys', () => {
	for (const name of holdsKeys) assert.deepEqual(withScripts(release.get(name).code), [], name);
	// And every script of the repository that job runs, and every one those run, found by following them.
	const ran = scriptsRun(holdsKeys.map(name => release.get(name).code).join('\n'));
	for (const script of ['app/build.sh', 'app/release.sh', 'app/remote-helper.sh', 'app/check-release-build.mts', 'app/release-notes.mjs']) {
		assert.ok(ran.has(script), `${script} runs where the keys are, but following the scripts did not find it`);
	}
	for (const script of ran) assert.deepEqual(withScripts(codeOf(readFileSync(join(root, script), 'utf8'))), [], script);
});

/** A script's text without its whole-line comments (`#`, `//`, ` * `), which run nothing. */
const codeOf = text => text.split('\n').filter(line => !/^\s*(#|\/\/|\/?\*)/.test(line)).join('\n');

/** Every script of the repository that `code` runs (`./x.sh`, `node x.mjs`, `swift x.swift`, `bash x`), and every one
 * those run in turn, as paths from the top of the checkout. A name is looked for from the top and from app/, where the
 * release job's steps and build.sh run. */
function scriptsRun(code) {
	const found = new Set();
	const queue = [code];
	while (queue.length) {
		const text = codeOf(queue.shift());
		for (const [, name] of text.matchAll(/(?:^|[\s;&|("'])(?:\.\/|(?:node|swift|bash|zsh|sh)\s+"?)([\w./-]+\.(?:sh|mjs|mts|js|ts|swift))\b/gm)) {
			for (const path of [name.replace(/^\.\//, ''), `app/${name.replace(/^\.\//, '')}`]) {
				if (found.has(path)) break;
				let text;
				try {
					text = readFileSync(join(root, path), 'utf8');
				} catch {
					continue;
				}
				found.add(path);
				queue.push(text);
				break;
			}
		}
	}
	return found;
}

test('release.yml: the same checks as before, and every one of them before the keys are used', () => {
	const all = [...release.values()].map(j => j.code).join('\n');
	const where = pattern => [...release].filter(([, j]) => pattern.test(j.code)).map(([name]) => name);
	const checks = {
		tag: /app\/VERSION[\s\S]*merge-base --is-ancestor "\$GITHUB_SHA" origin\/main[\s\S]*CHANGELOG\.md/,
		install: /^\s+npm ci\s*$/m,
		types: /^\s+npm run check\s*$/m,
		tests: /^\s+npm test\s*$/m,
	};
	const build = where(/\.\/build\.sh release/);
	assert.equal(build.length, 1, 'one job builds the app');
	for (const [check, pattern] of Object.entries(checks)) {
		const jobsWithIt = where(pattern);
		assert.equal(jobsWithIt.length, 1, `${check}: in ${jobsWithIt.join(', ') || 'no job'}`);
		assert.ok(before(release, build[0]).has(jobsWithIt[0]), `${check} runs in ${jobsWithIt[0]}, which ${build[0]} does not wait for`);
		assert.ok(!holdsKeys.includes(jobsWithIt[0]), `${check} runs beside the keys`);
	}
	for (const pattern of [
		/\.\/release\.sh/, /spctl --assess --type execute/, /spctl --assess --type open/, /stapler validate "build\/pi²\.app"/,
		/stapler validate build\/release\/pi2-\*\.dmg/, /check-release-build\.mts "app\/build\/release\/pi2-\$version\.zip"[^\n]*--open-app/,
		/check-release-build\.mts "app\/build\/release\/pi2-\$version\.dmg"/,
	]) assert.match(all, pattern);
	assert.match(all, /gh release create "\$GITHUB_REF_NAME" --draft --verify-tag[\s\S]*pi2-\*\.dmg pi2-\*\.zip appcast\.xml/);
});
