#!/usr/bin/env bash
# Build the small native macOS HUD helper (floating NSPanel + WKWebView).
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
APP="${1:-$HOME/Applications/JarvisHUD.app}"
BIN="$APP/Contents/MacOS/JarvisHUD"

mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
swiftc -O -swift-version 5 "$DIR/JarvisHUD.swift" -o "$BIN" -framework Cocoa -framework WebKit
cp "$DIR/Info.plist" "$APP/Contents/Info.plist"
chmod +x "$BIN"
codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || true
echo "Built $APP"
