#!/usr/bin/env bash
# Build the Windows HUD app (net48 WPF + WebView2) on macOS with dotnet SDK.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$DIR/../../.." && pwd)"
OUT="$DIR/dist"
ZIP="$REPO_ROOT/build/JarvisHUD-win64.zip"

rm -rf "$OUT"
dotnet build "$DIR/JarvisHUD.csproj" -c Release -o "$OUT" --nologo
if [ -f "$OUT/runtimes/win-x64/native/WebView2Loader.dll" ]; then
  cp "$OUT/runtimes/win-x64/native/WebView2Loader.dll" "$OUT/WebView2Loader.dll"
fi
rm -f "$OUT/JarvisHUD.pdb"
mkdir -p "$(dirname "$ZIP")"
rm -f "$ZIP"
( cd "$OUT" && zip -qr "$ZIP" . )
echo "Built $ZIP"
