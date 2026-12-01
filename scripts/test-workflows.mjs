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
