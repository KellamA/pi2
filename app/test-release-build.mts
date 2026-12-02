// Negative controls for the real packaged-engine check. Takes an already built release app; changes copies only.
// Run after build.sh release. No release keys, tag, signing identity or publication.
//
// pi² Remote's signing with its profile (#1105) can only be made for real with the owner's Developer ID, so its rules
// (remote-helper-signing.mts) are tried here with made-up teams, a made-up profile and made-up certificates: the
// entitlements remote-helper.sh writes for a team, signed ad hoc onto a copy of the helper and read back as the check
// reads them; every refusal of an entitlement and of a profile; and, through the whole check, what an ad hoc build may
// not carry (entitlements, a profile, a TEAM file for the engine) and a helper macOS kills as it starts.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { arm64Code, DEVELOPMENT_ONLY, movesOf, namedIn, smallStringWords } from "./release-executable.mts";
import { checkedLine, entitlementFaults, helperEntitlements, parsePlist, type PlistDict, profileFaults, profilePayload } from "./remote-helper-signing.mts";

const app = resolve(process.argv[2]!);
const scratch = mkdtempSync("/tmp/pi2-negative-");
const check = join(import.meta.dirname, "check-release-build.mts");
const remoteHelper = join(import.meta.dirname, "remote-helper.sh");
/** Made-up teams: never pi²'s (#1105). */
const TEAM = "ABCDE12345";
const OTHER = "ZZZZZ99999";

/** A made-up Developer ID profile for pi² Remote: its property list between bytes that stand in for the CMS envelope,
 * as Apple's wraps it. `change` edits the dictionary before it is written. */
