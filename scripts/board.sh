#!/usr/bin/env bash
# Tracker entry point for the agent workflows. Thin wrapper so one allow rule covers every subcommand.
# Subcommands: task, next, decisions, overview, ref, status, comment, add, sync, decide, evidence, packet.
# Run with no arguments for the full usage. BOARD_DRY=1 prints changes instead of making them.
exec python3 "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/tracker.py" "$@"
