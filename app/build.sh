#!/bin/zsh
# Builds pi².app.
#
#   ./build.sh            Development build, build/pi² dev.app. The app runs the engine from ../engine with the Node on
#                         your PATH, so engine edits take effect on the next engine start. Only works on this machine.
#                         It keeps apart from an installed pi²: its bundle id is dev.pi2.app.dev and its name "pi² dev",
#                         and unless PI2_HOME and PI2_KEYCHAIN_SERVICE say otherwise it uses a data folder and a
#                         Keychain service of its own; never the usual ones, even when told to (DevelopmentBuild.swift).
#   ./build.sh optimised  The same development build, compiled with optimisation as a release build is, for a problem
#                         that only shows with it (#134). It keeps what only a development build has: PI2_SHOW, the
#                         window variables, PI2_DRAW_WHEN_HIDDEN and the web inspector (docs/development.md).
#   ./build.sh release    Self-contained build, build/pi².app, bundle id dev.pi2.app, on the usual data folder. Node and
#                         the engine are copied into the app, which can then be moved anywhere on this Mac (or another
#                         Mac with the same chip).
#
# The version is in app/VERSION. The build number is the number of commits on the branch, so it only goes up as long as
# releases are made from main; set PI2_BUILD_NUMBER to override it.
#
# Optional, for a release build you want to give to someone else (docs/releasing.md has the whole procedure):
#   SIGN_IDENTITY="Developer ID Application: …"   sign with that identity and the hardened runtime
#   REMOTE_PROFILE=path                           with SIGN_IDENTITY, required for a release build: pi² Remote's
#                                                 Developer ID provisioning profile (remote-helper.sh, #1105)
#   NOTARY_PROFILE="profile-name"                 then notarize with that `notarytool` keychain profile and staple,
#   or NOTARY_KEY=path NOTARY_KEY_ID=… NOTARY_ISSUER=…   with an App Store Connect API key instead (what CI uses)
#   SPARKLE_PUBLIC_KEY="…"                        the updates key; without it the build does not update itself
#   SPARKLE_FEED_URL="https://…/appcast.xml"      where to look for updates; defaults to the newest GitHub release
# Without SIGN_IDENTITY the app gets an ad-hoc signature, which is enough to run it on this Mac.
#
# The build replaces the bundle it makes, so it stops before doing anything if a copy of pi² is running from that
# bundle. Build in a clone or a git worktree instead, or quit that copy; PI2_REPLACE_RUNNING=1 replaces it anyway.
set -euo pipefail
cd "$(dirname "$0")"

MODE="${1:-dev}"
# What only a development build has is compiled in under PI2_DEVELOPMENT, which Package.swift defines for a debug
# build. An optimised development build defines it itself; a release build never does.
case "$MODE" in
  dev) CONFIG=debug; SWIFT_FLAGS=() ;;
  optimised) CONFIG=release; SWIFT_FLAGS=(-Xswiftc -DPI2_DEVELOPMENT) ;;
  release) CONFIG=release; SWIFT_FLAGS=() ;;
  *) echo "Unknown kind of build: $MODE. Use no argument (a development build), optimised or release." >&2; exit 1 ;;
esac

# pi² Remote's provisioning profile goes with a signed release build and nothing else, and a signed release build never
# goes without it: its helper could not open its Keychain (remote-helper.sh). Refused before anything is built.
if [[ "$MODE" == release && -n "${SIGN_IDENTITY:-}" && -z "${REMOTE_PROFILE:-}" ]]; then
  echo "A signed release build needs pi² Remote's Developer ID provisioning profile: set REMOTE_PROFILE to its file (docs/releasing.md)." >&2
  exit 1
fi
if [[ -n "${REMOTE_PROFILE:-}" && ( "$MODE" != release || -z "${SIGN_IDENTITY:-}" ) ]]; then
  echo "REMOTE_PROFILE is for a release build signed with SIGN_IDENTITY; this build would not use it." >&2
  exit 1
fi
if [[ -n "${REMOTE_PROFILE:-}" && ! -f "$REMOTE_PROFILE" ]]; then
  echo "REMOTE_PROFILE names $REMOTE_PROFILE, which is not a file." >&2
  exit 1
