#!/bin/sh
SCRIPT="$1"
CPU_END_FILE="$2"
k6 run --no-color --quiet "$SCRIPT"
RC=$?
cat /sys/fs/cgroup/cpu.stat > "$CPU_END_FILE" 2>/dev/null || true
exit "$RC"
