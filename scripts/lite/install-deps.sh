#!/usr/bin/env bash
# A hosted runner lost the verified Electron header connection during the
# root postinstall. Retry only known network interruptions, never ignore
# an install/rebuild failure, and keep the same lockfile/TLS behavior.
set -euo pipefail
log="$(mktemp)"
trap 'rm -f "$log"' EXIT
for attempt in 1 2 3; do
  if pnpm install --frozen-lockfile 2>&1 | tee "$log"; then
    exit 0
  fi
  if ((attempt == 3)) || ! grep -Eiq 'UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_SOCKET|ERR_SOCKET_TIMEOUT|ETIMEDOUT|ECONNRESET|EAI_AGAIN' "$log"; then
    exit 1
  fi
  printf 'Transient dependency connection failure; retrying locked install (attempt %s/3)\n' "$((attempt+1))" >&2
  sleep "$((attempt*10))"
done
exit 1
