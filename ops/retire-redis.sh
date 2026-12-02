#!/bin/bash
# Called only after a verified release that no longer uses Redis.
set -euo pipefail
unit=stream-panel-cache.service
fragment=$(systemctl show "$unit" --property=FragmentPath --value 2>/dev/null || true)
if [[ -z "$fragment" ]]; then exit 0; fi
description=$(systemctl show "$unit" --property=Description --value)
if [[ "$fragment" != /etc/systemd/system/stream-panel-cache.service || "$description" != 'Stream Panel derived data cache' ]]; then
  echo 'Legacy cache service ownership could not be verified; leaving it unchanged'
  exit 0
fi
# Do not uninstall Redis or touch another service, port, or configuration.
systemctl disable --now "$unit"
