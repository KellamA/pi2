#!/bin/zsh
# Puts pi² Remote inside an app bundle and signs it (#675, docs/pi2-remote.md, "Packaging"). build.sh calls it.
#
# An owner's path (.github/CODEOWNERS): pi² Remote holds the Mac's keys, and how it is signed decides what may run
# inside it. An entitlement such as com.apple.security.cs.allow-dyld-environment-variables or
# disable-library-validation would let any program of the person's start it with a library of its own loaded before
# main, which could then use its Keychain items and Secure Enclave keys. app/check-release-build.mts checks a release
# build's helper for exactly what this script gives it (app/remote-helper-signing.mts has its rules).
#
#   remote-helper.sh place <app> <helper executable> <bundle id> <version> <build number>
#       copies the executable to <app>/Contents/Helpers/pi² Remote.app/Contents/MacOS/pi² Remote, with its Info.plist:
#       no Dock icon (LSUIElement), the Local Network usage description macOS shows when a release build first
#       advertises on Bonjour, and _pi2._tcp, the one Bonjour service it uses.
#   remote-helper.sh sign <app>
#       signs the helper ad hoc, with no entitlement and no profile: a development build's, whose helper runs only ad
#       hoc and keeps its keys in files, and an unsigned release build's (CI's).
#   remote-helper.sh sign <app> <signing identity> <provisioning profile>
#       a release build's, before the app is signed: checks the Developer ID provisioning profile for dev.pi2.app.remote
#       whole against the identity's team and certificate (remote-helper-signing.mts), refusing it before anything uses
#       it, then embeds it as Contents/embedded.provisionprofile, where macOS looks for it, and signs the helper with the
#       hardened runtime, a timestamp and remote-helper.entitlements, its Keychain access group and its App ID under
#       the identity's team (#1105), and nothing more. With an identity and no profile it refuses: a helper signed
#       without one could not open its Keychain, and a release must never ship it.
#   remote-helper.sh entitlements <team>
#       prints remote-helper.entitlements as the helper is signed with it for that team, which its test reads.
set -euo pipefail

usage() {
  echo "usage: remote-helper.sh place <app> <helper executable> <bundle id> <version> <build number>" >&2
  echo "       remote-helper.sh sign <app> [<signing identity> <provisioning profile>]" >&2
  echo "       remote-helper.sh entitlements <team>" >&2
  exit 2
}

refuse() {
  echo "remote-helper.sh: $*" >&2
  exit 1
}

# pi² Remote's App ID, the one bundle id the entitlements and the profile are for.
HELPER_ID=dev.pi2.app.remote
ENTITLEMENTS="${0:A:h}/remote-helper.entitlements"

# remote-helper.entitlements for team $1, written to $2: normalised by plutil, which drops its comments, as Apple asks
# of entitlements given to codesign by hand; Xcode's variables put in; refused if anything of the form $(…) is left.
expand_entitlements() {
  local team=$1 out=$2 text
  [[ "$team" =~ '^[A-Z0-9]{10}$' ]] || refuse "a team id is ten capital letters or digits"
  text="$(plutil -convert xml1 -o - "$ENTITLEMENTS")"
  text="${text//\$\(AppIdentifierPrefix\)/$team.}"
  text="${text//\$\(DEVELOPMENT_TEAM\)/$team}"
  [[ "$text" != *'$('* ]] || refuse "remote-helper.entitlements names a variable this script does not fill in"
  print -r -- "$text" > "$out"
  plutil -convert xml1 "$out"
  plutil -lint -s "$out"
}

