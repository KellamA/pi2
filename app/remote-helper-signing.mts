// What a release build's pi² Remote may be signed with, and the Developer ID provisioning profile that authorises it
// (#1105, docs/pi2-remote.md, "Packaging and signing"). app/check-release-build.mts holds every release build to these
// rules; app/test-release-build.mts tries each refusal, with made-up teams. An owner's path (.github/CODEOWNERS), as
// app/remote-helper.sh, which signs the helper, is.
//
// Nothing here prints a team id: the faults say what is wrong, not with which value, so that a release run's log names
// none (the team is in the app's signature, but it is written nowhere of the project's own).
//
//   node app/remote-helper-signing.mts profile <file.provisionprofile> [--certificate <file.cer>] [--team <team>]
//       reads a profile before it is put in the release environment (docs/releasing.md): whether it is a Developer ID
//       profile for dev.pi2.app.remote, under the one team it names, that authorises the helper's entitlements and has
//       not expired, and with --certificate, that it names that certificate (the Developer ID Application certificate,
//       as DER, which Keychain Access exports as a .cer). It says when it expires, and changes nothing.
//       With --team, the profile must be of that team, not just of one: remote-helper.sh runs it so, with the team and
//       the certificate of the identity it signs with, before it embeds the profile or signs with it (#1127).
//       A profile that passes is said in one line on standard output, beginning "Checked:" (checkedLine), and nothing
//       else is printed there; remote-helper.sh requires that line whole, so that a run that did nothing cannot pass
//       (#1134). The faults go to standard error.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

/** pi² Remote's bundle id and App ID, whatever the app's. */
export const HELPER_ID = "dev.pi2.app.remote";

export const isTeam = (value: unknown): value is string => typeof value === "string" && /^[A-Z0-9]{10}$/.test(value);

/** A property list as Apple writes one: dictionaries, arrays, text, numbers, booleans, dates and bytes. */
export type Plist = string | number | boolean | Date | Buffer | Plist[] | PlistDict;
export type PlistDict = { [key: string]: Plist };

const isDict = (value: Plist | undefined): value is PlistDict =>
	typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date) && !Buffer.isBuffer(value);

// ---- Reading a property list in XML, strictly

type Token = { tag: string; close: boolean; empty: boolean } | { text: string };

function tokens(xml: string): Token[] {
	const found: Token[] = [];
	const pattern = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([A-Za-z]+)(?:\s[^<>]*?)?(\/?)>|([^<]+)|(<)/g;
	for (const match of xml.matchAll(pattern)) {
		if (match[5] !== undefined) throw new Error("a < that opens no element");
		if (match[4] !== undefined) found.push({ text: match[4] });
		else if (match[2] !== undefined) found.push({ tag: match[2], close: match[1] === "/", empty: match[3] === "/" });
	}
	return found;
}

function unescape(text: string): string {
	return text.replace(/&(#x[0-9A-Fa-f]+|#\d+|amp|lt|gt|quot|apos);/g, (_, entity: string) => {
		if (entity.startsWith("#x")) return String.fromCodePoint(parseInt(entity.slice(2), 16));
		if (entity.startsWith("#")) return String.fromCodePoint(parseInt(entity.slice(1), 10));
		return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[entity]!;
	});
}

/** The value of an XML property list. Throws on anything it does not hold to: an unknown element, a key twice, text
 * where an element belongs, or anything after the plist. */