fi
# A signed development build's pi² Remote is signed ad hoc, as a development helper runs only so, and the notary service
# refuses an app with code inside that no Developer ID signed: notarizing one would fail only after the build and the
# upload (#1127).
if [[ "$MODE" != release && -n "${SIGN_IDENTITY:-}" && ( -n "${NOTARY_PROFILE:-}" || -n "${NOTARY_KEY:-}" ) ]]; then
  echo "Only a release build can be notarized: a development build's pi² Remote is signed ad hoc, which the notary service refuses. Use ./build.sh release, or leave out NOTARY_PROFILE and NOTARY_KEY." >&2
  exit 1
fi

if [[ "$MODE" == release ]]; then
  APP="build/pi².app"
  BUNDLE_ID=dev.pi2.app
  NAME="pi²"
else
  # A name of its own tells it apart from the installed pi²: the bundle's file name in the Dock and Finder, its
  # CFBundleName in the menu bar. The bundle id gives it its own preferences and macOS permissions, and names its
  # data folder and Keychain service.
  APP="build/pi² dev.app"
  BUNDLE_ID=dev.pi2.app.dev
  NAME="pi² dev"
fi

# Bundles this run deletes: the one it makes, and a development build left at build/pi².app by build.sh before
# development builds had a name of their own, so that nobody tries out that one by mistake. A release build there
# is left alone.
REPLACED=("$APP")
OLD_DEV="build/pi².app"
if [[ "$MODE" != release && -f "$OLD_DEV/Contents/Info.plist" ]] \
  && /usr/libexec/PlistBuddy -c 'Print :PI2EngineMain' "$OLD_DEV/Contents/Info.plist" >/dev/null 2>&1; then
  REPLACED+=("$OLD_DEV")
fi

