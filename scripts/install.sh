#!/usr/bin/env bash
# Install this plugin into OpenCode's global plugin directory.
set -euo pipefail

source_dir="$(cd "$(dirname "$0")/.." && pwd)"
destination="${OPENCODE_PLUGIN_DIR:-$HOME/.config/opencode/plugins/cognee}"

mkdir -p "$destination"
cp -r "$source_dir/index.ts" "$source_dir/src" "$source_dir/hooks" \
  "$source_dir/package.json" "$source_dir/LICENSE" "$source_dir/NOTICE" "$destination/"

cd "$destination"
npm install --omit=dev --no-audit --no-fund
echo "Installed OpenCode Cognee plugin to $destination"
