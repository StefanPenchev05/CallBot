#!/usr/bin/env bash
set -euo pipefail
curl -fsS --max-time 5 http://127.0.0.1:3035/health/ready | jq -e '.status == "ready"' >/dev/null
curl -fsS --max-time 5 'http://127.0.0.1:3040/health?details=true' |
  jq -e '.ready and .components["control-plane"].status == "ok" and .components.dispatcher.details.accepting' >/dev/null
