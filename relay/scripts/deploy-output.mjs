// What deploy.mjs shows of a real deploy's output (#1162). Wrangler's output is not echoed: the workflow's log is
// public, and Wrangler prints there what is the owner's alone. A deploy to workers.dev prints the Worker's address,
// `https://pi2-relay-<relay>.<the account's subdomain>.workers.dev`, which names the subdomain; and an authentication
// error prints Wrangler's `whoami`, the e-mail address and every account's name and id the token can reach. So a deploy
// shows only the version it deployed, and, when it fails, Wrangler's error lines and Cloudflare's error codes, each
// line whole (no line is dropped and no rule changes the status) but with these put as `<e-mail>`, `<account>` and
// `<subdomain>`, in this order, so that no rule leaves part of what an earlier one would hide:
//
// - an e-mail address: anything with an `@` in it, as before #1173, but for a package's version (`wrangler@4.166.0`),
//   whose part after the `@` is three numbers;
// - an account's name, once Wrangler's output names it anywhere: in `whoami`'s lines and table, or in the list of
//   accounts Wrangler prints when it cannot choose one (in CI it writes "(redacted)" there itself);
// - the label before `.workers.dev` in an address, also when the address is broken across two lines, and the name in
//   an API path `/workers/subdomains/<name>`;
// - on a line about the subdomain: every word inside quotes but `workers.dev` and a word with a capital followed by
//   small letters, so that a permission's name ('Workers Scripts: Edit') stays; and the word right after "subdomain"
//   ("the subdomain zq-name is taken") unless it has a capital or is one of the plain English words that follow it
//   (PLAIN);
// - the subdomain wherever it stands on a shown line, once Wrangler's output names it in an address.
//
// What is learned is bounded: a subdomain is one DNS label, so a label of more than 63 characters is not learned (it is
// still hidden where it stands in an address); an account's name is matched on at most ACCOUNT_LIMIT characters, and a
// longer one hides the rest of the line where it starts. Nothing is built from what Wrangler printed (no pattern made
// of a name), so a name cannot make the filter fail; and deploy.mjs prints a fixed line, with nothing of Wrangler's
// output, if it fails anyway (reportSafely).
//
// An error line can hold the account's id, in an API path; it is the environment's secret CLOUDFLARE_ACCOUNT_ID, which
// GitHub masks in a run's log, and a deploy by hand shows it only in the owner's own terminal. The owner knows the
// address (docs/relay.md, "A relay for yourself alone"). scripts/test-deploy.mjs tests it on Wrangler's own lines and
// on made-up ones, that it never shows more than the filter before #1173 did (but for a permission's name and a
// package's version), and that deploy.mjs shows nothing else (a stand-in Wrangler).
//
// Not caught (no message of Wrangler 4.166's on a deploy has any of them): the subdomain written bare elsewhere than
// right after "subdomain" ("zq-name is taken"), when Wrangler's output has it in no address; an account's name on a
// shown line when Wrangler printed it nowhere it is learned from; an address broken across three lines or more. What
// may be hidden that need not be: a word after "subdomain" not in PLAIN, any word in quotes on a line about the
// subdomain, and the last word of a line that the next line's `workers.dev` would make an address.
//
// Time: each pattern starts only where a run of the characters it reads starts, or at a fixed text, and the names
// learned are looked up word by word in one pass over a line, so the work grows with the output's length (for an
// account's name, by at most ACCOUNT_LIMIT characters' work for each word of a shown line), not with its square or
// with the number of names (#1173; the address pattern took seconds on 80,000 letters before).