[[ $# -ge 2 ]] || usage
MODE=$1
APP=$2
REMOTE="$APP/Contents/Helpers/pi² Remote.app"

case "$MODE" in
  place)
    [[ $# -eq 6 ]] || usage
    EXECUTABLE=$3 BUNDLE_ID=$4 VERSION=$5 BUILD_NUMBER=$6
    rm -rf "$REMOTE"
    mkdir -p "$REMOTE/Contents/MacOS"
    cp "$EXECUTABLE" "$REMOTE/Contents/MacOS/pi² Remote"
    cat > "$REMOTE/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>pi² Remote</string>
  <key>CFBundleIdentifier</key><string>$BUNDLE_ID</string>
  <key>CFBundleName</key><string>pi² Remote</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$BUILD_NUMBER</string>
  <key>LSMinimumSystemVersion</key><string>15.0</string>
  <key>LSUIElement</key><true/>
  <key>NSLocalNetworkUsageDescription</key><string>pi² lets your paired iPhone reach this Mac directly when both are on the same network.</string>
  <key>NSBonjourServices</key><array><string>_pi2._tcp</string></array>
</dict></plist>
PLIST
    ;;
  sign)
    [[ $# -ge 2 && $# -le 4 ]] || usage
    [[ -d "$REMOTE" ]] || refuse "$APP has no Contents/Helpers/pi² Remote.app to sign"
    EMBEDDED="$REMOTE/Contents/embedded.provisionprofile"
    rm -f "$EMBEDDED"
    if [[ $# -eq 2 ]]; then
      codesign --force --sign - "$REMOTE"
      exit 0
    fi
    IDENTITY=$3 PROFILE=${4:-}
    [[ -n "$IDENTITY" ]] || usage
    [[ -n "$PROFILE" ]] || refuse "pi² Remote is signed with an identity only with its Developer ID provisioning profile, and none was given (REMOTE_PROFILE): without it the helper could not open its Keychain (docs/releasing.md)"
    [[ -f "$PROFILE" && ! -L "$PROFILE" && -s "$PROFILE" ]] || refuse "pi² Remote's provisioning profile, $PROFILE, is not a file"
    BUNDLE_ID="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$REMOTE/Contents/Info.plist")"
    [[ "$BUNDLE_ID" == "$HELPER_ID" ]] || refuse "pi² Remote's bundle id is $BUNDLE_ID, not $HELPER_ID, the App ID its entitlements and profile are for: only a release build is signed with them"
    # The team is the one the identity signs with: read from a signature it makes, without a timestamp, which the
    # signing below replaces.
    codesign --force --timestamp=none --sign "$IDENTITY" "$REMOTE"
    TEAM="$(codesign -d --verbose=2 "$REMOTE" 2>&1 | sed -n 's/^TeamIdentifier=//p')"
    [[ "$TEAM" =~ '^[A-Z0-9]{10}$' ]] || refuse "the signing identity signs with no team, so pi² Remote's Keychain group cannot be named"
    WORK="$(mktemp -d)"
    trap 'rm -rf "$WORK"' EXIT
    # The profile, checked whole before it is embedded or signed with (#1127): by the rules
    # app/check-release-build.mts holds the finished build to (remote-helper-signing.mts), for the team and the
    # certificate of that same signature. It says what is wrong, not the profile or the team. macOS checks the profile's
    # signature at every launch of the helper, which the release check makes happen once.
    codesign -d --extract-certificates="$WORK/certificate" "$REMOTE" 2>/dev/null || true
    [[ -s "$WORK/certificate0" ]] || refuse "the certificate the signing identity signs with could not be read, so the provisioning profile cannot be checked against it"
    command -v node >/dev/null || refuse "node is needed to check pi² Remote's provisioning profile (remote-helper-signing.mts)"
    node "${0:A:h}/remote-helper-signing.mts" profile "$PROFILE" --team "$TEAM" --certificate "$WORK/certificate0" \
      || refuse "pi² Remote's provisioning profile is not one it may be signed with, for the reasons above: make it as docs/releasing.md says, for $HELPER_ID with the Developer ID Application certificate SIGN_IDENTITY names"
    expand_entitlements "$TEAM" "$WORK/remote.entitlements"
    cp "$PROFILE" "$EMBEDDED"
    chmod 644 "$EMBEDDED"
    codesign --force --options runtime --timestamp --entitlements "$WORK/remote.entitlements" --sign "$IDENTITY" "$REMOTE"
    # What the signature holds is exactly what was meant, and the hardened runtime.
    codesign -d --entitlements - --xml "$REMOTE" 2>/dev/null > "$WORK/signed.entitlements"
    plutil -convert xml1 "$WORK/signed.entitlements"
    cmp -s "$WORK/signed.entitlements" "$WORK/remote.entitlements" || refuse "pi² Remote's signature does not hold exactly remote-helper.entitlements"
    codesign -d --verbose=2 "$REMOTE" 2>&1 | grep -qE '^CodeDirectory .*flags=0x[0-9a-f]+\([^)]*runtime' \
      || refuse "pi² Remote was not signed with the hardened runtime"
    ;;
  entitlements)
    [[ $# -eq 2 ]] || usage
    WORK="$(mktemp -d)"
    trap 'rm -rf "$WORK"' EXIT
    expand_entitlements "$2" "$WORK/remote.entitlements"
    cat "$WORK/remote.entitlements"
    ;;
  *) usage ;;
esac
