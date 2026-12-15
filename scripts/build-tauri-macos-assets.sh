#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DESKTOP_DIR="$ROOT_DIR/apps/desktop"
BUNDLE_ID="com.qiyuanjuzheng.ai-cleaner"
APP_NAME="AI Cleaner"
REPOSITORY="${GITHUB_REPOSITORY:-qiyuanjuzheng/ai-cleaner}"

usage() {
  echo "用法: $0 --tag vX.Y.Z [--local | --ad-hoc | --dev]"
}

if [[ $# -eq 1 && ( "$1" == --help || "$1" == -h ) ]]; then
  usage
  exit 0
fi
if [[ $# -lt 2 || $# -gt 3 || "$1" != --tag || ( $# -eq 3 && "$3" != --local && "$3" != --ad-hoc && "$3" != --dev ) ]]; then
  usage >&2
  exit 2
fi
TAG="$2"
if ! [[ "$TAG" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-dev\.[0-9]+)?$ ]]; then
  usage >&2
  exit 2
fi
VERSION="${TAG#v}"

LOCAL=false
DEV=false
[[ ${3:-} == --dev ]] && DEV=true
DESTINATION="$ROOT_DIR/dist/tauri-release/$TAG"
if [[ ${3:-} == --local ]]; then
  LOCAL=true
  DESTINATION="$ROOT_DIR/dist/tauri-local/$TAG"
else
  : "${TAURI_SIGNING_PRIVATE_KEY:?需要 Tauri 更新签名私钥}"
fi

# With APPLE_CERTIFICATE/APPLE_CERTIFICATE_PASSWORD the Tauri bundler Developer ID signs and
# notarizes the app and DMG (sidecar included); --ad-hoc or missing credentials keep the
# ad-hoc rehearsal build. --local always stays ad-hoc.
FORCE_AD_HOC=false
[[ ${3:-} == --ad-hoc || "$LOCAL" == true ]] && FORCE_AD_HOC=true
if [[ "$FORCE_AD_HOC" == false && -n "${APPLE_CERTIFICATE:-}" && -n "${APPLE_CERTIFICATE_PASSWORD:-}" ]]; then
  [[ -z "${APPLE_SIGNING_IDENTITY:-}" ]] && export APPLE_SIGNING_IDENTITY="Developer ID Application"
  if [[ -z "${APPLE_PASSWORD:-}" && -z "${APPLE_API_KEY:-}" && -z "${APPLE_API_KEY_PATH:-}" ]]; then
    echo "警告: 已配置签名证书但缺少公证凭据（APPLE_ID/APPLE_PASSWORD 或 APPLE_API_KEY），产物将只签名不公证。" >&2
  fi
else
  if [[ "$FORCE_AD_HOC" == false ]]; then
    echo "警告: 未配置 APPLE_CERTIFICATE/APPLE_CERTIFICATE_PASSWORD，macOS 产物使用 ad-hoc 签名。" >&2
  fi
  unset APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD
  unset APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID APPLE_API_KEY APPLE_API_ISSUER APPLE_API_KEY_PATH
  export APPLE_SIGNING_IDENTITY="-"
fi

if [[ -e "$DESTINATION" ]]; then
  echo "错误: 产物目录已存在: $DESTINATION" >&2
  exit 1
fi
mkdir -p "$(dirname "$DESTINATION")"
STAGING="$(mktemp -d "$(dirname "$DESTINATION")/.build.XXXXXX")"
trap 'rm -rf "$STAGING"' EXIT
ASSETS="$STAGING/assets"
mkdir "$ASSETS"

if [[ "$LOCAL" == true ]]; then
  if [[ -z ${TAURI_UPDATER_PUBLIC_KEY:-} ]]; then
    if ! (cd "$DESKTOP_DIR" && npm run tauri -- signer generate --ci --write-keys "$STAGING/updater.key") >/dev/null 2>&1; then
      echo "错误: 无法生成临时 Tauri 更新签名密钥。" >&2
      exit 1
    fi
    export TAURI_UPDATER_PUBLIC_KEY="$(cat "$STAGING/updater.key.pub")"
    export TAURI_SIGNING_PRIVATE_KEY="$STAGING/updater.key"
    export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
  fi
  python3 "$ROOT_DIR/scripts/tauri-build-config.py" "$TAG" "$REPOSITORY" "$STAGING/bundle.json"
else
  if [[ "$DEV" == true ]]; then
    python3 "$ROOT_DIR/scripts/tauri-build-config.py" "$TAG" "$REPOSITORY" "$STAGING/bundle.json" --release --dev-channel
  else
    python3 "$ROOT_DIR/scripts/tauri-build-config.py" "$TAG" "$REPOSITORY" "$STAGING/bundle.json" --release
  fi
fi

verify_universal_arch() {
  lipo "$1" -verify_arch arm64
  lipo "$1" -verify_arch x86_64
}

cd "$ROOT_DIR"
AI_CLEANER_CORE_VERSION="$VERSION" cargo build --release --locked --bin aicleaner-core --target aarch64-apple-darwin
AI_CLEANER_CORE_VERSION="$VERSION" cargo build --release --locked --bin aicleaner-core --target x86_64-apple-darwin
ARM64_BIN="$ROOT_DIR/target/aarch64-apple-darwin/release/aicleaner-core"
X64_BIN="$ROOT_DIR/target/x86_64-apple-darwin/release/aicleaner-core"
BINARIES="$DESKTOP_DIR/src-tauri/binaries"
mkdir -p "$BINARIES"
lipo -create "$ARM64_BIN" "$X64_BIN" -output "$BINARIES/aicleaner-core-universal-apple-darwin"
verify_universal_arch "$BINARIES/aicleaner-core-universal-apple-darwin"
install -m 755 "$ARM64_BIN" "$BINARIES/aicleaner-core-aarch64-apple-darwin"
install -m 755 "$X64_BIN" "$BINARIES/aicleaner-core-x86_64-apple-darwin"
chmod +x \
  "$BINARIES/aicleaner-core-universal-apple-darwin" \
  "$BINARIES/aicleaner-core-aarch64-apple-darwin" \
  "$BINARIES/aicleaner-core-x86_64-apple-darwin"

export AI_CLEANER_UI_VERSION="$VERSION"
export CARGO_TARGET_DIR="$DESKTOP_DIR/src-tauri/target"
cd "$DESKTOP_DIR"
npm run tauri build -- --ci --target universal-apple-darwin --bundles app,dmg \
  --config "$DESKTOP_DIR/src-tauri/tauri.release.conf.json" --config "$STAGING/bundle.json" -- --locked

BUNDLE="$CARGO_TARGET_DIR/universal-apple-darwin/release/bundle"
APP="$BUNDLE/macos/$APP_NAME.app"
INFO="$APP/Contents/Info.plist"
plist_value() {
  /usr/libexec/PlistBuddy -c "Print :$1" "$INFO"
}
test "$(plist_value CFBundleIdentifier)" = "$BUNDLE_ID"
# CFBundleVersion must be numeric (up to three dot-separated integers): 2.4.1-dev.3 -> 2.4.1
BUNDLE_VERSION="${VERSION%%-dev.*}"
test "$(plist_value CFBundleVersion)" = "$BUNDLE_VERSION"
test "$(plist_value CFBundleShortVersionString)" = "$VERSION"
test "$(plist_value LSMinimumSystemVersion)" = "14.0"
verify_universal_arch "$APP/Contents/MacOS/$(plist_value CFBundleExecutable)"
verify_universal_arch "$APP/Contents/MacOS/aicleaner-core"
codesign --verify --deep --strict "$APP"
python3 "$ROOT_DIR/scripts/smoke-packaged-sidecar.py" \
  "$APP/Contents/MacOS/aicleaner-core" --expected-version "$VERSION"
if [[ -n "${APPLE_CERTIFICATE:-}" ]]; then
  codesign -dv "$APP" 2>&1 | grep -q "Authority=Developer ID Application" || {
    echo "错误: 应用未使用 Developer ID 证书签名" >&2
    exit 1
  }
  xcrun stapler validate "$APP"
fi

DMG="AI-Cleaner-${TAG}-macOS.dmg"
ZIP="AI-Cleaner-${TAG}-macOS.zip"
UPDATE="AI-Cleaner-${TAG}-macOS.app.tar.gz"
cp "$BUNDLE/dmg/${APP_NAME}_${VERSION}_universal.dmg" "$ASSETS/$DMG"
cp "$BUNDLE/macos/$APP_NAME.app.tar.gz" "$ASSETS/$UPDATE"
cp "$BUNDLE/macos/$APP_NAME.app.tar.gz.sig" "$ASSETS/$UPDATE.sig"
files=("$DMG" "$UPDATE" "$UPDATE.sig")
if [[ "$LOCAL" == true ]]; then
  ditto -c -k --sequesterRsrc --keepParent "$APP" "$ASSETS/$ZIP"
  files+=("$ZIP")
fi
(
  cd "$ASSETS"
  shasum -a 256 "${files[@]}" > SHA256SUMS.txt
  shasum -a 256 -c SHA256SUMS.txt
)

if [[ -e "$DESTINATION" ]]; then
  echo "错误: 产物目录已存在: $DESTINATION" >&2
  exit 1
fi
mv "$ASSETS" "$DESTINATION"
echo "macOS 产物已写入 $DESTINATION"
