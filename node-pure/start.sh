#!/bin/sh
# Gateway always runs. If CF_TOKEN is set, also run a Cloudflare Tunnel
# (with a restart loop) so the node can be reached via the tunnel hostname.
if [ -n "$CF_TOKEN" ]; then
  (
    while true; do
      cloudflared tunnel --no-autoupdate run --token "$CF_TOKEN"
      sleep 5
    done
  ) &
fi
exec node server.js
