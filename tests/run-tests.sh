#!/bin/bash
# Runs the full test suite for the web command bridge.
#
# Requirements:
#   - godot (4.4+) on PATH or GODOT_BIN env var pointing at the binary
#   - node (18+) on PATH
#
# Usage:
#   ./tests/run-tests.sh
#   GODOT_BIN=/path/to/godot ./tests/run-tests.sh

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GODOT_BIN="${GODOT_BIN:-godot}"
NODE_BIN="${NODE_BIN:-node}"

echo "==> Running GDScript headless tests"
"$GODOT_BIN" --headless --path "$REPO_ROOT/godot" \
	--script ../tests/gdscript/run_tests.gd

echo ""
echo "==> Running javascript bridge tests"
"$NODE_BIN" --test \
	"$REPO_ROOT/tests/js/bridge.test.js" \
	"$REPO_ROOT/tests/js/listener-lifecycle.test.js"

echo ""
echo "==> All tests passed"
