// What deploy.mjs shows of a real deploy's output (#1162). Wrangler's output is not echoed: the workflow's log is
// public, and Wrangler prints there what is the owner's alone. A deploy to workers.dev prints the Worker's address,
// `https://pi2-relay-<relay>.<the account's subdomain>.workers.dev`, which names the subdomain; and an authentication
// error prints Wrangler's `whoami`, the e-mail address and every account's name and id the token can reach. So a deploy
// shows only the version it deployed, and, when it fails, Wrangler's error lines and Cloudflare's error codes, each
// line whole (no line is dropped and no rule changes the status) but with these put as `<subdomain>`, `<account>` and
// `<e-mail>`:
//
// - the label before `.workers.dev` in an address, also when the address is broken across two lines, and the name in
//   an API path `/workers/subdomains/<name>`;
// - on a line about the subdomain: a quoted word in the shape of a subdomain (one DNS label, in lower case; a quoted
//   phrase such as a permission's name, or `workers.dev`, stays), and the word right after "subdomain" ("the subdomain
//   zq-name is taken") unless it has a capital or is one of the plain English words that follow it (PLAIN);
// - the subdomain and the accounts' names wherever they stand on a shown line, once Wrangler's output names them
//   anywhere: the subdomain in an address, an account's name in `whoami`'s lines and table, or in the list of accounts
//   Wrangler prints when it cannot choose one (in CI it writes "(redacted)" there itself);
// - an e-mail address: a name, `@`, and a domain whose last label starts with a letter, so `wrangler@4.166.0` stays.
//
// An error line can hold the account's id, in an API path; it is the environment's secret CLOUDFLARE_ACCOUNT_ID, which
// GitHub masks in a run's log, and a deploy by hand shows it only in the owner's own terminal. The owner knows the
// address (docs/relay.md, "A relay for yourself alone"). scripts/test-deploy.mjs tests it on Wrangler's own lines and
// on made-up ones, and that deploy.mjs shows nothing else (a stand-in Wrangler).
//
// Not caught (no message of Wrangler 4.166's on a deploy has any of them): the subdomain written bare elsewhere than
// right after "subdomain" ("zq-name is taken"), when Wrangler's output has it in no address; an account's name on a
// shown line when Wrangler printed it nowhere it is learned from; an address broken across three lines or more. What
// may be hidden that need not be: a word after "subdomain" not in PLAIN, and the last word of a line that the next
// line's `workers.dev` would make an address. Every pattern is linear in a line's length: each starts only where a run
// of the characters it reads starts (#1173; the address pattern took seconds on 80,000 letters before).

