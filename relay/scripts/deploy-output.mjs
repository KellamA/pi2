// What deploy.mjs shows of a real deploy's output (#1162). Wrangler's output is not echoed: the workflow's log is
// public, and Wrangler prints there what is the owner's alone. A deploy to workers.dev prints the Worker's address,
// `https://pi2-relay-<relay>.<the account's subdomain>.workers.dev`, which names the subdomain; and an authentication
// error prints Wrangler's `whoami`, the e-mail address and every account's name and id the token can reach. So a deploy
// shows only the version it deployed, and, when it fails, Wrangler's error lines and Cloudflare's error codes, with
// any workers.dev address, and anything quoted in a line about the subdomain, put as `<subdomain>`, and any e-mail
// address as `<e-mail>`. An error line can hold the account's id, in an API path; it is the environment's secret
// CLOUDFLARE_ACCOUNT_ID, which GitHub masks in a run's log, and a deploy by hand shows it only in the owner's own
// terminal. The owner knows the address (docs/relay.md, "A relay for yourself alone"). scripts/test-deploy.mjs tests
// it on Wrangler's own lines, and that deploy.mjs shows nothing else (a stand-in Wrangler).
//
// Not caught, on an error line that is shown (no message of Wrangler 4.166's on a deploy has any of them; its
// subdomain errors double-quote the name): the subdomain written bare, neither quoted nor in an address ("the
// subdomain owners-name is taken [code: 10031]"); an account's name. The rest of Wrangler's output, `whoami`'s table
// among it, is never shown.

const DOT = "[.\u3002\uff0e\uff61]";
// `<worker>.<subdomain>.workers.dev`, `<subdomain>.workers.dev`, a compliance region's `.fed.workers.dev`; a label with
// `_`, which no hostname has but a message might; and the dots IDNA reads as dots (`。`, `．`, `｡`).
const ADDRESS = new RegExp(`[a-z0-9_-]+((?:${DOT}fed)?${DOT}workers${DOT}dev)(?![a-z0-9-])`, "gi");
const QUOTED = /(["'`])([^"'`\n]*)\1/g;

/** `text` with the account's subdomain taken out of every workers.dev address, and out of any line about it. */
export function hideSubdomain(text) {
	return text
		.split("\n")
		.map((line) => {
			const hidden = line.replace(ADDRESS, "<subdomain>$1");
			// "Could not automatically register \"<name>\" as your workers.dev subdomain …", and the same in '' or ``,
			// but for the words `workers.dev` themselves.
			if (!/subdomain/i.test(hidden)) return hidden;
			return hidden.replace(QUOTED, (quoted, mark, inside) => (/^workers\.dev$/i.test(inside) ? quoted : `${mark}<subdomain>${mark}`));
		})
		.join("\n");
}

/** The version a successful deploy deployed, from Wrangler's `Current Version ID:` line, or null. */
export function deployedVersion(output) {
	return /Current Version ID:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(output)?.[1] ?? null;
}

/**
 * What may be shown of a failed deploy: Wrangler's error lines (`✘ [ERROR] …`) and Cloudflare's error codes
 * (`… [code: 10000]`), each with the subdomain and any e-mail address hidden. Nothing else: not `whoami`'s lines, which
 * follow an authentication error, nor the warnings, the bindings or the addresses.
 */
export function failureLines(output) {
	return output
		.replace(/\u001b\[[0-9;]*m/g, "")
		.split("\n")
		.filter((line) => /\[ERROR\]|\[code: \d+\]/.test(line))
		.map((line) => hideSubdomain(line.trim()).replace(/[^\s@<>()"'`]+@[^\s@<>()"'`]+/g, "<e-mail>"));
}
