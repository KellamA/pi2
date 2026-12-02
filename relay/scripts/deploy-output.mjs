// What deploy.mjs shows of a real deploy's output (#1162). Wrangler's output is not echoed: the workflow's log is
// public, and Wrangler prints there what is the owner's alone. A deploy to workers.dev prints the Worker's address,
// `https://pi2-relay-<relay>.<the account's subdomain>.workers.dev`, which names the subdomain; and an authentication
// error prints Wrangler's `whoami`, the e-mail address and every account's name and id the token can reach. So a deploy
// shows only the version it deployed, and, when it fails, Wrangler's error lines and Cloudflare's error codes, each
// line whole up to about LINE_LIMIT characters (no line is dropped and no rule changes the status) but with these put as
// `<e-mail>`, `<account>` and `<subdomain>`, in this order, so that no rule leaves part of what an earlier one would
// hide:
//
// - an e-mail address: anything with an `@` in it, as before #1173, but for the version of a package Wrangler's errors
//   name (`wrangler@4.166.0`, `@cloudflare/workers-types@4.20261101.0`: PACKAGES), whose part after the `@` is three
//   numbers and at most one of npm's pre-release tags and a number, with no `@` straight after it (#1218: not
//   `owner@1.2.3`, `1.2.3-mail.example.com`, `1.2.3-zqname`, nor `wrangler@1.2.3-rc@example.com`);
// - an account's name, once Wrangler's output names it anywhere: in `whoami`'s lines and table, or in the list of
//   accounts Wrangler prints when it cannot choose one (in CI it writes "(redacted)" there itself). On a line about the
//   subdomain, the quote marks of a name hidden stay beside `<account>`, so that the rule for quotes pairs them as it
//   would have with the name there (#1218);
// - the label before `.workers.dev` in an address, also when the address is broken across two lines, and the name in
//   an API path `/workers/subdomains/<name>`;
// - on a line about the subdomain: every word inside quotes but `workers.dev` and a permission's name, whole
//   ('Workers Scripts: Edit': words of Cloudflare's permission groups, then Read or Edit; PERMISSION), and no other
//   word with a capital, which an account's name has too (#1218); and the word right after "subdomain" ("the subdomain
//   zq-name is taken") unless it has a capital or is one of the plain English words that follow it (PLAIN);
// - the subdomain wherever it stands on a shown line, once Wrangler's output names it in an address.
//
// A shown line longer than LINE_LIMIT is cut at the last space before it and ends in ` …` (#1218), after its e-mail
// addresses and addresses are hidden on the whole line: no word is shown in part, an account's name that runs to the
// cut is hidden to it, and a quote on a line about the subdomain that the cut leaves open is closed there, as its pair
// beyond the cut would have closed it. Hiding its words can make it longer again (each quoted word becomes
// `<subdomain>`), so it is cut once more at the end, which only takes words off: a shown line is at most LINE_LIMIT
// characters and ` …`.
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
// on made-up ones, and that deploy.mjs shows nothing else (a stand-in Wrangler). It is meant to show no word the filter
// before #1173 hid, but for a permission's name and a package's version; test-deploy.mjs keeps that filter and holds
// this one to it on a table of lines, which is a test of those lines, not a proof for every line.
//
// Not caught (no message of Wrangler 4.166's on a deploy has any of them): the subdomain written bare elsewhere than
// right after "subdomain" ("zq-name is taken"), when Wrangler's output has it in no address; an account's name on a
// shown line when Wrangler printed it nowhere it is learned from; an address broken across three lines or more. What
// may be hidden that need not be: a word after "subdomain" not in PLAIN, any word in quotes on a line about the
// subdomain, the last word of a line that the next line's `workers.dev` would make an address, the version of a package
// not in PACKAGES, and the last words of a cut line that begin an account's name.
//
// Time: each pattern starts only where a run of the characters it reads starts, or at a fixed text, and the names
// learned are looked up word by word in one pass over a line, so the work grows with the output's length (for an
// account's name, by at most ACCOUNT_LIMIT characters' work for each word of a shown line), not with its square or
// with the number of names (#1173; the address pattern took seconds on 80,000 letters before).
//
// Memory: what is read word by word (a shown line, an account's name as it is learned) is at most LINE_LIMIT characters
// (and one more for a name, to tell a longer one), and whoami's table is read by searching for its `│`, not by
// splitting a line at them (#1218), so the shapes test-deploy.mjs tries (a long line of words or of no space, with a
// learned name; a long name; a long row of `│`) run in a small heap whatever their length. Not every shape does: the
// e-mail and address rules run on the whole line before the cut, so a long line of `a@a@…` or of addresses, or millions
// of error lines, take memory with their length, up to some GB for the 64 MB deploy.mjs reads. If Node runs out of it,
// it stops before anything of the report is written: nothing of Wrangler's output is shown, and the deploy's status is
// a failure (this filter runs only when Wrangler failed).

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
// The packages whose version a deploy's errors may name (`wrangler@4.166.0`, `@cloudflare/workers-types@4.20261101.0`):
// a fixed list, since `owner@1.2.3` is an address as much as a version, and the filter before #1173 showed no name
// before an `@` at all. Cloudflare's scope is listed name by name, its packages that Wrangler's output or the relay
// names, so that `@cloudflare/<anything>` shows no other word (#1218's security read).
const PACKAGES = new Set([
	"wrangler",
	"workerd",
	"miniflare",
	"esbuild",
	"@cloudflare/workers-types",
	"@cloudflare/vitest-plugin",
	"@cloudflare/vitest-pool-workers",
	"@cloudflare/vite-plugin",
	"@cloudflare/unenv-preset",
]);
// What follows the `@` of a package's version, but a sentence's punctuation: three numbers, then at most a pre-release
// tag of npm's and a number after a dot (`-beta.1`, `-rc.0`), never another word (`1.2.3-zqname`) nor more
// (`1.2.3-mail.example.com` is a domain).
const VERSION = /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc|next|canary|pre|dev)(?:\.\d+)?)?$/;
// A permission's name as Cloudflare writes it, which stays in quotes on a line about the subdomain: words of its
// permission groups' names, then its level ('Workers Scripts: Edit', "Account Settings: Read"). Nothing else in quotes
// there stays, not even a word with a capital, which an account's name has too.
const PERMISSION = /^([A-Za-z0-9]+(?: [A-Za-z0-9]+)*): (?:Read|Edit)$/;
const PERMISSION_WORDS = new Set(
	(
		"Account Settings Workers Scripts Routes KV Storage R2 Tail Observability Builds Configuration Zone DNS SSL and " +
		"Certificates User Details Memberships Analytics Pages Cloudflare D1 Queues Containers Secrets Store AI Gateway " +
		"Hyperdrive Vectorize Pipelines Email Routing Addresses"
	).split(" "),
);
// A subdomain is one DNS label.
const SUBDOMAIN_LIMIT = 63;
// An account's name is matched on this many characters at most. Cloudflare's default name for an account is its
// owner's e-mail address and "'s Account", at most 264 characters (an address has at most 254); a longer name is
// matched on its first words, and hides the rest of the line where it starts.
const ACCOUNT_LIMIT = 300;
// A shown line is cut to this many characters at most, at a space, so that no word is shown in part: reading a line
// word by word takes memory with its length (a 30 MB line took 2 GB), and no error of Wrangler's is near this long.
const LINE_LIMIT = 2000;
const ERROR_LINE = /\[ERROR\]|\[code: \d+\]/;

