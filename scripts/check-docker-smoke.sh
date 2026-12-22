#!/bin/sh
# Usage: check-docker-smoke.sh <exit-code> <output-file>
# The container without config must fail AND name the missing variable.
code="$1"
out_file="$2"
if [ "$code" -eq 0 ]; then
  echo "Docker smoke failed: container exited 0 without config" >&2
  exit 1
fi
if ! grep -q "TELEGRAM_BOT_TOKEN" "$out_file"; then
  echo "Docker smoke failed: error output does not name TELEGRAM_BOT_TOKEN" >&2
  cat "$out_file" >&2
  exit 1
fi
echo "Docker smoke ok: exit $code with clear config error"