const DOT = "[.\u3002\uff0e\uff61]";
const LABEL = "[a-z0-9_-]";
// `<worker>.<subdomain>.workers.dev`, `<subdomain>.workers.dev`, a compliance region's `.fed.workers.dev`; a label with
// `_`, which no hostname has but a message might; and the dots IDNA reads as dots (`。`, `．`, `｡`).
const ADDRESS = new RegExp(`(?<!${LABEL})${LABEL}+((?:${DOT}fed)?${DOT}workers${DOT}dev)(?!${LABEL})`, "gi");
// Wrangler's check of a name it would register: `/accounts/<id>/workers/subdomains/<name>`.
const API_PATH = /(\/workers\/subdomains\/)[^/\s?#()"'`]+/gi;
const QUOTED = /(["'`])([^"'`\n]*)\1/g;
// One DNS label, as Wrangler checks a subdomain before it registers one.
const SUBDOMAIN_SHAPE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
// The word right after "subdomain" (or "subdomain:", "subdomain named"), whole: not the start of `workers.dev`, nor of
// a contraction ("isn't").
const AFTER_SUBDOMAIN = /(\bsubdomain(?:\s*[:=]\s*|\s+(?:named|called|name)\s+|\s+))([a-z0-9][a-z0-9-]*)(?![a-z0-9_'\u2019-]|[.\u3002\uff0e\uff61][a-z0-9])/gi;
// Words that follow "subdomain" in Wrangler's messages and in plain English, and that a quoted word on a line about the
// subdomain may be, which are never a subdomain to hide. A word with a capital is kept too: a subdomain has none.
const PLAIN = new Set(
	(
		"a an and are as at be because been before but by can cannot could did do does for found from has have here if in " +
		"into is it its may must name not now of on or please should so that the then this to was were which will with " +
		"would you your after again also first only still there until via when where while without yet " +
		"already available unavailable taken invalid exists failed fails need needs require requires registration " +
		"setting settings set change true false workers dev"
	).split(" "),
);
const kept = (word) => PLAIN.has(word.toLowerCase()) || word !== word.toLowerCase();
const EMAIL = /(?<![^\s@<>()"'`])[^\s@<>()"'`]+@(?:[\p{L}\p{N}-]+\.)+\p{L}[\p{L}\p{N}-]*/gu;

/**
 * `line` with the account's subdomain taken out of every workers.dev address and API path in it, and, on a line about
 * the subdomain, out of its quoted words and the word after "subdomain". Not what the rest of the output teaches
 * (failureLines does that).
 */
export function hideSubdomain(line) {
	const hidden = line.replace(ADDRESS, "<subdomain>$1").replace(API_PATH, "$1<subdomain>");
	if (!/subdomain/i.test(hidden)) return hidden;
	// "Could not automatically register \"<name>\" as your workers.dev subdomain …", and the same in '' or ``.
	return hidden
		.replace(QUOTED, (quoted, mark, inside) => (SUBDOMAIN_SHAPE.test(inside) && !kept(inside) ? `${mark}<subdomain>${mark}` : quoted))
		.replace(AFTER_SUBDOMAIN, (word, before, name) => (kept(name) ? word : `${before}<subdomain>`));
}

/** The version a successful deploy deployed, from Wrangler's `Current Version ID:` line, or null. */
export function deployedVersion(output) {
	return /Current Version ID:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(output)?.[1] ?? null;
}

/**
 * What may be shown of a failed deploy: Wrangler's error lines (`✘ [ERROR] …`) and Cloudflare's error codes
 * (`… [code: 10000]`), each with the subdomain, the accounts' names and any e-mail address hidden. Nothing else: not
 * `whoami`'s lines, which follow an authentication error, nor the warnings, the bindings or the addresses.
 */
export function failureLines(output) {
	const lines = hideSplitAddresses(output.replace(/\u001b\[[0-9;]*m/g, "").split("\n"));
	const { subdomains, accounts } = learn(lines);
	return lines
		.filter((line) => /\[ERROR\]|\[code: \d+\]/.test(line))
		.map((line) => {
			let shown = hideSubdomain(line.trim());
			for (const name of subdomains) shown = shown.replace(wholeName(name, `(?<!${LABEL})`, `(?!${LABEL})`, "gi"), "<subdomain>");
			for (const name of accounts) shown = shown.replace(wholeName(name, "(?<![\\p{L}\\p{N}])", "(?![\\p{L}\\p{N}])", "gu"), "<account>");
			return shown.replace(EMAIL, "<e-mail>");
		});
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

/** A regular expression for `name` as a whole word, by the boundaries given where it starts or ends with a word's character. */
function wholeName(name, before, after, flags) {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`${/^[\p{L}\p{N}_-]/u.test(name) ? before : ""}${escaped}${/[\p{L}\p{N}_-]$/u.test(name) ? after : ""}`, flags);
}

/**
 * `lines` with the subdomain hidden from an address broken across two of them ("https://pi2-relay-production.zq-" and
 * "name.workers.dev"), which neither line holds whole. An address has no space in it, so only the last word of one line
 * and the first of the next are read together.
 */
function hideSplitAddresses(lines) {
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
			// It crosses the break: hide the label's part on each line.
			if (start < Math.min(labelEnd, tail.length)) out[i] = `${a.slice(0, tailStart + start)}<subdomain>${a.slice(tailStart + Math.min(labelEnd, tail.length))}`;
			if (labelEnd > tail.length) out[i + 1] = `${b.slice(0, indent)}<subdomain>${b.slice(indent + labelEnd - tail.length)}`;
		}
	}
	return out;
}

/**
 * The subdomains and the accounts' names Wrangler's output names anywhere, so that they are hidden wherever else they
 * stand: the label of every workers.dev address, and an account's name from `whoami` ("… associated with the account
 * <name>.", the `Account Name` column of its table, "Membership roles in \"<name>\"") and from the list Wrangler prints
 * when it cannot choose an account ("  `<name>`: `<id>`").
 */
function learn(lines) {
	const subdomains = new Set();
	const accounts = new Set();
	let table = false;
	for (const line of lines) {
		for (const match of line.matchAll(ADDRESS)) subdomains.add(match[0].slice(0, match[0].length - match[1].length));
		const text = line.trim();
		const found = [
			/associated with the account (.+)$/.exec(text)?.[1].replace(/\.$/, ""),
			/^`(.+)`: `[^`]+`$/.exec(text)?.[1],
			/Membership roles in "(.+)":/.exec(text)?.[1],
			/the account in use is "(.+)" with id /.exec(text)?.[1],
		];
		const cells = text.startsWith("│") ? text.split("│").slice(1, -1).map((cell) => cell.trim()) : [];
		if (cells.length === 2 && cells[0] === "Account Name" && cells[1] === "Account ID") table = true;
		else if (table && cells.length === 2) found.push(cells[0]);
		else if (text.startsWith("└")) table = false;
		for (const name of found) if (name !== undefined && name !== "" && name !== "(redacted)") accounts.add(name);
	}
	return { subdomains, accounts };
}