const DOT = "[.\u3002\uff0e\uff61]";
const LABEL = "[a-z0-9_-]";
// `<worker>.<subdomain>.workers.dev`, `<subdomain>.workers.dev`, a compliance region's `.fed.workers.dev`; a label with
// `_`, which no hostname has but a message might; and the dots IDNA reads as dots (`。`, `．`, `｡`). It may be followed
// by `_` (`zq.workers.dev_x`), as before #1173.
const ADDRESS = new RegExp(`(?<!${LABEL})${LABEL}+((?:${DOT}fed)?${DOT}workers${DOT}dev)(?![a-z0-9-])`, "gi");
// Wrangler's check of a name it would register: `/accounts/<id>/workers/subdomains/<name>`.
const API_PATH = /(\/workers\/subdomains\/)[^/\s?#()"'`]+/gi;
const QUOTED = /(["'`])([^"'`\n]*)\1/g;
const PLACEHOLDER = "<(?:e-mail|account|subdomain)>";
// A word inside quotes, or what an earlier rule put there.
const QUOTED_WORD = new RegExp(`${PLACEHOLDER}|[\\p{L}\\p{M}\\p{N}_-]+`, "gu");
// The word right after "subdomain" (or "subdomain:", "subdomain named"), whole: not the start of `workers.dev`, nor of
// a contraction ("isn't"), though a possessive ("zq-name's") is hidden.
const AFTER_SUBDOMAIN = /(\bsubdomain(?:\s*[:=]\s*|\s+(?:named|called|name)\s+|\s+))([a-z0-9][a-z0-9-]*)(?![a-z0-9_-]|['\u2019](?!s\b)|[.\u3002\uff0e\uff61][a-z0-9])/gi;
// Words that follow "subdomain" in Wrangler's messages and in plain English, which are never a subdomain to hide. A
// word with a capital is kept too: a subdomain has none.
const PLAIN = new Set(
	(
		"a an and are as at be because been before but by can cannot could did do does for found from has have here if in " +
		"into is it its may must name not now of on or please should so that the then this to was were which will with " +
		"would you your after again also first only still there until via when where while without yet " +
		"already available unavailable taken invalid exists failed fails need needs require requires registration " +
		"setting settings set change true false workers dev"
	).split(" "),
);
// Anything with an `@`, as the filter before #1173 hid it, starting only where a run of its characters starts.
const EMAIL = /(?<![^\s@<>()"'`])[^\s@<>()"'`]+@[^\s@<>()"'`]+/g;
// What follows the `@` of a package's version, but a sentence's punctuation: three numbers, then a pre-release or build.
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9a-z.-]*)?$/i;
// A subdomain is one DNS label.
const SUBDOMAIN_LIMIT = 63;
// An account's name is matched on this many characters at most. Cloudflare's default name for an account is its
// owner's e-mail address and "'s Account", at most 264 characters (an address has at most 254); a longer name is
// matched on its first words, and hides the rest of the line where it starts.
const ACCOUNT_LIMIT = 300;
const ERROR_LINE = /\[ERROR\]|\[code: \d+\]/;

/** `line` with every e-mail address put as `<e-mail>`, but a package's version (`wrangler@4.166.0`). */
export function hideEmail(line) {
	// A sentence's punctuation after it stays.
	return line.replace(EMAIL, (address) => {
		const at = address.indexOf("@");
		let end = address.length;
		while (end > at + 1 && ".,;:!?".includes(address[end - 1])) end--;
		return VERSION.test(address.slice(at + 1, end)) ? address : `<e-mail>${address.slice(end)}`;
	});
}

/**
 * `line` with the account's subdomain taken out of every workers.dev address and API path in it, and, on a line about
 * the subdomain, out of its quoted words and the word after "subdomain". Not what the rest of the output teaches
 * (failureLines does that).
 */
export function hideSubdomain(line) {
	return subdomainLine(hideAddresses(line));
}

function hideAddresses(line) {
	return line.replace(ADDRESS, "<subdomain>$1").replace(API_PATH, "$1<subdomain>");
}

/** The rules for a line about the subdomain, on a line whose addresses are hidden already. */
function subdomainLine(line, about = /subdomain/i.test(line)) {
	if (!about) return line;
	// "Could not automatically register \"<name>\" as your workers.dev subdomain …", and the same in '' or ``.
	return line
		.replace(QUOTED, (quoted, mark, inside) =>
			/^workers\.dev$/i.test(inside) ? quoted : `${mark}${inside.replace(QUOTED_WORD, (word) => (word.startsWith("<") || /^\p{Lu}\p{Ll}+$/u.test(word) ? word : "<subdomain>"))}${mark}`,
		)
		.replace(AFTER_SUBDOMAIN, (word, before, name) => (PLAIN.has(name.toLowerCase()) || name !== name.toLowerCase() ? word : `${before}<subdomain>`));
}

/** The version a successful deploy deployed, from Wrangler's `Current Version ID:` line, or null. */
export function deployedVersion(output) {
	return /Current Version ID:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(output)?.[1] ?? null;
}

/**
 * What may be shown of a failed deploy: Wrangler's error lines (`✘ [ERROR] …`) and Cloudflare's error codes
 * (`… [code: 10000]`), each with any e-mail address, the accounts' names and the subdomain hidden. Nothing else: not
 * `whoami`'s lines, which follow an authentication error, nor the warnings, the bindings or the addresses.
 */
export function failureLines(output) {
	const raw = output.replace(/\u001b\[[0-9;]*m/g, "").split("\n");
	const { subdomains, accounts } = learn(raw);
	const lines = hideSplitAddresses(raw.map(hideEmail), subdomains);
	const shown = [];
	for (let i = 0; i < raw.length; i++) {
		// Which lines are shown, and whether one is about the subdomain, are read from the line as Wrangler wrote it, so
		// that no address or name taken out of it changes either.
		if (!ERROR_LINE.test(raw[i])) continue;
		const addressed = hideAddresses(lines[i].trim());
		const line = subdomainLine(hideAccounts(addressed, accounts), /subdomain/i.test(raw[i]) || /subdomain/i.test(addressed));
		shown.push(line.replace(new RegExp(`${PLACEHOLDER}|${LABEL}+`, "gi"), (word) => (subdomains.has(word.toLowerCase()) ? "<subdomain>" : word)));
	}
	return shown;
}

/**
 * What a real deploy prints, from spawnSync's result: the version and how to check it, or the error lines; and, when
 * Wrangler exited 0 but reading its output failed (more than the buffer holds, say), that too, since the version may
 * then be missing. The status is Wrangler's, and 1 when it has none (a signal).
 */
export function deployReport(deployment, run) {
	const status = run.status ?? 1;
	const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
	if (status === 0) {
		const stdout =
			`deploy: deployed: ${deployment}, version ${deployedVersion(output) ?? "(Wrangler named none)"}\n` +
			"deploy: check it with `node relay/scripts/register.mjs wss://<its address>/v1` (docs/relay.md).\n";
		const stderr =
			run.error === undefined
				? ""
				: `deploy: Wrangler exited 0, but reading its output failed (${run.error.message}): if no version is named above, check the deployment in Cloudflare's dashboard.\n`;
		return { status, stdout, stderr };
	}
	const stderr =
		failureLines(output)
			.map((line) => `deploy: wrangler: ${line}\n`)
			.join("") +
		`deploy: Wrangler failed (${run.error?.message ?? `exit ${status}`}). Only its error lines are shown: the rest can name the account, and this log may be public.\n`;
	return { status, stdout: "", stderr };
}

/**
 * deployReport, or, if it fails, a fixed line that holds nothing of Wrangler's output nor of the error (whose message
 * could quote it), with Wrangler's status all the same. The filter is never to fail open.
 */
export function reportSafely(deployment, run, report = deployReport) {
	try {
		return report(deployment, run);
	} catch {
		const status = run.status ?? 1;
		const line =
			status === 0
				? `deploy: deployed: ${deployment}, but its output could not be filtered, so none of it is shown: check the version in Cloudflare's dashboard.\n`
				: `deploy: Wrangler failed (exit ${run.status ?? "by a signal"}), and its output could not be filtered, so none of it is shown: deploy by hand to see its errors (docs/relay.md, "Deploying by hand").\n`;
		return { status, stdout: "", stderr: line };
	}
}

/**
 * `lines` with the subdomain hidden from an address broken across two of them ("https://pi2-relay-production.zq-" and
 * "name.workers.dev"), which neither line holds whole. An address has no space in it, so only the last word of one line
 * and the first of the next are read together. A label the break falls inside, or a `workers.dev` it falls inside, is
 * learned into `subdomains`; one that ends where the line does is not ("… failed." and "workers.dev …").
 */
function hideSplitAddresses(lines, subdomains) {
	const out = lines.slice();
	for (let i = 0; i + 1 < out.length; i++) {
		const a = out[i].trimEnd();
		const b = out[i + 1];
		const indent = b.length - b.trimStart().length;
		const head = /^\S*/.exec(b.slice(indent))[0];
		let tailStart = a.length;
		while (tailStart > 0 && !/\s/.test(a[tailStart - 1])) tailStart--;
		const tail = a.slice(tailStart);
		if (tail === "" || head === "") continue;
		for (const match of (tail + head).matchAll(ADDRESS)) {
			const start = match.index;
			const end = start + match[0].length;
			const labelEnd = end - match[1].length;
			if (start >= tail.length || end <= tail.length) continue;
			const label = match[0].slice(0, labelEnd - start);
			if ((tail.length < labelEnd || tail.length > labelEnd + 1) && label.length <= SUBDOMAIN_LIMIT) subdomains.add(label.toLowerCase());
			// It crosses the break: hide the label's part on each line.
			if (start < Math.min(labelEnd, tail.length)) out[i] = `${a.slice(0, tailStart + start)}<subdomain>${a.slice(tailStart + Math.min(labelEnd, tail.length))}`;
			if (labelEnd > tail.length) out[i + 1] = `${b.slice(0, indent)}<subdomain>${b.slice(indent + labelEnd - tail.length)}`;
		}
	}
	return out;
}

/** A text as words and what is between them, one character at a time: what an account's name is matched on. */
function words(text) {
	return text.match(/[\p{L}\p{M}\p{N}_]+|[^]/gu) ?? [];
}

/**
 * `line` with every account's name in `accounts` (a tree of their words, from learn) put as `<account>`: at each word,
 * the longest name that starts there, whole words only. A name longer than ACCOUNT_LIMIT is matched on its first words,
 * and hides the rest of the line.
 */
function hideAccounts(line, accounts) {
	if (accounts.next.size === 0) return line;
	const parts = words(line);
	let shown = "";
	for (let i = 0; i < parts.length; ) {
		let node = accounts;
		let length = 0;
		let found = null;
		for (let j = i; j < parts.length; j++) {
			if (j > i && length + parts[j].length > ACCOUNT_LIMIT) break;
			node = node.next.get(parts[j]);
			if (node === undefined) break;
			length += parts[j].length;
			if (node.end !== null) found = { end: j + 1, long: node.end };
		}
		if (found === null) {
			shown += parts[i];
			i++;
		} else if (found.long) {
			return `${shown}<account>`;
		} else {
			shown += "<account>";
			i = found.end;
		}
	}
	return shown;
}

/**
 * The subdomains and the accounts' names Wrangler's output names anywhere, so that they are hidden wherever else they
 * stand: the label of every workers.dev address, and an account's name from `whoami` ("… associated with the account
 * <name>.", the `Account Name` column of its table, "Membership roles in \"<name>\""), from the list Wrangler prints
 * when it cannot choose an account ("  `<name>`: `<id>`") and from its message about a Pages project. Each name is read
 * by a fixed text and a search for the next quote, not by a pattern that could scan a line again and again.
 */
function learn(lines) {
	const subdomains = new Set();
	const accounts = { next: new Map(), end: null };
	let table = false;
	const add = (name) => {
		if (name === undefined || name === "" || name === "(redacted)") return;
		// As it stands in Wrangler's output, and with its e-mail address hidden, as it stands on a shown line.
		for (const form of new Set([name, hideEmail(name)])) {
			let node = accounts;
			let length = 0;
			let long = false;
			for (const part of words(form)) {
				if (length > 0 && length + part.length > ACCOUNT_LIMIT) {
					long = true;
					break;
				}
				length += part.length;
				if (!node.next.has(part)) node.next.set(part, { next: new Map(), end: null });
				node = node.next.get(part);
			}
			// A long name's first words, ending a shorter name too, are taken as the long one: the rest of the line goes.
			node.end = node.end === true || long;
		}
	};
	const between = (text, before, after) => {
		const at = text.indexOf(before);
		if (at === -1) return undefined;
		const end = text.indexOf(after, at + before.length);
		return end === -1 ? undefined : text.slice(at + before.length, end);
	};
	for (const line of lines) {
		for (const match of line.matchAll(ADDRESS)) {
			const label = match[0].slice(0, match[0].length - match[1].length);
			if (label.length <= SUBDOMAIN_LIMIT) subdomains.add(label.toLowerCase());
		}
		const text = line.trim();
		const account = text.indexOf("associated with the account ");
		if (account !== -1) add(text.slice(account + "associated with the account ".length).replace(/\.$/, ""));
		if (text.startsWith("`") && text.endsWith("`")) {
			const at = text.lastIndexOf("`: `");
			if (at > 0 && !text.slice(at + 4, -1).includes("`")) add(text.slice(1, at));
		}
		add(between(text, 'Membership roles in "', '":'));
		add(between(text, 'the account in use is "', '" with id '));
		const cells = text.startsWith("│") ? text.split("│").slice(1, -1).map((cell) => cell.trim()) : [];
		if (cells.length === 2 && cells[0] === "Account Name" && cells[1] === "Account ID") table = true;
		else if (table && cells.length === 2) add(cells[0]);
		else if (text.startsWith("└")) table = false;
	}
	return { subdomains, accounts };
}