/** `line` with every e-mail address put as `<e-mail>`, but a package's version (`wrangler@4.166.0`). */
export function hideEmail(line) {
	// A sentence's punctuation after it stays.
	return line.replace(EMAIL, (address, start) => {
		const at = address.indexOf("@");
		let end = address.length;
		while (end > at + 1 && ".,;:!?".includes(address[end - 1])) end--;
		const name = line[start - 1] === "@" ? `@${address.slice(0, at)}` : address.slice(0, at);
		// Nothing but a version after the `@`: not an address written straight after it (`wrangler@1.2.3@example.com`),
		// which the pattern stops short of at its `@`.
		const version = line[start + address.length] !== "@" && VERSION.test(address.slice(at + 1, end));
		return PACKAGES.has(name) && version ? address : `<e-mail>${address.slice(end)}`;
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
			/^workers\.dev$/i.test(inside) || permission(inside) ? quoted : `${mark}${inside.replace(QUOTED_WORD, (word) => (word.startsWith("<") ? word : "<subdomain>"))}${mark}`,
		)
		.replace(AFTER_SUBDOMAIN, (word, before, name) => (PLAIN.has(name.toLowerCase()) || name !== name.toLowerCase() ? word : `${before}<subdomain>`));
}

/** Whether a quoted text is a permission's name, all of it. */
function permission(inside) {
	const name = PERMISSION.exec(inside)?.[1];
	return name !== undefined && name.split(" ").every((word) => PERMISSION_WORDS.has(word));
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
		const about = /subdomain/i.test(raw[i]) || /subdomain/i.test(addressed);
		const { kept, cut } = cutLine(addressed);
		// The quotes of an account's name stay beside `<account>` on a line about the subdomain, so that the rule for quotes
		// pairs them as it would have without the name hidden ("<e-mail>'s Account zq-name isn't" hides `zq-name`); and the
		// one a cut line leaves open is closed at the cut, as its pair beyond it would have closed it.
		const accountsHidden = hideAccounts(kept, accounts, about, cut);
		const line = subdomainLine(cut && about ? closeQuote(accountsHidden) : accountsHidden, about);
		const hidden = line.replace(new RegExp(`${PLACEHOLDER}|${LABEL}+`, "gi"), (word) => (subdomains.has(word.toLowerCase()) ? "<subdomain>" : word));
		// Cut again once its words are hidden, which can make it longer (`"a b"` is `"<subdomain> <subdomain>"`): only words
		// at its end go, so nothing more is shown.
		const last = cutLine(hidden);
		shown.push(cut || last.cut ? `${last.kept} …` : hidden);
	}
	return shown;
}

