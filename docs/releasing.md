# Releasing

How pi² is built for download, how installed copies update, and what has to be set up once before the first release.

## What a release is

Pushing a tag such as `v0.7.0` runs [.github/workflows/release.yml](../.github/workflows/release.yml). It tests the engine, builds a self-contained app, signs it with a Developer ID, has Apple notarize it, packages and starts it, and makes a **draft** GitHub release with three files:

| File | For |
|---|---|
| `pi2-<version>.dmg` | People downloading pi². The app beside a link to Applications; signed, notarized and stapled. |
| `pi2-<version>.zip` | Copies already installed. Sparkle downloads this to update them. |
| `appcast.xml` | The update feed: the newest version, its notes from the changelog, and a signature over the zip. The feed itself is signed too. |

The workflow has three jobs, so that each holds only what it needs:

1. **Check the tag and test the engine**: the checks under [Making a release](#making-a-release), and the engine's `npm ci`, type-check and tests. It holds no secret, so no package's install script runs where the keys are.
2. **Build, sign and notarize the release**, in the `release` environment, with its secrets: `app/build.sh release` (which installs the engine it bundles without install scripts), `app/release.sh`, Gatekeeper's and the stapler's checks, then, with the signing keychain and the notary key already removed, `app/check-release-build.mts` on the zip and the disk image, which starts the packaged app and its engine. Its token can only read. It hands the four files `release.sh` made to the next job as an artifact.
3. **Draft the GitHub release**: the only job whose token can write, with no secret; it checks out nothing and runs only GitHub's `download-artifact` and `gh`. It makes the draft, then deletes the artifact. Until then, for a few minutes, anyone signed in to GitHub could download the build from the run's page; if the deletion fails, the run says so in a warning and the artifact expires a day after the build.

Nothing reaches installed copies until you publish the draft. Installed copies read the feed at `https://github.com/KellamA/pi2/releases/latest/download/appcast.xml`, which GitHub serves from the newest **published** release, so drafts and pre-releases are never offered as updates.

Builds are for Apple silicon only: the Node copied into the app is the runner's arm64 build.

## Release builds and development builds

`./app/build.sh release`, which the workflow runs, makes the build that is released. `./app/build.sh` alone makes a development build, which is kept apart from an installed release so that trying one never touches the installed copy's data ([development.md](development.md#build-and-run)):

| | Release build | Development build |
|---|---|---|
| Bundle | `app/build/pi².app` | `app/build/pi² dev.app` |
| Bundle id and name | `dev.pi2.app`, "pi²" | `dev.pi2.app.dev`, "pi² dev" |
| Engine and Node | inside the app | the checkout's `engine/src` and the Node on the `PATH` |
| Data folder | `~/Library/Application Support/pi2`, unless `PI2_HOME` names another | `~/Library/Application Support/pi2-dev`, unless `PI2_HOME` names another; never the release's |
| Keychain service | `dev.pi2.credentials`, unless `PI2_KEYCHAIN_SERVICE` names another | `dev.pi2.credentials.dev`, unless `PI2_KEYCHAIN_SERVICE` names another; never the release's |
| Login item | can be turned on in Settings, on the usual data folder | never |
| Updates | with `SPARKLE_PUBLIC_KEY`, from the feed | never |
| `engine.info` check | replaces an engine from another build | leaves it running, noted in `app.log` |

`./app/build.sh optimised` makes a development build with Swift's release configuration (`-O`), for checking optimisation-only problems without losing `PI2_SHOW`, hidden drawing, window placement or isolation. It is not a release candidate: it still runs the engine from the checkout. Those development affordances use the compile-time condition `PI2_DEVELOPMENT` (defined for debug builds in `Package.swift`, passed explicitly by the script for optimised development builds). A release build never defines it, so there is no environment switch a person could be tricked into setting to enable them. `app/check-release-build.mts`, which CI runs on a release build of every change and the release workflow on what it publishes, fails if the app's executable so much as names one of the variables or preferences those affordances read (`PI2_SHOW`, `PI2_MENU`, `PI2_APPEARANCE`, the window variables, and the Devices page's stand-ins `relay-sample` and `push-clock`; the list is `DEVELOPMENT_ONLY` in `app/release-executable.mts`), or if pi² Remote's names one of a development build's strings ([pi2-remote.md](pi2-remote.md#packaging-and-signing)). It fails too if the executable does **not** name Settings › Devices and the `devices.*` requests the page makes: a release build has the Devices tab, behind the iPhone preview, the device line in the menu bar item and the sidebar, and the app's asking for the `devices` event, as a development build does (#1158; from #679 until then they were inside the same condition). Swift keeps a string of 15 bytes or fewer, such as `PI2_MENU` or `relay-sample`, not as text but as two words its code puts in registers, so a name that short is looked for both as text and as the arm64 instructions that build it (#1168). What the page must have is looked for as text alone: the requests are written whole, each longer than 15 bytes, and `DevicesSettings`, `PairingSheet` and `DevicesAttachedLine` are type names, which Swift writes as text in the types' metadata whatever their length.

The app tells which it is by whether it carries its own engine (`DevelopmentBuild.swift`), not by how it was compiled. A development build's data folder and Keychain service follow its bundle id, so a test copy given `dev.pi2.app.test-7` uses `pi2-test-7` and `dev.pi2.credentials.test-7`.

## Setting up, once

### 1. A Developer ID

1. Join the Apple Developer Program.
2. In Xcode › Settings › Accounts, or at developer.apple.com, make a **Developer ID Application** certificate.
3. In Keychain Access, export it with its private key as a `.p12` file with a password.

The certificate carries the account holder's name, and anyone can read it from the app's signature. An organization account shows the organization's name instead.

### 2. A notarization key

In App Store Connect › Users and Access › Integrations › App Store Connect API, make a key with the Developer role. Download the `.p8` file (it can only be downloaded once) and note its Key ID and the Issuer ID.

### 3. An updates key

Sparkle checks every update against a key pair of its own, separate from Apple's. Build once so the tools are there, then:

```bash
cd app && swift package resolve && .build/artifacts/sparkle/Sparkle/bin/generate_keys
```

This keeps the private key in your login Keychain and prints the public key. Export the private key for CI:

```bash
app/.build/artifacts/sparkle/Sparkle/bin/generate_keys -x sparkle-private-key.txt
```

Keep a copy somewhere safe and delete the file once it is in GitHub. If the private key is lost, installed copies can never be updated again: they only accept updates signed with it. If it leaks, anyone who can serve a feed to your users can ship them an update.

### 4. GitHub

In the repository's Settings › Environments, make an environment called `release`. Limit it to tags matching `v*`, and add yourself as a required reviewer, so that each release run waits for your approval. Once the agents have an account of their own, which can push tags, that approval is what keeps these secrets yours ([relay.md, step 3](relay.md#3-the-environments)). Then add:

| Secret | Value |
|---|---|
| `DEVELOPER_ID_P12` | `base64 -i developer-id.p12` |
| `DEVELOPER_ID_P12_PASSWORD` | the `.p12` password |
| `SIGN_IDENTITY` | the certificate's full name, `Developer ID Application: … (TEAMID)` |
| `NOTARY_KEY_P8` | `base64 -i AuthKey_XXXX.p8` |
| `NOTARY_KEY_ID` | the key's ID |
| `NOTARY_ISSUER` | the issuer ID |
| `SPARKLE_PRIVATE_KEY` | the contents of `sparkle-private-key.txt` |
| `REMOTE_PROVISIONPROFILE` | `base64 -i <profile>.provisionprofile`: pi² Remote's Developer ID provisioning profile ([below](#pi-remotes-provisioning-profile)) |

| Variable | Value |
|---|---|
| `SPARKLE_PUBLIC_KEY` | the public key `generate_keys` printed |

## Making a release

1. Set the version in `app/VERSION`, then gather the entries waiting in `changelog.d` into its section of `CHANGELOG.md`:

   ```bash
   node app/changelog.mjs release 0.7.9
   ```

   This adds a `## 0.7.9` section below `## Unreleased`, with the entries under `### Added`, `### Changed`, `### Fixed` and `### For contributors`, in that order, and under each heading by issue number, and removes the entry files. It refuses, and changes nothing, when `app/VERSION` says another version, the section exists already, an entry is not well formed, an entry was written into Unreleased instead, or no entry is reader-facing. `--dry-run` prints the section without writing it. Reorder lines within a heading by hand if you like, then commit `CHANGELOG.md`, `app/VERSION` and the removed files. That version's reader-facing entries become the release notes and what the update window shows; `### For contributors` and its contents are left out. Do not edit already-published sections to tidy their notes.
2. Merge to `main`. The pull request runs `App (build)`: `app/VERSION` is one of the files that job's steps build and check with. A version with white space inside it is refused by CI's first job, which then runs every macOS job ([CI](development.md#ci)).
3. Tag the commit on `main` and push the tag:

   ```bash
   git tag v0.7.0 && git push origin v0.7.0
   ```

4. When the workflow finishes, open the draft release, download the disk image, and try it.
5. Publish the draft. Installed copies see the update the next time they check.

The workflow refuses a tag that does not match `app/VERSION`, a commit that is not on `main`, and a version with no changelog section. The build number is the number of commits on `main`, which is what Sparkle compares, so it only goes up as long as releases come from `main`. These checks and the engine's tests run first, in a job of their own; the `release` environment's approval, if you ask for one, is asked for only once they pass, before anything is built or signed.

If no runner takes a job in time, GitHub cancels it before it starts, and it is run again by itself, as CI's jobs are ([CI](development.md#ci)). Nothing of that job has been built, signed or drafted by then, so running it again is safe. If only the draft fails, **Re-run failed jobs** drafts again from the same build, as long as it is within a day of it; after that the artifact has expired, and **Re-run all jobs** builds it again from the same commit.

## pi² Remote's provisioning profile

pi² Remote, the helper inside the app that holds the Mac's keys for a paired iPhone ([pi2-remote.md](pi2-remote.md#packaging-and-signing)), keeps them in the data-protection Keychain under an access group of its own. On macOS that group is a restricted entitlement, which only a provisioning profile embedded in the helper can authorise: claimed without one, macOS kills the helper as it starts, and with neither, the Keychain refuses it and the helper stops rather than keep its keys anywhere else.[^restricted] So every signed release carries a **Developer ID provisioning profile** for `dev.pi2.app.remote` in `pi² Remote.app/Contents/embedded.provisionprofile`, and `app/build.sh` refuses to sign a release without one. The profile is no key: it holds no private key, and every copy of the app carries it. It reaches the release job only from the `release` environment all the same, as the certificate does, and is never in this repository.

The same release writes the team it signs with into the engine it bundles, which checks a phone's App Attest against it ([pi2-remote.md](pi2-remote.md#packaging-and-signing)): so pi² for iPhone must be of the same team as the Developer ID the Mac app is signed with.

### Making it, once

1. **The App ID** `dev.pi2.app.remote`, registered as the [table of identifiers](#the-identifiers-and-what-each-one-is) says. Keychain Sharing needs nothing turned on for it.
2. **The profile.** [Certificates, Identifiers & Profiles](https://developer.apple.com/account/resources) → **Profiles** → **+** → under **Distribution**, **Developer ID** → **Continue**; the type **Mac** (not Mac Catalyst); the App ID `dev.pi2.app.remote` (not a wildcard) → **Continue**; the **Developer ID Application** certificate the release signs with, the one in `DEVELOPER_ID_P12` that `SIGN_IDENTITY` names → **Continue**; a name of plain letters, such as `pi2 Remote Developer ID` → **Generate** → **Download**. It is a `.provisionprofile` file.[^devidprofile]
3. **Look at it** before it goes in, from a checkout:

   ```bash
   node app/remote-helper-signing.mts profile ~/Downloads/pi2_Remote_Developer_ID.provisionprofile
   ```

   It says whether it is a Developer ID profile for `dev.pi2.app.remote`, for macOS alone, under the one team it names, that authorises pi² Remote's Keychain group, and until when, and prints no team id. A profile that passes prints one line beginning `Checked:`; anything else is not a pass, and no line at all is not one either, even with exit status 0: on Node 23.6 to 24.1, older than the Node 26 the repository builds with, the check never runs, and prints nothing and exits 0. With `--certificate developer-id.cer` (the certificate alone, exported from Keychain Access as a `.cer`) it says too whether the profile names that certificate. `build.sh` runs the same check, through `app/remote-helper.sh`, with the team and the certificate the build signs with, before it embeds the profile or signs anything with it, and the release check runs it again on the finished app. It reads what the file says, and cannot show that the file came from Apple: it does not verify the profile's signature (macOS does, when the helper starts). So download the profile yourself, from Apple's page in step 2, and never take one from anywhere else.
4. **Put it in the release environment**: the secret `REMOTE_PROVISIONPROFILE`, set to `base64 -i <file>.provisionprofile` (the table under [GitHub](#4-github)). The signing job alone (**Build, sign and notarize the release**) reads it: it writes it to `$RUNNER_TEMP/pi2-remote.provisionprofile` in its own step, right after the notary key's, gives that path to `build.sh` as `REMOTE_PROFILE`, and removes it with the notary key in **Remove the signing keychain**, which runs whether the job passed or not, once Gatekeeper's check is done and before the packaged app and its engine are started. A release run whose environment has no such secret stops there, before anything is built.

To sign a release on your own Mac, give `build.sh` the file as `REMOTE_PROFILE` ([below](#building-a-signed-copy-on-your-own-mac)).

### When it expires, and when the certificate changes

- **A Developer ID profile is valid for 18 years** from the day it is made, and Gatekeeper checks it at every launch of the code that carries it: once it has expired, that code no longer launches.[^expiry] Here that is pi² Remote, not the app. An installed copy whose helper carries an expired profile still opens and works on the Mac, but its pi² Remote cannot start, so no phone reaches it until an update carries a new profile. The release check refuses a profile that has expired; make the next one well before, and replace the secret.
- **A profile names the certificates it vouches for.** When the Developer ID Application certificate changes (it expires, or a new one is made), edit the profile at Apple to name the new certificate (**Profiles** → the profile → **Edit**), download it again and replace `REMOTE_PROVISIONPROFILE` with `DEVELOPER_ID_P12`, `DEVELOPER_ID_P12_PASSWORD` and `SIGN_IDENTITY`. The release check refuses a profile that does not name the certificate the helper is signed with. Copies already installed keep the profile they carry, with the certificate they were signed with, and go on working; a **revoked** certificate stops them, as it stops any app it signed.[^expiry]

### What only the first release with it shows

No agent signs with the owner's identity, so the signing was made and checked on builds signed ad hoc, with made-up teams and a made-up profile (#1105). These show for the first time in the first release that carries the profile:

- **The release run.** `build.sh`'s signing of the helper with the profile and its entitlements, which reads the signature back and stops on anything else; notarization of the app with it (a helper the notary service refused would fail the build with `notarytool`'s log); Gatekeeper's `spctl --assess` on the app and the disk image, as before; then, in the check of the update archive and of the disk image, the lines `pi² Remote is there, dev.pi2.app.remote, signed as the app is with the hardened runtime, with its Keychain group, App ID and team, and its Developer ID provisioning profile, which names its certificate and expires on …`, `macOS lets pi² Remote start, and with no engine it refuses at once: …` (macOS on the runner took the profile and the entitlements; it kills a helper whose profile it refuses, and the check then says so), and `the engine inside knows the team the app is signed by, from its TEAM file`. None of them names the team.
- **The installed app.** `codesign -d --entitlements - "/Applications/pi².app/Contents/Helpers/pi² Remote.app"` lists the three entitlements, its Keychain group and App ID under the team and the team, and the profile is beside its `Info.plist`.
- **pi² Remote opening its Keychain** is seen only once it runs: pi² Remote runs, with the iPhone preview and remote access on in **Settings › Devices**, while a device is paired or a pairing is open. Then opening a pairing in **Settings › Devices** starts it: `remote.log` in pi²'s data folder says `pi² Remote started: a release build`, and no line after it says the keys could not be read; Keychain Access shows its items under the service `dev.pi2.remote`; the Devices page shows pi² Remote ready; and a phone that pairs shows that the engine checks App Attest against the right team (with a wrong one, every phone's claim is refused). If it stops at start, `remote.log` says why, and the system log's `taskgated-helper` and `amfid` lines say whether macOS refused the profile.

## The iPhone app and TestFlight

pi² for iPhone is given out to the owner alone, through TestFlight's internal testing, and built so that the App Store stays possible ([iphone.md](iphone.md#91-given-out-testflights-internal-testing), 9.1). It is a second distribution with a second version and its own builds: nothing here touches the Mac app's release, its version or its tags. **Every step below is the owner's.** No agent is given an Apple account, a signing certificate, a provisioning profile or an App Store Connect key, and no agent builds for a phone or uploads anything; the values the upload needs live where you keep them, never in this repository and never in the reach of a workflow run from a branch ([iphone.md](iphone.md#123-before-anything-is-built-the-repository-p0), 12.3). **And they are done as another macOS user, or on another Mac, than the one agents run commands as** — that is the stronger arrangement, and [`docs/relay.md` step 1](relay.md#1-the-agents-own-identity-on-github) asks for it for GitHub for the same reason. The owner has chosen otherwise for these keys (29 Nov 2026): they stay in the owner's own macOS user, in `~/.pi2-keys`, a folder of their own with mode 700 and files 600. What that leaves open: a program running as that user can read them — the API key can upload builds and change App Store Connect's details for the team's apps, the push key can push to `dev.pi2.ios`, and the Cloudflare token can deploy the relay. What stands against it: a project rule tells every agent never to read, list or use that folder or the variables it sets, and that only the owner runs the upload and the deploys ([docs/agents.md](agents.md#never)); the folder's mode keeps every other user of the Mac out; and the Cloudflare token has an end date. The upload runs as the owner, from the main checkout on `main`, with the values read from the owner's file in a subshell (step 1 of "Making a build and sending it").

### The identifiers, and what each one is

The five App IDs below are the ones the project builds; a build signs for the App ID its bundle identifier names, so they must be registered exactly ([iphone.md](iphone.md#91-given-out-testflights-internal-testing)). The four the app and its extensions need are in `iphone/pi2.xcodeproj`, and each one's capabilities are in the entitlements file beside its sources; `scripts/iphone-release` refuses to archive if any of them has been renamed or has lost its file. It asks Xcode what the Release configuration it archives would sign each target with (`xcodebuild -showBuildSettings`, with the archive's own scheme, version, build and team), and refuses unless, for each of the four (#1090):

- it is built for its App ID, with its own entitlements file and `Info.plist`, read from this checkout's `iphone/` (the project's folder, `SRCROOT` and `SOURCE_ROOT` all that folder, and neither file reached through a link), so that the files signed are the ones the script's checks of their contents read;
- it is signed by the team's automatic signing alone: no profile named, no other identity, no other signing flags;
- nothing else changes what is signed: no entitlements given in a setting (`CODE_SIGN_ENTITLEMENTS_CONTENTS`), Xcode's base entitlements not left out, the entitlements in the signature, no debugger's entitlement kept, no build step allowed to change the entitlements file, no `AppIdentifierPrefix` or `TeamIdentifierPrefix` of the project's own, and `Info.plist` not run through the preprocessor;
- it is for App Attest's production environment, and compiled without `DEBUG`;
- its `Info.plist` gets the export declaration from `iphone/Info.plist` alone: no `INFOPLIST_KEY_ITSAppUsesNonExemptEncryption` or `INFOPLIST_KEY_ITSEncryptionExportComplianceCode` setting, which Xcode would write over it (#1123).

It refuses too a project with any target besides those four and the unit tests, or a scheme that archives anything but the app. The Debug configuration is never what is checked: it is not what is uploaded. What Xcode's read of the settings leaves out, the script reads from the project file itself, and refuses (#1123): any setting made for one architecture, one build variant or one target triple only (`[arch=arm64]`, `[variant=normal]`, `[__normalized_unversioned_triple=…]`), or for any condition but an SDK's and a configuration's, the two the read is known to resolve; and any value that names the architecture or the target triple as a setting (`$(CURRENT_ARCH)`, `${arch}`, `$(CURRENT_SLICE_UNVERSIONED)`, `$(CURRENT_TARGET_TRIPLE)`, inside another reference too), which that read never resolves as an archive for arm64 does (#1167); and any reference written without brackets (`$NAME`, which Xcode still takes) or by a name built from parts (`$(CURRENT_$(X)ARCH)`, `$($(NAME))`, `$(PI2.$(NAME))`: any `$` before the name's `:` or closing bracket), whatever the name, since either could name the architecture or the triple where the scans above would not see it (#1181's security read, #1187); any reference to a setting that is neither one of the project's own, named `PI2_`, nor on the script's short list of Xcode's own that are the same for every architecture (`REFERABLE`: `$(inherited)`, `$(TARGET_NAME)`, `$(PROJECT_DIR)` and a few more), since Xcode derives many of its settings from the architecture or the triple through others (`$(SWIFT_TARGET_TRIPLE)`, `$(PER_ARCH_OBJECT_FILE_DIR)`, `$(CURRENT_VARIANT)`), and no list of those could be complete (#1187); and any reference to where the products are built (`$(BUILT_PRODUCTS_DIR)`, `$(BUNDLE_EXECUTABLE_FOLDER_PATH)`, `$(TEST_HOST)`) but in the unit tests' `TEST_HOST` and `BUNDLE_LOADER`, since that folder is not the same in Xcode's read as in the archive and Xcode's operators can compute with the difference (#1187's security read); a conditional form of a setting it checks (`[sdk=…]`, `[config=…]`), so that each is written once; a configuration file (`.xcconfig`) the project is based on or names, whose later edits would sit outside `iphone/pi2.xcodeproj/`; and `XCODE_XCCONFIG_FILE` in the environment, which would lay one over every target. The project has none of these.

Once the archive is made, and before anything is uploaded, it reads what each of the four bundles was signed with (`codesign -d --entitlements`) and refuses, leaving the archive for a look, unless each was signed with its own entitlements file's keys and values, with the team's prefix and the Release configuration's settings written in, and nothing more but what Xcode adds itself: the application identifier and the team, for the App ID and team given, and `get-task-allow`, which the export takes out (`aps-environment` is the profile's, development or production). Each bundle's built `Info.plist` must have the export declaration (`ITSAppUsesNonExemptEncryption`, `ITSEncryptionExportComplianceCode`) and the Keychain groups (`PI2KeychainOwnGroup`, `PI2KeychainAccessGroup`) as its reviewed `Info.plist` says, with the team's prefix written in, whatever wrote them there (#1167). Nor may the app hold any bundle but its three extensions: nothing else in `PlugIns/` or `Extensions/`, nothing in `Watch/` or `AppClips/`, and no `.app`, `.appex` or `.xpc` anywhere in it (#1167). That closes whatever gap is left between what Xcode said it would sign and what it signed. What the export then signs for distribution and uploads in the same step is not itself read: Xcode makes it from the archive just checked. Nothing the script runs, git and plutil as much as Xcode and codesign, is given `PI2_TEAM_ID`, the `PI2_ASC_*` values, or any `CLOUDFLARE_*` or `APNS_*` value in its environment: the script reads them on its first lines and takes them out of the environment before it runs anything, its own names for them are never exported, and the key goes to Xcode by its arguments alone, so a package's manifest or plugin, or a build script, never sees them (#1123, #1167).

`scripts/test-iphone-release` checks all this with stand-ins for Xcode and codesign; `scripts/test-iphone-release --real-xcode` checks the same cases against this Mac's own Xcode, which reads settings and signs nothing, and is worth running after an Xcode update. The project's folder, `iphone/pi2.xcodeproj/`, and any `.xcconfig` under `iphone/`, are owner's paths.

| App ID | What it is | Capabilities to turn on | Given by |
|---|---|---|---|
| `dev.pi2.ios` | pi² for iPhone | Push Notifications, App Attest, App Groups (`group.dev.pi2.ios`) | `iphone/pi2.entitlements` |
| `dev.pi2.ios.notifications` | the notification service extension, which opens a push that arrives while the phone is locked | App Groups (`group.dev.pi2.ios`) | `iphone/NotificationService/NotificationService.entitlements` |
| `dev.pi2.ios.widgets` | the widgets and the Live Activity | App Groups (`group.dev.pi2.ios`) | `iphone/Widgets/Widgets.entitlements` |
| `dev.pi2.ios.share` | the share sheet | App Groups (`group.dev.pi2.ios`) | `iphone/ShareExtension/ShareExtension.entitlements` |
| `dev.pi2.app.remote` | pi² Remote, the Mac app's helper (macOS) | Keychain Sharing (its own group) | `app/remote-helper.entitlements` |

The App Group is one group for the app and its three extensions: make it first, then give it to each App ID. Keychain Sharing is in no column of the table: the entitlement needs no capability turned on for any App ID — Apple's form has no box for it and nothing to configure for it — and is given by the entitlements file alone.[^keyshar] Its shared group is the same name, `group.dev.pi2.ios`: Apple files it under the team's prefix, which is why the entitlements say `$(AppIdentifierPrefix)group.dev.pi2.ios` and no team id is written in this repository. Only the record key and what the phone keeps of the Mac are kept there, so that a notification that arrives while the phone is locked can be opened; the phone's other keys stay in the app's own group, `$(AppIdentifierPrefix)dev.pi2.ios`, which the app's entitlements list first and the extension's do not list, so the extension cannot read them ([iphone.md](iphone.md#32-the-keys), 3.2). `scripts/iphone-release` refuses to archive unless the app's file lists exactly those two, its own first, the extension's the shared group alone, the widgets' and the share sheet's none, and both Info.plist files name the same groups (`PI2KeychainOwnGroup`, `PI2KeychainAccessGroup`).

**pi² Remote is signed with its profile** in every signed release (#1105): a Developer ID provisioning profile for `dev.pi2.app.remote`, made by hand at Apple, not by Xcode, which [pi² Remote's provisioning profile](#pi-remotes-provisioning-profile) says how to make, look at, put in the `release` environment and renew. Without it a signed release is refused before it is built.

The phone's icon is no asset to draw again by hand: when the Mac app's artwork changes, `app/make-icon.swift` makes the phone's icon again, drawn into the 1024-pixel PNG that `iphone/Assets.xcassets` keeps ([iphone-app.md](iphone-app.md#the-icon)).

### Setting it up, once

1. **The team id.** In [developer.apple.com](https://developer.apple.com/account) → **Membership**, the **Team ID**: ten capital letters or digits. That is `PI2_TEAM_ID` below.
2. **The App Group.** Certificates, Identifiers & Profiles → **Identifiers** → **App Groups** → **+**, a description of plain letters and digits — Apple's form refuses the app's `pi²` as a special character, so it reads `pi2 iPhone` — identifier `group.dev.pi2.ios`, **Continue**, **Register**.
3. **The four App IDs.** **Identifiers** → **+** → **App IDs** → **App**, one at a time, with the bundle identifier from the table above and a name of your own, then the **Capabilities** tab of each and the boxes that table names. For `dev.pi2.ios`, tick **Push Notifications** and **App Attest**, neither of which has anything to configure, and **App Groups**. Ticking that box is not enough: the group itself has to be chosen on each of the four identifiers' own pages — open the identifier → **App Groups** → **Configure** → tick `group.dev.pi2.ios` → **Continue** → **Save**.[^appgroups] Until then the profile Xcode makes for that App ID does not carry the group, and the archive stops with `Provisioning profile "iOS Team Provisioning Profile: dev.pi2.ios" doesn't match the entitlements file's value for the com.apple.security.application-groups entitlement`. An extension's App ID must begin with the app's, which is why they all begin `dev.pi2.ios`. Keychain Sharing needs nothing on the App ID at all: it is not among the App ID capabilities, and Apple's page for it describes it as a capability of the target alone, given by its entitlements file.[^keyshar]
4. **The certificates and profiles are Xcode's to make.** `scripts/iphone-release` signs with the team's automatic signing (`DEVELOPMENT_TEAM`, `-allowProvisioningUpdates`), so Xcode makes the cloud-managed distribution certificate and the four App Store profiles the first time it archives, from the App IDs above — each profile's capabilities the App ID's, App Group included, so the group chosen in step 3 needs nothing more at signing.[^autosign] Nothing to download by hand.
5. **The App Store Connect record.** [App Store Connect](https://appstoreconnect.apple.com) → **My Apps** → **+** → **New App**: platform **iOS**, name `pi²`, primary language, the bundle ID `dev.pi2.ios`, a SKU of your own (`pi2-ios`), and full access for yourself. After **Create**, App Store Connect answers **Your user access settings could not be saved** and that all users currently have access: that is what Full Access means, not a failure. **App Information → Test Information** can wait: internal testing needs none of it — Apple's help asks for Test Information when you distribute to external testers, for TestFlight App Review[^testinfo] — though the short description of what the app does (that it pairs with the Mac app, and that the Mac app does the work) and the address people write to are harmless to fill and show on the TestFlight screen. App Privacy and the listing wait for the App Store ([iphone.md](iphone.md#95-if-it-goes-to-the-app-store), 9.5).
6. **An App Store Connect API key, for the upload.** App Store Connect → **Users and Access** → **Integrations** (App Store Connect API) → **Team Keys** → **+**, a name, the **Admin** role, **Generate**, then **Download** — Apple lets you download the `.p8` once. Write down its **Key ID** and the **Issuer ID** shown above the list. Keep the file `chmod 600`, never in this repository, and in the keys folder `~/.pi2-keys`, with the rest of the Apple setup's keys (the note at the head of "The iPhone app and TestFlight" above says what that choice leaves open and what stands against it). What `scripts/iphone-release` checks is that no other user of the Mac can read it, which the folder's mode answers; a program running as the user that file belongs to reads it as that user does — an agent's shell included — and nothing in a script can tell your command from an agent's, so what keeps it from agents is the rule, not a mode. The role is **Admin**, not App Manager: the export signs with cloud-managed distribution certificates, which only an Admin key may use, so with an App Manager key it fails with `exportArchive Cloud signing permission error` and `No profiles for 'dev.pi2.ios…' were found`. The key can also make certificates and profiles for the team, since the script signs with `-allowProvisioningUpdates`. An Admin key can do more than that: it can add users with any role up to Admin and remove anyone but the Account Holder, so anyone who reads it could add themselves as an Admin, and that access outlives revoking the key; an App Manager key can add only Developer or Marketing users, and cannot sign for distribution either. So keep the key where the note at the head of this section says, and revoke it if it may have been read (**Team Keys** → the key → **Revoke**).
7. **The push key.** `docs/relay.md` [step 4](relay.md#4-the-push-key-apns): one topic-specific APNs key for `dev.pi2.ios` for each relay, given to that relay as Workers secrets. It is the relay's, not the app's: the phone's `aps-environment` comes from the profile. **It never goes to GitHub, and its `.p8` is kept in the keys folder `~/.pi2-keys` too**, as the API key above is: [12.3](iphone.md#123-before-anything-is-built-the-repository-p0) asks for both, and an APNs key can push to `dev.pi2.ios` with nothing else.
8. **The internal tester.** App Store Connect → **Users and Access** → yourself is a member of the team already; TestFlight → **Internal Testing** → **+** next to **Groups**, a name (`Owner`), and **+** next to **Testers** to add yourself. The form's **Enable automatic distribution** is ticked already, and the form gave no way to change it afterwards;[^autodist] with it on, builds are delivered to the group's members automatically — so step 4 of "Making a build and sending it" below, add the build to the internal group, happens by itself. Builds reach internal testers with no review by Apple, and each is testable for 90 days.

### Making a build and sending it

1. **The environment.** The values live in the owner's keys folder, in `~/.pi2-keys/iphone.env`, which sets `PI2_TEAM_ID` and the `PI2_ASC_*` values the script reads — the key's id, issuer and path — and prints none of them. The commands below read them in a subshell, set for that one command alone, from the main checkout on `main` of this repository, as the owner and never an agent:

   ```bash
   ( . ~/.pi2-keys/iphone.env && scripts/iphone-release --dry-run )
   ```

   A password manager that sets them for one command is better than exporting them into a shell's history: nothing in the repository, in a workflow or in a shell history should hold them.
2. **Look before you upload.** `scripts/iphone-release --dry-run` checks the project, the entitlements, the identifiers and what the Release configuration signs with (read from Xcode, which signs nothing to answer), the key file and the credentials, says what it would archive and upload, and stops before signing and uploading anything. It archives nothing, and it cannot upload.
3. **Upload.** From `main` in the main checkout, with the working tree committed (it refuses a dirty checkout, since a build nobody can trace is no use in TestFlight; `--allow-dirty` overrides it for a try of your own):

   ```bash
   ( . ~/.pi2-keys/iphone.env && scripts/iphone-release )
   ```

   **Version 0.2 was uploaded with this script** (1 Dec 2026). Which of its checks that upload ran with is not recorded here. What #1187 adds reads the checkout before anything is archived: every reference in the project file is named, where the products are built is named only in the unit tests' host, and the lowest build is read from the relay and the engine. So a dry run shows whether it takes the project as it is. Read what the script says after the archive: a refusal there uploads nothing and leaves the archive in `iphone/build/release` for a look.

   It archives the `pi2` scheme in the Release configuration for a phone, signs it with the team's automatic signing, checks what each bundle was signed with, and exports the archive straight up to App Store Connect with the API key. `--build` sets the build number and `--version` the version (the default is the project's `MARKETING_VERSION`). The build number's default is the UTC minute in two numbers, `YYYYMMDD.HHMM` with the minute written as a number (`20261202.1305`, and `20261202.5` at 00:05), since TestFlight refuses one it already has for that version, and it rises with the time. **The build number is what App Attest attests and what the phone names to the relay, the Mac and the engine**, so it must be one all of them read: one to three numbers of at most nine digits, with no leading zero, and no lower than the lowest build the relay and the engine take from a phone, which the script reads from this checkout as it runs: `MIN_BUILD_DEVICE` in `relay/wrangler.jsonc`, the highest of its environments, and `MINIMUM_PHONE_BUILD` in `engine/src/devices.ts`, both 1 today (#1187). It reads each in the one form they are written in, `"MIN_BUILD_DEVICE": "<build>"` at the start of a line and `export const MINIMUM_PHONE_BUILD = "<build>";`, and refuses, saying why, if either file has it in another as well. The script refuses any other before it archives, saying why, and `scripts/test-iphone-release` holds its rule to the relay's and the engine's (#1183). The first TestFlight builds (version 0.1, build `202612011814`) had a twelve-digit number, which none of them reads, and so could not pair. **A version's builds must rise**: no page of Apple's says App Store Connect takes a build below one the version already has, and its upload has long been known to refuse one ("must contain a higher version than that of the previously uploaded version"), so a new form of build number that compares lower (`20261202.1305` is below `202612011814`, number by number) needs a new version, which is why the project's version went from 0.1 to 0.2 with #1183. Raise `MARKETING_VERSION` in `iphone/pi2.xcodeproj` (both configurations of the project) for each version you give out. The archive stays in `iphone/build/release`, with the dSYMs Apple's processing may ask for; the export's options plist is made for that one run in a temporary folder, holds no secret, and is removed after it.
4. **Give it to the group.** App Store Connect → TestFlight: the build is **Processing** for a few minutes, then appears on the app's page, with no question about encryption because `iphone/Info.plist` sets `ITSAppUsesNonExemptEncryption` to `false` ([9.5](iphone.md#95-if-it-goes-to-the-app-store), item 6). With automatic distribution on (step 8), the group has it already; TestFlight on your phone offers it.

   A build the upload accepted can still be refused in processing, and then never appears in TestFlight: `scripts/iphone-release` has ended without an error by then. Apple says why in an email to the account ("We identified one or more issues with a recent delivery for your app"), and the app's build upload page in App Store Connect shows the upload as failed with the same message. The first build (0.1, 1 Dec 2026) went that way with `90626: Invalid Siri Support. App Intent description "…" cannot contain "mac"`: Apple refuses some of its own names in what Siri reads of an intent (its title, description, parameters and App Shortcut phrases), and `IntentsTests` now checks those for the words it is known or likely to refuse (#1149). Fix what it names and upload again with a new build number.

**Encryption is your answer to give.** The app declares its encryption exempt: `ITSAppUsesNonExemptEncryption` is `false` in `iphone/Info.plist`, because every cryptographic operation it relies on is done by the operating system's own code, and this repository's code only puts those calls together. It implements no cipher, hash, curve, signature or MAC itself, and it links no other cryptography library. The whole of it:

**What the app calls, from the operating system.**

- CryptoKit's Curve25519 key agreement; P-256 ECDSA signatures, with the device key and the Face ID key held in the Secure Enclave on a phone (`SecureEnclave.P256.Signing.PrivateKey`, in `iphone/Sources/Keys/PhoneKeys.swift` and `FaceIDCheck.swift`); P-256 key agreement; ChaCha20-Poly1305; AES-256-GCM (the store on disk, `StoreSeal.swift`, and HPKE's cipher); SHA-256; HMAC-SHA256; HKDF-SHA256; HPKE, RFC 9180's authenticated mode, `P256_SHA256_AES_GCM_256` (`Sealing.swift`).
- Keys and random bytes from the system's generator: `SymmetricKey(size:)` for the store's cache key (`PhoneKeys.swift`) and for random bytes (`Bytes.swift`), and `SecRandomCopyBytes` for an outbox item's id, with Swift's system random number generator as its fallback (`OutboxItem.swift`).
- App Attest, through `DCAppAttestService` (`iphone/Sources/Keys/AppAttest.swift`).
- The relay connection's TLS, which is `URLSessionWebSocketTask`'s (`RemoteKit/Relay/RelayTransport.swift`).
- The Keychain (the Security framework), which keeps the keys and secrets that are not in the Secure Enclave under its access classes, the store's cache key readable only under Face ID (`iphone/Sources/Keys/KeyItems.swift`, `iphone/Sources/Push/PushKeychain.swift`); and iOS Data Protection, the protection class given to every file the app and its extensions write (`Store/StoreFolder.swift`, `Push/PushInbox.swift`, `Push/PushSeen.swift`, `App/ProjectActivityFollowing.swift`, `iphone/Widgets/Shared/WidgetsFile.swift`, `iphone/ShareExtension/Shared/ShareDrop.swift`).

**What this repository's own code makes by putting those calls together.**

- The Noise handshake as its specification writes it, the hash chain and the nonce layout included (`RemoteKit/Noise.swift`).
- Noise's key derivation, HKDF (RFC 5869), through CryptoKit's own HKDF once [#1120](https://github.com/KellamA/pi2/issues/1120) is merged and until then written as calls of CryptoKit's HMAC-SHA256 (`RemoteKit/Noise.swift`).
- Signed statements: a JSON text this code writes, signed over its exact bytes with P-256 ECDSA by the Mac's identity key or the phone's device key, and a request signed again by the presence key (`RemoteKit/Signing.swift`, and the statements in `ControlLines.swift`, `Sealing.swift`, `Pushes.swift` and `Relay/RelayLeave.swift`).
- Sealed items: a signed statement sealed with HPKE for its one reader, under an `info` this code builds from a label, the pairing, the reader and the item's id (`RemoteKit/Sealing.swift`, `RemoteKit/Pushes.swift`).
- The relay's join token and the six digits the phone shows, labelled HMAC-SHA256 values of the pairing secret, and the SHA-256 of the join token that the relay keeps (`RemoteKit/Pairing.swift`).
- The home tag: its key is SHA-256 of a label, the home key and the pairing id, and the tag is HMAC-SHA256 of the UTC day under that key (`RemoteKit/HomeTag.swift`).
- The push collapse id, an HMAC-SHA256 under a key from CryptoKit's HKDF (`RemoteKit/Pushes.swift`).
- The App Attest client-data hashes, SHA-256 of a challenge, a key and a binding (`RemoteKit/Pairing.swift`, `iphone/Sources/Keys/PhoneKeys.swift`).
- A constant-time comparison of bytes, for values that must not differ in how long they take to compare (`RemoteKit/Bytes.swift`).

Left out as not cryptographic: a SHA-256 of a folder's path that names the Mac's engine socket (`EngineKit/EngineSocket.swift`, which the phone never opens), the random jitter of two reconnection back-offs, UUIDs used as ids, and the ids the phone's demo makes up.

App Store Connect asks for encryption documentation only for proprietary algorithms, or for standard ones used instead of or in addition to the encryption within Apple's operating system, and neither applies ([9.5](iphone.md#95-if-it-goes-to-the-app-store), item 6). A yearly self-classification report to the US government may still be due for exempt encryption, as Apple's page says. A build that says `true` and names no `ITSEncryptionExportComplianceCode` is refused at the upload: the third one (1 Dec 2026) ended with `error: exportArchive Invalid Export Compliance Code. The export compliance key value [] in the app's Info.plist doesn't match the key value of the app's export compliance documentation`, so `scripts/iphone-release` refuses such a build before it archives. If you judge the use non-exempt instead, upload the documentation in App Store Connect (**App Information → App Encryption Documentation**), wait for it to be reviewed, set `ITSEncryptionExportComplianceCode` to the code it gives, and set `ITSAppUsesNonExemptEncryption` back to `true`.

**Before anyone else tests it.** Nothing puts a build in front of anyone but you yet, and [iphone.md 9.3](iphone.md#93-nothing-app-review-refuses-on-sight) wants a link to a privacy policy and a way to reach pi² **in the app's settings from the first TestFlight build**, so that nothing is added at the end. The Settings screen is P28's and has no row for either yet ([#1072](https://github.com/KellamA/pi2/issues/1072) is the row; #682's report to the orchestrator says why it was left out of it), so the first build, given to you alone, waits for that row or for your decision that it does not. External testing, a public link and the App Store each add what [iphone.md](iphone.md#91-given-out-testflights-internal-testing) 9.1 and [9.5](iphone.md#95-if-it-goes-to-the-app-store) list.

## Previewing the notes without releasing

```bash
node app/changelog.mjs notes 0.7.9
node app/release-notes.mjs 0.7.6
node --test app/test-release-notes.mjs
```

The first shows the notes the entries in `changelog.d` would make for the next version, here 0.7.9, without changing anything; the second those of a version already in `CHANGELOG.md`. Both use the extractor `app/release.sh` uses. `release.sh` uses it to write `notes.md`, then takes the feed's description from that file, so neither destination includes For contributors. Relative `docs/` links become links to that version's tag. A missing or duplicate version section, or one with no reader-facing notes, fails before packaging. The tests run in ordinary CI, cover the heading at the end and in the middle, and keep the published 0.7.5 and 0.7.6 notes byte-for-byte unchanged. Their old contributor-only entries have not been moved retroactively. The same tests check that every file in `changelog.d` is well formed, and that gathering 0.7.8's entries from files of their own makes its published section byte for byte.

## Checking the packaged build without releasing

```bash
./app/build.sh release
node app/check-release-build.mts "app/build/pi².app"
```

This does not tag, publish, draft or use release secrets. Without `SIGN_IDENTITY`, the build is signed ad hoc. The check starts **the Node and engine inside the app**, from `/` with macOS's bare `PATH`, a temporary `PI2_HOME`, its own Keychain service and `PI2_LOGIN_SHELL=off`. It checks the bundle's version, build number, build id and signature, asks `engine.info` and compares its build, entry point and process id, checks that the engine ignores a switch only tests may set (`PI2_DEMO_TOKENS_PER_SECOND`, which it is given) and names it in its log (#720), gets an answer from the scripted demo model without a provider, and stops the engine cleanly. On the way it checks pi² Remote's signing ([pi2-remote.md](pi2-remote.md#packaging-and-signing)): signed ad hoc, as here, with no entitlement and no profile, and no `TEAM` file for the engine; signed with a Developer ID, exactly its three entitlements under the app's team, its profile for them, and the engine's `TEAM` file naming that team. It starts the helper once with no engine, which must refuse at once rather than be killed by macOS. A failure names what was wrong and shows the end of the engine log; the temporary data and processes go away on failure too.

`--version`, `--build-number` and `--commit` pin the expected release. A `.zip` or `.dmg` instead of an app checks the app **inside that package** (and that the disk image has its Applications link). The release workflow runs this after packaging and Gatekeeper's checks, before drafting: it opens the app from the unpacked update archive too (`--open-app`), verifies that it started its own packaged engine and connected to it, and checks the engine from the mounted disk image. Any failure stops the run before a draft exists. The owner's download-and-try step above stays: this is not a check of every feature or an actual Sparkle update.

Ordinary CI's existing **App (build)** job builds a release-configuration app without a Developer ID and runs the same script with `--open-app`. Thus the start-up check is exercised on GitHub's macOS before the next release depends on it. Only the Developer-ID-signed, notarized packages are first checked at that next release. On a Mac where pi² is in use, do **not** open the release bundle as-is: `--open-app` refuses its real bundle id outside CI. Use a throwaway copy with its own id as [Testing safely](../CONTRIBUTING.md#testing-safely) describes, and pass that id with `--bundle-id`.

## How updating works in the app

- **Asking first.** Nothing is checked until the person agrees. Sparkle asks on the second launch whether to check automatically; Settings › General › Updates changes the answer, and **pi² › Check for Updates…** checks at any time. A check sends only the app's version and the macOS version.
- **Checking the download.** Sparkle refuses a feed or an archive not signed with the updates key, and checks the new app's code signature against the installed one.
- **The engine.** The engine runs Node and the engine's files from inside the app, and can outlive it. Just before Sparkle replaces the app, pi² stops the engine cleanly. If agents are meant to keep running without the app (Settings › General › In the background), the engine is started again 20 seconds later from the new copy. When the new app opens, it asks the engine which build it belongs to (`engine.info`). If the engine is from another build (left over from before the update, or from a copy of the app that has since moved), the app stops it and starts its own, and points the login item at itself. Runs pick up where they stopped.
- **Sheets.** While a sheet is open (the welcome, the command palette, a confirmation), macOS ignores a request to quit, so "Install and Relaunch" would do nothing. pi² closes sheets just before the update installs and, if the app has not quit two seconds later, closes them again and quits.
- **Development builds** never update themselves, and never replace the engine they find: they run from the source folder, on a data folder of their own, so the engine there is their own or another development build's. One pointed at another copy's data folder on purpose would otherwise stop that copy's engine. An engine started from another checkout is noted in `app.log`.

## Building a signed copy on your own Mac

```bash
SIGN_IDENTITY="Developer ID Application: …" REMOTE_PROFILE=path/to/pi2_Remote.provisionprofile NOTARY_PROFILE=profile SPARKLE_PUBLIC_KEY=… ./app/build.sh release
```

```bash
SPARKLE_PRIVATE_KEY="$(cat sparkle-private-key.txt)" SIGN_IDENTITY="Developer ID Application: …" NOTARY_PROFILE=profile ./app/release.sh
```

`NOTARY_PROFILE` is a profile saved with `xcrun notarytool store-credentials`. `REMOTE_PROFILE` is pi² Remote's Developer ID provisioning profile ([above](#pi-remotes-provisioning-profile)), without which a signed release build is refused. A development build signed with `SIGN_IDENTITY` signs its pi² Remote ad hoc, with no entitlement and no profile, since a development helper runs only so. So it cannot be notarized: the notary service refuses an app with code inside that no Developer ID signed, and `build.sh` refuses `NOTARY_PROFILE` or `NOTARY_KEY` with `SIGN_IDENTITY` for any build but a release one, before building anything. The files end up in `app/build/release`.

## Trying an update without publishing anything

This is how updating was first tested. Keep it away from the copy of pi² you use: give the test copy its own bundle identifier, data folder and Keychain service, and turn off its Quick Ask shortcut so it does not take the shortcut from your own copy.

1. In a throwaway clone, change the release build's `BUNDLE_ID` in `app/build.sh` (for example to `dev.pi2.app.updtest`). A release build keeps the usual data folder whatever its bundle id, hence the next step. In `EngineClient.init`, `setenv` `PI2_HOME` to a short folder of its own and `PI2_KEYCHAIN_SERVICE` to a test service, so they hold even when Sparkle relaunches the app without your environment.
2. Make a throwaway updates key without touching the Keychain:

   ```bash
   node -e 'const {generateKeyPairSync}=require("crypto");const k=generateKeyPairSync("ed25519");console.log(k.privateKey.export({format:"der",type:"pkcs8"}).subarray(-32).toString("base64"));console.log(k.publicKey.export({format:"der",type:"spki"}).subarray(-32).toString("base64"))'
   ```

3. Build the old version with `SPARKLE_PUBLIC_KEY=<public>`, `SPARKLE_FEED_URL=http://127.0.0.1:8737/appcast.xml` and `PI2_BUILD_NUMBER=100`, and copy the app aside. Raise `app/VERSION`, add a changelog section, build again with `PI2_BUILD_NUMBER=101`, then run `SPARKLE_PRIVATE_KEY=<private> DOWNLOAD_URL=http://127.0.0.1:8737 ./release.sh`.
4. Serve `app/build/release` with `python3 -m http.server 8737 --bind 127.0.0.1`, open the old copy, and choose **Check for Updates…**.

[^keyshar]: Apple, [Configuring keychain sharing](https://developer.apple.com/documentation/xcode/configuring-keychain-sharing): the Keychain Sharing capability is added to the target in Xcode, which "updates your target's entitlements file to include the Keychain Access Groups Entitlement", and the page says nothing of the App ID; and [Enable app capabilities](https://developer.apple.com/help/account/identifiers/enable-app-capabilities/), whose list of the App ID capabilities that "require additional steps" has "Sign in with Apple, App groups, Apple Pay, Data protection, iCloud, and push notifications" — no Keychain Sharing. What was seen on the day agrees: the App ID form has no box for it and nothing to configure for it.
[^appgroups]: Apple, [Register an App ID](https://developer.apple.com/help/account/identifiers/register-an-app-id): "Select the corresponding checkboxes to enable the app capabilities you want to use"; and [Enable app capabilities](https://developer.apple.com/help/account/identifiers/enable-app-capabilities/): on the App ID's own page, "enable the App Groups capability, then click Configure. In the App Groups table, select one or more groups you want to assign to the App ID". The help then says "click Assign"; the page the owner used (Dec 2026) read **Continue**, then **Save**, which is the path step 3 gives.
[^autosign]: Apple, [Signing & Capabilities workflow](https://help.apple.com/xcode/mac/current/en.lproj/dev60b6fbbc7.html): "Later, Xcode can create your distribution signing assets when you upload your app to App Store Connect", and "If needed, Xcode enables the app service for the associated App ID and regenerates provisioning profiles it manages"; and [Create an App Store Connect provisioning profile](https://developer.apple.com/help/account/provisioning-profiles/create-an-app-store-provisioning-profile): "If you choose 'Automatically manage signing' when you upload an app to App Store Connect, Xcode manages distribution provisioning profiles for you."
[^testinfo]: Apple, [Provide test information](https://developer.apple.com/help/app-store-connect/test-a-beta-version/provide-test-information): "When you distribute your app to external testers, you need to enter additional TestFlight test information about your app for TestFlight App Review." The same page's steps are for the TestFlight tab of an app, with no step that internal testing asks for.
[^autodist]: Apple, [Add internal testers](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers): the Create New Internal Group dialog's checkbox — "To enable Xcode to automatically deliver builds to all group members, select the 'Enable automatic distribution' checkbox. If automatic distribution isn't enabled, you must manually add all builds to the group." That the box cannot be changed afterwards is what the form showed on the day; Apple's help does not say it either way.
[^restricted]: Apple, [TN3125: Inside Code Signing: Provisioning Profiles](https://developer.apple.com/documentation/technotes/tn3125-inside-code-signing-provisioning-profiles), "Entitlements on macOS": restricted entitlements "must be authorized by a provisioning profile … the fact that the `keychain-access-groups` entitlement must be authorized by a profile means that other developers can't impersonate your app in order to steal its keychain items"; "Profile location": "macOS expects to find the profile at `MyApp.app/Contents/embedded.provisionprofile`"; and [TN3137: On Mac keychain APIs and implementations](https://developer.apple.com/documentation/technotes/tn3137-on-mac-keychains): the data-protection keychain's access groups come from the code's entitlements, which "must be authorized by a provisioning profile". Apple DTS, [Resolving Code Signing Crashes on Launch](https://developer.apple.com/forums/thread/706427), "Check for Required Entitlements": code that claims a restricted entitlement should claim `com.apple.application-identifier`, its App ID, with which "macOS uses this value to confirm that the embedded provisioning profile is appropriate for your app" (from macOS 12 the profile is used without it), and `com.apple.developer.team-identifier` beside it, as Xcode does; so the helper claims those two besides its Keychain group, and nothing else.
[^devidprofile]: Apple, [Supported capabilities (macOS)](https://developer.apple.com/help/account/reference/supported-capabilities-macos): Keychain sharing is available to Developer ID; TN3125 (above), "The where": "Developer ID … distribution profiles have the `ProvisionsAllDevices` property". The steps are the form's as Apple's site lays out its other profiles ([Create an App Store Connect provisioning profile](https://developer.apple.com/help/account/provisioning-profiles/create-an-app-store-provisioning-profile)); Apple's help has no page of its own for a Developer ID profile today, so check them against the form on the day.
[^expiry]: Apple, [Developer ID certificates](https://developer.apple.com/help/account/certificates/create-developer-id-certificates), "Manage Developer ID certificate and provisioning profile expiration": "Developer ID provisioning profiles generated after February 22, 2017, are valid for 18 years from the creation date, regardless of the expiration date of your Developer ID certificate"; Gatekeeper "will evaluate the validity of your Developer ID provisioning profile at every app launch … if your Developer ID provisioning profile expires, the app will no longer launch"; and "Any Developer ID app signed with a certificate that has been revoked can no longer be installed nor launch if it's already installed."