export function parsePlist(xml: string): Plist {
	const list = tokens(xml);
	let at = 0;
	const blank = (token: Token) => "text" in token && token.text.trim() === "";
	const next = (): Token => {
		while (at < list.length && blank(list[at]!)) at++;
		const token = list[at++];
		if (token === undefined) throw new Error("the property list ends early");
		return token;
	};
	const open = (): { tag: string; empty: boolean } => {
		const token = next();
		if ("text" in token || token.close) throw new Error("an element was expected");
		return token;
	};
	const textOf = (tag: string): string => {
		let text = "";
		for (;;) {
			const token = list[at++];
			if (token === undefined) throw new Error(`<${tag}> is not closed`);
			if ("text" in token) text += token.text;
			else if (token.close && token.tag === tag) return unescape(text);
			else throw new Error(`<${tag}> holds an element`);
		}
	};
	const value = (element: { tag: string; empty: boolean }): Plist => {
		const { tag, empty } = element;
		switch (tag) {
			case "dict": {
				const dict: PlistDict = Object.create(null);
				if (empty) return dict;
				for (;;) {
					const token = next();
					if (!("text" in token) && token.close && token.tag === "dict") return dict;
					if ("text" in token || token.tag !== "key" || token.close || token.empty) throw new Error("a dictionary holds something other than a key");
					const key = textOf("key");
					if (Object.hasOwn(dict, key)) throw new Error(`the key ${JSON.stringify(key)} is there twice`);
					dict[key] = value(open());
				}
			}
			case "array": {
				const array: Plist[] = [];
				if (empty) return array;
				for (;;) {
					const token = next();
					if (!("text" in token) && token.close && token.tag === "array") return array;
					if ("text" in token || token.close) throw new Error("an array holds text");
					array.push(value(token));
				}
			}
			case "string":
				return empty ? "" : textOf("string");
			case "true":
			case "false":
				if (!empty) {
					const token = list[at++];
					if (token === undefined || "text" in token || !token.close || token.tag !== tag) throw new Error(`<${tag}> holds something`);
				}
				return tag === "true";
			case "integer": {
				const text = empty ? "" : textOf("integer").trim();
				if (!/^[+-]?\d+$/.test(text)) throw new Error("an integer is not one");
				return Number(text);
			}
			case "real": {
				const number = Number(empty ? "" : textOf("real").trim());
				if (!Number.isFinite(number)) throw new Error("a real is not one");
				return number;
			}
			case "date": {
				const text = empty ? "" : textOf("date").trim();
				const date = new Date(text);
				if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(text) || Number.isNaN(date.getTime())) throw new Error("a date is not one");
				return date;
			}
			case "data": {
				const text = (empty ? "" : textOf("data")).replace(/\s+/g, "");
				if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) throw new Error("data is not base64");
				return Buffer.from(text, "base64");
			}
			default:
				throw new Error(`<${tag}> is not an element of a property list`);
		}
	};
	const plist = open();
	if (plist.tag !== "plist" || plist.empty) throw new Error("this is not a property list");
	const result = value(open());
	const end = next();
	if ("text" in end || !end.close || end.tag !== "plist") throw new Error("the property list holds more than one value");
	if (list.slice(at).some((token) => !blank(token))) throw new Error("something follows the property list");
	return result;
}

// ---- The helper's entitlements

/** Exactly what remote-helper.entitlements gives the helper under `team` (remote-helper.sh expands it so). */
export function helperEntitlements(team: string): PlistDict {
	return {
		"com.apple.application-identifier": `${team}.${HELPER_ID}`,
		"com.apple.developer.team-identifier": team,
		"keychain-access-groups": [`${team}.${HELPER_ID}`],
	};
}

const same = (a: Plist, b: Plist): boolean =>
	Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((each, i) => same(each, b[i]!)) : typeof a === "string" && a === b;

/**
 * What is wrong with the entitlements the helper's signature claims, for an app signed by `team` (null: ad hoc, or
 * unsigned). With no team, none at all: a restricted entitlement needs a profile, which needs a team. With one, exactly
 * the three of `helperEntitlements`, with exactly their values: above all no entitlement that lets a program load a
 * library into the helper (`com.apple.security.cs.allow-dyld-environment-variables`, `disable-library-validation`) or
 * attach to it (`get-task-allow`), and no Keychain group but its own under the app's team.
 */