# Deleting a running app's bundle pulls its files out from under it, and re-signing the new one resets the
# permissions macOS gave the old one. Processes are matched by their executable's real path, so Sparkle's helpers
# count too, and by the open executable file, which finds a copy started by a relative path.
if [[ "${PI2_REPLACE_RUNNING:-}" != 1 ]]; then
  for TARGET in "${REPLACED[@]}"; do
    [[ -e "$TARGET" ]] || continue
    BUNDLE="${TARGET:A}"
    typeset -A RUNNING
    RUNNING=()
    # In UTF-8, or ps writes the ² as an escape sequence.
    LC_ALL=en_US.UTF-8 ps -axww -o pid=,comm= | while read -r pid exe; do
      if [[ "$exe" == /* && "${exe:A}" == "$BUNDLE"/* ]]; then RUNNING[$pid]="$exe"; fi
    done
    if [[ -f "$TARGET/Contents/MacOS/pi2" ]]; then
      for pid in $(lsof -t -a -d txt -- "$TARGET/Contents/MacOS/pi2" 2>/dev/null || true); do
        if [[ -z "${RUNNING[$pid]:-}" ]]; then RUNNING[$pid]="$(LC_ALL=en_US.UTF-8 ps -p "$pid" -o comm= || true)"; fi
      done
    fi
    if (( ${#RUNNING} )); then
      {
        echo "build.sh stopped before building anything: it would delete and replace $BUNDLE,"
        echo "and a copy of pi² is running from that bundle:"
        for pid in ${(kon)RUNNING}; do echo "  process $pid  ${RUNNING[$pid]}"; done
        echo "Replacing it would delete the files of a running app, and the new build would lose the Accessibility and"
        echo "Screen Recording permissions given to this one. A development build also runs its engine from this checkout."
        echo "Build in a separate clone or a git worktree instead (docs/development.md, \"Working on pi² with pi²\"),"
        echo "or quit that copy of pi² and run build.sh again. To replace it anyway: PI2_REPLACE_RUNNING=1 $0${1:+ $*}"
      } >&2
      exit 1
    fi
  done
fi

VERSION="$(tr -d '[:space:]' < VERSION)"
BUILD_NUMBER="${PI2_BUILD_NUMBER:-$(git rev-list --count HEAD 2>/dev/null || echo 0)}"
# Names this exact build. The app compares it with the engine's after an update and restarts an engine from before.
BUILD_ID="$VERSION+$BUILD_NUMBER.$(git rev-parse --short HEAD 2>/dev/null || echo local).$(date -u +%Y%m%d%H%M%S)"

NODE="$(command -v node)"
if [[ "$MODE" == release ]]; then
  # The Node copied into the app must stand alone. Homebrew's links against libraries in /opt/homebrew, which other
  # Macs do not have; the builds from nodejs.org (and actions/setup-node) only use the system's.
  if otool -L "$NODE" | tail -n +2 | awk '{print $1}' | grep -vqE '^(/usr/lib/|/System/Library/)'; then
    echo "The node at $NODE uses libraries outside macOS, so it cannot be copied into the app. Use a build from nodejs.org." >&2
    exit 1
  fi
fi

swift build -c "$CONFIG" "${SWIFT_FLAGS[@]}" --product pi2
# What the engine asks whether a connection is the app's, which alone may answer for the person (#504).
swift build -c "$CONFIG" "${SWIFT_FLAGS[@]}" --product pi2-peer
# pi² Remote (#675, docs/pi2-remote.md): the helper the engine starts for a paired phone. A development build's runs in
# loopback mode only and has no Keychain, Secure Enclave or Bonjour call in it; a release build's has them.
swift build -c "$CONFIG" "${SWIFT_FLAGS[@]}" --product pi2-remote-helper
BIN="$(swift build -c "$CONFIG" "${SWIFT_FLAGS[@]}" --show-bin-path)"
rm -rf "${REPLACED[@]}"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$APP/Contents/Frameworks"
cp "$BIN/pi2" "$APP/Contents/MacOS/pi2"
cp "$BIN/pi2-peer" "$APP/Contents/MacOS/pi2-peer"
# pi² Remote, an app bundle of its own in Contents/Helpers, where the engine starts it from. Its packaging and signing
# are remote-helper.sh's, an owner's path (.github/CODEOWNERS): how the helper that holds the Mac's keys is signed
# decides what may run inside it.
./remote-helper.sh place "$APP" "$BIN/pi2-remote-helper" "$BUNDLE_ID.remote" "$VERSION" "$BUILD_NUMBER"
# Sparkle, for updates. ditto keeps the framework's symbolic links.
ditto "$BIN/Sparkle.framework" "$APP/Contents/Frameworks/Sparkle.framework"

# Icon: drawn once by make-icon.swift, then scaled to the sizes macOS wants.
if [[ ! -f build/AppIcon.icns || make-icon.swift -nt build/AppIcon.icns ]]; then
  swift make-icon.swift build/icon-1024.png
  ICONSET=build/AppIcon.iconset
  mkdir -p "$ICONSET"
  for size in 16 32 128 256 512; do
    sips -z $size $size build/icon-1024.png --out "$ICONSET/icon_${size}x${size}.png" >/dev/null
    sips -z $((size * 2)) $((size * 2)) build/icon-1024.png --out "$ICONSET/icon_${size}x${size}@2x.png" >/dev/null
  done
  iconutil -c icns "$ICONSET" -o build/AppIcon.icns
fi
cp build/AppIcon.icns "$APP/Contents/Resources/AppIcon.icns"

# The transcript page: plain HTML, CSS and JavaScript with no build step, loaded from here by the app.
cp -R Web/transcript "$APP/Contents/Resources/transcript"

EXTRA_KEYS=""
if [[ "$MODE" == release ]]; then
  # The engine and its runtime go inside the bundle; the app finds them there.
  cp "$NODE" "$APP/Contents/Resources/node"
  ENGINE="$APP/Contents/Resources/engine"
  mkdir -p "$ENGINE"
  cp -R ../engine/src "$ENGINE/src"
  cp ../engine/package.json ../engine/package-lock.json "$ENGINE/"
  (cd "$ENGINE" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null 2>&1)
  # Without install scripts, so the dependencies' own do not run; the engine's fixes to them are applied here instead.
  "$NODE" ../engine/scripts/patch-dependencies.ts "$ENGINE" >/dev/null
  echo "$BUILD_ID" > "$ENGINE/BUILD"
  EXTRA_KEYS="<key>PI2BuildID</key><string>$BUILD_ID</string>"
  if [[ -n "${SPARKLE_PUBLIC_KEY:-}" ]]; then
    FEED="${SPARKLE_FEED_URL:-https://github.com/KellamA/pi2/releases/latest/download/appcast.xml}"
    EXTRA_KEYS="$EXTRA_KEYS
  <key>SUFeedURL</key><string>$FEED</string>
  <key>SUPublicEDKey</key><string>$SPARKLE_PUBLIC_KEY</string>
  <key>SURequireSignedFeed</key><true/>
  <key>SUVerifyUpdateBeforeExtraction</key><true/>"
  fi
else
  EXTRA_KEYS="<key>PI2NodePath</key><string>$NODE</string>
  <key>PI2EngineMain</key><string>$(cd ../engine && pwd)/src/main.ts</string>"
fi

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>pi2</string>
  <key>CFBundleIdentifier</key><string>$BUNDLE_ID</string>
  <key>CFBundleName</key><string>$NAME</string>
  <key>CFBundleDisplayName</key><string>$NAME</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$BUILD_NUMBER</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSMinimumSystemVersion</key><string>15.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.productivity</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>UTExportedTypeDeclarations</key><array><dict>
    <key>UTTypeIdentifier</key><string>dev.pi2.conversation</string>
    <key>UTTypeDescription</key><string>pi² conversation</string>
    <key>UTTypeConformsTo</key><array><string>public.data</string></array>
  </dict></array>
  $EXTRA_KEYS
</dict></plist>
PLIST

notarize() {
  if [[ -n "${NOTARY_PROFILE:-}" ]]; then
    xcrun notarytool submit "$1" --keychain-profile "$NOTARY_PROFILE" --wait
  else
    xcrun notarytool submit "$1" --key "$NOTARY_KEY" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER" --wait
  fi
}

SPARKLE="$APP/Contents/Frameworks/Sparkle.framework/Versions/B"
if [[ -n "${SIGN_IDENTITY:-}" ]]; then
  # Node compiles JavaScript at run time, which the hardened runtime only allows with these entitlements.
  cat > build/node.entitlements <<ENT
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>com.apple.security.cs.allow-jit</key><true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
  <key>com.apple.security.cs.disable-library-validation</key><true/>
</dict></plist>
ENT
  sign() { codesign --force --options runtime --timestamp --sign "$SIGN_IDENTITY" "$@"; }
  [[ -f "$APP/Contents/Resources/node" ]] && sign --entitlements build/node.entitlements "$APP/Contents/Resources/node"
  sign "$APP/Contents/MacOS/pi2-peer"
  if [[ "$MODE" == release ]]; then
    # The team the identity signs with, read from the signature it has just made, for the engine inside: it checks a
    # phone's App Attest against it (engine/src/devices.ts), and takes no pairing claim without it. In the bundle, so
    # sealed by the app's signature, and never in the environment, which any program could set.
    TEAM="$(codesign -d --verbose=2 "$APP/Contents/MacOS/pi2-peer" 2>&1 | sed -n 's/^TeamIdentifier=//p')"
    [[ "$TEAM" =~ '^[A-Z0-9]{10}$' ]] || { echo "SIGN_IDENTITY signs with no team; a release build needs a Developer ID's." >&2; exit 1; }
    print -r -- "$TEAM" > "$ENGINE/TEAM"
    ./remote-helper.sh sign "$APP" "$SIGN_IDENTITY" "$REMOTE_PROFILE"
  else
    # A development build's pi² Remote runs only signed ad hoc (BuildKind), with no Keychain and no profile.
    ./remote-helper.sh sign "$APP"
  fi
  # Sparkle from the inside out, as its documentation sets out, so all of it carries the same team as the app.
  sign "$SPARKLE/XPCServices/Installer.xpc"
  sign --preserve-metadata=entitlements "$SPARKLE/XPCServices/Downloader.xpc"
  sign "$SPARKLE/Autoupdate"
  sign "$SPARKLE/Updater.app"
  sign "$APP/Contents/Frameworks/Sparkle.framework"
  sign "$APP"
  codesign --verify --deep --strict "$APP"
  if [[ -n "${NOTARY_PROFILE:-}" || -n "${NOTARY_KEY:-}" ]]; then
    ditto -c -k --keepParent "$APP" build/pi2-notarize.zip
    notarize build/pi2-notarize.zip
    rm build/pi2-notarize.zip
    xcrun stapler staple "$APP"
  fi
else
  # Ad-hoc signature: enough to run here and to let the app ask for notification permission. Sparkle keeps the
  # signature it came with.
  [[ -f "$APP/Contents/Resources/node" ]] && codesign --force --sign - "$APP/Contents/Resources/node" 2>/dev/null
  codesign --force --sign - "$APP/Contents/MacOS/pi2-peer"
  ./remote-helper.sh sign "$APP"
  codesign --force --sign - "$APP" 2>/dev/null || true
fi
echo "Built $PWD/$APP ($MODE, $VERSION build $BUILD_NUMBER)"