/**
 * `line` cut to LINE_LIMIT characters at most, at the last space before them, so that no word, address or name is cut
 * in two (an address has no space in it); all of it if it has no such space.
 */
function cutLine(line) {
	if (line.length <= LINE_LIMIT) return { kept: line, cut: false };
	let end = LINE_LIMIT;
	while (end > 0 && !/\s/.test(line[end])) end--;
	return { kept: line.slice(0, end).trimEnd(), cut: true };
}

/** `line` with its last quote mark put again at its end: a quote it leaves open, closed. */
function closeQuote(line) {
	const at = Math.max(line.lastIndexOf('"'), line.lastIndexOf("'"), line.lastIndexOf("`"));
	return at === -1 ? line : `${line}${line[at]}`;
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
 * and hides the rest of the line. With `keepQuotes`, the quote marks of what is hidden follow `<account>`. On a line
 * `cut` for length, the first words of a name that run to the cut are taken as the name.
 */
function hideAccounts(line, accounts, keepQuotes = false, cut = false) {
	if (accounts.next.size === 0) return line;
	const parts = words(line);
	const hidden = (from, to) => `<account>${keepQuotes ? parts.slice(from, to).join("").replace(/[^"'`]/g, "") : ""}`;
	let shown = "";
	for (let i = 0; i < parts.length; ) {
		let node = accounts;
		let length = 0;
		let found = null;
		let j = i;
		for (; j < parts.length; j++) {
			if (j > i && length + parts[j].length > ACCOUNT_LIMIT) break;
			const next = node.next.get(parts[j]);
			if (next === undefined) break;
			node = next;
			length += parts[j].length;
			if (node.end !== null) found = { end: j + 1, long: node.end };
		}
		if (cut && j === parts.length && j > i) found = { end: j, long: found?.long ?? false };
		if (found === null) {
			shown += parts[i];
			i++;
		} else if (found.long) {
			return `${shown}${hidden(i, parts.length)}`;
		} else {
			shown += hidden(i, found.end);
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
		// As it stands in Wrangler's output, and with its e-mail address hidden, as it stands on a shown line. Read on no
		// more than a shown line holds, so that a name's length takes no memory: a word longer than that is never on one.
		for (const whole of new Set([name, hideEmail(name)])) {
			const form = whole.slice(0, LINE_LIMIT + 1);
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
		const cells = tableRow(text);
		if (cells.length === 2 && cells[0] === "Account Name" && cells[1] === "Account ID") table = true;
		else if (table && cells.length === 2) add(cells[0]);
		else if (text.startsWith("└")) table = false;
	}
	return { subdomains, accounts };
}

/**
 * The two cells of a row of `whoami`'s table (`│ <name> │ <id> │`), or none: what is between a line's first `│` and its
 * second and third, when it starts with one and has three. Found by searching, not split, so that a line of many `│`
 * takes no memory.
 */
function tableRow(text) {
	if (!text.startsWith("│")) return [];
	const second = text.indexOf("│", 1);
	const third = second === -1 ? -1 : text.indexOf("│", second + 1);
	if (third === -1 || text.indexOf("│", third + 1) !== -1) return [];
	return [text.slice(1, second).trim(), text.slice(second + 1, third).trim()];
}