export function entitlementFaults(claimed: PlistDict, team: string | null): string[] {
	const names = Object.keys(claimed).sort();
	if (team === null) {
		return names.length === 0 ? [] : [`pi² Remote has entitlements (${names.join(", ")}), but the app is signed by no team, so no profile can authorise them.`];
	}
	const expected = helperEntitlements(team);
	const faults: string[] = [];
	const extra = names.filter((name) => !Object.hasOwn(expected, name));
	if (extra.length > 0) faults.push(`pi² Remote has entitlements it may not have: ${extra.join(", ")}. It holds the Mac's keys; nothing may load a library into it or attach to it.`);
	for (const [name, value] of Object.entries(expected)) {
		if (!Object.hasOwn(claimed, name)) faults.push(`pi² Remote lacks the entitlement ${name}.`);
		else if (!same(claimed[name]!, value)) faults.push(`pi² Remote's ${name} is not exactly its own under the app's team.`);
	}
	return faults;
}

// ---- The provisioning profile

/** The property list inside a profile's signed envelope (CMS), as text: the one run from `<?xml` to `</plist>`. Its
 * signature is macOS's to check, at every launch of the helper, which check-release-build.mts makes happen once. */
export function profilePayload(bytes: Buffer): string | null {
	const start = bytes.indexOf("<?xml");
	if (start < 0) return null;
	const end = bytes.indexOf("</plist>", start);
	if (end < 0 || bytes.indexOf("<?xml", start + 1) >= 0) return null;
	return bytes.subarray(start, end + "</plist>".length).toString("utf8");
}

export type ProfileReading = { faults: string[]; expires: Date | null; certificates: number };

/**
 * What is wrong with `bytes` as pi² Remote's provisioning profile for an app signed by `team`: it must be a Developer ID
 * profile (all devices, for macOS and no other platform) for exactly `<team>.dev.pi2.app.remote`, of that team alone, that authorises the
 * helper's Keychain group, its App ID and its team, that has not expired at `now`, and, when `certificate` is given (the
 * helper's signing certificate, DER), that names that certificate: a profile names the certificates whose signatures it
 * vouches for, and macOS refuses it for code signed by another.
 */
export function profileFaults(bytes: Buffer, team: string, options: { now: Date; certificate?: Buffer }): ProfileReading {
	const payload = profilePayload(bytes);
	if (payload === null) return { faults: ["pi² Remote's provisioning profile holds no property list: it is not a profile."], expires: null, certificates: 0 };
	let profile: Plist;
	try {
		profile = parsePlist(payload);
	} catch (error) {
		return { faults: [`pi² Remote's provisioning profile cannot be read: ${(error as Error).message}.`], expires: null, certificates: 0 };
	}
	if (!isDict(profile)) return { faults: ["pi² Remote's provisioning profile is not a dictionary."], expires: null, certificates: 0 };
	const faults: string[] = [];
	// A Developer ID profile for a Mac app names macOS alone (Apple's form makes it for the type Mac). One naming any
	// other platform was made for something else, so it is refused, though it could authorise nothing more: the helper's
	// own entitlements are held to exactly three, whatever a profile allows (#1127).
	const platforms = profile.Platform;
	if (!Array.isArray(platforms) || platforms.length !== 1 || platforms[0] !== "OSX") faults.push("The provisioning profile is not for macOS alone: a Developer ID profile for a Mac app names macOS and no other platform.");
	if (profile.ProvisionsAllDevices !== true || profile.ProvisionedDevices !== undefined) {
		faults.push("The provisioning profile is not a Developer ID profile: it does not provision every Mac, so the helper would not start on the person's.");
	}
	const teams = profile.TeamIdentifier;
	if (!Array.isArray(teams) || teams.length !== 1 || teams[0] !== team) faults.push("The provisioning profile is not of the app's team alone.");
	const entitlements = profile.Entitlements;
	if (!isDict(entitlements)) faults.push("The provisioning profile authorises no entitlements.");
	else {
		const appId = `${team}.${HELPER_ID}`;
		if (entitlements["com.apple.application-identifier"] !== appId) faults.push(`The provisioning profile is not for the App ID ${HELPER_ID} under the app's team (nor may it be for a wildcard).`);
		if (entitlements["com.apple.developer.team-identifier"] !== team) faults.push("The provisioning profile does not authorise the app's team as com.apple.developer.team-identifier.");
		const groups = entitlements["keychain-access-groups"];
		if (!Array.isArray(groups) || !(groups.includes(appId) || groups.includes(`${team}.*`))) faults.push("The provisioning profile does not authorise pi² Remote's Keychain group.");
	}
	const expires = profile.ExpirationDate instanceof Date ? profile.ExpirationDate : null;
	if (expires === null) faults.push("The provisioning profile has no expiry date.");
	else if (expires.getTime() <= options.now.getTime()) faults.push(`The provisioning profile expired on ${expires.toISOString().slice(0, 10)}: macOS no longer starts code that carries it.`);
	const certificates = Array.isArray(profile.DeveloperCertificates) ? profile.DeveloperCertificates.filter((each): each is Buffer => Buffer.isBuffer(each)) : [];
	if (certificates.length === 0) faults.push("The provisioning profile names no certificate.");
	else if (options.certificate !== undefined && !certificates.some((each) => each.equals(options.certificate!))) {
		faults.push("The provisioning profile does not name the certificate pi² Remote is signed with: make it again with the Developer ID Application certificate the release signs with.");
	}
	return { faults, expires, certificates: certificates.length };
}