function madeUpProfile(certificate: Buffer, change: (profile: Record<string, unknown>) => void = () => {}): Buffer {
	const profile: Record<string, unknown> = {
		AppIDName: "pi2 Remote",
		CreationDate: new Date("2026-12-01T00:00:00Z"),
		Platform: ["OSX"],
		DeveloperCertificates: [Buffer.from("another certificate"), certificate],
		Entitlements: {
			"com.apple.application-identifier": `${TEAM}.dev.pi2.app.remote`,
			"keychain-access-groups": [`${TEAM}.*`],
			"com.apple.developer.team-identifier": TEAM,
		},
		ExpirationDate: new Date(Date.now() + 18 * 365 * 86_400_000),
		Name: "pi2 Remote Developer ID",
		ProvisionsAllDevices: true,
		TeamIdentifier: [TEAM],
		TeamName: "Made Up",
		TimeToLive: 6570,
		UUID: "00000000-0000-0000-0000-000000000000",
		Version: 1,
	};
	change(profile);
	const xml = (value: unknown, indent: string): string => {
		if (typeof value === "string") return `${indent}<string>${value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</string>`;
		if (typeof value === "number") return `${indent}<integer>${value}</integer>`;
		if (typeof value === "boolean") return `${indent}<${value}/>`;
		if (value instanceof Date) return `${indent}<date>${value.toISOString().replace(/\.\d+Z$/, "Z")}</date>`;
		if (Buffer.isBuffer(value)) return `${indent}<data>\n${indent}${value.toString("base64")}\n${indent}</data>`;
		if (Array.isArray(value)) return `${indent}<array>\n${value.map((each) => xml(each, `${indent}\t`)).join("\n")}\n${indent}</array>`;
		const entries = Object.entries(value as Record<string, unknown>).map(([key, each]) => `${indent}\t<key>${key}</key>\n${xml(each, `${indent}\t`)}`);
		return `${indent}<dict>\n${entries.join("\n")}\n${indent}</dict>`;
	};
	const payload = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n${xml(profile, "")}\n</plist>`;
	return Buffer.concat([Buffer.from([0x30, 0x80, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02, 0xa0, 0x80]), Buffer.from(payload), Buffer.from([0, 0, 0xa0, 0x82, 0x0a, 0x31, 0x00, 0x00])]);
}

try {
	// ---- The rules alone, with made-up teams, profiles and certificates (remote-helper-signing.mts)

	assert.deepEqual(parsePlist('<?xml version="1.0"?><plist version="1.0"><dict><key>a</key><array><string>x &amp; y</string><true/></array><key>b</key><dict/></dict></plist>'), Object.assign(Object.create(null), { a: ["x & y", true], b: Object.create(null) }));
	for (const bad of ["<plist><dict><key>a</key><string>1</string><key>a</key><string>2</string></dict></plist>", "<plist><dict>text</dict></plist>", "<plist><dict/><dict/></plist>", "<plist><unknown/></plist>", "<plist><dict><key>a</key></dict></plist>", "<plist><string>a</string></plist>trailing"]) {
		assert.throws(() => parsePlist(bad), Error, bad);
	}
	console.log("ok  a property list is read strictly: a key twice, stray text, two values, an unknown element, a key with no value or text after it are refused");

	const exact = helperEntitlements(TEAM);
	assert.deepEqual(entitlementFaults(exact, TEAM), []);
	assert.deepEqual(entitlementFaults({}, null), [], "an ad hoc helper with no entitlement");
	const entitlementCases: [string, PlistDict, string | null, RegExp][] = [
		["any entitlement with no team", exact, null, /has entitlements \(com\.apple\.application-identifier, com\.apple\.developer\.team-identifier, keychain-access-groups\), but the app is signed by no team/],
		["its own, for another team than the app's", exact, OTHER, /may not have|is not exactly its own/],
		["a DYLD entitlement besides", { ...exact, "com.apple.security.cs.allow-dyld-environment-variables": true }, TEAM, /may not have: com\.apple\.security\.cs\.allow-dyld-environment-variables/],
		["library validation off besides", { ...exact, "com.apple.security.cs.disable-library-validation": true }, TEAM, /may not have: com\.apple\.security\.cs\.disable-library-validation/],
		["get-task-allow besides", { ...exact, "com.apple.security.get-task-allow": true }, TEAM, /may not have: com\.apple\.security\.get-task-allow/],
		["the team's every group", { ...exact, "keychain-access-groups": [`${TEAM}.*`] }, TEAM, /keychain-access-groups is not exactly its own/],
		["a second group", { ...exact, "keychain-access-groups": [`${TEAM}.dev.pi2.app.remote`, `${TEAM}.dev.pi2.app`] }, TEAM, /keychain-access-groups is not exactly its own/],
		["another team's group", { ...exact, "keychain-access-groups": [`${OTHER}.dev.pi2.app.remote`] }, TEAM, /keychain-access-groups is not exactly its own/],
		["the group as text, not a list", { ...exact, "keychain-access-groups": `${TEAM}.dev.pi2.app.remote` }, TEAM, /keychain-access-groups is not exactly its own/],
		["another App ID", { ...exact, "com.apple.application-identifier": `${TEAM}.dev.pi2.app` }, TEAM, /com\.apple\.application-identifier is not exactly its own/],
		["another team-identifier", { ...exact, "com.apple.developer.team-identifier": OTHER }, TEAM, /com\.apple\.developer\.team-identifier is not exactly its own/],
		["no App ID", { "com.apple.developer.team-identifier": TEAM, "keychain-access-groups": [`${TEAM}.dev.pi2.app.remote`] }, TEAM, /lacks the entitlement com\.apple\.application-identifier/],
		["no Keychain group", { "com.apple.application-identifier": `${TEAM}.dev.pi2.app.remote`, "com.apple.developer.team-identifier": TEAM }, TEAM, /lacks the entitlement keychain-access-groups/],
		["none, with a team", {}, TEAM, /lacks the entitlement/],
	];
	for (const [what, claimed, team, says] of entitlementCases) {
		const faults = entitlementFaults(claimed, team);
		assert.match(faults.join(" "), says, what);
		for (const fault of faults) assert.ok(!fault.includes(TEAM) && !fault.includes(OTHER), `a fault names a team: ${fault}`);
	}
	console.log(`ok  pi² Remote's entitlements: exactly its own three under the app's team, none without a team; ${entitlementCases.length} refusals, none naming a team`);

	// What remote-helper.sh writes for a team, signed ad hoc onto a copy of the helper and read back as the check reads it.
	const written = execFileSync(remoteHelper, ["entitlements", TEAM], { encoding: "utf8" });
	assert.ok(!written.includes("$("), "remote-helper.sh leaves a variable in the entitlements");
	const roundTrip = join(scratch, "round-trip.app");
	execFileSync("/usr/bin/ditto", [app, roundTrip]);
	const roundTripHelper = join(roundTrip, "Contents/Helpers/pi² Remote.app");
	writeFileSync(join(scratch, "written.entitlements"), written);
	execFileSync("/usr/bin/codesign", ["--force", "--options", "runtime", "--entitlements", join(scratch, "written.entitlements"), "--sign", "-", roundTripHelper], { stdio: "pipe" });
	const readBack = parsePlist(execFileSync("/usr/bin/codesign", ["-d", "--entitlements", "-", "--xml", roundTripHelper], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })) as PlistDict;
	assert.deepEqual(entitlementFaults(readBack, TEAM), [], "what remote-helper.sh writes is exactly what the check allows");
	assert.notDeepEqual(entitlementFaults(readBack, OTHER), [], "and only for that team");
	for (const bad of ["abcde12345", "ABCDE1234", "ABCDE12345.", ""]) {
		const refused = spawnSync(remoteHelper, ["entitlements", bad], { encoding: "utf8" });
		assert.notEqual(refused.status, 0, `remote-helper.sh writes entitlements for the team ${JSON.stringify(bad)}`);
	}
	console.log("ok  remote-helper.sh's entitlements for a team, signed and read back as the check reads them, are exactly what it allows for that team and no other; a malformed team is refused");

	const certificate = Buffer.from("the helper's made-up certificate");
	const now = new Date();
	const good = profileFaults(madeUpProfile(certificate), TEAM, { now, certificate });
	assert.deepEqual(good.faults, []);
	assert.equal(good.certificates, 2);
	assert.deepEqual(profileFaults(madeUpProfile(certificate, (p) => ((p.Entitlements as Record<string, unknown>)["keychain-access-groups"] = [`${TEAM}.dev.pi2.app.remote`])), TEAM, { now, certificate }).faults, [], "a profile naming the group itself, not the team's wildcard");
	const profileCases: [string, Buffer, RegExp][] = [
		["expired", madeUpProfile(certificate, (p) => (p.ExpirationDate = new Date(now.getTime() - 1000))), /expired on/],
		["no expiry", madeUpProfile(certificate, (p) => delete p.ExpirationDate), /no expiry date/],
		["another team", madeUpProfile(certificate, (p) => (p.TeamIdentifier = [OTHER])), /not of the app's team alone/],
		["two teams", madeUpProfile(certificate, (p) => (p.TeamIdentifier = [TEAM, OTHER])), /not of the app's team alone/],
		["another team's App ID", madeUpProfile(certificate, (p) => ((p.Entitlements as Record<string, unknown>)["com.apple.application-identifier"] = `${OTHER}.dev.pi2.app.remote`)), /not for the App ID dev\.pi2\.app\.remote/],
		["a wildcard App ID", madeUpProfile(certificate, (p) => ((p.Entitlements as Record<string, unknown>)["com.apple.application-identifier"] = `${TEAM}.*`)), /not for the App ID dev\.pi2\.app\.remote/],
		["the app's App ID", madeUpProfile(certificate, (p) => ((p.Entitlements as Record<string, unknown>)["com.apple.application-identifier"] = `${TEAM}.dev.pi2.app`)), /not for the App ID dev\.pi2\.app\.remote/],
		["no team-identifier", madeUpProfile(certificate, (p) => delete (p.Entitlements as Record<string, unknown>)["com.apple.developer.team-identifier"]), /com\.apple\.developer\.team-identifier/],
		["no Keychain group", madeUpProfile(certificate, (p) => delete (p.Entitlements as Record<string, unknown>)["keychain-access-groups"]), /does not authorise pi² Remote's Keychain group/],
		["another team's groups", madeUpProfile(certificate, (p) => ((p.Entitlements as Record<string, unknown>)["keychain-access-groups"] = [`${OTHER}.*`])), /does not authorise pi² Remote's Keychain group/],
		["a development profile, for some Macs", madeUpProfile(certificate, (p) => {
			delete p.ProvisionsAllDevices;
			p.ProvisionedDevices = ["00000000-0000-0000-0000-000000000001"];
		}), /not a Developer ID profile/],
		["all devices and a list", madeUpProfile(certificate, (p) => (p.ProvisionedDevices = ["00000000-0000-0000-0000-000000000001"])), /not a Developer ID profile/],
		["for iOS", madeUpProfile(certificate, (p) => (p.Platform = ["iOS"])), /not for macOS/],
		// #1127: macOS alone, as Apple's form makes a Developer ID profile for the type Mac.
		["for macOS and iOS", madeUpProfile(certificate, (p) => (p.Platform = ["OSX", "iOS"])), /not for macOS alone/],
		["for iOS and macOS", madeUpProfile(certificate, (p) => (p.Platform = ["iOS", "OSX"])), /not for macOS alone/],
		["for macOS twice", madeUpProfile(certificate, (p) => (p.Platform = ["OSX", "OSX"])), /not for macOS alone/],
		["for no platform", madeUpProfile(certificate, (p) => (p.Platform = [])), /not for macOS alone/],
		["naming no platform", madeUpProfile(certificate, (p) => delete p.Platform), /not for macOS alone/],
		["the platform as text, not a list", madeUpProfile(certificate, (p) => (p.Platform = "OSX")), /not for macOS alone/],
		["a Mac App Store profile, for no device", madeUpProfile(certificate, (p) => delete p.ProvisionsAllDevices), /not a Developer ID profile/],
		["not naming the helper's certificate", madeUpProfile(Buffer.from("a third certificate")), /does not name the certificate pi² Remote is signed with/],
		["naming no certificate", madeUpProfile(certificate, (p) => (p.DeveloperCertificates = [])), /names no certificate/],
		["no entitlements", madeUpProfile(certificate, (p) => delete p.Entitlements), /authorises no entitlements/],
		["not a profile", Buffer.from("\x30\x82 nothing here"), /holds no property list/],
		["two property lists", Buffer.concat([madeUpProfile(certificate), madeUpProfile(certificate)]), /holds no property list/],
		["a malformed list", Buffer.from('<?xml version="1.0"?><plist version="1.0"><dict><key>Platform</key></dict></plist>'), /cannot be read/],
	];
	for (const [what, bytes, says] of profileCases) {
		const { faults } = profileFaults(bytes, TEAM, { now, certificate });
		assert.match(faults.join(" "), says, what);
		for (const fault of faults) assert.ok(!fault.includes(TEAM) && !fault.includes(OTHER), `a fault names a team: ${fault}`);
	}
	assert.ok(profilePayload(madeUpProfile(certificate))?.startsWith("<?xml"));
	// By hand, as the owner reads a profile before it goes into the release environment.
	const madeUp = madeUpProfile(certificate);
	const madeUpExpires = profileFaults(madeUp, TEAM, { now, certificate }).expires!;
	writeFileSync(join(scratch, "made-up.provisionprofile"), madeUp);
	writeFileSync(join(scratch, "made-up.cer"), certificate);
	writeFileSync(join(scratch, "other.cer"), Buffer.from("not it"));
	const signing = join(import.meta.dirname, "remote-helper-signing.mts");
	const byHand = (...extra: string[]) => spawnSync(process.execPath, [signing, "profile", join(scratch, "made-up.provisionprofile"), ...extra], { encoding: "utf8" });
	assert.equal(byHand().status, 0, byHand().stderr);
	assert.equal(byHand("--certificate", join(scratch, "made-up.cer")).stdout, `${checkedLine(madeUpExpires, 2, { team: false, certificate: true })}\n`);
	assert.match(byHand().stdout, /^Checked: a Developer ID profile for dev\.pi2\.app\.remote, for macOS alone, of the one team it names, that authorises its Keychain group, until \d{4}-\d{2}-\d{2}; it names 2 certificates\.\n$/);
	assert.equal(byHand("--certificate", join(scratch, "other.cer")).stdout, "", "a refused profile prints a line on standard output");
	assert.equal(byHand("--certificate", join(scratch, "other.cer")).status, 1);
	assert.ok(!`${byHand().stdout}${byHand().stderr}`.includes(TEAM), "reading a profile by hand prints its team");
	// With the team it must be of, as remote-helper.sh reads it before signing (#1127).
	assert.equal(byHand("--team", TEAM).status, 0, byHand("--team", TEAM).stderr);
	const otherTeam = byHand("--team", OTHER, "--certificate", join(scratch, "made-up.cer"));
	assert.equal(otherTeam.status, 1);
	assert.match(otherTeam.stderr, /not of the app's team alone/);
	assert.ok(!`${otherTeam.stdout}${otherTeam.stderr}`.includes(TEAM) && !`${otherTeam.stdout}${otherTeam.stderr}`.includes(OTHER), "a refusal names a team");
	assert.equal(byHand("--team", "abcde12345").status, 2, "a malformed --team is refused");
	console.log(`ok  pi² Remote's provisioning profile: a made-up Developer ID profile passes; ${profileCases.length} refusals, none naming a team; read by hand the same way, and against a team given`);

	// ---- What signs it: build.sh and remote-helper.sh refuse a signed release without the profile, before signing

	{
		// build.sh alone in a folder of its own, where it can build nothing should its refusal ever fail.
		const lone = join(scratch, "build-sh");
		cpSync(join(import.meta.dirname, "build.sh"), join(lone, "build.sh"));
		const build = (args: string[], env: Record<string, string>) => {
			const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !["SIGN_IDENTITY", "REMOTE_PROFILE", "NOTARY_PROFILE", "NOTARY_KEY"].includes(name)));
			return spawnSync(join(lone, "build.sh"), args, { encoding: "utf8", env: { ...base, ...env }, timeout: 60_000 });
		};
		const identity = `Developer ID Application: Made Up (${TEAM})`;
		const refusals: [string[], Record<string, string>, RegExp][] = [
			[["release"], { SIGN_IDENTITY: identity }, /A signed release build needs pi² Remote's Developer ID provisioning profile/],
			[["release"], { SIGN_IDENTITY: identity, REMOTE_PROFILE: join(scratch, "none") }, /which is not a file/],
			[["release"], { REMOTE_PROFILE: join(scratch, "made-up.provisionprofile") }, /REMOTE_PROFILE is for a release build signed with SIGN_IDENTITY/],
			[[], { SIGN_IDENTITY: identity, REMOTE_PROFILE: join(scratch, "made-up.provisionprofile") }, /REMOTE_PROFILE is for a release build signed with SIGN_IDENTITY/],
			// #1127: a signed development build's pi² Remote is ad hoc, which the notary service refuses.
			[[], { SIGN_IDENTITY: identity, NOTARY_PROFILE: "made-up" }, /Only a release build can be notarized: a development build's pi² Remote is signed ad hoc/],
			[["optimised"], { SIGN_IDENTITY: identity, NOTARY_KEY: join(scratch, "none") }, /Only a release build can be notarized/],
		];
		for (const [args, env, says] of refusals) {
			const result = build(args, env);
			assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
			assert.match(result.stderr, says);
		}
		const copy = join(scratch, "unsigned-helper.app");
		execFileSync("/usr/bin/ditto", [app, copy]);
		const before = spawnSync("/usr/bin/codesign", ["-d", "--verbose=2", join(copy, "Contents/Helpers/pi² Remote.app")], { encoding: "utf8" }).stderr;
		const helperSigned = (args: string[]) => spawnSync(remoteHelper, ["sign", copy, ...args], { encoding: "utf8" });
		const noProfile = helperSigned([identity]);
		assert.equal(noProfile.status, 1);
		assert.match(noProfile.stderr, /pi² Remote is signed with an identity only with its Developer ID provisioning profile, and none was given/);
		assert.match(helperSigned([identity, join(scratch, "none")]).stderr, /is not a file/);
		const after = spawnSync("/usr/bin/codesign", ["-d", "--verbose=2", join(copy, "Contents/Helpers/pi² Remote.app")], { encoding: "utf8" }).stderr;
		assert.equal(after.replace(/^Executable=.*\n/m, ""), before.replace(/^Executable=.*\n/m, ""), "remote-helper.sh signed the helper before refusing");
		// Ad hoc as the identity: a signature with no team, so no Keychain group can be named.
		assert.match(helperSigned(["-", join(scratch, "made-up.provisionprofile")]).stderr, /signs with no team/);
		console.log("ok  build.sh refuses a signed release with no profile, a profile anywhere else, and notarizing a signed development build, before building; remote-helper.sh refuses an identity with no profile before signing, and an identity with no team");
	}

	// ---- remote-helper.sh checks the profile whole before it embeds it or signs with it (#1127)

	{
		// A stand-in for codesign, first on PATH, that signs nothing: it records each call, answers as a signature by a
		// Developer ID of the made-up team would (the team, the certificate, the hardened runtime), and gives back the
		// entitlements it was given. So every profile the rules refuse is tried through remote-helper.sh as a release signs.
		const standIn = join(scratch, "stand-in");
		mkdirSync(standIn);
		cpSync(join(scratch, "made-up.cer"), join(standIn, "certificate"));
		writeFileSync(
			join(standIn, "codesign"),
			`#!/bin/sh
printf '%s\\n' "$*" >> "${standIn}/calls"
entitlements= extract= display= previous=
for argument in "$@"; do
  case "$argument" in
    --extract-certificates=*) extract="\${argument#--extract-certificates=}" ;;
    -d) display=1 ;;
  esac
  [ "$previous" = --entitlements ] && entitlements="$argument"
  previous="$argument"
done
if [ -n "$extract" ]; then cp "${standIn}/certificate" "\${extract}0"; exit 0; fi
if [ -n "$display" ]; then
  if [ "$entitlements" = - ]; then cat "${standIn}/entitlements"; exit 0; fi
  echo "TeamIdentifier=${TEAM}" >&2
  echo "CodeDirectory v=20500 size=1 flags=0x10000(runtime) hashes=1+1 location=embedded" >&2
  exit 0
fi
if [ -n "$entitlements" ]; then cp "$entitlements" "${standIn}/entitlements"; fi
`,
			{ mode: 0o755 },
		);
		// One copy of the app, whose helper alone is put back as built before each try: remote-helper.sh signs and embeds
		// into the helper and reads nothing else of the app, and the stand-in signs nothing. A whole copy for each of these
		// tries (28 then) was three to four minutes of the App job on GitHub's runners (#1146).
		const copy = join(scratch, "stand-in-signed.app");
		const copyHelper = join(copy, "Contents/Helpers/pi² Remote.app");
		const embedded = join(copyHelper, "Contents/embedded.provisionprofile");
		const env = { ...process.env, PATH: `${standIn}:${join(process.execPath, "..")}:${process.env.PATH}` };
		const original = join(scratch, "to-sign.provisionprofile");
		execFileSync("/usr/bin/ditto", [app, copy]);
		const putHelperBack = (profile: Buffer) => {
			rmSync(copyHelper, { recursive: true, force: true });
			rmSync(join(standIn, "calls"), { force: true });
			execFileSync("/usr/bin/ditto", [join(app, "Contents/Helpers/pi² Remote.app"), copyHelper]);
			writeFileSync(original, profile);
		};
		const signWith = (profile: Buffer, environment: NodeJS.ProcessEnv = env) => {
			putHelperBack(profile);
			const result = spawnSync(remoteHelper, ["sign", copy, `Developer ID Application: Made Up (${TEAM})`, original], { encoding: "utf8", env: environment });
			const calls = existsSync(join(standIn, "calls")) ? readFileSync(join(standIn, "calls"), "utf8") : "";
			return { ...result, calls, signedWithEntitlements: calls.includes("--entitlements"), embedded: existsSync(embedded) };
		};
		const goodProfile = madeUpProfile(certificate);
		const good = signWith(goodProfile);
		assert.equal(good.status, 0, good.stderr);
		assert.ok(good.signedWithEntitlements && good.embedded, "a good profile goes on to be embedded and signed with");
		assert.ok(readFileSync(embedded).equals(goodProfile), "the profile embedded is the one checked");
		assert.ok(!`${good.stdout}${good.stderr}`.includes(TEAM), "signing prints the team");
		// The real check's line, with the profile's expiry, is what let it go on (#1134).
		assert.ok(good.stdout.includes(`${checkedLine(profileFaults(goodProfile, TEAM, { now, certificate }).expires!, 2, { team: true, certificate: true })}\n`), good.stdout);
		for (const [what, bytes, says] of profileCases) {
			const refused = signWith(bytes);
			assert.equal(refused.status, 1, `${what}: ${refused.stdout}${refused.stderr}`);
			assert.match(refused.stderr, says, what);
			assert.match(refused.stderr, /remote-helper\.sh: pi² Remote's provisioning profile is not one it may be signed with/, what);
			assert.ok(!refused.signedWithEntitlements && !refused.embedded, `${what}: remote-helper.sh embedded the profile or signed with it before refusing it`);
			const said = `${refused.stdout}${refused.stderr}`;
			assert.ok(!said.includes(TEAM) && !said.includes(OTHER) && !/<plist|<dict|<key>/.test(said), `${what}: the refusal prints the team or the profile: ${said}`);
		}
		console.log(`ok  remote-helper.sh, signing with an identity through a stand-in codesign, checks the profile whole first: a good one is embedded and signed with; each of the ${profileCases.length} refusals stops it before either, naming neither the team nor the profile`);

		// #1134: a stand-in for node, first on PATH, as the check of the profile. A Node that runs remote-helper-signing.mts
		// without its main part (23.6 to 24.1) prints nothing and exits 0; remote-helper.sh must take that, or any line
		// but the check's own, as a refusal. It also records where the profile it is given lies, and can rewrite the
		// original once the real check has read what it was given: what is embedded must be the bytes that were checked.
		// Its `hang`, a slow check, waits as the stand-in mktemp below does: until `go`, its folder gone with the test's
		// scratch, or two minutes. A stand-in that writes its pid only after a failed try has killed the script, too late
		// to be killed by it, so ends by itself rather than sleeping on (#1217). Two minutes by the clock, not by counting
		// its sleeps, which on a loaded runner each take longer than they ask (#1235).
		const nodeStandIn = join(scratch, "stand-in-node");
		mkdirSync(nodeStandIn);
		const rightLine = checkedLine(new Date("2044-11-26T00:00:00Z"), 2, { team: true, certificate: true });
		writeFileSync(
			join(nodeStandIn, "node"),
			`#!/bin/sh
real='${process.execPath}'
mode="$(cat '${nodeStandIn}/mode')"
if [ "$1 $2" = "-p process.version" ] && [ "$mode" = old ]; then echo v24.1.0; exit 0; fi
case "$1" in
  */remote-helper-signing.mts) ;;
  *) exec "$real" "$@" ;;
esac
folder="$(dirname "$3")"
printf '%s %s\\n' "$(stat -f %Lp "$folder")" "$folder" > '${nodeStandIn}/given'
case "$mode" in
  silent) exit 0 ;;
  old-line) echo 'A Developer ID profile for dev.pi2.app.remote, under the one team it names, that authorises its Keychain group, until 2044-11-26; it names 2 certificates, the one given among them.'; exit 0 ;;
  hand-line) echo '${checkedLine(new Date("2044-11-26T00:00:00Z"), 2, { team: false, certificate: true })}'; exit 0 ;;
  twice) echo '${rightLine}'; echo '${rightLine}'; exit 0 ;;
  trailing) echo '${rightLine} and more'; exit 0 ;;
  nul) printf '%s\\000and more\\n' '${rightLine}'; exit 0 ;;
  hang) echo $$ > '${nodeStandIn}/pid'; end=$(($(/bin/date +%s) + 120)); while [ ! -e '${nodeStandIn}/go' ] && [ -d '${nodeStandIn}' ] && [ "$(/bin/date +%s)" -lt "$end" ]; do sleep 0.1; done; exit 1 ;;
  failing) echo '${rightLine}'; exit 1 ;;
  rewrite) "$real" "$@"; status=$?; printf 'not the profile that was checked' > '${original}'; exit $status ;;
  *) exec "$real" "$@" ;;
esac
`,
			{ mode: 0o755 },
		);
		const withNode = { ...env, PATH: `${nodeStandIn}:${env.PATH}` };
		const signThrough = (mode: string, profile: Buffer = goodProfile) => {
			writeFileSync(join(nodeStandIn, "mode"), mode);
			rmSync(join(nodeStandIn, "given"), { force: true });
			const result = signWith(profile, withNode);
			const given = existsSync(join(nodeStandIn, "given")) ? readFileSync(join(nodeStandIn, "given"), "utf8").trim() : null;
			return { ...result, given };
		};
		for (const [mode, says] of [
			["silent", /did not say that it checked the provisioning profile/],
			["old-line", /did not say that it checked the provisioning profile/],
			["hand-line", /did not say that it checked the provisioning profile/],
			["twice", /did not say that it checked the provisioning profile/],
			["trailing", /did not say that it checked the provisioning profile/],
			// #1148: zsh's =~ stops at a NUL, so the line, a NUL and more would match.
			["nul", /printed a NUL byte, which its line never holds/],
			["failing", /is not one it may be signed with/],
			["old", /Node 26 or later/],
		] as const) {
			const refused = signThrough(mode);
			assert.equal(refused.status, 1, `${mode}: ${refused.stdout}${refused.stderr}`);
			assert.match(refused.stderr, says, mode);
			assert.ok(!refused.signedWithEntitlements && !refused.embedded, `${mode}: remote-helper.sh embedded the profile or signed with it though its check did not say it passed`);
			const said = `${refused.stdout}${refused.stderr}`;
			assert.ok(!said.includes(TEAM) && !/<plist|<dict|<key>/.test(said) && !said.includes("2044-11-26"), `${mode}: the refusal prints the team, the profile or what the tool said: ${said}`);
			if (mode === "old") assert.equal(refused.calls, "", "a Node older than the repository's is refused before anything is signed");
			else {
				assert.ok(refused.given !== null, `${mode}: the stand-in check was not run`);
				assert.ok(!existsSync(refused.given.slice(4)), `${mode}: remote-helper.sh left its temporary folder behind`);
			}
		}
		// The original rewritten once it is checked: the bytes embedded are the ones checked, from a copy in a folder of
		// the script's own (mode 700, gone once it has finished), not the original read again.
		const rewritten = signThrough("rewrite");
		assert.equal(rewritten.status, 0, rewritten.stderr);
		assert.equal(readFileSync(original, "utf8"), "not the profile that was checked", "the stand-in did not rewrite the original");
		assert.ok(rewritten.embedded && readFileSync(embedded).equals(goodProfile), "the profile embedded is not the one checked");
		assert.match(rewritten.given ?? "", /^700 \//, "the profile checked is not in a folder of mode 700");
		assert.ok(!rewritten.given!.slice(4).startsWith(scratch) && !existsSync(rewritten.given!.slice(4)), "the profile checked is the original's folder, or its folder is left behind");
		console.log("ok  remote-helper.sh goes on only on the check's own line and exit 0: a check that prints nothing and exits 0 (a Node that runs no module's main part), another line, the line twice, with more or with a NUL and more, and a Node older than 26 are refusals before anything is embedded or signed; the profile checked is a copy of its own, which is what is embedded, the original rewritten after the check notwithstanding");

		// #1148: a signal ends the script with its folder removed and the status the signal would give. zsh runs no EXIT
		// trap for a signal, so without traps of their own the copy of the profile stayed behind. The stand-in check waits,
		// as a slow one would, while the script is sent the signal. #1168: and a signal while mktemp makes that folder, before
		// the script has its name, which a stand-in mktemp holds open until it is told to go on: zsh then ended inside the
		// command substitution and left the folder behind, empty.
		const mktempStandIn = join(scratch, "stand-in-mktemp");
		mkdirSync(mktempStandIn);
		writeFileSync(
			join(mktempStandIn, "mktemp"),
			`#!/bin/sh
folder="$(/usr/bin/mktemp "$@")" || exit
echo "$folder" > '${mktempStandIn}/made'
echo "$folder"
exec >&-
end=$(($(/bin/date +%s) + 120))
while [ ! -e '${mktempStandIn}/go' ] && [ -d '${mktempStandIn}' ] && [ "$(/bin/date +%s)" -lt "$end" ]; do sleep 0.1; done
`,
			{ mode: 0o755 },
		);
		const withMktemp = { ...env, PATH: `${mktempStandIn}:${env.PATH}` };
		/** Sends the signal once `ready` names a file that exists, and gives what the script left: the folder `folder()`
		 * names, and how it ended. Whatever happens, the script and the stand-ins it started are stopped before it returns. */
		const signalled = async (signal: NodeJS.Signals, environment: NodeJS.ProcessEnv, ready: string, folder: () => string, afterSignal = () => {}) => {
			// A pid read below is one written during this try, never an earlier try's, whose process is gone and its id free.
			rmSync(join(nodeStandIn, "pid"), { force: true });
			rmSync(join(nodeStandIn, "go"), { force: true });
			putHelperBack(goodProfile);
			const child = spawn(remoteHelper, ["sign", copy, `Developer ID Application: Made Up (${TEAM})`, original], { env: environment, stdio: "ignore" });
			const ended = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
			try {
				// A hang guard, not a measure.
				const giveUp = Date.now() + 120_000;
				while (!existsSync(ready) && child.exitCode === null && Date.now() < giveUp) await new Promise((wake) => setTimeout(wake, 50));
				assert.ok(existsSync(ready), `${signal}: the stand-in never started`);
				const left = folder();
				assert.ok(existsSync(left), `${signal}: the folder is not where the stand-in says`);
				child.kill(signal);
				afterSignal();
				const [code, killedBy] = await ended;
				return { left, code, killedBy };
			} finally {
				// The stand-in check's wait and the stand-in mktemp's end with the test, whatever failed first: by the pid below
				// if the check wrote it in time, by `go` if it writes it later.
				writeFileSync(join(nodeStandIn, "go"), "");
				writeFileSync(join(mktempStandIn, "go"), "");
				const pid = existsSync(join(nodeStandIn, "pid")) ? Number(readFileSync(join(nodeStandIn, "pid"), "utf8").trim()) : 0;
				// An empty or unreadable file must not become process.kill(0), which is the test's whole process group.
				if (Number.isSafeInteger(pid) && pid > 1) {
					try {
						process.kill(pid, "SIGKILL");
					} catch {}
				}
				// Killed once, and never again: its id is free from now on.
				rmSync(join(nodeStandIn, "pid"), { force: true });
				if (child.exitCode === null && child.signalCode === null) {
					child.kill("SIGKILL");
					await ended;
				}
			}
		};
		for (const [signal, status] of [["SIGTERM", 143], ["SIGINT", 130], ["SIGHUP", 129]] as const) {
			writeFileSync(join(nodeStandIn, "mode"), "hang");
			for (const file of ["given", "pid"]) rmSync(join(nodeStandIn, file), { force: true });
			const { left, code, killedBy } = await signalled(signal, withNode, join(nodeStandIn, "pid"), () => join(readFileSync(join(nodeStandIn, "given"), "utf8").trim().slice(4), "profile"));
			assert.ok(!existsSync(dirname(left)), `${signal}: remote-helper.sh left its temporary folder, with the profile's copy, behind`);
			assert.equal(code, status, `${signal}: remote-helper.sh ended with ${code ?? killedBy}, not ${status}`);
			assert.ok(!existsSync(embedded), `${signal}: the profile was embedded`);
			assert.ok(!existsSync(join(nodeStandIn, "pid")), `${signal}: the stand-in's pid, killed already, is left for a later try to kill again`);

			for (const file of ["made", "go"]) rmSync(join(mktempStandIn, file), { force: true });
			const early = await signalled(signal, withMktemp, join(mktempStandIn, "made"), () => readFileSync(join(mktempStandIn, "made"), "utf8").trim(), () => writeFileSync(join(mktempStandIn, "go"), ""));
			assert.ok(!existsSync(early.left), `${signal} while mktemp runs: remote-helper.sh left its temporary folder behind`);
			assert.equal(early.code, status, `${signal} while mktemp runs: remote-helper.sh ended with ${early.code ?? early.killedBy}, not ${status}`);
			assert.ok(!existsSync(join(standIn, "calls")) && !existsSync(embedded), `${signal} while mktemp runs: remote-helper.sh went on to sign`);
		}
		console.log("ok  remote-helper.sh sent TERM, INT or HUP while the check runs, or while mktemp makes its temporary folder, removes that folder and ends with 143, 130 or 129, signing nothing after it");

		rmSync(join(standIn, "certificate"));
		const noCertificate = signWith(madeUpProfile(certificate));
		assert.equal(noCertificate.status, 1);
		assert.match(noCertificate.stderr, /the certificate the signing identity signs with could not be read/);
		assert.ok(!noCertificate.signedWithEntitlements && !noCertificate.embedded);
		console.log("ok  remote-helper.sh refuses a certificate it cannot read before it embeds the profile or signs with it");
	}

	// ---- What only a development build may name (#1168), in the app's executable as built and with each name put in

	{
		const executable = readFileSync(join(app, "Contents/MacOS/pi2"));
		assert.deepEqual(namedIn(executable, DEVELOPMENT_ONLY), [], "the app's executable as built names what only a development build may");
		const code = arm64Code(executable)[0]!;
		/** The executable with `name` in its code: as the two words of a small string, built as the compiler builds them,
		 * for one of 15 bytes or fewer, which Swift keeps nowhere as text; as its text for a longer one. */
		const naming = (name: string, words: "both" | "second" = "both") => {
			const changed = Buffer.from(executable);
			if (Buffer.byteLength(name) > 15) Buffer.from(name).copy(changed, code.offset);
			else {
				const [first, second] = smallStringWords(name);
				Buffer.concat([...(words === "second" ? [] : [movesOf(first, 0)]), movesOf(second, 1)]).copy(changed, code.offset);
			}
			return changed;
		};
		for (const name of DEVELOPMENT_ONLY) {
			assert.deepEqual(namedIn(naming(name), DEVELOPMENT_ONLY), [name], `${name} put in the app's code is not found, or another is`);
			if (Buffer.byteLength(name) <= 15) {
				assert.ok(!naming(name).includes(name), `${name}: its small string's words hold its text`);
				// The second word is only the length, the same for every small string as long.
				assert.deepEqual(namedIn(naming(name, "second"), DEVELOPMENT_ONLY), [], `${name}: its length's word alone is taken for it`);
			}
		}
		assert.deepEqual(namedIn(Buffer.from("#!/bin/sh\n# PI2_DRAW_WHEN_HIDDEN\n"), ["PI2_DRAW_WHEN_HIDDEN"]), ["PI2_DRAW_WHEN_HIDDEN"], "a long name is found as text in any file");
		assert.throws(() => namedIn(Buffer.from("#!/bin/sh\n"), ["PI2_MENU"]), /not a 64-bit Mach-O/, "a file whose code cannot be read passes for one that names nothing short");
		console.log(`ok  the app's executable names none of the ${DEVELOPMENT_ONLY.length} names only a development build may, and each put in its code is found: one of 15 bytes or fewer as the instructions that build its small string, which hold no text of it, and not by its length's word alone`);
	}

	// ---- Through the whole check, on copies of the build

	{
		// #1168: a release executable whose code builds relay-sample, the Devices page's development-only preference.
		const copy = join(scratch, "development-name.app");
		execFileSync("/usr/bin/ditto", [app, copy]);
		const executable = join(copy, "Contents/MacOS/pi2");
		const changed = readFileSync(executable);
		const [first, second] = smallStringWords("relay-sample");
		Buffer.concat([movesOf(first, 0), movesOf(second, 1)]).copy(changed, arm64Code(changed)[0]!.offset);
		writeFileSync(executable, changed);
		execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", copy], { stdio: "pipe" });
		const result = spawnSync(process.execPath, [check, copy], { encoding: "utf8", timeout: 10 * 60_000 });
		assert.ifError(result.error);
		const output = result.stdout + result.stderr;
		assert.equal(result.status, 1, output);
		assert.match(output, /The app's executable names relay-sample, which only a development build may read/, output);
		console.log("ok  an executable whose code builds relay-sample, a string too short to be kept as text, is rejected");
	}

	for (const fault of ["missing-module", "wrong-build"]) {
		const copy = join(scratch, `${fault}.app`);
		execFileSync("/usr/bin/ditto", [app, copy]);
		const src = join(copy, "Contents/Resources/engine/src");
		if (fault === "missing-module") rmSync(join(src, "socket.ts"));
		else {
			const main = join(src, "main.ts");
			const original = readFileSync(main, "utf8");
			// The app's answer to engine.info (a device's leaves out the path, #673).
			const changed = original.replace("{ build, main: engineMain,", '{ build: "wrong-build", main: engineMain,');
			assert.notEqual(changed, original, "the negative control must change engine.info");
			writeFileSync(main, changed);
		}
		// Keep the resource seal valid: this must fail the engine check, not just codesign verification.
		execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", copy], { stdio: "pipe" });
		const result = spawnSync(process.execPath, [check, copy], { encoding: "utf8", timeout: 10 * 60_000 });
		assert.ifError(result.error);
		const output = result.stdout + result.stderr;
		assert.equal(result.status, 1, output);
		assert.match(output, /its code signature holds/, output);
		assert.match(output, fault === "missing-module" ? /ERR_MODULE_NOT_FOUND/ : /The engine says it is build wrong-build/, output);
		console.log(`ok  ${fault} is rejected after verifying the signature`);
	}
	// pi² Remote (#675): what app/remote-helper.sh must not give it, each in a copy signed again ad hoc so that only the
	// helper's check can refuse it. A team of its own other than the app's needs two Developer IDs, and is not tried.
	const helper = (copy: string) => join(copy, "Contents/Helpers/pi² Remote.app");
	const entitlements = join(scratch, "dyld.entitlements");
	writeFileSync(entitlements, '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>com.apple.security.cs.allow-dyld-environment-variables</key><true/></dict></plist>\n');
	const helperFaults: [string, (copy: string) => void, RegExp][] = [
		["no-helper", (copy) => rmSync(join(copy, "Contents/Helpers"), { recursive: true }), /has no pi² Remote/],
		["helper-entitlement", (copy) => execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", "--entitlements", entitlements, helper(copy)], { stdio: "pipe" }), /has entitlements \(com\.apple\.security\.cs\.allow-dyld-environment-variables\), but the app is signed by no team/],
		// #1105: what a signed release's helper has, in a build signed by no team.
		[
			"helper-keychain-no-team",
			(copy) => {
				writeFileSync(join(helper(copy), "Contents/embedded.provisionprofile"), madeUpProfile(Buffer.from("made up")));
				execFileSync("/usr/bin/codesign", ["--force", "--options", "runtime", "--sign", "-", "--entitlements", join(scratch, "written.entitlements"), helper(copy)], { stdio: "pipe" });
			},
			/has entitlements \(com\.apple\.application-identifier, com\.apple\.developer\.team-identifier, keychain-access-groups\), but the app is signed by no team/,
		],
		[
			"helper-profile-no-team",
			(copy) => {
				writeFileSync(join(helper(copy), "Contents/embedded.provisionprofile"), madeUpProfile(Buffer.from("made up")));
				execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", helper(copy)], { stdio: "pipe" });
			},
			/carries a provisioning profile, but the app is signed by no team/,
		],
		["engine-team-no-team", (copy) => writeFileSync(join(copy, "Contents/Resources/engine/TEAM"), `${TEAM}\n`), /The engine has a TEAM file, but the app is signed by no team/],
		[
			"helper-killed",
			(copy) => {
				// A stand-in for a helper macOS kills as it starts, as it does one whose signature, entitlements or profile it
				// refuses (a real helper ad hoc with keychain-access-groups is killed so; the static checks refuse it first).
				writeFileSync(join(helper(copy), "Contents/MacOS/pi² Remote"), "#!/bin/sh\n# _SecItemCopyMatching\nkill -KILL $$\n", { mode: 0o755 });
				execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", helper(copy)], { stdio: "pipe" });
			},
			/macOS stopped pi² Remote as it started \(SIGKILL\)/,
		],
		[
			"helper-not-refusing",
			(copy) => {
				writeFileSync(join(helper(copy), "Contents/MacOS/pi² Remote"), "#!/bin/sh\n# _SecItemCopyMatching\nexit 0\n", { mode: 0o755 });
				execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", helper(copy)], { stdio: "pipe" });
			},
			/started with no engine, exited with 0, not 78/,
		],
		[
			"helper-development",
			(copy) => {
				// A stand-in for a development build of the helper: an executable naming its key file.
				writeFileSync(join(helper(copy), "Contents/MacOS/pi² Remote"), "#!/bin/sh\n# remote-keys.json\nexit 78\n", { mode: 0o755 });
				execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", helper(copy)], { stdio: "pipe" });
			},
			/names remote-keys\.json, which only a development build has/,
		],
		["helper-runtime", () => {}, /does not have the hardened runtime, which the app has/],
	];
	for (const [fault, change, says] of helperFaults) {
		const copy = join(scratch, `${fault}.app`);
		execFileSync("/usr/bin/ditto", [app, copy]);
		change(copy);
		// The app signed again over the changed helper; for helper-runtime, the app with the hardened runtime and the helper without.
		execFileSync("/usr/bin/codesign", ["--force", ...(fault === "helper-runtime" ? ["--options", "runtime"] : []), "--sign", "-", copy], { stdio: "pipe" });
		const result = spawnSync(process.execPath, [check, copy], { encoding: "utf8", timeout: 10 * 60_000 });
		assert.ifError(result.error);
		const output = result.stdout + result.stderr;
		assert.equal(result.status, 1, output);
		assert.match(output, /its code signature holds/, output);
		assert.match(output, says, output);
		console.log(`ok  ${fault} is refused by the check of pi² Remote`);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
