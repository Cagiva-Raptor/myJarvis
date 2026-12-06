#!/usr/bin/env bash
# jarvis-wrapper.sh — symlinked to ~/.local/bin/jarvis.
# Activates the managed venv and execs the real jarvis CLI.

MYJARVIS_HOME="${MYJARVIS_HOME:-$HOME/.myjarvis}"
VENV="$MYJARVIS_HOME/.venv"

if [[ ! -d "$VENV" ]]; then
    echo "jarvis: venv not found at $VENV" >&2
    echo "Re-run the installer: curl -fsSL https://my-jarvis.github.io/myJarvis/install.sh | bash" >&2
    exit 1
fi

exec "$VENV/bin/jarvis" "$@"