/**
 * The one line the check prints on standard output when a profile passes: what was checked, until when, and how many
 * certificates it names; never the team. remote-helper.sh requires exactly this line, with the team and the certificate
 * given, before it embeds the profile, so that a check that never ran cannot pass for one: Node 23.6 to 24.1 run this
 * file without `import.meta.main`, and so print nothing and exit 0 (#1134).
 */
export function checkedLine(expires: Date, certificates: number, given: { team: boolean; certificate: boolean }): string {
	return (
		`Checked: a Developer ID profile for ${HELPER_ID}, for macOS alone, ${given.team ? "of the team given" : "of the one team it names"}, that authorises its Keychain group, ` +
		`until ${expires.toISOString().slice(0, 10)}; it names ${certificates} certificate${certificates === 1 ? "" : "s"}${given.certificate ? ", the one given among them" : ""}.`
	);
}

// ---- Run by hand, on a profile before it goes into the release environment

if (import.meta.main) {
	const { values, positionals } = parseArgs({ allowPositionals: true, options: { certificate: { type: "string" }, team: { type: "string" } } });
	if (positionals.length !== 2 || positionals[0] !== "profile" || (values.team !== undefined && !isTeam(values.team))) {
		console.error("Usage: node app/remote-helper-signing.mts profile <file.provisionprofile> [--certificate <file.cer>] [--team <team>]");
		process.exit(2);
	}
	const bytes = readFileSync(positionals[1]!);
	const payload = profilePayload(bytes);
	let team: string | null = values.team ?? null;
	if (team === null) {
		try {
			const profile = payload === null ? undefined : parsePlist(payload);
			const teams = isDict(profile) ? profile.TeamIdentifier : undefined;
			if (Array.isArray(teams) && teams.length === 1 && isTeam(teams[0])) team = teams[0];
		} catch {}
	}
	const reading = team === null ? { faults: ["The provisioning profile names no single team."], expires: null, certificates: 0 } : profileFaults(bytes, team, { now: new Date(), certificate: values.certificate === undefined ? undefined : readFileSync(values.certificate) });
	for (const fault of reading.faults) console.error(fault);
	if (reading.faults.length > 0) process.exit(1);
	console.log(checkedLine(reading.expires!, reading.certificates, { team: values.team !== undefined, certificate: values.certificate !== undefined }));
}
